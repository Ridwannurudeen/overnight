import {
  concat,
  getAddress,
  isAddress,
  size,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { normalize } from "viem/ens";

export const recordPrefix = "xyz.gudman.overnight";
export const keys = {
  rateBps: `${recordPrefix}.rate-bps`,
  haircutBps: `${recordPrefix}.haircut-bps`,
  liquidationThresholdBps: `${recordPrefix}.threshold-bps`,
  callFloorBps: `${recordPrefix}.call-floor-bps`,
  maxPrincipalCents: `${recordPrefix}.max-principal-cents`,
  maxTermDays: `${recordPrefix}.max-term-days`,
  repaymentPreference: `${recordPrefix}.repayment-preference`,
  notice: "notice",
  agentContext: "agent-context",
} as const;

export const endpointProtocols = ["a2a", "mcp", "web"] as const;
export const hederaAccountCoinType = 3030n;
export const hederaTestnetCoinType = 2147483944n;

export interface LenderRecords {
  rateBps: number;
  haircutBps: number;
  liquidationThresholdBps: number;
  callFloorBps: number;
  maxPrincipalCents: bigint;
  maxTermDays: number;
  repaymentPreference: string;
  hederaAccountId: string;
  lendingContract: Address;
  notice: string;
  agentContext: string;
  agentEndpoints?: Partial<Record<(typeof endpointProtocols)[number], string>>;
}

export interface LenderTerms extends LenderRecords {
  name: string;
  account: Address;
  resolver: Address;
  consent?: "valid" | "missing" | "invalid";
  consentReason?: string;
}

export function normalizedName(value: string): string {
  const name = normalize(value);
  if (!name.endsWith(".eth") || name.split(".").length < 2) {
    throw new Error("Expected an ENS .eth name");
  }
  return name;
}

export function encodeHederaAccount(value: string): Hex {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) {
    throw new Error(
      "hederaAccountId must be a canonical numeric shard.realm.account",
    );
  }
  const [shard, realm, account] = value.split(".").map(BigInt);
  if (
    shard > 0xffffffffn ||
    realm > 0xffffffffffffffffn ||
    account > 0xffffffffffffffffn ||
    account === 0n
  ) {
    throw new Error("hederaAccountId is outside the supported numeric range");
  }
  return concat([
    toHex(shard, { size: 4 }),
    toHex(realm, { size: 8 }),
    toHex(account, { size: 8 }),
  ]);
}

export function decodeHederaAccount(value: Hex): string {
  if (size(value) !== 20)
    throw new Error(
      "Missing or malformed Hedera account address record (coin type 3030)",
    );
  const id = `${BigInt(`0x${value.slice(2, 10)}`)}.${BigInt(`0x${value.slice(10, 26)}`)}.${BigInt(`0x${value.slice(26)}`)}`;
  encodeHederaAccount(id);
  return id;
}

export function nonzeroAddress(value: string, field: string): Address {
  if (!isAddress(value) || BigInt(value) === 0n)
    throw new Error(`Missing or malformed ${field}`);
  return getAddress(value);
}

export function parseRecords(
  texts: Record<string, string>,
  nativeAddress: Hex,
  contractAddress: Hex,
): LenderRecords {
  const required = (key: string, byteLimit: number): string => {
    const value = texts[key];
    if (value !== undefined && Buffer.byteLength(value, "utf8") > byteLimit)
      throw new Error(`Text record exceeds ${byteLimit} bytes: ${key}`);
    if (!value?.trim()) throw new Error(`Missing required text record: ${key}`);
    return value;
  };
  const integer = (key: string): bigint => {
    const value = required(key, 30);
    if (!/^(0|[1-9]\d*)$/.test(value))
      throw new Error(`Malformed unsigned integer: ${key}`);
    return BigInt(value);
  };
  const safeInteger = (
    key: string,
    minimum: bigint,
    maximum = BigInt(Number.MAX_SAFE_INTEGER),
  ): number => {
    const value = integer(key);
    if (value < minimum || value > maximum)
      throw new Error(`Out-of-range integer: ${key}`);
    return Number(value);
  };
  const maxPrincipalCents = integer(keys.maxPrincipalCents);
  if (maxPrincipalCents === 0n)
    throw new Error(`Out-of-range integer: ${keys.maxPrincipalCents}`);
  const agentEndpoints: LenderRecords["agentEndpoints"] = {};
  for (const protocol of endpointProtocols) {
    const key = `agent-endpoint[${protocol}]`;
    const value = texts[key];
    if (!value) continue;
    if (Buffer.byteLength(value, "utf8") > 512)
      throw new Error(`Endpoint exceeds 512 bytes: ${key}`);
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`Malformed endpoint URL: ${key}`);
    }
    if (!["https:", "http:", "ipfs:"].includes(url.protocol) || !url.hostname) {
      throw new Error(`Unsupported endpoint URL: ${key}`);
    }
    agentEndpoints[protocol] = value;
  }
  const liquidationThresholdBps = safeInteger(
    keys.liquidationThresholdBps,
    1n,
    10000n,
  );
  const callFloorBps =
    texts[keys.callFloorBps] === undefined || texts[keys.callFloorBps] === ""
      ? liquidationThresholdBps
      : safeInteger(keys.callFloorBps, 1n, BigInt(liquidationThresholdBps));
  return {
    rateBps: safeInteger(keys.rateBps, 0n),
    haircutBps: safeInteger(keys.haircutBps, 0n, 10000n),
    liquidationThresholdBps,
    callFloorBps,
    maxPrincipalCents,
    maxTermDays: safeInteger(keys.maxTermDays, 1n),
    repaymentPreference: required(keys.repaymentPreference, 200),
    hederaAccountId: decodeHederaAccount(nativeAddress),
    lendingContract: nonzeroAddress(
      contractAddress,
      "Hedera testnet lending contract address record (coin type 2147483944)",
    ),
    notice: required(keys.notice, 2000),
    agentContext: required(keys.agentContext, 1000),
    agentEndpoints,
  };
}

export function textRecords(records: LenderRecords): Record<string, string> {
  const texts: Record<string, string> = {};
  for (const field of Object.keys(keys) as (keyof typeof keys)[]) {
    texts[keys[field]] = String(records[field]);
  }
  for (const protocol of endpointProtocols) {
    const value = records.agentEndpoints?.[protocol];
    if (value !== undefined) texts[`agent-endpoint[${protocol}]`] = value;
  }
  parseRecords(
    texts,
    encodeHederaAccount(records.hederaAccountId),
    records.lendingContract,
  );
  return texts;
}
