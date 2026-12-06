import {
  decodeFunctionResult,
  encodeFunctionData,
  type Address,
  type Hex,
} from "viem";
import { namehash } from "viem/ens";
import { registryAbi, resolverAbi } from "./abis.js";
import {
  dnsName,
  locate,
  profileAbi,
  resolveCalls,
  send,
  verifyDeployment,
  type Reader,
  type Writer,
} from "./chain.js";
import {
  accountListKey,
  accountProofKey,
  encodeAccountList,
  hederaTestnetChainId,
  verifyConsent,
  type AccountChainReader,
  type ConsentVerdict,
} from "./consent.js";
import { normalizedName, nonzeroAddress } from "./records.js";

export type ConsentStatus = ConsentVerdict["status"];

/** Reads the ENSIP-28 records for `account` at `blockNumber` and judges them at that block's time. */
export async function readConsent(
  client: Reader,
  name: string,
  account: Address,
  blockNumber: bigint,
  chain: AccountChainReader,
): Promise<ConsentVerdict> {
  const node = namehash(name);
  const calls = [
    accountListKey(hederaTestnetChainId),
    accountProofKey(hederaTestnetChainId, account),
  ].map((key) =>
    encodeFunctionData({
      abi: profileAbi,
      functionName: "data",
      args: [node, key],
    }),
  );
  const resolved = await resolveCalls(client, name, calls, blockNumber);
  if (resolved.results.length !== calls.length)
    throw new Error("Incomplete resolver response");
  const [listing, proof] = resolved.results.map((data) =>
    decodeFunctionResult({ abi: profileAbi, functionName: "data", data }),
  );
  const block = await client.getBlock({ blockNumber });
  return verifyConsent({
    node,
    account,
    accountChainId: hederaTestnetChainId,
    listing,
    proof,
    now: block.timestamp,
    chain,
  });
}

/** Writes the listing and the signed proof for one account. Refuses a proof that would not verify, and any account with code. */
export async function publishConsent(
  client: Reader,
  wallet: Writer,
  input: string,
  account: Address,
  proof: Hex,
  chain: AccountChainReader,
) {
  await verifyDeployment(client);
  const name = normalizedName(input);
  const code = await chain.getCode(account);
  if (code && code !== "0x") {
    throw new Error(
      "The account has code on the Hedera testnet; stop and take the decision to the owner",
    );
  }
  const block = await client.getBlock();
  const verdict = await verifyConsent({
    node: namehash(name),
    account,
    accountChainId: hederaTestnetChainId,
    listing: encodeAccountList([account]),
    proof,
    now: block.timestamp,
    chain,
  });
  if (verdict.status !== "valid") {
    throw new Error(
      `The consent proof does not verify: ${verdict.status === "invalid" ? verdict.reason : "missing"}`,
    );
  }
  const entry = await locate(client, name);
  const resolver = nonzeroAddress(
    await client.readContract({
      address: entry.registry,
      abi: registryAbi,
      functionName: "getResolver",
      args: [entry.label],
    }),
    "lender resolver",
  );
  const calls = [
    encodeFunctionData({
      abi: resolverAbi,
      functionName: "setData",
      args: [
        dnsName(name),
        accountListKey(hederaTestnetChainId),
        encodeAccountList([account]),
      ],
    }),
    encodeFunctionData({
      abi: resolverAbi,
      functionName: "setData",
      args: [
        dnsName(name),
        accountProofKey(hederaTestnetChainId, account),
        proof,
      ],
    }),
  ];
  return send(
    client,
    wallet,
    resolver,
    encodeFunctionData({
      abi: resolverAbi,
      functionName: "multicall",
      args: [calls],
    }),
  );
}
