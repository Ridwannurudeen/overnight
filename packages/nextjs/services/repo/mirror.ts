// Server-only: contract ids and EVM addresses from the mirror node.
import { MIRROR_URL } from "./constants";
import type { Address } from "viem";
import { z } from "zod/v4";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const evmCache = new Map<string, Address>();

async function mirrorJson(path: string): Promise<Record<string, unknown> | null> {
  const response = await fetch(`${MIRROR_URL}${path}`, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`The mirror node answered ${response.status}.`);
  return (await response.json()) as Record<string, unknown>;
}

/** The EVM address of a contract id such as 0.0.9213391. */
export async function contractEvmAddress(contractId: string): Promise<Address> {
  const cached = evmCache.get(contractId);
  if (cached) return cached;
  const body = await mirrorJson(`/api/v1/contracts/${contractId}`);
  const evm = body?.evm_address;
  if (typeof evm !== "string") throw new Error(`The mirror node has no contract ${contractId}.`);
  evmCache.set(contractId, evm as Address);
  return evm as Address;
}

/**
 * The id behind an EVM address. A fresh contract or account takes a few seconds to reach the mirror node,
 * so this waits for it.
 */
export async function entityId(
  kind: "contracts" | "accounts",
  evmAddress: string,
  waitMs = 30_000,
): Promise<string | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const body = await mirrorJson(`/api/v1/${kind}/${evmAddress}`);
      const id = kind === "contracts" ? body?.contract_id : body?.account;
      if (typeof id === "string") return id;
    } catch {
      // keep waiting: the mirror node lags the relay
    }
    if (Date.now() >= deadline) return null;
    await sleep(2_000);
  }
}

/** The raw return value of a contract call, from the mirror node, for when a receipt carries no event for it. */
export async function contractCallResult(txHash: string, waitMs = 30_000): Promise<`0x${string}` | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const body = await mirrorJson(`/api/v1/contracts/results/${txHash}`);
      const result = body?.call_result;
      if (typeof result === "string" && result.length > 2) return result as `0x${string}`;
    } catch {
      // keep waiting: the mirror node lags the relay
    }
    if (Date.now() >= deadline) return null;
    await sleep(2_000);
  }
}

/** Match the Ethereum result to its parent consensus record. Mirror fees are charged in tinybars. */
export async function transactionFee(hash: string, fetcher: typeof fetch = fetch): Promise<bigint | null> {
  const options = { cache: "no-store" as const, signal: AbortSignal.timeout(8_000) };
  try {
    const result = await fetcher(MIRROR_URL + "/api/v1/contracts/results/" + hash, options);
    if (!result.ok) return null;
    const ref = z
      .object({ hash: z.string(), timestamp: z.string().regex(/^\d+\.\d{1,9}$/) })
      .parse(await result.json());
    if (ref.hash.toLowerCase() !== hash.toLowerCase()) return null;
    const response = await fetcher(MIRROR_URL + "/api/v1/transactions?timestamp=" + ref.timestamp, options);
    if (!response.ok) return null;
    const body = z
      .object({
        transactions: z.array(
          z.object({
            consensus_timestamp: z.string(),
            nonce: z.number(),
            name: z.string().optional(),
            charged_tx_fee: z.number().int().nonnegative().safe(),
          }),
        ),
      })
      .parse(await response.json());
    const rows = body.transactions.filter(
      t => t.consensus_timestamp === ref.timestamp && t.nonce === 0 && t.name === "ETHEREUMTRANSACTION",
    );
    return rows.length === 1 ? BigInt(rows[0].charged_tx_fee) * 10_000_000_000n : null;
  } catch {
    return null; // Fee metadata can lag a confirmed receipt. The report keeps this separate from zero fees.
  }
}
