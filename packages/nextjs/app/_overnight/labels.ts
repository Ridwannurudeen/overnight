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

export type Tone = "success" | "info" | "warning" | "danger" | "neutral" | "accent";
type Entry = { short: string; detail: string; tone: Tone };
const codes: Record<string, Entry> = {
  eligible: {
    short: "Eligible",
    detail: "Passed the ENS checks, the notice review and every mandate rule.",
    tone: "info",
  },
  "not-needed": {
    short: "No loan needed",
    detail: "Cash already covers the bills, so no lender is priced.",
    tone: "neutral",
  },
  "name-unresolved": {
    short: "ENS name not found",
    detail: "The ENS name did not resolve to a lender.",
    tone: "danger",
  },
  "records-missing": {
    short: "ENS terms missing",
    detail: "Required lending terms are absent from ENS.",
    tone: "danger",
  },
  "records-malformed": {
    short: "Invalid ENS terms",
    detail: "One or more ENS term records failed validation.",
    tone: "danger",
  },
  "chain-unavailable": {
    short: "Chain terms unavailable",
    detail: "The lender's terms could not be read from Hedera.",
    tone: "warning",
  },
  "terms-unpublished": {
    short: "Terms not on-chain",
    detail: "The lender has not published terms on the contract.",
    tone: "danger",
  },
  "market-mismatch": {
    short: "Market mismatch",
    detail: "ENS names a different lending market than the one in use.",
    tone: "danger",
  },
  "lender-mismatch": {
    short: "Lender address mismatch",
    detail: "The ENS lender address disagrees with the contract.",
    tone: "danger",
  },
  "haircut-mismatch": {
    short: "Haircut mismatch",
    detail: "The ENS haircut disagrees with the Hedera contract.",
    tone: "danger",
  },
  "threshold-mismatch": {
    short: "Threshold mismatch",
    detail: "The ENS liquidation threshold disagrees with the contract.",
    tone: "danger",
  },
  "guardian-missing": {
    short: "No guardian set",
    detail: "The mandate needs a guardian before any borrowing.",
    tone: "danger",
  },
  "lender-not-allowed": {
    short: "Outside mandate",
    detail: "This lender is not on the guardian's approved list.",
    tone: "danger",
  },
  "principal-cap": {
    short: "Above loan cap",
    detail: "The loan needed exceeds the treasury's principal cap.",
    tone: "warning",
  },
  "rate-cap": {
    short: "Rate above cap",
    detail: "The lender's annual rate exceeds the mandate's maximum.",
    tone: "warning",
  },
  "lender-capacity": {
    short: "Not enough lender cash",
    detail: "The lender lacks the cash or loan limit needed.",
    tone: "warning",
  },
  "lender-term": {
    short: "Term too long",
    detail: "The repayment window needed exceeds the lender's maximum term.",
    tone: "warning",
  },
  "assessment-refused": {
    short: "Model refused the notice",
    detail: "No usable reading, so code refuses this lender.",
    tone: "danger",
  },
  "assessment-parse-error": {
    short: "Unreadable notice",
    detail: "The reading failed its checks, so code refuses this lender.",
    tone: "danger",
  },
  "assessment-low-confidence": {
    short: "Notice too uncertain",
    detail: "Confidence fell below 80%, so code refuses this lender.",
    tone: "warning",
  },
  "assessment-risk": {
    short: "Notice flagged as a risk",
    detail: "The reading set the avoid flag, so code refuses this lender.",
    tone: "danger",
  },
  "announced-rate-increase": {
    short: "Rate rise announced",
    detail: "The notice announces a higher rate than the ENS terms.",
    tone: "warning",
  },
  "unsafe-threshold": {
    short: "Unsafe threshold",
    detail: "The announced threshold leaves no safety margin.",
    tone: "danger",
  },
  "insufficient-collateral": {
    short: "Not enough T-bills",
    detail: "Free T-bills cannot cover the collateral this lender needs.",
    tone: "warning",
  },
  "inflow-insufficient": {
    short: "Inflow misses interest",
    detail: "The expected inflow cannot cover the interest.",
    tone: "warning",
  },
  "discovery-rejected": { short: "ENS check failed", detail: "The ENS record could not be verified.", tone: "danger" },
  wait: { short: "Wait", detail: "No borrowing or repayment is needed now.", tone: "neutral" },
  borrow: { short: "Borrow", detail: "Open a loan against T-bills to cover the bills.", tone: "accent" },
  repay: { short: "Repay", detail: "Pay off the open loan and release the T-bills.", tone: "success" },
  refinance: { short: "Refinance", detail: "Repay the current lender and move the loan.", tone: "accent" },
  "top-up": { short: "Top up", detail: "Add cash so the open loan stays above its threshold.", tone: "warning" },
  refuse: { short: "Refuse", detail: "Safety checks cannot pass, so nothing is executed.", tone: "danger" },
  "request-approval": {
    short: "Guardian approval needed",
    detail: "The loan is above the autonomous limit.",
    tone: "warning",
  },
  "pending-approval": {
    short: "Awaiting approval",
    detail: "Waiting for the guardian before borrowing.",
    tone: "warning",
  },
  "no-action": { short: "No action", detail: "The check finished with no transaction needed.", tone: "neutral" },
  completed: { short: "Completed", detail: "The action was confirmed on Hedera testnet.", tone: "success" },
  cancelled: { short: "Cancelled", detail: "The operation was cancelled before settlement.", tone: "neutral" },
  success: { short: "Confirmed", detail: "The transaction reached consensus.", tone: "success" },
  confirmed: { short: "Confirmed", detail: "The transaction reached consensus.", tone: "success" },
  reverted: { short: "Reverted", detail: "The contract reverted the transaction.", tone: "danger" },
  pending: { short: "Pending", detail: "Submitted and awaiting confirmation.", tone: "warning" },
  "cash-covers-bills": {
    short: "Cash covers the bills",
    detail: "Cash already meets the bills and the reserve buffer.",
    tone: "neutral",
  },
  "lowest-total-interest": {
    short: "Lowest total interest",
    detail: "The cheapest lender left after every check.",
    tone: "info",
  },
  "no-eligible-offer": { short: "No eligible lender", detail: "Every lender failed a check.", tone: "danger" },
  "loan-safe": { short: "Open loan is safe", detail: "The open loan is within its limits.", tone: "success" },
  "guardian-approval-required": {
    short: "Guardian approval required",
    detail: "The principal is above the autonomous limit.",
    tone: "warning",
  },
  "early-repayment": { short: "Early repayment", detail: "Available cash repays the loan early.", tone: "success" },
  "operation-cancelled": {
    short: "Operation cancelled",
    detail: "An in-flight operation was cancelled.",
    tone: "neutral",
  },
  "pay-payroll": { short: "Paid payroll", detail: "Payroll was paid from treasury cash.", tone: "success" },
  "operator-inflow": {
    short: "Cash inflow recorded",
    detail: "The treasury received its scheduled inflow.",
    tone: "info",
  },
  "schedule-margin": {
    short: "Margin call attempt",
    detail: "The lender tried to schedule a margin call.",
    tone: "warning",
  },
  MarketExecutionFailed: {
    short: "Contract call failed",
    detail: "The Hedera contract did not execute the call.",
    tone: "danger",
  },
  "revalidation-changed": {
    short: "State changed before submit",
    detail: "Chain state moved before submission, so it stopped.",
    tone: "neutral",
  },
  "close incomplete trap": {
    short: "Closed an unfinished run",
    detail: "Housekeeping for a run that did not finish.",
    tone: "neutral",
  },
  "missed-original-schedule": {
    short: "Missed its original window",
    detail: "The run's schedule passed before it finished.",
    tone: "neutral",
  },
  "abandon expired unopened slice": {
    short: "Skipped an expired cycle",
    detail: "The cycle expired before any loan opened.",
    tone: "neutral",
  },
  "no-future-inflow": {
    short: "No future inflow",
    detail: "No upcoming inflow could fund a repayment.",
    tone: "warning",
  },
  "loan-matured": { short: "Loan reached maturity", detail: "The open loan reached its term limit.", tone: "warning" },
  "margin-call-top-up": {
    short: "Top up for a margin call",
    detail: "Cash was added ahead of a threshold change.",
    tone: "warning",
  },
  "price-unusable": { short: "T-bill price stale", detail: "The price feed is missing or too old.", tone: "danger" },
  "refinance-before-risk": {
    short: "Refinance before the call",
    detail: "The loan moves before the threshold tightens.",
    tone: "info",
  },
  accepted: {
    short: "accepted",
    detail: "The lender's signer accepted the requested floor and rate.",
    tone: "success",
  },
  "floor-too-high": {
    short: "rejected the floor",
    detail: "The lender refused the requested call floor.",
    tone: "warning",
  },
  "rate-too-low": { short: "rejected the rate", detail: "The lender refused the rate cap.", tone: "warning" },
  "terms-unavailable": { short: "terms unavailable", detail: "The lender could not quote terms.", tone: "warning" },
};
export const knownCode = (code: string) => Object.hasOwn(codes, code);
export const describe = (code: string): Entry =>
  knownCode(code)
    ? codes[code]
    : { short: label(code).replace(/^./, c => c.toUpperCase()), detail: "", tone: "neutral" };

/** ENS records checked against the Hedera contract. */
export const ensChecks = new Set([
  "name-unresolved",
  "records-missing",
  "records-malformed",
  "chain-unavailable",
  "terms-unpublished",
  "market-mismatch",
  "lender-mismatch",
  "haircut-mismatch",
  "threshold-mismatch",
]);
/** Treasury mandate rules, applied after the ENS checks and still before pricing. */
export const mandateChecks = new Set(["guardian-missing", "lender-not-allowed"]);
export const verification = new Set([...ensChecks, ...mandateChecks]);
export const mismatchSubject: Record<string, string> = {
  "haircut-mismatch": "haircut",
  "threshold-mismatch": "liquidation threshold",
  "market-mismatch": "market contract",
  "lender-mismatch": "lender address",
};

export const short = (name: string) => name.replace(/\.overnight\.eth$/, "");
export const shortHash = (hash: string) => (hash.length > 14 ? hash.slice(0, 6) + "…" + hash.slice(-4) : hash);
export const actorName = (actor: string) =>
  ({ agent: "Treasury agent", bot: "Fixed-rule bot", lender: "Lender", guardian: "Guardian" })[actor] ?? actor;

export function actionText(action: string) {
  if (action.startsWith("borrow ")) return "Borrow from " + action.slice(7);
  return describe(action).short;
}

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");
const validMs = (ms: number) => Number.isFinite(ms) && Math.abs(ms) <= 8640000000000000;
export function isoTime(seconds: string) {
  const ms = Number(seconds) * 1000;
  return validMs(ms) ? new Date(ms).toISOString() : undefined;
}
export function shortMoment(seconds: string, withSeconds = true) {
  const ms = Number(seconds) * 1000;
  if (!validMs(ms)) return "Time unavailable";
  const d = new Date(ms);
  const time = pad(d.getUTCHours()) + ":" + pad(d.getUTCMinutes()) + (withSeconds ? ":" + pad(d.getUTCSeconds()) : "");
  return months[d.getUTCMonth()] + " " + d.getUTCDate() + ", " + time + " UTC";
}
export const isoSeconds = (iso: string) => String(Date.parse(iso) / 1000);

type LogRecord = {
  sequence: number;
  consensusAt: string;
  actor: string;
  event: string;
  action: string;
  reason: string;
  tx: string[];
  receipts?: [string, string][];
  lenderDecision?: { reason: string };
};

/** A completed borrow: an execution that submitted transactions, none reverted, and the lender accepted. */
export const isBorrow = (r: LogRecord) =>
  r.event === "execution" &&
  r.action.startsWith("borrow ") &&
  r.tx.length > 0 &&
  !r.receipts?.some(([, status]) => status !== "success") &&
  (r.lenderDecision === undefined || r.lenderDecision.reason === "accepted");

export const receiptsOf = (r: Pick<LogRecord, "tx" | "receipts">): [string, string][] =>
  r.receipts ?? r.tx.map(h => [h, "success"]);

const housekeeping = new Set(["close incomplete trap", "abandon expired unopened slice"]);
/** Sequences of retries that stopped before submitting, with the decision that led to each, plus cleanup rows. */
export function quietSequences(records: readonly LogRecord[]) {
  const quiet = new Set<number>();
  const ordered = [...records].sort((a, b) => a.sequence - b.sequence);
  ordered.forEach((r, i) => {
    if (housekeeping.has(r.action)) quiet.add(r.sequence);
    if (r.event === "execution" && r.reason === "revalidation-changed" && r.tx.length === 0) {
      quiet.add(r.sequence);
      const before = ordered
        .slice(0, i)
        .reverse()
        .find(p => p.actor === r.actor);
      if (before?.event === "decision" && before.action === r.action) quiet.add(before.sequence);
    }
  });
  return quiet;
}

/** Splits newest-first records into runs wherever HCS consensus times are more than 30 minutes apart. */
export function groupRuns<T extends LogRecord>(records: readonly T[], gapSeconds = 1800) {
  const runs: T[][] = [];
  for (const r of records) {
    const last = runs.at(-1)?.at(-1);
    if (last && Number(last.consensusAt) - Number(r.consensusAt) <= gapSeconds) runs.at(-1)!.push(r);
    else runs.push([r]);
  }
  return runs;
}

/** Finds a quote exactly, or else ignoring case and differences in spacing. */
function locate(text: string, quote: string) {
  const at = text.indexOf(quote);
  if (at >= 0) return { at, end: at + quote.length };
  const words = quote.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const match = new RegExp(words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"), "i").exec(text);
  return match ? { at: match.index, end: match.index + match[0].length } : null;
}

/** Splits text into plain and marked runs at the first occurrence of each quote. */
export function quoteSegments(text: string, quotes: readonly string[]) {
  const ranges = quotes
    .map(q => (q ? locate(text, q) : null))
    .filter(r => r !== null)
    .sort((a, b) => a.at - b.at);
  const segments: { text: string; mark: boolean }[] = [];
  let cursor = 0;
  for (const r of ranges) {
    const start = Math.max(r.at, cursor);
    if (r.end <= start) continue;
    if (start > cursor) segments.push({ text: text.slice(cursor, start), mark: false });
    segments.push({ text: text.slice(start, r.end), mark: true });
    cursor = r.end;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), mark: false });
  return { segments, found: ranges.length };
}
