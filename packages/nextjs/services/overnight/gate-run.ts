import { readPrivateFile, writePrivateFile } from "../../../ens/src/private-file";
import type { ActionRequest, ActionResult } from "../../types/repo";
import { billAbi, repoAbi } from "../repo/abi";
import { runAction } from "../repo/actions";
import { getOperator, getPublicClient } from "../repo/clients";
import { parseOperatorKey } from "../repo/config";
import { HASHSCAN_URL, PARTITION, SETUP_MIN_BALANCE_HBAR } from "../repo/constants";
import { type Desk, completeSetup, getDesk } from "../repo/desk";
import { entityId, transactionFee } from "../repo/mirror";
import { sendTransaction, withReadRetry } from "../repo/rpc";
import { runSetup } from "../repo/setup";
import {
  GATE_FILE,
  type Gate,
  GateError,
  type GateNetwork,
  acquireGateLease,
  admitGate,
  checkFreeBillMeasurements,
  createGate,
} from "./gate";
import { requireTestnetGo } from "./ledger";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { type Address, type Hex, formatEther, isAddress, isAddressEqual, keccak256, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod/v4";

const EMPTY_CALL_HASH = keccak256("0x");
const address = z.custom<Address>(v => typeof v === "string" && isAddress(v) && BigInt(v) !== 0n);
const key = z.custom<Hex>(v => typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v));
const entity = z.object({ address, contractId: z.string().regex(/^\d+\.\d+\.\d+$/) });
const pointer = z.string().regex(/^\d+$/).transform(BigInt).nullable();
const deskSchema = z.object({
  operator: address,
  bill: entity,
  stablecoin: entity,
  token: entity,
  reserve: entity.nullable(),
  feed: entity,
  repo: entity,
  borrower: z.object({ address, accountId: z.string().min(1), key }),
  wallets: z.array(address),
  activeBorrower: address,
  holdId: pointer,
  loanId: pointer,
});
const serialize = (desk: Desk) => JSON.stringify(desk, (_k, v) => (typeof v === "bigint" ? String(v) : v));
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
function deserialize(body: string, owner: Address): Desk {
  try {
    const desk = deskSchema.parse(JSON.parse(body));
    if (
      isAddressEqual(desk.operator, owner) &&
      isAddressEqual(privateKeyToAccount(desk.borrower.key).address, desk.borrower.address) &&
      isAddressEqual(desk.activeBorrower, desk.borrower.address)
    )
      return desk;
  } catch {
    /* The message below does not expose the private desk. */
  }
  throw new GateError("The saved gate desk does not match the operator and borrower.");
}
export function restoreGateDesk(
  gate: Gate,
  deskFile: string,
  owner: Address,
): { desk: Desk | null; imported: boolean } {
  const { values, transactions } = gate.db.read();
  const published = existsSync(deskFile) ? deserialize(readPrivateFile(deskFile), owner) : null;
  if (!values.desk) {
    if (published && (values["setup/borrower-key"] !== undefined || transactions.length > 0))
      throw new GateError("A published desk conflicts with the gate setup already in progress.");
    return { desk: published, imported: published !== null };
  }
  const desk = deserialize(values.desk, owner),
    snapshot = serialize(desk);
  const previous = published && serialize(published);
  if (previous !== snapshot) {
    if (previous && digest(previous) !== values["previous-desk"])
      throw new GateError("The published desk diverged from its gate journal. Reconcile its history before resuming.");
    writePrivateFile(deskFile, snapshot);
  }
  return { desk, imported: false };
}
const actions = [
  ["restart-bill", { type: "restart-bill" }, "setMaturityTimestamp"],
  ["normal-rate", { type: "shock", bps: "500" }, "setDiscountRate"],
  ["first-pledge", { type: "pledge", amount: "10" }, "createHoldByPartition"],
  ["first-loan", { type: "open", amount: "5000" }, "openLoan"],
  ["repay", { type: "repay" }, "repay"],
  ["second-pledge", { type: "pledge", amount: "10" }, "createHoldByPartition"],
  ["second-loan", { type: "open", amount: "9600" }, "openLoan"],
  ["healthy-liquidation", { type: "liquidate" }, "liquidate"],
  ["rate-shock", { type: "shock", bps: "3000" }, "setDiscountRate"],
  ["liquidation", { type: "liquidate" }, "liquidate"],
] as const satisfies readonly (readonly [string, ActionRequest, string])[];

export interface GateActions {
  act(request: ActionRequest): Promise<ActionResult>;
  balances(desk: Desk, block: bigint): Promise<{ balance: bigint; held: bigint }>;
  verifyLoan(desk: Desk, state: number, block: bigint): Promise<void>;
  save(desk: Desk): void;
}
export async function driveGate(gate: Gate, desk: Desk, ops: GateActions): Promise<void> {
  await gate.reconcile();
  checkFreeBillMeasurements(gate.db.read());
  for (const [phase, request, method] of actions) {
    if (gate.db.read().actions[phase]) continue;
    const hold = request.type === "pledge";
    const observe = async (label: string, block: bigint) => {
      const { balance, held } = await ops.balances(desk, block);
      gate.db.update(s => {
        s.holds[phase + "/" + label] = { block: String(block), balance: String(balance), held: String(held) };
      });
    };
    if (hold && !gate.db.read().holds[phase + "/before"]) await observe("before", (await gate.network.head()).number);
    const result = await gate.phase(phase, () => ops.act(request));
    const expected = phase === "healthy-liquidation" ? "NotLiquidatable" : "SUCCESS";
    if (result.result !== expected || result.ok !== (expected === "SUCCESS")) {
      const reason = /^[A-Za-z][A-Za-z0-9]*(\(0x[0-9a-f]{8}\))?$/.test(result.result) ? result.result : "refused";
      throw new GateError("Gate " + phase + " expected " + expected + " and received " + reason + ".");
    }
    const receipt = gate.db
      .read()
      .transactions.filter(t => t.id === phase + "/" + method)
      .at(-1);
    if (expected === "SUCCESS") {
      if (
        !receipt ||
        !result.txHash ||
        receipt.status !== "success" ||
        result.txHash.toLowerCase() !== receipt.hash.toLowerCase() ||
        receipt.block === null
      )
        throw new GateError("The gate phase has no matching confirmed receipt: " + phase + ".");
      const block = BigInt(receipt.block);
      if (hold) {
        await observe("after", block);
        const snapshot = gate.db.read();
        checkFreeBillMeasurements(snapshot);
        const before = snapshot.holds[phase + "/before"],
          after = snapshot.holds[phase + "/after"];
        if (BigInt(after.held) - BigInt(before.held) !== BigInt(request.amount))
          throw new GateError("The measured ATS balances do not match the signed pledge.");
      }
      if (request.type === "open" || request.type === "repay" || request.type === "liquidate")
        await ops.verifyLoan(desk, request.type === "open" ? 1 : request.type === "repay" ? 2 : 3, block);
    } else if (receipt || result.txHash) throw new GateError("The healthy-loan check unexpectedly sent a transaction.");
    gate.db.update(s => {
      s.actions[phase] = { result: expected, hash: receipt?.hash ?? null };
      s.values["previous-desk"] = digest(s.values.desk ?? serialize(desk));
      s.values.desk = serialize(desk);
    });
    ops.save(desk);
  }
}

const client = getPublicClient();
const liveNetwork: GateNetwork = {
  guard: () => requireTestnetGo(),
  head: async () => withReadRetry(() => client.getBlock({ blockTag: "latest" })),
  balance: (account, blockNumber) => withReadRetry(() => client.getBalance({ address: account, blockNumber })),
  async proof(hash) {
    const [tx, receipt] = await withReadRetry(() =>
      Promise.all([client.getTransaction({ hash }), client.getTransactionReceipt({ hash })]),
    );
    const canonical = await withReadRetry(() => client.getBlock({ blockNumber: receipt.blockNumber }));
    if (
      tx.hash.toLowerCase() !== hash.toLowerCase() ||
      receipt.transactionHash.toLowerCase() !== hash.toLowerCase() ||
      tx.blockHash !== receipt.blockHash ||
      canonical.hash !== receipt.blockHash ||
      tx.chainId !== 296
    )
      throw new GateError("The gate receipt is not on the expected canonical chain.");
    return {
      hash: receipt.transactionHash,
      from: tx.from,
      to: tx.to,
      data: tx.input,
      value: tx.value,
      nonce: tx.nonce,
      status: receipt.status,
      block: receipt.blockNumber,
      logs: receipt.logs,
      contractAddress: receipt.contractAddress,
      fee: await transactionFee(hash),
    };
  },
  async fund(to, value, checkpoint) {
    const found = getOperator();
    if (!found.ok) throw new GateError("The gate operator is unavailable for borrower funding.");
    return sendTransaction({ account: found.operator.account, to, value, data: "0x", checkpoint });
  },
};
async function operatorAddress(): Promise<Address> {
  const parsed = parseOperatorKey(process.env.HEDERA_OPERATOR_KEY ?? "");
  if (!parsed.ok) throw new GateError("Configure the gate operator's ECDSA key privately.");
  const signer = privateKeyToAccount(parsed.key);
  const id = await entityId("accounts", signer.address);
  if (!id || !/^\d+\.\d+\.\d+$/.test(id))
    throw new GateError("The funded operator has no confirmed Hedera mirror account ID.");
  if (process.env.HEDERA_OPERATOR_ID?.trim() !== id)
    throw new GateError(
      "The operator's confirmed public account ID is " + id + ". Set HEDERA_OPERATOR_ID in the private configuration.",
    );
  return signer.address;
}
const liveActions: Omit<GateActions, "save"> = {
  act: runAction,
  async balances(desk, blockNumber) {
    const [balance, held] = await withReadRetry(() =>
      Promise.all([
        client.readContract({
          address: desk.bill.address,
          abi: billAbi,
          functionName: "balanceOf",
          args: [desk.borrower.address],
          blockNumber,
        }),
        client.readContract({
          address: desk.bill.address,
          abi: billAbi,
          functionName: "getHeldAmountForByPartition",
          args: [PARTITION, desk.borrower.address],
          blockNumber,
        }),
      ]),
    );
    return { balance, held };
  },
  async verifyLoan(desk, state, blockNumber) {
    if (desk.loanId === null || desk.holdId === null) throw new GateError("The gate lost its live loan or hold ID.");
    const loan = await withReadRetry(() =>
      client.readContract({
        address: desk.repo.address,
        abi: repoAbi,
        functionName: "getLoan",
        args: [desk.loanId!],
        blockNumber,
      }),
    );
    if (
      loan.state !== state ||
      loan.holdId !== desk.holdId ||
      !isAddressEqual(loan.borrower, desk.borrower.address) ||
      !isAddressEqual(loan.lender, desk.operator)
    )
      throw new GateError("The gate loan's on-chain postcondition failed.");
  },
};
function printReport(gate: Gate, print: (line: string) => void) {
  const r = gate.evidence();
  for (const t of r.transactions) {
    const observed = t.after === null ? "unavailable" : formatEther(BigInt(t.before) - BigInt(t.after)) + " HBAR";
    const fee = t.fee === null ? "unavailable" : formatEther(BigInt(t.fee)) + " HBAR";
    print(
      t.id +
        " " +
        t.status +
        " " +
        HASHSCAN_URL +
        "/transaction/" +
        t.hash +
        " | network charged fee " +
        fee +
        " | submitted native value " +
        formatEther(BigInt(t.value)) +
        " HBAR | observed signer balance decrease " +
        observed +
        (BigInt(t.value) > 0n && t.dataHash !== EMPTY_CALL_HASH ? " | internal refunds unverified" : ""),
    );
  }
  for (const [id, s] of Object.entries(r.holds))
    print(id + " block " + s.block + " balanceOf " + s.balance + " held " + s.held);
  if (r.actions["healthy-liquidation"]) print("healthy-liquidation: NotLiquidatable (simulation, no transaction)");
}
export async function runGate(
  options: {
    guard?: () => Promise<void>;
    operator?: () => Promise<Address>;
    file?: string;
    deskFile?: string;
    print?: (line: string) => void;
  } = {},
): Promise<void> {
  await (options.guard ?? requireTestnetGo)();
  const owner = await (options.operator ?? operatorAddress)(),
    file = options.file ?? GATE_FILE,
    deskFile = options.deskFile ?? ".desk.json",
    print = options.print ?? console.log;
  const release = await acquireGateLease(file, "recover");
  let gate: Gate | undefined;
  try {
    gate = createGate(file, owner, liveNetwork);
    await gate.reconcile();
    const restored = restoreGateDesk(gate, deskFile, owner);
    let desk = restored.desk;
    if (desk && restored.imported) {
      const head = await liveNetwork.head();
      const [next, observed] = await Promise.all([
        client.readContract({
          address: desk.repo.address,
          abi: repoAbi,
          functionName: "nextLoanId",
          blockNumber: head.number,
        }),
        liveActions.balances(desk, head.number),
      ]);
      if (desk.holdId !== null || desk.loanId !== null || next !== 1n || observed.held !== 0n)
        throw new GateError(
          "This legacy desk has previous loan or hold activity without a matching gate record. Reconcile its history before resuming.",
        );
    }
    await admitGate(gate, desk ? 1n : parseEther(String(SETUP_MIN_BALANCE_HBAR)));
    if (!desk) {
      await gate.phase("setup", runSetup);
      desk = getDesk();
      if (!desk) throw new GateError("Gate setup did not produce a desk.");
    }
    const canonical = deserialize(serialize(desk), owner);
    const canonicalText = serialize(canonical);
    if (!gate.db.read().values.desk) {
      gate.db.update(s => {
        s.values.desk = canonicalText;
        s.values["setup/borrower-address"] = canonical.borrower.address;
      });
      if (!restored.imported) writePrivateFile(deskFile, canonicalText);
    }
    completeSetup(canonical);
    await driveGate(gate, canonical, { ...liveActions, save: d => writePrivateFile(deskFile, serialize(d)) });
    if (gate.db.read().finished === null)
      gate.db.update(s => {
        s.finished = Date.now();
      });
    await gate.reconcile(true);
    printReport(gate, print);
    const report = gate.evidence();
    const missing = report.transactions.filter(t => t.fee === null).length;
    if (missing)
      print(
        "On-chain steps complete. Network charged fees are unavailable for " +
          missing +
          " transactions. Resume the gate to refresh its fee evidence.",
      );
    print("gate passed in " + Math.round((report.finished! - report.started!) / 1000) + " s");
  } catch (error) {
    if (gate) {
      printReport(gate, print);
      const { started, finished } = gate.evidence();
      if (started !== null && finished === null && Date.now() - started >= 2 * 60 * 60 * 1000)
        print("Two hours have elapsed since the first funded attempt. The Task 7 plain-token escrow fallback is due.");
    }
    throw error;
  } finally {
    await release();
  }
}
