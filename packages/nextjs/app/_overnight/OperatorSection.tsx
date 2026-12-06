"use client";

import { useState } from "react";
import { errorText, post } from "./api";
import { actionText, describe, label } from "./labels";
import { ExternalLink, TxChip, buttonPrimary, buttonSecondary, card, field } from "./ui";
import { LockClosedIcon, LockOpenIcon } from "@heroicons/react/20/solid";
import type { DashboardState } from "~~/services/overnight/public";

type CommandResult = {
  status?: string;
  action?: string;
  reason?: string;
  requestId?: string | null;
  transactionIds?: string[];
  failedTransactionIds?: string[];
  transactionId?: string | null;
};

const panel = "flex min-w-0 flex-col gap-3 rounded-[12px] border border-ov-line-subtle bg-ov-s2 p-4";
const panelTitle = "font-display text-[15px] font-semibold text-ov-t1";
const fieldLabel = "text-[13px] font-medium text-ov-t2";

export function OperatorSection({ state, refresh }: { state: DashboardState; refresh: () => Promise<void> }) {
  const s = state;
  const [token, setToken] = useState(""),
    [draft, setDraft] = useState(""),
    [open, setOpen] = useState(false),
    [choice, setChoice] = useState(""),
    [notice, setNotice] = useState(""),
    [requestId, setRequestId] = useState(""),
    [busy, setBusy] = useState(""),
    [error, setError] = useState(""),
    [result, setResult] = useState<{ route: string; data: CommandResult } | null>(null);
  const names = s.lenders.map(l => l.name),
    lender = names.includes(choice) ? choice : (names[0] ?? "");
  const pending = s.actors.agent.requestId ?? s.actors.bot.requestId;
  const target = requestId || pending || "";
  async function run(route: string, body: object) {
    if (!token || busy) return;
    setError("");
    setResult(null);
    setBusy(route);
    try {
      const data = await post<CommandResult>(route, body, token);
      setResult({ route, data });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
      await refresh();
    }
  }
  function lock() {
    setToken("");
    setDraft("");
    setOpen(false);
    setError("");
    setResult(null);
    setNotice("");
    setRequestId("");
  }
  return (
    <section id="operator" aria-labelledby="operator-title" className="pb-16 pt-4 lg:pb-24">
      <div className={`${card} overflow-hidden`}>
        <div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] border border-ov-line bg-ov-s2 text-ov-t3">
              {token ? (
                <LockOpenIcon aria-hidden="true" className="h-4 w-4" />
              ) : (
                <LockClosedIcon aria-hidden="true" className="h-4 w-4" />
              )}
            </span>
            <div className="min-w-0">
              <h2 id="operator-title" className="font-display text-base font-semibold text-ov-t1">
                Operator controls
              </h2>
              <p className="text-[13px] leading-5 text-ov-t3">
                For the team running the demo. Every action needs the server&apos;s operator token.
              </p>
            </div>
          </div>
          {token ? (
            <button type="button" className={buttonSecondary} onClick={lock} disabled={!!busy}>
              Lock controls
            </button>
          ) : (
            <button
              type="button"
              className={buttonSecondary}
              aria-expanded={open}
              aria-controls="operator-token-form"
              onClick={() => setOpen(!open)}
            >
              {open ? "Close" : "Enter token"}
            </button>
          )}
        </div>
        {open && !token && (
          <form
            id="operator-token-form"
            className="flex flex-col gap-3 border-t border-ov-line-subtle px-5 py-4 sm:flex-row sm:items-end"
            onSubmit={e => {
              e.preventDefault();
              if (draft) {
                setToken(draft);
                setDraft("");
              }
            }}
          >
            <div className="flex min-w-0 flex-1 flex-col gap-1.5 sm:max-w-sm">
              <label htmlFor="operator-token" className={fieldLabel}>
                Operator token
              </label>
              <input
                id="operator-token"
                type="password"
                autoComplete="off"
                value={draft}
                onChange={e => setDraft(e.target.value)}
                className={field}
              />
            </div>
            <button className={buttonPrimary} disabled={!draft}>
              Show controls
            </button>
          </form>
        )}
        {token && (
          <fieldset
            disabled={!!busy}
            className="grid min-w-0 gap-3 border-t border-ov-line-subtle p-4 sm:p-5 lg:grid-cols-3"
          >
            <legend className="sr-only">Operator actions</legend>
            <div className={panel}>
              <h3 className={panelTitle}>Run one decision</h3>
              <p className="text-[13px] leading-5 text-ov-t3">Runs one live decision for the chosen strategy.</p>
              <div className="mt-auto flex flex-wrap gap-2">
                <button type="button" className={buttonSecondary} onClick={() => void run("tick", { actor: "agent" })}>
                  Run agent
                </button>
                <button type="button" className={buttonSecondary} onClick={() => void run("tick", { actor: "bot" })}>
                  Run bot
                </button>
              </div>
            </div>
            <form
              onSubmit={e => {
                e.preventDefault();
                void run("announce", { lender, notice });
              }}
              className={panel}
            >
              <h3 className={panelTitle}>Publish a lender notice</h3>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="operator-lender" className={fieldLabel}>
                  Lender
                </label>
                <select
                  id="operator-lender"
                  value={lender}
                  onChange={e => setChoice(e.target.value)}
                  disabled={!names.length}
                  className={field}
                >
                  <option value="">Select a lender</option>
                  {names.map(n => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="public-notice" className={fieldLabel}>
                  Notice for ENS
                </label>
                <textarea
                  id="public-notice"
                  rows={3}
                  value={notice}
                  onChange={e => setNotice(e.target.value)}
                  maxLength={2000}
                  className={field}
                />
              </div>
              <div className="mt-auto flex flex-wrap items-center justify-between gap-2">
                <button
                  className={buttonSecondary}
                  disabled={!lender || !notice.trim() || new TextEncoder().encode(notice).length > 2000}
                >
                  Publish to ENS
                </button>
                <span className="font-mono text-xs text-ov-t3 tabular-nums">
                  {new TextEncoder().encode(notice).length} / 2,000 bytes
                </span>
              </div>
            </form>
            <form
              onSubmit={e => {
                e.preventDefault();
                void run("approve", { requestId: target });
              }}
              className={panel}
            >
              <h3 className={panelTitle}>Guardian approval</h3>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="request-id" className={fieldLabel}>
                  Loan request ID
                </label>
                <input
                  id="request-id"
                  inputMode="numeric"
                  value={target}
                  onChange={e => setRequestId(e.target.value)}
                  placeholder="Request number"
                  className={field}
                />
              </div>
              <button className={`${buttonSecondary} mt-auto`} disabled={!/^[1-9]\d{0,77}$/.test(target)}>
                Approve and fill request
              </button>
            </form>
          </fieldset>
        )}
        {busy && (
          <p role="status" className="border-t border-ov-line-subtle px-5 py-3 text-sm text-ov-t2">
            Waiting for confirmation…
          </p>
        )}
        {error && (
          <p role="alert" className="border-t border-ov-bad-line bg-ov-bad-soft px-5 py-3 text-sm text-ov-bad">
            {error}
          </p>
        )}
        {result && (
          <div role="status" className="space-y-1.5 border-t border-ov-line-subtle px-5 py-4 text-sm text-ov-t2">
            <p className="font-semibold text-ov-t1">
              {result.route === "announce"
                ? result.data.transactionId
                  ? "Notice published"
                  : "Notice already matches"
                : result.route === "approve"
                  ? "Request processed"
                  : label(result.data.status ?? "Completed")}
            </p>
            {result.data.action && (
              <p>
                {actionText(result.data.action)} · {describe(result.data.reason ?? "").short}
              </p>
            )}
            {result.data.requestId && <p>Request #{result.data.requestId}</p>}
            {(result.data.transactionId ||
              !!result.data.transactionIds?.length ||
              !!result.data.failedTransactionIds?.length) && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                {result.data.transactionId && (
                  <ExternalLink
                    href={"https://sepolia.etherscan.io/tx/" + encodeURIComponent(result.data.transactionId)}
                    className="mr-2"
                  >
                    Sepolia transaction
                  </ExternalLink>
                )}
                {result.data.transactionIds?.map(id => (
                  <TxChip key={id} hash={id} status="success" />
                ))}
                {result.data.failedTransactionIds?.map(id => (
                  <TxChip key={id} hash={id} status="reverted" />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
