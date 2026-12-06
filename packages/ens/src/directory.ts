import { existsSync, rmSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { sepolia } from "viem/chains";
import { basename, dirname, join } from "node:path";
import {
  createWalletClient,
  http,
  decodeAbiParameters,
  decodeFunctionResult,
  encodeFunctionData,
  isAddress,
  isAddressEqual,
  isHex,
  keccak256,
  parseTransaction,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type TransactionSerialized,
} from "viem";
import { labelhash, namehash } from "viem/ens";
import { privateKeyToAccount } from "viem/accounts";
import { factoryAbi, registryAbi, resolverAbi } from "./abis.js";
import {
  addressQuery,
  editRoles,
  locate,
  profileAbi,
  reader,
  recordCalls,
  resolveCalls,
  verifyDeployment,
  type Reader,
  type Writer,
} from "./chain.js";
import { deployment } from "./deployment.js";
import { discoverAtBlock } from "./index.js";
import { readPrivateFile, writePrivateFile } from "./private-file.js";
import {
  encodeHederaAccount,
  hederaAccountCoinType,
  hederaTestnetCoinType,
  normalizedName,
  textRecords,
  type LenderRecords,
} from "./records.js";
import {
  claimWriter,
  minedBlock,
  requireCanonical,
  relaySaved,
  resumeRegistration,
  verifyCall,
  type ReportEvidence,
  type TransactionEvidence,
} from "./registration.js";

export const projectSigner = "0x4a1f5290801049822C7b03C512C5Fd7098D0025d";
export async function projectAccount(client: Reader, readKey: () => string | undefined) {
  await verifyDeployment(client);
  const key = readKey();
  if (!key || !isHex(key) || key.length !== 66) throw Error("Missing project signer.");
  const account = privateKeyToAccount(key);
  if (!isAddressEqual(account.address, projectSigner)) throw Error("The signer does not match the dedicated Sepolia project account.");
  return account;
}
export interface DirectoryInput {
  parent: string;
  label?: "alpha" | "beta" | "gamma";
  completed?: { runId: string; repaymentHash: Hex; parentHash: Hex; accountsBlockHash: Hex };
  lender: Address;
  gateHash: Hex;
  completedBlock: string;
  published: boolean;
  records: Omit<LenderRecords, "maxPrincipalCents"> & { maxPrincipalCents: string };
}
export async function projectClients(): Promise<{ client: Reader; wallet: Writer }> {
  if (process.env.OVERNIGHT_TESTNET_GO !== "yes") throw Error("Sepolia signing is disabled.");
  const file = fileURLToPath(new URL("../.env", import.meta.url));
  if (existsSync(file)) loadEnvFile(file);
  const client = reader(),
    account = await projectAccount(client, () => process.env.SEPOLIA_PRIVATE_KEY);
  const wallet = createWalletClient({
    account,
    chain: sepolia,
    transport: http(process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com", { retryCount: 0 }),
  });
  return { client, wallet };
}
export async function executeProjectDirectory(input: DirectoryInput, report?: ReportEvidence) {
  const { client, wallet } = await projectClients();
  return createDirectoryChild(client, wallet, input, undefined, undefined, report);
}
type Attempt = {
  hash: Hex;
  nonce: number;
  signed: TransactionSerialized | null;
  block: { number: string; hash: Hex; status: "success" | "reverted" } | null;
};
type BoundCall = { to: Address; dataHash: Hex };
type Checkpoint = {
  v: 1;
  owner: Address;
  parent: string;
  binding: Hex;
  salt: Hex;
  resolver: Address;
  registration: { hash: Hex; registry: Address; expiry: string; factory: BoundCall; child: BoundCall } | null;
  factory: Attempt | null;
  child: Attempt | null;
};
const word = (v: unknown): v is Hex => typeof v === "string" && isHex(v) && v.length === 66;

async function proveChild(
  client: Reader,
  name: string,
  registry: Address,
  resolver: Address,
  owner: Address,
  lender: Address,
  expiry: bigint,
  records: LenderRecords,
  block: bigint,
) {
  const entry = await locate(client, name, block);
  const [pointer, sub, code, roles] = await Promise.all([
    client.readContract({ address: registry, abi: registryAbi, functionName: "getResolver", args: [entry.label], blockNumber: block }),
    client.readContract({ address: registry, abi: registryAbi, functionName: "getSubregistry", args: [entry.label], blockNumber: block }),
    client.getCode({ address: resolver, blockNumber: block }),
    client.readContract({ address: resolver, abi: resolverAbi, functionName: "roles", args: [0n, lender], blockNumber: block }),
  ]);
  if (
    !isAddressEqual(entry.registry, registry) ||
    !isAddressEqual(entry.state.latestOwner, owner) ||
    entry.state.expiry !== expiry ||
    !isAddressEqual(pointer, resolver) ||
    !isAddressEqual(sub, zeroAddress) ||
    !code ||
    code === "0x" ||
    roles !== editRoles
  )
    throw Error("The child receipt does not establish its registry, owner, resolver or lender permissions.");
  const texts = Object.entries(textRecords(records)),
    node = namehash(name);
  const queries = [
    addressQuery(name),
    addressQuery(name, hederaAccountCoinType),
    addressQuery(name, hederaTestnetCoinType),
    encodeFunctionData({ abi: profileAbi, functionName: "hasAddr", args: [node, hederaTestnetCoinType] }),
    ...texts.map(([key]) => encodeFunctionData({ abi: profileAbi, functionName: "text", args: [node, key] })),
  ];
  const resolved = await resolveCalls(client, name, queries, block),
    rows = resolved.results;
  if (
    !isAddressEqual(resolved.resolver, resolver) ||
    rows.length !== queries.length ||
    !isAddressEqual(decodeFunctionResult({ abi: profileAbi, functionName: "addr", args: [node], data: rows[0] }), lender) ||
    decodeFunctionResult({
      abi: profileAbi,
      functionName: "addr",
      args: [node, hederaAccountCoinType],
      data: rows[1],
    }).toLowerCase() !== encodeHederaAccount(records.hederaAccountId).toLowerCase() ||
    decodeFunctionResult({
      abi: profileAbi,
      functionName: "addr",
      args: [node, hederaTestnetCoinType],
      data: rows[2],
    }).toLowerCase() !== records.lendingContract.toLowerCase() ||
    !decodeFunctionResult({ abi: profileAbi, functionName: "hasAddr", data: rows[3] }) ||
    texts.some(([, value], i) => decodeAbiParameters([{ type: "bytes" }], rows[i + 4])[0] !== toHex(value))
  )
    throw Error("The child receipt does not prove the exact raw ENS address and text records.");
  return { tokenId: entry.state.tokenId, resource: entry.state.resource };
}

export async function createDirectoryChild(
  client: Reader,
  wallet: Writer,
  input: DirectoryInput,
  file?: string,
  wait?: (seconds: number) => Promise<void>,
  report?: ReportEvidence,
) {
  await verifyDeployment(client);
  const parent = normalizedName(input.parent),
    label = input.label ?? "beta",
    name = label + "." + parent,
    owner = wallet.account.address;
  if (
    parent !== input.parent ||
    parent.split(".").length !== 2 ||
    !["alpha", "beta", "gamma"].includes(label) ||
    input.records.callFloorBps !== (label === "alpha" ? 8000 : 9900) ||
    (label === "beta" ? input.completed !== undefined : !input.completed ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(input.completed.runId) ||
      ![input.completed.repaymentHash, input.completed.parentHash, input.completed.accountsBlockHash].every(word)) ||
    !word(input.gateHash) ||
    !/^(0|[1-9][0-9]*)$/.test(input.completedBlock) ||
    !/^[1-9][0-9]{0,29}$/.test(input.records.maxPrincipalCents)
  )
    throw Error("Invalid completed preparation or directory terms.");
  const records = { ...input.records, maxPrincipalCents: BigInt(input.records.maxPrincipalCents) };
  const init = encodeFunctionData({
    abi: resolverAbi,
    functionName: "initialize",
    args: [[{ account: input.lender, roleBitmap: editRoles }], recordCalls(name, input.lender, records)],
  });
  const binding = keccak256(
    toHex(JSON.stringify([11155111, parent, owner.toLowerCase(), input.gateHash, input.completedBlock, keccak256(init),
      ...(input.completed ? [label, input.completed.runId, input.completed.repaymentHash, input.completed.parentHash, input.completed.accountsBlockHash] : [])])),
  );
  if (!file) {
    const manifest = findPackageJSON(import.meta.url);
    if (!manifest) throw Error("Cannot locate the ENS directory journal.");
    file = join(dirname(manifest), ".register-overnight." + label + ".json");
  }
  const path = file,
    claim = claimWriter(dirname(path), basename(path));
  try {
    const exists = existsSync(path);
    const previous: Checkpoint | undefined = exists ? JSON.parse(readPrivateFile(path)) : undefined;
    if (exists && (!previous || typeof previous !== "object")) throw Error("Invalid private directory checkpoint.");
    if (input.published && (!previous?.child || previous.child.signed !== null || previous.child.block?.status !== "success"))
      throw Error("The published directory lacks its confirmed creation evidence.");
    if (
      previous &&
      (previous.v !== 1 ||
        previous.binding !== binding ||
        previous.parent !== parent ||
        !isAddress(previous.owner) ||
        !isAddressEqual(previous.owner, owner) ||
        !isAddress(previous.resolver) ||
        !word(previous.salt) ||
        !(
          previous.registration === null ||
          (previous.registration &&
            word(previous.registration.hash) &&
            isAddress(previous.registration.registry) &&
            /^[1-9][0-9]*$/.test(previous.registration.expiry))
        ) ||
        ![previous.factory, previous.child].every(
          (a) =>
            a === null ||
            (a &&
              word(a.hash) &&
              Number.isSafeInteger(a.nonce) &&
              a.nonce >= 0 &&
              ((a.signed === null &&
                a.block &&
                (a.block.status === "success" || a.block.status === "reverted") &&
                word(a.block.hash) &&
                /^(0|[1-9][0-9]*)$/.test(a.block.number)) ||
                (a.block === null && typeof a.signed === "string" && isHex(a.signed)))),
        ) ||
        (previous.factory && !previous.registration) ||
        (previous.child && (!previous.factory || previous.factory.signed !== null || previous.factory.block?.status !== "success")))
    )
      throw Error("Directory intent belongs to different inputs or has incomplete evidence.");
    const salt = previous?.salt ?? toHex(crypto.getRandomValues(new Uint8Array(32)));
    const resolver = await client.readContract({
      address: deployment.factory,
      abi: factoryAbi,
      functionName: "predictProxyAddress",
      args: [owner, BigInt(salt)],
    });
    if (previous && !isAddressEqual(previous.resolver, resolver)) throw Error("Directory proxy prediction changed.");
    const state: Checkpoint = previous ?? {
      v: 1,
      owner,
      parent,
      binding,
      salt,
      resolver,
      registration: null,
      factory: null,
      child: null,
    };
    let parentRows: TransactionEvidence[] = [];
    const verified = new Map<Hex, "success" | "reverted">();
    const evidence = (): TransactionEvidence[] => [
      ...parentRows,
      ...(["factory", "child"] as const).flatMap((step) => {
        const attempt = state[step];
        return attempt
          ? [
              {
                phase: step === "factory" ? (`${label}-resolver` as const) : (`${label}-register` as const),
                hash: attempt.hash,
                status: verified.get(attempt.hash) ?? ("unconfirmed" as const),
              },
            ]
          : [];
      }),
    ];
    const persist = () => {
      writePrivateFile(path, JSON.stringify(state));
      report?.(evidence());
    };
    report?.(evidence());
    if (!previous) persist();
    const registered = await resumeRegistration(client, wallet, parent, wait, {
      fundDeficit: true,
      existingOnly: label !== "beta" || !!state.registration || input.published,
      directory: dirname(path),
      report: (rows) => {
        parentRows = rows;
        report?.(evidence());
      },
    });
    if (input.completed && registered.transactionHash !== input.completed.parentHash)
      throw Error("The original parent registration differs from the admitted directory.");
    const registry = registered.subregistry,
      expiry = BigInt(registered.originalExpiry);
    const calls = {
      factory: {
        to: deployment.factory,
        data: encodeFunctionData({
          abi: factoryAbi,
          functionName: "deployProxy",
          args: [deployment.resolverImplementation, BigInt(salt), init],
        }),
      },
      child: {
        to: registry,
        data: encodeFunctionData({
          abi: registryAbi,
          functionName: "register",
          args: [label, owner, zeroAddress, resolver, 0n, expiry],
        }),
      },
    };
    const registration = {
      hash: registered.transactionHash,
      registry,
      expiry: String(expiry),
      factory: { to: calls.factory.to, dataHash: keccak256(calls.factory.data) },
      child: { to: calls.child.to, dataHash: keccak256(calls.child.data) },
    };
    if (state.registration && JSON.stringify(state.registration) !== JSON.stringify(registration))
      throw Error("Directory parent, original expiry or child call intent differs from the recorded registration.");
    if (!state.registration) {
      state.registration = registration;
      persist();
    }
    async function checkProxy(block: bigint) {
      const [code, roles] = await Promise.all([
        client.getCode({ address: resolver, blockNumber: block }),
        client.readContract({
          address: resolver,
          abi: resolverAbi,
          functionName: "roles",
          args: [0n, input.lender],
          blockNumber: block,
        }),
      ]);
      if (!code || code === "0x" || roles !== editRoles) throw Error("Directory resolver lacks its exact initialized lender grant.");
    }
    async function ready(step: "factory" | "child") {
      const head = minedBlock(await client.getBlock()),
        parentNow = await locate(client, parent, head.number);
      const [sub, parentResolver, authority, entry] = await Promise.all([
        client.readContract({
          address: parentNow.registry,
          abi: registryAbi,
          functionName: "getSubregistry",
          args: [parentNow.label],
          blockNumber: head.number,
        }),
        client.readContract({
          address: parentNow.registry,
          abi: registryAbi,
          functionName: "getResolver",
          args: [parentNow.label],
          blockNumber: head.number,
        }),
        client.readContract({
          address: registry,
          abi: registryAbi,
          functionName: "hasRootRoles",
          args: [1n, owner],
          blockNumber: head.number,
        }),
        client.readContract({
          address: registry,
          abi: registryAbi,
          functionName: "getState",
          args: [BigInt(labelhash(label))],
          blockNumber: head.number,
        }),
      ]);
      if (
        !isAddressEqual(parentNow.state.latestOwner, owner) ||
        String(parentNow.state.tokenId) !== registered.tokenId ||
        String(parentNow.state.resource) !== registered.resource ||
        !isAddressEqual(parentResolver, registered.resolver) ||
        !isAddressEqual(sub, registry) ||
        !authority ||
        entry.status !== 0 ||
        head.timestamp >= expiry ||
        parentNow.state.expiry < expiry
      )
        throw Error("The child label is occupied, expired or outside the authorized parent.");
      if (step === "child") await checkProxy(head.number);
      else if (await client.getCode({ address: resolver, blockNumber: head.number }))
        throw Error("Unrecorded directory resolver already exists.");
      await client.call({ account: owner, ...calls[step] });
      await requireCanonical(client, head);
      return true;
    }
    let original: { tokenId: bigint; resource: bigint } | undefined;
    for (const step of ["factory", "child"] as const) {
      const call = calls[step];
      let attempt = state[step];
      const restored = attempt !== null;
      if (!attempt) {
        await ready(step);
        const request = await wallet.prepareTransactionRequest(call);
        const signed = await wallet.signTransaction(request);
        attempt = { hash: keccak256(signed), nonce: request.nonce, signed, block: null };
        state[step] = attempt;
        persist();
      }
      if (attempt.signed) {
        if (parseTransaction(attempt.signed).nonce !== attempt.nonce)
          throw Error("Saved directory nonce differs from its signed transaction.");
        const receipt = await relaySaved(client, wallet, attempt.hash, attempt.signed, call, async () => {
          await ready(step);
          if (restored) persist();
          return true;
        });
        if (receipt?.status === "reverted") {
          const failed = await verifyCall(client, owner, attempt.hash, call, undefined, { nonce: attempt.nonce, status: "reverted" });
          verified.set(attempt.hash, "reverted");
          attempt.block = { number: String(failed.blockNumber), hash: failed.blockHash, status: "reverted" };
          attempt.signed = null;
          persist();
        }
        if (receipt?.status !== "success") throw Error("Directory transaction did not confirm successfully.");
      }
      if (attempt.block?.status === "reverted") {
        await verifyCall(client, owner, attempt.hash, call, undefined, {
          nonce: attempt.nonce,
          block: attempt.block,
          status: "reverted",
        });
        verified.set(attempt.hash, "reverted");
        report?.(evidence());
        throw Error("The recorded directory transaction reverted.");
      }
      const confirmed = await verifyCall(
        client,
        owner,
        attempt.hash,
        call,
        step === "factory"
          ? checkProxy
          : async (block) => {
              original = await proveChild(client, name, registry, resolver, owner, input.lender, expiry, records, block);
            },
        { nonce: attempt.nonce, block: attempt.block ?? undefined },
      );
      verified.set(attempt.hash, "success");
      report?.(evidence());
      if (attempt.signed) {
        attempt.block = { number: String(confirmed.blockNumber), hash: confirmed.blockHash, status: "success" };
        attempt.signed = null;
        persist();
      }
    }
    const head = minedBlock(await client.getBlock());
    const [discovery, current, parentNow] = await Promise.all([
      discoverAtBlock(client, parent, head.number),
      locate(client, name, head.number),
      locate(client, parent, head.number),
    ]);
    const [parentResolver, sub] = await Promise.all(
      ["getResolver", "getSubregistry"].map((functionName) =>
        client.readContract({
          address: parentNow.registry,
          abi: registryAbi,
          functionName: functionName as "getResolver" | "getSubregistry",
          args: [parentNow.label],
          blockNumber: head.number,
        }),
      ),
    );
    const member = discovery.lenders.find((row) => row.name === name);
    if (
      !member ||
      !original ||
      !isAddressEqual(sub, registry) ||
      !isAddressEqual(parentResolver, registered.resolver) ||
      String(parentNow.state.tokenId) !== registered.tokenId ||
      String(parentNow.state.resource) !== registered.resource ||
      !isAddressEqual(parentNow.state.latestOwner, owner) ||
      original.tokenId !== current.state.tokenId ||
      original.resource !== current.state.resource ||
      !isAddressEqual(current.registry, registry) ||
      !isAddressEqual(current.state.latestOwner, owner) ||
      !isAddressEqual(member.resolver, resolver) ||
      !isAddressEqual(member.account, input.lender) ||
      member.hederaAccountId !== records.hederaAccountId ||
      !isAddressEqual(member.lendingContract, records.lendingContract)
    )
      throw Error("Current ENS discovery does not confirm the child under the registered parent.");
    await requireCanonical(client, head);
    return {
      parent,
      name,
      lender: input.lender,
      market: records.lendingContract,
      subregistry: registry,
      resolver,
      parentHash: registered.transactionHash,
      factoryHash: state.factory!.hash,
      childHash: state.child!.hash,
      feeMints: registered.feeMints,
      transactions: evidence(),
    };
  } finally {
    rmSync(claim, { force: true });
  }
}
export { createDirectoryChild as createBetaDirectory };
