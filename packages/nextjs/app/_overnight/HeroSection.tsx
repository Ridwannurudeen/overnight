import type { MouseEvent } from "react";
import {
  type Tone,
  actionText,
  describe,
  ensChecks,
  groupRuns,
  isBorrow,
  money,
  percent,
  short,
  shortMoment,
  units,
} from "./labels";
import {
  ExternalLink,
  Pill,
  buttonPrimary,
  buttonSecondary,
  card,
  hashscanTopic,
  microLabel,
  toneClass,
  toneIcon,
} from "./ui";
import { ArrowDownIcon, ArrowPathIcon, PlayIcon } from "@heroicons/react/20/solid";
import type { DashboardState } from "~~/services/overnight/public";

type Rec = DashboardState["records"][number];

export function jumpTo(event: MouseEvent<HTMLAnchorElement>, id: string, focus?: string) {
  const target = document.getElementById(id);
  if (!target) return;
  event.preventDefault();
  const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  target.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
  history.replaceState(null, "", "#" + id);
  const el = document.getElementById(focus ?? id);
  if (el) {
    if (!focus) el.setAttribute("tabindex", "-1");
    el.focus({ preventScroll: true });
  }
}

/** The newest run with a completed borrow by both the agent and the bot, read only from HCS records. */
export function recordedSplit(records: DashboardState["records"]) {
  for (const run of groupRuns(records)) {
    const agent = run.find(r => r.actor === "agent" && isBorrow(r));
    const bot = run.find(r => r.actor === "bot" && isBorrow(r));
    if (agent && bot) return { agent, bot };
  }
  return null;
}

const lenderOf = (r: Rec) => r.lenderDecision?.name ?? r.action.slice(7);

function SplitRow({
  who,
  record,
  reads,
  onInspect,
}: {
  who: string;
  record: Rec;
  reads: string;
  onInspect: (seq: number) => void;
}) {
  const rate = record.lenderDecision?.rateBps ?? null;
  return (
    <div className="flex items-start justify-between gap-3 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0">
        <p className="text-sm font-semibold text-ov-t1">
          {who} <span className="font-normal text-ov-t3">· {reads}</span>
        </p>
        <p className="mt-0.5 text-[13px] leading-5 text-ov-t2">
          Borrowed from <span className="font-mono text-xs text-ov-t1">{lenderOf(record)}</span>
          {rate !== null && <span className="tabular-nums"> at {percent(rate)}</span>}
          {record.requestedFloorBps && (
            <span className="tabular-nums">, {percent(record.requestedFloorBps)} call floor</span>
          )}
        </p>
      </div>
      <a
        href={"#hcs-" + record.sequence}
        onClick={e => {
          e.preventDefault();
          onInspect(record.sequence);
        }}
        className="inline-flex min-h-11 shrink-0 items-center rounded-md border border-ov-info-line sm:min-h-9 bg-ov-info-soft px-2 font-mono text-xs font-medium text-ov-info transition-colors duration-150 hover:border-ov-info"
      >
        HCS #{record.sequence}
      </a>
    </div>
  );
}

function VerdictTable({ columns }: { columns: (readonly [string, Rec])[] }) {
  const names = [...new Set(columns.flatMap(([, r]) => r.verdicts.map(([n]) => n)))];
  return (
    <table className="w-full table-fixed border-separate border-spacing-1 text-left">
      <caption className="sr-only">Each strategy&apos;s verdict on each lender in this run</caption>
      <thead>
        <tr>
          <td className="w-16" />
          {columns.map(([who]) => (
            <th key={who} scope="col" className="px-1 text-xs font-medium text-ov-t2">
              {who}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {names.map(n => (
          <tr key={n}>
            <th scope="row" title={n} className="truncate pr-1 font-mono text-xs font-normal text-ov-t3">
              {short(n)}
            </th>
            {columns.map(([who, r]) => {
              const picked = n === lenderOf(r);
              const reason = r.verdicts.find(([x]) => x === n)?.[1];
              const d = reason ? describe(reason) : null;
              const tone: Tone = picked ? "success" : (d?.tone ?? "neutral");
              const Icon = toneIcon[tone];
              return (
                <td
                  key={who}
                  className={`rounded-[8px] border px-2 py-1.5 align-top text-xs leading-4 ${toneClass[tone]}`}
                >
                  <span className="flex items-start gap-1">
                    <Icon aria-hidden="true" className="mt-px h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0">{picked ? "Borrowed" : (d?.short ?? "No verdict")}</span>
                  </span>
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function StatusCell({ label, children, foot }: { label: string; children: React.ReactNode; foot: React.ReactNode }) {
  return (
    <div className="min-w-0 border-ov-line-subtle p-4 lg:p-5">
      <p className={microLabel}>{label}</p>
      <div className="mt-1.5 text-[15px] font-medium text-ov-t1">{children}</div>
      <div className="mt-0.5 text-[13px] leading-5 text-ov-t3">{foot}</div>
    </div>
  );
}

export function HeroSection({
  state,
  syncedAt,
  refreshing,
  onRefresh,
  onInspect,
}: {
  state: DashboardState;
  syncedAt: number | null;
  refreshing: boolean;
  onRefresh: () => void;
  onInspect: (seq: number) => void;
}) {
  const a = state.actors;
  const block = a.agent.block ?? a.bot.block;
  const split = recordedSplit(state.records);
  const verdicts = (a.agent.decision ?? a.bot.decision ?? state.floorRule)?.verdicts;
  const blocked = new Set([
    ...(verdicts ?? []).filter(v => ensChecks.has(v.reason)).map(v => v.name),
    ...state.rejected.map(r => r.name),
  ]).size;
  const found = new Set([...state.lenders.map(l => l.name), ...state.rejected.map(r => r.name)]).size;
  const sameDue = split && split.agent.inputs.due === split.bot.inputs.due ? split.agent.inputs.due : null;
  return (
    <div className="relative">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 -top-16 h-[36rem] bg-[image:var(--ov-glow)]"
      />
      <div className="relative grid gap-10 pb-10 pt-10 lg:grid-cols-12 lg:gap-12 lg:pb-12 lg:pt-14">
        <div className="lg:col-span-7 lg:pt-4">
          <h1 className="font-display text-[2rem] font-bold leading-[1.19] tracking-[-0.035em] text-ov-t1 sm:text-[2.5rem] sm:leading-[1.15] lg:text-[3rem] lg:leading-[1.125]">
            <span className="block">Model reads prose.</span>
            <span className="block text-ov-acc-t">Plain code decides.</span>
          </h1>
          <p className="mt-5 max-w-[58ch] text-base leading-[1.56] tracking-[-0.005em] text-ov-t2 lg:text-lg lg:leading-[1.55]">
            An autonomous treasury agent and a fixed-rule bot borrow against tokenised Treasury bills to cover payroll.
            Both find lenders only through ENSv2 names on Sepolia. A language model reads each lender&apos;s written
            notice; deterministic code makes every money decision and logs it to Hedera Consensus Service.
          </p>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row">
            <a href="#playground" onClick={e => jumpTo(e, "playground", "scenario-call")} className={buttonPrimary}>
              <PlayIcon aria-hidden="true" className="h-4 w-4" />
              Test an announcement
            </a>
            <a href="#log" onClick={e => jumpTo(e, "log", "log-title")} className={buttonSecondary}>
              <ArrowDownIcon aria-hidden="true" className="h-4 w-4 text-ov-t3" />
              Inspect the audit log
            </a>
          </div>
          <p className="mt-6 max-w-[58ch] text-[13px] leading-5 text-ov-t3">
            Testnet only. Lender terms are read from ENS on Sepolia, balances from Hedera testnet and past decisions
            from the HCS audit topic.
          </p>
        </div>
        <div className="lg:col-span-5">
          {split ? (
            <figure className={`${card} ov-rise overflow-hidden`}>
              <figcaption className="flex items-start justify-between gap-3 border-b border-ov-line-subtle px-5 py-4">
                <div>
                  <p className="font-display text-base font-semibold text-ov-t1">One run, two readers</p>
                  <p className="mt-0.5 text-[13px] leading-5 text-ov-t3">
                    Both borrows come from one run in the HCS audit log. Only the agent reads the written notices.
                  </p>
                </div>
                <Pill tone="info" className="shrink-0">
                  On HCS
                </Pill>
              </figcaption>
              <div className="divide-y divide-ov-line-subtle px-5 py-4">
                <SplitRow who="Treasury agent" reads="reads notices" record={split.agent} onInspect={onInspect} />
                <SplitRow who="Fixed-rule bot" reads="skips notices" record={split.bot} onInspect={onInspect} />
              </div>
              <div className="border-t border-ov-line-subtle px-4 py-3">
                <VerdictTable
                  columns={[
                    ["Treasury agent", split.agent],
                    ["Fixed-rule bot", split.bot],
                  ]}
                />
              </div>
              <div className="border-t border-ov-line-subtle bg-ov-s2 px-5 py-3 text-[13px] leading-5 text-ov-t3">
                <p className="tabular-nums">
                  Recorded {shortMoment(split.bot.consensusAt, false)} and {shortMoment(split.agent.consensusAt, false)}
                  {sameDue && <> · both had {money(sameDue)} cash due</>}
                </p>
                <p>
                  Now: agent {a.agent.status.toLowerCase()}, bot {a.bot.status.toLowerCase()}. This shows each choice,
                  not a loan outcome.
                </p>
              </div>
            </figure>
          ) : (
            <div className={`${card} overflow-hidden`}>
              <div className="border-b border-ov-line-subtle px-5 py-4">
                <p className="font-display text-base font-semibold text-ov-t1">Live readiness</p>
                <p className="mt-0.5 text-[13px] leading-5 text-ov-t3">
                  No completed borrow by both strategies is in the loaded HCS window yet.
                </p>
              </div>
              <dl className="divide-y divide-ov-line-subtle px-5">
                {(["agent", "bot"] as const).map(k => (
                  <div key={k} className="flex items-center justify-between gap-3 py-3">
                    <dt className="text-sm text-ov-t2">{k === "agent" ? "Treasury agent" : "Fixed-rule bot"}</dt>
                    <dd className="text-right text-sm text-ov-t1">
                      {a[k].decision ? actionText(a[k].decision.action.type) : a[k].status}
                      {a[k].decision && (
                        <span className="block text-xs text-ov-t3">{describe(a[k].decision.reason).short}</span>
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
        </div>
      </div>
      <div
        className={`${card} relative grid grid-cols-2 lg:grid-cols-4 [&>*:nth-child(n+3)]:border-t lg:[&>*:nth-child(n+3)]:border-t-0 [&>*:nth-child(even)]:border-l lg:[&>*:nth-child(n+2)]:border-l`}
      >
        <StatusCell
          label="Network"
          foot={
            block ? (
              <span className="font-mono tabular-nums">Block {units(block, 0)}</span>
            ) : (
              <span className="text-ov-warn">Block unavailable</span>
            )
          }
        >
          <span className="inline-flex items-center gap-2">
            <span
              key={syncedAt ?? 0}
              aria-hidden="true"
              className={`relative h-2 w-2 rounded-full ${block ? "bg-ov-ok text-ov-ok" : "bg-ov-warn text-ov-warn"} ${syncedAt ? "ov-ping-once" : ""}`}
            />
            Hedera Testnet
          </span>
        </StatusCell>
        <StatusCell
          label="ENSv2 directory"
          foot={
            verdicts ? (
              <span className="tabular-nums">
                {found - blocked} pass ENS and chain checks · {blocked} blocked
              </span>
            ) : (
              "Checks unavailable"
            )
          }
        >
          <span className="tabular-nums">
            {found} {found === 1 ? "lender" : "lenders"} on Sepolia
          </span>
        </StatusCell>
        <StatusCell
          label="Audit stream"
          foot={<span className="tabular-nums">{state.records.length} newest records loaded</span>}
        >
          {state.topic ? (
            <ExternalLink href={hashscanTopic(state.topic)} className="font-mono text-sm">
              HCS {state.topic}
            </ExternalLink>
          ) : (
            <span className="text-ov-t2">Topic unavailable</span>
          )}
        </StatusCell>
        <StatusCell
          label="Desk"
          foot={
            <span className="tabular-nums">
              {refreshing
                ? "Syncing…"
                : syncedAt
                  ? "Updated " + shortMoment(String(Math.floor(syncedAt / 1000)))
                  : "Syncs every 5 seconds"}
            </span>
          }
        >
          <span className="flex items-center justify-between gap-2">
            <span className="min-w-0">
              Agent {a.agent.status.toLowerCase()} · Bot {a.bot.status.toLowerCase()}
            </span>
            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshing}
              aria-label="Refresh live state now"
              title="Refresh live state now"
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[8px] border border-ov-line text-ov-t2 sm:h-9 sm:w-9 transition-colors duration-150 hover:border-ov-line-strong hover:text-ov-t1"
            >
              <ArrowPathIcon aria-hidden="true" className={`h-4 w-4 ${refreshing ? "ov-spin-once" : ""}`} />
            </button>
          </span>
        </StatusCell>
      </div>
    </div>
  );
}
