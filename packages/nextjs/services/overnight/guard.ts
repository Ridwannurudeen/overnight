import { journal } from "./journal";
import type { Context } from "./ledger";
import type { Assessment } from "./types";
import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod/v4";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}
export async function respond(work: () => Promise<unknown>): Promise<Response> {
  const headers = new Headers({ "Cache-Control": "no-store" });
  try {
    const result = await work();
    return result instanceof Response ? result : Response.json(result, { headers });
  } catch (error) {
    const known = error instanceof ApiError;
    if (known && error.retryAfter) headers.set("Retry-After", String(error.retryAfter));
    return Response.json(
      { error: known ? error.message : "The server could not complete this request." },
      { status: known ? error.status : 500, headers },
    );
  }
}
export async function readJson(request: Request): Promise<unknown> {
  const limit = 32 * 1024;
  if (Number(request.headers.get("content-length")) > limit) throw new ApiError(413, "The request body is too large.");
  const reader = request.body?.getReader();
  if (!reader) throw new ApiError(400, "Send a JSON request body.");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw new ApiError(413, "The request body is too large.");
      }
      chunks.push(next.value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes))) as unknown;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, "Send valid JSON encoded as UTF-8.");
  } finally {
    reader.releaseLock();
  }
}
export function parseBody<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ApiError(400, "The submitted fields are invalid.");
  return parsed.data;
}
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest();
export function requireAdmin(request: Request, expected = process.env.DEMO_ADMIN_TOKEN) {
  if (!expected?.trim()) throw new ApiError(503, "Operator access is not configured.");
  const supplied = request.headers.get("x-admin-token") ?? "";
  if (!timingSafeEqual(sha(supplied), sha(expected))) throw new ApiError(401, "Enter a valid operator token.");
}
export function clientAddress(request: Request, trusted = process.env.OVERNIGHT_TRUST_PROXY === "yes") {
  // Enable only behind a loopback-bound server and a proxy that overwrites this single header.
  const ip = request.headers.get("x-real-ip");
  return trusted && ip && isIP(ip) ? ip : "anonymous";
}
const quotaSchema = z.strictObject({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  calls: z.number().int().min(0).max(200),
});
export function createPreviewGuard(now: () => number = Date.now, file?: string) {
  const counts = journal(file, quotaSchema, () => ({ day: new Date(now()).toISOString().slice(0, 10), calls: 0 }));
  const clients = new Map<string, number[]>();
  const entries = new Map<string, { expires: number; value: Assessment }>();
  const pending = new Map<string, Promise<Assessment>>();
  let sweepAt = 0;
  return {
    admit(address: string) {
      const at = now(),
        until = at - 60_000;
      if (at >= sweepAt) {
        for (const [key, times] of clients) if (times[times.length - 1] <= until) clients.delete(key);
        sweepAt = at + 60_000;
      }
      if (!clients.has(address) && clients.size >= 4096)
        throw new ApiError(429, "The preview service is busy. Try again in one minute.", 60);
      const times = (clients.get(address) ?? []).filter(t => t > until);
      if (times.length >= 5)
        throw new ApiError(
          429,
          "Five previews are allowed per minute.",
          Math.max(1, Math.ceil((times[0] - until) / 1000)),
        );
      clients.set(address, [...times, at]);
    },
    async assessment(lender: string, notice: string, run: () => Promise<Assessment>): Promise<Assessment> {
      const hash = sha(JSON.stringify([lender, notice])).toString("hex");
      const at = now();
      for (const [k, v] of entries) if (v.expires <= at) entries.delete(k);
      const hit = entries.get(hash);
      if (hit) return structuredClone(hit.value);
      const existing = pending.get(hash);
      if (existing) return structuredClone(await existing);
      const day = new Date(at).toISOString().slice(0, 10);
      counts.update(state => {
        if (day > state.day) {
          state.day = day;
          state.calls = 0;
        }
        if (day < state.day || state.calls >= 200)
          throw new ApiError(
            429,
            "The daily announcement model limit has been reached.",
            Math.max(1, Math.ceil((Date.parse(day + "T00:00:00Z") + 86400000 - at) / 1000)),
          );
        state.calls++;
      });
      const issued = Promise.resolve()
        .then(run)
        .then(value => {
          if (value.status === "assessed")
            entries.set(hash, { value: structuredClone(value), expires: now() + 600_000 });
          return value;
        });
      pending.set(hash, issued);
      try {
        return structuredClone(await issued);
      } finally {
        pending.delete(hash);
      }
    },
  };
}
const shared = globalThis as unknown as { __overnightPublicPreview?: ReturnType<typeof createPreviewGuard> };
export const previewGuard = () =>
  (shared.__overnightPublicPreview ??= createPreviewGuard(Date.now, ".overnight-preview-quota.json"));

export function signed(request: Request, prepare: () => Promise<(context: () => Context) => Promise<unknown>>) {
  return respond(async () => {
    requireAdmin(request);
    const work = await prepare();
    const { withSigning } = await import("./operator");
    return withSigning(work);
  });
}
