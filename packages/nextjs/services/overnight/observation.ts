import { billAbi, cashAbi, feedAbi } from "../repo/abi";
import { getPublicClient } from "../repo/clients";
import { PARTITION } from "../repo/constants";
import { read, withReadRetry } from "../repo/rpc";
import { overnightRepoAbi } from "./abi";
import { evidenceJson } from "./audit-wire";
import type { Ledger } from "./ledger";
import { readChainOfferAt } from "./offers";
import { type Actor, type CashPlan, lenders } from "./params";
import { verificationProblem } from "./policy";
import type { Account, MarketDesk, Store } from "./store";
import type { Assessment, LenderOffer, PolicyInput } from "./types";
import { type Abi, type Address, type ContractFunctionReturnType, isAddress, isAddressEqual, zeroAddress } from "viem";

type Loan = ContractFunctionReturnType<typeof overnightRepoAbi, "view", "getLoan">;
type Position = ContractFunctionReturnType<typeof overnightRepoAbi, "view", "position">;
type Mandate = ContractFunctionReturnType<typeof overnightRepoAbi, "view", "mandates">;
type ReadLedger = Pick<Ledger, "block" | "read">;
export interface ObservationSource {
  ledger: ReadLedger;
  market: Address;
  desk: Pick<MarketDesk, "bill" | "token" | "feed">;
  feed: Address | null;
  accounts: readonly Pick<Account, "address" | "role">[];
  loan(actor: Actor): {
    lenderName: string | null;
    loanId: string | null;
    requestId: string | null;
    holdId: string | null;
    opening: { id: string; phase: NonNullable<Store["loans"]["agent"]["opening"]>["phase"] } | null;
  };
}
export type Observation = {
  input: PolicyInput;
  block: bigint;
  status: "No open loan" | "Open" | "Repaid" | "Liquidated";
  loanId: string | null;
  requestId: string | null;
};

export class MarketObservationChangedError extends Error {
  constructor() {
    super("The loan or cash plan changed while selecting the observation block. Retry the observation.");
  }
}

export class MarketObservationPendingError extends Error {
  constructor(
    readonly actor: Actor,
    readonly phase: "filling" | "settling",
  ) {
    super("The " + actor + " loan is " + phase + ". Retry the observation after transaction recovery.");
    this.name = "MarketObservationPendingError";
  }
}

export async function view<T>(
  ledger: Pick<Ledger, "read">,
  to: Address,
  abi: Abi,
  name: string,
  args: readonly unknown[] = [],
  blockNumber?: bigint,
): Promise<T> {
  return (await ledger.read(to, abi, name, args, blockNumber)) as T;
}

export function readLedger(): ReadLedger {
  const client = getPublicClient();
  return {
    block: async () => {
      const block = await withReadRetry(() => client.getBlock({ blockTag: "latest" }));
      return { number: block.number, timestamp: block.timestamp };
    },
    read: (to, abi, name, args = [], blockNumber, account) =>
      blockNumber === undefined && account === undefined
        ? read(to, abi, name, args)
        : withReadRetry(() =>
            client.readContract({ address: to, abi, functionName: name, args, blockNumber, account }),
          ),
  };
}

export async function observeMarket(
  source: ObservationSource,
  actor: Actor,
  offers: readonly LenderOffer[],
  plan: CashPlan | (() => CashPlan),
): Promise<Observation> {
  const { ledger, market, desk } = source;
  const readMarket = <T>(name: string, args: readonly unknown[] = [], block?: bigint) =>
    view<T>(ledger, market, overnightRepoAbi, name, args, block);
  const currentReference = () => {
    const { loanId, lenderName, requestId, holdId, opening } = source.loan(actor);
    const phase = opening?.phase;
    if (phase === "filling" || phase === "settling") throw new MarketObservationPendingError(actor, phase);
    const cashPlan = typeof plan === "function" ? plan() : plan;
    return {
      loanId,
      lenderName,
      requestId,
      cashPlan,
      version: evidenceJson([loanId, lenderName, requestId, holdId, opening?.id, phase, cashPlan]),
    };
  };
  let reference = currentReference();
  let head = await ledger.block();
  const selected = currentReference();
  if (selected.version !== reference.version) {
    reference = selected;
    head = await ledger.block();
    if (currentReference().version !== reference.version) throw new MarketObservationChangedError();
  }
  const { loanId: id, requestId } = reference;
  const block = head.number;
  if (
    !source.feed ||
    isAddressEqual(source.feed, desk.feed.address) ||
    !isAddressEqual(await readMarket<Address>("feed", [], block), source.feed)
  )
    throw Error("The market price feed differs from the configured Overnight feed.");
  const borrower = source.accounts.find(account => account.role === actor)?.address;
  if (!borrower) throw Error("Borrower account is missing.");
  const candidates = [
    ...source.accounts.filter(a => lenders.some(l => l === a.role)).map(a => a.address),
    ...offers.flatMap(o => (o.resolvedLender && isAddress(o.resolvedLender) ? [o.resolvedLender] : [])),
  ];
  const unique = [...new Map(candidates.map(a => [a.toLowerCase(), a])).values()];
  const [
    secondsPerDay,
    cashScale,
    maxAge,
    decimals,
    round,
    cash,
    freeBills,
    outstandingPrincipal,
    m,
    permissions,
    currentOffers,
  ] = await Promise.all([
    readMarket<bigint>("secondsPerDay", [], block),
    readMarket<bigint>("cashScale", [], block),
    readMarket<bigint>("maxPriceAge", [], block),
    readMarket<number>("feedDecimals", [], block),
    view<readonly [bigint, bigint, bigint, bigint, bigint]>(ledger, source.feed, feedAbi, "latestRoundData", [], block),
    view<bigint>(ledger, desk.token.address, cashAbi, "balanceOf", [borrower], block),
    view<bigint>(ledger, desk.bill.address, billAbi, "balanceOf", [borrower], block),
    readMarket<bigint>("outstandingPrincipal", [borrower], block),
    readMarket<Mandate>("mandates", [borrower], block),
    Promise.all(unique.map(lender => readMarket<boolean>("lenderAllowed", [borrower, lender], block))),
    Promise.all(
      offers.map(async (offer): Promise<LenderOffer> => {
        const lender = offer.resolvedLender;
        if (!lender || !isAddress(lender)) return { ...offer, chain: null };
        try {
          return {
            ...offer,
            chain: await readChainOfferAt(market, desk.token.address, lender, block, ledger.read),
          };
        } catch {
          return { ...offer, chain: null };
        }
      }),
    ),
  ]);
  const mandate = {
    guardian: isAddressEqual(m[0], zeroAddress) ? null : m[0],
    principalCap: m[1],
    maxRateBps: m[2],
    approvalAbove: m[3],
    allowedLenders: unique.filter((_, i) => permissions[i]),
  };
  const answer = round[1],
    value8 = decimals <= 8 ? answer * 10n ** BigInt(8 - decimals) : answer / 10n ** BigInt(decimals - 8);
  const input: PolicyInput = {
    ...reference.cashPlan,
    now: head.timestamp,
    market,
    borrower,
    secondsPerDay,
    cashScale,
    price: { value8, updatedAt: round[3], maxAge },
    cash,
    freeBills,
    outstandingPrincipal,
    mandate,
    offers: currentOffers,
    loan: null,
  };
  let status: Observation["status"] = "No open loan";
  if (id !== null) {
    const [l, p] = await Promise.all([
      readMarket<Loan>("getLoan", [BigInt(id)], block),
      readMarket<Position>("position", [BigInt(id)], block),
    ]);
    if (!l.state || p.state !== l.state || !isAddressEqual(l.borrower, borrower))
      throw new Error("The stored loan cannot be verified for this actor.");
    status = l.state === 1 ? "Open" : l.state === 2 ? "Repaid" : "Liquidated";
    if (l.state === 1) {
      const matching = currentOffers.filter(
        o =>
          o.resolvedLender &&
          isAddress(o.resolvedLender) &&
          isAddressEqual(o.resolvedLender, l.lender) &&
          !verificationProblem(input, o),
      );
      const assessment: Assessment =
        matching.length === 1 && matching[0].name === reference.lenderName
          ? matching[0].assessment
          : { status: "parse-error", reason: "lender not verifiable" };
      input.loan = {
        id: BigInt(id),
        lender: l.lender,
        collateral: l.collateral,
        principal: l.principal,
        rateBps: l.repoRateBps,
        openedAt: l.openedAt,
        termDays: l.termDays,
        accrued: l.accrued,
        accruedDay: l.accruedDay,
        liquidationThresholdBps: p.liquidationThresholdBps,
        floorBps: l.thresholdFloorBps,
        pendingThreshold:
          p.thresholdEffectiveAt > head.timestamp
            ? { thresholdBps: p.pendingThresholdBps, effectiveAt: p.thresholdEffectiveAt }
            : null,
        assessment,
      };
    }
  }
  return { input, block, status, loanId: id, requestId };
}

export async function observePosition(
  source: ObservationSource,
  actor: Actor,
  offers: readonly LenderOffer[],
  plan: CashPlan | (() => CashPlan),
) {
  const observation = await observeMarket(source, actor, offers, plan);
  const heldBills = await view<bigint>(
    source.ledger,
    source.desk.bill.address,
    billAbi,
    "getHeldAmountForByPartition",
    [PARTITION, observation.input.borrower],
    observation.block,
  ).catch(() => null);
  return { ...observation, heldBills };
}
