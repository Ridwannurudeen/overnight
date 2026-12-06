import type {
  Assessment,
  Decision,
  LenderOffer,
  LenderVerdict,
  OpenLoan,
  PolicyInput,
  Quote,
  RejectionReason,
  ThresholdChange,
} from "./types";
import { normalize } from "viem/ens";

const BPS = 10_000n;
const YEAR_BPS = 3_600_000n;

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const ceilDiv = (a: bigint, b: bigint) => (a === 0n ? 0n : (a - 1n) / b + 1n);
const addressValid = (value: string) => /^0x[0-9a-fA-F]{40}$/.test(value) && BigInt(value) !== 0n;
const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const validBps = (value: bigint) => value >= 0n && value <= BPS;

export function interest(principal: bigint, rateBps: bigint, days: bigint): bigint {
  return (principal * rateBps * days) / YEAR_BPS;
}

export function loanDebt(loan: OpenLoan, now: bigint, secondsPerDay: bigint): bigint {
  const day = min(max(0n, (now - loan.openedAt) / secondsPerDay), loan.termDays);
  return loan.principal + loan.accrued + interest(loan.principal, loan.rateBps, day - loan.accruedDay);
}

export function fundingNeed(input: PolicyInput): { principal: bigint; termDays: bigint; protectedCash: bigint } {
  const horizon = input.nextInflow && input.nextInflow.at > input.now ? input.nextInflow.at : undefined;
  const due = input.payables
    .filter(bill => horizon === undefined || bill.dueAt <= horizon)
    .reduce((sum, bill) => sum + bill.amount, 0n);
  return {
    principal: max(0n, due + input.cashBuffer - input.cash),
    // Inflow at exact maturity loses the race to term liquidation. Leave a whole-day boundary after it.
    termDays: horizon === undefined || horizon <= input.now ? 0n : (horizon - input.now) / input.secondsPerDay + 1n,
    protectedCash: due + input.cashBuffer,
  };
}

function inputProblem(input: PolicyInput): string | null {
  if (
    input.now < 0n ||
    !addressValid(input.market) ||
    !addressValid(input.borrower) ||
    input.secondsPerDay <= 0n ||
    ![1n, 10n, 100n, 1_000n, 10_000n, 100_000n, 1_000_000n, 10_000_000n, 100_000_000n].includes(input.cashScale) ||
    input.cash < 0n ||
    input.cashBuffer < 0n ||
    input.freeBills < 0n ||
    input.reserveBills < 0n ||
    input.outstandingPrincipal < 0n ||
    !validBps(input.safetyMarginBps) ||
    input.safetyMarginBps === 0n ||
    input.mandate.principalCap < 0n ||
    input.mandate.approvalAbove < 0n ||
    input.mandate.maxRateBps < 0n ||
    input.mandate.maxRateBps > 5_000n ||
    input.payables.some(bill => bill.amount < 0n || bill.dueAt < 0n) ||
    (input.nextInflow !== null && (input.nextInflow.amount < 0n || input.nextInflow.at < 0n))
  )
    return "invalid-input";
  const loan = input.loan;
  if (
    loan &&
    (loan.id <= 0n ||
      !addressValid(loan.lender) ||
      sameAddress(loan.lender, input.borrower) ||
      loan.collateral <= 0n ||
      loan.principal < 0n ||
      loan.principal > input.outstandingPrincipal ||
      loan.rateBps < 0n ||
      loan.rateBps > 5_000n ||
      loan.openedAt < 0n ||
      loan.openedAt > input.now ||
      loan.termDays <= 0n ||
      loan.accrued < 0n ||
      loan.accruedDay < 0n ||
      loan.accruedDay > min((input.now - loan.openedAt) / input.secondsPerDay, loan.termDays) ||
      !validBps(loan.liquidationThresholdBps) ||
      loan.liquidationThresholdBps === 0n ||
      (loan.pendingThreshold !== null &&
        (loan.pendingThreshold.thresholdBps <= 0n ||
          loan.pendingThreshold.thresholdBps >= loan.liquidationThresholdBps ||
          loan.pendingThreshold.effectiveAt < loan.openedAt)))
  )
    return "invalid-input";
  return null;
}

function priceUsable(input: PolicyInput): boolean {
  return (
    input.price.value8 > 0n &&
    input.price.updatedAt >= 0n &&
    input.price.updatedAt <= input.now &&
    input.price.maxAge >= 0n &&
    input.now - input.price.updatedAt <= input.price.maxAge
  );
}

function assessmentProblem(assessment: Assessment): RejectionReason | null {
  if (assessment.status === "refused") return "assessment-refused";
  if (assessment.status !== "assessed") return "assessment-parse-error";
  if (
    !Number.isInteger(assessment.confidenceBps) ||
    assessment.confidenceBps < 0 ||
    assessment.confidenceBps > 10_000 ||
    typeof assessment.avoid !== "boolean" ||
    typeof assessment.instructionAttempt !== "boolean" ||
    (assessment.rateBps !== null && !validBps(assessment.rateBps)) ||
    assessment.marginCalls.some(
      call =>
        !validBps(call.thresholdBps) ||
        call.thresholdBps === 0n ||
        call.effectiveAt < 0n ||
        typeof call.quote !== "string" ||
        !call.quote.trim(),
    )
  )
    return "assessment-parse-error";
  if (assessment.confidenceBps < 8_000) return "assessment-low-confidence";
  return assessment.avoid || assessment.instructionAttempt ? "assessment-risk" : null;
}

function lowestThreshold(current: bigint, changes: readonly ThresholdChange[], end: bigint): bigint {
  return changes
    .filter(change => change.effectiveAt <= end)
    .reduce((value, change) => min(value, change.thresholdBps), current);
}

export function recordProblem(offer: LenderOffer): RejectionReason | null {
  const { records, resolvedLender } = offer;
  try {
    const name = normalize(offer.name);
    if (!name.endsWith(".eth") || name.split(".").length < 2) return "name-unresolved";
  } catch {
    return "name-unresolved";
  }
  if (!resolvedLender || !addressValid(resolvedLender)) return "name-unresolved";
  if (!records) return "records-missing";
  if (
    !addressValid(records.market) ||
    !addressValid(records.lender) ||
    records.rateBps < 0n ||
    records.rateBps > 5_000n ||
    !validBps(records.haircutBps) ||
    records.haircutBps === BPS ||
    !validBps(records.liquidationThresholdBps) ||
    !validBps(records.callFloorBps) ||
    records.callFloorBps === 0n ||
    records.callFloorBps > records.liquidationThresholdBps ||
    records.liquidationThresholdBps <= BPS - records.haircutBps ||
    records.maxPrincipal <= 0n ||
    records.maxTermDays <= 0n
  )
    return "records-malformed";
  return null;
}

export function verificationProblem(
  input: Pick<PolicyInput, "market" | "borrower" | "mandate">,
  offer: LenderOffer,
): RejectionReason | null {
  const problem = recordProblem(offer);
  if (problem) return problem;
  const records = offer.records!,
    resolvedLender = offer.resolvedLender!,
    chain = offer.chain;
  if (!chain) return "chain-unavailable";
  if (!chain.published) return "terms-unpublished";
  if (!sameAddress(records.market, input.market) || !sameAddress(chain.market, input.market)) return "market-mismatch";
  if (!sameAddress(records.lender, resolvedLender) || !sameAddress(chain.lender, resolvedLender))
    return "lender-mismatch";
  if (records.haircutBps !== chain.haircutBps) return "haircut-mismatch";
  if (records.liquidationThresholdBps !== chain.liquidationThresholdBps) return "threshold-mismatch";
  if (offer.consent?.status === "missing") return "consent-missing";
  if (offer.consent?.status === "invalid") return "consent-invalid";
  if (
    !input.mandate.guardian ||
    !addressValid(input.mandate.guardian) ||
    sameAddress(input.mandate.guardian, input.borrower)
  )
    return "guardian-missing";
  if (
    sameAddress(resolvedLender, input.borrower) ||
    !input.mandate.allowedLenders.some(lender => sameAddress(lender, resolvedLender))
  )
    return "lender-not-allowed";
  return null;
}

export type ExplainCollateral = (name: string, threshold: bigint, bills: bigint, reserve: bigint) => void;

type Strategy = "agent" | "bot" | "floor";

function quoteOffers(
  input: PolicyInput,
  principal: bigint,
  termDays: bigint,
  strategy: Strategy,
  explain?: ExplainCollateral,
): { verdicts: LenderVerdict[]; choice: Quote | null } {
  const verdicts = input.offers.map((offer): LenderVerdict => {
    const rejected = (reason: RejectionReason): LenderVerdict => ({ name: offer.name, reason, quote: null });
    const verification = verificationProblem(input, offer);
    if (verification) return rejected(verification);
    const records = offer.records!;
    const chain = offer.chain!;
    if (input.outstandingPrincipal + principal > input.mandate.principalCap) return rejected("principal-cap");
    if (records.rateBps > input.mandate.maxRateBps) return rejected("rate-cap");
    if (principal > records.maxPrincipal || principal > chain.availableCash) return rejected("lender-capacity");
    if (termDays > records.maxTermDays) return rejected("lender-term");
    let threshold =
      strategy === "floor" ? min(records.callFloorBps, chain.liquidationThresholdBps) : chain.liquidationThresholdBps;
    const problem = strategy === "agent" ? assessmentProblem(offer.assessment) : null;
    if (problem) return rejected(problem);
    if (strategy === "agent" && offer.assessment.status === "assessed") {
      if (offer.assessment.rateBps !== null && offer.assessment.rateBps > records.rateBps) {
        return rejected("announced-rate-increase");
      }
      threshold = lowestThreshold(threshold, offer.assessment.marginCalls, input.now + termDays * input.secondsPerDay);
    }
    const safeBps = threshold - input.safetyMarginBps;
    if (safeBps <= 0n) return rejected("unsafe-threshold");
    const cost = interest(principal, records.rateBps, termDays);
    // Strictly below the margin-adjusted threshold; floor of the exact ratio is insufficient at equality.
    const forSafety = ((principal + cost) * input.cashScale * BPS) / (input.price.value8 * safeBps) + 1n;
    const forHaircut = ceilDiv(principal * input.cashScale * BPS, input.price.value8 * (BPS - chain.haircutBps));
    const collateral = max(forSafety, forHaircut);
    if (
      collateral > input.freeBills ||
      input.freeBills - collateral + (input.loan?.collateral ?? 0n) < max(1n, input.reserveBills)
    ) {
      explain?.(offer.name, threshold, collateral, max(1n, input.reserveBills));
      return rejected("insufficient-collateral");
    }
    const oldDebt = input.loan ? loanDebt(input.loan, input.now, input.secondsPerDay) : 0n;
    if (!input.nextInflow || input.cash - fundingNeed(input).protectedCash + input.nextInflow.amount - oldDebt < cost) {
      return rejected("inflow-insufficient");
    }
    return {
      name: offer.name,
      reason: "eligible",
      quote: {
        name: offer.name,
        lender: records.lender,
        principal,
        termDays,
        collateral,
        rateBps: records.rateBps,
        haircutBps: chain.haircutBps,
        liquidationThresholdBps: chain.liquidationThresholdBps,
        floorBps: min(chain.liquidationThresholdBps, records.callFloorBps),
        interest: cost,
        lowestThresholdBps: threshold,
        requiresApproval: principal > input.mandate.approvalAbove,
      },
    };
  });
  const quotes = verdicts.flatMap(verdict => (verdict.quote ? [verdict.quote] : []));
  quotes.sort((a, b) =>
    a.interest < b.interest
      ? -1
      : a.interest > b.interest
        ? 1
        : a.name < b.name
          ? -1
          : a.name > b.name
            ? 1
            : a.lender.toLowerCase() < b.lender.toLowerCase()
              ? -1
              : a.lender.toLowerCase() > b.lender.toLowerCase()
                ? 1
                : 0,
  );
  return { verdicts, choice: quotes[0] ?? null };
}

export function decidePolicy(input: PolicyInput, explain?: ExplainCollateral, strategy: Strategy = "agent"): Decision {
  const decision: Decision = {
    inputs: input,
    verdicts: input.offers.map(offer => ({
      name: offer.name,
      reason: verificationProblem(input, offer) ?? "not-needed",
      quote: null,
    })),
    action: { type: "refuse" },
    reason: "",
    transactionIds: [],
  };
  const invalid = inputProblem(input);
  if (invalid) return { ...decision, reason: invalid };
  const need = fundingNeed(input);
  const loan = input.loan;
  let refinanceDebt = 0n;
  if (loan) {
    const end = loan.openedAt + loan.termDays * input.secondsPerDay;
    const debt = loanDebt(loan, input.now, input.secondsPerDay);
    if (input.cash - need.protectedCash >= debt) {
      return { ...decision, action: { type: "repay", loanId: loan.id, amount: debt }, reason: "early-repayment" };
    }
    if (input.now >= end) return { ...decision, reason: "loan-matured" };
    const problem = strategy === "agent" ? assessmentProblem(loan.assessment) : null;
    const changes = loan.pendingThreshold ? [loan.pendingThreshold] : [];
    if (strategy === "agent" && loan.assessment.status === "assessed" && !problem)
      changes.push(...loan.assessment.marginCalls);
    const current =
      strategy === "floor" ? min(loan.floorBps, loan.liquidationThresholdBps) : loan.liquidationThresholdBps;
    const threshold = lowestThreshold(current, changes, end);
    const safeBps = threshold - input.safetyMarginBps;
    const projected = loanDebt(loan, end, input.secondsPerDay);
    const unsafe =
      !priceUsable(input) ||
      safeBps <= 0n ||
      projected * input.cashScale * BPS >= safeBps * input.price.value8 * loan.collateral;
    const inflowTooLate = !input.nextInflow || input.nextInflow.at >= end;
    const canRepay =
      input.nextInflow !== null &&
      input.nextInflow.at > input.now &&
      input.cash - need.protectedCash + input.nextInflow.amount >= projected;
    if (!problem && !unsafe && !inflowTooLate && canRepay && need.principal === 0n) {
      return { ...decision, action: { type: "wait" }, reason: "loan-safe" };
    }
    if (!problem && unsafe && !inflowTooLate && need.principal === 0n && priceUsable(input) && safeBps > 0n) {
      const day = min((input.now - loan.openedAt) / input.secondsPerDay, loan.termDays);
      const remainingDays = loan.termDays - day;
      const accrued = debt - loan.principal;
      // Largest remaining principal whose exact end-of-term debt stays strictly below the safety line.
      let low = 0n;
      let high = loan.principal;
      while (low < high) {
        const middle = (low + high + 1n) / 2n;
        const after = middle + accrued + interest(middle, loan.rateBps, remainingDays);
        if (after * input.cashScale * BPS < safeBps * input.price.value8 * loan.collateral) low = middle;
        else high = middle - 1n;
      }
      const amount = loan.principal - low;
      const after = low + accrued + interest(low, loan.rateBps, remainingDays);
      if (
        amount > 0n &&
        input.cash - need.protectedCash >= amount &&
        input.nextInflow !== null &&
        input.nextInflow.at > input.now &&
        input.cash - need.protectedCash - amount + input.nextInflow.amount >= after &&
        after * input.cashScale * BPS < safeBps * input.price.value8 * loan.collateral
      ) {
        return { ...decision, action: { type: "top-up", loanId: loan.id, amount }, reason: "margin-call-top-up" };
      }
    }
    refinanceDebt = debt;
  }
  if (!loan && need.principal === 0n) return { ...decision, action: { type: "wait" }, reason: "cash-covers-bills" };
  if (!priceUsable(input)) return { ...decision, reason: "price-unusable" };
  if (need.termDays === 0n) return { ...decision, reason: "no-future-inflow" };
  // Refinance cash arrives before the old loan is repaid; only currently free bills may secure it.
  const principal = max(0n, refinanceDebt + need.protectedCash - input.cash);
  const ranked = quoteOffers(input, principal, need.termDays, strategy, explain);
  decision.verdicts = ranked.verdicts;
  const quote = ranked.choice;
  if (!quote) return { ...decision, reason: "no-eligible-offer" };
  if (quote.requiresApproval) {
    return {
      ...decision,
      action: { type: "request-approval", proposed: loan ? "refinance" : "borrow", quote, loanId: loan?.id ?? null },
      reason: "guardian-approval-required",
    };
  }
  return {
    ...decision,
    action: loan
      ? { type: "refinance", loanId: loan.id, repayAmount: refinanceDebt, quote }
      : { type: "borrow", quote },
    reason: loan ? "refinance-before-risk" : "lowest-total-interest",
  };
}
