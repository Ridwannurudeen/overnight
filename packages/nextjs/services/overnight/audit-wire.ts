import { lenderDecisionSchema } from "./lender";
import { createHash } from "node:crypto";
import { z } from "zod/v4";

export const topicSchema = z.string().regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.[1-9]\d*$/);
export const eventIdSchema = z
  .string()
  .min(1)
  .max(180)
  .regex(/^[a-zA-Z0-9._:/-]+$/)
  .refine(v => !Object.hasOwn(Object.prototype, v), "Invalid audit event identity.");
export const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const recordSchema = z.strictObject({
  v: z.literal(1),
  at: z.iso.datetime(),
  actor: z.enum(["agent", "bot", "guardian", "lender"]),
  event: z.enum(["decision", "execution", "margin-call", "liquidation", "approval"]),
  action: z.string(),
  reason: z.string(),
  requestedFloorBps: z.string().regex(/^\d+$/).optional(),
  lenderDecision: lenderDecisionSchema.optional(),
  verdicts: z.array(z.tuple([z.string(), z.string()])),
  inputs: z.strictObject({
    cash: z.string(),
    due: z.string(),
    price8: z.string(),
    freeBills: z.string(),
    heldBills: z.string().optional(),
    loanId: z.string().nullable(),
  }),
  tx: z.array(z.string()),
  receipts: z.array(z.tuple([z.string(), z.enum(["success", "reverted", "pending"])])).optional(),
  sha256: digestSchema,
});
export type AuditRecord = z.infer<typeof recordSchema>;
export type PublishedRecord = AuditRecord & { sequence: number; consensusAt: string };
export const digest = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export function evidenceJson(value: unknown): string {
  const text = JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "bigint") return v.toString();
    if (v && typeof v === "object" && !Array.isArray(v))
      return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    return v;
  });
  if (text === undefined) throw Error("Missing audit evidence.");
  return text;
}
const MAX_PARTS = 512;
const PAGE_SIZE = 100;
const single = z.strictObject({ id: eventIdSchema, r: recordSchema });
const fragment = z.strictObject({
  id: eventIdSchema,
  h: digestSchema,
  i: z.number().int().nonnegative(),
  n: z.number().int().min(2).max(MAX_PARTS),
  b: z.string(),
});
const decoder = new TextDecoder("utf-8", { fatal: true });
export function encodeRecord(eventId: string, record: AuditRecord): string[] {
  const id = eventIdSchema.parse(eventId);
  record = recordSchema.parse(record);
  const direct = JSON.stringify({ id, r: record });
  if (Buffer.byteLength(direct) <= 1024) return [direct];
  const bytes = Buffer.from(JSON.stringify(record)),
    h = digest(bytes);
  // Base64 expansion and the longest legal event ID still leave room for the envelope.
  const size = 540,
    n = Math.ceil(bytes.length / size);
  if (n > MAX_PARTS) throw Error("Audit projection exceeds the 512-part reader limit.");
  return Array.from({ length: n }, (_, i) => {
    const part = JSON.stringify({ id, h, i, n, b: bytes.subarray(i * size, (i + 1) * size).toString("base64") });
    if (Buffer.byteLength(part) > 1024) throw Error("Audit part exceeds 1024 bytes.");
    return part;
  });
}
function base64(text: string): Buffer {
  const bytes = Buffer.from(text, "base64");
  if (bytes.toString("base64") !== text) throw Error("Invalid base64 audit data.");
  return bytes;
}
const rowSchema = z.object({
  topic_id: topicSchema,
  sequence_number: z.number().int().positive().safe(),
  consensus_timestamp: z.string().regex(/^\d+\.\d{1,9}$/),
  message: z.string().max(1368),
});
const pageSchema = z.object({
  messages: z.array(rowSchema).max(PAGE_SIZE),
  links: z.object({ next: z.string().nullable() }),
});
export const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";
export async function mirrorJson(url: string, fetcher: typeof fetch, notFound = false): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetcher(url, { cache: "no-store", signal: AbortSignal.timeout(12000), redirect: "error" });
    if (notFound && response.status === 404) return null;
    if (response.ok) return response.json();
    if (attempt === 3 || (response.status !== 429 && (response.status < 500 || response.status > 599)))
      throw Object.assign(Error("Hedera mirror returned HTTP " + response.status + "."), { status: response.status });
    await response.body?.cancel();
    await new Promise<void>(resolve => setTimeout(resolve, 400 * 2 ** attempt));
  }
}
export async function readAuditMessages(
  topicId: string | null,
  limit = 25,
  fetcher: typeof fetch = fetch,
): Promise<PublishedRecord[]> {
  if (!Number.isInteger(limit) || limit < 0 || limit > 100) throw Error("Audit limit must be between 0 and 100.");
  if (topicId === null || limit === 0) return [];
  topicSchema.parse(topicId);
  const records = new Map<string, PublishedRecord>();
  const groups = new Map<
    string,
    { hash: string; count: number; pieces: Map<number, string>; copies: Map<number, string>; seq: number; time: string }
  >();
  const seen = new Map<string, string>();
  let cursor: number | undefined;
  // Budget every supported logical record at its maximum size plus one complete physical duplicate.
  const pageLimit = Math.ceil((limit * MAX_PARTS * 2) / PAGE_SIZE) + 1;
  for (let page = 0; page < pageLimit; page++) {
    const url = new URL(MIRROR + "/topics/" + topicId + "/messages");
    url.searchParams.set("order", "desc");
    url.searchParams.set("limit", String(PAGE_SIZE));
    if (cursor !== undefined) url.searchParams.set("sequencenumber", "lt:" + cursor);
    const body = pageSchema.parse(await mirrorJson(url.href, fetcher));
    for (const row of body.messages) {
      if (row.topic_id !== topicId || (cursor !== undefined && row.sequence_number >= cursor))
        throw Error("Mirror audit page order or topic mismatch.");
      cursor = row.sequence_number;
      const bytes = base64(row.message);
      if (bytes.length > 1024) throw Error("Oversized HCS message.");
      const value: unknown = JSON.parse(decoder.decode(bytes));
      const full = single.safeParse(value);
      if (full.success) {
        const { id, r } = full.data,
          h = digest(bytes);
        if (groups.has(id) || (seen.has(id) && seen.get(id) !== h)) throw Error("Conflicting HCS replicas.");
        seen.set(id, h);
        if (!records.has(id))
          records.set(id, { ...r, sequence: row.sequence_number, consensusAt: row.consensus_timestamp });
      } else {
        const { id, h, i, n, b } = fragment.parse(value);
        if (i >= n || seen.has(id)) throw Error("Conflicting HCS fragments.");
        const g = groups.get(id) ?? {
          hash: h,
          count: n,
          pieces: new Map<number, string>(),
          copies: new Map<number, string>(),
          seq: row.sequence_number,
          time: row.consensus_timestamp,
        };
        if (g.hash !== h || g.count !== n || (g.copies.has(i) && g.copies.get(i) !== row.message))
          throw Error("Conflicting HCS fragments.");
        g.pieces.set(i, b);
        g.copies.set(i, row.message);
        groups.set(id, g);
        if (g.pieces.size === n && !records.has(id)) {
          const merged = Buffer.concat(Array.from({ length: n }, (_, j) => base64(g.pieces.get(j)!)));
          if (digest(merged) !== h) throw Error("HCS projection digest mismatch.");
          const r = recordSchema.parse(JSON.parse(decoder.decode(merged)));
          records.set(id, { ...r, sequence: g.seq, consensusAt: g.time });
        }
      }
    }
    const cutoff = [...records.values()].map(r => r.sequence).sort((a, b) => b - a)[limit - 1] ?? 0;
    const missing = [...groups].some(([id, g]) => !records.has(id) && g.seq >= cutoff);
    if (!missing && (records.size >= limit || !body.links.next))
      return [...records.values()].sort((a, b) => b.sequence - a.sequence).slice(0, limit);
    if (!body.messages.length || !body.links.next) throw Error("Incomplete HCS audit entry.");
  }
  throw Error("HCS audit read exceeded its pagination limit.");
}
