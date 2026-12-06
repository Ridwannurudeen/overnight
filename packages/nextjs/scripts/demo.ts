import { GATE_FILE } from "../services/overnight/gate";
import { PreparationError, type PreparationOptions, withCompletedPreparation } from "../services/overnight/prepare";
import { type TrapEvidence, executeTrap } from "../services/overnight/trap";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod/v4";

const webRoot = resolve(__dirname, "..");
export function runLiveDemo(
  broadcast: boolean,
  selection: { newRun?: string; closeFailed?: string; runId?: string } = {},
  options: PreparationOptions = {},
  report?: (e: TrapEvidence) => void,
) {
  if (!broadcast || process.env.OVERNIGHT_TESTNET_GO !== "yes")
    throw new PreparationError("The demo requires ambient OVERNIGHT_TESTNET_GO=yes and --broadcast.");
  const ids = Object.values(selection).filter(value => value !== undefined);
  if (ids.length > 1 || ids.some(id => !z.uuid().safeParse(id).success))
    throw new PreparationError("Select one original run UUID, explicit fresh --new-run UUID or --close-failed UUID.");
  return withCompletedPreparation({ ...options, gateFile: options.gateFile ?? resolve(webRoot, GATE_FILE) }, ctx =>
    executeTrap(ctx, { ...selection, report }),
  );
}
if (require.main === module) {
  let evidence: TrapEvidence | undefined;
  (async () => {
    const { values } = parseArgs({
      options: {
        broadcast: { type: "boolean" },
        "new-run": { type: "string" },
        "close-failed": { type: "string" },
        run: { type: "string" },
      },
    });
    if (!values.broadcast || process.env.OVERNIGHT_TESTNET_GO !== "yes")
      throw new PreparationError("The demo requires ambient OVERNIGHT_TESTNET_GO=yes and --broadcast.");
    process.chdir(webRoot);
    const result = await runLiveDemo(
      true,
      {
        ...(values["new-run"] !== undefined ? { newRun: values["new-run"] } : {}),
        ...(values["close-failed"] !== undefined ? { closeFailed: values["close-failed"] } : {}),
        ...(values.run !== undefined ? { runId: values.run } : {}),
      },
      {},
      row => {
        evidence = row;
      },
    );
    console.log(JSON.stringify(result, null, 2));
  })().catch((error: unknown) => {
    console.error(
      JSON.stringify(
        {
          status: "incomplete",
          message:
            error instanceof PreparationError
              ? error.message
              : "The demo could not confirm its original evidence. Preserve the journals and resume the original UUID.",
          ...evidence,
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  });
}
