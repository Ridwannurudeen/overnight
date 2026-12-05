import { CalibrationError } from "../services/overnight/calibration";
import { GateError } from "../services/overnight/gate";
import { MarketExecutionError } from "../services/overnight/ledger";
import { PreparationError, runPreparation } from "../services/overnight/prepare";

runPreparation()
  .then(result => console.log(JSON.stringify(result, null, 2)))
  .catch((error: unknown) => {
    let message =
      "Preparation could not verify its recorded evidence. Preserve the private store and reconcile before continuing.";
    if (process.env.OVERNIGHT_TESTNET_GO !== "yes") message = "Testnet signing requires OVERNIGHT_TESTNET_GO=yes.";
    else if (error instanceof GateError || error instanceof PreparationError || error instanceof CalibrationError)
      message = error.message;
    else if (error instanceof MarketExecutionError && error.pendingTransactionId)
      message = "Unconfirmed transaction " + error.pendingTransactionId + ". Reconcile this hash before continuing.";
    console.error(message);
    process.exitCode = 1;
  });
