import { GATE_FILE } from "../services/overnight/gate";
import { PreparationError, type PreparationOptions, withCompletedPreparation } from "../services/overnight/prepare";
import { type SliceEvidence, executeSlice } from "../services/overnight/slice";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod/v4";

const webRoot = resolve(__dirname, "..");
export function runLiveSlice(
  broadcast: boolean,
  options: PreparationOptions = {},
  report?: (e: SliceEvidence) => void,
  abandonId?: string,
) {
  if (!broadcast) throw new PreparationError("The slice requires --broadcast.");
  if (abandonId !== undefined && !z.uuid().safeParse(abandonId).success)
    throw new PreparationError("Explicit closure requires the original slice UUID.");
  return withCompletedPreparation(
    { ...options, gateFile: options.gateFile ?? resolve(webRoot, GATE_FILE) },
    async ctx => (abandonId === undefined ? executeSlice(ctx, { report }) : executeSlice(ctx, { report, abandonId })),
  );
}
if (require.main === module) {
  let evidence: SliceEvidence | undefined;
  (async () => {
    const { values } = parseArgs({
      options: { broadcast: { type: "boolean" }, "abandon-expired-unopened": { type: "string" } },
    });
    if (!values.broadcast || process.env.OVERNIGHT_TESTNET_GO !== "yes")
      throw new PreparationError("The slice requires ambient OVERNIGHT_TESTNET_GO=yes and --broadcast.");
    process.chdir(webRoot);
    const result = await runLiveSlice(
      true,
      {},
      e => {
        evidence = e;
      },
      values["abandon-expired-unopened"],
    );
    console.log(JSON.stringify("status" in result ? result : { status: "repaid", ...result }, null, 2));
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
