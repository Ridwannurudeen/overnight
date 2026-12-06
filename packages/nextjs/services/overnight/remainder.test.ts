import type { Reader } from "../../../ens/src/chain";
import { deployment } from "../../../ens/src/deployment";
import type { DirectoryInput } from "../../../ens/src/directory";
import type { LenderTerms } from "../../../ens/src/records";
import type { Context, Ledger } from "./ledger";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { padHex, toHex } from "viem";
import type { Address } from "viem";

test("the common directory head retains the original parent owner, generation, resolver and subregistry", async () => {
  const { verifyRegistrationAt } = await import("../../scripts/remainder");
  const address = (i: number) => padHex(toHex(i), { size: 20 }) as Address,
    hash = (i: number) => padHex(toHex(i), { size: 32 });
  const original = { status: 2, latestOwner: address(1), tokenId: 9n, resource: 15n },
    head = { number: 31n, hash: hash(31) };
  let current = { ...original },
    resolver = address(3),
    registry = address(4);
  const client = {
    getTransactionReceipt: async () => ({
      transactionHash: hash(5),
      status: "success",
      blockNumber: 20n,
      blockHash: hash(20),
    }),
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({
      number: blockNumber,
      hash: hash(Number(blockNumber)),
    }),
    readContract: async ({
      address: a,
      functionName: n,
      blockNumber: b,
    }: {
      address: Address;
      functionName: string;
      blockNumber: bigint;
    }) => {
      if (n === "getState") return a === deployment.rootRegistry || b === 20n ? original : current;
      if (n === "getSubregistry")
        return a === deployment.rootRegistry ? deployment.ethRegistry : b === 20n ? address(4) : registry;
      if (n === "getResolver") return b === 20n ? address(3) : resolver;
      throw Error("Unexpected parent getter");
    },
  } as unknown as Reader;
  const check = () => verifyRegistrationAt(client, "fixture.eth", hash(5), address(4), head);
  await check();
  for (const changed of [{ latestOwner: address(10) }, { tokenId: 10n }, { resource: 16n }]) {
    current = { ...original, ...changed };
    await assert.rejects(check(), /registration/i);
  }
  current = { ...original };
  resolver = address(11);
  await assert.rejects(check(), /registration/i);
  resolver = address(3);
  registry = address(12);
  await assert.rejects(check(), /registration/i);
});

test("the observed offers use actual fixed-height market terms and the ordinary Gamma haircut refusal", async () => {
  const { verifyMarketOffers } = await import("../../scripts/remainder");
  const address = (i: number) => padHex(toHex(i), { size: 20 }),
    roles = ["alpha", "beta", "gamma", "agent", "bot", "guardian"] as const;
  const accounts = roles.map((role, i) => ({ role, address: address(i + 1) })),
    market = address(12);
  const members: LenderTerms[] = accounts.slice(0, 3).map((a, i) => ({
    name: a.role + ".fixture.eth",
    account: a.address,
    resolver: address(20 + i),
    rateBps: [440, 485, 250][i],
    haircutBps: 200,
    liquidationThresholdBps: 9900,
    callFloorBps: i === 0 ? 8000 : 9900,
    maxPrincipalCents: 2000000n,
    maxTermDays: 60,
    repaymentPreference: "Desk cash",
    agentContext: "Treasury bills",
    hederaAccountId: "0.0." + String(85 + i),
    lendingContract: market,
    consent: "valid" as const,
    notice: "Current terms.",
  }));
  let gamma = 600n;
  const read: Ledger["read"] = async (_to, _abi, name, args, block) => {
    assert([22n, 29n].includes(block!));
    if (name === "mandates") return [accounts[5].address, 2000000n, 1000n, 1000000n];
    if (name === "lenderAllowed") return true;
    if (name === "balanceOf") return 2000000n;
    if (name === "lenderTerms")
      return args![0] === members[2].account ? [block === 22n ? 600n : gamma, 9500n, true] : [200n, 9900n, true];
    throw Error("Unexpected market getter");
  };
  const ctx = {
    store: { accounts, remainder: { parent: "fixture.eth", market, accountsBlock: { number: "22" } } },
    desk: { token: { address: address(30) } },
    ledger: { read },
  } as unknown as Context;
  const checked = () =>
    verifyMarketOffers(ctx, { lenders: members, rejected: [] }, members, 29n, 2000n, {
      assess: async () => ({ status: "parse-error", reason: "Fixture" }),
    });
  const offers = await checked();
  assert.deepEqual(
    offers.map(o => o.reason),
    [null, null, "haircut-mismatch"],
  );
  assert.deepEqual([offers[2].marketHaircutBps, offers[2].marketThresholdBps], ["600", "9500"]);
  gamma = 700n;
  await assert.rejects(checked(), /published market terms/);
});

test("the child's subregistry stays at the original zero address at the common proof block", async () => {
  const { verifyRegistrationAt } = await import("../../scripts/remainder");
  const address = (i: number) => padHex(toHex(i), { size: 20 }),
    hash = (i: number) => padHex(toHex(i), { size: 32 });
  let sub = address(0);
  const client = {
    getTransactionReceipt: async () => ({
      transactionHash: hash(5),
      status: "success",
      blockNumber: 20n,
      blockHash: hash(20),
    }),
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({
      number: blockNumber,
      hash: hash(Number(blockNumber)),
    }),
    readContract: async ({
      address: a,
      functionName: n,
      blockNumber: b,
    }: {
      address: Address;
      functionName: string;
      blockNumber: bigint;
    }) => {
      if (n === "getState") return { status: 2, latestOwner: address(1), tokenId: 9n, resource: 15n };
      if (n === "getResolver") return address(7);
      if (n === "getSubregistry")
        return a.toLowerCase() === deployment.rootRegistry.toLowerCase()
          ? deployment.ethRegistry
          : a.toLowerCase() === deployment.ethRegistry.toLowerCase()
            ? address(4)
            : b === 20n
              ? address(0)
              : sub;
      throw Error("Unexpected registry getter");
    },
  } as unknown as Reader;
  const check = () =>
    verifyRegistrationAt(client, "alpha.fixture.eth", hash(5), address(0), { number: 31n, hash: hash(31) }, address(4));
  await check();
  sub = address(8);
  await assert.rejects(check(), /subregistry|registration/i);
});

test("both lender commands require ambient testnet permission and explicit broadcast before provider configuration", async () => {
  const { runRemainder } = await import("../../scripts/remainder");
  await assert.rejects(runRemainder("fund", false), /--broadcast/);
  for (const args of [
    ["scripts/fund-lenders.ts", "--broadcast"],
    ["scripts/register-directory.ts", "--remaining", "--parent", "fixture.eth", "--broadcast"],
  ]) {
    const r = spawnSync(process.execPath, ["--import", "tsx", ...args], {
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
      },
      windowsHide: true,
      encoding: "utf8",
      timeout: 20000,
    });
    assert.equal(r.status, 1);
    const out = JSON.parse(r.stderr);
    assert.equal(out.status, "incomplete");
    assert.match(out.message, /ambient OVERNIGHT_TESTNET_GO=yes/);
  }
});

test("the completed directory checks original published terms and separates a later notice from current membership", async () => {
  const { directoryMember } = await import("../../scripts/remainder");
  const address = (i: number) => padHex(toHex(i), { size: 20 });
  const records = {
    rateBps: 440,
    haircutBps: 200,
    liquidationThresholdBps: 9900,
    callFloorBps: 8000,
    maxPrincipalCents: "2000000",
    maxTermDays: 60,
    repaymentPreference: "Desk cash",
    agentContext: "Treasury bills",
    hederaAccountId: "0.0.81",
    lendingContract: address(6),
    notice: "Calm",
  };
  const input: DirectoryInput = {
    parent: "fixture.eth",
    label: "alpha",
    lender: address(5),
    published: false,
    completedBlock: "9",
    gateHash: padHex("0x01"),
    records,
  };
  const member: LenderTerms = {
    ...records,
    maxPrincipalCents: 2000000n,
    consent: "valid",
    name: "alpha.fixture.eth",
    account: input.lender,
    resolver: address(7),
  };
  const check = (items: LenderTerms[], original = true) =>
    directoryMember({ lenders: items, rejected: [] }, input, member.resolver, original);
  assert.equal(check([{ ...member, name: "independent.fixture.eth" }, member]).name, member.name);
  for (const change of [
    { notice: "Later" },
    { rateBps: 450 },
    { haircutBps: 260 },
    { callFloorBps: 9900 },
    { maxPrincipalCents: 25n },
  ])
    assert.throws(() => check([{ ...member, ...change }]), /directory terms/i);
  assert.equal(check([{ ...member, notice: "Later" }], false).notice, "Later");
  for (const change of [
    { resolver: address(3) },
    { account: address(4) },
    { hederaAccountId: "0.0.82" },
    { lendingContract: address(13) },
  ])
    assert.throws(() => check([{ ...member, ...change }], false), /directory identity/i);
  assert.throws(() => check([member, member]), /directory identity/i);
});

test("the three child histories share one parent and fee proof and reject conflicting uses of a hash", async () => {
  const { directoryHistory, publishChild } = await import("../../scripts/register-directory");
  const hash = (n: number) => padHex(toHex(n), { size: 32 });
  const parent = { phase: "register", hash: hash(1), status: "success" } as const,
    mint = { phase: "mint", hash: hash(2), status: "success" } as const;
  const children = (["alpha-register", "beta-register", "gamma-register"] as const).map((phase, i) => [
    mint,
    parent,
    { phase, hash: hash(i + 3), status: "success" as const },
  ]);
  assert.deepEqual(
    directoryHistory(children).map(r => r.phase),
    ["mint", "register", "alpha-register", "beta-register", "gamma-register"],
  );
  const address = (i: number) => padHex(toHex(i), { size: 20 }) as Address;
  const history = [
    parent,
    { phase: "beta-resolver", hash: hash(6), status: "success" },
    { phase: "beta-register", hash: hash(7), status: "success" },
  ] as const;
  const raw = {
    parent: "fixture.eth",
    name: "beta.fixture.eth",
    lender: address(1),
    market: address(2),
    subregistry: address(3),
    resolver: address(4),
    parentHash: parent.hash,
    factoryHash: hash(6),
    childHash: hash(7),
    feeMints: [],
    transactions: [...history],
  };
  let observed = 0;
  const p = await publishChild(
    { parent: raw.parent, lender: raw.lender, records: { lendingContract: raw.market } } as DirectoryInput,
    async (_input, progress) => {
      progress!([...history]);
      return raw;
    },
    rows => {
      assert.deepEqual(directoryHistory([rows]), rows);
      observed++;
    },
  );
  assert(observed >= 2);
  assert.deepEqual(directoryHistory([p.transactions, p.transactions]), p.transactions);
  let retained = directoryHistory([p.transactions]);
  await assert.rejects(
    publishChild(
      { parent: raw.parent, lender: raw.lender, records: { lendingContract: raw.market } } as DirectoryInput,
      async (_input, progress) => {
        progress!([{ ...parent, status: "unconfirmed" }]);
        progress!([{ ...parent, phase: "approve" }]);
        return raw;
      },
      rows => {
        retained = directoryHistory([p.transactions, rows], true);
      },
    ),
    /conflicting/i,
  );
  assert.deepEqual(retained, p.transactions);
  const input = { parent: raw.parent, lender: raw.lender, records: { lendingContract: raw.market } } as DirectoryInput;
  const statuses: string[] = [];
  await publishChild(
    input,
    async (_input, progress) => {
      progress!([parent]);
      progress!([{ ...parent, status: "unconfirmed" }]);
      return raw;
    },
    rows => {
      statuses.push(rows.find(r => r.hash === parent.hash)!.status);
    },
  );
  assert.deepEqual(statuses, ["success", "success", "success"]);
  await assert.rejects(
    publishChild(
      input,
      async (_input, progress) => {
        progress!([parent]);
        progress!([{ ...parent, phase: "approve" }]);
        return raw;
      },
      () => {},
    ),
    /conflicting/i,
  );
  for (const rows of [
    [parent, { ...parent, status: "unconfirmed" as const }],
    [{ ...parent, status: "unconfirmed" as const }, parent],
  ])
    assert.equal(
      directoryHistory(
        rows.map(r => [r]),
        true,
      )[0].status,
      "success",
    );
  assert.throws(() => directoryHistory([[parent], [{ ...parent, status: "reverted" }]], true), /conflicting/i);
  for (const changed of [
    { ...mint, status: "reverted" as const },
    { ...mint, phase: "approve" as const },
  ])
    assert.throws(() => directoryHistory([...children, [changed]]), /conflicting/i);
});
