import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import {
  BaseError,
  ExecutionRevertedError,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  isAddress,
  isAddressEqual,
  isHex,
  keccak256,
  parseAbiParameters,
  parseTransaction,
  recoverTransactionAddress,
  toHex,
  zeroHash,
  type Address,
  type Hex,
  type TransactionSerialized,
} from "viem";
import { labelhash } from "viem/ens";
import { sepolia } from "viem/chains";
import { factoryAbi, registrarAbi, registryAbi, resolverAbi, tokenAbi } from "./abis.js";
import { allRoles, dnsName, quoteParent, registrationDuration, type Reader, type Writer } from "./chain.js";
import { deployment } from "./deployment.js";
import { readPrivateFile, writePrivateFile } from "./private-file.js";

type Step = "subregistry" | "resolver" | "commit" | "approve" | "register" | "mint";
export type TransactionEvidence = {
  phase: Step | `${"alpha" | "beta" | "gamma"}-${"resolver" | "register"}`;
  hash: Hex;
  status: "unconfirmed" | "discarded" | "success" | "reverted";
};
export type ReportEvidence = (rows: TransactionEvidence[]) => void;
type Pending = { step: Step; signed: TransactionSerialized };
interface Checkpoint {
  chainId: number;
  name: string;
  owner: Address;
  secret: Hex;
  salts: { subregistry: Hex; resolver: Hex };
  subregistry: Address;
  resolver: Address;
  commitment: Hex;
  transactions: {
    step: Step;
    hash: Hex;
    amount?: string;
    confirmed?: boolean;
    discarded?: boolean;
    status?: "success" | "reverted";
  }[];
  completed?: Hex;
  pending?: Pending;
}

const randomWord = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const word = (value: unknown): value is Hex => typeof value === "string" && isHex(value) && value.length === 66;
const steps: Step[] = ["subregistry", "resolver", "commit", "approve", "register", "mint"];
type Call = { to: Address; data: Hex; value?: bigint };
function expectedValue(call: Call) {
  const value = call.value ?? 0n;
  if (value < 0n || (value > 0n && call.data !== "0x")) throw Error("A native funding transfer requires empty calldata.");
  return value;
}
type BlockIdentity = { number: bigint; hash: Hex };
export function minedBlock<T extends BlockIdentity>(block: T): T {
  if (typeof block.number !== "bigint" || block.number < 0n || !word(block.hash))
    throw Error("ENS proof requires a mined block number and hash.");
  return block;
}
export async function requireCanonical(client: Reader, block: BlockIdentity) {
  const canonical = await client.getBlock({ blockNumber: block.number });
  if (canonical.number !== block.number || canonical.hash !== block.hash) throw Error("The ENS proof block is no longer canonical.");
}

export async function verifyCall(
  client: Reader,
  owner: Address,
  hash: Hex,
  call: Call,
  check?: (block: bigint) => Promise<void>,
  expected: { nonce?: number; status?: "success" | "reverted"; block?: { number: string; hash: Hex } } = {},
) {
  const [receipt, tx] = await Promise.all([client.getTransactionReceipt({ hash }), client.getTransaction({ hash })]);
  if (
    receipt.status !== (expected.status ?? "success") ||
    (expected.nonce !== undefined && tx.nonce !== expected.nonce) ||
    (expected.block && (String(receipt.blockNumber) !== expected.block.number || receipt.blockHash !== expected.block.hash)) ||
    receipt.transactionHash !== hash ||
    tx.hash !== hash ||
    tx.chainId !== sepolia.id ||
    !isAddressEqual(tx.from, owner) ||
    !tx.to ||
    !isAddressEqual(tx.to, call.to) ||
    tx.value !== expectedValue(call) ||
    (tx.value > 0n && (!receipt.to || !isAddressEqual(receipt.to, call.to) || !isAddressEqual(receipt.from, owner))) ||
    tx.input.toLowerCase() !== call.data.toLowerCase() ||
    tx.blockNumber !== receipt.blockNumber ||
    tx.blockHash !== receipt.blockHash
  )
    throw Error("The confirmed transaction or receipt does not match the recorded ENS call.");
  const block = minedBlock({ number: receipt.blockNumber, hash: receipt.blockHash });
  if (check) await check(block.number);
  await requireCanonical(client, block);
  return receipt;
}

export async function relaySaved(
  client: Reader,
  wallet: Writer,
  hash: Hex,
  signed: TransactionSerialized,
  call: Call,
  beforeRelay?: () => Promise<boolean>,
) {
  const tx = parseTransaction(signed),
    owner = wallet.account.address;
  if (
    keccak256(signed) !== hash ||
    tx.chainId !== sepolia.id ||
    (tx.value ?? 0n) !== expectedValue(call) ||
    !tx.to ||
    !isAddressEqual(tx.to, call.to) ||
    (tx.data ?? "0x").toLowerCase() !== call.data.toLowerCase() ||
    tx.nonce === undefined ||
    !isAddressEqual(await recoverTransactionAddress({ serializedTransaction: signed }), owner)
  )
    throw Error("The signed transaction does not match its registered intent.");
  try {
    const known = await client.getTransaction({ hash });
    if (known.hash !== hash) throw Error("The RPC returned a different transaction.");
  } catch (error) {
    if (!(error instanceof TransactionNotFoundError)) throw error;
    if ((await client.getTransactionCount({ address: owner, blockTag: "pending" })) !== tx.nonce)
      throw Error("The saved ENS transaction nonce is unavailable. Reconcile the original hash.");
    if (beforeRelay && !(await beforeRelay())) return null;
    if ((await wallet.sendRawTransaction({ serializedTransaction: signed })) !== hash)
      throw Error("RPC returned a different ENS transaction hash.");
  }
  const receipt = await client.waitForTransactionReceipt({ hash, checkReplacement: false });
  if (receipt.transactionHash !== hash || (receipt.status !== "success" && receipt.status !== "reverted"))
    throw Error("ENS transaction receipt is incomplete or differs from its checkpoint.");
  return receipt;
}

function load(file: string): Checkpoint | undefined {
  if (!existsSync(file)) return;
  const raw = readPrivateFile(file);
  try {
    const state: Checkpoint = JSON.parse(raw);
    if (
      state &&
      state.chainId === sepolia.id &&
      typeof state.name === "string" &&
      isAddress(state.owner) &&
      isAddress(state.subregistry) &&
      isAddress(state.resolver) &&
      word(state.secret) &&
      word(state.commitment) &&
      word(state.salts.subregistry) &&
      word(state.salts.resolver) &&
      Array.isArray(state.transactions) &&
      (state.completed === undefined || word(state.completed)) &&
      state.transactions.every(
        (tx) =>
          steps.includes(tx.step) &&
          word(tx.hash) &&
          (tx.status === undefined || tx.status === "success" || tx.status === "reverted") &&
          (tx.discarded === undefined || (tx.discarded === true && tx.status === undefined)) &&
          (tx.step !== "mint" ||
            (typeof tx.amount === "string" && /^[1-9][0-9]*$/.test(tx.amount) && typeof tx.confirmed === "boolean")),
      ) &&
      (!state.pending || (steps.includes(state.pending.step) && isHex(state.pending.signed)))
    )
      return state;
  } catch {
    throw new Error("Invalid private registration checkpoint");
  }
  throw new Error("Invalid private registration checkpoint");
}

// A unique claim per invocation lets a restarted process discard a dead writer's
// claim without unlinking another writer's lock. Simultaneous contenders can retry.
export function claimWriter(directory: string, filename: string) {
  const prefix = filename + ".writer-";
  const own = prefix + process.pid + "-" + crypto.randomUUID();
  const path = join(directory, own);
  writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  try {
    for (const entry of readdirSync(directory)) {
      if (entry === own || !entry.startsWith(prefix)) continue;
      const pid = Number(entry.slice(prefix.length).split("-")[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid registration writer claim");
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        rmSync(join(directory, entry), { force: true });
        continue;
      }
      throw new Error("Another process is registering this parent");
    }
    return path;
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
}

export async function resumeRegistration(
  client: Reader,
  wallet: Writer,
  name: string,
  wait?: (seconds: number) => Promise<void>,
  options: { fundDeficit?: boolean; existingOnly?: boolean; directory?: string; report?: ReportEvidence } = {},
) {
  const manifest = findPackageJSON(import.meta.url);
  if (!manifest) throw new Error("Cannot locate the ENS registration checkpoint directory");
  const directory = options.directory ?? dirname(manifest);
  const label = name.split(".")[0];
  const filename = `.register-${encodeURIComponent(label)}.json`;
  const file = join(directory, filename);
  const claim = claimWriter(directory, filename);
  try {
    return await register(client, wallet, name, label, file, !!options.fundDeficit, !!options.existingOnly, wait, options.report);
  } catch (error) {
    if (error instanceof BaseError) throw new Error(`Registration RPC failed (${error.name}); rerun with the same owner and parent`);
    throw error;
  } finally {
    rmSync(claim, { force: true });
  }
}

async function register(
  client: Reader,
  wallet: Writer,
  name: string,
  label: string,
  file: string,
  fundDeficit: boolean,
  existingOnly: boolean,
  wait?: (seconds: number) => Promise<void>,
  report?: ReportEvidence,
) {
  const owner = wallet.account.address;
  const previous = load(file);
  if (existingOnly && (!previous || previous.pending))
    throw Error("Completed directory lacks an unambiguous finished parent registration checkpoint.");
  if (previous && (previous.name !== name || !isAddressEqual(previous.owner, owner)))
    throw new Error("Registration checkpoint belongs to a different owner or name");
  const salts = previous?.salts ?? { subregistry: randomWord(), resolver: randomWord() };
  const predict = (salt: Hex) =>
    client.readContract({
      address: deployment.factory,
      abi: factoryAbi,
      functionName: "predictProxyAddress",
      args: [owner, BigInt(salt)],
    });
  const [subregistry, resolver] = await Promise.all([predict(salts.subregistry), predict(salts.resolver)]);
  const secret = previous?.secret ?? randomWord();
  const commitment = keccak256(
    encodeAbiParameters(parseAbiParameters("string,address,bytes32,address,address,uint64,bytes32"), [
      label,
      owner,
      secret,
      subregistry,
      resolver,
      registrationDuration,
      zeroHash,
    ]),
  );
  if (
    previous &&
    (!isAddressEqual(previous.subregistry, subregistry) ||
      !isAddressEqual(previous.resolver, resolver) ||
      previous.commitment !== commitment)
  ) {
    throw new Error("Registration checkpoint does not match its predicted addresses and commitment");
  }
  const state: Checkpoint = previous ?? {
    chainId: sepolia.id,
    name,
    owner,
    secret,
    salts,
    subregistry,
    resolver,
    commitment,
    transactions: [],
  };
  const verified = new Map<Hex, "success" | "reverted">();
  const evidence = (): TransactionEvidence[] =>
    state.transactions.map((row) => ({
      phase: row.step,
      hash: row.hash,
      status: row.discarded ? "discarded" : (verified.get(row.hash) ?? "unconfirmed"),
    }));
  const persist = () => {
    writePrivateFile(file, JSON.stringify(state));
    report?.(evidence());
  };
  report?.(evidence());
  const roles = [{ account: owner, roleBitmap: allRoles }];
  const initRegistry = encodeFunctionData({ abi: registryAbi, functionName: "initialize", args: [roles] });
  const initResolver = encodeFunctionData({
    abi: resolverAbi,
    functionName: "initialize",
    args: [roles, [encodeFunctionData({ abi: resolverAbi, functionName: "setAddress", args: [dnsName(name), 60n, owner] })]],
  });
  const calls = {
    subregistry: {
      to: deployment.factory,
      data: encodeFunctionData({
        abi: factoryAbi,
        functionName: "deployProxy",
        args: [deployment.registryImplementation, BigInt(salts.subregistry), initRegistry],
      }),
    },
    resolver: {
      to: deployment.factory,
      data: encodeFunctionData({
        abi: factoryAbi,
        functionName: "deployProxy",
        args: [deployment.resolverImplementation, BigInt(salts.resolver), initResolver],
      }),
    },
    commit: { to: deployment.registrar, data: encodeFunctionData({ abi: registrarAbi, functionName: "commit", args: [commitment] }) },
    register: {
      to: deployment.registrar,
      data: encodeFunctionData({
        abi: registrarAbi,
        functionName: "register",
        args: [label, owner, secret, subregistry, resolver, registrationDuration, deployment.paymentToken, zeroHash],
      }),
    },
  };

  async function parentAt(blockNumber: bigint) {
    const [entry, sub, res, subCode, resCode] = await Promise.all([
      client.readContract({
        address: deployment.ethRegistry,
        abi: registryAbi,
        functionName: "getState",
        args: [BigInt(labelhash(label))],
        blockNumber,
      }),
      client.readContract({
        address: deployment.ethRegistry,
        abi: registryAbi,
        functionName: "getSubregistry",
        args: [label],
        blockNumber,
      }),
      client.readContract({
        address: deployment.ethRegistry,
        abi: registryAbi,
        functionName: "getResolver",
        args: [label],
        blockNumber,
      }),
      client.getCode({ address: subregistry, blockNumber }),
      client.getCode({ address: resolver, blockNumber }),
    ]);
    if (
      entry.status !== 2 ||
      !isAddressEqual(entry.latestOwner, owner) ||
      !isAddressEqual(sub, subregistry) ||
      !isAddressEqual(res, resolver) ||
      !subCode ||
      subCode === "0x" ||
      !resCode ||
      resCode === "0x"
    )
      throw Error("Parent reveal ownership, pointers or deployed code do not match the checkpoint.");
    return entry;
  }
  const mintCall = (amount: bigint) => ({
    to: deployment.paymentToken,
    data: encodeFunctionData({ abi: tokenAbi, functionName: "mint", args: [owner, amount] }),
  });
  async function settle(pending: Pending, resuming: boolean) {
    const { step, signed } = pending;
    const hash = keccak256(signed);
    const recorded = state.transactions.at(-1);
    const tx = parseTransaction(signed);
    if (recorded?.hash !== hash || recorded.step !== step || !tx.to || !tx.data) {
      throw new Error("Pending registration transaction does not match the checkpoint");
    }
    if (step === "approve") {
      const decoded = decodeFunctionData({ abi: tokenAbi, data: tx.data });
      if (
        !isAddressEqual(tx.to, deployment.paymentToken) ||
        decoded.functionName !== "approve" ||
        !isAddressEqual(decoded.args[0], deployment.registrar)
      ) {
        throw new Error("Pending approval does not authorize the ENS registrar");
      }
    } else if (step === "mint") {
      if (
        !fundDeficit ||
        !recorded.amount ||
        !isAddressEqual(tx.to, deployment.paymentToken) ||
        tx.data !== mintCall(BigInt(recorded.amount)).data
      )
        throw Error("Pending fee-token mint does not match its authorized deficit.");
    } else {
      if (!isAddressEqual(tx.to, calls[step].to)) throw new Error(`Pending ${step} has the wrong destination`);
      if (tx.data.toLowerCase() !== calls[step].data.toLowerCase()) throw new Error(`Pending ${step} has different calldata`);
    }
    const call = { to: tx.to, data: tx.data };
    const receipt = await relaySaved(
      client,
      wallet,
      hash,
      signed,
      call,
      resuming
        ? async () => {
            let needed = await client.readContract({
              address: deployment.registrar,
              abi: registrarAbi,
              functionName: "isAvailable",
              args: [label],
            });
            if (needed && (step === "mint" || step === "approve")) {
              const fresh = await quoteParent(client, name);
              if (step === "mint") {
                const balance = await client.readContract({
                  address: deployment.paymentToken,
                  abi: tokenAbi,
                  functionName: "balanceOf",
                  args: [owner],
                });
                needed = fresh.total > balance && fresh.total - balance === BigInt(recorded.amount!);
              } else {
                const allowance = await client.readContract({
                  address: deployment.paymentToken,
                  abi: erc20Abi,
                  functionName: "allowance",
                  args: [owner, deployment.registrar],
                });
                needed =
                  allowance < fresh.total &&
                  tx.data ===
                    encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [deployment.registrar, fresh.total] });
              }
            }
            if (needed) {
              try {
                await client.call({ account: owner, ...call });
              } catch (failure) {
                if (
                  !(failure instanceof BaseError) ||
                  !(failure.walk((cause) => cause instanceof ExecutionRevertedError) instanceof ExecutionRevertedError)
                )
                  throw failure;
                needed = false;
              }
            }
            if (needed) persist();
            return needed;
          }
        : undefined,
    );
    if (!receipt) {
      recorded.discarded = true;
      delete state.pending;
      persist();
      return;
    }
    await verifyCall(
      client,
      owner,
      hash,
      call,
      step === "register" && receipt.status === "success"
        ? async (b) => {
            await parentAt(b);
          }
        : undefined,
      { nonce: tx.nonce, status: receipt.status },
    );
    recorded.status = receipt.status;
    verified.set(hash, receipt.status);
    if (receipt.status === "success") {
      if (step === "register") state.completed = hash;
      if (step === "mint") recorded.confirmed = true;
    }
    delete state.pending;
    persist();
    if (receipt.status !== "success") throw new Error(`Registration ${step} reverted: ${hash}`);
  }
  async function sendStep(step: Step, call: Call, amount?: bigint) {
    await client.call({ account: owner, ...call });
    const request = await wallet.prepareTransactionRequest(call);
    const signed = await wallet.signTransaction(request);
    const hash = keccak256(signed);
    state.transactions.push({ step, hash, ...(amount !== undefined ? { amount: String(amount), confirmed: false } : {}) });
    state.pending = { step, signed };
    persist();
    await settle(state.pending, false);
    return hash;
  }
  const pendingHash = state.pending && keccak256(state.pending.signed);
  for (const row of state.transactions) {
    if (row.discarded || row.hash === pendingHash) continue;
    let receipt;
    try {
      receipt = await client.getTransactionReceipt({ hash: row.hash });
    } catch (error) {
      if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
      if (row.status || row.confirmed) throw Error("A previously recorded ENS receipt is unconfirmed. Reconcile its original hash.");
      continue;
    }
    if (
      (receipt.status !== "success" && receipt.status !== "reverted") ||
      (row.status && row.status !== receipt.status) ||
      (row.confirmed && receipt.status !== "success")
    )
      throw Error("A recorded ENS receipt has a conflicting status.");
    let call: Call;
    if (row.step === "mint") call = mintCall(BigInt(row.amount!));
    else if (row.step === "approve") {
      const tx = await client.getTransaction({ hash: row.hash });
      const decoded = decodeFunctionData({ abi: tokenAbi, data: tx.input });
      if (decoded.functionName !== "approve" || !isAddressEqual(decoded.args[0], deployment.registrar))
        throw Error("Recorded payment-token approval does not authorize the ENS registrar.");
      call = { to: deployment.paymentToken, data: tx.input };
    } else call = calls[row.step];
    await verifyCall(client, owner, row.hash, call, undefined, { status: receipt.status });
    verified.set(row.hash, receipt.status);
    report?.(evidence());
  }
  if (state.pending) await settle(state.pending, true);
  const entry = await client.readContract({
    address: deployment.ethRegistry,
    abi: registryAbi,
    functionName: "getState",
    args: [BigInt(labelhash(label))],
  });
  const result = async (hash: Hex) => {
    let original: Awaited<ReturnType<typeof parentAt>> | undefined;
    await verifyCall(client, owner, hash, calls.register, async (block) => {
      original = await parentAt(block);
    });
    const head = minedBlock(await client.getBlock());
    const current = await parentAt(head.number);
    if (
      !original ||
      original.tokenId !== current.tokenId ||
      original.resource !== current.resource ||
      current.expiry < original.expiry
    )
      throw Error("Parent registration generation or ownership snapshot changed.");
    await requireCanonical(client, head);
    const feeMints = state.transactions.flatMap((row) =>
      row.step === "mint" && row.confirmed && verified.get(row.hash) === "success" ? [{ hash: row.hash, amount: row.amount! }] : [],
    );
    verified.set(hash, "success");
    const transactions = evidence();
    report?.(transactions);
    return {
      name,
      subregistry,
      resolver,
      transactionHash: hash,
      feeMints,
      transactions,
      originalExpiry: String(original.expiry),
      resource: String(original.resource),
      tokenId: String(original.tokenId),
    };
  };
  const priorReveal = state.transactions.findLast((tx) => tx.step === "register");
  if (entry.status !== 2 && !state.completed && priorReveal && !priorReveal.discarded) {
    try {
      const historical = await client.getTransactionReceipt({ hash: priorReveal.hash });
      if (historical.transactionHash !== priorReveal.hash) throw Error("Prior reveal receipt hash changed.");
      if (historical.status === "success") {
        await verifyCall(client, owner, priorReveal.hash, calls.register, async (b) => {
          await parentAt(b);
        });
        throw Error("Previously confirmed parent registration is no longer current.");
      }
      await verifyCall(client, owner, priorReveal.hash, calls.register, undefined, { status: "reverted" });
    } catch (error) {
      if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
      throw Error("Prior reveal history is unconfirmed. Reconcile the legacy registration before minting or signing.");
    }
  }
  if (entry.status === 2 || state.completed || existingOnly) {
    const reveal = state.transactions.findLast((tx) => tx.step === "register");
    if (!reveal || (state.completed && state.completed !== reveal.hash))
      throw Error("Parent lacks a matching completed reveal receipt.");
    return result(reveal.hash);
  }
  if (
    entry.status !== 0 ||
    !(await client.readContract({ address: deployment.registrar, abi: registrarAbi, functionName: "isAvailable", args: [label] }))
  )
    throw Error("The requested parent is unavailable for registration.");
  const quote = await quoteParent(client, name);
  const checkBalance = async (total: bigint) => {
    const balance = await client.readContract({
      address: deployment.paymentToken,
      abi: tokenAbi,
      functionName: "balanceOf",
      args: [owner],
    });
    if (balance < total) {
      if (!fundDeficit)
        throw new Error(`Need ${total} raw units of Sepolia payment token ${deployment.paymentToken}; run quote and mint-test-token`);
      const amount = total - balance;
      await sendStep("mint", mintCall(amount), amount);
    }
  };
  if (!fundDeficit) await checkBalance(quote.total);
  if (!previous) persist();
  if (fundDeficit) await checkBalance(quote.total);
  for (const step of ["subregistry", "resolver"] as const) {
    if (!(await client.getCode({ address: state[step] }))) await sendStep(step, calls[step]);
  }
  for (;;) {
    const committedAt = await client.readContract({
      address: deployment.registrar,
      abi: registrarAbi,
      functionName: "commitmentAt",
      args: [commitment],
    });
    const now = (await client.getBlock()).timestamp;
    if (committedAt === 0n || now >= committedAt + quote.maxAge) {
      await sendStep("commit", calls.commit);
      continue;
    }
    const remaining = committedAt + quote.minAge - now;
    if (remaining <= 0n) break;
    if (wait) await wait(Number(remaining));
    else await new Promise((resolve) => setTimeout(resolve, Math.min(Number(remaining), 10) * 1000));
  }
  for (;;) {
    const fresh = await quoteParent(client, name);
    await checkBalance(fresh.total);
    const allowance = await client.readContract({
      address: deployment.paymentToken,
      abi: erc20Abi,
      functionName: "allowance",
      args: [owner, deployment.registrar],
    });
    if (allowance >= fresh.total) break;
    await sendStep("approve", {
      to: deployment.paymentToken,
      data: encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [deployment.registrar, fresh.total] }),
    });
  }
  const transactionHash = await sendStep("register", calls.register);
  return result(transactionHash);
}
