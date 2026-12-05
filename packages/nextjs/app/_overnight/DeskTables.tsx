import css from "./desk.module.css";
import { label, moment, money, pendingRequest, percent, units } from "./labels";
import type { DashboardState, VerdictView } from "~~/services/overnight/public";

export function Verdict({ value }: { value: VerdictView | undefined }) {
  if (!value) return <span className={css.muted}>Unavailable</span>;
  const need = value.collateral;
  return (
    <>
      <strong>{value.selected ? "Selected" : label(value.reason)}</strong>
      {value.selected && <small>{label(value.reason)}</small>}
      {need && (
        <small>
          {percent(need.threshold)} threshold requires {need.bills} bills. Reserve {need.reserve}.
        </small>
      )}
    </>
  );
}
export function Lenders({ s }: { s: DashboardState }) {
  const count = s.lenders.length + s.rejected.length;
  return (
    <section className={css.section} aria-labelledby="lenders">
      <h2 id="lenders">Lenders</h2>
      {count === 0 ? (
        <p className={css.empty}>No lender records are available to compare.</p>
      ) : (
        <table className={css.lenders}>
          <caption className="sr-only">Lender terms, notices and borrower decisions</caption>
          <thead>
            <tr>
              {["Lender", "Rate and terms", "Announcement", "Agent", "Bot", "Never-callable rule"].map(h => (
                <th key={h} scope="col">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {s.lenders.map(o => (
              <tr key={o.name}>
                <th scope="row">{o.name}</th>
                <td data-label="Rate and terms">
                  {o.rate === null ? (
                    <span>Terms unavailable</span>
                  ) : (
                    <>
                      <strong>{percent(o.rate)} annual</strong>
                      <small>
                        {o.term} days maximum · {percent(o.haircut!)} haircut · {percent(o.threshold!)} liquidation
                        threshold · {percent(o.floor!)} call floor
                      </small>
                      <small>Limit {money(o.limit!)} cash</small>
                    </>
                  )}
                </td>
                <td data-label="Announcement">
                  {o.notice ?? "Notice unavailable"}
                  {o.assessment && <small>{o.assessment}</small>}
                </td>
                {(["agent", "bot"] as const).map(a => (
                  <td key={a} data-label={a === "agent" ? "Agent" : "Bot"}>
                    <Verdict value={s.actors[a].decision?.verdicts.find(v => v.name === o.name)} />
                  </td>
                ))}
                <td data-label="Never-callable rule">
                  <Verdict value={s.floorRule?.verdicts.find(v => v.name === o.name)} />
                </td>
              </tr>
            ))}
            {s.rejected.map((r, i) => (
              <tr key={r.name + i}>
                <th scope="row">{r.name}</th>
                <td colSpan={5} data-label="Verification">
                  Rejected by all three · {label(r.reason)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
export function Positions({ s }: { s: DashboardState }) {
  const a = s.actors;
  const rows: [string, (v: typeof a.agent) => string][] = [
    ["Cash", v => (v.cash === null ? "Unavailable" : money(v.cash))],
    ["Free bills", v => v.freeBills ?? "Unavailable"],
    ["Held bills", v => v.pledged ?? "Unavailable"],
    ["Loan", v => (v.loanId ? "#" + v.loanId : v.cash === null ? "Unavailable" : "None")],
    ["Status", v => v.status],
    [
      "Decision",
      v => {
        if (!v.decision) return "Unavailable";
        const a = v.decision.action;
        return "quote" in a ? [label(a.type), a.quote.name].join(" / ") : label(a.type);
      },
    ],
    ["Reason", v => (v.decision ? label(v.decision.reason) : "Unavailable")],
  ];
  return (
    <section className={css.section} aria-labelledby="positions">
      <h2 id="positions">Positions</h2>
      <table className={css.positions}>
        <caption className="sr-only">Agent and fixed-rule bot positions</caption>
        <thead>
          <tr>
            <td />
            <th scope="col">Agent</th>
            <th scope="col">Fixed-rule bot</th>
          </tr>
        </thead>
        <tbody>
          {(a.agent.cash === null && a.bot.cash === null ? rows.filter(r => r[0] === "Status") : rows).map(
            ([name, val]) => (
              <tr key={name}>
                <th scope="row">{name}</th>
                <td>{val(a.agent)}</td>
                <td>{val(a.bot)}</td>
              </tr>
            ),
          )}
          {(a.agent.requestId || a.bot.requestId) && (
            <tr>
              <th scope="row">Pending request</th>
              <td>{pendingRequest(a.agent)}</td>
              <td>{pendingRequest(a.bot)}</td>
            </tr>
          )}
          {(a.agent.block || a.bot.block) && (
            <tr>
              <th scope="row">Observed block</th>
              <td>{a.agent.block ?? "Unavailable"}</td>
              <td>{a.bot.block ?? "Unavailable"}</td>
            </tr>
          )}
        </tbody>
      </table>
      {a.agent.message && a.agent.message === a.bot.message ? (
        <p className={css.note}>{a.agent.message}</p>
      ) : (
        Object.entries(a).map(
          ([actor, v]) =>
            v.message && (
              <p className={css.note} key={actor}>
                {actor === "agent" ? "Agent" : "Bot"} · {v.message}
              </p>
            ),
        )
      )}
    </section>
  );
}
export function History({ s }: { s: DashboardState }) {
  return (
    <section className={css.section} aria-labelledby="history">
      <div className={css.sectionHead}>
        <h2 id="history">Decision log</h2>
        {s.topic && (
          <a href={"https://hashscan.io/testnet/topic/" + encodeURIComponent(s.topic)}>HCS topic {s.topic}</a>
        )}
      </div>
      {s.records.length === 0 ? (
        <p className={css.empty}>
          {s.topic ? "No decisions have been published to this topic." : "No HCS records are available."}
        </p>
      ) : (
        <ol className={css.log}>
          {s.records.map(r => (
            <li key={r.sequence}>
              <div className={css.logHead}>
                <strong>
                  {r.actor[0].toUpperCase() + r.actor.slice(1)} · {label(r.action)}
                </strong>
                <span>{moment(r.consensusAt)}</span>
              </div>
              <p>{label(r.reason)}</p>
              <div className={css.links}>
                <a
                  href={
                    "https://testnet.mirrornode.hedera.com/api/v1/topics/" +
                    encodeURIComponent(s.topic ?? "") +
                    "/messages/" +
                    r.sequence
                  }
                >
                  HCS #{r.sequence}
                </a>
                {(r.receipts ?? r.tx.map(h => [h, "success"] as const)).map(([h, status], i) => (
                  <a key={h + i} href={"https://hashscan.io/testnet/transaction/" + encodeURIComponent(h)}>
                    HashScan {i + 1} · {label(status)}
                  </a>
                ))}
              </div>
              <details>
                <summary>Inputs and verdicts</summary>
                {r.requestedFloorBps && (
                  <p>
                    Requested floor {percent(r.requestedFloorBps)}
                    {r.lenderDecision && (
                      <>
                        {" "}
                        · {r.lenderDecision.signer} {label(r.lenderDecision.reason)}
                        {r.lenderDecision.rateBps !== null && <> at {percent(r.lenderDecision.rateBps)}</>}
                      </>
                    )}
                  </p>
                )}
                <p>
                  Cash {money(r.inputs.cash)} · Cash due {money(r.inputs.due)} · Free bills {r.inputs.freeBills}
                  {r.inputs.heldBills !== undefined ? " · Held bills " + r.inputs.heldBills : ""} · Bill price{" "}
                  {units(r.inputs.price8, 8)} · Loan {r.inputs.loanId ?? "none"}
                </p>
                {r.verdicts.map(([n, v], i) => (
                  <p key={i}>
                    {n} · {label(v)}
                  </p>
                ))}
              </details>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
