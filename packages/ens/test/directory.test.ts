import assert from "node:assert/strict";
import { test } from "node:test";
import { padHex, toHex, type Address, type Hex } from "viem";
import type { Reader, Writer } from "../src/chain.js";
import { existsSync, mkdtempSync, readdirSync, unlinkSync, rmdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  decodeFunctionData,
  keccak256,
  parseTransaction,
  type TransactionSerializable,
  type TransactionSerialized,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { deployment } from "../src/deployment.js";
import { tokenAbi, registrarAbi } from "../src/abis.js";
import { resumeRegistration, relaySaved, type TransactionEvidence } from "../src/registration.js";
import { createBetaDirectory, projectAccount } from "../src/directory.js";
import { readPrivateFile, writePrivateFile } from "../src/private-file.js";
import { ContractFunctionRevertedError, encodeErrorResult } from "viem";
import { keys } from "../src/records.js";
import { resolverAbi } from "../src/abis.js";

const address = (n: number) => padHex(toHex(n), { size: 20 }) as Address;
const word = (n: number) => padHex(toHex(n), { size: 32 });
test("the permission proof accepts only the caller's exact notice-resource setText denial", async () => {
  const { noticeEditDenied } = await import("../src/chain.js");
  const caller = address(8), resource = BigInt(keccak256(toHex(keys.notice)));
  const denied = (id: bigint, bit: bigint, signer: Address) => new ContractFunctionRevertedError({
    abi: resolverAbi, functionName: "setText", data: encodeErrorResult({abi:resolverAbi,
      errorName:"EACUnauthorizedAccountRoles", args:[id, bit, signer]}),
  });
  assert(noticeEditDenied(denied(resource,16n,caller),caller));
  for (const error of [denied(0n,16n,caller),denied(resource,1n,caller),denied(resource,16n,address(9)),new Error("EACUnauthorizedAccountRoles")])
    assert.equal(noticeEditDenied(error,caller),false);
});
test("launching the ENS implementation cannot self-admit forged completed setup on stdin", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ens-bypass-")),
    probe = join(dir, "probe.cjs"),
    marker = join(dir, "touched");
  t.after(() => {
    for (const f of readdirSync(dir)) unlinkSync(join(dir, f));
    rmdirSync(dir);
  });
  writeFileSync(
    probe,
    `const fs=require('node:fs');const original=fs.existsSync;fs.existsSync=p=>String(p).endsWith('.env')?false:original(p);const reject=()=>{fs.writeFileSync(process.env.SYNTHETIC_MARK,'touched');throw Error('blocked');};globalThis.fetch=reject;process.loadEnvFile=reject;require('node:module').syncBuiltinESMExports();`,
  );
  for (const entry of ["scripts/directory.ts", "src/directory.ts"]) {
    const child = spawnSync(process.execPath, ["--require", probe, "--import", "tsx", entry, "--broadcast"], {
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        OVERNIGHT_TESTNET_GO: "yes",
        SYNTHETIC_MARK: marker,
      },
      input: JSON.stringify({
        parent: "forged.eth",
        completedBlock: "99",
        gateHash: word(1),
        lender: address(18),
        published: false,
        records: {
          rateBps: 485,
          haircutBps: 200,
          liquidationThresholdBps: 9900,
          callFloorBps: 9900,
          maxPrincipalCents: "2000000",
          maxTermDays: 60,
          repaymentPreference: "Desk cash",
          agentContext: "Synthetic lender",
          hederaAccountId: "0.0.77",
          lendingContract: address(19),
          notice: "Current limits apply.",
        },
      }),
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(child.error, undefined);
    assert.equal(existsSync(marker), false, "standalone entry reached provider or configuration");
    if (entry.startsWith("src/")) assert.equal(child.status, 0);
    else {
      assert.equal(existsSync(entry), false);
      assert.match(child.stderr, /ERR_MODULE_NOT_FOUND/);
    }
  }
});
test("a confirmed directory write authenticates the exact receipt, transaction and final historical block", async () => {
  const { verifyCall } = await import("../src/registration.js");
  const hash = word(1),
    blockHash = word(2),
    owner = address(3),
    call = { to: address(4), data: "0x1122" as Hex };
  const receipt = { transactionHash: hash, status: "success", blockHash, blockNumber: 9n };
  const tx = { hash, from: owner, to: call.to, input: call.data, nonce: 5, chainId: 11155111, value: 0n, blockNumber: 9n, blockHash };
  let canonical: Hex | null = blockHash,
    height = 9n;
  const client = {
    getTransactionReceipt: async () => ({ ...receipt }),
    getTransaction: async () => ({ ...tx }),
    getBlock: async () => ({ hash: canonical, number: height }),
  } as unknown as Reader;
  const verify = (check: (b: bigint) => Promise<void> = async (b) => assert.equal(b, 9n)) =>
    verifyCall(client, owner, hash, call, check, { nonce: 5 });
  await verify();
  canonical = null;
  Object.assign(receipt, { blockHash: null });
  Object.assign(tx, { blockHash: null });
  let snapshots = 0;
  await assert.rejects(
    verify(async () => {
      snapshots++;
    }),
    /receipt|block|canonical/i,
  );
  assert.equal(snapshots, 0, "A blank receipt must be refused before historical reads");
  canonical = blockHash;
  Object.assign(receipt, { blockHash });
  Object.assign(tx, { blockHash });
  height = 10n;
  await assert.rejects(verify(), /block|canonical/i);
  height = 9n;
  await assert.rejects(verifyCall(client, owner, hash, call, undefined, { nonce: 6 }), /transaction|nonce/);
  for (const [obj, key, wrong] of [
    [receipt, "transactionHash", word(11)],
    [tx, "hash", word(11)],
    [tx, "blockHash", word(12)],
    [tx, "blockNumber", 10n],
    [tx, "chainId", 1],
    [tx, "from", address(7)],
    [tx, "input", "0x3344"],
  ] as const) {
    const before = Object.getOwnPropertyDescriptor(obj, key)!;
    Object.assign(obj, { [key]: wrong });
    await assert.rejects(verify(), /transaction|receipt|canonical/i);
    Object.defineProperty(obj, key, before);
  }
  await assert.rejects(
    verify(async () => {
      canonical = word(31);
    }),
    /canonical/i,
  );
});

test("directory checks network before signer access and rejects a different valid project key", async () => {
  let chain = 1,
    keys = 0;
  const key = generatePrivateKey();
  const client = {
    getChainId: async () => chain,
    readContract: async ({ functionName: n }: { functionName: string }) =>
      n === "isENSv2" ? true : n === "ROOT_REGISTRY" ? deployment.rootRegistry : deployment.ethRegistry,
  } as unknown as Reader;
  await assert.rejects(
    projectAccount(client, () => {
      keys++;
      return key;
    }),
    /Sepolia|chain/,
  );
  assert.equal(keys, 0);
  chain = 11155111;
  await assert.rejects(
    projectAccount(client, () => {
      keys++;
      return key;
    }),
    /project account/,
  );
  assert.equal(keys, 1);
});
test("native funding requires the exact Sepolia payer, value, recipient, nonce and empty calldata", async () => {
  const { verifyCall } = await import("../src/registration.js");
  const owner = privateKeyToAccount(generatePrivateKey()), to = address(17), amount = 5_000_000_000_000_000n;
  const signed = await owner.signTransaction({ type: "legacy", chainId: 11155111, to, gas: 21000n, gasPrice: 1n, nonce: 3, value: amount }) as TransactionSerialized;
  const hash = keccak256(signed), blockHash = word(41);
  const tx = { hash, from: owner.address, to, value: amount, input: "0x", nonce: 3, chainId: 11155111, blockHash, blockNumber: 41n };
  const receipt = { transactionHash: hash, status: "success", from: owner.address, to, blockHash, blockNumber: 41n };
  const client = { getTransaction: async () => tx, getTransactionReceipt: async () => receipt, getBlock: async () => ({ number: 41n, hash: blockHash }), waitForTransactionReceipt: async () => receipt } as unknown as Reader;
  const wallet = { account: owner } as Writer;
  const call = { to, value: amount, data: "0x" as const };
  await relaySaved(client, wallet, hash, signed, call);
  await verifyCall(client, owner.address, hash, call, undefined, { nonce: 3 });
  for (const changed of [{ ...call, value: amount - 1n }, { ...call, to: address(18) }, { ...call, data: "0x01" as Hex }]) {
    await assert.rejects(relaySaved(client, wallet, hash, signed, changed));
    await assert.rejects(verifyCall(client, owner.address, hash, changed));
  }
  await assert.rejects(verifyCall(client, owner.address, hash, call, undefined, { nonce: 4 }));
  receipt.to = address(18);
  await assert.rejects(verifyCall(client, owner.address, hash, call));
});
test("an existing malformed fixed directory checkpoint is preserved before any proxy or parent operation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ens-plan-")),
    file = join(dir, "plan.json");
  t.after(() => {
    for (const f of readdirSync(dir)) unlinkSync(join(dir, f));
    rmdirSync(dir);
  });
  const wallet = { account: privateKeyToAccount(generatePrivateKey()) } as Writer;
  let predictions = 0;
  const client = {
    getChainId: async () => 11155111,
    readContract: async ({ functionName: n }: { functionName: string }) => {
      if (n === "predictProxyAddress") {
        predictions++;
        throw Error("Unexpected fresh operation");
      }
      return n === "isENSv2" ? true : n === "ROOT_REGISTRY" ? deployment.rootRegistry : deployment.ethRegistry;
    },
  } as unknown as Reader;
  const input = {
    parent: "synthetic.eth",
    lender: address(18),
    gateHash: word(1),
    completedBlock: "5",
    published: false,
    records: {
      rateBps: 485,
      haircutBps: 200,
      liquidationThresholdBps: 9900,
      callFloorBps: 9900,
      maxPrincipalCents: "2000000",
      maxTermDays: 60,
      repaymentPreference: "Desk cash",
      agentContext: "Treasury bill lender",
      hederaAccountId: "0.0.77",
      lendingContract: address(19),
      notice: "Current limits apply.",
    },
  };
  for (const raw of ["null", "false", "{}"]) {
    writePrivateFile(file, raw);
    await assert.rejects(createBetaDirectory(client, wallet, input, file), /checkpoint|intent/i);
    assert.equal(predictions, 0);
    assert.equal(readPrivateFile(file), raw);
  }
  unlinkSync(file);
  const completed = { runId: "705e781e-6196-4bfc-b630-b87187d32094", repaymentHash: word(30), parentHash: word(31), accountsBlockHash: word(32) };
  const childClient = {
    ...client,
    readContract: async (args: { functionName: string }) =>
      args.functionName === "predictProxyAddress" ? address(21) : client.readContract(args as never),
  } as unknown as Reader;
  for (const label of ["alpha", "gamma"] as const) {
    const childInput = { ...input, label, completed, records: { ...input.records, callFloorBps: label === "alpha" ? 8000 : 9900 } };
    await assert.rejects(createBetaDirectory(childClient, wallet, childInput, file), /finished parent registration/i);
    assert(existsSync(file), "The child intent must be durable without creating a parent");
    const original = readPrivateFile(file);
    await assert.rejects(createBetaDirectory(childClient, wallet, { ...childInput, completed: { ...completed, repaymentHash: word(39) } }, file), /different inputs/);
    assert.equal(readPrivateFile(file), original);
    unlinkSync(file);
  }
});
test("changed child intent or occupied saved nonce refuses without broadcasting", async () => {
  const account = privateKeyToAccount(generatePrivateKey()),
    call = { to: address(17), data: "0x1122" as Hex };
  const tx = {
    ...call,
    type: "eip1559" as const,
    chainId: 11155111,
    nonce: 3,
    gas: 100000n,
    maxFeePerGas: 2n,
    maxPriorityFeePerGas: 1n,
  };
  const signed = (await account.signTransaction(tx)) as TransactionSerialized,
    hash = keccak256(signed);
  let relayed = 0;
  const client = {
    getTransaction: async () => {
      throw new TransactionNotFoundError({ hash });
    },
    getTransactionCount: async () => 4,
  } as unknown as Reader;
  const wallet = {
    account,
    sendRawTransaction: async () => {
      relayed++;
      return hash;
    },
  } as unknown as Writer;
  await assert.rejects(relaySaved(client, wallet, hash, signed, { ...call, data: "0x1133" }), /intent/);
  await assert.rejects(
    relaySaved(client, { ...wallet, account: privateKeyToAccount(generatePrivateKey()) } as Writer, hash, signed, call),
    /intent/,
  );
  await assert.rejects(relaySaved(client, wallet, word(7), signed, call), /intent/);
  await assert.rejects(relaySaved(client, wallet, hash, signed, call), /nonce/);
  assert.equal(relayed, 0);
});

for (const [initial, prices, lost, amounts] of [
  [0n, [10n], false, [10n]],
  [12n, [10n], false, []],
  [4n, [10n, 12n], true, [6n, 2n]],
] as const) {
  test("parent mints only confirmed fee deficits and replays after payment, initial " + initial, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ens-fee-"));
    t.after(() => {
      for (const f of readdirSync(dir)) unlinkSync(join(dir, f));
      rmdirSync(dir);
    });
    const account = privateKeyToAccount(generatePrivateKey()),
      owner = account.address;
    let balance: bigint = initial,
      nonce = 0,
      registered = false,
      lose: boolean = lost,
      priceReads = 0,
      sub = address(4),
      res = address(5);
    const predicted = new Map<bigint, Address>(),
      txs = new Map<
        Hex,
        {
          hash: Hex;
          nonce: number;
          to: Address;
          input: Hex;
          value: bigint;
          from: Address;
          chainId: number;
          blockNumber: bigint;
          blockHash: Hex;
        }
      >();
    let incomplete = initial === 0n,
      falseRevert = initial === 12n,
      rejectHistoric = false,
      rejectCurrent = false,
      missingHeadHash = false,
      revealBlock: bigint | undefined;
    let unavailable: Hex | undefined;
    const minted: bigint[] = [];
    const price = () => prices[Math.min(priceReads, prices.length - 1)];
    const client = {
      getChainId: async () => 11155111,
      readContract: async ({
        address: contract,
        functionName: n,
        args = [],
        blockNumber,
      }: {
        address: Address;
        functionName: string;
        args?: unknown[];
        blockNumber?: bigint;
      }) => {
        if (n === "predictProxyAddress") {
          const salt = args[1] as bigint;
          if (!predicted.has(salt)) predicted.set(salt, address(20 + predicted.size));
          return predicted.get(salt);
        }
        if (n === "getState")
          return { status: registered ? 2 : 0, latestOwner: owner, expiry: 100000n, tokenId: 123n, resource: 456n };
        if (n === "isENSv2" || n === "isAvailable") return n === "isENSv2" || !registered;
        if (n === "getSubregistry") return contract === deployment.rootRegistry ? deployment.ethRegistry : sub;
        if (n === "getResolver")
          return (rejectHistoric && blockNumber !== undefined && blockNumber === revealBlock) ||
            (rejectCurrent && blockNumber !== revealBlock)
            ? address(60)
            : res;
        if (n === "ROOT_REGISTRY") return deployment.rootRegistry;
        if (n === "ETH_REGISTRY") return deployment.ethRegistry;
        if (n === "getRegisterPrice") {
          const p = price();
          priceReads++;
          return [p, 0n];
        }
        if (n === "balanceOf") return balance;
        if (n === "allowance") return 1000n;
        if (n === "MIN_COMMITMENT_AGE") return 0n;
        if (n === "MAX_COMMITMENT_AGE") return 100n;
        if (n === "commitmentAt") return 10n;
        if (n === "decimals") return 6;
        throw Error("Unexpected synthetic getter " + n);
      },
      getCode: async () => "0x6000",
      call: async () => ({ data: "0x" }),
      getBlock: async ({ blockNumber }: { blockNumber?: bigint } = {}) => ({
        number: blockNumber ?? BigInt(nonce + 10),
        timestamp: 15n,
        hash:
          missingHeadHash && (blockNumber === undefined || blockNumber === BigInt(nonce + 10))
            ? null
            : word(Number(blockNumber ?? BigInt(nonce + 10))),
      }),
      getTransactionCount: async () => nonce,
      getTransaction: async ({ hash }: { hash: Hex }) => {
        const tx = txs.get(hash);
        if (!tx) throw new TransactionNotFoundError({ hash });
        return tx;
      },
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        if (hash === unavailable) throw new TransactionReceiptNotFoundError({ hash });
        const tx = txs.get(hash)!;
        return { transactionHash: hash, status: "success", blockHash: tx.blockHash, blockNumber: tx.blockNumber };
      },
      waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => ({
        transactionHash: hash,
        status: incomplete ? null : falseRevert ? "reverted" : "success",
      }),
    } as unknown as Reader;
    const wallet = {
      account,
      prepareTransactionRequest: async (call: { to: Address; data: Hex }) => ({
        ...call,
        nonce,
        chainId: 11155111,
        type: "eip1559",
        gas: 100000n,
        maxFeePerGas: 2n,
        maxPriorityFeePerGas: 1n,
      }),
      signTransaction: (tx: TransactionSerializable) => account.signTransaction(tx),
      sendRawTransaction: async ({ serializedTransaction: signed }: { serializedTransaction: TransactionSerialized }) => {
        const tx = parseTransaction(signed),
          hash = keccak256(signed);
        assert.equal(tx.nonce, nonce);
        nonce++;
        txs.set(hash, {
          hash,
          nonce: tx.nonce!,
          from: owner,
          to: tx.to!,
          input: tx.data!,
          chainId: 11155111,
          value: 0n,
          blockNumber: BigInt(nonce),
          blockHash: word(nonce),
        });
        if (tx.to!.toLowerCase() === deployment.paymentToken.toLowerCase()) {
          const call = decodeFunctionData({ abi: tokenAbi, data: tx.data! });
          assert.equal(call.functionName, "mint");
          if (call.functionName === "mint") {
            balance += call.args[1];
            minted.push(call.args[1]);
          }
          if (lose) {
            lose = false;
            throw Error("Synthetic mint acknowledgement lost");
          }
        } else {
          const reveal = decodeFunctionData({ abi: registrarAbi, data: tx.data! });
          assert(reveal.functionName === "register");
          sub = reveal.args[3];
          res = reveal.args[4];
          registered = true;
          revealBlock = BigInt(nonce);
          balance -= price();
        }
        return hash;
      },
    } as unknown as Writer;
    let observed: TransactionEvidence[] = [];
    const run = () =>
      resumeRegistration(client, wallet, "synthetic-mint.eth", undefined, {
        fundDeficit: true,
        directory: dir,
        report: (rows) => {
          observed = rows;
        },
      });
    if (initial === 0n) {
      await assert.rejects(
        resumeRegistration(client, wallet, "synthetic-mint.eth", undefined, { directory: dir }),
        /Need .*raw units/,
      );
      assert.equal(
        existsSync(join(dir, ".register-synthetic-mint.json")),
        false,
        "an unfunded generic registration must not bind a name",
      );
    }
    if (incomplete) {
      await assert.rejects(run());
      const value = JSON.parse(readPrivateFile(join(dir, ".register-synthetic-mint.json")));
      assert(typeof value.pending?.signed === "string", "unknown wait status must retain the signed mint");
      incomplete = false;
    }
    if (lost) {
      await assert.rejects(run(), /acknowledgement lost/);
      assert.deepEqual(observed, [{ phase: "mint", hash: [...txs.keys()][0], status: "unconfirmed" }]);
    }
    if (falseRevert) {
      await assert.rejects(run());
      const saved = JSON.parse(readPrivateFile(join(dir, ".register-synthetic-mint.json")));
      assert(typeof saved.pending?.signed === "string", "a contradictory reverted reply must preserve the submitted bytes");
      falseRevert = false;
      rejectHistoric = true;
      await assert.rejects(run(), /reveal ownership, pointers/);
      assert.equal(nonce, 1);
      rejectHistoric = false;
      rejectCurrent = true;
      await assert.rejects(run(), /reveal ownership, pointers/);
      assert.equal(nonce, 1);
      rejectCurrent = false;
    }
    const result = await run();
    assert.deepEqual(minted, amounts);
    assert.equal(result.feeMints.length, amounts.length);
    const finalNonce = nonce;
    if (initial === 12n) {
      missingHeadHash = true;
      await assert.rejects(run(), /block|canonical/i);
      missingHeadHash = false;
      assert.equal(nonce, finalNonce);
    }
    assert.deepEqual(await run(), result);
    assert.equal(nonce, finalNonce);
    assert.deepEqual(minted, amounts);
    assert.deepEqual(
      observed,
      [...txs.keys()].map((hash) => ({ phase: hash === result.transactionHash ? "register" : "mint", hash, status: "success" })),
    );
    if (result.feeMints.length) {
      unavailable = result.feeMints[0].hash;
      await assert.rejects(run());
      assert.equal(
        observed.find((row) => row.hash === unavailable)?.status,
        "unconfirmed",
        "a previously verified mint with no current receipt cannot be reported as confirmed on a failed replay",
      );
      unavailable = undefined;
    }
    rejectHistoric = true;
    await assert.rejects(run(), /reveal ownership, pointers/);
    assert.equal(nonce, finalNonce);
    if (lost) {
      rejectHistoric = false;
      registered = false;
      unavailable = result.transactionHash;
      const path = join(dir, ".register-synthetic-mint.json"),
        legacy = JSON.parse(readPrivateFile(path));
      delete legacy.completed;
      writePrivateFile(path, JSON.stringify(legacy));
      await assert.rejects(run(), /legacy|reconcile|unconfirmed/i);
      assert.equal(nonce, finalNonce);
      assert.deepEqual(minted, amounts);
    }
  });
}
