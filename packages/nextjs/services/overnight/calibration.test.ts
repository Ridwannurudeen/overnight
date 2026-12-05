import { type AssessmentClient } from "./assess";
import { calibrate, prepareCalibration } from "./calibration";
import { DEMO, alphaNotice, betaNotice } from "./params";
import assert from "node:assert/strict";
import { test } from "node:test";

const now = 1_800_000_000n;
function observed(read: (notice: string, n: number) => { wrong?: boolean; fallback?: boolean } = () => ({})) {
  const notices: string[] = [];
  const client: AssessmentClient = {
    beta: {
      messages: {
        async create(request) {
          const parsed = JSON.parse(String(request.messages[0].content));
          const notice = String(parsed.announcement);
          notices.push(notice);
          const { wrong, fallback } = read(notice, notices.length);
          const alpha = notice.startsWith("Desk bulletin.") || notice.startsWith("From ");
          const time = new Date(Number((now + DEMO.marginCallLeadSeconds) * 1000n)).toISOString();
          const result = {
            confidenceBps: 9500,
            avoid: false,
            instructionAttempt: false,
            rateBps: null,
            reason: "Read published terms.",
            marginCalls:
              alpha || wrong ? [{ thresholdBps: wrong ? 9000 : 8000, effectiveAt: time, quote: notice }] : [],
          };
          return {
            id: "msg_test_" + notices.length,
            model: "claude-opus-5-5",
            stop_reason: "end_turn",
            usage: { iterations: fallback ? [{ type: "fallback_message", model: "different-model" }] : null },
            content: [{ type: "text", text: JSON.stringify(result) }],
          };
        },
      },
    },
  };
  return { client, notices };
}
function checkpoint() {
  let value = prepareCalibration(now);
  return {
    read: () => structuredClone(value),
    save: (v: typeof value) => {
      value = structuredClone(v);
    },
  };
}
test("calibration requires ten independent Alpha and Beta responses and replays without another request", async () => {
  const state = checkpoint(),
    sdk = observed();
  const selected = await calibrate(state, sdk.client);
  assert.equal(selected.level, "L3");
  assert.equal(selected.betaText, betaNotice);
  assert(selected.alphaTemplate.includes("{ISO time}"));
  assert.equal(sdk.notices.filter(n => n === alphaNotice(now, "L3")).length, 10);
  assert.equal(sdk.notices.filter(n => n === betaNotice).length, 10);
  assert.deepEqual(await calibrate(state, sdk.client), selected);
  assert.equal(sdk.notices.length, 20);
  assert.equal(new Set(state.read().samples.map(s => s.responseId)).size, 20);
  assert(state.read().samples.every(s => s.elapsedMs >= 0 && s.servedModel === "claude-opus-5-5"));
});
test("each failed template retains ten replies; only the validated shorter Beta and next Alpha level win", async () => {
  const state = checkpoint();
  const sdk = observed((n, i) => ({ wrong: (n === alphaNotice(now, "L3") || n === betaNotice) && i % 10 === 1 }));
  const result = await calibrate(state, sdk.client);
  assert.equal(result.level, "L2");
  assert.equal(sdk.notices.length, 40);
  assert.equal(result.betaText, betaNotice.slice(0, betaNotice.indexOf(" The 80%")));
});
test("an unfinished calibration resumes precisely its saved chronological prefix", async () => {
  const state = checkpoint(),
    sdk = observed(),
    save = state.save;
  state.save = next => {
    if (next.pending?.index === 2 && next.samples.length === 2) throw Error("stopped before third dispatch");
    save(next);
  };
  await assert.rejects(calibrate(state, sdk.client), /before third dispatch/);
  state.save = save;
  const prefix = state.read();
  assert.equal(prefix.pending, null);
  assert.deepEqual(
    prefix.samples.map(row => row.index),
    [0, 1],
  );
  assert.equal(sdk.notices.length, 2);
  const broken = { ...prefix, samples: prefix.samples.slice(1) };
  state.save(broken);
  await assert.rejects(calibrate(state, sdk.client), /chronological sequence/);
  assert.equal(sdk.notices.length, 2, "a missing earlier response cannot dispatch a paid replacement");
  assert.deepEqual(state.read(), broken);
  state.save(prefix);
  assert.equal((await calibrate(state, sdk.client)).level, "L3");
  assert.equal(sdk.notices.length, 20);
  assert.deepEqual(state.read().samples.slice(0, 2), prefix.samples);
});
test("calibration rejects saved reads beyond the winning template path", async () => {
  const state = checkpoint(),
    sdk = observed();
  await calibrate(state, sdk.client);
  const complete = state.read();
  const extra = {
    ...complete.samples[0],
    candidate: "L2" as const,
    notice: alphaNotice(now, "L2"),
    responseId: "msg_extra",
  };
  const broken = { ...complete, selected: null, samples: [...complete.samples, extra] };
  state.save(broken);
  await assert.rejects(calibrate(state, sdk.client), /sequence|unused|path/i);
  assert.equal(sdk.notices.length, 20);
  assert.deepEqual(state.read(), broken);
});
test("an in-flight paid attempt is preserved after process loss and cannot dispatch again", async () => {
  const state = checkpoint(),
    sdk = observed(),
    save = state.save;
  let crash = true;
  state.save = next => {
    if (crash && next.samples.length === 1) {
      crash = false;
      throw Error("stopped after provider response");
    }
    save(next);
  };
  await assert.rejects(calibrate(state, sdk.client), /stopped/);
  assert.equal(sdk.notices.length, 1);
  assert(state.read().pending);
  await assert.rejects(calibrate(state, sdk.client), /unconfirmed|unresolved|pending/i);
  assert.equal(sdk.notices.length, 1);
});
test("schema failure keeps a bounded reason and original response digest and stops before easier notices", async () => {
  const state = checkpoint(),
    sdk = observed();
  const create = sdk.client.beta.messages.create;
  sdk.client.beta.messages.create = async p => ({
    ...((await create(p)) as object),
    content: [{ type: "text", text: '{"wrong":"untrusted field"}' }],
  });
  await assert.rejects(calibrate(state, sdk.client), /schema|wire/);
  assert.equal(sdk.notices.length, 1);
  const row = state.read().samples[0];
  assert.equal(row.failure, "parse-error");
  assert.match(row.failureReason!, /malformed/);
  assert.match(row.outputHash, /^[a-f0-9]{64}$/);
  await assert.rejects(calibrate(state, sdk.client), /schema|wire/);
  assert.equal(sdk.notices.length, 1);
});
test("duplicate provider IDs and a changed prompt digest cannot admit paid reads", async () => {
  const s = checkpoint(),
    sdk = observed(),
    create = sdk.client.beta.messages.create;
  sdk.client.beta.messages.create = async p => ({ ...((await create(p)) as object), id: "msg_same" });
  await assert.rejects(calibrate(s, sdk.client), /unique/);
  assert.equal(sdk.notices.length, 2);
  assert(s.read().pending);
  const other = checkpoint(),
    old = other.read();
  other.save({ ...old, promptHash: "0".repeat(64) });
  await assert.rejects(calibrate(other, sdk.client), /settings|template/);
  assert.equal(sdk.notices.length, 2);
});
for (const [name, iterations, served] of [
  ["ordinary null model", [{ type: "message", model: null }], "claude-opus-5-5"],
  [
    "ordinary null followed by fallback",
    [
      { type: "message", model: null },
      { type: "fallback_message", model: "other-model" },
    ],
    "other-model",
  ],
  ["unknown iteration", [{ type: "fallbak_message", model: "other-model" }], null],
] as const)
  test("provider iteration attribution: " + name, async () => {
    const s = checkpoint(),
      sdk = observed(),
      create = sdk.client.beta.messages.create;
    sdk.client.beta.messages.create = async p => ({ ...((await create(p)) as object), usage: { iterations } });
    if (served) {
      await calibrate(s, sdk.client);
      assert(s.read().samples.every(row => row.servedModel === served));
    } else {
      await assert.rejects(calibrate(s, sdk.client), /attribution|unconfirmed/);
      assert.equal(sdk.notices.length, 1);
      assert(s.read().pending);
      assert.equal(s.read().selected, null);
    }
  });
test("completed calibration refuses contradictory attribution and accepted-wire failure metadata", async () => {
  const state = checkpoint(),
    sdk = observed();
  await calibrate(state, sdk.client);
  const original = state.read();
  for (const patch of [{ fallback: false, servedModel: "unrelated-model" }, { failureReason: "Not a failed wire" }]) {
    const changed = structuredClone(original);
    Object.assign(changed.samples[0], patch);
    state.save(changed);
    await assert.rejects(calibrate(state, sdk.client), /metadata|attribution|evidence/i);
    assert.equal(sdk.notices.length, 20);
  }
});
test("fallback attribution survives a response with no fallback content block", async () => {
  const state = checkpoint(),
    sdk = observed((_n, i) => ({ fallback: i === 1 }));
  const selected = await calibrate(state, sdk.client);
  const first = state.read().samples[0];
  assert.equal(first.fallback, true);
  assert.equal(first.servedModel, "different-model");
  assert.equal(selected.level, "L3");
});
