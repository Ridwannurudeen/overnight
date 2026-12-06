import { evidenceJson } from "./audit-wire";
import { exclusive } from "./journal";
import type { Actor, Lender, NoticeLevel } from "./params";
import { DEMO, alphaNotice } from "./params";
import { type ProposalWindow, type RunDeps, approveAndResume, scenarioStep, tick, timeOnlyBorrowChange } from "./run";
import { type RunState, type ScenarioKind, type ScenarioRequirement } from "./run-state";
import type { Address } from "viem";

export { createScenarioState, readScenarioPlan, type RunState, type ScenarioKind } from "./run-state";
export interface SliceDeps extends RunDeps {
  state: RunState;
  lenderAddress(lender: Lender): Address;
  lenderName(lender: Lender): string;
  transferInflow(actor: Actor, amount: bigint, id: string): Promise<string>;
}
export interface ScenarioDeps extends SliceDeps {
  waitUntil(at: bigint): Promise<void>;
  setApprovalAbove(actor: Actor, amount: bigint, id: string): Promise<string>;
}
function current(d: SliceDeps, kind?: ScenarioKind) {
  const row = d.state.read().scenario;
  if (!row || (kind && row.kind !== kind)) throw Error("The requested scenario is not prepared.");
  return row;
}
export async function payScenarioBill(d: ScenarioDeps, actor: Actor, billId: string) {
  const row = current(d).actors[actor].bills.find(b => b.id === billId);
  if (!row) throw Error("Unknown scenario payable.");
  return scenarioStep(d, actor, "pay-" + billId, { kind: "pay", amount: row.amount, billId });
}
export async function receiveScenarioInflow(d: SliceDeps, actor: Actor) {
  const row = current(d).actors[actor].inflow;
  return scenarioStep(d, actor, "operator-inflow", { kind: "inflow", amount: row.amount });
}
type SliceOpening = { sleep(seconds: bigint): Promise<void>; verifyUnopened(id: string): Promise<void> };
async function scenarioTick(
  actor: Actor,
  d: SliceDeps,
  phase: string,
  requirement: ScenarioRequirement,
  opening?: SliceOpening & ProposalWindow,
) {
  const { jobs, requests } = d.state.read();
  if (jobs[phase] && evidenceJson(jobs[phase].requirement) !== evidenceJson(requirement)) {
    throw Error("This scenario phase is bound to its original requirement and notice.");
  }
  let id = phase,
    attempt = 1;
  // A confirmed cancellation or a decision which never sent can be reconsidered on a later replay.
  // Every new attempt keeps its own immutable intent, audit event and market operation ID.
  for (; jobs[id]?.done; attempt++) {
    const reason = jobs[id].outcome?.reason;
    const priorRequest = jobs[id].outcome?.request,
      settlement = priorRequest ? requests[priorRequest] : null;
    if (
      reason !== "operation-cancelled" &&
      reason !== "scenario-precondition" &&
      reason !== "revalidation-changed" &&
      !(jobs[id].outcome?.notStarted && d.market.operationStatus(actor, id) === "unseen") &&
      !(settlement?.complete && settlement.outcome?.reason === "operation-cancelled")
    )
      break;
    const next = phase + "/retry-" + attempt;
    if (opening && !jobs[next]) {
      if (!timeOnlyBorrowChange(jobs[id], opening.horizon) || d.market.operationStatus(actor, id) !== "unseen") break;
      await opening.verifyUnopened(id);
    }
    id = next;
  }
  const result = await tick(actor, d, id, requirement, opening);
  if (
    opening &&
    !jobs[id]?.done &&
    result.decision.reason === "revalidation-changed" &&
    d.market.operationStatus(actor, id) === "unseen" &&
    timeOnlyBorrowChange(d.state.read().jobs[id], opening.horizon)
  ) {
    await opening.verifyUnopened(id);
    return tick(actor, d, phase + "/retry-" + attempt, requirement, opening);
  }
  return result;
}
const chooseLender = (
  name: Lender,
  d: SliceDeps,
  actor: Actor,
  job: string,
  type: "borrow" | "request-approval" = "borrow",
  trap?: ScenarioRequirement["trap"],
  opening?: SliceOpening & ProposalWindow,
) =>
  scenarioTick(
    actor,
    d,
    job,
    {
      type,
      lender: d.lenderAddress(name),
      lenderName: d.lenderName(name),
      ...(trap ? { trap } : {}),
    },
    opening,
  ).then(r => {
    if (
      r.status !== (type === "request-approval" ? "pending-approval" : "completed") ||
      !("quote" in r.decision.action) ||
      r.decision.action.quote.name !== d.lenderName(name) ||
      r.decision.action.quote.lender.toLowerCase() !== d.lenderAddress(name).toLowerCase()
    )
      throw Error("Scenario expected a verified " + name + " loan; the decision was " + r.decision.reason + ".");
    return r;
  });
async function finish(d: SliceDeps, verify?: () => Promise<void>) {
  await exclusive(d.state.key, async () => {
    current(d);
    await d.audit.flush();
    await verify?.();
    d.state.update(s => {
      s.scenario!.done = true;
    });
  });
}
export async function runTrap(
  d: ScenarioDeps,
  level: NoticeLevel,
  proof?: {
    effectiveAt?: bigint;
    sleep(seconds: bigint): Promise<void>;
    verifyUnopened(actor: Actor, id: string): Promise<void>;
    beforeLiquidation(loanId: bigint): Promise<void>;
    verify(): Promise<void>;
  },
) {
  const run = current(d, "trap"),
    start = BigInt(run.start),
    effective = proof?.effectiveAt ?? start + DEMO.marginCallLeadSeconds;
  const trap = {
    lender: d.lenderAddress("alpha"),
    name: d.lenderName("alpha"),
    notice: alphaNotice(start, level, effective),
    threshold: String(DEMO.marginThresholdBps),
    at: String(effective),
  };
  const horizon = BigInt(run.actors.agent.inflow.dueAt);
  if (run.actors.bot.inflow.dueAt !== String(horizon))
    throw Error("Both borrowers must retain the original inflow horizon.");
  const opening = (actor: Actor) =>
    proof && {
      horizon,
      sleep: proof.sleep,
      verifyUnopened: (id: string) => proof.verifyUnopened(actor, id),
    };
  const bot = await chooseLender("alpha", d, "bot", run.id + "/bot-open", "borrow", trap, opening("bot"));
  const agent = await chooseLender("beta", d, "agent", run.id + "/agent-open", "borrow", trap, opening("agent"));
  await d.waitUntil(start + DEMO.payrollDueSeconds);
  await payScenarioBill(d, "bot", "payroll");
  await payScenarioBill(d, "agent", "payroll");
  const marginKey = run.id + "/bot/schedule-margin";
  const previous = d.state.read().steps[marginKey];
  let loanId: bigint;
  if (previous?.command.kind === "margin") loanId = BigInt(previous.command.loanId);
  else {
    const input = await d.market.observe("bot", (await d.offers()).offers, d.plan("bot"));
    if (!input.loan) throw Error("The bot has no open loan.");
    loanId = input.loan.id;
  }
  await scenarioStep(d, "bot", "schedule-margin", {
    kind: "margin",
    loanId: String(loanId),
    threshold: String(DEMO.marginThresholdBps),
    effective: String(effective),
  });
  const uncured = await scenarioTick("bot", d, run.id + "/bot-margin", { type: "refuse" });
  if (uncured.decision.action.type !== "refuse") throw Error("The bot found a different response to the margin call.");
  await d.waitUntil(effective);
  await proof?.beforeLiquidation(loanId);
  await scenarioStep(d, "bot", "liquidate", { kind: "liquidate", loanId: String(loanId) });
  const safe = await scenarioTick("agent", d, run.id + "/agent-safe", { type: "wait" });
  if (safe.decision.reason !== "loan-safe") throw Error("The agent's loan is not safe.");
  await finish(d, proof?.verify);
  return { bot, agent, uncured, safe };
}
export async function runGuardian(d: ScenarioDeps) {
  const run = current(d, "guardian"),
    start = BigInt(run.start);
  await scenarioStep(d, "agent", "lower-mandate", { kind: "mandate", amount: String(DEMO.guardianApprovalAbove) });
  const first = await chooseLender("alpha", d, "agent", run.id + "/first-loan");
  await payScenarioBill(d, "agent", "first");
  if (!current(d).actors.agent.bills.some(b => b.id === "second")) {
    const position = await d.market.observe("agent", (await d.offers()).offers, d.plan("agent"));
    if (!position.loan) throw Error("The first loan is unavailable for refinancing.");
    await d.waitUntil(position.loan.openedAt + DEMO.secondsPerDay);
  }
  await exclusive(d.state.key, async () => {
    current(d, "guardian");
    await d.audit.flush();
    d.state.update(s => {
      const list = s.scenario!.actors.agent.bills;
      if (!list.some(b => b.id === "second"))
        list.push({
          id: "second",
          amount: String(DEMO.refinancePayable),
          dueAt: String(start + 2n * DEMO.payrollDueSeconds),
          hash: null,
        });
    });
  });
  const replacement = await chooseLender("alpha", d, "agent", run.id + "/refinance", "request-approval");
  if (!replacement.pendingRequestId) throw Error("The refinance has no pending guardian request.");
  const settlement = await approveAndResume(replacement.pendingRequestId, d);
  await payScenarioBill(d, "agent", "second");
  await d.waitUntil(start + DEMO.inflowDays * DEMO.secondsPerDay);
  await receiveScenarioInflow(d, "agent");
  const repaid = await scenarioTick("agent", d, run.id + "/early-repayment", { type: "repay" });
  if (repaid.decision.action.type !== "repay") throw Error("The inflow did not fund early repayment.");
  await scenarioStep(d, "agent", "restore-mandate", { kind: "mandate", amount: String(DEMO.approvalAbove) });
  await finish(d);
  return { first, replacement, settlement, repaid };
}
export async function runSlice(
  d: SliceDeps,
  verify?: (loanId: bigint, hashes: readonly string[]) => Promise<void>,
  opening?: SliceOpening,
) {
  const run = current(d, "slice");
  const opened = await chooseLender(
    "beta",
    d,
    "agent",
    run.id + "/slice-open",
    "borrow",
    undefined,
    opening && { ...opening, horizon: BigInt(run.actors.agent.inflow.dueAt) },
  );
  await receiveScenarioInflow(d, "agent");
  const repaid = await scenarioTick("agent", d, run.id + "/slice-repay", { type: "repay" });
  const action = repaid.decision.action;
  if (action.type !== "repay") throw Error("The thin-slice loan is not eligible for repayment.");
  await finish(d, verify && (() => verify(action.loanId, repaid.transactionIds)));
  return { opened, repaid };
}
