import { readPrivateFile, writePrivateFile } from "../../../ens/src/private-file";
import { type assessAnnouncement, assessmentSchema } from "./assess";
import { storePath } from "./store";
import type { Assessment } from "./types";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { z } from "zod/v4";

export type NoticeCache = { assess(notice: string, now: bigint): Promise<Assessment> };
type Assessed = Extract<Assessment, { status: "assessed" }>;
const cacheSchema = z.record(z.string().regex(/^[a-f0-9]{64}$/), assessmentSchema);
type CacheState = {
  stored: Record<string, z.infer<typeof assessmentSchema>>;
  cache: Map<string, Assessed>;
  pending: Map<string, Promise<Assessment>>;
};
const globalForNotices = globalThis as unknown as { __overnightNoticeCaches?: Map<string, CacheState> };
const fileCaches = (globalForNotices.__overnightNoticeCaches ??= new Map());

export const NOTICE_FILE = ".overnight-notices.json";
function readStored(file: string): z.infer<typeof cacheSchema> {
  if (!existsSync(file)) return {};
  let contents: unknown;
  try {
    contents = JSON.parse(readPrivateFile(file));
  } catch {
    throw new Error("The notice cache could not be read safely.");
  }
  const parsed = cacheSchema.safeParse(contents);
  if (!parsed.success) throw new Error("The notice cache is malformed.");
  return parsed.data;
}
function decodeAssessment(value: z.infer<typeof assessmentSchema>): Assessed {
  return {
    status: "assessed",
    ...value,
    rateBps: value.rateBps === null ? null : BigInt(value.rateBps),
    marginCalls: value.marginCalls.map(call => ({
      thresholdBps: BigInt(call.thresholdBps),
      effectiveAt: BigInt(call.effectiveAt),
    })),
  };
}
export function readNoticeAssessments(file = NOTICE_FILE): NoticeCache {
  const stored = readStored(file);
  return {
    async assess(notice) {
      const value = stored[createHash("sha256").update(notice, "utf8").digest("hex")];
      return value
        ? decodeAssessment(value)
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
  state ??= { stored: {}, cache: new Map(), pending: new Map() };
  const { stored, cache, pending } = state;
  if (fresh && file && existsSync(file)) {
    const persisted = readStored(file);
    Object.assign(stored, persisted);
    for (const [hash, value] of Object.entries(persisted)) cache.set(hash, decodeAssessment(value));
  }
  if (key) fileCaches.set(key, state);
  return {
    async assess(notice, now) {
      const hash = createHash("sha256").update(notice, "utf8").digest("hex");
      const existing = cache.get(hash);
      if (existing) return structuredClone(existing);
      let request = pending.get(hash);
      if (!request) {
        request = (async () => {
          const result = await assess(notice, now);
          if (result.status === "assessed") {
            const value = {
              confidenceBps: result.confidenceBps,
              avoid: result.avoid,
              reason: result.reason,
              rateBps: result.rateBps === null ? null : Number(result.rateBps),
              marginCalls: result.marginCalls.map(call => ({
                thresholdBps: Number(call.thresholdBps),
                effectiveAt: String(call.effectiveAt),
              })),
            };
            if (file) {
              writePrivateFile(file, JSON.stringify({ ...stored, [hash]: value }));
              stored[hash] = value;
            }
            cache.set(hash, structuredClone(result));
          }
          return result;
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
