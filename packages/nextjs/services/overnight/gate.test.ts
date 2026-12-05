import type { ActionRequest } from "../../types/repo";
import { billAbi, cashAbi, repoAbi } from "../repo/abi";
import { runAction } from "../repo/actions";
import { getPublicClient } from "../repo/clients";
import { PARTITION, REPO_RATE_BPS, TERM_DAYS } from "../repo/constants";
import { type Desk, completeSetup } from "../repo/desk";
import { transactionFee } from "../repo/mirror";
import { sendSignedTransaction } from "../repo/rpc";
import { bondData } from "../repo/setup";
import { execute } from "../repo/tx";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type Address, type Hex, encodeAbiParameters, encodeEventTopics, encodeFunctionData, keccak256 } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const signedFixture = "0x0102" as const;
const hash = keccak256(signedFixture);

function relay(events: string[]) {
  return {
    async sendRawTransaction() {
      events.push("submitted");
      return hash;
    },
    async waitForTransactionReceipt() {
      events.push("confirmed");
      return { transactionHash: hash, status: "success" as const, logs: [] };
    },
  };
}

test("the gate durably records the signed hash before the relay receives a transaction", async () => {
  const events: string[] = [];
  await sendSignedTransaction(signedFixture, relay(events), (id: Hex) => {
    assert.equal(id, hash);
    events.push("checkpointed");
  });
  assert.deepEqual(events, ["checkpointed", "submitted", "confirmed"]);
});

test("a failed gate checkpoint prevents the financial transaction from leaving the process", async () => {
  const events: string[] = [];
  await assert.rejects(
    sendSignedTransaction(signedFixture, relay(events), () => {
      throw Error("journal unavailable");
    }),
    /journal unavailable/,
  );
  assert.deepEqual(events, []);
});

const owner = "0x0000000000000000000000000000000000000001" as Address;
const borrower = "0x0000000000000000000000000000000000000002" as Address;
const transfer = { from: owner, to: borrower, value: 15n, data: "0x" as Hex };
const proof = { ...transfer, hash, nonce: 3, status: "success" as const, logs: [], block: 11n, fee: 2n };

test("accepted funding survives interruption before local confirmation and preserves the generated borrower", async t => {
  const { createGate, gateTransaction } = await import("./gate");
  const dir = mkdtempSync(join(tmpdir(), "gate-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "synthetic.json");
  let visible = false,
    sends = 0,
    generations = 0;
  const network = {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async (_address: Address, block: bigint) => (block === 10n ? 100n : 83n),
    proof: async () => {
      if (!visible) throw Error("not indexed");
      return proof;
    },
  };
  const invoke = async () => {
    const gate = createGate(file, owner, network);
    return gate.phase("setup", async () => {
      const key = gate.memo("borrower-fixture", () => String(++generations));
      const result = await gateTransaction(
        "fund",
        () => transfer,
        async checkpoint => {
          checkpoint!(hash, 3);
          sends++;
          if (!visible) throw Error("connection interrupted");
          return hash;
        },
        receipt => receipt.hash,
      );
      return { result, key, report: gate.evidence() };
    });
  };
  await assert.rejects(invoke, /pending|unconfirmed/i);
  await assert.rejects(invoke, /pending|unconfirmed/i);
  assert.equal(sends, 1);
  visible = true;
  const recovered = await invoke();
  assert.equal(recovered.result, hash);
  assert.equal(recovered.key, "1");
  assert.equal(generations, 1);
  assert.equal(sends, 1);
  assert.deepEqual(
    recovered.report.transactions.map(tx => [tx.id, tx.status, tx.fee, tx.value, tx.before, tx.after]),
    [["setup/fund", "success", "2", "15", "100", "83"]],
  );
});

test("a successful unrelated receipt cannot satisfy a gate effect", async () => {
  const { createGate, gateTransaction } = await import("./gate");
  const gate = createGate(undefined, owner, {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async () => 100n,
    proof: async () => ({ ...proof, to: owner }),
  });
  let sends = 0;
  const act = () =>
    gate.phase("setup", () =>
      gateTransaction(
        "fund",
        () => transfer,
        async checkpoint => {
          checkpoint!(hash, 3);
          sends++;
          return hash;
        },
        r => r.hash,
      ),
    );
  await assert.rejects(act, /match/i);
  await assert.rejects(act, /match/i);
  assert.equal(sends, 1);
});

test("the normal contract entry point recovers its completed effect before a now-invalid simulation", async t => {
  const { createGate, gateTransaction } = await import("./gate");
  const signer = privateKeyToAccount(generatePrivateKey());
  const data = encodeFunctionData({ abi: cashAbi, functionName: "transfer", args: [borrower, 15n] });
  const call = { from: signer.address, to: owner, value: 0n, data };
  const gate = createGate(undefined, signer.address, {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async () => 100n,
    proof: async () => ({ ...proof, ...call }),
  });
  const simulate = t.mock.method(getPublicClient(), "call", async () => {
    throw Error("already transferred");
  });
  await gate.phase("setup", async () => {
    await gateTransaction(
      "transfer",
      () => call,
      async checkpoint => {
        checkpoint!(hash, 3);
      },
      () => undefined,
    );
    const outcome = await execute({
      account: signer,
      action: "Transfer",
      to: owner,
      abi: cashAbi,
      functionName: "transfer",
      args: [borrower, 15n],
    });
    assert(outcome.ok);
    assert.equal(outcome.hash, hash);
  });
  assert.equal(simulate.mock.callCount(), 0);
});

test("the ATS factory request retains its original ISIN and dates across setup replay", async t => {
  const { createGate } = await import("./gate");
  let time = 2_000_000_000_000,
    seed = 0.2;
  t.mock.method(Date, "now", () => time);
  t.mock.method(Math, "random", () => seed);
  const gate = createGate(undefined, owner, {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async () => 100n,
    proof: async () => proof,
  });
  const request = () => gate.phase("setup", async () => bondData(owner, 1n, owner));
  const first = await request();
  time += 1_000_000;
  seed = 0.8;
  assert.deepEqual(await request(), first);
});

test("the funded clock survives spending below the initial balance and refuses an unfunded first run", async () => {
  const { createGate, admitGate } = await import("./gate");
  let balance = 60n,
    now = 100;
  const gate = createGate(undefined, owner, {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async () => balance,
    proof: async () => proof,
  });
  await assert.rejects(
    admitGate(gate, 100n, () => now),
    /balance|HBAR/i,
  );
  assert.equal(gate.evidence().started, null);
  balance = 100n;
  await admitGate(gate, 100n, () => now);
  now += 7200001;
  balance = 1n;
  await admitGate(gate, 100n, () => now);
  assert.equal(gate.evidence().started, 100);
});

test("the authenticated legacy setup route always directs owners to the durable CLI and never starts a second desk", async t => {
  const { POST } = await import("../../app/api/desk/setup/route");
  const saved = process.env.DEMO_ADMIN_TOKEN,
    go = process.env.OVERNIGHT_TESTNET_GO;
  t.after(() => {
    if (saved === undefined) delete process.env.DEMO_ADMIN_TOKEN;
    else process.env.DEMO_ADMIN_TOKEN = saved;
    if (go === undefined) delete process.env.OVERNIGHT_TESTNET_GO;
    else process.env.OVERNIGHT_TESTNET_GO = go;
  });
  process.env.DEMO_ADMIN_TOKEN = "synthetic-gate-route-token";
  process.env.OVERNIGHT_TESTNET_GO = "no";
  const read = t.mock.method(getPublicClient(), "getChainId", async () => {
    throw Error("unexpected chain access");
  });
  const req = () =>
    new Request("http://localhost/api/desk/setup", {
      method: "POST",
      headers: { "x-admin-token": "synthetic-gate-route-token" },
    });
  for (const res of await Promise.all([POST(req()), POST(req()), POST(req())])) {
    assert.equal(res.status, 409);
    assert.match(await res.text(), /gate/i);
  }
  assert.equal(read.mock.callCount(), 0);
});

function installDesk(t: import("node:test").TestContext) {
  const ownerKey = generatePrivateKey(),
    key = generatePrivateKey();
  const operator = privateKeyToAccount(ownerKey).address,
    actor = privateKeyToAccount(key).address;
  const before = [process.env.HEDERA_OPERATOR_KEY, process.env.HEDERA_OPERATOR_ID];
  t.after(() => {
    for (const [i, k] of ["HEDERA_OPERATOR_KEY", "HEDERA_OPERATOR_ID"].entries()) {
      if (before[i] === undefined) delete process.env[k];
      else process.env[k] = before[i];
    }
  });
  process.env.HEDERA_OPERATOR_KEY = ownerKey;
  process.env.HEDERA_OPERATOR_ID = "0.0.1";
  const entity = { address: owner, contractId: "0.0.8" };
  const desk: Desk = {
    operator,
    borrower: { address: actor, key, accountId: "0.0.2" },
    bill: entity,
    token: entity,
    stablecoin: entity,
    feed: entity,
    repo: entity,
    reserve: null,
    wallets: [],
    activeBorrower: actor,
    holdId: 7n,
    loanId: 8n,
  };
  completeSetup(desk);
  return desk;
}

test("a confirmed repayment recovers through runAction after the live loan has already closed", async t => {
  const { createGate, gateTransaction } = await import("./gate");
  const desk = installDesk(t);
  const intent = {
    from: desk.borrower.address,
    to: desk.repo.address,
    value: 0n,
    data: encodeFunctionData({ abi: repoAbi, functionName: "repay", args: [8n] }),
  };
  const gate = createGate(undefined, desk.operator, {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async () => 100n,
    proof: async () => ({ ...proof, ...intent }),
  });
  t.mock.method(getPublicClient(), "readContract", async () => ({ state: 2 }));
  const send = t.mock.method(getPublicClient(), "sendRawTransaction", async () => {
    throw Error("duplicate");
  });
  await gate.phase("repay", async () => {
    await gateTransaction(
      "repay",
      () => intent,
      async checkpoint => {
        checkpoint!(hash, 3);
      },
      () => undefined,
    );
    const r = await runAction({ type: "repay" });
    assert.equal(r.result, "SUCCESS");
    assert.equal(r.txHash, hash);
  });
  assert.equal(send.mock.callCount(), 0);
});

test("the gate reports the exact consensus parent fee separately from EVM gas, transfers and child fees", async () => {
  const timestamp = "1700000000.123456789";
  const fetcher: typeof fetch = async input => {
    if (String(input).includes("/contracts/results/")) return Response.json({ hash, timestamp });
    return Response.json({
      transactions: [
        { consensus_timestamp: timestamp, nonce: 1, charged_tx_fee: 100 },
        { consensus_timestamp: timestamp, nonce: 0, name: "ETHEREUMTRANSACTION", charged_tx_fee: 17 },
      ],
    });
  };
  assert.equal(await transactionFee(hash, fetcher), 170_000_000_000n);
  assert.equal(await transactionFee(hash, async () => new Response(null, { status: 404 })), null);
});

test("a second gate writer is refused and a clean handoff releases the operating-system lease", async t => {
  const { acquireGateLease } = await import("./gate");
  const dir = mkdtempSync(join(tmpdir(), "gate-lock-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "public-name.json");
  const release = await acquireGateLease(file);
  try {
    await assert.rejects(acquireGateLease(file), /another|occupied|writer/i);
  } finally {
    await release();
  }
  await (
    await acquireGateLease(file)
  )();
});

test("a delayed healthy-loan check never sends a liquidation even if the contract now allows it", async t => {
  const { createGate } = await import("./gate");
  const desk = installDesk(t);
  const gate = createGate(undefined, desk.operator, {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async () => 100n,
    proof: async () => proof,
  });
  const client = getPublicClient();
  const probe = t.mock.method(client, "call", async () => ({ data: "0x" }));
  const estimate = t.mock.method(client, "estimateGas", async () => {
    throw Error("would send liquidation");
  });
  const result = await gate.phase("healthy-liquidation", () => runAction({ type: "liquidate" }));
  assert.equal(result.result, "LiquidationAlreadyEligible");
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(estimate.mock.callCount(), 0);
  assert.equal(gate.evidence().transactions.length, 0);
});

test("borrower gas replenishment sends only a measured deficit and does not refill a replayed phase", async () => {
  const { createGate, gateTransaction, fundGateGas } = await import("./gate");
  let actorBalance = 4n,
    transfers = 0,
    amount = 0n;
  const gate = createGate(undefined, owner, {
    head: async () => ({ number: 11n, timestamp: 100n }),
    balance: async (account: Address) => (account === borrower ? actorBalance : 100n),
    proof: async () => ({ ...proof, value: amount }),
    fund: async (_actor: Address, value: bigint, checkpoint: (h: Hex, n: number) => void) => {
      amount = value;
      checkpoint(hash, 3);
      transfers++;
      actorBalance += value;
      return { ...proof, value };
    },
  });
  gate.memo("setup/borrower-address", () => borrower);
  const check = () =>
    gate.phase("repay", () =>
      gateTransaction(
        "approve",
        () => ({ ...transfer, from: borrower, to: owner }),
        async () => {
          await fundGateGas(borrower, 7n);
        },
        () => undefined,
      ),
    );
  await check();
  await check();
  assert.deepEqual([amount, actorBalance, transfers], [3n, 7n, 1]);
});

test("the gate entry point refuses before obtaining an operator or opening any files", async () => {
  const { runGate } = await import("./gate-run");
  let lookedUp = false;
  await assert.rejects(
    runGate({
      guard: async () => {
        throw Error("testnet signing disabled");
      },
      operator: async () => {
        lookedUp = true;
        return owner;
      },
    }),
    /signing disabled/,
  );
  assert.equal(lookedUp, false);
});

test("both real gate sequences retain their own receipts, hold observations and terminal replay", async t => {
  const { createGate, gateTransaction } = await import("./gate");
  const { driveGate } = await import("./gate-run");
  const desk = installDesk(t);
  desk.holdId = null;
  desk.loanId = null;
  const proofs = new Map<Hex, typeof proof>();
  const blocks = new Map<bigint, { balance: bigint; held: bigint }>();
  let block = 10n,
    held = 0n,
    balance = 20n,
    loanState = 0,
    id = 0n,
    sends = 0,
    publishes = 0;
  const gate = createGate(undefined, desk.operator, {
    head: async () => ({ number: block, timestamp: 100n }),
    balance: async () => 100n,
    proof: async h => proofs.get(h)!,
  });
  const act = async (request: ActionRequest) => {
    if (request.type === "liquidate" && loanState === 1 && sends === 7)
      return { ok: false, result: "NotLiquidatable", message: "synthetic simulation" };
    const method = {
      "restart-bill": "setMaturityTimestamp",
      shock: "setDiscountRate",
      pledge: "createHoldByPartition",
      open: "openLoan",
      repay: "repay",
      liquidate: "liquidate",
    }[request.type as "open"];
    if (!method) throw Error("unknown synthetic step");
    const bind = { from: owner, to: borrower, value: 0n, data: "0x" as Hex };
    const h = await gateTransaction(
      method,
      () => bind,
      async checkpoint => {
        const nonce = sends++;
        const next = ("0x" + (nonce + 1).toString(16).padStart(64, "0")) as Hex;
        checkpoint!(next, nonce);
        block++;
        if (request.type === "pledge") {
          held += 10n;
          balance -= 10n;
          desk.holdId = ++id;
        }
        if (request.type === "open") {
          desk.loanId = ++id;
          loanState = 1;
        }
        if (request.type === "repay") {
          held = 0n;
          balance += 10n;
          loanState = 2;
        }
        if (request.type === "liquidate") {
          held = 0n;
          loanState = 3;
        }
        blocks.set(block, { balance, held });
        proofs.set(next, { ...proof, ...bind, hash: next, nonce, block });
        return next;
      },
      p => p.hash,
    );
    return { ok: true, result: "SUCCESS", message: "confirmed", txHash: h };
  };
  const ops = {
    act,
    balances: async (_d: Desk, b: bigint) => blocks.get(b) ?? { balance, held },
    verifyLoan: async (_d: Desk, expected: number) => {
      assert.equal(loanState, expected);
    },
    save: () => {
      publishes++;
    },
  };
  await driveGate(gate, desk, ops);
  const report = gate.evidence(),
    count = sends,
    oldPublishes = publishes;
  assert.equal(count, 9);
  assert.equal(Object.keys(report.actions).length, 10);
  assert.equal(Object.keys(report.holds).length, 4);
  assert.deepEqual(
    Object.values(report.holds).map(b => [b.balance, b.held]),
    [
      ["20", "0"],
      ["10", "10"],
      ["20", "0"],
      ["10", "10"],
    ],
  );
  await driveGate(gate, desk, ops);
  assert.equal(sends, count);
  assert.equal(publishes, oldPublishes);
});

test("the recovered pledge uses its saved hold ID and verifies the exact live hold before exposing it", async t => {
  const { createGate, gateTransaction } = await import("./gate");
  const desk = installDesk(t);
  desk.loanId = null;
  desk.holdId = null;
  const hold = {
    amount: 10n,
    expirationTimestamp: 2000n,
    escrow: desk.repo.address,
    to: desk.operator,
    data: "0x" as Hex,
  };
  const intent = {
    from: desk.borrower.address,
    to: desk.bill.address,
    value: 0n,
    data: encodeFunctionData({
      abi: billAbi,
      functionName: "createHoldByPartition",
      args: [PARTITION, hold],
    }),
  };
  const gate = createGate(undefined, desk.operator, {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async () => 100n,
    proof: async () => ({ ...proof, ...intent }),
  });
  gate.memo("first-pledge/hold-expiry", () => "2000");
  gate.memo("first-pledge/hold-id", () => "7");
  let liveData = "0xbeef";
  t.mock.method(
    getPublicClient(),
    "readContract",
    async (spec: { blockNumber?: bigint; args: [{ holdId: bigint }] }) => {
      assert.equal(spec.args[0].holdId, 7n);
      if (spec.blockNumber !== 11n) throw Error("the live hold was consumed after mining");
      return [10n, 2000n, hold.escrow, hold.to, liveData, "0x", 0];
    },
  );
  const predict = t.mock.method(getPublicClient(), "simulateContract", async () => {
    throw Error("would predict the next ID");
  });
  await gate.phase("first-pledge", async () => {
    await gateTransaction(
      "createHoldByPartition",
      () => intent,
      async cp => {
        cp!(hash, 3);
      },
      () => undefined,
    );
    await assert.rejects(runAction({ type: "pledge", amount: "10" }), /confirmed hold/i);
    assert.equal(desk.holdId, null);
    liveData = "0x";
    assert.equal((await runAction({ type: "pledge", amount: "10" })).txHash, hash);
    assert.equal(desk.holdId, 7n);
  });
  assert.equal(predict.mock.callCount(), 0);
});

test("a resumed opening uses one matching LoanOpened event and never guesses from nextLoanId", async t => {
  const { createGate, gateTransaction } = await import("./gate");
  const desk = installDesk(t);
  desk.loanId = null;
  const units = 500_000n;
  const intent = {
    from: desk.operator,
    to: desk.repo.address,
    value: 0n,
    data: encodeFunctionData({
      abi: repoAbi,
      functionName: "openLoan",
      args: [desk.borrower.address, 7n, 10n, units, BigInt(REPO_RATE_BPS), BigInt(TERM_DAYS)],
    }),
  };
  const log = (loanId: bigint) => ({
    address: desk.repo.address,
    topics: encodeEventTopics({
      abi: repoAbi,
      eventName: "LoanOpened",
      args: { loanId, borrower: desk.borrower.address },
    }) as Hex[],
    data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [10n, 7n, units]),
  });
  let logs = [log(97n), log(98n)];
  const gate = createGate(undefined, desk.operator, {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async () => 100n,
    proof: async () => ({ ...proof, ...intent, logs }),
  });
  gate.memo("first-loan/open-hold", () => "7");
  gate.memo("first-loan/open-collateral", () => "10");
  const reads: string[] = [];
  t.mock.method(getPublicClient(), "readContract", async (spec: { functionName: string }) => {
    reads.push(spec.functionName);
    throw Error("a subsequent permissionless liquidation consumed the hold");
  });
  const probe = t.mock.method(getPublicClient(), "call", async () => {
    throw Error("already opened");
  });
  await gate.phase("first-loan", async () => {
    await gateTransaction(
      "openLoan",
      () => intent,
      async cp => {
        cp!(hash, 3);
      },
      () => undefined,
    );
    await assert.rejects(runAction({ type: "open", amount: "5000" }), /LoanOpened/);
    assert.equal(desk.loanId, null);
    logs = [log(97n)];
    assert.equal((await runAction({ type: "open", amount: "5000" })).txHash, hash);
    assert.equal(desk.loanId, 97n);
  });
  assert.equal(probe.mock.callCount(), 0);
  assert.deepEqual(reads, []);
});

test("report-only replay fills a late consensus fee without another financial send", async () => {
  const { createGate, gateTransaction } = await import("./gate");
  let fee: bigint | null = null,
    sends = 0;
  const gate = createGate(undefined, owner, {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async () => 100n,
    proof: async () => ({ ...proof, fee }),
  });
  await gate.phase("setup", () =>
    gateTransaction(
      "fund",
      () => transfer,
      async cp => {
        cp!(hash, 3);
        sends++;
      },
      () => undefined,
    ),
  );
  assert.equal(gate.evidence().transactions[0].fee, null);
  fee = 2n;
  await gate.reconcile(true);
  assert.equal(gate.evidence().transactions[0].fee, "2");
  assert.equal(sends, 1);
});

test("the two-hour funded deadline permits receipt recovery and prevents the next financial effect", async t => {
  const { createGate, admitGate, gateTransaction } = await import("./gate");
  let now = 1000,
    visible = false,
    sends = 0,
    preparations = 0;
  t.mock.method(Date, "now", () => now);
  const gate = createGate(undefined, owner, {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async () => 100n,
    proof: async () => {
      if (!visible) throw Error("receipt unavailable");
      return proof;
    },
  });
  await admitGate(gate, 100n);
  const first = () =>
    gate.phase("setup", () =>
      gateTransaction(
        "fund",
        () => transfer,
        async cp => {
          cp!(hash, 3);
          sends++;
        },
        r => r.hash,
      ),
    );
  await assert.rejects(first, /pending/i);
  now += 2 * 60 * 60 * 1000;
  visible = true;
  assert.equal(await first(), hash);
  await assert.rejects(
    gate.phase("setup", () =>
      gateTransaction(
        "missing",
        () => transfer,
        async () => {
          preparations++;
        },
        () => undefined,
      ),
    ),
    /escrow fallback/i,
  );
  assert.deepEqual([sends, preparations], [1, 0]);
});

test("a deadline crossed during gas preparation stops the final checkpoint and broadcast", async t => {
  const { createGate, admitGate, gateTransaction } = await import("./gate");
  let now = 1000,
    sends = 0;
  t.mock.method(Date, "now", () => now);
  const gate = createGate(undefined, owner, {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async () => 100n,
    proof: async () => proof,
  });
  await admitGate(gate, 100n);
  await assert.rejects(
    gate.phase("setup", () =>
      gateTransaction(
        "fund",
        () => transfer,
        async cp => {
          now += 2 * 60 * 60 * 1000;
          cp!(hash, 3);
          sends++;
        },
        () => undefined,
      ),
    ),
    /escrow fallback/i,
  );
  assert.equal(sends, 0);
  assert.equal(gate.evidence().transactions.length, 0);
});

test("the borrower's action expense starts after its separate, journalled gas top-up", async () => {
  const { createGate, gateTransaction, fundGateGas } = await import("./gate");
  const actionHash = keccak256("0x03");
  const topup = { ...proof, value: 3n };
  const action = { ...proof, from: borrower, to: owner, value: 0n, hash: actionHash, nonce: 6, block: 12n };
  let block = 10n;
  const gate = createGate(undefined, owner, {
    head: async () => ({ number: block, timestamp: 100n }),
    balance: async (who, b) => (who === borrower ? (b === 10n ? 4n : b === 11n ? 7n : 6n) : 100n),
    proof: async h => (h === actionHash ? action : topup),
    fund: async (_to, _value, cp) => {
      cp(hash, 3);
      block = 11n;
      return topup;
    },
  });
  gate.memo("setup/borrower-address", () => borrower);
  await gate.phase("repay", () =>
    gateTransaction(
      "repay",
      () => action,
      async cp => {
        await fundGateGas(borrower, 7n);
        cp!(actionHash, 6);
        block = 12n;
      },
      () => undefined,
    ),
  );
  const row = gate.evidence().transactions.find(t => t.hash === actionHash)!;
  assert.deepEqual([row.beforeBlock, row.before, row.after], ["11", "7", "6"]);
});

test("the actual CLI exits in a clean directory when owner authorization is absent", t => {
  const dir = mkdtempSync(join(tmpdir(), "gate-cli-off-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../../scripts/gate.ts", import.meta.url));
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const result = spawnSync(process.execPath, ["--import", tsx, cli], {
    cwd: dir,
    encoding: "utf8",
    windowsHide: true,
    env: {
      NODE_ENV: "test",
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      OVERNIGHT_TESTNET_GO: "no",
      TSX_TSCONFIG_PATH: fileURLToPath(new URL("../../tsconfig.json", import.meta.url)),
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Testnet signing requires OVERNIGHT_TESTNET_GO=yes/);
  const wrongChain = spawnSync(
    process.execPath,
    [
      "--import",
      tsx,
      "--eval",
      'globalThis.fetch = async () => Response.json({jsonrpc:"2.0",id:1,result:"0x1"}); require(process.argv[1]);',
      cli,
    ],
    {
      cwd: dir,
      encoding: "utf8",
      windowsHide: true,
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        OVERNIGHT_TESTNET_GO: "yes",
        TSX_TSCONFIG_PATH: fileURLToPath(new URL("../../tsconfig.json", import.meta.url)),
      },
    },
  );
  assert.equal(wrongChain.status, 1);
  assert.match(wrongChain.stderr, /Testnet signing requires Hedera chain 296/);
});

test("a resumed opening keeps its accepted approval and simulates only the outstanding loan", async t => {
  const { createGate, gateTransaction } = await import("./gate");
  const desk = installDesk(t);
  desk.loanId = null;
  const data = encodeFunctionData({ abi: cashAbi, functionName: "approve", args: [desk.repo.address, 500_000n] });
  const approved = { from: desk.operator, to: desk.token.address, data, value: 0n };
  const gate = createGate(undefined, desk.operator, {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async () => 100n,
    proof: async () => ({ ...proof, ...approved }),
  });
  const client = getPublicClient(),
    simulations: Hex[] = [],
    estimates: Hex[] = [];
  t.mock.method(client, "readContract", async () => [10n, 2000n, desk.repo.address, desk.operator]);
  t.mock.method(client, "call", async (req: { data: Hex }) => {
    simulations.push(req.data);
    return { data: "0x" };
  });
  t.mock.method(client, "estimateGas", async (req: { data: Hex }) => {
    estimates.push(req.data);
    throw Error("synthetic stop before the new loan");
  });
  t.mock.method(client, "sendRawTransaction", async () => {
    throw Error("unexpected send");
  });
  await gate.phase("first-loan", async () => {
    await gateTransaction(
      "approve",
      () => approved,
      async cp => {
        cp!(hash, 3);
      },
      () => undefined,
    );
    assert.equal((await runAction({ type: "open", amount: "5000" })).ok, false);
  });
  const openData = encodeFunctionData({
    abi: repoAbi,
    functionName: "openLoan",
    args: [desk.borrower.address, 7n, 10n, 500_000n, BigInt(REPO_RATE_BPS), BigInt(TERM_DAYS)],
  });
  assert.deepEqual(estimates, [openData]);
  assert(!simulations.includes(data));
  assert.deepEqual(
    gate.evidence().transactions.map(t => t.id),
    ["first-loan/approve"],
  );
  assert.equal(gate.db.read().values["first-loan/open-hold"], "7");
  assert.equal(gate.db.read().values["first-loan/open-collateral"], "10");
});

test("an interrupted desk publication repairs the original pledge from its durable phase before the next loan", async t => {
  const { createGate, gateTransaction } = await import("./gate");
  const { driveGate, restoreGateDesk } = await import("./gate-run");
  const { readPrivateFile, writePrivateFile } = await import("../../../ens/src/private-file");
  const dir = mkdtempSync(join(tmpdir(), "gate-publication-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "synthetic-pledge.json"),
    deskFile = join(dir, "synthetic-desk.json");
  const seed = installDesk(t);
  seed.holdId = null;
  seed.loanId = null;
  const network = {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async () => 100n,
    proof: async () => proof,
  };
  const gate = createGate(file, seed.operator, network);
  writePrivateFile(deskFile, JSON.stringify(seed));
  const desk = restoreGateDesk(gate, deskFile, seed.operator).desk!;
  gate.db.update(s => {
    s.values.desk = JSON.stringify(desk);
    for (const phase of ["restart-bill", "normal-rate"]) s.actions[phase] = { result: "SUCCESS", hash };
  });
  let sends = 0;
  await assert.rejects(
    driveGate(gate, desk, {
      act: async () => {
        const txHash = await gateTransaction(
          "createHoldByPartition",
          () => transfer,
          async cp => {
            cp!(hash, 3);
            sends++;
            return hash;
          },
          r => r.hash,
        );
        desk.holdId = 7n;
        return { ok: true, result: "SUCCESS", message: "confirmed", txHash };
      },
      balances: async (_desk, b) => ({ balance: b === 10n ? 20n : 10n, held: b === 10n ? 0n : 10n }),
      verifyLoan: async () => assert.fail("unexpected loan"),
      save: () => {
        throw Error("synthetic disk interruption");
      },
    }),
    /synthetic disk interruption/,
  );
  assert.equal(JSON.parse(readPrivateFile(deskFile)).holdId, null);
  const reopened = createGate(file, seed.operator, network),
    restored = restoreGateDesk(reopened, deskFile, seed.operator).desk!;
  assert.equal(restored.holdId, 7n);
  assert.equal(JSON.parse(readPrivateFile(deskFile)).holdId, "7");
  await assert.rejects(
    driveGate(reopened, restored, {
      act: async req => {
        assert.equal(req.type, "open");
        throw Error("next loan reached");
      },
      balances: async () => assert.fail("duplicate pledge"),
      verifyLoan: async () => assert.fail("unexpected loan verification"),
      save: () => assert.fail("duplicate phase publication"),
    }),
    /next loan reached/,
  );
  assert.equal(sends, 1);
  const altered = JSON.parse(readPrivateFile(deskFile));
  altered.holdId = "99";
  writePrivateFile(deskFile, JSON.stringify(altered));
  assert.throws(() => restoreGateDesk(reopened, deskFile, seed.operator), /diverged/i);
});

test("a false ATS prediction records no hold ID and never reaches the pledge send", async t => {
  const { createGate } = await import("./gate");
  const desk = installDesk(t);
  desk.loanId = null;
  desk.holdId = null;
  const gate = createGate(undefined, desk.operator, {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async () => 100n,
    proof: async () => proof,
  });
  const client = getPublicClient();
  t.mock.method(client, "simulateContract", async () => ({ result: [false, 0n] }));
  const preflight = t.mock.method(client, "call", async () => {
    throw Error("unexpected execution preflight");
  });
  const send = t.mock.method(client, "sendRawTransaction", async () => {
    throw Error("unexpected submission");
  });
  const reply = await gate.phase("first-pledge", () => runAction({ type: "pledge", amount: "10" }));
  assert.equal(reply.result, "HoldPredictionRefused");
  assert.equal(gate.db.read().values["first-pledge/hold-id"], undefined);
  assert.equal(desk.holdId, null);
  assert.equal(preflight.mock.callCount(), 0);
  assert.equal(send.mock.callCount(), 0);
});

test("an ATS balance that still counts held bills keeps its raw measurements and blocks further loans on replay", async t => {
  const { createGate, gateTransaction } = await import("./gate");
  const { driveGate } = await import("./gate-run");
  const desk = installDesk(t);
  const gate = createGate(undefined, desk.operator, {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async () => 100n,
    proof: async () => proof,
  });
  gate.db.update(s => {
    for (const phase of ["restart-bill", "normal-rate"]) s.actions[phase] = { result: "SUCCESS", hash };
  });
  let sends = 0,
    loans = 0;
  const ops = {
    act: async (req: ActionRequest) => {
      if (req.type !== "pledge") {
        loans++;
        throw Error("a subsequent loan was attempted");
      }
      const txHash = await gateTransaction(
        "createHoldByPartition",
        () => transfer,
        async cp => {
          cp!(hash, 3);
          sends++;
          return hash;
        },
        r => r.hash,
      );
      return { ok: true, result: "SUCCESS", message: "confirmed", txHash };
    },
    balances: async (_d: Desk, b: bigint) => ({ balance: 20n, held: b === 10n ? 0n : 10n }),
    verifyLoan: async () => assert.fail("unexpected loan"),
    save: () => {},
  };
  await assert.rejects(driveGate(gate, desk, ops), /balanceOf.*includes held bills/i);
  const { actions, holds, finished } = gate.evidence();
  assert.equal(actions["first-pledge"], undefined);
  assert.equal(finished, null);
  assert.deepEqual(
    Object.values(holds).map(s => [s.block, s.balance, s.held]),
    [
      ["10", "20", "0"],
      ["11", "20", "10"],
    ],
  );
  await assert.rejects(driveGate(gate, desk, ops), /balanceOf.*includes held bills/i);
  // An older journal may already have called this pledge successful.
  gate.db.update(s => {
    s.actions["first-pledge"] = { result: "SUCCESS", hash };
  });
  await assert.rejects(driveGate(gate, desk, ops), /balanceOf.*includes held bills/i);
  assert.deepEqual([sends, loans], [1, 0]);
});
