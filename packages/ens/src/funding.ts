import {
  isAddress,
  isAddressEqual,
  keccak256,
  parseTransaction,
  toHex,
  type Address,
  type Hex,
  type TransactionSerialized,
} from "viem";
import { verifyDeployment, type Reader, type Writer } from "./chain.js";
import { minedBlock, relaySaved, requireCanonical, verifyCall } from "./registration.js";

export type { TransactionSerialized as FundingTransaction } from "viem";

export const fundingTarget = 5_000_000_000_000_000n;
export const fundingRoles = ["alpha", "beta", "gamma"] as const;
type Role = (typeof fundingRoles)[number];
export type FundingInput = {
  runId: string;
  repaymentHash: Hex;
  repaymentBlock: string;
  repaymentBlockHash: Hex;
  market: Address;
  parent: string;
  parentHash: Hex;
  lenders: Record<Role, Address>;
};
type Block = { number: string; hash: Hex };
type Payment = {
  address: Address;
  block: Block;
  balance: string;
  value: string;
  attempt: {
    hash: Hex;
    nonce: number;
    signed: TransactionSerialized | null;
    receipt: (Block & { status: "success" | "reverted" }) | null;
  } | null;
};
export type FundingState = { binding: Hex; payments: Partial<Record<Role, Payment>> };
export type FundingRow = {
  role: Role;
  address: Address;
  value: string;
  balance: string;
  sampled: Block;
  hash: Hex | null;
  receipt: Block | null;
  status: "skipped" | "planned" | "unconfirmed" | "success" | "reverted";
  link: string | null;
};
export async function fundLenderBalances(
  client: Reader,
  wallet: Writer,
  input: FundingInput,
  journal: { read(): FundingState | undefined; save(state: FundingState): void },
  verifyOnly = false,
  report?: (rows: FundingRow[]) => void,
): Promise<FundingRow[]> {
  await verifyDeployment(client);
  const payer = wallet.account.address,
    recipients = fundingRoles.map((role) => input.lenders[role]);
  if (
    new Set(recipients.map((a) => a.toLowerCase())).size !== 3 ||
    recipients.some((a) => !isAddress(a) || BigInt(a) === 0n || isAddressEqual(a, payer))
  )
    throw Error("Three distinct lender addresses are required for native funding.");
  const binding = keccak256(
    toHex(
      JSON.stringify([
        11155111,
        payer.toLowerCase(),
        input.runId,
        input.repaymentHash,
        input.repaymentBlock,
        input.repaymentBlockHash,
        input.market.toLowerCase(),
        input.parent,
        input.parentHash,
        String(fundingTarget),
        ...recipients.map((a) => a.toLowerCase()),
      ]),
    ),
  );
  const existing = journal.read();
  if ((existing && existing.binding !== binding) || (verifyOnly && !existing))
    throw Error("No matching completed lender funding intent.");
  const state: FundingState = existing ? structuredClone(existing) : { binding, payments: {} };
  const verified = new Set<Role>();
  const rows = (): FundingRow[] =>
    fundingRoles.flatMap((role) => {
      const p = state.payments[role];
      if (!p) return [];
      const a = p.attempt;
      return [
        {
          role,
          address: p.address,
          value: p.value,
          balance: p.balance,
          sampled: p.block,
          hash: a?.hash ?? null,
          receipt: a?.receipt ?? null,
          status: verified.has(role) ? (a?.receipt?.status ?? "skipped") : a ? "unconfirmed" : "planned",
          link: a ? "https://sepolia.etherscan.io/tx/" + a.hash : null,
        },
      ];
    });
  const save = () => {
    journal.save(structuredClone(state));
    report?.(rows());
  };
  const deficit = (balance: bigint) => (balance >= fundingTarget ? 0n : fundingTarget - balance);
  try {
    for (const role of fundingRoles) {
      const address = input.lenders[role];
      let payment = state.payments[role];
      if (!payment) {
        if (verifyOnly) throw Error("The recorded lender funding is incomplete.");
        const head = minedBlock(await client.getBlock()),
          balance = await client.getBalance({ address, blockNumber: head.number });
        await requireCanonical(client, head);
        payment = {
          address,
          block: { number: String(head.number), hash: head.hash },
          balance: String(balance),
          value: String(deficit(balance)),
          attempt: null,
        };
        state.payments[role] = payment;
        save();
      }
      const block = { number: BigInt(payment.block.number), hash: payment.block.hash };
      const balance = await client.getBalance({ address, blockNumber: block.number }),
        value = deficit(balance);
      if (
        !isAddressEqual(payment.address, address) ||
        String(balance) !== payment.balance ||
        String(value) !== payment.value
      )
        throw Error("The original balance or native funding intent changed.");
      await requireCanonical(client, block);
      if (!value) {
        if (payment.attempt) throw Error("An already funded lender has an unexpected transfer.");
        verified.add(role);
        continue;
      }
      const call = { to: address, data: "0x" as const, value };
      const sameDeficit = async () => {
        const head = minedBlock(await client.getBlock());
        const current = await client.getBalance({ address, blockNumber: head.number });
        await requireCanonical(client, head);
        if (head.number < block.number || deficit(current) !== value)
          throw Error("The lender's native funding deficit changed before relay.");
        return true;
      };
      let a = payment.attempt;
      if (verifyOnly && (!a?.receipt || a.signed !== null)) throw Error("The recorded lender funding is incomplete.");
      if (!a) {
        await sameDeficit();
        const request = await wallet.prepareTransactionRequest(call);
        const signed = await wallet.signTransaction(request);
        a = { hash: keccak256(signed), nonce: request.nonce, signed, receipt: null };
        payment.attempt = a;
        save();
      }
      let status = a.receipt?.status;
      if (a.signed) {
        if (a.receipt || parseTransaction(a.signed).nonce !== a.nonce)
          throw Error("The recorded lender funding nonce or receipt conflicts.");
        const receipt = await relaySaved(client, wallet, a.hash, a.signed, call, sameDeficit);
        if (!receipt) throw Error("The original funding transfer is unresolved.");
        status = receipt.status;
      }
      if (!status || (!a.signed && !a.receipt)) throw Error("The recorded funding transfer lacks a receipt.");
      const receipt = await verifyCall(
        client,
        payer,
        a.hash,
        call,
        async (number) => {
          if (
            number < block.number ||
            (status === "success" && (await client.getBalance({ address, blockNumber: number })) < fundingTarget)
          )
            throw Error("The payment receipt block does not prove the required lender balance.");
        },
        { nonce: a.nonce, status, block: a.receipt ?? undefined },
      );
      if (a.signed) {
        a.signed = null;
        a.receipt = { number: String(receipt.blockNumber), hash: receipt.blockHash, status };
        save();
      }
      verified.add(role);
      if (status !== "success") throw Error("The original lender funding reverted.");
    }
    return rows();
  } finally {
    report?.(rows());
  }
}
