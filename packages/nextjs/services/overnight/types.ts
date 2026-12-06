import type { Address } from "viem";

// Cash amounts are token units, prices are USD8, bills are indivisible, and times are chain seconds.
export type ThresholdChange = { thresholdBps: bigint; effectiveAt: bigint };

export type Assessment =
  | {
      status: "assessed";
      confidenceBps: number;
      avoid: boolean;
      instructionAttempt: boolean;
      reason: string;
      rateBps: bigint | null;
      marginCalls: readonly (ThresholdChange & { quote: string })[];
    }
  | { status: "refused" | "parse-error"; reason: string };

export type OfferRecords = {
  market: Address;
  lender: Address;
  rateBps: bigint;
  haircutBps: bigint;
  liquidationThresholdBps: bigint;
  callFloorBps: bigint;
  maxPrincipal: bigint;
  maxTermDays: bigint;
};

export type LenderOffer = {
  name: string;
  resolvedLender: Address | null;
  records: OfferRecords | null;
  chain: {
    market: Address;
    lender: Address;
    published: boolean;
    haircutBps: bigint;
    liquidationThresholdBps: bigint;
    availableCash: bigint;
  } | null;
  assessment: Assessment;
  consent?: { status: "valid" | "missing" | "invalid"; reason?: string };
};

export type OpenLoan = {
  id: bigint;
  lender: Address;
  collateral: bigint;
  principal: bigint;
  rateBps: bigint;
  openedAt: bigint;
  termDays: bigint;
  accrued: bigint;
  accruedDay: bigint;
  liquidationThresholdBps: bigint;
  floorBps: bigint;
  pendingThreshold: ThresholdChange | null;
  assessment: Assessment;
};

export type PolicyInput = {
  now: bigint;
  market: Address;
  borrower: Address;
  secondsPerDay: bigint;
  cashScale: bigint;
  price: { value8: bigint; updatedAt: bigint; maxAge: bigint };
  cash: bigint;
  payables: readonly { id: string; amount: bigint; dueAt: bigint }[];
  cashBuffer: bigint;
  nextInflow: { at: bigint; amount: bigint } | null;
  freeBills: bigint;
  reserveBills: bigint;
  safetyMarginBps: bigint;
  outstandingPrincipal: bigint;
  mandate: {
    guardian: Address | null;
    allowedLenders: readonly Address[];
    principalCap: bigint;
    maxRateBps: bigint;
    approvalAbove: bigint;
  };
  offers: readonly LenderOffer[];
  loan: OpenLoan | null;
};

export type RejectionReason =
  | "name-unresolved"
  | "records-missing"
  | "records-malformed"
  | "chain-unavailable"
  | "terms-unpublished"
  | "market-mismatch"
  | "lender-mismatch"
  | "haircut-mismatch"
  | "threshold-mismatch"
  | "consent-missing"
  | "consent-invalid"
  | "guardian-missing"
  | "lender-not-allowed"
  | "principal-cap"
  | "rate-cap"
  | "lender-capacity"
  | "lender-term"
  | "assessment-refused"
  | "assessment-parse-error"
  | "assessment-low-confidence"
  | "assessment-risk"
  | "announced-rate-increase"
  | "unsafe-threshold"
  | "insufficient-collateral"
  | "inflow-insufficient";

export type Quote = {
  name: string;
  lender: Address;
  principal: bigint;
  termDays: bigint;
  collateral: bigint;
  rateBps: bigint;
  haircutBps: bigint;
  liquidationThresholdBps: bigint;
  floorBps: bigint;
  interest: bigint;
  lowestThresholdBps: bigint;
  requiresApproval: boolean;
};

export type LenderVerdict = {
  name: string;
  reason: RejectionReason | "eligible" | "not-needed";
  quote: Quote | null;
};

export type Action =
  | { type: "wait" }
  | { type: "refuse" }
  | { type: "borrow"; quote: Quote }
  | { type: "repay"; loanId: bigint; amount: bigint }
  | { type: "top-up"; loanId: bigint; amount: bigint }
  | { type: "refinance"; loanId: bigint; repayAmount: bigint; quote: Quote }
  | { type: "request-approval"; proposed: "borrow" | "refinance"; quote: Quote; loanId: bigint | null };

export type Decision = {
  inputs: PolicyInput;
  verdicts: LenderVerdict[];
  action: Action;
  reason: string;
  transactionIds: string[];
};
