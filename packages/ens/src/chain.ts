import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  decodeAbiParameters,
  decodeFunctionResult,
  encodeFunctionData,
  http,
  isAddressEqual,
  keccak256,
  parseAbi,
  parseTransaction,
  size,
  toHex,
  zeroAddress,
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionSerialized,
  type Transport,
  type WalletClient,
} from "viem";
import { labelhash, namehash, packetToBytes } from "viem/ens";
import { sepolia } from "viem/chains";
import {
  factoryAbi,
  registrarAbi,
  registryAbi,
  resolverAbi,
  tokenAbi,
  universalAbi,
} from "./abis.js";
import { deployment } from "./deployment.js";
import {
  encodeHederaAccount,
  hederaAccountCoinType,
  hederaTestnetCoinType,
  keys,
  normalizedName,
  nonzeroAddress,
  textRecords,
  type LenderRecords,
} from "./records.js";

export type Reader = PublicClient<Transport, typeof sepolia>;
export type Writer = WalletClient<Transport, typeof sepolia, Account>;
export const editRoles = (0x1000011n << 128n) | 0x1000011n;
export const allRoles = BigInt(`0x${"1".repeat(64)}`);
export const profileAbi = parseAbi([
  "function text(bytes32 node, string key) view returns (string)",
  "function data(bytes32 node, string key) view returns (bytes)",
  "function addr(bytes32 node) view returns (address)",
  "function addr(bytes32 node, uint256 coinType) view returns (bytes)",
  "function hasAddr(bytes32 node, uint256 coinType) view returns (bool)",
]);

export function reader(
  rpcUrl = process.env.SEPOLIA_RPC_URL ??
    "https://ethereum-sepolia-rpc.publicnode.com",
): Reader {
  return createPublicClient({
    chain: sepolia,
    transport: http(rpcUrl),
    ccipRead: false,
    cacheTime: 0,
    pollingInterval: 250,
  });
}

export const dnsName = (name: string): Hex => toHex(packetToBytes(name));

export async function verifyDeployment(
  client: Reader,
  blockNumber?: bigint,
): Promise<void> {
  if ((await client.getChainId()) !== sepolia.id)
    throw new Error("Expected Sepolia chain ID 11155111");
  const [active, root, eth, registrarEth] = await Promise.all([
    client.readContract({
      address: deployment.universalResolver,
      abi: universalAbi,
      functionName: "isENSv2",
      blockNumber,
    }),
    client.readContract({
      address: deployment.universalResolver,
      abi: universalAbi,
      functionName: "ROOT_REGISTRY",
      blockNumber,
    }),
    client.readContract({
      address: deployment.rootRegistry,
      abi: registryAbi,
      functionName: "getSubregistry",
      args: ["eth"],
      blockNumber,
    }),
    client.readContract({
      address: deployment.registrar,
      abi: registrarAbi,
      functionName: "ETH_REGISTRY",
      blockNumber,
    }),
  ]);
  if (
    !active ||
    !isAddressEqual(root, deployment.rootRegistry) ||
    !isAddressEqual(eth, deployment.ethRegistry) ||
    !isAddressEqual(eth, registrarEth)
  ) {
    throw new Error(
      "ENSv2 deployment has changed; reverify official addresses and ABIs",
    );
  }
}

export async function locate(
  client: Reader,
  input: string,
  blockNumber?: bigint,
) {
  const name = normalizedName(input);
  const labels = name.split(".").reverse();
  let registry: Address = deployment.rootRegistry;
  for (let index = 0; index < labels.length; index++) {
    const label = labels[index];
    const state = await client.readContract({
      address: registry,
      abi: registryAbi,
      functionName: "getState",
      args: [BigInt(labelhash(label))],
      blockNumber,
    });
    if (state.status !== 2)
      throw new Error(
        `Name is not registered or has expired: ${labels
          .slice(0, index + 1)
          .reverse()
          .join(".")}`,
      );
    if (index === labels.length - 1) return { registry, label, state };
    registry = nonzeroAddress(
      await client.readContract({
        address: registry,
        abi: registryAbi,
        functionName: "getSubregistry",
        args: [label],
        blockNumber,
      }),
      `subregistry for ${label}`,
    );
  }
  throw new Error("Expected a name");
}

export async function send(
  client: Reader,
  wallet: Writer,
  to: Address,
  data: Hex,
) {
  await client.call({ account: wallet.account, to, data });
  const account = wallet.account;
  if (account.type !== "local")
    throw new Error("A local ENS signer is required");
  let expected: Hex | undefined;
  const signer: typeof account = {
    ...account,
    async signTransaction(tx, options) {
      const bytes = await account.signTransaction(tx, options);
      expected = keccak256(bytes);
      return bytes;
    },
  };
  const hash = await wallet.sendTransaction({ account: signer, to, data });
  if (!expected || hash.toLowerCase() !== expected.toLowerCase())
    throw new Error("Relay hash did not match the locally signed transaction");
  const receipt = await client.waitForTransactionReceipt({
    hash,
    checkReplacement: false,
  });
  if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase())
    throw new Error("Receipt did not match the broadcast transaction");
  if (receipt.status !== "success")
    throw new Error(`Transaction reverted: ${hash}`);
  return receipt;
}

export async function publishNotice(
  client: Reader,
  wallet: Writer,
  name: string,
  resolver: Address,
  market: Address,
  notice: string,
) {
  await verifyDeployment(client);
  const data = encodeFunctionData({
    abi: resolverAbi,
    functionName: "setText",
    args: [dnsName(name), keys.notice, notice],
  });
  const receipt = await send(client, wallet, resolver, data);
  const { verifyCall } = await import("./registration.js");
  return verifyCall(
    client,
    wallet.account.address,
    receipt.transactionHash,
    { to: resolver, data },
    (block) =>
      verifyNoticeRecord(
        client,
        name,
        resolver,
        market,
        wallet.account.address,
        notice,
        block,
      ),
    { block: { number: String(receipt.blockNumber), hash: receipt.blockHash } },
  );
}

async function verifyNoticeRecord(
  client: Reader,
  name: string,
  resolver: Address,
  market: Address,
  owner: Address,
  notice: string,
  block: bigint,
) {
  const resolved = await resolveCalls(
    client,
    name,
    [
      encodeFunctionData({
        abi: profileAbi,
        functionName: "text",
        args: [namehash(name), keys.notice],
      }),
      addressQuery(name),
      addressQuery(name, hederaTestnetCoinType),
      encodeFunctionData({
        abi: profileAbi,
        functionName: "hasAddr",
        args: [namehash(name), hederaTestnetCoinType],
      }),
    ],
    block,
  );
  if (
    !isAddressEqual(resolved.resolver, resolver) ||
    resolved.results.length !== 4 ||
    !isAddressEqual(
      decodeFunctionResult({
        abi: profileAbi,
        functionName: "addr",
        args: [namehash(name)],
        data: resolved.results[1],
      }),
      owner,
    ) ||
    decodeFunctionResult({
      abi: profileAbi,
      functionName: "addr",
      args: [namehash(name), hederaTestnetCoinType],
      data: resolved.results[2],
    }).toLowerCase() !== market.toLowerCase() ||
    !decodeFunctionResult({
      abi: profileAbi,
      functionName: "hasAddr",
      data: resolved.results[3],
    }) ||
    decodeAbiParameters([{ type: "bytes" }], resolved.results[0])[0] !==
      toHex(notice)
  ) {
    throw new Error(
      "The confirmed notice did not match the lender's transaction",
    );
  }
}

type NoticeIntent = {
  runId: string;
  name: string;
  resolver: Address;
  market: Address;
  notice: string;
};
export type NoticeCheckpoint = NoticeIntent & {
  chainId: 11155111;
  owner: Address;
  data: Hex;
  hash: Hex;
  nonce: number;
  signed: TransactionSerialized | null;
  block: { number: string; hash: Hex; status: "success" | "reverted" } | null;
};
export async function publishRunNotice(
  client: Reader,
  wallet: Writer,
  intent: NoticeIntent,
  journal: {
    read(): NoticeCheckpoint | undefined;
    save(value: NoticeCheckpoint): void;
  },
  authorize: () => Promise<void>,
  verifyOnly = false,
) {
  await verifyDeployment(client);
  const { relaySaved, verifyCall } = await import("./registration.js");
  const owner = wallet.account.address,
    { name, notice, resolver, market } = intent;
  if (
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(intent.runId) ||
    normalizedName(name) !== name ||
    !notice.trim() ||
    size(toHex(notice)) > 2000
  )
    throw Error("Invalid notice intent.");
  const data = encodeFunctionData({
    abi: resolverAbi,
    functionName: "setText",
    args: [dnsName(name), keys.notice, notice],
  });
  const call = { to: resolver, data };
  let state = journal.read();
  if (state === undefined) {
    if (verifyOnly) throw Error("The original notice checkpoint is missing.");
    await authorize();
    await client.call({ account: owner, ...call });
    const request = await wallet.prepareTransactionRequest(call);
    const signed = await wallet.signTransaction(request);
    state = {
      ...intent,
      chainId: 11155111,
      owner,
      data,
      nonce: request.nonce,
      signed,
      hash: keccak256(signed),
      block: null,
    };
    journal.save(state);
  }
  if (
    !state ||
    state.chainId !== 11155111 ||
    state.runId !== intent.runId ||
    state.name !== name ||
    state.notice !== notice ||
    !isAddressEqual(state.resolver, resolver) ||
    !isAddressEqual(state.market, market) ||
    !isAddressEqual(state.owner, owner) ||
    state.data !== data ||
    !/^0x[0-9a-f]{64}$/i.test(state.hash) ||
    !Number.isSafeInteger(state.nonce) ||
    state.nonce < 0 ||
    (state.signed === null
      ? !state.block || !["success", "reverted"].includes(state.block.status)
      : state.block !== null ||
        keccak256(state.signed) !== state.hash ||
        parseTransaction(state.signed).nonce !== state.nonce)
  )
    throw Error(
      "The saved notice differs from the original publication intent.",
    );
  let status = state.block?.status;
  let observedBlock = state.block ?? undefined;
  if (state.signed && !verifyOnly) {
    const result = await relaySaved(
      client,
      wallet,
      state.hash,
      state.signed,
      call,
      async () => {
        await authorize();
        await client.call({ account: owner, ...call });
        return true;
      },
    );
    status = result?.status;
    if (result)
      observedBlock = {
        number: String(result.blockNumber),
        hash: result.blockHash,
        status: result.status,
      };
  }
  const receipt = await verifyCall(
    client,
    owner,
    state.hash,
    call,
    status === "reverted"
      ? undefined
      : (block) =>
          verifyNoticeRecord(
            client,
            name,
            resolver,
            market,
            owner,
            notice,
            block,
          ),
    { nonce: state.nonce, block: observedBlock, status },
  );
  if (!verifyOnly && state.signed)
    journal.save({
      ...state,
      signed: null,
      block: {
        number: String(receipt.blockNumber),
        hash: receipt.blockHash,
        status: receipt.status,
      },
    });
  if (receipt.status !== "success")
    throw Error("The original notice transaction reverted.");
  return receipt;
}

async function deployProxy(
  client: Reader,
  wallet: Writer,
  implementation: Address,
  data: Hex,
): Promise<Address> {
  const salt = BigInt(toHex(crypto.getRandomValues(new Uint8Array(32))));
  const address = await client.readContract({
    address: deployment.factory,
    abi: factoryAbi,
    functionName: "predictProxyAddress",
    args: [wallet.account.address, salt],
  });
  await send(
    client,
    wallet,
    deployment.factory,
    encodeFunctionData({
      abi: factoryAbi,
      functionName: "deployProxy",
      args: [implementation, salt, data],
    }),
  );
  if (!(await client.getCode({ address })))
    throw new Error("Factory deployment did not create code");
  return address;
}

function parentName(input: string) {
  const name = normalizedName(input);
  if (name.split(".").length !== 2)
    throw new Error("Register a second-level .eth parent name");
  return name;
}

export const registrationDuration = 31536000n;

export async function quoteParent(client: Reader, input: string) {
  await verifyDeployment(client);
  const name = parentName(input);
  const label = name.split(".")[0];
  const duration = registrationDuration;
  const [base, premium] = await client.readContract({
    address: deployment.registrar,
    abi: registrarAbi,
    functionName: "getRegisterPrice",
    args: [label, duration, deployment.paymentToken],
  });
  const [minAge, maxAge, decimals] = await Promise.all([
    client.readContract({
      address: deployment.registrar,
      abi: registrarAbi,
      functionName: "MIN_COMMITMENT_AGE",
    }),
    client.readContract({
      address: deployment.registrar,
      abi: registrarAbi,
      functionName: "MAX_COMMITMENT_AGE",
    }),
    client.readContract({
      address: deployment.paymentToken,
      abi: tokenAbi,
      functionName: "decimals",
    }),
  ]);
  return {
    name,
    label,
    duration,
    base,
    premium,
    total: base + premium,
    paymentToken: deployment.paymentToken,
    decimals,
    minAge,
    maxAge,
  };
}

export async function registerParent(
  client: Reader,
  wallet: Writer,
  input: string,
  waitForCommitment?: (seconds: number) => Promise<void>,
) {
  await verifyDeployment(client);
  const name = parentName(input);
  const { resumeRegistration } = await import("./registration.js");
  return resumeRegistration(client, wallet, name, waitForCommitment);
}

export function recordCalls(
  name: string,
  account: Address,
  records: LenderRecords,
): Hex[] {
  nonzeroAddress(account, "lender account");
  const texts = textRecords(records);
  const addresses: [bigint, Hex][] = [
    [60n, account],
    [hederaAccountCoinType, encodeHederaAccount(records.hederaAccountId)],
    [hederaTestnetCoinType, records.lendingContract],
  ];
  return [
    ...addresses.map(([coinType, address]) =>
      encodeFunctionData({
        abi: resolverAbi,
        functionName: "setAddress",
        args: [dnsName(name), coinType, address],
      }),
    ),
    ...Object.entries(texts).map(([key, value]) =>
      encodeFunctionData({
        abi: resolverAbi,
        functionName: "setText",
        args: [dnsName(name), key, value],
      }),
    ),
  ];
}

export async function createLender(
  client: Reader,
  wallet: Writer,
  parentInput: string,
  label: string,
  lender: Address,
  records: LenderRecords,
) {
  await verifyDeployment(client);
  const parent = normalizedName(parentInput);
  const name = normalizedName(`${label}.${parent}`);
  if (label.includes(".") || name !== `${label}.${parent}`)
    throw new Error("Use one normalized lender label");
  const calls = recordCalls(name, lender, records);
  const entry = await locate(client, parent);
  const subregistry = nonzeroAddress(
    await client.readContract({
      address: entry.registry,
      abi: registryAbi,
      functionName: "getSubregistry",
      args: [entry.label],
    }),
    "parent subregistry",
  );
  const state = await client.readContract({
    address: subregistry,
    abi: registryAbi,
    functionName: "getState",
    args: [BigInt(labelhash(label))],
  });
  if (state.status !== 0)
    throw new Error(`Lender name is already registered or reserved: ${name}`);
  if (
    !(await client.readContract({
      address: subregistry,
      abi: registryAbi,
      functionName: "hasRootRoles",
      args: [1n, wallet.account.address],
    }))
  )
    throw new Error("Directory owner must create lender entries");
  const resolver = await deployProxy(
    client,
    wallet,
    deployment.resolverImplementation,
    encodeFunctionData({
      abi: resolverAbi,
      functionName: "initialize",
      args: [[{ account: lender, roleBitmap: editRoles }], calls],
    }),
  );
  const granted = await client.readContract({
    address: resolver,
    abi: resolverAbi,
    functionName: "roles",
    args: [0n, lender],
  });
  if (granted !== editRoles)
    throw new Error(
      "Initialized resolver permissions do not match the lender grant",
    );
  const receipt = await send(
    client,
    wallet,
    subregistry,
    encodeFunctionData({
      abi: registryAbi,
      functionName: "register",
      args: [
        label,
        wallet.account.address,
        zeroAddress,
        resolver,
        0n,
        entry.state.expiry,
      ],
    }),
  );
  return { name, resolver, transactionHash: receipt.transactionHash };
}

export async function setLenderRecords(
  client: Reader,
  wallet: Writer,
  input: string,
  records: LenderRecords,
) {
  await verifyDeployment(client);
  const name = normalizedName(input);
  const entry = await locate(client, name);
  const resolver = nonzeroAddress(
    await client.readContract({
      address: entry.registry,
      abi: registryAbi,
      functionName: "getResolver",
      args: [entry.label],
    }),
    "lender resolver",
  );
  const calls = recordCalls(name, wallet.account.address, records);
  for (const protocol of ["a2a", "mcp", "web"] as const) {
    if (records.agentEndpoints?.[protocol] === undefined)
      calls.push(
        encodeFunctionData({
          abi: resolverAbi,
          functionName: "setText",
          args: [dnsName(name), `agent-endpoint[${protocol}]`, ""],
        }),
      );
  }
  return send(
    client,
    wallet,
    resolver,
    encodeFunctionData({
      abi: resolverAbi,
      functionName: "multicall",
      args: [calls],
    }),
  );
}

export async function resolveCalls(
  client: Reader,
  name: string,
  calls: readonly Hex[],
  blockNumber?: bigint,
) {
  const query = encodeFunctionData({
    abi: resolverAbi,
    functionName: "multicall",
    args: [calls],
  });
  const reply = await client.call({
    to: deployment.universalResolver,
    data: encodeFunctionData({
      abi: universalAbi,
      functionName: "resolve",
      args: [dnsName(name), query],
    }),
    blockNumber,
  });
  if (!reply.data) throw new Error("Empty resolver response");
  if (size(reply.data) > 16384)
    throw new Error("Resolver response exceeds 16384 bytes");
  const [data, resolver] = decodeFunctionResult({
    abi: universalAbi,
    functionName: "resolve",
    data: reply.data,
  });
  return {
    resolver,
    results: decodeFunctionResult({
      abi: resolverAbi,
      functionName: "multicall",
      data,
    }),
  };
}

export function addressQuery(name: string, coinType?: bigint) {
  return encodeFunctionData({
    abi: profileAbi,
    functionName: "addr",
    args:
      coinType === undefined ? [namehash(name)] : [namehash(name), coinType],
  });
}

const noticeResource = BigInt(keccak256(toHex(keys.notice)));
export function noticeEditDenied(error: unknown, caller: Address): boolean {
  const cause =
    error instanceof BaseError
      ? error.walk((value) => value instanceof ContractFunctionRevertedError)
      : undefined;
  if (
    !(cause instanceof ContractFunctionRevertedError) ||
    cause.data?.errorName !== "EACUnauthorizedAccountRoles"
  )
    return false;
  const args = cause.data.args;
  return (
    args?.[0] === noticeResource &&
    args[1] === 0x10n &&
    typeof args[2] === "string" &&
    args[2].toLowerCase() === caller.toLowerCase()
  );
}

export async function proveIsolation(
  client: Reader,
  attacker: Address,
  ownInput: string,
  victimInput: string,
  pinned?: { number: bigint; hash: Hex },
) {
  const { minedBlock, requireCanonical } = await import("./registration.js");
  const head = pinned ?? minedBlock(await client.getBlock()),
    blockNumber = head.number;
  await verifyDeployment(client, blockNumber);
  const ownName = normalizedName(ownInput),
    victim = normalizedName(victimInput);
  if (
    ownName === victim ||
    ownName.split(".").slice(1).join(".") !==
      victim.split(".").slice(1).join(".")
  )
    throw new Error("Choose two different sibling lender names");
  const [own, target] = await Promise.all(
    [ownName, victim].map(async (name) => {
      const [entry, resolved] = await Promise.all([
        locate(client, name, blockNumber),
        resolveCalls(client, name, [addressQuery(name)], blockNumber),
      ]);
      const pointer = await client.readContract({
        address: entry.registry,
        abi: registryAbi,
        functionName: "getResolver",
        args: [entry.label],
        blockNumber,
      });
      if (
        !isAddressEqual(
          nonzeroAddress(pointer, "lender resolver"),
          resolved.resolver,
        )
      )
        throw Error("The authoritative lender resolver changed.");
      return {
        entry,
        resolver: pointer,
        account: decodeFunctionResult({
          abi: profileAbi,
          functionName: "addr",
          args: [namehash(name)],
          data: resolved.results[0],
        }),
      };
    }),
  );
  if (
    !isAddressEqual(own.account, attacker) ||
    isAddressEqual(target.account, attacker) ||
    !isAddressEqual(own.entry.registry, target.entry.registry) ||
    isAddressEqual(own.resolver, target.resolver)
  )
    throw new Error(
      "The two lender identities and their resolvers must be distinct siblings.",
    );
  const [ownRoles, targetRoles, granted] = await Promise.all(
    [
      [own.resolver, 0n],
      [target.resolver, 0n],
      [target.resolver, noticeResource],
    ].map(([address, resource]) =>
      client.readContract({
        address: address as Address,
        abi: resolverAbi,
        functionName: "roles",
        args: [resource as bigint, attacker],
        blockNumber,
      }),
    ),
  );
  if (ownRoles !== editRoles || targetRoles !== 0n || granted !== 0n)
    throw Error("The current lender permission grants differ.");
  const edit = (name: string, address: Address) =>
    client.simulateContract({
      account: attacker,
      address,
      abi: resolverAbi,
      functionName: "setText",
      args: [dnsName(name), keys.notice, "permission probe"],
      blockNumber,
    });
  await edit(ownName, own.resolver);
  try {
    await edit(victim, target.resolver);
  } catch (error) {
    if (!noticeEditDenied(error, attacker)) throw error;
    await requireCanonical(client, head);
    return {
      attacker: ownName,
      victim,
      blocked: true,
      error: "EACUnauthorizedAccountRoles",
      mode: "eth_call simulation",
    };
  }
  throw new Error("Isolation failed: attacker can edit the victim resolver");
}
