export const label = (value: string) => words[value] ?? value.replaceAll("-", " ");
const words: Record<string, string> = {
  eligible: "Eligible",
  "not-needed": "No loan needed",
  "name-unresolved": "Name could not be verified",
  "records-missing": "Required lender records are missing",
  "records-malformed": "Lender terms are invalid",
  "chain-unavailable": "Chain terms are unavailable",
  "terms-unpublished": "Terms have not been published",
  "market-mismatch": "ENS identifies a different market",
  "lender-mismatch": "Lender addresses disagree",
  "haircut-mismatch": "ENS and on-chain haircuts disagree",
  "threshold-mismatch": "ENS and on-chain thresholds disagree",
  "consent-missing": "No signed consent links this name to its Hedera account",
  "consent-invalid": "The signed consent does not verify for this name",
  "guardian-missing": "Guardian is missing",
  "lender-not-allowed": "Outside the guardian mandate",
  "principal-cap": "Above the principal limit",
  "rate-cap": "Above the permitted rate",
  "lender-capacity": "Insufficient lender cash or loan limit",
  "lender-term": "Term exceeds the lender limit",
  "assessment-refused": "Announcement assessment refused",
  "assessment-parse-error": "No usable announcement assessment",
  "assessment-low-confidence": "Announcement is too uncertain",
  "assessment-risk": "Announcement presents a risk",
  "announced-rate-increase": "Lender announced a rate increase",
  "unsafe-threshold": "Threshold leaves no safety margin",
  "insufficient-collateral": "Insufficient collateral",
  "inflow-insufficient": "Expected inflow cannot cover the interest",
  "discovery-rejected": "ENS record could not be verified",
  "request-approval": "Request guardian approval",
  "top-up": "Top up",
  wait: "Wait",
  borrow: "Borrow",
  repay: "Repay",
  refinance: "Refinance",
  refuse: "Refuse",
  "pending-approval": "Awaiting approval",
  "no-action": "No action",
  completed: "Completed",
  cancelled: "Cancelled",
  success: "Confirmed",
  reverted: "Reverted",
  pending: "Pending",
  "cash-covers-bills": "Cash covers the bills",
  "lowest-total-interest": "Lowest total interest among eligible lenders",
  "no-eligible-offer": "No eligible offer",
  "loan-safe": "The open loan is within its limits",
  "guardian-approval-required": "Guardian approval is required",
  "early-repayment": "Available cash covers early repayment",
  "operation-cancelled": "Operation cancelled",
};
export function units(amount: string, places: number) {
  if (!/^-?\d+$/.test(amount)) return "Unavailable";
  const n = BigInt(amount),
    sign = n < 0n ? "−" : "",
    digits = (n < 0n ? -n : n).toString().padStart(places + 1, "0");
  const whole = (places ? digits.slice(0, -places) : digits).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return sign + whole + (places ? "." + digits.slice(-places) : "");
}
export const percent = (bps: string) =>
  units(bps, 2)
    .replace(/\.00$/, "")
    .replace(/(\.\d)0$/, "$1") + "%";
export const money = (amount: string) => units(amount, 2);
export const moment = (seconds: string) => {
  const time = Number(seconds) * 1000;
  return Number.isFinite(time) && Math.abs(time) <= 8640000000000000
    ? new Date(time).toISOString().replace("T", " ").slice(0, 19) + " UTC"
    : "Time unavailable";
};

export function pendingRequest(position: { requestId: string | null; cash: string | null }) {
  return position.requestId ?? (position.cash === null ? "Unavailable" : "None");
}
export function displayedPreview<T>(
  result: { lender: string; text: string; value: T } | null,
  lender: string,
  text: string,
) {
  return result?.lender === lender && result.text === text ? result.value : null;
}
