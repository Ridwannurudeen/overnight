import { billAbi } from "../repo/abi";
import { billPriceFeedArtifact, overnightRepoArtifact } from "../repo/artifacts";
import { type Operator, getOperator, getPublicClient } from "../repo/clients";
import { GAS_CREATE_HOLD, PARTITION } from "../repo/constants";
import { entityId } from "../repo/mirror";
import { type FeeQuote, type SendOutcome, sendTransaction, withReadRetry, withTxLock } from "../repo/rpc";
import { deployContract, execute } from "../repo/tx";
import { overnightRepoAbi } from "./abi";
import type { LenderDecision } from "./lender";
import { readLedger } from "./observation";
import { DEMO, type Role } from "./params";
import { type Account, type MarketDesk, type Store, loadMarketDesk, loadStore, saveStore, updateStore } from "./store";
import { type Abi, type Address, type Hex, isAddressEqual, keccak256, toFunctionSelector } from "viem";
import { type PrivateKeyAccount, privateKeyToAccount } from "viem/accounts";

export type Receipt = SendOutcome;
export type Hold = { amount: bigint; expirationTimestamp: bigint; escrow: Address; to: Address; data: Hex };
export type Wallet = Role | "operator";
export type Command =
  | {
      kind: "call";
      signer: Wallet;
      to: Address;
      abi: Abi;
      functionName: string;
      args: readonly unknown[];
      gas?: bigint;
    }
  | { kind: "fund"; signer: "operator"; to: Address; value: bigint }
  | { kind: "deploy"; contract: "feed" | "market"; signer: "operator"; args: readonly unknown[] };
export function deploymentArtifact(contract: "feed" | "market") {
  const artifact = contract === "feed" ? billPriceFeedArtifact() : overnightRepoArtifact();
  const pin =
    contract === "feed"
      ? "0x2c63a0c403c036c848fd4cb1bef12f0a02fb812e62e997b8e0731d88aa7f050c"
      : "0x0f485eba68392677d476277ca63a0314452468c14427976abafb53fc9f0a3ca6";
  if (keccak256(artifact.bytecode) !== pin) throw Error("Compiled deployment bytecode differs from its approved pin.");
  return artifact;
}
export type DeploymentProof = {
  from: Address;
  dataHash: Hex;
  address: Address;
  block: bigint;
  blockHash: Hex;
  code: Hex;
};
export interface Ledger {
  guard(): Promise<void>;
  block(): Promise<{ number: bigint; timestamp: bigint }>;
  read(
    to: Address,
    abi: Abi,
    name: string,
    args?: readonly unknown[],
    blockNumber?: bigint,
    account?: Address,
  ): Promise<unknown>;
  predictHold(borrower: Address, bill: Address, hold: Hold): Promise<bigint>;
  send(command: Command, checkpoint: (hash: Hex) => void, fees?: FeeQuote): Promise<Receipt>;
  receipt(hash: Hex): Promise<Receipt>;
  deployment(hash: Hex): Promise<DeploymentProof>;
  entity(kind: "accounts" | "contracts", address: Address): Promise<string | null>;
}
export type Context = {
  operator: Operator;
  desk: MarketDesk;
  store: Store;
  ledger?: Ledger;
  persist?: (store: Store) => void;
  beforeSend?: (id: string, command: Command) => Promise<FeeQuote | void>;
  beforeSign?: (address: Address, required: bigint) => Promise<void>;
};
export function loadContext(file?: string, deskFile?: string, mode: "shared" | "handoff" = "shared"): Context {
  const result = getOperator();
  if (!result.ok) throw new Error(result.error);
  const desk = loadMarketDesk(deskFile);
  if (!isAddressEqual(desk.operator, result.operator.account.address))
    throw new Error("The configured operator does not own the gate desk.");
  return { operator: result.operator, desk, store: loadStore(file, mode) };
}
export function roleAccount(ctx: Context, role: Role): Account {
  const account = ctx.store.accounts.find(a => a.role === role);
  if (!account) throw new Error("Missing demo account: " + role);
  return account;
}
export function put(ctx: Context, change: () => void): void {
  updateStore(ctx.store, change, ctx.ledger ? (ctx.persist ?? saveStore) : saveStore);
}
export function checkpointSigner(
  account: PrivateKeyAccount,
  checkpoint: (hash: Hex) => void,
  beforeSign?: Context["beforeSign"],
): PrivateKeyAccount {
  return {
    ...account,
    async signTransaction(tx, options) {
      if (beforeSign) {
        if (typeof tx.gas !== "bigint" || typeof tx.gasPrice !== "bigint")
          throw Error("Cannot verify the prepared legacy transaction gas budget.");
        await beforeSign(account.address, tx.gas * tx.gasPrice + (tx.value ?? 0n));
      }
      const bytes = await account.signTransaction(tx, options);
      checkpoint(keccak256(bytes));
      return bytes;
    },
  };
}
export async function requireTestnetGo(
  chainId: () => Promise<number> = () => getPublicClient().getChainId(),
  go = process.env.OVERNIGHT_TESTNET_GO,
): Promise<void> {
  if (go !== "yes") throw new Error("Testnet signing requires OVERNIGHT_TESTNET_GO=yes.");
  if ((await chainId()) !== DEMO.chainId) throw new Error("Testnet signing requires Hedera chain 296.");
}
const marketErrors = new Map(
  overnightRepoAbi
    .filter(e => e.type === "error")
    .map(e => [toFunctionSelector(e.name + "(" + e.inputs.map(p => p.type).join(",") + ")"), e.name]),
);
function failureName(name: string): string {
  const match = /^UnknownError\((0x[0-9a-fA-F]{8})\)$/.exec(name);
  return (match && marketErrors.get(match[1] as Hex)) || name;
}
export class MarketExecutionError extends Error {
  lenderDecision?: LenderDecision;
  recoveryOf?: string;
  transactionIds: string[] = [];
  failedTransactionIds: string[] = [];
  failedTransactionId?: Hex;
  pendingTransactionId?: Hex;
}
export function getLedger(ctx: Context): Ledger {
  if (ctx.ledger) return ctx.ledger;
  const client = getPublicClient();
  return {
    guard: () => requireTestnetGo(),
    ...readLedger(),
    predictHold: async (borrower, bill, hold) => {
      const { result } = await withReadRetry(() =>
        client.simulateContract({
          account: borrower,
          address: bill,
          abi: billAbi,
          functionName: "createHoldByPartition",
          args: [PARTITION, hold],
          gas: GAS_CREATE_HOLD,
        }),
      );
      if (!result[0]) throw new Error("The bill refused the proposed hold.");
      return result[1];
    },
    entity: entityId,
    deployment: async hash => {
      const [tx, r] = await withReadRetry(() =>
        Promise.all([client.getTransaction({ hash }), client.getTransactionReceipt({ hash })]),
      );
      if (
        tx.hash !== hash ||
        r.transactionHash !== hash ||
        tx.to !== null ||
        tx.value !== 0n ||
        tx.chainId !== DEMO.chainId ||
        r.status !== "success" ||
        !r.contractAddress ||
        r.blockHash !== tx.blockHash ||
        r.blockNumber !== tx.blockNumber
      )
        throw Error("The expected Hedera deployment receipt does not match its transaction.");
      const code = await withReadRetry(() =>
        client.getCode({ address: r.contractAddress!, blockNumber: r.blockNumber }),
      );
      const block = await withReadRetry(() => client.getBlock({ blockNumber: r.blockNumber }));
      if (!code || code === "0x" || block.hash !== r.blockHash)
        throw Error("Deployment code or its canonical receipt block is unavailable.");
      return {
        from: tx.from,
        dataHash: keccak256(tx.input),
        address: r.contractAddress,
        block: r.blockNumber,
        blockHash: r.blockHash,
        code,
      };
    },
    receipt: async hash => {
      const r = await withReadRetry(() => client.getTransactionReceipt({ hash }));
      return { hash: r.transactionHash, status: r.status, logs: r.logs, contractAddress: r.contractAddress };
    },
    send: async (command, checkpoint, fees) => {
      await requireTestnetGo();
      if (!isAddressEqual(ctx.operator.account.address, ctx.desk.operator))
        throw new Error("Operator and desk disagree.");
      const stored = command.signer === "operator" ? null : roleAccount(ctx, command.signer);
      const signer = stored ? privateKeyToAccount(stored.key) : ctx.operator.account;
      if (stored && !isAddressEqual(stored.address, signer.address))
        throw new Error("The stored signer does not match its address.");
      const account = checkpointSigner(signer, checkpoint, ctx.beforeSign);
      if (command.kind === "fund")
        return withTxLock(() => sendTransaction({ account, to: command.to, data: "0x", value: command.value, fees }));
      const result =
        command.kind === "deploy"
          ? await deployContract({
              account,
              action: command.contract === "feed" ? "Deploy Overnight BillPriceFeed" : "Deploy OvernightRepo",
              ...deploymentArtifact(command.contract),
              args: command.args,
            })
          : await execute({
              account,
              action: command.functionName,
              to: command.to,
              abi: command.abi,
              functionName: command.functionName,
              args: command.args,
              gas: command.gas,
              fees,
              log: false,
            });
      if (!result.ok) {
        const error = new MarketExecutionError(failureName(result.name));
        error.failedTransactionId = result.hash;
        throw error;
      }
      return { hash: result.hash, status: "success", logs: result.logs, contractAddress: result.contractAddress };
    },
  };
}

export function call(
  signer: Wallet,
  to: Address,
  abi: Abi,
  functionName: string,
  args: readonly unknown[] = [],
  gas?: bigint,
): Command {
  return { kind: "call", signer, to, abi, functionName, args, gas };
}
export { view } from "./observation";
export function hashes(ctx: Context, prefix: string, state: "success" | "reverted" = "success"): Hex[] {
  return Object.entries(ctx.store.transactions)
    .filter(([id]) => id.startsWith(prefix + "/"))
    .flatMap(([, attempts]) => attempts.filter(a => a.state === state).map(a => a.hash));
}
function noteReceipt(ctx: Context, id: string, receipt: Receipt): Receipt {
  const attempt = ctx.store.transactions[id]?.at(-1);
  if (!attempt || attempt.hash.toLowerCase() !== receipt.hash.toLowerCase()) {
    const error = new MarketExecutionError("Receipt does not match the checkpointed transaction.");
    error.pendingTransactionId = attempt?.hash;
    throw error;
  }
  if (attempt.state !== "signed" && attempt.state !== receipt.status) {
    const error = new MarketExecutionError("Receipt status contradicts the confirmed transaction.");
    error.pendingTransactionId = attempt.hash;
    throw error;
  }
  if (attempt.state === "signed")
    put(ctx, () => {
      attempt.state = receipt.status;
    });
  if (receipt.status === "reverted") {
    const error = new MarketExecutionError("Reverted");
    error.failedTransactionId = receipt.hash;
    throw error;
  }
  return receipt;
}
export async function recorded(ctx: Context, ledger: Ledger, id: string): Promise<Receipt | null> {
  const attempt = ctx.store.transactions[id]?.at(-1);
  if (!attempt || attempt.state === "reverted") return null;
  let receipt: Receipt;
  try {
    receipt = await ledger.receipt(attempt.hash);
  } catch {
    const error = new MarketExecutionError(
      "Transaction receipt is unavailable; the signed transaction will not be resent.",
    );
    error.pendingTransactionId = attempt.hash;
    throw error;
  }
  return noteReceipt(ctx, id, receipt);
}
export async function transact(ctx: Context, ledger: Ledger, id: string, command: Command): Promise<Receipt> {
  const known = await recorded(ctx, ledger, id);
  if (known) return known;
  // An unresolved send from another step can still consume a nonce or move funds.
  for (const [other, attempts] of Object.entries(ctx.store.transactions)) {
    if (other !== id && attempts.at(-1)?.state === "signed") await recorded(ctx, ledger, other);
  }
  const fees = await ctx.beforeSend?.(id, command);
  let receipt: Receipt;
  try {
    receipt = await ledger.send(
      command,
      hash =>
        put(ctx, () => {
          (ctx.store.transactions[id] ??= []).push({ hash, state: "signed" });
        }),
      fees ?? undefined,
    );
  } catch (error) {
    const attempt = ctx.store.transactions[id]?.at(-1);
    if (attempt?.state === "signed") {
      const recovered = await recorded(ctx, ledger, id);
      if (recovered) return recovered;
    }
    throw error;
  }
  return noteReceipt(ctx, id, receipt);
}
