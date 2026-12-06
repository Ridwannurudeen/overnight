import { overnightRepoAbi } from "./abi";
import type { AssessmentClient } from "./assess";
import { createAudit } from "./audit";
import { fakeHcs } from "./fakeAudit";
import { createFakeScenario } from "./fakeMarket";
import {
  type GuardianIo,
  driveGuardian,
  guardianJournal,
  setGuardianApproval,
  transferGuardianInflow,
} from "./guardian-live";
import type { Command, Context, Ledger } from "./ledger";
import { DEMO, calmNotice } from "./params";
import { type RunState, createScenarioState } from "./run-state";
import type { SliceNetwork } from "./slice";
import { assessTrapNotice, newTrapRun } from "./trap";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { test } from "node:test";
import { type Address, type Hex, decodeFunctionData, encodeFunctionData, padHex } from "viem";

const blockHash = padHex("0x0b", { size: 32 });
// Journals stay in memory because Windows private files cost one PowerShell process per access.
// One bench keeps the same journal contents across every simulated process restart.
function bench() {
  const x = createFakeScenario(100000000000n, "guardian"),
    hcs = fakeHcs(),
    effects = { reset: 0, anchor: 0, calm: 0, publish: 0, predecessor: 0 },
    loans = { store: { loans: { agent: { loanId: null }, bot: { loanId: null } } } } as unknown as Context,
    model = {
      beta: {
        messages: {
          create: async () => {
            effects.calm++;
            return {
              id: "calm-fixture-1",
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
    } as AssessmentClient,
    chain = new Set<string>(),
    crash = { journal: "", mode: "after" as "after" | "before", at: 0, writes: { run: 0, guardian: 0 }, dead: false };
  const fenced = <D>(name: "run" | "guardian", target: { update(fn: (draft: D) => void): void }) => {
    const update = target.update.bind(target);
    target.update = (fn: (draft: D) => void) => {
      if (crash.dead) throw Error("power loss");
      const n = ++crash.writes[name],
        hit = crash.journal === name && crash.at === n;
      if (hit && crash.mode === "before") {
        crash.dead = true;
        throw Error("power loss");
      }
      update(fn);
      if (hit) {
        crash.dead = true;
        throw Error("power loss");
      }
    };
  };
  const state = createScenarioState();
  state.start("slice", x.market.start - 3600n, true, true);
  state.update(s => {
    s.scenario!.done = true;
  });
  fenced("run", state);
  const audit = createAudit({ transport: hcs.port, fetcher: hcs.fetcher }),
    db = guardianJournal();
  fenced("guardian", db);
  const once = (key: string, field: keyof typeof effects) => {
    if (!chain.has(key)) {
      chain.add(key);
      effects[field]++;
    }
  };
  const io = (overrides: Partial<GuardianIo> = {}): GuardianIo => {
    crash.dead = false;
    return {
      db,
      state,
      audit,
      binding: padHex("0x30", { size: 32 }),
      references: () => ({ agent: null, bot: null }),
      predecessor: async previous => {
        assert.equal(previous.kind, "slice");
        effects.predecessor++;
        return { agent: null, bot: null };
      },
      prepare: async (run, save, expected) => {
        assert.deepEqual(expected, run.references);
        once(run.id + "/reset", "reset");
        if (!run.resetBlock) {
          run.resetBlock = { number: "1", hash: blockHash };
          save();
        }
        if (!run.start) {
          run.start = String(x.market.now);
          run.maturity = String(x.market.now + DEMO.billDays * DEMO.secondsPerDay);
          save();
        }
        once(run.id + "/feed-anchor", "anchor");
        if (!run.anchor) {
          run.anchor = { hash: padHex("0xa1", { size: 32 }), block: "2", blockHash };
          save();
        }
      },
      scenario: async (run, save) => {
        const holder = Object.assign(newTrapRun(loans, run.id, run.predecessor, run.binding), {
          calm: run.calm,
          calmAttempted: run.calmAttempted,
        });
        const persist = () => {
          run.calm = holder.calm;
          run.calmAttempted = holder.calmAttempted;
          save();
        };
        await assessTrapNotice(holder, "calm", calmNotice, x.market.now, persist, model);
        once(run.id + "/notice", "publish");
        if (!run.notice) {
          run.notice = padHex("0xe1", { size: 32 });
          save();
        }
        return { ...x.deps, state, audit, plan: actor => state.plan(actor) };
      },
      verify: async (_run, outcome, checkpoint) =>
        checkpoint ?? {
          block: "9",
          blockHash,
          firstLoan: outcome.refinance.oldLoanId,
          refinanceLoan: "2",
          references: { agent: "2", bot: null },
        },
      ...overrides,
    };
  };
  // Each bench draws its own random scenario UUID, so physical events compare by their phase suffix.
  const events = () =>
    hcs.rows.map(row => {
      const value = JSON.parse(Buffer.from(row.message, "base64").toString()) as { id: string; i?: number };
      return value.id.replace(/^[0-9a-f-]{36}\//, "") + (value.i === undefined ? "" : "#" + value.i);
    });
  return { ...x, state, db, hcs, effects, crash, io, events };
}
const names = (b: ReturnType<typeof bench>) => b.market.sends.map(s => s.name);
const happy = [
  "mandate",
  "hold",
  "request",
  "lender-approve",
  "fill",
  "pay",
  "hold",
  "request",
  "guardian-approve",
  "lender-approve",
  "fill",
  "borrower-approve",
  "repay",
  "pay",
  "inflow",
  "borrower-approve",
  "repay",
  "mandate",
];

test("the live guardian refuses before configuration without both command-scoped signing guards", () => {
  for (const [go, args] of [
    ["", ["--broadcast", "--new-run", randomUUID()]],
    ["yes", ["--new-run", randomUUID()]],
  ] as const) {
    const result = spawnSync(process.execPath, ["--import", "tsx", resolve("scripts/guardian.ts"), ...args], {
      env: { ...process.env, OVERNIGHT_TESTNET_GO: go, HEDERA_RPC_URL: "http://127.0.0.1:1" },
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /ambient OVERNIGHT_TESTNET_GO=yes and --broadcast/);
    assert(!result.stderr.includes("127.0.0.1"));
  }
});

test("an empty or doubled guardian selector cannot fall back to executing the active run", () => {
  for (const args of [["--run="], ["--new-run="], [], ["--run", randomUUID(), "--new-run", randomUUID()]]) {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", resolve("scripts/guardian.ts"), "--broadcast", ...args],
      {
        env: { ...process.env, OVERNIGHT_TESTNET_GO: "yes", HEDERA_RPC_URL: "http://127.0.0.1:1" },
        encoding: "utf8",
        windowsHide: true,
        // Each cold tsx launch competes with the parallel suite; the refusal itself is immediate.
        timeout: 60000,
      },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Select one original --run UUID/);
  }
});

test("the guardian run refinances at Alpha under approval, repays early and restores its mandate", async () => {
  const b = bench(),
    id = randomUUID();
  const run = await driveGuardian(b.io(), { newRun: id });
  assert.equal(run.phase, "complete");
  assert.deepEqual(names(b), happy);
  const terminal = JSON.parse(run.terminal!) as {
    outcome: {
      first: Record<string, string>;
      refinance: Record<string, string>;
      repayment: string;
    };
  };
  assert.equal(terminal.outcome.first.principal, String(DEMO.firstPayable));
  assert.equal(terminal.outcome.first.collateral, "4");
  assert.equal(terminal.outcome.first.rateBps, "440");
  assert.equal(terminal.outcome.refinance.principal, "550036");
  assert.equal(terminal.outcome.refinance.collateral, "6");
  assert.equal(terminal.outcome.refinance.rateBps, "440");
  assert(terminal.outcome.repayment.endsWith("/early-repayment"));
  const state = b.state.read(),
    scenario = state.scenario!;
  assert.equal(scenario.id, run.scenario);
  assert.equal(scenario.kind, "guardian");
  assert.equal(scenario.done, true);
  const request = Object.values(state.requests)[0],
    approval = JSON.parse(request.approvalEvidence!) as { decision: { inputs: { now: string } } };
  assert.equal(BigInt(approval.decision.inputs.now), b.market.start + DEMO.secondsPerDay);
  assert.equal(b.market.free("agent"), DEMO.borrowerBills);
  assert.equal(b.market.limits.agent, DEMO.approvalAbove);
  assert.equal(b.market.position("agent")?.state, "repaid");
  const observed = await b.market.observe("agent", (await b.market.offers()).offers, b.state.plan("agent"));
  assert.equal(observed.outstandingPrincipal, 0n);
  assert.equal(new Set(b.events()).size, b.events().length);
  assert.deepEqual(b.effects, { reset: 1, anchor: 1, calm: 1, publish: 1, predecessor: 2 });
  const replay = await driveGuardian(b.io(), { runId: id });
  assert.equal(replay.terminal, run.terminal);
  assert.deepEqual(names(b), happy);
});

test("live latency between the run clock and the first loan keeps the original terms", async () => {
  for (const latency of [45n, 150n, 600n]) {
    const b = bench(),
      io = b.io();
    let late = false;
    const run = await driveGuardian(
      {
        ...io,
        scenario: async (r, save) => {
          if (!late) {
            late = true;
            b.market.now += latency;
          }
          return io.scenario(r, save);
        },
      },
      { newRun: randomUUID() },
    );
    const outcome = JSON.parse(run.terminal!).outcome as Record<string, Record<string, string>>,
      approval = JSON.parse(Object.values(b.state.read().requests)[0].approvalEvidence!) as {
        decision: { inputs: { now: string } };
      };
    assert.equal(BigInt(approval.decision.inputs.now), b.market.start + latency + DEMO.secondsPerDay, String(latency));
    assert.equal(run.phase, "complete", String(latency));
    assert.deepEqual(names(b), happy, String(latency));
    assert.equal(outcome.first.principal, String(DEMO.firstPayable), String(latency));
    assert.equal(outcome.first.collateral, "4", String(latency));
    assert.equal(outcome.refinance.principal, "550036", String(latency));
    assert.equal(outcome.refinance.collateral, "6", String(latency));
  }
});

test("a crash at every journal checkpoint resumes without another transaction, loan or HCS message", async () => {
  const clean = bench(),
    id = randomUUID();
  await driveGuardian(clean.io(), { newRun: id });
  const totals = { ...clean.crash.writes },
    expected = clean.events().sort();
  const cases: ["run" | "guardian", "after" | "before", number][] = [];
  for (let n = 1; n <= totals.run; n++) cases.push(["run", "after", n]);
  for (let n = 1; n <= totals.guardian; n++) cases.push(["guardian", "after", n], ["guardian", "before", n]);
  let unconfirmed = 0;
  for (const [journal, mode, at] of cases) {
    const b = bench();
    Object.assign(b.crash, { journal, mode, at });
    await assert.rejects(driveGuardian(b.io(), { newRun: id }), /power loss/, journal + " " + mode + " " + at);
    b.crash.journal = "";
    const saved = b.db.read().runs[id];
    if (saved?.calmAttempted && !saved.calm) {
      // The paid model request may have been dispatched. It is never sent twice and nothing financial follows it.
      await assert.rejects(driveGuardian(b.io(), { runId: id }), /pending marker/);
      assert.deepEqual(names(b), [], journal + " " + mode + " " + at);
      assert(b.effects.calm <= 1);
      assert.deepEqual(b.db.read().runs[id], saved);
      unconfirmed++;
      continue;
    }
    // A lost creation record leaves nothing to resume, so the same fresh UUID is admitted again.
    const run = await driveGuardian(b.io(), saved ? { runId: id } : { newRun: id });
    assert.equal(run.phase, "complete", journal + " " + mode + " " + at);
    assert.deepEqual(names(b), happy, journal + " " + mode + " " + at);
    assert.deepEqual(b.events().sort(), expected, journal + " " + mode + " " + at);
    assert.deepEqual(
      { ...b.effects, predecessor: 0 },
      { reset: 1, anchor: 1, calm: 1, publish: 1, predecessor: 0 },
      journal + " " + mode + " " + at,
    );
  }
  assert.equal(unconfirmed, 2);
  assert.equal(totals.guardian, 9);
  assert(totals.run > 30);
});

test("a prior unfinished run or scenario refuses a fresh guardian UUID before any preparation", async () => {
  const b = bench(),
    first = randomUUID();
  Object.assign(b.crash, { journal: "guardian", mode: "after", at: 3 });
  await assert.rejects(driveGuardian(b.io(), { newRun: first }), /power loss/);
  b.crash.journal = "";
  const before = { ...b.effects };
  await assert.rejects(driveGuardian(b.io(), { newRun: randomUUID() }), /Resume the original unfinished guardian UUID/);
  await assert.rejects(driveGuardian(b.io(), { newRun: first, runId: first }), /Select one original --run UUID/);
  assert.deepEqual(b.effects, before);
  const other = bench(),
    state = other.state;
  state.start("trap", other.market.start, true, true);
  await assert.rejects(driveGuardian(other.io(), { newRun: randomUUID() }), /Finish the active scenario/);
  assert.deepEqual(other.effects, { reset: 0, anchor: 0, calm: 0, publish: 0, predecessor: 0 });
  assert.deepEqual(names(other), []);
  const finished = await driveGuardian(b.io(), { runId: first }),
    sent = names(b).length;
  assert.equal(finished.phase, "complete");
  assert.equal((await driveGuardian(b.io(), { newRun: first })).terminal, finished.terminal);
  assert.equal(names(b).length, sent);
});

test("a changed refinance decision on revalidation sends nothing and the next attempt completes", async () => {
  const b = bench(),
    id = randomUUID(),
    offers = b.market.offers.bind(b.market);
  let changed = 0;
  const shift = (state: RunState) => async () => {
    const loaded = await offers(),
      job = Object.entries(state.read().jobs).find(([key]) => key.endsWith("/refinance"));
    if (job && !job[1].done && changed++ === 0)
      return {
        ...loaded,
        offers: loaded.offers.map(o =>
          o.name.startsWith("alpha.") && o.records ? { ...o, records: { ...o.records, rateBps: 450n } } : o,
        ),
      };
    return loaded;
  };
  const changing = (io: GuardianIo): GuardianIo => ({
    ...io,
    scenario: async (run, save) => ({ ...(await io.scenario(run, save)), offers: shift(io.state) }),
  });
  await assert.rejects(driveGuardian(changing(b.io()), { newRun: id }), /revalidation-changed/);
  assert.deepEqual(names(b), happy.slice(0, 6));
  const run = await driveGuardian(changing(b.io()), { runId: id });
  assert.equal(run.phase, "complete");
  assert.deepEqual(names(b), happy);
  assert(JSON.parse(run.terminal!).outcome.refinance.job.endsWith("/refinance/retry-1"));
});

test("a refinance fill which misses the old loan day stops unfilled and keeps the guardian scenario fenced", async () => {
  const b = bench(),
    id = randomUUID(),
    resume = b.market.resumeRequest.bind(b.market);
  b.market.resumeRequest = async (request, validate) => {
    b.market.now += DEMO.secondsPerDay;
    return resume(request, validate);
  };
  await assert.rejects(driveGuardian(b.io(), { newRun: id }), /PendingRequestUnsafe/);
  assert.deepEqual(names(b), happy.slice(0, 9));
  await assert.rejects(driveGuardian(b.io(), { runId: id }), /PendingRequestUnsafe/);
  assert.deepEqual(names(b), happy.slice(0, 9));
  assert.equal(b.market.position("agent")?.principal, DEMO.firstPayable);
  assert.equal(b.db.read().runs[id].phase, "running");
  assert.throws(() => b.state.start("trap", b.market.now, true, true), /Finish the existing guardian scenario/);
  assert.throws(() => b.state.reserveTrap(randomUUID()), /Finish the active scenario/);
});

test("no guardian action proceeds while an earlier audit record is unwritten", async () => {
  const b = bench(),
    id = randomUUID();
  b.hcs.down(true);
  await assert.rejects(driveGuardian(b.io(), { newRun: id }), /HCS unavailable/);
  assert.deepEqual(names(b), ["mandate"]);
  await assert.rejects(driveGuardian(b.io(), { runId: id }), /HCS unavailable/);
  assert.deepEqual(names(b), ["mandate"]);
  b.hcs.down(false);
  const run = await driveGuardian(b.io(), { runId: id });
  assert.equal(run.phase, "complete");
  assert.deepEqual(names(b), happy);
  assert.equal(new Set(b.events()).size, b.events().length);
});

const wallet = (n: number) => padHex(("0x" + n.toString(16)) as Hex, { size: 20 }) as Address;
function chainContext(mandate: bigint, inflow: bigint) {
  const sent: Hex[] = [];
  const transactions: Record<string, { hash: Hex; state: "signed" | "success" | "reverted" }[]> = {};
  const calls: { to: Address; data: Hex; from: Address }[] = [];
  const accounts = (["agent", "guardian", "alpha"] as const).map((role, i) => ({ role, address: wallet(i + 1) }));
  const ledger = {
    guard: async () => {},
    block: async () => ({ number: 10n, timestamp: 1n }),
    read: async (_to: Address, _abi: unknown, name: string, _args: readonly unknown[], blockNumber?: bigint) => {
      if (name === "mandates") return [wallet(2), DEMO.principalCap, DEMO.maxRateBps, mandate] as const;
      if (name === "balanceOf") return blockNumber === 11n ? 10_000n + inflow : 10_000n;
      throw Error("Unexpected read " + name);
    },
    send: async (command: Extract<Command, { kind: "call" }>, checkpoint: (h: Hex) => void) => {
      const hash = padHex(("0x" + (sent.length + 1).toString(16)) as Hex, { size: 32 });
      sent.push(hash);
      checkpoint(hash);
      calls.push({
        to: command.to,
        from: command.signer === "operator" ? wallet(9) : accounts.find(a => a.role === command.signer)!.address,
        data: encodeFunctionData({ abi: command.abi, functionName: command.functionName, args: command.args }),
      });
      return { hash, status: "success" as const, logs: [] };
    },
    receipt: async (hash: Hex) => ({ hash, status: "success" as const, logs: [] }),
  } as unknown as Ledger;
  const ctx = {
    operator: { account: { address: wallet(9) } },
    desk: { token: { address: wallet(20) }, bill: { address: wallet(21) } },
    store: { market: { address: wallet(30) }, accounts, transactions },
    ledger,
    persist: () => {},
  } as unknown as Context;
  const network: SliceNetwork = {
    proof: async hash => {
      const call = calls[sent.indexOf(hash)];
      return {
        hash,
        block: 11n,
        blockHash,
        from: call.from,
        to: call.to,
        data: call.data,
        value: 0n,
        status: "success",
      };
    },
    canonical: async (number, hash) => number === 11n && hash === blockHash,
    balance: async () => 0n,
    quote: async () => ({ gas: 0n, gasPrice: 0n }),
  };
  return { ctx, network, sent, calls };
}

test("guardian mandate and inflow sends are bound to their scenario step and proven at their block", async () => {
  const scenario = randomUUID(),
    lower = chainContext(DEMO.guardianApprovalAbove, DEMO.inflow);
  await setGuardianApproval(
    lower.ctx,
    lower.network,
    scenario,
    DEMO.guardianApprovalAbove,
    scenario + "/agent/lower-mandate",
  );
  assert.deepEqual(decodeFunctionData({ abi: overnightRepoAbi, data: lower.calls[0].data }).args, [
    wallet(1),
    DEMO.principalCap,
    DEMO.maxRateBps,
    DEMO.guardianApprovalAbove,
  ]);
  await setGuardianApproval(
    lower.ctx,
    lower.network,
    scenario,
    DEMO.guardianApprovalAbove,
    scenario + "/agent/lower-mandate",
  );
  assert.equal(lower.sent.length, 1);
  await assert.rejects(
    setGuardianApproval(
      lower.ctx,
      lower.network,
      scenario,
      DEMO.guardianApprovalAbove,
      scenario + "/agent/restore-mandate",
    ),
    /Unexpected guardian mandate intent/,
  );
  await assert.rejects(
    setGuardianApproval(lower.ctx, lower.network, scenario, 1n, scenario + "/agent/lower-mandate"),
    /Unexpected guardian mandate intent/,
  );
  const stale = chainContext(DEMO.approvalAbove, DEMO.inflow);
  await assert.rejects(
    setGuardianApproval(
      stale.ctx,
      stale.network,
      scenario,
      DEMO.guardianApprovalAbove,
      scenario + "/agent/lower-mandate",
    ),
    /historical mandate/,
  );
  const inflow = chainContext(DEMO.approvalAbove, DEMO.inflow);
  await transferGuardianInflow(inflow.ctx, inflow.network, scenario, DEMO.inflow, scenario + "/agent/operator-inflow");
  assert.equal(inflow.calls[0].from, wallet(9));
  await assert.rejects(
    transferGuardianInflow(inflow.ctx, inflow.network, scenario, DEMO.inflow, scenario + "/agent/other"),
    /Unexpected guardian inflow intent/,
  );
  const short = chainContext(DEMO.approvalAbove, DEMO.inflow - 1n);
  await assert.rejects(
    transferGuardianInflow(short.ctx, short.network, scenario, DEMO.inflow, scenario + "/agent/operator-inflow"),
    /exact operator inflow/,
  );
});
