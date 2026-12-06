import { allErrorsAbi } from "../repo/abi";
import { overnightRepoAbi } from "./abi";
import { type AuditPort, type AuditRecord, evidenceJson } from "./audit";
import { digest, eventIdSchema } from "./audit-wire";
import { decideBot } from "./bot";
import { safeDiscoveryRejection } from "./discovery-reasons";
import { exclusive } from "./journal";
import { MarketExecutionError } from "./ledger";
import type { Execution, MarketPort, PendingRequest } from "./market";
import type { LoadedOffers } from "./offers";
import { type Actor, type CashPlan, DEMO } from "./params";
import { decidePolicy, fundingNeed, interest, loanDebt } from "./policy";
import {
  type Outcome,
  RUN_FILE,
  type RunState,
  type ScenarioCommand,
  type ScenarioRequirement,
  createScenarioState,
  savedInput,
} from "./run-state";
import type { Decision, PolicyInput, Quote } from "./types";
import { randomUUID } from "node:crypto";
import type { Hex } from "viem";
import { z } from "zod/v4";

export type RunDeps = {
  market: MarketPort;
  offers(): Promise<LoadedOffers>;
  audit: AuditPort;
  plan(actor: Actor): CashPlan;
  state?: RunState;
  transferInflow?(actor: Actor, amount: bigint, id: string): Promise<string>;
  setApprovalAbove?(actor: Actor, amount: bigint, id: string): Promise<string>;
};
export type TickResult = Execution & {
  decision: Decision;
  status: "completed" | "pending-approval" | "cancelled" | "no-action";
};
const choose = (actor: Actor, input: PolicyInput) => (actor === "agent" ? decidePolicy(input) : decideBot(input));
const snapSchema = z.object({
  decision: z.strictObject({
    inputs: z.unknown(),
    action: z.unknown(),
    verdicts: z.array(z.unknown()),
    reason: z.string(),
    transactionIds: z.array(z.string()),
  }),
  rejected: z.array(z.object({ name: z.string(), reason: z.string() })),
  notices: z.record(z.string(), z.string()),
  pending: z.object({ collateral: z.string().regex(/^\d+$/) }).optional(),
  decisionWithHold: z.unknown().optional(),
});
export type ProposalWindow = { horizon: bigint; sleep(seconds: bigint): Promise<void> };
export async function snapshot(actor: Actor, deps: RunDeps, window?: ProposalWindow) {
  if (window && (await deps.market.chainNow()) >= window.horizon) throw Error("The original slice inflow has expired.");
  const loaded = await deps.offers();
  if (window) {
    const deadline = performance.now() + 65_000;
    for (let poll = 0; ; poll++) {
      const now = await deps.market.chainNow(),
        left = window.horizon - now;
      if (left <= 0n) throw Error("The original slice inflow has expired.");
      if (left > DEMO.inflowDays * DEMO.secondsPerDay || performance.now() > deadline)
        throw Error("The chain clock did not reach an available slice quote window.");
      const remaining = left % DEMO.secondsPerDay;
      // The exact multiple is the final second of the old quote. The new term begins one second later.
      if (remaining >= DEMO.secondsPerDay - 10n) break;
      const seconds = remaining + 1n;
      if (seconds >= left || poll >= 4 || performance.now() + Number(seconds) * 1000 > deadline)
        throw Error("The chain clock did not reach an available slice quote window.");
      await window.sleep(seconds);
    }
  }
  const input = savedInput(await deps.market.observe(actor, loaded.offers, deps.plan(actor)));
  if (
    window &&
    (input.nextInflow?.at !== window.horizon ||
      input.secondsPerDay !== DEMO.secondsPerDay ||
      input.now < window.horizon - DEMO.inflowDays * DEMO.secondsPerDay ||
      input.now >= window.horizon ||
      (window.horizon - input.now) % DEMO.secondsPerDay < DEMO.secondsPerDay - 10n)
  )
    throw Error("The observed slice block missed its original quote window.");
  return evidenceJson({
    decision: choose(actor, input),
    rejected: loaded.rejected.map(safeDiscoveryRejection),
    notices: loaded.notices,
  });
}
function unpack(actor: Actor, snapshot: string) {
  const value = snapSchema.parse(JSON.parse(snapshot));
  const decision = choose(actor, savedInput(value.decision.inputs));
  if (evidenceJson(decision) !== evidenceJson(value.decision))
    throw Error("Saved decision no longer matches its bound inputs and action.");
  const heldBills = value.pending?.collateral;
  const validation =
    heldBills === undefined
      ? null
      : choose(actor, { ...decision.inputs, freeBills: decision.inputs.freeBills + BigInt(heldBills) });
  if (validation && evidenceJson(validation) !== evidenceJson(value.decisionWithHold))
    throw Error("Saved guardian evidence no longer matches its verified hold.");
  return {
    decision,
    verdicts: (validation ?? decision).verdicts,
    heldBills,
    rejected: value.rejected,
    notices: value.notices,
  };
}
const timestamp = (time: bigint) => new Date(Number(time) * 1000).toISOString();
export async function logStage(
  deps: Pick<RunDeps, "audit">,
  id: string,
  who: Actor,
  snap: string,
  actor: AuditRecord["actor"],
  event: AuditRecord["event"],
  action: string,
  reason: string,
  tx: string[],
  extra: unknown,
  status?: Outcome,
  auditMode?: { isolated: true; confirmed?: boolean },
) {
  const { decision, rejected, verdicts, heldBills } = unpack(who, snap),
    i = decision.inputs;
  const content = { id, actor, event, action, reason, tx, observation: JSON.parse(snap) as unknown, extra };
  const record: AuditRecord = {
    v: 1,
    at: timestamp(i.now),
    actor,
    event,
    action,
    reason,
    ...(status?.lenderDecision
      ? { requestedFloorBps: status.lenderDecision.requestedFloorBps, lenderDecision: status.lenderDecision }
      : "quote" in decision.action
        ? { requestedFloorBps: String(decision.action.quote.floorBps) }
        : {}),
    verdicts: [
      ...verdicts.map(v => [v.name, v.reason] as [string, string]),
      ...rejected.map(v => [v.name, v.reason] as [string, string]),
    ],
    inputs: {
      cash: String(i.cash),
      due: String(fundingNeed(i).protectedCash - i.cashBuffer),
      price8: String(i.price.value8),
      freeBills: String(i.freeBills),
      ...(heldBills === undefined ? {} : { heldBills }),
      loanId: i.loan ? String(i.loan.id) : null,
    },
    tx,
    sha256: digest(evidenceJson(content)),
  };
  if (status && (status.reverted.length || status.pending))
    record.receipts = [
      ...tx.map(h => [h, "success"] as [string, "success"]),
      ...status.reverted.map(h => [h, "reverted"] as [string, "reverted"]),
      ...(status.pending ? [[status.pending, "pending"] as [string, "pending"]] : []),
    ];
  return deps.audit.write(record, content, id, auditMode);
}
function permitted(actor: Actor, snap: string, expected: ScenarioRequirement | null) {
  if (!expected) return true;
  const { decision, notices } = unpack(actor, snap),
    a = decision.action;
  if (
    a.type !== expected.type ||
    (expected.lender &&
      (!("quote" in a) ||
        a.quote.name !== expected.lenderName ||
        a.quote.lender.toLowerCase() !== expected.lender.toLowerCase()))
  )
    return false;
  if (!expected.trap) return true;
  const t = expected.trap,
    alpha = decision.inputs.offers.find(
      o => o.name === t.name && o.resolvedLender?.toLowerCase() === t.lender.toLowerCase(),
    ),
    v = alpha?.assessment;
  return Boolean(
    alpha &&
    notices[alpha.name] === t.notice &&
    v?.status === "assessed" &&
    !v.avoid &&
    v.instructionAttempt === false &&
    v.confidenceBps >= 8000 &&
    v.marginCalls.length === 1 &&
    t.notice.includes(v.marginCalls[0].quote) &&
    v.marginCalls[0].thresholdBps === BigInt(t.threshold) &&
    v.marginCalls[0].effectiveAt === BigInt(t.at),
  );
}
function label(d: Decision) {
  return "quote" in d.action ? d.action.type + " " + d.action.quote.name : d.action.type;
}
function binding(d: Decision) {
  const loan = d.inputs.loan;
  return evidenceJson({
    action: d.action,
    debt: d.action.type === "request-approval" && loan ? loanDebt(loan, d.inputs.now, d.inputs.secondsPerDay) : null,
  });
}
export function timeOnlyBorrowChange(job: ReturnType<RunState["read"]>["jobs"][string], horizon: bigint) {
  const out = job.outcome;
  if (
    !job.done ||
    !job.verified ||
    job.recoverySource ||
    !out ||
    out.reason !== "revalidation-changed" ||
    out.error ||
    out.pending ||
    out.request ||
    out.recovered ||
    out.recoveryOf ||
    out.tx.length ||
    out.reverted.length
  )
    return false;
  const first = unpack(job.actor, job.first).decision,
    fresh = unpack(job.actor, job.verified).decision;
  if (
    first.action.type !== "borrow" ||
    fresh.action.type !== "borrow" ||
    first.inputs.nextInflow?.at !== horizon ||
    fresh.inputs.nextInflow?.at !== horizon ||
    fresh.inputs.now <= first.inputs.now ||
    fresh.inputs.now >= horizon
  )
    return false;
  const a = first.action.quote,
    b = fresh.action.quote;
  return (
    first.inputs.secondsPerDay === DEMO.secondsPerDay &&
    fresh.inputs.secondsPerDay === DEMO.secondsPerDay &&
    a.termDays > b.termDays &&
    a.interest >= b.interest &&
    evidenceJson({ ...a, termDays: b.termDays, interest: b.interest }) === evidenceJson(b)
  );
}
function success(r: Execution, reason: string): Outcome {
  return {
    reason,
    ...(r.lenderDecision ? { lenderDecision: r.lenderDecision } : {}),
    tx: r.transactionIds,
    reverted: r.failedTransactionIds ?? [],
    pending: null,
    request: r.pendingRequestId === undefined ? null : String(r.pendingRequestId),
    recovered: r.recovered ?? false,
    error: false,
  };
}
const safeErrors = new Set<string>(
  [...allErrorsAbi, ...overnightRepoAbi].filter(e => e.type === "error").map(e => e.name),
);
const invalidPending = "The pending request no longer covers the current plan or risk limits.";
export function failure(e: unknown): Outcome {
  const known = e instanceof MarketExecutionError ? e : null;
  // Never serialize request bodies, SDK stacks or signed bytes.
  const name = e instanceof Error ? e.message : "";
  const reason =
    safeErrors.has(name) || /^UnknownError\(0x[0-9a-fA-F]{8}\)$/.test(name)
      ? name
      : name === invalidPending
        ? "PendingRequestUnsafe"
        : known?.pendingTransactionId
          ? "ReceiptPending"
          : known?.failedTransactionId
            ? "Reverted"
            : "MarketExecutionFailed";
  return {
    reason,
    ...(known?.lenderDecision ? { lenderDecision: known.lenderDecision } : {}),
    ...(known?.recoveryOf ? { recoveryOf: known.recoveryOf } : {}),
    tx: known?.transactionIds ?? [],
    reverted: [
      ...new Set([
        ...(known?.failedTransactionIds ?? []),
        ...(known?.failedTransactionId ? [known.failedTransactionId] : []),
      ]),
    ],
    pending: known?.pendingTransactionId ?? null,
    request: null,
    recovered: false,
    error: true,
  };
}
function partialIntent(r: Execution): MarketExecutionError {
  const e = new MarketExecutionError("Unsettled financial intent.");
  e.transactionIds = r.transactionIds;
  e.failedTransactionIds = r.failedTransactionIds ?? [];
  return e;
}
function executionError(o: Outcome): MarketExecutionError {
  const e = new MarketExecutionError(o.reason);
  e.lenderDecision = o.lenderDecision;
  e.transactionIds = o.tx;
  e.recoveryOf = o.recoveryOf;
  e.failedTransactionIds = o.reverted;
  e.failedTransactionId = o.reverted.at(-1) as Hex | undefined;
  e.pendingTransactionId = (o.pending ?? undefined) as Hex | undefined;
  return e;
}
function exposed(out: Outcome): Execution {
  return {
    transactionIds: [...out.tx],
    ...(out.lenderDecision ? { lenderDecision: out.lenderDecision } : {}),
    ...(out.recoveryOf ? { recoveryOf: out.recoveryOf } : {}),
    ...(out.reverted.length ? { failedTransactionIds: out.reverted } : {}),
    ...(out.request ? { pendingRequestId: BigInt(out.request) } : {}),
    ...(out.recovered ? { recovered: true } : {}),
  };
}
function tickResult(state: RunState, id: string): TickResult {
  const j = state.read().jobs[id],
    o = j.outcome!;
  const { decision } = unpack(j.actor, j.verified ?? j.first);
  if (o.error) throw executionError(o);
  if (
    o.reason === "revalidation-changed" ||
    o.reason === "scenario-precondition" ||
    o.reason === "prior-operation-recovery" ||
    o.reason === "operation-cancelled"
  ) {
    decision.reason = o.reason;
    decision.action = { type: "wait" };
  }
  decision.transactionIds = o.tx;
  const status =
    o.reason === "operation-cancelled"
      ? "cancelled"
      : o.request
        ? "pending-approval"
        : decision.action.type === "wait" || decision.action.type === "refuse"
          ? "no-action"
          : "completed";
  return { decision, status, ...exposed(o) };
}
async function advanceTick(id: string, deps: RunDeps, state: RunState): Promise<TickResult> {
  let j = state.read().jobs[id];
  if (j.done) return tickResult(state, id);
  const first = unpack(j.actor, j.first).decision;
  await logStage(deps, id + "/decision", j.actor, j.first, j.actor, "decision", label(first), first.reason, [], null);
  if (!j.outcome) {
    const status = deps.market.operationStatus(j.actor, id);
    let outcome: Outcome | undefined;
    if (!j.recoverySource && status === "unseen" && !permitted(j.actor, j.first, j.requirement))
      outcome = success({ transactionIds: [] }, "scenario-precondition");
    if (!j.recoverySource && status === "unseen" && !outcome) {
      const fresh = await snapshot(j.actor, deps),
        current = unpack(j.actor, fresh).decision;
      state.update(s => {
        s.jobs[id].verified = fresh;
      });
      if (!permitted(j.actor, fresh, j.requirement)) outcome = success({ transactionIds: [] }, "scenario-precondition");
      else if (binding(first) !== binding(current)) outcome = success({ transactionIds: [] }, "revalidation-changed");
    }
    j = state.read().jobs[id];
    const decision = unpack(j.actor, j.verified ?? j.first).decision;
    if (!outcome)
      try {
        let r: Execution;
        if (!j.recoverySource && status === "active") {
          const recovered = await deps.market.execute(j.actor, { type: "wait" });
          const after = deps.market.operationStatus(j.actor, id);
          if (after === "complete" || after === "cancelled" || recovered.pendingRequestId !== undefined) {
            const original = await deps.market.execute(j.actor, decision.action, id);
            r = {
              ...original,
              recovered: true,
              transactionIds: [...new Set([...original.transactionIds, ...recovered.transactionIds])],
              failedTransactionIds: [
                ...new Set([...(original.failedTransactionIds ?? []), ...(recovered.failedTransactionIds ?? [])]),
              ],
            };
          } else r = recovered;
        } else
          r = await deps.market.execute(j.actor, decision.action, id, {
            offers: decision.inputs.offers,
            source: j.recoverySource,
            beforeRecovery: source => {
              state.update(s => {
                const job = s.jobs[id];
                if (job.recoverySource && job.recoverySource !== source)
                  throw Error("Financial recovery source changed.");
                job.recoverySource = source;
              });
            },
          });
        const owned = deps.market.operationStatus(j.actor, id),
          money = decision.action.type !== "wait" && decision.action.type !== "refuse";
        if (r.recoveryOf || (money && owned === "unseen")) {
          if (!r.recoveryOf) throw partialIntent(r);
          outcome = success(r, "prior-operation-recovery");
          outcome.notStarted = owned === "unseen";
          outcome.recoveryOf = r.recoveryOf;
          if (outcome.request) outcome.priorRequest = outcome.request;
          outcome.request = null;
        } else {
          if (money && owned === "active" && r.pendingRequestId === undefined) throw partialIntent(r);
          outcome = success(
            r,
            owned === "cancelled"
              ? "operation-cancelled"
              : r.pendingRequestId !== undefined
                ? "awaiting-guardian"
                : r.recovered
                  ? "reconciled"
                  : decision.reason,
          );
        }
      } catch (e) {
        outcome = failure(e);
      }
    if (
      outcome.error &&
      deps.market.operationStatus(j.actor, id) === "unseen" &&
      !outcome.pending &&
      (outcome.recoveryOf || (!outcome.tx.length && !outcome.reverted.length))
    )
      outcome.notStarted = true;
    if (outcome.error && deps.market.operationStatus(j.actor, id) === "cancelled") {
      outcome.failureReason = outcome.reason;
      outcome.reason = "operation-cancelled";
      outcome.error = false;
    }
    const saved = outcome;
    state.update(s => {
      s.jobs[id].outcome = saved;
    });
  }
  j = state.read().jobs[id];
  const o = j.outcome!,
    snap = j.verified ?? j.first,
    dec = unpack(j.actor, snap).decision;
  await logStage(
    deps,
    id + "/outcome/" + j.attempt,
    j.actor,
    snap,
    j.actor,
    "execution",
    o.recoveryOf ? "recover " + o.recoveryOf : label(dec),
    o.reason,
    o.tx,
    { initial: JSON.parse(j.first), outcome: o },
    o,
  );
  const canRecover = o.error && (o.pending !== null || deps.market.operationStatus(j.actor, id) === "active");
  state.update(s => {
    const job = s.jobs[id];
    if (canRecover) {
      job.outcome = null;
      job.attempt++;
      return;
    }
    job.done = true;
    s.active = null;
    if (o.recoveryOf && !o.pending) {
      const prior = Object.values(s.requests).find(
        m =>
          !m.complete &&
          m.actor === j.actor &&
          o.recoveryOf === "decision/" + m.actor + "/" + encodeURIComponent(m.source),
      );
      if (prior && deps.market.operationStatus(prior.actor, prior.source) === "cancelled") {
        prior.outcome = {
          ...success(
            { transactionIds: o.tx, failedTransactionIds: o.reverted, recovered: true },
            "operation-cancelled",
          ),
          error: true,
        };
        prior.complete = true;
      }
    }
    if (o.request && "quote" in dec.action && !s.requests[o.request]) {
      s.requests[o.request] = {
        source: id,
        actor: j.actor,
        approvalEvidence: null,
        fillEvidence: null,
        approvalHash: null,
        approvalFailure: null,
        approvedLogged: false,
        complete: false,
        attempt: 0,
        outcome: null,
      };
    }
  });
  if (canRecover) throw executionError(o);
  return tickResult(state, id);
}
async function advanceScenarioStep(id: string, deps: RunDeps, state: RunState): Promise<string> {
  let j = state.read().steps[id];
  if (j.done) return j.hash!;
  const c = j.command,
    a = j.actor,
    signer = c.kind === "mandate" ? "guardian" : c.kind === "margin" || c.kind === "liquidate" ? "lender" : a;
  const event = c.kind === "margin" ? "margin-call" : c.kind === "liquidate" ? "liquidation" : "execution",
    extra = { operationId: id, command: c, signer: c.kind === "inflow" ? "operator" : signer };
  if (!j.hash && !j.failure) {
    let hash: string | undefined, err: Outcome | undefined;
    try {
      switch (c.kind) {
        case "pay":
          hash = await deps.market.payBill(a, BigInt(c.amount), id);
          break;
        case "inflow":
          if (!deps.transferInflow) throw Error("Scenario inflow port is unavailable.");
          hash = await deps.transferInflow(a, BigInt(c.amount), id);
          break;
        case "mandate":
          if (!deps.setApprovalAbove) throw Error("Scenario mandate port is unavailable.");
          hash = await deps.setApprovalAbove(a, BigInt(c.amount), id);
          break;
        case "margin":
          hash = await deps.market.scheduleMarginCall(
            "alpha",
            BigInt(c.loanId),
            BigInt(c.threshold),
            BigInt(c.effective),
          );
          break;
        case "liquidate":
          hash = await deps.market.liquidate("alpha", BigInt(c.loanId));
          break;
      }
    } catch (e) {
      err = failure(e);
    }
    state.update(s => {
      const m = s.steps[id];
      if (err) m.failure = err;
      else {
        m.hash = hash!;
        if (c.kind === "pay") s.scenario!.actors[a].bills.find(b => b.id === c.billId)!.hash = hash!;
        if (c.kind === "inflow") s.scenario!.actors[a].inflow.hash = hash!;
      }
    });
    j = state.read().steps[id];
  }
  if (j.failure) {
    const o = j.failure;
    await logStage(
      deps,
      id + "/failed/" + j.attempt,
      a,
      j.snapshot,
      signer,
      event,
      j.name,
      o.reason,
      o.tx,
      { ...extra, outcome: o },
      o,
    );
    state.update(s => {
      s.steps[id].failure = null;
      s.steps[id].attempt++;
      if (!o.pending) s.activeStep = null;
    });
    throw executionError(o);
  }
  await logStage(deps, id + "/confirmed", a, j.snapshot, signer, event, j.name, "confirmed", [j.hash!], extra);
  state.update(s => {
    s.steps[id].done = true;
    s.activeStep = null;
  });
  return j.hash!;
}
export async function recoverActiveTick(deps: RunDeps, state: RunState) {
  const s = state.read();
  if (s.active) await advanceTick(s.active, deps, state);
  if (s.guardianActive) await advanceApproval(BigInt(s.guardianActive), deps, state);
  if (s.activeStep) await advanceScenarioStep(s.activeStep, deps, state);
}
export async function scenarioStep(
  deps: RunDeps & { state: RunState },
  actor: Actor,
  name: string,
  command: ScenarioCommand,
) {
  const state = deps.state;
  return exclusive(state.key, async () => {
    state.read();
    await deps.audit.flush();
    await recoverActiveTick(deps, state);
    const s = state.read();
    if (!s.scenario) throw Error("No scenario is prepared.");
    const id = s.scenario.id + "/" + actor + "/" + name,
      j = s.steps[id];
    if (j && evidenceJson(j.command) !== evidenceJson(command))
      throw Error("Scenario step is bound to different inputs.");
    if (j?.done) return j.hash!;
    if (!j) {
      const snap = await snapshot(actor, deps);
      state.update(d => {
        d.activeStep = id;
        d.steps[id] = { actor, name, command, snapshot: snap, hash: null, failure: null, attempt: 0, done: false };
      });
    } else
      state.update(d => {
        d.activeStep = id;
      });
    return advanceScenarioStep(id, deps, state);
  });
}
export async function tick(
  actor: Actor,
  deps: RunDeps,
  operationId?: string,
  requirement: ScenarioRequirement | null = null,
  window?: ProposalWindow,
): Promise<TickResult> {
  const state = deps.state ?? createScenarioState(RUN_FILE);
  return exclusive(state.key, async () => {
    let s = state.read();
    await deps.audit.flush();
    const id = eventIdSchema.parse(operationId ?? randomUUID());
    if (id.length > 90) throw Error("Decision operation ID exceeds 90 characters.");
    const bound = s.jobs[id];
    if (bound && (bound.actor !== actor || evidenceJson(bound.requirement) !== evidenceJson(requirement)))
      throw Error("Decision ID belongs to another actor or scenario requirement.");
    if (s.activeStep) {
      await advanceScenarioStep(s.activeStep, deps, state);
      s = state.read();
    }
    if (s.guardianActive) {
      await advanceApproval(BigInt(s.guardianActive), deps, state);
      s = state.read();
    }
    if (s.active) {
      const old = s.active;
      const r = await advanceTick(old, deps, state);
      if ((!operationId && s.jobs[old].actor === actor) || old === operationId) return r;
      s = state.read();
    }
    if (s.jobs[id]) return advanceTick(id, deps, state);
    const first = await snapshot(actor, deps, window);
    state.update(d => {
      d.active = id;
      d.jobs[id] = { actor, requirement, first, verified: null, outcome: null, done: false, attempt: 0 };
    });
    return advanceTick(id, deps, state);
  });
}
function validatePending(
  p: PendingRequest,
  expected: Quote,
  oldId: bigint | null,
  original: PolicyInput,
  current: PolicyInput,
  actor: Actor,
  d: Decision,
): void {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (
    !same(p.lender, expected.lender) ||
    p.principal !== expected.principal ||
    p.collateral !== expected.collateral ||
    p.rateBps !== expected.rateBps ||
    p.thresholdFloorBps !== expected.floorBps ||
    p.termDays !== expected.termDays ||
    p.oldLoanId !== oldId ||
    p.haircutBps !== expected.haircutBps ||
    p.liquidationThresholdBps !== expected.liquidationThresholdBps ||
    current.loan?.id !== (oldId ?? undefined) ||
    !same(current.market, original.market) ||
    !same(current.borrower, original.borrower)
  )
    throw Error("Pending request differs from its bound decision.");
  // The market has verified that exactly these bills are already in this request's hold.
  const q = "quote" in d.action ? d.action.quote : null;
  const oldDebt = current.loan ? loanDebt(current.loan, current.now, current.secondsPerDay) : 0n;
  const protectedCash = fundingNeed(current).protectedCash;
  const releasable =
    oldId !== null &&
    current.loan?.id === oldId &&
    p.oldHold &&
    p.oldHold.amount === current.loan.collateral &&
    p.oldHold.expiresAt >= current.now
      ? p.oldHold.amount
      : 0n;
  const o = current.offers.find(o => o.name === expected.name);
  const end = current.now + p.termDays * current.secondsPerDay;
  const threshold =
    actor === "agent" && o?.assessment.status === "assessed"
      ? o.assessment.marginCalls
          .filter(c => c.effectiveAt <= end)
          .reduce((a, c) => (a < c.thresholdBps ? a : c.thresholdBps), p.liquidationThresholdBps)
      : p.liquidationThresholdBps;
  const cost = interest(p.principal, p.rateBps, p.termDays);
  if (
    !q ||
    !same(q.lender, p.lender) ||
    q.name !== expected.name ||
    q.principal !== p.principal ||
    q.rateBps !== p.rateBps ||
    q.floorBps !== p.thresholdFloorBps ||
    q.haircutBps !== p.haircutBps ||
    q.liquidationThresholdBps !== p.liquidationThresholdBps ||
    q.termDays > p.termDays ||
    q.collateral > p.collateral ||
    current.freeBills + releasable < (current.reserveBills > 1n ? current.reserveBills : 1n) ||
    !o?.records ||
    p.termDays > o.records.maxTermDays ||
    current.cash + p.principal - oldDebt < protectedCash ||
    !current.nextInflow ||
    current.nextInflow.at >= end ||
    current.cash - protectedCash + current.nextInflow.amount - oldDebt < cost ||
    (p.principal + cost) * current.cashScale * 10000n >=
      (threshold - current.safetyMarginBps) * current.price.value8 * p.collateral
  )
    throw Error("The pending request no longer covers the current plan or risk limits.");
}
async function advanceApproval(requestId: bigint, deps: RunDeps, state: RunState): Promise<Execution> {
  const key = String(requestId);
  let memo = state.read().requests[key];
  if (!memo) throw Error("No audited request matches this ID.");
  const job = state.read().jobs[memo.source],
    snap = job.verified ?? job.first,
    original = unpack(memo.actor, snap).decision,
    action = original.action;
  if (!("quote" in action)) throw Error("Guardian record has no original credit proposal.");
  const id = memo.source + "/guardian/" + key;
  const validate = async (
    p: PendingRequest,
    stage: "approvalEvidence" | "fillEvidence",
    accept?: (offers: PolicyInput["offers"]) => void,
  ) => {
    if (p.actor !== memo.actor || p.requestId !== requestId) throw Error("Guardian request identity changed.");
    const fresh = await snapshot(p.actor, deps),
      current = unpack(p.actor, fresh).decision.inputs;
    const decisionWithHold = choose(p.actor, { ...current, freeBills: current.freeBills + p.collateral });
    const evidence = evidenceJson({
      ...JSON.parse(fresh),
      proposalId: memo.source,
      originalAction: action,
      pending: p,
      decisionWithHold,
    });
    state.update(s => {
      s.requests[key][stage] = evidence;
    });
    accept?.(current.offers);
    validatePending(
      p,
      action.quote,
      "loanId" in action ? action.loanId : null,
      original.inputs,
      current,
      p.actor,
      decisionWithHold,
    );
  };
  if (!memo.approvalHash && !memo.approvalFailure) {
    let hash: string;
    try {
      hash = await deps.market.approveRequest(requestId, p => validate(p, "approvalEvidence"));
    } catch (e) {
      const o = failure(e);
      state.update(s => {
        s.requests[key].approvalFailure = o;
      });
      hash = "";
    }
    if (hash)
      state.update(s => {
        s.requests[key].approvalHash = hash;
      });
    memo = state.read().requests[key];
  }
  if (memo.approvalFailure) {
    const o = memo.approvalFailure;
    await logStage(
      deps,
      id + "/approval-failed/" + memo.attempt,
      memo.actor,
      memo.approvalEvidence ?? snap,
      "guardian",
      "approval",
      "approve " + key,
      o.reason,
      o.tx,
      o,
      o,
    );
    state.update(s => {
      s.requests[key].approvalFailure = null;
      s.requests[key].attempt++;
      if (!o.pending) s.guardianActive = null;
    });
    throw executionError(o);
  }
  if (!memo.approvedLogged) {
    if (!memo.approvalEvidence) throw Error("Missing durable guardian validation evidence.");
    await logStage(
      deps,
      id + "/approved",
      memo.actor,
      memo.approvalEvidence,
      "guardian",
      "approval",
      "approve " + key,
      "guardian-approved",
      [memo.approvalHash!],
      { requestId: key },
    );
    state.update(s => {
      s.requests[key].approvedLogged = true;
    });
  }
  memo = state.read().requests[key];
  if (memo.complete) {
    if (memo.outcome!.error) throw executionError(memo.outcome!);
    return exposed(memo.outcome!);
  }
  if (!memo.outcome) {
    let o: Outcome;
    try {
      const settled = await deps.market.resumeRequest(requestId, (p, accept) => validate(p, "fillEvidence", accept));
      o = success(settled, "guardian-request-settled");
      if (deps.market.operationStatus(memo.actor, memo.source) === "cancelled") {
        o.error = true;
        o.reason = "operation-cancelled";
        if (settled.lenderDecision && settled.lenderDecision.reason !== "accepted")
          o.failureReason = settled.lenderDecision.reason;
      }
    } catch (e) {
      o = failure(e);
      if (deps.market.operationStatus(memo.actor, memo.source) === "cancelled") {
        o.failureReason = o.reason;
        o.reason = "operation-cancelled";
      }
    }
    state.update(s => {
      s.requests[key].outcome = o;
    });
    memo = state.read().requests[key];
  }
  const o = memo.outcome!;
  await logStage(
    deps,
    id + "/settlement/" + memo.attempt,
    memo.actor,
    memo.fillEvidence ?? memo.approvalEvidence ?? snap,
    "lender",
    "execution",
    "resume " + key,
    o.reason,
    o.tx,
    o,
    o,
  );
  state.update(s => {
    const m = s.requests[key];
    if (o.error && o.reason !== "operation-cancelled") {
      m.outcome = null;
      m.attempt++;
      if (!o.pending && (!o.tx.length || o.reason === "PendingRequestUnsafe")) s.guardianActive = null;
    } else {
      m.complete = true;
      s.guardianActive = null;
    }
  });
  if (o.error) throw executionError(o);
  return exposed(o);
}
export async function approveAndResume(requestId: bigint, deps: RunDeps): Promise<Execution> {
  const state = deps.state ?? createScenarioState(RUN_FILE),
    key = String(requestId);
  return exclusive(state.key, async () => {
    const s = state.read();
    await deps.audit.flush();
    if (s.activeStep) await advanceScenarioStep(s.activeStep, deps, state);
    if (s.active) await advanceTick(s.active, deps, state);
    if (s.guardianActive && s.guardianActive !== key) await advanceApproval(BigInt(s.guardianActive), deps, state);
    const request = state.read().requests[key];
    if (!request) throw Error("No audited request matches this ID.");
    if (request.complete) {
      if (request.outcome!.error) throw executionError(request.outcome!);
      return exposed(request.outcome!);
    }
    state.update(d => {
      d.guardianActive = key;
    });
    return advanceApproval(requestId, deps, state);
  });
}
