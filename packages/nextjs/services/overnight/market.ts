import { billAbi, cashAbi } from "../repo/abi";
import { GAS_CREATE_HOLD, GAS_HTS_APPROVE, GAS_HTS_TRANSFER, PARTITION } from "../repo/constants";
import type { Entity } from "../repo/desk";
import { toInt64 } from "../repo/math";
import { overnightRepoAbi } from "./abi";
import {
  type Context,
  MarketExecutionError,
  type Receipt,
  call,
  getLedger,
  hashes,
  put,
  recorded,
  roleAccount,
  transact,
  view,
} from "./ledger";
import { type LenderDecision, LenderRefusal, signingTerms } from "./lender";
import { observeMarket } from "./observation";
import { type Actor, type CashPlan, DEMO, type Lender, type Role, lenders } from "./params";
import { interest } from "./policy";
import { type Adjustment, type Opening, sequence } from "./store";
import type { Action, LenderOffer, PolicyInput, Quote } from "./types";
import {
  type Address,
  type ContractFunctionReturnType,
  type Hex,
  decodeEventLog,
  isAddressEqual,
  keccak256,
  stringToHex,
  toEventSelector,
} from "viem";

export type { Context } from "./ledger";
export type { Actor, Role, CashPlan } from "./params";
export type RecoveryCheckpoint = {
  source?: string;
  beforeRecovery?: (source: string) => void;
  offers?: readonly LenderOffer[];
};
export type Execution = {
  transactionIds: string[];
  lenderDecision?: LenderDecision;
  recoveryOf?: string;
  failedTransactionIds?: string[];
  pendingRequestId?: bigint;
  recovered?: boolean;
};
type OperationStatus = Context["store"]["operations"][string]["status"] | "unseen";
type MoneyAction = Exclude<Action, { type: "wait" } | { type: "refuse" }>;
type Operation = { id: string; binding: string };
class UnfillableRequest extends Error {}
export { MarketObservationPendingError } from "./observation";
export type PendingRequest = {
  actor: Actor;
  requestId: bigint;
  principal: bigint;
  oldLoanId: bigint | null;
  oldHold: { id: bigint; amount: bigint; expiresAt: bigint } | null;
  lender: Address;
  collateral: bigint;
  rateBps: bigint;
  termDays: bigint;
  thresholdFloorBps: bigint;
  haircutBps: bigint;
  liquidationThresholdBps: bigint;
};
export type CheckPendingRequest = (request: PendingRequest) => Promise<void>;
export type CheckFill = (request: PendingRequest, accept: (offers: readonly LenderOffer[]) => void) => Promise<void>;
export interface MarketPort {
  chainNow(): Promise<bigint>;
  observe(actor: Actor, offers: readonly LenderOffer[], plan: CashPlan): Promise<PolicyInput>;
  execute(actor: Actor, action: Action, operationId: string, recovery?: RecoveryCheckpoint): Promise<Execution>;
  execute(actor: Actor, action: Extract<Action, { type: "wait" | "refuse" }>): Promise<Execution>;
  operationStatus(actor: Actor, operationId: string): OperationStatus;
  approveRequest(requestId: bigint, beforeApproval?: CheckPendingRequest): Promise<string>;
  resumeRequest(requestId: bigint, beforeFill?: CheckFill): Promise<Execution>;
  payBill(actor: Actor, amount: bigint, payableId: string): Promise<string>;
  scheduleMarginCall(lender: Role, loanId: bigint, thresholdBps: bigint, effectiveAt: bigint): Promise<string>;
  liquidate(lender: Role, loanId: bigint): Promise<string>;
}
type Loan = ContractFunctionReturnType<typeof overnightRepoAbi, "view", "getLoan">;
type Request = ContractFunctionReturnType<typeof overnightRepoAbi, "view", "getRequest">;
type Position = ContractFunctionReturnType<typeof overnightRepoAbi, "view", "position">;
type Mandate = ContractFunctionReturnType<typeof overnightRepoAbi, "view", "mandates">;
type HoldResult = ContractFunctionReturnType<typeof billAbi, "view", "getHoldForByPartition">;

export async function deployMarket(ctx: Context): Promise<Entity> {
  return sequence(ctx.store, async () => {
    if (ctx.store.market) return ctx.store.market;
    const ledger = getLedger(ctx);
    await ledger.guard();
    const { bill, stablecoin, token, feed } = ctx.desk;
    const receipt = await transact(ctx, ledger, "setup/deploy", {
      kind: "deploy",
      signer: "operator",
      args: [
        bill.address,
        stablecoin.address,
        token.address,
        feed.address,
        DEMO.maxPriceAge,
        DEMO.graceSeconds,
        DEMO.secondsPerDay,
        DEMO.minNoticeSeconds,
      ],
    });
    const address = receipt.contractAddress;
    if (!address) throw new Error("The market deployment receipt has no contract address.");
    const contractId = await ledger.entity("contracts", address);
    if (!contractId) throw new Error("The deployed market has not reached the mirror node.");
    const entity = { address, contractId };
    put(ctx, () => {
      ctx.store.market = entity;
    });
    return entity;
  });
}

const requiredMarket = (ctx: Context) => {
  if (!ctx.store.market) throw new Error("The Overnight market has not been deployed.");
  return ctx.store.market.address;
};
const openEvent = toEventSelector("LoanOpened(uint256,uint256,address)");
const requestEvent = toEventSelector("RequestCreated(uint256,address,address)");
function receiptId(
  receipt: Receipt,
  market: Address,
  borrower: Address,
  lender: Address,
  requestId?: bigint,
): bigint | null {
  const topic = requestId === undefined ? requestEvent : openEvent;
  for (const log of receipt.logs) {
    const [first, ...rest] = log.topics;
    if (!first || !isAddressEqual(log.address, market) || first !== topic) continue;
    const event = decodeEventLog({ abi: overnightRepoAbi, data: log.data, topics: [first, ...rest] });
    if (
      event.eventName === "RequestCreated" &&
      requestId === undefined &&
      isAddressEqual(event.args.borrower, borrower) &&
      isAddressEqual(event.args.lender, lender)
    )
      return event.args.requestId;
    if (
      event.eventName === "LoanOpened" &&
      event.args.requestId === requestId &&
      isAddressEqual(event.args.lender, lender)
    )
      return event.args.loanId;
  }
  return null;
}
function lenderFor(ctx: Context, address: Address): Lender {
  const lender = lenders.find(role =>
    ctx.store.accounts.some(a => a.role === role && isAddressEqual(a.address, address)),
  );
  if (!lender) throw new Error("The requested lender is not a configured demo signer.");
  return lender;
}
function partial(error: unknown, evidence: Execution): MarketExecutionError {
  const result =
    error instanceof MarketExecutionError
      ? error
      : new MarketExecutionError(error instanceof Error ? error.message : "Market operation failed.");
  result.transactionIds = [...new Set([...result.transactionIds, ...evidence.transactionIds])];
  if (evidence.lenderDecision) result.lenderDecision = evidence.lenderDecision;
  result.failedTransactionIds = [
    ...new Set([
      ...result.failedTransactionIds,
      ...(evidence.failedTransactionIds ?? []),
      ...(result.failedTransactionId ? [result.failedTransactionId] : []),
    ]),
  ];
  return result;
}

function operationKey(actor: Actor, id: string | undefined): string {
  if (!id?.trim()) throw new Error("A monetary action requires a stable operation ID.");
  return "decision/" + actor + "/" + encodeURIComponent(id);
}

function actionBinding(action: MoneyAction): string {
  const ordered = JSON.stringify(action, (_name, value: unknown) => {
    if (typeof value === "bigint") return value.toString();
    if (value && typeof value === "object" && !Array.isArray(value))
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    return value;
  });
  return keccak256(stringToHex(ordered));
}

export function createMarket(ctx: Context): MarketPort {
  const ledger = getLedger(ctx);
  const readMarket = <T>(name: string, args: readonly unknown[] = [], block?: bigint) =>
    view<T>(ledger, requiredMarket(ctx), overnightRepoAbi, name, args, block);
  const loan = (id: bigint, block?: bigint) => readMarket<Loan>("getLoan", [id], block);
  const request = (id: bigint) => readMarket<Request>("getRequest", [id]);
  const identifier = (actor: Actor, id: bigint) => ({
    partition: PARTITION,
    tokenHolder: roleAccount(ctx, actor).address,
    holdId: id,
  });
  const hold = (actor: Actor, id: bigint) =>
    view<HoldResult>(ledger, ctx.desk.bill.address, billAbi, "getHoldForByPartition", [identifier(actor, id)]);
  const send = (id: string, role: Role, name: string, args: readonly unknown[]) =>
    transact(ctx, ledger, id, call(role, requiredMarket(ctx), overnightRepoAbi, name, args));
  async function boundedAllowance(root: string, role: Role, amount: bigint): Promise<void> {
    toInt64(amount);
    const prior = Object.entries(ctx.store.transactions).filter(([key]) => key === root || key.startsWith(root + "/"));
    for (const [key, attempts] of prior) if (attempts.at(-1)?.state === "signed") await recorded(ctx, ledger, key);
    const cash = ctx.desk.token.address,
      market = requiredMarket(ctx);
    const args = [roleAccount(ctx, role).address, market];
    const current = () => view<bigint>(ledger, cash, cashAbi, "allowance", args);
    if ((await current()) === amount) return;
    await transact(
      ctx,
      ledger,
      root + "/" + prior.length,
      call(role, cash, cashAbi, "approve", [market, amount], GAS_HTS_APPROVE),
    );
    if ((await current()) !== amount)
      throw new Error("The confirmed cash allowance does not match the bounded amount.");
  }
  const prefix = (id: string) => "market/" + id;
  function evidence(root: string, owner = root.slice("market/".length)): Execution {
    const failedTransactionIds = hashes(ctx, root, "reverted");
    const lenderDecision = ctx.store.operations[owner]?.lenderDecision;
    return {
      transactionIds: hashes(ctx, root),
      ...(failedTransactionIds.length ? { failedTransactionIds } : {}),
      ...(lenderDecision ? { lenderDecision } : {}),
    };
  }
  const recoveryEvidence = (owner: string) => evidence(owner.startsWith("orphan/") ? owner : prefix(owner));
  function closeOperation(id: string, status: "complete" | "cancelled") {
    const op = ctx.store.operations[id];
    if (op) op.status = status;
  }
  async function reconcile(root: string): Promise<Execution> {
    const settled: Execution = { transactionIds: [] };
    for (const [id, attempts] of Object.entries(ctx.store.transactions)) {
      if (id.startsWith(root + "/") && attempts.at(-1)?.state === "signed") {
        try {
          const receipt = await recorded(ctx, ledger, id);
          if (receipt) settled.transactionIds.push(receipt.hash);
        } catch (error) {
          if (!(error instanceof MarketExecutionError) || !error.failedTransactionId) throw error;
          (settled.failedTransactionIds ??= []).push(error.failedTransactionId);
        }
      }
    }
    if (settled.transactionIds.length || settled.failedTransactionIds?.length) settled.recovered = true;
    return settled;
  }
  const clearOpening = (actor: Actor) => {
    const state = ctx.store.loans[actor];
    state.holdId = null;
    state.requestId = null;
    state.opening = null;
  };
  function validRequest(r: Request, actor: Actor, flow: Opening, holdId: bigint): void {
    if (
      !r.state ||
      !isAddressEqual(r.borrower, roleAccount(ctx, actor).address) ||
      !isAddressEqual(r.lender, flow.lender) ||
      r.holdId !== holdId ||
      r.collateral !== BigInt(flow.collateral) ||
      r.principal !== BigInt(flow.principal) ||
      r.maxRateBps !== BigInt(flow.rate) ||
      r.termDays !== BigInt(flow.term) ||
      r.thresholdFloorBps !== BigInt(flow.floorBps)
    )
      throw new Error("The recorded request does not match the approved borrowing terms.");
  }
  async function findLoan(actor: Actor, holdId: bigint, lender: Address): Promise<bigint> {
    const borrower = roleAccount(ctx, actor).address;
    for (let id = (await readMarket<bigint>("nextLoanId")) - 1n; id > 0n; id--) {
      const l = await loan(id);
      if (l.holdId === holdId && isAddressEqual(l.borrower, borrower) && isAddressEqual(l.lender, lender)) return id;
    }
    throw new Error("Cannot identify the filled request's loan.");
  }
  async function repay(actor: Actor, loanId: bigint, root: string): Promise<void> {
    if (await recorded(ctx, ledger, root + "/repay")) return;
    const block = (await ledger.block()).number;
    const [l, p, debt] = await Promise.all([
      loan(loanId, block),
      readMarket<Position>("position", [loanId], block),
      readMarket<readonly [bigint, bigint, bigint]>("debtOf", [loanId], block),
    ]);
    if (!l.state || !isAddressEqual(l.borrower, roleAccount(ctx, actor).address))
      throw new Error("Loan does not belong to this borrower.");
    if (l.state === 2) return;
    if (l.state !== 1) throw new Error("The original loan was liquidated.");
    const ceiling = toInt64(debt[2] + interest(debt[0], l.repoRateBps, p.termRemainingDays) + 1n);
    if (debt[2] > 0n) await boundedAllowance(root + "/approve-repayment", actor, ceiling);
    await send(root + "/repay", actor, "repay", [loanId]);
  }
  async function finish(actor: Actor, flow: Opening, newId: bigint): Promise<void> {
    const state = ctx.store.loans[actor],
      lid = BigInt(state.holdId!);
    const opened = await loan(newId);
    if (
      !opened.state ||
      opened.holdId !== lid ||
      !isAddressEqual(opened.borrower, roleAccount(ctx, actor).address) ||
      !isAddressEqual(opened.lender, flow.lender)
    )
      throw new Error("The replacement loan does not match its hold and borrower.");
    put(ctx, () => {
      flow.replacementLoanId = String(newId);
      flow.phase = "settling";
    });
    let liquidated = false;
    if (flow.oldLoanId !== null) {
      const oldId = BigInt(flow.oldLoanId),
        old = await loan(oldId);
      if (!old.state || !isAddressEqual(old.borrower, opened.borrower))
        throw new Error("Invalid original loan on refinance.");
      liquidated = old.state === 3;
      if (!liquidated) await repay(actor, oldId, prefix(flow.id) + "/settle");
    }
    put(ctx, () => {
      const approval = state.requestId && ctx.store.approved[state.requestId];
      if (approval) {
        approval.complete = true;
        approval.liquidatedOriginal = liquidated;
      }
      state.loanId = String(newId);
      state.lenderName = flow.lenderName;
      closeOperation(flow.id, liquidated ? "cancelled" : "complete");
      clearOpening(actor);
    });
    if (liquidated)
      throw new MarketExecutionError(
        "Original loan liquidated before refinancing could settle it; the replacement was retained.",
      );
  }
  async function projection(actor: Actor, rid: bigint, flow: Opening, approved: boolean): Promise<PendingRequest> {
    const head = await ledger.block(),
      holdId = BigInt(ctx.store.loans[actor].holdId!);
    const [r, h, day, grace] = await Promise.all([
      readMarket<Request>("getRequest", [rid], head.number),
      view<HoldResult>(
        ledger,
        ctx.desk.bill.address,
        billAbi,
        "getHoldForByPartition",
        [identifier(actor, holdId)],
        head.number,
      ),
      readMarket<bigint>("secondsPerDay", [], head.number),
      readMarket<bigint>("graceSeconds", [], head.number),
    ]);
    validRequest(r, actor, flow, holdId);
    if (r.state !== 1 || (approved && !r.approved))
      throw new Error("The guardian request is no longer pending and approved as required.");
    if (flow.haircutBps !== String(r.haircutBps) || flow.liquidationThresholdBps !== String(r.liquidationThresholdBps))
      throw new UnfillableRequest("The immutable request terms differ from the verified quote.");
    if (
      h[0] !== r.collateral ||
      h[1] !== BigInt(flow.expiry) ||
      h[1] < head.timestamp + r.termDays * day + grace ||
      !isAddressEqual(h[2], requiredMarket(ctx)) ||
      !isAddressEqual(h[3], r.lender)
    )
      throw new UnfillableRequest("The pending request no longer has its verified hold for the full term and grace.");
    let oldHold: PendingRequest["oldHold"] = null;
    if (flow.oldLoanId !== null) {
      const old = await loan(BigInt(flow.oldLoanId), head.number);
      if (
        old.state === 1 &&
        old.holdId !== holdId &&
        isAddressEqual(old.borrower, r.borrower) &&
        old.holdExpiry >= head.timestamp
      ) {
        const held = await view<HoldResult>(
          ledger,
          ctx.desk.bill.address,
          billAbi,
          "getHoldForByPartition",
          [identifier(actor, old.holdId)],
          head.number,
        );
        if (
          held[0] === old.collateral &&
          held[1] === old.holdExpiry &&
          isAddressEqual(held[2], requiredMarket(ctx)) &&
          isAddressEqual(held[3], old.lender)
        )
          oldHold = { id: old.holdId, amount: held[0], expiresAt: held[1] };
      }
    }
    return {
      actor,
      oldHold,
      requestId: rid,
      principal: r.principal,
      oldLoanId: flow.oldLoanId === null ? null : BigInt(flow.oldLoanId),
      lender: r.lender,
      collateral: r.collateral,
      rateBps: r.maxRateBps,
      termDays: r.termDays,
      thresholdFloorBps: r.thresholdFloorBps,
      haircutBps: r.haircutBps,
      liquidationThresholdBps: r.liquidationThresholdBps,
    };
  }
  async function fill(
    actor: Actor,
    flow: Opening,
    rid: bigint,
    offers?: readonly LenderOffer[],
    beforeFill?: CheckFill,
  ): Promise<void> {
    const r = await projection(actor, rid, flow, flow.approval);
    const signer = lenderFor(ctx, r.lender),
      root = prefix(flow.id);
    let admission: LenderDecision | undefined;
    const accept = (snapshot: readonly LenderOffer[]) => {
      admission = signingTerms(snapshot, signer, r.lender, requiredMarket(ctx), {
        thresholdFloorBps: r.thresholdFloorBps,
        maxRateBps: r.rateBps,
      });
      if (admission.reason !== "accepted") {
        const refusal = admission;
        put(ctx, () => {
          ctx.store.operations[flow.id].lenderDecision = refusal;
        });
        throw new LenderRefusal(refusal.reason);
      }
    };
    try {
      if (!beforeFill) {
        accept(offers ?? []);
        const accepted = admission!;
        put(ctx, () => {
          ctx.store.operations[flow.id].lenderDecision = accepted;
        });
      }
      await boundedAllowance(root + "/settle/lender-approve", signer, r.principal);
      const pending = await projection(actor, rid, flow, flow.approval);
      if (beforeFill) await beforeFill(pending, accept);
      if (!admission) accept([]);
    } catch (error) {
      if (!(error instanceof LenderRefusal)) throw error;
      await recoverOpening(actor);
      return;
    }
    const accepted = admission!;
    put(ctx, () => {
      ctx.store.operations[flow.id].lenderDecision = accepted;
      flow.phase = "filling";
    });
    const receipt = await send(root + "/settle/fill", signer, "fillRequest", [rid, BigInt(accepted.rateBps!)]);
    const newId =
      receiptId(receipt, requiredMarket(ctx), roleAccount(ctx, actor).address, r.lender, rid) ??
      (await findLoan(actor, BigInt(ctx.store.loans[actor].holdId!), r.lender));
    await finish(actor, flow, newId);
  }
  async function start(
    actor: Actor,
    q: Quote,
    oldId: bigint | null,
    needsApproval: boolean,
    op: Operation,
    offers?: readonly LenderOffer[],
  ): Promise<Execution> {
    toInt64(q.principal);
    if (q.principal <= 0n || q.collateral <= 0n || q.termDays <= 0n)
      throw new Error("A loan requires positive principal, collateral and term.");
    if (q.floorBps <= 0n || q.floorBps > q.liquidationThresholdBps) throw new Error("BadParameters");
    lenderFor(ctx, q.lender);
    const state = ctx.store.loans[actor],
      borrower = roleAccount(ctx, actor).address;
    if (oldId !== null && state.loanId !== String(oldId))
      throw new Error("Refinance does not identify this actor's current loan.");
    if (state.loanId !== null) {
      const l = await loan(BigInt(state.loanId));
      if (
        !l.state ||
        !isAddressEqual(l.borrower, borrower) ||
        (oldId === null && l.state === 1) ||
        (oldId !== null && l.state !== 1)
      )
        throw new Error("The actor's loan state changed; observe again.");
    }
    const head = await ledger.block();
    const mandate = await readMarket<Mandate>("mandates", [borrower], head.number);
    const approval = needsApproval || q.requiresApproval || q.principal > mandate[3];
    const expiry =
      head.timestamp +
      q.termDays * DEMO.secondsPerDay +
      DEMO.graceSeconds +
      (approval ? DEMO.approvalHoldMarginSeconds : DEMO.holdMarginSeconds);
    const h = {
      amount: q.collateral,
      expirationTimestamp: expiry,
      escrow: requiredMarket(ctx),
      to: q.lender,
      data: "0x" as Hex,
    };
    const holdId = await ledger.predictHold(borrower, ctx.desk.bill.address, h);
    const flow: Opening = {
      lenderName: q.name,
      id: op.id,
      lender: q.lender,
      principal: String(q.principal),
      collateral: String(q.collateral),
      rate: String(q.rateBps),
      haircutBps: String(q.haircutBps),
      liquidationThresholdBps: String(q.liquidationThresholdBps),
      floorBps: String(q.floorBps),
      term: String(q.termDays),
      expiry: String(expiry),
      approval,
      oldLoanId: oldId === null ? null : String(oldId),
      replacementLoanId: null,
      phase: "opening",
    };
    const root = prefix(flow.id);
    put(ctx, () => {
      ctx.store.operations[op.id] = { binding: op.binding, status: "active" };
      state.holdId = String(holdId);
      state.requestId = null;
      state.opening = flow;
    });
    try {
      await transact(
        ctx,
        ledger,
        root + "/hold",
        call(actor, ctx.desk.bill.address, billAbi, "createHoldByPartition", [PARTITION, h], GAS_CREATE_HOLD),
      );
      const [amount, expires, escrow, to] = await hold(actor, holdId);
      if (
        amount !== q.collateral ||
        expires !== expiry ||
        !isAddressEqual(escrow, h.escrow) ||
        !isAddressEqual(to, q.lender)
      )
        throw new Error("The created hold does not match its simulated ID and terms.");
      const receipt = await send(root + "/request", actor, "requestLoan", [
        q.lender,
        holdId,
        q.collateral,
        q.principal,
        q.rateBps,
        q.termDays,
        q.floorBps,
      ]);
      const rid =
        receiptId(receipt, h.escrow, borrower, q.lender) ??
        (await readMarket<bigint>("holdRequest", [borrower, holdId]));
      if (approval) await projection(actor, rid, flow, false);
      put(ctx, () => {
        state.requestId = String(rid);
        if (approval) {
          flow.phase = "approval";
          ctx.store.approved[String(rid)] = { actor, flow: flow.id, complete: false, liquidatedOriginal: false };
        }
      });
      if (approval) return { ...evidence(root), pendingRequestId: rid };
      await fill(actor, flow, rid, offers);
      return evidence(root);
    } catch (error) {
      throw partial(error, evidence(root));
    }
  }

  async function recoverOpening(actor: Actor): Promise<Execution> {
    const s = ctx.store.loans[actor],
      flow = s.opening,
      root = flow ? prefix(flow.id) : "orphan/" + actor + "/" + (s.holdId ?? s.requestId);
    try {
      // Resolve the exact previously signed transactions before selecting cleanup or settlement.
      const settled = await reconcile(root);
      const recovery = (): Execution => ({ ...evidence(root), recovered: true });
      if (flow && ctx.store.transactions[root + "/hold"]?.at(-1)?.state !== "success") {
        put(ctx, () => {
          closeOperation(flow.id, "cancelled");
          clearOpening(actor);
        });
        return recovery();
      }
      const borrower = roleAccount(ctx, actor).address;
      if (s.holdId === null && s.requestId === null)
        throw new Error("Borrowing recovery has neither a hold nor a request.");
      let rid = s.requestId === null ? 0n : BigInt(s.requestId);
      if (!rid && s.holdId !== null) {
        const receipt = flow ? await recorded(ctx, ledger, root + "/request") : null;
        rid =
          (receipt && flow ? receiptId(receipt, requiredMarket(ctx), borrower, flow.lender) : null) ??
          (await readMarket<bigint>("holdRequest", [borrower, BigInt(s.holdId)]));
        if (rid)
          put(ctx, () => {
            s.requestId = String(rid);
          });
      }
      if (rid) {
        const r = await request(rid);
        if (!r.state || !isAddressEqual(r.borrower, borrower) || (s.holdId !== null && r.holdId !== BigInt(s.holdId)))
          throw new Error("The recovery request does not belong to this borrower and hold.");
        if (flow) validRequest(r, actor, flow, r.holdId);
        if (r.state !== 2 && ctx.store.transactions[root + "/settle/fill"]?.at(-1)?.state === "success")
          throw new Error("The request read has not reflected the confirmed fill.");
        if (r.state === 2) {
          const receipt = flow ? await recorded(ctx, ledger, root + "/settle/fill") : null;
          const lid = flow?.replacementLoanId
            ? BigInt(flow.replacementLoanId)
            : ((receipt ? receiptId(receipt, requiredMarket(ctx), borrower, r.lender, rid) : null) ??
              (await findLoan(actor, r.holdId, r.lender)));
          if (flow) await finish(actor, flow, lid);
          else
            put(ctx, () => {
              s.loanId = String(lid);
              s.lenderName = null;
              clearOpening(actor);
            });
          return recovery();
        }
        const admission = flow && ctx.store.operations[flow.id]?.lenderDecision;
        if (flow?.approval && !admission && r.state === 1 && (flow.phase === "opening" || flow.phase === "approval")) {
          try {
            await projection(actor, rid, flow, false);
            if (flow.phase === "approval") return { ...settled, pendingRequestId: rid };
            put(ctx, () => {
              flow.phase = "approval";
              ctx.store.approved[String(rid)] = { actor, flow: flow.id, complete: false, liquidatedOriginal: false };
            });
            return { ...recovery(), pendingRequestId: rid };
          } catch (error) {
            if (!(error instanceof UnfillableRequest)) throw error;
          }
        }
        if (r.state === 1) await send(root + "/cancel", actor, "cancelRequest", [rid]);
        if (s.holdId === null)
          put(ctx, () => {
            s.holdId = String(r.holdId);
          });
      }
      const holdId = BigInt(s.holdId!);
      const released = ["release", "reclaim"].some(
        step => ctx.store.transactions[root + "/" + step]?.at(-1)?.state === "success",
      );
      if (!released) {
        const now = (await ledger.block()).timestamp;
        // cancelRequest itself releases a live hold. After expiry only its holder can reclaim it.
        if (!rid || !flow || now > BigInt(flow.expiry)) {
          const [amount, expiry, escrow, to] = await hold(actor, holdId);
          if (amount > 0n) {
            if (
              !isAddressEqual(escrow, requiredMarket(ctx)) ||
              (flow &&
                (!isAddressEqual(to, flow.lender) ||
                  amount !== BigInt(flow.collateral) ||
                  expiry !== BigInt(flow.expiry)))
            )
              throw new Error("Refusing to release an unrelated hold.");
            if (await readMarket<boolean>("holdInUse", [borrower, holdId]))
              throw new Error("The hold is already securing a loan.");
            if (now > expiry)
              await transact(
                ctx,
                ledger,
                root + "/reclaim",
                call(actor, ctx.desk.bill.address, billAbi, "reclaimHoldByPartition", [identifier(actor, holdId)]),
              );
            else if (!rid) await send(root + "/release", actor, "releaseUnusedHold", [holdId]);
            else throw new Error("Cancelled request still has live collateral.");
          }
        }
      }
      put(ctx, () => {
        if (flow) closeOperation(flow.id, "cancelled");
        const approved = ctx.store.approved[String(rid)];
        if (approved && approved.flow === flow?.id) approved.complete = true;
        clearOpening(actor);
      });
      return recovery();
    } catch (error) {
      throw partial(error, evidence(root));
    }
  }
  async function adjust(actor: Actor, a: Adjustment): Promise<Execution> {
    const root = prefix(a.id);
    try {
      const done = await recorded(ctx, ledger, root + "/" + a.kind);
      if (!done) {
        const amount = BigInt(a.amount);
        if (a.kind === "pay")
          await transact(
            ctx,
            ledger,
            root + "/pay",
            call(
              actor,
              ctx.desk.token.address,
              cashAbi,
              "transfer",
              [ctx.operator.account.address, toInt64(amount)],
              GAS_HTS_TRANSFER,
            ),
          );
        else if (a.kind === "repay") await repay(actor, BigInt(a.loanId!), root);
        else {
          const id = BigInt(a.loanId!),
            l = await loan(id);
          if (l.state !== 1 || !isAddressEqual(l.borrower, roleAccount(ctx, actor).address) || amount > l.principal)
            throw new Error("Top-up does not fit the actor's open loan.");
          await boundedAllowance(root + "/approve-top-up", actor, amount);
          await send(root + "/top-up", actor, "topUp", [id, amount]);
        }
      }
      put(ctx, () => {
        closeOperation(a.id, "complete");
        ctx.store.loans[actor].adjustment = null;
      });
      return evidence(root);
    } catch (error) {
      // A conclusively refused adjustment is finished. A signed or confirmed final transfer still needs reconciliation.
      const final = ctx.store.transactions[root + "/" + a.kind]?.at(-1);
      const uncertain = Object.entries(ctx.store.transactions).some(
        ([id, attempts]) => id.startsWith(root + "/") && attempts.at(-1)?.state === "signed",
      );
      if (
        !uncertain &&
        final?.state !== "success" &&
        !(error instanceof MarketExecutionError && error.pendingTransactionId)
      )
        put(ctx, () => {
          closeOperation(a.id, "cancelled");
          ctx.store.loans[actor].adjustment = null;
        });
      throw partial(error, evidence(root));
    }
  }
  async function recoverAdjustment(actor: Actor, a: Adjustment): Promise<Execution> {
    const root = prefix(a.id);
    try {
      await reconcile(root);
      const final = ctx.store.transactions[root + "/" + a.kind]?.at(-1);
      put(ctx, () => {
        closeOperation(a.id, final?.state === "success" ? "complete" : "cancelled");
        ctx.store.loans[actor].adjustment = null;
      });
      return { ...evidence(root), recovered: true };
    } catch (error) {
      throw partial(error, evidence(root));
    }
  }
  async function observe(actor: Actor, offers: readonly LenderOffer[], plan: CashPlan): Promise<PolicyInput> {
    const result = await observeMarket(
      {
        ledger,
        market: requiredMarket(ctx),
        desk: ctx.desk,
        accounts: ctx.store.accounts,
        loan: who => ctx.store.loans[who],
      },
      actor,
      offers,
      plan,
    );
    return result.input;
  }
  const inFlight = (actor: Actor) => {
    const s = ctx.store.loans[actor];
    return Boolean(s.opening || s.holdId !== null || s.requestId !== null);
  };
  async function executeAction(
    actor: Actor,
    action: Action,
    operationId?: string,
    recovery?: RecoveryCheckpoint,
  ): Promise<Execution> {
    const s = ctx.store.loans[actor];
    const passive = action.type === "wait" || action.type === "refuse";
    const op = passive ? null : { id: operationKey(actor, operationId), binding: actionBinding(action) };
    // An unlabelled wait is the owner operation's existing recovery entry point.
    const requested =
      op?.id ?? (recovery?.source || recovery?.beforeRecovery ? operationKey(actor, operationId) : undefined);
    const prior = inFlight(actor)
      ? (s.opening?.id ?? "orphan/" + actor + "/" + (s.holdId ?? s.requestId))
      : s.adjustment?.id;
    const source = recovery?.source;
    if (
      source &&
      (source === requested ||
        !["decision/", "payable/", "orphan/"].some(prefix => source.startsWith(prefix + actor + "/")))
    )
      throw Error("Invalid prior recovery source for this decision.");
    if (source && source !== prior) {
      return { ...recoveryEvidence(source), recovered: true, recoveryOf: source };
    }
    const saved = op ? ctx.store.operations[op.id] : undefined;
    if (op && saved) {
      if (saved.binding !== op.binding) throw new Error("The operation ID is bound to a different action.");
      if (!source && saved.status !== "active") return { ...evidence(prefix(op.id)), recovered: true };
    }
    if (passive && !prior) return { transactionIds: [] };
    await ledger.guard();
    const foreign = prior !== undefined && requested !== undefined && requested !== prior;
    if (prior && (passive || foreign)) {
      if (foreign && !source) recovery?.beforeRecovery?.(prior);
      try {
        const result = inFlight(actor) ? await recoverOpening(actor) : await recoverAdjustment(actor, s.adjustment!);
        return foreign ? { ...result, ...recoveryEvidence(prior), recovered: true, recoveryOf: prior } : result;
      } catch (error) {
        if (!foreign) throw error;
        const result = partial(error, recoveryEvidence(prior));
        result.recoveryOf = prior;
        throw result;
      }
    }
    if (passive || !op) return { transactionIds: [] };
    if (inFlight(actor)) return { ...(await recoverOpening(actor)), ...evidence(prefix(op.id)) };
    if (s.adjustment) return { ...(await adjust(actor, s.adjustment)), recovered: true };
    if (saved) throw new Error("The active operation has no recoverable journal entry.");
    switch (action.type) {
      case "borrow":
        return start(actor, action.quote, null, false, op, recovery?.offers);
      case "refinance":
        return start(actor, action.quote, action.loanId, false, op, recovery?.offers);
      case "request-approval":
        if ((action.proposed === "refinance") !== (action.loanId !== null))
          throw new Error("Invalid approval request for refinance.");
        return start(actor, action.quote, action.loanId, true, op);
      case "top-up":
      case "repay": {
        if (s.loanId !== String(action.loanId))
          throw new Error("The proposed action does not identify the actor's loan.");
        if (action.type === "top-up" && toInt64(action.amount) <= 0n)
          throw new Error("A top-up requires a positive amount.");
        const a: Adjustment = {
          id: op.id,
          kind: action.type,
          loanId: String(action.loanId),
          amount: String(action.amount),
        };
        put(ctx, () => {
          ctx.store.operations[a.id] = { binding: op.binding, status: "active" };
          s.adjustment = a;
        });
        return adjust(actor, a);
      }
    }
  }
  function approvalMemo(rid: bigint) {
    const memo = ctx.store.approved[String(rid)];
    if (!memo) throw new Error("No local guardian request matches this ID.");
    return memo;
  }
  return {
    chainNow: async () => (await ledger.block()).timestamp,
    observe,
    operationStatus: (actor, id) => ctx.store.operations[operationKey(actor, id)]?.status ?? "unseen",
    execute: (actor: Actor, action: Action, operationId?: string, recovery?: RecoveryCheckpoint) =>
      sequence(ctx.store, () => executeAction(actor, action, operationId, recovery)),
    approveRequest: (rid, beforeApproval) =>
      sequence(ctx.store, async () => {
        const memo = approvalMemo(rid),
          root = prefix(memo.flow),
          guardian = root + "/guardian";
        const known = await recorded(ctx, ledger, guardian);
        if (known) return known.hash;
        await ledger.guard();
        const s = ctx.store.loans[memo.actor],
          f = s.opening;
        if (!f || s.requestId !== String(rid) || f.phase !== "approval" || f.id !== memo.flow)
          throw new Error("This guardian request is no longer awaiting approval.");
        const pending = await projection(memo.actor, rid, f, false);
        if (beforeApproval) await beforeApproval(pending);
        return (await send(guardian, "guardian", "approveRequest", [rid, true])).hash;
      }),
    resumeRequest: (rid, beforeFill) =>
      sequence(ctx.store, async () => {
        const memo = approvalMemo(rid),
          root = prefix(memo.flow);
        if (memo.liquidatedOriginal)
          throw partial(
            new Error("Original loan liquidated before refinancing could settle it."),
            evidence(root + "/settle", memo.flow),
          );
        if (ctx.store.operations[memo.flow]?.status === "cancelled") return evidence(root, memo.flow);
        if (!memo.complete) {
          await ledger.guard();
          const s = ctx.store.loans[memo.actor],
            flow = s.opening;
          if (!flow || flow.id !== memo.flow || s.requestId !== String(rid))
            throw new Error("The stored guardian request is no longer pending.");
          try {
            if (
              flow.phase === "approval" &&
              !ctx.store.operations[flow.id]?.lenderDecision &&
              (await request(rid)).state === 1
            )
              await fill(memo.actor, flow, rid, undefined, beforeFill);
            else {
              const recovered = await recoverOpening(memo.actor);
              if (!memo.complete)
                throw partial(new Error("The interrupted request could not be filled and was cancelled."), recovered);
            }
          } catch (error) {
            const decision = ctx.store.operations[memo.flow]?.lenderDecision;
            throw partial(
              error,
              evidence(decision && decision.reason !== "accepted" ? root : root + "/settle", memo.flow),
            );
          }
        }
        return evidence(ctx.store.operations[memo.flow]?.status === "cancelled" ? root : root + "/settle", memo.flow);
      }),
    payBill: (actor, amount, payableId) =>
      sequence(ctx.store, async () => {
        if (!payableId?.trim()) throw new Error("A payment requires a stable payable ID.");
        if (toInt64(amount) <= 0n) throw new Error("A payable requires a positive amount.");
        await ledger.guard();
        const s = ctx.store.loans[actor];
        if (inFlight(actor)) throw new Error("Finish the actor's borrowing recovery before paying a bill.");
        const active = s.adjustment;
        const payment = "payable/" + actor + "/" + encodeURIComponent(payableId);
        if (ctx.store.payables[payment] !== undefined && ctx.store.payables[payment] !== String(amount))
          throw new Error("The payable ID already identifies a different amount.");
        if (active && (active.kind !== "pay" || active.amount !== String(amount) || active.id !== payment))
          throw new Error("The actor has another unsettled payment.");
        const a = active ?? {
          id: payment,
          kind: "pay",
          loanId: null,
          amount: String(amount),
        };
        if (!active)
          put(ctx, () => {
            ctx.store.payables[payment] = String(amount);
            s.adjustment = a;
          });
        const result = await adjust(actor, a);
        return result.transactionIds.at(-1)!;
      }),
    scheduleMarginCall: (role, id, threshold, at) =>
      sequence(ctx.store, async () => {
        await ledger.guard();
        const l = await loan(id);
        if (!lenders.some(r => r === role) || !isAddressEqual(l.lender, roleAccount(ctx, role).address))
          throw new Error("Caller is not the loan's lender.");
        const key = "margin/" + id + "/" + threshold + "/" + at;
        const known = await recorded(ctx, ledger, key);
        if (known) return known.hash;
        const head = await ledger.block(),
          minimum = await readMarket<bigint>("minNoticeSeconds", [], head.number);
        if (at < head.timestamp + minimum) throw new Error("The on-chain minimum margin-call notice has elapsed.");
        return (await send(key, role, "scheduleMarginCall", [id, threshold, at])).hash;
      }),
    liquidate: (role, id) =>
      sequence(ctx.store, async () => {
        await ledger.guard();
        const l = await loan(id);
        if (!lenders.some(r => r === role) || !isAddressEqual(l.lender, roleAccount(ctx, role).address))
          throw new Error("Caller is not the loan's lender.");
        return (await send("liquidate/" + id, role, "liquidate", [id])).hash;
      }),
  };
}
