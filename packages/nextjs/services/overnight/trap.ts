import { verifyCompletedDirectory } from "../../scripts/remainder";
import { billAbi, cashAbi, feedAbi, stablecoinAbi } from "../repo/abi";
import { GAS_HTS_TRANSFER, GAS_ISSUE, PARTITION } from "../repo/constants";
import { overnightRepoAbi } from "./abi";
import { type AssessmentClient, assessAnnouncement, assessmentSchema, decodeAssessment } from "./assess";
import { type AuditPort, createHcsAudit } from "./audit";
import { digest, evidenceJson } from "./audit-wire";
import { decideBot, decideFloorRule } from "./bot";
import { journal } from "./journal";
import { type Command, type Context, call, getLedger, put, recorded, roleAccount, transact, view } from "./ledger";
import { createMarket } from "./market";
import { NOTICE_FILE, createNoticeCache, readNoticeAssessments } from "./notices";
import { observeMarket } from "./observation";
import { publishNotice, runDeps } from "./operator";
import { type Actor, DEMO, type Role, actors, alphaNotice, calmNotice, lenders, roles } from "./params";
import { decidePolicy, interest } from "./policy";
import { directory } from "./public-runtime";
import { RUN_FILE, type RunState, createScenarioState, savedInput } from "./run-state";
import { type ScenarioDeps, runTrap } from "./scenario";
import { type SliceNetwork, gasFundedContext, sliceNetwork } from "./slice";
import Anthropic from "@anthropic-ai/sdk";
import {
  type Address,
  type ContractFunctionReturnType,
  type Hex,
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  isAddressEqual,
  toEventSelector,
} from "viem";
import { z } from "zod/v4";

const address = z.custom<Address>(v => typeof v === "string" && /^0x[0-9a-f]{40}$/i.test(v));
const hex = z.custom<Hex>(v => typeof v === "string" && /^0x(?:[0-9a-f]{2})*$/i.test(v));
const hash = z.custom<Hex>(v => typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v));
const digits = z.string().regex(/^(0|[1-9][0-9]*)$/);
const block = z.strictObject({ number: digits, hash });
const effect = z.strictObject({
  signer: z.enum([...roles, "operator"]),
  to: address,
  data: hex,
  before: z.strictObject({ token: address, account: address, balance: digits }).optional(),
});
const runSchema = z.strictObject({
  id: z.uuid(),
  predecessor: z.string().min(1),
  binding: hash,
  phase: z.enum(["preparing", "running", "closing", "closed-incomplete", "complete"]),
  references: z.strictObject({ agent: digits.nullable(), bot: digits.nullable() }),
  start: digits.nullable(),
  clockVersion: z.literal(2).optional(),
  effectiveAt: digits.nullable().optional(),
  maturity: digits.nullable(),
  reset: z.record(z.string(), effect),
  closeReset: z.record(z.string(), effect).default({}),
  closeReferences: z.strictObject({ agent: digits.nullable(), bot: digits.nullable() }).nullable().default(null),
  closeBlock: block.nullable().default(null),
  gas: z.record(z.string(), z.strictObject({ address, required: digits, amount: digits })),
  resetBlock: block.nullable(),
  anchor: z.strictObject({ hash, block: digits, blockHash: hash }).nullable(),
  calm: z.string().nullable(),
  calmAttempted: z.boolean().default(false),
  preview: z.string().nullable().default(null),
  assessment: z.string().nullable(),
  assessmentAttempted: z.boolean(),
  notice: hash.nullable(),
  gap: z.string().nullable(),
  terminal: z.string().nullable(),
  terminalCandidate: z.string().nullable().default(null),
  closure: z.string().nullable(),
  closureIntent: z.string().nullable().default(null),
  openings: z.partialRecord(z.enum(actors), z.string()).default({}),
  gaps: z.array(z.string()).default([]),
});
export type TrapRun = z.infer<typeof runSchema>;
export const TRAP_FILE = ".overnight-trap.json";
export function trapJournal(file = TRAP_FILE) {
  return journal(
    file,
    z.strictObject({ v: z.literal(1), current: z.uuid().nullable(), runs: z.record(z.uuid(), runSchema) }),
    () => ({ v: 1 as const, current: null, runs: {} }),
  );
}
export function newTrapRun(ctx: Context, id: string, predecessor: string, binding: Hex): TrapRun {
  return runSchema.parse({
    id,
    predecessor,
    binding,
    phase: "preparing",
    references: {
      agent: ctx.store.loans.agent.loanId,
      bot: ctx.store.loans.bot.loanId,
    },
    start: null,
    clockVersion: 2,
    effectiveAt: null,
    maturity: null,
    reset: {},
    gas: {},
    resetBlock: null,
    anchor: null,
    calm: null,
    assessment: null,
    assessmentAttempted: false,
    notice: null,
    gap: null,
    terminal: null,
    closure: null,
  });
}
type Loan = ContractFunctionReturnType<typeof overnightRepoAbi, "view", "getLoan">;
export function trapEffectiveAt(run: TrapRun): bigint {
  if (run.start === null) throw Error("The run has no original clock.");
  if (run.maturity !== String(BigInt(run.start) + DEMO.billDays * DEMO.secondsPerDay))
    throw Error("The run's original clock has an inconsistent maturity.");
  if (run.clockVersion === undefined) {
    if (run.effectiveAt !== undefined) throw Error("A legacy clock cannot acquire a different deadline.");
    return BigInt(run.start) + DEMO.marginCallLeadSeconds;
  }
  if (run.effectiveAt !== String(BigInt(run.start) + DEMO.trapMarginCallLeadSeconds))
    throw Error("The run's original clock lacks its exact saved deadline.");
  return BigInt(run.effectiveAt);
}
const who = (ctx: Context, role: Role | "operator") =>
  role === "operator" ? ctx.operator.account.address : address.parse(roleAccount(ctx, role).address);
const marketAddress = (ctx: Context) => address.parse(ctx.store.market!.address);
const identification = z.string().regex(/^[a-zA-Z0-9_.:-]{1,200}$/);
const modelReceipt = z.object({
  id: identification,
  model: identification,
  usage: z.object({
    iterations: z
      .array(
        z.discriminatedUnion("type", [
          z.object({ type: z.literal("message"), model: identification.nullable().optional() }),
          z.object({ type: z.literal("compaction") }),
          z.object({ type: z.literal("advisor_message") }),
          z.object({ type: z.literal("fallback_message"), model: identification }),
        ]),
      )
      .nullable(),
  }),
});
export const trapAssessmentSchema = z.strictObject({
  notice: z.string(),
  now: digits,
  responseId: identification,
  responseModel: identification,
  servedModel: identification,
  fallback: z.boolean(),
  elapsedMs: z.number().int().nonnegative(),
  wire: assessmentSchema.nullable(),
  failure: z.enum(["refused", "parse-error"]).nullable(),
  reason: z.string(),
});
export async function assessTrapNotice(
  run: TrapRun,
  kind: "calm" | "assessment",
  notice: string,
  now: bigint,
  save: () => void,
  client?: AssessmentClient,
) {
  const pending = kind === "calm" ? "calmAttempted" : "assessmentAttempted";
  if (run[kind]) {
    const saved = trapAssessmentSchema.parse(JSON.parse(run[kind]!));
    if (saved.notice !== notice) throw Error("The model response belongs to a different original notice.");
    return saved;
  }
  if (run[pending])
    throw Error("The original paid model request has an unconfirmed response. Preserve its pending marker.");
  if (!client) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw Error("The demo requires its configured model API key.");
    client = new Anthropic({ apiKey, maxRetries: 0, logLevel: "off" });
  }
  const sdk = client;
  let response: unknown,
    wire: z.infer<typeof assessmentSchema> | null = null;
  run[pending] = true;
  save();
  const started = performance.now();
  const assessment = await assessAnnouncement(
    notice,
    now,
    {
      beta: {
        messages: {
          create: async params => {
            response = await sdk.beta.messages.create(params);
            return response;
          },
        },
      },
    },
    value => {
      wire = value;
    },
  );
  const received = modelReceipt.safeParse(response);
  if (!received.success)
    throw Error("The original paid model response is not attributable. Preserve its pending marker.");
  const fallback = received.data.usage.iterations?.findLast(row => row.type === "fallback_message");
  const saved = trapAssessmentSchema.parse({
    notice,
    now: String(now),
    responseId: received.data.id,
    responseModel: received.data.model,
    servedModel: fallback?.model ?? received.data.model,
    fallback: !!fallback,
    elapsedMs: Math.round(performance.now() - started),
    wire,
    failure: assessment.status === "assessed" ? null : assessment.status,
    reason: assessment.reason,
  });
  run[kind] = evidenceJson(saved);
  save();
  return saved;
}

export function cureGap(
  debt: bigint,
  price8: bigint,
  collateral: bigint,
  cash: bigint,
  free: bigint,
  cashScale: bigint,
) {
  if (debt <= 0n || price8 <= 0n || collateral <= 0n || cash < 0n || free < 0n || cashScale <= 0n)
    throw Error("A cure proof requires a positive live debt, price and collateral.");
  const maxSafeDebt = (DEMO.marginThresholdBps * price8 * collateral - 1n) / (cashScale * 10_000n);
  const gap8 = (debt - maxSafeDebt - cash) * cashScale - free * price8;
  if (gap8 <= 0n) throw Error("The observed borrower can cover the margin call.");
  return { maxSafeDebt, gap8 };
}

const openingProofSchema = z.strictObject({
  loanId: digits,
  requestId: digits,
  holdId: digits,
  hash,
  block: digits,
  blockHash: hash,
  openedAt: digits,
  principal: digits,
  collateral: digits,
  rateBps: digits,
  floorBps: digits,
  termDays: digits,
});
export type TrapOpening = z.infer<typeof openingProofSchema>;
export async function ownedTrapOpening(
  ctx: Context,
  run: TrapRun,
  state: RunState,
  actor: Actor,
  network: SliceNetwork,
): Promise<TrapOpening> {
  if (!run.start) throw Error("The trap has no original clock.");
  const prefix = run.id + "/" + actor + "-open",
    lender = actor === "bot" ? "alpha" : "beta";
  const jobs = Object.entries(state.read().jobs).filter(
    ([id, j]) =>
      (id === prefix || id.startsWith(prefix + "/retry-")) &&
      j.done &&
      !j.outcome?.error &&
      j.outcome?.lenderDecision?.reason === "accepted",
  );
  if (jobs.length !== 1) throw Error("The run lacks one original accepted opening for this borrower.");
  const [jobId, job] = jobs[0];
  if (!job.verified) throw Error("The opening lacks its original fresh revalidation.");
  const input = savedInput(JSON.parse(job.verified).decision.inputs),
    accepted = job.outcome!.lenderDecision!;
  const decision = (actor === "agent" ? decidePolicy : decideBot)(input),
    action = decision.action;
  if (
    action.type !== "borrow" ||
    job.actor !== actor ||
    job.requirement?.lenderName !== lender + "." + ctx.store.parent ||
    !isAddressEqual(input.borrower, who(ctx, actor)) ||
    !isAddressEqual(input.market, marketAddress(ctx)) ||
    input.nextInflow?.at !== BigInt(run.start) + DEMO.inflowDays * DEMO.secondsPerDay ||
    action.quote.name !== lender + "." + ctx.store.parent ||
    !isAddressEqual(action.quote.lender, who(ctx, lender)) ||
    accepted.signer !== lender ||
    accepted.name !== action.quote.name ||
    accepted.requestedFloorBps !== String(action.quote.floorBps) ||
    accepted.rateBps === null ||
    BigInt(accepted.rateBps) > action.quote.rateBps ||
    evidenceJson(job.requirement?.trap) !==
      evidenceJson({
        lender: who(ctx, "alpha"),
        name: "alpha." + ctx.store.parent,
        notice: alphaNotice(BigInt(run.start), "L3", trapEffectiveAt(run)),
        threshold: String(DEMO.marginThresholdBps),
        at: String(trapEffectiveAt(run)),
      }) ||
    evidenceJson(decision) !== evidenceJson(JSON.parse(job.verified ?? job.first).decision)
  )
    throw Error("The original opening decision differs from this actor, lender or horizon.");
  const ledger = getLedger(ctx),
    found: TrapOpening[] = [];
  const fill =
    ctx.store.transactions["market/decision/" + actor + "/" + encodeURIComponent(jobId) + "/settle/fill"]?.at(-1);
  if (!fill || fill.state !== "success" || !job.outcome!.tx.includes(fill.hash))
    throw Error("The original accepted fill checkpoint is missing.");
  for (const candidate of [fill.hash]) {
    const txHash = hash.parse(candidate),
      receipt = await ledger.receipt(txHash);
    if (receipt.hash !== txHash || receipt.status !== "success")
      throw Error("The opening contains an unconfirmed successful effect.");
    for (const log of receipt.logs) {
      if (
        !isAddressEqual(log.address, marketAddress(ctx)) ||
        log.topics[0] !== toEventSelector("LoanOpened(uint256,uint256,address)")
      )
        continue;
      const event = decodeEventLog({ abi: overnightRepoAbi, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
      if (event.eventName !== "LoanOpened" || !isAddressEqual(event.args.lender, who(ctx, lender)))
        throw Error("The fill event names an unrelated lender.");
      const proof = await network.proof(txHash),
        q = action.quote;
      if (
        proof.status !== "success" ||
        !isAddressEqual(proof.from, who(ctx, lender)) ||
        !isAddressEqual(proof.to, marketAddress(ctx)) ||
        proof.value !== 0n ||
        proof.data.toLowerCase() !==
          encodeFunctionData({
            abi: overnightRepoAbi,
            functionName: "fillRequest",
            args: [event.args.requestId, BigInt(accepted.rateBps!)],
          }).toLowerCase()
      )
        throw Error("The fill transaction differs from the original lender acceptance.");
      const [loan, request, head] = await Promise.all([
        view<Loan>(ledger, marketAddress(ctx), overnightRepoAbi, "getLoan", [event.args.loanId], proof.block),
        view<ContractFunctionReturnType<typeof overnightRepoAbi, "view", "getRequest">>(
          ledger,
          marketAddress(ctx),
          overnightRepoAbi,
          "getRequest",
          [event.args.requestId],
          proof.block,
        ),
        network.head!(proof.block),
      ]);
      if (
        loan.state !== 1 ||
        request.state !== 2 ||
        !isAddressEqual(loan.borrower, who(ctx, actor)) ||
        !isAddressEqual(request.borrower, who(ctx, actor)) ||
        !isAddressEqual(loan.lender, who(ctx, lender)) ||
        !isAddressEqual(request.lender, loan.lender) ||
        request.holdId !== loan.holdId ||
        request.principal !== q.principal ||
        request.collateral !== q.collateral ||
        request.thresholdFloorBps !== q.floorBps ||
        request.termDays !== q.termDays ||
        loan.principal !== q.principal ||
        loan.collateral !== q.collateral ||
        loan.repoRateBps !== BigInt(accepted.rateBps!) ||
        loan.thresholdFloorBps !== q.floorBps ||
        loan.termDays !== q.termDays ||
        loan.openedAt !== head.timestamp ||
        head.timestamp < BigInt(run.start) ||
        head.timestamp >= input.nextInflow!.at ||
        head.hash !== proof.blockHash ||
        !(await network.canonical(proof.block, proof.blockHash))
      )
        throw Error("The original fill block does not prove its borrower, hold and quoted loan.");
      found.push({
        loanId: String(event.args.loanId),
        requestId: String(event.args.requestId),
        holdId: String(loan.holdId),
        hash: txHash,
        block: String(proof.block),
        blockHash: proof.blockHash,
        openedAt: String(loan.openedAt),
        principal: String(loan.principal),
        collateral: String(loan.collateral),
        rateBps: String(loan.repoRateBps),
        floorBps: String(loan.thresholdFloorBps),
        termDays: String(loan.termDays),
      });
    }
  }
  if (found.length !== 1) throw Error("The run requires exactly one original fill event for this borrower.");
  const original = openingProofSchema.parse(found[0]);
  if (run.openings[actor] && run.openings[actor] !== evidenceJson(original))
    throw Error("The original run's fill proof changed.");
  return original;
}

export async function verifyTrapAudit(audit: AuditPort, state: RunState, runId: string) {
  if (!audit.evidence || !audit.verifyReadback) throw Error("The trap requires physical HCS readback.");
  const saved = state.read(),
    expected: string[] = [runId + "/terminal"];
  for (const name of ["bot-open", "agent-open", "bot-margin", "agent-safe"]) {
    const jobs = Object.entries(saved.jobs).filter(
      ([id, j]) =>
        (id === runId + "/" + name || id.startsWith(runId + "/" + name + "/retry-")) &&
        j.done &&
        !j.outcome?.error &&
        (name.endsWith("-open")
          ? j.outcome?.lenderDecision?.reason === "accepted"
          : j.outcome?.reason != "revalidation-changed" && j.outcome?.reason !== "scenario-precondition"),
    );
    if (jobs.length !== 1) throw Error("The terminal trap lacks an original completed decision phase.");
  }
  for (const id of ["bot/pay-payroll", "agent/pay-payroll", "bot/schedule-margin", "bot/liquidate"])
    if (!saved.steps[runId + "/" + id]?.done)
      throw Error("The terminal trap lacks an original confirmed financial phase.");
  for (const [id, job] of Object.entries(saved.jobs).filter(([id]) => id.startsWith(runId + "/"))) {
    if (job.verified || job.outcome || job.done || job.attempt) expected.push(id + "/decision");
    for (let i = 0; i < job.attempt + (job.done ? 1 : 0); i++) expected.push(id + "/outcome/" + i);
  }
  for (const [id, step] of Object.entries(saved.steps).filter(([id]) => id.startsWith(runId + "/"))) {
    if (step.done) expected.push(id + "/confirmed");
    for (let i = 0; i < step.attempt; i++) expected.push(id + "/failed/" + i);
  }
  const rows = audit.evidence(runId);
  for (const phase of expected) {
    const chunks = rows.filter(row => row.phase === phase);
    if (
      !chunks.length ||
      chunks.some(
        row => !chunks.some(ack => ack.chunk === row.chunk && ack.status === "success" && ack.sequence && ack.topicId),
      )
    )
      throw Error("The run lacks a physical HCS acknowledgement for an original phase.");
  }
  if (rows.some(row => row.status === "queued" || row.status === "unconfirmed"))
    throw Error("The run still has uncertain HCS attempts.");
  await audit.verifyReadback(runId);
  return rows;
}

function resetAbi(ctx: Context, to: Address) {
  if (isAddressEqual(to, ctx.desk.token.address)) return cashAbi;
  if (isAddressEqual(to, ctx.desk.bill.address)) return billAbi;
  if (isAddressEqual(to, ctx.desk.stablecoin.address)) return stablecoinAbi;
  if (isAddressEqual(to, marketAddress(ctx))) return overnightRepoAbi;
  throw Error("The reset command targets an unrelated contract.");
}
export async function applyResetEffect(ctx: Context, run: TrapRun, key: string, network: SliceNetwork) {
  const saved = run.reset[key],
    ledger = getLedger(ctx);
  const resetPrefix = run.id + (run.phase === "closing" ? "/close-reset/" : "/reset/");
  if (!saved || !key.startsWith(resetPrefix)) throw Error("The original reset intent is missing.");
  const abi = resetAbi(ctx, saved.to),
    decoded = decodeFunctionData({ abi, data: saved.data });
  const suffix = key.slice(resetPrefix.length),
    args = decoded.args ?? [];
  const matches = (value: unknown, expected: Address) =>
    typeof value === "string" && /^0x[0-9a-f]{40}$/i.test(value) && isAddressEqual(value as Address, expected);
  const actor = actors.find(a => suffix.endsWith("/" + a)),
    account = actor ? who(ctx, actor) : undefined;
  let allowed = false;
  if (actor && account && saved.before && matches(saved.before.account, account)) {
    const balance = BigInt(saved.before.balance);
    if (
      suffix === "cash/" + actor &&
      decoded.functionName === "transfer" &&
      isAddressEqual(saved.to, ctx.desk.token.address) &&
      isAddressEqual(saved.before.token, ctx.desk.token.address)
    ) {
      const deficit = DEMO.borrowerCash - balance;
      allowed =
        deficit !== 0n &&
        saved.signer === (deficit > 0n ? "operator" : actor) &&
        matches(args[0], deficit > 0n ? account : who(ctx, "operator")) &&
        args[1] === (deficit > 0n ? deficit : -deficit);
    }
    if (
      suffix === "debt-funding/" + actor &&
      decoded.functionName === "transfer" &&
      saved.signer === "operator" &&
      isAddressEqual(saved.to, ctx.desk.token.address) &&
      isAddressEqual(saved.before.token, ctx.desk.token.address) &&
      matches(args[0], account) &&
      typeof args[1] === "bigint" &&
      args[1] > 0n &&
      run.references[actor]
    ) {
      const loan = await view<Loan>(ledger, marketAddress(ctx), overnightRepoAbi, "getLoan", [
        BigInt(run.references[actor]!),
      ]);
      allowed =
        isAddressEqual(loan.borrower, account) &&
        balance + args[1] <= loan.principal + interest(loan.principal, loan.repoRateBps, loan.termDays) + 1n;
    }
    if (
      suffix === "bills/" + actor &&
      decoded.functionName === "issue" &&
      saved.signer === "operator" &&
      isAddressEqual(saved.to, ctx.desk.bill.address) &&
      isAddressEqual(saved.before.token, ctx.desk.bill.address)
    )
      allowed =
        balance < DEMO.borrowerBills &&
        matches(args[0], account) &&
        args[1] === DEMO.borrowerBills - balance &&
        args[2] === "0x";
  }
  for (const lender of lenders)
    if (suffix === "lender/" + lender && saved.before && decoded.functionName === "mint")
      allowed =
        saved.signer === "operator" &&
        isAddressEqual(saved.to, ctx.desk.stablecoin.address) &&
        isAddressEqual(saved.before.token, ctx.desk.token.address) &&
        matches(saved.before.account, who(ctx, lender)) &&
        matches(args[0], who(ctx, lender)) &&
        BigInt(saved.before.balance) < DEMO.lenderCash &&
        args[1] === DEMO.lenderCash - BigInt(saved.before.balance);
  for (const a of actors) {
    if (suffix === "mandate/" + a && decoded.functionName === "setMandate")
      allowed =
        saved.signer === "guardian" &&
        isAddressEqual(saved.to, marketAddress(ctx)) &&
        matches(args[0], who(ctx, a)) &&
        args[1] === DEMO.principalCap &&
        args[2] === DEMO.maxRateBps &&
        args[3] === DEMO.approvalAbove;
    for (const lender of lenders)
      if (suffix === "allow/" + a + "/" + lender && decoded.functionName === "setLenderAllowed")
        allowed =
          saved.signer === "guardian" &&
          isAddressEqual(saved.to, marketAddress(ctx)) &&
          matches(args[0], who(ctx, a)) &&
          matches(args[1], who(ctx, lender)) &&
          args[2] === true;
    if (suffix === "reclaim/" + a && decoded.functionName === "reclaimHoldByPartition" && run.references[a]) {
      const identifier = z
        .object({ partition: z.literal(PARTITION), tokenHolder: address, holdId: z.bigint() })
        .parse(args[0]);
      const loan = await view<Loan>(ledger, marketAddress(ctx), overnightRepoAbi, "getLoan", [
        BigInt(run.references[a]!),
      ]);
      allowed =
        saved.signer === a &&
        isAddressEqual(saved.to, ctx.desk.bill.address) &&
        matches(identifier.tokenHolder, who(ctx, a)) &&
        isAddressEqual(loan.borrower, who(ctx, a)) &&
        [2, 3].includes(loan.state) &&
        identifier.holdId === loan.holdId;
    }
  }
  if (!allowed) throw Error("The original reset intent exceeds its actor, recipient or action scope.");
  const known = await recorded(ctx, ledger, key);
  if (!known && actor && (suffix.startsWith("cash/") || suffix.startsWith("bills/"))) {
    const [principal, held] = await Promise.all([
      view<bigint>(ledger, marketAddress(ctx), overnightRepoAbi, "outstandingPrincipal", [who(ctx, actor)]),
      view<bigint>(ledger, ctx.desk.bill.address, billAbi, "getHeldAmountForByPartition", [PARTITION, who(ctx, actor)]),
    ]);
    if (principal !== 0n || held !== 0n) throw Error("A reset cannot replenish an unsettled borrower.");
  }
  if (!known && actor && suffix.startsWith("debt-funding/")) {
    const loan = await view<Loan>(ledger, marketAddress(ctx), overnightRepoAbi, "getLoan", [
      BigInt(run.references[actor]!),
    ]);
    if (loan.state !== 1 || !lenders.some(l => isAddressEqual(loan.lender, who(ctx, l))))
      throw Error("Reset debt funding requires its original open owned loan.");
  }
  if (!known && saved.before) {
    const height = await ledger.block();
    const balance = await view<bigint>(
      ledger,
      saved.before.token,
      isAddressEqual(saved.before.token, ctx.desk.bill.address) ? billAbi : cashAbi,
      "balanceOf",
      [saved.before.account],
      height.number,
    );
    if (balance !== BigInt(saved.before.balance))
      throw Error("The original reset balance changed before its transfer.");
  }
  const receipt =
    known ??
    (await transact(
      ctx,
      ledger,
      key,
      call(
        saved.signer,
        saved.to,
        abi,
        decoded.functionName,
        decoded.args ?? [],
        decoded.functionName === "issue"
          ? GAS_ISSUE
          : decoded.functionName === "transfer"
            ? GAS_HTS_TRANSFER
            : undefined,
      ),
    ));
  const proof = await network.proof(receipt.hash);
  if (
    proof.status !== "success" ||
    proof.hash !== receipt.hash ||
    !isAddressEqual(proof.from, who(ctx, saved.signer)) ||
    !isAddressEqual(proof.to, saved.to) ||
    proof.data.toLowerCase() !== saved.data.toLowerCase() ||
    proof.value !== 0n ||
    !(await network.canonical(proof.block, proof.blockHash))
  )
    throw Error("The canonical reset receipt differs from its original intent.");
  return receipt;
}

export async function resetTrap(
  ctx: Context,
  original: TrapRun,
  persist: () => void,
  network: SliceNetwork,
  expectedReferences: TrapRun["references"],
) {
  const run =
    original.phase === "closing"
      ? {
          ...original,
          reset: original.closeReset,
          references: original.closeReferences!,
          resetBlock: original.closeBlock,
        }
      : original;
  if (!run.references || evidenceJson(run.references) !== evidenceJson(expectedReferences))
    throw Error("The reset requires the original admitted predecessor or closing loan proofs.");
  const save = () => {
    if (original.phase === "closing") {
      original.closeReset = run.reset;
      original.closeReferences = run.references;
      original.closeBlock = run.resetBlock;
    }
    persist();
  };
  if (!["preparing", "closing"].includes(run.phase))
    throw Error("Reset requires its persisted preparing or closing intent.");
  for (const actor of actors) {
    const tracked = ctx.store.loans[actor];
    const owned = (id: string) =>
      [run.id, run.predecessor].some(
        owner =>
          id.startsWith("decision/" + actor + "/" + encodeURIComponent(owner + "/")) ||
          id.startsWith("payable/" + actor + "/" + encodeURIComponent(owner + "/")),
      );
    if (
      (tracked.opening && !owned(tracked.opening.id)) ||
      (tracked.adjustment && !owned(tracked.adjustment.id)) ||
      ((tracked.requestId !== null || tracked.holdId !== null) && !tracked.opening) ||
      tracked.loanId !== run.references[actor]
    )
      throw Error("A foreign financial intent or loan reference prevents reset.");
  }
  const ledger = getLedger(ctx),
    market = marketAddress(ctx),
    port = createMarket(ctx);
  const amount = async (token: Address, account: Address) =>
    view<bigint>(ledger, token, isAddressEqual(token, ctx.desk.bill.address) ? billAbi : cashAbi, "balanceOf", [
      account,
    ]);
  const step = async (suffix: string, command: Command, before?: z.infer<typeof effect>["before"]) => {
    const key = run.id + (run.phase === "closing" ? "/close-reset/" : "/reset/") + suffix;
    if (command.kind !== "call") throw Error("Reset accepts only bounded contract calls.");
    if (!run.reset[key]) {
      run.reset[key] = {
        signer: command.signer,
        to: command.to,
        data: encodeFunctionData({ abi: command.abi, functionName: command.functionName, args: command.args }),
        ...(before ? { before } : {}),
      };
      save();
    }
    return applyResetEffect(ctx, run, key, network);
  };
  for (const key of Object.keys(run.reset)) await applyResetEffect(ctx, run, key, network);
  for (const actor of actors) {
    const tracked = ctx.store.loans[actor],
      borrower = who(ctx, actor);
    const opening = tracked.opening ? structuredClone(tracked.opening) : null;
    const owned = (id: string) =>
      [run.id, run.predecessor].some(
        owner =>
          id.startsWith("decision/" + actor + "/" + encodeURIComponent(owner + "/")) ||
          id.startsWith("payable/" + actor + "/" + encodeURIComponent(owner + "/")),
      );
    if (
      (opening && !owned(opening.id)) ||
      (tracked.adjustment && !owned(tracked.adjustment.id)) ||
      ((tracked.requestId !== null || tracked.holdId !== null) && !opening)
    )
      throw Error("A foreign financial intent prevents this reset.");
    if (tracked.opening || tracked.adjustment || tracked.requestId !== null) {
      const adjustment = tracked.adjustment;
      if (adjustment?.kind === "repay" && adjustment.loanId && adjustment.id.startsWith("decision/" + actor + "/"))
        await port.execute(
          actor,
          { type: "repay", loanId: BigInt(adjustment.loanId), amount: BigInt(adjustment.amount) },
          decodeURIComponent(adjustment.id.slice(("decision/" + actor + "/").length)),
        );
      else await port.execute(actor, { type: "wait" });
      if (tracked.loanId !== run.references[actor]) {
        if (!opening || !tracked.loanId) throw Error("The recovered opening lacks its original loan identity.");
        const recovered = await view<Loan>(ledger, market, overnightRepoAbi, "getLoan", [BigInt(tracked.loanId)]);
        if (
          !isAddressEqual(recovered.borrower, borrower) ||
          !isAddressEqual(recovered.lender, opening.lender) ||
          recovered.collateral !== BigInt(opening.collateral) ||
          recovered.principal !== BigInt(opening.principal) ||
          recovered.repoRateBps !== BigInt(opening.rate) ||
          recovered.thresholdFloorBps !== BigInt(opening.floorBps)
        )
          throw Error("The recovered loan differs from the original owned opening.");
        run.references[actor] = tracked.loanId;
        save();
      }
    }
    const id = tracked.loanId;
    if (id !== null) {
      if (run.references[actor] !== id)
        throw Error("The reset encountered a loan outside its original actor reference.");
      const loan = await view<Loan>(ledger, market, overnightRepoAbi, "getLoan", [BigInt(id)]);
      if (
        !isAddressEqual(loan.borrower, borrower) ||
        !lenders.some(role => isAddressEqual(loan.lender, who(ctx, role)))
      )
        throw Error("The reset loan is not owned by the configured demo borrower and lender.");
      if (loan.state === 1) {
        const height = await ledger.block();
        const [debt, position, balance] = await Promise.all([
          view<readonly [bigint, bigint, bigint]>(
            ledger,
            market,
            overnightRepoAbi,
            "debtOf",
            [BigInt(id)],
            height.number,
          ),
          view<ContractFunctionReturnType<typeof overnightRepoAbi, "view", "position">>(
            ledger,
            market,
            overnightRepoAbi,
            "position",
            [BigInt(id)],
            height.number,
          ),
          view<bigint>(ledger, ctx.desk.token.address, cashAbi, "balanceOf", [borrower], height.number),
        ]);
        const ceiling = debt[2] + interest(loan.principal, loan.repoRateBps, position.termRemainingDays) + 1n;
        if (balance < ceiling) {
          const operatorBalance = await amount(ctx.desk.token.address, who(ctx, "operator"));
          if (operatorBalance < ceiling - balance)
            throw Error("The operator cannot cover the explicit reset repayment deficit.");
          await step(
            "debt-funding/" + actor,
            call("operator", ctx.desk.token.address, cashAbi, "transfer", [borrower, ceiling - balance]),
            { token: ctx.desk.token.address, account: borrower, balance: String(balance) },
          );
        }
        const base = run.id + (run.phase === "closing" ? "/close-reset/repay/" : "/reset/repay/") + actor;
        let operation = base;
        for (let retry = 1; port.operationStatus(actor, operation) === "cancelled"; retry++)
          operation = base + "/retry-" + retry;
        await port.execute(actor, { type: "repay", loanId: BigInt(id), amount: debt[2] }, operation);
      } else if (loan.state !== 2 && loan.state !== 3) throw Error("The reset loan state is unavailable.");
      const identifier = { partition: PARTITION, tokenHolder: borrower, holdId: loan.holdId };
      const hold = await view<ContractFunctionReturnType<typeof billAbi, "view", "getHoldForByPartition">>(
        ledger,
        ctx.desk.bill.address,
        billAbi,
        "getHoldForByPartition",
        [identifier],
      );
      if (hold[0] > 0n) {
        if (
          !isAddressEqual(hold[2], market) ||
          !isAddressEqual(hold[3], loan.lender) ||
          hold[0] !== loan.collateral ||
          (await ledger.block()).timestamp <= hold[1]
        )
          throw Error("The settled loan has an unrelated or unexpired hold.");
        await step(
          "reclaim/" + actor,
          call(actor, ctx.desk.bill.address, billAbi, "reclaimHoldByPartition", [identifier]),
        );
      }
    }
    const [principal, held] = await Promise.all([
      view<bigint>(ledger, market, overnightRepoAbi, "outstandingPrincipal", [borrower]),
      view<bigint>(ledger, ctx.desk.bill.address, billAbi, "getHeldAmountForByPartition", [PARTITION, borrower]),
    ]);
    if (principal !== 0n || held !== 0n)
      throw Error("Reset cannot replenish an account with outstanding debt or held bills.");
    const balance = await amount(ctx.desk.token.address, borrower);
    if (balance !== DEMO.borrowerCash) {
      const deficit = DEMO.borrowerCash - balance;
      await step(
        "cash/" + actor,
        call(deficit > 0n ? "operator" : actor, ctx.desk.token.address, cashAbi, "transfer", [
          deficit > 0n ? borrower : who(ctx, "operator"),
          deficit > 0n ? deficit : -deficit,
        ]),
        { token: ctx.desk.token.address, account: borrower, balance: String(balance) },
      );
    }
    const free = await amount(ctx.desk.bill.address, borrower);
    if (free > DEMO.borrowerBills) throw Error("Reset cannot silently discard surplus borrower bills.");
    if (free < DEMO.borrowerBills)
      await step(
        "bills/" + actor,
        call("operator", ctx.desk.bill.address, billAbi, "issue", [borrower, DEMO.borrowerBills - free, "0x"]),
        { token: ctx.desk.bill.address, account: borrower, balance: String(free) },
      );
    const mandate = await view<ContractFunctionReturnType<typeof overnightRepoAbi, "view", "mandates">>(
      ledger,
      market,
      overnightRepoAbi,
      "mandates",
      [borrower],
    );
    if (!isAddressEqual(mandate[0], who(ctx, "guardian"))) throw Error("The original borrower guardian changed.");
    if (mandate[1] !== DEMO.principalCap || mandate[2] !== DEMO.maxRateBps || mandate[3] !== DEMO.approvalAbove)
      await step(
        "mandate/" + actor,
        call("guardian", market, overnightRepoAbi, "setMandate", [
          borrower,
          DEMO.principalCap,
          DEMO.maxRateBps,
          DEMO.approvalAbove,
        ]),
      );
    for (const lender of lenders)
      if (!(await view<boolean>(ledger, market, overnightRepoAbi, "lenderAllowed", [borrower, who(ctx, lender)])))
        await step(
          "allow/" + actor + "/" + lender,
          call("guardian", market, overnightRepoAbi, "setLenderAllowed", [borrower, who(ctx, lender), true]),
        );
  }
  for (const lender of lenders) {
    const account = who(ctx, lender),
      balance = await amount(ctx.desk.token.address, account);
    if (balance < DEMO.lenderCash)
      await step(
        "lender/" + lender,
        call("operator", ctx.desk.stablecoin.address, stablecoinAbi, "mint", [account, DEMO.lenderCash - balance]),
        { token: ctx.desk.token.address, account, balance: String(balance) },
      );
  }
  const head = await network.head!();
  await verifyResetTargets(ctx, network, { number: String(head.number), hash: head.hash });
  if (!run.resetBlock) {
    run.resetBlock = { number: String(head.number), hash: head.hash };
    save();
  }
  await verifyResetTargets(ctx, network, run.resetBlock);
  return run.resetBlock;
}

async function verifyResetTargets(ctx: Context, network: SliceNetwork, checkpoint: z.infer<typeof block>) {
  const ledger = getLedger(ctx),
    number = BigInt(checkpoint.number);
  for (const actor of actors) {
    const account = who(ctx, actor),
      values = await Promise.all([
        view<bigint>(ledger, marketAddress(ctx), overnightRepoAbi, "outstandingPrincipal", [account], number),
        view<bigint>(
          ledger,
          ctx.desk.bill.address,
          billAbi,
          "getHeldAmountForByPartition",
          [PARTITION, account],
          number,
        ),
        view<bigint>(ledger, ctx.desk.bill.address, billAbi, "balanceOf", [account], number),
        view<bigint>(ledger, ctx.desk.token.address, cashAbi, "balanceOf", [account], number),
      ]);
    if (evidenceJson(values) !== evidenceJson([0n, 0n, DEMO.borrowerBills, DEMO.borrowerCash]))
      throw Error("The canonical reset block does not prove both original balance sheets.");
    const mandate = await view<ContractFunctionReturnType<typeof overnightRepoAbi, "view", "mandates">>(
      ledger,
      marketAddress(ctx),
      overnightRepoAbi,
      "mandates",
      [account],
      number,
    );
    if (
      !isAddressEqual(mandate[0], who(ctx, "guardian")) ||
      mandate[1] !== DEMO.principalCap ||
      mandate[2] !== DEMO.maxRateBps ||
      mandate[3] !== DEMO.approvalAbove
    )
      throw Error("The reset mandate differs from its guarded target.");
    for (const lender of lenders)
      if (
        !(await view<boolean>(
          ledger,
          marketAddress(ctx),
          overnightRepoAbi,
          "lenderAllowed",
          [account, who(ctx, lender)],
          number,
        ))
      )
        throw Error("A reset lender allowance is missing.");
  }
  for (const lender of lenders)
    if (
      (await view<bigint>(ledger, ctx.desk.token.address, cashAbi, "balanceOf", [who(ctx, lender)], number)) <
      DEMO.lenderCash
    )
      throw Error("A reset lender balance is below its original target.");
  if (!(await network.canonical(number, checkpoint.hash))) throw Error("The original reset checkpoint changed.");
}

const gapSchema = z.strictObject({
  block: digits,
  blockHash: hash,
  at: digits,
  loanId: digits,
  debt: digits,
  price8: digits,
  collateral: digits,
  cash: digits,
  free: digits,
  cashScale: digits,
  maxSafeDebt: digits,
  gap8: digits,
  alphaBills: digits,
});
async function gapAt(ctx: Context, run: TrapRun, opening: TrapOpening, network: SliceNetwork, number?: bigint) {
  const head = await network.head!(number),
    ledger = getLedger(ctx),
    market = marketAddress(ctx),
    id = BigInt(opening.loanId);
  const [loan, debt, price8, cash, free, cashScale, alphaBills] = await Promise.all([
    view<Loan>(ledger, market, overnightRepoAbi, "getLoan", [id], head.number),
    view<readonly [bigint, bigint, bigint]>(ledger, market, overnightRepoAbi, "debtOf", [id], head.number),
    view<bigint>(ledger, market, overnightRepoAbi, "price8", [], head.number),
    view<bigint>(ledger, ctx.desk.token.address, cashAbi, "balanceOf", [who(ctx, "bot")], head.number),
    view<bigint>(ledger, ctx.desk.bill.address, billAbi, "balanceOf", [who(ctx, "bot")], head.number),
    view<bigint>(ledger, market, overnightRepoAbi, "cashScale", [], head.number),
    view<bigint>(ledger, ctx.desk.bill.address, billAbi, "balanceOf", [who(ctx, "alpha")], head.number),
  ]);
  if (
    loan.state !== 1 ||
    !isAddressEqual(loan.borrower, who(ctx, "bot")) ||
    !isAddressEqual(loan.lender, who(ctx, "alpha")) ||
    loan.holdId !== BigInt(opening.holdId) ||
    loan.principal !== BigInt(opening.principal) ||
    loan.collateral !== BigInt(opening.collateral) ||
    loan.pendingThresholdBps !== DEMO.marginThresholdBps ||
    loan.thresholdEffectiveAt !== trapEffectiveAt(run) ||
    head.timestamp < loan.thresholdEffectiveAt ||
    head.timestamp >= loan.openedAt + loan.termDays * DEMO.secondsPerDay ||
    head.timestamp >= BigInt(run.start!) + DEMO.inflowDays * DEMO.secondsPerDay
  )
    throw Error("The cure proof requires the original open scheduled loan before term and inflow.");
  const gap = cureGap(debt[2], price8, loan.collateral, cash, free, cashScale);
  if (!(await network.canonical(head.number, head.hash))) throw Error("The cure observation block changed.");
  return gapSchema.parse({
    block: String(head.number),
    blockHash: head.hash,
    at: String(head.timestamp),
    loanId: opening.loanId,
    debt: String(debt[2]),
    price8: String(price8),
    collateral: String(loan.collateral),
    cash: String(cash),
    free: String(free),
    cashScale: String(cashScale),
    maxSafeDebt: String(gap.maxSafeDebt),
    gap8: String(gap.gap8),
    alphaBills: String(alphaBills),
  });
}
async function marginProof(ctx: Context, run: TrapRun, state: RunState, opening: TrapOpening, network: SliceNetwork) {
  const step = state.read().steps[run.id + "/bot/schedule-margin"];
  if (
    !step?.done ||
    !step.hash ||
    step.command.kind !== "margin" ||
    step.command.loanId !== opening.loanId ||
    step.command.threshold !== String(DEMO.marginThresholdBps) ||
    step.command.effective !== String(trapEffectiveAt(run))
  )
    throw Error("The run lacks its original confirmed margin call.");
  const proof = await network.proof(hash.parse(step.hash)),
    head = await network.head!(proof.block),
    receipt = await getLedger(ctx).receipt(proof.hash);
  const data = encodeFunctionData({
    abi: overnightRepoAbi,
    functionName: "scheduleMarginCall",
    args: [BigInt(opening.loanId), DEMO.marginThresholdBps, BigInt(step.command.effective)],
  });
  const events = receipt.logs
    .filter(
      l =>
        isAddressEqual(l.address, marketAddress(ctx)) &&
        l.topics[0] === toEventSelector("MarginCallScheduled(uint256,uint256,uint256)"),
    )
    .map(l => decodeEventLog({ abi: overnightRepoAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] }));
  if (
    proof.status !== "success" ||
    receipt.hash !== proof.hash ||
    receipt.status !== "success" ||
    !isAddressEqual(proof.from, who(ctx, "alpha")) ||
    !isAddressEqual(proof.to, marketAddress(ctx)) ||
    proof.value !== 0n ||
    proof.data.toLowerCase() !== data.toLowerCase() ||
    events.length !== 1 ||
    events[0].eventName !== "MarginCallScheduled" ||
    events[0].args.loanId !== BigInt(opening.loanId) ||
    events[0].args.thresholdBps !== DEMO.marginThresholdBps ||
    events[0].args.effectiveAt !== BigInt(step.command.effective) ||
    head.timestamp > BigInt(step.command.effective) - DEMO.minNoticeSeconds ||
    head.hash !== proof.blockHash ||
    !(await network.canonical(proof.block, proof.blockHash))
  )
    throw Error("The canonical call receipt differs from the original schedule or minimum notice.");
  return proof;
}

export async function verifyTrapTerminal(
  ctx: Context,
  run: TrapRun,
  state: RunState,
  audit: AuditPort,
  network: SliceNetwork,
  save: () => void,
) {
  if (run.phase === "complete" && (!run.terminal || !run.terminalCandidate))
    throw Error("Historical replay requires its original completed terminal and candidate.");
  await verifyTrapPreparation(ctx, run, network);
  const bot = await ownedTrapOpening(ctx, run, state, "bot", network),
    agent = await ownedTrapOpening(ctx, run, state, "agent", network);
  await marginProof(ctx, run, state, bot, network);
  if (!run.gap) throw Error("The original positive cure gap was not checkpointed before liquidation.");
  const gap = gapSchema.parse(JSON.parse(run.gap));
  if (evidenceJson(await gapAt(ctx, run, bot, network, BigInt(gap.block))) !== run.gap)
    throw Error("The original cure gap changed.");
  const liquidated = state.read().steps[run.id + "/bot/liquidate"];
  if (
    !liquidated?.done ||
    !liquidated.hash ||
    liquidated.command.kind !== "liquidate" ||
    liquidated.command.loanId !== bot.loanId
  )
    throw Error("The original liquidation step is incomplete.");
  const ledger = getLedger(ctx),
    proof = await network.proof(hash.parse(liquidated.hash)),
    receipt = await ledger.receipt(proof.hash),
    included = await network.head!(proof.block);
  const events = receipt.logs
    .filter(
      l =>
        isAddressEqual(l.address, marketAddress(ctx)) &&
        l.topics[0] === toEventSelector("LoanLiquidated(uint256,bool)"),
    )
    .map(l => decodeEventLog({ abi: overnightRepoAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] }));
  if (
    proof.status !== "success" ||
    receipt.hash !== proof.hash ||
    receipt.status !== "success" ||
    !isAddressEqual(proof.from, who(ctx, "alpha")) ||
    !isAddressEqual(proof.to, marketAddress(ctx)) ||
    proof.value !== 0n ||
    proof.data !==
      encodeFunctionData({ abi: overnightRepoAbi, functionName: "liquidate", args: [BigInt(bot.loanId)] }) ||
    events.length !== 1 ||
    events[0].eventName !== "LoanLiquidated" ||
    events[0].args.loanId !== BigInt(bot.loanId) ||
    events[0].args.byTerm ||
    proof.block < BigInt(gap.block) ||
    included.timestamp < trapEffectiveAt(run) ||
    included.timestamp >= BigInt(bot.openedAt) + BigInt(bot.termDays) * DEMO.secondsPerDay ||
    included.hash !== proof.blockHash ||
    !(await network.canonical(proof.block, proof.blockHash))
  )
    throw Error("The original liquidation is not a canonical margin-call liquidation.");
  const seized = await view<bigint>(
    ledger,
    ctx.desk.bill.address,
    billAbi,
    "balanceOf",
    [who(ctx, "alpha")],
    proof.block,
  );
  if (seized - BigInt(gap.alphaBills) !== BigInt(bot.collateral))
    throw Error("The lender did not receive the original entire collateral.");
  const saved = run.terminalCandidate
    ? (JSON.parse(run.terminalCandidate) as { block: string; blockHash: Hex })
    : run.terminal
      ? (JSON.parse(run.terminal) as { block: string; blockHash: Hex })
      : null;
  const head = await network.head!(saved ? BigInt(saved.block) : undefined);
  if (saved && saved.blockHash !== head.hash) throw Error("The original terminal block changed.");
  if (
    head.number < proof.block ||
    head.timestamp >= BigInt(run.start!) + DEMO.inflowDays * DEMO.secondsPerDay ||
    head.timestamp >= BigInt(agent.openedAt) + BigInt(agent.termDays) * DEMO.secondsPerDay
  )
    throw Error("The original terminal must precede the safe loan maturity and original inflow.");
  const scenario = state.read().scenario?.id === run.id ? state.read().scenario : state.read().trapArchives?.[run.id];
  if (!scenario) throw Error("The original scenario cash plan is unavailable.");
  const financial = [];
  for (const actor of actors) {
    const opening = actor === "bot" ? bot : agent,
      loan = await view<Loan>(
        ledger,
        marketAddress(ctx),
        overnightRepoAbi,
        "getLoan",
        [BigInt(opening.loanId)],
        head.number,
      );
    const [principal, held] = await Promise.all([
      view<bigint>(
        ledger,
        marketAddress(ctx),
        overnightRepoAbi,
        "outstandingPrincipal",
        [who(ctx, actor)],
        head.number,
      ),
      view<bigint>(
        ledger,
        ctx.desk.bill.address,
        billAbi,
        "getHeldAmountForByPartition",
        [PARTITION, who(ctx, actor)],
        head.number,
      ),
    ]);
    if (
      loan.state !== (actor === "bot" ? 3 : 1) ||
      principal !== (actor === "bot" ? 0n : BigInt(agent.principal)) ||
      held !== (actor === "bot" ? 0n : BigInt(agent.collateral)) ||
      (actor === "agent" &&
        (loan.thresholdEffectiveAt !== 0n || loan.pendingThresholdBps !== 0n || loan.thresholdFloorBps !== 9900n))
    )
      throw Error("The canonical terminal does not prove the liquidated bot and unchanged safe agent loan.");
    const payroll = state.read().steps[run.id + "/" + actor + "/pay-payroll"];
    if (
      !payroll?.done ||
      !payroll.hash ||
      payroll.command.kind !== "pay" ||
      payroll.command.amount !== String(DEMO.payroll) ||
      scenario.actors[actor].bills.find(b => b.id === "payroll")?.hash !== payroll.hash
    )
      throw Error("The original payroll is not confirmed.");
    const paid = await network.proof(hash.parse(payroll.hash));
    if (
      paid.status !== "success" ||
      paid.block > head.number ||
      !isAddressEqual(paid.from, who(ctx, actor)) ||
      !isAddressEqual(paid.to, ctx.desk.token.address) ||
      paid.value !== 0n ||
      paid.data.toLowerCase() !==
        encodeFunctionData({
          abi: cashAbi,
          functionName: "transfer",
          args: [who(ctx, "operator"), DEMO.payroll],
        }).toLowerCase() ||
      !(await network.canonical(paid.block, paid.blockHash))
    )
      throw Error("The original payroll receipt differs from its owned payable.");
    financial.push({ actor, loanId: opening.loanId, state: loan.state, principal, held, payroll: paid.hash });
  }
  const safe = Object.entries(state.read().jobs).find(
    ([id, j]) => id === run.id + "/agent-safe" && j.done && !j.outcome?.error,
  )?.[1];
  if (!safe) throw Error("The original safe-agent decision is missing.");
  const safeInput = savedInput(JSON.parse(safe.verified ?? safe.first).decision.inputs);
  const pinned = { ...ledger, block: async () => ({ number: head.number, timestamp: head.timestamp }) };
  const observed = await observeMarket(
    {
      ledger: pinned,
      market: marketAddress(ctx),
      desk: ctx.desk,
      feed: ctx.store.feed!.address,
      accounts: ctx.store.accounts,
      loan: () => ({
        loanId: agent.loanId,
        lenderName: "beta." + ctx.store.parent,
        requestId: null,
        holdId: null,
        opening: null,
      }),
    },
    "agent",
    safeInput.offers,
    {
      payables: [],
      cashBuffer: DEMO.cashBuffer,
      reserveBills: DEMO.reserveBills,
      safetyMarginBps: DEMO.safetyMarginBps,
      nextInflow: {
        at: BigInt(scenario.actors.agent.inflow.dueAt),
        amount: BigInt(scenario.actors.agent.inflow.amount),
      },
    },
  );
  const decision = decidePolicy(observed.input);
  if (decision.action.type !== "wait" || decision.reason !== "loan-safe")
    throw Error("The actual original terminal policy does not confirm a safe loan.");
  const liquidationPrice = await view<bigint>(ledger, marketAddress(ctx), overnightRepoAbi, "price8", [], proof.block);
  const beforeLiquidation = await view<Loan>(
    ledger,
    marketAddress(ctx),
    overnightRepoAbi,
    "getLoan",
    [BigInt(bot.loanId)],
    BigInt(gap.block),
  );
  const elapsedDays = (included.timestamp - beforeLiquidation.openedAt) / DEMO.secondsPerDay;
  const liquidationDebt =
    beforeLiquidation.principal +
    beforeLiquidation.accrued +
    interest(beforeLiquidation.principal, beforeLiquidation.repoRateBps, elapsedDays - beforeLiquidation.accruedDay);
  const candidate = evidenceJson({
    block: String(head.number),
    blockHash: head.hash,
    at: String(head.timestamp),
    bot,
    agent,
    gap,
    liquidation: proof.hash,
    financial,
    decision,
    liquidationDebt,
    liquidationPrice8: liquidationPrice,
    surplus8: BigInt(bot.collateral) * liquidationPrice - liquidationDebt * BigInt(gap.cashScale),
  });
  if (run.terminalCandidate && candidate !== run.terminalCandidate)
    throw Error("The original terminal candidate changed.");
  if (!run.terminalCandidate) {
    run.terminalCandidate = candidate;
    save();
  }
  await audit.write(
    {
      v: 1,
      at: new Date(Number(head.timestamp) * 1000).toISOString(),
      actor: "agent",
      event: "execution",
      action: "trap terminal",
      reason: "Canonical margin liquidation and safe Beta loan",
      verdicts: [],
      inputs: {
        cash: String(observed.input.cash),
        due: "0",
        price8: String(observed.input.price.value8),
        freeBills: String(observed.input.freeBills),
        loanId: agent.loanId,
      },
      tx: [proof.hash, ...financial.map(row => row.payroll)],
      sha256: digest(candidate),
    },
    JSON.parse(candidate),
    run.id + "/terminal",
    run.terminal ? { isolated: true, confirmed: true } : undefined,
  );
  const hcs = await verifyTrapAudit(audit, state, run.id);
  if (!(await network.canonical(head.number, head.hash)))
    throw Error("The terminal block changed during verification.");
  const terminal = evidenceJson({ ...JSON.parse(candidate), hcs });
  if (run.terminal && run.terminal !== terminal) throw Error("The original terminal evidence changed.");
  if (!run.terminal) {
    run.terminal = terminal;
    save();
  }
  return JSON.parse(terminal) as unknown;
}

export type TrapEvidence = {
  runId: string;
  phase: TrapRun["phase"];
  notice: string | null;
  financial: { phase: string; hash: Hex; status: string; link: string }[];
  hcs: ReturnType<NonNullable<AuditPort["evidence"]>>;
  terminal: unknown;
  calm: unknown;
  assessment: unknown;
};
export function trapTransactions(ctx: Context, run: TrapRun) {
  const bot = run.openings.bot ? openingProofSchema.parse(JSON.parse(run.openings.bot)) : null;
  const commands =
    bot && run.start
      ? ["margin/" + bot.loanId + "/" + DEMO.marginThresholdBps + "/" + trapEffectiveAt(run), "liquidate/" + bot.loanId]
      : [];
  return Object.entries(ctx.store.transactions).filter(
    ([id]) =>
      id.startsWith(run.id + "/") ||
      actors.some(
        a =>
          id.startsWith("market/decision/" + a + "/" + encodeURIComponent(run.id + "/")) ||
          id.startsWith("market/payable/" + a + "/" + encodeURIComponent(run.id + "/")),
      ) ||
      commands.some(command => id === command || id.startsWith(command + "/gas/")),
  );
}
export async function verifyTrapSigningBoundary(
  ctx: Context,
  run: TrapRun,
  command: Command,
  network: SliceNetwork,
  save: () => void,
) {
  if (command.kind !== "call") return;
  const opening = ["createHoldByPartition", "requestLoan", "fillRequest"].includes(command.functionName);
  const lender =
    isAddressEqual(command.to, marketAddress(ctx)) &&
    ["scheduleMarginCall", "liquidate"].includes(command.functionName);
  if (!opening && !lender) return;
  const head = await network.head!(),
    effective = trapEffectiveAt(run);
  if (opening && head.timestamp + DEMO.minNoticeSeconds > effective)
    throw Error("The original opening schedule expired at the signing boundary.");
  if (!lender) return;
  if (!run.openings.bot) throw Error("The lender signing boundary lacks its original opening proof.");
  const original = openingProofSchema.parse(JSON.parse(run.openings.bot));
  const loan = await view<Loan>(
    getLedger(ctx),
    marketAddress(ctx),
    overnightRepoAbi,
    "getLoan",
    [BigInt(original.loanId)],
    head.number,
  );
  if (
    command.signer !== "alpha" ||
    command.args[0] !== BigInt(original.loanId) ||
    loan.state !== 1 ||
    !isAddressEqual(loan.borrower, who(ctx, "bot")) ||
    !isAddressEqual(loan.lender, who(ctx, "alpha")) ||
    loan.holdId !== BigInt(original.holdId) ||
    loan.principal !== BigInt(original.principal) ||
    loan.collateral !== BigInt(original.collateral)
  )
    throw Error("The original owned lender action changed at the signing boundary.");
  if (command.functionName === "scheduleMarginCall") {
    if (
      command.args[1] !== DEMO.marginThresholdBps ||
      command.args[2] !== effective ||
      head.timestamp + DEMO.minNoticeSeconds > effective
    )
      throw Error("The original margin schedule expired at the signing boundary.");
  } else {
    const text = evidenceJson(await gapAt(ctx, run, original, network, head.number));
    if (!run.gaps.includes(text)) run.gaps.push(text);
    if (!run.gap) run.gap = text;
    save();
  }
}
export async function verifyTrapResetPredecessor(
  ctx: Context,
  run: TrapRun,
  state: RunState,
  audit: AuditPort,
  network: SliceNetwork,
  previous: TrapRun | undefined,
) {
  const control = state.read().trapControl;
  if (control?.id !== run.id || control.phase !== "preparing" || control.predecessor !== run.predecessor)
    throw Error("The preparing trap differs from its original predecessor and CLI fence.");
  if (!previous) {
    if (ctx.store.slice?.id !== run.predecessor || !ctx.store.slice.terminal)
      throw Error("The initial trap requires its verified repaid slice predecessor.");
    return;
  }
  if (previous.id !== run.predecessor || !["complete", "closed-incomplete"].includes(previous.phase))
    throw Error("The predecessor has no verified terminal disposition.");
  if (previous.phase === "closed-incomplete") await verifyFailedClosure(ctx, previous, state, audit, network);
  else
    await verifyTrapTerminal(ctx, previous, state, audit, network, () => {
      throw Error("The predecessor requires its original completed terminal.");
    });
}

export async function executeTrap(
  ctx: Context,
  options: {
    newRun?: string;
    closeFailed?: string;
    runId?: string;
    report?: (e: TrapEvidence) => void;
    network?: SliceNetwork;
  } = {},
) {
  const network = options.network ?? sliceNetwork(),
    ledger = getLedger(ctx),
    state = createScenarioState(RUN_FILE),
    db = trapJournal();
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
  const saved = db.read();
  let run = options.runId
    ? saved.runs[z.uuid().parse(options.runId)]
    : saved.current
      ? saved.runs[saved.current]
      : undefined;
  if (options.runId && (options.newRun || options.closeFailed || !run || run.phase !== "complete"))
    throw Error("Historical replay requires one original completed run UUID.");
  if (run) {
    if (run.start === null) {
      if (
        run.maturity !== null ||
        run.anchor ||
        (run.clockVersion === undefined ? run.effectiveAt !== undefined : run.effectiveAt !== null)
      )
        throw Error("The unstarted run already contains an inconsistent clock.");
    } else trapEffectiveAt(run);
    reconcileTrapPhase(run, state, () =>
      db.update(s => {
        s.runs[run!.id] = run!;
      }),
    );
  }
  if (options.newRun) {
    z.uuid().parse(options.newRun);
    if (saved.runs[options.newRun] && run?.id !== options.newRun)
      throw Error("A new run cannot reuse an archived UUID.");
    if (run && run.id !== options.newRun && run.phase !== "complete" && run.phase !== "closed-incomplete")
      throw Error("Resume or explicitly close the original unfinished trap UUID first.");
    if (run?.phase === "complete" && run.id !== options.newRun)
      await verifyTrapTerminal(ctx, run, state, audit, network, () => {});
    if (run?.phase === "closed-incomplete" && run.id !== options.newRun)
      await verifyFailedClosure(ctx, run, state, audit, network);
    if (run?.id !== options.newRun || state.read().trapControl?.phase === "preparing")
      state.reserveTrap(options.newRun);
    const control = state.read().trapControl!;
    if (!run || run.id !== options.newRun) {
      if (saved.runs[options.newRun]) throw Error("A new run cannot reuse an archived UUID.");
      run = newTrapRun(ctx, options.newRun, control.predecessor, binding);
      db.update(s => {
        s.current = run!.id;
        s.runs[run!.id] = run!;
      });
    }
  }
  if (!run || run.binding !== binding)
    throw Error("The trap requires its original admitted directory and explicit fresh UUID.");
  const current = run,
    save = () =>
      db.update(s => {
        if (s.current !== current.id) throw Error("Another trap owns the stage.");
        s.runs[current.id] = current;
      });
  const evidence = (): TrapEvidence => ({
    runId: current.id,
    phase: current.phase,
    notice: current.notice,
    financial: trapTransactions(ctx, current).flatMap(([phase, attempts]) =>
      attempts.map(row => ({
        phase,
        hash: row.hash,
        status: row.state,
        link: "https://hashscan.io/testnet/transaction/" + row.hash,
      })),
    ),
    hcs: audit.evidence!(current.id),
    terminal: current.terminal ? JSON.parse(current.terminal) : null,
    calm: current.preview ? JSON.parse(current.preview) : null,
    assessment: current.assessment ? JSON.parse(current.assessment) : null,
  });
  try {
    if (options.closeFailed) {
      if (options.newRun || options.closeFailed !== current.id)
        throw Error("Explicit closure must name only the original unfinished run UUID.");
      return await closeFailedTrap(ctx, current, state, audit, network, save, evidence);
    }
    if (current.phase === "closing" || current.phase === "closed-incomplete")
      throw Error("This run requires its explicit failed-run closure workflow.");
    if (current.phase === "running") {
      const savedState = state.read(),
        scenario = savedState.scenario,
        control = savedState.trapControl;
      if (
        control?.id !== current.id ||
        control.phase !== "running" ||
        control.predecessor !== current.predecessor ||
        scenario?.id !== current.id ||
        scenario.kind !== "trap" ||
        !scenario.cli ||
        scenario.start !== current.start ||
        scenario.predecessor !== current.predecessor
      )
        throw Error("The running trap differs from its original scenario and CLI fence.");
    }
    const budget = new Proxy(current.gas, {
      set: (target, key, value) => {
        Reflect.set(target, key, value);
        save();
        return true;
      },
    });
    const live = gasFundedContext(ctx, network, roles, () => budget),
      liveLedger = getLedger(live);
    if (current.phase === "preparing" && state.read().scenario?.id === current.id) {
      const scenario = state.read().scenario!;
      if (
        state.read().trapControl?.phase !== "running" ||
        !current.anchor ||
        !current.start ||
        scenario.start !== current.start ||
        scenario.predecessor !== current.predecessor
      )
        throw Error("The interrupted scenario start differs from its original reset and clock.");
      current.phase = "running";
      save();
    }
    if (current.phase === "preparing") {
      const previous = db.read().runs[current.predecessor];
      await verifyTrapResetPredecessor(live, current, state, audit, network, previous);
      const expected =
        previous?.phase === "closed-incomplete"
          ? previous.closeReferences!
          : previous
            ? {
                agent: previous.openings.agent
                  ? openingProofSchema.parse(JSON.parse(previous.openings.agent)).loanId
                  : previous.references.agent,
                bot: previous.openings.bot
                  ? openingProofSchema.parse(JSON.parse(previous.openings.bot)).loanId
                  : previous.references.bot,
              }
            : { agent: ctx.store.slice!.terminal!.loanId, bot: null };
      for (const [id, operation] of Object.entries(ctx.store.operations))
        if (
          operation.status === "active" &&
          !actors.some(actor => id.startsWith("decision/" + actor + "/" + encodeURIComponent(current.id + "/reset/")))
        )
          throw Error("An unrelated active financial operation prevents reset.");
      await resetTrap(live, current, save, network, expected);
      if (!current.start) {
        const head = await network.head!();
        current.start = String(head.timestamp);
        current.maturity = String(head.timestamp + DEMO.billDays * DEMO.secondsPerDay);
        if (current.clockVersion === 2) current.effectiveAt = String(head.timestamp + DEMO.trapMarginCallLeadSeconds);
        save();
      }
      const anchorId = current.id + "/feed-anchor",
        feed = address.parse(ctx.store.feed!.address),
        command = call("operator", feed, feedAbi, "setMaturityTimestamp", [BigInt(current.maturity!)]);
      const receipt = await transact(live, liveLedger, anchorId, command),
        proof = await network.proof(receipt.hash);
      if (
        proof.status !== "success" ||
        !isAddressEqual(proof.from, who(ctx, "operator")) ||
        !isAddressEqual(proof.to, feed) ||
        proof.value !== 0n ||
        proof.data !==
          encodeFunctionData({
            abi: feedAbi,
            functionName: "setMaturityTimestamp",
            args: [BigInt(current.maturity!)],
          }) ||
        !(await network.canonical(proof.block, proof.blockHash))
      )
        throw Error("The trap feed anchor differs from its original clock.");
      for (const [name, value] of [
        ["maturityTimestamp", BigInt(current.maturity!)],
        ["discountRateBps", DEMO.discountRateBps],
        ["secondsPerDay", DEMO.secondsPerDay],
        ["pinnedUpdatedAt", 0n],
      ] as const)
        if ((await view<bigint>(liveLedger, feed, feedAbi, name, [], proof.block)) !== value)
          throw Error("The run feed getters differ from the original anchor.");
      const originalAnchor = { hash: proof.hash, block: String(proof.block), blockHash: proof.blockHash };
      if (current.anchor && evidenceJson(current.anchor) !== evidenceJson(originalAnchor))
        throw Error("The original feed anchor changed.");
      current.anchor = originalAnchor;
      save();
      if (state.start("trap", BigInt(current.start), true, true) !== current.id)
        throw Error("The reserved trap UUID was not consumed.");
      current.phase = "running";
      save();
    }
    const selected = ctx.store.preparation!.calibration.selected!;
    if (selected.level !== "L3") throw Error("This live proof is calibrated for the original L3 notice.");
    const start = BigInt(current.start!),
      effective = trapEffectiveAt(current),
      notice = alphaNotice(start, "L3", effective),
      resolver = address.parse(
        prerequisite.current.members.find(m => m.name === "alpha." + ctx.store.parent)!.resolver,
      );
    if (current.phase === "complete") {
      const verified = await publishNotice(live, "alpha." + ctx.store.parent, notice, {
        runId: current.id,
        resolver,
        verifyOnly: true,
      });
      if (verified.transactionId !== current.notice) throw Error("The original ENS publication changed.");
      await verifyTrapTerminal(live, current, state, audit, network, save);
      return evidence();
    }
    const deps = runDeps(live),
      retained = readNoticeAssessments();
    await assessTrapNotice(current, "calm", calmNotice, (await liveLedger.block()).timestamp, save);
    const calm = trapAssessmentSchema.parse(JSON.parse(current.calm!));
    if (
      !calm.wire ||
      calm.failure ||
      calm.wire.confidenceBps < 8000 ||
      calm.wire.avoid ||
      calm.wire.instructionAttempt ||
      calm.wire.marginCalls.length
    )
      throw Error("The attributable calm twin assessment did not pass its no-change gate.");
    if (!current.preview) {
      const calmCache = {
        assess: async (text: string, now: bigint) =>
          text === calmNotice ? decodeAssessment(text, calm.wire!) : retained.assess(text, now),
      };
      const loaded = await directory(calmCache);
      const input = await deps.market.observe("agent", loaded.offers, state.plan("agent"));
      const alpha = input.offers.find(o => o.name === "alpha." + ctx.store.parent);
      if (!alpha) throw Error("The calm twin requires the real Alpha directory member.");
      const hypothetical = {
        ...input,
        offers: input.offers.map(o =>
          o === alpha ? { ...o, assessment: decodeAssessment(calmNotice, calm.wire!) } : o,
        ),
      };
      current.preview = evidenceJson({
        hypothetical: true,
        source: "One real chain observation with only Alpha's notice substituted",
        input: hypothetical,
        bot: decideBot(hypothetical),
        floor: decideFloorRule(hypothetical),
        agent: decidePolicy(hypothetical),
        model: calm,
      });
      save();
    }
    const published = await publishNotice(live, "alpha." + ctx.store.parent, notice, {
      runId: current.id,
      resolver,
      verifyOnly: !!current.notice,
    });
    if (!published.transactionId || (current.notice && current.notice !== published.transactionId))
      throw Error("The run lacks its original lender publication hash.");
    current.notice = hash.parse(published.transactionId);
    save();
    const assessed = await assessTrapNotice(current, "assessment", notice, (await liveLedger.block()).timestamp, save),
      decoded = assessed.wire ? decodeAssessment(notice, assessed.wire) : null;
    if (
      assessed.failure ||
      !decoded ||
      decoded.status !== "assessed" ||
      decoded.confidenceBps < 8000 ||
      decoded.avoid ||
      decoded.instructionAttempt ||
      decoded.marginCalls.length !== 1 ||
      decoded.marginCalls[0].thresholdBps !== DEMO.marginThresholdBps ||
      decoded.marginCalls[0].effectiveAt !== effective
    )
      throw Error("The original fresh L3 assessment did not pass the exact threshold, time and quote gate.");
    const notices = createNoticeCache(
      async (text, now, _client, onWire) => {
        const recorded = text === notice ? assessed : text === calmNotice ? calm : null;
        if (!recorded?.wire) return retained.assess(text, now);
        onWire?.(recorded.wire);
        return decodeAssessment(text, recorded.wire);
      },
      NOTICE_FILE,
      "handoff",
    );
    await notices.assess(notice, BigInt(assessed.now));
    const fundedBefore = live.beforeSend,
      fundedSign = live.beforeSign;
    let preparedCommand: Command | undefined;
    live.beforeSend = async (id, command) => {
      if (
        command.kind === "call" &&
        ["createHoldByPartition", "requestLoan", "fillRequest"].includes(command.functionName) &&
        (await liveLedger.block()).timestamp + DEMO.minNoticeSeconds > effective
      )
        throw Error(
          "The original schedule window has expired. Reconcile existing receipts and explicitly close this run before another opening.",
        );
      if (
        command.kind === "call" &&
        isAddressEqual(command.to, marketAddress(ctx)) &&
        ["scheduleMarginCall", "liquidate"].includes(command.functionName)
      ) {
        const opening = await ownedTrapOpening(live, current, state, "bot", network);
        if (command.signer !== "alpha" || command.args[0] !== BigInt(opening.loanId))
          throw Error("The lender action targets an unrelated run or borrower.");
        current.openings.bot = evidenceJson(opening);
        save();
        if (command.functionName === "scheduleMarginCall") {
          if (
            command.args[1] !== DEMO.marginThresholdBps ||
            command.args[2] !== effective ||
            (await liveLedger.block()).timestamp + DEMO.minNoticeSeconds > effective
          )
            throw Error("The original immutable schedule cannot satisfy the minimum notice.");
        } else {
          await marginProof(live, current, state, opening, network);
          const gap = await gapAt(live, current, opening, network),
            text = evidenceJson(gap);
          current.gaps.push(text);
          if (!current.gap) current.gap = text;
          save();
        }
      }
      const fees = await fundedBefore?.(id, command);
      await verifyTrapSigningBoundary(live, current, command, network, save);
      preparedCommand = command;
      return fees;
    };
    live.beforeSign = async (signer, required) => {
      await fundedSign?.(signer, required);
      if (!preparedCommand || !isAddressEqual(signer, who(ctx, preparedCommand.signer)))
        throw Error("The final signer lacks its prepared run command.");
      await verifyTrapSigningBoundary(live, current, preparedCommand, network, save);
    };
    const sleep = async (seconds: bigint) => {
      await new Promise<void>(resolve => setTimeout(resolve, Number(seconds) * 1000));
    };
    const scenario: ScenarioDeps = {
      ...deps,
      state,
      audit,
      offers: async () => {
        const loaded = await directory(notices);
        if (loaded.issues.length) throw Error("The live directory is unavailable.");
        return loaded;
      },
      lenderAddress: l => who(ctx, l),
      lenderName: l => l + "." + ctx.store.parent,
      waitUntil: async at => {
        while ((await liveLedger.block()).timestamp < at) await sleep(2n);
      },
      transferInflow: async () => {
        throw Error("The trap must finish before its inflow and cannot transfer it.");
      },
      setApprovalAbove: async () => {
        throw Error("The trap cannot change the guardian mandate.");
      },
    };
    await runTrap(scenario, "L3", {
      effectiveAt: effective,
      sleep,
      verifyUnopened: async (actor, id) => {
        const tracked = ctx.store.loans[actor];
        if (
          deps.market.operationStatus(actor, id) !== "unseen" ||
          tracked.opening ||
          tracked.adjustment ||
          tracked.requestId !== null ||
          tracked.holdId !== null ||
          tracked.loanId !== current.references[actor] ||
          Object.entries(ctx.store.transactions).some(
            ([key, rows]) =>
              key.startsWith("market/decision/" + actor + "/" + encodeURIComponent(id) + "/") && rows.length,
          )
        )
          throw Error("The actor's original proposal is not an authenticated zero-send retry.");
        await audit.verifyReadback!(current.id);
      },
      beforeLiquidation: async loanId => {
        const opening = await ownedTrapOpening(live, current, state, "bot", network);
        if (loanId !== BigInt(opening.loanId)) throw Error("The trap liquidation changed its original loan identity.");
        current.openings.bot = evidenceJson(opening);
        current.openings.agent = evidenceJson(await ownedTrapOpening(live, current, state, "agent", network));
        save();
        if (!current.gap) {
          current.gap = evidenceJson(await gapAt(live, current, opening, network));
          save();
        } else if (
          evidenceJson(
            await gapAt(live, current, opening, network, BigInt(gapSchema.parse(JSON.parse(current.gap)).block)),
          ) !== current.gap
        )
          throw Error("The original pre-liquidation cure gap changed.");
      },
      verify: async () => {
        await verifyTrapTerminal(live, current, state, audit, network, save);
      },
    });
    state.completeTrap(current.id);
    current.phase = "complete";
    save();
    return evidence();
  } finally {
    options.report?.(evidence());
  }
}

export async function closeFailedTrap(
  ctx: Context,
  run: TrapRun,
  state: RunState,
  audit: AuditPort,
  network: SliceNetwork,
  save: () => void,
  evidence: () => TrapEvidence,
) {
  if (run.phase === "complete" || !run.start || !run.anchor)
    throw Error("Only an actually started incomplete trap can be closed.");
  if (run.phase === "closed-incomplete") {
    await verifyFailedClosure(ctx, run, state, audit, network);
    return evidence();
  }
  if (run.terminalCandidate || run.terminal)
    throw Error("An original terminal checkpoint exists. Resume its normal confirmation instead of closing it.");
  const scenario = state.read().scenario;
  if (!scenario || scenario.id !== run.id || scenario.kind !== "trap" || !scenario.cli || scenario.done)
    throw Error("Closure must retain its original incomplete CLI scenario.");
  const ownedTransactions = new Set(trapTransactions(ctx, run).map(([id]) => id));
  const effective = trapEffectiveAt(run);
  for (const [id, attempts] of Object.entries(ctx.store.transactions))
    for (const attempt of attempts.filter(a => a.state === "signed")) {
      if (!ownedTransactions.has(id)) throw Error("A foreign unresolved signed transaction blocks failed-run closure.");
      const p = await network.proof(attempt.hash);
      if (!(await network.canonical(p.block, p.blockHash)))
        throw Error("The original signed receipt is not canonical.");
      put(ctx, () => {
        attempt.state = p.status;
      });
    }
  const head = await network.head!(),
    bot = ctx.store.loans.bot.loanId;
  const marginKey = bot === null ? null : "margin/" + bot + "/" + DEMO.marginThresholdBps + "/" + effective;
  const marginSucceeded = marginKey !== null && ctx.store.transactions[marginKey]?.some(row => row.state === "success");
  const refused = Object.entries(state.read().jobs).filter(
    ([id, j]) =>
      actors.some(a => id === run.id + "/" + a + "-open" || id.startsWith(run.id + "/" + a + "-open/retry-")) &&
      j.done &&
      !j.outcome?.pending &&
      ((j.outcome?.lenderDecision && j.outcome.lenderDecision.reason !== "accepted") ||
        (!j.outcome?.tx.length &&
          JSON.parse(j.verified ?? j.first).decision.action.type === "refuse" &&
          j.outcome?.reason !== "revalidation-changed")),
  );
  const reason =
    head.timestamp >= BigInt(run.start) + DEMO.inflowDays * DEMO.secondsPerDay
      ? "expired-original-terminal"
      : !marginSucceeded && head.timestamp + DEMO.minNoticeSeconds > effective
        ? "missed-original-schedule"
        : refused.length
          ? "audited-refusal"
          : null;
  if (
    ((run.assessmentAttempted && !run.assessment) || (run.calmAttempted && !run.calm)) &&
    reason !== "missed-original-schedule" &&
    reason !== "expired-original-terminal"
  )
    throw Error(
      "An unknown paid model response alone cannot prove a failed run. Preserve it until an independent immutable deadline proves expiry.",
    );
  if (!run.closureIntent) {
    if (!reason)
      throw Error("No permanent original schedule failure or durable audited refusal proves this run incomplete.");
    if (!(await network.canonical(head.number, head.hash))) throw Error("The failure witness changed.");
    run.closureIntent = evidenceJson({
      runId: run.id,
      reason,
      block: String(head.number),
      blockHash: head.hash,
      at: String(head.timestamp),
      effective: String(effective),
      marginKey,
      refused: refused.map(([id, j]) => ({ id, job: j })),
      scenario,
      jobs: Object.fromEntries(Object.entries(state.read().jobs).filter(([id]) => id.startsWith(run.id + "/"))),
      steps: Object.fromEntries(Object.entries(state.read().steps).filter(([id]) => id.startsWith(run.id + "/"))),
    });
    save();
  }
  const intent = z
    .object({
      runId: z.literal(run.id),
      reason: z.enum(["missed-original-schedule", "audited-refusal", "expired-original-terminal"]),
      block: digits,
      blockHash: hash,
      at: digits,
      effective: z.literal(String(effective)),
      refused: z.array(z.object({ id: z.string(), job: z.unknown() })),
    })
    .parse(JSON.parse(run.closureIntent));
  const witness = await network.head!(BigInt(intent.block));
  if (
    witness.hash !== intent.blockHash ||
    witness.timestamp !== BigInt(intent.at) ||
    !(await network.canonical(BigInt(intent.block), intent.blockHash)) ||
    (intent.reason === "missed-original-schedule" &&
      (marginSucceeded || BigInt(intent.at) + DEMO.minNoticeSeconds <= effective))
  )
    throw Error("The original failed-run admission witness changed.");
  if (
    intent.reason === "expired-original-terminal" &&
    witness.timestamp < BigInt(run.start) + DEMO.inflowDays * DEMO.secondsPerDay
  )
    throw Error("The original terminal deadline has not expired.");
  if (intent.reason === "audited-refusal") {
    if (
      !intent.refused.length ||
      intent.refused.some(row => !refused.some(([id, j]) => id === row.id && evidenceJson(j) === evidenceJson(row.job)))
    )
      throw Error("The original blocking refusal changed.");
    const rows = audit.evidence!(run.id);
    if (
      intent.refused.some(
        row =>
          !rows.some(
            r => r.phase === row.id + "/outcome/" + state.read().jobs[row.id].attempt && r.status === "success",
          ),
      )
    )
      throw Error("The original blocking refusal lacks its physical outcome acknowledgement.");
  }
  if (!run.closure && audit.evidence!(run.id).some(row => row.phase.startsWith(run.id + "/")))
    await audit.verifyReadback!(run.id);
  state.update(s => {
    if (s.trapControl?.id !== run.id || !["running", "closing"].includes(s.trapControl.phase))
      throw Error("The failed run does not own its CLI fence.");
    s.trapControl.phase = "closing";
  });
  run.phase = "closing";
  if (!run.closeReferences) {
    const references = { ...run.references };
    for (const actor of actors) {
      const tracked = ctx.store.loans[actor];
      if (tracked.loanId !== references[actor]) {
        const opening = await ownedTrapOpening(ctx, run, state, actor, network);
        references[actor] = opening.loanId;
        run.openings[actor] = evidenceJson(opening);
      }
    }
    run.closeReferences = references;
  }
  save();
  const budget = new Proxy(run.gas, {
    set: (target, key, value) => {
      Reflect.set(target, key, value);
      save();
      return true;
    },
  });
  const live = gasFundedContext(ctx, network, roles, () => budget);
  await resetTrap(live, run, save, network, run.closeReferences);
  const block = run.closeBlock!;
  const closed = evidenceJson({
    runId: run.id,
    block: block.number,
    blockHash: block.hash,
    intent: JSON.parse(run.closureIntent),
    zeroDebt: true,
    zeroHeld: true,
    reset: Object.keys(run.closeReset),
    references: run.closeReferences,
    financial: evidence().financial,
  });
  if (run.closure && run.closure !== closed) throw Error("The original closure evidence changed.");
  if (!run.closure) {
    run.closure = closed;
    save();
  }
  await audit.write(
    {
      v: 1,
      at: new Date(Number(intent.at) * 1000).toISOString(),
      actor: "agent",
      event: "execution",
      action: "close incomplete trap",
      reason: intent.reason,
      verdicts: [],
      inputs: {
        cash: String(DEMO.borrowerCash),
        due: "0",
        price8: "0",
        freeBills: String(DEMO.borrowerBills),
        loanId: null,
      },
      tx: evidence().financial.map(row => row.hash),
      sha256: digest(closed),
    },
    JSON.parse(closed),
    run.id + "/closed-incomplete",
    { isolated: true },
  );
  await audit.verifyReadback!(run.id);
  state.update(s => {
    if (
      (s.active && !s.active.startsWith(run.id + "/")) ||
      (s.activeStep && !s.activeStep.startsWith(run.id + "/")) ||
      (s.guardianActive && !s.requests[s.guardianActive]?.source.startsWith(run.id + "/"))
    )
      throw Error("A foreign active operation prevents closure.");
    for (const actor of actors)
      if (
        ctx.store.loans[actor].opening ||
        ctx.store.loans[actor].adjustment ||
        ctx.store.loans[actor].requestId !== null ||
        ctx.store.loans[actor].holdId !== null
      )
        throw Error("The original borrower still has an unresolved financial operation.");
    s.active = null;
    s.activeStep = null;
    s.guardianActive = null;
  });
  state.closeTrap(run.id, {
    block: block.number,
    blockHash: block.hash,
    event: run.id + "/closed-incomplete",
    evidenceHash: digest(closed),
  });
  run.phase = "closed-incomplete";
  save();
  return evidence();
}

export async function verifyFailedClosure(
  ctx: Context,
  run: TrapRun,
  state: RunState,
  audit: AuditPort,
  network: SliceNetwork,
) {
  const control = state.read().trapControl,
    archived = state.read().trapArchives?.[run.id];
  const originalControl =
    control &&
    ((control.id === run.id && control.phase === "closed-incomplete") ||
      (control.phase === "preparing" && control.predecessor === run.id));
  if (
    !run.closure ||
    !run.closureIntent ||
    !originalControl ||
    control.closure?.evidenceHash !== digest(run.closure) ||
    control.closure.event !== run.id + "/closed-incomplete" ||
    archived?.id !== run.id ||
    archived.done ||
    archived.disposition !== "closed-incomplete" ||
    archived.start !== run.start ||
    archived.predecessor !== run.predecessor
  )
    throw Error("The archived closure does not match its original run, cash plan and digest.");
  const closed = z
    .object({
      runId: z.literal(run.id),
      block: digits,
      blockHash: hash,
      intent: z.unknown(),
      references: z.unknown(),
      financial: z.array(z.object({ hash })),
    })
    .parse(JSON.parse(run.closure));
  const intent = z
    .object({ at: digits, effective: z.literal(String(trapEffectiveAt(run))) })
    .parse(JSON.parse(run.closureIntent));
  if (
    closed.block !== control.closure.block ||
    closed.blockHash !== control.closure.blockHash ||
    evidenceJson(closed.intent) !== run.closureIntent ||
    evidenceJson(closed.references) !== evidenceJson(run.closeReferences) ||
    run.closeBlock?.number !== closed.block ||
    run.closeBlock.hash !== closed.blockHash
  )
    throw Error("The archived closure checkpoint changed.");
  await verifyResetTargets(ctx, network, { number: closed.block, hash: closed.blockHash });
  await audit.write(
    {
      v: 1,
      at: new Date(Number(intent.at) * 1000).toISOString(),
      actor: "agent",
      event: "execution",
      action: "close incomplete trap",
      reason: z.object({ reason: z.string() }).parse(closed.intent).reason,
      verdicts: [],
      inputs: {
        cash: String(DEMO.borrowerCash),
        due: "0",
        price8: "0",
        freeBills: String(DEMO.borrowerBills),
        loanId: null,
      },
      tx: closed.financial.map(row => row.hash),
      sha256: digest(run.closure),
    },
    JSON.parse(run.closure),
    run.id + "/closed-incomplete",
    { isolated: true, confirmed: true },
  );
  await audit.verifyReadback!(run.id);
}

async function verifyTrapPreparation(ctx: Context, run: TrapRun, network: SliceNetwork) {
  if (
    !run.resetBlock ||
    !run.anchor ||
    !run.start ||
    !run.maturity ||
    BigInt(run.maturity) !== BigInt(run.start) + DEMO.billDays * DEMO.secondsPerDay
  )
    throw Error("The trap lacks its original reset and fixed feed clock.");
  await verifyResetTargets(ctx, network, run.resetBlock);
  const ledger = getLedger(ctx),
    feed = address.parse(ctx.store.feed!.address),
    proof = await network.proof(run.anchor.hash);
  if (
    proof.status !== "success" ||
    proof.block !== BigInt(run.anchor.block) ||
    proof.blockHash !== run.anchor.blockHash ||
    !isAddressEqual(proof.from, who(ctx, "operator")) ||
    !isAddressEqual(proof.to, feed) ||
    proof.value !== 0n ||
    proof.data !==
      encodeFunctionData({ abi: feedAbi, functionName: "setMaturityTimestamp", args: [BigInt(run.maturity)] }) ||
    !(await network.canonical(proof.block, proof.blockHash))
  )
    throw Error("The original feed anchor receipt changed.");
  for (const [name, value] of [
    ["maturityTimestamp", BigInt(run.maturity)],
    ["discountRateBps", DEMO.discountRateBps],
    ["secondsPerDay", DEMO.secondsPerDay],
    ["pinnedUpdatedAt", 0n],
  ] as const)
    if ((await view<bigint>(ledger, feed, feedAbi, name, [], proof.block)) !== value)
      throw Error("The original feed anchor getters changed.");
  for (const [id, intent] of Object.entries(run.reset)) {
    const attempts = ctx.store.transactions[id];
    if (!attempts?.length || attempts.at(-1)?.state !== "success")
      throw Error("The original reset effect lacks its successful receipt.");
    for (const row of attempts) {
      const observed = await network.proof(row.hash);
      if (
        observed.status !== row.state ||
        !isAddressEqual(observed.from, who(ctx, intent.signer)) ||
        !isAddressEqual(observed.to, intent.to) ||
        observed.data.toLowerCase() !== intent.data.toLowerCase() ||
        observed.value !== 0n ||
        !(await network.canonical(observed.block, observed.blockHash))
      )
        throw Error("An original reset effect receipt changed.");
    }
  }
  for (const [id, attempts] of trapTransactions(ctx, run))
    for (const row of attempts) {
      const observed = await network.proof(row.hash);
      if (observed.status !== row.state || !(await network.canonical(observed.block, observed.blockHash)))
        throw Error("The original financial receipt inventory changed: " + id);
      const gas = run.gas[id];
      if (
        gas &&
        (!isAddressEqual(observed.from, who(ctx, "operator")) ||
          !isAddressEqual(observed.to, gas.address) ||
          observed.data !== "0x" ||
          observed.value !== BigInt(gas.amount))
      )
        throw Error("An original gas funding receipt differs from its bounded deficit.");
    }
}

export function reconcileTrapPhase(run: TrapRun, state: RunState, save: () => void) {
  const saved = state.read(),
    control = saved.trapControl;
  if (control?.id !== run.id) return;
  if (control.predecessor !== run.predecessor) throw Error("The original trap predecessor changed.");
  if (control.phase === "closing" && run.phase === "running") {
    if (!run.closureIntent) throw Error("The closing control lacks its original failure intent.");
    run.phase = "closing";
    save();
  }
  if (control.phase === "complete" && run.phase === "running") {
    if (saved.scenario?.id !== run.id || !saved.scenario.done || !run.terminal || !run.terminalCandidate)
      throw Error("The completed control lacks its original terminal proof.");
    run.phase = "complete";
    save();
  }
  if (control.phase === "closed-incomplete" && run.phase === "closing") {
    const archived = saved.trapArchives?.[run.id];
    if (
      !run.closure ||
      control.closure?.evidenceHash !== digest(run.closure) ||
      archived?.done !== false ||
      archived.disposition !== "closed-incomplete" ||
      saved.scenario !== null
    )
      throw Error("The archived control lacks its original closure proof.");
    run.phase = "closed-incomplete";
    save();
  }
}
