import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeFunctionResult, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { namehash } from "viem/ens";
import { resolverAbi, universalAbi } from "../src/abis.js";
import { profileAbi, type Reader, type Writer } from "../src/chain.js";
import { deployment } from "../src/deployment.js";
import {
  ContractAccountError,
  encodeAccountList,
  signConsent,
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
const sign = (nodeName = name) =>
  signConsent({
    signer: lender,
    node: namehash(nodeName),
    account: lender.address,
    accountChainId: 296,
    expiresAt: now + 86400n,
  });

const eoa: AccountChainReader = {
  pin: async () => 100n,
  getCode: async () => "0x",
  isValidSignature: async () => null,
};

function fakeClient(
  records: { listing: Hex; proof: Hex },
  onChainResolver: Address = resolver,
): Reader {
  return {
    getChainId: async () => 11155111,
    readContract: async ({ functionName }: { functionName: string }) => {
      switch (functionName) {
        case "isENSv2":
          return true;
        case "ROOT_REGISTRY":
          return deployment.rootRegistry;
        case "getResolver":
          return onChainResolver;
        case "getState":
          return { status: 2 };
        default:
          return deployment.ethRegistry;
      }
    },
    call: async ({ to }: { to: Address }) => {
      assert.equal(to, deployment.universalResolver);
      const results = [records.listing, records.proof].map((value) =>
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
          result: [encoded, onChainResolver],
        }),
      };
    },
    getBlock: async () => ({ number: 7n, timestamp: now }),
  } as unknown as Reader;
}

const wallet = {
  account: { type: "local", address: operator.address },
  prepareTransactionRequest: async () =>
    assert.fail("nothing may be prepared before the checks pass"),
  signTransaction: async () =>
    assert.fail("nothing may be signed before the checks pass"),
} as unknown as Writer;

function harness(saved?: ConsentCheckpoint) {
  const events: string[] = [];
  return {
    events,
    journal: { read: () => saved, save: () => events.push("save") },
    authorize: async () => {
      events.push("authorize");
    },
  };
}
const empty = { listing: "0x", proof: "0x" } as const;
const intent = async (
  over: Partial<ConsentIntent> = {},
): Promise<ConsentIntent> => ({
  name,
  resolver,
  account: lender.address,
  proof: await sign(),
  ...over,
});

test("an account with code is never written and the isValidSignature verdict travels with the stop", async () => {
  const h = harness();
  const chain: AccountChainReader = {
    pin: async () => 100n,
    getCode: async () => "0x6001",
    isValidSignature: async () => "0x12345678",
  };
  await assert.rejects(
    publishConsent(
      fakeClient(empty),
      wallet,
      await intent(),
      h.journal,
      chain,
      h.authorize,
    ),
    (error) => {
      assert(error instanceof ContractAccountError);
      assert.equal(error.verdict, "0x12345678");
      assert.equal(error.observation.blockNumber, 100n);
      assert.equal(error.observation.code, "0x6001");
      return true;
    },
  );
  assert.deepEqual(h.events, []);
});

test("a different existing listing is refused, not replaced", async () => {
  const h = harness();
  const other = privateKeyToAccount(generatePrivateKey()).address;
  const client = fakeClient({
    listing: encodeAccountList([other]),
    proof: "0x",
  });
  await assert.rejects(
    publishConsent(client, wallet, await intent(), h.journal, eoa, h.authorize),
    /different accounts\[296\] listing/,
  );
  assert.deepEqual(h.events, []);
});

test("the intent's resolver must be the child's resolver on chain", async () => {
  const h = harness();
  const wrong = "0x0000000000000000000000000000000000000abc" as Address;
  await assert.rejects(
    publishConsent(
      fakeClient(empty, wrong),
      wallet,
      await intent(),
      h.journal,
      eoa,
      h.authorize,
    ),
    /resolver differs/,
  );
  assert.deepEqual(h.events, []);
});

test("a proof made for another name does not verify and is not written", async () => {
  const h = harness();
  const copied = await intent({ proof: await sign("beta.overnight.eth") });
  await assert.rejects(
    publishConsent(
      fakeClient(empty),
      wallet,
      copied,
      h.journal,
      eoa,
      h.authorize,
    ),
    /does not verify/,
  );
  assert.deepEqual(h.events, []);
});

test("every check passes before the owner authorisation, and nothing is signed without it", async () => {
  const stop = new Error("authorisation withheld");
  const h = harness();
  await assert.rejects(
    publishConsent(
      fakeClient(empty),
      wallet,
      await intent(),
      h.journal,
      eoa,
      async () => {
        h.events.push("authorize");
        throw stop;
      },
    ),
    stop,
  );
  assert.deepEqual(h.events, ["authorize"]);
});

test("a saved checkpoint that differs from the intent is rejected before any relay", async () => {
  const good = await intent();
  const saved = {
    ...good,
    chainId: 11155111,
    owner: operator.address,
    data: "0x00",
    hash: "0x00",
    nonce: 0,
    signed: null,
    block: null,
  } as unknown as ConsentCheckpoint;
  const h = harness(saved);
  await assert.rejects(
    publishConsent(
      fakeClient(empty),
      wallet,
      good,
      h.journal,
      eoa,
      h.authorize,
    ),
    /saved consent differs/,
  );
  assert.deepEqual(h.events, []);
});
