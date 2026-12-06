import { GATE_FILE } from "../services/overnight/gate";
import { type GuardianEvidence, executeGuardian } from "../services/overnight/guardian-live";
import { PreparationError, type PreparationOptions, withCompletedPreparation } from "../services/overnight/prepare";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod/v4";

const webRoot = resolve(__dirname, "..");
export function runLiveGuardian(
  broadcast: boolean,
  selection: { newRun?: string; runId?: string } = {},
  options: PreparationOptions = {},
  report?: (e: GuardianEvidence) => void,
) {
  if (!broadcast || process.env.OVERNIGHT_TESTNET_GO !== "yes")
    throw new PreparationError("The guardian run requires ambient OVERNIGHT_TESTNET_GO=yes and --broadcast.");
  const ids = Object.values(selection).filter(value => value !== undefined);
  if (ids.length !== 1 || !z.uuid().safeParse(ids[0]).success)
    throw new PreparationError("Select one original --run UUID or explicit fresh --new-run UUID.");
  return withCompletedPreparation({ ...options, gateFile: options.gateFile ?? resolve(webRoot, GATE_FILE) }, ctx =>
    executeGuardian(ctx, { ...selection, report }),
  );
}
if (require.main === module) {
  let evidence: GuardianEvidence | undefined;
  (async () => {
    const { values } = parseArgs({
      options: {
        broadcast: { type: "boolean" },
        "new-run": { type: "string" },
        run: { type: "string" },
      },
    });
    if (!values.broadcast || process.env.OVERNIGHT_TESTNET_GO !== "yes")
      throw new PreparationError("The guardian run requires ambient OVERNIGHT_TESTNET_GO=yes and --broadcast.");
    process.chdir(webRoot);
    const result = await runLiveGuardian(
      true,
      {
        ...(values["new-run"] !== undefined ? { newRun: values["new-run"] } : {}),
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
              : "The guardian run could not confirm its original evidence. Preserve the journals and resume the original UUID.",
          ...evidence,
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  });
}
