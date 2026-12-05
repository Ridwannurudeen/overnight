// Run from packages/nextjs with yarn gate after owner authorization.
import { GateError } from "../services/overnight/gate";
import { runGate } from "../services/overnight/gate-run";

runGate().catch((error: unknown) => {
  const message =
    error instanceof GateError ||
    (error instanceof Error && error.message === "Testnet signing requires Hedera chain 296.")
      ? error.message
      : process.env.OVERNIGHT_TESTNET_GO !== "yes"
        ? "Testnet signing requires OVERNIGHT_TESTNET_GO=yes."
        : "The gate could not confirm the requested operation. Resume with its protected journal.";
  console.error(message);
  process.exitCode = 1;
});
