import type { FundingTransaction } from "../../../ens/src/funding";
import { readPrivateFile, writePrivateFile } from "../../../ens/src/private-file";
import type { Entity } from "../repo/desk";
import { calibrationSchema } from "./calibration";
import { lenderDecisionSchema } from "./lender";
import { actors, roles } from "./params";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type Address, type Hex, isAddress, isHex } from "viem";
import { z } from "zod/v4";

export type { Actor, Role } from "./params";
export const evmAddress = z.custom<Hex>(v => typeof v === "string" && isAddress(v) && BigInt(v) !== 0n);
const address: z.ZodType<Address> = evmAddress;
const hex32 = z.custom<Hex>(v => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v));
const digits = z.string().regex(/^(0|[1-9][0-9]*)$/);
const checkpointBlock = z.strictObject({ number: digits, hash: hex32 });
const gasBudget = z.record(z.string(), z.strictObject({ address, required: digits, amount: digits }));
const fundingPayment = z.strictObject({
  address: evmAddress,
  block: checkpointBlock,
  balance: digits,
  value: digits,
  attempt: z
    .strictObject({
      hash: hex32,
      nonce: z.number().int().nonnegative(),
      signed: z.custom<FundingTransaction>(v => typeof v === "string" && isHex(v) && v.length > 2).nullable(),
      receipt: checkpointBlock.extend({ status: z.enum(["success", "reverted"]) }).nullable(),
    })
    .nullable(),
});
const entity = z.object({ address, contractId: z.string().regex(/^\d+\.\d+\.\d+$/) });
const account = z.object({
  role: z.enum(roles),
  address,
  key: hex32,
  accountId: z
    .string()
    .regex(/^\d+\.\d+\.\d+$/)
    .nullable(),
});
const lenderName = z.string().min(1).max(512).nullable().default(null);
const opening = z.object({
  lenderName,
  id: z.string().min(1),
  lender: address,
  collateral: digits,
  principal: digits,
  rate: digits,
  haircutBps: digits,
  liquidationThresholdBps: digits,
  floorBps: digits,
  term: digits,
  expiry: digits,
  oldLoanId: digits.nullable(),
  replacementLoanId: digits.nullable(),
  approval: z.boolean(),
  phase: z.enum(["opening", "approval", "filling", "settling"]),
});
const adjustment = z.object({
  id: z.string().min(1),
  kind: z.enum(["repay", "top-up", "pay"]),
  loanId: digits.nullable(),
  amount: digits,
});
const loan = z.object({
  lenderName,
  holdId: digits.nullable(),
  requestId: digits.nullable(),
  loanId: digits.nullable(),
  opening: opening.nullable().default(null),
  adjustment: adjustment.nullable().default(null),
});
const sliceIntent = z.strictObject({
  id: z.uuid(),
  start: digits,
  maturity: digits,
  feed: address,
  market: address,
  lender: address,
  borrower: address,
  betaName: z.string().min(1),
  cash: address,
  bill: address,
  anchor: z.strictObject({ hash: hex32, block: digits, blockHash: hex32 }).nullable(),
  gas: gasBudget,
  terminal: z
    .strictObject({
      hash: hex32,
      block: digits,
      blockHash: hex32,
      loanId: digits,
      principal: digits,
      outstandingPrincipal: digits,
      lenderName: z.string().min(1),
      lender: address,
      borrower: address,
      rateBps: digits,
      floorBps: digits,
      freeBills: digits,
      heldBills: digits,
      cash: digits,
      unpaidPayroll: digits,
      buffer: digits,
      inflowHash: hex32,
    })
    .nullable(),
});
const storeSchema = z.object({
  market: entity.nullable(),
  feed: entity.nullable().default(null),
  preparation: z
    .strictObject({
      v: z.literal(1),
      chain: z.literal(296),
      owner: address,
      operatorId: z.string().regex(/^\d+\.\d+\.\d+$/),
      gateHash: hex32,
      calibration: calibrationSchema,
      maturity: digits.nullable(),
      completedBlock: digits.nullable(),
      receiptIds: z
        .array(z.strictObject({ id: z.string(), hash: hex32, status: z.enum(["signed", "success", "reverted"]) }))
        .nullable(),
    })
    .nullable()
    .default(null),
  slice: sliceIntent.optional(),
  remainder: z
    .strictObject({
      v: z.literal(1),
      runId: z.uuid(),
      repaymentHash: hex32,
      repaymentBlock: digits,
      repaymentBlockHash: hex32,
      market: address,
      parent: z.string().min(1),
      parentHash: hex32,
      gas: gasBudget,
      accountsBlock: checkpointBlock.optional(),
      associations: z
        .partialRecord(z.enum(["alpha", "gamma", "bot"]), checkpointBlock.extend({ associated: z.boolean() }))
        .optional(),
      receiptIds: z
        .array(z.strictObject({ phase: z.string(), hash: hex32, status: z.enum(["success", "reverted"]) }))
        .optional(),
      funding: z
        .strictObject({ binding: hex32, payments: z.partialRecord(z.enum(["alpha", "beta", "gamma"]), fundingPayment) })
        .optional(),
      directory: z
        .strictObject({
          sepolia: checkpointBlock,
          hedera: checkpointBlock,
          children: z.strictObject({ alpha: hex32, beta: hex32, gamma: hex32 }),
        })
        .optional(),
    })
    .optional(),
  abandonedSlices: z
    .record(
      z.uuid(),
      z.strictObject({
        slice: sliceIntent,
        block: digits,
        blockHash: hex32,
        timestamp: digits,
        observation: z.string().min(1),
        status: z.enum(["pending", "archived"]),
      }),
    )
    .optional(),
  deployments: z
    .partialRecord(
      z.enum(["feed", "market"]),
      z.strictObject({
        from: address,
        dataHash: hex32,
        args: z.array(z.string()),
      }),
    )
    .default({}),
  topicId: z.string().nullable(),
  parent: z.string().nullable(),
  accounts: z.array(account),
  done: z.array(z.string()),
  payables: z.record(z.string(), digits).default({}),
  operations: z
    .record(
      z.string(),
      z.object({
        binding: z.string(),
        status: z.enum(["active", "complete", "cancelled"]),
        lenderDecision: lenderDecisionSchema.optional(),
      }),
    )
    .default({}),
  loans: z.object({ agent: loan, bot: loan }),
  transactions: z
    .record(z.string(), z.array(z.object({ hash: hex32, state: z.enum(["signed", "success", "reverted"]) })))
    .default({}),
  approved: z
    .record(
      digits,
      z.object({
        actor: z.enum(actors),
        flow: z.string(),
        complete: z.boolean(),
        liquidatedOriginal: z.boolean().default(false),
      }),
    )
    .default({}),
});
export type Account = z.infer<typeof account>;
export type Store = z.infer<typeof storeSchema>;
export type Opening = z.infer<typeof opening>;
export type Adjustment = z.infer<typeof adjustment>;
export type MarketDesk = { operator: Address; bill: Entity; stablecoin: Entity; token: Entity; feed: Entity };

type Handles = {
  byPath: Map<string, Store>;
  paths: WeakMap<Store, string>;
  queues: WeakMap<Store, Promise<unknown>>;
  steps: WeakMap<Store, Map<string, Promise<void>>>;
};
const shared = globalThis as unknown as { __overnightStores?: Handles };
const handles = (shared.__overnightStores ??= {
  byPath: new Map(),
  paths: new WeakMap(),
  queues: new WeakMap(),
  steps: new WeakMap(),
});

const windowsDirectoryCase = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class DirectoryCase {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int kind, out uint info, uint size);
  public static uint Mode(string path) {
    using (var h = CreateFileW(path, 128, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
      uint flags;
      if (h.IsInvalid || !GetFileInformationByHandleEx(h, 23, out flags, 4)) throw new Win32Exception();
      return flags & 1;
    }
  }
}
'@
[DirectoryCase]::Mode([Console]::In.ReadToEnd())`;
const directoryModes = new Map<string, boolean>();

function caseSensitiveDirectory(path: string): boolean {
  const known = directoryModes.get(path);
  if (known !== undefined) return known;
  const root = process.env.SystemRoot;
  if (!root) throw new Error("Cannot determine Windows directory case sensitivity.");
  const ps = join(root, "System32/WindowsPowerShell/v1.0");
  const result = spawnSync(
    join(ps, "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsDirectoryCase],
    {
      input: path,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      env: {
        SystemRoot: root,
        WINDIR: root,
        NODE_ENV: process.env.NODE_ENV,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        PSModulePath: join(ps, "Modules"),
      },
    },
  );
  const mode = result.stdout?.trim();
  if (result.status !== 0 || (mode !== "0" && mode !== "1"))
    throw new Error("Cannot verify Windows directory case sensitivity.");
  directoryModes.set(path, mode === "1");
  return mode === "1";
}

export function storePath(file: string) {
  const path = resolve(file);
  const canonical =
    process.platform === "win32" && existsSync(path)
      ? realpathSync.native(path)
      : join(realpathSync.native(dirname(path)), basename(path));
  const parent = dirname(canonical);
  const identity =
    process.platform === "win32" && !caseSensitiveDirectory(parent)
      ? join(parent, basename(canonical).toLowerCase())
      : canonical;
  return { path: canonical, identity };
}

const publicLoan = loan.pick({ loanId: true, requestId: true, lenderName: true }).extend({
  holdId: digits.nullable().default(null),
  opening: opening.pick({ id: true, phase: true }).nullable().default(null),
});
const publicStore = storeSchema.pick({ market: true, feed: true, parent: true, topicId: true }).extend({
  accounts: z.array(account.pick({ role: true, address: true, accountId: true }).partial({ accountId: true })),
  loans: z.object({ agent: publicLoan, bot: publicLoan }),
});
export function readPublicStore(file = ".overnight.json") {
  if (!existsSync(file)) return null;
  const snapshot = publicStore.parse(JSON.parse(readPrivateFile(file)));
  if (
    new Set(snapshot.accounts.map(a => a.role)).size !== snapshot.accounts.length ||
    new Set(snapshot.accounts.map(a => a.address.toLowerCase())).size !== snapshot.accounts.length
  )
    throw Error("Duplicate public account identity.");
  return snapshot;
}

export function loadStore(file = ".overnight.json", mode: "shared" | "handoff" = "shared"): Store {
  const { path, identity } = storePath(file);
  const sharedStore = handles.byPath.get(identity);
  if (sharedStore && mode === "shared") return sharedStore;
  let store: Store;
  const newLoan = () => ({
    lenderName: null,
    holdId: null,
    requestId: null,
    loanId: null,
    opening: null,
    adjustment: null,
  });
  if (!existsSync(path))
    store = {
      market: null,
      feed: null,
      preparation: null,
      deployments: {},
      topicId: null,
      parent: null,
      accounts: [],
      done: [],
      payables: {},
      operations: {},
      loans: { agent: newLoan(), bot: newLoan() },
      transactions: {},
      approved: {},
    };
  else {
    try {
      store = storeSchema.parse(JSON.parse(readPrivateFile(path)));
    } catch {
      throw new Error("Cannot read a valid owner-only Overnight store.");
    }
    if (
      new Set(store.accounts.map(a => a.role)).size !== store.accounts.length ||
      new Set(store.accounts.map(a => a.address.toLowerCase())).size !== store.accounts.length
    )
      throw new Error("Duplicate accounts in the Overnight store.");
  }
  handles.paths.set(store, path);
  handles.byPath.set(identity, store);
  return store;
}

export function saveStore(store: Store, file?: string): void {
  const { path, identity } = storePath(file ?? handles.paths.get(store) ?? ".overnight.json");
  writePrivateFile(path, JSON.stringify(store));
  handles.paths.set(store, path);
  handles.byPath.set(identity, store);
}

export function loadMarketDesk(file = ".desk.json"): MarketDesk {
  try {
    return z
      .object({ operator: address, bill: entity, stablecoin: entity, token: entity, feed: entity })
      .parse(JSON.parse(readPrivateFile(file)));
  } catch {
    throw new Error("Cannot load the gate desk. Its file must be valid and owner-only.");
  }
}

export function updateStore(store: Store, change: () => void, persist: (s: Store) => void = saveStore): void {
  const before = structuredClone(store);
  try {
    change();
    persist(store);
  } catch (error) {
    for (const key of Object.keys(store)) if (!Object.hasOwn(before, key)) Reflect.deleteProperty(store, key);
    Object.assign(store, before);
    throw error;
  }
}

export function sequence<T>(store: Store, run: () => Promise<T>): Promise<T> {
  const next = (handles.queues.get(store) ?? Promise.resolve()).then(run, run);
  handles.queues.set(
    store,
    next.catch(() => undefined),
  );
  return next;
}

export function once(
  store: Store,
  stepId: string,
  run: () => Promise<void>,
  persist: (s: Store) => void = saveStore,
): Promise<void> {
  if (store.done.includes(stepId)) return Promise.resolve();
  const steps = handles.steps.get(store) ?? new Map<string, Promise<void>>();
  handles.steps.set(store, steps);
  const running = steps.get(stepId);
  if (running) return running;
  const task = Promise.resolve()
    .then(run)
    .then(() =>
      updateStore(
        store,
        () => {
          store.done.push(stepId);
        },
        persist,
      ),
    )
    .finally(() => steps.delete(stepId));
  steps.set(stepId, task);
  return task;
}
