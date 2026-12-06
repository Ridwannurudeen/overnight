import { PreparationError } from "../services/overnight/prepare";
import { type RemainderEvidence, runRemainder } from "./remainder";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

if (require.main === module) {
  let evidence: RemainderEvidence = { hedera: [], sepolia: [], directory: [] };
  (async () => {
    const { values } = parseArgs({ options: { broadcast: { type: "boolean" } } });
    if (process.env.OVERNIGHT_TESTNET_GO !== "yes" || !values.broadcast)
      throw new PreparationError("Lender funding requires ambient OVERNIGHT_TESTNET_GO=yes and --broadcast.");
    process.chdir(resolve(__dirname, ".."));
    const result = await runRemainder("fund", true, undefined, {}, rows => {
      evidence = rows;
    });
    console.log(JSON.stringify(result, null, 2));
  })().catch((error: unknown) => {
    console.error(
      JSON.stringify(
        {
          status: "incomplete",
          message:
            error instanceof PreparationError
              ? error.message
              : "Lender funding could not verify its evidence. Preserve the journals and resume the same command.",
          ...evidence,
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  });
}
