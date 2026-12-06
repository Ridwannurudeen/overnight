import { GATE_FILE } from "../services/overnight/gate";
import { PreparationError, type PreparationOptions, withCompletedPreparation } from "../services/overnight/prepare";
import { type SliceEvidence, executeSlice } from "../services/overnight/slice";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const webRoot = resolve(__dirname, "..");
export function runLiveSlice(
  broadcast: boolean,
  options: PreparationOptions = {},
  report?: (e: SliceEvidence) => void,
) {
  if (!broadcast) throw new PreparationError("The slice requires --broadcast.");
  return withCompletedPreparation({ ...options, gateFile: options.gateFile ?? resolve(webRoot, GATE_FILE) }, ctx =>
    executeSlice(ctx, { report }),
  );
}
if (require.main === module) {
  let evidence: SliceEvidence | undefined;
  (async () => {
    const { values } = parseArgs({ options: { broadcast: { type: "boolean" } } });
    if (!values.broadcast || process.env.OVERNIGHT_TESTNET_GO !== "yes")
      throw new PreparationError("The slice requires ambient OVERNIGHT_TESTNET_GO=yes and --broadcast.");
    process.chdir(webRoot);
    const result = await runLiveSlice(true, {}, e => {
      evidence = e;
    });
    console.log(JSON.stringify({ status: "repaid", ...result }, null, 2));
  })().catch((error: unknown) => {
    console.error(
      JSON.stringify(
        {
          status: "incomplete",
          message:
            error instanceof PreparationError
              ? error.message
              : "The slice could not confirm its original evidence. Preserve the journals and resume with the same desk.",
          ...evidence,
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  });
}
