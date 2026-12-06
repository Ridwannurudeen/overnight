import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TransactionNotFoundError,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  keccak256,
  padHex,
  parseTransaction,
  toHex,
  type Address,
  type Hex,
  type TransactionSerialized,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { resolverAbi, universalAbi } from "../src/abis.js";
import {
  publishRunNotice,
  type NoticeCheckpoint,
  type Reader,
  type Writer,
} from "../src/chain.js";
import { deployment } from "../src/deployment.js";

test("a notice with a lost relay acknowledgement is recovered at its own block even after later notices", async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const resolver = padHex("0x02", { size: 20 }) as Address,
    market = padHex("0x03", { size: 20 }) as Address;
  const runId = "00000000-0000-4000-8000-000000000001",
    name = "alpha.project.eth",
    notice = "Quarterly bulletin – café.";
  const blockHash = padHex("0x12", { size: 32 });
  let state: NoticeCheckpoint | undefined,
    original: NoticeCheckpoint | undefined,
    mined: { hash: Hex; input: Hex } | undefined;
  let relocated = false;
  const movedHash = padHex("0x13", { size: 32 });
  let signs = 0,
    sends = 0,
    historicalNotice = notice;
  const receipt = () => ({
    transactionHash: mined!.hash,
    status: "success",
    blockHash,
    blockNumber: 7n,
  });
  const client = {
    getChainId: async () => 11155111,
    readContract: async ({ functionName }: { functionName: string }) =>
      functionName === "isENSv2"
        ? true
        : functionName === "ROOT_REGISTRY"
          ? deployment.rootRegistry
          : deployment.ethRegistry,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({
      number: blockNumber,
      hash: blockNumber === 8n ? movedHash : blockHash,
    }),
    getTransactionCount: async () => 0,
    getTransaction: async ({ hash }: { hash: Hex }) => {
      if (!mined || mined.hash !== hash)
        throw new TransactionNotFoundError({ hash });
      return {
        ...mined,
        chainId: 11155111,
        blockHash: relocated ? movedHash : blockHash,
        blockNumber: relocated ? 8n : 7n,
        nonce: 0,
        from: account.address,
        to: resolver,
        value: 0n,
      };
    },
    getTransactionReceipt: async () =>
      relocated
        ? { ...receipt(), blockNumber: 8n, blockHash: movedHash }
        : receipt(),
    waitForTransactionReceipt: receipt,
    call: async ({
      blockNumber,
      to,
    }: {
      blockNumber?: bigint;
      to: Address;
    }) => {
      if (to === resolver) return {};
      assert.equal(to, deployment.universalResolver);
      assert.equal(blockNumber, relocated ? 8n : 7n);
      const results = [
        encodeAbiParameters([{ type: "bytes" }], [toHex(historicalNotice)]),
        encodeAbiParameters([{ type: "address" }], [account.address]),
        encodeAbiParameters([{ type: "bytes" }], [market]),
        encodeAbiParameters([{ type: "bool" }], [true]),
      ];
      const multi = encodeFunctionResult({
        abi: resolverAbi,
        functionName: "multicall",
        result: results,
      });
      return {
        data: encodeFunctionResult({
          abi: universalAbi,
          functionName: "resolve",
          result: [multi, resolver],
        }),
      };
    },
  } as unknown as Reader;
  const wallet = {
    account,
    prepareTransactionRequest: async (call: object) => ({
      ...call,
      type: "legacy",
      chainId: 11155111,
      nonce: 0,
      gas: 100000n,
      gasPrice: 1n,
    }),
    signTransaction: async (
      request: Parameters<typeof account.signTransaction>[0],
    ) => {
      signs++;
      return account.signTransaction(request);
    },
    sendRawTransaction: async ({
      serializedTransaction,
    }: {
      serializedTransaction: TransactionSerialized;
    }) => {
      assert.equal(state?.signed, serializedTransaction);
      const tx = parseTransaction(serializedTransaction);
      assert.equal(
        decodeFunctionData({ abi: resolverAbi, data: tx.data! }).args?.[2],
        notice,
      );
      mined = { hash: keccak256(serializedTransaction), input: tx.data! };
      sends++;
      throw Error("acknowledgement lost");
    },
  } as unknown as Writer;
  const journal = {
    read: () => state,
    save: (s: NoticeCheckpoint) => {
      state = structuredClone(s);
      if (s.signed) original = structuredClone(s);
    },
  };
  const publish = (text = notice, verifyOnly = false) =>
    publishRunNotice(
      client,
      wallet,
      { runId, name, resolver, market, notice: text },
      journal,
      async () => {
        if (mined) throw Error("the current notice has already changed");
      },
      verifyOnly,
    );
  await assert.rejects(publish(notice, true));
  assert.equal(signs, 0);
  await assert.rejects(publish(), /acknowledgement lost/);
  await assert.rejects(publish("different bulletin"), /intent/);
  assert.equal((await publish()).transactionHash, mined!.hash);
  assert.equal((await publish(notice, true)).transactionHash, mined!.hash);
  historicalNotice = "forged historical response";
  await assert.rejects(publish(notice, true), /confirmed notice/);
  assert.deepEqual({ signs, sends }, { signs: 1, sends: 1 });
  historicalNotice = notice;
  state = original;
  relocated = true;
  await assert.rejects(publish(), /receipt|recorded ENS call|checkpoint/);
  assert.deepEqual({ signs, sends }, { signs: 1, sends: 1 });
});
