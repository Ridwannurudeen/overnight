import type { DiscoveryResult } from "../../../ens/src/index";
import { cashAbi } from "../repo/abi";
import { getPublicClient } from "../repo/clients";
import type { NoticeCache } from "./notices";
import type { LenderOffer } from "./types";
import { type Address, type PublicClient, isAddress, parseAbi } from "viem";

export { discoverLenders } from "../../../ens/src/index";

export type OfferSources = {
  discover(parent: string): Promise<DiscoveryResult>;
  chain(lender: Address): Promise<NonNullable<LenderOffer["chain"]> | null>;
  notices: NoticeCache;
};
export type LoadedOffers = {
  offers: LenderOffer[];
  rejected: { name: string; reason: string }[];
  notices: Record<string, string>;
};

const lenderTermsAbi = parseAbi([
  "function lenderTerms(address lender) view returns (uint256 haircutBps, uint256 liquidationThresholdBps, bool published)",
]);

export function createChainOfferReader(
  market: Address,
  cash: Address,
  client: Pick<PublicClient, "getBlockNumber" | "readContract"> = getPublicClient(),
): OfferSources["chain"] {
  return async lender => {
    const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
    const [terms, availableCash] = await Promise.all([
      client.readContract({
        address: market,
        abi: lenderTermsAbi,
        functionName: "lenderTerms",
        args: [lender],
        blockNumber,
      }),
      client.readContract({ address: cash, abi: cashAbi, functionName: "balanceOf", args: [lender], blockNumber }),
    ]);
    return {
      market,
      lender,
      published: terms[2],
      haircutBps: terms[0],
      liquidationThresholdBps: terms[1],
      availableCash,
    };
  };
}

export async function loadOffers(
  sources: OfferSources,
  parent: string,
  market: Address,
  cashDecimals: number,
  now: bigint,
): Promise<LoadedOffers> {
  if (!Number.isInteger(cashDecimals) || cashDecimals < 2 || cashDecimals > 8)
    throw new Error("Cash decimals must be an integer from 2 to 8.");
  if (!isAddress(market) || BigInt(market) === 0n) throw new Error("Market address is invalid.");
  const result = await sources.discover(parent);
  const loaded: LoadedOffers = { offers: [], rejected: result.rejected, notices: {} };
  for (const lender of result.lenders) {
    let chain: LenderOffer["chain"];
    try {
      chain = await sources.chain(lender.account);
    } catch {
      chain = null;
    }
    loaded.notices[lender.name] = lender.notice;
    loaded.offers.push({
      name: lender.name,
      resolvedLender: lender.account,
      records: {
        market: lender.lendingContract,
        lender: lender.account,
        rateBps: BigInt(lender.rateBps),
        haircutBps: BigInt(lender.haircutBps),
        liquidationThresholdBps: BigInt(lender.liquidationThresholdBps),
        maxPrincipal: lender.maxPrincipalCents * 10n ** BigInt(cashDecimals - 2),
        maxTermDays: BigInt(lender.maxTermDays),
      },
      chain,
      assessment: await sources.notices.assess(lender.notice, now),
    });
  }
  return loaded;
}
