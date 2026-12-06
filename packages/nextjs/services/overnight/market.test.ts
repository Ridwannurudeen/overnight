import type { Command, Context, Ledger, Receipt } from "./ledger";
import type { CheckFill } from "./market";
import type { Actor, Role } from "./params";
import { DEMO, cashPlan, lenderParams } from "./params";
import type { Action, LenderOffer, Quote } from "./types";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type Abi,
  type Address,
  type Hex,
  encodeDeployData,
  encodeEventTopics,
  keccak256,
  padHex,
  toHex,
  zeroAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const addr = (n: number) => padHex(toHex(n), { size: 20 });
const hash = (n: number) => padHex(toHex(n), { size: 32 });
const marketAddress = addr(11);
const cash = addr(12);
const bill = addr(13);
const feed = addr(14);
const roles = ["alpha", "beta", "gamma", "agent", "bot", "guardian"] as const;
const assessment = {
  status: "assessed",
  instructionAttempt: false,
  confidenceBps: 9500,
  avoid: false,
  reason: "Current terms.",
  rateBps: null,
  marginCalls: [],
} as const;
const plan = { payables: [], cashBuffer: 10000n, nextInflow: null, reserveBills: 1n, safetyMarginBps: 200n };
type Hold = { amount: bigint; expirationTimestamp: bigint; escrow: Address; to: Address; data: Hex };
type Request = {
  borrower: Address;
  lender: Address;
  holdId: bigint;
  collateral: bigint;
  principal: bigint;
  maxRateBps: bigint;
  termDays: bigint;
  thresholdFloorBps: bigint;
  haircutBps: bigint;
  liquidationThresholdBps: bigint;
  state: number;
  approved: boolean;
};
type Loan = {
  holdExpiry: bigint;
  borrower: Address;
  lender: Address;
  holdId: bigint;
  collateral: bigint;
  principal: bigint;
  state: number;
  openedAt: bigint;
  termDays: bigint;
  repoRateBps: bigint;
  accrued: bigint;
  accruedDay: bigint;
  liquidationThresholdBps: bigint;
  thresholdFloorBps: bigint;
};

async function fixture() {
  const { createMarket } = await import("./market");
  const { loadStore } = await import("./store");
  const { overnightRepoAbi } = await import("./abi");
  const store = loadStore(join(tmpdir(), "absent-" + randomUUID() + ".json"));
  for (const role of roles) {
    const key = generatePrivateKey();
    store.accounts.push({ role, address: privateKeyToAccount(key).address, key, accountId: null });
  }
  const address = (role: Role) => store.accounts.find(a => a.role === role)!.address;
  store.parent = "lenders.eth";
  store.market = { address: marketAddress, contractId: "0.0.101" };
  store.feed = { address: feed, contractId: "0.0.14" };
  const commands: Command[] = [];
  const reads: { name: string; block?: bigint }[] = [];
  const receipts = new Map<Hex, Receipt>();
  const delayed = new Map<Hex, Receipt>();
  const holds = new Map<bigint, Hold>();
  const requests = new Map<bigint, Request>();
  const loans = new Map<bigint, Loan>();
  const allowances = new Map<string, bigint>();
  const terms = { haircutBps: 200n, liquidationThresholdBps: 9900n, published: true, availableCash: 2_000_000n };
  const associated = new Set<string>();
  let fail = "",
    hide = "",
    next = 1,
    readsOnly = false;
  let now = 1000n,
    cashBalance = 10_000n;
  const ledger: Ledger = {
    guard: async () => {
      assert(!readsOnly, "read-only observation tried to sign");
    },
    block: async () => ({ number: 99n, timestamp: now }),
    predictHold: async () => BigInt(holds.size + 1),
    entity: async () => "0.0.101",
    deployment: async hash => {
      const cmd = commands.at(Number(BigInt(hash)) - 1);
      assert(cmd?.kind === "deploy");
      const { deploymentArtifact } = await import("./ledger");
      return {
        from: operator.address,
        address: marketAddress,
        block: 99n,
        blockHash: padHex("0x99", { size: 32 }),
        code: "0x6000",
        dataHash: keccak256(encodeDeployData({ ...deploymentArtifact(cmd.contract), args: cmd.args })),
      };
    },
    receipt: async id => {
      const receipt = receipts.get(id);
      if (!receipt) throw new Error("Receipt unavailable");
      return receipt;
    },
    read: async (
      _to: Address,
      _abi: Abi,
      name: string,
      args: readonly unknown[] = [],
      block?: bigint,
      caller?: Address,
    ) => {
      reads.push({ name, block });
      switch (name) {
        case "feed":
          return feed;
        case "bill":
          return bill;
        case "stablecoinProxy":
          return addr(15);
        case "cash":
          return cash;
        case "isAssociated":
          return associated.has(String(caller));
        case "mandates":
          return [address("guardian"), 2_000_000n, 1000n, 1_000_000n];
        case "lenderAllowed":
          return true;
        case "lenderTerms":
          return [terms.haircutBps, terms.liquidationThresholdBps, terms.published];
        case "getRequest":
          return requests.get(args[0] as bigint) ?? { state: 0 };
        case "getLoan":
          return loans.get(args[0] as bigint) ?? { state: 0 };
        case "getHoldForByPartition": {
          const h = holds.get((args[0] as { holdId: bigint }).holdId);
          if (!h) throw new Error("NoSuchHold");
          return [h.amount, h.expirationTimestamp, h.escrow, h.to, "0x", "0x", 0];
        }
        case "holdRequest":
          return [...requests].find(([, r]) => r.holdId === args[1] && r.state === 1)?.[0] ?? 0n;
        case "holdInUse":
          return [...loans.values()].some(l => l.holdId === args[1]);
        case "nextLoanId":
          return BigInt(loans.size + 1);
        case "allowance":
          return allowances.get(String(args[0])) ?? 0n;
        case "position":
          return {
            state: loans.get(args[0] as bigint)?.state ?? 0,
            termRemainingDays: 20n,
            liquidationThresholdBps: 9900n,
            pendingThresholdBps: 0n,
            thresholdEffectiveAt: 0n,
          };
        case "debtOf": {
          const p = loans.get(args[0] as bigint)!.principal;
          return [p, 10n, p + 10n];
        }
        case "secondsPerDay":
        case "maxPriceAge":
        case "minNoticeSeconds":
          return 60n;
        case "graceSeconds":
          return 600n;
        case "cashScale":
          return 1_000_000n;
        case "feedDecimals":
          return 8;
        case "latestRoundData":
          return [1n, 100_000_000_000n, now, now, 1n];
        case "balanceOf":
          return _to === bill
            ? 2n
            : [address("agent"), address("bot")].includes(args[0] as Address)
              ? cashBalance
              : terms.availableCash;
        case "outstandingPrincipal":
          return [...loans.values()].filter(l => l.state === 1).reduce((n, l) => n + l.principal, 0n);
        default:
          throw new Error("Unexpected read " + name);
      }
    },
    send: async (command, checkpoint) => {
      assert(!readsOnly);
      commands.push(command);
      const id = hash(next++);
      checkpoint(id);
      let logs: Receipt["logs"] = [];
      const name = command.kind === "call" ? command.functionName : command.kind;
      if (name === fail) {
        fail = "";
        const receipt: Receipt = { hash: id, status: "reverted", logs };
        if (name === hide) {
          hide = "";
          delayed.set(id, receipt);
          throw new Error("Receipt unavailable after send");
        }
        receipts.set(id, receipt);
        return receipt;
      }
      if (command.kind === "call") {
        const a = command.args;
        const signer = command.signer === "operator" ? addr(20) : address(command.signer);
        switch (name) {
          case "associate":
            associated.add(signer);
            break;
          case "createHoldByPartition":
            holds.set(BigInt(holds.size + 1), a[1] as Hold);
            break;
          case "requestLoan": {
            const rid = BigInt(requests.size + 1);
            requests.set(rid, {
              borrower: signer,
              lender: a[0] as Address,
              holdId: a[1] as bigint,
              collateral: a[2] as bigint,
              principal: a[3] as bigint,
              maxRateBps: a[4] as bigint,
              termDays: a[5] as bigint,
              thresholdFloorBps: a[6] as bigint,
              haircutBps: terms.haircutBps,
              liquidationThresholdBps: terms.liquidationThresholdBps,
              state: 1,
              approved: false,
            });
            const topics = encodeEventTopics({
              abi: overnightRepoAbi,
              eventName: "RequestCreated",
              args: { requestId: rid, borrower: signer, lender: a[0] as Address },
            }) as Hex[];
            logs = [{ address: marketAddress, topics, data: "0x" }];
            break;
          }
          case "approveRequest": {
            requests.get(a[0] as bigint)!.approved = true;
            break;
          }
          case "approve":
            allowances.set(signer, a[1] as bigint);
            break;
          case "fillRequest": {
            const rid = a[0] as bigint,
              r = requests.get(rid)!,
              lid = BigInt(loans.size + 1);
            r.state = 2;
            allowances.set(signer, (allowances.get(signer) ?? 0n) - r.principal);
            loans.set(lid, {
              holdExpiry: holds.get(r.holdId)!.expirationTimestamp,
              borrower: r.borrower,
              lender: r.lender,
              holdId: r.holdId,
              collateral: r.collateral,
              principal: r.principal,
              state: 1,
              openedAt: now,
              termDays: r.termDays,
              repoRateBps: a[1] as bigint,
              accrued: 0n,
              accruedDay: 0n,
              liquidationThresholdBps: 9900n,
              thresholdFloorBps: r.thresholdFloorBps,
            });
            const topics = encodeEventTopics({
              abi: overnightRepoAbi,
              eventName: "LoanOpened",
              args: { loanId: lid, requestId: rid, lender: signer },
            }) as Hex[];
            logs = [{ address: marketAddress, topics, data: "0x" }];
            break;
          }
          case "cancelRequest": {
            const r = requests.get(a[0] as bigint)!;
            r.state = 3;
            const h = holds.get(r.holdId)!;
            if (now <= h.expirationTimestamp) h.amount = 0n;
            break;
          }
          case "releaseUnusedHold":
            holds.get(a[0] as bigint)!.amount = 0n;
            break;
          case "reclaimHoldByPartition":
            holds.get((a[0] as { holdId: bigint }).holdId)!.amount = 0n;
            break;
          case "repay":
            loans.get(a[0] as bigint)!.state = 2;
            break;
          case "topUp":
            loans.get(a[0] as bigint)!.principal -= a[1] as bigint;
            break;
        }
      }
      const receipt: Receipt = {
        hash: id,
        status: "success",
        logs,
        ...(command.kind === "deploy" ? { contractAddress: marketAddress } : {}),
      };
      if (name === hide) {
        hide = "";
        delayed.set(id, receipt);
        return Promise.reject(new Error("Receipt unavailable after send"));
      }
      receipts.set(id, receipt);
      return receipt;
    },
  };
  const operator = privateKeyToAccount(generatePrivateKey());
  const ctx: Context = {
    operator: { account: operator, accountId: "0.0.20" },
    desk: {
      operator: operator.address,
      bill: { address: bill, contractId: "0.0.13" },
      token: { address: cash, contractId: "0.0.12" },
      stablecoin: { address: addr(15), contractId: "0.0.15" },
      feed: { address: addr(44), contractId: "0.0.44" },
    },
    store,
    ledger,
    persist: () => {},
  };
  const quote: Quote = {
    name: "alpha.lenders.eth",
    lender: address("alpha"),
    principal: DEMO.payroll,
    termDays: 30n,
    collateral: 10n,
    rateBps: lenderParams.alpha.rateBps,
    haircutBps: 200n,
    liquidationThresholdBps: 9900n,
    floorBps: lenderParams.alpha.callFloorBps,
    interest: 3_483n,
    lowestThresholdBps: 9900n,
    requiresApproval: false,
  };
  const offer: LenderOffer = {
    name: quote.name,
    resolvedLender: quote.lender,
    records: {
      lender: quote.lender,
      market: marketAddress,
      rateBps: quote.rateBps,
      haircutBps: 200n,
      liquidationThresholdBps: 9900n,
      callFloorBps: lenderParams.alpha.callFloorBps,
      maxPrincipal: 2_000_000n,
      maxTermDays: 60n,
    },
    chain: {
      lender: quote.lender,
      market: marketAddress,
      published: true,
      haircutBps: 200n,
      liquidationThresholdBps: 9900n,
      availableCash: 2_000_000n,
    },
    assessment,
  };
  const market = createMarket(ctx);
  const beta = address("beta");
  const offers = [
    offer,
    {
      ...offer,
      name: "beta.lenders.eth",
      resolvedLender: beta,
      records: {
        ...offer.records!,
        lender: beta,
        rateBps: lenderParams.beta.rateBps,
        callFloorBps: lenderParams.beta.callFloorBps,
      },
      chain: { ...offer.chain!, lender: beta },
    },
  ];
  return {
    ctx,
    market: {
      ...market,
      execute: (actor: Actor, action: Action, id: string = randomUUID()) =>
        market.execute(actor, action, id, { offers }),
      resumeRequest: (id: bigint, validate?: CheckFill) =>
        market.resumeRequest(id, async (p, accept) => {
          accept(offers);
          await validate?.(p, accept);
        }),
    },
    ledger,
    terms,
    address,
    commands,
    receipts,
    reveal: () => {
      for (const [id, receipt] of delayed) receipts.set(id, receipt);
      delayed.clear();
    },
    holds,
    requests,
    loans,
    allowances,
    quote,
    offer,
    reads,
    names: () => commands.map(c => (c.kind === "call" ? c.functionName : c.kind)),
    fail: (n: string) => {
      fail = n;
    },
    hide: (n: string) => {
      hide = n;
    },
    clock: (v: bigint) => {
      now = v;
    },
    cashBalance: (v: bigint) => {
      cashBalance = v;
    },
    readonly: () => {
      readsOnly = true;
    },
  };
}

test("a slice anchor, lost HTS inflow acknowledgement and HCS outage replay through the ordinary market exactly once", async () => {
  const { executeSlice } = await import("./slice");
  const { createScenarioState } = await import("./run-state");
  const { createAudit } = await import("./audit");
  const { fakeHcs } = await import("./fakeAudit");
  const { encodeFunctionData } = await import("viem");
  const f = await fixture(),
    state = createScenarioState(),
    hcs = fakeHcs(),
    audit = createAudit({ transport: hcs.port, fetcher: hcs.fetcher, initialTopic: "0.0.77" });
  f.ctx.store.parent = "lenders.eth";
  const beta = f.address("beta"),
    agent = f.address("agent");
  const offer = {
    ...f.offer,
    name: "beta.lenders.eth",
    resolvedLender: beta,
    chain: { ...f.offer.chain!, lender: beta },
    records: { ...f.offer.records!, lender: beta, rateBps: 485n, callFloorBps: 9900n },
  };
  const original = f.ledger.read,
    send = f.ledger.send;
  let maturity = 0n,
    funds = 10_100n,
    latest = 100n;
  const nativeAgent = { balance: 100n };
  const checkpoints = new Map<
    bigint,
    { maturity: bigint; funds: bigint; free: bigint; held: bigint; outstanding: bigint; state: number }
  >();
  const snap = () => ({
    maturity,
    funds,
    free: 11n - [...f.holds.values()].reduce((n, h) => n + h.amount, 0n),
    held: [...f.holds.values()].reduce((n, h) => n + h.amount, 0n),
    outstanding: [...f.loans.values()].reduce((n, l) => n + (l.state === 1 ? l.principal : 0n), 0n),
    state: f.loans.get(1n)?.state ?? 0,
  });
  f.ledger.block = async () => ({ number: latest, timestamp: 1000n + latest - 100n });
  f.ledger.read = async (to, abi, name, args = [], block) => {
    const row = (block === undefined ? undefined : checkpoints.get(block)) ?? snap();
    if (name === "maturityTimestamp") return row.maturity;
    if (name === "discountRateBps") return DEMO.discountRateBps;
    if (name === "pinnedUpdatedAt") return 0n;
    if (name === "getHeldAmountForByPartition") return row.held;
    if (name === "balanceOf" && to === bill) return row.free;
    if (name === "balanceOf" && to === cash && args[0] === agent) return row.funds;
    if (name === "outstandingPrincipal") return row.outstanding;
    if (name === "getLoan" && block !== undefined && row.state) return { ...f.loans.get(1n), state: row.state };
    return original(to, abi, name, args, block);
  };
  f.ledger.send = async (cmd, checkpoint) => {
    try {
      return await send(cmd, checkpoint);
    } finally {
      if (cmd.kind === "fund") nativeAgent.balance += cmd.value;
      if (cmd.kind === "call") {
        if (cmd.functionName === "setMaturityTimestamp") maturity = BigInt(String(cmd.args[0]));
        if (cmd.functionName === "fillRequest") funds += DEMO.payroll;
        if (cmd.functionName === "transfer") funds += BigInt(String(cmd.args[1]));
        if (cmd.functionName === "repay") {
          funds -= DEMO.payroll + 10n;
          f.holds.get(1n)!.amount = 0n;
        }
      }
      checkpoints.set(++latest, snap());
    }
  };
  const proof = async (h: Hex) => {
    await f.ledger.receipt(h);
    const i = Number(BigInt(h)),
      cmd = f.commands[i - 1];
    assert(cmd.kind !== "deploy");
    return {
      hash: h,
      from: cmd.signer === "operator" ? f.ctx.operator.account.address : f.address(cmd.signer),
      to: cmd.to,
      data:
        cmd.kind === "call"
          ? encodeFunctionData({ abi: cmd.abi, functionName: cmd.functionName, args: cmd.args })
          : ("0x" as const),
      value: cmd.kind === "fund" ? cmd.value : 0n,
      status: "success" as const,
      block: 100n + BigInt(i),
      blockHash: hash(100 + i),
    };
  };
  let conflicted = false,
    headChecks = 0;
  const network = {
    proof,
    canonical: async (n: bigint, h: Hex) => {
      headChecks++;
      return !conflicted && h === hash(Number(n));
    },
    quote: async (cmd: Command) => ({
      gas: cmd.kind === "call" && cmd.signer === "agent" && cmd.functionName === "approve" ? 150n : 2n,
      gasPrice: 1n,
    }),
    balance: async (who: Address) => (who === agent ? nativeAgent.balance : 10n ** 18n),
  };
  const deps = {
    state,
    offers: async () => ({ offers: [offer], rejected: [], notices: { [offer.name]: "Steady." } }),
    audit,
    plan: (actor: Actor) => state.plan(actor),
  };
  let evidence: import("./slice").SliceEvidence | undefined;
  const run = () =>
    executeSlice(f.ctx, {
      deps,
      network,
      report: e => {
        evidence = e;
      },
    });
  funds = 10_000n;
  f.ctx.store.transactions["foreign/confirmed-operation"] = [{ hash: hash(98), state: "success" }];
  await assert.rejects(run(), /unattributed|original slice intent/i);
  assert.equal(state.read().scenario, null);
  assert.deepEqual(Object.keys(state.read().jobs), []);
  assert.deepEqual(hcs.rows, []);
  assert.deepEqual(f.names(), []);
  delete f.ctx.store.transactions["foreign/confirmed-operation"];
  funds = 10_100n;
  f.ctx.store.transactions["lost-run/feed-anchor"] = [{ hash: hash(99), state: "success" }];
  await assert.rejects(run(), /original slice intent/i);
  assert.equal(f.names().length, 0);
  delete f.ctx.store.transactions["lost-run/feed-anchor"];
  await assert.rejects(run(), /prepared balance/i);
  assert.equal(f.names().length, 0);
  funds = 10_000n;
  hcs.lose();
  await assert.rejects(run());
  const first = f.names().slice();
  assert.deepEqual(first, ["setMaturityTimestamp"]);
  const lostMessage = evidence?.hcs.find(r => r.status === "unconfirmed" && r.chunk === 1);
  assert(lostMessage?.transactionId);
  hcs.hide(true);
  hcs.advance();
  f.hide("fillRequest");
  await assert.rejects(run());
  const afterFill = f.names().slice();
  assert.equal(afterFill.filter(n => n === "fillRequest").length, 1);
  await assert.rejects(run());
  assert.deepEqual(f.names(), afterFill);
  f.reveal();
  const inspect = audit.evidence,
    previousReport = evidence;
  audit.evidence = id => {
    if (state.read().jobs[id + "/slice-open"]?.done) throw Error("private projection fixture detail");
    return inspect(id);
  };
  await assert.rejects(run(), { message: "The slice could not verify its physical HCS evidence." });
  assert(evidence && evidence !== previousReport, "The incomplete run must publish its own evidence.");
  assert.equal(evidence.hcsError, "The slice could not verify its physical HCS evidence.");
  assert.deepEqual(evidence.hcs, []);
  assert.deepEqual(
    evidence.financial.map(({ hash, status, link }) => [hash, status, link]),
    afterFill.map((_, i) => [hash(i + 1), "success", "https://hashscan.io/testnet/transaction/" + hash(i + 1)]),
  );
  assert(!JSON.stringify(evidence).includes("private projection fixture detail"));
  assert.deepEqual(f.names(), afterFill);
  assert.equal(f.ctx.store.slice!.terminal, null);
  assert.equal(state.read().scenario!.done, false);
  audit.evidence = inspect;
  f.hide("transfer");
  await assert.rejects(run());
  assert.equal(f.names().filter(n => n === "transfer").length, 1);
  await assert.rejects(run());
  assert.equal(f.names().filter(n => n === "transfer").length, 1);
  assert(evidence?.financial.some(r => r.status === "unconfirmed" && r.phase.endsWith("/operator-inflow")));
  audit.evidence = id => inspect(id).filter(r => !r.phase.includes("/slice-open/outcome/"));
  await assert.rejects(run(), /HCS evidence/i);
  assert.equal(f.names().includes("repay"), false);
  audit.evidence = inspect;
  f.reveal();
  f.hide("repay");
  await assert.rejects(run());
  const afterRepay = f.names().slice();
  assert.equal(afterRepay.filter(n => n === "repay").length, 1);
  await assert.rejects(run());
  assert.deepEqual(f.names(), afterRepay);
  f.reveal();
  network.proof = async h => {
    if (h === hash(2)) throw Error("The historical hold proof is not indexed.");
    return proof(h);
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(run(), /financial evidence/i);
    assert(evidence?.financial.some(r => r.hash === hash(2) && r.status === "unconfirmed"));
    assert.deepEqual(f.names(), afterRepay);
    assert.equal(f.ctx.store.slice!.terminal, null);
    assert.equal(state.read().scenario!.cli, true);
    assert.equal(state.read().scenario!.done, false);
    assert.throws(() => state.start("trap", 2000n, true), /finish the existing slice/i);
  }
  let repaymentChecked = false;
  network.proof = async h => {
    if (h === hash(afterRepay.length)) repaymentChecked = true;
    return proof(h);
  };
  audit.evidence = id => {
    if (repaymentChecked) throw Error("private final projection fixture detail");
    return inspect(id);
  };
  await assert.rejects(run(), { message: "The slice could not verify its physical HCS evidence." });
  assert.deepEqual(evidence?.hcs, []);
  assert.equal(evidence?.financial.length, afterRepay.length);
  assert(evidence?.financial.every(r => r.status === "success"));
  assert.equal(f.ctx.store.slice!.terminal, null);
  assert.equal(state.read().scenario!.done, false);
  assert.deepEqual(f.names(), afterRepay);
  network.proof = proof;
  audit.evidence = id => {
    assert.equal(state.read().scenario!.done, false, "First completion still needs its physical HCS proof.");
    return inspect(id);
  };
  const result = await run(),
    sent = f.names().slice(),
    audited = hcs.rows.length;
  audit.evidence = inspect;
  const completedIntent = f.ctx.store.slice;
  f.ctx.store.slice = undefined;
  await assert.rejects(run(), /unattributed financial checkpoint/i);
  assert.deepEqual(f.names(), sent);
  assert.equal(hcs.rows.length, audited);
  f.ctx.store.slice = completedIntent;
  const completedOnly = () => executeSlice(f.ctx, { completedOnly: true, deps, network });
  const originalFlush = audit.flush;
  audit.flush = async () => assert.fail("Completed-only admission drained HCS or resumed a financial run.");
  state.update(s => {
    s.scenario!.done = false;
  });
  await assert.rejects(completedOnly(), /completed.*slice|repayment/i);
  assert.equal(state.read().scenario!.done, false);
  state.update(s => {
    s.scenario!.done = true;
    s.active = "foreign-in-flight";
  });
  await assert.rejects(completedOnly(), /completed.*slice|active/i);
  state.update(s => {
    s.active = null;
  });
  assert.deepEqual((await completedOnly()).terminal, result.terminal);
  const { digest } = await import("./audit-wire");
  hcs.down(true);
  await assert.rejects(
    audit.write(
      {
        v: 1,
        at: "2026-12-05T00:00:00.000Z",
        actor: "bot",
        event: "decision",
        action: "wait",
        reason: "fixture",
        verdicts: [],
        inputs: { cash: "0", due: "0", price8: "0", freeBills: "0", loanId: null },
        tx: [],
        sha256: digest("{}"),
      },
      {},
      "foreign/pending",
    ),
    /HCS/,
  );
  hcs.down(false);
  assert.throws(() => audit.assertIdle!(""), /pending HCS/i);
  await assert.rejects(completedOnly(), /pending HCS/i);
  assert.deepEqual(f.names(), sent);
  assert.equal(hcs.rows.length, audited);
  const originalScenario = structuredClone(state.read().scenario!);
  state.update(s => {
    s.scenario = { ...originalScenario, id: randomUUID(), kind: "trap", done: true };
  });
  await assert.rejects(completedOnly(), /completed.*slice/);
  const priorBlock = { number: result.terminal.block, hash: result.terminal.blockHash };
  f.ctx.store.remainder = {
    v: 1,
    runId: result.runId,
    repaymentHash: result.terminal.hash,
    repaymentBlock: result.terminal.block,
    repaymentBlockHash: result.terminal.blockHash,
    market: result.market,
    parent: f.ctx.store.parent!,
    parentHash: hash(100),
    gas: {},
    directory: {
      hedera: priorBlock,
      sepolia: priorBlock,
      children: { alpha: hash(101), beta: hash(102), gamma: hash(103) },
    },
  };
  await assert.rejects(completedOnly(), /completed.*slice/);
  const stage = f.ctx.store.remainder;
  stage.accountsBlock = priorBlock;
  stage.associations = {
    alpha: { ...priorBlock, associated: true },
    gamma: { ...priorBlock, associated: false },
    bot: { ...priorBlock, associated: false },
  };
  const { remainingCommands } = await import("./accounts");
  stage.receiptIds = [...remainingCommands(f.ctx, { alpha: true, gamma: false, bot: false }).keys()].map((phase, i) => {
    const h = hash(i + 130);
    f.ctx.store.transactions[phase] = [{ hash: h, state: "success" }];
    return { phase, hash: h, status: "success" };
  });
  stage.funding = { binding: hash(120), payments: {} };
  const { evmAddress } = await import("./store");
  for (const role of ["alpha", "beta", "gamma"] as const)
    stage.funding.payments[role] = {
      address: evmAddress.parse(f.address(role)),
      block: priorBlock,
      balance: "5000000000000000",
      value: "0",
      attempt: null,
    };
  assert.deepEqual((await completedOnly()).terminal, result.terminal);
  const failedTrap = randomUUID();
  state.reserveTrap(failedTrap);
  state.start("trap", 2000n, true, true);
  state.update(s => {
    s.trapControl!.phase = "closing";
  });
  state.closeTrap(failedTrap, {
    block: priorBlock.number,
    blockHash: priorBlock.hash,
    event: failedTrap + "/closed-incomplete",
    evidenceHash: digest("closed fixture"),
  });
  const historical = () => executeSlice(f.ctx, { completedOnly: true, historicalOnly: true, deps, network });
  assert.deepEqual((await historical()).terminal, result.terminal);
  state.reserveTrap(randomUUID());
  assert.equal(state.read().scenario, null);
  assert.deepEqual((await historical()).terminal, result.terminal);
  const reserved = state.read();
  for (const change of [
    (s: typeof reserved) => {
      s.trapControl!.predecessor = randomUUID();
    },
    (s: typeof reserved) => {
      s.trapControl!.closure!.event = randomUUID() + "/closed-incomplete";
    },
    (s: typeof reserved) => {
      delete s.trapArchives![failedTrap];
    },
    (s: typeof reserved) => {
      s.trapArchives![failedTrap].id = randomUUID();
    },
    (s: typeof reserved) => {
      s.trapArchives![failedTrap].done = true;
    },
    (s: typeof reserved) => {
      s.trapControl!.id = failedTrap;
    },
  ]) {
    state.update(change);
    await assert.rejects(historical(), /completed.*slice/);
    state.update(s => {
      s.trapControl = structuredClone(reserved.trapControl);
      s.trapArchives = structuredClone(reserved.trapArchives);
    });
  }
  assert.deepEqual(f.names(), sent);
  assert.equal(hcs.rows.length, audited);
  for (const r of stage.receiptIds) delete f.ctx.store.transactions[r.phase];
  state.update(s => {
    s.scenario = originalScenario;
    delete s.trapControl;
    delete s.trapArchives;
  });
  delete f.ctx.store.remainder;
  audit.flush = originalFlush;
  assert.deepEqual(sent, afterRepay);
  assert.deepEqual(sent, [
    "setMaturityTimestamp",
    "createHoldByPartition",
    "requestLoan",
    "approve",
    "fillRequest",
    "transfer",
    "fund",
    "approve",
    "repay",
  ]);
  assert.equal(result.terminal.unpaidPayroll, "950000");
  assert.equal(result.terminal.freeBills, "11");
  assert.equal(result.terminal.heldBills, "0");
  assert.equal(result.terminal.outstandingPrincipal, "0");
  assert.equal(result.terminal.principal, "950000");
  assert.equal(result.terminal.lenderName, offer.name);
  assert.equal(result.terminal.rateBps, "485");
  assert.equal(result.terminal.floorBps, "9900");
  assert.equal(result.financial.length, sent.length);
  assert.deepEqual(
    result.hcs.filter(r => r.status !== "success"),
    [lostMessage],
  );
  assert(state.read().scenario!.done);
  const deficit = f.commands.filter(c => c.kind === "fund");
  assert.deepEqual(deficit, [{ kind: "fund", signer: "operator", to: agent, value: 50n }]);
  funds = 0n;
  maturity = 1n;
  latest += 10n;
  f.holds.get(1n)!.amount = 2n;
  const saved = f.ctx.store.slice!.terminal!;
  f.ctx.store.slice!.terminal = Object.fromEntries(Object.entries(saved).reverse()) as typeof saved;
  hcs.hide(false);
  hcs.port.newId = () => assert.fail("Completed replay allocated another native HCS transaction ID.");
  hcs.port.send = async () => assert.fail("Completed replay sent another HCS message.");
  const replay = await run();
  assert.deepEqual(replay.terminal, result.terminal);
  assert.deepEqual(
    replay.hcs.filter(r => r.transactionId !== lostMessage.transactionId),
    result.hcs.filter(r => r.transactionId !== lostMessage.transactionId),
  );
  const recoveredMessage = replay.hcs.find(r => r.transactionId === lostMessage.transactionId);
  assert.equal(recoveredMessage?.status, "success");
  assert.equal(recoveredMessage?.sequence, 1);
  assert.equal(recoveredMessage?.topicLink, "https://hashscan.io/testnet/topic/0.0.77");
  assert.equal(recoveredMessage?.messageLink, "https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.77/messages/1");
  assert.deepEqual(f.names(), sent);
  assert.equal(hcs.rows.length, audited);
  const originalReceipt = f.receipts.get(hash(2))!;
  f.receipts.delete(hash(2));
  await assert.rejects(run(), /financial evidence/i);
  assert(evidence?.financial.some(r => r.hash === hash(2) && r.status === "unconfirmed"));
  assert.deepEqual(f.ctx.store.slice!.terminal, saved);
  assert.equal(state.read().scenario!.done, true);
  f.receipts.set(hash(2), originalReceipt);
  const earlier = Object.keys(f.ctx.store.transactions).find(k => k.endsWith("/request"))!;
  const history = f.ctx.store.transactions[earlier];
  delete f.ctx.store.transactions[earlier];
  await assert.rejects(run(), /financial evidence/i);
  f.ctx.store.transactions[earlier] = history;
  const originalEvidence = audit.evidence;
  audit.evidence = () => [];
  await assert.rejects(run(), /HCS evidence/i);
  assert.deepEqual(f.names(), sent);
  audit.evidence = originalEvidence;
  conflicted = true;
  await assert.rejects(run(), /canonical|checkpoint/i);
  assert(headChecks > 1);
  assert.deepEqual(f.names(), sent);
});

async function expiredSliceFixture() {
  const { createScenarioState } = await import("./run-state");
  const { createAudit } = await import("./audit");
  const { fakeHcs } = await import("./fakeAudit");
  const { createMarket } = await import("./market");
  const { tick } = await import("./run");
  const { executeSlice } = await import("./slice");
  const { feedAbi } = await import("../repo/abi");
  const { encodeFunctionData } = await import("viem");
  const f = await fixture(),
    state = createScenarioState(),
    hcs = fakeHcs();
  const audit = createAudit({ transport: hcs.port, initialTopic: "0.0.77", fetcher: hcs.fetcher });
  const start = 1000n,
    horizon = start + DEMO.inflowDays * DEMO.secondsPerDay;
  const id = state.start("slice", start, false, true),
    beta = f.address("beta"),
    agent = f.address("agent");
  const anchorHash = hash(901),
    anchorBlock = 1001n;
  const intent = {
    id,
    start: String(start),
    maturity: String(start + DEMO.billDays * DEMO.secondsPerDay),
    market: marketAddress,
    feed,
    cash,
    bill,
    borrower: agent,
    lender: beta,
    betaName: "beta.lenders.eth",
    gas: {},
    terminal: null,
    anchor: { hash: anchorHash, block: String(anchorBlock), blockHash: hash(Number(anchorBlock)) },
  };
  f.ctx.store.slice = structuredClone(intent);
  f.ctx.store.transactions[id + "/feed-anchor"] = [{ hash: anchorHash, state: "success" }];
  const offer = {
    ...f.offer,
    name: intent.betaName,
    resolvedLender: beta,
    chain: { ...f.offer.chain!, lender: beta },
    records: { ...f.offer.records!, lender: beta, rateBps: 485n, callFloorBps: 9900n },
  };
  let timestamp = start + 55n,
    discoveries = 0,
    orphan = false,
    requests = 1n,
    held = 0n;
  const clock = (at: bigint) => {
    timestamp = at;
    f.clock(at);
  };
  clock(timestamp);
  const head = async (block = timestamp) => ({ number: block, timestamp: block, hash: hash(Number(block)) });
  f.ledger.block = head;
  const read = f.ledger.read;
  f.ledger.read = async (to, abi, key, args = [], block, signer) => {
    if (key === "nextRequestId") return requests;
    if (key === "maturityTimestamp")
      return BigInt(block! <= horizon + 1n ? intent.maturity : (f.ctx.store.slice?.maturity ?? intent.maturity));
    if (key === "discountRateBps") return DEMO.discountRateBps;
    if (key === "pinnedUpdatedAt") return 0n;
    if (key === "getHeldAmountForByPartition") return held;
    if (key === "balanceOf" && to === bill) return DEMO.borrowerBills;
    if (key === "latestRoundData") return [1n, 100_000_000_000n, block, block, 1n];
    return read(to, abi, key, args, block, signer);
  };
  const network = {
    head,
    canonical: async (n: bigint, h: Hex) => !(orphan && n >= horizon) && hash(Number(n)) === h,
    proof: async (h: Hex) => {
      const old = h === anchorHash,
        n = old ? anchorBlock : timestamp;
      if (!old) assert.equal((await f.ledger.receipt(h)).status, "success");
      return {
        hash: h,
        block: n,
        blockHash: hash(Number(n)),
        from: f.ctx.operator.account.address,
        to: feed,
        data: encodeFunctionData({
          abi: feedAbi,
          functionName: "setMaturityTimestamp",
          args: [BigInt(old ? intent.maturity : f.ctx.store.slice!.maturity)],
        }),
        value: 0n,
        status: "success" as const,
      };
    },
    balance: async () => 10n ** 18n,
    quote: async () => ({ gas: 2n, gasPrice: 1n }),
  };
  const deps = {
    state,
    audit,
    plan: (actor: Actor) => state.plan(actor),
    offers: async () => {
      if (++discoveries === 2) clock(timestamp + 29n);
      if (f.ctx.store.slice?.id !== id && f.ctx.store.slice?.anchor) throw Error("Stopped after successor anchor");
      return { offers: [offer], rejected: [], notices: { [offer.name]: "Steady." } };
    },
  };
  const result = await tick("agent", { ...deps, market: createMarket(f.ctx) }, id + "/slice-open", {
    type: "borrow",
    lender: beta,
    lenderName: offer.name,
  });
  assert.equal(result.decision.reason, "revalidation-changed");
  clock(horizon + 1n);
  return {
    f,
    state,
    hcs,
    audit,
    network,
    id,
    horizon,
    clock,
    intent,
    close: (target = id) =>
      executeSlice(f.ctx, {
        abandonId: target,
        network,
        deps: {
          ...deps,
          offers: async () => assert.fail("Closure used the signing directory with its paid notice assessor."),
        },
        readonlyOffers: async () => ({
          offers: [offer],
          rejected: [],
          notices: { [offer.name]: "An uncached changed bulletin." },
        }),
      }),
    run: () => executeSlice(f.ctx, { deps, network }),
    orphan: (v: boolean) => {
      orphan = v;
    },
    requests: (n: bigint) => {
      requests = n;
    },
    held: (n: bigint) => {
      held = n;
    },
  };
}

test("expired unopened slice closure requires pristine canonical funds, original no-send jobs and acknowledged HCS", async () => {
  const x = await expiredSliceFixture(),
    store = x.f.ctx.store,
    journal = x.state.read();
  x.clock(x.horizon - 1n);
  await assert.rejects(x.close(), /expired|future inflow/i);
  x.clock(x.horizon + 1n);
  await assert.rejects(x.close(randomUUID()), /original|match|unknown/i);
  x.requests(2n);
  await assert.rejects(x.close());
  x.requests(1n);
  x.held(1n);
  await assert.rejects(x.close());
  x.held(0n);
  x.orphan(true);
  await assert.rejects(x.close());
  x.orphan(false);
  store.transactions[x.id + "/unknown"] = [{ hash: hash(902), state: "signed" }];
  await assert.rejects(x.close());
  delete store.transactions[x.id + "/unknown"];
  x.state.update(s => {
    s.active = x.id + "/slice-open";
  });
  await assert.rejects(x.close());
  x.state.update(s => {
    s.active = null;
    s.jobs[x.id + "/slice-open"].outcome!.reverted.push(hash(903));
  });
  await assert.rejects(x.close());
  x.state.update(s => {
    s.jobs = journal.jobs;
  });
  const inspect = x.audit.evidence;
  x.audit.evidence = id => inspect(id).filter(e => !e.phase.endsWith("/outcome/0"));
  await assert.rejects(x.close());
  x.audit.evidence = inspect;
  assert.equal(x.hcs.rows.length, 2);
  assert.equal(x.state.read().scenario!.done, false);
  assert.deepEqual(store.slice, x.intent);
  assert.deepEqual(x.f.names(), []);
});

test("expired unopened slice survives HCS and journal crash barriers and preserves exactly one successor clock and anchor", async () => {
  const x = await expiredSliceFixture(),
    store = x.f.ctx.store,
    oldRun = x.state.read();
  const firstPersist = x.f.ctx.persist;
  x.f.ctx.persist = () => {
    throw Error("closure intent interrupted");
  };
  await assert.rejects(x.close(), /closure intent interrupted/);
  assert.equal(store.abandonedSlices, undefined);
  assert.equal(x.hcs.rows.length, 2);
  x.f.ctx.persist = firstPersist;
  x.hcs.lose();
  await assert.rejects(x.close());
  assert.equal(x.hcs.rows.length, 3);
  assert.equal(x.state.read().scenario!.done, false);
  await assert.rejects(x.run());
  const oldNewId = x.hcs.port.newId;
  x.hcs.port.newId = () => assert.fail("Closure allocated a second native HCS ID");
  const persist = x.f.ctx.persist,
    update = x.state.update;
  let interruptArchive = true,
    interruptDone = true;
  x.f.ctx.persist = s => {
    if (interruptArchive && !s.slice) {
      interruptArchive = false;
      throw Error("archive interrupted");
    }
    return persist?.(s);
  };
  await assert.rejects(x.close(), /archive interrupted/);
  x.state.update = fn =>
    update(d => {
      fn(d);
      if (interruptDone && d.scenario?.done) {
        interruptDone = false;
        throw Error("disposition interrupted");
      }
    });
  await assert.rejects(x.close(), /disposition interrupted/);
  await assert.rejects(x.run());
  assert.equal(x.state.read().scenario!.done, false);
  const closed = await x.close();
  assert.equal(closed.status, "abandoned-unopened");
  assert.equal(closed.runId, x.id);
  assert(!("terminal" in closed));
  assert.equal(closed.financial.length, 1);
  assert.deepEqual(
    closed.hcs.map(row => row.sequence),
    [1, 2, 3],
  );
  assert(closed.hcs.every(row => row.messageLink && row.status === "success"));
  assert.equal(x.state.read().scenario!.disposition, "abandoned-unopened");
  assert.deepEqual(x.state.read().jobs, oldRun.jobs);
  assert.deepEqual(x.f.ctx.store.abandonedSlices?.[x.id].slice, x.intent);
  assert.deepEqual(await x.close(), closed);
  assert.deepEqual(x.f.names(), []);
  x.hcs.port.newId = oldNewId;
  let interruptNew = true;
  x.f.ctx.persist = s => {
    if (interruptNew && s.slice?.id && s.slice.id !== x.id) {
      interruptNew = false;
      throw Error("new intent interrupted");
    }
    return persist?.(s);
  };
  await assert.rejects(x.run(), /new intent interrupted/);
  const successor = x.state.read().scenario!;
  assert.notEqual(successor.id, x.id);
  assert.equal(successor.predecessor, x.id);
  x.clock(x.horizon + 101n);
  await assert.rejects(x.run(), /Stopped after successor anchor/);
  await assert.rejects(x.run(), /Stopped after successor anchor/);
  assert.equal(store.slice!.id, successor.id);
  assert.equal(store.slice!.start, successor.start);
  assert.deepEqual(x.state.read().abandonedScenarios?.[x.id], {
    ...oldRun.scenario,
    done: true,
    disposition: "abandoned-unopened",
  });
  assert.equal(BigInt(store.slice!.maturity), BigInt(successor.start) + DEMO.billDays * DEMO.secondsPerDay);
  assert.deepEqual(x.f.names(), ["setMaturityTimestamp"]);
  assert.deepEqual(await x.close(), closed);
  assert.equal(x.hcs.rows.length, 3);
});

test("borrow sends hold, request, bounded approval, fill in order and observes one chain block", async () => {
  const f = await fixture();
  const result = await f.market.execute("agent", { type: "borrow", quote: f.quote });
  assert.equal(result.transactionIds.length, 4);
  assert.deepEqual(f.names(), ["createHoldByPartition", "requestLoan", "approve", "fillRequest"]);
  assert.equal(f.ctx.store.loans.agent.loanId, "1");
  assert.equal(f.holds.get(1n)!.expirationTimestamp, 3700n);
  f.reads.length = 0;
  f.readonly();
  const o = await f.market.observe("agent", [f.offer], plan);
  assert.equal(o.now, 1000n);
  assert.equal(o.freeBills, 2n);
  assert.equal(o.loan?.id, 1n);
  assert.equal(o.loan?.assessment.status, "assessed");
  assert(f.reads.every(r => r.block === 99n));
  f.terms.haircutBps = 600n;
  const missing = await f.market.observe("agent", [f.offer], plan);
  assert.deepEqual(missing.loan?.assessment, { status: "parse-error", reason: "lender not verifiable" });
});

test("a failed fill stays recorded and the next refuse cancels only that request", async () => {
  const f = await fixture();
  f.fail("fillRequest");
  await assert.rejects(f.market.execute("agent", { type: "borrow", quote: f.quote }));
  assert.equal(f.ctx.store.loans.agent.requestId, "1");
  const recovered = await f.market.execute("agent", { type: "refuse" });
  assert(recovered.transactionIds.length > 0);
  assert.equal(f.names().at(-1), "cancelRequest");
  assert.equal(f.requests.get(1n)!.state, 3);
  assert.equal(f.holds.get(1n)!.amount, 0n);
  assert.equal(f.loans.size, 0);
});

test("a hold without a request is recovered on wait, including direct ATS reclaim after expiry", async () => {
  for (const expired of [false, true]) {
    const f = await fixture();
    f.fail("requestLoan");
    await assert.rejects(f.market.execute("agent", { type: "borrow", quote: f.quote }));
    if (expired) f.clock(4000n);
    await f.market.execute("agent", { type: "wait" });
    assert.equal(f.names().at(-1), expired ? "reclaimHoldByPartition" : "releaseUnusedHold");
    assert.equal(f.holds.get(1n)!.amount, 0n);
  }
});

test("an unknown signed fill is quarantined and never starts another loan", async () => {
  const f = await fixture();
  f.hide("fillRequest");
  await assert.rejects(f.market.execute("agent", { type: "borrow", quote: f.quote }));
  const sent = f.commands.length;
  await assert.rejects(f.market.execute("agent", { type: "borrow", quote: f.quote }));
  assert.equal(f.commands.length, sent);
  assert.equal(f.loans.size, 1);
});

test("overlapping borrowing cannot create a second active loan", async () => {
  const f = await fixture();
  await Promise.allSettled([
    f.market.execute("agent", { type: "borrow", quote: f.quote }),
    f.market.execute("agent", { type: "borrow", quote: f.quote }),
  ]);
  assert.equal(f.loans.size, 1);
  assert.equal(f.names().filter(n => n === "fillRequest").length, 1);
});

test("a restarted actor recovers the exact filled loan once its delayed receipt arrives", async () => {
  const f = await fixture();
  f.hide("fillRequest");
  await assert.rejects(f.market.execute("agent", { type: "borrow", quote: f.quote }));
  const count = f.commands.length;
  f.reveal();
  const { createMarket } = await import("./market");
  const restarted = { ...f.ctx, store: structuredClone(f.ctx.store) };
  const result = await createMarket(restarted).execute("agent", { type: "wait" });
  assert.equal(result.recovered, true);
  assert.equal(restarted.store.loans.agent.loanId, "1");
  assert.equal(f.commands.length, count);
  assert.deepEqual(result.transactionIds, [hash(1), hash(2), hash(3), hash(4)]);
});

test("a confirmed fill cannot be cancelled while the next chain read still reports Pending", async () => {
  const f = await fixture();
  f.hide("fillRequest");
  await assert.rejects(f.market.execute("agent", { type: "borrow", quote: f.quote }));
  f.reveal();
  const r = f.requests.get(1n)!;
  r.state = 1;
  await assert.rejects(f.market.execute("agent", { type: "wait" }), /fill/i);
  assert(!f.names().includes("cancelRequest"));
  r.state = 2;
  await f.market.execute("agent", { type: "wait" });
  assert.equal(f.ctx.store.loans.agent.loanId, "1");
});

test("an expired failed request cancels its reservation before the borrower reclaims the bills", async () => {
  const f = await fixture();
  f.fail("fillRequest");
  await assert.rejects(f.market.execute("agent", { type: "borrow", quote: f.quote }));
  f.clock(5000n);
  await f.market.execute("agent", { type: "wait" });
  assert.deepEqual(f.names().slice(-2), ["cancelRequest", "reclaimHoldByPartition"]);
  assert.equal(f.holds.get(1n)?.amount, 0n);
});

test("a pending guardian wait reports no fresh transactions and rejects unrelated request IDs", async () => {
  const f = await fixture();
  await f.market.execute("agent", { type: "request-approval", proposed: "borrow", loanId: null, quote: f.quote });
  const n = f.commands.length;
  const waiting = await f.market.execute("agent", { type: "refuse" });
  assert.deepEqual(waiting.transactionIds, []);
  assert.equal(waiting.pendingRequestId, 1n);
  await assert.rejects(f.market.approveRequest(19n));
  await assert.rejects(f.market.resumeRequest(1n), /guardian/i);
  assert.equal(f.commands.length, n);
});

test("malformed discovery identities cannot hide another open loan or make its observation throw", async () => {
  const f = await fixture();
  await f.market.execute("agent", { type: "borrow", quote: f.quote });
  const malformed = { ...f.offer, resolvedLender: "bad" as Address };
  assert.equal((await f.market.observe("agent", [malformed, f.offer], plan)).loan?.assessment.status, "assessed");
  assert.equal((await f.market.observe("agent", [malformed], plan)).loan?.assessment.status, "parse-error");
});

test("a payable ID cannot be spent twice or reused for a different amount", async () => {
  const f = await fixture();
  const first = await f.market.payBill("agent", 6n, "payroll");
  assert.equal(await f.market.payBill("agent", 6n, "payroll"), first);
  await assert.rejects(f.market.payBill("agent", 7n, "payroll"), /amount/i);
  assert.equal(f.names().filter(n => n === "transfer").length, 1);
  assert.notEqual(await f.market.payBill("agent", 6n, "payroll/extra"), first);
  assert.equal(await f.market.payBill("agent", 6n, "payroll"), first);
});

test("top-up, margin notice and liquidation use the correct caller and chain clock", async () => {
  const f = await fixture();
  await f.market.execute("agent", { type: "borrow", quote: f.quote });
  await f.market.execute("agent", { type: "top-up", loanId: 1n, amount: 10n });
  assert.deepEqual(f.names().slice(-2), ["approve", "topUp"]);
  assert.equal(f.loans.get(1n)?.principal, f.quote.principal - 10n);
  const count = f.commands.length;
  await assert.rejects(f.market.scheduleMarginCall("beta", 1n, 8000n, 1060n), /lender/);
  await assert.rejects(f.market.scheduleMarginCall("alpha", 1n, 8000n, 1059n), /notice/);
  assert.equal(f.commands.length, count);
  const scheduled = await f.market.scheduleMarginCall("alpha", 1n, 8000n, 1060n);
  assert.equal(await f.market.scheduleMarginCall("alpha", 1n, 8000n, 1060n), scheduled);
  await f.market.liquidate("alpha", 1n);
  assert.equal(f.names().at(-1), "liquidate");
});

test("guardian and refill reuse the immutable request with long expiry, then repay only the original loan", async () => {
  const f = await fixture();
  await f.market.execute("agent", { type: "borrow", quote: f.quote });
  const later = { ...f.quote, principal: 1_050_000n, requiresApproval: true };
  const result = await f.market.execute("agent", {
    type: "request-approval",
    proposed: "refinance",
    loanId: 1n,
    quote: later,
  });
  assert.equal(result.pendingRequestId, 2n);
  assert.equal(f.holds.get(2n)!.expirationTimestamp, 7000n);
  const count = f.commands.length;
  assert.equal((await f.market.execute("agent", { type: "wait" })).pendingRequestId, 2n);
  assert.equal(f.commands.length, count);
  const approval = await f.market.approveRequest(2n);
  f.fail("repay");
  await assert.rejects(f.market.resumeRequest(2n));
  assert.equal(f.loans.get(1n)!.state, 1);
  assert.equal(f.loans.get(2n)!.state, 1);
  const recovery = await f.market.execute("agent", { type: "refuse" });
  assert(recovery.transactionIds.length > 0);
  assert.equal(f.ctx.store.loans.agent.loanId, "2");
  assert.equal(f.loans.get(1n)!.state, 2);
  assert.equal(f.names().filter(n => n === "fillRequest").length, 2);
  const done = f.commands.length;
  assert.equal(await f.market.approveRequest(2n), approval);
  assert((await f.market.resumeRequest(2n)).transactionIds.length >= 3);
  assert.equal(f.commands.length, done);
});

test("overflowing cash approvals are refused before any transaction, and closed loan IDs survive repayment", async () => {
  const f = await fixture();
  await assert.rejects(
    f.market.execute("agent", { type: "borrow", quote: { ...f.quote, principal: 2n ** 63n } }),
    /int64/,
  );
  assert.equal(f.commands.length, 0);
  await f.market.execute("agent", { type: "borrow", quote: f.quote });
  await f.market.execute("agent", { type: "repay", loanId: 1n, amount: 1n });
  const approval = f.commands.filter(c => c.kind === "call" && c.functionName === "approve").at(-1);
  assert(approval?.kind === "call");
  assert.equal(
    approval.args[1],
    f.quote.principal + 10n + (f.quote.principal * f.quote.rateBps * 20n) / 3_600_000n + 1n,
  );
  assert.equal(f.ctx.store.loans.agent.loanId, "1");
  assert.equal((await f.market.observe("agent", [], plan)).loan, null);
});

test("a failed replacement fill preserves the old loan through cleanup", async () => {
  const f = await fixture();
  await f.market.execute("agent", { type: "borrow", quote: f.quote });
  f.fail("fillRequest");
  await assert.rejects(
    f.market.execute("agent", { type: "refinance", loanId: 1n, repayAmount: f.quote.principal + 10n, quote: f.quote }),
  );
  await f.market.execute("agent", { type: "wait" });
  assert.equal(f.ctx.store.loans.agent.loanId, "1");
  assert.equal(f.loans.get(1n)!.state, 1);
  assert.equal(f.names().includes("repay"), false);
});

test("repayment raises an allowance that covers current debt but misses the remaining interest", async () => {
  const f = await fixture();
  await f.market.execute("agent", { type: "borrow", quote: f.quote });
  const debt = f.quote.principal + 10n;
  f.allowances.set(f.address("agent"), debt);
  const n = f.commands.length;
  await f.market.execute("agent", { type: "repay", loanId: 1n, amount: debt });
  assert.deepEqual(f.names().slice(n), ["approve", "repay"]);
});

test("a guardian and a lender independently recheck the immutable refinance before either sends", async () => {
  const f = await fixture();
  const initial = { ...f.quote, principal: DEMO.firstPayable, collateral: 4n };
  await f.market.execute("agent", { type: "borrow", quote: initial });
  const replacement = { ...f.quote, principal: 550_036n, collateral: 6n, requiresApproval: true };
  const { pendingRequestId } = await f.market.execute("agent", {
    type: "request-approval",
    proposed: "refinance",
    loanId: 1n,
    quote: replacement,
  });
  assert.equal(pendingRequestId, 2n);
  const { fundingNeed, loanDebt } = await import("./policy");
  const livePlan = { ...plan, payables: [{ id: "new", amount: DEMO.refinancePayable, dueAt: 1_060n }] };
  const check = async (p: {
    actor: "agent" | "bot";
    requestId: bigint;
    principal: bigint;
    oldLoanId: bigint | null;
  }) => {
    assert.deepEqual(p, {
      actor: "agent",
      requestId: 2n,
      oldLoanId: 1n,
      oldHold: { id: 1n, amount: 4n, expiresAt: 3700n },
      principal: 550_036n,
      lender: f.address("alpha"),
      collateral: 6n,
      rateBps: 440n,
      termDays: 30n,
      thresholdFloorBps: 8000n,
      haircutBps: 200n,
      liquidationThresholdBps: 9900n,
    });
    const input = await f.market.observe(p.actor, [], livePlan);
    assert.equal(input.loan?.id, p.oldLoanId);
    if (
      input.cash + p.principal - loanDebt(input.loan!, input.now, input.secondsPerDay) <
      fundingNeed(input).protectedCash
    )
      throw new Error("Protected cash shortfall.");
  };
  f.clock(1060n);
  f.cashBalance(9_999n);
  await assert.rejects(f.market.approveRequest(2n, check), /shortfall/);
  assert(!f.names().includes("approveRequest"));
  f.cashBalance(10000n);
  await f.market.approveRequest(2n, check);
  f.clock(1120n);
  const before = f.commands.length;
  await assert.rejects(f.market.resumeRequest(2n, check), /shortfall/);
  assert.deepEqual(f.names().slice(before), ["approve"]);
  assert.equal(f.requests.get(2n)!.state, 1);
  assert.equal(f.loans.get(1n)!.state, 1);
  assert.equal((await f.market.execute("agent", { type: "wait" })).pendingRequestId, 2n);
  // Funding is now available. Fail the old repayment after fill, then prove its recovery bypasses opening checks.
  f.cashBalance(10_037n);
  f.fail("repay");
  await assert.rejects(f.market.resumeRequest(2n, check));
  assert.equal(f.requests.get(2n)!.state, 2);
  await f.market.resumeRequest(2n, async () => {
    assert.fail("A filled replacement must proceed to settlement");
  });
  assert.equal(f.loans.get(1n)!.state, 2);
  assert.equal(f.ctx.store.loans.agent.loanId, "2");
});

test("pre-approval policy may add back only a currently verifiable, sufficiently long ATS hold", async () => {
  const f = await fixture();
  await f.market.execute("agent", { type: "request-approval", proposed: "borrow", loanId: null, quote: f.quote });
  const h = f.holds.get(1n)!;
  const n = f.commands.length;
  h.amount = 0n;
  await assert.rejects(
    f.market.approveRequest(1n, async () => assert.fail("Released collateral entered policy")),
    /hold/i,
  );
  h.amount = f.quote.collateral;
  f.clock(h.expirationTimestamp - 10n);
  await assert.rejects(
    f.market.approveRequest(1n, async () => assert.fail("Expiring collateral entered policy")),
    /hold/i,
  );
  assert.equal(f.commands.length, n);
});

test("a signer uses its own named terms, enforces the requested floor and returns collateral on refusal", async () => {
  const { createMarket } = await import("./market");
  for (const outcome of ["floor-too-high", "rate-too-low", "terms-unavailable", "accepted"] as const) {
    const f = await fixture(),
      market = createMarket(f.ctx);
    const role = outcome === "floor-too-high" || outcome === "accepted" ? "alpha" : "beta";
    const lender = f.address(role);
    const own = {
      ...f.offer,
      name: role + ".lenders.eth",
      resolvedLender: lender,
      records: {
        ...f.offer.records!,
        lender,
        rateBps: role === "alpha" ? 440n : 485n,
        callFloorBps: role === "alpha" ? 8000n : 9900n,
      },
      chain: { ...f.offer.chain!, lender },
    };
    const alias = { ...own, name: "delta.lenders.eth", records: { ...own.records, rateBps: 400n } };
    const quote = {
      ...f.quote,
      lender,
      name: role === "beta" ? alias.name : own.name,
      rateBps: role === "beta" ? 400n : 500n,
      floorBps: outcome === "accepted" ? 8000n : 9900n,
    };
    const offers = outcome === "terms-unavailable" ? [alias] : [alias, own];
    const result = await market.execute("agent", { type: "borrow", quote }, "named-lender", { offers });
    assert.equal(f.requests.get(1n)!.thresholdFloorBps, quote.floorBps);
    assert.equal(result.lenderDecision?.reason, outcome);
    assert.equal(result.lenderDecision?.requestedFloorBps, String(quote.floorBps));
    if (outcome === "accepted") {
      assert.equal(f.loans.get(1n)!.repoRateBps, 440n);
      assert.equal(result.lenderDecision?.rateBps, "440");
    } else {
      assert.equal(f.loans.size, 0);
      assert.equal(f.holds.get(1n)!.amount, 0n);
      assert.equal(f.names().at(-1), "cancelRequest");
      assert.equal(market.operationStatus("agent", "named-lender"), "cancelled");
    }
    const n = f.commands.length;
    const replay = await market.execute("agent", { type: "borrow", quote }, "named-lender", { offers: [] });
    assert.deepEqual(replay.lenderDecision, result.lenderDecision);
    assert.equal(f.commands.length, n);
  }
});

test("the lender refuses its own first label under a different parent for immediate and guardian fills", async () => {
  const { createMarket } = await import("./market");
  for (const guardian of [false, true]) {
    const f = await fixture(),
      market = createMarket(f.ctx),
      wrong = { ...f.offer, name: "alpha.someone-else.eth" };
    const result = guardian
      ? await (async () => {
          await market.execute(
            "agent",
            { type: "request-approval", proposed: "borrow", loanId: null, quote: f.quote },
            "wrong-parent",
            { offers: [f.offer] },
          );
          await market.approveRequest(1n);
          return market.resumeRequest(1n, async (_p, accept) => {
            accept([wrong]);
          });
        })()
      : await market.execute("agent", { type: "borrow", quote: f.quote }, "wrong-parent", { offers: [wrong] });
    assert.equal(result.lenderDecision?.reason, "terms-unavailable");
    assert.equal(f.holds.get(1n)?.amount, 0n);
    assert.equal(f.loans.size, 0);
  }
});

test("a guardian refusal survives a lost cancellation receipt and returns all held bills once", async () => {
  const { createMarket } = await import("./market");
  const f = await fixture(),
    market = createMarket(f.ctx);
  const quote = { ...f.quote, floorBps: 8000n };
  const action = { type: "request-approval", proposed: "borrow", loanId: null, quote } as const;
  await market.execute("agent", action, "absent-on-fill", { offers: [f.offer] });
  await market.approveRequest(1n);
  f.hide("cancelRequest");
  await assert.rejects(
    market.resumeRequest(1n, async (_p, accept) => {
      accept([]);
    }),
  );
  assert.equal(f.loans.size, 0);
  f.reveal();
  const restarted = createMarket({ ...f.ctx, store: structuredClone(f.ctx.store) });
  const settled = await restarted.resumeRequest(1n);
  assert.equal(settled.lenderDecision?.reason, "terms-unavailable");
  assert(settled.transactionIds.includes(hash(f.names().indexOf("cancelRequest") + 1)));
  assert.equal(f.holds.get(1n)!.amount, 0n);
  assert.equal(f.names().filter(n => n === "cancelRequest").length, 1);
  assert.equal(restarted.operationStatus("agent", "absent-on-fill"), "cancelled");
});
test("an immediate admission survives an unknown lender allowance and its subsequent borrower cancellation", async () => {
  const { createMarket } = await import("./market");
  const f = await fixture(),
    market = createMarket(f.ctx);
  f.fail("approve");
  f.hide("approve");
  const a = { type: "borrow", quote: f.quote } as const;
  await assert.rejects(market.execute("agent", a, "allowance-lost", { offers: [f.offer] }));
  const store = structuredClone(f.ctx.store);
  const restarted = createMarket({ ...f.ctx, store });
  f.reveal();
  const recovered = await restarted.execute("agent", { type: "wait" });
  assert.equal(recovered.lenderDecision?.reason, "accepted");
  assert.equal(recovered.lenderDecision?.rateBps, "440");
  assert.deepEqual(recovered.failedTransactionIds, [hash(3)]);
  assert.deepEqual(recovered.transactionIds, [hash(1), hash(2), hash(4)]);
  assert.equal(f.holds.get(1n)!.amount, 0n);
  assert.equal(f.loans.size, 0);
  assert.equal(f.names().filter(n => n === "approve").length, 1);
});
test("a guardian fill revert and a crash after cancellation preserve the lender decision and all receipts on replay", async () => {
  const { createMarket } = await import("./market");
  const { createFakeScenario } = await import("./fakeMarket");
  const { approveAndResume, tick } = await import("./run");
  const f = await fixture(),
    x = createFakeScenario(100_000_000_000n, "guardian"),
    read = f.ledger.read;
  f.ledger.read = async (...args) => {
    if (args[2] === "mandates") return [f.address("guardian"), DEMO.principalCap, DEMO.maxRateBps, 1n];
    if (args[2] === "balanceOf" && args[0] === bill)
      return DEMO.borrowerBills - [...f.holds.values()].reduce((sum, h) => sum + h.amount, 0n);
    return read(...args);
  };
  x.deps.market = createMarket(f.ctx);
  x.deps.plan = () => cashPlan(1000n);
  x.deps.offers = async () => ({ offers: [f.offer], notices: { [f.offer.name]: "Calm." }, rejected: [] });
  const pending = await tick("agent", x.deps, "double-interruption");
  assert(pending.pendingRequestId);
  const id = pending.pendingRequestId;
  f.fail("fillRequest");
  f.hide("fillRequest");
  await assert.rejects(approveAndResume(id, x.deps));
  f.reveal();
  const save = x.state.update;
  let crash = true;
  x.deps.state = {
    ...x.state,
    update: fn =>
      save(s => {
        fn(s);
        if (crash && s.requests[String(id)].outcome && f.names().includes("cancelRequest")) {
          crash = false;
          throw Error("lost outcome after cancel");
        }
      }),
  };
  await assert.rejects(approveAndResume(id, x.deps), /lost outcome after cancel/);
  const count = f.commands.length;
  x.deps.market = createMarket({ ...f.ctx, store: structuredClone(f.ctx.store) });
  await assert.rejects(approveAndResume(id, x.deps), /operation-cancelled/);
  assert.equal(f.commands.length, count);
  const row = (await x.deps.audit.read(25)).find(r => r.actor === "lender" && r.reason === "operation-cancelled")!;
  assert.equal(row.lenderDecision?.reason, "accepted");
  assert.equal(row.lenderDecision?.rateBps, "440");
  for (const [name, status] of [
    ["fillRequest", "reverted"],
    ["cancelRequest", "success"],
  ] as const)
    assert(row.receipts?.some(([h, s]) => h === hash(f.names().indexOf(name) + 1) && s === status));
  assert.equal(x.state.read().guardianActive, null);
});

test("a rejected standalone top-up leaves the actor able to repay on the next decision", async () => {
  const f = await fixture();
  await f.market.execute("agent", { type: "borrow", quote: f.quote });
  await assert.rejects(
    f.market.execute("agent", { type: "top-up", loanId: 1n, amount: f.quote.principal + 1n }),
    /Top-up/,
  );
  await f.market.execute("agent", { type: "repay", loanId: 1n, amount: f.quote.principal + 10n });
  assert.equal(f.loans.get(1n)!.state, 2);
});

test("an orphaned deployment getter block cannot publish the market entity", async () => {
  const { deployMarket } = await import("./market");
  const f = await fixture();
  f.ctx.store.market = null;
  let proofs = 0;
  const original = f.ledger.deployment;
  f.ledger.deployment = async id => ({ ...(await original(id)), blockHash: hash(++proofs) });
  await assert.rejects(deployMarket(f.ctx), /canonical|changed|orphan/i);
  assert.equal(f.ctx.store.market, null);
  assert.equal(f.commands.filter(c => c.kind === "deploy").length, 1);
});
test("market deployment and selected accounts resume without duplicate funding, minting or issuance", async () => {
  const { ensureAccounts } = await import("./accounts");
  const { deployMarket } = await import("./market");
  const f = await fixture();
  f.ledger.entity = async (kind, address) => (kind === "contracts" ? "0.0.101" : "0.0." + BigInt(address));
  f.ctx.store.accounts = [];
  f.ctx.store.market = null;
  assert.equal((await deployMarket(f.ctx)).address, marketAddress);
  const sent = f.commands.length;
  await deployMarket(f.ctx);
  assert.equal(sent, f.commands.length);
  f.fail("issue");
  await assert.rejects(ensureAccounts(f.ctx, ["beta", "agent", "guardian"]));
  const funded = f.names().filter(n => n === "fund").length;
  await ensureAccounts(f.ctx, ["beta", "agent", "guardian"]);
  assert.equal(f.names().filter(n => n === "fund").length, funded);
  assert.equal(f.names().filter(n => n === "mint").length, 1);
  assert.deepEqual(f.ctx.store.accounts.map(a => a.role).sort(), ["agent", "beta", "guardian"]);
  const done = f.commands.length;
  await ensureAccounts(f.ctx, ["beta", "agent", "guardian"]);
  assert.equal(f.commands.length, done);
  assert.equal(f.names().filter(n => n === "publishTerms").length, 1);
  assert.equal(f.names().filter(n => n === "setLenderAllowed").length, 1);
  const deploy = f.commands.find(c => c.kind === "deploy");
  assert(deploy?.kind === "deploy");
  assert.deepEqual(deploy.args, [bill, addr(15), cash, feed, 60n, 600n, 60n, 60n]);
  const { verifyRemainingAccounts } = await import("./accounts");
  const { verifyKnownAccounts } = await import("./accounts");
  const invalid = await fixture(),
    bad = invalid.ctx.store.accounts.find(a => a.role === "gamma")!,
    before = bad.address;
  bad.address = addr(51);
  await assert.rejects(ensureAccounts(invalid.ctx, ["alpha", "gamma", "bot"]), /signer/);
  assert.equal(invalid.commands.length, 0);
  bad.address = before;
  bad.accountId = "0.0.77";
  await assert.rejects(
    verifyKnownAccounts(invalid.ctx, ["alpha", "gamma", "bot"], async () => ({
      account: "0.0.78",
      evm_address: before,
    })),
    /Mirror identity/,
  );
  assert.equal(invalid.commands.length, 0);
  await ensureAccounts(f.ctx, ["alpha", "gamma", "bot"]);
  const prepared = f.commands.length,
    ac = (r: Role) => f.ctx.store.accounts.find(a => a.role === r)!;
  assert.equal(f.names().filter(n => n === "fund").length, 6);
  assert.equal(f.names().filter(n => n === "setLenderAllowed").length, 6);
  await ensureAccounts(f.ctx, ["alpha", "gamma", "bot"]);
  assert.equal(f.commands.length, prepared);
  const allow = new Set<string>();
  const listed = f.ctx.store.accounts;
  for (const [i, a] of listed.entries()) a.accountId = "0.0." + (100 + i);
  let wrong = false;
  const mirror = async (address: Address) => ({
    account: listed.find(a => a.address === address)!.accountId,
    evm_address: wrong ? zeroAddress : address,
  });
  f.ledger.read = async (to, _abi, name, args, block) => {
    assert.equal(block, 125n);
    if (name === "isInControlList" || name === "isAssociated") return true;
    if (name === "balanceOf") return args?.[0] === ac("bot").address ? (to === bill ? 11n : 10_000n) : 2_000_000n;
    if (name === "outstandingPrincipal") return 0n;
    if (name === "lenderTerms") return args?.[0] === ac("gamma").address ? [600n, 9500n, true] : [200n, 9900n, true];
    if (name === "mandates") return [ac("guardian").address, 2_000_000n, 1000n, 1_000_000n];
    if (name === "lenderAllowed") {
      allow.add(args!.join("/"));
      return true;
    }
    throw Error("Unexpected getter " + name);
  };
  await verifyRemainingAccounts(f.ctx, 125n, mirror);
  assert.equal(allow.size, 6);
  wrong = true;
  await assert.rejects(verifyRemainingAccounts(f.ctx, 125n, mirror), /Mirror identity/);
  const { remainingHistory } = await import("../../scripts/remainder");
  const { encodeFunctionData } = await import("viem");
  const net = {
    proof: async (h: Hex) => {
      const cmd = f.commands[Number(BigInt(h)) - 1];
      assert(cmd && cmd.kind !== "deploy");
      return {
        hash: h,
        from: cmd.signer === "operator" ? f.ctx.operator.account.address : ac(cmd.signer).address,
        to: cmd.to,
        data:
          cmd.kind === "call"
            ? encodeFunctionData({ abi: cmd.abi, functionName: cmd.functionName, args: cmd.args })
            : ("0x" as const),
        value: cmd.kind === "fund" ? cmd.value : 0n,
        status: (await f.ledger.receipt(h)).status as "success" | "reverted",
        block: 110n,
        blockHash: hash(110),
      };
    },
    canonical: async (n: bigint, h: Hex) => h === hash(Number(n)),
  };
  const associations = { alpha: false, gamma: false, bot: false },
    inventory = () => remainingHistory(f.ctx, net, 125n, associations);
  f.ctx.store.remainder = {
    v: 1,
    runId: randomUUID(),
    repaymentHash: hash(900),
    repaymentBlock: "99",
    repaymentBlockHash: hash(99),
    market: marketAddress,
    parent: "lenders.eth",
    parentHash: hash(910),
    gas: {},
  };
  const oldNet = { ...net, proof: async (h: Hex) => ({ ...(await net.proof(h)), block: 98n, blockHash: hash(98) }) };
  await assert.rejects(remainingHistory(f.ctx, oldNet, 125n, associations), /evidence|receipt/);
  assert((await remainingHistory(f.ctx, oldNet)).every(r => r.status === "unconfirmed"));
  const stage = f.ctx.store.remainder;
  stage.accountsBlock = { number: "109", hash: hash(109) };
  assert((await remainingHistory(f.ctx, net)).every(r => r.status === "unconfirmed"));
  delete stage.accountsBlock;
  stage.associations = { alpha: { number: "110", hash: hash(110), associated: true } };
  assert.equal(
    (await remainingHistory(f.ctx, net)).find(r => r.phase === "setup/alpha/associate")?.status,
    "unconfirmed",
  );
  delete stage.associations;
  assert((await inventory()).some(r => r.phase === "setup/alpha/mint"));
  const mint = f.ctx.store.transactions["setup/alpha/mint"];
  delete f.ctx.store.transactions["setup/alpha/mint"];
  await assert.rejects(inventory(), /required|inventory/);
  f.ctx.store.transactions["setup/alpha/mint"] = [
    { hash: f.ctx.store.transactions["setup/beta/mint"][0].hash, state: "success" },
  ];
  let mistaken: string | undefined;
  await assert.rejects(
    remainingHistory(f.ctx, net, 125n, associations, rows => {
      mistaken = rows.find(r => r.phase === "setup/alpha/mint")?.status;
    }),
    /evidence|intent/,
  );
  assert.equal(mistaken, "unconfirmed");
  f.ctx.store.transactions["setup/alpha/mint"] = mint;
  await assert.rejects(remainingHistory(f.ctx, net, 109n, associations), /evidence|block/);
  const associated = f.ctx.store.transactions["setup/alpha/associate"];
  delete f.ctx.store.transactions["setup/alpha/associate"];
  await assert.rejects(inventory(), /required|inventory/);
  await remainingHistory(f.ctx, net, 125n, { ...associations, alpha: true });
  f.ctx.store.transactions["setup/alpha/associate"] = associated;
  const { gasFundedContext } = await import("./slice");
  const phase = "setup/gamma/terms",
    budget = f.ctx.store.remainder.gas,
    who = ac("gamma").address;
  const gasNetwork = {
    ...net,
    balance: async (a: Address, b: bigint) => (a === who && b !== 110n ? 0n : 1000n),
    quote: async () => ({ gas: 100n, gasPrice: 1n }),
  };
  budget[phase + "/gas/0"] = { address: who, required: "100", amount: "100" };
  const command = f.commands.find(c => c.kind === "call" && c.functionName === "publishTerms" && c.signer === "gamma")!;
  await gasFundedContext(f.ctx, gasNetwork, ["gamma"], () => budget).beforeSend!(phase, command);
  assert.deepEqual(Object.keys(budget), [phase + "/gas/0"]);
  const firstGas = f.ctx.store.transactions[phase + "/gas/0"][0];
  firstGas.state = "reverted";
  const gasProof = async (h: Hex) => ({
    ...(await net.proof(h)),
    status: h === firstGas.hash ? ("reverted" as const) : ("success" as const),
  });
  await gasFundedContext(f.ctx, { ...gasNetwork, proof: gasProof }, ["gamma"], () => budget).beforeSend!(
    phase,
    command,
  );
  const rows = await remainingHistory(f.ctx, { ...net, proof: gasProof }, 125n, associations);
  assert.deepEqual(
    rows.filter(r => r.phase.startsWith(phase + "/gas/")).map(r => r.status),
    ["reverted", "success"],
  );
});

test("overlapping role signers, numeric IDs and duplicate roles stop before account funding", async () => {
  const { ensureAccounts } = await import("./accounts");
  for (const kind of ["address", "numeric ID", "role"]) {
    const f = await fixture(),
      beta = f.ctx.store.accounts.find(a => a.role === "beta")!,
      alpha = f.ctx.store.accounts.find(a => a.role === "alpha")!;
    if (kind === "address") Object.assign(alpha, { address: beta.address, key: beta.key });
    if (kind === "numeric ID") alpha.accountId = beta.accountId = "0.0.321";
    if (kind === "role") f.ctx.store.accounts.push({ ...alpha });
    f.ctx.beforeSend = async () => assert.fail("Account setup attempted a payment");
    await assert.rejects(ensureAccounts(f.ctx, ["alpha", "gamma", "bot"]), /overlap/i);
    assert.equal(f.commands.length, 0);
  }
});

test("the optional association uses the role's own canonical funding block within the admitted setup", async () => {
  const { readOriginalAssociation } = await import("../../scripts/remainder");
  const f = await fixture(),
    address = f.address("alpha"),
    h = hash(81);
  f.ctx.store.remainder = {
    v: 1,
    runId: randomUUID(),
    repaymentHash: hash(900),
    repaymentBlock: "99",
    repaymentBlockHash: hash(99),
    market: marketAddress,
    parent: "lenders.eth",
    parentHash: hash(910),
    gas: {},
  };
  f.ctx.store.transactions["setup/alpha/fund"] = [{ hash: h, state: "success" }];
  const stage = f.ctx.store.remainder,
    reads: bigint[] = [];
  f.ledger.read = async (_to, _abi, _name, _args, block) => {
    reads.push(block!);
    return block === 110n;
  };
  const proof = {
    hash: h,
    status: "success" as const,
    from: f.ctx.operator.account.address,
    to: address,
    data: "0x" as const,
    value: DEMO.accountFundingWei,
    block: 110n,
    blockHash: hash(110),
  };
  const net = {
    proof: async () => proof,
    canonical: async (n: bigint, h: Hex) => h === hash(Number(n)),
    head: async (n = 124n) => ({ number: n, hash: hash(Number(n)), timestamp: 1000n }),
    balance: async () => 0n,
    quote: async () => ({ gas: 0n, gasPrice: 1n }),
  };
  const check = () => readOriginalAssociation(f.ctx, net, "alpha", address, "fund");
  assert.equal(await check(), true);
  assert.deepEqual(reads, [110n]);
  assert.deepEqual(stage.associations?.alpha, { number: "110", hash: hash(110), associated: true });
  for (const n of [98, 111, 126]) {
    stage.associations!.alpha = { number: String(n), hash: hash(n), associated: false };
    await assert.rejects(check(), /association|funding/i);
  }
  stage.associations!.alpha = { number: "110", hash: hash(110), associated: true };
  stage.accountsBlock = { number: "109", hash: hash(109) };
  await assert.rejects(check(), /association|funding/i);
  delete stage.accountsBlock;
  proof.to = f.address("beta");
  await assert.rejects(check(), /association|funding/i);
});

test("the signing hook durably saves exactly the hash of the returned bytes before the sender sees them", async () => {
  const { checkpointSigner } = await import("./ledger");
  const { keccak256 } = await import("viem");
  const original = privateKeyToAccount(generatePrivateKey());
  let signatures = 0;
  const order: string[] = [];
  const fake = {
    ...original,
    signTransaction: async () => {
      signatures++;
      return "0x123456" as const;
    },
  };
  const tracked = checkpointSigner(fake, id => {
    assert.equal(id, keccak256("0x123456"));
    order.push("saved");
  });
  assert.equal(await tracked.signTransaction({ to: zeroAddress, value: 1n }), "0x123456");
  order.push("returned");
  assert.deepEqual(order, ["saved", "returned"]);
  assert.equal(signatures, 1);
  const guarded = checkpointSigner(
    fake,
    () => assert.fail("Underfunded transaction was checkpointed"),
    async (address, required) => {
      assert.equal(address, original.address);
      assert.equal(required, 43n);
      throw Error("Insufficient confirmed HBAR.");
    },
  );
  await assert.rejects(
    guarded.signTransaction({ to: zeroAddress, type: "legacy", value: 1n, gas: 7n, gasPrice: 6n }),
    /Insufficient confirmed HBAR/,
  );
  assert.equal(signatures, 1);
  await assert.rejects(
    checkpointSigner(fake, () => {
      throw new Error("Disk unavailable");
    }).signTransaction({ to: zeroAddress, value: 1n }),
    /Disk unavailable/,
  );
});

test("guardian recovery cancels a hold with insufficient remaining term and reclaims an expired hold", async () => {
  for (const expired of [false, true]) {
    const f = await fixture();
    await f.market.execute("agent", { type: "request-approval", proposed: "borrow", loanId: null, quote: f.quote });
    const expiry = f.holds.get(1n)!.expirationTimestamp;
    f.clock(expiry - f.quote.termDays * 60n - 600n);
    assert.equal((await f.market.execute("agent", { type: "wait" })).pendingRequestId, 1n);
    f.clock(expired ? expiry + 1n : expiry - f.quote.termDays * 60n - 599n);
    const count = f.commands.length;
    const result = await f.market.execute("agent", { type: "refuse" });
    assert.equal(result.pendingRequestId, undefined);
    assert.equal(result.recovered, true);
    assert.deepEqual(f.names().slice(count), expired ? ["cancelRequest", "reclaimHoldByPartition"] : ["cancelRequest"]);
    assert.equal(f.holds.get(1n)!.amount, 0n);
    assert.equal(f.ctx.store.loans.agent.opening, null);
  }
});

test("a lender refreshes a consumed or changed allowance before the final policy callback", async () => {
  for (const current of [0n, 1_500_000n]) {
    const f = await fixture();
    await f.market.execute("agent", { type: "request-approval", proposed: "borrow", loanId: null, quote: f.quote });
    await f.market.approveRequest(1n);
    await assert.rejects(
      f.market.resumeRequest(1n, async () => {
        throw new Error("veto");
      }),
      /veto/,
    );
    f.allowances.set(f.address("alpha"), current);
    const count = f.commands.length;
    await f.market.resumeRequest(1n, async () => {
      assert.equal(f.allowances.get(f.address("alpha")), f.quote.principal);
    });
    assert.deepEqual(f.names().slice(count), ["approve", "fillRequest"]);
  }
});

test("observation refreshes each resolved lender's terms and liquidity at its pinned head", async () => {
  const f = await fixture();
  f.terms.availableCash = 7n;
  f.terms.published = false;
  const original = f.ledger.read;
  f.ledger.read = async (to, abi, name, args, block, caller) => {
    if (name === "lenderTerms" && args?.[0] === f.address("beta")) throw new Error("unavailable");
    return original(to, abi, name, args, block, caller);
  };
  const second = { ...f.offer, resolvedLender: f.address("beta") };
  const out = await f.market.observe("agent", [f.offer, second], plan);
  assert.equal(out.offers[0].chain?.availableCash, 7n);
  assert.equal(out.offers[0].chain?.published, false);
  assert.equal(out.offers[1].chain, null);
  assert.equal(f.offer.chain?.availableCash, 2_000_000n);
  assert(f.reads.every(r => r.block === 99n));
});

test("request snapshots that differ from verified quote economics cannot be approved or filled", async () => {
  for (const guardian of [false, true]) {
    for (const field of ["haircutBps", "liquidationThresholdBps"] as const) {
      const f = await fixture();
      f.terms[field] -= 1n;
      const action: Action = guardian
        ? { type: "request-approval", proposed: "borrow", loanId: null, quote: f.quote }
        : { type: "borrow", quote: f.quote };
      await assert.rejects(f.market.execute("agent", action), /terms|quote/i);
      assert.deepEqual(f.names(), ["createHoldByPartition", "requestLoan"]);
      await f.market.execute("agent", { type: "wait" });
      assert.equal(f.requests.get(1n)?.state, 3);
      assert.equal(f.holds.get(1n)?.amount, 0n);
    }
  }
});

test("a reader keeps the same loan journal version while a later block's borrow finishes", async () => {
  const f = await fixture();
  let resume!: () => void, started!: () => void;
  const blocked = new Promise<void>(resolve => {
    resume = resolve;
  });
  const reading = new Promise<void>(resolve => {
    started = resolve;
  });
  const read = f.ledger.read;
  f.ledger.read = async (to, abi, name, args, block, caller) => {
    if (name === "cashScale") {
      started();
      await blocked;
    }
    if (name === "getLoan" && block === 99n) return { state: 0 };
    return read(to, abi, name, args, block, caller);
  };
  const observing = f.market.observe("agent", [f.offer], plan);
  await reading;
  await f.market.execute("agent", { type: "borrow", quote: f.quote });
  resume();
  assert.equal((await observing).loan, null);
});

test("operation IDs deduplicate overlapping and dropped top-ups and bind all action contents", async () => {
  const f = await fixture();
  await f.market.execute("agent", { type: "borrow", quote: f.quote }, "opening");
  const a = { type: "top-up", loanId: 1n, amount: 10n } as const;
  const [original, overlap] = await Promise.all([
    f.market.execute("agent", a, "choice-1"),
    f.market.execute("agent", a, "choice-1"),
  ]);
  assert.deepEqual(overlap.transactionIds, original.transactionIds);
  assert.equal(f.names().filter(n => n === "topUp").length, 1);
  const { createMarket } = await import("./market");
  const restarted = createMarket({ ...f.ctx, store: structuredClone(f.ctx.store) });
  assert.deepEqual((await restarted.execute("agent", a, "choice-1")).transactionIds, original.transactionIds);
  await assert.rejects(restarted.execute("agent", { ...a, amount: 11n }, "choice-1"), /different|bound/i);
  await restarted.execute("agent", a, "choice-2");
  assert.equal(f.loans.get(1n)?.principal, f.quote.principal - 20n);
  assert.equal(restarted.operationStatus("agent", "choice-1"), "complete");
  assert.equal(restarted.operationStatus("agent", "another"), "unseen");
  await assert.rejects(restarted.execute("agent", a, ""), /ID/i);
  await assert.rejects(restarted.payBill("agent", 10n, ""), /ID/i);
});

test("observation pairs a post-fill head with the completed loan when head acquisition overlaps a borrow", async () => {
  const f = await fixture();
  let resume!: () => void, started!: () => void;
  const blocked = new Promise<void>(resolve => {
    resume = resolve;
  });
  const reading = new Promise<void>(resolve => {
    started = resolve;
  });
  let first = true;
  f.ledger.block = async () => {
    if (first) {
      first = false;
      started();
      await blocked;
    }
    return { number: f.ctx.store.loans.agent.loanId === "1" ? 100n : 99n, timestamp: 1000n };
  };
  const observing = f.market.observe("agent", [f.offer], plan);
  await reading;
  await f.market.execute("agent", { type: "borrow", quote: f.quote });
  f.reads.length = 0;
  resume();
  const input = await observing;
  assert.equal(input.loan?.id, 1n);
  assert.equal(input.outstandingPrincipal, f.quote.principal);
  assert(f.reads.every(r => r.block === 100n));
});

test("continued loan changes during head acquisition fail closed without reading an incoherent snapshot", async () => {
  const f = await fixture();
  let selections = 0;
  f.ledger.block = async () => {
    f.ctx.store.loans.agent.loanId = String(++selections);
    return { number: BigInt(selections), timestamp: 1000n };
  };
  await assert.rejects(f.market.observe("agent", [f.offer], plan), /loan.*changed|stable.*observation/i);
  assert.equal(selections, 2);
  assert.equal(f.reads.length, 0);
});

test("a mined fill awaiting its receipt is unobservable until an authorized wait reconciles it", async () => {
  const { MarketObservationPendingError } = await import("./market");
  const f = await fixture();
  f.hide("fillRequest");
  let release!: () => void, applied!: () => void;
  const blocked = new Promise<void>(resolve => {
    release = resolve;
  });
  const mined = new Promise<void>(resolve => {
    applied = resolve;
  });
  const receipt = f.ledger.receipt;
  f.ledger.receipt = async hash => {
    if (f.loans.size === 1) {
      applied();
      await blocked;
    }
    return receipt(hash);
  };
  const borrowing = assert.rejects(f.market.execute("agent", { type: "borrow", quote: f.quote }), /unavailable/i);
  await mined;
  try {
    assert.equal(f.loans.get(1n)?.state, 1);
    assert.equal(f.ctx.store.loans.agent.loanId, null);
    const count = f.commands.length,
      reads = f.reads.length;
    await assert.rejects(
      f.market.observe("agent", [f.offer], plan),
      error => error instanceof MarketObservationPendingError && error.actor === "agent" && error.phase === "filling",
    );
    assert.equal(f.commands.length, count);
    assert.equal(f.reads.length, reads);
  } finally {
    release();
    await borrowing;
  }
  f.reveal();
  const recovered = await f.market.execute("agent", { type: "wait" });
  assert.equal(recovered.recovered, true);
  assert.equal((await f.market.observe("agent", [f.offer], plan)).loan?.id, 1n);
});

test("observation rejects a fill that becomes uncertain while selecting the chain head", async () => {
  const { MarketObservationPendingError } = await import("./market");
  const f = await fixture(),
    block = f.ledger.block;
  let observing = true;
  f.hide("fillRequest");
  f.ledger.block = async () => {
    if (observing) {
      observing = false;
      await assert.rejects(f.market.execute("agent", { type: "borrow", quote: f.quote }), /unavailable/i);
    }
    return block();
  };
  await assert.rejects(
    f.market.observe("agent", [f.offer], plan),
    error => error instanceof MarketObservationPendingError && error.phase === "filling",
  );
  assert.equal(f.loans.get(1n)?.state, 1);
  assert.equal(f.ctx.store.loans.agent.loanId, null);
});

test("a replacement awaiting original-loan settlement keeps observations retryable until settlement", async () => {
  const { MarketObservationPendingError } = await import("./market");
  const f = await fixture();
  await f.market.execute("agent", { type: "borrow", quote: f.quote });
  f.fail("repay");
  await assert.rejects(
    f.market.execute("agent", {
      type: "refinance",
      loanId: 1n,
      repayAmount: f.quote.principal + 10n,
      quote: {
        ...f.quote,
        name: "beta.lenders.eth",
        lender: f.address("beta"),
        rateBps: lenderParams.beta.rateBps,
        floorBps: lenderParams.beta.callFloorBps,
      },
    }),
  );
  assert.equal(f.ctx.store.loans.agent.loanId, "1");
  assert.equal(f.ctx.store.loans.agent.lenderName, f.quote.name);
  assert.equal(f.ctx.store.loans.agent.opening?.lenderName, "beta.lenders.eth");
  assert.equal(f.loans.get(2n)?.state, 1);
  await assert.rejects(
    f.market.observe("agent", [f.offer], plan),
    error => error instanceof MarketObservationPendingError && error.phase === "settling",
  );
  await f.market.execute("agent", { type: "wait" });
  assert.equal((await f.market.observe("agent", [f.offer], plan)).loan?.id, 2n);
  assert.equal(f.ctx.store.loans.agent.lenderName, "beta.lenders.eth");
});

test("a restarted guardian wait reports only newly resolved approval or allowance receipts once", async () => {
  const { createMarket } = await import("./market");
  for (const name of ["approveRequest", "approve"] as const)
    for (const reverted of [false, true]) {
      const f = await fixture();
      await f.market.execute("agent", { type: "request-approval", proposed: "borrow", loanId: null, quote: f.quote });
      if (name === "approve") await f.market.approveRequest(1n);
      f.hide(name);
      if (reverted) f.fail(name);
      if (name === "approveRequest") await assert.rejects(f.market.approveRequest(1n));
      else await assert.rejects(f.market.resumeRequest(1n));
      const count = f.commands.length,
        id = hash(count);
      const restarted = createMarket({ ...f.ctx, store: structuredClone(f.ctx.store) });
      await assert.rejects(restarted.execute("agent", { type: "wait" }));
      f.reveal();
      const recovered = await restarted.execute("agent", { type: "wait" });
      assert.deepEqual(recovered.transactionIds, reverted ? [] : [id]);
      assert.deepEqual(recovered.failedTransactionIds, reverted ? [id] : undefined);
      assert.equal(recovered.pendingRequestId, 1n);
      assert.equal(recovered.recovered, true);
      assert.deepEqual(await restarted.execute("agent", { type: "refuse" }), {
        transactionIds: [],
        pendingRequestId: 1n,
      });
      assert.equal(f.commands.length, count);
    }
});

test("a new wait discards unsigned standalone top-up or repayment even after a confirmed allowance", async () => {
  for (const kind of ["top-up", "repay"] as const) {
    const f = await fixture();
    await f.market.execute("agent", { type: "borrow", quote: f.quote });
    f.hide("approve");
    const a = { type: kind, loanId: 1n, amount: 10n };
    await assert.rejects(f.market.execute("agent", a, "old-decision"));
    f.reveal();
    const count = f.commands.length;
    const { createMarket } = await import("./market");
    const restarted = createMarket({ ...f.ctx, store: structuredClone(f.ctx.store) });
    const recovered = await restarted.execute("agent", { type: "refuse" });
    assert.equal(recovered.recovered, true);
    assert.equal(f.commands.length, count);
    assert.equal(f.loans.get(1n)?.principal, f.quote.principal);
    assert.equal(f.loans.get(1n)?.state, 1);
    assert.equal(restarted.operationStatus("agent", "old-decision"), "cancelled");
    await restarted.execute("agent", a, "old-decision");
    assert.equal(f.commands.length, count);
  }
});

test("recovery reconciles an already signed standalone transfer without issuing a new one", async () => {
  const f = await fixture();
  await f.market.execute("agent", { type: "borrow", quote: f.quote });
  f.hide("topUp");
  const action = { type: "top-up", loanId: 1n, amount: 10n } as const;
  await assert.rejects(f.market.execute("agent", action, "signed-top-up"));
  const count = f.commands.length;
  await assert.rejects(f.market.execute("agent", { type: "wait" }));
  assert.equal(f.commands.length, count);
  f.reveal();
  const recovered = await f.market.execute("agent", { type: "wait" });
  assert.equal(recovered.recovered, true);
  assert.equal(f.market.operationStatus("agent", "signed-top-up"), "complete");
  assert.deepEqual((await f.market.execute("agent", action, "signed-top-up")).transactionIds, recovered.transactionIds);
  assert.equal(f.commands.length, count);
});

test("a restarted wait exposes a newly resolved reverted fill alongside confirmed cleanup IDs", async () => {
  const f = await fixture();
  f.fail("fillRequest");
  f.hide("fillRequest");
  await assert.rejects(f.market.execute("agent", { type: "borrow", quote: f.quote }, "delayed-revert"));
  f.reveal();
  const { createMarket } = await import("./market");
  const restarted = createMarket({ ...f.ctx, store: structuredClone(f.ctx.store) });
  const recovered = await restarted.execute("agent", { type: "wait" });
  assert.deepEqual(recovered.failedTransactionIds, [hash(4)]);
  assert.deepEqual(recovered.transactionIds, [hash(1), hash(2), hash(3), hash(5)]);
  assert.equal(restarted.operationStatus("agent", "delayed-revert"), "cancelled");
});

test("retrying the original pending operation returns the hold and request evidence after response loss", async () => {
  const f = await fixture();
  const action = { type: "request-approval", proposed: "borrow", loanId: null, quote: f.quote } as const;
  const original = await f.market.execute("agent", action, "pending");
  const repeated = await f.market.execute("agent", action, "pending");
  assert.deepEqual(repeated.transactionIds, original.transactionIds);
  assert.deepEqual((await f.market.execute("agent", { type: "wait" })).transactionIds, []);
  assert.equal(f.commands.length, 2);
});

test("a restart before the first signature clears stale standalone intent on wait", async () => {
  const f = await fixture();
  await f.market.execute("agent", { type: "borrow", quote: f.quote });
  let disk: Context["store"] | undefined;
  const read = f.ledger.read;
  f.ledger.read = async (...args) => {
    if (args[2] === "getLoan" && !disk) {
      disk = structuredClone(f.ctx.store);
      throw new Error("interrupted");
    }
    return read(...args);
  };
  await assert.rejects(
    f.market.execute("agent", { type: "top-up", loanId: 1n, amount: 10n }, "unsigned"),
    /interrupted/,
  );
  assert(disk);
  const { createMarket } = await import("./market");
  const restarted = createMarket({ ...f.ctx, store: disk });
  assert.equal(restarted.operationStatus("agent", "unsigned"), "active");
  const count = f.commands.length;
  await restarted.execute("agent", { type: "wait" });
  assert.equal(restarted.operationStatus("agent", "unsigned"), "cancelled");
  assert.equal(f.commands.length, count);
});
for (const fault of ["before hold signature", "reverted fill"] as const)
  test("the coordinator treats a cancelled opening as cancelled after " + fault, async () => {
    const { createFakeScenario } = await import("./fakeMarket"),
      { tick } = await import("./run"),
      { createMarket } = await import("./market"),
      { runSlice } = await import("./scenario");
    const f = await fixture(),
      x = createFakeScenario(100000000000n, "slice"),
      source = f.ledger.read,
      send = f.ledger.send;
    f.ledger.read = async (...args) =>
      args[0] === bill && args[2] === "balanceOf" ? DEMO.borrowerBills : source(...args);
    const beta = f.address("beta"),
      offer: LenderOffer = {
        ...f.offer,
        name: "beta.lenders.eth",
        resolvedLender: beta,
        records: { ...f.offer.records!, lender: beta, rateBps: lenderParams.beta.rateBps },
        chain: { ...f.offer.chain!, lender: beta },
      };
    x.deps.offers = async () => ({ offers: [offer], notices: { [offer.name]: "Genuine." }, rejected: [] });
    x.deps.lenderAddress = f.address;
    x.deps.lenderName = l => l + ".lenders.eth";
    x.deps.market = createMarket(f.ctx);
    x.deps.plan = () => cashPlan(1000n);
    const logical = x.state.read().scenario!.id + "/slice-open";
    let stop = fault === "before hold signature";
    f.ledger.send = async (cmd, checkpoint) => {
      if (stop) {
        stop = false;
        throw Error("process ended before signing");
      }
      return send(cmd, checkpoint);
    };
    if (fault === "reverted fill") {
      f.fail("fillRequest");
      f.hide("fillRequest");
    }
    await assert.rejects(runSlice(x.deps));
    assert.equal(f.market.operationStatus("agent", logical), "active");
    f.reveal();
    await assert.rejects(tick("agent", x.deps, logical, { type: "borrow", lender: beta }), /scenario requirement/);
    const r = await tick("agent", x.deps, logical, { type: "borrow", lender: beta, lenderName: offer.name });
    assert.equal(r.status, "cancelled");
    assert.equal(r.decision.action.type, "wait");
    assert.equal(r.decision.reason, "operation-cancelled");
    assert.equal(f.loans.size, 0);
    const log = (await x.deps.audit.read(25)).find(e => e.reason === "operation-cancelled");
    assert(log);
    if (fault === "reverted fill") {
      assert.deepEqual(r.failedTransactionIds, [hash(4)]);
      assert(log.receipts?.some(([h, s]) => h === hash(4) && s === "reverted"));
      assert(f.names().includes("cancelRequest"));
    } else assert.equal(r.transactionIds.length, 0);
    let received = false;
    x.deps.transferInflow = async () => {
      received = true;
      f.cashBalance(2000000n);
      return hash(200);
    };
    await runSlice(x.deps);
    assert(received);
    assert.equal(f.loans.size, 1);
    assert.equal(f.loans.get(1n)?.state, 2);
    await runSlice(x.deps);
    assert.equal(f.loans.size, 1);
  });
test("a guardian refinance with its old loan liquidated during fill records one terminal failure and releases both actors", async () => {
  const { createFakeScenario } = await import("./fakeMarket"),
    { tick, approveAndResume } = await import("./run"),
    { createMarket } = await import("./market");
  const f = await fixture(),
    x = createFakeScenario(100000000000n, "guardian"),
    read = f.ledger.read;
  await f.market.execute("agent", {
    type: "borrow",
    quote: { ...f.quote, principal: DEMO.firstPayable, collateral: 4n },
  });
  f.clock(1060n);
  f.ledger.read = async (...args) => {
    if (args[2] === "mandates") return [f.address("guardian"), 2000000n, 1000n, 500000n];
    if (args[0] === bill && args[2] === "balanceOf")
      return DEMO.borrowerBills - [...f.holds.values()].reduce((n, h) => n + h.amount, 0n);
    return read(...args);
  };
  x.deps.market = createMarket(f.ctx);
  x.deps.offers = async () => ({ offers: [f.offer], notices: { [f.offer.name]: "Current." }, rejected: [] });
  x.deps.plan = actor =>
    actor === "agent"
      ? {
          ...cashPlan(1000n),
          payables: [{ id: "new", amount: DEMO.refinancePayable, dueAt: 1120n }],
        }
      : plan;
  const r = await tick("agent", x.deps, "guardian-terminal");
  assert(r.pendingRequestId);
  const id = r.pendingRequestId,
    send = f.ledger.send;
  f.ledger.send = async (cmd, checkpoint) => {
    const receipt = await send(cmd, checkpoint);
    if (cmd.kind === "call" && cmd.functionName === "fillRequest") f.loans.get(1n)!.state = 3;
    return receipt;
  };
  await assert.rejects(approveAndResume(id, x.deps));
  assert.equal(f.market.operationStatus("agent", "guardian-terminal"), "cancelled");
  const restarted = createMarket({ ...f.ctx, store: structuredClone(f.ctx.store) });
  const fill = hash(f.names().lastIndexOf("fillRequest") + 1);
  const count = f.commands.length;
  await assert.rejects(restarted.resumeRequest(id), (error: unknown) => {
    assert(error instanceof Error && "lenderDecision" in error && "transactionIds" in error);
    assert.deepEqual(error.lenderDecision, {
      signer: "alpha",
      name: f.offer.name,
      requestedFloorBps: "8000",
      reason: "accepted",
      rateBps: "440",
    });
    assert(Array.isArray(error.transactionIds) && error.transactionIds.includes(fill));
    return true;
  });
  assert.equal(f.commands.length, count);
  assert.equal(x.state.read().guardianActive, null);
  const entries = x.hcs.rows.length;
  await assert.rejects(approveAndResume(id, x.deps));
  assert.equal(x.hcs.rows.length, entries);
  assert.equal(x.state.read().requests[String(id)].complete, true);
  assert((await x.deps.audit.read(25)).some(r => r.reason === "operation-cancelled" && r.tx.length > 0));
  await tick("bot", x.deps);
  assert.equal(x.state.read().guardianActive, null);
});
test("a refinance only credits the old loan's still-releasable hold at its pinned head", async () => {
  const f = await fixture();
  await f.market.execute("agent", {
    type: "borrow",
    quote: { ...f.quote, principal: DEMO.firstPayable, collateral: 4n },
  });
  const proposal = await f.market.execute("agent", {
    type: "request-approval",
    proposed: "refinance",
    loanId: 1n,
    quote: { ...f.quote, principal: 550_036n, collateral: 6n, requiresApproval: true },
  });
  assert(proposal.pendingRequestId);
  const old = f.holds.get(1n)!;
  old.escrow = f.address("beta");
  await assert.rejects(
    f.market.approveRequest(proposal.pendingRequestId, async p => {
      assert.equal(p.oldHold, null);
      throw Error("veto");
    }),
    /veto/,
  );
  old.escrow = marketAddress;
  old.expirationTimestamp = 1000n;
  await assert.rejects(
    f.market.approveRequest(proposal.pendingRequestId, async p => {
      assert.equal(p.oldHold, null);
      throw Error("veto");
    }),
    /veto/,
  );
  assert.equal(f.names().includes("approveRequest"), false);
});
for (const old of ["cleanup", "pending guardian"] as const)
  test("a fresh financial decision never claims a foreign " + old + " recovery", async () => {
    const { createFakeScenario } = await import("./fakeMarket"),
      { tick } = await import("./run"),
      { createMarket } = await import("./market");
    const f = await fixture(),
      x = createFakeScenario(100000000000n, "guardian"),
      read = f.ledger.read;
    f.ledger.read = async (...args) =>
      args[0] === bill && args[2] === "balanceOf" ? DEMO.borrowerBills : read(...args);
    const market = createMarket(f.ctx);
    let oldRequest: bigint | undefined;
    if (old === "cleanup") {
      f.fail("requestLoan");
      await assert.rejects(market.execute("agent", { type: "borrow", quote: f.quote }, "A"));
    } else {
      oldRequest = (
        await market.execute(
          "agent",
          { type: "request-approval", proposed: "borrow", loanId: null, quote: { ...f.quote, requiresApproval: true } },
          "A",
        )
      ).pendingRequestId;
      assert(oldRequest);
    }
    x.deps.market = market;
    x.deps.offers = async () => ({ offers: [f.offer], notices: { [f.offer.name]: "Current." }, rejected: [] });
    x.deps.plan = () => ({
      ...cashPlan(1000n),
      payables: [{ id: "new", amount: DEMO.refinancePayable, dueAt: 1060n }],
    });
    if (old === "cleanup") {
      const update = x.state.update;
      let crash = true;
      x.deps.state = {
        ...x.state,
        update: fn =>
          update(s => {
            fn(s);
            if (crash && s.jobs.B?.outcome?.reason === "prior-operation-recovery") {
              crash = false;
              throw Error("power loss after old cleanup");
            }
          }),
      };
      await assert.rejects(tick("agent", x.deps, "B"), /power loss/);
    }
    const result = await tick("agent", x.deps, "B");
    assert.equal(market.operationStatus("agent", "B"), "unseen");
    assert.equal(result.status, "no-action");
    assert.equal(result.decision.action.type, "wait");
    assert.equal(result.pendingRequestId, undefined);
    assert.equal(Object.keys(x.state.read().requests).length, 0);
    assert.equal(f.loans.size, 0);
    assert.equal(result.recoveryOf, "decision/agent/A");
    const rec = (await x.deps.audit.read(25)).find(r => r.reason === "prior-operation-recovery");
    assert(rec);
    assert.equal(rec.action, "recover decision/agent/A");
    if (old === "cleanup") {
      assert(rec.tx.length > 0);
      assert(rec.receipts?.some(([, s]) => s === "reverted"));
    } else assert.equal(x.state.read().jobs.B.outcome?.priorRequest, String(oldRequest));
  });
test("a pre-signing network guard failure stays auditable and a resumed phase revalidates under a new operation ID", async () => {
  const { createFakeScenario } = await import("./fakeMarket"),
    { runSlice } = await import("./scenario"),
    { createMarket } = await import("./market");
  const f = await fixture(),
    x = createFakeScenario(100000000000n, "slice"),
    read = f.ledger.read,
    beta = f.address("beta");
  f.ledger.read = async (...args) => (args[0] === bill && args[2] === "balanceOf" ? DEMO.borrowerBills : read(...args));
  const offer = {
    ...f.offer,
    name: "beta.lenders.eth",
    resolvedLender: beta,
    records: { ...f.offer.records!, lender: beta, rateBps: lenderParams.beta.rateBps },
    chain: { ...f.offer.chain!, lender: beta },
  };
  x.deps.offers = async () => ({ offers: [offer], notices: { [offer.name]: "Current." }, rejected: [] });
  x.deps.lenderAddress = f.address;
  x.deps.lenderName = l => l + ".lenders.eth";
  x.deps.market = createMarket(f.ctx);
  x.deps.plan = () => cashPlan(1000n);
  x.deps.transferInflow = async () => {
    f.cashBalance(2000000n);
    return hash(200);
  };
  const id = x.state.read().scenario!.id + "/slice-open",
    guard = f.ledger.guard;
  f.ledger.guard = async () => {
    throw Error("network unavailable");
  };
  await assert.rejects(runSlice(x.deps));
  assert.equal(f.commands.length, 0);
  assert.equal(f.market.operationStatus("agent", id), "unseen");
  assert.equal(x.state.read().jobs[id].outcome?.notStarted, true);
  f.ledger.guard = guard;
  await runSlice(x.deps);
  assert.equal(f.loans.size, 1);
  assert.equal(f.market.operationStatus("agent", id + "/retry-1"), "complete");
  assert.equal(f.market.operationStatus("agent", id), "unseen");
  await runSlice(x.deps);
  assert.equal(f.loans.size, 1);
  assert((await x.deps.audit.read(25)).some(r => r.reason === "MarketExecutionFailed"));
});
for (const action of ["wait", "refuse"] as const)
  test(
    "a new " +
      action +
      " tick checkpoints an older guardian cleanup before signing and recovers its exact receipts after a crash",
    async () => {
      const { createFakeScenario } = await import("./fakeMarket"),
        { tick } = await import("./run"),
        { createMarket } = await import("./market");
      const f = await fixture(),
        x = createFakeScenario(100000000000n, "guardian"),
        read = f.ledger.read;
      f.ledger.read = async (...args) =>
        args[0] === bill && args[2] === "balanceOf"
          ? DEMO.borrowerBills
          : args[2] === "mandates"
            ? [f.address("guardian"), 2000000n, 1000n, 500000n]
            : read(...args);
      x.deps.market = createMarket(f.ctx);
      x.deps.offers = async () => ({ offers: [f.offer], notices: { [f.offer.name]: "Current." }, rejected: [] });
      x.deps.plan = () => cashPlan(1000n);
      const old = await tick("agent", x.deps, "A");
      assert(old.pendingRequestId);
      f.clock(5000n);
      x.deps.plan = () =>
        action === "wait" ? plan : { ...plan, payables: [{ id: "new", amount: 200000n, dueAt: 5060n }] };
      const update = x.state.update;
      let crash = true;
      x.deps.state = {
        ...x.state,
        update: fn =>
          update(s => {
            fn(s);
            if (crash && s.jobs.B?.outcome) {
              crash = false;
              throw Error("power loss after old cleanup");
            }
          }),
      };
      await assert.rejects(tick("agent", x.deps, "B"), /power loss/);
      assert.equal(x.state.read().jobs.B.recoverySource, "decision/agent/A");
      assert.equal(f.market.operationStatus("agent", "A"), "cancelled");
      const count = f.commands.length,
        last = f.names().lastIndexOf("cancelRequest");
      assert(last >= 0);
      assert.equal(JSON.parse(x.state.read().jobs.B.first).decision.action.type, action);
      const result = await tick("agent", x.deps, "B");
      const records = await x.deps.audit.read(25),
        row = records.find(r => r.reason === "prior-operation-recovery")!;
      assert.equal(row.action, "recover decision/agent/A");
      assert.deepEqual(row.tx, result.transactionIds);
      assert(row.tx.includes(hash(last + 1)));
      assert.equal(result.status, "no-action");
      assert.equal(result.recoveryOf, "decision/agent/A");
      assert.equal(f.market.operationStatus("agent", "B"), "unseen");
      assert.equal(f.commands.length, count);
      const memo = x.state.read().requests[String(old.pendingRequestId)];
      assert.equal(memo.complete, true);
      assert.equal(memo.outcome?.reason, "operation-cancelled");
    },
  );
for (const method of ["approveRequest", "approve"] as const)
  for (const reverted of [false, true])
    test(
      "named live guardian recovery replays its " +
        method +
        " " +
        (reverted ? "revert" : "success") +
        " receipt after an outcome-save crash",
      async () => {
        const { createFakeScenario } = await import("./fakeMarket"),
          { tick } = await import("./run"),
          { createMarket } = await import("./market");
        const f = await fixture(),
          x = createFakeScenario(100000000000n, "guardian"),
          market = createMarket(f.ctx);
        const r = await market.execute(
          "agent",
          { type: "request-approval", proposed: "borrow", loanId: null, quote: f.quote },
          "A",
        );
        assert(r.pendingRequestId);
        if (method === "approve") await market.approveRequest(r.pendingRequestId);
        f.hide(method);
        if (reverted) f.fail(method);
        if (method === "approve")
          await assert.rejects(market.resumeRequest(r.pendingRequestId, async (_p, accept) => accept([f.offer])));
        else await assert.rejects(market.approveRequest(r.pendingRequestId));
        const commands = f.commands.length,
          receipt = hash(commands);
        f.reveal();
        x.deps.market = market;
        x.deps.plan = () => plan;
        x.deps.offers = async () => ({ offers: [f.offer], notices: { [f.offer.name]: "Current." }, rejected: [] });
        const update = x.state.update;
        let crash = true;
        x.deps.state = {
          ...x.state,
          update: fn =>
            update(s => {
              fn(s);
              if (crash && s.jobs.B?.outcome) {
                crash = false;
                throw Error("power loss after reconciliation");
              }
            }),
        };
        await assert.rejects(tick("agent", x.deps, "B"), /power loss/);
        const result = await tick("agent", x.deps, "B");
        assert.equal(result.recoveryOf, "decision/agent/A");
        assert.equal(result.status, "no-action");
        assert.equal(x.state.read().jobs.B.outcome?.priorRequest, String(r.pendingRequestId));
        const row = (await x.deps.audit.read(25)).find(r => r.action === "recover decision/agent/A")!;
        if (reverted) {
          assert(result.failedTransactionIds?.includes(receipt));
          assert(row.receipts?.some(([h, s]) => h === receipt && s === "reverted"));
          assert(!row.tx.includes(receipt));
        } else {
          assert(result.transactionIds.includes(receipt));
          assert(row.tx.includes(receipt));
        }
        assert.equal(f.commands.length, commands);
        assert.equal(market.operationStatus("agent", "A"), "active");
        assert.equal(market.operationStatus("agent", "B"), "unseen");
        assert.deepEqual(await market.execute("agent", { type: "wait" }), {
          transactionIds: [],
          pendingRequestId: r.pendingRequestId,
        });
      },
    );

test("a market rejects a mismatched Overnight feed before its price can enter an observation", async () => {
  const f = await fixture();
  f.ctx.store.feed = { address: addr(99), contractId: "0.0.99" };
  const read = f.ctx.ledger!.read;
  f.ctx.ledger!.read = async (...args) => (args[2] === "feed" ? feed : read(...args));
  await assert.rejects(f.market.observe("agent", [f.offer], plan), /feed/i);
  assert.equal(f.commands.length, 0);
});
test("matching starter feed pointers cannot supply an Overnight market observation", async () => {
  const f = await fixture();
  const starter = f.ctx.desk.feed;
  f.ctx.store.feed = starter;
  const read = f.ledger.read;
  f.ledger.read = async (...args) => (args[2] === "feed" ? starter.address : read(...args));
  await assert.rejects(f.market.observe("agent", [f.offer], plan), /feed/i);
  assert.equal(f.commands.length, 0);
});
test("a public position pins actual held bills and loan status, including guardian requests and terminal loans", async () => {
  const { observePosition } = await import("./observation");
  const f = await fixture();
  const source = {
    ledger: f.ledger,
    market: marketAddress,
    feed,
    desk: f.ctx.desk,
    accounts: f.ctx.store.accounts,
    loan: (actor: Actor) => f.ctx.store.loans[actor],
  };
  let held = 5n;
  const read = f.ledger.read;
  f.ledger.read = async (to, abi, name, args, block, caller) => {
    if (name === "getHeldAmountForByPartition") {
      assert.equal(block, 99n);
      assert.equal(to, bill);
      assert.equal(args?.[1], f.address("agent"));
      return held;
    }
    return read(to, abi, name, args, block, caller);
  };
  f.ctx.store.loans.agent.requestId = "7";
  const pending = await observePosition(source, "agent", [f.offer], plan);
  assert.equal(pending.requestId, "7");
  assert.equal(pending.input.loan, null);
  assert.equal(pending.heldBills, 5n);
  f.ctx.store.loans.agent.requestId = null;
  await f.market.execute("agent", { type: "borrow", quote: f.quote });
  f.readonly();
  held = 12n;
  f.ctx.store.loans.agent.requestId = "8";
  const refinance = await observePosition(source, "agent", [f.offer], plan);
  assert.equal(refinance.status, "Open");
  assert.equal(refinance.heldBills, 12n);
  assert.notEqual(refinance.heldBills, refinance.input.loan?.collateral);
  f.ctx.store.loans.agent.requestId = null;
  held = 0n;
  for (const [state, label] of [
    [2, "Repaid"],
    [3, "Liquidated"],
  ] as const) {
    f.loans.get(1n)!.state = state;
    f.reads.length = 0;
    const ended = await observePosition(source, "agent", [f.offer], plan);
    assert.equal(ended.status, label);
    assert.equal(ended.loanId, "1");
    assert.equal(ended.heldBills, 0n);
    assert.equal(ended.input.loan, null);
    assert(f.reads.every(r => r.block === ended.block));
    assert.equal(f.reads.filter(r => r.name === "getLoan").length, 1);
  }
});
test("a request ID that changes during head selection is paired with a new head", async () => {
  const { observeMarket } = await import("./observation");
  const f = await fixture();
  let heads = 0;
  f.ledger.block = async () => {
    heads++;
    f.ctx.store.loans.agent.requestId = "3";
    return { number: BigInt(heads), timestamp: 1000n };
  };
  const result = await observeMarket(
    {
      ledger: f.ledger,
      market: marketAddress,
      feed,
      desk: f.ctx.desk,
      accounts: f.ctx.store.accounts,
      loan: who => f.ctx.store.loans[who],
    },
    "agent",
    [],
    plan,
  );
  assert.equal(result.requestId, "3");
  assert.equal(result.block, 2n);
  assert(f.reads.every(r => r.block === 2n));
});

test("a held loan cannot take a different ENS name's assessment, including its hypothetical announcement", async () => {
  const { observePosition } = await import("./observation");
  const { createDashboard } = await import("./public");
  const { createPreviewGuard } = await import("./guard");
  const f = await fixture();
  await f.market.execute("agent", { type: "borrow", quote: f.quote });
  const alias = { ...f.offer, name: "alias.lenders.eth" };
  const offers = [alias];
  assert.equal((await f.market.observe("agent", offers, plan)).loan?.assessment.status, "parse-error");
  const source = {
    ledger: f.ledger,
    market: marketAddress,
    feed,
    desk: f.ctx.desk,
    accounts: f.ctx.store.accounts,
    loan: (who: Actor) => f.ctx.store.loans[who],
  };
  let risk: string | undefined;
  const app = createDashboard({
    directory: async () => ({ offers, notices: { [alias.name]: "No changes" }, rejected: [], issues: [] }),
    observe: async (actor, current) => {
      const out = await observePosition(source, actor, current, plan);
      risk = out.input.loan?.assessment.status;
      return out;
    },
    history: async () => ({ topic: null, records: [] }),
  });
  f.readonly();
  const count = f.commands.length;
  await app.preview(alias.name, "Hypothetical calm notice", createPreviewGuard(), async () => assessment);
  assert.equal(risk, "parse-error");
  assert.equal(f.commands.length, count);
  f.ctx.store.loans.agent.lenderName = null;
  assert.equal((await f.market.observe("agent", [f.offer], plan)).loan?.assessment.status, "parse-error");
});
test("a CLI-confirmed payable and inflow during head acquisition select a coherent cash plan and block", async () => {
  const { observePosition } = await import("./observation");
  const f = await fixture();
  const unpaid = {
    ...plan,
    payables: [{ id: "payroll", amount: 700n, dueAt: 1020n }],
    nextInflow: { at: 1030n, amount: 800n },
  };
  let paid = false,
    heads = 0;
  f.ledger.block = async () => {
    heads++;
    paid = true;
    return { number: BigInt(heads), timestamp: 1000n };
  };
  const result = await observePosition(
    {
      ledger: f.ledger,
      market: marketAddress,
      feed,
      desk: f.ctx.desk,
      accounts: f.ctx.store.accounts,
      loan: who => f.ctx.store.loans[who],
    },
    "agent",
    [],
    () => (paid ? plan : unpaid),
  );
  assert.equal(result.block, 2n);
  assert.deepEqual(result.input.payables, []);
  assert.equal(result.input.nextInflow, null);
});
