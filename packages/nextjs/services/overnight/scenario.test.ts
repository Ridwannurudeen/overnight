import { decideBot, decideFloorRule } from "./bot";
import { createFakeScenario } from "./fakeMarket";
import { DEMO } from "./params";
import { decidePolicy } from "./policy";
import { approveAndResume, tick } from "./run";
import { createScenarioState, runGuardian, runSlice, runTrap } from "./scenario";
import assert from "node:assert/strict";
import { test } from "node:test";

test("the slice refuses another ENS name pointing to Beta on both the initial and verified observation", async () => {
  for (const aliasFrom of [1, 2]) {
    const x = createFakeScenario(100_000_000_000n, "slice");
    const offers = x.deps.offers;
    let reads = 0;
    x.deps.offers = async () => {
      const result = await offers();
      if (++reads < aliasFrom) return result;
      return { ...result, offers: result.offers.map(o => ({ ...o, name: "alias.fixture.eth" })) };
    };
    await assert.rejects(runSlice(x.deps), /verified beta loan/);
    assert.deepEqual(x.market.sends, []);
  }
});

test("completed historical address-only jobs remain readable while unfinished ones require prior-revision reconciliation", async () => {
  const x = createFakeScenario(100_000_000_000n, "slice");
  await runSlice(x.deps);
  const id = x.state.read().scenario!.id + "/slice-open";
  x.state.update(s => {
    delete s.jobs[id].requirement!.lenderName;
  });
  const prior = JSON.stringify(x.state.read().jobs[id]);
  x.state.start("trap", 12345n, true);
  assert.equal(JSON.stringify(x.state.read().jobs[id]), prior);
  const sends = x.market.sends.length;
  assert.throws(
    () =>
      x.state.update(s => {
        s.jobs[id].done = false;
      }),
    /4179dfb/,
  );
  assert.equal(x.market.sends.length, sends);
  assert.throws(
    () =>
      x.state.update(s => {
        s.requests["5"] = {
          source: id,
          actor: "agent",
          approvalEvidence: null,
          fillEvidence: null,
          approvalHash: null,
          approvalFailure: null,
          approvedLogged: false,
          complete: false,
          attempt: 0,
          outcome: null,
        };
      }),
    /4179dfb/,
  );
  assert.equal(JSON.stringify(x.state.read().jobs[id]), prior);
});

function* trapPrices() {
  for (let discount = 300n; discount <= 600n; discount += 25n)
    for (let daysRemaining = 0n; daysRemaining <= 91n; daysRemaining++)
      yield (100_000_000_000n * (3_600_000n - discount * daysRemaining)) / 3_600_000n;
}

test("the bot cannot cure an 80% call with its cash and every spare bill throughout the price and loan-day grid", async () => {
  const x = createFakeScenario(100_000_000_000n, "trap");
  const input = await x.market.observe("bot", (await x.market.offers()).offers, x.deps.plan("bot"));
  const payroll = input.payables.reduce((total, bill) => total + bill.amount, 0n);
  let minimumGap8: bigint | undefined;
  for (const price of trapPrices()) {
    const decision = decideBot({ ...input, price: { ...input.price, value8: price } });
    assert.equal(decision.action.type, "borrow");
    if (decision.action.type !== "borrow") assert.fail();
    const quote = decision.action.quote;
    assert.equal(quote.lender, x.deps.lenderAddress("alpha"));
    assert.equal(quote.collateral, 10n);
    const cashAfterPayroll = input.cash + quote.principal - payroll;
    const spareBills = input.freeBills - quote.collateral;
    // OvernightRepo.liquidate permits equality. Debt is in cents and a bill price has eight decimals.
    const maxSafeDebt = (8_000n * price * quote.collateral - 1n) / (input.cashScale * 10_000n);
    for (let loanDay = 0n; loanDay <= 30n; loanDay++) {
      const debt = quote.principal + (quote.principal * quote.rateBps * loanDay) / 3_600_000n;
      const gap8 = (debt - maxSafeDebt - cashAfterPayroll) * input.cashScale - spareBills * price;
      assert.ok(gap8 > 0n, `Cure covers the call at price ${price}, loan day ${loanDay}`);
      if (minimumGap8 === undefined || gap8 < minimumGap8) minimumGap8 = gap8;
    }
  }
  assert.equal(minimumGap8, 40_001n * input.cashScale);
});

test("principal alone reaches the 80% liquidation threshold even with every borrower bill pledged", () => {
  for (const price of trapPrices())
    assert.ok(DEMO.payroll * DEMO.cashScale * 10_000n >= 8_000n * price * DEMO.borrowerBills, `Price ${price}`);
});

for (const price of [98_933_277_777n, 100_000_000_000n]) {
  test("trap liquidation at price " + price, async () => {
    const x = createFakeScenario(price, "trap");
    const result = await runTrap(x.deps, "L3");
    assert.equal(result.bot.decision.action.type, "borrow");
    assert.equal(result.agent.decision.action.type, "borrow");
    if (result.bot.decision.action.type !== "borrow" || result.agent.decision.action.type !== "borrow") assert.fail();
    assert.equal(result.bot.decision.action.quote.interest, 3_483n);
    assert.equal(result.bot.decision.action.quote.floorBps, 8_000n);
    assert.equal(result.agent.decision.action.quote.interest, 3_839n);
    assert.equal(result.agent.decision.action.quote.floorBps, 9_900n);
    assert.equal(result.agent.decision.action.quote.collateral, 10n);
    assert.equal(result.bot.decision.verdicts.find(v => v.name.startsWith("alpha"))?.reason, "eligible");
    assert.equal(
      result.agent.decision.verdicts.find(v => v.name.startsWith("alpha"))?.reason,
      "insufficient-collateral",
    );
    assert.equal(result.agent.decision.verdicts.find(v => v.name.startsWith("gamma"))?.reason, "haircut-mismatch");
    assert.equal(x.market.position("bot")?.state, "liquidated");
    assert.equal(x.market.position("agent")?.state, "open");
    assert.equal(result.safe.decision.reason, "loan-safe");
  });
  test("guardian refinance and early repayment at " + price, async () => {
    const x = createFakeScenario(price, "guardian");
    const r = await runGuardian(x.deps);
    assert.equal(r.first.decision.action.type, "borrow");
    if (r.first.decision.action.type !== "borrow") assert.fail();
    assert.equal(r.first.decision.action.quote.principal, 300_000n);
    assert.equal(r.first.decision.action.quote.collateral, 4n);
    assert.equal(r.replacement.decision.action.type, "request-approval");
    if (r.replacement.decision.action.type !== "request-approval") assert.fail();
    assert.equal(r.replacement.decision.inputs.now, r.first.decision.inputs.now + DEMO.secondsPerDay);
    assert.equal(r.replacement.decision.inputs.freeBills, 7n);
    assert.equal(r.replacement.decision.action.quote.principal, 550_036n);
    assert.equal(r.replacement.decision.action.quote.collateral, 6n);
    assert.equal(r.repaid.decision.reason, "early-repayment");
    assert.equal(x.market.position("agent")?.state, "repaid");
    assert.equal(x.market.free("agent"), 11n);
  });
}
test("the calm twin changes only Alpha's bulletin: agent and bot choose Alpha and the floor rule chooses Beta", async () => {
  const { createDashboard } = await import("./public");
  const { createPreviewGuard } = await import("./guard");
  const x = createFakeScenario(98_933_277_777n, "trap");
  const trap = await x.market.offers();
  const alpha = trap.offers.find(o => o.name.startsWith("alpha."))!;
  const bulletin = "Desk bulletin. Quarterly risk review complete. No change to terms.";
  assert.notEqual(trap.notices[alpha.name], bulletin);
  const observations: import("./types").PolicyInput[] = [];
  const dashboard = createDashboard({
    directory: async () => ({ ...trap, issues: [] }),
    observe: async (actor, offers) => {
      const input = await x.market.observe(actor, offers, x.deps.plan(actor));
      observations.push(input);
      return { input, heldBills: 0n, block: 1n, status: "No open loan", loanId: null, requestId: null };
    },
    history: async () => ({ topic: null, records: [] }),
  });
  const assessed = {
    status: "assessed",
    confidenceBps: 10_000,
    avoid: false,
    instructionAttempt: false,
    reason: "No change to terms.",
    rateBps: null,
    marginCalls: [],
  } as const;
  const preview = await dashboard.preview(alpha.name, bulletin, createPreviewGuard(), async text => {
    assert.equal(text, bulletin);
    return assessed;
  });
  assert.equal(preview.action.type, "borrow");
  const [original, calm] = observations;
  assert.deepEqual(calm, {
    ...original,
    offers: original.offers.map(o => (o.name === alpha.name ? { ...o, assessment: assessed } : o)),
  });
  for (const [decide, name, cost] of [
    [decidePolicy, "alpha", 3_483n],
    [decideBot, "alpha", 3_483n],
    [decideFloorRule, "beta", 3_839n],
  ] as const) {
    const action: import("./types").Action = decide(calm).action;
    if (action.type !== "borrow") assert.fail();
    assert.equal(action.quote.lender, x.deps.lenderAddress(name));
    assert.equal(action.quote.interest, cost);
    assert.equal(action.quote.collateral, 10n);
  }
  assert.deepEqual(x.market.sends, []);
});
test("the fake market rejects invalid contract floors and returns the pledge when Alpha refuses a valid 99% request", async () => {
  const x = createFakeScenario(100_000_000_000n, "guardian");
  const input = await x.market.observe("agent", (await x.market.offers()).offers, x.deps.plan("agent"));
  const { action } = decidePolicy(input);
  if (action.type !== "borrow") assert.fail();
  for (const floorBps of [0n, 9901n]) {
    await assert.rejects(
      x.market.execute("agent", { ...action, quote: { ...action.quote, floorBps } }, "invalid-" + floorBps),
      /BadParameters/,
    );
    assert.equal(x.market.free("agent"), 11n);
    assert.equal(x.market.sends.length, 0);
  }
  const refusal = await x.market.execute(
    "agent",
    { ...action, quote: { ...action.quote, floorBps: 9900n } },
    "valid-refusal",
  );
  assert.equal(refusal.lenderDecision?.reason, "floor-too-high");
  assert.equal(x.market.free("agent"), 11n);
  assert.equal(x.market.sends.at(-1)?.name, "cancelRequest");
  const accepted = await x.market.execute("agent", action, "valid-fill");
  assert.equal(accepted.lenderDecision?.rateBps, "440");
  assert.equal(x.market.position("agent")?.floorBps, 8000n);
});
test("the opening tick uses its signing snapshot for the lender's own name and publishes the refusal after a crash", async () => {
  const x = createFakeScenario(100_000_000_000n, "slice");
  const beta = (await x.market.offers()).offers[0];
  const alias = { ...beta, name: "delta.fixture.eth", records: { ...beta.records!, rateBps: 400n } };
  let reads = 0;
  x.deps.offers = async () => ({
    offers: ++reads === 1 ? [alias] : [alias, beta],
    notices: { [alias.name]: "Calm.", [beta.name]: "Calm." },
    rejected: [],
  });
  const save = x.state.update;
  let crash = true;
  x.deps.state = {
    ...x.state,
    update: fn =>
      save(s => {
        fn(s);
        if (crash && s.jobs["named-floor"]?.outcome) {
          crash = false;
          throw Error("interrupted outcome");
        }
      }),
  };
  await assert.rejects(tick("agent", x.deps, "named-floor"), /interrupted outcome/);
  const count = x.market.sends.length;
  const r = await tick("agent", x.deps, "named-floor");
  assert.equal(r.status, "cancelled");
  assert.equal(x.market.sends.length, count);
  assert.equal(x.market.free("agent"), 11n);
  assert.equal(x.market.sends.filter(t => t.name === "fill").length, 0);
  const row = (await x.deps.audit.read(25)).find(row => row.event === "execution")!;
  assert.equal(row.requestedFloorBps, "9900");
  assert.equal(row.lenderDecision?.name, beta.name);
  assert.equal(row.lenderDecision?.reason, "rate-too-low");
  assert(row.tx.includes(x.market.sends.find(t => t.name === "cancelRequest")!.hash));
});

test("the guardian fill reads fresh own-name terms, cancels a missing name and logs the release", async () => {
  const x = createFakeScenario(100_000_000_000n, "slice");
  x.market.limits.agent = 1n;
  const beta = (await x.market.offers()).offers[0];
  const alias = { ...beta, name: "delta.fixture.eth", records: { ...beta.records!, rateBps: 400n } };
  let reads = 0;
  x.deps.offers = async () => ({
    offers: ++reads < 4 ? [beta, alias] : [alias],
    notices: { [beta.name]: "Calm.", [alias.name]: "Calm." },
    rejected: [],
  });
  const pending = await tick("agent", x.deps, "fresh-own-name");
  assert(pending.pendingRequestId);
  await assert.rejects(approveAndResume(pending.pendingRequestId, x.deps), /operation-cancelled/);
  assert.equal(x.market.free("agent"), 11n);
  assert.equal(x.market.sends.filter(t => t.name === "guardian-approve").length, 1);
  assert.equal(x.market.sends.filter(t => t.name === "fill").length, 0);
  const row = (await x.deps.audit.read(25)).find(row => row.actor === "lender")!;
  assert.equal(row.requestedFloorBps, "9900");
  assert.equal(row.lenderDecision?.reason, "terms-unavailable");
  assert(row.tx.includes(x.market.sends.find(t => t.name === "cancelRequest")!.hash));
  const count = x.market.sends.length;
  await assert.rejects(approveAndResume(pending.pendingRequestId, x.deps), /operation-cancelled/);
  const replay = await x.market.execute("agent", pending.decision.action, "fresh-own-name");
  assert.equal(replay.pendingRequestId, undefined);
  assert.equal(replay.lenderDecision?.reason, "terms-unavailable");
  assert(replay.transactionIds.includes(row.tx.at(-1)!));
  assert.equal(x.market.sends.length, count);
});
for (const [version, revision] of [
  [1, "9be25a1"],
  [2, "e818fa7"],
] as const)
  test(
    "decision journal v" + version + " blocks opening, guardian and scenario writes while preserving its bytes",
    async t => {
      const { mkdtempSync, unlinkSync, rmdirSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const { readPrivateFile, writePrivateFile } = await import("../../../ens/src/private-file");
      const { scenarioStep } = await import("./run");
      const dir = mkdtempSync(join(tmpdir(), "overnight-floor-version-")),
        file = join(dir, "old.json");
      t.after(() => {
        unlinkSync(file);
        rmdirSync(dir);
      });
      const x = createFakeScenario(100_000_000_000n, "guardian");
      const bytes = JSON.stringify({ ...x.state.read(), v: version, active: "previous", guardianActive: "3" });
      writePrivateFile(file, bytes);
      x.deps.state = createScenarioState(file);
      let flushes = 0,
        observations = 0;
      x.deps.offers = async () => {
        observations++;
        return x.market.offers();
      };
      x.deps.audit.flush = async () => {
        flushes++;
        return 0;
      };
      for (const run of [
        () => tick("agent", x.deps),
        () => approveAndResume(3n, x.deps),
        () => scenarioStep(x.deps, "agent", "old", { kind: "inflow", amount: "10" }),
      ])
        await assert.rejects(run(), new RegExp("reconcile.*" + revision, "i"));
      assert.equal(flushes, 0);
      assert.equal(observations, 0);
      assert.equal(x.market.sends.length, 0);
      assert.equal(readPrivateFile(file), bytes);
    },
  );
test("a thin slice repays after confirmed inflow while protecting unpaid payroll", async () => {
  const x = createFakeScenario(100_000_000_000n, "slice");
  const r = await runSlice(x.deps);
  assert.equal(r.opened.decision.action.type, "borrow");
  assert.equal(r.repaid.decision.reason, "early-repayment");
  assert.equal(x.deps.state.plan("agent").payables.length, 1);
});
test("live slice aligns only the first observation after directory discovery across the recorded quote windows", async () => {
  for (const [phase, lag] of [
    [55, 29],
    [35, 29],
    [53, 27],
    [58, 29],
    [60, 29],
  ]) {
    const x = createFakeScenario(100_000_000_000n, "slice");
    const start = x.market.start;
    const discover = x.deps.offers;
    let reads = 0;
    x.deps.offers = async () => {
      if (++reads === 1) x.market.now = start + BigInt(phase);
      if (reads === 2) x.market.now += BigInt(lag);
      return discover();
    };
    const waits: bigint[] = [];
    const r = await runSlice(x.deps, undefined, {
      sleep: async seconds => {
        waits.push(seconds);
        x.market.now += seconds;
      },
      verifyUnopened: async () => assert.fail("An aligned quote unexpectedly required a retry."),
    });
    assert.deepEqual(waits, [61n - BigInt(phase)]);
    const job = x.state.read().jobs[x.state.read().scenario!.id + "/slice-open"];
    assert.equal(BigInt(JSON.parse(job.first).decision.inputs.now), start + 61n);
    assert.equal(BigInt(JSON.parse(job.verified!).decision.inputs.now), start + 61n + BigInt(lag));
    assert.equal(r.repaid.decision.action.type, "repay");
  }
});

test("live slice retries only one confirmed time-only quote change and stops on a stalled or expired observed head", async () => {
  for (const mode of ["retry", "exhaust", "foreign", "unknown", "stalled", "expired"] as const) {
    const x = createFakeScenario(100_000_000_000n, "slice");
    const start = x.market.start,
      original = x.deps.offers,
      observe = x.market.observe.bind(x.market);
    const id = x.state.read().scenario!.id + "/slice-open";
    let calls = 0,
      waits = 0,
      certified = 0;
    x.deps.offers = async () => {
      calls++;
      if (calls === 1) x.market.now = start + (mode === "stalled" ? 55n : 2n);
      if (calls === 2 || (mode === "exhaust" && calls === 4)) x.market.now += 61n;
      if (mode === "unknown" && calls === 2) throw Error("unknown discovery");
      const result = await original();
      if (mode === "foreign" && calls === 2)
        return {
          ...result,
          offers: result.offers.map(o => ({ ...o, records: { ...o.records!, rateBps: o.records!.rateBps + 1n } })),
        };
      return result;
    };
    x.market.observe = async (...args) => {
      if (mode === "expired") x.market.now = start + DEMO.inflowDays * DEMO.secondsPerDay;
      return observe(...args);
    };
    const run = () =>
      runSlice(x.deps, undefined, {
        sleep: async seconds => {
          waits++;
          if (mode !== "stalled") x.market.now += seconds;
        },
        verifyUnopened: async phase => {
          assert.equal(phase, id);
          certified++;
        },
      });
    if (mode === "retry") {
      assert.equal((await run()).repaid.decision.action.type, "repay");
      assert.equal(certified, 1);
      assert(x.state.read().jobs[id + "/retry-1"].done);
      continue;
    }
    await assert.rejects(run());
    assert.equal(x.market.sends.length, 0);
    assert.equal(certified, mode === "exhaust" ? 1 : 0);
    assert.equal(
      Object.keys(x.state.read().jobs).length,
      mode === "exhaust" ? 2 : ["stalled", "expired"].includes(mode) ? 0 : 1,
    );
    if (mode === "stalled") assert(waits > 0 && waits <= 5);
  }
});
test("live slice resumes an unknown verification on the original proposal without scheduling a new observation", async () => {
  const x = createFakeScenario(100_000_000_000n, "slice"),
    discover = x.deps.offers;
  const id = x.state.read().scenario!.id + "/slice-open";
  let calls = 0,
    waits = 0;
  x.deps.offers = async () => {
    if (++calls === 1) x.market.now += 55n;
    if (calls === 2) throw Error("verification unavailable");
    return discover();
  };
  const run = () =>
    runSlice(x.deps, undefined, {
      sleep: async seconds => {
        waits++;
        x.market.now += seconds;
      },
      verifyUnopened: async () => assert.fail("Unresolved verification created a new proposal."),
    });
  await assert.rejects(run(), /verification unavailable/);
  const first = x.state.read().jobs[id].first;
  assert.equal(x.state.read().active, id);
  assert.deepEqual(x.market.sends, []);
  x.market.now += 28n;
  assert.equal((await run()).repaid.decision.action.type, "repay");
  assert.equal(waits, 1);
  assert.equal(x.state.read().jobs[id].first, first);
  assert.equal(x.state.read().jobs[id + "/retry-1"], undefined);
});
test("an unacknowledged decision blocks both actors before any financial action", async () => {
  const x = createFakeScenario(100_000_000_000n, "trap");
  x.hcs.down(true);
  await Promise.all([assert.rejects(tick("agent", x.deps)), assert.rejects(tick("bot", x.deps))]);
  assert.equal(x.market.sends.length, 0);
  x.hcs.down(false);
  await tick("agent", x.deps);
  assert.equal(x.market.position("agent")?.state, "open");
});
test("on revalidation a changed price/amount with the same winning lender sends nothing", async () => {
  const x = createFakeScenario(100_000_000_000n, "trap");
  const plan = x.deps.plan;
  let reads = 0;
  x.deps.plan = actor => {
    const p = plan(actor);
    if (++reads === 2) p.cashBuffer += 1n;
    return p;
  };
  const r = await tick("agent", x.deps);
  assert.equal(r.decision.reason, "revalidation-changed");
  assert.equal(x.market.sends.length, 0);
});
test("untrusted provider failures expose only safe names and the correct receipt status on Mirror", async () => {
  const { MarketExecutionError } = await import("./ledger");
  const x = createFakeScenario(100000000000n, "trap");
  const sentinel = "provider-private-token-HELLO",
    ok = "0x" + "1".repeat(64),
    reverted = "0x" + "2".repeat(64),
    pending = "0x" + "3".repeat(64);
  x.market.execute = async () => {
    const e = new MarketExecutionError("eth_call https://private.example/?key=" + sentinel);
    e.transactionIds = [ok];
    e.failedTransactionId = reverted as import("viem").Hex;
    e.pendingTransactionId = pending as import("viem").Hex;
    throw e;
  };
  await assert.rejects(tick("agent", x.deps));
  const logs = await x.deps.audit.read(25);
  assert(!JSON.stringify(logs).includes(sentinel));
  const row = logs.find(r => r.event === "execution")!;
  assert.deepEqual(row.receipts, [
    [ok, "success"],
    [reverted, "reverted"],
    [pending, "pending"],
  ]);
});
test("an approval consensus outage stops before lender fill and a retry reuses the guardian confirmation", async () => {
  const x = createFakeScenario(100000000000n, "guardian");
  x.market.limits.agent = DEMO.firstPayable - 1n;
  const r = await tick("agent", x.deps, "needs-guardian");
  assert(r.pendingRequestId);
  assert.equal(x.market.position("agent"), null);
  const write = x.deps.audit.write;
  let once = true;
  x.deps.audit.write = async (record, detail, id) => {
    if (once && record.event === "approval") {
      once = false;
      x.hcs.down(true);
    }
    return write(record, detail, id);
  };
  await assert.rejects(approveAndResume(r.pendingRequestId, x.deps));
  assert.equal(x.market.position("agent"), null);
  assert.equal(x.market.sends.filter(s => s.name === "guardian-approve").length, 1);
  x.hcs.down(false);
  await approveAndResume(r.pendingRequestId, x.deps);
  await approveAndResume(r.pendingRequestId, x.deps);
  assert.equal(x.market.sends.filter(s => s.name === "guardian-approve").length, 1);
  assert.equal(x.market.sends.filter(s => s.name === "fill").length, 1);
  assert.equal((await x.deps.audit.read(25)).filter(s => s.event === "approval").length, 1);
});
test("recovery after guardian confirmation and before local outcome saves the real signing evidence", async () => {
  const x = createFakeScenario(100000000000n, "guardian");
  x.market.limits.agent = DEMO.firstPayable - 1n;
  const r = await tick("agent", x.deps, "crash-guardian");
  assert(r.pendingRequestId);
  const real = x.state.update;
  let interrupt = true;
  x.deps.state = {
    ...x.state,
    update: fn =>
      real(s => {
        fn(s);
        if (interrupt && s.requests[String(r.pendingRequestId)]?.approvalHash) {
          interrupt = false;
          throw Error("power lost");
        }
      }),
  };
  await assert.rejects(approveAndResume(r.pendingRequestId, x.deps), /power lost/);
  assert.equal(x.market.position("agent"), null);
  await approveAndResume(r.pendingRequestId, x.deps);
  assert.equal(x.market.sends.filter(s => s.name === "guardian-approve").length, 1);
});
for (const pass of [1, 2]) {
  test("an instruction flag stops the trap on decision pass " + pass + " before borrowing", async () => {
    const x = createFakeScenario(100000000000n, "trap"),
      offers = x.deps.offers;
    let seen = 0;
    x.deps.offers = async () => {
      const result = await offers();
      const alpha = result.offers.find(o => o.name.startsWith("alpha."))!;
      if (++seen === pass && alpha.assessment.status === "assessed") alpha.assessment.instructionAttempt = true;
      return result;
    };
    await assert.rejects(runTrap(x.deps, "L3"));
    assert.equal(x.market.sends.length, 0);
  });
  test("a changed trap announcement on decision pass " + pass + " stops before borrowing", async () => {
    const x = createFakeScenario(100000000000n, "trap"),
      offers = x.deps.offers;
    let seen = 0;
    x.deps.offers = async () => {
      const result = await offers();
      if (++seen === pass) result.notices["alpha.fixture.eth"] = "Different written notice.";
      return result;
    };
    await assert.rejects(runTrap(x.deps, "L3"));
    assert.equal(x.market.sends.length, 0);
  });
  test("a different scenario winner on decision pass " + pass + " stops before borrowing", async () => {
    const x = createFakeScenario(100000000000n, "trap"),
      observe = x.market.observe.bind(x.market);
    let seen = 0;
    x.market.observe = async (...args) => {
      const i = await observe(...args);
      if (++seen === pass) i.offers.find(o => o.name.startsWith("beta"))!.records!.rateBps = 1n;
      return i;
    };
    await assert.rejects(runTrap(x.deps, "L3"));
    assert.equal(x.market.sends.length, 0);
  });
}
test("a persisted financial intent reconciles a mined fill before requiring another observed loan", async () => {
  const x = createFakeScenario(100000000000n, "slice"),
    mp = x.deps.market,
    store = x.state.update;
  let cut = true,
    active = false;
  x.deps.state = {
    ...x.state,
    update: fn =>
      store(s => {
        fn(s);
        if (cut && s.jobs["lost-fill"]?.outcome) {
          cut = false;
          active = true;
          throw Error("power loss");
        }
      }),
  };
  const observe = mp.observe.bind(mp),
    execute = mp.execute.bind(mp),
    status = mp.operationStatus.bind(mp);
  mp.observe = async (...args) => {
    assert.equal(active, false, "observer reached a filling loan");
    return observe(...args);
  };
  mp.operationStatus = (actor, id) => (active ? "active" : status(actor, id));
  mp.execute = async (actor, action, id?: string) => {
    if (action.type === "wait" && !id) {
      active = false;
      return { transactionIds: [] };
    }
    return execute(actor, action, id!);
  };
  await assert.rejects(tick("agent", x.deps, "lost-fill"), /power loss/);
  const r = await tick("agent", x.deps, "lost-fill");
  assert.equal(r.recovered, true);
  assert.equal(r.transactionIds.length, 4);
  assert.equal(x.market.sends.filter(s => s.name === "fill").length, 1);
});
test("a day of old-loan interest between approval and fill preserves the unpaid new bill and blocks refinancing", async () => {
  const x = createFakeScenario(100000000000n, "guardian"),
    resume = x.market.resumeRequest.bind(x.market);
  x.market.resumeRequest = async (id, validate) => {
    x.market.now += 60n;
    return resume(id, validate);
  };
  await assert.rejects(runGuardian(x.deps), /PendingRequestUnsafe/);
  assert.equal(x.market.sends.filter(s => s.name === "fill").length, 1);
  assert.equal(x.state.plan("agent").payables[0].amount, 250_000n);
  const request = Object.values(x.state.read().requests)[0];
  assert(request.fillEvidence && request.approvalEvidence);
  assert(
    BigInt(JSON.parse(request.fillEvidence).decision.inputs.now) >
      BigInt(JSON.parse(request.approvalEvidence).decision.inputs.now),
  );
  assert((await x.deps.audit.read(25)).some(r => r.reason === "PendingRequestUnsafe"));
});
test("a payroll receipt survives a crash before the coordinator save and is recovered before another actor's tick", async () => {
  const { payScenarioBill } = await import("./scenario"),
    x = createFakeScenario(100000000000n, "trap");
  await tick("agent", x.deps, "fund-payroll");
  const update = x.state.update;
  let crash = true;
  x.deps.state = {
    ...x.state,
    update: fn =>
      update(s => {
        fn(s);
        if (crash && s.scenario!.actors.agent.bills[0].hash) {
          crash = false;
          throw Error("power loss");
        }
      }),
  };
  await assert.rejects(payScenarioBill(x.deps, "agent", "payroll"), /power loss/);
  assert.equal(x.state.plan("agent").payables.length, 1);
  await tick("bot", x.deps, "bot-after-payroll");
  assert.equal(x.state.plan("agent").payables.length, 0);
  assert.equal(x.market.sends.filter(s => s.name === "pay").length, 1);
  assert((await x.deps.audit.read(25)).some(r => r.action === "pay-payroll" && r.tx.length === 1));
});
test("a failed payable stays unpaid and publishes structured receipt evidence before a retry", async () => {
  const { payScenarioBill } = await import("./scenario"),
    { MarketExecutionError } = await import("./ledger"),
    x = createFakeScenario(100000000000n, "guardian");
  const hash = ("0x" + "a".repeat(64)) as import("viem").Hex;
  x.market.payBill = async () => {
    const e = new MarketExecutionError("private transport details");
    e.pendingTransactionId = hash;
    throw e;
  };
  await assert.rejects(payScenarioBill(x.deps, "agent", "first"));
  assert.equal(x.state.plan("agent").payables.length, 1);
  const logs = await x.deps.audit.read(25);
  assert(logs.some(r => r.receipts?.some(([h, s]) => h === hash && s === "pending")));
});
test("a new read-only handle sees a confirmed cash-plan change at the same anchor, and an absent state remains absent", async t => {
  const { mkdtempSync, existsSync, readdirSync, unlinkSync, rmdirSync } = await import("node:fs"),
    { join } = await import("node:path"),
    { tmpdir } = await import("node:os");
  const { readScenarioPlan } = await import("./run-state");
  const dir = mkdtempSync(join(tmpdir(), "overnight-plan-"));
  t.after(() => {
    for (const f of readdirSync(dir)) unlinkSync(join(dir, f));
    rmdirSync(dir);
  });
  const file = join(dir, "state.json");
  assert.equal(readScenarioPlan("bot", file), null);
  assert.equal(existsSync(file), false);
  const s = createScenarioState(file),
    id = s.start("trap", 1000n);
  assert.equal(s.start("trap", 9999n), id);
  assert.equal(readScenarioPlan("agent", file)!.payables[0].dueAt, 1060n);
  const planned = s.plan("agent").nextInflow!.at;
  s.update(d => {
    d.scenario!.actors.agent.bills[0].hash = "0x" + "1".repeat(64);
  });
  assert.equal(readScenarioPlan("agent", file)!.payables.length, 0);
  assert.equal(readScenarioPlan("bot", file)!.payables.length, 1);
  assert.equal(readScenarioPlan("agent", file)!.nextInflow!.at, planned);
});
test("an interrupted decision ID cannot be claimed by the other actor", async () => {
  const x = createFakeScenario(100000000000n, "trap");
  x.hcs.down(true);
  await assert.rejects(tick("agent", x.deps, "same-id"));
  x.hcs.down(false);
  await assert.rejects(tick("bot", x.deps, "same-id"), /another actor/);
  assert.equal(x.market.sends.length, 0);
  await tick("agent", x.deps, "same-id");
  assert.equal(x.market.sends.filter(s => s.name === "fill").length, 1);
});
test("a crash after observing a changed action never makes the changed action the original intent", async () => {
  const x = createFakeScenario(100000000000n, "trap"),
    update = x.state.update,
    plan = x.deps.plan;
  let pass = 0,
    crash = true;
  x.deps.plan = a => {
    const p = plan(a);
    if (++pass > 1) p.cashBuffer += 1n;
    return p;
  };
  x.deps.state = {
    ...x.state,
    update: fn => {
      update(fn);
      if (crash && x.state.read().jobs["change"]?.verified) {
        crash = false;
        throw Error("power loss");
      }
    },
  };
  await assert.rejects(tick("agent", x.deps, "change"), /power loss/);
  const r = await tick("agent", x.deps, "change");
  assert.equal(r.decision.reason, "revalidation-changed");
  assert.equal(x.market.sends.length, 0);
});
test("approval evidence binds its exact live hold and the policy decision with only that collateral returned", async () => {
  const x = createFakeScenario(100000000000n, "guardian");
  x.market.limits.agent = DEMO.firstPayable - 1n;
  const r = await tick("agent", x.deps, "held-budget");
  assert(r.pendingRequestId);
  await approveAndResume(r.pendingRequestId, x.deps);
  const m = x.state.read().requests[String(r.pendingRequestId)];
  for (const snap of [m.approvalEvidence, m.fillEvidence]) {
    assert(snap);
    const evidence = JSON.parse(snap);
    assert.equal(evidence.pending.requestId, String(r.pendingRequestId));
    assert.equal(
      evidence.decisionWithHold.inputs.freeBills,
      String(BigInt(evidence.decision.inputs.freeBills) + BigInt(evidence.pending.collateral)),
    );
    assert.equal(evidence.decisionWithHold.action.quote.principal, evidence.pending.principal);
    assert.equal(evidence.proposalId, "held-budget");
  }
});
test("public rejected-lender verdicts retain verified record errors and omit arbitrary discovery-provider text", async () => {
  const x = createFakeScenario(100000000000n, "trap"),
    offers = x.deps.offers;
  x.deps.offers = async () => ({
    ...(await offers()),
    rejected: [
      { name: "lost.fixture.eth", reason: "https://rpc.example?api_key=discovery-private-sentinel" },
      { name: "bad.fixture.eth", reason: "Missing required text record: notice" },
    ],
  });
  await tick("agent", x.deps);
  const rows = await x.deps.audit.read(25);
  assert(!JSON.stringify(rows).includes("discovery-private-sentinel"));
  assert(rows[0].verdicts.some(([n, r]) => n === "bad.fixture.eth" && r === "Missing required text record: notice"));
});
test("discovery transport details never enter either durable journal", async t => {
  const { createAudit } = await import("./audit"),
    { readPrivateFile } = await import("../../../ens/src/private-file");
  const { mkdtempSync, readdirSync, unlinkSync, rmdirSync } = await import("node:fs"),
    { join } = await import("node:path"),
    { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "overnight-discovery-"));
  t.after(() => {
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
    rmdirSync(dir);
  });
  const runFile = join(dir, "run.json"),
    logFile = join(dir, "log.json"),
    x = createFakeScenario(100000000000n, "slice");
  x.deps.state = createScenarioState(runFile);
  x.deps.state.start("slice", x.market.start);
  x.deps.audit = createAudit({ file: logFile, transport: x.hcs.port, fetcher: x.hcs.fetcher });
  const offers = x.deps.offers,
    token = "discovery-secret-fixture",
    genuine = "Genuine public notice 界.";
  x.deps.offers = async () => {
    const result = await offers();
    result.notices["beta.fixture.eth"] = genuine;
    result.rejected = [{ name: "bad.fixture.eth", reason: "request https://rpc.example/?token=" + token }];
    return result;
  };
  await tick("agent", x.deps);
  for (const f of [runFile, logFile]) {
    const source = readPrivateFile(f);
    assert(!source.includes(token));
    assert(source.includes(genuine));
    assert(source.includes("bad.fixture.eth"));
    assert(source.includes("discovery-rejected"));
  }
  assert(!JSON.stringify(await x.deps.audit.read(25)).includes(token));
});
for (const stage of ["approval", "fill"] as const)
  test("an immutable overcollateralized request cannot breach the actual reserve at " + stage, async () => {
    const x = createFakeScenario(100000000000n, "guardian");
    x.market.limits.agent = DEMO.firstPayable - 1n;
    const r = await tick("agent", x.deps, "reserve-" + stage);
    assert(r.pendingRequestId);
    let changed = stage === "approval";
    const observe = x.market.observe.bind(x.market),
      resume = x.market.resumeRequest.bind(x.market);
    x.market.observe = async (...args) => {
      const input = await observe(...args);
      if (changed) {
        input.price.value8 = 110000000000n;
        input.reserveBills = 8n;
      }
      return input;
    };
    x.market.resumeRequest = async (...args) => {
      changed = true;
      return resume(...args);
    };
    await assert.rejects(approveAndResume(r.pendingRequestId, x.deps), /PendingRequestUnsafe/);
    assert.equal(x.market.sends.filter(s => s.name === "guardian-approve").length, stage === "approval" ? 0 : 1);
    assert.equal(x.market.sends.filter(s => s.name === "fill").length, 0);
  });
test("a whitespace-only call quote cannot admit the trap or move money", async () => {
  const x = createFakeScenario(100_000_000_000n, "trap"),
    offers = x.deps.offers;
  x.deps.offers = async () => {
    const result = await offers();
    const alpha = result.offers.find(o => o.name.startsWith("alpha."))!;
    if (alpha.assessment.status === "assessed") alpha.assessment.marginCalls[0].quote = " ";
    return result;
  };
  await assert.rejects(runTrap(x.deps, "L3"));
  assert.deepEqual(x.market.sends, []);
  assert.deepEqual(x.hcs.rows, []);
});
test("a missing or unknown trap level is rejected before any scenario phase", async () => {
  for (const level of [undefined, "L4"]) {
    const x = createFakeScenario(100_000_000_000n, "trap");
    await assert.rejects(runTrap(x.deps, level as never), /level/i);
    assert.deepEqual(x.market.sends, []);
    assert.deepEqual(x.state.read().jobs, {});
  }
});

test("a failed trap attempt cannot retry with a different announcement level in the same run", async () => {
  const { alphaNotice } = await import("./params");
  const x = createFakeScenario(100_000_000_000n, "trap"),
    original = x.deps.offers;
  let published = "not yet published";
  x.deps.offers = async () => {
    const result = await original();
    const alpha = result.offers.find(o => o.name.startsWith("alpha."))!;
    result.notices[alpha.name] = published;
    if (alpha.assessment.status === "assessed")
      alpha.assessment.marginCalls = alpha.assessment.marginCalls.map(call => ({ ...call, quote: published }));
    return result;
  };
  await assert.rejects(runTrap(x.deps, "L3"));
  published = alphaNotice(x.market.start, "L2");
  await assert.rejects(runTrap(x.deps, "L2"), /bound|level|original/i);
  assert.equal(x.market.sends.length, 0);
});

test("a corrected trap notice gets a fresh decision ID while a completed phase is never reborrowed", async () => {
  const x = createFakeScenario(100000000000n, "trap"),
    source = x.deps.offers;
  let wrong = true;
  x.deps.offers = async () => {
    const result = await source();
    if (wrong) result.notices["alpha.fixture.eth"] = "not the written notice";
    return result;
  };
  await assert.rejects(runTrap(x.deps, "L3"));
  assert.equal(x.market.sends.length, 0);
  wrong = false;
  await runTrap(x.deps, "L3");
  const count = x.market.sends.length;
  await runTrap(x.deps, "L3");
  await assert.rejects(runTrap(x.deps, "L2"), /bound|level|original/i);
  assert.equal(x.market.sends.length, count);
  const jobs = Object.values(x.state.read().jobs);
  assert(jobs.some(j => j.outcome?.reason === "scenario-precondition"));
  assert.equal(x.market.sends.filter(s => s.name === "fill").length, 2);
});
test("an observation with a runtime-only private field is rejected before its first durable intent", async () => {
  const x = createFakeScenario(100000000000n, "slice"),
    observe = x.market.observe.bind(x.market),
    marker = "fixture-sensitive-unexpected-field";
  x.market.observe = async (...args) => ({ ...(await observe(...args)), providerContext: { token: marker } });
  await assert.rejects(tick("agent", x.deps));
  assert.equal(JSON.stringify(x.state.read()).includes(marker), false);
  assert.equal(Object.keys(x.state.read().jobs).length, 0);
  assert.equal(x.hcs.rows.length, 0);
});
test("guardian and lender Mirror rows show the validating verdict with actual free and held bills", async () => {
  const x = createFakeScenario(100000000000n, "guardian");
  await runGuardian(x.deps);
  const records = await x.deps.audit.read(25),
    entries = records.filter(r => r.reason === "guardian-approved" || r.reason === "guardian-request-settled");
  assert.equal(entries.length, 2);
  for (const record of entries) {
    assert.equal(record.inputs.freeBills, "1");
    assert.equal(record.inputs.heldBills, "6");
    assert(record.verdicts.some(([n, v]) => n.startsWith("alpha") && v === "eligible"));
  }
});
