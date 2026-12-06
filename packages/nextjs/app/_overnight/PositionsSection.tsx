import type { ReactNode } from "react";
import {
  type Tone,
  actionText,
  describe,
  isBorrow,
  money,
  pendingRequest,
  percent,
  shortMoment,
  units,
} from "./labels";
import { Pill, Section, SectionHeader, card, microLabel } from "./ui";
import type { ActorView, DashboardState } from "~~/services/overnight/public";

const statusTone: Record<string, Tone> = {
  "No open loan": "neutral",
  Open: "accent",
  Repaid: "success",
  Liquidated: "danger",
  Filling: "warning",
  Settling: "warning",
  Updating: "warning",
  Unavailable: "neutral",
};
const statusWord: Record<string, string> = {
  "No open loan": "No open loan",
  Open: "Loan open",
  Filling: "Filling loan",
  Updating: "Syncing",
};

function Lifecycle({ v }: { v: ActorView }) {
  const at =
    v.status === "Open" || v.status === "Filling" || v.status === "Settling"
      ? 1
      : v.status === "Repaid" || v.status === "Liquidated"
        ? 2
        : 0;
  const stages = [
    "No loan",
    v.status === "Filling" ? "Filling" : v.status === "Settling" ? "Settling" : "Loan open",
    v.status === "Liquidated" ? "Liquidated" : "Repaid",
  ];
  const unknown = v.status === "Unavailable" || v.status === "Updating";
  return (
    <ol
      className="flex items-center"
      aria-label={"Loan lifecycle, current stage: " + (unknown ? "unknown" : stages[at])}
    >
      {stages.map((name, i) => {
        const done = !unknown && i <= at;
        const current = !unknown && i === at;
        const bad = name === "Liquidated";
        return (
          <li key={name} className="flex min-w-0 flex-1 items-center last:flex-none">
            <span className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className={`flex h-2.5 w-2.5 shrink-0 rounded-full border ${
                  bad && done
                    ? "border-ov-bad bg-ov-bad"
                    : current
                      ? "border-ov-acc-t bg-ov-acc-t shadow-[0_0_0_4px_var(--ov-accent-soft)]"
                      : done
                        ? "border-ov-ok bg-ov-ok"
                        : "border-ov-line-strong bg-transparent"
                }`}
              />
              <span
                aria-current={current ? "step" : undefined}
                className={`whitespace-nowrap text-xs ${current ? "font-semibold text-ov-t1" : done ? "text-ov-t2" : "text-ov-t3"}`}
              >
                {name}
              </span>
            </span>
            {i < stages.length - 1 && (
              <span
                aria-hidden="true"
                className={`mx-2 h-px min-w-3 flex-1 ${!unknown && i < at ? "bg-ov-ok-line" : "bg-ov-line"}`}
              />
            )}
          </li>
        );
      })}
    </ol>
  );
}

function Tile({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="rounded-[10px] border border-ov-line-subtle bg-ov-s2 px-3.5 py-3">
      <p className={microLabel}>{label}</p>
      <p className="mt-1 font-display text-xl font-semibold leading-[1.3] tracking-[-0.02em] text-ov-t1 tabular-nums lg:text-[1.375rem]">
        {children}
      </p>
    </div>
  );
}

const unit = "ml-1 font-sans text-sm font-normal tracking-normal text-ov-t3";

function ActorCard({
  who,
  reads,
  v,
  last,
  onInspect,
  accent,
  showPending,
}: {
  who: string;
  reads: string;
  v: ActorView;
  last: DashboardState["records"][number] | undefined;
  onInspect: (seq: number) => void;
  accent: boolean;
  showPending: boolean;
}) {
  const known = v.cash !== null;
  const loanLabel = v.status === "Open" ? "Open loan" : "Last loan";
  return (
    <article aria-label={who} className={`${card} flex flex-col overflow-hidden`}>
      <div aria-hidden="true" className={`h-px ${accent ? "bg-ov-acc-t/60" : "bg-ov-line-strong"}`} />
      <div className="flex items-start justify-between gap-3 px-5 pt-5">
        <div className="min-w-0">
          <h3 className="font-display text-lg font-semibold tracking-[-0.015em] text-ov-t1">{who}</h3>
          <p className="text-[13px] leading-5 text-ov-t3">{reads}</p>
        </div>
        <Pill tone={statusTone[v.status] ?? "neutral"} pending={v.status === "Filling" || v.status === "Settling"}>
          {statusWord[v.status] ?? v.status}
        </Pill>
      </div>
      <div className="px-5 pt-5">
        <Lifecycle v={v} />
        {v.requestId && (
          <p className="mt-3">
            <Pill tone="warning" pending>
              Awaiting guardian approval · request #{v.requestId}
            </Pill>
          </p>
        )}
      </div>
      {known && (
        <div className="grid grid-cols-2 gap-2 px-5 pt-5">
          <Tile label="Cash available">
            {money(v.cash!)}
            <span className={unit}>cash</span>
          </Tile>
          <Tile label="Free T-bills">
            {v.freeBills ?? "Unavailable"}
            {v.freeBills !== null && <span className={unit}>bills</span>}
          </Tile>
          <Tile label="Held as collateral">
            {v.pledged ?? "Unavailable"}
            {v.pledged !== null && <span className={unit}>bills</span>}
          </Tile>
          <Tile label={loanLabel}>{v.loanId ? "#" + v.loanId : "None"}</Tile>
        </div>
      )}
      <div className="mx-5 mt-5 rounded-[10px] border border-ov-line-subtle px-3.5 py-3">
        <p className={microLabel}>Policy right now</p>
        {v.decision ? (
          <p className="mt-1.5 flex flex-wrap items-center gap-2 text-sm text-ov-t2">
            <Pill tone={describe(v.decision.action.type).tone}>
              {actionText(v.decision.action.type)}
              {"quote" in v.decision.action ? " · " + v.decision.action.quote.name : ""}
            </Pill>
            {describe(v.decision.reason).short}
          </p>
        ) : (
          <p className="mt-1.5 text-sm text-ov-t3">Unavailable</p>
        )}
        {showPending && !v.requestId && <p className="mt-1 text-xs text-ov-t3">Pending request: {pendingRequest(v)}</p>}
      </div>
      {v.message && <p className="mx-5 mt-3 text-[13px] leading-5 text-ov-t2">{v.message}</p>}
      <div className="mt-auto pt-5">
        {last && (
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-ov-line-subtle px-5 py-3 text-[13px] leading-5 text-ov-t2">
            <span className="text-ov-t3">Last completed borrow</span>
            <span className="font-mono text-xs text-ov-t1">{last.lenderDecision?.name ?? last.action.slice(7)}</span>
            {last.lenderDecision?.rateBps && (
              <span className="tabular-nums">{percent(last.lenderDecision.rateBps)}</span>
            )}
            {last.requestedFloorBps && <span className="tabular-nums">· {percent(last.requestedFloorBps)} floor</span>}
            <span className="tabular-nums text-ov-t3">· {shortMoment(last.consensusAt, false)}</span>
            <a
              href={"#hcs-" + last.sequence}
              onClick={e => {
                e.preventDefault();
                onInspect(last.sequence);
              }}
              className="font-mono text-xs font-medium text-ov-info underline decoration-ov-info-line underline-offset-4 hover:decoration-current"
            >
              HCS #{last.sequence}
            </a>
          </p>
        )}
        <p className="border-t border-ov-line-subtle bg-ov-s2 px-5 py-2.5 font-mono text-xs text-ov-t3 tabular-nums">
          {v.block ? "Observed at Hedera block " + units(v.block, 0) : "Block unavailable"}
        </p>
      </div>
    </article>
  );
}

export function PositionsSection({ state, onInspect }: { state: DashboardState; onInspect: (seq: number) => void }) {
  const a = state.actors;
  const lastBorrow = (actor: string) => state.records.find(r => r.actor === actor && isBorrow(r));
  const shared = a.agent.message && a.agent.message === a.bot.message ? a.agent.message : null;
  const showPending = !!(a.agent.requestId || a.bot.requestId);
  return (
    <Section id="positions">
      <SectionHeader
        id="positions"
        title="Live positions"
        lede="The treasury agent beside the fixed-rule control bot. Both hold the same kind of book; only the agent reads the lenders' notices."
      />
      {shared && <p className="mt-6 text-sm text-ov-t2">{shared}</p>}
      <div className="mt-8 grid gap-4 lg:grid-cols-2 lg:gap-5">
        <ActorCard
          who="Treasury agent"
          reads="Reads ENS terms and each written notice"
          v={shared ? { ...a.agent, message: null } : a.agent}
          last={lastBorrow("agent")}
          onInspect={onInspect}
          accent
          showPending={showPending}
        />
        <ActorCard
          who="Fixed-rule bot"
          reads="Reads the same terms; skips the notices"
          v={shared ? { ...a.bot, message: null } : a.bot}
          last={lastBorrow("bot")}
          onInspect={onInspect}
          accent={false}
          showPending={showPending}
        />
      </div>
    </Section>
  );
}
