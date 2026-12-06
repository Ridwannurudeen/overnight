import type { ReactNode } from "react";
import { type Tone, describe, percent, shortHash } from "./labels";
import {
  ArrowTopRightOnSquareIcon,
  CheckCircleIcon,
  ClockIcon,
  ExclamationTriangleIcon,
  InformationCircleIcon,
  MinusCircleIcon,
  XCircleIcon,
} from "@heroicons/react/20/solid";
import type { VerdictView } from "~~/services/overnight/public";

export const card = "rounded-[14px] border border-ov-line bg-ov-s1 shadow-[var(--ov-elevation)]";
export const inset = "rounded-[10px] border border-ov-line-subtle bg-ov-s2";
export const microLabel = "text-[11px] font-semibold uppercase leading-4 tracking-[0.06em] text-ov-t3 lg:text-xs";
export const buttonPrimary =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-[10px] bg-ov-accent px-4 text-sm font-semibold text-white transition-colors duration-150 hover:bg-ov-accent-hover disabled:opacity-50";
export const buttonSecondary =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-[10px] border border-ov-line-strong bg-ov-s1 px-4 text-sm font-semibold text-ov-t1 transition-colors duration-150 hover:bg-ov-s3 disabled:opacity-50";
export const field =
  "w-full min-w-0 rounded-[10px] border border-ov-line-input bg-ov-s1 px-3 py-2.5 text-[15px] leading-6 text-ov-t1 placeholder:text-ov-t3 transition-colors duration-150 hover:border-ov-t3";

export const toneClass: Record<Tone, string> = {
  success: "border-ov-ok-line bg-ov-ok-soft text-ov-ok",
  info: "border-ov-info-line bg-ov-info-soft text-ov-info",
  warning: "border-ov-warn-line bg-ov-warn-soft text-ov-warn",
  danger: "border-ov-bad-line bg-ov-bad-soft text-ov-bad",
  neutral: "border-ov-line bg-ov-s2 text-ov-t2",
  accent: "border-ov-acc-line bg-ov-acc-soft text-ov-acc-t",
};
export const toneIcon = {
  success: CheckCircleIcon,
  info: InformationCircleIcon,
  warning: ExclamationTriangleIcon,
  danger: XCircleIcon,
  neutral: MinusCircleIcon,
  accent: CheckCircleIcon,
};

export function Pill({
  tone,
  children,
  icon = true,
  pending = false,
  className = "",
}: {
  tone: Tone;
  children: ReactNode;
  icon?: boolean;
  pending?: boolean;
  className?: string;
}) {
  const Icon = pending ? ClockIcon : toneIcon[tone];
  return (
    <span
      className={`inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium leading-5 ${toneClass[tone]} ${className}`}
    >
      {icon && <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />}
      <span className="min-w-0">{children}</span>
    </span>
  );
}

export function CodePill({ code, className }: { code: string; className?: string }) {
  const d = describe(code);
  return (
    <Pill tone={d.tone} className={className}>
      {d.short}
    </Pill>
  );
}

export function VerdictPill({ value, detail = true }: { value: VerdictView | undefined; detail?: boolean }) {
  if (!value) return <Pill tone="neutral">Unavailable</Pill>;
  const d = describe(value.reason);
  const need = value.collateral;
  return (
    <span className="flex min-w-0 flex-col items-start gap-1">
      {value.selected ? <Pill tone="success">Selected</Pill> : <Pill tone={d.tone}>{d.short}</Pill>}
      {detail && value.selected && <span className="text-xs leading-5 text-ov-t3">{d.short}</span>}
      {detail && need && (
        <span className="text-xs leading-5 text-ov-t3 tabular-nums">
          At the {percent(need.threshold)} threshold it needs {need.bills} T-bills, keeping {need.reserve} in reserve.
        </span>
      )}
    </span>
  );
}

export function SectionHeader({
  id,
  title,
  lede,
  aside,
}: {
  id: string;
  title: string;
  lede: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
      <div className="max-w-[68ch]">
        <h2
          id={id + "-title"}
          className="font-display text-[1.375rem] font-semibold leading-[1.27] tracking-[-0.025em] text-ov-t1 lg:text-[1.75rem] lg:leading-[1.21]"
        >
          {title}
        </h2>
        <p className="mt-2 text-[15px] leading-6 text-ov-t2">{lede}</p>
      </div>
      {aside && <div className="flex flex-wrap items-center gap-2 lg:justify-end">{aside}</div>}
    </div>
  );
}

export function Section({ id, children, className = "" }: { id: string; children: ReactNode; className?: string }) {
  return (
    <section id={id} aria-labelledby={id + "-title"} className={`py-12 lg:py-[4.5rem] ${className}`}>
      {children}
    </section>
  );
}

export function ExternalLink({
  href,
  children,
  className = "",
}: {
  href: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={`inline-flex items-center gap-1 text-ov-acc-t underline decoration-ov-acc-line underline-offset-4 transition-colors duration-150 hover:decoration-current ${className}`}
    >
      {children}
      <ArrowTopRightOnSquareIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}

export const hashscanTx = (hash: string) => "https://hashscan.io/testnet/transaction/" + encodeURIComponent(hash);
export const hashscanTopic = (topic: string) => "https://hashscan.io/testnet/topic/" + encodeURIComponent(topic);
export const mirrorMessage = (topic: string | null, sequence: number) =>
  "https://testnet.mirrornode.hedera.com/api/v1/topics/" + encodeURIComponent(topic ?? "") + "/messages/" + sequence;
export const mirrorTopic = (topic: string) =>
  "https://testnet.mirrornode.hedera.com/api/v1/topics/" + encodeURIComponent(topic) + "/messages?order=desc";
export const ensApp = (name: string) => "https://sepolia.app.ens.domains/" + encodeURIComponent(name);

export function TxChip({ hash, status }: { hash: string; status: string }) {
  const ok = status === "success";
  const bad = status === "reverted";
  const Icon = ok ? CheckCircleIcon : bad ? XCircleIcon : ClockIcon;
  const word = describe(status).short;
  return (
    <a
      href={hashscanTx(hash)}
      target="_blank"
      rel="noreferrer"
      title={hash + " · " + word}
      aria-label={"Transaction " + hash + ", " + word + ", on HashScan (opens in a new tab)"}
      className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-ov-line bg-ov-s2 sm:min-h-8 px-2 font-mono text-xs tracking-[-0.01em] text-ov-t2 transition-colors duration-150 hover:border-ov-line-strong hover:text-ov-t1"
    >
      <Icon
        aria-hidden="true"
        className={`h-3.5 w-3.5 shrink-0 ${ok ? "text-ov-ok" : bad ? "text-ov-bad" : "text-ov-warn"}`}
      />
      {shortHash(hash)}
    </a>
  );
}
