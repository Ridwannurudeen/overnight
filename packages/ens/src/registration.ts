import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import {
  BaseError, ExecutionRevertedError, TransactionNotFoundError, decodeFunctionData, encodeAbiParameters, encodeFunctionData, erc20Abi, isAddress,
  isAddressEqual, isHex, keccak256, parseAbiParameters, parseTransaction, recoverTransactionAddress, toHex, zeroHash,
  type Address, type Hex, type TransactionSerialized,
} from "viem";
import { labelhash } from "viem/ens";
import { sepolia } from "viem/chains";
import { factoryAbi, registrarAbi, registryAbi, resolverAbi, tokenAbi } from "./abis.js";
import { allRoles, dnsName, quoteParent, registrationDuration, type Reader, type Writer } from "./chain.js";
import { deployment } from "./deployment.js";
import { readPrivateFile, writePrivateFile } from "./private-file.js";

type Step = "subregistry" | "resolver" | "commit" | "approve" | "register";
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
  transactions: { step: Step; hash: Hex }[];
  pending?: Pending;
}

const randomWord = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const word = (value: unknown): value is Hex => typeof value === "string" && isHex(value) && value.length === 66;
const steps: Step[] = ["subregistry", "resolver", "commit", "approve", "register"];

function load(file: string): Checkpoint | undefined {
  if (!existsSync(file)) return;
  const raw = readPrivateFile(file);
  try {
    const state: Checkpoint = JSON.parse(raw);
    if (state && state.chainId === sepolia.id && typeof state.name === "string" && isAddress(state.owner)
        && isAddress(state.subregistry) && isAddress(state.resolver) && word(state.secret) && word(state.commitment)
        && word(state.salts.subregistry) && word(state.salts.resolver) && Array.isArray(state.transactions)
        && state.transactions.every(tx => steps.includes(tx.step) && word(tx.hash))
        && (!state.pending || (steps.includes(state.pending.step) && isHex(state.pending.signed)))) return state;
  } catch { throw new Error("Invalid private registration checkpoint"); }
  throw new Error("Invalid private registration checkpoint");
}

function save(file: string, state: Checkpoint) {
  writePrivateFile(file, JSON.stringify(state));
}

// A unique claim per invocation lets a restarted process discard a dead writer's
// claim without unlinking another writer's lock. Simultaneous contenders can retry.
function claimWriter(directory: string, filename: string) {
  const prefix = filename + ".writer-";
  const own = prefix + process.pid + "-" + crypto.randomUUID();
  const path = join(directory, own);
  writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  try {
    for (const entry of readdirSync(directory)) {
      if (entry === own || !entry.startsWith(prefix)) continue;
      const pid = Number(entry.slice(prefix.length).split("-")[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid registration writer claim");
      try { process.kill(pid, 0); } catch (error) {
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

export async function resumeRegistration(client: Reader, wallet: Writer, name: string, wait?: (seconds: number) => Promise<void>) {
  const manifest = findPackageJSON(import.meta.url);
  if (!manifest) throw new Error("Cannot locate the ENS registration checkpoint directory");
  const directory = dirname(manifest);
  const label = name.split(".")[0];
  const filename = `.register-${encodeURIComponent(label)}.json`;
  const file = join(directory, filename);
  const claim = claimWriter(directory, filename);
  try {
    return await register(client, wallet, name, label, file, wait);
  } catch (error) {
    if (error instanceof BaseError) throw new Error(`Registration RPC failed (${error.name}); rerun with the same owner and parent`);
    throw error;
  } finally {
    rmSync(claim, { force: true });
  }
}

async function register(client: Reader, wallet: Writer, name: string, label: string, file: string, wait?: (seconds: number) => Promise<void>) {
  const owner = wallet.account.address;
  const previous = load(file);
  if (previous && (previous.name !== name || !isAddressEqual(previous.owner, owner))) throw new Error("Registration checkpoint belongs to a different owner or name");
  const salts = previous?.salts ?? { subregistry: randomWord(), resolver: randomWord() };
  const predict = (salt: Hex) => client.readContract({ address: deployment.factory, abi: factoryAbi, functionName: "predictProxyAddress", args: [owner, BigInt(salt)] });
  const [subregistry, resolver] = await Promise.all([predict(salts.subregistry), predict(salts.resolver)]);
  const secret = previous?.secret ?? randomWord();
  const commitment = keccak256(encodeAbiParameters(parseAbiParameters("string,address,bytes32,address,address,uint64,bytes32"), [label, owner, secret, subregistry, resolver, registrationDuration, zeroHash]));
  if (previous && (!isAddressEqual(previous.subregistry, subregistry) || !isAddressEqual(previous.resolver, resolver) || previous.commitment !== commitment)) {
    throw new Error("Registration checkpoint does not match its predicted addresses and commitment");
  }
  const state: Checkpoint = previous ?? { chainId: sepolia.id, name, owner, secret, salts, subregistry, resolver, commitment, transactions: [] };
  const roles = [{ account: owner, roleBitmap: allRoles }];
  const initRegistry = encodeFunctionData({ abi: registryAbi, functionName: "initialize", args: [roles] });
  const initResolver = encodeFunctionData({ abi: resolverAbi, functionName: "initialize", args: [roles, [encodeFunctionData({ abi: resolverAbi, functionName: "setAddress", args: [dnsName(name), 60n, owner] })]] });
  const calls = {
    subregistry: { to: deployment.factory, data: encodeFunctionData({ abi: factoryAbi, functionName: "deployProxy", args: [deployment.registryImplementation, BigInt(salts.subregistry), initRegistry] }) },
    resolver: { to: deployment.factory, data: encodeFunctionData({ abi: factoryAbi, functionName: "deployProxy", args: [deployment.resolverImplementation, BigInt(salts.resolver), initResolver] }) },
    commit: { to: deployment.registrar, data: encodeFunctionData({ abi: registrarAbi, functionName: "commit", args: [commitment] }) },
    register: { to: deployment.registrar, data: encodeFunctionData({ abi: registrarAbi, functionName: "register", args: [label, owner, secret, subregistry, resolver, registrationDuration, deployment.paymentToken, zeroHash] }) },
  };

  async function settle(pending: Pending, resuming: boolean) {
    const { step, signed } = pending;
    const hash = keccak256(signed);
    const recorded = state.transactions.at(-1);
    const tx = parseTransaction(signed);
    if (recorded?.hash !== hash || recorded.step !== step || tx.chainId !== sepolia.id || (tx.value ?? 0n) !== 0n
        || !tx.to || !tx.data || tx.nonce === undefined || !isAddressEqual(await recoverTransactionAddress({ serializedTransaction: signed }), owner)) {
      throw new Error("Pending registration transaction does not match the checkpoint");
    }
    if (step === "approve") {
      const decoded = decodeFunctionData({ abi: tokenAbi, data: tx.data });
      if (!isAddressEqual(tx.to, deployment.paymentToken) || decoded.functionName !== "approve" || !isAddressEqual(decoded.args[0], deployment.registrar)) {
        throw new Error("Pending approval does not authorize the ENS registrar");
      }
    } else {
      if (!isAddressEqual(tx.to, calls[step].to)) throw new Error(`Pending ${step} has the wrong destination`);
      if (tx.data.toLowerCase() !== calls[step].data.toLowerCase()) throw new Error(`Pending ${step} has different calldata`);
    }
    try { await client.getTransaction({ hash }); } catch (error) {
      if (!(error instanceof TransactionNotFoundError)) throw error;
      if (await client.getTransactionCount({ address: owner, blockTag: "pending" }) > tx.nonce) throw new Error(`Registration nonce is occupied by an unknown transaction; check ${hash}`);
      if (resuming) {
        let needed = await client.readContract({ address: deployment.registrar, abi: registrarAbi, functionName: "isAvailable", args: [label] });
        if (needed && step === "approve") {
          const fresh = await quoteParent(client, name);
          const approval = encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [deployment.registrar, fresh.total] });
          const allowance = await client.readContract({ address: deployment.paymentToken, abi: erc20Abi, functionName: "allowance", args: [owner, deployment.registrar] });
          needed = allowance < fresh.total && tx.data.toLowerCase() === approval.toLowerCase();
        }
        if (needed) {
          try { await client.call({ account: owner, to: tx.to, data: tx.data }); }
          catch (failure) {
            if (!(failure instanceof BaseError) || !(failure.walk(cause => cause instanceof ExecutionRevertedError) instanceof ExecutionRevertedError)) throw failure;
            needed = false;
          }
        }
        if (!needed) {
          delete state.pending;
          save(file, state);
          return;
        }
        save(file, state);
      }
      const returned = await wallet.sendRawTransaction({ serializedTransaction: signed });
      if (returned !== hash) throw new Error("RPC returned a different registration transaction hash");
    }
    const receipt = await client.waitForTransactionReceipt({ hash });
    if (receipt.transactionHash !== hash) throw new Error(`Registration transaction was replaced; check ${hash}`);
    delete state.pending;
    save(file, state);
    if (receipt.status !== "success") throw new Error(`Registration ${step} reverted: ${hash}`);
  }
  async function sendStep(step: Step, call: { to: Address; data: Hex }) {
    await client.call({ account: owner, ...call });
    const request = await wallet.prepareTransactionRequest(call);
    const signed = await wallet.signTransaction(request);
    const hash = keccak256(signed);
    state.transactions.push({ step, hash });
    state.pending = { step, signed };
    save(file, state);
    await settle(state.pending, false);
    return hash;
  }
  if (state.pending) await settle(state.pending, true);
  const entry = await client.readContract({ address: deployment.ethRegistry, abi: registryAbi, functionName: "getState", args: [BigInt(labelhash(label))] });
  if (entry.status === 2) {
    const [currentRegistry, currentResolver] = await Promise.all([
      client.readContract({ address: deployment.ethRegistry, abi: registryAbi, functionName: "getSubregistry", args: [label] }),
      client.readContract({ address: deployment.ethRegistry, abi: registryAbi, functionName: "getResolver", args: [label] }),
    ]);
    const reveal = state.transactions.findLast(tx => tx.step === "register");
    if (!reveal || !isAddressEqual(entry.latestOwner, owner) || !isAddressEqual(currentRegistry, subregistry) || !isAddressEqual(currentResolver, resolver)) {
      throw new Error("Parent is already registered with a different owner, resolver, or subregistry");
    }
    const [receipt, transaction] = await Promise.all([client.getTransactionReceipt({ hash: reveal.hash }), client.getTransaction({ hash: reveal.hash })]);
    if (receipt.status !== "success" || !isAddressEqual(transaction.from, owner) || !transaction.to || !isAddressEqual(transaction.to, deployment.registrar)
        || transaction.value !== 0n || transaction.input.toLowerCase() !== calls.register.data.toLowerCase()) {
      throw new Error("Checkpointed transaction is not the successful reveal for this parent");
    }
    return { name, subregistry, resolver, transactionHash: reveal.hash };
  }
  const quote = await quoteParent(client, name);
  const checkBalance = async (total: bigint) => {
    const balance = await client.readContract({ address: deployment.paymentToken, abi: tokenAbi, functionName: "balanceOf", args: [owner] });
    if (balance < total) throw new Error(`Need ${total} raw units of Sepolia payment token ${deployment.paymentToken}; run quote and mint-test-token`);
  };
  await checkBalance(quote.total);
  if (!previous) save(file, state);
  for (const step of ["subregistry", "resolver"] as const) {
    if (!await client.getCode({ address: state[step] })) await sendStep(step, calls[step]);
  }
  for (;;) {
    const committedAt = await client.readContract({ address: deployment.registrar, abi: registrarAbi, functionName: "commitmentAt", args: [commitment] });
    const now = (await client.getBlock()).timestamp;
    if (committedAt === 0n || now >= committedAt + quote.maxAge) {
      await sendStep("commit", calls.commit);
      continue;
    }
    const remaining = committedAt + quote.minAge - now;
    if (remaining <= 0n) break;
    if (wait) await wait(Number(remaining));
    else await new Promise(resolve => setTimeout(resolve, Math.min(Number(remaining), 10) * 1000));
  }
  const fresh = await quoteParent(client, name);
  await checkBalance(fresh.total);
  const allowance = await client.readContract({ address: deployment.paymentToken, abi: erc20Abi, functionName: "allowance", args: [owner, deployment.registrar] });
  if (allowance < fresh.total) {
    await sendStep("approve", { to: deployment.paymentToken, data: encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [deployment.registrar, fresh.total] }) });
  }
  const transactionHash = await sendStep("register", calls.register);
  return { name, subregistry, resolver, transactionHash };
}
