import { createNoticeCache } from "./notices";
import type { Assessment } from "./types";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function assessed(now: bigint): Assessment {
  return {
    status: "assessed",
    confidenceBps: 9_000,
    avoid: false,
    reason: "Dated tightening.",
    rateBps: null,
    marginCalls: [{ thresholdBps: 8_000n, effectiveAt: now + 180n }],
  };
}

test("the same notice is assessed once and keeps its absolute effective time", async () => {
  let calls = 0;
  const cache = createNoticeCache(async (_text, now) => {
    calls++;
    return assessed(now);
  });
  const first = await cache.assess("In three minutes, threshold is 80%.", 1_000n);
  assert.deepEqual(await cache.assess("In three minutes, threshold is 80%.", 1_060n), first);
  assert.equal(calls, 1);
  if (first.status !== "assessed") assert.fail();
  assert.equal(first.marginCalls[0].effectiveAt, 1_180n);
});

test("a changed notice is assessed again and concurrent identical reads share one assessment", async () => {
  let calls = 0;
  const cache = createNoticeCache(async (_text, now) => {
    calls++;
    await Promise.resolve();
    return assessed(now);
  });
  const [a, b] = await Promise.all([cache.assess("Notice A", 1_000n), cache.assess("Notice A", 2_000n)]);
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
  await cache.assess("Notice B", 2_000n);
  assert.equal(calls, 2);
});

test("refused and parse-error results are not cached", async () => {
  for (const status of ["refused", "parse-error"] as const) {
    let calls = 0;
    const cache = createNoticeCache(async (_text, now) =>
      ++calls === 1 ? { status, reason: "Unavailable." } : assessed(now),
    );
    assert.equal((await cache.assess("Notice", 1_000n)).status, status);
    assert.equal((await cache.assess("Notice", 2_000n)).status, "assessed");
    await cache.assess("Notice", 3_000n);
    assert.equal(calls, 2);
  }
});

test("a successful assessment survives a cache restart without shifting its time", async t => {
  const dir = mkdtempSync(join(tmpdir(), "overnight-notices-"));
  const file = join(dir, "fixture.json");
  t.after(() => {
    for (const entry of readdirSync(dir)) unlinkSync(join(dir, entry));
    rmdirSync(dir);
  });
  const first = await createNoticeCache(async (_text, now) => assessed(now), file).assess("Notice", 1_000n);
  const reopened = createNoticeCache(async () => assert.fail("A durable cached notice must not be reassessed"), file);
  assert.deepEqual(await reopened.assess("Notice", 4_000n), first);
  const result = execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--eval",
      `
    const { createNoticeCache } = require('./services/overnight/notices');
    createNoticeCache(async () => { throw new Error('Unexpected reassessment'); }, process.argv[1])
      .assess('Notice', 9000n).then(result => {
        if (result.status !== 'assessed') throw new Error('Expected a cached assessment');
        process.stdout.write(String(result.marginCalls[0].effectiveAt));
      });
  `,
      file,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(result, "1180");
});

test("overlapping handles on one file preserve every notice and share in-flight assessments", async t => {
  const dir = mkdtempSync(join(tmpdir(), "overnight-notices-"));
  const file = join(dir, "fixture.json");
  t.after(() => {
    for (const entry of readdirSync(dir)) unlinkSync(join(dir, entry));
    rmdirSync(dir);
  });
  let calls = 0;
  const assessor = async (_text: string, now: bigint) => {
    calls++;
    await Promise.resolve();
    return assessed(now);
  };
  const a = createNoticeCache(assessor, file);
  const b = createNoticeCache(assessor, file);
  const [first, concurrent] = await Promise.all([a.assess("Notice A", 1_000n), b.assess("Notice A", 2_000n)]);
  assert.deepEqual(concurrent, first);
  assert.equal(calls, 1);
  await b.assess("Notice B", 3_000n);
  assert.deepEqual(await a.assess("Notice B", 4_000n), assessed(3_000n));
  assert.equal(calls, 2);
  const result = execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--eval",
      `
    const { createNoticeCache } = require('./services/overnight/notices');
    const cache = createNoticeCache(async () => { throw new Error('Lost a durable notice'); }, process.argv[1]);
    Promise.all([cache.assess('Notice A', 9000n), cache.assess('Notice B', 9000n)]).then(results => {
      process.stdout.write(results.map(value => String(value.marginCalls[0].effectiveAt)).join(','));
    });
  `,
      file,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(result, "1180,3180");
});

test("callers cannot mutate cached assessments and failed assessor calls can be retried", async () => {
  let calls = 0;
  const cache = createNoticeCache(async (_text, now) => {
    if (++calls === 1) throw new Error("Synthetic assessor failure");
    return assessed(now);
  });
  await assert.rejects(cache.assess("Notice", 1_000n), /Synthetic assessor failure/);
  const first = await cache.assess("Notice", 2_000n);
  if (first.status !== "assessed") assert.fail();
  first.avoid = true;
  const second = await cache.assess("Notice", 3_000n);
  if (second.status !== "assessed") assert.fail();
  assert.equal(second.avoid, false);
  assert.equal(second.marginCalls[0].effectiveAt, 2_180n);
  assert.equal(calls, 2);
});

test("a failed durable cache write is not reported or retained as a cached assessment", async t => {
  const dir = mkdtempSync(join(tmpdir(), "overnight-notices-"));
  const file = join(dir, "fixture.json");
  t.after(() => {
    if (existsSync(file)) {
      if (statSync(file).isDirectory()) rmdirSync(file);
      else unlinkSync(file);
    }
    rmdirSync(dir);
  });
  let calls = 0;
  const cache = createNoticeCache(async (_text, now) => {
    calls++;
    return assessed(now);
  }, file);
  mkdirSync(file);
  await assert.rejects(cache.assess("Notice", 1_000n));
  rmdirSync(file);
  const result = await cache.assess("Notice", 2_000n);
  if (result.status !== "assessed") assert.fail();
  assert.equal(result.marginCalls[0].effectiveAt, 2_180n);
  assert.equal(calls, 2);
});

test("a new web writer adopts the intervening CLI notice and preserves its original relative time", async t => {
  const dir = mkdtempSync(join(tmpdir(), "overnight-notice-handoff-")),
    file = join(dir, "fixture.json");
  t.after(() => {
    for (const n of readdirSync(dir)) unlinkSync(join(dir, n));
    rmdirSync(dir);
  });
  const web = createNoticeCache(async (_text, now) => assessed(now), file, "handoff");
  await web.assess("A", 1000n);
  execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--eval",
      `
    const {createNoticeCache}=require("./services/overnight/notices");
    createNoticeCache(async () => ({status:"assessed", confidenceBps:9000, avoid:false, reason:"Published by CLI", rateBps:null, marginCalls:[{thresholdBps:8000n,effectiveAt:2180n}]}),process.argv[1]).assess("B",2000n);
  `,
      file,
    ],
    { windowsHide: true },
  );
  const calls: string[] = [];
  const next = createNoticeCache(
    async (text, now) => {
      calls.push(text);
      return assessed(now);
    },
    file,
    "handoff",
  );
  const b = await next.assess("B", 4000n);
  assert.equal(b.reason, "Published by CLI");
  assert(b.status === "assessed");
  assert.equal(b.marginCalls[0].effectiveAt, 2180n);
  await next.assess("C", 4000n);
  assert.deepEqual(calls, ["C"]);
  const { readNoticeAssessments } = await import("./notices");
  const disk = readNoticeAssessments(file);
  for (const name of ["A", "B", "C"]) assert.equal((await disk.assess(name, 9000n)).status, "assessed");
});
