import { readPrivateFile } from "../../../ens/src/private-file";
import { readOperatorConfig } from "../repo/config";
import {
  type AuditRecord,
  MIRROR,
  type PublishedRecord,
  digest,
  encodeRecord,
  eventIdSchema,
  evidenceJson,
  mirrorJson,
  readAuditMessages,
  recordSchema,
  topicSchema,
} from "./audit-wire";
import { exclusive, journal } from "./journal";
import type { Context } from "./ledger";
import type { Client, PublicKey } from "@hiero-ledger/sdk";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isAddressEqual } from "viem";
import { z } from "zod/v4";

export { type AuditRecord, type PublishedRecord, encodeRecord, evidenceJson, readAuditMessages };
export const AUDIT_FILE = ".overnight-audit.json";
const nativeId = z.string().regex(/^\d+\.\d+\.\d+@\d+\.\d{9}$/);
const ackSchema = z.strictObject({ topicId: topicSchema, sequence: z.number().int().positive().safe().optional() });
type Ack = z.infer<typeof ackSchema>;
const attemptSchema = z.strictObject({
  id: nativeId,
  until: z.number().int().nonnegative(),
  ack: ackSchema.optional(),
  failure: z.string().optional(),
});
const delivery = z.strictObject({ attempts: z.array(attemptSchema), ack: ackSchema.optional() });
type Delivery = z.infer<typeof delivery>;
const schema = z.strictObject({
  v: z.literal(1),
  provisionId: z.string(),
  topicId: topicSchema.nullable(),
  creation: delivery,
  entries: z.array(
    z.strictObject({
      id: eventIdSchema,
      record: recordSchema,
      body: z.string(),
      parts: z.array(z.strictObject({ wire: z.string(), delivery })).min(1),
    }),
  ),
});
export interface HcsTransport {
  now(): number;
  newId(): string | Promise<string>;
  lookup(
    id: string,
    topic: string | null,
    wire: string | undefined,
    provision: string,
    mirrorOnly?: true,
  ): Promise<Ack | { failure: string } | null>;
  send(id: string, topic: string | null, wire: string | undefined, provision: string): Promise<Ack>;
}
export type AuditAttempt = {
  phase: string;
  chunk: number | null;
  transactionId: string | null;
  status: "queued" | "unconfirmed" | "success" | "failed";
  topicId: string | null;
  sequence: number | null;
  link: string | null;
  topicLink: string | null;
  messageLink: string | null;
};
export interface AuditPort {
  evidence?(runId: string): AuditAttempt[];
  reconcileEvidence?(runId: string): Promise<void>;
  verifyReadback?(runId: string): Promise<void>;
  write(
    record: AuditRecord,
    evidence: unknown,
    eventId?: string,
    options?: { isolated: true; confirmed?: boolean },
  ): Promise<{ sequence: number }>;
  assertIdle?(exceptEvent: string): void;
  read(limit: number): Promise<PublishedRecord[]>;
  flush(): Promise<number>;
}
export function readAuditTopic(file = AUDIT_FILE): string | null {
  if (!existsSync(file)) return null;
  return z.object({ v: z.literal(1), topicId: topicSchema.nullable() }).parse(JSON.parse(readPrivateFile(file)))
    .topicId;
}
function validAck(value: Ack, topic: string | null): Ack {
  const a = ackSchema.parse(value);
  if (topic === null ? a.sequence !== undefined : a.topicId !== topic || a.sequence === undefined)
    throw Error("HCS receipt does not match the requested operation.");
  return a;
}
export function createAudit(options: {
  transport: HcsTransport;
  file?: string;
  fetcher?: typeof fetch;
  initialTopic?: string | null;
  onTopic?: (id: string) => void | Promise<void>;
}): AuditPort & Required<Pick<AuditPort, "evidence" | "reconcileEvidence" | "verifyReadback">> {
  const { transport } = options;
  const state = journal(options.file, schema, () => ({
    v: 1 as const,
    provisionId: randomUUID(),
    topicId: options.initialTopic ?? null,
    creation: { attempts: [] },
    entries: [],
  }));
  function checkPin(topic: string | null) {
    if (options.initialTopic && topic && options.initialTopic !== topic)
      throw Error("Conflicting canonical audit topics.");
  }
  const locate = (s: z.infer<typeof schema>, id: string | null, index: number): Delivery =>
    id === null ? s.creation : s.entries.find(e => e.id === id)!.parts[index].delivery;
  function assertIdle(exceptEvent: string) {
    const saved = state.read();
    if (!saved.topicId || saved.entries.some(e => e.id !== exceptEvent && e.parts.some(p => !p.delivery.ack)))
      throw Error("Another pending HCS delivery prevents isolated closure.");
  }
  async function deliver(id: string | null, index: number, topic: string | null, wire?: string): Promise<Ack> {
    let s = state.read();
    const current = locate(s, id, index);
    if (current.ack) return current.ack;
    const confirm = (attemptId: string, received: Ack) => {
      const ack = validAck(received, topic);
      state.update(d => {
        const j = locate(d, id, index);
        j.attempts.find(a => a.id === attemptId)!.ack = ack;
        j.ack = ack;
        if (id === null) d.topicId = ack.topicId;
      });
      return ack;
    };
    for (const attempt of [...current.attempts].reverse()) {
      if (attempt.failure) continue;
      const found = attempt.ack ?? (await transport.lookup(attempt.id, topic, wire, s.provisionId));
      if (found && "failure" in found) {
        state.update(d => {
          locate(d, id, index).attempts.find(a => a.id === attempt.id)!.failure = found.failure;
        });
        continue;
      }
      if (found) return confirm(attempt.id, found);
    }
    let attempt = locate(state.read(), id, index).attempts.at(-1);
    if (!attempt || attempt.failure || transport.now() >= attempt.until) {
      const identity = nativeId.parse(await transport.newId());
      const start = Number(identity.split("@")[1].split(".")[0]);
      const nanos = Number(identity.split("@")[1].split(".")[1]);
      attempt = { id: identity, until: start + 120 + (nanos > 0 ? 1 : 0) };
      const saved = attempt;
      state.update(d => locate(d, id, index).attempts.push(saved));
      s = state.read();
    }
    return confirm(attempt.id, await transport.send(attempt.id, topic, wire, s.provisionId));
  }
  async function inspectAttempts(
    id: string | null,
    index: number,
    topic: string | null,
    wire: string | undefined,
    delivery: Delivery,
    provision: string,
    includePending: boolean,
  ) {
    if (!includePending && !delivery.ack) return;
    for (const attempt of delivery.attempts.filter(a => !a.ack && !a.failure)) {
      const found = await transport.lookup(attempt.id, topic, wire, provision);
      if (!found) continue;
      state.update(s => {
        const prior = locate(s, id, index).attempts.find(a => a.id === attempt.id)!;
        if ("failure" in found) prior.failure = found.failure;
        else prior.ack = validAck(found, topic);
      });
    }
  }
  async function reconcileAttempts(initial: z.infer<typeof schema>, runId?: string) {
    checkPin(initial.topicId);
    const scoped = runId !== undefined,
      entries = scoped ? initial.entries.filter(e => e.id.startsWith(runId + "/")) : initial.entries;
    if (!scoped || entries.length)
      await inspectAttempts(null, 0, null, undefined, initial.creation, initial.provisionId, scoped);
    for (const e of entries)
      for (const [i, p] of e.parts.entries())
        await inspectAttempts(e.id, i, initial.topicId, p.wire, p.delivery, initial.provisionId, scoped);
  }
  async function drain(only?: string): Promise<number> {
    let total = 0;
    const initial = state.read();
    if (!only) await reconcileAttempts(initial);
    const outstanding = initial.entries.filter(e => (!only || e.id === only) && e.parts.some(p => !p.delivery.ack));
    if (!outstanding.length) {
      if (initial.topicId) await options.onTopic?.(initial.topicId);
      return 0;
    }
    const topic = initial.topicId ?? (await deliver(null, 0, null)).topicId;
    await options.onTopic?.(topic);
    for (const entry of outstanding) {
      if (
        digest(entry.body) !== entry.record.sha256 ||
        evidenceJson(encodeRecord(entry.id, entry.record)) !== evidenceJson(entry.parts.map(p => p.wire))
      )
        throw Error("Audit journal evidence or wire bytes are inconsistent.");
      for (const [i, part] of entry.parts.entries())
        if (!part.delivery.ack) await deliver(entry.id, i, topic, part.wire);
      total++;
    }
    return total;
  }
  return {
    assertIdle,
    reconcileEvidence: runId => exclusive(state.key, () => reconcileAttempts(state.read(), runId)),
    verifyReadback: runId =>
      exclusive(state.key, async () => {
        const saved = state.read();
        checkPin(saved.topicId);
        const entries = saved.entries.filter(entry => entry.id.startsWith(runId + "/"));
        if (!saved.topicId || !entries.length) throw Error("The run has no physical HCS readback proof.");
        const check = async (delivery: Delivery, topic: string | null, wire?: string) => {
          if (!delivery.ack || !delivery.attempts.length) throw Error("The physical HCS receipt is missing.");
          if (
            !delivery.attempts.some(attempt => attempt.ack && evidenceJson(attempt.ack) === evidenceJson(delivery.ack))
          )
            throw Error("The logical HCS acknowledgement lacks its original physical receipt.");
          for (const attempt of delivery.attempts) {
            const found = await transport.lookup(attempt.id, topic, wire, saved.provisionId, true);
            if (
              !found ||
              (attempt.ack
                ? "failure" in found || evidenceJson(validAck(found, topic)) !== evidenceJson(attempt.ack)
                : !attempt.failure || !("failure" in found) || found.failure !== attempt.failure)
            )
              throw Error("The physical HCS readback differs from its original receipt.");
          }
        };
        await check(saved.creation, null);
        for (const entry of entries) {
          if (
            digest(entry.body) !== entry.record.sha256 ||
            evidenceJson(encodeRecord(entry.id, entry.record)) !== evidenceJson(entry.parts.map(part => part.wire))
          )
            throw Error("The physical HCS readback lacks its original wire bytes.");
          for (const part of entry.parts) await check(part.delivery, saved.topicId, part.wire);
        }
      }),
    evidence(runId) {
      const saved = state.read(),
        rows: AuditAttempt[] = [];
      const add = (phase: string, chunk: number | null, d: Delivery) => {
        if (!d.attempts.length) {
          rows.push({
            phase,
            chunk,
            transactionId: null,
            status: "queued",
            topicId: saved.topicId,
            sequence: null,
            link: null,
            topicLink: saved.topicId ? "https://hashscan.io/testnet/topic/" + saved.topicId : null,
            messageLink: null,
          });
        }
        for (const a of d.attempts) {
          const [payer, time] = a.id.split("@"),
            topicId = a.ack?.topicId ?? (chunk === null ? null : saved.topicId);
          rows.push({
            phase,
            chunk,
            transactionId: a.id,
            status: a.ack ? "success" : a.failure ? "failed" : "unconfirmed",
            topicId,
            sequence: a.ack?.sequence ?? null,
            topicLink: topicId ? "https://hashscan.io/testnet/topic/" + topicId : null,
            messageLink: a.ack?.sequence ? MIRROR + "/topics/" + topicId + "/messages/" + a.ack.sequence : null,
            link: "https://hashscan.io/testnet/transaction/" + payer + "-" + time.replace(".", "-"),
          });
        }
      };
      if (saved.creation.attempts.length) add("topic", null, saved.creation);
      for (const e of saved.entries.filter(e => e.id.startsWith(runId + "/"))) {
        if (
          digest(e.body) !== e.record.sha256 ||
          evidenceJson(encodeRecord(e.id, e.record)) !== evidenceJson(e.parts.map(p => p.wire))
        )
          throw Error("The stored HCS evidence does not contain its original physical chunks.");
        e.parts.forEach((p, i) => add(e.id, i + 1, p.delivery));
      }
      return rows;
    },
    flush: () => exclusive(state.key, () => drain()),
    write: (record, evidence, id = randomUUID(), mode) =>
      exclusive(state.key, async () => {
        const initial = state.read();
        checkPin(initial.topicId);
        if (mode?.isolated && !mode.confirmed) assertIdle(id);
        const body = evidenceJson(evidence);
        if (digest(body) !== record.sha256) throw Error("Full audit evidence digest does not match.");
        const wires = encodeRecord(id, record),
          saved = initial.entries.find(e => e.id === id);
        if (mode?.confirmed && (!saved || saved.parts.some(p => !p.delivery.ack)))
          throw Error("The closure has no complete HCS acknowledgement.");
        if (saved) {
          if (saved.body !== body || evidenceJson(saved.record) !== evidenceJson(record))
            throw Error("Audit event ID is bound to different evidence.");
        } else
          state.update(s =>
            s.entries.push({ id, record, body, parts: wires.map(wire => ({ wire, delivery: { attempts: [] } })) }),
          );
        if (!mode?.confirmed) await drain(mode?.isolated ? id : undefined);
        const seq = state
          .read()
          .entries.find(e => e.id === id)!
          .parts.at(-1)!.delivery.ack?.sequence;
        if (!seq) throw Error("Audit record has no confirmed sequence.");
        return { sequence: seq };
      }),
    read: limit => readAuditMessages(state.read().topicId, limit, options.fetcher),
  };
}
const txRows = z.object({
  transactions: z.array(
    z.object({
      transaction_id: z.string(),
      consensus_timestamp: z.string().regex(/^\d+\.\d{1,9}$/),
      name: z.string(),
      result: z.string(),
      nonce: z.number(),
      scheduled: z.boolean(),
      entity_id: z.string().nullable(),
    }),
  ),
});
export async function submitHcs(
  client: Client,
  submitKey: PublicKey,
  id: string,
  topic: string | null,
  wire: string | undefined,
  provision: string,
): Promise<Ack> {
  const sdk = await import("@hiero-ledger/sdk");
  const tx = topic
    ? new sdk.TopicMessageSubmitTransaction().setTopicId(topic).setMessage(Buffer.from(wire!)).setMaxChunks(1)
    : new sdk.TopicCreateTransaction().setTopicMemo("overnight/" + provision).setSubmitKey(submitKey);
  tx.setTransactionId(sdk.TransactionId.fromString(id))
    .setTransactionValidDuration(120)
    .setRegenerateTransactionId(false);
  const res = await tx.execute(client),
    receipt = await res.getReceiptQuery().execute(client);
  if (receipt.status !== sdk.Status.Success) throw Error("HCS receipt: " + receipt.status.toString());
  return topic
    ? { topicId: topic, sequence: receipt.topicSequenceNumber?.toNumber() }
    : { topicId: topicSchema.parse(receipt.topicId?.toString()) };
}
function nativeTransport(ctx: Context): HcsTransport {
  async function connect() {
    const { getLedger } = await import("./ledger");
    await getLedger(ctx).guard();
    const config = readOperatorConfig();
    if (!config.ok) throw Error(config.error);
    if (config.accountId !== ctx.operator.accountId || !isAddressEqual(config.address, ctx.operator.account.address))
      throw Error("HCS operator does not match the market operator.");
    const sdk = await import("@hiero-ledger/sdk");
    const key = sdk.PrivateKey.fromStringECDSA(config.key.slice(2));
    return { client: sdk.Client.forTestnet().setOperator(config.accountId, key), key };
  }
  return {
    now: () => Math.floor(Date.now() / 1000),
    async newId() {
      const sdk = await import("@hiero-ledger/sdk");
      return sdk.TransactionId.generate(ctx.operator.accountId).toString();
    },
    async lookup(id, topic, wire, provision, mirrorOnly) {
      const [payer, time] = nativeId.parse(id).split("@"),
        mirrorId = payer + "-" + time.replace(".", "-");
      const answer = await mirrorJson(MIRROR + "/transactions/" + mirrorId, fetch, true);
      const rows =
        answer === null
          ? []
          : txRows
              .parse(answer)
              .transactions.filter(
                r =>
                  r.transaction_id === mirrorId &&
                  r.nonce === 0 &&
                  !r.scheduled &&
                  r.name === (topic ? "CONSENSUSSUBMITMESSAGE" : "CONSENSUSCREATETOPIC"),
              );
      const row = rows.find(r => r.result === "SUCCESS");
      if (!row) {
        const failed = rows.find(r => r.result !== "DUPLICATE_TRANSACTION" && r.result !== "UNKNOWN");
        if (failed) return { failure: failed.result };
        if (mirrorOnly) return null;
        if (Date.now() / 1000 - Number(time) > 180) return null;
        const sdk = await import("@hiero-ledger/sdk"),
          client = sdk.Client.forTestnet();
        try {
          const receipt = await new sdk.TransactionReceiptQuery()
            .setTransactionId(id)
            .setValidateStatus(false)
            .setMaxAttempts(1)
            .execute(client, 3000);
          if (receipt.status === sdk.Status.Success)
            return topic
              ? { topicId: topic, sequence: receipt.topicSequenceNumber?.toNumber() }
              : { topicId: topicSchema.parse(receipt.topicId?.toString()) };
          if (
            receipt.status !== sdk.Status.Unknown &&
            receipt.status !== sdk.Status.ReceiptNotFound &&
            receipt.status !== sdk.Status.DuplicateTransaction
          )
            return { failure: receipt.status.toString() };
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          return null;
        } finally {
          client.close();
        }
        return null;
      }
      if (!topic) {
        const topicId = topicSchema.parse(row.entity_id);
        const detail = z.object({ memo: z.string() }).parse(await mirrorJson(MIRROR + "/topics/" + topicId, fetch));
        if (detail.memo !== "overnight/" + provision) throw Error("HCS provisioning memo mismatch.");
        return { topicId };
      }
      const msg = z
        .object({ topic_id: topicSchema, sequence_number: z.number().int().positive().safe(), message: z.string() })
        .parse(await mirrorJson(MIRROR + "/topics/messages/" + row.consensus_timestamp, fetch));
      if (msg.topic_id !== topic || msg.message !== Buffer.from(wire!).toString("base64"))
        throw Error("HCS receipt payload differs from its journal.");
      return { topicId: topic, sequence: msg.sequence_number };
    },
    async send(id, topic, wire, provision) {
      const { client, key } = await connect();
      try {
        return await submitHcs(client, key.publicKey, id, topic, wire, provision);
      } finally {
        client.close();
      }
    },
  };
}
export function createHcsAudit(ctx: Context, file = AUDIT_FILE): AuditPort {
  return createAudit({
    file,
    transport: nativeTransport(ctx),
    initialTopic: ctx.store.topicId,
    onTopic: async id => {
      if (ctx.store.topicId && ctx.store.topicId !== id) throw Error("Conflicting canonical audit topics.");
      if (!ctx.store.topicId) {
        const { put } = await import("./ledger");
        put(ctx, () => {
          ctx.store.topicId = id;
        });
      }
    },
  });
}
