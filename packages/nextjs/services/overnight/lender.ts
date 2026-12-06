import { type Lender, lenders } from "./params";
import { recordProblem } from "./policy";
import type { LenderOffer, OfferRecords } from "./types";
import { type Address, isAddressEqual } from "viem";
import { z } from "zod/v4";

const reasons = ["accepted", "terms-unavailable", "floor-too-high", "rate-too-low"] as const;
export const lenderDecisionSchema = z.strictObject({
  signer: z.enum(lenders),
  name: z.string().max(512).nullable(),
  requestedFloorBps: z.string().regex(/^\d+$/),
  reason: z.enum(reasons),
  rateBps: z.string().regex(/^\d+$/).nullable(),
});
export type LenderDecision = z.infer<typeof lenderDecisionSchema>;
export class LenderRefusal extends Error {}
type RequestTerms = { maxRateBps: bigint; thresholdFloorBps: bigint };

export function lenderAccepts(terms: Pick<OfferRecords, "rateBps" | "callFloorBps"> | null, request: RequestTerms) {
  if (
    !terms ||
    terms.callFloorBps <= 0n ||
    terms.callFloorBps > 10_000n ||
    terms.rateBps < 0n ||
    terms.rateBps > 5_000n
  )
    return { reason: "terms-unavailable" } as const;
  if (request.thresholdFloorBps > terms.callFloorBps) return { reason: "floor-too-high" } as const;
  if (request.maxRateBps < terms.rateBps) return { reason: "rate-too-low" } as const;
  return { reason: "accepted", rateBps: terms.rateBps } as const;
}

export function signingTerms(
  offers: readonly LenderOffer[],
  signer: Lender,
  address: Address,
  market: Address,
  request: RequestTerms,
  parent: string | null,
): LenderDecision {
  const named = parent ? offers.filter(o => o.name === signer + "." + parent) : [];
  const own = named.length === 1 ? named[0] : null;
  const r = own?.records;
  const terms =
    own &&
    !recordProblem(own) &&
    r &&
    isAddressEqual(own.resolvedLender!, address) &&
    isAddressEqual(r.lender, address) &&
    isAddressEqual(r.market, market)
      ? r
      : null;
  const result = lenderAccepts(terms, request);
  return {
    signer,
    name: own?.name ?? null,
    requestedFloorBps: String(request.thresholdFloorBps),
    reason: result.reason,
    rateBps: result.reason === "accepted" ? String(result.rateBps) : null,
  };
}
