import { type PublishedRecord, evidenceJson } from "./audit-wire";
import { decideBot, decideFloorRule } from "./bot";
import { safeDiscoveryRejection } from "./discovery-reasons";
import { ApiError, type createPreviewGuard } from "./guard";
import { MarketObservationChangedError, MarketObservationPendingError, type Observation } from "./observation";
import type { LoadedOffers } from "./offers";
import type { Actor } from "./params";
import { decidePolicy } from "./policy";
import type { Action, Assessment, LenderOffer, PolicyInput } from "./types";

export interface PublicReads {
  directory(): Promise<LoadedOffers & { issues: string[] }>;
  observe(actor: Actor, offers: readonly LenderOffer[]): Promise<Observation & { heldBills: bigint | null }>;
  history(): Promise<{ topic: string | null; records: PublishedRecord[] }>;
}
export type VerdictView = {
  name: string;
  reason: string;
  selected: boolean;
  collateral: { threshold: string; bills: string; reserve: string } | null;
};
type Wire<T> = T extends bigint ? string : T extends object ? { [K in keyof T]: Wire<T[K]> } : T;
function wire<T extends Action | Assessment>(value: T): Wire<T> {
  return JSON.parse(evidenceJson(value)) as Wire<T>;
}
function evaluate(strategy: Actor | "floor", input: PolicyInput) {
  const requirements = new Map<string, NonNullable<VerdictView["collateral"]>>();
  const decide = { agent: decidePolicy, bot: decideBot, floor: decideFloorRule }[strategy];
  const d = decide(input, (name, threshold, bills, reserve) =>
    requirements.set(name, { threshold: String(threshold), bills: String(bills), reserve: String(reserve) }),
  );
  const choice = "quote" in d.action ? d.action.quote.name : null;
  return {
    action: wire(d.action),
    reason: d.reason,
    verdicts: d.verdicts.map(v => ({
      name: v.name,
      reason: v.reason,
      selected: v.name === choice,
      collateral: requirements.get(v.name) ?? null,
    })),
  };
}
export type ActorView = {
  status: string;
  message: string | null;
  cash: string | null;
  freeBills: string | null;
  pledged: string | null;
  loanId: string | null;
  requestId: string | null;
  block: string | null;
  decision: ReturnType<typeof evaluate> | null;
};
const emptyActor = (status: string, message: string): ActorView => ({
  status,
  message,
  cash: null,
  freeBills: null,
  pledged: null,
  loanId: null,
  requestId: null,
  block: null,
  decision: null,
});
const safeMessage = (error: unknown, fallback: string) => (error instanceof ApiError ? error.message : fallback);
function offerView(offer: LenderOffer, notice: string | null) {
  const terms = offer.records;
  return {
    name: offer.name,
    notice,
    rate: terms ? String(terms.rateBps) : null,
    haircut: terms ? String(terms.haircutBps) : null,
    threshold: terms ? String(terms.liquidationThresholdBps) : null,
    floor: terms ? String(terms.callFloorBps) : null,
    term: terms ? String(terms.maxTermDays) : null,
    limit: terms ? String(terms.maxPrincipal) : null,
    assessment: offer.assessment.status === "assessed" ? null : offer.assessment.reason,
  };
}
export type DashboardState = {
  issues: string[];
  lenders: ReturnType<typeof offerView>[];
  rejected: LoadedOffers["rejected"];
  actors: Record<Actor, ActorView>;
  floorRule: ActorView["decision"];
  topic: string | null;
  records: PublishedRecord[];
};
export function createDashboard(reads: PublicReads, clock: () => number = Date.now) {
  let cache: { promise: Promise<DashboardState>; expires: number } | undefined;
  async function build(): Promise<DashboardState> {
    const history = reads.history().then(
      value => ({ value, issue: null as string | null }),
      () => ({ value: { topic: null, records: [] }, issue: "Decision history could not be read." }),
    );
    const directory = await reads.directory().catch((e: unknown) => ({
      issues: [safeMessage(e, "The lender directory could not be read.")],
      offers: [] as LenderOffer[],
      notices: {} as Record<string, string>,
      rejected: [],
    }));
    const actors = await Promise.all(
      (["agent", "bot"] as const).map(async actor => {
        try {
          const o = await reads.observe(actor, directory.offers);
          return {
            view: {
              status: o.status,
              message: null,
              cash: String(o.input.cash),
              freeBills: String(o.input.freeBills),
              pledged: o.heldBills === null ? null : String(o.heldBills),
              loanId: o.loanId,
              requestId: o.requestId,
              block: String(o.block),
              decision: directory.issues.length ? null : evaluate(actor, o.input),
            } satisfies ActorView,
            floorRule: actor === "agent" && !directory.issues.length ? evaluate("floor", o.input) : null,
            offers: o.input.offers,
          };
        } catch (e) {
          const pending = e instanceof MarketObservationPendingError,
            changed = e instanceof MarketObservationChangedError;
          return {
            view: emptyActor(
              pending ? (e.phase === "filling" ? "Filling" : "Settling") : changed ? "Updating" : "Unavailable",
              pending
                ? "Waiting for transaction confirmation."
                : changed
                  ? "The position or cash plan changed during this read."
                  : safeMessage(e, "The position could not be read."),
            ),
            offers: [] as readonly LenderOffer[],
            floorRule: null,
          };
        }
      }),
    );
    const h = await history;
    const evidence = actors.find(a => a.offers.length)?.offers ?? directory.offers;
    return {
      issues: [...new Set([...directory.issues, ...(h.issue ? [h.issue] : [])])],
      lenders: evidence.map(o => offerView(o, directory.notices[o.name] ?? null)),
      rejected: directory.rejected.map(safeDiscoveryRejection),
      actors: { agent: actors[0].view, bot: actors[1].view },
      floorRule: actors[0].floorRule,
      ...h.value,
    };
  }
  return {
    state() {
      if (cache && (cache.expires === Infinity || cache.expires > clock())) return cache.promise;
      const slot = { expires: Infinity, promise: build() };
      cache = slot;
      void slot.promise.then(
        () => {
          slot.expires = clock() + 5000;
        },
        () => {
          if (cache === slot) cache = undefined;
        },
      );
      return slot.promise;
    },
    invalidate() {
      cache = undefined;
    },
    async preview(
      lender: string,
      notice: string,
      guard: ReturnType<typeof createPreviewGuard>,
      assess: (notice: string, now: bigint) => Promise<Assessment>,
    ) {
      if (!notice.trim() || notice.length > 2000)
        throw new ApiError(400, "Enter an announcement of 1 to 2,000 characters.");
      const fetchLender = async () => {
        const dir = await reads.directory();
        const offer = dir.offers.find(o => o.name === lender);
        if (!offer)
          throw new ApiError(
            dir.issues.length ? 503 : 400,
            dir.issues.length ? "The lender directory is unavailable." : "Select a discovered lender.",
          );
        return { dir, offer };
      };
      async function previewObservation(offers: readonly LenderOffer[]) {
        try {
          return await reads.observe("agent", offers);
        } catch (e) {
          if (e instanceof MarketObservationChangedError)
            throw new ApiError(409, "The position or cash plan changed. Try again.", 5);
          if (e instanceof MarketObservationPendingError)
            throw new ApiError(409, "The agent loan is " + e.phase + ". Try again after confirmation.", 5);
          throw e;
        }
      }
      const first = await fetchLender();
      const before = await previewObservation(first.dir.offers);
      const assessment = await guard.assessment(lender, notice, () => assess(notice, before.input.now));
      const current = await fetchLender();
      if (current.offer.resolvedLender?.toLowerCase() !== first.offer.resolvedLender?.toLowerCase())
        throw new ApiError(409, "The lender identity changed. Try the preview again.");
      const offers = current.dir.offers.map(o => (o.name === lender ? { ...o, assessment } : o));
      const after = await previewObservation(offers);
      return {
        ...evaluate("agent", after.input),
        assessment: wire(assessment),
        block: String(after.block),
      };
    },
  };
}
export type PreviewResult = Awaited<ReturnType<ReturnType<typeof createDashboard>["preview"]>>;
