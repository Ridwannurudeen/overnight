"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import css from "./desk.module.css";
import { moment } from "./labels";
import type { LiveStatus } from "~~/services/overnight/live";

type Run = NonNullable<LiveStatus["latest"]>;
type Step = Run["steps"][number];

const encoder = new TextEncoder();
const active = (run: Run | null) => run?.state === "pending" || run?.state === "running";
const errorText = (error: unknown) =>
  error instanceof Error && error.name !== "TypeError" ? error.message : "The server could not be reached. Try again.";
const outcome: Record<Run["state"], string> = {
  pending: "Waiting for the project's worker",
  running: "Running on Hedera testnet",
  succeeded: "Fresh run verified",
  recorded: "Served from the latest verified real run",
  failed: "The run did not complete",
  expired: "The request expired",
};
function later(ms: number) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return minutes < 90
    ? "about " + minutes + (minutes === 1 ? " minute" : " minutes")
    : "about " + Math.round(minutes / 60) + " hours";
}
function zeroBits(digest: Uint8Array) {
  let bits = 0;
  for (const byte of digest) {
    if (byte !== 0) return bits + Math.clz32(byte) - 24;
    bits += 8;
  }
  return bits;
}
// Web Crypto hashes each batch asynchronously and the loop yields between batches, so the page stays responsive.
async function solve(challenge: string, bits: number, cancelled: () => boolean) {
  const deadline = Date.now() + 100_000;
  for (let start = 0; Date.now() < deadline && !cancelled(); start += 1024) {
    const digests = await Promise.all(
      Array.from({ length: 1024 }, (_, i) =>
        crypto.subtle.digest("SHA-256", encoder.encode(challenge + ":" + (start + i).toString(36))),
      ),
    );
    const found = digests.findIndex(d => zeroBits(new Uint8Array(d)) >= bits);
    if (found !== -1) return (start + found).toString(36);
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  return null;
}
async function refusal(response: Response) {
  const payload: { error?: unknown } = await response.json().catch(() => ({}));
  const wait = Number(response.headers.get("Retry-After"));
  const message = typeof payload.error === "string" ? payload.error : "The request could not be completed.";
  return wait > 0 ? message + " Try again in " + later(wait * 1000) + "." : message;
}

function Steps({ steps }: { steps: Step[] }) {
  return (
    <ol className="mt-1 grid list-decimal gap-1 pl-5">
      {steps.map((s, i) => (
        <li key={i}>
          {s.transaction ? (
            <a href={s.transaction.link}>{s.label}</a>
          ) : s.hcs ? (
            <a href={s.hcs.link}>{s.label}</a>
          ) : (
            s.label
          )}
          {s.transaction && (
            <small>
              HashScan transaction {s.transaction.hash.slice(0, 10)}…{s.transaction.hash.slice(-8)}
            </small>
          )}
          {s.hcs && (
            <small>
              HCS message {s.hcs.sequence} on topic <a href={s.hcs.topicLink}>{s.hcs.topic}</a>
            </small>
          )}
        </li>
      ))}
    </ol>
  );
}
function RunCard({ title, run, progress = false }: { title: string; run: Run; progress?: boolean }) {
  return (
    <div className={css.result}>
      <h3>{title}</h3>
      <p>
        <strong>{outcome[run.state]}</strong>
        {run.finishedAt !== null && " · " + moment(String(Math.floor(run.finishedAt / 1000)))}
      </p>
      {run.reason && <p>{run.reason}</p>}
      {run.runId && <p>Run {run.runId}</p>}
      {progress && run.steps.length > 0 && <Steps steps={run.steps} />}
      {run.evidence.length > 0 &&
        (progress ? (
          <>
            <p>
              <strong>Verified evidence</strong>
            </p>
            <Steps steps={run.evidence} />
          </>
        ) : (
          <details className="mt-2">
            <summary className="inline-flex min-h-11 items-center underline underline-offset-3">
              Show {run.evidence.length} verified transactions and HCS messages
            </summary>
            <Steps steps={run.evidence} />
          </details>
        ))}
    </div>
  );
}

export function LiveRunSection() {
  const [status, setStatus] = useState<LiveStatus | null>(null),
    [readError, setReadError] = useState(""),
    [phase, setPhase] = useState<"idle" | "proving" | "sending">("idle"),
    [error, setError] = useState(""),
    [mine, setMine] = useState("");
  const serial = useRef(0),
    gone = useRef(false),
    wake = useRef<() => void>(() => undefined);
  const refresh = useCallback(async () => {
    const seq = serial.current + 1;
    serial.current = seq;
    try {
      const response = await fetch("/api/live/status", { cache: "no-store" });
      if (!response.ok) throw Error();
      const current: LiveStatus = await response.json();
      if (seq === serial.current) {
        setStatus(current);
        setReadError("");
      }
      return current;
    } catch {
      if (seq === serial.current) setReadError("The live lane status could not be read. Retrying.");
      return null;
    }
  }, []);
  // Polls every 3 seconds while a run is active and backs off to 30 seconds while the lane is idle.
  useEffect(() => {
    gone.current = false;
    let stopped = false,
      inflight = false,
      again = false,
      idle = 0,
      timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      clearTimeout(timer);
      if (inflight) {
        again = true;
        return;
      }
      inflight = true;
      const current = await refresh();
      inflight = false;
      if (stopped) return;
      idle = again || active(current?.request ?? null) ? 0 : idle + 1;
      timer = setTimeout(poll, again ? 0 : Math.min(3000 * 2 ** idle, 30_000));
      again = false;
    }
    wake.current = () => {
      idle = 0;
      void poll();
    };
    void poll();
    return () => {
      stopped = true;
      gone.current = true;
      serial.current++;
      clearTimeout(timer);
      wake.current = () => undefined;
    };
  }, [refresh]);
  const cooldownUntil = status?.cooldownUntil ?? null;
  useEffect(() => {
    if (cooldownUntil === null) return;
    const timer = setTimeout(() => wake.current(), Math.max(0, cooldownUntil - Date.now()) + 1000);
    return () => clearTimeout(timer);
  }, [cooldownUntil]);

  const run = status?.request ?? null,
    latest = status?.latest ?? null,
    own = run && run.id === mine ? run : null,
    now = Date.now();
  const below = latest ? " The latest verified real run is shown below." : "";
  const reason = !status
    ? "Checking the live lane."
    : status.lane === "off"
      ? "Live runs are switched off right now." + below
      : status.worker === "offline"
        ? "The project's worker is offline, so live runs are paused." + below
        : active(run)
          ? "A live run is in progress. You can follow it below."
          : status.remainingToday <= 0
            ? "Today's live runs are used up. They reopen at 00:00 UTC."
            : cooldownUntil !== null && cooldownUntil > now
              ? "The lane is cooling down after the last run. Try again in " + later(cooldownUntil - now) + "."
              : null;
  const step = own?.steps.at(-1)?.label;
  const summary =
    phase === "proving"
      ? "Solving a short proof of work in this browser."
      : phase === "sending"
        ? "Sending your request."
        : own?.state === "pending"
          ? "Your request is queued. The project's worker claims it within a few seconds."
          : own?.state === "running"
            ? "Your live run is in progress" + (step ? ": " + step + "." : ".")
            : own
              ? outcome[own.state] + "."
              : (reason ?? "Live runs are open.");
  const blocked = !!reason || phase !== "idle";
  async function start() {
    if (blocked) return;
    setError("");
    setPhase("proving");
    try {
      if (!globalThis.crypto?.subtle)
        throw Error("This browser cannot prepare the request. Open the page over HTTPS in a current browser.");
      const issued = await fetch("/api/live/challenge", { cache: "no-store" });
      if (!issued.ok) throw Error(await refusal(issued));
      const { challenge, bits }: { challenge: string; bits: number } = await issued.json();
      const nonce = await solve(challenge, bits, () => gone.current);
      if (gone.current) return;
      if (nonce === null) throw Error("Preparing the request took too long. Try again.");
      setPhase("sending");
      const response = await fetch("/api/live/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ challenge, nonce }),
        cache: "no-store",
      });
      if (!response.ok) throw Error(await refusal(response));
      const { request }: { request: Run } = await response.json();
      setMine(request.id);
    } catch (e) {
      if (!gone.current) setError(errorText(e));
    } finally {
      if (!gone.current) {
        setPhase("idle");
        wake.current();
      }
    }
  }
  return (
    <section className={css.section} aria-labelledby="live-run">
      <div className={css.sectionHead}>
        <h2 id="live-run">Run it live</h2>
        {status && <span className={css.network}>{status.remainingToday} live runs left today</span>}
      </div>
      <p className={css.note}>
        These are real Hedera testnet transactions, run on request by the project’s own worker. The public web app holds
        no signing keys; a separate locked-down worker process on the same server does. When a fresh slice is not
        possible, the worker re-verifies the latest real run on chain and says so.
      </p>
      <div className={css.buttonRow + " mt-3"}>
        <button
          className={css.primary + " aria-disabled:cursor-default aria-disabled:opacity-60"}
          aria-disabled={blocked}
          aria-describedby="live-run-status"
          onClick={() => void start()}
        >
          {phase === "proving" ? "Preparing request…" : phase === "sending" ? "Sending request…" : "Run it live"}
        </button>
        <span id="live-run-status" role="status" className="inline-flex items-center gap-2">
          {(phase !== "idle" || active(own)) && (
            <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-primary motion-safe:animate-pulse" />
          )}
          {summary}
        </span>
      </div>
      {readError && <p className={css.note}>{readError}</p>}
      {error && (
        <p role="alert" className={css.error}>
          {error}
        </p>
      )}
      {run && (
        <RunCard
          title={own ? "Your live run" : active(run) ? "Live run in progress" : "Last request"}
          run={run}
          progress
        />
      )}
      {latest && latest.id !== run?.id && <RunCard title="Latest verified real run" run={latest} />}
    </section>
  );
}
