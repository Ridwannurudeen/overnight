"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { DecisionLogSection } from "./DecisionLogSection";
import { HeroSection } from "./HeroSection";
import { HowItWorks } from "./HowItWorks";
import { LendersSection } from "./LendersSection";
import { OperatorSection } from "./OperatorSection";
import { PlaygroundSection } from "./PlaygroundSection";
import { PositionsSection } from "./PositionsSection";
import { TrustEvidenceSection } from "./TrustEvidenceSection";
import { ArrowPathIcon, ExclamationTriangleIcon, InformationCircleIcon } from "@heroicons/react/20/solid";
import type { DashboardState } from "~~/services/overnight/public";

export function TreasuryDesk({ initial }: { initial: DashboardState }) {
  const [state, setState] = useState(initial),
    [error, setError] = useState(""),
    [syncedAt, setSyncedAt] = useState<number | null>(null),
    [refreshing, setRefreshing] = useState(false),
    [highlight, setHighlight] = useState<{ seq: number; at: number } | null>(null),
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
        setSyncedAt(Date.now());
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
  async function refreshNow() {
    setRefreshing(true);
    await refresh();
    setRefreshing(false);
  }
  const inspect = useCallback((seq: number) => setHighlight({ seq, at: Date.now() }), []);
  const empty = !state.lenders.length && !state.rejected.length && !state.topic && !state.issues.length;
  return (
    <div className="ov mx-auto w-full max-w-[75rem] px-4 sm:px-6 lg:px-8">
      <HeroSection
        state={state}
        syncedAt={syncedAt}
        refreshing={refreshing}
        onRefresh={() => void refreshNow()}
        onInspect={inspect}
      />
      {(state.issues.length > 0 || error || empty) && (
        <div className="mt-6 space-y-2">
          {empty && (
            <p
              role="status"
              className="flex items-start gap-2.5 rounded-[10px] border border-ov-info-line bg-ov-info-soft px-4 py-3 text-sm leading-5 text-ov-info"
            >
              <InformationCircleIcon aria-hidden="true" className="mt-px h-4 w-4 shrink-0" />
              Nothing to show yet: no ENS lenders were found and no HCS audit topic is available.
            </p>
          )}
          {state.issues.length > 0 && (
            <div
              role="status"
              className="flex items-start gap-2.5 rounded-[10px] border border-ov-warn-line bg-ov-warn-soft px-4 py-3 text-sm leading-5 text-ov-warn"
            >
              <ExclamationTriangleIcon aria-hidden="true" className="mt-px h-4 w-4 shrink-0" />
              <div className="space-y-1">
                {state.issues.map(i => (
                  <p key={i}>{i}</p>
                ))}
              </div>
            </div>
          )}
          {error && (
            <p
              role="alert"
              className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[10px] border border-ov-bad-line bg-ov-bad-soft px-4 py-3 text-sm leading-5 text-ov-bad"
            >
              <ExclamationTriangleIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
              <span className="min-w-0 flex-1">{error}</span>
              <button
                type="button"
                onClick={() => void refresh()}
                className="inline-flex min-h-11 items-center gap-1.5 font-semibold underline underline-offset-4 sm:min-h-9"
              >
                <ArrowPathIcon aria-hidden="true" className="h-4 w-4" />
                Retry
              </button>
            </p>
          )}
        </div>
      )}
      <HowItWorks state={state} />
      <LendersSection state={state} />
      <PositionsSection state={state} onInspect={inspect} />
      <PlaygroundSection state={state} />
      <DecisionLogSection state={state} highlight={highlight} />
      <TrustEvidenceSection state={state} onInspect={inspect} />
      <OperatorSection state={state} refresh={refresh} />
    </div>
  );
}
