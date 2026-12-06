import type { DiscoveryResult } from "../../../ens/src/index";
import { cashAbi } from "../repo/abi";
import { getPublicClient } from "../repo/clients";
import { safeDiscoveryRejection } from "./discovery-reasons";
import type { Ledger } from "./ledger";
import type { NoticeCache } from "./notices";
import type { LenderOffer } from "./types";
import { type Address, type PublicClient, isAddress, isAddressEqual, parseAbi } from "viem";
import { z } from "zod/v4";

export type OfferSources = {
  discover(parent: string): Promise<DiscoveryResult>;
  chain(lender: Address): Promise<NonNullable<LenderOffer["chain"]> | null>;
  notices: NoticeCache;
  beta?: { address?: Address; accountId?: string | null; mirror(address: Address): Promise<unknown> };
};
export type LoadedOffers = {
  offers: LenderOffer[];
  rejected: { name: string; reason: string }[];
  notices: Record<string, string>;
};

const lenderTermsAbi = parseAbi([
  "function lenderTerms(address lender) view returns (uint256 haircutBps, uint256 liquidationThresholdBps, bool published)",
]);

export async function readChainOfferAt(
  market: Address,
  cash: Address,
  lender: Address,
  block: bigint,
  read: Ledger["read"],
): Promise<NonNullable<LenderOffer["chain"]>> {
  const [terms, availableCash] = await Promise.all([
    read(market, lenderTermsAbi, "lenderTerms", [lender], block),
    read(cash, cashAbi, "balanceOf", [lender], block),
  ]);
  const [haircutBps, liquidationThresholdBps, published] = terms as readonly [bigint, bigint, boolean];
  return { market, lender, haircutBps, liquidationThresholdBps, published, availableCash: availableCash as bigint };
}

export function createChainOfferReader(
  market: Address,
  cash: Address,
  client: Pick<PublicClient, "getBlockNumber" | "readContract"> = getPublicClient(),
): OfferSources["chain"] {
  return async lender => {
    const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
    return readChainOfferAt(market, cash, lender, blockNumber, (address, abi, functionName, args, blockNumber) =>
      client.readContract({ address, abi, functionName, args, blockNumber }),
    );
  };
}

const mirrorAccount = z.object({
  account: z.string(),
  evm_address: z.custom<Address>(a => typeof a === "string" && isAddress(a)),
});

export async function loadOffers(
  sources: OfferSources,
  parent: string,
  market: Address,
  cashDecimals: number,
  now: bigint,
  historical = false,
): Promise<LoadedOffers> {
  if (!Number.isInteger(cashDecimals) || cashDecimals < 2 || cashDecimals > 8)
    throw new Error("Cash decimals must be an integer from 2 to 8.");
  if (!isAddress(market) || BigInt(market) === 0n) throw new Error("Market address is invalid.");
  const result = await sources.discover(parent);
  const loaded: LoadedOffers = { offers: [], rejected: result.rejected.map(safeDiscoveryRejection), notices: {} };
  const betaName = "beta." + parent;
  for (const lender of result.lenders) {
    if (sources.beta && lender.name === betaName) {
      const { address, accountId, mirror } = sources.beta;
      let matches = false;
      if (
        address &&
        accountId &&
        isAddressEqual(lender.account, address) &&
        lender.hederaAccountId === accountId &&
        isAddressEqual(lender.lendingContract, market) &&
        result.lenders.filter(row => row.name === betaName).length === 1
      ) {
        const row = mirrorAccount.safeParse(await mirror(address).catch(() => null));
        matches = row.success && row.data.account === accountId && isAddressEqual(row.data.evm_address, address);
      }
      if (!matches) {
        loaded.rejected.push({
          name: lender.name,
          reason: "Beta ENS and Hedera account identities could not be verified.",
        });
        continue;
      }
    }
    if (!lender.consent && !historical) {
      loaded.rejected.push({ name: lender.name, reason: lender.consentReason ?? "The lender's consent was not observed." });
      continue;
    }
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
        callFloorBps: BigInt(lender.callFloorBps),
        maxPrincipal: lender.maxPrincipalCents * 10n ** BigInt(cashDecimals - 2),
        maxTermDays: BigInt(lender.maxTermDays),
      },
      chain,
      assessment: await sources.notices.assess(lender.notice, now),
      ...(lender.consent
        ? { consent: { status: lender.consent, ...(lender.consentReason ? { reason: lender.consentReason } : {}) } }
        : {}),
    });
  }
  return loaded;
}
