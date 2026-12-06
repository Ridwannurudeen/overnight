import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TransactionNotFoundError,
  keccak256,
  padHex,
  parseTransaction,
  toHex,
  type Address,
  type Hex,
  type TransactionSerialized,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Reader, Writer } from "../src/chain.js";
import { deployment } from "../src/deployment.js";
import { fundLenderBalances, fundingTarget, type FundingState } from "../src/funding.js";

const address = (n: number) => padHex(toHex(n), { size: 20 }) as Address;
const hash = (n: bigint) => padHex(toHex(n), { size: 32 });
function fixture() {
  const payer = privateKeyToAccount(generatePrivateKey());
  const lenders = { alpha: address(1), beta: address(2), gamma: address(3) };
  const input = {
    runId: "00000000-0000-4000-8000-000000000001",
    repaymentHash: hash(10n),
    repaymentBlock: "9",
    repaymentBlockHash: hash(9n),
    market: address(8),
    parent: "project.eth",
    parentHash: hash(12n),
    lenders,
  };
  let state: FundingState | undefined,
    height = 50n,
    nonce = 0,
    sends = 0,
    signs = 0,
    lose = false,
    change = false;
  const balances = new Map<Address, bigint>([
    [lenders.alpha, 0n],
    [lenders.beta, fundingTarget - 1n],
    [lenders.gamma, fundingTarget],
  ]);
  const history = new Map<bigint, Map<Address, bigint>>([[height, new Map(balances)]]);
  const transactions = new Map<
    Hex,
    {
      hash: Hex;
      from: Address;
      to: Address;
      input: Hex;
      nonce: number;
      chainId: number;
      value: bigint;
      blockNumber: bigint;
      blockHash: Hex;
    }
  >();
  const advance = () => {
    history.set(++height, new Map(balances));
  };
  const get = (h: Hex) => {
    const t = transactions.get(h);
    if (!t) throw new TransactionNotFoundError({ hash: h });
    return t;
  };
  const receipt = (h: Hex) => {
    const t = get(h);
    return {
      transactionHash: h,
      from: t.from,
      to: t.to,
      blockNumber: t.blockNumber,
      blockHash: t.blockHash,
      status: "success",
    };
  };
  const client = {
    getChainId: async () => 11155111,
    readContract: async ({ functionName: n }: { functionName: string }) =>
      n === "isENSv2" ? true : n === "ROOT_REGISTRY" ? deployment.rootRegistry : deployment.ethRegistry,
    getBlock: async ({ blockNumber = height }: { blockNumber?: bigint } = {}) => ({
      number: blockNumber,
      hash: hash(blockNumber),
    }),
    getBalance: async ({ address, blockNumber }: { address: Address; blockNumber: bigint }) =>
      history.get(blockNumber)!.get(address) ?? 0n,
    getTransaction: async ({ hash }: { hash: Hex }) => get(hash),
    getTransactionCount: async () => nonce,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => receipt(hash),
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => receipt(hash),
  } as unknown as Reader;
  const wallet = {
    account: payer,
    prepareTransactionRequest: async (c: object) => ({
      ...c,
      type: "legacy",
      chainId: 11155111,
      nonce,
      gas: 21000n,
      gasPrice: 1n,
    }),
    signTransaction: async (t: Parameters<typeof payer.signTransaction>[0]) => {
      signs++;
      const raw = await payer.signTransaction(t);
      if (change) {
        change = false;
        balances.set(lenders.alpha, 100n);
        advance();
      }
      return raw;
    },
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: TransactionSerialized }) => {
      const t = parseTransaction(serializedTransaction),
        h = keccak256(serializedTransaction),
        to = t.to as Address;
      assert.equal(t.nonce, nonce++);
      sends++;
      balances.set(to, (balances.get(to) ?? 0n) + t.value!);
      advance();
      transactions.set(h, {
        hash: h,
        from: payer.address,
        to,
        nonce: t.nonce!,
        chainId: 11155111,
        input: "0x",
        value: t.value!,
        blockNumber: height,
        blockHash: hash(height),
      });
      if (lose) {
        lose = false;
        throw Error("acknowledgement lost");
      }
      return h;
    },
  } as unknown as Writer;
  const journal = {
    read: () => state,
    save: (s: FundingState) => {
      state = structuredClone(s);
    },
  };
  return {
    input,
    balances,
    advance,
    run: (verifyOnly = false) => fundLenderBalances(client, wallet, input, journal, verifyOnly),
    counts: () => ({ signs, sends }),
    lose: () => {
      lose = true;
    },
    change: () => {
      change = true;
    },
  };
}
test("native lender funding journals exact deficits and reuses an accepted transaction after acknowledgement loss and later gas spend", async () => {
  const x = fixture();
  await assert.rejects(x.run(true));
  assert.deepEqual(x.counts(), { signs: 0, sends: 0 });
  x.lose();
  await assert.rejects(x.run(), /acknowledgement lost/);
  assert.deepEqual(x.counts(), { signs: 1, sends: 1 });
  const result = await x.run();
  assert.deepEqual(
    result.map((r) => [r.role, r.value, r.status]),
    [
      ["alpha", String(fundingTarget), "success"],
      ["beta", "1", "success"],
      ["gamma", "0", "skipped"],
    ],
  );
  x.balances.set(x.input.lenders.alpha, 0n);
  x.balances.set(x.input.lenders.gamma, 0n);
  x.advance();
  assert.deepEqual(await x.run(true), result);
  assert.deepEqual(await x.run(), result);
  assert.deepEqual(x.counts(), { signs: 2, sends: 2 });
});
test("externally funded lender between signature and first relay preserves the unresolved original intent without sending or re-signing", async () => {
  const x = fixture();
  x.change();
  await assert.rejects(x.run(), /deficit|balance/);
  assert.deepEqual(x.counts(), { signs: 1, sends: 0 });
  await assert.rejects(x.run(), /deficit|balance/);
  await assert.rejects(x.run(true));
  assert.deepEqual(x.counts(), { signs: 1, sends: 0 });
});
