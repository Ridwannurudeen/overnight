import {
  BaseError, ContractFunctionRevertedError, createPublicClient, decodeFunctionResult, encodeFunctionData, http, isAddressEqual,
  parseAbi, toHex, zeroAddress, zeroHash,
  type Account, type Address, type Hex, type PublicClient, type Transport, type WalletClient,
} from "viem";
import { labelhash, namehash, packetToBytes } from "viem/ens";
import { sepolia } from "viem/chains";
import { factoryAbi, registrarAbi, registryAbi, resolverAbi, tokenAbi, universalAbi } from "./abis.js";
import { deployment } from "./deployment.js";
import { encodeHederaAccount, hederaAccountCoinType, hederaTestnetCoinType, normalizedName, nonzeroAddress, textRecords, type LenderRecords } from "./records.js";

export type Reader = PublicClient<Transport, typeof sepolia>;
export type Writer = WalletClient<Transport, typeof sepolia, Account>;
export const editRoles = 0x11n;
export const allRoles = BigInt(`0x${"1".repeat(64)}`);
export const profileAbi = parseAbi([
  "function text(bytes32 node, string key) view returns (string)",
  "function addr(bytes32 node) view returns (address)",
  "function addr(bytes32 node, uint256 coinType) view returns (bytes)",
  "function hasAddr(bytes32 node, uint256 coinType) view returns (bool)",
]);

export function reader(rpcUrl = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com"): Reader {
  return createPublicClient({ chain: sepolia, transport: http(rpcUrl), cacheTime: 0, pollingInterval: 250 });
}

export const dnsName = (name: string): Hex => toHex(packetToBytes(name));

export async function verifyDeployment(client: Reader, blockNumber?: bigint): Promise<void> {
  if (await client.getChainId() !== sepolia.id) throw new Error("Expected Sepolia chain ID 11155111");
  const [active, root, eth, registrarEth] = await Promise.all([
    client.readContract({ address: deployment.universalResolver, abi: universalAbi, functionName: "isENSv2", blockNumber }),
    client.readContract({ address: deployment.universalResolver, abi: universalAbi, functionName: "ROOT_REGISTRY", blockNumber }),
    client.readContract({ address: deployment.rootRegistry, abi: registryAbi, functionName: "getSubregistry", args: ["eth"], blockNumber }),
    client.readContract({ address: deployment.registrar, abi: registrarAbi, functionName: "ETH_REGISTRY", blockNumber }),
  ]);
  if (!active || !isAddressEqual(root, deployment.rootRegistry) || !isAddressEqual(eth, deployment.ethRegistry) || !isAddressEqual(eth, registrarEth)) {
    throw new Error("ENSv2 deployment has changed; reverify official addresses and ABIs");
  }
}

export async function locate(client: Reader, input: string, blockNumber?: bigint) {
  const name = normalizedName(input);
  const labels = name.split(".").reverse();
  let registry: Address = deployment.rootRegistry;
  for (let index = 0; index < labels.length; index++) {
    const label = labels[index];
    const state = await client.readContract({ address: registry, abi: registryAbi, functionName: "getState", args: [BigInt(labelhash(label))], blockNumber });
    if (state.status !== 2) throw new Error(`Name is not registered or has expired: ${labels.slice(0, index + 1).reverse().join(".")}`);
    if (index === labels.length - 1) return { registry, label, state };
    registry = nonzeroAddress(await client.readContract({ address: registry, abi: registryAbi, functionName: "getSubregistry", args: [label], blockNumber }), `subregistry for ${label}`);
  }
  throw new Error("Expected a name");
}

export async function send(client: Reader, wallet: Writer, to: Address, data: Hex) {
  await client.call({ account: wallet.account, to, data });
  const hash = await wallet.sendTransaction({ to, data });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`Transaction reverted: ${hash}`);
  return receipt;
}

async function deployProxy(client: Reader, wallet: Writer, implementation: Address, data: Hex): Promise<Address> {
  const salt = BigInt(toHex(crypto.getRandomValues(new Uint8Array(32))));
  const address = await client.readContract({ address: deployment.factory, abi: factoryAbi, functionName: "predictProxyAddress", args: [wallet.account.address, salt] });
  await send(client, wallet, deployment.factory, encodeFunctionData({ abi: factoryAbi, functionName: "deployProxy", args: [implementation, salt, data] }));
  if (!await client.getCode({ address })) throw new Error("Factory deployment did not create code");
  return address;
}

export async function quoteParent(client: Reader, input: string) {
  await verifyDeployment(client);
  const name = normalizedName(input);
  if (name.split(".").length !== 2) throw new Error("Register a second-level .eth parent name");
  const label = name.split(".")[0];
  const duration = 31536000n;
  const [base, premium] = await client.readContract({ address: deployment.registrar, abi: registrarAbi, functionName: "getRegisterPrice", args: [label, duration, deployment.paymentToken] });
  const [minAge, maxAge, decimals] = await Promise.all([
    client.readContract({ address: deployment.registrar, abi: registrarAbi, functionName: "MIN_COMMITMENT_AGE" }),
    client.readContract({ address: deployment.registrar, abi: registrarAbi, functionName: "MAX_COMMITMENT_AGE" }),
    client.readContract({ address: deployment.paymentToken, abi: tokenAbi, functionName: "decimals" }),
  ]);
  return { name, label, duration, base, premium, total: base + premium, paymentToken: deployment.paymentToken, decimals, minAge, maxAge };
}

export async function registerParent(client: Reader, wallet: Writer, input: string, waitForCommitment?: (seconds: number) => Promise<void>) {
  const quote = await quoteParent(client, input);
  const owner = wallet.account.address;
  const balance = await client.readContract({ address: deployment.paymentToken, abi: tokenAbi, functionName: "balanceOf", args: [owner] });
  if (balance < quote.total) throw new Error(`Need ${quote.total} raw units of Sepolia payment token ${deployment.paymentToken}; run quote and mint-test-token`);
  const subregistry = await deployProxy(client, wallet, deployment.registryImplementation, encodeFunctionData({ abi: registryAbi, functionName: "initialize", args: [[{ account: owner, roleBitmap: allRoles }]] }));
  const resolver = await deployProxy(client, wallet, deployment.resolverImplementation, encodeFunctionData({ abi: resolverAbi, functionName: "initialize", args: [[{ account: owner, roleBitmap: allRoles }], [encodeFunctionData({ abi: resolverAbi, functionName: "setAddress", args: [dnsName(quote.name), 60n, owner] })]] }));
  const secret = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const commitment = await client.readContract({ address: deployment.registrar, abi: registrarAbi, functionName: "makeCommitment", args: [quote.label, owner, secret, subregistry, resolver, quote.duration, zeroHash] });
  const committed = await send(client, wallet, deployment.registrar, encodeFunctionData({ abi: registrarAbi, functionName: "commit", args: [commitment] }));
  const committedBlock = await client.getBlock({ blockNumber: committed.blockNumber });
  const unlockAt = committedBlock.timestamp + quote.minAge;
  for (;;) {
    const now = (await client.getBlock()).timestamp;
    if (now >= unlockAt) break;
    const seconds = Number(unlockAt - now);
    if (waitForCommitment) await waitForCommitment(seconds);
    else await new Promise(resolve => setTimeout(resolve, Math.min(seconds, 10) * 1000));
  }
  const fresh = await quoteParent(client, quote.name);
  await send(client, wallet, deployment.paymentToken, encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [deployment.registrar, fresh.total] }));
  const registered = await send(client, wallet, deployment.registrar, encodeFunctionData({ abi: registrarAbi, functionName: "register", args: [quote.label, owner, secret, subregistry, resolver, quote.duration, deployment.paymentToken, zeroHash] }));
  return { name: quote.name, subregistry, resolver, transactionHash: registered.transactionHash };
}

export function recordCalls(name: string, account: Address, records: LenderRecords): Hex[] {
  nonzeroAddress(account, "lender account");
  const texts = textRecords(records);
  const addresses: [bigint, Hex][] = [[60n, account], [hederaAccountCoinType, encodeHederaAccount(records.hederaAccountId)], [hederaTestnetCoinType, records.lendingContract]];
  return [
    ...addresses.map(([coinType, address]) => encodeFunctionData({ abi: resolverAbi, functionName: "setAddress", args: [dnsName(name), coinType, address] })),
    ...Object.entries(texts).map(([key, value]) => encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dnsName(name), key, value] })),
  ];
}

export async function createLender(client: Reader, wallet: Writer, parentInput: string, label: string, lender: Address, records: LenderRecords) {
  await verifyDeployment(client);
  const parent = normalizedName(parentInput);
  const name = normalizedName(`${label}.${parent}`);
  if (label.includes(".") || name !== `${label}.${parent}`) throw new Error("Use one normalized lender label");
  const calls = recordCalls(name, lender, records);
  const entry = await locate(client, parent);
  const subregistry = nonzeroAddress(await client.readContract({ address: entry.registry, abi: registryAbi, functionName: "getSubregistry", args: [entry.label] }), "parent subregistry");
  const state = await client.readContract({ address: subregistry, abi: registryAbi, functionName: "getState", args: [BigInt(labelhash(label))] });
  if (state.status !== 0) throw new Error(`Lender name is already registered or reserved: ${name}`);
  if (!await client.readContract({ address: subregistry, abi: registryAbi, functionName: "hasRootRoles", args: [1n, wallet.account.address] })) throw new Error("Directory owner must create lender entries");
  const resolver = await deployProxy(client, wallet, deployment.resolverImplementation, encodeFunctionData({ abi: resolverAbi, functionName: "initialize", args: [[{ account: lender, roleBitmap: editRoles }], calls] }));
  const receipt = await send(client, wallet, subregistry, encodeFunctionData({ abi: registryAbi, functionName: "register", args: [label, wallet.account.address, zeroAddress, resolver, 0n, entry.state.expiry] }));
  return { name, resolver, transactionHash: receipt.transactionHash };
}

export async function setLenderRecords(client: Reader, wallet: Writer, input: string, records: LenderRecords) {
  await verifyDeployment(client);
  const name = normalizedName(input);
  const entry = await locate(client, name);
  const resolver = nonzeroAddress(await client.readContract({ address: entry.registry, abi: registryAbi, functionName: "getResolver", args: [entry.label] }), "lender resolver");
  const calls = recordCalls(name, wallet.account.address, records);
  for (const protocol of ["a2a", "mcp", "web"] as const) {
    if (records.agentEndpoints?.[protocol] === undefined) calls.push(encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dnsName(name), `agent-endpoint[${protocol}]`, ""] }));
  }
  return send(client, wallet, resolver, encodeFunctionData({ abi: resolverAbi, functionName: "multicall", args: [calls] }));
}

export async function resolveCalls(client: Reader, name: string, calls: readonly Hex[], blockNumber?: bigint) {
  const [data, resolver] = await client.readContract({ address: deployment.universalResolver, abi: universalAbi, functionName: "resolve", args: [dnsName(name), encodeFunctionData({ abi: resolverAbi, functionName: "multicall", args: [calls] })], blockNumber });
  return { resolver, results: decodeFunctionResult({ abi: resolverAbi, functionName: "multicall", data }) };
}

export function addressQuery(name: string, coinType?: bigint) {
  return encodeFunctionData({ abi: profileAbi, functionName: "addr", args: coinType === undefined ? [namehash(name)] : [namehash(name), coinType] });
}

export async function proveIsolation(client: Reader, attacker: Address, ownInput: string, victimInput: string) {
  await verifyDeployment(client);
  const ownName = normalizedName(ownInput);
  const victim = normalizedName(victimInput);
  if (ownName === victim) throw new Error("Choose two different lender names");
  const own = await resolveCalls(client, ownName, [addressQuery(ownName)]);
  const ownAccount = decodeFunctionResult({ abi: profileAbi, functionName: "addr", args: [namehash(ownName)], data: own.results[0] });
  if (!isAddressEqual(ownAccount, attacker)) throw new Error("Attacker account does not resolve from its own lender name");
  const target = await locate(client, victim);
  const resolver = nonzeroAddress(await client.readContract({ address: target.registry, abi: registryAbi, functionName: "getResolver", args: [target.label] }), "victim resolver");
  try {
    await client.simulateContract({ account: attacker, address: resolver, abi: resolverAbi, functionName: "setText", args: [dnsName(victim), "notice", "permission probe"] });
  } catch (error) {
    const cause = error instanceof BaseError ? error.walk(value => value instanceof ContractFunctionRevertedError) : undefined;
    if (cause instanceof ContractFunctionRevertedError && cause.data?.errorName === "EACUnauthorizedAccountRoles") {
      return { attacker: ownName, victim, blocked: true, error: cause.data.errorName, mode: "eth_call simulation" };
    }
    throw error;
  }
  throw new Error("Isolation failed: attacker can edit the victim resolver");
}
