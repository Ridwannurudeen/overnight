import { readPrivateFile } from "../../../ens/src/private-file";
import { HASHSCAN_URL } from "../repo/constants";
import { ensureAccounts, verifyPreparedAccounts } from "./accounts";
import type { AssessmentClient } from "./assess";
import { calibrate, prepareCalibration } from "./calibration";
import { deployFeed } from "./feed";
import { GATE_FILE, acquireGateLease } from "./gate";
import { type Context, getLedger, loadContext, put, requireTestnetGo } from "./ledger";
import { deployMarket } from "./market";
import { NOTICE_FILE, readNoticeAssessments } from "./notices";
import { DEMO } from "./params";
import { RUN_FILE, createScenarioState } from "./run-state";
import type { Store } from "./store";
import { existsSync } from "node:fs";
import { type Address, isAddressEqual, keccak256, stringToHex } from "viem";
import { z } from "zod/v4";

export class PreparationError extends Error {}
const methods = {
  "restart-bill": "setMaturityTimestamp",
  "normal-rate": "setDiscountRate",
  "first-pledge": "createHoldByPartition",
  "first-loan": "openLoan",
  repay: "repay",
  "second-pledge": "createHoldByPartition",
  "second-loan": "openLoan",
  "rate-shock": "setDiscountRate",
  liquidation: "liquidate",
};
// The shared lease validates the full private Gate schema, pending receipts and both hold measurements.
function completedGate(gateFile: string, deskFile: string) {
  if (!existsSync(gateFile) || !existsSync(deskFile))
    throw new PreparationError("Complete the funded Task 7 gate before preparing Overnight.");
  const row = z.object({ id: z.string(), hash: z.string(), status: z.string() });
  const schema = z.object({
    chain: z.literal(296),
    owner: z.string(),
    started: z.number().nullable(),
    finished: z.number().nullable(),
    values: z.object({ desk: z.string().optional() }),
    actions: z.record(z.string(), z.object({ result: z.string(), hash: z.string().nullable() })),
    transactions: z.array(row),
  });
  const gate = schema.parse(JSON.parse(readPrivateFile(gateFile)));
  if (!gate.started || !gate.finished || gate.finished < gate.started)
    throw new PreparationError("The funded Task 7 gate has not finished.");
  for (const [phase, method] of Object.entries(methods)) {
    const result = gate.actions[phase],
      tx = gate.transactions.filter(r => r.id === phase + "/" + method).at(-1);
    if (result?.result !== "SUCCESS" || !tx || tx.status !== "success" || tx.hash !== result.hash)
      throw new PreparationError("The gate completion record lacks a confirmed phase.");
  }
  const safe = gate.actions["healthy-liquidation"];
  if (
    safe?.result !== "NotLiquidatable" ||
    safe.hash !== null ||
    gate.transactions.some(tx => tx.id === "healthy-liquidation/liquidate")
  )
    throw new PreparationError("The gate lacks its read-only healthy-loan refusal.");
  const published = readPrivateFile(deskFile);
  if (published !== gate.values.desk)
    throw new PreparationError("The published desk differs from the completed gate. Resume the gate CLI.");
  const binding = keccak256(
    stringToHex(JSON.stringify([gate.owner, gate.finished, gate.actions, keccak256(stringToHex(published))])),
  );
  return { owner: gate.owner as Address, binding };
}
const accountRoles = ["beta", "agent", "guardian"] as const;
const requiredReceipts = [
  "setup/deploy-feed",
  "setup/deploy",
  ...accountRoles.map(role => "setup/" + role + "/fund"),
  "setup/beta/allowlist",
  "setup/agent/allowlist",
  "setup/beta/mint",
  "setup/beta/terms",
  "setup/agent/cash",
  "setup/agent/bills",
  "setup/agent/guardian",
  "setup/agent/mandate",
  "setup/agent/allow/beta",
];
const associations = accountRoles.map(role => "setup/" + role + "/associate");
function setupReceipts(history: Store["transactions"]) {
  const ids = [...requiredReceipts, ...associations.filter(id => id in history)];
  const rows = ids.flatMap(id => {
    const attempts = history[id];
    if (attempts?.at(-1)?.state !== "success" || attempts.slice(0, -1).some(a => a.state !== "reverted"))
      throw new PreparationError("Completed preparation lacks a confirmed setup receipt.");
    return attempts.map(({ hash, state }) => ({ id, hash, status: state }));
  });
  if (new Set(rows.map(row => row.hash.toLowerCase())).size !== rows.length)
    throw new PreparationError("Completed preparation contains duplicate receipt evidence.");
  return rows;
}
export type PreparationOptions = {
  guard?: () => Promise<void>;
  context?: () => Context;
  configuredId?: string;
  client?: AssessmentClient;
  gateFile?: string;
  deskFile?: string;
  runFile?: string;
  noticeFile?: string;
};
async function withSetupContext<T>(
  options: PreparationOptions,
  work: (
    ctx: Context,
    gate: ReturnType<typeof completedGate>,
    run: ReturnType<ReturnType<typeof createScenarioState>["read"]>,
    portal: string,
  ) => Promise<T>,
) {
  await (options.guard ?? requireTestnetGo)();
  const gateFile = options.gateFile ?? GATE_FILE,
    deskFile = options.deskFile ?? ".desk.json";
  const release = await acquireGateLease(gateFile);
  try {
    const gate = completedGate(gateFile, deskFile);
    const run = createScenarioState(options.runFile ?? RUN_FILE).read();
    readNoticeAssessments(options.noticeFile ?? NOTICE_FILE);
    if (!options.context && existsSync(".env.local")) process.loadEnvFile(".env.local");
    const ctx = options.context?.() ?? loadContext(undefined, deskFile, "handoff"),
      ledger = getLedger(ctx);
    await ledger.guard();
    const who = ctx.operator.account.address,
      portal = options.configuredId ?? process.env.HEDERA_OPERATOR_ID?.trim();
    if (
      !isAddressEqual(gate.owner, who) ||
      !isAddressEqual(ctx.desk.operator, who) ||
      !portal ||
      portal !== ctx.operator.accountId ||
      (await ledger.entity("accounts", who)) !== portal
    )
      throw new PreparationError("The configured Portal operator, gate owner and fresh Mirror account must agree.");
    return await work(ctx, gate, run, portal);
  } finally {
    await release();
  }
}
async function prepare(
  ctx: Context,
  gate: ReturnType<typeof completedGate>,
  run: ReturnType<ReturnType<typeof createScenarioState>["read"]>,
  portal: string,
  options: PreparationOptions,
) {
  const ledger = getLedger(ctx),
    who = ctx.operator.account.address;
  const s = ctx.store;
  if (
    !s.preparation?.completedBlock &&
    (run.active ||
      run.activeStep ||
      run.guardianActive ||
      (run.scenario && !run.scenario.done) ||
      s.accounts.some(a => !accountRoles.some(role => role === a.role)))
  )
    throw new PreparationError("An active run or another setup conflicts with unfinished preparation.");
  if (!s.preparation) {
    if (
      s.market ||
      s.feed ||
      s.accounts.length ||
      s.done.length ||
      Object.keys(s.transactions).length ||
      Object.keys(s.deployments).length
    )
      throw new PreparationError(
        "Earlier Overnight setup has no matching preparation evidence. Preserve it and reconcile before continuing.",
      );
    const now = (await ledger.block()).timestamp;
    put(ctx, () => {
      s.preparation = {
        v: 1,
        chain: 296,
        owner: who,
        operatorId: portal,
        gateHash: gate.binding,
        calibration: prepareCalibration(now),
        maturity: null,
        completedBlock: null,
        receiptIds: null,
      };
    });
  }
  const prep = s.preparation!;
  if (!isAddressEqual(prep.owner, who) || prep.operatorId !== portal || prep.gateHash !== gate.binding)
    throw new PreparationError("Saved preparation belongs to another operator or completed gate.");
  if ((prep.completedBlock === null) !== (prep.receiptIds === null))
    throw new PreparationError("The preparation completion block and receipt snapshot must be recorded together.");
  const marketStarted = !!(s.market || s.deployments.market || s.transactions["setup/deploy"]?.length);
  const accountsStarted =
    s.accounts.length > 0 ||
    s.done.length > 0 ||
    Object.keys(s.transactions).some(id => id !== "setup/deploy-feed" && id !== "setup/deploy");
  const feedStarted = !!(s.feed || s.deployments.feed || s.transactions["setup/deploy-feed"]?.length);
  const confirmed = (kind: "feed" | "market", id: string) =>
    s[kind] && s.deployments[kind] && s.transactions[id]?.at(-1)?.state === "success";
  if ((feedStarted || marketStarted || accountsStarted || prep.maturity) && !prep.calibration.selected)
    throw new PreparationError("Setup cannot resume without its completed calibration evidence.");
  if (
    ((marketStarted || accountsStarted) && !confirmed("feed", "setup/deploy-feed")) ||
    (accountsStarted && !confirmed("market", "setup/deploy")) ||
    ((feedStarted || marketStarted || accountsStarted) && !prep.maturity)
  )
    throw new PreparationError(
      "Incomplete upstream deployment evidence. Reconcile the recorded preparation before continuing.",
    );
  const completedReceipts = prep.completedBlock ? setupReceipts(s.transactions) : null;
  if (
    prep.completedBlock &&
    (!prep.receiptIds ||
      !prep.calibration.selected ||
      !prep.maturity ||
      !confirmed("feed", "setup/deploy-feed") ||
      !confirmed("market", "setup/deploy") ||
      JSON.stringify(completedReceipts) !== JSON.stringify(prep.receiptIds))
  )
    throw new PreparationError(
      "Completed preparation is missing its recorded evidence. Reconcile it before continuing.",
    );
  const selected = await calibrate(
    {
      read: () => prep.calibration,
      save: value =>
        put(ctx, () => {
          prep.calibration = structuredClone(value);
        }),
    },
    options.client,
  );
  const feed = await deployFeed(ctx),
    market = await deployMarket(ctx);
  if (!prep.completedBlock) await ensureAccounts(ctx, accountRoles);
  const block = prep.completedBlock ? BigInt(prep.completedBlock) : (await ledger.block()).number;
  const accounts = await verifyPreparedAccounts(ctx, block);
  const evidence = completedReceipts ?? setupReceipts(s.transactions);
  if (!prep.completedBlock)
    put(ctx, () => {
      prep.completedBlock = String(block);
      prep.receiptIds = evidence;
    });
  const transactions = evidence.map(row => ({ ...row, link: HASHSCAN_URL + "/transaction/" + row.hash }));
  return {
    chain: DEMO.chainId,
    operatorId: portal,
    feed,
    market,
    accounts,
    block: String(block),
    selected,
    secondsPerDay: String(DEMO.secondsPerDay),
    reads: prep.calibration.samples.map(s => ({
      candidate: s.candidate,
      index: s.index,
      responseId: s.responseId,
      responseModel: s.responseModel,
      servedModel: s.servedModel,
      fallback: s.fallback,
      elapsedMs: s.elapsedMs,
    })),
    transactions,
  };
}

export function runPreparation(options: PreparationOptions = {}) {
  return withSetupContext(options, (ctx, gate, run, portal) => prepare(ctx, gate, run, portal, options));
}

export function withCompletedPreparation<T>(options: PreparationOptions, work: (ctx: Context) => Promise<T>) {
  return withSetupContext(options, async (ctx, gate, run, portal) => {
    if (!ctx.store.preparation?.completedBlock)
      throw new PreparationError("Complete Task 8a preparation before registering the directory.");
    const ledger = getLedger(ctx);
    for (const row of setupReceipts(ctx.store.transactions)) {
      const receipt = await ledger.receipt(row.hash);
      if (receipt.hash !== row.hash || receipt.status !== row.status)
        throw new PreparationError("A recorded Task 8a receipt no longer matches completed preparation.");
    }
    const readonlyContext: Context = {
      ...ctx,
      store: structuredClone(ctx.store),
      ledger: {
        ...ledger,
        send: async () => {
          throw new PreparationError("Completed preparation cannot submit another transaction.");
        },
      },
      persist: () => {
        throw new PreparationError("Completed preparation evidence changed during verification.");
      },
    };
    await prepare(readonlyContext, gate, run, portal, options);
    return await work(ctx);
  });
}
