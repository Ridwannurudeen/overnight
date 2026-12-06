import { readPrivateFile, writePrivateFile } from "../../../ens/src/private-file";
import { clientAddress, createPreviewGuard, readJson, respond, signed } from "./guard";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const req = (text: string) => new Request("http://local", { method: "POST", body: text });
test("the public account lookup accepts only testnet and rejects other networks before fetching", async t => {
  const oldMirror = process.env.HEDERA_MIRROR_TESTNET_URL;
  process.env.HEDERA_MIRROR_TESTNET_URL = "https://testnet.mirrornode.hedera.com";
  t.after(() => {
    if (oldMirror === undefined) delete process.env.HEDERA_MIRROR_TESTNET_URL;
    else process.env.HEDERA_MIRROR_TESTNET_URL = oldMirror;
  });
  const address = "0x" + "1".repeat(40);
  const fetcher = t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    assert.equal(String(url), "https://testnet.mirrornode.hedera.com/api/v1/accounts/" + address);
    return Response.json({ account: "0.0.123" });
  });
  const { GET } = await import("../../app/api/hedera/account/route");
  for (const network of [undefined, "testnet", "TESTNET"]) {
    const url = new URL("http://local/api/hedera/account");
    url.searchParams.set("evm", address);
    if (network !== undefined) url.searchParams.set("network", network);
    const response = await GET(new Request(url));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { accountId: "0.0.123" });
  }
  assert.equal(fetcher.mock.callCount(), 3);
  for (const network of ["mainnet", "MAINNET", "", "unknown"]) {
    const url = new URL("http://local/api/hedera/account");
    url.searchParams.set("evm", address);
    url.searchParams.set("network", network);
    assert.equal((await GET(new Request(url))).status, 400);
    assert.equal(fetcher.mock.callCount(), 3);
  }
});

test("every signing route refuses missing or wrong tokens and an unset server token before parsing", async t => {
  const routes = [
    await import("../../app/api/overnight/tick/route"),
    await import("../../app/api/overnight/approve/route"),
    await import("../../app/api/overnight/announce/route"),
    await import("../../app/api/desk/action/route"),
    await import("../../app/api/desk/setup/route"),
  ];
  const before = process.env.DEMO_ADMIN_TOKEN;
  t.after(() => {
    if (before === undefined) delete process.env.DEMO_ADMIN_TOKEN;
    else process.env.DEMO_ADMIN_TOKEN = before;
  });
  for (const [configured, supplied, status] of [
    ["fixture-token", "", "401"],
    ["fixture-token", "wrong", "401"],
    ["", "fixture-token", "503"],
  ]) {
    process.env.DEMO_ADMIN_TOKEN = configured;
    for (const route of routes) {
      const r = req("invalid json");
      if (supplied) r.headers.set("x-admin-token", supplied);
      assert.equal((await route.POST(r)).status, Number(status));
      assert.equal(r.bodyUsed, false);
    }
  }
});
test("stream parser rejects undeclared oversized, malformed and invalid UTF-8 bodies", async () => {
  await assert.rejects(readJson(req(" ".repeat(33 * 1024))), /too large/i);
  await assert.rejects(readJson(req("{")), /valid JSON/i);
  await assert.rejects(
    readJson(new Request("http://local", { method: "POST", body: Uint8Array.from([34, 255, 34]) })),
    /valid JSON/i,
  );
});
test("only expressly trusted single proxy IPs split the anonymous bucket", () => {
  const a = req("{}");
  a.headers.set("x-forwarded-for", "1.1.1.1");
  assert.equal(clientAddress(a, false), "anonymous");
  a.headers.set("x-real-ip", "192.0.2.1");
  assert.equal(clientAddress(a, false), "anonymous");
  assert.equal(clientAddress(a, true), "192.0.2.1");
  a.headers.set("x-real-ip", "192.0.2.1, 192.0.2.2");
  assert.equal(clientAddress(a, true), "anonymous");
});
test("five requests per rolling minute, including cache hits; a new minute frees its oldest slot", () => {
  let now = 0;
  const guard = createPreviewGuard(() => now);
  for (let i = 0; i < 5; i++) guard.admit("a");
  assert.throws(() => guard.admit("a"), /minute/);
  guard.admit("b");
  now = 60_000;
  guard.admit("a");
});
test("concurrent matching assessments share one dispatch; durable HTTP attempt budget survives restart and rolls at UTC midnight", async t => {
  const dir = mkdtempSync(join(tmpdir(), "overnight-preview-"));
  t.after(() => {
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
    rmdirSync(dir);
  });
  const path = join(dir, "counts.json");
  let time = Date.UTC(2026, 11, 5, 23, 59);
  let calls = 0;
  writePrivateFile(path, JSON.stringify({ day: "2026-12-05", calls: 198 }));
  const guard = createPreviewGuard(() => time, path);
  const result = {
    status: "assessed",
    instructionAttempt: false,
    confidenceBps: 10000,
    reason: "Same",
    avoid: false,
    rateBps: null,
    marginCalls: [],
  } as const;
  const assess = async () => {
    calls++;
    return result;
  };
  await Promise.all([guard.assessment("alpha", "same", assess), guard.assessment("alpha", "same", assess)]);
  assert.equal(calls, 1);

  const last = await Promise.allSettled([
    guard.assessment("alpha", "a", assess),
    guard.assessment("beta", "b", assess),
  ]);
  assert.equal(last.filter(x => x.status === "fulfilled").length, 1);
  assert.equal(calls, 2);
  await guard.assessment("alpha", "same", assess);
  const restarted = createPreviewGuard(() => time, path);
  await assert.rejects(restarted.assessment("alpha", "novel", assess), /daily/);
  time += 60_000;
  await restarted.assessment("alpha", "novel", assess);
  assert.equal(calls, 3);
});
test("unexpected provider text stays out of public replies and logs", async t => {
  const errors = t.mock.method(console, "error", () => {}),
    warnings = t.mock.method(console, "warn", () => {});
  const secret = "synthetic-sensitive-url-token";
  const res = await respond(async () => {
    throw Error("provider.example/?key=" + secret);
  });
  assert.equal(res.status, 500);
  assert.doesNotMatch(await res.text(), new RegExp(secret));
  assert.equal(errors.mock.callCount(), 0);
  assert.equal(warnings.mock.callCount(), 0);
});

test("a flood of distinct addresses cannot grow the rolling window past its fixed capacity", () => {
  let now = 0;
  const guard = createPreviewGuard(() => now);
  for (let n = 0; n < 4096; n++) guard.admit("client-" + n);
  assert.throws(() => guard.admit("overflow"), /busy/i);
  guard.admit("client-0");
  now = 60000;
  guard.admit("overflow");
});

test("only successful assessments share a ten-minute result, and failed attempts consume the daily limit", async t => {
  let now = Date.UTC(2026, 11, 5),
    calls = 0;
  const dir = mkdtempSync(join(tmpdir(), "overnight-preview-ttl-"));
  t.after(() => {
    for (const n of readdirSync(dir)) unlinkSync(join(dir, n));
    rmdirSync(dir);
  });
  const path = join(dir, "counts.json");
  writePrivateFile(path, JSON.stringify({ day: "2026-12-05", calls: 197 }));
  const guard = createPreviewGuard(() => now, path);
  await assert.rejects(
    guard.assessment("a", "n", async () => {
      calls++;
      throw Error("upstream unavailable");
    }),
  );
  const assess = async () => {
    calls++;
    return {
      status: "assessed",
      instructionAttempt: false,
      confidenceBps: 10000,
      reason: "Current",
      avoid: false,
      rateBps: null,
      marginCalls: [],
    } as const;
  };
  await guard.assessment("a", "n", assess);
  now += 599999;
  await guard.assessment("a", "n", assess);
  assert.equal(calls, 2);
  now++;
  await guard.assessment("a", "n", assess);
  assert.equal(calls, 3);
  await assert.rejects(guard.assessment("ab", "n", assess), /daily/);
  assert.equal(calls, 3);
});
test("authorized routes validate input before work and refuse financial commands with GO disabled", async t => {
  const oldToken = process.env.DEMO_ADMIN_TOKEN,
    oldGo = process.env.OVERNIGHT_TESTNET_GO;
  t.after(() => {
    if (oldToken === undefined) delete process.env.DEMO_ADMIN_TOKEN;
    else process.env.DEMO_ADMIN_TOKEN = oldToken;
    if (oldGo === undefined) delete process.env.OVERNIGHT_TESTNET_GO;
    else process.env.OVERNIGHT_TESTNET_GO = oldGo;
  });
  process.env.DEMO_ADMIN_TOKEN = "fixture-token";
  delete process.env.OVERNIGHT_TESTNET_GO;
  const tick = await import("../../app/api/overnight/tick/route");
  const announce = await import("../../app/api/overnight/announce/route");
  const post = (value: object) => {
    const r = req(JSON.stringify(value));
    r.headers.set("x-admin-token", "fixture-token");
    return r;
  };
  assert.equal((await tick.POST(post({ actor: "admin" }))).status, 400);
  assert.equal((await announce.POST(post({ lender: "a.eth", notice: "\u00e9".repeat(1001) }))).status, 400);
  const denied = await tick.POST(post({ actor: "agent" }));
  assert.equal(denied.status, 503);
  assert.match(await denied.text(), /signing is disabled/);
});

test("an authenticated writer resumes a later CLI journal and keeps one context for its outbox and operation", async t => {
  const { createScenarioState, RUN_FILE } = await import("./run-state");
  const { acquireGateLease, createGate, GATE_FILE } = await import("./gate");
  await import("./operator");
  const { getPublicClient } = await import("../repo/clients");
  const { saveStore } = await import("./store");
  const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
  const cwd = process.cwd(),
    dir = mkdtempSync(join(tmpdir(), "overnight-handoff-"));
  const environment = [
    "HEDERA_OPERATOR_ID",
    "HEDERA_OPERATOR_KEY",
    "DEMO_ADMIN_TOKEN",
    "OVERNIGHT_TESTNET_GO",
  ] as const;
  const before = environment.map(k => process.env[k]);
  t.after(async () => {
    process.chdir(cwd);
    environment.forEach((key, i) => {
      if (before[i] === undefined) delete process.env[key];
      else process.env[key] = before[i];
    });
    for (const file of readdirSync(dir)) unlinkSync(join(dir, file));
    for (let attempt = 0; ; attempt++) {
      try {
        rmdirSync(dir);
        break;
      } catch (error) {
        if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EBUSY" || attempt === 10)
          throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  });
  const key = generatePrivateKey(),
    address = privateKeyToAccount(key).address;
  process.env.HEDERA_OPERATOR_KEY = key;
  process.env.HEDERA_OPERATOR_ID = "0.0.123";
  process.env.DEMO_ADMIN_TOKEN = "synthetic-token";
  process.env.OVERNIGHT_TESTNET_GO = "yes";
  t.mock.method(getPublicClient(), "getChainId", async () => 296);
  const entity = { address, contractId: "0.0.456" };
  writePrivateFile(
    join(dir, ".desk.json"),
    JSON.stringify({ operator: address, bill: entity, token: entity, stablecoin: entity, feed: entity }),
  );
  writePrivateFile(
    join(dir, ".overnight-audit.json"),
    JSON.stringify({ v: 1, provisionId: "test", topicId: null, creation: { attempts: [] }, entries: [] }),
  );
  process.chdir(dir);
  async function expectHandoffRefusal(reason: RegExp, status = 409) {
    const request = req("{}");
    request.headers.set("x-admin-token", "synthetic-token");
    let runs = 0;
    const denied = await signed(request, async () => async () => {
      runs++;
      return {};
    });
    assert.equal(denied.status, status);
    assert.match(await denied.text(), reason);
    assert.equal(runs, 0);
  }
  writePrivateFile(RUN_FILE, "invalid synthetic run state");
  const release = await acquireGateLease(GATE_FILE);
  try {
    await expectHandoffRefusal(/writer lease/i);
  } finally {
    await release();
  }
  const hash = ("0x" + "b".repeat(64)) as `0x${string}`;
  const intent = { from: address, to: address, value: 1n, data: "0x" as const };
  let visible = false;
  const gate = createGate(GATE_FILE, address, {
    head: async () => ({ number: 10n, timestamp: 100n }),
    balance: async () => 100n,
    proof: async () => {
      if (!visible) throw Error("receipt not indexed");
      return { ...intent, hash, nonce: 1, status: "success", logs: [], block: 11n, fee: 1n };
    },
  });
  await assert.rejects(
    gate.transact(
      "setup/fund",
      intent,
      async cp => {
        cp!(hash, 1);
        throw Error("synthetic process stopped");
      },
      r => r,
    ),
    /pending/i,
  );
  await expectHandoffRefusal(/pending|unconfirmed/i);
  await assert.rejects(acquireGateLease(GATE_FILE), /pending|unconfirmed/i);
  const recover = await acquireGateLease(GATE_FILE, "recover");
  try {
    visible = true;
    await gate.reconcile();
  } finally {
    await recover();
  }
  const confirmed = readPrivateFile(GATE_FILE);
  gate.db.update(s => {
    s.holds["first-pledge/before"] = { block: "11", balance: "20", held: "0" };
  });
  await expectHandoffRefusal(/incomplete.*measurement|measurement.*incomplete/i);
  const measure = await acquireGateLease(GATE_FILE, "recover");
  try {
    gate.db.update(s => {
      s.holds["first-pledge/after"] = { block: "12", balance: "10", held: "10" };
    });
  } finally {
    await measure();
  }
  await (
    await acquireGateLease(GATE_FILE)
  )();
  gate.db.update(s => {
    s.holds["second-pledge/before"] = { block: "13", balance: "20", held: "0" };
    s.holds["second-pledge/after"] = { block: "14", balance: "20", held: "10" };
  });
  await expectHandoffRefusal(/balanceOf.*includes held bills/i);
  writePrivateFile(GATE_FILE, "malformed synthetic gate journal");
  await expectHandoffRefusal(/gate journal/i);
  writePrivateFile(GATE_FILE, confirmed);
  unlinkSync(RUN_FILE);
  async function web(step: string) {
    const request = req("{}");
    request.headers.set("x-admin-token", "synthetic-token");
    const response = await signed(request, async () => async context => {
      const current = context();
      assert.strictEqual(context().store, current.store);
      current.store.done.push(step);
      saveStore(current.store);
      return { request: current.store.loans.agent.requestId, loan: current.store.loans.agent.loanId };
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  const { NOTICE_FILE } = await import("./notices");
  const { createFakeScenario } = await import("./fakeMarket");
  const { createAudit, AUDIT_FILE } = await import("./audit");
  const { tick } = await import("./run");
  const { runDeps } = await import("./operator");
  const { loadContext } = await import("./ledger");
  createScenarioState(RUN_FILE).start("slice", 1000n);
  const cleanAudit = readPrivateFile(AUDIT_FILE);
  const fixture = createFakeScenario(100_000_000_000n, "slice");
  fixture.hcs.down(true);
  fixture.deps.audit = createAudit({ file: AUDIT_FILE, transport: fixture.hcs.port });
  await assert.rejects(tick("agent", fixture.deps), /HCS unavailable/);
  const pendingAudit = readPrivateFile(AUDIT_FILE);
  assert.notEqual(cleanAudit, pendingAudit);
  const oldCache = JSON.stringify({
    ["a".repeat(64)]: { confidenceBps: 9000, avoid: false, reason: "Earlier", rateBps: null, marginCalls: [] },
  });
  writePrivateFile(NOTICE_FILE, oldCache);
  let outbound = 0;
  const noNetwork = t.mock.method(globalThis, "fetch", async () => {
    outbound++;
    throw Error("Synthetic outbound attempt");
  });
  try {
    const currentRun = readPrivateFile(RUN_FILE);
    for (const [v, revision] of [
      [1, "9be25a1"],
      [2, "e818fa7"],
    ] as const) {
      writePrivateFile(RUN_FILE, JSON.stringify({ ...JSON.parse(currentRun), v }));
      await expectHandoffRefusal(new RegExp("reconcile.*" + revision, "i"));
      assert.equal(readPrivateFile(AUDIT_FILE), pendingAudit);
    }
    writePrivateFile(RUN_FILE, currentRun);
    await expectHandoffRefusal(/e818fa7/i);
    assert.throws(() => runDeps(loadContext(undefined, undefined, "handoff")), /e818fa7/i);
    assert.equal(outbound, 0);
    assert.deepEqual(fixture.market.sends, []);
    assert.equal(readPrivateFile(AUDIT_FILE), pendingAudit);
    assert.equal(readPrivateFile(NOTICE_FILE), oldCache);
    const malformed = JSON.stringify({ entries: "bad" });
    writePrivateFile(NOTICE_FILE, malformed);
    await expectHandoffRefusal(/The server could not complete this request/, 500);
    assert.equal(readPrivateFile(NOTICE_FILE), malformed);
    assert.equal(readPrivateFile(AUDIT_FILE), pendingAudit);
    assert.equal(outbound, 0);
  } finally {
    noNetwork.mock.restore();
    unlinkSync(NOTICE_FILE);
    writePrivateFile(AUDIT_FILE, cleanAudit);
  }
  const pending = createScenarioState(RUN_FILE);
  pending.update(s => {
    s.scenario!.cli = true;
  });
  const protectedRun = readPrivateFile(RUN_FILE);
  await expectHandoffRefusal(/CLI scenario/);
  assert.equal(readPrivateFile(RUN_FILE), protectedRun);
  pending.update(s => {
    delete s.scenario!.cli;
  });
  await web("web-first");
  const file = join(dir, ".overnight.json");
  execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--eval",
      `
    const {loadStore,saveStore} = require("./services/overnight/store");
    const {generatePrivateKey,privateKeyToAccount} = require("viem/accounts");
    const s=loadStore(process.argv[1]), key=generatePrivateKey();
    s.accounts.push({role:"beta",key,address:privateKeyToAccount(key).address,accountId:null});
    s.loans.agent.loanId="3"; s.loans.agent.requestId="7"; s.done.push("cli-completed");
    s.transactions.cli=[{hash:"0x"+"1".repeat(64),state:"success"}]; saveStore(s);
  `,
      file,
    ],
    { cwd, windowsHide: true },
  );
  const published = JSON.parse(readPrivateFile(file));
  assert.deepEqual(await web("web-second"), { request: "7", loan: "3" });
  const after = JSON.parse(readPrivateFile(file));
  assert.deepEqual(after.accounts, published.accounts);
  assert.deepEqual(after.transactions, published.transactions);
  assert.deepEqual(after.done, ["web-first", "cli-completed", "web-second"]);
  const state = createScenarioState(RUN_FILE);
  for (const kind of ["inflow", "mandate"] as const) {
    state.update(j => {
      j.activeStep = "cli";
      j.steps.cli = {
        actor: "agent",
        name: "cli",
        command: { kind, amount: "100" },
        snapshot: "{}",
        hash: null,
        failure: null,
        attempt: 0,
        done: false,
      };
    });
    const checkpoint = readPrivateFile(RUN_FILE);
    const request = req("{}");
    request.headers.set("x-admin-token", "synthetic-token");
    let ran = 0;
    const res = await signed(request, async () => async () => {
      ran++;
      return {};
    });
    assert.equal(res.status, 409);
    assert.equal(ran, 0);
    assert.equal(readPrivateFile(RUN_FILE), checkpoint);
  }
});

test("the starter setup and action response keep provider diagnostics out of public state and logs", async t => {
  const { getPublicClient } = await import("../repo/clients");
  const { runSetup } = await import("../repo/setup");
  const { GET } = await import("../../app/api/desk/state/route");
  const http = await import("../repo/http");
  const { generatePrivateKey } = await import("viem/accounts");
  const beforeKey = process.env.HEDERA_OPERATOR_KEY,
    beforeId = process.env.HEDERA_OPERATOR_ID;
  t.after(() => {
    if (beforeKey === undefined) delete process.env.HEDERA_OPERATOR_KEY;
    else process.env.HEDERA_OPERATOR_KEY = beforeKey;
    if (beforeId === undefined) delete process.env.HEDERA_OPERATOR_ID;
    else process.env.HEDERA_OPERATOR_ID = beforeId;
  });
  process.env.HEDERA_OPERATOR_KEY = generatePrivateKey();
  process.env.HEDERA_OPERATOR_ID = "0.0.321";
  const marker = "LEGACY_PROVIDER_SENTINEL",
    error = Object.assign(new Error("https://provider/?key=" + marker), {
      name: "HttpRequestError",
      status: 503,
      details: "private header " + marker,
    });
  t.mock.method(getPublicClient(), "getBalance", async () => {
    throw error;
  });
  const logs: string[] = [];
  for (const level of ["log", "error", "warn", "debug", "info"] as const)
    t.mock.method(console, level, (...parts: unknown[]) => logs.push(parts.map(String).join(" ")));
  await runSetup();
  const state = await GET(new Request("http://localhost/api/desk/state"));
  const rejected = await http.respond(async () => {
    throw error;
  });
  assert.equal(rejected.status, 500);
  assert.doesNotMatch([await state.text(), await rejected.text(), ...logs].join(" "), new RegExp(marker));
});
