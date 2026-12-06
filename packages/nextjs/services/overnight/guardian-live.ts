import { verifyCompletedDirectory } from "../../scripts/remainder";
import { billAbi, cashAbi, feedAbi } from "../repo/abi";
import { GAS_HTS_TRANSFER, PARTITION } from "../repo/constants";
import { overnightRepoAbi } from "./abi";
import { type AssessmentClient, decodeAssessment } from "./assess";
import { type AuditAttempt, type AuditPort, createHcsAudit } from "./audit";
import { digest, evidenceJson } from "./audit-wire";
import { journal } from "./journal";
import { type Command, type Context, call, getLedger, roleAccount, transact, view } from "./ledger";
import { NOTICE_FILE, createNoticeCache, readNoticeAssessments } from "./notices";
import { publishNotice, runDeps } from "./operator";
import { DEMO, type Role, actors, calmNotice, roles } from "./params";
import { directory } from "./public-runtime";
import { RUN_FILE, type RunState, createScenarioState } from "./run-state";
import { type ScenarioDeps, runGuardian } from "./scenario";
import { type SliceNetwork, gasFundedContext, sliceNetwork } from "./slice";
import {
  type TrapRun,
  assessTrapNotice,
  newTrapRun,
  resetTrap,
  trapAssessmentSchema,
  trapJournal,
  verifyFailedClosure,
  verifyTrapTerminal,
} from "./trap";
import { type Address, type ContractFunctionReturnType, type Hex, encodeFunctionData, isAddressEqual } from "viem";
import { z } from "zod/v4";

const address = z.custom<Address>(v => typeof v === "string" && /^0x[0-9a-f]{40}$/i.test(v));
const hex = z.custom<Hex>(v => typeof v === "string" && /^0x(?:[0-9a-f]{2})*$/i.test(v));
const hash = z.custom<Hex>(v => typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v));
const digits = z.string().regex(/^(0|[1-9][0-9]*)$/);
const references = z.strictObject({ agent: digits.nullable(), bot: digits.nullable() });
const runSchema = z.strictObject({
  id: z.uuid(),
  predecessor: z.string().min(1),
  binding: hash,
  phase: z.enum(["preparing", "running", "complete"]),
  references,
  reset: z.record(
    z.string(),
    z.strictObject({
      signer: z.enum([...roles, "operator"]),
      to: address,
      data: hex,
      before: z.strictObject({ token: address, account: address, balance: digits }).optional(),
    }),
  ),
  resetBlock: z.strictObject({ number: digits, hash }).nullable(),
  gas: z.record(z.string(), z.strictObject({ address, required: digits, amount: digits })),
  start: digits.nullable(),
  maturity: digits.nullable(),
  anchor: z.strictObject({ hash, block: digits, blockHash: hash }).nullable(),
  calm: z.string().nullable(),
  calmAttempted: z.boolean(),
  notice: hash.nullable(),
  scenario: z.string().nullable(),
  terminal: z.string().nullable(),
});
export type GuardianRun = z.infer<typeof runSchema>;
const outcomeSchema = z.strictObject({
  scenario: z.string(),
  first: z.strictObject({ job: z.string(), lender: address, principal: digits, collateral: digits, rateBps: digits }),
  refinance: z.strictObject({
    job: z.string(),
    request: digits,
    approval: hash,
    lender: address,
    principal: digits,
    collateral: digits,
    rateBps: digits,
    oldLoanId: digits,
  }),
  repayment: z.string(),
});
export type GuardianOutcome = z.infer<typeof outcomeSchema>;
const chainSchema = z.strictObject({
  block: digits,
  blockHash: hash,
  firstLoan: digits,
  refinanceLoan: digits,
  references,
});
export type GuardianChain = z.infer<typeof chainSchema>;
const terminalSchema = z.strictObject({ outcome: outcomeSchema, chain: chainSchema, hcs: z.number().int().positive() });
export const GUARDIAN_FILE = ".overnight-guardian.json";
export function guardianJournal(file?: string) {
  return journal(
    file,
    z.strictObject({ v: z.literal(1), current: z.uuid().nullable(), runs: z.record(z.uuid(), runSchema) }),
    () => ({ v: 1 as const, current: null, runs: {} }),
  );
}
type Scenario = NonNullable<ReturnType<RunState["read"]>["scenario"]>;
export type GuardianIo = {
  db: ReturnType<typeof guardianJournal>;
  state: RunState;
  audit: AuditPort;
  binding: Hex;
  references(): GuardianRun["references"];
  predecessor(previous: Scenario): Promise<GuardianRun["references"]>;
  prepare(run: GuardianRun, save: () => void, expected: GuardianRun["references"]): Promise<void>;
  scenario(run: GuardianRun, save: () => void): Promise<ScenarioDeps>;
  verify(run: GuardianRun, outcome: GuardianOutcome, checkpoint?: GuardianChain): Promise<GuardianChain>;
};

function admitted(state: RunState): Scenario {
  const saved = state.read(),
    control = saved.trapControl;
  const previous =
    saved.scenario ??
    (control?.phase === "closed-incomplete" && control.closure ? saved.trapArchives?.[control.id] : undefined);
  if (
    !previous ||
    (!previous.done && previous.disposition !== "closed-incomplete") ||
    (control && !["complete", "closed-incomplete"].includes(control.phase)) ||
    saved.active ||
    saved.activeStep ||
    saved.guardianActive
  )
    throw Error("Finish the active scenario before preparing a guardian run.");
  return previous;
}
const snapshotAction = z.object({
  decision: z.object({
    action: z.object({
      type: z.string(),
      proposed: z.string().optional(),
      quote: z.object({ lender: address, principal: digits, collateral: digits, rateBps: digits }).optional(),
    }),
  }),
});
const pendingEvidence = z.object({
  pending: z.object({ lender: address, principal: digits, collateral: digits, rateBps: digits, oldLoanId: digits }),
});
function completedPhase(saved: ReturnType<RunState["read"]>, scenario: string, name: string) {
  const rows = Object.entries(saved.jobs).filter(
    ([id, job]) =>
      (id === scenario + "/" + name || id.startsWith(scenario + "/" + name + "/retry-")) &&
      job.done &&
      job.outcome &&
      !job.outcome.error &&
      job.outcome.reason !== "revalidation-changed" &&
      job.outcome.reason !== "scenario-precondition",
  );
  if (rows.length !== 1) throw Error("The guardian lacks an original completed decision phase.");
  const [id, job] = rows[0];
  return { id, job, action: snapshotAction.parse(JSON.parse(job.verified ?? job.first)).decision.action };
}
export function guardianOutcome(state: RunState, scenario: string): GuardianOutcome {
  const saved = state.read(),
    first = completedPhase(saved, scenario, "first-loan"),
    refinance = completedPhase(saved, scenario, "refinance"),
    repayment = completedPhase(saved, scenario, "early-repayment");
  if (
    first.action.type !== "borrow" ||
    !first.action.quote ||
    first.job.outcome!.lenderDecision?.reason !== "accepted" ||
    first.action.quote.principal !== String(DEMO.firstPayable)
  )
    throw Error("The first guardian loan differs from its original borrowing.");
  const key = refinance.job.outcome!.request,
    request = key === null ? undefined : saved.requests[key];
  if (
    refinance.action.type !== "request-approval" ||
    refinance.action.proposed !== "refinance" ||
    !request ||
    request.source !== refinance.id ||
    !request.approvalHash ||
    !request.approvedLogged ||
    !request.complete ||
    !request.outcome ||
    request.outcome.error ||
    request.outcome.lenderDecision?.reason !== "accepted"
  )
    throw Error("The refinance lacks its original guardian approval and settlement.");
  const pending = pendingEvidence.parse(JSON.parse(request.fillEvidence ?? request.approvalEvidence!)).pending;
  if (repayment.action.type !== "repay") throw Error("The inflow did not fund the original early repayment.");
  for (const name of ["lower-mandate", "pay-first", "pay-second", "operator-inflow", "restore-mandate"])
    if (!saved.steps[scenario + "/agent/" + name]?.done)
      throw Error("The guardian lacks an original confirmed financial phase.");
  return outcomeSchema.parse({
    scenario,
    first: {
      job: first.id,
      lender: first.action.quote.lender,
      principal: first.action.quote.principal,
      collateral: first.action.quote.collateral,
      rateBps: first.action.quote.rateBps,
    },
    refinance: { job: refinance.id, request: key, approval: request.approvalHash, ...pending },
    repayment: repayment.id,
  });
}
export async function verifyGuardianAudit(audit: AuditPort, state: RunState, scenario: string) {
  if (!audit.evidence || !audit.verifyReadback) throw Error("The guardian requires physical HCS readback.");
  const saved = state.read(),
    expected: string[][] = [];
  for (const [id, job] of Object.entries(saved.jobs).filter(([id]) => id.startsWith(scenario + "/"))) {
    if (job.verified || job.outcome || job.done || job.attempt) expected.push([id + "/decision"]);
    for (let i = 0; i < job.attempt + (job.done ? 1 : 0); i++) expected.push([id + "/outcome/" + i]);
  }
  for (const [id, step] of Object.entries(saved.steps).filter(([id]) => id.startsWith(scenario + "/"))) {
    if (step.done) expected.push([id + "/confirmed"]);
    for (let i = 0; i < step.attempt; i++) expected.push([id + "/failed/" + i]);
  }
  for (const [key, request] of Object.entries(saved.requests).filter(([, r]) => r.source.startsWith(scenario + "/"))) {
    const id = request.source + "/guardian/" + key;
    if (request.approvedLogged) expected.push([id + "/approved"]);
    for (let i = 0; i < request.attempt; i++) expected.push([id + "/approval-failed/" + i, id + "/settlement/" + i]);
    if (request.complete) expected.push([id + "/settlement/" + request.attempt]);
  }
  const rows = audit.evidence(scenario);
  const acknowledged = (phase: string) => {
    const chunks = rows.filter(row => row.phase === phase);
    return (
      chunks.length > 0 &&
      chunks.every(row =>
        chunks.some(ack => ack.chunk === row.chunk && ack.status === "success" && ack.sequence && ack.topicId),
      )
    );
  };
  if (expected.some(phases => !phases.some(acknowledged)))
    throw Error("The run lacks a physical HCS acknowledgement for an original phase.");
  if (rows.some(row => row.status === "queued" || row.status === "unconfirmed"))
    throw Error("The run still has uncertain HCS attempts.");
  await audit.verifyReadback(scenario);
  return rows;
}

export async function driveGuardian(io: GuardianIo, selection: { newRun?: string; runId?: string }) {
  const { db, state, audit } = io,
    ids = [selection.newRun, selection.runId].filter(id => id !== undefined);
  if (ids.length !== 1) throw Error("Select one original --run UUID or explicit fresh --new-run UUID.");
  const id = z.uuid().parse(ids[0]),
    saved = db.read();
  let run = saved.runs[id];
  if (selection.runId && (!run || (saved.current !== id && run.phase !== "complete")))
    throw Error("Resume requires the original guardian run UUID.");
  if (selection.newRun && saved.current !== id) {
    if (run) throw Error("A new run cannot reuse an archived UUID.");
    const current = saved.current ? saved.runs[saved.current] : undefined;
    if (current && current.phase !== "complete") throw Error("Resume the original unfinished guardian UUID first.");
    const previous = admitted(state);
    await io.predecessor(previous);
    run = runSchema.parse({
      id,
      predecessor: previous.id,
      binding: io.binding,
      phase: "preparing",
      references: io.references(),
      reset: {},
      resetBlock: null,
      gas: {},
      start: null,
      maturity: null,
      anchor: null,
      calm: null,
      calmAttempted: false,
      notice: null,
      scenario: null,
      terminal: null,
    });
    db.update(s => {
      s.current = id;
      s.runs[id] = run!;
    });
  }
  if (!run || run.binding !== io.binding)
    throw Error("The guardian requires its original admitted directory and explicit fresh UUID.");
  const current = run,
    save = () =>
      db.update(s => {
        if (s.current !== current.id) throw Error("Another guardian run owns the stage.");
        s.runs[current.id] = current;
      });
  if (current.phase === "complete") {
    const terminal = terminalSchema.parse(JSON.parse(current.terminal!));
    const outcome = guardianOutcome(state, current.scenario!);
    if (evidenceJson(outcome) !== evidenceJson(terminal.outcome)) throw Error("The original guardian outcome changed.");
    await verifyGuardianAudit(audit, state, current.scenario!);
    await io.scenario(current, save);
    if (evidenceJson(await io.verify(current, outcome, terminal.chain)) !== evidenceJson(terminal.chain))
      throw Error("The original guardian terminal changed.");
    return current;
  }
  await audit.flush();
  if (current.phase === "preparing") {
    const row = state.read().scenario;
    const interrupted =
      current.anchor !== null &&
      current.start !== null &&
      row?.kind === "guardian" &&
      row.cli === true &&
      !row.done &&
      row.start === current.start;
    if (!interrupted) {
      const previous = admitted(state);
      if (previous.id !== current.predecessor)
        throw Error("The preparing guardian differs from its original predecessor.");
      await io.prepare(current, save, await io.predecessor(previous));
      if (!current.resetBlock || current.start === null || current.maturity === null || !current.anchor)
        throw Error("The guardian lacks its verified reset, clock and feed anchor.");
    }
    const scenario = state.start("guardian", BigInt(current.start!), true, true),
      started = state.read().scenario;
    if (
      started?.id !== scenario ||
      started.kind !== "guardian" ||
      !started.cli ||
      started.done ||
      started.start !== current.start ||
      Object.values(db.read().runs).some(r => r.scenario === scenario)
    )
      throw Error("The guardian scenario differs from its original reset and clock.");
    current.scenario = scenario;
    current.phase = "running";
    save();
  }
  const row = state.read().scenario;
  if (row?.id !== current.scenario || row.kind !== "guardian" || !row.cli || row.start !== current.start)
    throw Error("The running guardian differs from its original scenario and CLI fence.");
  const deps = await io.scenario(current, save);
  if (!row.done) await runGuardian(deps);
  const outcome = guardianOutcome(state, row.id),
    hcs = await verifyGuardianAudit(audit, state, row.id),
    position = await deps.market.observe("agent", (await deps.offers()).offers, deps.plan("agent"));
  if (
    position.loan ||
    position.outstandingPrincipal !== 0n ||
    position.freeBills !== DEMO.borrowerBills ||
    position.mandate.approvalAbove !== DEMO.approvalAbove
  )
    throw Error("The guardian terminal position differs from its restored mandate and free bills.");
  const chain = await io.verify(current, outcome);
  current.terminal = evidenceJson(terminalSchema.parse({ outcome, chain, hcs: hcs.length }));
  current.phase = "complete";
  save();
  return current;
}

const who = (ctx: Context, role: Role | "operator") =>
  role === "operator" ? ctx.operator.account.address : address.parse(roleAccount(ctx, role).address);
const marketAddress = (ctx: Context) => address.parse(ctx.store.market!.address);
type Loan = ContractFunctionReturnType<typeof overnightRepoAbi, "view", "getLoan">;
function trapHolder(ctx: Context, run: GuardianRun): TrapRun {
  return Object.assign(newTrapRun(ctx, run.id, run.predecessor, run.binding), {
    references: run.references,
    reset: run.reset,
    resetBlock: run.resetBlock,
    calm: run.calm,
    calmAttempted: run.calmAttempted,
  });
}
async function confirmed(network: SliceNetwork, receipt: Hex, from: Address, to: Address, data: Hex) {
  const p = await network.proof(receipt);
  if (
    p.hash !== receipt ||
    p.status !== "success" ||
    !isAddressEqual(p.from, from) ||
    !isAddressEqual(p.to, to) ||
    p.value !== 0n ||
    p.data.toLowerCase() !== data.toLowerCase() ||
    !(await network.canonical(p.block, p.blockHash))
  )
    throw Error("The canonical guardian transaction differs from its original intent.");
  return p;
}
export function guardianTransactions(ctx: Context, run: GuardianRun) {
  const owners = run.scenario ? [run.id, run.scenario] : [run.id];
  return Object.entries(ctx.store.transactions).filter(([id]) =>
    owners.some(
      owner =>
        id.startsWith(owner + "/") ||
        actors.some(
          a =>
            id.startsWith("market/decision/" + a + "/" + encodeURIComponent(owner + "/")) ||
            id.startsWith("market/payable/" + a + "/" + encodeURIComponent(owner + "/")),
        ),
    ),
  );
}
export async function setGuardianApproval(
  ctx: Context,
  network: SliceNetwork,
  scenario: string,
  amount: bigint,
  id: string,
) {
  const step =
    amount === DEMO.guardianApprovalAbove
      ? "lower-mandate"
      : amount === DEMO.approvalAbove
        ? "restore-mandate"
        : undefined;
  if (!step || id !== scenario + "/agent/" + step) throw Error("Unexpected guardian mandate intent.");
  const ledger = getLedger(ctx),
    market = marketAddress(ctx),
    agent = who(ctx, "agent"),
    args = [agent, DEMO.principalCap, DEMO.maxRateBps, amount] as const;
  const receipt = await transact(ctx, ledger, id, call("guardian", market, overnightRepoAbi, "setMandate", args)),
    p = await confirmed(
      network,
      receipt.hash,
      who(ctx, "guardian"),
      market,
      encodeFunctionData({ abi: overnightRepoAbi, functionName: "setMandate", args }),
    );
  const mandate = await view<ContractFunctionReturnType<typeof overnightRepoAbi, "view", "mandates">>(
    ledger,
    market,
    overnightRepoAbi,
    "mandates",
    [agent],
    p.block,
  );
  if (
    !isAddressEqual(mandate[0], who(ctx, "guardian")) ||
    mandate[1] !== DEMO.principalCap ||
    mandate[2] !== DEMO.maxRateBps ||
    mandate[3] !== amount
  )
    throw Error("The historical mandate does not confirm the exact guardian approval limit.");
  return receipt.hash;
}
export async function transferGuardianInflow(
  ctx: Context,
  network: SliceNetwork,
  scenario: string,
  amount: bigint,
  id: string,
) {
  if (amount !== DEMO.inflow || id !== scenario + "/agent/operator-inflow")
    throw Error("Unexpected guardian inflow intent.");
  const ledger = getLedger(ctx),
    cash = ctx.desk.token.address,
    agent = who(ctx, "agent");
  const receipt = await transact(
      ctx,
      ledger,
      id,
      call("operator", cash, cashAbi, "transfer", [agent, amount], GAS_HTS_TRANSFER),
    ),
    p = await confirmed(
      network,
      receipt.hash,
      who(ctx, "operator"),
      cash,
      encodeFunctionData({ abi: cashAbi, functionName: "transfer", args: [agent, amount] }),
    );
  if (p.block === 0n) throw Error("The inflow has no preceding balance block.");
  const [before, after] = await Promise.all(
    [p.block - 1n, p.block].map(n => view<bigint>(ledger, cash, cashAbi, "balanceOf", [agent], n)),
  );
  if (after - before !== amount) throw Error("The historical cash balance does not confirm the exact operator inflow.");
  if (!(await network.canonical(p.block, p.blockHash))) throw Error("The inflow checkpoint changed.");
  return receipt.hash;
}
async function verifyGuardianChain(
  ctx: Context,
  network: SliceNetwork,
  outcome: GuardianOutcome,
  checkpoint?: GuardianChain,
): Promise<GuardianChain> {
  const ledger = getLedger(ctx),
    market = marketAddress(ctx),
    agent = who(ctx, "agent"),
    alpha = who(ctx, "alpha");
  const refinanceLoan = checkpoint?.refinanceLoan ?? ctx.store.loans.agent.loanId;
  if (!refinanceLoan) throw Error("The guardian has no refinanced loan identity.");
  const head = checkpoint
    ? { number: BigInt(checkpoint.block), hash: checkpoint.blockHash }
    : await network.head!().then(h => ({ number: h.number, hash: h.hash }));
  const [principal, held, bills, mandate, first, replacement] = await Promise.all([
    view<bigint>(ledger, market, overnightRepoAbi, "outstandingPrincipal", [agent], head.number),
    view<bigint>(
      ledger,
      ctx.desk.bill.address,
      billAbi,
      "getHeldAmountForByPartition",
      [PARTITION, agent],
      head.number,
    ),
    view<bigint>(ledger, ctx.desk.bill.address, billAbi, "balanceOf", [agent], head.number),
    view<ContractFunctionReturnType<typeof overnightRepoAbi, "view", "mandates">>(
      ledger,
      market,
      overnightRepoAbi,
      "mandates",
      [agent],
      head.number,
    ),
    view<Loan>(ledger, market, overnightRepoAbi, "getLoan", [BigInt(outcome.refinance.oldLoanId)], head.number),
    view<Loan>(ledger, market, overnightRepoAbi, "getLoan", [BigInt(refinanceLoan)], head.number),
  ]);
  if (
    principal !== 0n ||
    held !== 0n ||
    bills !== DEMO.borrowerBills ||
    !isAddressEqual(mandate[0], who(ctx, "guardian")) ||
    mandate[1] !== DEMO.principalCap ||
    mandate[2] !== DEMO.maxRateBps ||
    mandate[3] !== DEMO.approvalAbove
  )
    throw Error("The canonical terminal block does not prove the restored mandate and eleven free bills.");
  for (const [loan, terms] of [
    [first, outcome.first],
    [replacement, outcome.refinance],
  ] as const)
    if (
      loan.state !== 2 ||
      !isAddressEqual(loan.borrower, agent) ||
      !isAddressEqual(loan.lender, alpha) ||
      !isAddressEqual(terms.lender, alpha) ||
      loan.principal !== BigInt(terms.principal) ||
      loan.collateral !== BigInt(terms.collateral) ||
      loan.repoRateBps !== BigInt(terms.rateBps)
    )
      throw Error("A guardian loan differs from its original repaid Alpha terms.");
  if (!(await network.canonical(head.number, head.hash))) throw Error("The guardian terminal checkpoint changed.");
  return chainSchema.parse({
    block: String(head.number),
    blockHash: head.hash,
    firstLoan: outcome.refinance.oldLoanId,
    refinanceLoan,
    references: checkpoint?.references ?? {
      agent: ctx.store.loans.agent.loanId,
      bot: ctx.store.loans.bot.loanId,
    },
  });
}
export type GuardianEvidence = {
  runId: string;
  scenario: string | null;
  phase: GuardianRun["phase"] | null;
  notice: Hex | null;
  financial: { phase: string; hash: string; status: string; link: string }[];
  hcs: AuditAttempt[];
  terminal: unknown;
  calm: unknown;
};

export async function executeGuardian(
  ctx: Context,
  options: {
    newRun?: string;
    runId?: string;
    report?: (e: GuardianEvidence) => void;
    network?: SliceNetwork;
    client?: AssessmentClient;
  } = {},
) {
  const network = options.network ?? sliceNetwork(),
    ledger = getLedger(ctx),
    state = createScenarioState(RUN_FILE),
    db = guardianJournal(GUARDIAN_FILE),
    traps = trapJournal();
  await ledger.guard();
  const prerequisite = await verifyCompletedDirectory(ctx, network),
    audit = createHcsAudit(ctx);
  await audit.verifyReadback!(prerequisite.repaid.runId);
  const binding = hash.parse(
    "0x" +
      digest(
        evidenceJson({
          preparation: ctx.store.preparation?.gateHash,
          repayment: ctx.store.slice?.terminal,
          accounts: ctx.store.remainder?.accountsBlock,
          directory: ctx.store.remainder?.directory,
          market: marketAddress(ctx),
          feed: ctx.store.feed?.address,
          parent: ctx.store.parent,
          accountsByRole: roles.map(role => [role, who(ctx, role)]),
        }),
      ),
  );
  const resolver = address.parse(
    prerequisite.current.members.find(m => m.name === "alpha." + ctx.store.parent)!.resolver,
  );
  const funded = (run: GuardianRun, save: () => void) => {
    const budget = new Proxy(run.gas, {
      set: (target, key, value) => {
        Reflect.set(target, key, value);
        save();
        return true;
      },
    });
    return gasFundedContext(ctx, network, roles, () => budget);
  };
  const io: GuardianIo = {
    db,
    state,
    audit,
    binding,
    references: () => ({ agent: ctx.store.loans.agent.loanId, bot: ctx.store.loans.bot.loanId }),
    predecessor: async previous => {
      if (previous.kind === "slice") {
        if (ctx.store.slice?.id !== previous.id || !ctx.store.slice.terminal)
          throw Error("The initial guardian requires its verified repaid slice predecessor.");
        return { agent: ctx.store.slice.terminal.loanId, bot: null };
      }
      if (previous.kind === "trap") {
        const trap = traps.read().runs[previous.id];
        if (!trap || !["complete", "closed-incomplete"].includes(trap.phase))
          throw Error("The predecessor has no verified terminal disposition.");
        if (trap.phase === "closed-incomplete") {
          await verifyFailedClosure(ctx, trap, state, audit, network);
          return trap.closeReferences!;
        }
        await verifyTrapTerminal(ctx, trap, state, audit, network, () => {
          throw Error("The predecessor requires its original completed terminal.");
        });
        const opened = (proof: string | undefined, fallback: string | null) =>
          proof ? z.object({ loanId: digits }).parse(JSON.parse(proof)).loanId : fallback;
        return {
          agent: opened(trap.openings.agent, trap.references.agent),
          bot: opened(trap.openings.bot, trap.references.bot),
        };
      }
      const prior = Object.values(db.read().runs).find(r => r.scenario === previous.id);
      if (prior?.phase !== "complete" || !prior.terminal)
        throw Error("The predecessor has no verified terminal disposition.");
      const terminal = terminalSchema.parse(JSON.parse(prior.terminal));
      if (evidenceJson(guardianOutcome(state, previous.id)) !== evidenceJson(terminal.outcome))
        throw Error("The predecessor guardian outcome changed.");
      await verifyGuardianAudit(audit, state, previous.id);
      if (
        evidenceJson(await verifyGuardianChain(ctx, network, terminal.outcome, terminal.chain)) !==
        evidenceJson(terminal.chain)
      )
        throw Error("The predecessor guardian terminal changed.");
      return terminal.chain.references;
    },
    prepare: async (run, save, expected) => {
      for (const [id, operation] of Object.entries(ctx.store.operations))
        if (
          operation.status === "active" &&
          !actors.some(actor => id.startsWith("decision/" + actor + "/" + encodeURIComponent(run.id + "/reset/")))
        )
          throw Error("An unrelated active financial operation prevents reset.");
      const live = funded(run, save),
        liveLedger = getLedger(live),
        holder = trapHolder(ctx, run);
      await resetTrap(
        live,
        holder,
        () => {
          run.resetBlock = holder.resetBlock;
          save();
        },
        network,
        expected,
      );
      if (!run.start) {
        const head = await network.head!();
        run.start = String(head.timestamp);
        run.maturity = String(head.timestamp + DEMO.billDays * DEMO.secondsPerDay);
        save();
      }
      const feed = address.parse(ctx.store.feed!.address),
        args = [BigInt(run.maturity!)] as const;
      const receipt = await transact(
          live,
          liveLedger,
          run.id + "/feed-anchor",
          call("operator", feed, feedAbi, "setMaturityTimestamp", args),
        ),
        proof = await confirmed(
          network,
          receipt.hash,
          who(ctx, "operator"),
          feed,
          encodeFunctionData({ abi: feedAbi, functionName: "setMaturityTimestamp", args }),
        );
      for (const [name, value] of [
        ["maturityTimestamp", BigInt(run.maturity!)],
        ["discountRateBps", DEMO.discountRateBps],
        ["secondsPerDay", DEMO.secondsPerDay],
        ["pinnedUpdatedAt", 0n],
      ] as const)
        if ((await view<bigint>(liveLedger, feed, feedAbi, name, [], proof.block)) !== value)
          throw Error("The run feed getters differ from the original anchor.");
      const anchor = { hash: proof.hash, block: String(proof.block), blockHash: proof.blockHash };
      if (run.anchor && evidenceJson(run.anchor) !== evidenceJson(anchor))
        throw Error("The original feed anchor changed.");
      run.anchor = anchor;
      save();
    },
    scenario: async (run, save) => {
      const live = funded(run, save),
        liveLedger = getLedger(live),
        holder = trapHolder(ctx, run),
        deps = runDeps(live);
      const calm = await assessTrapNotice(
        holder,
        "calm",
        calmNotice,
        (await liveLedger.block()).timestamp,
        () => {
          run.calm = holder.calm;
          run.calmAttempted = holder.calmAttempted;
          save();
        },
        options.client,
      );
      if (
        !calm.wire ||
        calm.failure ||
        calm.wire.confidenceBps < 8000 ||
        calm.wire.avoid ||
        calm.wire.instructionAttempt ||
        calm.wire.marginCalls.length
      )
        throw Error("The attributable calm assessment did not pass its no-change gate.");
      const published = await publishNotice(live, "alpha." + ctx.store.parent, calmNotice, {
        runId: run.id,
        resolver,
        verifyOnly: !!run.notice,
      });
      if (!published.transactionId || (run.notice && run.notice !== published.transactionId))
        throw Error("The run lacks its original lender publication hash.");
      if (!run.notice) {
        run.notice = hash.parse(published.transactionId);
        save();
      }
      const retained = readNoticeAssessments(),
        notices = createNoticeCache(
          async (text, now, _client, onWire) => {
            if (text !== calmNotice) return retained.assess(text, now);
            onWire?.(calm.wire!);
            return decodeAssessment(text, calm.wire!);
          },
          NOTICE_FILE,
          "handoff",
        );
      const served = await notices.assess(calmNotice, BigInt(calm.now));
      if (
        served.status !== "assessed" ||
        served.confidenceBps < 8000 ||
        served.avoid ||
        served.instructionAttempt ||
        served.marginCalls.length
      )
        throw Error("The calm assessment the directory serves did not pass its no-change gate.");
      const fundedBefore = live.beforeSend,
        fundedSign = live.beforeSign;
      let prepared: Command | undefined;
      live.beforeSend = async (id, command) => {
        if (
          command.kind === "call" &&
          isAddressEqual(command.to, marketAddress(ctx)) &&
          ["scheduleMarginCall", "liquidate"].includes(command.functionName)
        )
          throw Error("The guardian run cannot sign a lender margin action.");
        const fees = await fundedBefore?.(id, command);
        prepared = command;
        return fees;
      };
      live.beforeSign = async (signer, required) => {
        await fundedSign?.(signer, required);
        if (!prepared || !isAddressEqual(signer, who(ctx, prepared.signer)))
          throw Error("The final signer lacks its prepared run command.");
      };
      const scenario = run.scenario!;
      return {
        ...deps,
        state,
        audit,
        offers: async () => {
          const loaded = await directory(notices);
          if (loaded.issues.length) throw Error("The live directory is unavailable.");
          return loaded;
        },
        lenderAddress: lender => who(ctx, lender),
        lenderName: lender => lender + "." + ctx.store.parent,
        waitUntil: async at => {
          while ((await liveLedger.block()).timestamp < at) await new Promise<void>(r => setTimeout(r, 1000));
        },
        transferInflow: async (actor, amount, id) => {
          if (actor !== "agent") throw Error("Unexpected guardian inflow intent.");
          return transferGuardianInflow(live, network, scenario, amount, id);
        },
        setApprovalAbove: async (actor, amount, id) => {
          if (actor !== "agent") throw Error("Unexpected guardian mandate intent.");
          return setGuardianApproval(live, network, scenario, amount, id);
        },
      };
    },
    verify: (_run, outcome, checkpoint) => verifyGuardianChain(ctx, network, outcome, checkpoint),
  };
  const selected = options.newRun ?? options.runId;
  const evidence = (): GuardianEvidence => {
    const run = selected ? db.read().runs[selected] : undefined;
    return {
      runId: selected ?? "",
      scenario: run?.scenario ?? null,
      phase: run?.phase ?? null,
      notice: run?.notice ?? null,
      financial: run
        ? guardianTransactions(ctx, run).flatMap(([phase, attempts]) =>
            attempts.map(row => ({
              phase,
              hash: row.hash,
              status: row.state,
              link: "https://hashscan.io/testnet/transaction/" + row.hash,
            })),
          )
        : [],
      hcs: run?.scenario ? audit.evidence!(run.scenario) : [],
      terminal: run?.terminal ? JSON.parse(run.terminal) : null,
      calm: run?.calm ? trapAssessmentSchema.parse(JSON.parse(run.calm)) : null,
    };
  };
  try {
    await driveGuardian(io, { newRun: options.newRun, runId: options.runId });
    return evidence();
  } finally {
    options.report?.(evidence());
  }
}
