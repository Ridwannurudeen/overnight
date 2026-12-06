import type { AuditAttempt } from "./audit";
import { createLiveLane } from "./live";
import {
  type SliceResult,
  type WorkerDeps,
  acquireLock,
  evidenceSteps,
  journalsIdle,
  phaseLabel,
  runWorker,
  workerApi,
} from "./live-worker";
import { createScenarioState } from "./run-state";
import type { SliceEvidence } from "./slice";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

const TOKEN = "fixture-worker-token-".padEnd(48, "x");
const hex = (n: number) => ("0x" + n.toString(16).padStart(64, "0")) as `0x${string}`;
type Lane = ReturnType<typeof createLiveLane>;

function tempDir(t: TestContext, prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
    rmdirSync(dir);
  });
  return dir;
}
function solve(challenge: string) {
  for (let n = 0; ; n++)
    if (
      createHash("sha256")
        .update(challenge + ":" + n)
        .digest()[0] === 0
    )
      return String(n);
}
async function harness(t: TestContext) {
  const clock = { now: Date.UTC(2026, 11, 6, 12) };
  const lane = createLiveLane({ now: () => clock.now, secret: "s".repeat(40), bits: 8 });
  const shared = globalThis as { __overnightLiveLane?: Lane };
  const saved = [shared.__overnightLiveLane, process.env.OVERNIGHT_LIVE_WORKER_TOKEN] as const;
  shared.__overnightLiveLane = lane;
  process.env.OVERNIGHT_LIVE_WORKER_TOKEN = TOKEN;
  const routes = {
    claim: (await import("../../app/api/live/worker/claim/route")).POST,
    progress: (await import("../../app/api/live/worker/progress/route")).POST,
    finish: (await import("../../app/api/live/worker/finish/route")).POST,
  };
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const name = (req.url ?? "").replace("/api/live/worker/", "") as keyof typeof routes;
    calls.push(name);
    const headers: Record<string, string> = {};
    for (const key of ["host", "authorization", "content-type", "x-forwarded-for", "x-real-ip"])
      if (typeof req.headers[key] === "string") headers[key] = req.headers[key] as string;
    const response = await routes[name](
      new Request("http://" + headers.host + req.url, { method: "POST", headers, body: Buffer.concat(chunks) }),
    );
    res.writeHead(response.status, { "content-type": "application/json" });
    res.end(await response.text());
  });
  await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
  t.after(() => {
    server.close();
    shared.__overnightLiveLane = saved[0];
    if (saved[1] === undefined) delete process.env.OVERNIGHT_LIVE_WORKER_TOKEN;
    else process.env.OVERNIGHT_LIVE_WORKER_TOKEN = saved[1];
  });
  const api = workerApi("http://127.0.0.1:" + (server.address() as AddressInfo).port, TOKEN);
  async function request() {
    lane.claim();
    const issued = lane.challenge() as { challenge: string };
    const admitted = lane.request("203.0.113." + calls.length, {
      challenge: issued.challenge,
      nonce: solve(issued.challenge),
    });
    assert(!(admitted instanceof Response));
    return admitted.request.id;
  }
  return { lane, clock, api, calls, request };
}
function result(start: number, runId: string = randomUUID()): SliceResult {
  const row = (phase: string, sequence: number): AuditAttempt => ({
    phase,
    chunk: 1,
    transactionId: "0.0.11751425@1796529148.614465901",
    status: "success",
    topicId: "0.0.11754099",
    sequence,
    link: null,
    topicLink: null,
    messageLink: null,
  });
  return {
    runId,
    financial: [
      { phase: runId + "/feed-anchor", hash: hex(1), status: "success", link: "ignored" },
      {
        phase: "market/decision/agent/" + encodeURIComponent(runId + "/slice-repay") + "/repay",
        hash: hex(2),
        status: "success",
        link: "ignored",
      },
    ],
    hcs: [
      row(runId + "/slice-open/decision", 10),
      { ...row(runId + "/slice-repay/decision", 0), status: "unconfirmed" },
    ],
    maturity: String(Math.floor(start / 1000) + 91 * 60),
    terminal: { outstandingPrincipal: "0", freeBills: "11", heldBills: "0" },
  };
}
function deps(h: Awaited<ReturnType<typeof harness>>, over: Partial<WorkerDeps>, finishes = 1) {
  let finished = 0;
  const logs: string[] = [];
  const worker: WorkerDeps = {
    api: {
      ...h.api,
      async finish(record) {
        await h.api.finish(record);
        finished++;
      },
    },
    run: async () => assert.fail("The runner must not be called."),
    idle: async () => true,
    funds: async () => true,
    stopped: () => finished >= finishes,
    now: () => h.clock.now,
    sleep: async () => undefined,
    log: line => logs.push(line),
    dailyMax: 12,
    pollMs: 1,
    ...over,
  };
  return { worker, logs };
}

test("a fresh run is reported with validated public links and becomes the latest run", async t => {
  const h = await harness(t);
  const id = await h.request();
  let reports = 0;
  const fresh = result(h.clock.now + 30_000);
  const { worker } = deps(h, {
    run: async report => {
      reports++;
      report(fresh);
      return fresh;
    },
  });
  assert.equal(await runWorker(worker), "stopped");
  assert.equal(reports, 1);
  const status = h.lane.status();
  assert.equal(status.request?.id, id);
  assert.equal(status.request?.state, "succeeded");
  assert.match(status.request?.reason ?? "", /fresh slice/);
  assert.deepEqual(
    status.request?.steps.map(s => s.label),
    ["Claimed by the project worker", "Balances checked. Running the slice with receipt and HCS verification"],
  );
  assert.deepEqual(
    status.request?.evidence.map(s => [s.label, s.transaction?.link ?? s.hcs?.link]),
    [
      ["feed-anchor", "https://hashscan.io/testnet/transaction/" + hex(1)],
      ["slice-repay/repay", "https://hashscan.io/testnet/transaction/" + hex(2)],
      ["slice-open/decision (HCS)", "https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11754099/messages/10"],
    ],
  );
  assert.equal(status.latest?.runId, fresh.runId);
});

test("a replayed run, or a run already served, is reported only as a re-verified recorded run", async t => {
  const h = await harness(t);
  const file = join(tempDir(t, "overnight-served-"), "worker.json");
  await h.request();
  const old = result(Date.UTC(2026, 11, 5, 23));
  assert.equal(await runWorker(deps(h, { run: async () => old, file }).worker), "stopped");
  assert.equal(h.lane.status().request?.state, "recorded");
  assert.match(h.lane.status().request?.reason ?? "", /re-verified the latest real run/);
  h.clock.now += 300_000;
  await h.request();
  const fresh = result(h.clock.now + 10_000);
  assert.equal(await runWorker(deps(h, { run: async () => fresh, file }).worker), "stopped");
  assert.equal(h.lane.status().request?.state, "succeeded");
  h.clock.now += 300_000;
  await h.request();
  const again = result(h.clock.now + 10_000, fresh.runId);
  assert.equal(await runWorker(deps(h, { run: async () => again, file }).worker), "stopped");
  assert.equal(h.lane.status().request?.state, "recorded");
  assert.equal(h.lane.status().latest?.runId, fresh.runId);
});

test("the daily maximum and the balance floor serve the recorded run without calling the runner", async t => {
  const h = await harness(t);
  const file = join(tempDir(t, "overnight-worker-"), "worker.json");
  let runs = 0;
  const run = async () => {
    runs++;
    return result(h.clock.now + 10_000);
  };
  await h.request();
  assert.equal(await runWorker(deps(h, { run, dailyMax: 1, file }).worker), "stopped");
  h.clock.now += 300_000;
  await h.request();
  assert.equal(await runWorker(deps(h, { run, dailyMax: 1, file }).worker), "stopped");
  assert.equal(runs, 1);
  assert.equal(h.lane.status().request?.state, "recorded");
  assert.match(h.lane.status().request?.reason ?? "", /limit/);
  h.clock.now += 300_000;
  await h.request();
  const funds = async () => {
    throw Error("SYNTHETIC_RPC_DETAIL");
  };
  const { worker, logs } = deps(h, { run, funds, file });
  assert.equal(await runWorker(worker), "stopped");
  assert.equal(runs, 1);
  assert.match(h.lane.status().request?.reason ?? "", /safe floor/);
  assert(!JSON.stringify([h.lane.status(), logs]).includes("SYNTHETIC"));
});

test("a run that stops after reporting evidence fails as incomplete and halts when the journals are unfinished", async t => {
  const h = await harness(t);
  await h.request();
  const partial: SliceEvidence = { ...result(h.clock.now), financial: [] };
  const { worker, logs } = deps(h, {
    run: async report => {
      report(partial);
      throw Error("SYNTHETIC_KEY_MATERIAL");
    },
    idle: (() => {
      let calls = 0;
      return async () => calls++ === 0;
    })(),
    stopped: () => false,
  });
  assert.equal(await runWorker(worker), "halted");
  const status = h.lane.status();
  assert.equal(status.request?.state, "failed");
  assert.equal(status.request?.runId, partial.runId);
  assert.match(status.request?.reason ?? "", /resume/);
  assert.equal(status.request?.evidence.length, 1);
  assert(!JSON.stringify([status, logs]).includes("SYNTHETIC"));
});

test("a run that cannot start fails as unavailable and the worker keeps serving; a dirty end state halts", async t => {
  const h = await harness(t);
  await h.request();
  const { worker } = deps(h, {
    run: async () => {
      throw Error("SYNTHETIC");
    },
  });
  assert.equal(await runWorker(worker), "stopped");
  assert.equal(h.lane.status().request?.state, "failed");
  assert.match(h.lane.status().request?.reason ?? "", /could not start/);
  h.clock.now += 300_000;
  await h.request();
  const dirty = { ...result(h.clock.now + 10_000) };
  dirty.terminal = { ...dirty.terminal, heldBills: "10", freeBills: "1" };
  assert.equal(await runWorker(deps(h, { run: async () => dirty, stopped: () => false }).worker), "halted");
  assert.match(h.lane.status().request?.reason ?? "", /final position/);
});

test("busy journals, the STOP file and an unreachable web app never start a run", async t => {
  const h = await harness(t);
  await h.request();
  const stopped = deps(h, { stopped: () => true });
  assert.equal(await runWorker(stopped.worker), "stopped");
  assert.equal(h.lane.status().request?.state, "pending");
  assert.equal(await runWorker(deps(h, { idle: async () => false, stopped: () => false }).worker), "halted");
  assert.match(h.lane.status().request?.reason ?? "", /unfinished work/);
  const waits: number[] = [];
  let attempts = 0;
  const down = deps(h, {
    api: {
      ...h.api,
      claim: async () => {
        attempts++;
        throw Error("connection refused");
      },
    },
    sleep: async ms => {
      waits.push(ms);
    },
    stopped: () => attempts >= 4,
  });
  assert.equal(await runWorker(down.worker), "stopped");
  assert.deepEqual(waits, [1, 2, 4, 8]);
});

test("labels drop run ids and unsafe characters, and only confirmed HCS rows become links", () => {
  const id = "20726fd9-035b-4f29-a7e6-711cbc84edb7";
  assert.equal(
    phaseLabel("market/decision/agent/" + encodeURIComponent(id + "/slice-open") + "/hold", id),
    "slice-open/hold",
  );
  assert.equal(phaseLabel(id + "/agent/operator-inflow", id), "agent/operator-inflow");
  assert.equal(phaseLabel("<b>\n", id), "-b--");
  const steps = evidenceSteps({
    ...result(0, id),
    financial: [{ phase: id + "/feed-anchor", hash: hex(3), status: "unconfirmed", link: "" }],
  });
  assert.deepEqual(steps, [
    { label: "feed-anchor (unconfirmed)", transaction: hex(3) },
    { label: "slice-open/decision (HCS)", hcs: { topic: "0.0.11754099", sequence: 10 } },
  ]);
});

test("journal admission matches the CLI fences", () => {
  const state = createScenarioState();
  assert.equal(journalsIdle(state.read()), true);
  state.start("slice", 1000n, false, true);
  assert.equal(journalsIdle(state.read()), false);
  state.update(s => {
    s.scenario!.done = true;
  });
  assert.equal(journalsIdle(state.read()), true);
  state.update(s => {
    s.active = "decision/agent/x";
  });
  assert.equal(journalsIdle(state.read()), false);
  state.update(s => {
    s.active = null;
    s.trapControl = { id: randomUUID(), predecessor: "p", phase: "preparing" };
  });
  assert.equal(journalsIdle(state.read()), false);
  state.update(s => {
    s.trapControl!.phase = "complete";
  });
  assert.equal(journalsIdle(state.read()), true);
});

test("the state directory lock admits one worker and takes over only a stale lock", t => {
  const dir = tempDir(t, "overnight-lock-");
  const path = join(dir, "worker.lock");
  const self = { pid: 4242, boot: "boot-a" };
  const release = acquireLock(path, self, () => true);
  assert(release);
  assert.equal(
    acquireLock(path, { pid: 5151, boot: "boot-a" }, () => true),
    null,
  );
  const takeover = acquireLock(path, { pid: 5151, boot: "boot-a" }, pid => pid !== 4242);
  assert(takeover);
  release();
  assert.equal(readdirSync(dir).length, 1);
  takeover();
  assert.equal(readdirSync(dir).length, 0);
  acquireLock(path, { pid: 6161, boot: "boot-a" }, () => true);
  assert(acquireLock(path, { pid: 7171, boot: "boot-b" }, () => true));
  writeFileSync(path, "not json");
  assert.equal(
    acquireLock(path, { pid: 8181, boot: "boot-b" }, () => false),
    null,
  );
});
