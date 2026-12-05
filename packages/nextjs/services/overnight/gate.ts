import { readPrivateFile } from "../../../ens/src/private-file";
import type { SendOutcome } from "../repo/rpc";
import { journal } from "./journal";
import { storePath } from "./store";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Address, type Hex, isAddress, isAddressEqual, keccak256 } from "viem";
import { z } from "zod/v4";

export const GATE_FILE = ".overnight-gate.json";
const integer = z.string().regex(/^(0|[1-9]\d*)$/);
const address = z.custom<Address>(v => typeof v === "string" && isAddress(v));
const hash = z.custom<Hex>(v => typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v));
const tx = z
  .strictObject({
    id: z.string().min(1),
    from: address,
    to: address.nullable(),
    dataHash: hash,
    value: integer,
    hash,
    nonce: z.number().int().nonnegative(),
    beforeBlock: integer,
    before: integer,
    status: z.enum(["signed", "success", "reverted"]),
    block: integer.nullable(),
    after: integer.nullable(),
    fee: integer.nullable(),
  })
  .refine(row =>
    row.status === "signed"
      ? row.block === null && row.after === null && row.fee === null
      : row.block !== null && row.after !== null,
  );
const balances = z.strictObject({ block: integer, balance: integer, held: integer });
const schema = z.strictObject({
  v: z.literal(1),
  chain: z.literal(296),
  owner: address,
  started: z.number().int().nonnegative().nullable(),
  finished: z.number().int().nonnegative().nullable(),
  values: z.record(z.string(), z.string()),
  transactions: z.array(tx),
  actions: z.record(
    z.string(),
    z.strictObject({ result: z.enum(["SUCCESS", "NotLiquidatable"]), hash: hash.nullable() }),
  ),
  holds: z.record(z.string(), balances),
});
type Row = z.infer<typeof tx>;
export type GateIntent = { from: Address; to: Address | null; value: bigint; data: Hex };
export type GateProof = GateIntent & SendOutcome & { nonce: number; block: bigint; fee: bigint | null };
export interface GateNetwork {
  guard?(): Promise<void>;
  head(): Promise<{ number: bigint; timestamp: bigint }>;
  balance(address: Address, block: bigint): Promise<bigint>;
  proof(hash: Hex): Promise<GateProof>;
  fund?(borrower: Address, value: bigint, checkpoint: (hash: Hex, nonce: number) => void): Promise<SendOutcome>;
}
export class GateError extends Error {}
class PendingReceipt extends GateError {}
type Submit<T> = (checkpoint?: (hash: Hex, nonce: number) => void) => Promise<T>;

export function createGate(file: string | undefined, owner: Address, network: GateNetwork) {
  const db = journal(file, schema, () => ({
    v: 1 as const,
    chain: 296 as const,
    owner,
    started: null,
    finished: null,
    values: {},
    transactions: [],
    actions: {},
    holds: {},
  }));
  if (!isAddressEqual(db.read().owner, owner)) throw new GateError("The gate journal belongs to another operator.");
  function checkDeadline() {
    const started = db.read().started;
    if (started !== null && Date.now() - started >= 2 * 60 * 60 * 1000)
      throw new GateError("The funded gate reached two hours. The Task 7 plain-token escrow fallback is due.");
  }
  async function confirm(row: Row): Promise<GateProof> {
    let p: GateProof;
    try {
      p = await network.proof(row.hash);
    } catch (error) {
      if (error instanceof GateError) throw error;
      throw new PendingReceipt(
        "Pending gate receipt for " + row.id + " " + row.hash + ". The gate requires this receipt before another send.",
      );
    }
    if (
      p.hash.toLowerCase() !== row.hash.toLowerCase() ||
      p.nonce !== row.nonce ||
      !isAddressEqual(p.from, row.from) ||
      p.to?.toLowerCase() !== row.to?.toLowerCase() ||
      p.value !== BigInt(row.value) ||
      keccak256(p.data) !== row.dataHash ||
      (row.status !== "signed" && row.status !== p.status)
    )
      throw new GateError("The receipt does not match the signed gate effect " + row.id + ".");
    if (row.status === "signed") {
      const after = await network.balance(row.from, p.block);
      db.update(s => {
        const found = s.transactions.find(t => t.hash === row.hash)!;
        Object.assign(found, {
          status: p.status,
          block: String(p.block),
          after: String(after),
          fee: p.fee?.toString() ?? null,
        });
      });
    } else if (row.block !== String(p.block) || (p.fee !== null && row.fee !== null && row.fee !== String(p.fee))) {
      throw new GateError("The confirmed gate receipt changed for " + row.id + ".");
    } else if (row.fee === null && p.fee !== null) {
      db.update(s => {
        s.transactions.find(t => t.hash === row.hash)!.fee = String(p.fee);
      });
    }
    return p;
  }
  const gate = {
    db,
    network,
    phase<T>(name: string, run: () => Promise<T>): Promise<T> {
      return scope.run({ gate, phase: name }, run);
    },
    memo(id: string, make: () => string): string {
      const old = db.read().values[id];
      if (old !== undefined) return old;
      const value = make();
      db.update(s => {
        s.values[id] = value;
      });
      return value;
    },
    async reconcile(refreshFees = false) {
      for (const row of db.read().transactions) {
        if (row.status === "signed") await confirm(row);
        else if (refreshFees && row.fee === null) {
          try {
            await confirm(row);
          } catch (error) {
            if (!(error instanceof PendingReceipt)) throw error;
            // The canonical receipt was already confirmed. Its late fee is still unavailable.
          }
        }
      }
    },
    async transact<T>(id: string, intent: GateIntent, submit: Submit<T>, restored: (r: GateProof) => T): Promise<T> {
      const binding = {
        from: intent.from,
        to: intent.to,
        dataHash: keccak256(intent.data),
        value: String(intent.value),
      };
      const old = db
        .read()
        .transactions.filter(t => t.id === id)
        .at(-1);
      if (
        old &&
        (old.from.toLowerCase() !== binding.from.toLowerCase() ||
          old.to?.toLowerCase() !== binding.to?.toLowerCase() ||
          old.dataHash !== binding.dataHash ||
          old.value !== binding.value)
      )
        throw new GateError("The gate effect is bound to different inputs: " + id + ".");
      if (old && old.status !== "reverted") return restored(await confirm(old));
      await gate.reconcile();
      checkDeadline();
      await network.guard?.();
      const head = await network.head(),
        before = await network.balance(intent.from, head.number);
      let signed: Row | undefined;
      const record = (h: Hex, nonce: number) => {
        if (signed) throw new GateError("A gate effect attempted to sign twice.");
        checkDeadline();
        const active = currentGate();
        const baseline = active && active.phase + "/" + active.effect === id ? active.baseline : undefined;
        const row: Row = {
          id,
          ...binding,
          hash: h,
          nonce,
          status: "signed",
          beforeBlock: String(baseline?.block ?? head.number),
          before: String(baseline?.balance ?? before),
          after: null,
          block: null,
          fee: null,
        };
        db.update(s => {
          if (s.transactions.some(t => t.hash === h)) throw new GateError("The signed gate hash already has an owner.");
          s.transactions.push(row);
        });
        signed = row;
      };
      let value: T;
      try {
        value = await submit(record);
      } catch (error) {
        if (signed) return restored(await confirm(signed));
        throw error;
      }
      return signed ? restored(await confirm(signed)) : value;
    },
    evidence() {
      const { started, finished, transactions, actions, holds } = db.read();
      return { started, finished, transactions, actions, holds };
    },
  };
  return gate;
}
export type Gate = ReturnType<typeof createGate>;
const scope = new AsyncLocalStorage<{
  gate: Gate;
  phase: string;
  effect?: string;
  baseline?: { block: bigint; balance: bigint };
}>();
export function currentGate() {
  return scope.getStore();
}
export function gateHasSigned(id: string) {
  const s = currentGate();
  const row = s?.gate.db
    .read()
    .transactions.filter(t => t.id === s.phase + "/" + id)
    .at(-1);
  return row !== undefined && row.status !== "reverted";
}
export function checkFreeBillMeasurements(
  { holds, actions }: Pick<z.infer<typeof schema>, "holds" | "actions">,
  handoff = false,
) {
  for (const phase of ["first-pledge", "second-pledge"]) {
    const before = holds[phase + "/before"],
      after = holds[phase + "/after"];
    if (!after && !actions[phase]) {
      if (handoff && before)
        throw new GateError("The gate pledge measurement is incomplete. Resume the gate CLI before signing.");
      continue;
    }
    if (!before || !after) throw new GateError("The gate pledge is missing its recorded balance measurements.");
    const held = BigInt(after.held) - BigInt(before.held),
      raw = BigInt(before.balance) - BigInt(after.balance);
    if (held > 0n && raw === 0n)
      throw new GateError(
        "ATS balanceOf includes held bills. The free-bill calculation must subtract the same-block held amount before continuing.",
      );
    if (held <= 0n || raw !== held) throw new GateError("The measured ATS balances do not match the signed pledge.");
  }
}

// Only the gate runner can reconcile outstanding receipts and complete its interrupted measurements.
export async function acquireGateLease(
  file: string,
  mode: "handoff" | "recover" = "handoff",
): Promise<() => Promise<void>> {
  const name = "overnight-gate-" + createHash("sha256").update(storePath(file).identity).digest("hex").slice(0, 40);
  const path =
    process.platform === "win32"
      ? "\\\\.\\pipe\\" + name
      : process.platform === "linux"
        ? "\0" + name
        : join(tmpdir(), name + ".sock");
  const server = createServer(socket => socket.destroy());
  await new Promise<void>((ready, reject) => {
    server.once("error", () => reject(new GateError("The gate writer lease is occupied or unavailable.")));
    server.listen(path, ready);
  });
  const release = () => new Promise<void>((done, reject) => server.close(error => (error ? reject(error) : done())));
  try {
    if (mode === "handoff" && lstatSync(file, { throwIfNoEntry: false })) {
      const gate = schema.parse(JSON.parse(readPrivateFile(file)));
      if (gate.transactions.some(t => t.status === "signed"))
        throw new GateError("A gate transaction has a pending receipt. Resume the gate CLI before signing.");
      checkFreeBillMeasurements(gate, true);
    }
    return release;
  } catch (error) {
    await release();
    if (error instanceof GateError) throw error;
    throw new GateError("The protected gate journal could not be verified. Resume the gate CLI before signing.");
  }
}
export async function admitGate(gate: Gate, minimum: bigint, now: () => number = Date.now) {
  if (gate.db.read().started !== null) return;
  const head = await gate.network.head();
  if ((await gate.network.balance(gate.db.read().owner, head.number)) < minimum)
    throw new GateError("The operator HBAR balance is below the gate's starting requirement.");
  gate.db.update(s => {
    s.started = now();
  });
}
export function gateValue(id: string, make: () => string) {
  const s = currentGate();
  return s ? s.gate.memo(s.phase + "/" + id, make) : make();
}
export async function gateAsyncValue(id: string, make: () => Promise<string>): Promise<string> {
  const s = currentGate();
  if (!s) return make();
  const key = s.phase + "/" + id;
  const old = s.gate.db.read().values[key];
  if (old !== undefined) return old;
  const value = await make();
  return s.gate.memo(key, () => value);
}
export async function gateTransaction<T>(
  id: string,
  intent: () => GateIntent,
  submit: Submit<T>,
  restored: (receipt: GateProof) => T,
): Promise<T> {
  const s = currentGate();
  return s
    ? scope.run({ ...s, effect: id }, () => s.gate.transact(s.phase + "/" + id, intent(), submit, restored))
    : submit();
}

export async function fundGateGas(borrower: Address, required: bigint): Promise<void> {
  const s = currentGate();
  if (!s || isAddressEqual(borrower, s.gate.db.read().owner)) return;
  const { network, db } = s.gate;
  if (
    !s.effect ||
    db.read().values["setup/borrower-address"]?.toLowerCase() !== borrower.toLowerCase() ||
    !network.fund
  )
    throw new GateError("No funding authority for this gate signer.");
  await s.gate.reconcile();
  const head = await network.head(),
    root = s.phase + "/" + s.effect + "/gas/";
  const prior = db.read().transactions.filter(row => row.id.startsWith(root));
  if (prior.some(row => row.block !== null && BigInt(row.block) > head.number))
    throw new GateError("The balance block has not reached a confirmed borrower funding receipt.");
  const balance = await network.balance(borrower, head.number);
  if (balance >= required) {
    s.baseline = { block: head.number, balance };
    return;
  }
  const value = required - balance,
    id = root + prior.length;
  const receipt = await s.gate.transact(
    id,
    { from: db.read().owner, to: borrower, value, data: "0x" },
    checkpoint => network.fund!(borrower, value, checkpoint!),
    r => r,
  );
  const row = db.read().transactions.find(t => t.hash === receipt.hash);
  if (receipt.status !== "success" || row?.block == null)
    throw new GateError("The borrower gas top-up has not been confirmed in its balance.");
  const block = BigInt(row.block),
    fundedBalance = await network.balance(borrower, block);
  if (fundedBalance < required) throw new GateError("The borrower balance still cannot cover this transaction.");
  s.baseline = { block, balance: fundedBalance };
}
