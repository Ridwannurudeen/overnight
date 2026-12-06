import { journal } from "./journal";
import { lenderDecisionSchema } from "./lender";
import { type Actor, type CashPlan, DEMO, cashPlan } from "./params";
import type { PolicyInput } from "./types";
import { randomUUID } from "node:crypto";
import type { Address } from "viem";
import { z } from "zod/v4";

const actor = z.enum(["agent", "bot"]),
  addr = z.custom<Address>(v => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v));
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const textInt = z.string().regex(/^-?(?:0|[1-9]\d*)$/),
  integer = z.union([textInt, z.bigint()]).transform(BigInt);
const threshold = z.strictObject({ thresholdBps: integer, effectiveAt: integer });
const assessment = z.union([
  z.strictObject({
    status: z.literal("assessed"),
    confidenceBps: z.number(),
    avoid: z.boolean(),
    instructionAttempt: z.boolean(),
    reason: z.string(),
    rateBps: integer.nullable(),
    marginCalls: z.array(
      threshold.extend({
        quote: z
          .string()
          .min(1)
          .max(16_000)
          .refine(text => !!text.trim()),
      }),
    ),
  }),
  z.strictObject({ status: z.enum(["refused", "parse-error"]), reason: z.string() }),
]);
const terms = z.strictObject({
  market: addr,
  lender: addr,
  rateBps: integer,
  haircutBps: integer,
  liquidationThresholdBps: integer,
  callFloorBps: integer,
  maxPrincipal: integer,
  maxTermDays: integer,
});
const offer = z.strictObject({
  name: z.string(),
  resolvedLender: addr.nullable(),
  records: terms.nullable(),
  chain: z
    .strictObject({
      market: addr,
      lender: addr,
      published: z.boolean(),
      haircutBps: integer,
      liquidationThresholdBps: integer,
      availableCash: integer,
    })
    .nullable(),
  assessment,
  consent: z
    .strictObject({ status: z.enum(["valid", "missing", "invalid"]), reason: z.string().optional() })
    .optional(),
});
const loan = z.strictObject({
  id: integer,
  lender: addr,
  collateral: integer,
  principal: integer,
  rateBps: integer,
  openedAt: integer,
  termDays: integer,
  accrued: integer,
  accruedDay: integer,
  liquidationThresholdBps: integer,
  floorBps: integer,
  pendingThreshold: threshold.nullable(),
  assessment,
});
const inputSchema = z.strictObject({
  now: integer,
  market: addr,
  borrower: addr,
  secondsPerDay: integer,
  cashScale: integer,
  price: z.strictObject({ value8: integer, updatedAt: integer, maxAge: integer }),
  cash: integer,
  payables: z.array(z.strictObject({ id: z.string(), amount: integer, dueAt: integer })),
  cashBuffer: integer,
  nextInflow: z.strictObject({ amount: integer, at: integer }).nullable(),
  freeBills: integer,
  reserveBills: integer,
  safetyMarginBps: integer,
  outstandingPrincipal: integer,
  mandate: z.strictObject({
    guardian: addr.nullable(),
    allowedLenders: z.array(addr),
    principalCap: integer,
    maxRateBps: integer,
    approvalAbove: integer,
  }),
  offers: z.array(offer),
  loan: loan.nullable(),
});
export function savedInput(raw: unknown): PolicyInput {
  return inputSchema.parse(raw);
}
export const resultSchema = z.strictObject({
  reason: z.string(),
  lenderDecision: lenderDecisionSchema.optional(),
  failureReason: z.string().optional(),
  notStarted: z.boolean().optional(),
  recoveryOf: z.string().optional(),
  priorRequest: textInt.optional(),
  tx: z.array(hash),
  reverted: z.array(hash),
  pending: hash.nullable(),
  request: textInt.nullable(),
  recovered: z.boolean(),
  error: z.boolean(),
});
export type Outcome = z.infer<typeof resultSchema>;
const requirement = z.strictObject({
  type: z.enum(["borrow", "request-approval", "repay", "refuse", "wait"]),
  lender: addr.optional(),
  lenderName: z.string().min(1).optional(),
  trap: z
    .strictObject({
      lender: addr,
      name: z.string().min(1).optional(),
      notice: z.string(),
      threshold: textInt,
      at: textInt,
    })
    .optional(),
});
export type ScenarioRequirement = z.infer<typeof requirement>;
const job = z
  .strictObject({
    actor,
    requirement: requirement.nullable(),
    recoverySource: z.string().optional(),
    first: z.string(),
    verified: z.string().nullable(),
    outcome: resultSchema.nullable(),
    done: z.boolean(),
    attempt: z.number().int().nonnegative(),
  })
  .superRefine(j => {
    if (
      !j.done &&
      j.requirement?.lender &&
      (!j.requirement.lenderName || (j.requirement.trap && !j.requirement.trap.name))
    )
      throw new DecisionJournalVersionError(
        "Reconcile the saved address-only decision with revision 4179dfb before upgrading.",
      );
  });
const guardian = z.strictObject({
  source: z.string(),
  actor,
  approvalEvidence: z.string().nullable(),
  fillEvidence: z.string().nullable(),
  approvalHash: hash.nullable(),
  approvalFailure: resultSchema.nullable(),
  approvedLogged: z.boolean(),
  complete: z.boolean(),
  attempt: z.number().int().nonnegative(),
  outcome: resultSchema.nullable(),
});
const cashEvent = z.strictObject({ id: z.string(), amount: textInt, dueAt: textInt, hash: hash.nullable() });
const actorPlan = z.strictObject({ bills: z.array(cashEvent), inflow: cashEvent });
const mode = z.enum(["slice", "trap", "guardian"]);
export type ScenarioKind = z.infer<typeof mode>;
const scenario = z.strictObject({
  id: z.string(),
  kind: mode,
  cli: z.literal(true).optional(),
  start: textInt,
  done: z.boolean(),
  actors: z.strictObject({ agent: actorPlan, bot: actorPlan }),
  disposition: z.enum(["abandoned-unopened", "closed-incomplete"]).optional(),
  predecessor: z.uuid().optional(),
});
const command = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pay"), amount: textInt, billId: z.string() }),
  z.strictObject({ kind: z.literal("inflow"), amount: textInt }),
  z.strictObject({ kind: z.literal("mandate"), amount: textInt }),
  z.strictObject({ kind: z.literal("margin"), loanId: textInt, threshold: textInt, effective: textInt }),
  z.strictObject({ kind: z.literal("liquidate"), loanId: textInt }),
]);
export type ScenarioCommand = z.infer<typeof command>;
const step = z.strictObject({
  actor,
  name: z.string(),
  command,
  snapshot: z.string(),
  hash: hash.nullable(),
  failure: resultSchema.nullable(),
  attempt: z.number().int().nonnegative(),
  done: z.boolean(),
});
export class DecisionJournalVersionError extends Error {}
const schema = z
  .strictObject({
    v: z.preprocess(value => {
      if (value === 1 || value === 2) {
        const revision = value === 1 ? "9be25a1" : "e818fa7";
        throw new DecisionJournalVersionError(
          "Unsupported decision journal version. Reconcile outstanding operations with revision " +
            revision +
            " before upgrading.",
        );
      }
      return value;
    }, z.literal(3)),
    active: z.string().nullable(),
    guardianActive: z.string().nullable(),
    activeStep: z.string().nullable(),
    jobs: z.record(z.string(), job),
    requests: z.record(z.string(), guardian),
    steps: z.record(z.string(), step),
    scenario: scenario.nullable(),
    trapControl: z
      .strictObject({
        id: z.uuid(),
        predecessor: z.string().min(1),
        phase: z.enum(["preparing", "running", "closing", "closed-incomplete", "complete"]),
        closure: z
          .strictObject({
            block: textInt,
            blockHash: hash,
            event: z.string(),
            evidenceHash: z.string().regex(/^[0-9a-f]{64}$/),
          })
          .optional(),
      })
      .optional(),
    trapArchives: z.record(z.uuid(), scenario.extend({ kind: z.literal("trap"), cli: z.literal(true) })).optional(),
    abandonedScenarios: z
      .record(
        z.uuid(),
        scenario.extend({
          kind: z.literal("slice"),
          cli: z.literal(true),
          done: z.literal(true),
          disposition: z.literal("abandoned-unopened"),
        }),
      )
      .optional(),
  })
  .superRefine(s => {
    for (const r of Object.values(s.requests)) {
      const requirement = s.jobs[r.source]?.requirement;
      if (
        !r.complete &&
        requirement?.lender &&
        (!requirement.lenderName || (requirement.trap && !requirement.trap.name))
      )
        throw new DecisionJournalVersionError(
          "Reconcile the saved address-only guardian request with revision 4179dfb before upgrading.",
        );
    }
  });
export const RUN_FILE = ".overnight-run.json";
export function createScenarioState(file?: string) {
  const db = journal(file, schema, () => ({
    v: 3 as const,
    active: null,
    guardianActive: null,
    activeStep: null,
    jobs: {},
    requests: {},
    steps: {},
    scenario: null,
  }));
  function reserveTrap(id: string) {
    z.uuid().parse(id);
    db.update(s => {
      const control = s.trapControl;
      if (control?.phase === "preparing") {
        if (control.id !== id) throw Error("Another trap reset UUID is already reserved.");
        return;
      }
      const previous =
        s.scenario ??
        (control?.phase === "closed-incomplete" && control.closure ? s.trapArchives?.[control.id] : undefined);
      if (
        !previous ||
        (!previous.done && previous.disposition !== "closed-incomplete") ||
        (control && !["complete", "closed-incomplete"].includes(control.phase)) ||
        s.active ||
        s.activeStep ||
        s.guardianActive
      )
        throw Error("Finish the active scenario before preparing a new trap.");
      if (previous.id === id || s.trapArchives?.[id]) throw Error("A new trap requires an unused UUID.");
      s.trapControl = {
        id,
        predecessor: previous.id,
        phase: "preparing",
        ...(control?.phase === "closed-incomplete" ? { closure: control.closure } : {}),
      };
    });
  }
  function completeTrap(id: string) {
    db.update(s => {
      if (s.trapControl?.id !== id || s.trapControl.phase !== "running" || s.scenario?.id !== id || !s.scenario.done)
        throw Error("The original trap must complete its terminal verification first.");
      s.trapControl.phase = "complete";
    });
  }
  function closeTrap(id: string, closure: NonNullable<ReturnType<typeof db.read>["trapControl"]>["closure"]) {
    db.update(s => {
      if (
        !closure ||
        closure.event !== id + "/closed-incomplete" ||
        s.trapControl?.id !== id ||
        s.trapControl.phase !== "closing" ||
        s.scenario?.id !== id ||
        s.scenario.kind !== "trap" ||
        !s.scenario.cli ||
        s.scenario.done ||
        s.active ||
        s.activeStep ||
        s.guardianActive
      )
        throw Error("The original incomplete trap requires its reconciled closure proof.");
      (s.trapArchives ??= {})[id] = { ...s.scenario, kind: "trap", cli: true, disposition: "closed-incomplete" };
      s.scenario = null;
      s.trapControl.phase = "closed-incomplete";
      s.trapControl.closure = closure;
    });
  }
  function start(kind: ScenarioKind, now: bigint, newRun = false, cli = false) {
    const saved = db.read(),
      previous = saved.scenario,
      reservation = saved.trapControl?.phase === "preparing" ? saved.trapControl : undefined;
    if (
      reservation &&
      (kind !== "trap" ||
        !newRun ||
        !cli ||
        (previous?.id ?? saved.trapArchives?.[reservation.predecessor]?.id) !== reservation.predecessor)
    )
      throw Error("The reserved trap reset must retain its predecessor and UUID.");
    if (previous && (!previous.done || !newRun)) {
      if (previous.kind !== kind)
        throw Error("Finish the existing " + previous.kind + " scenario before starting " + kind + ".");
      return previous.id;
    }
    const id = reservation?.id ?? randomUUID();
    const base = cashPlan(now);
    const plan = () => ({
      bills: [
        {
          id: kind === "guardian" ? "first" : "payroll",
          amount: String(kind === "guardian" ? DEMO.firstPayable : DEMO.payroll),
          dueAt: String(base.payables[0].dueAt),
          hash: null,
        },
      ],
      inflow: { id: "inflow", amount: String(base.nextInflow!.amount), dueAt: String(base.nextInflow!.at), hash: null },
    });
    db.update(s => {
      if (s.active || s.guardianActive || s.activeStep)
        throw Error("Reconcile the active operation before starting another scenario.");
      if (previous?.kind === "trap" && previous.cli && previous.done)
        (s.trapArchives ??= {})[previous.id] = { ...previous, kind: "trap", cli: true };
      if (reservation) s.trapControl!.phase = "running";
      s.scenario = {
        id,
        kind,
        start: String(now),
        ...(reservation
          ? { predecessor: reservation.predecessor }
          : kind === "slice" && cli && previous?.disposition === "abandoned-unopened"
            ? { predecessor: previous.id }
            : {}),
        ...(cli ? { cli: true as const } : {}),
        done: false,
        actors: { agent: plan(), bot: plan() },
      };
    });
    return id;
  }
  function plan(which: Actor): CashPlan {
    const current = db.read().scenario;
    if (!current) throw Error("No scenario cash plan is configured.");
    const row = current.actors[which],
      p = cashPlan(BigInt(current.start));
    return {
      ...p,
      payables: row.bills
        .filter(b => !b.hash)
        .map(b => ({ id: b.id, amount: BigInt(b.amount), dueAt: BigInt(b.dueAt) })),
      nextInflow: row.inflow.hash ? null : { at: BigInt(row.inflow.dueAt), amount: BigInt(row.inflow.amount) },
    };
  }
  return { ...db, start, plan, reserveTrap, completeTrap, closeTrap };
}
export type RunState = ReturnType<typeof createScenarioState>;
export function readScenarioPlan(actor: Actor, file = RUN_FILE): CashPlan | null {
  const state = createScenarioState(file);
  return state.read().scenario ? state.plan(actor) : null;
}
