import assert from "node:assert/strict";
import { test } from "node:test";
import { hashDomain, keccak256, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { namehash } from "viem/ens";
import {
  accountListKey,
  accountProofKey,
  consentDomain,
  createAccountChainReader,
  decodeAccountList,
  decodeConsentProof,
  encodeAccountList,
  encodeConsentProof,
  erc1271Magic,
  signConsent,
  verifyConsent,
  type AccountChainReader,
} from "../src/consent.js";

// Public constants published in ENSIP-28 (hashes, not keys); stored without the prefix on purpose.
const published = {
  sepoliaDomainSeparator:
    "0e8de794261382cbb6e04b05bebc36d7e32e3461ee7f992d81fb7236a1419cd6",
  mainnetDomainSeparator:
    "efbd5fd6831eeaf1b039217878898cb25c5afb12a1789321e1e4b870d56bdab0",
  consentTypehash:
    "8dff32c14409d396587044aa7663b77f60b1d374ec13710f3f0acdc3a810a94d",
};

const node = namehash("alpha.overnight.eth");
const otherNode = namehash("delta.overnight.eth");
const now = 1_800_000_000n;
const expiresAt = now + 90n * 86400n;
const owner = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const eoaChain: AccountChainReader = {
  pin: async () => 100n, getCode: async () => "0x",
  isValidSignature: async () => {
    throw new Error("an account without code must never reach ERC-1271");
  },
};

const proof = (over: Partial<Parameters<typeof signConsent>[0]> = {}) =>
  signConsent({
    signer: owner,
    node,
    account: owner.address,
    accountChainId: 296,
    expiresAt,
    ...over,
  });
const check = async (over: Partial<Parameters<typeof verifyConsent>[0]> = {}) =>
  verifyConsent({
    node,
    account: owner.address,
    accountChainId: 296,
    listing: encodeAccountList([owner.address]),
    proof: await proof(),
    now,
    chain: eoaChain,
    ...over,
  });

test("the typed-data domain and struct hashes match the published ENSIP-28 constants", () => {
  const types = {
    EIP712Domain: [
      { name: "name", type: "string" },
      { name: "version", type: "string" },
      { name: "chainId", type: "uint256" },
    ],
  } as const;
  assert.equal(
    hashDomain({ domain: { ...consentDomain(11155111), chainId: 11155111n }, types }),
    `0x${published.sepoliaDomainSeparator}`,
  );
  assert.equal(
    hashDomain({ domain: { ...consentDomain(1), chainId: 1n }, types }),
    `0x${published.mainnetDomainSeparator}`,
  );
  assert.equal(
    keccak256(
      toHex(
        "Consent(bytes32 node,uint256 accountChainId,address account,uint256 expiresAt)",
      ),
    ),
    `0x${published.consentTypehash}`,
  );
});

test("record keys use decimal chain ids and lowercase account hex", () => {
  assert.equal(accountListKey(296), "accounts[296]");
  const mixed = "0xF8ef6A9C885F29Ef80e632aDD625940F55aA9CEa" as Address;
  assert.equal(
    accountProofKey(296, mixed),
    "accounts[296][0xf8ef6a9c885f29ef80e632add625940f55aa9cea]",
  );
});

test("the account list is consecutive 32-byte words and decoding is strict", () => {
  const encoded = encodeAccountList([owner.address, stranger.address]);
  assert.equal((encoded.length - 2) / 2, 64);
  assert.deepEqual(decodeAccountList(encoded), [
    owner.address,
    stranger.address,
  ]);
  assert.throws(() => decodeAccountList("0x"), /account list/i);
  assert.throws(
    () => decodeAccountList(`${encoded}00` as Hex),
    /account list/i,
  );
  assert.throws(
    () => decodeAccountList(`0x01${encoded.slice(4)}` as Hex),
    /account list/i,
  );
});

test("the proof value is abi.encode(uint256 expiresAt, bytes signature) and decoding is canonical", async () => {
  const value = await proof();
  const decoded = decodeConsentProof(value);
  assert.equal(decoded.expiresAt, expiresAt);
  assert.equal(encodeConsentProof(decoded.expiresAt, decoded.signature), value);
  assert.throws(() => decodeConsentProof(`${value}00` as Hex), /proof/i);
  assert.throws(() => decodeConsentProof("0x1234"), /proof/i);
});

test("a fresh signature from the listed account is valid", async () => {
  assert.deepEqual(await check(), { status: "valid" });
});

test("a missing listing, account or empty proof is missing, not invalid", async () => {
  assert.deepEqual(await check({ listing: undefined }), { status: "missing" });
  assert.deepEqual(
    await check({ listing: encodeAccountList([stranger.address]) }),
    {
      status: "missing",
    },
  );
  assert.deepEqual(await check({ proof: undefined }), { status: "missing" });
  assert.deepEqual(await check({ proof: "0x" }), { status: "missing" });
});

test("the signer must be the account itself, and another account's signature is invalid", async () => {
  await assert.rejects(proof({ signer: stranger }), /signer/i);
  const value = await signConsent({
    signer: stranger,
    node,
    account: stranger.address,
    accountChainId: 296,
    expiresAt,
  });
  assert.equal((await check({ proof: value })).status, "invalid");
});

test("beta's exact proof replayed under delta's node is invalid", async () => {
  const betaProof = await proof();
  assert.equal(
    (await check({ node: otherNode, proof: betaProof })).status,
    "invalid",
  );
});

test("a proof for a different account chain or records chain is invalid", async () => {
  assert.equal((await check({ accountChainId: 295 })).status, "invalid");
  const mainnetProof = await proof({ recordsChainId: 1 });
  assert.equal((await check({ proof: mainnetProof })).status, "invalid");
  assert.equal(
    (await check({ proof: mainnetProof, recordsChainId: 1 })).status,
    "valid",
  );
});

test("expiry is judged at the supplied time", async () => {
  assert.equal((await check({ now: expiresAt })).status, "invalid");
  assert.equal((await check({ now: expiresAt + 1n })).status, "invalid");
  assert.equal((await check({ now: expiresAt - 1n })).status, "valid");
  assert.equal(
    (await check({ proof: await proof({ expiresAt: 0n }) })).status,
    "invalid",
  );
  assert.equal(
    (
      await check({
        proof: await proof({ expiresAt: now + 2n * 365n * 86400n + 1n }),
      })
    ).status,
    "invalid",
  );
  assert.equal(
    (
      await check({
        proof: await proof({ expiresAt: now + 2n * 365n * 86400n }),
      })
    ).status,
    "valid",
  );
});

test("malformed proof bytes and signatures are invalid", async () => {
  assert.equal((await check({ proof: "0x1234" })).status, "invalid");
  assert.equal(
    (await check({ proof: encodeConsentProof(expiresAt, "0x1234") })).status,
    "invalid",
  );
  assert.equal((await check({ listing: "0x01" })).status, "invalid");
});

test("an account with code is judged by ERC-1271 only, with no fallback to the key", async () => {
  const hashes: Hex[] = [];
  const contract = (result: Hex | null): AccountChainReader => ({
    pin: async () => 100n, getCode: async () => "0x6001",
    isValidSignature: async (_address, hash) => {
      hashes.push(hash);
      return result;
    },
  });
  assert.deepEqual(await check({ chain: contract(erc1271Magic) }), {
    status: "valid",
  });
  assert.equal(hashes.length, 1);
  assert.equal(
    (await check({ chain: contract("0xffffffff") })).status,
    "invalid",
  );
  assert.equal((await check({ chain: contract(null) })).status, "invalid");
  assert.equal(
    (await check({ chain: contract(erc1271Magic), proof: "0x1234" })).status,
    "invalid",
  );
});

test("a failed account-chain read throws and is never treated as valid", async () => {
  const down: AccountChainReader = {
    pin: async () => 100n, getCode: async () => {
      throw new Error("hashio unavailable");
    },
    isValidSignature: async () => null,
  };
  await assert.rejects(check({ chain: down }), /hashio unavailable/);
  const broken: AccountChainReader = {
    pin: async () => 100n, getCode: async () => "0x6001",
    isValidSignature: async () => {
      throw new Error("rpc timeout");
    },
  };
  await assert.rejects(check({ chain: broken }), /rpc timeout/);
});

test("the code read and the ERC-1271 call use the one pinned block, and the pin is taken once", async () => {
  const seen: string[] = [];
  const chain: AccountChainReader = {
    pin: async () => {
      seen.push("pin");
      return 4242n;
    },
    getCode: async (_account, block) => {
      seen.push(`code@${block}`);
      return "0x6001";
    },
    isValidSignature: async (_account, _hash, _signature, block) => {
      seen.push(`1271@${block}`);
      return erc1271Magic;
    },
  };
  assert.deepEqual(await check({ chain }), { status: "valid" });
  assert.deepEqual(seen, ["pin", "code@4242", "1271@4242"]);
});

test("the Hedera reader refuses a wrong chain id and a malformed code result", async t => {
  const url = "https://hedera-fixture.invalid/";
  let chainId = "0x128";
  let code: unknown = "0x";
  t.mock.method(globalThis, "fetch", async (_url: Parameters<typeof fetch>[0], init: RequestInit) => {
    const { id, method } = JSON.parse(String(init.body));
    const result = method === "eth_chainId" ? chainId : method === "eth_blockNumber" ? "0x64" : code;
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  const reader = createAccountChainReader(url);
  assert.equal(await reader.pin(), 100n);
  chainId = "0x1";
  await assert.rejects(reader.pin(), /chain 296/);
  assert.equal(await reader.getCode(owner.address, 100n), "0x");
  code = "0x6001";
  assert.equal(await reader.getCode(owner.address, 100n), "0x6001");
  code = null;
  await assert.rejects(reader.getCode(owner.address, 100n), /Malformed code result/);
});
