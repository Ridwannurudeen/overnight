import { type ExplainCollateral, decidePolicy } from "./policy";
import type { Assessment, Decision, PolicyInput } from "./types";

// Baseline: the same verification, mandate, cash planning and collateral checks, using the current threshold only.
export function decideBot(input: PolicyInput, explain?: ExplainCollateral): Decision {
  const unread: Assessment = {
    status: "assessed",
    confidenceBps: 10_000,
    avoid: false,
    reason: "Baseline does not read announcements.",
    rateBps: null,
    marginCalls: [],
  };
  // Keep normal repayment and responses to on-chain calls. Only the announcement assessment is hidden.
  const observed: PolicyInput = {
    ...input,
    offers: input.offers.map(offer => ({ ...offer, assessment: unread })),
    loan: input.loan ? { ...input.loan, assessment: unread } : null,
  };
  const result = decidePolicy(observed, explain);
  return { ...result, inputs: input };
}

export function decideFloorRule(input: PolicyInput, explain?: ExplainCollateral): Decision {
  const atFloor = (floor?: bigint): Assessment => ({
    status: "assessed",
    confidenceBps: 10_000,
    avoid: false,
    reason: "Assumes each desk calls to its published floor.",
    rateBps: null,
    marginCalls: floor ? [{ thresholdBps: floor, effectiveAt: input.now }] : [],
  });
  const observed = {
    ...input,
    offers: input.offers.map(o => ({ ...o, assessment: atFloor(o.records?.callFloorBps) })),
    loan: input.loan ? { ...input.loan, assessment: atFloor(input.loan.floorBps) } : null,
  };
  return { ...decidePolicy(observed, explain), inputs: input };
}
