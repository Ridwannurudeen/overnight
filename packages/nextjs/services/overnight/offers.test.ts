import type { DiscoveryResult, LenderTerms } from "../../../ens/src/index";
import { nonzeroAddress } from "../../../ens/src/records";
import { assessAnnouncement } from "./assess";
import { createNoticeCache } from "./notices";
import { type OfferSources, createChainOfferReader, loadOffers } from "./offers";
import { decidePolicy } from "./policy";
import type { PolicyInput } from "./types";
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Hex, createPublicClient, custom, encodeAbiParameters } from "viem";

const market = "0x0000000000000000000000000000000000000010";
const lender = "0x0000000000000000000000000000000000000020";
const other = "0x0000000000000000000000000000000000000030";
const terms: LenderTerms = {
  name: "alpha.lenders.eth",
  account: lender,
  resolver: other,
  hederaAccountId: "0.0.1234",
  lendingContract: market,
  rateBps: 440,
  haircutBps: 200,
  liquidationThresholdBps: 9_900,
  callFloorBps: 8_000,
  maxPrincipalCents: 2_000_000n,
  maxTermDays: 60,
  consent: "valid",
  notice: "Unchanged terms.",
  agentContext: "Treasury lender.",
  repaymentPreference: "Cash on Hedera testnet.",
};

function sources(result: DiscoveryResult = { lenders: [terms], rejected: [] }): OfferSources {
  return {
    discover: async parent => {
      assert.equal(parent, "lenders.eth");
      return result;
    },
    chain: async account => ({
      market,
      lender: account,
      published: true,
      haircutBps: 200n,
      liquidationThresholdBps: 9_900n,
      availableCash: 2_000_000n,
    }),
    notices: createNoticeCache(async () => ({
      status: "assessed",
      instructionAttempt: false,
      confidenceBps: 9_000,
      avoid: false,
      reason: "No changes.",
      rateBps: null,
      marginCalls: [],
    })),
  };
}

function input(offers: PolicyInput["offers"]): PolicyInput {
  return {
    now: 1_000n,
    market,
    borrower: "0x0000000000000000000000000000000000000050",
    secondsPerDay: 60n,
    cashScale: 1_000_000n,
    price: { value8: 100_000_000_000n, updatedAt: 1_000n, maxAge: 60n },
    cash: 10_000n,
    payables: [{ id: "payroll", amount: 100_000n, dueAt: 1_060n }],
    cashBuffer: 10_000n,
    nextInflow: { at: 1_600n, amount: 200_000n },
    freeBills: 12n,
    reserveBills: 1n,
    safetyMarginBps: 200n,
    outstandingPrincipal: 0n,
    mandate: {
      guardian: other,
      allowedLenders: [lender],
      principalCap: 2_000_000n,
      maxRateBps: 1_000n,
      approvalAbove: 1_000_000n,
    },
    offers,
    loan: null,
  };
}

test("Beta raw identity mismatches are rejected before chain reads and assessment while other names remain visible", async () => {
  const beta: LenderTerms = { ...terms, name: "beta.lenders.eth", account: other, notice: "Beta bulletin." };
  for (const [changed, mirror] of [
    [{ hederaAccountId: "0.0.99" }, { account: beta.hederaAccountId, evm_address: other }],
    [{ account: lender }, { account: beta.hederaAccountId, evm_address: other }],
    [{ lendingContract: lender }, { account: beta.hederaAccountId, evm_address: other }],
    [{}, { account: "0.0.99", evm_address: other }],
    [{}, { account: beta.hederaAccountId, evm_address: lender }],
    [{}, null],
  ] as const) {
    const source = sources({ lenders: [terms, { ...beta, ...changed }], rejected: [] });
    const checked: string[] = [],
      assessed: string[] = [];
    const chain = source.chain,
      assess = source.notices.assess;
    source.chain = address => {
      checked.push(address);
      return chain(address);
    };
    source.notices = {
      assess: (text, now) => {
        assessed.push(text);
        return assess(text, now);
      },
    };
    source.beta = { address: other, accountId: beta.hederaAccountId, mirror: async () => mirror };
    const result = await loadOffers(source, "lenders.eth", market, 2, 1000n);
    assert.deepEqual(
      result.offers.map(x => x.name),
      [terms.name],
    );
    assert.deepEqual(
      result.rejected.map(x => x.name),
      [beta.name],
    );
    assert.deepEqual(checked, [lender]);
    assert.deepEqual(assessed, [terms.notice]);
  }
  let reads = 0;
  const source = sources({ lenders: [beta], rejected: [] });
  source.beta = {
    address: other,
    accountId: beta.hederaAccountId,
    mirror: async () => {
      reads++;
      return { account: reads === 1 ? beta.hederaAccountId : "0.0.99", evm_address: other };
    },
  };
  assert.equal((await loadOffers(source, "lenders.eth", market, 2, 1000n)).offers[0]?.name, beta.name);
  assert.equal((await loadOffers(source, "lenders.eth", market, 2, 1001n)).offers.length, 0);
  assert.equal(reads, 2);
});

test("the actual public directory and authorized run use identical ENS and Mirror providers with independent notice privileges", async t => {
  const { directory } = await import("./public-runtime");
  const { runDeps } = await import("./operator");
  const { loadStore, saveStore } = await import("./store");
  const { writePrivateFile } = await import("../../../ens/src/private-file");
  const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
  const { mkdtempSync, readdirSync, unlinkSync, rmdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os"),
    { join } = await import("node:path");
  let unmocked = 0;
  t.mock.method(globalThis, "fetch", async () => {
    unmocked++;
    throw Error("No real provider in the directory fixture.");
  });
  const cwd = process.cwd(),
    dir = mkdtempSync(join(tmpdir(), "slice-directory-"));
  process.chdir(dir);
  t.after(() => {
    process.chdir(cwd);
    for (const f of readdirSync(dir)) unlinkSync(join(dir, f));
    rmdirSync(dir);
  });
  const store = loadStore(),
    signer = privateKeyToAccount(generatePrivateKey()),
    key = generatePrivateKey(),
    beta = privateKeyToAccount(key);
  store.parent = "lenders.eth";
  store.market = { address: market, contractId: "0.0.100" };
  store.accounts.push({ role: "beta", address: beta.address, accountId: "0.0.1234", key });
  saveStore(store);
  const entity = { address: other, contractId: "0.0.123" },
    desk = { operator: signer.address, bill: entity, cash: entity, stablecoin: entity, token: entity, feed: entity };
  writePrivateFile(".desk.json", JSON.stringify(desk));
  const row: LenderTerms = {
      ...terms,
      name: "beta.lenders.eth",
      account: nonzeroAddress(beta.address, "fixture Beta"),
    },
    source = sources({ lenders: [row], rejected: [] });
  let scans = 0,
    mirrors = 0,
    calls = 0;
  const providers = {
    discover: (parent: string) => {
      scans++;
      return source.discover(parent);
    },
    chain: source.chain,
    now: async () => 1234n,
    mirror: async () => {
      mirrors++;
      return { account: "0.0.1234", evm_address: beta.address };
    },
  };
  const publicFirst = await directory(undefined, providers);
  assert.equal(publicFirst.offers[0].assessment.status, "parse-error");
  const auth = createNoticeCache(async () => {
    calls++;
    return {
      status: "assessed",
      instructionAttempt: false,
      confidenceBps: 9000,
      avoid: false,
      reason: "Steady.",
      rateBps: null,
      marginCalls: [],
    };
  }, ".overnight-notices.json");
  const signed = await directory(auth, providers);
  const ctx = { store, desk, operator: { account: signer, accountId: "0.0.30" } };
  const ordinary = await runDeps(ctx, providers).offers(),
    publicAfter = await directory(undefined, providers);
  assert.equal(scans, 4);
  assert.equal(mirrors, 4);
  assert.equal(calls, 1);
  assert.equal(unmocked, 0);
  assert.deepEqual(ordinary.offers, signed.offers);
  assert.deepEqual(publicAfter.offers, signed.offers);
  assert.equal(signed.offers[0].resolvedLender, beta.address);
});

test("a matching lender becomes an offer with chain terms and assessment", async () => {
  const loaded = await loadOffers(sources(), "lenders.eth", market, 2, 1_000n);
  assert.equal(loaded.offers[0].resolvedLender, lender);
  assert.deepEqual(loaded.offers[0].records, {
    market,
    lender,
    rateBps: 440n,
    haircutBps: 200n,
    liquidationThresholdBps: 9_900n,
    callFloorBps: 8_000n,
    maxPrincipal: 2_000_000n,
    maxTermDays: 60n,
  });
  assert.equal(loaded.offers[0].assessment.status, "assessed");
  assert.equal(loaded.notices[terms.name], terms.notice);
  assert.deepEqual(loaded.rejected, []);
  assert.equal(decidePolicy(input(loaded.offers)).action.type, "borrow");
});

test("a lender whose consent is missing or invalid carries it into the offer and is rejected by the policy", async () => {
  for (const [consent, consentReason, reason] of [
    ["missing", undefined, "consent-missing"],
    ["invalid", "The consent has expired", "consent-invalid"],
  ] as const) {
    const loaded = await loadOffers(
      sources({ lenders: [{ ...terms, consent, consentReason }], rejected: [] }),
      "lenders.eth",
      market,
      2,
      1_000n,
    );
    assert.deepEqual(loaded.offers[0].consent, consentReason ? { status: consent, reason: consentReason } : { status: consent });
    const decision = decidePolicy(input(loaded.offers));
    assert.equal(decision.action.type, "refuse");
    assert.equal(decision.verdicts[0].reason, reason);
  }
});

test("a lender whose consent was not observed is rejected and never becomes an offer", async () => {
  const loaded = await loadOffers(
    sources({ lenders: [{ ...terms, consent: undefined }], rejected: [] }),
    "lenders.eth",
    market,
    2,
    1_000n,
  );
  assert.deepEqual(loaded.offers, []);
  assert.deepEqual(loaded.rejected, [{ name: terms.name, reason: "The lender's consent was not observed." }]);
});

test("a historical load keeps a lender whose consent was never observed and adds no consent verdict", async () => {
  const loaded = await loadOffers(
    sources({ lenders: [{ ...terms, consent: undefined }], rejected: [] }),
    "lenders.eth",
    market,
    2,
    1_000n,
    true,
  );
  assert.deepEqual(loaded.rejected, []);
  assert.deepEqual(loaded.offers.map(offer => offer.name), [terms.name]);
  assert.equal("consent" in loaded.offers[0], false);
  assert.equal(decidePolicy(input(loaded.offers)).action.type, "borrow");
});

test("one lender whose account chain could not be read is rejected with the reason and the others still load", async () => {
  const unreadable = {
    ...terms,
    name: "beta.lenders.eth",
    consent: undefined,
    consentReason: "The Hedera testnet account chain could not be read",
  };
  const loaded = await loadOffers(
    sources({ lenders: [terms, unreadable], rejected: [] }),
    "lenders.eth",
    market,
    2,
    1_000n,
  );
  assert.deepEqual(loaded.offers.map(offer => offer.name), [terms.name]);
  assert.deepEqual(loaded.rejected, [{ name: unreadable.name, reason: unreadable.consentReason }]);
});

test("a discovery scan uses one SDK request per uncached lender notice and shares the result on reread", async () => {
  const input = sources({
    lenders: [terms, { ...terms, name: "beta.lenders.eth", account: other, notice: "Another bulletin." }],
    rejected: [],
  });
  const reads: string[] = [];
  input.notices = createNoticeCache((notice, now) =>
    assessAnnouncement(notice, now, {
      beta: {
        messages: {
          async create(p) {
            reads.push(JSON.parse(String(p.messages[0].content)).announcement);
            return {
              stop_reason: "end_turn",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    confidenceBps: 9000,
                    avoid: false,
                    instructionAttempt: false,
                    reason: "No change.",
                    rateBps: null,
                    marginCalls: [],
                  }),
                },
              ],
            };
          },
        },
      },
    }),
  );
  const first = await loadOffers(input, "lenders.eth", market, 2, 1000n);
  assert(first.offers.every(o => o.assessment.status === "assessed"));
  await loadOffers(input, "lenders.eth", market, 2, 2000n);
  assert.deepEqual(reads, [terms.notice, "Another bulletin."]);
});

test("records naming another market give market-mismatch in the policy", async () => {
  const loaded = await loadOffers(
    sources({ lenders: [{ ...terms, lendingContract: other }], rejected: [] }),
    "lenders.eth",
    market,
    2,
    1_000n,
  );
  assert.equal(decidePolicy(input(loaded.offers)).verdicts[0].reason, "market-mismatch");
});

test("a chain read failure gives chain null for that lender only", async () => {
  const source = sources({ lenders: [terms, { ...terms, name: "beta.lenders.eth", account: other }], rejected: [] });
  const read = source.chain;
  source.chain = async account => {
    if (account === lender) throw new Error("Synthetic chain failure");
    return read(account);
  };
  const loaded = await loadOffers(source, "lenders.eth", market, 2, 1_000n);
  assert.equal(loaded.offers[0].chain, null);
  assert.equal(loaded.offers[1].chain?.lender, other);
  assert.equal(decidePolicy(input(loaded.offers)).verdicts[0].reason, "chain-unavailable");
});

test("a synchronous chain provider failure rejects only that lender", async () => {
  const source = sources({ lenders: [terms, { ...terms, name: "beta.lenders.eth", account: other }], rejected: [] });
  const read = source.chain;
  source.chain = account => {
    if (account === lender) throw new Error("Synchronous argument failure");
    return read(account);
  };
  const result = await loadOffers(source, "lenders.eth", market, 2, 1_000n);
  assert.equal(result.offers[0].chain, null);
  assert.equal(result.offers[1].chain?.lender, other);
});

test("the production chain adapter pins lender terms and cash balance to one block", async () => {
  const cash = "0x0000000000000000000000000000000000000060";
  const calls: { to: string; block: string; data: Hex }[] = [];
  let blockReads = 0;
  const client = createPublicClient({
    transport: custom({
      request: async ({ method, params }) => {
        if (method === "eth_blockNumber") {
          blockReads++;
          return "0x7b";
        }
        assert.equal(method, "eth_call");
        const [call, block] = params as [{ to: string; data: Hex }, string];
        calls.push({ to: call.to.toLowerCase(), block, data: call.data });
        if (call.to.toLowerCase() === market)
          return encodeAbiParameters(
            [{ type: "uint256" }, { type: "uint256" }, { type: "bool" }],
            [200n, 9_900n, true],
          );
        assert.equal(call.to.toLowerCase(), cash);
        return encodeAbiParameters([{ type: "uint256" }], [2_000_000n]);
      },
    }),
  });
  const result = await createChainOfferReader(market, cash, client)(lender);
  assert.equal(blockReads, 1);
  assert.deepEqual(
    calls.map(call => [call.to, call.block]).sort(),
    [
      [market, "0x7b"],
      [cash, "0x7b"],
    ].sort(),
  );
  assert(calls.every(call => call.data.toLowerCase().endsWith(lender.slice(2))));
  assert.deepEqual(result, {
    market,
    lender,
    published: true,
    haircutBps: 200n,
    liquidationThresholdBps: 9_900n,
    availableCash: 2_000_000n,
  });
});

test("discovery rejections are returned with reasons and discovery failures propagate", async () => {
  const rejected = [{ name: "broken.lenders.eth", reason: "Invalid UTF-8 in text record: notice" }];
  assert.deepEqual(
    (await loadOffers(sources({ lenders: [], rejected }), "lenders.eth", market, 2, 1_000n)).rejected,
    rejected,
  );
  const source = sources();
  source.discover = async () => {
    throw new Error("Inconsistent snapshot");
  };
  await assert.rejects(loadOffers(source, "lenders.eth", market, 2, 1_000n), /Inconsistent snapshot/);
});

test("principal cents convert exactly and unsupported cash decimals fail before discovery", async () => {
  const precise = { ...terms, maxPrincipalCents: 9_007_199_254_740_993n };
  const loaded = await loadOffers(sources({ lenders: [precise], rejected: [] }), "lenders.eth", market, 8, 1_000n);
  assert.equal(loaded.offers[0].records?.maxPrincipal, precise.maxPrincipalCents * 1_000_000n);
  const source = sources();
  source.discover = async () => assert.fail("Do not discover with unsupported decimals");
  for (const decimals of [-1, 0, 1, 2.5, 9])
    await assert.rejects(loadOffers(source, "lenders.eth", market, decimals, 1_000n), /decimals/);
});
