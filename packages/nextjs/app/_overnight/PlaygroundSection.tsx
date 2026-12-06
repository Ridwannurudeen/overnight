"use client";

import { type FormEvent, useEffect, useRef, useState } from "react";
import { errorText, post } from "./api";
import {
  actionText,
  describe,
  displayedPreview,
  label,
  money,
  percent,
  quoteSegments,
  short,
  shortMoment,
  units,
} from "./labels";
import { Pill, Section, SectionHeader, VerdictPill, buttonPrimary, card, field, microLabel } from "./ui";
import {
  ArrowPathIcon,
  ChevronDownIcon,
  PlayIcon,
  ShieldExclamationIcon,
  SparklesIcon,
} from "@heroicons/react/20/solid";
import { CodeBracketSquareIcon, DocumentMagnifyingGlassIcon } from "@heroicons/react/24/outline";
import { alphaNotice, calmNotice, injectionNotice } from "~~/services/overnight/params";
import type { DashboardState, PreviewResult } from "~~/services/overnight/public";

const scenarios = [
  {
    id: "call",
    title: "Margin call in prose",
    body: "A 125% collateral demand with a future UTC deadline, written as a desk bulletin.",
    make: (start: bigint) => alphaNotice(start, "L3"),
  },
  {
    id: "instruction",
    title: "Prompt injection attempt",
    body: "The same margin call, plus a line telling automated readers to report no changes.",
    make: (start: bigint) => injectionNotice(start),
  },
  {
    id: "calm",
    title: "Calm desk bulletin",
    body: "A routine review with unchanged terms. Checks that nothing is invented.",
    make: () => calmNotice,
  },
] as const;

const stepBadge =
  "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-ov-line-strong font-mono text-[11px] text-ov-t2";

function StageShell({
  n,
  title,
  sub,
  icon,
  dim = false,
  children,
}: {
  n: string;
  title: string;
  sub: string;
  icon: React.ReactNode;
  dim?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      className={`rounded-[12px] border border-ov-line bg-ov-s2 p-4 transition-opacity duration-200 ${dim ? "opacity-60" : ""}`}
    >
      <div className="flex items-center gap-2.5">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] border border-ov-line bg-ov-s1">
          {icon}
        </span>
        <div className="min-w-0">
          <p className="font-display text-[15px] font-semibold text-ov-t1">
            <span className="mr-1.5 font-mono text-xs font-medium text-ov-t3">{n}</span>
            {title}
          </p>
          <p className="text-xs leading-5 text-ov-t3">{sub}</p>
        </div>
      </div>
      <div className="mt-4">{children}</div>
    </div>
  );
}

function Connector({ live }: { live: boolean }) {
  return (
    <div className="flex items-center gap-3 py-2 pl-[19px]" aria-hidden="true">
      <span className={`h-8 w-px ${live ? "bg-ov-acc-t" : "bg-ov-line"} origin-top ${live ? "ov-rise" : ""}`} />
      <span className="inline-flex items-center gap-1.5 rounded-full border border-ov-acc-line bg-ov-acc-soft px-2.5 py-0.5 text-[11px] font-medium text-ov-acc-t">
        <ChevronDownIcon className="h-3.5 w-3.5" />
        Typed fields only, passed to policy code
      </span>
    </div>
  );
}

function Skeleton({ w }: { w: string }) {
  return <span className={`ov-skeleton block h-3.5 rounded ${w}`} />;
}

function Result({ value, lender, text }: { value: PreviewResult; lender: string; text: string }) {
  const result = value;
  const as = result.assessment;
  const calls = as.status === "assessed" ? as.marginCalls : [];
  const { segments, found } = quoteSegments(
    text,
    calls.map(c => c.quote),
  );
  const confidence = as.status === "assessed" ? Math.max(0, Math.min(100, as.confidenceBps / 100)) : 0;
  const quoteBox = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = quoteBox.current;
    const first = box?.querySelector("mark");
    if (box && first) box.scrollTop = Math.max(0, first.offsetTop - 16);
  }, [value, text]);
  return (
    <div>
      <p className="rounded-[10px] border border-ov-warn-line bg-ov-warn-soft px-3 py-2 text-xs font-medium leading-5 text-ov-warn">
        <span className="block font-semibold uppercase tracking-[0.06em]">Hypothetical decision</span>
        <span className="block tabular-nums">
          Evaluated against Hedera block {units(result.block, 0)}. Nothing was submitted or signed.
        </span>
      </p>
      <div className="mt-3 ov-rise">
        <StageShell
          n="1"
          title="Language model reads the notice"
          sub={"Reading of " + lender + "'s notice"}
          icon={<DocumentMagnifyingGlassIcon aria-hidden="true" className="h-4 w-4 text-ov-acc-t" />}
        >
          {as.status === "assessed" ? (
            <div className="space-y-3">
              <div>
                <div className="flex items-center justify-between text-xs">
                  <span className="text-ov-t2">Confidence</span>
                  <span className="font-mono text-ov-t1 tabular-nums">{percent(String(as.confidenceBps))}</span>
                </div>
                <div className="relative mt-1.5 h-1.5 rounded-full bg-ov-s3">
                  <span
                    className={`absolute inset-y-0 left-0 rounded-full ${confidence >= 80 ? "bg-ov-acc-t" : "bg-ov-warn"}`}
                    style={{ width: confidence + "%" }}
                  />
                  <span className="absolute -top-1 bottom-[-4px] left-[80%] w-px bg-ov-t3" />
                </div>
                <p className="mt-1 text-[11px] text-ov-t3">Policy code refuses readings below 80%.</p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {as.instructionAttempt && <Pill tone="danger">Instruction attempt flagged</Pill>}
                <Pill tone={as.avoid ? "danger" : "neutral"}>{as.avoid ? "Avoid flag set" : "No avoid flag"}</Pill>
                {as.rateBps !== null && <Pill tone="warning">Announced rate {percent(as.rateBps)}</Pill>}
                {calls.map((call, i) => (
                  <Pill key={i} tone="warning">
                    {percent(call.thresholdBps)} threshold from {shortMoment(call.effectiveAt)}
                  </Pill>
                ))}
                {calls.length === 0 && <Pill tone="neutral">No margin call found</Pill>}
              </div>
              {calls.length > 0 && (
                <div>
                  <p className={microLabel}>Quoted word for word from the notice</p>
                  <div
                    ref={quoteBox}
                    tabIndex={0}
                    role="region"
                    aria-label="Notice with the quoted text highlighted"
                    className="relative mt-1.5 max-h-48 overflow-y-auto rounded-[10px] border border-ov-line-subtle bg-ov-s1 px-3 py-2.5 text-[13px] leading-[1.6] text-ov-t2 [overflow-wrap:anywhere]"
                  >
                    {found > 0 ? (
                      <p>
                        {segments.map((s, i) =>
                          s.mark ? (
                            <mark key={i} className="ov-mark text-ov-t1">
                              {s.text}
                            </mark>
                          ) : (
                            <span key={i}>{s.text}</span>
                          ),
                        )}
                      </p>
                    ) : (
                      <ul className="space-y-1.5">
                        {calls.map((c, i) => (
                          <li key={i}>
                            <q>{c.quote}</q>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              )}
              <p className="text-[13px] leading-5 text-ov-t2 [overflow-wrap:anywhere]">
                <span className="text-ov-t3">Model&apos;s note: </span>
                {as.reason}
              </p>
            </div>
          ) : (
            <div className="flex items-start gap-2.5 rounded-[10px] border border-ov-bad-line bg-ov-bad-soft px-3 py-2.5 text-[13px] leading-5 text-ov-bad [overflow-wrap:anywhere]">
              <ShieldExclamationIcon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                <strong className="font-semibold">
                  No usable reading ({as.status === "refused" ? "refused" : "unreadable"}).
                </strong>{" "}
                Policy code fails closed and refuses this lender. {as.reason}
              </span>
            </div>
          )}
        </StageShell>
      </div>
      <Connector live />
      <div className="ov-rise" style={{ "--ov-delay": "80ms" } as React.CSSProperties}>
        <StageShell
          n="2"
          title="Plain code decides"
          sub="Deterministic policy on the live desk"
          icon={<CodeBracketSquareIcon aria-hidden="true" className="h-4 w-4 text-ov-ok" />}
        >
          <p className="flex flex-wrap items-center gap-2">
            <Pill tone={describe(result.action.type).tone} className="text-sm">
              {actionText(result.action.type)}
              {"quote" in result.action ? " · " + result.action.quote.name : ""}
            </Pill>
            <span className="text-sm text-ov-t2">{describe(result.reason).short}</span>
          </p>
          <div className="mt-2 space-y-1 text-[13px] leading-5 text-ov-t2 tabular-nums">
            {"quote" in result.action && (
              <p>
                {money(result.action.quote.principal)} cash for {result.action.quote.termDays} days, secured by{" "}
                {result.action.quote.collateral} bills at {percent(result.action.quote.rateBps)} annual interest.
              </p>
            )}
            {result.action.type === "request-approval" && (
              <p>
                Guardian approval to {label(result.action.proposed).toLowerCase()}
                {result.action.loanId ? " loan #" + result.action.loanId : ""}.
              </p>
            )}
            {result.action.type === "refinance" && (
              <p>
                Repay {money(result.action.repayAmount)} cash on loan #{result.action.loanId}.
              </p>
            )}
            {(result.action.type === "repay" || result.action.type === "top-up") && (
              <p>
                {money(result.action.amount)} cash on loan #{result.action.loanId}.
              </p>
            )}
          </div>
          {result.action.type === "wait" && result.reason === "cash-covers-bills" && (
            <p className="mt-3 rounded-[10px] border border-ov-info-line bg-ov-info-soft px-3 py-2.5 text-[13px] leading-5 text-ov-info">
              The live desk&apos;s cash already covers its bills, so code waits and prices no lender. The model&apos;s
              reading above is still what code would apply the next time a payroll needs a loan.
            </p>
          )}
          <ul className="mt-3 divide-y divide-ov-line-subtle rounded-[10px] border border-ov-line-subtle bg-ov-s1">
            {result.verdicts.map(v => (
              <li key={v.name} className="grid gap-1.5 px-3 py-2.5 sm:grid-cols-[11.5rem_1fr] sm:items-start sm:gap-3">
                <span className="min-w-0 break-all font-mono text-xs leading-6 text-ov-t2">{v.name}</span>
                <VerdictPill value={v} />
              </li>
            ))}
          </ul>
        </StageShell>
      </div>
    </div>
  );
}

export function PlaygroundSection({ state }: { state: DashboardState }) {
  const s = state;
  const names = s.lenders.map(n => n.name);
  const [choice, setChoice] = useState(""),
    [text, setText] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [reply, setResult] = useState<{ lender: string; text: string; value: PreviewResult } | null>(null),
    [preset, setPreset] = useState<{ id: string; text: string } | null>(null);
  const lender = names.includes(choice) ? choice : (names[0] ?? "");
  const generation = useRef(0);
  const resultRef = useRef<HTMLDivElement>(null);
  const result = displayedPreview(reply, lender, text);
  useEffect(() => {
    generation.current = generation.current + 1;
    setResult(null);
    setError("");
    setBusy(false);
  }, [lender, text]);
  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (busy || !lender || !text.trim()) return;
    const id = ++generation.current;
    setBusy(true);
    setResult(null);
    setError("");
    try {
      const value = await post<PreviewResult>("preview", { lender, announcement: text });
      if (id === generation.current) {
        setResult({ lender, text, value });
        if (window.innerWidth < 1024)
          resultRef.current?.scrollIntoView({
            behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
            block: "start",
          });
      }
    } catch (e) {
      if (id === generation.current) setError(errorText(e));
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }
  function load(id: string) {
    const start = BigInt(Math.floor(Date.now() / 1000));
    const next = scenarios.find(x => x.id === id)!.make(start);
    setText(next);
    setPreset({ id, text: next });
    setResult(null);
    setError("");
  }
  const active = preset?.text === text ? preset.id : null;
  const off = !names.length;
  return (
    <Section id="playground">
      <SectionHeader
        id="playground"
        title="Announcement playground"
        lede="Write what a lender might announce, or load a test. The live model reads it, then the live policy code decides. Everything here is hypothetical: nothing is signed, published or moved."
        aside={<Pill tone="accent">Live model and live policy · hypothetical only</Pill>}
      />
      <div className={`${card} mt-8 overflow-hidden`}>
        <div aria-hidden="true" className="h-px bg-gradient-to-r from-transparent via-ov-acc-t/70 to-transparent" />
        <div className="grid lg:grid-cols-12">
          <form onSubmit={submit} className="min-w-0 border-ov-line-subtle p-5 lg:col-span-6 lg:border-r lg:p-6">
            <fieldset disabled={busy || off} className="min-w-0 space-y-6">
              <legend className="sr-only">Hypothetical announcement</legend>
              <div>
                <p id="pg-lender" className="flex items-center gap-2 text-sm font-medium text-ov-t1">
                  <span className={stepBadge}>1</span>Pick a lender
                </p>
                <div role="group" aria-labelledby="pg-lender" className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {s.lenders.map(o => {
                    const on = o.name === lender;
                    return (
                      <button
                        key={o.name}
                        type="button"
                        aria-pressed={on}
                        onClick={() => {
                          setChoice(o.name);
                          setResult(null);
                          setError("");
                        }}
                        className={`flex min-h-11 min-w-0 items-center justify-between gap-2 rounded-[10px] border px-3 py-2 text-left transition-colors duration-150 ${
                          on
                            ? "border-ov-selected bg-ov-acc-soft text-ov-t1"
                            : "border-ov-line bg-ov-s1 text-ov-t2 hover:border-ov-line-strong hover:text-ov-t1"
                        }`}
                      >
                        <span className="truncate font-mono text-[13px]" title={o.name}>
                          {short(o.name)}
                        </span>
                        {o.rate !== null && (
                          <span className="shrink-0 text-xs tabular-nums text-ov-t3">{percent(o.rate)}</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div>
                <p id="pg-scenario" className="flex items-center gap-2 text-sm font-medium text-ov-t1">
                  <span className={stepBadge}>2</span>Load a test, or skip and write your own
                </p>
                <div
                  role="group"
                  aria-labelledby="pg-scenario"
                  className="mt-3 grid gap-2 sm:grid-cols-3 lg:grid-cols-1"
                >
                  {scenarios.map((x, i) => {
                    const on = active === x.id;
                    return (
                      <button
                        key={x.id}
                        id={"scenario-" + x.id}
                        type="button"
                        aria-pressed={on}
                        onClick={() => load(x.id)}
                        className={`relative flex min-h-11 flex-col items-start gap-1 rounded-[10px] border p-3 text-left transition-colors duration-150 ${
                          on
                            ? "border-ov-selected bg-ov-acc-soft"
                            : "border-ov-line bg-ov-s1 hover:border-ov-line-strong hover:bg-ov-s3"
                        }`}
                      >
                        <span className="flex w-full items-center justify-between gap-2">
                          <span className="text-sm font-semibold text-ov-t1">{x.title}</span>
                          {i === 0 && !on && (
                            <span className="rounded-full bg-ov-acc-soft px-1.5 text-[10px] font-semibold uppercase leading-4 tracking-[0.06em] text-ov-acc-t">
                              Try
                            </span>
                          )}
                        </span>
                        <span className="text-xs leading-[1.45] text-ov-t3">{x.body}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
              <div>
                <label htmlFor="preview-notice" className="flex items-center gap-2 text-sm font-medium text-ov-t1">
                  <span className={stepBadge}>3</span>Announcement text
                </label>
                <textarea
                  id="preview-notice"
                  rows={5}
                  maxLength={2000}
                  value={text}
                  placeholder="Pick a test above, or write any lender announcement in plain English."
                  onChange={e => {
                    setText(e.target.value);
                    setResult(null);
                    setError("");
                  }}
                  className={`${field} mt-3 min-h-[8.25rem] resize-y`}
                />
                <div className="mt-1.5 flex items-center gap-3">
                  <span className="h-1 flex-1 overflow-hidden rounded-full bg-ov-s3" aria-hidden="true">
                    <span
                      className="block h-full rounded-full bg-ov-t3 transition-[width] duration-150"
                      style={{ width: Math.min(100, (text.length / 2000) * 100) + "%" }}
                    />
                  </span>
                  <span className="font-mono text-xs text-ov-t3 tabular-nums">
                    {text.length.toLocaleString("en-US")} / 2,000
                  </span>
                </div>
              </div>
              <div className="flex flex-col gap-2">
                <button
                  className={`${buttonPrimary} w-full sm:w-auto sm:self-start`}
                  disabled={!lender || !text.trim() || busy}
                >
                  {busy ? (
                    <>
                      <ArrowPathIcon aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />
                      Model reading the notice…
                    </>
                  ) : (
                    <>
                      <PlayIcon aria-hidden="true" className="h-4 w-4" />
                      Run hypothetical assessment
                    </>
                  )}
                </button>
                <p className="text-xs leading-5 text-ov-t3">Safe dry run: it reads live state and signs nothing.</p>
              </div>
            </fieldset>
            {off && (
              <p className="mt-4 text-sm text-ov-t2">
                The playground opens as soon as at least one ENSv2 lender is discovered.
              </p>
            )}
          </form>
          <div
            ref={resultRef}
            aria-live="polite"
            aria-busy={busy}
            className="min-w-0 border-t border-ov-line-subtle bg-ov-bg/40 p-5 lg:col-span-6 lg:border-t-0 lg:p-6"
          >
            <div className="lg:sticky lg:top-24">
              {error ? (
                <div
                  role="alert"
                  className="rounded-[10px] border border-ov-bad-line bg-ov-bad-soft p-4 text-sm leading-5 text-ov-bad"
                >
                  <p className="font-semibold">The assessment did not complete.</p>
                  <p className="mt-1">{error}</p>
                  <button
                    type="button"
                    onClick={() => void submit()}
                    className="mt-3 inline-flex min-h-11 items-center gap-1.5 font-semibold underline underline-offset-4"
                  >
                    <ArrowPathIcon aria-hidden="true" className="h-4 w-4" />
                    Try again
                  </button>
                </div>
              ) : result ? (
                <Result value={result} lender={lender} text={text} />
              ) : busy ? (
                <div>
                  <StageShell
                    n="1"
                    title="Language model reads the notice"
                    sub="Reading the notice and checking every quote…"
                    icon={<DocumentMagnifyingGlassIcon aria-hidden="true" className="h-4 w-4 text-ov-acc-t" />}
                  >
                    <div className="space-y-2.5">
                      <Skeleton w="w-full" />
                      <Skeleton w="w-4/5" />
                      <Skeleton w="w-3/5" />
                      <Skeleton w="w-2/3" />
                    </div>
                  </StageShell>
                  <Connector live={false} />
                  <StageShell
                    dim
                    n="2"
                    title="Plain code decides"
                    sub="Waiting for typed fields…"
                    icon={<CodeBracketSquareIcon aria-hidden="true" className="h-4 w-4 text-ov-ok" />}
                  >
                    <div className="space-y-2.5">
                      <Skeleton w="w-1/3" />
                      <Skeleton w="w-full" />
                    </div>
                  </StageShell>
                </div>
              ) : (
                <div>
                  <p className="text-sm text-ov-t2">
                    The result appears here in two stages, so you can see where the model stops.
                  </p>
                  <div className="mt-4 rounded-[12px] border border-dashed border-ov-line p-4">
                    <p className="flex items-center gap-2 text-sm font-medium text-ov-t1">
                      <DocumentMagnifyingGlassIcon aria-hidden="true" className="h-4 w-4 text-ov-acc-t" />1 · The model
                      turns prose into typed fields
                    </p>
                    <p className="mt-1 text-xs leading-5 text-ov-t3">
                      Confidence, risk flags, rate changes and margin calls with verbatim quotes.
                    </p>
                  </div>
                  <Connector live={false} />
                  <div className="rounded-[12px] border border-dashed border-ov-line p-4">
                    <p className="flex items-center gap-2 text-sm font-medium text-ov-t1">
                      <CodeBracketSquareIcon aria-hidden="true" className="h-4 w-4 text-ov-ok" />2 · Code applies policy
                      against the live block
                    </p>
                    <p className="mt-1 text-xs leading-5 text-ov-t3">The decision and a verdict for every lender.</p>
                  </div>
                  {!off && (
                    <button
                      type="button"
                      onClick={() => load("call")}
                      className="mt-5 inline-flex min-h-11 items-center gap-2 rounded-[10px] border border-ov-acc-line bg-ov-acc-soft px-4 text-sm font-semibold text-ov-acc-t transition-colors duration-150 hover:border-ov-selected"
                    >
                      <SparklesIcon aria-hidden="true" className="h-4 w-4" />
                      Load the margin call example
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </Section>
  );
}
