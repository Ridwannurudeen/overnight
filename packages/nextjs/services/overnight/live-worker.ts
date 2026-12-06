import { journal } from "./journal";
import type { LiveFinish, LiveStep } from "./live";
import { DEMO } from "./params";
import type { RunState } from "./run-state";
import type { SliceEvidence } from "./slice";
import { closeSync, fsyncSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { z } from "zod/v4";

// Runs on the owner's VPS as its own unprivileged user. It claims one public request at a time over
// loopback, runs the existing guarded slice and reports only public evidence and fixed reason codes.
export const WORKER_FILE = ".overnight-live-worker.json";
export const WORKER_LOCK = ".overnight-live-worker.lock";
export const STOP_FILE = "STOP";
export const EXIT = { stopped: 0, refused: 3, halted: 4 } as const;

type Terminal = { outstandingPrincipal: string; freeBills: string; heldBills: string };
export type SliceResult = SliceEvidence & { maturity: string; terminal: Terminal };
export type WorkerApi = {
  claim(): Promise<{ lane: "on" | "off"; request: { id: string } | null }>;
  progress(id: string, step: LiveStep): Promise<void>;
  finish(record: LiveFinish): Promise<void>;
};
export type WorkerDeps = {
  api: WorkerApi;
  run(report: (e: SliceEvidence) => void): Promise<SliceResult>;
  idle(): Promise<boolean>;
  funds(): Promise<boolean>;
  stopped(): boolean;
  now(): number;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  dailyMax: number;
  pollMs: number;
  file?: string;
};

const counts = z.strictObject({
  v: z.literal(1),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  runs: z.number().int().min(0),
  served: z.array(z.uuid()).max(100),
});
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

export function phaseLabel(phase: string, runId: string) {
  const text = phase.replace(/%2F/gi, "/"),
    at = text.lastIndexOf(runId + "/");
  const tail = at === -1 ? text : text.slice(at + runId.length + 1);
  return tail.replace(/[^A-Za-z0-9 ._:/()-]/g, "-").slice(0, 80) || "step";
}
export function evidenceSteps(e: SliceEvidence): LiveStep[] {
  const rows: LiveStep[] = e.financial.map(f => ({
    label: (phaseLabel(f.phase, e.runId).slice(0, 64) + (f.status === "success" ? "" : " (" + f.status + ")")).trim(),
    transaction: f.hash,
  }));
  for (const h of e.hcs)
    if (h.status === "success" && h.topicId && h.sequence)
      rows.push({
        label: phaseLabel(h.phase, e.runId).slice(0, 72) + " (HCS)",
        hcs: { topic: h.topicId, sequence: h.sequence },
      });
  return rows.slice(0, 64);
}
// Mirrors the CLI admission fences: no active job, step, guardian request, open scenario or trap phase.
export function journalsIdle(run: ReturnType<RunState["read"]>) {
  return !(
    run.active ||
    run.activeStep ||
    run.guardianActive ||
    (run.scenario && !run.scenario.done) ||
    (run.trapControl && !["complete", "closed-incomplete"].includes(run.trapControl.phase))
  );
}
const cleanEnd = (t: Terminal) =>
  t.outstandingPrincipal === "0" && t.heldBills === "0" && t.freeBills === String(DEMO.borrowerBills);
// The slice binds maturity to its immutable start, so a replayed run reveals its original clock.
const startedAt = (r: SliceResult) => Number(BigInt(r.maturity) - DEMO.billDays * DEMO.secondsPerDay) * 1000;

export async function runWorker(deps: WorkerDeps): Promise<"stopped" | "halted"> {
  const db = journal(deps.file, counts, () => ({ v: 1 as const, day: utcDay(deps.now()), runs: 0, served: [] }));
  const quietly = async (what: string, work: () => Promise<unknown>) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await work();
        return;
      } catch {
        deps.log("The web app did not accept the " + what + " report. Retrying.");
        await deps.sleep(deps.pollMs);
      }
    }
    deps.log("The " + what + " report was not delivered. The web app will mark the request as stalled.");
  };
  const check = async (what: string, test: () => Promise<boolean>) => {
    try {
      return await test();
    } catch {
      deps.log("The " + what + " check failed closed.");
      return false;
    }
  };
  async function serve(id: string): Promise<"ready" | "halt"> {
    const claimedAt = deps.now();
    const finish = (record: Omit<LiveFinish, "id">) => quietly("finish", () => deps.api.finish({ id, ...record }));
    await quietly("progress", () => deps.api.progress(id, { label: "Claimed by the project worker" }));
    if (!(await check("journal", deps.idle))) {
      await finish({ outcome: "failed", reason: "journals-busy", evidence: [] });
      return "halt";
    }
    const today = utcDay(deps.now()),
      saved = db.read();
    if (saved.day === today && saved.runs >= deps.dailyMax) {
      await finish({ outcome: "recorded", reason: "daily-limit", evidence: [] });
      return "ready";
    }
    if (!(await check("balance", deps.funds))) {
      await finish({ outcome: "recorded", reason: "spend-floor", evidence: [] });
      return "ready";
    }
    db.update(s => {
      if (s.day !== today) Object.assign(s, { day: today, runs: 0 });
      s.runs++;
    });
    await quietly("progress", () =>
      deps.api.progress(id, { label: "Balances checked. Running the slice with receipt and HCS verification" }),
    );
    const seen: { evidence?: SliceEvidence } = {};
    let result: SliceResult;
    try {
      result = await deps.run(e => {
        seen.evidence = e;
      });
    } catch {
      deps.log("The slice stopped before completion.");
      const e = seen.evidence;
      await finish(
        e
          ? { outcome: "failed", reason: "incomplete", runId: e.runId, evidence: evidenceSteps(e) }
          : { outcome: "failed", reason: "unavailable", evidence: [] },
      );
      return (await check("journal", deps.idle)) ? "ready" : "halt";
    }
    const steps = evidenceSteps(result),
      known = db.read().served.includes(result.runId);
    db.update(s => {
      if (!s.served.includes(result.runId)) s.served = [...s.served, result.runId].slice(-100);
    });
    if (!cleanEnd(result.terminal)) {
      await finish({ outcome: "failed", reason: "end-state", runId: result.runId, evidence: steps });
      return "halt";
    }
    const fresh = !known && startedAt(result) >= claimedAt - 60_000;
    await finish({
      outcome: fresh ? "succeeded" : "recorded",
      reason: fresh ? "fresh-run" : "recorded-replay",
      runId: result.runId,
      evidence: steps,
    });
    deps.log((fresh ? "Served a fresh run " : "Served the recorded run ") + result.runId + ".");
    return "ready";
  }
  let wait = deps.pollMs;
  for (;;) {
    if (deps.stopped()) {
      deps.log("Stop requested. The worker exits without claiming.");
      return "stopped";
    }
    let claim: Awaited<ReturnType<WorkerApi["claim"]>>;
    try {
      claim = await deps.api.claim();
      wait = deps.pollMs;
    } catch {
      deps.log("The web app did not answer the claim. Retrying.");
      await deps.sleep(wait);
      wait = Math.min(wait * 2, 60_000);
      continue;
    }
    if (!claim.request) {
      await deps.sleep(claim.lane === "off" ? Math.max(deps.pollMs, 30_000) : deps.pollMs);
      continue;
    }
    if ((await serve(claim.request.id)) === "halt") {
      deps.log("The journals need the owner. The worker halts until he resumes them.");
      return "halted";
    }
  }
}

export function workerApi(base: string, token: string, fetcher: typeof fetch = fetch): WorkerApi {
  async function post(path: string, body: object) {
    const response = await fetcher(base + "/api/live/worker/" + path, {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw Error("The worker route returned HTTP " + response.status + ".");
    return (await response.json()) as unknown;
  }
  return {
    async claim() {
      return z
        .strictObject({
          lane: z.enum(["on", "off"]),
          request: z.strictObject({ id: z.uuid() }).nullable(),
        })
        .parse(await post("claim", {}));
    },
    async progress(id, step) {
      await post("progress", { id, ...step });
    },
    async finish(record) {
      await post("finish", record);
    },
  };
}

const lockSchema = z.strictObject({ pid: z.number().int().positive(), boot: z.string().min(1).max(64) });
export function bootId() {
  return process.platform === "linux" ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() : "unknown";
}
export function pidAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
// One worker per state directory. A lock left by a previous boot or by a dead process in this boot is
// stale; the caller still refuses to start unless the journals are idle. An unreadable lock is never taken.
export function acquireLock(path: string, self = { pid: process.pid, boot: bootId() }, alive = pidAlive) {
  const held = () => {
    try {
      return lockSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    } catch {
      return null;
    }
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeSync(fd, JSON.stringify(self));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return () => {
        const current = held();
        if (current?.pid === self.pid && current.boot === self.boot) unlinkSync(path);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = held();
      if (!owner || attempt > 0 || (owner.boot === self.boot && alive(owner.pid))) return null;
      unlinkSync(path);
    }
  }
  return null;
}
