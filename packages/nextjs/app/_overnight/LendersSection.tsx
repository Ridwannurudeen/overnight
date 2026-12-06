import { describe, knownCode, mismatchSubject, money, percent, verification } from "./labels";
import { ExternalLink, Pill, Section, SectionHeader, VerdictPill, card, ensApp, microLabel } from "./ui";
import { ShieldExclamationIcon } from "@heroicons/react/24/outline";
import type { DashboardState, VerdictView } from "~~/services/overnight/public";

type Lender = DashboardState["lenders"][number];

function Terms({ o }: { o: Lender }) {
  if (o.rate === null) return <p className="mt-3 text-sm text-ov-t3">Terms unavailable</p>;
  const callable = BigInt(o.floor!) < BigInt(o.threshold!);
  const chip = "rounded-md border px-2 py-1 text-xs leading-4 tabular-nums";
  return (
    <ul className="mt-4 flex flex-wrap gap-1.5" aria-label="Terms published in ENS">
      <li className={`${chip} border-ov-line-subtle bg-ov-s2 text-ov-t2`}>{o.term}-day max term</li>
      <li className={`${chip} border-ov-line-subtle bg-ov-s2 text-ov-t2`}>{percent(o.haircut!)} haircut</li>
      <li className={`${chip} border-ov-line-subtle bg-ov-s2 text-ov-t2`}>
        {percent(o.threshold!)} liquidation threshold
      </li>
      <li
        className={`${chip} ${callable ? "border-ov-warn-line bg-ov-warn-soft text-ov-warn" : "border-ov-line-subtle bg-ov-s2 text-ov-t2"}`}
      >
        {percent(o.floor!)} call floor{callable ? ", callable" : ", cannot be called lower"}
      </li>
      <li className={`${chip} border-ov-line-subtle bg-ov-s2 text-ov-t2`}>{money(o.limit!)} cash limit</li>
    </ul>
  );
}

function Notice({ o }: { o: Lender }) {
  const assessed = o.assessment === null;
  const unread = o.assessment?.includes("not been assessed");
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className={microLabel}>Written notice in ENS</p>
        {o.notice !== null &&
          (assessed ? (
            <Pill tone="accent">Read by the model</Pill>
          ) : (
            <Pill tone="warning" pending={unread}>
              {unread ? "Not assessed yet" : "No usable reading"}
            </Pill>
          ))}
      </div>
      {o.notice === null ? (
        <p className="mt-2 text-sm text-ov-t3">Notice unavailable</p>
      ) : (
        <blockquote className="mt-2 rounded-[10px] border border-ov-line-subtle bg-ov-s2 px-4 py-3 text-sm leading-[1.6] text-ov-t1 [overflow-wrap:anywhere]">
          {o.notice}
        </blockquote>
      )}
      {o.assessment && <p className="mt-2 text-[13px] leading-5 text-ov-t3">{o.assessment}</p>}
    </div>
  );
}

const strategies = [
  ["Treasury agent", "Reads terms and notices"],
  ["Fixed-rule bot", "Reads terms, skips notices"],
  ["Never-callable rule", "Comparison only, never executed: plans as if each lender calls down to its floor"],
] as const;

export function LendersSection({ state }: { state: DashboardState }) {
  const s = state;
  const count = s.lenders.length + s.rejected.length;
  return (
    <Section id="lenders">
      <SectionHeader
        id="lenders"
        title="Lenders found through ENS"
        lede="Each lender publishes its terms and a written notice as ENSv2 records on Sepolia. Code checks those terms against the Hedera contract; the three strategies then judge each lender."
      />
      {count === 0 ? (
        <p className={`${card} mt-8 p-6 text-sm text-ov-t2`}>
          No lender records were found in the ENSv2 directory yet. They appear here as soon as the directory resolves.
        </p>
      ) : (
        <div className="mt-8 space-y-4">
          {s.lenders.map(o => {
            const views: (VerdictView | undefined)[] = [
              s.actors.agent.decision?.verdicts.find(v => v.name === o.name),
              s.actors.bot.decision?.verdicts.find(v => v.name === o.name),
              s.floorRule?.verdicts.find(v => v.name === o.name),
            ];
            const known = views.filter((v): v is VerdictView => !!v);
            const block = known.length > 0 && known.every(v => verification.has(v.reason)) ? known[0].reason : null;
            const subject = block ? mismatchSubject[block] : undefined;
            return (
              <article
                key={o.name}
                aria-label={o.name}
                className={`${card} overflow-hidden ${block ? "border-ov-bad-line" : ""}`}
              >
                {block && (
                  <p className="flex items-start gap-2.5 border-b border-ov-bad-line bg-ov-bad-soft px-5 py-3 text-sm leading-5 text-ov-bad">
                    <ShieldExclamationIcon aria-hidden="true" className="mt-px h-5 w-5 shrink-0" />
                    <span>
                      <strong className="font-semibold">Blocked before pricing.</strong>{" "}
                      {subject
                        ? `ENS and the Hedera contract disagree on the ${subject}, so all three strategies refuse this lender`
                        : `${describe(block).short}: all three strategies refuse this lender`}
                      {o.rate !== null && <>, and its {percent(o.rate)} rate is never considered</>}.
                    </span>
                  </p>
                )}
                <div className="grid gap-6 p-5 lg:grid-cols-12 lg:gap-8 lg:p-6">
                  <div className="min-w-0 lg:col-span-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <ExternalLink href={ensApp(o.name)} className="font-mono text-[13px] font-medium">
                        {o.name}
                      </ExternalLink>
                      {block ? (
                        <Pill tone="danger">{describe(block).short}</Pill>
                      ) : known.length > 0 && o.rate !== null ? (
                        <Pill tone="success">Terms match chain</Pill>
                      ) : null}
                    </div>
                    {o.rate !== null && (
                      <p className="mt-4 flex items-baseline gap-2">
                        <span
                          className={`font-display text-[1.625rem] font-bold leading-[1.15] tracking-[-0.03em] tabular-nums lg:text-[1.875rem] ${
                            block ? "text-ov-t3 line-through decoration-ov-bad decoration-2" : "text-ov-t1"
                          }`}
                        >
                          {percent(o.rate)}
                        </span>
                        <span className="text-sm text-ov-t3">annual rate{block ? ", ignored" : ""}</span>
                      </p>
                    )}
                    <Terms o={o} />
                  </div>
                  <div className="min-w-0 lg:col-span-5">
                    <Notice o={o} />
                  </div>
                  <div className="min-w-0 lg:col-span-3">
                    <p className={microLabel}>Current verdicts</p>
                    <dl className="mt-2 divide-y divide-ov-line-subtle">
                      {strategies.map(([name, help], i) => (
                        <div
                          key={name}
                          className="flex flex-col gap-1.5 py-2.5 first:pt-1 sm:flex-row sm:items-start sm:justify-between lg:flex-col"
                        >
                          <dt className="min-w-0">
                            <span className="block text-sm font-medium text-ov-t1">{name}</span>
                            <span className="block text-xs leading-[1.45] text-ov-t3">{help}</span>
                          </dt>
                          <dd className="shrink-0">
                            <VerdictPill value={views[i]} />
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                </div>
              </article>
            );
          })}
          {s.rejected.map((r, i) => (
            <article key={r.name + i} aria-label={r.name} className={`${card} border-ov-bad-line overflow-hidden`}>
              <p className="flex items-start gap-2.5 bg-ov-bad-soft px-5 py-4 text-sm leading-5 text-ov-bad">
                <ShieldExclamationIcon aria-hidden="true" className="mt-px h-5 w-5 shrink-0" />
                <span>
                  <span className="font-mono font-medium">{r.name}</span> was rejected by all three strategies at
                  discovery: {knownCode(r.reason) ? describe(r.reason).short : r.reason}.
                </span>
              </p>
            </article>
          ))}
        </div>
      )}
    </Section>
  );
}
