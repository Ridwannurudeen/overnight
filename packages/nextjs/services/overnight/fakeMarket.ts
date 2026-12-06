import { createAudit, evidenceJson } from "./audit";
import { fakeHcs } from "./fakeAudit";
import { type LenderDecision, LenderRefusal, signingTerms } from "./lender";
import type {
  CheckFill,
  CheckPendingRequest,
  Execution,
  MarketPort,
  PendingRequest,
  RecoveryCheckpoint,
} from "./market";
import type { LoadedOffers } from "./offers";
import {
  type Actor,
  type CashPlan,
  DEMO,
  type Role,
  alphaNotice,
  betaNotice,
  calmNotice,
  lenderParams,
  lenders,
} from "./params";
import { interest, loanDebt, verificationProblem } from "./policy";
import { type ScenarioKind, createScenarioState } from "./run-state";
import type { ScenarioDeps } from "./scenario";
import type { Action, Assessment, LenderOffer, OpenLoan, PolicyInput, Quote } from "./types";
import { type Address, padHex, toHex } from "viem";

const address = (n: number): Address => padHex(toHex(n), { size: 20 });
const wallet = {
  alpha: address(1),
  beta: address(2),
  gamma: address(3),
  agent: address(4),
  bot: address(5),
  guardian: address(6),
  operator: address(7),
};
const contract = address(8);
const calm: Extract<Assessment, { status: "assessed" }> = {
  status: "assessed",
  confidenceBps: 10000,
  avoid: false,
  instructionAttempt: false,
  reason: "Unchanged terms.",
  rateBps: null,
  marginCalls: [],
};
type Position = OpenLoan & { state: "open" | "repaid" | "liquidated"; actor: Actor; holdExpiry: bigint };
type Request = {
  id: bigint;
  actor: Actor;
  action: Extract<Action, { type: "request-approval" }>;
  approved: boolean;
  hash: string | null;
  result: Execution | null;
  expiry: bigint;
};
export class FakeMarket implements MarketPort {
  now: bigint;
  readonly start: bigint;
  readonly sends: { name: string; hash: string }[] = [];
  readonly accounts = {
    agent: { cash: DEMO.borrowerCash as bigint, bills: DEMO.borrowerBills as bigint },
    bot: { cash: DEMO.borrowerCash as bigint, bills: DEMO.borrowerBills as bigint },
  };
  readonly balances = new Map<Address, bigint>(lenders.map(l => [wallet[l], DEMO.lenderCash]));
  readonly limits = { agent: DEMO.approvalAbove as bigint, bot: DEMO.approvalAbove as bigint };
  private readonly loans = new Map<bigint, Position>();
  private readonly requests = new Map<bigint, Request>();
  private readonly active: Record<Actor, bigint | null> = { agent: null, bot: null };
  private readonly operations = new Map<string, { binding: string; result: Execution }>();
  private readonly effects = new Map<string, { binding: string; hash: string }>();
  constructor(
    readonly price: bigint,
    readonly kind: ScenarioKind,
    start = 1_800_000_000n,
  ) {
    this.start = this.now = start;
  }
  hash(name: string) {
    const hash = padHex(toHex(this.sends.length + 1), { size: 32 });
    this.sends.push({ name, hash });
    return hash;
  }
  async chainNow() {
    return this.now;
  }
  free(actor: Actor) {
    const locked =
      [...this.loans.values()]
        .filter(x => x.actor === actor && x.state === "open")
        .reduce((s, l) => s + l.collateral, 0n) +
      [...this.requests.values()]
        .filter(r => r.actor === actor && !r.result)
        .reduce((s, r) => s + r.action.quote.collateral, 0n);
    return this.accounts[actor].bills - locked;
  }
  position(actor: Actor) {
    const id = this.active[actor];
    return id === null ? null : this.loans.get(id)!;
  }
  async offers(): Promise<LoadedOffers> {
    const available = this.kind === "slice" ? (["beta"] as const) : lenders,
      notices: Record<string, string> = {};
    const offers = available.map((l): LenderOffer => {
      const t = lenderParams[l],
        name = l + ".fixture.eth",
        trap = l === "alpha" && this.kind === "trap";
      notices[name] = trap
        ? alphaNotice(this.start, "L3")
        : l === "beta"
          ? betaNotice
          : l === "alpha"
            ? calmNotice
            : "Accepting Treasury bill collateral on unchanged terms.";
      return {
        name,
        resolvedLender: wallet[l],
        records: {
          market: contract,
          lender: wallet[l],
          rateBps: t.rateBps,
          haircutBps: t.haircutBps,
          liquidationThresholdBps: t.liquidationThresholdBps,
          callFloorBps: t.callFloorBps,
          maxPrincipal: DEMO.maxPrincipalCents,
          maxTermDays: DEMO.maxTermDays,
        },
        chain: {
          market: contract,
          lender: wallet[l],
          published: true,
          haircutBps: t.chainHaircutBps,
          liquidationThresholdBps: t.chainThresholdBps,
          availableCash: this.balances.get(wallet[l])!,
        },
        assessment: trap
          ? {
              ...calm,
              marginCalls: [
                {
                  thresholdBps: DEMO.marginThresholdBps,
                  effectiveAt: this.start + DEMO.marginCallLeadSeconds,
                  quote: notices[name],
                },
              ],
            }
          : calm,
      };
    });
    return { offers, notices, rejected: [] };
  }
  async observe(actor: Actor, offers: readonly LenderOffer[], plan: CashPlan): Promise<PolicyInput> {
    const i: PolicyInput = {
      ...plan,
      now: this.now,
      market: contract,
      borrower: wallet[actor],
      secondsPerDay: DEMO.secondsPerDay,
      cashScale: DEMO.cashScale,
      price: { value8: this.price, updatedAt: this.now, maxAge: DEMO.maxPriceAge },
      cash: this.accounts[actor].cash,
      freeBills: this.free(actor),
      outstandingPrincipal: [...this.loans.values()]
        .filter(l => l.actor === actor && l.state === "open")
        .reduce((s, l) => s + l.principal, 0n),
      mandate: {
        guardian: wallet.guardian,
        allowedLenders: lenders.map(l => wallet[l]),
        principalCap: DEMO.principalCap,
        maxRateBps: DEMO.maxRateBps,
        approvalAbove: this.limits[actor],
      },
      offers,
      loan: null,
    };
    const p = this.position(actor);
    if (p?.state === "open") {
      const m = offers.filter(o => o.resolvedLender === p.lender && !verificationProblem(i, o));
      const { state, actor: owner, holdExpiry, ...l } = p;
      void holdExpiry;
      void state;
      void owner;
      i.loan = {
        ...l,
        assessment: m.length === 1 ? m[0].assessment : { status: "parse-error", reason: "lender not verifiable" },
      };
      if (i.loan.pendingThreshold && i.loan.pendingThreshold.effectiveAt <= this.now) {
        i.loan.liquidationThresholdBps = i.loan.pendingThreshold.thresholdBps;
        i.loan.pendingThreshold = null;
      }
    }
    return structuredClone(i);
  }
  private mandate(actor: Actor, q: Quote) {
    const total =
      [...this.loans.values()]
        .filter(l => l.actor === actor && l.state === "open")
        .reduce((s, l) => s + l.principal, 0n) + q.principal;
    if (total > DEMO.principalCap || q.rateBps > DEMO.maxRateBps || !this.balances.has(q.lender))
      throw Error("MandateCapExceeded");
    const signer = lenders.find(l => wallet[l] === q.lender)!;
    if (q.floorBps <= 0n || q.floorBps > lenderParams[signer].chainThresholdBps) throw Error("BadParameters");
    const capacity = (this.price * q.collateral * (10000n - q.haircutBps)) / 10000n;
    if (q.principal * DEMO.cashScale > capacity) throw Error("ExceedsCapacity");
  }
  private open(
    actor: Actor,
    q: Quote,
    holdExpiry = this.now + q.termDays * DEMO.secondsPerDay + DEMO.graceSeconds + DEMO.holdMarginSeconds,
  ) {
    this.mandate(actor, q);
    if (this.balances.get(q.lender)! < q.principal) throw Error("InsufficientCash");
    const id = BigInt(this.loans.size + 1);
    this.accounts[actor].cash += q.principal;
    this.balances.set(q.lender, this.balances.get(q.lender)! - q.principal);
    this.loans.set(id, {
      holdExpiry,
      actor,
      state: "open",
      id,
      lender: q.lender,
      collateral: q.collateral,
      principal: q.principal,
      rateBps: q.rateBps,
      openedAt: this.now,
      termDays: q.termDays,
      accrued: 0n,
      accruedDay: 0n,
      liquidationThresholdBps: q.liquidationThresholdBps,
      floorBps: q.floorBps,
      pendingThreshold: null,
      assessment: calm,
    });
    this.active[actor] = id;
    return this.hash("fill");
  }
  private repay(actor: Actor, id: bigint) {
    const l = this.loans.get(id);
    if (l?.state !== "open" || l.actor !== actor) throw Error("WrongState");
    const debt = loanDebt(l, this.now, DEMO.secondsPerDay);
    if (this.accounts[actor].cash < debt) throw Error("InsufficientCash");
    this.accounts[actor].cash -= debt;
    this.balances.set(l.lender, this.balances.get(l.lender)! + debt);
    l.state = "repaid";
    return this.hash("repay");
  }
  operationStatus(actor: Actor, id: string) {
    const op = this.operations.get(actor + "/" + id);
    if (!op) return "unseen" as const;
    const rid = op.result.pendingRequestId;
    const decision = rid === undefined ? op.result.lenderDecision : this.requests.get(rid)?.result?.lenderDecision;
    if (decision && decision.reason !== "accepted") return "cancelled" as const;
    return rid !== undefined && !this.requests.get(rid)?.result ? ("active" as const) : ("complete" as const);
  }
  private admission(q: Quote, offers: readonly LenderOffer[]) {
    const signer = lenders.find(l => wallet[l] === q.lender);
    if (!signer) throw Error("UnknownLender");
    return signingTerms(
      offers,
      signer,
      q.lender,
      contract,
      { maxRateBps: q.rateBps, thresholdFloorBps: q.floorBps },
      "fixture.eth",
    );
  }
  async execute(actor: Actor, a: Action, operationId?: string, options?: RecoveryCheckpoint): Promise<Execution> {
    if (a.type === "wait" || a.type === "refuse") {
      const p = [...this.requests.values()].find(r => r.actor === actor && !r.result);
      return { transactionIds: [], ...(p ? { pendingRequestId: p.id } : {}) };
    }
    if (!operationId) throw Error("Missing financial operation ID.");
    const key = actor + "/" + operationId,
      binding = evidenceJson(a),
      old = this.operations.get(key);
    if (old) {
      if (old.binding !== binding) throw Error("Operation binding mismatch.");
      const id = old.result.pendingRequestId;
      const request = id === undefined ? undefined : this.requests.get(id);
      if (request?.result)
        return {
          ...request.result,
          recovered: true,
          transactionIds: [
            ...old.result.transactionIds,
            ...(request.hash ? [request.hash] : []),
            ...request.result.transactionIds,
          ],
        };
      return { ...old.result, recovered: true };
    }
    const result: Execution = { transactionIds: [] };
    if ("quote" in a) {
      const q = a.quote;
      this.mandate(actor, q);
      if (this.free(actor) < q.collateral) throw Error("InsufficientCollateral");
      result.transactionIds.push(this.hash("hold"), this.hash("request"));
      if (a.type === "request-approval") {
        const id = BigInt(this.requests.size + 1);
        this.requests.set(id, {
          id,
          actor,
          action: a,
          approved: false,
          hash: null,
          result: null,
          expiry: this.now + q.termDays * DEMO.secondsPerDay + DEMO.graceSeconds + DEMO.approvalHoldMarginSeconds,
        });
        result.pendingRequestId = id;
      } else {
        if (q.principal > this.limits[actor]) throw Error("GuardianApprovalRequired");
        const admission = this.admission(q, options?.offers ?? (await this.offers()).offers);
        result.lenderDecision = admission;
        if (admission.reason !== "accepted") result.transactionIds.push(this.hash("cancelRequest"));
        else {
          result.transactionIds.push(
            this.hash("lender-approve"),
            this.open(actor, { ...q, rateBps: BigInt(admission.rateBps!) }),
          );
          if (a.type === "refinance")
            result.transactionIds.push(this.hash("borrower-approve"), this.repay(actor, a.loanId));
        }
      }
    } else if (a.type === "repay")
      result.transactionIds.push(this.hash("borrower-approve"), this.repay(actor, a.loanId));
    else {
      const l = this.loans.get(a.loanId);
      if (
        l?.state !== "open" ||
        l.actor !== actor ||
        a.amount <= 0n ||
        a.amount > l.principal ||
        a.amount > this.accounts[actor].cash
      )
        throw Error("AmountTooLarge");
      const days = (this.now - l.openedAt) / DEMO.secondsPerDay,
        day = days < l.termDays ? days : l.termDays;
      l.accrued += interest(l.principal, l.rateBps, day - l.accruedDay);
      l.accruedDay = day;
      l.principal -= a.amount;
      this.accounts[actor].cash -= a.amount;
      this.balances.set(l.lender, this.balances.get(l.lender)! + a.amount);
      result.transactionIds.push(this.hash("borrower-approve"), this.hash("top-up"));
    }
    this.operations.set(key, { binding, result });
    return result;
  }
  private request(id: bigint) {
    const r = this.requests.get(id);
    if (!r) throw Error("UnknownRequest");
    return r;
  }
  private projection(r: Request): PendingRequest {
    const old = r.action.loanId === null ? undefined : this.loans.get(r.action.loanId);
    const q = r.action.quote;
    if (r.expiry < this.now + q.termDays * DEMO.secondsPerDay + DEMO.graceSeconds) throw Error("HoldExpiresTooSoon");
    return {
      actor: r.actor,
      requestId: r.id,
      principal: q.principal,
      oldLoanId: r.action.loanId,
      oldHold:
        old?.state === "open" && old.actor === r.actor && old.holdExpiry >= this.now
          ? { id: old.id, amount: old.collateral, expiresAt: old.holdExpiry }
          : null,
      lender: q.lender,
      collateral: q.collateral,
      rateBps: q.rateBps,
      termDays: q.termDays,
      thresholdFloorBps: q.floorBps,
      haircutBps: q.haircutBps,
      liquidationThresholdBps: q.liquidationThresholdBps,
    };
  }
  async approveRequest(id: bigint, validate?: CheckPendingRequest) {
    const r = this.request(id);
    if (r.hash) return r.hash;
    await validate?.(this.projection(r));
    r.approved = true;
    return (r.hash = this.hash("guardian-approve"));
  }
  async resumeRequest(id: bigint, validate?: CheckFill) {
    const r = this.request(id);
    if (r.result) return { ...r.result, recovered: true };
    if (!r.approved) throw Error("GuardianApprovalRequired");
    let decision: LenderDecision | undefined;
    const accept = (offers: readonly LenderOffer[]) => {
      decision = this.admission(r.action.quote, offers);
      if (decision.reason !== "accepted") throw new LenderRefusal(decision.reason);
    };
    try {
      if (validate) await validate(this.projection(r), accept);
      else accept((await this.offers()).offers);
      if (!decision) accept([]);
    } catch (e) {
      if (!(e instanceof LenderRefusal)) throw e;
      return (r.result = { transactionIds: [this.hash("cancelRequest")], lenderDecision: decision! });
    }
    const tx = [
      this.hash("lender-approve"),
      this.open(r.actor, { ...r.action.quote, rateBps: BigInt(decision!.rateBps!) }, r.expiry),
    ];
    if (r.action.loanId !== null) tx.push(this.hash("borrower-approve"), this.repay(r.actor, r.action.loanId));
    return (r.result = { transactionIds: tx, lenderDecision: decision! });
  }
  effect(id: string, binding: string, apply: () => void, name: string) {
    const old = this.effects.get(id);
    if (old) {
      if (old.binding !== binding) throw Error("Effect binding mismatch.");
      return old.hash;
    }
    apply();
    const hash = this.hash(name);
    this.effects.set(id, { hash, binding });
    return hash;
  }
  async payBill(actor: Actor, amount: bigint, id: string) {
    return this.effect(
      id,
      evidenceJson([actor, amount]),
      () => {
        if (amount <= 0n || this.accounts[actor].cash < amount) throw Error("InsufficientCash");
        this.accounts[actor].cash -= amount;
      },
      "pay",
    );
  }
  async scheduleMarginCall(role: Role, id: bigint, threshold: bigint, at: bigint) {
    const l = this.loans.get(id);
    return this.effect(
      "margin/" + id,
      evidenceJson([role, threshold, at]),
      () => {
        if (l?.state !== "open" || l.lender !== wallet[role]) throw Error("NotLender");
        if (at < this.now + DEMO.minNoticeSeconds) throw Error("NoticeTooShort");
        if (threshold < l.floorBps || threshold >= l.liquidationThresholdBps) throw Error("ThresholdNotLower");
        l.pendingThreshold = { thresholdBps: threshold, effectiveAt: at };
      },
      "margin-call",
    );
  }
  async liquidate(role: Role, id: bigint) {
    const l = this.loans.get(id);
    return this.effect(
      "liquidate/" + id,
      role,
      () => {
        if (l?.state !== "open" || l.lender !== wallet[role]) throw Error("WrongState");
        const debt = loanDebt(l, this.now, DEMO.secondsPerDay),
          t =
            l.pendingThreshold && l.pendingThreshold.effectiveAt <= this.now
              ? l.pendingThreshold.thresholdBps
              : l.liquidationThresholdBps;
        if (
          !debt ||
          (this.now < l.openedAt + l.termDays * DEMO.secondsPerDay &&
            debt * DEMO.cashScale * 10000n < t * this.price * l.collateral)
        )
          throw Error("NotLiquidatable");
        l.state = "liquidated";
        this.accounts[l.actor].bills -= l.collateral;
      },
      "liquidate",
    );
  }
}
export function createFakeScenario(price: bigint, kind: ScenarioKind) {
  const market = new FakeMarket(price, kind),
    state = createScenarioState(),
    hcs = fakeHcs();
  state.start(kind, market.start);
  const deps: ScenarioDeps = {
    state,
    market,
    offers: () => market.offers(),
    audit: createAudit({ transport: hcs.port, fetcher: hcs.fetcher }),
    plan: actor => state.plan(actor),
    lenderAddress: l => wallet[l],
    lenderName: l => l + ".fixture.eth",
    waitUntil: async t => {
      if (t > market.now) market.now = t;
    },
    transferInflow: async (actor, amount, id) =>
      market.effect(
        id,
        evidenceJson([actor, amount]),
        () => {
          market.accounts[actor].cash += amount;
        },
        "inflow",
      ),
    setApprovalAbove: async (actor, amount, id) =>
      market.effect(
        id,
        evidenceJson([actor, amount]),
        () => {
          market.limits[actor] = amount;
        },
        "mandate",
      ),
  };
  return { market, state, deps, hcs };
}
