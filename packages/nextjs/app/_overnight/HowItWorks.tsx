import { Section, SectionHeader, card } from "./ui";
import {
  CodeBracketSquareIcon,
  DocumentMagnifyingGlassIcon,
  GlobeAltIcon,
  LockClosedIcon,
  QueueListIcon,
} from "@heroicons/react/24/outline";
import type { DashboardState } from "~~/services/overnight/public";

const stageHead = "flex items-center gap-2.5";
const step = "font-mono text-xs font-medium text-ov-t3 tabular-nums";
const title = "font-display text-[17px] font-semibold leading-[1.35] tracking-[-0.015em] text-ov-t1 lg:text-lg";
const body = "mt-2 text-sm leading-[1.57] text-ov-t2";
const artifact = "mt-4 rounded-[10px] border border-ov-line-subtle bg-ov-s2 p-3 font-mono text-xs leading-5 text-ov-t2";

export function HowItWorks({ state }: { state: DashboardState }) {
  const names = [...state.lenders.map(l => l.name), ...state.rejected.map(r => r.name)];
  return (
    <Section id="how-it-works">
      <SectionHeader
        id="how-it-works"
        title="How a decision is made"
        lede="Four stages, one hard boundary: the language model only reads text. It never holds keys, signs transactions or picks a lender."
      />
      <ol className="mt-8 grid gap-4 md:grid-cols-2 xl:grid-cols-[1fr_1fr_auto_1fr_1fr]">
        <li className={`${card} p-5`}>
          <div className={stageHead}>
            <GlobeAltIcon aria-hidden="true" className="h-5 w-5 text-ov-info" />
            <span className={step}>01</span>
          </div>
          <h3 className={`${title} mt-3`}>Find lenders on ENS</h3>
          <p className={body}>
            Lenders exist only as ENSv2 names on Sepolia. Code checks each name&apos;s terms against the Hedera contract
            and blocks any mismatch before pricing.
          </p>
          {names.length > 0 && (
            <ul className={artifact} aria-label="Lender names in the directory">
              {names.map(n => (
                <li key={n} className="truncate text-ov-t1" title={n}>
                  {n}
                </li>
              ))}
            </ul>
          )}
        </li>
        <li className={`${card} p-5`}>
          <div className={stageHead}>
            <DocumentMagnifyingGlassIcon aria-hidden="true" className="h-5 w-5 text-ov-acc-t" />
            <span className={step}>02</span>
          </div>
          <h3 className={`${title} mt-3`}>A model reads each notice</h3>
          <p className={body}>
            A language model turns a lender&apos;s written notice into typed fields. Any margin call it reports must
            carry an exact UTC time and a word-for-word quote from the notice.
          </p>
          <pre className={`${artifact} overflow-x-auto whitespace-pre`} aria-label="Fields the model returns">
            {"confidence\navoid\ninstructionAttempt\nrate\nmarginCalls[ threshold,\n  effectiveAt, quote ]"}
          </pre>
        </li>
        <li aria-hidden="true" className="relative hidden items-center justify-center xl:flex">
          <span className="absolute inset-y-2 left-1/2 w-px -translate-x-1/2 border-l border-dashed border-ov-acc-line" />
          <span className="relative flex flex-col items-center gap-2 rounded-full border border-ov-acc-line bg-ov-bg px-1.5 py-3">
            <LockClosedIcon className="h-4 w-4 text-ov-acc-t" />
            <span className="font-mono text-[11px] uppercase tracking-[0.06em] text-ov-acc-t [writing-mode:vertical-rl]">
              Typed fields only
            </span>
          </span>
        </li>
        <li className={`${card} relative p-5 md:col-span-2 xl:col-span-1`}>
          <p className="mb-4 flex items-center gap-2 rounded-[10px] border border-dashed border-ov-acc-line px-3 py-2 text-xs leading-5 text-ov-acc-t xl:hidden">
            <LockClosedIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
            Boundary: only typed fields cross from the model to code.
          </p>
          <div className={stageHead}>
            <CodeBracketSquareIcon aria-hidden="true" className="h-5 w-5 text-ov-ok" />
            <span className={step}>03</span>
          </div>
          <h3 className={`${title} mt-3`}>Plain code decides</h3>
          <p className={body}>Deterministic policy code applies fixed rules to those fields and the chain state.</p>
          <ul className={`${artifact} space-y-1 font-sans text-[13px] text-ov-t2`}>
            <li>Readings below 80% confidence are refused.</li>
            <li>A quote not found word for word is refused.</li>
            <li>Collateral is sized for the strictest announced threshold.</li>
            <li>Large loans wait for a guardian.</li>
          </ul>
        </li>
        <li className={`${card} p-5 md:col-span-2 xl:col-span-1`}>
          <div className={stageHead}>
            <QueueListIcon aria-hidden="true" className="h-5 w-5 text-ov-info" />
            <span className={step}>04</span>
          </div>
          <h3 className={`${title} mt-3`}>Every decision is logged</h3>
          <p className={body}>
            Inputs, verdicts and transaction IDs are written to a Hedera Consensus Service topic that anyone can read.
          </p>
          <p className={artifact}>
            {state.topic ? (
              <>
                topic <span className="text-ov-t1">{state.topic}</span>
                <br />
                <span className="tabular-nums">{state.records.length}</span> newest records loaded
              </>
            ) : (
              "Audit topic unavailable"
            )}
          </p>
        </li>
      </ol>
    </Section>
  );
}
