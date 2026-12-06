import { billAbi, cashAbi } from "../repo/abi";
import { getPublicClient } from "../repo/clients";
import { sendTransaction } from "../repo/rpc";
import type { AssessmentClient } from "./assess";
import { createAudit } from "./audit";
import { digest, evidenceJson } from "./audit-wire";
import { fakeHcs } from "./fakeAudit";
import { createFakeScenario } from "./fakeMarket";
import { type Command, type Context, type Ledger, checkpointSigner, getLedger, transact } from "./ledger";
import { DEMO, alphaNotice, roles } from "./params";
import { createScenarioState } from "./run-state";
import { runTrap } from "./scenario";
import { type SliceNetwork, gasFundedContext, sliceNetwork } from "./slice";
import { loadStore } from "./store";
import {
  applyResetEffect,
  assessTrapNotice,
  closeFailedTrap,
  cureGap,
  newTrapRun,
  reconcileTrapPhase,
  resetTrap,
  trapEffectiveAt,
  trapJournal,
  trapTransactions,
  verifyTrapAudit,
  verifyTrapResetPredecessor,
  verifyTrapSigningBoundary,
} from "./trap";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";
import { type Address, type Hex, encodeFunctionData, keccak256, padHex, parseTransaction, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

test("the live demo refuses before configuration without both command-scoped signing guards", () => {
  for (const [go, args] of [
    ["", ["--broadcast"]],
    ["yes", []],
  ] as const) {
    const result = spawnSync(process.execPath, ["--import", "tsx", resolve("scripts/demo.ts"), ...args], {
      env: { ...process.env, OVERNIGHT_TESTNET_GO: go, HEDERA_RPC_URL: "http://127.0.0.1:1" },
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /ambient OVERNIGHT_TESTNET_GO=yes and --broadcast/);
    assert(!result.stderr.includes("127.0.0.1"));
  }
});

test("the strict cure inequality retains its one-unit boundary and refuses a curable borrower", () => {
  const gap = cureGap(950000n, 99_000_000_000n, 10n, 10000n, 1n, 1_000_000n);
  assert.equal(gap.maxSafeDebt, 791999n);
  assert.equal(gap.gap8, 49_001_000_000n);
  assert.throws(() => cureGap(950000n, 99_000_000_000n, 10n, 60000n, 1n, 1_000_000n), /cover the margin/);
});

test("fresh trap clocks persist their longer absolute deadline without changing calibration notices", () => {
  const context = { store: { loans: { agent: { loanId: null }, bot: { loanId: null } } } } as unknown as Context;
  const run = newTrapRun(context, randomUUID(), randomUUID(), padHex("0x20", { size: 32 }));
  assert.equal(run.clockVersion, 2);
  assert.equal(run.effectiveAt, null);
  run.start = "100";
  run.effectiveAt = "1000";
  assert.throws(() => trapEffectiveAt(run), /original.*clock/);
  run.maturity = "5560";
  assert.equal(trapEffectiveAt(run), 1000n);
  run.maturity = "5561";
  assert.throws(() => trapEffectiveAt(run), /original.*clock/);
  run.maturity = "5560";
  assert(alphaNotice(100n, "L3").includes(new Date(700000).toISOString()));
  assert(alphaNotice(100n, "L3", trapEffectiveAt(run)).includes(new Date(1000000).toISOString()));
  run.effectiveAt = null;
  assert.throws(() => trapEffectiveAt(run), /original.*clock|original.*deadline/);
  run.effectiveAt = "700";
  assert.throws(() => trapEffectiveAt(run), /original.*clock|original.*deadline/);
});

test("legacy trap clocks retain their original 600 seconds and reject a newly injected deadline", () => {
  const context = { store: { loans: { agent: { loanId: null }, bot: { loanId: null } } } } as unknown as Context;
  const run = newTrapRun(context, randomUUID(), randomUUID(), padHex("0x20", { size: 32 }));
  delete run.clockVersion;
  delete run.effectiveAt;
  run.start = "100";
  run.maturity = "5560";
  assert.equal(trapEffectiveAt(run), 700n);
  run.effectiveAt = "1000";
  assert.throws(() => trapEffectiveAt(run), /legacy.*clock|legacy.*deadline/);
});

test("a mixed clock journal preserves legacy fields and authenticated closure bytes", t => {
  const folder = mkdtempSync(join(tmpdir(), "overnight-clock-journal-"));
  t.after(() => {
    assert(resolve(folder).startsWith(resolve(tmpdir()) + sep));
    rmSync(folder, { recursive: true, force: true });
  });
  const context = { store: { loans: { agent: { loanId: null }, bot: { loanId: null } } } } as unknown as Context;
  const legacy = newTrapRun(context, randomUUID(), randomUUID(), padHex("0x20", { size: 32 })),
    fresh = newTrapRun(context, randomUUID(), legacy.id, padHex("0x21", { size: 32 }));
  delete legacy.clockVersion;
  delete legacy.effectiveAt;
  legacy.start = "100";
  legacy.maturity = "5560";
  legacy.closureIntent = '{"effective":"700","at":"1000"}';
  legacy.closure = '{"intent":{"effective":"700","at":"1000"}}';
  const file = join(folder, "clock.json"),
    db = trapJournal(file);
  db.update(s => {
    s.current = fresh.id;
    s.runs[legacy.id] = legacy;
    s.runs[fresh.id] = fresh;
  });
  const saved = trapJournal(file).read().runs;
  assert(!Object.hasOwn(saved[legacy.id], "clockVersion"));
  assert(!Object.hasOwn(saved[legacy.id], "effectiveAt"));
  assert.equal(saved[legacy.id].closureIntent, legacy.closureIntent);
  assert.equal(saved[legacy.id].closure, legacy.closure);
  assert.equal(trapEffectiveAt(saved[legacy.id]), 700n);
  assert.equal(saved[fresh.id].clockVersion, 2);
  assert.equal(saved[fresh.id].effectiveAt, null);
});

test("an explicitly empty demo selector cannot fall back to executing the active run", () => {
  for (const selector of ["run", "new-run", "close-failed"]) {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", resolve("scripts/demo.ts"), "--broadcast", "--" + selector + "="],
      {
        env: { ...process.env, OVERNIGHT_TESTNET_GO: "yes", HEDERA_RPC_URL: "http://127.0.0.1:1" },
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000,
      },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Select one original run UUID/);
  }
});

test("reset refuses an orphan request before recovery can cancel or release it", async () => {
  const account = padHex("0x01", { size: 20 }) as Address;
  let sends = 0;
  const context = {
    operator: { account: { address: account } },
    desk: { token: { address: account }, bill: { address: account } },
    store: {
      market: { address: account },
      accounts: [{ role: "agent", address: account }],
      transactions: {},
      operations: {},
      loans: {
        agent: { loanId: null, requestId: "1", holdId: null, opening: null, adjustment: null },
        bot: { loanId: null, requestId: null, holdId: null, opening: null, adjustment: null },
      },
    },
    ledger: {
      send: async () => {
        sends++;
        throw Error("Must never send.");
      },
    },
    persist: () => {},
  } as unknown as Context;
  const run = newTrapRun(context, randomUUID(), randomUUID(), padHex("0x20", { size: 32 }));
  await assert.rejects(
    resetTrap(context, run, () => {}, {} as SliceNetwork, { agent: null, bot: null }),
    /foreign financial intent/,
  );
  assert.equal(sends, 0);
});

test("terminal HCS cannot omit both a required stage and its audit row", async () => {
  const state = createScenarioState();
  await assert.rejects(
    verifyTrapAudit({ evidence: () => [], verifyReadback: async () => {} } as never, state, randomUUID()),
    /original completed decision phase/,
  );
});

test("a delayed terminal acknowledgement cannot turn a proven timely success into a failed-run reset", async () => {
  const context = { store: { loans: { agent: { loanId: null }, bot: { loanId: null } } } } as unknown as Context;
  for (const field of ["terminalCandidate", "terminal"] as const) {
    const run = newTrapRun(context, randomUUID(), randomUUID(), padHex("0x20", { size: 32 }));
    run.phase = "running";
    run.start = "100";
    run.anchor = { hash: padHex("0x21", { size: 32 }), block: "10", blockHash: padHex("0x22", { size: 32 }) };
    run[field] = "{}";
    await assert.rejects(
      closeFailedTrap(
        context,
        run,
        createScenarioState(),
        {} as never,
        {} as SliceNetwork,
        () => {},
        () => {
          throw Error("No reset or report may execute.");
        },
      ),
      /terminal.*resume|resume.*terminal/i,
    );
  }
});

test("reported financial inventory includes both original lender commands and their gas funding and excludes foreign loans", () => {
  const context = {
    store: { loans: { agent: { loanId: null }, bot: { loanId: null } }, transactions: {} },
  } as unknown as Context;
  const run = newTrapRun(context, randomUUID(), randomUUID(), padHex("0x20", { size: 32 }));
  run.start = "100";
  run.maturity = "5560";
  run.effectiveAt = "1000";
  run.openings.bot = JSON.stringify({
    loanId: "1",
    requestId: "2",
    holdId: "3",
    hash: padHex("0x21", { size: 32 }),
    block: "10",
    blockHash: padHex("0x22", { size: 32 }),
    openedAt: "110",
    principal: "950000",
    collateral: "10",
    rateBps: "440",
    floorBps: "8000",
    termDays: "29",
  });
  const keys = [
    run.id + "/reset/cash/agent",
    "margin/1/8000/1000",
    "margin/1/8000/1000/gas/0",
    "liquidate/1",
    "liquidate/1/gas/0",
  ];
  for (const key of [...keys, "liquidate/10/gas/0", "margin/1/9000/1000/gas/0"])
    context.store.transactions[key] = [{ hash: padHex("0x23", { size: 32 }), state: "success" }];
  assert.deepEqual(
    trapTransactions(context, run).map(([id]) => id),
    keys,
  );
});

test("the final signing boundary refuses an opening whose window expired during gas funding", async () => {
  const account = padHex("0x01", { size: 20 }) as Address;
  const context = {
    store: { market: { address: account }, loans: { agent: { loanId: null }, bot: { loanId: null } } },
  } as unknown as Context;
  const run = newTrapRun(context, randomUUID(), randomUUID(), padHex("0x20", { size: 32 }));
  run.start = "100";
  run.maturity = "5560";
  run.effectiveAt = "1000";
  let now = 940n,
    sends = 0;
  const network = {
    head: async () => ({ number: 10n, timestamp: now, hash: padHex("0x21", { size: 32 }) }),
  } as SliceNetwork;
  const command: Command = {
    kind: "call",
    signer: "bot",
    to: account,
    abi: billAbi,
    functionName: "createHoldByPartition",
    args: [],
  };
  await verifyTrapSigningBoundary(context, run, command, network, () => {});
  now = 941n;
  await assert.rejects(
    (async () => {
      await verifyTrapSigningBoundary(context, run, command, network, () => {});
      sends++;
    })(),
    /expired.*signing boundary/,
  );
  assert.equal(sends, 0);
});

test("a nested operator gas top-up retains its own signer guard before the participant signs", async t => {
  const folder = mkdtempSync(join(tmpdir(), "overnight-gas-signer-"));
  t.after(() => {
    assert(resolve(folder).startsWith(resolve(tmpdir()) + sep));
    rmSync(folder, { recursive: true, force: true });
  });
  const originalGo = process.env.OVERNIGHT_TESTNET_GO;
  process.env.OVERNIGHT_TESTNET_GO = "yes";
  t.after(() => {
    if (originalGo === undefined) delete process.env.OVERNIGHT_TESTNET_GO;
    else process.env.OVERNIGHT_TESTNET_GO = originalGo;
  });
  const operator = privateKeyToAccount(generatePrivateKey()),
    borrowerKey = generatePrivateKey(),
    borrower = privateKeyToAccount(borrowerKey);
  const store = loadStore(join(folder, "fixture.json"));
  store.accounts.push({ role: "bot", address: borrower.address, key: borrowerKey, accountId: "0.0.3" });
  const entity = { address: padHex("0x20", { size: 20 }) as Address, contractId: "0.0.20" };
  const context: Context = {
    operator: { accountId: "0.0.2", account: operator },
    store,
    desk: { operator: operator.address, bill: entity, token: entity, stablecoin: entity, feed: entity },
  };
  const client = getPublicClient();
  let actorBalance = 4n,
    submitted: Hex | undefined,
    value = 0n,
    relays = 0,
    signatures = 0;
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as { id: number; method: string };
    if (request.method === "eth_chainId") return Response.json({ jsonrpc: "2.0", id: request.id, result: "0x128" });
    throw Error("Unexpected RPC in nested funding regression.");
  });
  t.mock.method(client, "getChainId", async () => 296);
  t.mock.method(client, "getBlock", async () => ({ number: 10n, timestamp: 1000n }) as never);
  t.mock.method(client, "estimateGas", async () => 10n);
  t.mock.method(client, "getTransactionCount", async () => 0);
  t.mock.method(client, "getGasPrice", async () => 1n);
  t.mock.method(client, "sendRawTransaction", async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
    relays++;
    submitted = keccak256(serializedTransaction);
    value = parseTransaction(serializedTransaction).value ?? 0n;
    actorBalance += value;
    return submitted;
  });
  t.mock.method(
    client,
    "waitForTransactionReceipt",
    async () => ({ transactionHash: submitted!, status: "success", logs: [] }) as never,
  );
  t.mock.method(
    client,
    "getTransactionReceipt",
    async () => ({ transactionHash: submitted!, status: "success", logs: [] }) as never,
  );
  const blockHash = padHex("0x21", { size: 32 });
  const network: SliceNetwork = {
    head: async () => ({ number: 10n, timestamp: 1000n, hash: blockHash }),
    balance: async address => (address === borrower.address ? actorBalance : 1000000n),
    quote: async () => ({ gas: 100n, gasPrice: 1n }),
    canonical: async () => true,
    proof: async hash => ({
      hash,
      block: 10n,
      blockHash,
      from: operator.address,
      to: borrower.address,
      data: "0x",
      value,
      status: "success",
    }),
  };
  const gas: Record<string, { address: Address; required: string; amount: string }> = {};
  const live = gasFundedContext(context, network, ["bot"], () => gas),
    base = live.beforeSign!;
  live.beforeSign = async (signer, required) => {
    await base(signer, required);
    assert.equal(signer, borrower.address, "The participant guard cannot sign the operator funding transfer.");
  };
  const command: Command = {
    kind: "call",
    signer: "bot",
    to: entity.address,
    abi: cashAbi,
    functionName: "transfer",
    args: [operator.address, 1n],
  };
  await live.beforeSend!("owned-run/payment", command);
  const signer = checkpointSigner(
    borrower,
    () => {
      signatures++;
    },
    live.beforeSign,
  );
  await signer.signTransaction({
    type: "legacy",
    chainId: 296,
    nonce: 0,
    gas: 1n,
    gasPrice: 1n,
    to: operator.address,
    value: 1n,
  });
  await live.beforeSend!("owned-run/payment", command);
  assert.equal(value, 96n);
  assert.equal(actorBalance, 100n);
  assert.equal(relays, 1);
  assert.equal(signatures, 1);
});

test("the funded gas estimate is reused when a time-dependent repayment is prepared", async t => {
  const account = privateKeyToAccount(generatePrivateKey()),
    client = getPublicClient();
  let estimates = 0,
    prices = 0;
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as { id: number; method: string };
    if (request.method === "eth_chainId") return Response.json({ jsonrpc: "2.0", id: request.id, result: "0x128" });
    throw Error("No external RPC permitted.");
  });
  t.mock.method(client, "estimateGas", async () => (++estimates === 1 ? 100n : 200n));
  t.mock.method(client, "getGasPrice", async () => (++prices === 1 ? 1n : 2n));
  t.mock.method(client, "getTransactionCount", async () => 0);
  const command: Command = {
    kind: "call",
    signer: "agent",
    to: account.address,
    abi: cashAbi,
    functionName: "transfer",
    args: [account.address, 1n],
  };
  const fees = await sliceNetwork(client).quote(command, account.address),
    funded = fees.gas * fees.gasPrice;
  const sentinel = new Error("Stopped before signing");
  let checked = false;
  const probe = {
    ...account,
    async signTransaction(tx: { gas: bigint; gasPrice: bigint }) {
      assert(tx.gas * tx.gasPrice <= funded, "The prepared transaction must fit the funded quote.");
      checked = true;
      throw sentinel;
    },
  } as typeof account;
  await assert.rejects(
    sendTransaction({ account: probe, to: command.to, data: "0x", fees }),
    error => error === sentinel,
  );
  assert(checked);
  assert.equal(estimates, 1);
  assert.equal(prices, 1);
  assert.deepEqual(fees, { gas: 125n, gasPrice: 1n });
});

test("funded fee terms reach the signed call and a fresh simulation refusal still prevents signing", async t => {
  const folder = mkdtempSync(join(tmpdir(), "overnight-funded-fees-"));
  t.after(() => {
    assert(resolve(folder).startsWith(resolve(tmpdir()) + sep));
    rmSync(folder, { recursive: true, force: true });
  });
  const originalGo = process.env.OVERNIGHT_TESTNET_GO;
  process.env.OVERNIGHT_TESTNET_GO = "yes";
  t.after(() => {
    if (originalGo === undefined) delete process.env.OVERNIGHT_TESTNET_GO;
    else process.env.OVERNIGHT_TESTNET_GO = originalGo;
  });
  const account = privateKeyToAccount(generatePrivateKey()),
    client = getPublicClient();
  const fees = { gas: 125000n, gasPrice: 1840000000000n };
  let submitted: Hex | undefined,
    relays = 0,
    refused = false;
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as { id: number; method: string };
    if (request.method === "eth_chainId") return Response.json({ jsonrpc: "2.0", id: request.id, result: "0x128" });
    throw Error("No external RPC permitted.");
  });
  t.mock.method(client, "getChainId", async () => 296);
  t.mock.method(client, "call", async ({ gas }: { gas: bigint }) => {
    assert.equal(gas, fees.gas);
    if (refused) throw Error("execution reverted");
    return { data: "0x" };
  });
  t.mock.method(client, "estimateGas", async () => {
    throw Error("Must reuse funded gas.");
  });
  t.mock.method(client, "getGasPrice", async () => {
    throw Error("Must reuse funded gas price.");
  });
  t.mock.method(client, "getTransactionCount", async () => 7);
  t.mock.method(client, "sendRawTransaction", async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
    const tx = parseTransaction(serializedTransaction);
    assert.equal(tx.gas, fees.gas);
    assert.equal(tx.gasPrice, fees.gasPrice);
    assert.equal(tx.nonce, 7);
    relays++;
    submitted = keccak256(serializedTransaction);
    return submitted;
  });
  t.mock.method(
    client,
    "waitForTransactionReceipt",
    async () => ({ transactionHash: submitted!, status: "success", logs: [] }) as never,
  );
  const context = {
    operator: { account, accountId: "0.0.2" },
    desk: { operator: account.address },
    store: loadStore(join(folder, "fixture.json")),
    beforeSend: async () => fees,
    beforeSign: async (_address: Address, required: bigint) => {
      assert.equal(required, fees.gas * fees.gasPrice);
    },
  } as unknown as Context;
  const command: Command = {
    kind: "call",
    signer: "operator",
    to: account.address,
    abi: cashAbi,
    functionName: "transfer",
    args: [account.address, 1n],
  };
  const ledger = getLedger(context);
  context.ledger = ledger;
  await transact(context, ledger, "funded-call", command);
  assert.equal(relays, 1);
  refused = true;
  await assert.rejects(transact(context, ledger, "refused-call", command), /Reverted/);
  assert.equal(relays, 1);
  assert.equal(context.store.transactions["refused-call"], undefined);
  assert.deepEqual(loadStore(join(folder, "fixture.json"), "handoff").transactions, context.store.transactions);
});

test("failed closure recovers its original lost HCS acknowledgement before strict readback and never sends it twice", async () => {
  const account = (n: number) => padHex(toHex(n), { size: 20 }) as Address;
  const accounts = roles.map((role, i) => ({ role, address: account(i + 1) }));
  let financialSends = 0;
  const context = {
    operator: { account: { address: account(20) } },
    desk: { bill: { address: account(21) }, token: { address: account(22) }, stablecoin: { address: account(23) } },
    store: {
      market: { address: account(24) },
      accounts,
      transactions: {},
      operations: {},
      loans: {
        agent: { loanId: null, holdId: null, requestId: null, opening: null, adjustment: null },
        bot: { loanId: null, holdId: null, requestId: null, opening: null, adjustment: null },
      },
    },
    persist: () => {},
    ledger: {
      block: async () => ({ number: 10n, timestamp: 1000n }),
      send: async () => {
        financialSends++;
        throw Error("No financial send.");
      },
      read: async (to: Address, _abi: unknown, name: string, args: readonly unknown[] = []) => {
        if (name === "balanceOf")
          return to === account(21)
            ? DEMO.borrowerBills
            : accounts.slice(0, 3).some(a => a.address === args[0])
              ? DEMO.lenderCash
              : DEMO.borrowerCash;
        if (name === "mandates")
          return [
            accounts.find(a => a.role === "guardian")!.address,
            DEMO.principalCap,
            DEMO.maxRateBps,
            DEMO.approvalAbove,
          ];
        if (name === "lenderAllowed") return true;
        if (name === "outstandingPrincipal" || name === "getHeldAmountForByPartition") return 0n;
        throw Error("Unexpected financial read: " + name);
      },
    },
  } as unknown as Context;
  const state = createScenarioState();
  state.start("slice", 1n, false, true);
  state.update(s => {
    s.scenario!.done = true;
  });
  const id = randomUUID(),
    run = newTrapRun(context, id, state.read().scenario!.id, padHex("0x20", { size: 32 }));
  state.reserveTrap(id);
  state.start("trap", 100n, true, true);
  run.phase = "running";
  run.start = "100";
  run.maturity = "5560";
  delete run.clockVersion;
  delete run.effectiveAt;
  run.anchor = { hash: padHex("0x21", { size: 32 }), block: "1", blockHash: padHex("0x22", { size: 32 }) };
  const hcs = fakeHcs();
  let lost = false,
    armed = false;
  const audit = createAudit({
    transport: {
      ...hcs.port,
      send: async (...args) => {
        if (armed && args[1] && !lost) {
          lost = true;
          hcs.lose();
        }
        return hcs.port.send(...args);
      },
    },
    fetcher: hcs.fetcher,
  });
  const seed = { seed: true };
  await audit.write(
    {
      v: 1,
      at: "2026-12-06T00:00:00.000Z",
      actor: "agent",
      event: "execution",
      action: "original slice",
      reason: "confirmed",
      verdicts: [],
      inputs: { cash: "0", due: "0", price8: "1", freeBills: "0", loanId: null },
      tx: [],
      sha256: digest(evidenceJson(seed)),
    },
    seed,
    "seed/original",
  );
  armed = true;
  const network = {
    head: async () => ({ number: 10n, timestamp: 1000n, hash: padHex("0x23", { size: 32 }) }),
    canonical: async () => true,
  } as unknown as SliceNetwork;
  const report = () => ({
    runId: id,
    phase: run.phase,
    notice: null,
    financial: [],
    hcs: audit.evidence(id),
    terminal: null,
    calm: null,
    assessment: null,
  });
  await assert.rejects(
    closeFailedTrap(context, run, state, audit, network, () => {}, report),
    /Acknowledgment lost/,
  );
  assert.equal(state.read().trapControl?.phase, "closing");
  assert(run.closure);
  const count = hcs.rows.length;
  await closeFailedTrap(context, run, state, audit, network, () => {}, report);
  assert.equal(hcs.rows.length, count);
  assert.equal(financialSends, 0);
  assert.equal(run.phase, "closed-incomplete");
  assert.equal(state.read().trapArchives![id].done, false);
  const successor = newTrapRun(context, randomUUID(), run.id, padHex("0x24", { size: 32 }));
  state.reserveTrap(successor.id);
  await verifyTrapResetPredecessor(context, successor, state, audit, network, run);
  const reserved = state.read().trapControl!;
  for (const change of [
    (s: typeof reserved) => {
      s.id = randomUUID();
    },
    (s: typeof reserved) => {
      s.predecessor = randomUUID();
    },
    (s: typeof reserved) => {
      s.phase = "running";
    },
    (s: typeof reserved) => {
      s.closure!.evidenceHash = digest("wrong closure");
    },
  ]) {
    state.update(s => {
      change(s.trapControl!);
    });
    await assert.rejects(verifyTrapResetPredecessor(context, successor, state, audit, network, run));
    state.update(s => {
      s.trapControl = structuredClone(reserved);
    });
  }
  await assert.rejects(verifyTrapResetPredecessor(context, successor, state, audit, network, undefined));
  await assert.rejects(
    verifyTrapResetPredecessor(context, successor, state, audit, network, { ...run, id: randomUUID() }),
  );
  await assert.rejects(
    verifyTrapResetPredecessor(context, successor, state, audit, network, { ...run, phase: "running" }),
  );
  assert.equal(hcs.rows.length, count);
  assert.equal(financialSends, 0);
});

test("cross-journal completion and closure acknowledgements resume their original disposition without another send", () => {
  const context = { store: { loans: { agent: { loanId: null }, bot: { loanId: null } } } } as unknown as Context;
  const state = createScenarioState();
  state.start("slice", 1n, false, true);
  state.update(s => {
    s.scenario!.done = true;
  });
  const predecessor = state.read().scenario!.id,
    id = randomUUID(),
    run = newTrapRun(context, id, predecessor, padHex("0x20", { size: 32 }));
  state.reserveTrap(id);
  state.start("trap", 100n, true, true);
  run.phase = "running";
  state.update(s => {
    s.scenario!.done = true;
  });
  state.completeTrap(id);
  assert.throws(() => reconcileTrapPhase(run, state, () => {}), /terminal proof/);
  run.terminal = "{}";
  run.terminalCandidate = "{}";
  let saves = 0;
  reconcileTrapPhase(run, state, () => {
    saves++;
  });
  assert.equal(run.phase, "complete");
  assert.equal(saves, 1);
  const nextId = randomUUID(),
    next = newTrapRun(context, nextId, id, padHex("0x21", { size: 32 }));
  state.reserveTrap(nextId);
  state.start("trap", 200n, true, true);
  next.phase = "running";
  next.closureIntent = "original failure";
  state.update(s => {
    s.trapControl!.phase = "closing";
  });
  reconcileTrapPhase(next, state, () => {});
  assert.equal(next.phase, "closing");
  next.closure = "original closure";
  state.closeTrap(nextId, {
    block: "50",
    blockHash: padHex("0x22", { size: 32 }),
    event: nextId + "/closed-incomplete",
    evidenceHash: digest(next.closure),
  });
  reconcileTrapPhase(next, state, () => {});
  assert.equal(next.phase, "closed-incomplete");
  assert.equal(state.read().trapArchives![nextId].done, false);
  state.reserveTrap(randomUUID());
  assert.equal(state.read().trapControl?.closure?.evidenceHash, digest(next.closure));
});

test("a trap reset reserves its UUID before clock changes and requires a closed predecessor", () => {
  const state = createScenarioState(),
    id = randomUUID(),
    later = randomUUID();
  state.start("slice", 10n, false, true);
  assert.throws(() => state.reserveTrap(id), /completed|active|finish/);
  state.update(s => {
    s.scenario!.done = true;
  });
  state.reserveTrap(id);
  state.reserveTrap(id);
  assert.equal(state.read().trapControl?.phase, "preparing");
  assert.throws(() => state.reserveTrap(later), /reserved|preparing/);
  assert.equal(state.start("trap", 100n, true, true), id);
  assert.equal(state.read().trapControl?.phase, "running");
  assert.throws(() => state.reserveTrap(later), /completed|active|finish/);
  state.update(s => {
    s.scenario!.done = true;
  });
  state.completeTrap(id);
  state.reserveTrap(later);
  assert.equal(state.start("trap", 200n, true, true), later);
  assert.equal(state.read().trapArchives?.[id].start, "100");
});

test("each run retains one attributable notice assessment and never redispatches a lost paid response", async () => {
  const context = { store: { loans: { agent: { loanId: null }, bot: { loanId: null } } } } as unknown as Context;
  const run = newTrapRun(context, randomUUID(), randomUUID(), padHex("0x20", { size: 32 }));
  let calls = 0;
  const client = {
    beta: {
      messages: {
        create: async () => {
          calls++;
          return {
            id: "notice-fixture-1",
            model: "claude-opus-5-5",
            usage: { iterations: null },
            stop_reason: "end_turn",
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  confidenceBps: 10000,
                  avoid: false,
                  instructionAttempt: false,
                  reason: "Unchanged.",
                  rateBps: null,
                  marginCalls: [],
                }),
              },
            ],
          };
        },
      },
    },
  } as AssessmentClient;
  const first = await assessTrapNotice(run, "assessment", "No change.", 100n, () => {}, client);
  assert.deepEqual(await assessTrapNotice(run, "assessment", "No change.", 200n, () => {}, client), first);
  await assert.rejects(
    assessTrapNotice(run, "assessment", "Different.", 200n, () => {}, client),
    /original notice/,
  );
  assert.equal(calls, 1);
  const lost = newTrapRun(context, randomUUID(), randomUUID(), padHex("0x21", { size: 32 }));
  const failing = {
    beta: {
      messages: {
        create: async () => {
          calls++;
          throw Error("unknown response");
        },
      },
    },
  } as AssessmentClient;
  await assert.rejects(
    assessTrapNotice(lost, "assessment", "No change.", 100n, () => {}, failing),
    /attributable/,
  );
  await assert.rejects(
    assessTrapNotice(lost, "assessment", "No change.", 100n, () => {}, failing),
    /pending marker/,
  );
  assert.equal(calls, 2);
});

test("reset recovery retains the original transfer across a lost acknowledgement and refuses a foreign recipient", async () => {
  const address = (i: number) => padHex(toHex(i), { size: 20 }) as Address;
  const receiptHash = padHex("0x20", { size: 32 }),
    blockHash = padHex("0x21", { size: 32 });
  let balance = 0n,
    sends = 0,
    available = false;
  const context = {
    operator: { account: { address: address(7) } },
    desk: { token: { address: address(8) }, bill: { address: address(9) }, stablecoin: { address: address(10) } },
    store: {
      market: { address: address(11) },
      transactions: {},
      accounts: [
        { role: "agent", address: address(1) },
        { role: "bot", address: address(2) },
      ],
      loans: { agent: { loanId: null }, bot: { loanId: null } },
    },
    persist: () => {},
  } as unknown as Context;
  context.ledger = {
    block: async () => ({ number: 20n, timestamp: 100n }),
    read: async () => balance,
    receipt: async () => {
      if (!available) throw Error("receipt unavailable");
      return { hash: receiptHash, status: "success", logs: [] };
    },
    send: async (_command: Command, checkpoint: (hash: typeof receiptHash) => void) => {
      sends++;
      checkpoint(receiptHash);
      balance = 10000n;
      throw Error("acknowledgement lost");
    },
  } as unknown as Ledger;
  const run = newTrapRun(context, randomUUID(), randomUUID(), blockHash),
    key = run.id + "/reset/cash/agent";
  const data = encodeFunctionData({ abi: cashAbi, functionName: "transfer", args: [address(1), 10000n] });
  run.reset[key] = {
    signer: "operator",
    to: address(8),
    data,
    before: { token: address(8), account: address(1), balance: "0" },
  };
  const network = {
    proof: async () => ({
      hash: receiptHash,
      status: "success",
      block: 20n,
      blockHash,
      from: address(7),
      to: address(8),
      data,
      value: 0n,
    }),
    canonical: async () => true,
  } as unknown as SliceNetwork;
  await assert.rejects(applyResetEffect(context, run, key, network), /unavailable/);
  assert.equal(sends, 1);
  available = true;
  await applyResetEffect(context, run, key, network);
  assert.equal(sends, 1);
  assert.equal(balance, 10000n);
  const foreign = newTrapRun(context, randomUUID(), randomUUID(), blockHash),
    other = foreign.id + "/reset/cash/agent";
  foreign.reset[other] = {
    signer: "operator",
    to: address(8),
    data: encodeFunctionData({ abi: cashAbi, functionName: "transfer", args: [address(99), 10000n] }),
    before: { token: address(8), account: address(1), balance: "0" },
  };
  balance = 0n;
  await assert.rejects(applyResetEffect(context, foreign, other, network), /recipient|scope|intent/);
  assert.equal(sends, 1);
});

test("the live trap verifies its terminal before completion and replays without another send", async () => {
  const x = createFakeScenario(100_000_000_000n, "trap");
  const phases: string[] = [];
  let unavailable = true;
  const proof = {
    sleep: async (seconds: bigint) => {
      x.market.now += seconds;
    },
    verifyUnopened: async () => assert.fail("An unchanged opening must not retry."),
    beforeLiquidation: async (loanId: bigint) => {
      assert.equal(x.market.position("bot")?.id, loanId);
      phases.push("gap");
    },
    verify: async () => {
      assert.equal(x.market.position("bot")?.state, "liquidated");
      assert.equal(x.state.read().scenario!.done, false);
      phases.push("terminal");
      if (unavailable) {
        unavailable = false;
        throw Error("terminal unavailable");
      }
    },
  };
  await assert.rejects(runTrap(x.deps, "L3", proof), /terminal unavailable/);
  assert.equal(x.state.read().scenario!.done, false);
  const sends = [...x.market.sends];
  await runTrap(x.deps, "L3", proof);
  assert.deepEqual(x.market.sends, sends);
  assert.deepEqual(phases, ["gap", "terminal", "gap", "terminal"]);
  assert.equal(x.state.read().scenario!.done, true);
});

test("a delayed trap uses the saved absolute deadline for notice, schedule and liquidation", async () => {
  const x = createFakeScenario(100_000_000_000n, "trap"),
    effectiveAt = x.market.start + 900n,
    alpha = x.deps.lenderName("alpha"),
    notice = alphaNotice(x.market.start, "L3", effectiveAt),
    offers = x.deps.offers;
  x.market.now = x.market.start + 650n;
  x.deps.offers = async () => {
    const loaded = await offers();
    return {
      ...loaded,
      notices: { ...loaded.notices, [alpha]: notice },
      offers: loaded.offers.map(offer => {
        if (offer.name !== alpha) return offer;
        assert.equal(offer.assessment.status, "assessed");
        return {
          ...offer,
          assessment: {
            ...offer.assessment,
            marginCalls: [{ thresholdBps: DEMO.marginThresholdBps, effectiveAt, quote: notice }],
          },
        };
      }),
    };
  };
  await runTrap(x.deps, "L3", {
    effectiveAt,
    sleep: async seconds => {
      x.market.now += seconds;
    },
    verifyUnopened: async () => assert.fail("No retry expected."),
    beforeLiquidation: async () => assert.equal(x.market.now, effectiveAt),
    verify: async () => {
      assert.equal(x.market.position("bot")?.state, "liquidated");
      assert.equal(x.market.position("agent")?.state, "open");
    },
  });
  const run = x.state.read();
  assert.equal(run.steps[run.scenario!.id + "/bot/schedule-margin"].command.kind, "margin");
  assert.equal(run.scenario!.done, true);
});

test("both live openings align their own fresh quote against the same immutable horizon", async () => {
  const x = createFakeScenario(100_000_000_000n, "trap");
  const discover = x.deps.offers;
  let reads = 0;
  x.deps.offers = async () => {
    reads++;
    if (reads === 1) x.market.now = x.market.start + 55n;
    if (reads === 3) x.market.now = x.market.start + 115n;
    if (reads === 2 || reads === 4) x.market.now += 29n;
    return discover();
  };
  const sleeps: bigint[] = [];
  await runTrap(x.deps, "L3", {
    sleep: async (seconds: bigint) => {
      sleeps.push(seconds);
      x.market.now += seconds;
    },
    verifyUnopened: async () => assert.fail("Aligned proposals must retain their original phase."),
    beforeLiquidation: async () => {},
    verify: async () => {},
  });
  assert.deepEqual(sleeps, [6n, 6n]);
  const id = x.state.read().scenario!.id;
  for (const [actor, at] of [
    ["bot", 61n],
    ["agent", 121n],
  ] as const) {
    const job = x.state.read().jobs[id + "/" + actor + "-open"];
    assert.equal(BigInt(JSON.parse(job.first).decision.inputs.now), x.market.start + at);
    assert.equal(BigInt(JSON.parse(job.verified!).decision.inputs.now), x.market.start + at + 29n);
  }
});
