import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeFunctionResult, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { namehash } from "viem/ens";
import { resolverAbi, universalAbi } from "../src/abis.js";
import { profileAbi, type Reader } from "../src/chain.js";
import { deployment } from "../src/deployment.js";
import {
  encodeAccountList,
  signConsent,
  type AccountChainReader,
} from "../src/consent.js";
import { readConsent } from "../src/consent-chain.js";

const name = "alpha.overnight.eth";
const lender = privateKeyToAccount(generatePrivateKey());
const now = 1_800_000_000n;
const noCode: AccountChainReader = {
  pin: async () => 100n, getCode: async () => "0x",
  isValidSignature: async () => null,
};

function fakeClient(listing: Hex, proof: Hex): Reader {
  return {
    call: async ({ to }: { to: Address }) => {
      assert.equal(to, deployment.universalResolver);
      const results = [listing, proof].map((value) =>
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
          result: [encoded, lender.address],
        }),
      };
    },
    getBlock: async () => ({ timestamp: now }),
  } as unknown as Reader;
}

const sign = (nodeName: string) =>
  signConsent({
    signer: lender,
    node: namehash(nodeName),
    account: lender.address,
    accountChainId: 296,
    expiresAt: now + 86400n,
  });

test("a signed listing on the name reads as valid at the block time", async () => {
  const client = fakeClient(
    encodeAccountList([lender.address]),
    await sign(name),
  );
  assert.deepEqual(
    await readConsent(client, name, lender.address, 5n, noCode),
    { status: "valid" },
  );
});

test("a name with no consent records reads as missing", async () => {
  assert.deepEqual(
    await readConsent(fakeClient("0x", "0x"), name, lender.address, 5n, noCode),
    { status: "missing" },
  );
});

test("another name's proof copied onto this name reads as invalid", async () => {
  const client = fakeClient(
    encodeAccountList([lender.address]),
    await sign("beta.overnight.eth"),
  );
  assert.equal(
    (await readConsent(client, name, lender.address, 5n, noCode)).status,
    "invalid",
  );
});

test("an unreachable account chain gives an unobserved verdict, never a valid one", async () => {
  const down: AccountChainReader = {
    pin: async () => 100n, getCode: async () => {
      throw new Error("hashio unavailable");
    },
    isValidSignature: async () => null,
  };
  const client = fakeClient(
    encodeAccountList([lender.address]),
    await sign(name),
  );
  assert.deepEqual(await readConsent(client, name, lender.address, 5n, down), {
    status: "unobserved",
    reason: "The Hedera testnet account chain could not be read",
  });
});
