import { type DirectoryInput, executeProjectDirectory } from "../../ens/src/directory";
import { normalizedName } from "../../ens/src/records";
import type { ReportEvidence, TransactionEvidence } from "../../ens/src/registration";
import { GATE_FILE } from "../services/overnight/gate";
import { type Context, put, roleAccount } from "../services/overnight/ledger";
import { DEMO, type Lender, calmNotice, gammaNotice, lenderParams } from "../services/overnight/params";
import { PreparationError, type PreparationOptions, withCompletedPreparation } from "../services/overnight/prepare";
import { evmAddress as address } from "../services/overnight/store";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Hex, isAddressEqual } from "viem";
import { z } from "zod/v4";

const hash = z.custom<Hex>(v => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v));
const history = z
  .array(
    z.strictObject({
      phase: z.enum([
        "subregistry",
        "resolver",
        "commit",
        "approve",
        "register",
        "mint",
        "alpha-resolver",
        "alpha-register",
        "beta-resolver",
        "beta-register",
        "gamma-resolver",
        "gamma-register",
      ]),
      hash,
      status: z.enum(["success", "reverted", "unconfirmed", "discarded"]),
    }),
  )
  .max(1024);
function withLinks(rows: TransactionEvidence[]) {
  return history
    .parse(rows)
    .map(row => ({ ...row, link: row.status === "discarded" ? null : "https://sepolia.etherscan.io/tx/" + row.hash }));
}
const proofSchema = z.strictObject({
  parent: z.string(),
  name: z.string(),
  lender: address,
  market: address,
  subregistry: address,
  resolver: address,
  parentHash: hash,
  factoryHash: hash,
  childHash: hash,
  transactions: history,
  feeMints: z.array(z.strictObject({ hash, amount: z.string().regex(/^[1-9][0-9]*$/) })),
});
const webRoot = resolve(__dirname, "..");
type CreateChild = (input: DirectoryInput, report?: ReportEvidence) => Promise<unknown>;
type TransactionReport = (rows: ReturnType<typeof withLinks>) => void;
export function directoryHistory(histories: readonly TransactionEvidence[][], progress = false) {
  const rows = new Map<string, TransactionEvidence>();
  for (const history of histories)
    for (const row of history) {
      const key = row.hash.toLowerCase(),
        previous = rows.get(key);
      if (
        previous &&
        (previous.phase !== row.phase ||
          (previous.status !== row.status &&
            !(progress && (previous.status === "unconfirmed" || row.status === "unconfirmed"))))
      )
        throw new PreparationError("Conflicting ENS history for the same transaction hash.");
      if (!previous || row.status !== "unconfirmed")
        rows.set(key, { phase: row.phase, hash: row.hash, status: row.status });
    }
  return withLinks([...rows.values()]);
}
export function directoryInput(ctx: Context, parent: string, label: Lender): DirectoryInput {
  const { store } = ctx,
    prep = store.preparation!,
    account = roleAccount(ctx, label),
    terms = lenderParams[label],
    stage = store.remainder;
  if (store.parent !== null && store.parent !== parent)
    throw new PreparationError("A different parent is already published in this desk.");
  if (label !== "beta" && (!stage?.accountsBlock || stage.parent !== parent))
    throw new PreparationError("The completed account proof is required for the remaining directory.");
  const completed = stage?.accountsBlock
    ? {
        runId: stage.runId,
        repaymentHash: stage.repaymentHash,
        parentHash: stage.parentHash,
        accountsBlockHash: stage.accountsBlock.hash,
      }
    : undefined;
  return {
    parent,
    lender: address.parse(account.address),
    gateHash: prep.gateHash,
    completedBlock: prep.completedBlock!,
    published: label === "beta" ? store.parent === parent : !!store.remainder?.directory,
    ...(label === "beta" ? {} : { label, completed }),
    records: {
      rateBps: Number(terms.rateBps),
      haircutBps: Number(terms.haircutBps),
      liquidationThresholdBps: Number(terms.liquidationThresholdBps),
      callFloorBps: Number(terms.callFloorBps),
      maxPrincipalCents: String(DEMO.maxPrincipalCents),
      maxTermDays: Number(DEMO.maxTermDays),
      repaymentPreference: "Desk cash token on Hedera testnet",
      agentContext: "Independent lender accepting tokenised Treasury bills on Hedera testnet.",
      hederaAccountId: account.accountId!,
      lendingContract: address.parse(store.market!.address),
      notice: label === "alpha" ? calmNotice : label === "gamma" ? gammaNotice : prep.calibration.selected!.betaText,
    },
  };
}
export async function publishChild(
  input: DirectoryInput,
  create: CreateChild = executeProjectDirectory,
  report?: TransactionReport,
) {
  const parent = input.parent,
    label = input.label ?? "beta";
  let observed: TransactionEvidence[] = [];
  const progress = (rows: TransactionEvidence[]) => {
    const merged = directoryHistory([observed, rows], true);
    observed = merged;
    report?.(merged);
  };
  const proof = proofSchema.parse(await create(input, report ? progress : undefined));
  const transactions = withLinks(proof.transactions);
  const successful = (phase: TransactionEvidence["phase"], hash: Hex) =>
    transactions.some(row => row.phase === phase && row.hash === hash && row.status === "success");
  if (
    new Set(transactions.map(row => row.hash.toLowerCase())).size !== transactions.length ||
    !successful("register", proof.parentHash) ||
    !successful(`${label}-resolver`, proof.factoryHash) ||
    !successful(`${label}-register`, proof.childHash) ||
    proof.feeMints.some(m => !successful("mint", m.hash)) ||
    transactions.some(
      row => row.phase === "mint" && row.status === "success" && !proof.feeMints.some(m => m.hash === row.hash),
    )
  ) {
    throw new PreparationError("The ENS transaction history does not match the confirmed directory.");
  }
  const hashes = [proof.parentHash, proof.factoryHash, proof.childHash, ...proof.feeMints.map(m => m.hash)];
  if (
    proof.parent !== parent ||
    proof.name !== label + "." + parent ||
    !isAddressEqual(proof.lender, input.lender) ||
    !isAddressEqual(proof.market, input.records.lendingContract) ||
    isAddressEqual(proof.subregistry, proof.resolver) ||
    new Set(hashes.map(h => h.toLowerCase())).size !== hashes.length
  )
    throw new PreparationError("The confirmed ENS directory does not match this prepared desk.");
  if (report) progress(transactions);
  return { ...proof, transactions };
}
export async function registerDirectory(
  parentInput: string,
  broadcast: boolean,
  options: PreparationOptions = {},
  create: CreateChild = executeProjectDirectory,
  report?: TransactionReport,
) {
  if (!broadcast) throw new PreparationError("Directory registration requires --broadcast.");
  const parent = normalizedName(parentInput);
  if (parent !== parentInput || parent.split(".").length !== 2)
    throw new PreparationError("Pass one normalized second-level .eth parent name.");
  return withCompletedPreparation(
    { ...options, gateFile: options.gateFile ?? resolve(webRoot, GATE_FILE) },
    async ctx => {
      const proof = await publishChild(directoryInput(ctx, parent, "beta"), create, report);
      if (!ctx.store.parent)
        put(ctx, () => {
          ctx.store.parent = parent;
        });
      return proof;
    },
  );
}
if (require.main === module) {
  let transactions: ReturnType<typeof withLinks> = [];
  let remaining: import("./remainder").RemainderEvidence | undefined;
  (async () => {
    const { values } = parseArgs({
      options: { parent: { type: "string" }, broadcast: { type: "boolean" }, remaining: { type: "boolean" } },
    });
    if (process.env.OVERNIGHT_TESTNET_GO !== "yes" || !values.broadcast || !values.parent)
      throw new PreparationError(
        "Directory registration requires ambient OVERNIGHT_TESTNET_GO=yes, --broadcast and --parent.",
      );
    process.chdir(webRoot);
    if (values.remaining) {
      remaining = { hedera: [], sepolia: [], directory: [] };
      const { runRemainder } = await import("./remainder");
      const result = await runRemainder("names", true, values.parent, {}, rows => {
        remaining = rows;
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    const proof = await registerDirectory(values.parent, values.broadcast, {}, executeProjectDirectory, rows => {
      transactions = rows;
    });
    console.log(JSON.stringify(proof, null, 2));
  })().catch((error: unknown) => {
    console.error(
      JSON.stringify(
        {
          status: "incomplete",
          message:
            error instanceof PreparationError
              ? error.message
              : "Directory registration could not verify its evidence. Preserve the journals and resume with the same parent.",
          ...(remaining ?? { transactions }),
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  });
}
