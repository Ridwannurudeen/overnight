import { respond } from "./guard";
import { LIVE_DAILY_CAP, createLiveLane, finishBody, progressBody } from "./live";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const TOKEN = "fixture-worker-token-".padEnd(48, "x");
const RUN = "20726fd9-035b-4f29-a7e6-711cbc84edb7";
const TX = "0x" + "ab".repeat(32);
type Lane = ReturnType<typeof createLiveLane>;
function fixture(options: Parameters<typeof createLiveLane>[0] = {}) {
  const clock = { now: Date.UTC(2026, 11, 6, 12) };
  const lane = createLiveLane({ now: () => clock.now, secret: "s".repeat(40), bits: 8, ...options });
  return { lane, clock };
}
async function call(work: () => unknown) {
  const response = await respond(async () => work());
  return { status: response.status, body: await response.json(), retry: response.headers.get("retry-after") };
}
function solve(challenge: string, bits: number, valid = true) {
  for (let n = 0; ; n++) {
    const digest = createHash("sha256")
      .update(challenge + ":" + n.toString(36))
      .digest();
    if ((digest.readUInt32BE(0) >>> (32 - bits) === 0) === valid) return n.toString(36);
  }
}
function proof(lane: Lane) {
  const issued = lane.challenge() as { challenge: string; bits: number };
  return { challenge: issued.challenge, nonce: solve(issued.challenge, issued.bits) };
}
async function admit(lane: Lane, client = "203.0.113.1") {
  const result = await call(() => lane.request(client, proof(lane)));
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.request.id as string;
}
function claimed(lane: Lane) {
  const id = lane.claim().request?.id;
  assert(id);
  return id;
}
const recorded = (id: string) => ({
  id,
  outcome: "recorded" as const,
  reason: "recorded-replay" as const,
  runId: RUN,
  evidence: [
    { label: "slice-repay/repay", transaction: TX },
    { label: "slice-open/decision (HCS)", hcs: { topic: "0.0.11754099", sequence: 10 } },
  ],
});

test("a solved challenge admits one request; expired, replayed, forged and unsolved proofs are refused", async () => {
  const { lane, clock } = fixture();
  lane.claim();
  const first = proof(lane);
  assert.equal((await call(() => lane.request("203.0.113.1", first))).status, 200);
  const replay = await call(() => lane.request("203.0.113.2", first));
  assert.equal(replay.status, 400);
  assert.match(replay.body.error, /already used/);
  const issued = lane.challenge() as { challenge: string };
  const forged = issued.challenge.slice(0, -2) + (issued.challenge.endsWith("AA") ? "BB" : "AA");
  assert.match(
    (await call(() => lane.request("203.0.113.3", { challenge: forged, nonce: "0" }))).body.error,
    /invalid/,
  );
  const foreign = fixture({ secret: "z".repeat(40) }).lane.challenge() as { challenge: string };
  assert.match(
    (
      await call(() =>
        lane.request("203.0.113.3", { challenge: foreign.challenge, nonce: solve(foreign.challenge, 8) }),
      )
    ).body.error,
    /invalid/,
  );
  const unsolved = lane.challenge() as { challenge: string };
  const wrong = await call(() =>
    lane.request("203.0.113.3", { challenge: unsolved.challenge, nonce: solve(unsolved.challenge, 8, false) }),
  );
  assert.equal(wrong.status, 400);
  assert.match(wrong.body.error, /invalid/);
  const late = proof(lane);
  clock.now += 120_001;
  lane.claim();
  assert.match((await call(() => lane.request("203.0.113.4", late))).body.error, /expired/);
  const easy = fixture({ bits: 8 }).lane;
  const strict = fixture({ bits: 12 }).lane;
  strict.claim();
  assert.match((await call(() => strict.request("203.0.113.5", proof(easy)))).body.error, /invalid/);
});

test("one request at a time: a second request while one is pending or running gets 409 and the public status", async () => {
  const { lane } = fixture();
  lane.claim();
  const id = await admit(lane, "203.0.113.1");
  const pending = await call(() => lane.request("203.0.113.2", proof(lane)));
  assert.equal(pending.status, 409);
  assert.equal(pending.body.request.id, id);
  assert.equal(pending.body.request.state, "pending");
  claimed(lane);
  const running = await call(() => lane.request("203.0.113.3", proof(lane)));
  assert.equal(running.status, 409);
  assert.equal(running.body.request.state, "running");
  assert(!JSON.stringify(lane.status()).includes("203.0.113"));
});

test("each hashed client gets four proof-verified attempts per hour; others are unaffected", async () => {
  const { lane, clock } = fixture();
  lane.claim();
  await admit(lane, "198.51.100.7");
  for (let i = 0; i < 3; i++) assert.equal((await call(() => lane.request("198.51.100.7", proof(lane)))).status, 409);
  const limited = await call(() => lane.request("198.51.100.7", proof(lane)));
  assert.equal(limited.status, 429);
  assert(Number(limited.retry) > 0);
  assert.equal((await call(() => lane.request("198.51.100.8", proof(lane)))).status, 409);
  clock.now += 3_600_001;
  lane.claim();
  assert.notEqual((await call(() => lane.request("198.51.100.7", proof(lane)))).status, 429);
});

test("finished runs start a five-minute cooldown and the lane admits twelve requests per UTC day", async () => {
  const { lane, clock } = fixture();
  lane.claim();
  for (let n = 0; n < LIVE_DAILY_CAP; n++) {
    const id = await admit(lane, "192.0.2." + n);
    claimed(lane);
    lane.finish({ id, outcome: "failed", reason: "unavailable", evidence: [] });
    const cooling = await call(() => lane.request("192.0.2." + (100 + n), proof(lane)));
    assert.equal(cooling.status, 429);
    assert.match(cooling.body.error, n < LIVE_DAILY_CAP - 1 ? /cooling/ : /limit/);
    clock.now += 300_000;
    lane.claim();
  }
  const capped = await call(() => lane.request("192.0.2.201", proof(lane)));
  assert.equal(capped.status, 429);
  assert.match(capped.body.error, /limit/);
  assert.equal(lane.status().remainingToday, 0);
  clock.now = Date.UTC(2026, 11, 7, 0, 0, 1);
  lane.claim();
  await admit(lane, "192.0.2.202");
});

test("the kill switch returns 503 with the latest real run id and the worker sees the lane as off", async () => {
  let off = false;
  const { lane, clock } = fixture({ off: () => off });
  lane.claim();
  const id = await admit(lane);
  claimed(lane);
  lane.finish(recorded(id));
  off = true;
  clock.now += 300_000;
  for (const work of [() => lane.challenge(), () => lane.request("203.0.113.9", { challenge: "x.y", nonce: "0" })]) {
    const closed = await call(work);
    assert.equal(closed.status, 503);
    assert.equal(closed.body.latestRunId, RUN);
  }
  assert.deepEqual(lane.claim(), { lane: "off", request: null });
  assert.equal(lane.status().lane, "off");
  assert.equal(lane.status().latest?.runId, RUN);
});

test("a request is refused while the worker is offline and claims are atomic", async () => {
  const { lane, clock } = fixture();
  const offline = await call(() => lane.request("203.0.113.1", proof(lane)));
  assert.equal(offline.status, 503);
  assert.match(offline.body.error, /offline/);
  lane.claim();
  const id = await admit(lane);
  const results = await Promise.all([0, 1, 2].map(() => Promise.resolve().then(() => lane.claim())));
  assert.deepEqual(
    results.map(r => r.request?.id ?? null),
    [id, null, null],
  );
  clock.now += 299_000;
  assert.equal(lane.status().worker, "online");
  clock.now += 2_000;
  assert.equal(lane.status().worker, "offline");
});

test("an unclaimed request expires after fifteen minutes and a silent running request fails as stalled", async () => {
  const { lane, clock } = fixture();
  lane.claim();
  await admit(lane);
  clock.now += 15 * 60_000;
  assert.equal(lane.status().request?.state, "expired");
  assert.equal(lane.claim().request, null);
  const id = await admit(lane, "203.0.113.2");
  claimed(lane);
  lane.progress({ id, label: "Claimed by the project worker" });
  clock.now += 20 * 60_000 - 1;
  assert.equal(lane.status().request?.state, "running");
  clock.now += 1;
  assert.equal(lane.status().request?.state, "failed");
  assert.match(lane.status().request?.reason ?? "", /stopped reporting/);
  assert.throws(() => lane.finish(recorded(id)), /not running/);
});

test("worker evidence must be hex hashes, validated HCS ids, short labels and known fields only", async () => {
  const id = "4b1d1a64-9a63-4f55-9f43-0b3f6fbd0d31";
  const good = { id, label: "slice-open/hold", transaction: TX };
  assert(progressBody.safeParse(good).success);
  for (const bad of [
    { ...good, transaction: "0x" + "zz".repeat(32) },
    { ...good, transaction: TX + "00" },
    { ...good, transaction: "javascript:alert(1)" },
    { ...good, label: "x".repeat(81) },
    { ...good, label: "<script>" },
    { ...good, link: "https://evil.example" },
    { ...good, hcs: { topic: "0.0.1", sequence: 0 } },
    { ...good, hcs: { topic: "evil.example/x", sequence: 1 } },
    { ...good, hcs: { topic: "0.0.1", sequence: 1, link: "x" } },
  ])
    assert.equal(progressBody.safeParse(bad).success, false, JSON.stringify(bad));
  assert.equal(finishBody.safeParse({ ...recorded(id), message: "free text" }).success, false);
  assert.equal(finishBody.safeParse({ ...recorded(id), reason: "anything" }).success, false);
  assert.equal(
    finishBody.safeParse({ ...recorded(id), evidence: Array(65).fill({ label: "x", transaction: TX }) }).success,
    false,
  );
  const { lane } = fixture();
  lane.claim();
  const live = await admit(lane);
  claimed(lane);
  assert.throws(() => lane.finish({ ...recorded(live), outcome: "succeeded" }), /invalid/);
  assert.throws(() => lane.finish({ ...recorded(live), evidence: [] }), /invalid/);
  lane.finish({
    ...recorded(live),
    evidence: [{ label: "slice-repay/repay", transaction: TX.toUpperCase().replace("0X", "0x") }],
  });
  const step = lane.status().request!.evidence[0];
  assert.equal(step.transaction?.link, "https://hashscan.io/testnet/transaction/" + TX);
});

test("worker routes need loopback headers and the exact bearer token; public requests see 404", async t => {
  const { lane } = fixture();
  const shared = globalThis as { __overnightLiveLane?: Lane };
  const saved = [shared.__overnightLiveLane, process.env.OVERNIGHT_LIVE_WORKER_TOKEN] as const;
  t.after(() => {
    shared.__overnightLiveLane = saved[0];
    if (saved[1] === undefined) delete process.env.OVERNIGHT_LIVE_WORKER_TOKEN;
    else process.env.OVERNIGHT_LIVE_WORKER_TOKEN = saved[1];
  });
  shared.__overnightLiveLane = lane;
  const { POST } = await import("../../app/api/live/worker/claim/route");
  const post = (headers: Record<string, string>) =>
    POST(
      new Request("http://127.0.0.1:3076/api/live/worker/claim", {
        method: "POST",
        headers: { host: "127.0.0.1:3076", ...headers },
        body: "{}",
      }),
    );
  const bearer = { authorization: "Bearer " + TOKEN };
  delete process.env.OVERNIGHT_LIVE_WORKER_TOKEN;
  assert.equal((await post(bearer)).status, 503);
  process.env.OVERNIGHT_LIVE_WORKER_TOKEN = "short";
  assert.equal((await post(bearer)).status, 503);
  process.env.OVERNIGHT_LIVE_WORKER_TOKEN = TOKEN;
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ authorization: "Bearer " + TOKEN.slice(0, -1) + "y" })).status, 401);
  assert.equal((await post({ authorization: TOKEN })).status, 401);
  const publicHeaders: Record<string, string>[] = [
    { "x-real-ip": "203.0.113.1" },
    { "x-forwarded-for": "203.0.113.1" },
    { forwarded: "for=203.0.113.1" },
    { host: "overnight.gudman.xyz" },
  ];
  for (const headers of publicHeaders) assert.equal((await post({ ...bearer, ...headers })).status, 404);
  const ok = await post({ ...bearer, "x-forwarded-for": "127.0.0.1" });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { lane: "on", request: null });
  const id = await admit(lane);
  const routes = await Promise.all([post(bearer), post(bearer)]);
  const bodies = await Promise.all(routes.map(r => r.json()));
  assert.deepEqual(bodies.map(b => b.request?.id ?? null).sort(), [id, null].sort());
  const progress = (await import("../../app/api/live/worker/progress/route")).POST;
  const bad = await progress(
    new Request("http://127.0.0.1:3076/api/live/worker/progress", {
      method: "POST",
      headers: { host: "127.0.0.1:3076", ...bearer },
      body: JSON.stringify({ id, label: "slice-open/hold", transaction: "0x1234" }),
    }),
  );
  assert.equal(bad.status, 400);
});

test("the middleware lets only loopback worker calls with the exact token skip the same-origin check", async t => {
  const { middleware } = await import("../../middleware");
  const { NextRequest } = await import("next/server");
  const saved = process.env.OVERNIGHT_LIVE_WORKER_TOKEN;
  t.after(() => {
    if (saved === undefined) delete process.env.OVERNIGHT_LIVE_WORKER_TOKEN;
    else process.env.OVERNIGHT_LIVE_WORKER_TOKEN = saved;
  });
  process.env.OVERNIGHT_LIVE_WORKER_TOKEN = TOKEN;
  const run = async (path: string, headers: Record<string, string>, method = "POST") => {
    const response = await middleware(
      new NextRequest("http://127.0.0.1:3076" + path, { method, headers: { host: "127.0.0.1:3076", ...headers } }),
    );
    return response.headers.get("x-middleware-next") === "1" ? "next" : response.status;
  };
  const bearer = { authorization: "Bearer " + TOKEN };
  assert.equal(await run("/api/live/worker/claim", bearer), "next");
  assert.equal(await run("/api/live/worker/finish", { ...bearer, "x-forwarded-for": "::1" }), "next");
  assert.equal(await run("/api/live/worker/claim", {}), 403);
  assert.equal(await run("/api/live/worker/claim", { authorization: "Bearer " + "y".repeat(48) }), 403);
  assert.equal(await run("/api/live/worker/claim", { ...bearer, "x-real-ip": "203.0.113.1" }), 403);
  assert.equal(await run("/api/live/worker/claim", { ...bearer, "x-forwarded-for": "203.0.113.1" }), 403);
  assert.equal(await run("/api/live/worker/claim", { ...bearer, host: "overnight.gudman.xyz" }), 403);
  assert.equal(await run("/api/live/request", bearer), 403);
  assert.equal(await run("/api/overnight/tick", bearer), 403);
  assert.equal(await run("/api/overnight/tick", { "sec-fetch-site": "same-origin" }), "next");
  assert.equal(await run("/api/overnight/tick", { "sec-fetch-site": "cross-site" }), 403);
  assert.equal(await run("/api/overnight/tick", { origin: "http://127.0.0.1:3076" }), "next");
  assert.equal(await run("/api/live/status", {}, "GET"), "next");
  delete process.env.OVERNIGHT_LIVE_WORKER_TOKEN;
  assert.equal(await run("/api/live/worker/claim", bearer), 403);
});

test("lane state persists across a restart: quota, cooldown, latest run and spent challenges", async t => {
  const dir = mkdtempSync(join(tmpdir(), "overnight-live-"));
  t.after(() => {
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
    rmdirSync(dir);
  });
  const file = join(dir, "live.json");
  const clock = { now: Date.UTC(2026, 11, 6, 12) };
  const make = () => createLiveLane({ now: () => clock.now, secret: "s".repeat(40), bits: 8, file });
  const before = make();
  before.claim();
  const used = proof(before);
  const admitted = await call(() => before.request("203.0.113.1", used));
  assert.equal(admitted.status, 200);
  const id = claimed(before);
  before.finish(recorded(id));
  const after = make();
  after.claim();
  const status = after.status();
  assert.equal(status.latest?.runId, RUN);
  assert.equal(status.remainingToday, LIVE_DAILY_CAP - 1);
  assert.equal(status.cooldownUntil, clock.now + 300_000);
  clock.now += 60_000;
  assert.match((await call(() => after.request("203.0.113.2", used))).body.error, /already used/);
  const cooling = await call(() => after.request("203.0.113.2", proof(after)));
  assert.equal(cooling.status, 429);
});
