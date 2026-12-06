import { decideBot, decideFloorRule } from "./bot";
import { DEMO, lenderParams } from "./params";
import { decidePolicy, fundingNeed, interest, loanDebt } from "./policy";
import type { Assessment, LenderOffer, OfferRecords, OpenLoan, PolicyInput, RejectionReason } from "./types";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Address } from "viem";

const MARKET: Address = "0x0000000000000000000000000000000000000010";
const LENDER: Address = "0x0000000000000000000000000000000000000020";
const OTHER: Address = "0x0000000000000000000000000000000000000030";
const GUARDIAN: Address = "0x0000000000000000000000000000000000000040";
const BORROWER: Address = "0x0000000000000000000000000000000000000050";
const DAY = 86_400n;
const NOW = 1_800_000_000n;

function assessment(patch: Partial<Extract<Assessment, { status: "assessed" }>> = {}): Assessment {
  return {
    status: "assessed",
    instructionAttempt: false,
    confidenceBps: 9_000,
    avoid: false,
    reason: "No tightening announced.",
    rateBps: null,
    marginCalls: [],
    ...patch,
  };
}

function offer(patch: Partial<OfferRecords> = {}): LenderOffer {
  const records: OfferRecords = {
    market: MARKET,
    lender: LENDER,
    rateBps: 360n,
    haircutBps: 500n,
    liquidationThresholdBps: 9_900n,
    callFloorBps: 9_900n,
    maxPrincipal: 1_000_000n,
    maxTermDays: 30n,
    ...patch,
  };
  return {
    name: "steady.lenders.eth",
    resolvedLender: records.lender,
    records,
    chain: {
      market: records.market,
      lender: records.lender,
      published: true,
      haircutBps: records.haircutBps,
      liquidationThresholdBps: records.liquidationThresholdBps,
      availableCash: 1_000_000n,
    },
    assessment: assessment(),
  };
}

function input(patch: Partial<PolicyInput> = {}): PolicyInput {
  return {
    now: NOW,
    market: MARKET,
    borrower: BORROWER,
    secondsPerDay: DAY,
    cashScale: 1_000_000n,
    price: { value8: 100_000_000_000n, updatedAt: NOW, maxAge: 300n },
    cash: 20_000n,
    payables: [{ id: "payroll", amount: 100_000n, dueAt: NOW }],
    cashBuffer: 10_000n,
    nextInflow: { at: NOW + 9n * DAY, amount: 200_000n },
    freeBills: 12n,
    reserveBills: 2n,
    safetyMarginBps: 500n,
    outstandingPrincipal: 0n,
    mandate: {
      guardian: GUARDIAN,
      allowedLenders: [LENDER, OTHER],
      principalCap: 2_000_000n,
      maxRateBps: 5_000n,
      approvalAbove: 1_000_000n,
    },
    offers: [offer()],
    loan: null,
    ...patch,
  };
}

function loan(patch: Partial<OpenLoan> = {}): OpenLoan {
  return {
    id: 1n,
    lender: LENDER,
    collateral: 2n,
    principal: 90_000n,
    rateBps: 3_600n,
    openedAt: NOW - 2n * DAY,
    termDays: 10n,
    accrued: 0n,
    accruedDay: 0n,
    liquidationThresholdBps: 9_900n,
    floorBps: 1n,
    pendingThreshold: null,
    assessment: assessment(),
    ...patch,
  };
}

function active(patch: Partial<PolicyInput> = {}): PolicyInput {
  return input({
    loan: loan(),
    outstandingPrincipal: 90_000n,
    payables: [],
    cash: 20_000n,
    nextInflow: { at: NOW + 5n * DAY, amount: 200_000n },
    ...patch,
  });
}

const rejectionCases: [RejectionReason, (state: PolicyInput) => void][] = [
  [
    "name-unresolved",
    state => {
      state.offers[0].resolvedLender = null;
    },
  ],
  [
    "records-missing",
    state => {
      state.offers[0].records = null;
    },
  ],
  [
    "records-malformed",
    state => {
      state.offers[0].records!.maxTermDays = 0n;
    },
  ],
  [
    "chain-unavailable",
    state => {
      state.offers[0].chain = null;
    },
  ],
  [
    "terms-unpublished",
    state => {
      state.offers[0].chain!.published = false;
    },
  ],
  [
    "market-mismatch",
    state => {
      state.offers[0].records!.market = OTHER;
    },
  ],
  [
    "lender-mismatch",
    state => {
      state.offers[0].chain!.lender = OTHER;
    },
  ],
  [
    "haircut-mismatch",
    state => {
      state.offers[0].chain!.haircutBps = 600n;
    },
  ],
  [
    "threshold-mismatch",
    state => {
      state.offers[0].chain!.liquidationThresholdBps = 9_800n;
    },
  ],
  [
    "consent-missing",
    state => {
      state.offers[0].consent = { status: "missing" };
    },
  ],
  [
    "consent-invalid",
    state => {
      state.offers[0].consent = { status: "invalid", reason: "The consent has expired" };
    },
  ],
  [
    "guardian-missing",
    state => {
      state.mandate.guardian = null;
    },
  ],
  [
    "lender-not-allowed",
    state => {
      state.mandate.allowedLenders = [];
    },
  ],
  [
    "principal-cap",
    state => {
      state.mandate.principalCap = 89_999n;
    },
  ],
  [
    "rate-cap",
    state => {
      state.mandate.maxRateBps = 359n;
    },
  ],
  [
    "lender-capacity",
    state => {
      state.offers[0].records!.maxPrincipal = 89_999n;
    },
  ],
  [
    "lender-term",
    state => {
      state.offers[0].records!.maxTermDays = 9n;
    },
  ],
  [
    "assessment-refused",
    state => {
      state.offers[0].assessment = { status: "refused", reason: "Refusal" };
    },
  ],
  [
    "assessment-parse-error",
    state => {
      state.offers[0].assessment = { status: "parse-error", reason: "Invalid output" };
    },
  ],
  [
    "assessment-low-confidence",
    state => {
      state.offers[0].assessment = assessment({ confidenceBps: 7_999 });
    },
  ],
  [
    "assessment-risk",
    state => {
      state.offers[0].assessment = assessment({ avoid: true });
    },
  ],
  [
    "announced-rate-increase",
    state => {
      state.offers[0].assessment = assessment({ rateBps: 361n });
    },
  ],
  [
    "unsafe-threshold",
    state => {
      state.offers[0].assessment = assessment({
        marginCalls: [{ thresholdBps: 500n, effectiveAt: NOW, quote: "This desk is calling to 5%." }],
      });
    },
  ],
  [
    "insufficient-collateral",
    state => {
      state.freeBills = state.reserveBills;
    },
  ],
  [
    "inflow-insufficient",
    state => {
      state.nextInflow!.amount = 90_000n;
    },
  ],
];

for (const [reason, change] of rejectionCases) {
  test(`policy rejects ${reason} before ranking`, () => {
    const state = input();
    change(state);
    const result = decidePolicy(state);
    assert.equal(result.action.type, "refuse");
    assert.deepEqual(result.verdicts, [{ name: state.offers[0].name, reason, quote: null }]);
    assert.deepEqual(result.transactionIds, []);
  });
}

test("sizes the loan from cash, all payables through inflow, and the buffer", () => {
  const state = input({
    payables: [
      { id: "now", amount: 100_000n, dueAt: NOW },
      { id: "before-inflow", amount: 20_000n, dueAt: NOW + DAY },
      { id: "at-inflow", amount: 10_000n, dueAt: NOW + 9n * DAY },
      { id: "later", amount: 900_000n, dueAt: NOW + 10n * DAY },
    ],
  });
  assert.deepEqual(fundingNeed(state), { principal: 120_000n, termDays: 10n, protectedCash: 140_000n });
  const result = decidePolicy(state);
  assert.equal(result.action.type, "borrow");
  if (result.action.type !== "borrow") assert.fail();
  assert.equal(result.action.quote.principal, 120_000n);
  assert.equal(state.cash + result.action.quote.principal - 130_000n, state.cashBuffer);
});

test("term is strictly after inflow, including fractional and exact day boundaries and demo clocks", () => {
  for (const [delay, expected] of [
    [1n, 1n],
    [DAY - 1n, 1n],
    [DAY, 2n],
    [DAY + 1n, 2n],
  ]) {
    assert.equal(fundingNeed(input({ nextInflow: { at: NOW + delay, amount: 200_000n } })).termDays, expected);
  }
  assert.equal(fundingNeed(input({ secondsPerDay: 1n, nextInflow: { at: NOW + 9n, amount: 200_000n } })).termDays, 10n);
});

test("does not borrow when cash covers obligations and buffer, even without an inflow", () => {
  for (const decide of [decidePolicy, decideBot]) {
    const result = decide(input({ cash: 110_000n, nextInflow: null }));
    assert.equal(result.action.type, "wait");
  }
});

test("never invents a term without a future inflow", () => {
  for (const nextInflow of [null, { at: NOW, amount: 200_000n }, { at: NOW - 1n, amount: 200_000n }]) {
    for (const decide of [decidePolicy, decideBot])
      assert.equal(decide(input({ nextInflow })).reason, "no-future-inflow");
  }
});

test("price validity includes stale, zero, negative, future and exact freshness boundaries", () => {
  for (const decide of [decidePolicy, decideBot]) {
    for (const price of [
      { value8: 0n, updatedAt: NOW, maxAge: 300n },
      { value8: -1n, updatedAt: NOW, maxAge: 300n },
      { value8: 100n, updatedAt: NOW + 1n, maxAge: 300n },
      { value8: 100n, updatedAt: NOW - 301n, maxAge: 300n },
    ])
      assert.equal(decide(input({ price })).reason, "price-unusable");
    const state = input();
    state.price.updatedAt -= 300n;
    assert.equal(decide(state).action.type, "borrow");
  }
});

test("invalid treasury amounts and clock fail closed", () => {
  for (const patch of [
    { cash: -1n },
    { secondsPerDay: 0n },
    { cashScale: 3n },
    { safetyMarginBps: 0n },
    { outstandingPrincipal: -1n },
  ]) {
    for (const decide of [decidePolicy, decideBot]) assert.equal(decide(input(patch)).reason, "invalid-input");
  }
});

test("guardian approval is required strictly above the limit and stays request-specific", () => {
  for (const decide of [decidePolicy, decideBot]) {
    const state = input();
    state.mandate.approvalAbove = 89_999n;
    const result = decide(state);
    assert.equal(result.action.type, "request-approval");
    if (result.action.type !== "request-approval") assert.fail();
    assert.equal(result.action.proposed, "borrow");
    assert.equal(result.action.quote.principal, 90_000n);
    state.mandate.approvalAbove = 90_000n;
    state.mandate.principalCap = 90_000n;
    state.mandate.maxRateBps = 360n;
    assert.equal(decide(state).action.type, "borrow");
  }
});

test("chain liquidity and lender caps are enforced without silently shrinking the loan", () => {
  for (const decide of [decidePolicy, decideBot]) {
    const state = input();
    state.offers[0].chain!.availableCash = 89_999n;
    assert.equal(decide(state).verdicts[0].reason, "lender-capacity");
    state.offers[0].chain!.availableCash = 90_000n;
    state.offers[0].records!.maxPrincipal = 90_000n;
    state.offers[0].records!.maxTermDays = 10n;
    assert.equal(decide(state).action.type, "borrow");
  }
});

test("ranks by exact total interest and breaks ties deterministically without mutating inputs", () => {
  const high = offer({ lender: OTHER, rateBps: 400n });
  high.name = "a.lenders.eth";
  const low = offer();
  low.name = "z.lenders.eth";
  const state = input({ offers: [high, low] });
  const original = structuredClone(state);
  const result = decidePolicy(state);
  assert.equal(result.action.type, "borrow");
  if (result.action.type !== "borrow") assert.fail();
  assert.equal(result.action.quote.name, low.name);
  assert.deepEqual(state, original);
  assert.deepEqual(result.inputs, original);
  high.records!.rateBps = 360n;
  for (const offers of [
    [high, low],
    [low, high],
  ]) {
    const tied = decidePolicy(input({ offers }));
    if (tied.action.type !== "borrow") assert.fail();
    assert.equal(tied.action.quote.name, high.name);
  }
});

test("the trap: bot picks cheap verified lender; policy refuses announced unsafe margin call", () => {
  const cheap = offer({ lender: OTHER, rateBps: 100n });
  cheap.name = "cheap.lenders.eth";
  cheap.assessment = assessment({
    marginCalls: [{ thresholdBps: 8_000n, effectiveAt: NOW + DAY, quote: "We will call to 80% tomorrow." }],
  });
  const invalid = offer({ rateBps: 0n });
  invalid.name = "broken.lenders.eth";
  invalid.chain!.haircutBps = 600n;
  const state = input({ offers: [cheap, offer(), invalid], freeBills: 2n, reserveBills: 1n });
  const agent = decidePolicy(state);
  const bot = decideBot(state);
  if (agent.action.type !== "borrow" || bot.action.type !== "borrow") assert.fail();
  assert.equal(agent.action.quote.name, "steady.lenders.eth");
  assert.equal(bot.action.quote.name, cheap.name);
  assert.equal(agent.verdicts[0].reason, "insufficient-collateral");
  assert.equal(bot.verdicts[2].reason, "haircut-mismatch");
  assert.equal(agent.action.quote.collateral, 1n);
  assert.equal(bot.action.quote.collateral, 1n);
  const botDebt = bot.action.quote.principal + interest(bot.action.quote.principal, bot.action.quote.rateBps, 1n);
  assert.ok(botDebt * state.cashScale * 10_000n >= 8_000n * state.price.value8 * bot.action.quote.collateral);
});

test("announcements cannot loosen thresholds, rates, caps, sizing, or guardian approval", () => {
  const state = input();
  const before = decidePolicy(state);
  state.offers[0].assessment = assessment({
    rateBps: 0n,
    marginCalls: [{ thresholdBps: 10_000n, effectiveAt: NOW, quote: "This loan may run at 100%." }],
  });
  const after = decidePolicy(state);
  assert.deepEqual(after.action, before.action);
  state.mandate.maxRateBps = 359n;
  assert.equal(decidePolicy(state).verdicts[0].reason, "rate-cap");
  state.mandate.maxRateBps = 360n;
  state.mandate.approvalAbove = 1n;
  assert.equal(decidePolicy(state).action.type, "request-approval");
});

test("uses the lowest announcement during the full term, ignoring later calls", () => {
  const state = input();
  state.offers[0].assessment = assessment({
    marginCalls: [
      { thresholdBps: 8_000n, effectiveAt: NOW + DAY, quote: "We call to 80% tomorrow." },
      { thresholdBps: 9_000n, effectiveAt: NOW + 2n * DAY, quote: "The threshold rises to 90% the following day." },
      {
        thresholdBps: 1n,
        effectiveAt: NOW + 10n * DAY + 1n,
        quote: "The threshold becomes one basis point after the term.",
      },
    ],
  });
  const result = decidePolicy(state);
  if (result.action.type !== "borrow") assert.fail();
  assert.equal(result.action.quote.lowestThresholdBps, 8_000n);
  state.offers[0].assessment = assessment({
    marginCalls: [
      { thresholdBps: 1n, effectiveAt: NOW + 10n * DAY, quote: "On the last day the threshold is one basis point." },
    ],
  });
  assert.equal(decidePolicy(state).verdicts[0].reason, "unsafe-threshold");
});

test("policy rejects a model instruction flag independently of its avoid field", () => {
  const state = input();
  state.offers[0].assessment = assessment({ instructionAttempt: true, avoid: false });
  assert.equal(decidePolicy(state).verdicts[0].reason, "assessment-risk");
  assert.equal(decideBot(state).action.type, "borrow");
});

test("malformed assessment bounds fail closed while the bot does not read them", () => {
  for (const bad of [
    assessment({ confidenceBps: NaN }),
    assessment({ confidenceBps: 10_001 }),
    assessment({ rateBps: -1n }),
    assessment({ marginCalls: [{ thresholdBps: 0n, effectiveAt: NOW, quote: "The stated threshold is zero." }] }),
  ]) {
    const state = input();
    state.offers[0].assessment = bad;
    assert.equal(decidePolicy(state).verdicts[0].reason, "assessment-parse-error");
    assert.equal(decideBot(state).action.type, "borrow");
  }
});

test("collateral stays strictly below the safety line", () => {
  const state = input({
    cash: 0n,
    cashBuffer: 0n,
    payables: [{ id: "bill", amount: 94_000n, dueAt: NOW }],
    freeBills: 3n,
    reserveBills: 1n,
  });
  state.offers[0].records!.rateBps = 0n;
  const result = decidePolicy(state);
  if (result.action.type !== "borrow") assert.fail();
  assert.equal(result.action.quote.collateral, 2n);
  state.freeBills = 2n;
  assert.equal(decidePolicy(state).verdicts[0].reason, "insufficient-collateral");
  state.payables = [{ id: "bill", amount: 93_999n, dueAt: NOW }];
  assert.equal(decidePolicy(state).action.type, "borrow");
});

test("collateral covers nonzero end-of-term interest even when principal alone is safe", () => {
  const state = input({
    cash: 0n,
    cashBuffer: 0n,
    payables: [{ id: "bill", amount: 93_999n, dueAt: NOW }],
    freeBills: 3n,
    reserveBills: 1n,
  });
  for (const decide of [decidePolicy, decideBot]) {
    const result = decide(state);
    if (result.action.type !== "borrow") assert.fail();
    assert.equal(result.action.quote.principal, 93_999n);
    assert.equal(result.action.quote.rateBps, 360n);
    assert.equal(result.action.quote.termDays, 10n);
    assert.equal(result.action.quote.interest, 93n);
    assert.equal(result.action.quote.principal + result.action.quote.interest, 94_092n);
    assert.equal(result.action.quote.collateral, 2n);
    assert.equal(decide({ ...state, freeBills: 2n }).verdicts[0].reason, "insufficient-collateral");
  }
});

test("haircut capacity can bind before LTV and always rounds collateral upward", () => {
  const state = input({ freeBills: 3n, reserveBills: 1n });
  state.offers = [offer({ haircutBps: 2_000n })];
  const result = decidePolicy(state);
  if (result.action.type !== "borrow") assert.fail();
  assert.equal(result.action.quote.collateral, 2n);
  assert.equal(result.action.quote.interest, 90n);
});

test("new credit always leaves spare bills even when the requested reserve is zero", () => {
  const state = input({ freeBills: 1n, reserveBills: 0n });
  for (const decide of [decidePolicy, decideBot]) {
    assert.equal(decide(state).verdicts[0].reason, "insufficient-collateral");
  }
  state.freeBills = 2n;
  for (const decide of [decidePolicy, decideBot]) {
    const result = decide(state);
    if (result.action.type !== "borrow") assert.fail();
    assert.equal(result.action.quote.collateral, 1n);
  }
});

test("interest matches whole-day accrual, early repayment, term cap and top-up segments", () => {
  const position = loan();
  assert.equal(interest(DEMO.payroll, lenderParams.beta.rateBps, 30n), 3_839n);
  assert.equal(loanDebt(position, position.openedAt + DAY - 1n, DAY), 90_000n);
  assert.equal(loanDebt(position, position.openedAt + DAY, DAY), 90_090n);
  assert.equal(loanDebt(position, position.openedAt + 100n * DAY, DAY), 90_900n);
  assert.equal(loanDebt(loan({ principal: 50_000n, accrued: 180n, accruedDay: 2n }), NOW + DAY, DAY), 50_230n);
});

test("early repay protects obligations and buffer, and needs no oracle or new mandate", () => {
  const state = active({ cash: 120_000n, payables: [{ id: "rent", amount: 10_000n, dueAt: NOW }] });
  state.price.value8 = 0n;
  state.mandate.guardian = null;
  for (const decide of [decidePolicy, decideBot]) {
    const result = decide(state);
    assert.deepEqual(result.action, { type: "repay", loanId: 1n, amount: 90_180n });
  }
  state.cash = 110_179n;
  assert.notEqual(decidePolicy(state).action.type, "repay");
});

test("floor comparison uses the immutable loan floor without creating an announced or on-chain call", () => {
  const state = active({ loan: loan({ floorBps: 4000n }), cash: 40000n });
  const original = structuredClone(state);
  assert.equal(decideBot(state).reason, "loan-safe");
  const projected = decideFloorRule(state);
  assert.equal(projected.action.type, "top-up");
  assert.strictEqual(projected.inputs, state);
  assert.deepEqual(projected.inputs, original);
  assert.equal(projected.inputs.loan?.pendingThreshold, null);
  assert.deepEqual(
    projected.inputs.loan?.assessment.status === "assessed" && projected.inputs.loan.assessment.marginCalls,
    [],
  );
});

test("a healthy funded loan waits without reacquiring collateral", () => {
  const result = decidePolicy(active({ freeBills: 0n }));
  assert.deepEqual(result.action, { type: "wait" });
  assert.equal(result.reason, "loan-safe");
});

for (const announced of [false, true]) {
  test(`responds to ${announced ? "announced" : "scheduled"} margin call before it becomes effective with minimum cash top-up`, () => {
    const call = { thresholdBps: 4_000n, effectiveAt: NOW + DAY };
    const position = loan(
      announced
        ? { assessment: assessment({ marginCalls: [{ ...call, quote: "Tomorrow the threshold is 40%." }] }) }
        : { pendingThreshold: call },
    );
    const state = active({ loan: position, cash: 40_000n });
    const result = decidePolicy(state);
    if (result.action.type !== "top-up") assert.fail();
    assert.ok(result.action.amount <= state.cash - state.cashBuffer);
    const remaining = position.principal - result.action.amount;
    const accrued = loanDebt(position, NOW, DAY) - position.principal;
    const after = remaining + accrued + interest(remaining, position.rateBps, 8n);
    const beforeOneMore = remaining + 1n + accrued + interest(remaining + 1n, position.rateBps, 8n);
    const limit = 3_500n * state.price.value8 * position.collateral;
    assert.ok(after * state.cashScale * 10_000n < limit);
    assert.ok(beforeOneMore * state.cashScale * 10_000n >= limit);
  });
}

test("refinance secures new loan before repayment, with free bills and overlapping mandate capacity", () => {
  const state = active({ loan: loan({ assessment: assessment({ avoid: true }) }), freeBills: 3n, reserveBills: 1n });
  const result = decidePolicy(state);
  if (result.action.type !== "refinance") assert.fail();
  assert.equal(result.action.repayAmount, 90_180n);
  assert.equal(result.action.quote.principal, 80_180n);
  assert.ok(result.action.quote.collateral <= state.freeBills);
  assert.ok(state.freeBills - result.action.quote.collateral + state.loan!.collateral >= state.reserveBills);
  assert.equal(state.cash + result.action.quote.principal - result.action.repayAmount, state.cashBuffer);
  state.mandate.principalCap = 170_179n;
  assert.equal(decidePolicy(state).verdicts[0].reason, "principal-cap");
  state.mandate.principalCap = 170_180n;
  state.mandate.approvalAbove = 80_179n;
  const approval = decidePolicy(state);
  if (approval.action.type !== "request-approval") assert.fail();
  assert.equal(approval.action.proposed, "refinance");
  assert.equal(approval.action.loanId, 1n);
  state.freeBills = 0n;
  assert.equal(decidePolicy(state).verdicts[0].reason, "insufficient-collateral");
});

test("refinance can use the spare bill when repayment restores the reserve", () => {
  const state = active({
    loan: loan({ collateral: 1n, pendingThreshold: { thresholdBps: 8_000n, effectiveAt: NOW + DAY } }),
    cash: 10_000n,
    freeBills: 1n,
    reserveBills: 1n,
  });
  for (const decide of [decidePolicy, decideBot]) {
    const result = decide(state);
    assert.equal(result.action.type, "refinance");
    if (result.action.type !== "refinance") assert.fail();
    assert.equal(result.action.repayAmount, 90_180n);
    assert.equal(result.action.quote.principal, 90_180n);
    assert.equal(result.action.quote.collateral, 1n);
    assert.equal(state.cash + result.action.quote.principal - result.action.repayAmount, state.cashBuffer);
    assert.equal(state.freeBills - result.action.quote.collateral + state.loan!.collateral, state.reserveBills);
    assert.equal(decide({ ...state, reserveBills: 0n }).action.type, "refinance");
  }
});

test("refinance needs free collateral before repayment and restores the full requested reserve afterward", () => {
  const state = active({
    loan: loan({ collateral: 1n, pendingThreshold: { thresholdBps: 8_000n, effectiveAt: NOW + DAY } }),
    cash: 10_000n,
    freeBills: 2n,
    reserveBills: 2n,
  });
  for (const decide of [decidePolicy, decideBot]) {
    const result = decide(state);
    assert.equal(result.action.type, "refinance");
    if (result.action.type !== "refinance") assert.fail();
    assert.equal(result.action.quote.collateral, 1n);
    assert.equal(state.freeBills - result.action.quote.collateral + state.loan!.collateral, state.reserveBills);
    assert.equal(decide({ ...state, freeBills: 1n }).verdicts[0].reason, "insufficient-collateral");
    assert.equal(decide({ ...state, freeBills: 0n, reserveBills: 0n }).verdicts[0].reason, "insufficient-collateral");
  }
});

test("refinancing includes old debt in the new repayment budget", () => {
  const state = active({
    loan: loan({ assessment: assessment({ avoid: true }) }),
    nextInflow: { at: NOW + DAY, amount: 50_000n },
  });
  assert.equal(decidePolicy(state).verdicts[0].reason, "inflow-insufficient");
});

test("an active loan cannot wait when its expected inflow cannot fund repayment", () => {
  const result = decidePolicy(active({ nextInflow: { at: NOW + DAY, amount: 1n } }));
  assert.equal(result.action.type, "refuse");
});

test("maturity at the next inflow requires refinance strictly before term expiry", () => {
  const state = active({ nextInflow: { at: NOW + 8n * DAY, amount: 200_000n } });
  assert.equal(decidePolicy(state).action.type, "refinance");
  state.now = NOW + 8n * DAY;
  state.price.updatedAt = state.now;
  state.cash = 1_000_000n;
  assert.equal(decidePolicy(state).action.type, "repay");
  state.cash = 0n;
  assert.equal(decidePolicy(state).reason, "loan-matured");
});

test("a still-open funded loan repays at and after maturity before another caller can liquidate", () => {
  for (const delay of [8n * DAY, 9n * DAY]) {
    const state = active({ now: NOW + delay, cash: 200_000n, nextInflow: null });
    for (const decide of [decidePolicy, decideBot]) {
      assert.deepEqual(decide(state).action, { type: "repay", loanId: 1n, amount: 90_900n });
    }
  }
});

test("a top-up cannot consume cash needed for eventual loan repayment", () => {
  const state = active({
    cash: 40_000n,
    nextInflow: { at: NOW + DAY, amount: 1n },
    loan: loan({ pendingThreshold: { thresholdBps: 4_000n, effectiveAt: NOW + DAY } }),
  });
  assert.equal(decidePolicy(state).action.type, "refuse");
});

test("invalid active-loan snapshots fail closed before calculating debt", () => {
  for (const patch of [
    { accruedDay: 3n },
    { openedAt: NOW + 1n },
    { termDays: 0n },
    { principal: -1n },
    { collateral: 0n },
    { rateBps: 5_001n },
    { principal: 90_001n },
    { liquidationThresholdBps: 0n },
  ]) {
    const state = active({ loan: loan(patch) });
    for (const decide of [decidePolicy, decideBot]) assert.equal(decide(state).reason, "invalid-input");
  }
});

test("self-lending and a guardian equal to borrower cannot pass verification", () => {
  const state = { ...input(), borrower: LENDER };
  for (const decide of [decidePolicy, decideBot]) assert.equal(decide(state).action.type, "refuse");
  state.borrower = GUARDIAN;
  for (const decide of [decidePolicy, decideBot]) assert.equal(decide(state).action.type, "refuse");
});

test("an invalid ENS name cannot turn an address snapshot into a verified offer", () => {
  for (const name of ["", "eth", "lender.com", "bad..eth", "https://lender.eth"]) {
    const state = input();
    state.offers[0].name = name;
    for (const decide of [decidePolicy, decideBot]) assert.equal(decide(state).action.type, "refuse");
  }
});

test("stale inflows cannot hide future unpaid obligations", () => {
  const state = input({
    cash: 0n,
    cashBuffer: 0n,
    payables: [{ id: "next", amount: 100n, dueAt: NOW + 1n }],
    nextInflow: { at: NOW - 1n, amount: 200n },
  });
  for (const decide of [decidePolicy, decideBot]) assert.equal(decide(state).reason, "no-future-inflow");
});

test("unreadable active assessment triggers risk handling rather than a healthy wait", () => {
  for (const bad of [
    { status: "refused", reason: "No assessment" },
    { status: "parse-error", reason: "Bad JSON" },
    assessment({ confidenceBps: 1 }),
  ] as Assessment[]) {
    assert.equal(decidePolicy(active({ loan: loan({ assessment: bad }) })).action.type, "refinance");
  }
});

test("active loan uses its snapshotted threshold rather than freshly published lender terms", () => {
  const state = active({ loan: loan({ liquidationThresholdBps: 4_000n }), cash: 40_000n });
  assert.equal(decidePolicy(state).action.type, "top-up");
});

test("all hard verification failures apply equally to the baseline", () => {
  for (const [reason, change] of rejectionCases.slice(0, 15)) {
    const state = input();
    change(state);
    assert.equal(decideBot(state).verdicts[0].reason, reason);
  }
});

test("amounts beyond Number.MAX_SAFE_INTEGER retain exact sizing and interest", () => {
  const amount = 9_007_199_254_740_993n;
  const state = input({
    cash: 0n,
    cashBuffer: 0n,
    freeBills: amount,
    payables: [{ id: "large", amount, dueAt: NOW }],
    nextInflow: { at: NOW + DAY, amount: amount * 2n },
  });
  state.mandate.principalCap = amount;
  state.mandate.approvalAbove = amount;
  state.offers[0].records!.maxPrincipal = amount;
  state.offers[0].chain!.availableCash = amount;
  const result = decidePolicy(state);
  if (result.action.type !== "borrow") assert.fail();
  assert.equal(result.action.quote.principal, amount);
  assert.equal(result.action.quote.interest, (amount * 360n * 2n) / 3_600_000n);
});
