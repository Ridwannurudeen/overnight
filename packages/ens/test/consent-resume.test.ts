import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TransactionNotFoundError,
  encodeFunctionResult,
  keccak256,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { namehash } from "viem/ens";
import { resolverAbi, universalAbi } from "../src/abis.js";
import { profileAbi, type Reader, type Writer } from "../src/chain.js";
import { deployment } from "../src/deployment.js";
import {
  ContractAccountError,
  encodeAccountList,
  observeAccount,
  signConsent,
  verifyConsent,
  type AccountChainReader,
} from "../src/consent.js";
import {
  publishConsent,
  type ConsentCheckpoint,
  type ConsentIntent,
} from "../src/consent-chain.js";

const name = "alpha.overnight.eth";
const resolver = "0x012e6828c06aEd9512BBE43B1FC0B908fB6d14eB" as Address;
const lender = privateKeyToAccount(generatePrivateKey());
const operator = privateKeyToAccount(generatePrivateKey());
const now = 1_800_000_000n;
const blockHash = ("0x" + "ab".repeat(32)) as Hex;
const nonce = 5;
const listing = encodeAccountList([lender.address]);
const eoa: AccountChainReader = {
  pin: async () => 100n,
  getCode: async () => "0x",
  isValidSignature: async () => null,
};

async function world() {
  const proof = await signConsent({
    signer: lender,
    node: namehash(name),
    account: lender.address,
    accountChainId: 296,
    expiresAt: now + 86400n,
  });
  const intent: ConsentIntent = {
    name,
    resolver,
    account: lender.address,
    proof,
  };
  const w = {
    records: { listing: "0x" as Hex, proof: "0x" as Hex },
    timestamp: now,
    sent: 0,
    failSend: false,
    input: "0x" as Hex,
    saved: undefined as ConsentCheckpoint | undefined,
  };
  const client = {
    getChainId: async () => 11155111,
    readContract: async ({ functionName }: { functionName: string }) => {
      switch (functionName) {
        case "isENSv2":
          return true;
        case "ROOT_REGISTRY":
          return deployment.rootRegistry;
        case "getResolver":
          return resolver;
        case "getState":
          return { status: 2 };
        default:
          return deployment.ethRegistry;
      }
    },
    call: async ({ to }: { to: Address }) => {
      if (to !== deployment.universalResolver) return { data: "0x" };
      const results = [w.records.listing, w.records.proof].map((value) =>
        encodeFunctionResult({
          abi: profileAbi,
          functionName: "data",
          result: value,
        }),
      );
      const encoded = encodeFunctionResult({
        abi: resolverAbi,
        functionName: "multicall",
        result: results,
      });
      return {
        data: encodeFunctionResult({
          abi: universalAbi,
          functionName: "resolve",
          result: [encoded, resolver],
        }),
      };
    },
    getBlock: async () => ({
      number: 7n,
      hash: blockHash,
      timestamp: w.timestamp,
    }),
    getTransaction: async ({ hash }: { hash: Hex }) => {
      if (w.sent === 0) throw new TransactionNotFoundError({ hash });
      return {
        hash,
        from: operator.address,
        to: resolver,
        value: 0n,
        input: w.input,
        nonce,
        chainId: 11155111,
        blockNumber: 7n,
        blockHash,
      };
    },
    getTransactionCount: async () => nonce,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => ({
      status: "success" as const,
      transactionHash: hash,
      blockNumber: 7n,
      blockHash,
    }),
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => ({
      status: "success" as const,
      transactionHash: hash,
      blockNumber: 7n,
      blockHash,
    }),
  } as unknown as Reader;
  const wallet = {
    account: { type: "local", address: operator.address },
    prepareTransactionRequest: async (call: { to: Address; data: Hex }) => {
      w.input = call.data;
      return {
        ...call,
        type: "eip1559",
        chainId: 11155111,
        nonce,
        gas: 200_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
      };
    },
    signTransaction: async (
      request: Parameters<typeof operator.signTransaction>[0],
    ) => operator.signTransaction(request),
    sendRawTransaction: async ({
      serializedTransaction,
    }: {
      serializedTransaction: Hex;
    }) => {
      if (w.failSend) throw new Error("the process stopped before the send");
      w.sent += 1;
      w.records = { listing, proof };
      return keccak256(serializedTransaction);
    },
  } as unknown as Writer;
  const journal = {
    read: () => w.saved,
    save: (value: ConsentCheckpoint) => {
      w.saved = value;
    },
  };
  const run = (
    chain: AccountChainReader = eoa,
    authorize: () => Promise<void> = async () => {},
  ) => publishConsent(client, wallet, intent, journal, chain, authorize);
  return { w, run };
}

test("a clean publication relays once, confirms both records and clears the saved transaction", async () => {
  const { w, run } = await world();
  const receipt = await run();
  assert.equal(receipt.status, "success");
  assert.equal(w.sent, 1);
  assert.equal(w.saved?.signed, null);
  assert.equal(w.saved?.block?.status, "success");
});

async function interrupted() {
  const world_ = await world();
  world_.w.failSend = true;
  await assert.rejects(world_.run(), /stopped before the send/);
  assert.notEqual(world_.w.saved?.signed, null);
  assert.equal(world_.w.sent, 0);
  world_.w.failSend = false;
  return world_;
}

test("an interrupted unsent publication still relays once on resume when nothing has changed", async () => {
  const { w, run } = await interrupted();
  const receipt = await run();
  assert.equal(receipt.status, "success");
  assert.equal(w.sent, 1);
});

test("an interrupted unsent publication is checked again for account code before relay", async () => {
  const { w, run } = await interrupted();
  const withCode: AccountChainReader = {
    pin: async () => 101n,
    getCode: async () => "0x6001",
    isValidSignature: async () => "0x12345678",
  };
  await assert.rejects(run(withCode), (error) => {
    assert(error instanceof ContractAccountError);
    assert.equal(error.verdict, "0x12345678");
    return true;
  });
  assert.equal(w.sent, 0);
});

test("an interrupted unsent publication is checked again for expiry before relay", async () => {
  const { w, run } = await interrupted();
  w.timestamp = now + 86400n;
  await assert.rejects(run(), /expired/);
  assert.equal(w.sent, 0);
});

test("an interrupted unsent publication is checked again for a different listing before relay", async () => {
  const { w, run } = await interrupted();
  const other = privateKeyToAccount(generatePrivateKey()).address;
  w.records = { listing: encodeAccountList([other]), proof: "0x" };
  await assert.rejects(run(), /different accounts\[296\] listing/);
  assert.equal(w.sent, 0);
});

test("the owner authorisation is asked again before a resumed relay", async () => {
  const { w, run } = await interrupted();
  const stop = new Error("authorisation withheld");
  await assert.rejects(
    run(eoa, async () => {
      throw stop;
    }),
    stop,
  );
  assert.equal(w.sent, 0);
});

test("a code observation for another account or chain is refused, and odd-length code hex throws", async () => {
  const other = privateKeyToAccount(generatePrivateKey()).address;
  const observation = await observeAccount(eoa, other);
  const proof = await signConsent({
    signer: lender,
    node: namehash(name),
    account: lender.address,
    accountChainId: 296,
    expiresAt: now + 86400n,
  });
  const input = {
    node: namehash(name),
    account: lender.address,
    accountChainId: 296,
    listing,
    proof,
    now,
    chain: eoa,
  };
  await assert.rejects(
    verifyConsent({ ...input, observation }),
    /different account or chain/,
  );
  await assert.rejects(
    verifyConsent({
      ...input,
      observation: { ...observation, account: lender.address, chainId: 1 },
    }),
    /different account or chain/,
  );
  const odd: AccountChainReader = { ...eoa, getCode: async () => "0x123" };
  await assert.rejects(observeAccount(odd, lender.address), /Malformed code/);
});
