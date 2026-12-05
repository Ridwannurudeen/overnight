import { writePrivateFile } from "../../../ens/src/private-file";
import { createFakeScenario } from "./fakeMarket";
import { createPreviewGuard, respond } from "./guard";
import { createNoticeCache, readNoticeAssessments } from "./notices";
import { MarketObservationPendingError } from "./observation";
import { decidePolicy } from "./policy";
import { type PublicReads, createDashboard } from "./public";
import { readPublicStore } from "./store";
import type { Assessment } from "./types";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const ok: Assessment = {
  status: "assessed",
  instructionAttempt: false,
  confidenceBps: 10000,
  avoid: false,
  reason: "Unchanged",
  rateBps: null,
  marginCalls: [],
};
test("public disk projection strips private values and observes a writer after an initial missing read", t => {
  const dir = mkdtempSync(join(tmpdir(), "overnight-public-"));
  t.after(() => {
    for (const n of readdirSync(dir)) unlinkSync(join(dir, n));
    rmdirSync(dir);
  });
  const file = join(dir, "store.json");
  assert.equal(readPublicStore(file), null);
  const data = {
    market: null,
    topicId: null,
    parent: "first.eth",
    accounts: [],
    loans: {
      agent: { loanId: null, requestId: null, opening: null },
      bot: { loanId: null, requestId: null, opening: null },
    },
    privateData: "NEVER_PUBLIC",
  };
  writePrivateFile(file, JSON.stringify(data));
  assert.equal(readPublicStore(file)?.parent, "first.eth");
  writePrivateFile(file, JSON.stringify({ ...data, parent: "second.eth" }));
  const state = readPublicStore(file);
  assert.equal(state?.parent, "second.eth");
  assert.doesNotMatch(JSON.stringify(state), /NEVER_PUBLIC|privateData/);
});
test("public actual-notice lookup consumes a later CLI publication without assessing or writing on a miss", async t => {
  const dir = mkdtempSync(join(tmpdir(), "overnight-lookup-"));
  t.after(() => {
    for (const n of readdirSync(dir)) unlinkSync(join(dir, n));
    rmdirSync(dir);
  });
  const file = join(dir, "notice.json");
  assert.equal((await readNoticeAssessments(file).assess("old", 100n)).status, "parse-error");
  assert.deepEqual(readdirSync(dir), []);
  await createNoticeCache(async () => ok, file).assess("known", 100n);
  assert.deepEqual(await readNoticeAssessments(file).assess("known", 200n), ok);
  assert.equal((await readNoticeAssessments(file).assess("novel", 200n)).status, "parse-error");
});
test("state shares polling, preserves the other actor during a fill and sanitizes directory rejections and provider errors", async () => {
  const f = createFakeScenario(98736000000n, "trap");
  let calls = 0,
    time = 0;
  const reads: PublicReads = {
    directory: async () => {
      calls++;
      const loaded = await f.market.offers();
      return {
        ...loaded,
        rejected: [{ name: "invalid.eth", reason: "https://provider/?token=SYNTHETIC_SECRET" }],
        issues: [],
      };
    },
    observe: async (actor, offers) => {
      if (actor === "agent") throw new MarketObservationPendingError(actor, "filling");
      const input = await f.market.observe(actor, offers, f.state.plan(actor));
      return { input, heldBills: 0n, block: 1n, status: "No open loan", loanId: null, requestId: null };
    },
    history: async () => {
      throw Error("SYNTHETIC_SECRET");
    },
  };
  const app = createDashboard(reads, () => time);
  const [a, b] = await Promise.all([app.state(), app.state()]);
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
  assert.equal(a.actors.agent.status, "Filling");
  assert.equal(a.actors.bot.status, "No open loan");
  assert.doesNotMatch(JSON.stringify(a), /SYNTHETIC_SECRET/);
  time = 5000;
  await app.state();
  assert.equal(calls, 2);
});
test("public preview runs the model once and returns a new decision after cash changes; no signing port exists", async t => {
  const f = createFakeScenario(98736000000n, "trap");
  let enough = false,
    models = 0;
  const reads: PublicReads = {
    directory: async () => ({ ...(await f.market.offers()), issues: [] }),
    observe: async (actor, offers) => {
      const input = await f.market.observe(actor, offers, f.state.plan(actor));
      if (enough) input.cash += 5_000_000n;
      return { input, heldBills: 0n, block: 1n, status: "No open loan", loanId: null, requestId: null };
    },
    history: async () => {
      throw Error("Preview tried to read HCS");
    },
  };
  const app = createDashboard(reads);
  const limits = createPreviewGuard();
  const parse = async () => {
    models++;
    return ok;
  };
  const writes = ["execute", "approveRequest", "resumeRequest", "payBill", "liquidate", "scheduleMarginCall"] as const;
  const traps = writes.map(name => t.mock.method(f.market, name, () => assert.fail("Public request reached " + name)));
  const first = await app.preview("alpha.fixture.eth", "Same", limits, parse);
  enough = true;
  const second = await app.preview("alpha.fixture.eth", "Same", limits, parse);
  assert.equal(models, 1);
  assert.equal(first.action.type, "borrow");
  assert.equal(first.action.quote.principal, "950000");
  assert.equal(first.action.quote.termDays, "30");
  assert.equal(first.action.quote.collateral, "10");
  assert.equal(first.assessment.status, "assessed");
  assert.equal(first.assessment.avoid, false);
  assert.equal(first.assessment.confidenceBps, 10000);
  assert.equal(second.action.type, "wait");
  const tooLong = await respond(() => app.preview("alpha.fixture.eth", "a".repeat(2001), limits, parse));
  assert.equal(tooLong.status, 400);
  assert.equal(models, 1);
  await app.preview("alpha.fixture.eth", "a".repeat(2000), limits, parse);
  assert.equal(models, 2);
  assert(traps.every(trap => trap.mock.callCount() === 0));
  assert.deepEqual(f.market.sends, []);
});

test("state renders each actor's verified lender verdict and exact collateral calculation; preview substitutes a notice into an open loan", async () => {
  const f = createFakeScenario(98736000000n, "trap");
  let observedAssessment: Assessment | undefined;
  const app = createDashboard({
    directory: async () => ({ ...(await f.market.offers()), issues: [] }),
    observe: async (actor, offers) => {
      const input = await f.market.observe(actor, offers, f.state.plan(actor));
      observedAssessment = input.loan?.assessment;
      return {
        input,
        block: 99n,
        heldBills: f.market.accounts[actor].bills - input.freeBills,
        status: input.loan ? "Open" : "No open loan",
        loanId: input.loan?.id.toString() ?? null,
        requestId: null,
      };
    },
    history: async () => ({ topic: null, records: [] }),
  });
  const state = await app.state();
  assert.equal(state.actors.agent.decision?.verdicts.find(v => v.selected)?.name, "beta.fixture.eth");
  assert.equal(state.actors.bot.decision?.verdicts.find(v => v.selected)?.name, "alpha.fixture.eth");
  assert.equal(state.floorRule?.verdicts.find(v => v.selected)?.name, "beta.fixture.eth");
  assert.equal(state.lenders.find(o => o.name === "alpha.fixture.eth")?.floor, "8000");
  assert.deepEqual(Object.keys(state.actors).sort(), ["agent", "bot"]);
  assert.deepEqual(state.actors.agent.decision?.verdicts.find(v => v.name === "alpha.fixture.eth")?.collateral, {
    threshold: "8000",
    bills: "13",
    reserve: "1",
  });
  assert.equal(
    state.actors.bot.decision?.verdicts.find(v => v.name === "gamma.fixture.eth")?.reason,
    "haircut-mismatch",
  );
  const input = await f.market.observe("agent", (await f.market.offers()).offers, f.state.plan("agent"));
  await f.market.execute("agent", decidePolicy(input).action, "fixture-borrow");
  const writes = f.market.sends.length;
  await app.preview("beta.fixture.eth", "Higher risk", createPreviewGuard(), async () => ({
    ...ok,
    avoid: true,
    reason: "Changed notice",
  }));
  assert.equal(observedAssessment?.reason, "Changed notice");
  assert.equal(f.market.sends.length, writes);
});

test("the public POST makes one SDK HTTP attempt on an upstream failure and exposes no provider response", async t => {
  const { POST } = await import("../../app/api/overnight/preview/route");
  const { dashboard } = await import("./public-runtime");
  const f = createFakeScenario(98736000000n, "trap");
  const testDesk = createDashboard({
    directory: async () => ({ ...(await f.market.offers()), issues: [] }),
    observe: async (actor, offers) => ({
      input: await f.market.observe(actor, offers, f.state.plan(actor)),
      heldBills: 0n,
      block: 50n,
      status: "No open loan",
      loanId: null,
      requestId: null,
    }),
    history: async () => {
      throw Error("Unexpected HCS read");
    },
  });
  const limits = createPreviewGuard();
  t.mock.method(
    dashboard,
    "preview",
    (lender: string, text: string, _limits: typeof limits, assess: Parameters<typeof testDesk.preview>[3]) =>
      testDesk.preview(lender, text, limits, assess),
  );
  const before = process.env.ANTHROPIC_API_KEY,
    beforeLog = process.env.ANTHROPIC_LOG;
  const logs = (["debug", "info", "warn", "error", "log"] as const).map(level =>
    t.mock.method(console, level, () => {}),
  );
  process.env.ANTHROPIC_LOG = "debug";
  t.after(() => {
    if (beforeLog === undefined) delete process.env.ANTHROPIC_LOG;
    else process.env.ANTHROPIC_LOG = beforeLog;
    if (before === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = before;
  });
  process.env.ANTHROPIC_API_KEY = "offline-fixture";
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return Response.json({ message: "https://invalid.example/?key=SYNTHETIC_PROVIDER_SECRET" }, { status: 503 });
  });
  const res = await POST(
    new Request("http://local/api/overnight/preview", {
      method: "POST",
      body: JSON.stringify({ lender: "alpha.fixture.eth", announcement: "Terms unchanged." }),
    }),
  );
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /parse-error/);
  assert.doesNotMatch(body, /SYNTHETIC_PROVIDER_SECRET/);
  assert.equal(requests, 1);
  assert(logs.every(log => log.mock.callCount() === 0));
  assert.equal(f.market.sends.length, 0);
});

test("the desk hides a returned preview when its submitted fields no longer match, and distinguishes an unknown pending request", async () => {
  const { displayedPreview, pendingRequest } = await import("../../app/_overnight/labels");
  const late = { lender: "alpha.eth", text: "Original", value: { block: "41" } };
  assert.equal(displayedPreview(late, "beta.eth", "Original"), null);
  assert.equal(displayedPreview(late, "alpha.eth", "Revised"), null);
  assert.deepEqual(displayedPreview(late, "alpha.eth", "Original"), { block: "41" });
  assert.equal(pendingRequest({ requestId: null, cash: null }), "Unavailable");
  assert.equal(pendingRequest({ requestId: null, cash: "0" }), "None");
  assert.equal(pendingRequest({ requestId: "7", cash: "0" }), "7");
});
