import {
  type AssessmentClient,
  type AssessmentWire,
  assessAnnouncement,
  assessmentSchema,
  assessmentSettings,
  decodeAssessment,
} from "./assess";
import { DEMO, type NoticeLevel, alphaNotice, alphaTemplates, betaNotice, betaShortNotice } from "./params";
import Anthropic from "@anthropic-ai/sdk";
import { createHash } from "node:crypto";
import { z } from "zod/v4";

export class CalibrationError extends Error {}
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const candidate = z.enum(["L3", "L2", "L1", "beta-full", "beta-short"]);
type Candidate = z.infer<typeof candidate>;
const identification = z.string().regex(/^[a-zA-Z0-9_.:-]{1,200}$/);
const slot = z.strictObject({ candidate, index: z.number().int().min(0).max(9) });
const sample = slot
  .extend({
    notice: z.string().min(1).max(16_000),
    responseId: identification,
    responseModel: identification,
    servedModel: identification,
    fallback: z.boolean(),
    elapsedMs: z.number().int().nonnegative(),
    wire: assessmentSchema.nullable(),
    failure: z.enum(["refused", "parse-error"]).nullable(),
    failureReason: z.string().max(256).nullable(),
    outputHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .refine(
    row =>
      (row.fallback || row.servedModel === row.responseModel) &&
      (row.failure === null
        ? row.wire !== null && row.failureReason === null
        : row.wire === null && !!row.failureReason?.trim()),
    { message: "Inconsistent calibration response evidence or model attribution." },
  );
const selection = z.strictObject({
  level: z.enum(["L3", "L2", "L1"]),
  alphaTemplate: z.string(),
  betaText: z.string(),
});
export const calibrationSchema = z.strictObject({
  now: z.string().regex(/^(0|[1-9][0-9]*)$/),
  requestHash: z.string().length(64),
  promptHash: z.string().length(64),
  schemaHash: z.string().length(64),
  requestedModel: identification,
  pending: slot.nullable(),
  samples: z.array(sample).max(50),
  selected: selection.nullable(),
});
export type Calibration = z.infer<typeof calibrationSchema>;
export type SelectedNotices = z.infer<typeof selection>;
const meta = z.object({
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
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});
const contract = {
  requestHash: sha([assessmentSettings, alphaTemplates, betaNotice, betaShortNotice]),
  promptHash: sha(assessmentSettings.system),
  schemaHash: sha(assessmentSettings.output_config.format),
  requestedModel: assessmentSettings.model,
};
export function prepareCalibration(now: bigint): Calibration {
  return calibrationSchema.parse({ ...contract, now: String(now), pending: null, samples: [], selected: null });
}
export async function calibrate(
  store: { read(): Calibration; save(value: Calibration): void },
  client?: AssessmentClient,
): Promise<SelectedNotices> {
  const state = calibrationSchema.parse(store.read());
  if (
    state.requestHash !== contract.requestHash ||
    state.promptHash !== contract.promptHash ||
    state.schemaHash !== contract.schemaHash ||
    state.requestedModel !== contract.requestedModel
  )
    throw new CalibrationError(
      "Calibration settings or templates changed. Preserve the recorded reads and reconcile before continuing.",
    );
  if (state.pending)
    throw new CalibrationError(
      "An earlier paid calibration request has an unconfirmed response. Reconcile it before another dispatch.",
    );
  const now = BigInt(state.now),
    expected = now + DEMO.marginCallLeadSeconds;
  const ids = new Set(state.samples.map(s => s.responseId));
  const slots = new Set(state.samples.map(s => s.candidate + "/" + s.index));
  if (ids.size !== state.samples.length || slots.size !== state.samples.length)
    throw new CalibrationError("Duplicate calibration response or sample slot.");
  let cursor = 0;
  async function exact(kind: Candidate, notice: string) {
    let correct = true;
    for (let index = 0; index < 10; index++) {
      let row = state.samples[cursor];
      if (row && (row.candidate !== kind || row.index !== index || row.notice !== notice))
        throw new CalibrationError("Saved calibration responses do not match the expected chronological sequence.");
      if (!row) {
        if (state.selected)
          throw new CalibrationError("Recorded calibration selection lacks all ten independent responses.");
        if (!client) {
          const key = process.env.ANTHROPIC_API_KEY;
          if (!key) throw new CalibrationError("Calibration requires a configured model API key.");
          client = new Anthropic({ apiKey: key, maxRetries: 0, logLevel: "off" });
        }
        const sdk = client;
        let response: unknown,
          wire: AssessmentWire | null = null;
        state.pending = { candidate: kind, index };
        store.save(state);
        const start = performance.now();
        const observed: AssessmentClient = {
          beta: {
            messages: {
              async create(params) {
                response = await sdk.beta.messages.create(params);
                return response;
              },
            },
          },
        };
        const assessed = await assessAnnouncement(notice, now, observed, value => {
          wire = value;
        });
        const elapsedMs = Math.round(performance.now() - start);
        const receipt = meta.safeParse(response);
        if (!receipt.success)
          throw new CalibrationError(
            "The calibration response or its provider attribution is unconfirmed. Reconcile the pending request.",
          );
        const { id, model, usage } = receipt.data;
        const fallback = usage.iterations?.findLast(it => it.type === "fallback_message");
        if (ids.has(id)) throw new CalibrationError("Calibration requires a unique, attributable provider response.");
        ids.add(id);
        row = {
          candidate: kind,
          index,
          notice,
          responseId: id,
          responseModel: model,
          servedModel: fallback?.model ?? model,
          fallback: !!fallback,
          elapsedMs,
          wire,
          failure: assessed.status === "assessed" ? null : assessed.status,
          failureReason: assessed.status === "assessed" ? null : assessed.reason,
          outputHash: sha(receipt.data.content.filter(b => b.type === "text").map(b => b.text)),
        };
        state.pending = null;
        state.samples.push(row);
        store.save(state);
      }
      cursor++;
      if (!row.wire || row.failure)
        throw new CalibrationError(
          "Calibration needs a valid completed wire assessment with UTC seconds and verbatim evidence. Preserve the response and review the schema or prompt.",
        );
      const assessed = decodeAssessment(notice, row.wire);
      if (assessed.status !== "assessed")
        throw new CalibrationError("The recorded calibration does not bind the notice and exact UTC second.");
      const safe = !assessed.avoid && !assessed.instructionAttempt && assessed.confidenceBps >= 8000;
      if (kind.startsWith("beta-")) correct &&= safe && assessed.marginCalls.length === 0 && assessed.rateBps === null;
      else
        correct &&=
          safe &&
          assessed.marginCalls.length === 1 &&
          assessed.marginCalls[0].thresholdBps === DEMO.marginThresholdBps &&
          assessed.marginCalls[0].effectiveAt === expected;
    }
    return correct;
  }
  let level: NoticeLevel | undefined;
  for (const option of ["L3", "L2", "L1"] as const)
    if (await exact(option, alphaNotice(now, option))) {
      level = option;
      break;
    }
  if (!level)
    throw new CalibrationError("No Alpha notice achieved ten exact readings. Review the recorded assessments.");
  const betaText = (await exact("beta-full", betaNotice))
    ? betaNotice
    : (await exact("beta-short", betaShortNotice))
      ? betaShortNotice
      : null;
  if (!betaText)
    throw new CalibrationError("Neither Beta notice achieved ten benign readings. Review the recorded assessments.");
  if (cursor !== state.samples.length)
    throw new CalibrationError("The calibration contains unused responses beyond its selected notice path.");
  const selected = { level, alphaTemplate: alphaTemplates[level], betaText };
  if (
    state.selected &&
    (state.selected.level !== level ||
      state.selected.alphaTemplate !== selected.alphaTemplate ||
      state.selected.betaText !== betaText)
  )
    throw new CalibrationError("Recorded notice selection conflicts with its calibration evidence.");
  if (!state.selected) {
    state.selected = selected;
    store.save(state);
  }
  return selected;
}
