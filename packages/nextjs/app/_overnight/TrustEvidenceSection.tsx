import type { ReactNode } from "react";
import { jumpTo, recordedSplit } from "./HeroSection";
import { describe, mismatchSubject, short, units, verification } from "./labels";
import {
  ExternalLink,
  Pill,
  Section,
  SectionHeader,
  card,
  ensApp,
  hashscanTopic,
  microLabel,
  mirrorMessage,
  mirrorTopic,
} from "./ui";
import type { DashboardState } from "~~/services/overnight/public";

const inlineLink =
  "font-medium text-ov-acc-t underline decoration-ov-acc-line underline-offset-4 transition-colors duration-150 hover:decoration-current";

function Check({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-3.5 py-4 first:pt-0 last:pb-0">
      <span
        aria-hidden="true"
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-ov-line-strong font-mono text-xs text-ov-t2"
      >
        {n}
      </span>
      <div className="min-w-0">
        <h4 className="text-[15px] font-semibold leading-6 text-ov-t1">{title}</h4>
        <div className="mt-1 text-sm leading-[1.57] text-ov-t2">{children}</div>
      </div>
    </li>
  );
}

export function TrustEvidenceSection({
  state,
  onInspect,
}: {
  state: DashboardState;
  onInspect: (seq: number) => void;
}) {
  const s = state;
  const block = s.actors.agent.block ?? s.actors.bot.block;
  const names = [...s.lenders.map(l => l.name), ...s.rejected.map(r => r.name)];
  const verdicts = (s.actors.agent.decision ?? s.actors.bot.decision ?? s.floorRule)?.verdicts ?? [];
  const blocked = verdicts.find(v => verification.has(v.reason));
  const split = recordedSplit(s.records);
  const row = "grid gap-1.5 py-3.5 first:pt-0 last:pb-0 sm:grid-cols-[11rem_1fr] sm:gap-4";
  return (
    <Section id="verify">
      <SectionHeader
        id="verify"
        title="Verify it yourself"
        lede="The data on this page comes from public testnet sources. Open them directly, outside this site."
      />
      <div className="mt-8 grid gap-4 lg:grid-cols-2 lg:gap-5">
        <div className={`${card} p-5 lg:p-6`}>
          <div className="flex flex-wrap items-center gap-2">
            <Pill tone="warning">Testnet only</Pill>
            <h3 className="font-display text-lg font-semibold tracking-[-0.015em] text-ov-t1">
              A testnet demonstration
            </h3>
          </div>
          <p className="mt-3 text-sm leading-[1.57] text-ov-t2">
            Runs only on Hedera testnet and Ethereum Sepolia. The T-bill and cash tokens are test contracts with no real
            value, and nothing on this page is investment advice.
          </p>
          <dl className="mt-5 divide-y divide-ov-line-subtle border-t border-ov-line-subtle pt-4">
            <div className={row}>
              <dt className={microLabel}>HCS audit topic</dt>
              <dd className="flex flex-wrap gap-x-4 gap-y-1.5 text-sm">
                {s.topic ? (
                  <>
                    <ExternalLink href={hashscanTopic(s.topic)} className="font-mono">
                      {s.topic} on HashScan
                    </ExternalLink>
                    <ExternalLink href={mirrorTopic(s.topic)}>Mirror node JSON</ExternalLink>
                  </>
                ) : (
                  <span className="text-ov-t3">Topic unavailable</span>
                )}
              </dd>
            </div>
            <div className={row}>
              <dt className={microLabel}>ENSv2 names on Sepolia</dt>
              <dd className="text-sm">
                {names.length ? (
                  <ul className="flex flex-col gap-1.5">
                    {names.map(n => (
                      <li key={n} className="min-w-0">
                        <ExternalLink href={ensApp(n)} className="break-all font-mono text-[13px]">
                          {n}
                        </ExternalLink>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="text-ov-t3">No names discovered yet</span>
                )}
              </dd>
            </div>
            <div className={row}>
              <dt className={microLabel}>Hedera block read</dt>
              <dd className="font-mono text-sm text-ov-t1 tabular-nums">
                {block ? units(block, 0) : <span className="font-sans text-ov-t3">Unavailable</span>}
              </dd>
            </div>
          </dl>
        </div>
        <div className={`${card} p-5 lg:p-6`}>
          <h3 className="font-display text-lg font-semibold tracking-[-0.015em] text-ov-t1">Three checks to run now</h3>
          <ol className="mt-4 divide-y divide-ov-line-subtle">
            {blocked ? (
              <Check n={1} title={`See ${short(blocked.name)} blocked before pricing`}>
                {mismatchSubject[blocked.reason]
                  ? `ENS and the Hedera contract disagree on its ${mismatchSubject[blocked.reason]}, so every strategy refuses it.`
                  : `${describe(blocked.reason).short}, so every strategy refuses it.`}{" "}
                <a href="#lenders" onClick={e => jumpTo(e, "lenders")} className={inlineLink}>
                  Go to the lenders
                </a>
              </Check>
            ) : (
              <Check n={1} title="Compare each lender's terms">
                Each lender card shows its ENS terms, its written notice and every strategy&apos;s verdict.{" "}
                <a href="#lenders" onClick={e => jumpTo(e, "lenders")} className={inlineLink}>
                  Go to the lenders
                </a>
              </Check>
            )}
            <Check n={2} title="Try to instruct the model">
              Load the prompt injection test in the playground. The model&apos;s reading and the code&apos;s decision
              appear side by side, and nothing is signed.{" "}
              <a
                href="#playground"
                onClick={e => jumpTo(e, "playground", "scenario-instruction")}
                className={inlineLink}
              >
                Open the playground
              </a>
            </Check>
            {split ? (
              <Check n={3} title="Open the recorded borrows on Hedera">
                Each HCS message holds the inputs, every lender verdict and the transaction IDs.
                <span className="mt-2.5 flex flex-col gap-2">
                  {(
                    [
                      ["Treasury agent", split.agent],
                      ["Fixed-rule bot", split.bot],
                    ] as const
                  ).map(([who, r]) => (
                    <span key={who} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <button
                        type="button"
                        onClick={() => onInspect(r.sequence)}
                        className="inline-flex min-h-11 items-center rounded-md border border-ov-info-line bg-ov-info-soft px-2 font-mono text-xs font-medium text-ov-info transition-colors duration-150 hover:border-ov-info sm:min-h-9"
                      >
                        HCS #{r.sequence}
                      </button>
                      <span className="text-[13px] text-ov-t2">{who}</span>
                      {s.topic && (
                        <ExternalLink href={mirrorMessage(s.topic, r.sequence)} className="text-[13px]">
                          Mirror node
                        </ExternalLink>
                      )}
                    </span>
                  ))}
                </span>
              </Check>
            ) : (
              <Check n={3} title="Open any HCS record">
                Each record in the audit log links to its HCS message and its HashScan transactions.{" "}
                <a href="#log" onClick={e => jumpTo(e, "log", "log-title")} className={inlineLink}>
                  Go to the audit log
                </a>
              </Check>
            )}
          </ol>
        </div>
      </div>
    </Section>
  );
}
