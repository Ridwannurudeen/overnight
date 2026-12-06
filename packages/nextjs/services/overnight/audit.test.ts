import { readPrivateFile } from "../../../ens/src/private-file";
import { type AuditRecord, createAudit, encodeRecord, evidenceJson, readAuditMessages } from "./audit";
import { fakeHcs } from "./fakeAudit";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function entry(many = false) {
  const detail = { decision: { money: 900000n, notices: ["full lender input"], sequence: [1, 2, 3] } };
  const record: AuditRecord = {
    v: 1,
    at: "2026-12-05T00:00:00.000Z",
    actor: "agent",
    event: "decision",
    action: "borrow beta",
    reason: "lowest-total-interest",
    verdicts: Array.from({ length: many ? 55 : 1 }, (_, n) => ["beta" + n + "界", "eligible"]),
    inputs: { cash: "10000", due: "900000", price8: "100000000000", freeBills: "12", loanId: null },
    tx: [],
    sha256: createHash("sha256").update(evidenceJson(detail)).digest("hex"),
  };
  return { record, detail };
}

test("every HCS message fits 1024 bytes and multilingual records, including duplicates, round-trip", async () => {
  const x = fakeHcs(),
    audit = createAudit({ transport: x.port, fetcher: x.fetcher });
  const a = entry(true);
  const parts = encodeRecord("op1", a.record);
  assert(parts.length > 1);
  assert(parts.every(p => Buffer.byteLength(p) <= 1024));
  await audit.write(a.record, a.detail, "op1");
  await audit.write(a.record, a.detail, "op1");
  assert.equal(x.rows.length, parts.length);
  const rows = await audit.read(25);
  const lastPart = x.rows.at(-1)!;
  assert.deepEqual(rows, [
    { ...a.record, sequence: lastPart.sequence_number, consensusAt: lastPart.consensus_timestamp },
  ]);
  assert.equal(
    (
      await readAuditMessages(null, 25, () => {
        throw Error("unconfigured read fetched");
      })
    ).length,
    0,
  );
  await assert.rejects(readAuditMessages("../transactions", 25, x.fetcher));
});
test("an expired lost submit acknowledgment is retried under its immutable logical ID after restart", async t => {
  const dir = mkdtempSync(join(tmpdir(), "overnight-audit-"));
  t.after(() => {
    for (const f of readdirSync(dir)) unlinkSync(join(dir, f));
    rmdirSync(dir);
  });
  const file = join(dir, "audit.json"),
    x = fakeHcs(),
    a = entry(),
    audit = createAudit({ file, transport: x.port, fetcher: x.fetcher });
  await audit.write(a.record, a.detail, "first");
  x.lose();
  await assert.rejects(audit.write(a.record, a.detail, "second"));
  x.hide(true);
  x.advance();
  const resumed = createAudit({ file, transport: x.port, fetcher: x.fetcher });
  await resumed.flush();
  assert.equal(x.rows.length, 3);
  assert.equal((await resumed.read(25)).length, 2);
  const contents = readPrivateFile(file);
  assert(contents.includes("full lender input"));
  assert(contents.includes(a.record.sha256));
});
test("isolated closure submission refuses foreign pending HCS and reconciles its own lost acknowledgement without a new ID", async () => {
  const hcs = fakeHcs(),
    a = entry(),
    audit = createAudit({ transport: hcs.port, initialTopic: "0.0.77" });
  hcs.down(true);
  await assert.rejects(audit.write(a.record, a.detail, "foreign/decision"));
  hcs.down(false);
  const close = () => audit.write(a.record, a.detail, "original/abandon-expired-unopened", { isolated: true });
  await assert.rejects(close(), /pending HCS/i);
  assert.equal(hcs.rows.length, 0);
  assert.deepEqual(audit.evidence("original"), []);
  hcs.advance();
  await audit.flush();
  hcs.lose();
  await assert.rejects(close());
  hcs.port.newId = () => assert.fail("Closure replay must reuse the acknowledged native transaction.");
  assert.deepEqual(await close(), { sequence: 2 });
  assert.equal(hcs.rows.length, 2);
});
test("a flush queued behind a failing HCS write reconciles the pending message before resolving", async () => {
  const hcs = fakeHcs(),
    a = entry(),
    entered = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  const send = hcs.port.send;
  hcs.port.send = async (...args) => {
    const result = await send(...args);
    entered.resolve();
    await finish.promise;
    throw Error("acknowledgement lost at sequence " + result.sequence);
  };
  const audit = createAudit({ transport: hcs.port, initialTopic: "0.0.77" });
  const write = assert.rejects(audit.write(a.record, a.detail, "original/decision"), /acknowledgement lost/);
  await entered.promise;
  const flush = audit.flush();
  finish.resolve();
  await write;
  assert.equal(await flush, 1);
  assert.deepEqual(
    audit.evidence("original").map(r => [r.status, r.sequence]),
    [["success", 1]],
  );
  assert.equal(hcs.rows.length, 1);
});
test("a late creation receipt is retained as an orphan and never changes the chosen topic", async () => {
  const x = fakeHcs(),
    d = entry(),
    attempts = new Map<string, { topicId: string; sequence?: number }>();
  let count = 0,
    hidden = true;
  const submitted: string[] = [];
  const transport = {
    ...x.port,
    lookup: async (id: string) => (hidden ? null : (attempts.get(id) ?? null)),
    send: async (id: string, topic: string | null, wire: string | undefined) => {
      if (!topic) {
        const ack = { topicId: "0.0." + ++count };
        attempts.set(id, ack);
        if (count === 1) throw Error("lost");
        return ack;
      }
      submitted.push(topic);
      return x.port.send(id, topic, wire, "fixture");
    },
  };
  const dir = mkdtempSync(join(tmpdir(), "overnight-orphan-"));
  try {
    const f = join(dir, "state.json"),
      audit = createAudit({ transport, file: f, fetcher: x.fetcher });
    await assert.rejects(audit.write(d.record, d.detail, "slice-one/open"));
    x.advance();
    await audit.flush();
    assert.deepEqual(
      audit
        .evidence("slice-one")
        .filter(r => r.phase === "topic")
        .map(r => r.topicId),
      [null, "0.0.2"],
    );
    hidden = false;
    await audit.reconcileEvidence("slice-one");
    const saved = JSON.parse(readPrivateFile(f));
    assert.deepEqual(
      audit
        .evidence("slice-one")
        .filter(r => r.phase === "topic")
        .map(r => r.topicId),
      ["0.0.1", "0.0.2"],
    );
    assert.equal(saved.topicId, "0.0.2");
    assert.equal(saved.creation.attempts[0].ack.topicId, "0.0.1");
    assert.deepEqual(submitted, ["0.0.2"]);
  } finally {
    for (const f of readdirSync(dir)) unlinkSync(join(dir, f));
    rmdirSync(dir);
  }
});
test("slice evidence lists physical HCS attempts, including an unacknowledged chunk, without its private body", async () => {
  const x = fakeHcs(),
    audit = createAudit({ transport: x.port, fetcher: x.fetcher });
  const a = entry(true);
  await audit.write(a.record, a.detail, "slice-one/open");
  x.lose();
  await assert.rejects(audit.write(a.record, a.detail, "slice-one/repay"));
  const pending = audit.evidence("slice-one");
  assert(pending.some(r => r.status === "unconfirmed" && r.transactionId));
  assert(pending.some(r => r.status === "queued" && !r.transactionId));
  await audit.flush();
  const rows = audit.evidence("slice-one");
  assert.equal(rows.filter(r => r.phase !== "topic").length, x.rows.length);
  assert.equal(new Set(rows.map(r => r.transactionId)).size, rows.length);
  assert(rows.every(r => r.status === "success" && r.link && r.topicId === "0.0.77"));
  assert(
    rows.filter(r => r.chunk).every(r => r.topicLink?.endsWith("/0.0.77") && r.messageLink?.endsWith("/" + r.sequence)),
  );
  assert(!JSON.stringify(rows).includes("full lender input"));
  assert(!audit.evidence("slice-two").some(r => r.phase !== "topic"));
});

test("reconciling completed HCS evidence only looks up the chosen run's existing attempts", async () => {
  const x = fakeHcs(),
    audit = createAudit({ transport: x.port, initialTopic: "0.0.77" }),
    a = entry();
  x.hide(true);
  for (const id of ["slice-one/open", "slice-two/open"]) {
    x.lose();
    await assert.rejects(audit.write(a.record, a.detail, id), /lost/i);
    x.advance();
    await audit.flush();
  }
  x.down(true);
  await assert.rejects(audit.write(a.record, a.detail, "slice-two/pending"), /unavailable/i);
  const missing = audit.evidence("slice-one").find(row => row.status === "unconfirmed"),
    unrelated = audit.evidence("slice-two"),
    lookup = x.port.lookup,
    queried: string[] = [];
  assert(missing?.transactionId);
  x.hide(false);
  x.port.lookup = (...args) => {
    queried.push(args[0]);
    return lookup(...args);
  };
  x.port.newId = () => assert.fail("Evidence reconciliation allocated a native ID.");
  x.port.send = async () => assert.fail("Evidence reconciliation submitted a transaction.");
  await audit.reconcileEvidence("slice-one");
  assert.deepEqual(queried, [missing.transactionId]);
  assert.deepEqual(
    audit.evidence("slice-one").map(row => [row.status, row.sequence]),
    [
      ["success", 1],
      ["success", 2],
    ],
  );
  assert.deepEqual(audit.evidence("slice-two"), unrelated);
});
test("a confirmed physical attempt found during reconciliation cannot be sent again", async () => {
  const x = fakeHcs(),
    audit = createAudit({ transport: x.port, initialTopic: "0.0.77" }),
    a = entry();
  x.lose();
  await assert.rejects(audit.write(a.record, a.detail, "slice-one/open"), /lost/i);
  await audit.reconcileEvidence("slice-one");
  assert.equal(audit.evidence("slice-one")[0].sequence, 1);
  x.hide(true);
  x.advance();
  x.port.newId = () => assert.fail("A known receipt was retried.");
  await audit.flush();
  assert.equal(x.rows.length, 1);
});

test("25 complete logical records survive a multipart page boundary and fixed-origin pagination", async () => {
  const a = entry(),
    b = entry(true),
    wide = encodeRecord("wide", b.record),
    sent: string[] = [];
  const messages = [
    ...Array.from({ length: 24 }, (_, i) => encodeRecord("one" + i, a.record)[0]),
    ...wide.slice(0, -1),
    ...Array(105).fill(wide.at(-1)!),
  ].map((message, i) => ({
    topic_id: "0.0.77",
    sequence_number: i + 1,
    consensus_timestamp: "1000." + String(i + 1),
    message: Buffer.from(message).toString("base64"),
  }));
  const fetcher: typeof fetch = async input => {
    const url = new URL(String(input));
    sent.push(url.origin);
    const cutoff = Number(url.searchParams.get("sequencenumber")?.slice(3) ?? Infinity),
      available = messages.filter(r => r.sequence_number < cutoff).reverse();
    return Response.json({
      messages: available.slice(0, 100),
      links: { next: available.length > 100 ? "https://foreign.invalid/mirror" : null },
    });
  };
  const rows = await readAuditMessages("0.0.77", 25, fetcher);
  assert.equal(rows.length, 25);
  assert.deepEqual(rows[0].verdicts, b.record.verdicts);
  assert.deepEqual(sent, ["https://testnet.mirrornode.hedera.com", "https://testnet.mirrornode.hedera.com"]);
});
test("incomplete entries and same-part replicas with different wire bytes are rejected", async () => {
  const x = fakeHcs(),
    a = entry(true),
    parts = encodeRecord("wide", a.record);
  await x.port.send("one", "0.0.77", parts[0], "fixture");
  await assert.rejects(readAuditMessages("0.0.77", 25, x.fetcher), /Incomplete/);
  for (const p of parts.slice(1)) await x.port.send("two", "0.0.77", p, "fixture");
  await x.port.send("three", "0.0.77", " " + parts[0], "fixture");
  await assert.rejects(readAuditMessages("0.0.77", 25, x.fetcher), /Conflicting/);
});
test("unsigned production SDK builders bind the exact ID, submit key and payload and use only a receipt query", async t => {
  const sdk = await import("@hiero-ledger/sdk"),
    { submitHcs } = await import("./audit");
  const pub = sdk.PublicKey.fromStringECDSA("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");
  const client = sdk.Client.forTestnet();
  t.after(() => client.close());
  const createId = "0.0.2@1000.000000001",
    submitId = "0.0.2@1000.000000002",
    payload = "exact 界";
  let queries = 0;
  const received = (result: unknown) => ({
    getReceipt: () => assert.fail("unsafe retry path"),
    getReceiptQuery: () => ({
      execute: async () => {
        queries++;
        return result;
      },
    }),
  });
  t.mock.method(
    sdk.TopicCreateTransaction.prototype,
    "execute",
    function (this: InstanceType<typeof sdk.TopicCreateTransaction>) {
      assert.equal(this.transactionId?.toString(), createId);
      assert.equal(this.regenerateTransactionId, false);
      assert.equal(this.transactionValidDuration, 120);
      assert.equal(this.topicMemo, "overnight/session");
      assert.equal(this.submitKey?.toString(), pub.toString());
      assert.equal(this.isFrozen(), false);
      return received({ status: sdk.Status.Success, topicId: sdk.TopicId.fromString("0.0.77") });
    },
  );
  t.mock.method(
    sdk.TopicMessageSubmitTransaction.prototype,
    "execute",
    function (this: InstanceType<typeof sdk.TopicMessageSubmitTransaction>) {
      assert.equal(this.transactionId?.toString(), submitId);
      assert.equal(this.regenerateTransactionId, false);
      assert.equal(this.transactionValidDuration, 120);
      assert.equal(this.topicId?.toString(), "0.0.77");
      assert.equal(this.maxChunks, 1);
      assert.deepEqual(Buffer.from(this.message!), Buffer.from(payload));
      assert.equal(this.isFrozen(), false);
      return received({ status: sdk.Status.Success, topicSequenceNumber: { toNumber: () => 3 } });
    },
  );
  assert.deepEqual(await submitHcs(client, pub, createId, null, undefined, "session"), { topicId: "0.0.77" });
  assert.deepEqual(await submitHcs(client, pub, submitId, "0.0.77", payload, "session"), {
    topicId: "0.0.77",
    sequence: 3,
  });
  assert.equal(queries, 2);
});
test("valid-start nanos keep the same native identity through the last fractional second; a confirmed rejection can immediately retry", async () => {
  const x = fakeHcs(),
    d = entry();
  let now = 1000,
    n = 0,
    mode: "unknown" | "failed" | "ok" = "unknown";
  const ids: string[] = [];
  const transport = {
    ...x.port,
    now: () => now,
    newId: () => "0.0.2@" + now + "." + String(++n).padStart(9, "0"),
    lookup: async () => (mode === "failed" ? { failure: "INVALID_TRANSACTION" } : null),
    send: async (id: string, topic: string | null, wire: string | undefined) => {
      ids.push(id);
      if (mode !== "ok") throw Error("lost");
      return x.port.send(id, topic, wire, "fixture");
    },
  };
  const audit = createAudit({ transport, initialTopic: "0.0.77" });
  await assert.rejects(audit.write(d.record, d.detail, "valid"));
  now = 1120;
  await assert.rejects(audit.flush());
  assert.equal(ids[1], ids[0]);
  now = 1121;
  await assert.rejects(audit.flush());
  assert.notEqual(ids[2], ids[0]);
  mode = "failed";
  await assert.rejects(audit.flush());
  assert.notEqual(ids[3], ids[2]);
  mode = "ok";
  await audit.flush();
  assert.equal(ids[4], ids[3]);
});
test("a persisted canonical topic and an incompatible configured topic stop before another send", async t => {
  const dir = mkdtempSync(join(tmpdir(), "overnight-pin-"));
  t.after(() => {
    for (const f of readdirSync(dir)) unlinkSync(join(dir, f));
    rmdirSync(dir);
  });
  const f = join(dir, "state.json"),
    x = fakeHcs(),
    d = entry();
  await createAudit({ file: f, transport: x.port, initialTopic: "0.0.77" }).write(d.record, d.detail, "first");
  await assert.rejects(
    createAudit({ file: f, transport: x.port, initialTopic: "0.0.88" }).write(d.record, d.detail, "other"),
    /Conflicting/,
  );
  assert.equal(x.rows.length, 1);
});
test("25 valid large records round-trip beyond 6400 physical messages within a bounded mirror read", async () => {
  const sample = entry().record,
    wide = { ...sample, reason: "w".repeat(138100) },
    physical: { topic_id: string; sequence_number: number; consensus_timestamp: string; message: string }[] = [];
  for (let i = 0; i < 25; i++)
    for (const bytes of encodeRecord("wide" + i, wide))
      physical.push({
        topic_id: "0.0.77",
        sequence_number: physical.length + 1,
        consensus_timestamp: "1000." + String(physical.length + 1),
        message: Buffer.from(bytes).toString("base64"),
      });
  assert(physical.length > 6400);
  let requests = 0;
  const fetcher: typeof fetch = async input => {
    requests++;
    const url = new URL(String(input)),
      before = Number(url.searchParams.get("sequencenumber")?.slice(3) ?? physical.length + 1),
      page = physical.slice(Math.max(0, before - 101), before - 1).reverse();
    return Response.json({ messages: page, links: { next: page.at(-1)?.sequence_number === 1 ? null : "next" } });
  };
  const rows = await readAuditMessages("0.0.77", 25, fetcher);
  assert.equal(rows.length, 25);
  assert.equal(rows[0].reason, wide.reason);
  assert.equal(requests, Math.ceil(physical.length / 100));
});
