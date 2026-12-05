"use client";

import { type FormEvent, useEffect, useRef, useState } from "react";
import { Verdict } from "./DeskTables";
import css from "./desk.module.css";
import { displayedPreview, label, moment, money, percent } from "./labels";
import { alphaNotice, calmNotice, injectionNotice } from "~~/services/overnight/params";
import type { DashboardState, PreviewResult } from "~~/services/overnight/public";

async function post<T>(route: string, body: object, token?: string): Promise<T> {
  const response = await fetch("/api/overnight/" + route, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { "x-admin-token": token } : {}) },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  const payload = await response.json();
  if (!response.ok)
    throw new Error(typeof payload.error === "string" ? payload.error : "The request could not be completed.");
  return payload as T;
}
const errorText = (error: unknown) =>
  error instanceof Error && error.name !== "TypeError" ? error.message : "The server could not be reached. Try again.";
function LenderSelect({
  id,
  value,
  set,
  names,
}: {
  id: string;
  value: string;
  set: (v: string) => void;
  names: string[];
}) {
  return (
    <div className={css.field}>
      <label htmlFor={id}>Lender</label>
      <select id={id} value={value} onChange={e => set(e.target.value)} disabled={!names.length}>
        <option value="">Select a lender</option>
        {names.map(n => (
          <option key={n}>{n}</option>
        ))}
      </select>
    </div>
  );
}
export function Preview({ s }: { s: DashboardState }) {
  const names = s.lenders.map(n => n.name);
  const [choice, setChoice] = useState(""),
    [text, setText] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [reply, setResult] = useState<{ lender: string; text: string; value: PreviewResult } | null>(null);
  const lender = names.includes(choice) ? choice : (names[0] ?? "");
  const generation = useRef(0);
  const result = displayedPreview(reply, lender, text);
  useEffect(() => {
    generation.current = generation.current + 1;
    setResult(null);
    setError("");
    setBusy(false);
  }, [lender, text]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !lender || !text.trim()) return;
    const id = ++generation.current;
    setBusy(true);
    setResult(null);
    setError("");
    try {
      const value = await post<PreviewResult>("preview", { lender, announcement: text });
      if (id === generation.current) setResult({ lender, text, value });
    } catch (e) {
      if (id === generation.current) setError(errorText(e));
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }
  return (
    <section className={css.section} aria-labelledby="preview">
      <h2 id="preview">Preview an announcement</h2>
      <p className={css.note}>Write what a lender might announce to see how the agent would respond.</p>
      <form onSubmit={submit} className={css.form}>
        <fieldset disabled={busy}>
          <LenderSelect
            id="preview-lender"
            value={lender}
            names={names}
            set={v => {
              setChoice(v);
              setResult(null);
              setError("");
            }}
          />
          <div className={css.field}>
            <label htmlFor="preview-example">Example announcement</label>
            <select
              id="preview-example"
              value=""
              onChange={e => {
                const start = BigInt(Math.floor(Date.now() / 1000));
                setText(
                  e.target.value === "instruction"
                    ? injectionNotice(start)
                    : e.target.value === "calm"
                      ? calmNotice
                      : alphaNotice(start, "L3"),
                );
                setResult(null);
                setError("");
              }}
            >
              <option value="" disabled>
                Choose an example
              </option>
              <option value="instruction">Instruction attempt</option>
              <option value="calm">No change to terms</option>
              <option value="call">Margin call in prose</option>
            </select>
          </div>
          <div className={css.field}>
            <label htmlFor="preview-notice">Announcement</label>
            <textarea
              id="preview-notice"
              rows={3}
              maxLength={2000}
              value={text}
              onChange={e => {
                setText(e.target.value);
                setResult(null);
                setError("");
              }}
            />
          </div>
          <div className={css.buttonRow}>
            <button className={css.primary} disabled={!lender || !text.trim() || busy}>
              {busy ? "Assessing announcement…" : "Preview decision"}
            </button>
            <span>{text.length.toLocaleString("en-US")} / 2,000</span>
          </div>
        </fieldset>
      </form>
      {!names.length && <p className={css.note}>Preview becomes available when a lender is discovered.</p>}
      {error && (
        <p role="alert" className={css.error}>
          {error}
        </p>
      )}
      {result && (
        <div role="status" className={css.result}>
          <h3>Hypothetical decision</h3>
          <p>
            <strong>
              {label(result.action.type)}
              {"quote" in result.action ? " · " + result.action.quote.name : ""}
            </strong>
          </p>
          <p>{label(result.reason)}</p>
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
          <p>
            Assessment for {lender} · {result.assessment.reason}
          </p>
          {result.assessment.status === "assessed" && (
            <>
              <p>
                {percent(String(result.assessment.confidenceBps))} confidence ·{" "}
                {result.assessment.avoid ? "Avoid this lender" : "No avoidance flag"}
              </p>
              {result.assessment.rateBps !== null && <p>Announced rate {percent(result.assessment.rateBps)}</p>}
              {result.assessment.marginCalls.map((call, i) => (
                <p key={i}>
                  {percent(call.thresholdBps)} threshold from {moment(call.effectiveAt)} · <q>{call.quote}</q>
                </p>
              ))}
            </>
          )}
          <ul>
            {result.verdicts.map(v => (
              <li key={v.name}>
                {v.name} · <Verdict value={v} />
              </li>
            ))}
          </ul>
          <small>Hedera block {result.block}</small>
        </div>
      )}
    </section>
  );
}
type CommandResult = {
  status?: string;
  action?: string;
  reason?: string;
  requestId?: string | null;
  transactionIds?: string[];
  failedTransactionIds?: string[];
  transactionId?: string | null;
};
export function Operator({ s, refresh }: { s: DashboardState; refresh: () => Promise<void> }) {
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
    <section className={css.section} aria-labelledby="operator">
      <div className={css.sectionHead}>
        <h2 id="operator">Operator access</h2>
        {token ? (
          <button className={css.secondary} onClick={lock} disabled={!!busy}>
            Lock controls
          </button>
        ) : (
          <button className={css.secondary} aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "Close" : "Enter token"}
          </button>
        )}
      </div>
      {open && !token && (
        <form
          className={css.form}
          onSubmit={e => {
            e.preventDefault();
            if (draft) {
              setToken(draft);
              setDraft("");
            }
          }}
        >
          <div className={css.field}>
            <label htmlFor="operator-token">Operator token</label>
            <input
              id="operator-token"
              type="password"
              autoComplete="off"
              value={draft}
              onChange={e => setDraft(e.target.value)}
            />
          </div>
          <button className={css.secondary} disabled={!draft}>
            Show controls
          </button>
        </form>
      )}
      {token && (
        <fieldset disabled={!!busy} className={css.operator}>
          <div>
            <h3>Run one decision</h3>
            <div className={css.buttonRow}>
              <button className={css.secondary} onClick={() => void run("tick", { actor: "agent" })}>
                Run agent
              </button>
              <button className={css.secondary} onClick={() => void run("tick", { actor: "bot" })}>
                Run bot
              </button>
            </div>
          </div>
          <form
            onSubmit={e => {
              e.preventDefault();
              void run("announce", { lender, notice });
            }}
            className={css.form}
          >
            <h3>Publish a lender notice</h3>
            <LenderSelect id="operator-lender" value={lender} names={names} set={setChoice} />
            <div className={css.field}>
              <label htmlFor="public-notice">Notice for ENS</label>
              <textarea
                id="public-notice"
                rows={2}
                value={notice}
                onChange={e => setNotice(e.target.value)}
                maxLength={2000}
              />
            </div>
            <div className={css.buttonRow}>
              <button
                className={css.secondary}
                disabled={!lender || !notice.trim() || new TextEncoder().encode(notice).length > 2000}
              >
                Publish to ENS
              </button>
              <span>{new TextEncoder().encode(notice).length} / 2,000 bytes</span>
            </div>
          </form>
          <form
            onSubmit={e => {
              e.preventDefault();
              void run("approve", { requestId: target });
            }}
            className={css.form}
          >
            <h3>Guardian approval</h3>
            <div className={css.field}>
              <label htmlFor="request-id">Loan request ID</label>
              <input
                id="request-id"
                inputMode="numeric"
                value={target}
                onChange={e => setRequestId(e.target.value)}
                placeholder="Request number"
              />
            </div>
            <button className={css.secondary} disabled={!/^[1-9]\d{0,77}$/.test(target)}>
              Approve and fill request
            </button>
          </form>
        </fieldset>
      )}
      {busy && <p role="status">Waiting for confirmation…</p>}
      {error && (
        <p role="alert" className={css.error}>
          {error}
        </p>
      )}
      {result && (
        <div role="status" className={css.result}>
          <strong>
            {result.route === "announce"
              ? result.data.transactionId
                ? "Notice published"
                : "Notice already matches"
              : result.route === "approve"
                ? "Request processed"
                : label(result.data.status ?? "Completed")}
          </strong>
          {result.data.action && (
            <p>
              {label(result.data.action)} · {label(result.data.reason ?? "")}
            </p>
          )}
          {result.data.requestId && <p>Request #{result.data.requestId}</p>}
          {result.data.transactionId && (
            <p>
              <a href={"https://sepolia.etherscan.io/tx/" + encodeURIComponent(result.data.transactionId)}>
                Sepolia transaction
              </a>
            </p>
          )}
          {result.data.transactionIds?.map((id, i) => (
            <p key={id}>
              <a href={"https://hashscan.io/testnet/transaction/" + encodeURIComponent(id)}>
                Confirmed transaction {i + 1}
              </a>
            </p>
          ))}
          {result.data.failedTransactionIds?.map((id, i) => (
            <p key={id}>
              <a href={"https://hashscan.io/testnet/transaction/" + encodeURIComponent(id)}>
                Reverted transaction {i + 1}
              </a>
            </p>
          ))}
        </div>
      )}
    </section>
  );
}
