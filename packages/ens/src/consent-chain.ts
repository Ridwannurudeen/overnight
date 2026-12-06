import {
  decodeFunctionResult,
  encodeFunctionData,
  isAddressEqual,
  keccak256,
  parseTransaction,
  size,
  type Address,
  type Hex,
  type TransactionSerialized,
} from "viem";
import { namehash } from "viem/ens";
import { registryAbi, resolverAbi } from "./abis.js";
import {
  dnsName,
  locate,
  profileAbi,
  resolveCalls,
  verifyDeployment,
  type Reader,
  type Writer,
} from "./chain.js";
import {
  ContractAccountError,
  accountListKey,
  accountProofKey,
  consentDigest,
  decodeConsentProof,
  encodeAccountList,
  hederaTestnetChainId,
  observeAccount,
  verifyConsent,
  type AccountChainReader,
  type ConsentVerdict,
} from "./consent.js";
import { normalizedName, nonzeroAddress } from "./records.js";
import { relaySaved, verifyCall } from "./registration.js";

export type ConsentRead =
  | ConsentVerdict
  | { status: "unobserved"; reason: string };

async function readConsentRecords(
  client: Reader,
  name: string,
  account: Address,
  blockNumber: bigint,
) {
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
  return { resolver: resolved.resolver, listing, proof };
}

/** Reads the ENSIP-28 records for `account` at `blockNumber` and judges them at that block's time. */
export async function readConsent(
  client: Reader,
  name: string,
  account: Address,
  blockNumber: bigint,
  chain: AccountChainReader,
  timestamp?: bigint,
): Promise<ConsentRead> {
  const { listing, proof } = await readConsentRecords(
    client,
    name,
    account,
    blockNumber,
  );
  const now = timestamp ?? (await client.getBlock({ blockNumber })).timestamp;
  try {
    return await verifyConsent({
      node: namehash(name),
      account,
      accountChainId: hederaTestnetChainId,
      listing,
      proof,
      now,
      chain,
    });
  } catch {
    return {
      status: "unobserved",
      reason: "The Hedera testnet account chain could not be read",
    };
  }
}

export type ConsentIntent = {
  name: string;
  resolver: Address;
  account: Address;
  proof: Hex;
};
export type ConsentCheckpoint = ConsentIntent & {
  chainId: 11155111;
  owner: Address;
  data: Hex;
  hash: Hex;
  nonce: number;
  signed: TransactionSerialized | null;
  block: { number: string; hash: Hex; status: "success" | "reverted" } | null;
};

/**
 * Everything that must hold immediately before a consent transaction is first relayed, on the
 * first attempt and again on every resume that has not yet reached the chain.
 */
async function checkPublication(
  client: Reader,
  chain: AccountChainReader,
  intent: ConsentIntent,
) {
  const { name, resolver, account, proof } = intent;
  const node = namehash(name);
  const listing = encodeAccountList([account]);
  const { expiresAt, signature } = decodeConsentProof(proof);
  const entry = await locate(client, name);
  const onChain = nonzeroAddress(
    await client.readContract({
      address: entry.registry,
      abi: registryAbi,
      functionName: "getResolver",
      args: [entry.label],
    }),
    "lender resolver",
  );
  if (!isAddressEqual(onChain, resolver))
    throw new Error("The lender resolver differs from the consent intent.");
  const observation = await observeAccount(chain, account);
  if (observation.code !== "0x") {
    const verdict = await chain.isValidSignature(
      account,
      consentDigest({
        node,
        account,
        accountChainId: hederaTestnetChainId,
        expiresAt,
      }),
      signature,
      observation.blockNumber,
    );
    throw new ContractAccountError(account, observation, verdict);
  }
  const head = await client.getBlock();
  const existing = await readConsentRecords(
    client,
    name,
    account,
    head.number,
  );
  if (!isAddressEqual(existing.resolver, resolver))
    throw new Error("The name resolves through a different resolver.");
  if (size(existing.listing) > 0 && existing.listing !== listing) {
    throw new Error(
      "A different accounts[296] listing already exists; refusing to replace it.",
    );
  }
  const verdict = await verifyConsent({
    node,
    account,
    accountChainId: hederaTestnetChainId,
    listing,
    proof,
    now: head.timestamp,
    chain,
    observation,
  });
  if (verdict.status !== "valid") {
    throw new Error(
      `The consent proof does not verify: ${verdict.status === "invalid" ? verdict.reason : "missing"}`,
    );
  }
}

/**
 * Journaled write of the listing and the signed proof for one account, modelled on publishRunNotice.
 * It never writes for an account with code (the caller gets a ContractAccountError carrying the
 * isValidSignature verdict), never replaces a different existing listing, and verifies both records
 * at the canonical receipt block.
 */
export async function publishConsent(
  client: Reader,
  wallet: Writer,
  intent: ConsentIntent,
  journal: {
    read(): ConsentCheckpoint | undefined;
    save(value: ConsentCheckpoint): void;
  },
  chain: AccountChainReader,
  authorize: () => Promise<void>,
) {
  await verifyDeployment(client);
  const { name, resolver, account, proof } = intent;
  if (normalizedName(name) !== name) throw new Error("Invalid consent intent.");
  const owner = wallet.account.address;
  const listing = encodeAccountList([account]);
  const data = encodeFunctionData({
    abi: resolverAbi,
    functionName: "multicall",
    args: [
      [
        encodeFunctionData({
          abi: resolverAbi,
          functionName: "setData",
          args: [dnsName(name), accountListKey(hederaTestnetChainId), listing],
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
      ],
    ],
  });
  const call = { to: resolver, data };
  let state = journal.read();
  if (state === undefined) {
    await checkPublication(client, chain, intent);
    await authorize();
    await client.call({ account: owner, ...call });
    const request = await wallet.prepareTransactionRequest(call);
    const signed = await wallet.signTransaction(request);
    state = {
      ...intent,
      chainId: 11155111,
      owner,
      data,
      nonce: request.nonce,
      signed,
      hash: keccak256(signed),
      block: null,
    };
    journal.save(state);
  }
  if (
    state.chainId !== 11155111 ||
    state.name !== name ||
    !isAddressEqual(state.resolver, resolver) ||
    !isAddressEqual(state.account, account) ||
    state.proof !== proof ||
    !isAddressEqual(state.owner, owner) ||
    state.data !== data ||
    !/^0x[0-9a-f]{64}$/i.test(state.hash) ||
    !Number.isSafeInteger(state.nonce) ||
    state.nonce < 0 ||
    (state.signed === null
      ? !state.block || !["success", "reverted"].includes(state.block.status)
      : state.block !== null ||
        keccak256(state.signed) !== state.hash ||
        parseTransaction(state.signed).nonce !== state.nonce)
  ) {
    throw new Error(
      "The saved consent differs from the original publication intent.",
    );
  }
  let status = state.block?.status;
  let observedBlock = state.block ?? undefined;
  if (state.signed) {
    const result = await relaySaved(
      client,
      wallet,
      state.hash,
      state.signed,
      call,
      async () => {
        await checkPublication(client, chain, intent);
        await authorize();
        await client.call({ account: owner, ...call });
        return true;
      },
    );
    status = result?.status;
    if (result)
      observedBlock = {
        number: String(result.blockNumber),
        hash: result.blockHash,
        status: result.status,
      };
  }
  const receipt = await verifyCall(
    client,
    owner,
    state.hash,
    call,
    status === "reverted"
      ? undefined
      : async (block) => {
          const written = await readConsentRecords(
            client,
            name,
            account,
            block,
          );
          if (
            !isAddressEqual(written.resolver, resolver) ||
            written.listing !== listing ||
            written.proof !== proof.toLowerCase()
          ) {
            throw new Error(
              "The confirmed consent records did not match the lender's transaction",
            );
          }
        },
    { nonce: state.nonce, block: observedBlock, status },
  );
  if (state.signed) {
    journal.save({
      ...state,
      signed: null,
      block: {
        number: String(receipt.blockNumber),
        hash: receipt.blockHash,
        status: receipt.status,
      },
    });
  }
  if (receipt.status !== "success")
    throw new Error("The consent transaction reverted.");
  return receipt;
}
