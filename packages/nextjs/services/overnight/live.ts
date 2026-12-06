import { HASHSCAN_URL } from "../repo/constants";
import { MIRROR, topicSchema } from "./audit-wire";
import { ApiError } from "./guard";
import { journal } from "./journal";
import { fromLoopback } from "./loopback";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { z } from "zod/v4";

// The public site queues at most one live run request. The owner's separate worker process claims it
// over loopback, runs the real slice with its own keys and reports public evidence back.
export const LIVE_FILE = ".overnight-live.json";
export const LIVE_OFF_FILE = ".overnight-live-off";
export const LIVE_DAILY_CAP = 12;
const CHALLENGE_MS = 120_000,
  PENDING_MS = 15 * 60_000,
  STALL_MS = 20 * 60_000,
  COOLDOWN_MS = 5 * 60_000,
  OFFLINE_MS = 5 * 60_000,
  CLIENT_WINDOW_MS = 3_600_000,
  CLIENT_CAP = 4,
  MAX_STEPS = 64;

const time = z.number().int().min(0);
const label = z.string().regex(/^[A-Za-z0-9 ._:/()-]{1,80}$/);
const hcs = z.strictObject({
  topic: topicSchema.max(40),
  sequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
});
const step = z.strictObject({
  label,
  at: time,
  transaction: z
    .string()
    .regex(/^0x[0-9a-f]{64}$/)
    .optional(),
  hcs: hcs.optional(),
});
const reasons = {
  "fresh-run": "A fresh slice ran on Hedera testnet and its receipts and HCS messages were verified.",
  "recorded-replay":
    "A fresh slice is not possible from the current state, so the worker re-verified the latest real run on Hedera testnet. No new transaction was sent.",
  "daily-limit": "Today's live run limit is reached. This request is served from the latest verified real run.",
  "spend-floor":
    "The worker could not confirm the testnet balances are above their safe floor. This request is served from the latest verified real run.",
  incomplete: "The run stopped before its evidence was verified. The project owner will resume it.",
  unavailable: "The worker could not start a run.",
  "end-state": "The run finished, but the borrower's final position did not match the expected clean state.",
  "journals-busy": "The project's journals have unfinished work, so no run was started.",
  expired: "No worker claimed this request in time.",
  stalled: "The worker stopped reporting progress.",
} as const;
type Reason = keyof typeof reasons;
const outcomes = {
  succeeded: ["fresh-run"],
  recorded: ["recorded-replay", "daily-limit", "spend-floor"],
  failed: ["incomplete", "unavailable", "end-state", "journals-busy"],
} as const satisfies Record<string, readonly Reason[]>;
const request = z.strictObject({
  id: z.uuid(),
  state: z.enum(["pending", "running", "succeeded", "recorded", "failed", "expired"]),
  requestedAt: time,
  claimedAt: time.nullable(),
  touchedAt: time.nullable(),
  finishedAt: time.nullable(),
  runId: z.uuid().nullable(),
  reason: z.enum(Object.keys(reasons) as [Reason, ...Reason[]]).nullable(),
  steps: z.array(step).max(MAX_STEPS),
  evidence: z.array(step).max(MAX_STEPS),
});
type LiveRequest = z.infer<typeof request>;
const stateSchema = z.strictObject({
  v: z.literal(1),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  admitted: z.number().int().min(0).max(LIVE_DAILY_CAP),
  spent: z.array(z.strictObject({ id: z.string().regex(/^[0-9a-f]{32}$/), expires: time })).max(64),
  current: request.nullable(),
  latest: request.nullable(),
  finishedAt: time.nullable(),
});
type LiveState = z.infer<typeof stateSchema>;
const claims = z.strictObject({
  v: z.literal(1),
  id: z.string().regex(/^[0-9a-f]{32}$/),
  expires: time,
  bits: z.number().int().min(1).max(32),
});

const stepInput = z.strictObject({
  label,
  transaction: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .optional(),
  hcs: hcs.optional(),
});
export const requestBody = z.strictObject({
  challenge: z.string().min(1).max(512),
  nonce: z.string().regex(/^[0-9a-z]{1,32}$/),
});
export const claimBody = z.strictObject({});
export const progressBody = stepInput.extend({ id: z.uuid() });
export const finishBody = z.strictObject({
  id: z.uuid(),
  outcome: z.enum(["succeeded", "recorded", "failed"]),
  reason: z.enum(Object.keys(reasons) as [Reason, ...Reason[]]),
  runId: z.uuid().optional(),
  evidence: z.array(stepInput).max(MAX_STEPS),
});
export type LiveStep = z.infer<typeof stepInput>;
export type LiveFinish = z.infer<typeof finishBody>;

const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const active = (r: LiveRequest | null) => r?.state === "pending" || r?.state === "running";
function zeroBits(digest: Uint8Array) {
  let bits = 0;
  for (const byte of digest) {
    if (byte !== 0) return bits + Math.clz32(byte) - 24;
    bits += 8;
  }
  return bits;
}
function publicStep(s: z.infer<typeof step>) {
  return {
    label: s.label,
    at: s.at,
    ...(s.transaction
      ? { transaction: { hash: s.transaction, link: HASHSCAN_URL + "/transaction/" + s.transaction } }
      : {}),
    ...(s.hcs
      ? {
          hcs: {
            topic: s.hcs.topic,
            sequence: s.hcs.sequence,
            link: MIRROR + "/topics/" + s.hcs.topic + "/messages/" + s.hcs.sequence,
            topicLink: HASHSCAN_URL + "/topic/" + s.hcs.topic,
          },
        }
      : {}),
  };
}
function publicRequest(r: LiveRequest) {
  return {
    id: r.id,
    state: r.state,
    requestedAt: r.requestedAt,
    claimedAt: r.claimedAt,
    finishedAt: r.finishedAt,
    runId: r.runId,
    reason: r.reason ? reasons[r.reason] : null,
    steps: r.steps.map(publicStep),
    evidence: r.evidence.map(publicStep),
  };
}
export type LiveStatus = ReturnType<ReturnType<typeof createLiveLane>["status"]>;
const refusal = (status: number, error: string, extra: object) =>
  Response.json({ error, ...extra }, { status, headers: { "Cache-Control": "no-store" } });

export function createLiveLane(
  options: { now?: () => number; file?: string; secret?: string; bits?: number; off?: () => boolean } = {},
) {
  const now = options.now ?? Date.now,
    off = options.off ?? (() => false),
    bits = options.bits ?? 14;
  const secret = options.secret ?? randomBytes(32).toString("hex");
  const db = journal(options.file, stateSchema, () => ({
    v: 1 as const,
    day: utcDay(now()),
    admitted: 0,
    spent: [],
    current: null,
    latest: null,
    finishedAt: null,
  }));
  const clients = new Map<string, number[]>();
  const spent = new Map<string, number>();
  let sweepAt = 0,
    seenAt: number | null = null;
  const mac = (purpose: string, text: string) => createHmac("sha256", secret).update(purpose + ":" + text);
  function settle(state: LiveState, at: number) {
    const day = utcDay(at);
    if (day > state.day) {
      state.day = day;
      state.admitted = 0;
    }
    state.spent = state.spent.filter(s => s.expires > at);
    const r = state.current;
    if (r?.state === "pending" && at - r.requestedAt >= PENDING_MS)
      Object.assign(r, { state: "expired", reason: "expired", finishedAt: at });
    if (r?.state === "running" && at - (r.touchedAt ?? r.requestedAt) >= STALL_MS) {
      Object.assign(r, { state: "failed", reason: "stalled", finishedAt: at });
      state.finishedAt = at;
    }
  }
  function settled() {
    const state = db.read();
    settle(state, now());
    return state;
  }
  const latestRunId = () => settled().latest?.runId ?? null;
  function admitClient(address: string, at: number) {
    const key = mac("client", address).digest("hex").slice(0, 32),
      since = at - CLIENT_WINDOW_MS;
    if (at >= sweepAt) {
      for (const [k, times] of clients) if (times[times.length - 1] <= since) clients.delete(k);
      for (const [id, expires] of spent) if (expires <= at) spent.delete(id);
      sweepAt = at + 60_000;
    }
    if (!clients.has(key) && clients.size >= 4096)
      throw new ApiError(429, "The live lane is busy. Try again in one minute.", 60);
    const times = (clients.get(key) ?? []).filter(t => t > since);
    if (times.length >= CLIENT_CAP)
      throw new ApiError(
        429,
        "Four live run requests are allowed per hour.",
        Math.max(1, Math.ceil((times[0] - since) / 1000)),
      );
    clients.set(key, [...times, at]);
  }
  function verify(challenge: string, nonce: string, at: number) {
    const [payload, signature, extra] = challenge.split(".");
    const invalid = new ApiError(400, "The proof of work is invalid. Request a new challenge.");
    if (!payload || !signature || extra !== undefined) throw invalid;
    const expected = Buffer.from(mac("challenge", payload).digest("base64url")),
      supplied = Buffer.from(signature);
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) throw invalid;
    const parsed = claims.safeParse(
      (() => {
        try {
          return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
        } catch {
          return null;
        }
      })(),
    );
    if (!parsed.success || parsed.data.bits < bits) throw invalid;
    if (parsed.data.expires <= at) throw new ApiError(400, "The challenge has expired. Request a new challenge.");
    if (spent.has(parsed.data.id) || db.read().spent.some(s => s.id === parsed.data.id))
      throw new ApiError(400, "This challenge was already used. Request a new challenge.");
    if (
      zeroBits(
        createHash("sha256")
          .update(challenge + ":" + nonce, "utf8")
          .digest(),
      ) < parsed.data.bits
    )
      throw invalid;
    spent.set(parsed.data.id, parsed.data.expires);
    return parsed.data;
  }
  return {
    challenge() {
      if (off()) return refusal(503, "The live lane is switched off.", { latestRunId: latestRunId() });
      const payload = Buffer.from(
        JSON.stringify({ v: 1, id: randomBytes(16).toString("hex"), expires: now() + CHALLENGE_MS, bits }),
      ).toString("base64url");
      return { challenge: payload + "." + mac("challenge", payload).digest("base64url"), bits };
    },
    request(address: string, input: z.infer<typeof requestBody>) {
      const at = now();
      if (off()) return refusal(503, "The live lane is switched off.", { latestRunId: latestRunId() });
      if (seenAt === null || at - seenAt >= OFFLINE_MS)
        return refusal(503, "The project's worker is offline. Try again later.", { latestRunId: latestRunId() });
      const proof = verify(input.challenge, input.nonce, at);
      admitClient(address, at);
      const out: { busy?: LiveRequest; created?: LiveRequest } = {};
      try {
        db.update(state => {
          settle(state, at);
          if (state.current && active(state.current)) {
            out.busy = state.current;
            throw new ApiError(409, "A live run is already in progress.");
          }
          if (state.admitted >= LIVE_DAILY_CAP)
            throw new ApiError(
              429,
              "Today's live run limit is reached.",
              Math.max(1, Math.ceil((Date.parse(state.day + "T00:00:00Z") + 86_400_000 - at) / 1000)),
            );
          if (state.finishedAt !== null && at < state.finishedAt + COOLDOWN_MS)
            throw new ApiError(
              429,
              "The lane is cooling down after the last run.",
              Math.max(1, Math.ceil((state.finishedAt + COOLDOWN_MS - at) / 1000)),
            );
          out.created = {
            id: randomUUID(),
            state: "pending",
            requestedAt: at,
            claimedAt: null,
            touchedAt: null,
            finishedAt: null,
            runId: null,
            reason: null,
            steps: [],
            evidence: [],
          };
          state.current = structuredClone(out.created);
          state.admitted++;
          state.spent.push({ id: proof.id, expires: proof.expires });
        });
      } catch (error) {
        if (out.busy) return refusal(409, "A live run is already in progress.", { request: publicRequest(out.busy) });
        throw error;
      }
      return { request: publicRequest(out.created!) };
    },
    status() {
      const at = now(),
        state = settled();
      const cooling = state.finishedAt !== null && at < state.finishedAt + COOLDOWN_MS;
      return {
        lane: off() ? ("off" as const) : ("on" as const),
        worker: seenAt !== null && at - seenAt < OFFLINE_MS ? ("online" as const) : ("offline" as const),
        request: state.current && publicRequest(state.current),
        latest: state.latest && publicRequest(state.latest),
        cooldownUntil: cooling ? state.finishedAt! + COOLDOWN_MS : null,
        remainingToday: LIVE_DAILY_CAP - state.admitted,
      };
    },
    claim() {
      const at = (seenAt = now());
      if (off()) return { lane: "off" as const, request: null };
      if (settled().current?.state !== "pending") return { lane: "on" as const, request: null };
      const out: { claimed?: string } = {};
      db.update(state => {
        settle(state, at);
        const r = state.current;
        if (r?.state !== "pending") return;
        Object.assign(r, { state: "running", claimedAt: at, touchedAt: at });
        out.claimed = r.id;
      });
      return { lane: "on" as const, request: out.claimed ? { id: out.claimed } : null };
    },
    progress(input: z.infer<typeof progressBody>) {
      const at = (seenAt = now());
      db.update(state => {
        settle(state, at);
        const r = state.current;
        if (!r || r.id !== input.id || r.state !== "running") throw new ApiError(409, "This request is not running.");
        if (r.steps.length >= MAX_STEPS) throw new ApiError(409, "This request has reached its step limit.");
        r.steps.push({ ...stepRecord(input), at });
        r.touchedAt = at;
      });
      return { ok: true };
    },
    finish(input: LiveFinish) {
      const at = (seenAt = now());
      const allowed: readonly Reason[] = outcomes[input.outcome];
      const evidenced = input.reason === "fresh-run" || input.reason === "recorded-replay";
      if (!allowed.includes(input.reason) || (evidenced && (!input.runId || !input.evidence.length)))
        throw new ApiError(400, "The submitted fields are invalid.");
      db.update(state => {
        settle(state, at);
        const r = state.current;
        if (!r || r.id !== input.id || r.state !== "running") throw new ApiError(409, "This request is not running.");
        Object.assign(r, {
          state: input.outcome,
          reason: input.reason,
          runId: input.runId ?? null,
          finishedAt: at,
          touchedAt: at,
          evidence: input.evidence.map(e => ({ ...stepRecord(e), at })),
        });
        state.finishedAt = at;
        if (evidenced && input.outcome !== "failed") state.latest = structuredClone(r);
      });
      return { ok: true };
    },
  };
}
function stepRecord(input: LiveStep) {
  return {
    label: input.label,
    ...(input.transaction ? { transaction: input.transaction.toLowerCase() } : {}),
    ...(input.hcs ? { hcs: { topic: input.hcs.topic, sequence: input.hcs.sequence } } : {}),
  };
}

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest();
export function requireWorker(request: Request, expected = process.env.OVERNIGHT_LIVE_WORKER_TOKEN) {
  if (!fromLoopback(request.headers)) throw new ApiError(404, "Not found.");
  if (!expected || expected.trim().length < 32) throw new ApiError(503, "The live worker is not configured.");
  const supplied = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
  if (!timingSafeEqual(sha(supplied), sha(expected.trim()))) throw new ApiError(401, "Enter a valid worker token.");
}

export function powBits(value: string | undefined) {
  const bits = Number(value);
  return Number.isInteger(bits) && bits >= 8 && bits <= 24 ? bits : 14;
}
const shared = globalThis as unknown as { __overnightLiveLane?: ReturnType<typeof createLiveLane> };
export const liveLane = () =>
  (shared.__overnightLiveLane ??= createLiveLane({
    file: LIVE_FILE,
    secret:
      (process.env.OVERNIGHT_LIVE_CHALLENGE_SECRET?.trim().length ?? 0) >= 32
        ? process.env.OVERNIGHT_LIVE_CHALLENGE_SECRET!.trim()
        : undefined,
    bits: powBits(process.env.OVERNIGHT_LIVE_POW_BITS),
    off: () => process.env.OVERNIGHT_LIVE_LANE === "off" || existsSync(LIVE_OFF_FILE),
  }));
