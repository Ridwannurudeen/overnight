import { billAbi } from "../repo/abi";
import { overnightRepoArtifact } from "../repo/artifacts";
import { type Operator, getOperator, getPublicClient } from "../repo/clients";
import { GAS_CREATE_HOLD, PARTITION } from "../repo/constants";
import { entityId } from "../repo/mirror";
import { type SendOutcome, read, sendTransaction, withReadRetry, withTxLock } from "../repo/rpc";
import { deployContract, execute } from "../repo/tx";
import { overnightRepoAbi } from "./abi";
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
  | { kind: "deploy"; signer: "operator"; args: readonly unknown[] };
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
  send(command: Command, checkpoint: (hash: Hex) => void): Promise<Receipt>;
  receipt(hash: Hex): Promise<Receipt>;
  entity(kind: "accounts" | "contracts", address: Address): Promise<string | null>;
}
export type Context = {
  operator: Operator;
  desk: MarketDesk;
  store: Store;
  ledger?: Ledger;
  persist?: (store: Store) => void;
};
export function loadContext(file?: string, deskFile?: string): Context {
  const result = getOperator();
  if (!result.ok) throw new Error(result.error);
  const desk = loadMarketDesk(deskFile);
  if (!isAddressEqual(desk.operator, result.operator.account.address))
    throw new Error("The configured operator does not own the gate desk.");
  return { operator: result.operator, desk, store: loadStore(file) };
}
export function roleAccount(ctx: Context, role: Role): Account {
  const account = ctx.store.accounts.find(a => a.role === role);
  if (!account) throw new Error("Missing demo account: " + role);
  return account;
}
export function put(ctx: Context, change: () => void): void {
  updateStore(ctx.store, change, ctx.ledger ? (ctx.persist ?? saveStore) : saveStore);
}
export function checkpointSigner(account: PrivateKeyAccount, checkpoint: (hash: Hex) => void): PrivateKeyAccount {
  return {
    ...account,
    async signTransaction(tx, options) {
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
    block: async () => {
      const block = await withReadRetry(() => client.getBlock({ blockTag: "latest" }));
      return { number: block.number, timestamp: block.timestamp };
    },
    read: (to, abi, name, args = [], blockNumber, account) =>
      blockNumber === undefined && account === undefined
        ? read(to, abi, name, args)
        : withReadRetry(() =>
            client.readContract({ address: to, abi, functionName: name, args, blockNumber, account }),
          ),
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
    receipt: async hash => {
      const r = await withReadRetry(() => client.getTransactionReceipt({ hash }));
      return { hash: r.transactionHash, status: r.status, logs: r.logs, contractAddress: r.contractAddress };
    },
    send: async (command, checkpoint) => {
      await requireTestnetGo();
      if (!isAddressEqual(ctx.operator.account.address, ctx.desk.operator))
        throw new Error("Operator and desk disagree.");
      const stored = command.signer === "operator" ? null : roleAccount(ctx, command.signer);
      const signer = stored ? privateKeyToAccount(stored.key) : ctx.operator.account;
      if (stored && !isAddressEqual(stored.address, signer.address))
        throw new Error("The stored signer does not match its address.");
      const account = checkpointSigner(signer, checkpoint);
      if (command.kind === "fund")
        return withTxLock(() => sendTransaction({ account, to: command.to, data: "0x", value: command.value }));
      const result =
        command.kind === "deploy"
          ? await deployContract({
              account,
              action: "Deploy OvernightRepo",
              ...overnightRepoArtifact(),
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
export async function view<T>(
  ledger: Ledger,
  to: Address,
  abi: Abi,
  name: string,
  args: readonly unknown[] = [],
  blockNumber?: bigint,
): Promise<T> {
  return (await ledger.read(to, abi, name, args, blockNumber)) as T;
}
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
  if (attempt.state !== receipt.status)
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
  let receipt: Receipt;
  try {
    receipt = await ledger.send(command, hash =>
      put(ctx, () => {
        (ctx.store.transactions[id] ??= []).push({ hash, state: "signed" });
      }),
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
