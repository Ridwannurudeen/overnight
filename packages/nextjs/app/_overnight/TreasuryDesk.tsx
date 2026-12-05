"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Operator, Preview } from "./DeskControls";
import { History, Lenders, Positions } from "./DeskTables";
import css from "./desk.module.css";
import type { DashboardState } from "~~/services/overnight/public";

export function TreasuryDesk({ initial }: { initial: DashboardState }) {
  const [state, setState] = useState(initial),
    [error, setError] = useState(""),
    serial = useRef(0);
  const refresh = useCallback(async () => {
    const seq = serial.current + 1;
    serial.current = seq;
    try {
      const response = await fetch("/api/overnight/state", { cache: "no-store" });
      if (!response.ok) throw Error();
      const current: DashboardState = await response.json();
      if (seq === serial.current) {
        setState(current);
        setError("");
      }
    } catch {
      if (seq === serial.current) setError("The latest read failed. Showing the last available state.");
    }
  }, []);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await refresh();
      if (!stopped) timer = setTimeout(poll, 5000);
    };
    timer = setTimeout(poll, 5000);
    return () => {
      stopped = true;
      serial.current++;
      clearTimeout(timer);
    };
  }, [refresh]);
  return (
    <div className={css.page}>
      <header className={css.intro}>
        <div className={css.sectionHead}>
          <h1>Treasury desk</h1>
          <span className={css.network}>Hedera testnet</span>
        </div>
        <p>
          An agent and a fixed-rule bot can borrow against their Treasury bills to meet payroll. Both check lender terms
          found through ENS, and the agent also reads each lender’s announcement.
        </p>
      </header>
      {state.issues.length > 0 && (
        <div className={css.notice} role="status">
          {state.issues.map(i => (
            <p key={i}>{i}</p>
          ))}
        </div>
      )}
      {error && (
        <p className={css.error} role="alert">
          {error} <button onClick={() => void refresh()}>Retry</button>
        </p>
      )}
      <Lenders s={state} />
      <Positions s={state} />
      <History s={state} />
      <Preview s={state} />
      <Operator s={state} refresh={refresh} />
    </div>
  );
}
