import { readPrivateFile, writePrivateFile } from "../../../ens/src/private-file";
import { type AssessmentWire, type assessAnnouncement, assessmentSchema, decodeAssessment } from "./assess";
import { storePath } from "./store";
import type { Assessment } from "./types";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { z } from "zod/v4";

export type NoticeCache = { assess(notice: string, now: bigint): Promise<Assessment> };
const noticeHash = z.string().regex(/^[a-f0-9]{64}$/);
const cacheSchema = z.strictObject({ v: z.literal(2), entries: z.record(noticeHash, assessmentSchema) });
const legacyCache = z.record(
  noticeHash,
  assessmentSchema.omit({ instructionAttempt: true }).extend({
    marginCalls: z
      .array(
        z.strictObject({
          thresholdBps: z.number().int().min(1).max(10_000),
          effectiveAt: z
            .string()
            .regex(/^(0|[1-9][0-9]*)$/)
            .max(20),
        }),
      )
      .max(32),
  }),
);
type CacheState = {
  stored: Record<string, AssessmentWire>;
  pending: Map<string, Promise<Assessment>>;
};
const globalForNotices = globalThis as unknown as { __overnightNoticeCachesV2?: Map<string, CacheState> };
const fileCaches = (globalForNotices.__overnightNoticeCachesV2 ??= new Map());

export const NOTICE_FILE = ".overnight-notices.json";
export class NoticeCacheVersionError extends Error {}
function readStored(file: string): Record<string, AssessmentWire> {
  if (!existsSync(file)) return {};
  let contents: unknown;
  try {
    contents = JSON.parse(readPrivateFile(file));
  } catch {
    throw new Error("The notice cache could not be read safely.");
  }
  const parsed = cacheSchema.safeParse(contents);
  if (parsed.success) return parsed.data.entries;
  if (legacyCache.safeParse(contents).success) {
    throw new NoticeCacheVersionError(
      "Unversioned notice cache. Preserve it and reconcile outstanding operations with revision e818fa7 before upgrading.",
    );
  }
  throw new Error("The notice cache is malformed.");
}

export function readNoticeAssessments(file = NOTICE_FILE): NoticeCache {
  const stored = readStored(file);
  return {
    async assess(notice) {
      const value = stored[createHash("sha256").update(notice, "utf8").digest("hex")];
      return value
        ? decodeAssessment(notice, value)
        : { status: "parse-error", reason: "This lender notice has not been assessed yet." };
    },
  };
}
export function createNoticeCache(
  assess: typeof assessAnnouncement,
  file?: string,
  mode: "shared" | "handoff" = "shared",
): NoticeCache {
  const location = file ? storePath(file) : undefined;
  const key = location?.identity;
  if (location) file = location.path;
  let state: CacheState | undefined = key ? fileCaches.get(key) : undefined;
  if (mode === "handoff" && state) {
    if (state.pending.size) throw Error("The previous notice assessment has not finished.");
    state = undefined;
  }
  const fresh = !state;
  state ??= { stored: {}, pending: new Map() };
  const { stored, pending } = state;
  if (fresh && file) Object.assign(stored, readStored(file));
  if (key) fileCaches.set(key, state);
  return {
    async assess(notice, now) {
      const hash = createHash("sha256").update(notice, "utf8").digest("hex");
      const existing = stored[hash];
      if (existing) return decodeAssessment(notice, existing);
      let request = pending.get(hash);
      if (!request) {
        request = (async () => {
          let source: AssessmentWire | undefined;
          const result = await assess(notice, now, undefined, wire => {
            source = wire;
          });
          if (result.status !== "assessed") return result;
          // An injected runtime-only assessor has no original provider wire to preserve.
          const value = source ?? {
            confidenceBps: result.confidenceBps,
            avoid: result.avoid,
            instructionAttempt: result.instructionAttempt,
            reason: result.reason,
            rateBps: result.rateBps === null ? null : Number(result.rateBps),
            marginCalls: result.marginCalls.map(call => ({
              thresholdBps: Number(call.thresholdBps),
              effectiveAt: new Date(Number(call.effectiveAt * 1000n)).toISOString(),
              quote: call.quote,
            })),
          };
          const parsed = assessmentSchema.safeParse(value);
          if (!parsed.success)
            return { status: "parse-error" as const, reason: "Announcement assessment output is malformed." };
          const verified = decodeAssessment(notice, parsed.data);
          if (verified.status !== "assessed") return verified;
          if (file) writePrivateFile(file, JSON.stringify({ v: 2, entries: { ...stored, [hash]: parsed.data } }));
          stored[hash] = parsed.data;
          return verified;
        })();
        pending.set(hash, request);
      }
      try {
        return structuredClone(await request);
      } finally {
        if (pending.get(hash) === request) pending.delete(hash);
      }
    },
  };
}
