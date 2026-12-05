import { type DirectoryInput, executeProjectDirectory } from "../../ens/src/directory";
import { normalizedName } from "../../ens/src/records";
import type { ReportEvidence, TransactionEvidence } from "../../ens/src/registration";
import { GATE_FILE } from "../services/overnight/gate";
import { put, roleAccount } from "../services/overnight/ledger";
import { DEMO, lenderParams } from "../services/overnight/params";
import { PreparationError, type PreparationOptions, withCompletedPreparation } from "../services/overnight/prepare";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Hex, isAddress, isAddressEqual } from "viem";
import { z } from "zod/v4";

const address = z.custom<DirectoryInput["lender"]>(v => typeof v === "string" && isAddress(v) && BigInt(v) !== 0n);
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
        "beta-resolver",
        "beta-register",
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
export async function registerDirectory(
  parentInput: string,
  broadcast: boolean,
  options: PreparationOptions = {},
  create: (input: DirectoryInput, report?: ReportEvidence) => Promise<unknown> = executeProjectDirectory,
  report?: (rows: ReturnType<typeof withLinks>) => void,
) {
  if (!broadcast) throw new PreparationError("Directory registration requires --broadcast.");
  const parent = normalizedName(parentInput);
  if (parent !== parentInput || parent.split(".").length !== 2)
    throw new PreparationError("Pass one normalized second-level .eth parent name.");
  return withCompletedPreparation(
    { ...options, gateFile: options.gateFile ?? resolve(webRoot, GATE_FILE) },
    async ctx => {
      const { store } = ctx,
        prep = store.preparation!,
        beta = roleAccount(ctx, "beta"),
        terms = lenderParams.beta;
      if (store.parent !== null && store.parent !== parent)
        throw new PreparationError("A different parent is already published in this desk.");
      const input: DirectoryInput = {
        parent,
        lender: address.parse(beta.address),
        gateHash: prep.gateHash,
        completedBlock: prep.completedBlock!,
        published: store.parent === parent,
        records: {
          rateBps: Number(terms.rateBps),
          haircutBps: Number(terms.haircutBps),
          liquidationThresholdBps: Number(terms.liquidationThresholdBps),
          callFloorBps: Number(terms.callFloorBps),
          maxPrincipalCents: String(DEMO.maxPrincipalCents),
          maxTermDays: Number(DEMO.maxTermDays),
          repaymentPreference: "Desk cash token on Hedera testnet",
          agentContext: "Independent lender accepting tokenised Treasury bills on Hedera testnet.",
          hederaAccountId: beta.accountId!,
          lendingContract: address.parse(store.market!.address),
          notice: prep.calibration.selected!.betaText,
        },
      };
      const proof = proofSchema.parse(await create(input, report ? rows => report(withLinks(rows)) : undefined));
      const transactions = withLinks(proof.transactions);
      const successful = (phase: TransactionEvidence["phase"], hash: Hex) =>
        transactions.some(row => row.phase === phase && row.hash === hash && row.status === "success");
      if (
        new Set(transactions.map(row => row.hash.toLowerCase())).size !== transactions.length ||
        !successful("register", proof.parentHash) ||
        !successful("beta-resolver", proof.factoryHash) ||
        !successful("beta-register", proof.childHash) ||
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
        proof.name !== "beta." + parent ||
        !isAddressEqual(proof.lender, beta.address) ||
        !isAddressEqual(proof.market, store.market!.address) ||
        isAddressEqual(proof.subregistry, proof.resolver) ||
        new Set(hashes.map(h => h.toLowerCase())).size !== hashes.length
      )
        throw new PreparationError("The confirmed ENS directory does not match this prepared desk.");
      if (!store.parent)
        put(ctx, () => {
          store.parent = parent;
        });
      report?.(transactions);
      return { ...proof, transactions };
    },
  );
}
if (require.main === module) {
  let transactions: ReturnType<typeof withLinks> = [];
  (async () => {
    const { values } = parseArgs({ options: { parent: { type: "string" }, broadcast: { type: "boolean" } } });
    if (process.env.OVERNIGHT_TESTNET_GO !== "yes" || !values.broadcast || !values.parent)
      throw new PreparationError(
        "Directory registration requires ambient OVERNIGHT_TESTNET_GO=yes, --broadcast and --parent.",
      );
    process.chdir(webRoot);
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
          transactions,
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  });
}
