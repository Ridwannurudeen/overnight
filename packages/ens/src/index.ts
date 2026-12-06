import { BaseError, BlockNotFoundError, HttpRequestError, InvalidInputRpcError, RpcRequestError, TimeoutError, decodeAbiParameters, decodeFunctionResult, encodeFunctionData, hexToBytes, isAddressEqual } from "viem";
import { namehash } from "viem/ens";
import { factoryAbi, registryAbi } from "./abis.js";
import { deployment, factoryDeploymentBlock } from "./deployment.js";
import { addressQuery, locate, profileAbi, reader, resolveCalls, verifyDeployment, type Reader } from "./chain.js";
import { readConsent } from "./consent-chain.js";
import { createAccountChainReader, type AccountChainReader } from "./consent.js";
import { endpointProtocols, hederaAccountCoinType, hederaTestnetCoinType, keys, normalizedName, nonzeroAddress, parseRecords, type LenderTerms } from "./records.js";

export type { LenderRecords, LenderTerms } from "./records.js";
export { recordPrefix } from "./records.js";
export interface DiscoveryResult {
  lenders: LenderTerms[];
  rejected: { name: string; reason: string }[];
}

function discoveryErrorKind(error: unknown) {
  if (!(error instanceof BaseError)) return "snapshot";
  const request = error.walk(cause => cause instanceof RpcRequestError || cause instanceof HttpRequestError || cause instanceof TimeoutError);
  if (request instanceof HttpRequestError || request instanceof TimeoutError ||
      (request instanceof RpcRequestError && request.status !== undefined && (request.status < 200 || request.status >= 300))) return "provider";
  if (error.walk(cause => cause instanceof BlockNotFoundError ||
      (cause instanceof InvalidInputRpcError && cause.code === -32000 && cause.details.trim().toLowerCase() === "header not found"))) return "missing-header";
  if (request instanceof RpcRequestError) {
    const revert = request.code === 3 || ([-32000, -32603].includes(request.code) &&
      /^execution reverted(?:$|:)/i.test(request.details) && typeof request.data === "string" && /^0x[0-9a-f]*$/i.test(request.data));
    if (!revert) return "provider";
  }
  return "snapshot";
}

export async function discoverLenders(parentInput: string, options: { rpcUrl?: string; accountChain?: AccountChainReader } = {}): Promise<DiscoveryResult> {
  const accountChain = options.accountChain ?? createAccountChainReader();
  const parent = normalizedName(parentInput);
  const client = reader(options.rpcUrl);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const head = await client.getBlock({ blockTag: "latest" });
      if (typeof head.number !== "bigint" || head.number < 0n || !/^0x[\da-f]{64}$/i.test(head.hash ?? "")) continue;
      const scan = await discoverAtBlock(client, parent, head.number, accountChain, head.timestamp).then(
        result => ({ result }),
        (error: unknown) => {
          if (discoveryErrorKind(error) !== "snapshot") throw error;
          return { error };
        },
      );
      const canonical = await client.getBlock({ blockNumber: head.number });
      if (canonical.number !== head.number || canonical.hash !== head.hash) continue;
      if ("error" in scan) throw scan.error;
      return scan.result;
    } catch (error) {
      if (discoveryErrorKind(error) !== "missing-header") throw error;
    }
  }
  throw new Error("Discovery snapshot changed in three consecutive attempts");
}

export async function discoverAtBlock(client: Reader, parent: string, blockNumber: bigint, accountChain?: AccountChainReader, blockTimestamp?: bigint): Promise<DiscoveryResult> {
  await verifyDeployment(client, blockNumber);
  const entry = await locate(client, parent, blockNumber);
  const registry = nonzeroAddress(await client.readContract({ address: entry.registry, abi: registryAbi, functionName: "getSubregistry", args: [entry.label], blockNumber }), "parent subregistry");
  if (!await client.getCode({ address: registry, blockNumber })) throw new Error("Parent subregistry has no code");
  let first: bigint | undefined;
  for (let end = blockNumber; end >= factoryDeploymentBlock;) {
    const start = end - 999n > factoryDeploymentBlock ? end - 999n : factoryDeploymentBlock;
    const deployments = await client.getContractEvents({ address: deployment.factory, abi: factoryAbi, eventName: "ProxyDeployed", args: { proxyAddress: registry }, fromBlock: start, toBlock: end, strict: true });
    if (deployments.length) {
      first = deployments[0].blockNumber;
      break;
    }
    end = start - 1n;
  }
  if (first === undefined) throw new Error("Parent subregistry was not deployed by the pinned ENSv2 factory");
  const candidates = new Set<string>();
  for (let fromBlock = first; fromBlock <= blockNumber; fromBlock += 1000n) {
    const toBlock = fromBlock + 999n < blockNumber ? fromBlock + 999n : blockNumber;
    const logs = await client.getContractEvents({ address: registry, abi: registryAbi, eventName: "LabelRegistered", fromBlock, toBlock, strict: true });
    for (const log of logs) candidates.add(log.args.label);
  }
  const result: DiscoveryResult = { lenders: [], rejected: [] };
  for (const label of [...candidates].sort()) {
    const name = `${label}.${parent}`;
    try {
      if (label.includes(".") || normalizedName(name) !== name) throw new Error("Noncanonical lender label");
      const lender = await locate(client, name, blockNumber);
      const resolver = nonzeroAddress(await client.readContract({ address: registry, abi: registryAbi, functionName: "getResolver", args: [label], blockNumber }), "lender resolver");
      if (!isAddressEqual(lender.registry, registry)) throw new Error("Lender is outside the parent subregistry");
      const textKeys = [...Object.values(keys), ...endpointProtocols.map(protocol => `agent-endpoint[${protocol}]`)];
      const calls = [addressQuery(name), addressQuery(name, hederaAccountCoinType), addressQuery(name, hederaTestnetCoinType), ...textKeys.map(key => encodeFunctionData({ abi: profileAbi, functionName: "text", args: [namehash(name), key] }))];
      calls.push(encodeFunctionData({ abi: profileAbi, functionName: "hasAddr", args: [namehash(name), hederaTestnetCoinType] }));
      const resolved = await resolveCalls(client, name, calls, blockNumber);
      if (!isAddressEqual(resolved.resolver, resolver)) throw new Error("Name resolves through an unexpected resolver");
      if (resolved.results.length !== calls.length) throw new Error("Incomplete resolver response");
      if (!decodeFunctionResult({ abi: profileAbi, functionName: "hasAddr", data: resolved.results[resolved.results.length - 1] })) throw new Error("Missing explicit Hedera testnet lending contract address record");
      const account = nonzeroAddress(decodeFunctionResult({ abi: profileAbi, functionName: "addr", args: [namehash(name)], data: resolved.results[0] }), "lender ETH address");
      const nativeAddress = decodeFunctionResult({ abi: profileAbi, functionName: "addr", args: [namehash(name), hederaAccountCoinType], data: resolved.results[1] });
      const contractAddress = decodeFunctionResult({ abi: profileAbi, functionName: "addr", args: [namehash(name), hederaTestnetCoinType], data: resolved.results[2] });
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      const texts = Object.fromEntries(textKeys.map((key, index) => {
        const [bytes] = decodeAbiParameters([{ type: "bytes" }], resolved.results[index + 3]);
        try { return [key, decoder.decode(hexToBytes(bytes))]; }
        catch { throw new Error(`Invalid UTF-8 in text record: ${key}`); }
      }));
      const records = parseRecords(texts, nativeAddress, contractAddress);
      const consent = accountChain ? await readConsent(client, name, account, blockNumber, accountChain, blockTimestamp) : undefined;
      result.lenders.push({ name, account, resolver, ...records, ...(consent && consent.status !== "unobserved" ? { consent: consent.status } : {}), ...(consent?.status === "invalid" || consent?.status === "unobserved" ? { consentReason: consent.reason } : {}) });
    } catch (error) {
      if (discoveryErrorKind(error) !== "snapshot") throw error;
      result.rejected.push({ name, reason: error instanceof BaseError ? error.shortMessage : error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}
