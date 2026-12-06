"use client";

import { useEffect, useMemo, useState } from "react";
import {
  actionText,
  actorName,
  describe,
  groupRuns,
  isBorrow,
  isoSeconds,
  isoTime,
  money,
  percent,
  quietSequences,
  receiptsOf,
  short,
  shortMoment,
  units,
} from "./labels";
import {
  CodePill,
  ExternalLink,
  Pill,
  Section,
  SectionHeader,
  TxChip,
  card,
  hashscanTopic,
  microLabel,
  mirrorMessage,
  mirrorTopic,
} from "./ui";
import { ChevronDownIcon, EyeIcon, EyeSlashIcon } from "@heroicons/react/20/solid";
import type { DashboardState } from "~~/services/overnight/public";

type Rec = DashboardState["records"][number];
const events: Record<string, string> = {
  decision: "Decision",
  execution: "Execution",
  "margin-call": "Margin call",
  liquidation: "Liquidation",
  approval: "Approval",
};
const dot: Record<string, string> = {
  agent: "bg-ov-acc-t",
  bot: "bg-ov-t3",
  lender: "bg-ov-warn",
  guardian: "bg-ov-ok",
};
const actors = ["agent", "bot", "lender", "guardian"] as const;

function title(r: Rec) {
  if (r.event === "execution" && r.action.startsWith("borrow ") && !isBorrow(r))
    return "Borrow attempt from " + r.action.slice(7) + ", not completed";
  return actionText(r.action);
}

function Proofs({ r, open, toggle }: { r: Rec; open: boolean; toggle: () => void }) {
  const all = receiptsOf(r);
  const many = all.length > 3;
  const id = "proofs-" + r.sequence;
  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
        {(many ? all.slice(0, 2) : all).map(([h, status], i) => (
          <span key={h + i} className={many && i > 0 ? "hidden sm:inline-flex" : "inline-flex"}>
            <TxChip hash={h} status={status} />
          </span>
        ))}
        {many && (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={id}
            onClick={toggle}
            className="inline-flex min-h-11 items-center gap-1 rounded-md border border-ov-line-strong px-2 sm:min-h-8 text-xs font-medium text-ov-t1 transition-colors duration-150 hover:bg-ov-s3"
          >
            {open ? (
              "Hide extra proofs"
            ) : (
              <>
                <span className="sm:hidden">+{all.length - 1}</span>
                <span className="hidden sm:inline">+{all.length - 2}</span> more proofs
              </>
            )}
            <span className="text-ov-t3">({all.length} total)</span>
            <ChevronDownIcon
              aria-hidden="true"
              className={`h-3.5 w-3.5 transition-transform duration-200 ${open ? "rotate-180" : ""}`}
            />
          </button>
        )}
      </div>
      {many && (
        <div id={id} className="ov-collapse" data-open={open} inert={!open}>
          <div>
            <div className="grid grid-cols-2 gap-1.5 pt-2 sm:grid-cols-3 lg:grid-cols-4">
              {all.slice(1).map(([h, status], i) => (
                <span key={h + i} className={i === 0 ? "sm:hidden" : ""}>
                  <TxChip hash={h} status={status} />
                </span>
              ))}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function Details({ r, open, toggle }: { r: Rec; open: boolean; toggle: () => void }) {
  const id = "inputs-" + r.sequence;
  const cell = "flex items-baseline justify-between gap-3 border-b border-ov-line-subtle py-1.5 text-[13px]";
  return (
    <div className="mt-2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={toggle}
        className="inline-flex min-h-11 items-center gap-1.5 rounded-md text-[13px] font-medium text-ov-t2 sm:min-h-9 transition-colors duration-150 hover:text-ov-t1"
      >
        <ChevronDownIcon
          aria-hidden="true"
          className={`h-4 w-4 transition-transform duration-200 ${open ? "rotate-180" : ""}`}
        />
        Inputs and verdicts
        {r.verdicts.length > 0 && <span className="text-ov-t3">({r.verdicts.length} lenders)</span>}
      </button>
      <div id={id} className="ov-collapse" data-open={open} inert={!open}>
        <div>
          <div className="mt-2 grid gap-4 rounded-[10px] border border-ov-line-subtle bg-ov-s2 p-3.5 md:grid-cols-2">
            <dl className="tabular-nums">
              {[
                ["Cash", money(r.inputs.cash)],
                ["Cash due", money(r.inputs.due)],
                ["Free T-bills", r.inputs.freeBills],
                ...(r.inputs.heldBills !== undefined ? [["Held T-bills", r.inputs.heldBills]] : []),
                ["T-bill price", units(r.inputs.price8, 8)],
                ["Loan", r.inputs.loanId ? "#" + r.inputs.loanId : "none"],
              ].map(([k, v]) => (
                <div key={k} className={cell}>
                  <dt className="text-ov-t3">{k}</dt>
                  <dd className="font-mono text-xs text-ov-t1">{v}</dd>
                </div>
              ))}
            </dl>
            <div className="min-w-0 space-y-3">
              {r.requestedFloorBps && (
                <p className="text-[13px] leading-5 text-ov-t2">
                  Requested floor {percent(r.requestedFloorBps)}
                  {r.lenderDecision && (
                    <>
                      {" "}
                      · {r.lenderDecision.signer} {describe(r.lenderDecision.reason).short}
                      {r.lenderDecision.rateBps !== null && <> at {percent(r.lenderDecision.rateBps)}</>}
                    </>
                  )}
                </p>
              )}
              {r.verdicts.length > 0 && (
                <ul className="space-y-1.5">
                  {r.verdicts.map(([n, v], i) => (
                    <li key={i} className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-xs text-ov-t2">{n}</span>
                      <CodePill code={v} />
                    </li>
                  ))}
                </ul>
              )}
              <p className="text-xs leading-5 text-ov-t3">
                Record time {shortMoment(isoSeconds(r.at))}
                <br />
                <span className="break-all font-mono">SHA-256 {r.sha256}</span>
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function Row({
  r,
  topic,
  flash,
  proofs,
  details,
  toggle,
}: {
  r: Rec;
  topic: string | null;
  flash: number | null;
  proofs: boolean;
  details: boolean;
  toggle: (key: string) => void;
}) {
  const reason = describe(r.reason);
  return (
    <li id={"hcs-" + r.sequence} tabIndex={-1} className="relative pl-7">
      <span aria-hidden="true" className="absolute bottom-0 left-[7px] top-0 w-px bg-ov-line-subtle" />
      <span
        aria-hidden="true"
        className={`absolute left-[3px] top-[1.35rem] h-[9px] w-[9px] rounded-full ring-4 ring-ov-s1 ${dot[r.actor] ?? "bg-ov-t3"}`}
      />
      <div key={flash ?? 0} className={`rounded-[10px] px-3 py-3 ${flash ? "ov-flash" : ""}`}>
        <div className="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-ov-t1">{actorName(r.actor)}</span>
            <span className="rounded-full border border-ov-line px-1.5 text-[11px] leading-[18px] text-ov-t2">
              {events[r.event] ?? r.event}
            </span>
            <span className="min-w-0 text-sm font-medium text-ov-t1">{title(r)}</span>
          </div>
          <time
            dateTime={isoTime(r.consensusAt)}
            title={"HCS consensus " + shortMoment(r.consensusAt)}
            className="shrink-0 font-mono text-xs text-ov-t3 tabular-nums"
          >
            {shortMoment(r.consensusAt)}
          </time>
        </div>
        <p className="mt-1 flex flex-wrap items-center gap-2 text-[13px] leading-5 text-ov-t2">
          <Pill tone={reason.tone}>{reason.short}</Pill>
          {reason.detail && <span className="text-ov-t3">{reason.detail}</span>}
        </p>
        <div className="mt-2.5 flex flex-wrap items-start gap-1.5">
          {topic ? (
            <a
              href={mirrorMessage(topic, r.sequence)}
              target="_blank"
              rel="noreferrer"
              aria-label={"HCS message " + r.sequence + " on the Hedera mirror node (opens in a new tab)"}
              className="inline-flex min-h-11 items-center rounded-md border border-ov-info-line bg-ov-info-soft px-2 font-mono text-xs font-medium text-ov-info transition-colors duration-150 hover:border-ov-info sm:min-h-8"
            >
              HCS #{r.sequence}
            </a>
          ) : (
            <span className="inline-flex min-h-11 items-center rounded-md border border-ov-line px-2 font-mono text-xs font-medium text-ov-t2 sm:min-h-8">
              HCS #{r.sequence}
            </span>
          )}
          <div className="min-w-0 flex-1">
            <Proofs r={r} open={proofs} toggle={() => toggle("p" + r.sequence)} />
          </div>
        </div>
        <Details r={r} open={details} toggle={() => toggle("d" + r.sequence)} />
      </div>
    </li>
  );
}

function summary(run: Rec[]) {
  const chips: string[] = [];
  for (const r of [...run].reverse()) {
    if (isBorrow(r)) chips.push(actorName(r.actor).split(" ").pop() + " borrowed from " + short(r.action.slice(7)));
    if (r.event === "margin-call")
      chips.push(r.reason === "MarketExecutionFailed" ? "Margin call attempt failed" : "Margin call");
    if (r.event === "liquidation") chips.push("Liquidation");
    if (r.event === "execution" && r.action === "repay" && r.tx.length)
      chips.push(actorName(r.actor).split(" ").pop() + " repaid");
  }
  const paid = run.filter(r => r.action === "pay-payroll" && r.tx.length).length;
  if (paid) chips.push(paid + (paid === 1 ? " payroll paid" : " payrolls paid"));
  return [...new Set(chips)].map(c => c.replace(/^agent/, "Agent").replace(/^bot/, "Bot"));
}

export function DecisionLogSection({
  state,
  highlight,
}: {
  state: DashboardState;
  highlight: { seq: number; at: number } | null;
}) {
  const s = state;
  const [actor, setActor] = useState<string>("all"),
    [showQuiet, setShowQuiet] = useState(false),
    [open, setOpen] = useState<Set<string>>(new Set());
  const quiet = useMemo(() => quietSequences(s.records), [s.records]);
  const counts = useMemo(
    () => Object.fromEntries(actors.map(a => [a, s.records.filter(r => r.actor === a).length])),
    [s.records],
  );
  const filtered = actor === "all" ? s.records : s.records.filter(r => r.actor === actor);
  const runs = groupRuns(filtered);
  const quietShown = filtered.filter(r => quiet.has(r.sequence)).length;
  const toggle = (key: string) =>
    setOpen(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const [seen, setSeen] = useState(highlight);
  if (highlight !== seen) {
    setSeen(highlight);
    const r = highlight && s.records.find(x => x.sequence === highlight.seq);
    if (r && actor !== "all" && r.actor !== actor) setActor("all");
    if (r && quiet.has(r.sequence)) setShowQuiet(true);
  }
  useEffect(() => {
    if (!highlight) return;
    const row = document.getElementById("hcs-" + highlight.seq);
    row?.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      block: "center",
    });
    row?.focus({ preventScroll: true });
  }, [highlight]);
  const pill = (on: boolean) =>
    `inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 text-[13px] font-medium transition-colors duration-150 sm:min-h-9 ${
      on
        ? "border-ov-selected bg-ov-acc-soft text-ov-t1"
        : "border-ov-line text-ov-t2 hover:border-ov-line-strong hover:text-ov-t1"
    }`;
  return (
    <Section id="log">
      <SectionHeader
        id="log"
        title="HCS audit log"
        lede={
          "The newest decisions and executions published to Hedera Consensus Service" +
          (s.topic ? "; the topic link holds the full history." : ".") +
          " Runs are grouped, and retries that stopped before submitting and cleanup entries are folded away, never removed."
        }
        aside={
          s.topic && (
            <>
              <ExternalLink href={hashscanTopic(s.topic)} className="font-mono text-[13px]">
                Topic {s.topic} on HashScan
              </ExternalLink>
              <ExternalLink href={mirrorTopic(s.topic)} className="text-[13px]">
                Mirror node JSON
              </ExternalLink>
            </>
          )
        }
      />
      {s.records.length === 0 ? (
        <p className={`${card} mt-8 p-6 text-sm text-ov-t2`}>
          {s.topic ? "No decisions have been published to this HCS topic yet." : "No HCS records are available."}
        </p>
      ) : (
        <>
          <div className="mt-8 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div role="group" aria-label="Filter by actor" className="flex flex-wrap gap-1.5">
              <button
                type="button"
                aria-pressed={actor === "all"}
                onClick={() => setActor("all")}
                className={pill(actor === "all")}
              >
                All <span className="tabular-nums text-ov-t3">{s.records.length}</span>
              </button>
              {actors
                .filter(a => counts[a] > 0)
                .map(a => (
                  <button
                    key={a}
                    type="button"
                    aria-pressed={actor === a}
                    onClick={() => setActor(a)}
                    className={pill(actor === a)}
                  >
                    <span aria-hidden="true" className={`h-2 w-2 rounded-full ${dot[a]}`} />
                    {actorName(a)} <span className="tabular-nums text-ov-t3">{counts[a]}</span>
                  </button>
                ))}
            </div>
            {quietShown > 0 && (
              <button
                type="button"
                aria-pressed={showQuiet}
                onClick={() => setShowQuiet(!showQuiet)}
                className={pill(showQuiet)}
              >
                {showQuiet ? (
                  <EyeIcon aria-hidden="true" className="h-4 w-4" />
                ) : (
                  <EyeSlashIcon aria-hidden="true" className="h-4 w-4" />
                )}
                Show retries and cleanup <span className="tabular-nums text-ov-t3">({quietShown})</span>
              </button>
            )}
          </div>
          {runs.length === 0 ? (
            <p className={`${card} mt-4 p-6 text-sm text-ov-t2`}>No records for this actor in the loaded window.</p>
          ) : (
            <div className="mt-4 space-y-4">
              {runs.map(run => {
                const key = "r" + run[0].sequence;
                const hidden = run.filter(r => quiet.has(r.sequence));
                const reveal = showQuiet || open.has(key);
                const rows = reveal ? run : run.filter(r => !quiet.has(r.sequence));
                const chips = summary(run);
                const first = run.at(-1)!,
                  last = run[0];
                const from = shortMoment(first.consensusAt, false),
                  to = shortMoment(last.consensusAt, false);
                const sameDay = from.split(", ")[0] === to.split(", ")[0];
                const rowsId = "run-rows-" + run[0].sequence;
                return (
                  <section key={key} aria-label={"Run from " + from} className={`${card} overflow-hidden`}>
                    <header className="flex flex-col gap-2 border-b border-ov-line-subtle bg-ov-s2 px-4 py-3 sm:px-5 lg:flex-row lg:items-center lg:justify-between">
                      <p className="text-[13px] font-medium text-ov-t1 tabular-nums">
                        <span className={`${microLabel} mr-2`}>Run</span>
                        {from}
                        {first !== last && <> to {sameDay ? to.replace(/^\w+ \d+, /, "") : to}</>}
                        <span className="text-ov-t3">
                          {" "}
                          · {run.length} {run.length === 1 ? "record" : "records"}
                        </span>
                      </p>
                      {chips.length > 0 && (
                        <ul className="flex flex-wrap gap-1.5">
                          {chips.map(c => (
                            <li
                              key={c}
                              className="rounded-full border border-ov-line bg-ov-s1 px-2 py-0.5 text-xs text-ov-t2"
                            >
                              {c}
                            </li>
                          ))}
                        </ul>
                      )}
                    </header>
                    {rows.length > 0 && (
                      <ol id={rowsId} className="px-2 py-2 sm:px-3">
                        {rows.map(r => (
                          <Row
                            key={r.sequence}
                            r={r}
                            topic={s.topic}
                            flash={highlight?.seq === r.sequence ? highlight.at : null}
                            proofs={open.has("p" + r.sequence)}
                            details={open.has("d" + r.sequence)}
                            toggle={toggle}
                          />
                        ))}
                      </ol>
                    )}
                    {hidden.length > 0 && !showQuiet && (
                      <button
                        type="button"
                        aria-expanded={reveal}
                        aria-controls={rowsId}
                        onClick={() => toggle(key)}
                        className="flex min-h-11 w-full items-center justify-between gap-3 border-t border-dashed border-ov-line px-4 py-2.5 text-left text-[13px] text-ov-t2 transition-colors duration-150 hover:bg-ov-s2 hover:text-ov-t1 sm:px-5"
                      >
                        <span>
                          {reveal ? "Hide" : "Show"} {hidden.length} retry and cleanup{" "}
                          {hidden.length === 1 ? "record" : "records"}
                          <span className="text-ov-t3">
                            {" "}
                            (HCS #
                            {hidden
                              .map(r => r.sequence)
                              .sort((x, y) => x - y)
                              .join(", #")}
                            )
                          </span>
                        </span>
                        <ChevronDownIcon
                          aria-hidden="true"
                          className={`h-4 w-4 shrink-0 transition-transform duration-200 ${reveal ? "rotate-180" : ""}`}
                        />
                      </button>
                    )}
                  </section>
                );
              })}
            </div>
          )}
          <p className="mt-4 text-xs leading-5 text-ov-t3">
            Times are HCS consensus times in UTC. &ldquo;{describe("revalidation-changed").short}&rdquo; means the chain
            moved between the decision and its submission, so the execution stopped without sending a transaction.
          </p>
        </>
      )}
    </Section>
  );
}
