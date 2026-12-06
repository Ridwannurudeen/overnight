import assert from "node:assert/strict";
import { test } from "node:test";
import {
  profileAbi,
  publishNotice,
  reader,
  send,
  type Reader,
  type Writer,
} from "../src/chain.js";
import {
  encodeAbiParameters,
  encodeFunctionResult,
  keccak256,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { resolverAbi, universalAbi } from "../src/abis.js";
import { deployment } from "../src/deployment.js";
import {
  decodeHederaAccount,
  encodeHederaAccount,
  keys,
  parseRecords,
  textRecords,
  type LenderRecords,
} from "../src/records.js";

const records: LenderRecords = {
  rateBps: 450,
  haircutBps: 2000,
  liquidationThresholdBps: 9900,
  callFloorBps: 8000,
  maxPrincipalCents: 9007199254740993n,
  maxTermDays: 30,
  repaymentPreference: "USDC on Hedera testnet",
  hederaAccountId: "0.0.123456",
  lendingContract: "0x0000000000000000000000000000000000001234",
  notice: "Open for lending",
  agentContext: "Treasury-backed lender on Hedera testnet.",
  agentEndpoints: { a2a: "https://example.com/a2a" },
};

test("the directory reader disables offchain gateway fetches", () => {
  assert.equal(reader("http://127.0.0.1:1").ccipRead, false);
});

test("terms retain exact cents and standard Hedera/agent records", () => {
  assert.deepEqual(
    parseRecords(
      textRecords(records),
      encodeHederaAccount(records.hederaAccountId),
      records.lendingContract,
    ),
    records,
  );
  assert.equal(
    encodeHederaAccount("1.2.3"),
    "0x0000000100000000000000020000000000000003",
  );
  assert.equal(
    decodeHederaAccount(
      encodeHederaAccount(
        "4294967295.18446744073709551615.18446744073709551615",
      ),
    ),
    "4294967295.18446744073709551615.18446744073709551615",
  );
});

test("missing, malformed and out-of-range text records fail closed", () => {
  for (const key of Object.values(keys)) {
    if (key === keys.callFloorBps) continue;
    const texts = textRecords(records);
    delete texts[key];
    assert.throws(
      () =>
        parseRecords(
          texts,
          encodeHederaAccount(records.hederaAccountId),
          records.lendingContract,
        ),
      /Missing required/,
    );
  }
  for (const [key, value] of [
    [keys.rateBps, "-1"],
    [keys.rateBps, "1.5"],
    [keys.rateBps, "1e2"],
    [keys.rateBps, "01"],
    [keys.rateBps, "9007199254740992"],
    [keys.haircutBps, "10001"],
    [keys.maxPrincipalCents, "0"],
    [keys.maxTermDays, "0"],
    ["agent-endpoint[a2a]", "not-a-url"],
    ["agent-endpoint[a2a]", "javascript:alert(1)"],
  ]) {
    assert.throws(() =>
      parseRecords(
        { ...textRecords(records), [key]: value },
        encodeHederaAccount(records.hederaAccountId),
        records.lendingContract,
      ),
    );
  }
});

test("terms include the liquidation threshold", () => {
  const key = "xyz.gudman.overnight.threshold-bps";
  for (const threshold of [1, 9900, 10000]) {
    const texts = textRecords({
      ...records,
      liquidationThresholdBps: threshold,
      callFloorBps: threshold,
    });
    assert.equal(texts[key], String(threshold));
    assert.equal(
      parseRecords(
        texts,
        encodeHederaAccount(records.hederaAccountId),
        records.lendingContract,
      ).liquidationThresholdBps,
      threshold,
    );
  }
});

test("an absent call floor defaults to the threshold; explicit floors must be canonical and within it", () => {
  const key = "xyz.gudman.overnight.call-floor-bps";
  const texts = textRecords({ ...records, callFloorBps: 8000 });
  const read = (v: Record<string, string>) =>
    parseRecords(
      v,
      encodeHederaAccount(records.hederaAccountId),
      records.lendingContract,
    ).callFloorBps;
  assert.equal(texts[key], "8000");
  assert.equal(read(texts), 8000);
  delete texts[key];
  assert.equal(read(texts), 9900);
  assert.equal(read({ ...texts, [key]: "" }), 9900);
  for (const value of ["0", "9901", "-1", "01", "1.5", " "])
    assert.throws(() => read({ ...texts, [key]: value }), /call-floor-bps/);
});

test("missing or out-of-range threshold fails closed", () => {
  for (const value of ["", "0", "10001", "1.5", "001", "-1"]) {
    const texts = {
      ...textRecords(records),
      ["xyz.gudman.overnight.threshold-bps"]: value,
    };
    assert.throws(
      () =>
        parseRecords(
          texts,
          encodeHederaAccount(records.hederaAccountId),
          records.lendingContract,
        ),
      /threshold-bps/,
    );
  }
});

test("field bounds count UTF-8 bytes and reject excess without truncation", () => {
  const fields = [
    [keys.notice, 2000],
    [keys.agentContext, 1000],
    [keys.repaymentPreference, 200],
  ] as const;
  for (const [key, limit] of fields) {
    const exact = "é".repeat(limit / 2);
    const read = (value: string) =>
      parseRecords(
        { ...textRecords(records), [key]: value },
        encodeHederaAccount(records.hederaAccountId),
        records.lendingContract,
      );
    assert(Object.values(read(exact)).includes(exact));
    assert.throws(() => read(exact + "a"), new RegExp(key));
  }
  for (const protocol of ["a2a", "mcp", "web"] as const) {
    const endpoint = "https://example.com/".padEnd(512, "x");
    const exact = { ...records, agentEndpoints: { [protocol]: endpoint } };
    assert.equal(textRecords(exact)[`agent-endpoint[${protocol}]`], endpoint);
    assert.throws(
      () =>
        textRecords({
          ...records,
          agentEndpoints: { [protocol]: endpoint + "a" },
        }),
      /endpoint/,
    );
  }
  assert.equal(
    textRecords({ ...records, maxPrincipalCents: BigInt("9".repeat(30)) })[
      keys.maxPrincipalCents
    ],
    "9".repeat(30),
  );
  for (const key of [
    keys.rateBps,
    keys.haircutBps,
    "xyz.gudman.overnight.threshold-bps",
    keys.maxPrincipalCents,
    keys.maxTermDays,
  ]) {
    assert.throws(
      () =>
        parseRecords(
          { ...textRecords(records), [key]: "9".repeat(31) },
          encodeHederaAccount(records.hederaAccountId),
          records.lendingContract,
        ),
      /30/,
    );
  }
});

test("Hedera numeric IDs and EVM addresses are validated independently", () => {
  for (const id of [
    "0.0.0",
    "00.0.123",
    "0.0.-1",
    "4294967296.0.1",
    "0.18446744073709551616.1",
    "0.0.18446744073709551616",
  ])
    assert.throws(() => encodeHederaAccount(id));
  for (const native of ["0x", "0x12"] as const)
    assert.throws(() =>
      parseRecords(textRecords(records), native, records.lendingContract),
    );
  for (const contract of [
    "0x",
    "0x12",
    "0x0000000000000000000000000000000000000000",
  ] as const)
    assert.throws(() =>
      parseRecords(
        textRecords(records),
        encodeHederaAccount(records.hederaAccountId),
        contract,
      ),
    );
});

test("a write confirms only its own broadcast hash with replacement checks disabled", async () => {
  const bytes = "0x1234" as const,
    hash = keccak256(bytes);
  const replacement = ("0x" + "b".repeat(64)) as Hex;
  const target = "0x0000000000000000000000000000000000001234";
  let mined = replacement,
    reported = hash;
  let options: unknown,
    waits = 0;
  const account = {
    type: "local",
    address: target,
    signTransaction: async () => bytes,
  };
  const wallet = {
    account,
    sendTransaction: async (input: { account?: typeof account }) => {
      await (input.account ?? account).signTransaction();
      return reported;
    },
  } as unknown as Writer;
  const client = {
    call: async () => ({}),
    waitForTransactionReceipt: async (args: unknown) => {
      waits++;
      options = args;
      return { status: "success", transactionHash: mined };
    },
  } as unknown as Reader;
  await assert.rejects(send(client, wallet, target, "0x1234"), /receipt/i);
  mined = hash;
  assert.equal(
    (await send(client, wallet, target, "0x1234")).transactionHash,
    hash,
  );
  assert.deepEqual(options, { hash, checkReplacement: false });
  reported = mined = replacement;
  await assert.rejects(send(client, wallet, target, "0x1234"), /signed/i);
  assert.equal(waits, 2);
});

test("an otherwise valid notice on an orphaned receipt block does not confirm canonical publication", async () => {
  const bytes = "0x2345" as const,
    hash = keccak256(bytes),
    blockHash = keccak256("0xabcd"),
    other = keccak256("0xfefe");
  const holder: Address = "0x0000000000000000000000000000000000000001",
    resolver: Address = "0x0000000000000000000000000000000000000002";
  const market = records.lendingContract,
    notice = "Terms unchanged";
  let input: Hex = "0x",
    proofRead = false,
    canonical = other;
  const account = {
    type: "local",
    address: holder,
    signTransaction: async () => bytes,
  };
  const wallet = {
    account,
    sendTransaction: async (req: { account: typeof account; data: Hex }) => {
      input = req.data;
      await req.account.signTransaction();
      return hash;
    },
  } as unknown as Writer;
  const client = {
    getChainId: async () => 11155111,
    readContract: async ({ functionName }: { functionName: string }) =>
      functionName === "isENSv2"
        ? true
        : functionName === "ROOT_REGISTRY"
          ? deployment.rootRegistry
          : deployment.ethRegistry,
    call: async ({ to }: { to: Address }) => {
      if (to !== deployment.universalResolver) return {};
      proofRead = true;
      const encoded = encodeFunctionResult({
        abi: resolverAbi,
        functionName: "multicall",
        result: [
          encodeAbiParameters([{ type: "bytes" }], [toHex(notice)]),
          encodeAbiParameters([{ type: "address" }], [holder]),
          encodeAbiParameters([{ type: "bytes" }], [market]),
          encodeFunctionResult({
            abi: profileAbi,
            functionName: "hasAddr",
            result: true,
          }),
        ],
      });
      return {
        data: encodeFunctionResult({
          abi: universalAbi,
          functionName: "resolve",
          result: [encoded, resolver],
        }),
      };
    },
    waitForTransactionReceipt: async () => ({
      status: "success",
      transactionHash: hash,
      blockHash,
      blockNumber: 12n,
    }),
    getTransactionReceipt: async () => ({
      status: "success",
      transactionHash: hash,
      blockHash,
      blockNumber: 12n,
    }),
    getTransaction: async () => ({
      hash,
      from: holder,
      to: resolver,
      input,
      blockHash,
      blockNumber: 12n,
      chainId: 11155111,
      value: 0n,
    }),
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
      assert(proofRead);
      assert.equal(blockNumber, 12n);
      return { number: blockNumber, hash: canonical };
    },
  } as unknown as Reader;
  await assert.rejects(
    publishNotice(client, wallet, "a.fixture.eth", resolver, market, notice),
    /canonical|block changed/i,
  );
  canonical = blockHash;
  proofRead = false;
  assert.equal(
    (
      await publishNotice(
        client,
        wallet,
        "a.fixture.eth",
        resolver,
        market,
        notice,
      )
    ).transactionHash,
    hash,
  );
});
