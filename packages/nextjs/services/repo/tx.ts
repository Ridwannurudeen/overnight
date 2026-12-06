// Server-only: operator transactions, each simulated first so a refusal is decoded before anything is sent (unless
// the refusal is the point, as for an attack), and each recorded in the activity log.
import { GateError, type GateProof, gateTransaction } from "../overnight/gate";
import { logActivity } from "./desk";
import { decodeFailure } from "./errors";
import { type FeeQuote, type SendOutcome, sendTransaction, simulate, withTxLock } from "./rpc";
import { type Abi, type Address, type Hex, encodeDeployData, encodeFunctionData } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";

export type Executed =
  | { ok: true; hash: Hex; logs: SendOutcome["logs"]; contractAddress?: Address | null; blockNumber?: bigint }
  | { ok: false; name: string; message: string; hash?: Hex };

type CallSpec = {
  account: PrivateKeyAccount;
  /** What the activity log says was done. */
  action: string;
  gateId?: string;
  to: Address;
  abi: Abi;
  functionName: string;
  args: readonly unknown[];
  gas?: bigint;
  fees?: FeeQuote;
  value?: bigint;
  /** Record the action in the log. Setup records its own, coarser, entries. */
  log?: boolean;
  /** Send even if the simulation refuses, so the refusal is on the ledger. Needs `gas`: a revert cannot be estimated. */
  sendRefusal?: boolean;
};

function fromReceipt(receipt: GateProof): Executed {
  return receipt.status === "success"
    ? {
        ok: true,
        hash: receipt.hash,
        logs: receipt.logs,
        contractAddress: receipt.contractAddress,
        blockNumber: receipt.block,
      }
    : { ok: false, name: "Reverted", message: "The signed transaction reverted.", hash: receipt.hash };
}

/** Simulate, and only if the network would accept it (or `sendRefusal` is set), send once. Never throws for a refusal. */
export function execute(spec: CallSpec): Promise<Executed> {
  return withTxLock(() =>
    gateTransaction<Executed>(
      spec.gateId ?? spec.functionName,
      () => ({
        from: spec.account.address,
        to: spec.to,
        value: spec.value ?? 0n,
        data: encodeFunctionData({ abi: spec.abi, functionName: spec.functionName, args: spec.args }),
      }),
      async checkpoint => {
        const record = (result: string, hash?: Hex) => {
          if (spec.log !== false) logActivity({ action: spec.action, result, txHash: hash });
        };

        const simulation = await simulate({
          account: spec.account.address,
          address: spec.to,
          abi: spec.abi,
          functionName: spec.functionName,
          args: spec.args,
          gas: spec.fees?.gas ?? spec.gas,
          value: spec.value,
        });
        if (!simulation.ok && !spec.sendRefusal) {
          record(simulation.name);
          return { ok: false, name: simulation.name, message: simulation.message };
        }

        try {
          const outcome = await sendTransaction({
            account: spec.account,
            to: spec.to,
            data: encodeFunctionData({ abi: spec.abi, functionName: spec.functionName, args: spec.args }),
            gas: spec.gas,
            fees: spec.fees,
            value: spec.value,
            checkpoint,
          });
          if (outcome.status !== "success" && !simulation.ok) {
            record(simulation.name, outcome.hash);
            return { ok: false, name: simulation.name, message: simulation.message, hash: outcome.hash };
          }
          if (outcome.status !== "success") {
            record("Reverted", outcome.hash);
            return {
              ok: false,
              name: "Reverted",
              message: "The transaction was mined and reverted: the state it was simulated against had changed.",
              hash: outcome.hash,
            };
          }
          record("SUCCESS", outcome.hash);
          return { ok: true, hash: outcome.hash, logs: outcome.logs };
        } catch (error) {
          if (error instanceof GateError) throw error;
          const decoded = decodeFailure(error);
          record(decoded.name);
          return { ok: false, name: decoded.name, message: decoded.message };
        }
      },
      fromReceipt,
    ),
  );
}

/** Deploys a contract of the desk's own. */
export function deployContract(spec: {
  account: PrivateKeyAccount;
  action: string;
  gateId?: string;
  abi: Abi;
  bytecode: Hex;
  args: readonly unknown[];
}): Promise<Executed> {
  return withTxLock(() =>
    gateTransaction<Executed>(
      spec.gateId ?? "deploy",
      () => ({
        from: spec.account.address,
        to: null,
        value: 0n,
        data: encodeDeployData({ abi: spec.abi, bytecode: spec.bytecode, args: spec.args }),
      }),
      async checkpoint => {
        try {
          const outcome = await sendTransaction({
            account: spec.account,
            data: encodeDeployData({ abi: spec.abi, bytecode: spec.bytecode, args: spec.args }),
            checkpoint,
          });
          if (outcome.status !== "success" || !outcome.contractAddress) {
            logActivity({ action: spec.action, result: "Reverted", txHash: outcome.hash });
            return {
              ok: false,
              name: "Reverted",
              message: "The deployment was mined and reverted.",
              hash: outcome.hash,
            };
          }
          logActivity({ action: spec.action, result: "SUCCESS", txHash: outcome.hash });
          return { ok: true, hash: outcome.hash, logs: outcome.logs, contractAddress: outcome.contractAddress };
        } catch (error) {
          if (error instanceof GateError) throw error;
          const decoded = decodeFailure(error);
          logActivity({ action: spec.action, result: decoded.name });
          return { ok: false, name: decoded.name, message: decoded.message };
        }
      },
      fromReceipt,
    ),
  );
}
