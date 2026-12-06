import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  decodeAbiParameters,
  encodeAbiParameters,
  getAddress,
  hashTypedData,
  http,
  isAddressEqual,
  parseAbi,
  recoverTypedDataAddress,
  size,
  slice,
  type Address,
  type Hex,
  type LocalAccount,
} from "viem";
import { hederaTestnet } from "viem/chains";

export const hederaTestnetChainId = 296;
export const sepoliaChainId = 11155111;
export const erc1271Magic = "0x1626ba7e" as const;
export const hashioRpcUrl = "https://testnet.hashio.io/api";
const maxLifetimeSeconds = 2n * 365n * 86400n;
const zeroAddress = "0x0000000000000000000000000000000000000000";

export const consentDomain = (chainId: number) =>
  ({ name: "ENS Name Owned Accounts", version: "1", chainId }) as const;
export const consentTypes = {
  Consent: [
    { name: "node", type: "bytes32" },
    { name: "accountChainId", type: "uint256" },
    { name: "account", type: "address" },
    { name: "expiresAt", type: "uint256" },
  ],
} as const;

export const accountListKey = (accountChainId: number | bigint) =>
  `accounts[${accountChainId}]`;
export const accountProofKey = (
  accountChainId: number | bigint,
  account: Address,
) => `accounts[${accountChainId}][${account.toLowerCase()}]`;

export function encodeAccountList(accounts: readonly Address[]): Hex {
  return encodeAbiParameters(
    accounts.map(() => ({ type: "address" as const })),
    accounts,
  );
}

export function decodeAccountList(value: Hex): Address[] {
  const bytes = size(value);
  if (bytes === 0 || bytes % 32 !== 0)
    throw new Error("Malformed account list");
  const accounts: Address[] = [];
  for (let offset = 0; offset < bytes; offset += 32) {
    const word = slice(value, offset, offset + 32);
    if (BigInt(slice(word, 0, 12)) !== 0n)
      throw new Error("Malformed account list");
    accounts.push(getAddress(slice(word, 12)));
  }
  return accounts;
}

export function encodeConsentProof(expiresAt: bigint, signature: Hex): Hex {
  return encodeAbiParameters(
    [{ type: "uint256" }, { type: "bytes" }],
    [expiresAt, signature],
  );
}

export function decodeConsentProof(value: Hex): {
  expiresAt: bigint;
  signature: Hex;
} {
  let expiresAt: bigint;
  let signature: Hex;
  try {
    [expiresAt, signature] = decodeAbiParameters(
      [{ type: "uint256" }, { type: "bytes" }],
      value,
    );
  } catch {
    throw new Error("Malformed consent proof");
  }
  if (encodeConsentProof(expiresAt, signature) !== value.toLowerCase())
    throw new Error("Malformed consent proof");
  return { expiresAt, signature };
}

export type ConsentSigner = Pick<LocalAccount, "address" | "signTypedData">;

export async function signConsent(input: {
  signer: ConsentSigner;
  node: Hex;
  account: Address;
  accountChainId: number;
  expiresAt: bigint;
  recordsChainId?: number;
}): Promise<Hex> {
  if (!isAddressEqual(input.signer.address, input.account)) {
    throw new Error("The consent signer must be the listed account itself");
  }
  const signature = await input.signer.signTypedData({
    domain: consentDomain(input.recordsChainId ?? sepoliaChainId),
    types: consentTypes,
    primaryType: "Consent",
    message: {
      node: input.node,
      accountChainId: BigInt(input.accountChainId),
      account: input.account,
      expiresAt: input.expiresAt,
    },
  });
  return encodeConsentProof(input.expiresAt, signature);
}

export type AccountChainReader = {
  getCode(address: Address): Promise<Hex | undefined>;
  /** The four-byte return value, or null when the contract reverted. A provider failure must throw. */
  isValidSignature(
    address: Address,
    hash: Hex,
    signature: Hex,
  ): Promise<Hex | null>;
};

export type ConsentVerdict =
  | { status: "valid" }
  | { status: "missing" }
  | { status: "invalid"; reason: string };
const invalid = (reason: string): ConsentVerdict => ({
  status: "invalid",
  reason,
});

export async function verifyConsent(input: {
  node: Hex;
  account: Address;
  accountChainId: number;
  listing?: Hex;
  proof?: Hex;
  now: bigint;
  chain: AccountChainReader;
  recordsChainId?: number;
}): Promise<ConsentVerdict> {
  if (!input.listing || size(input.listing) === 0) return { status: "missing" };
  let listed: Address[];
  try {
    listed = decodeAccountList(input.listing);
  } catch {
    return invalid("The account list is malformed");
  }
  if (!listed.some((account) => isAddressEqual(account, input.account)))
    return { status: "missing" };
  if (!input.proof || size(input.proof) === 0) return { status: "missing" };
  let decoded: ReturnType<typeof decodeConsentProof>;
  try {
    decoded = decodeConsentProof(input.proof);
  } catch {
    return invalid("The consent proof is malformed");
  }
  const { expiresAt, signature } = decoded;
  if (expiresAt === 0n) return invalid("The consent has no expiry");
  if (size(signature) === 0) return invalid("The consent has no signature");
  if (input.now >= expiresAt) return invalid("The consent has expired");
  if (expiresAt > input.now + maxLifetimeSeconds)
    return invalid("The consent lasts longer than two years");
  const typed = {
    domain: consentDomain(input.recordsChainId ?? sepoliaChainId),
    types: consentTypes,
    primaryType: "Consent",
    message: {
      node: input.node,
      accountChainId: BigInt(input.accountChainId),
      account: input.account,
      expiresAt,
    },
  } as const;
  const code = await input.chain.getCode(input.account);
  if (code && code !== "0x") {
    const result = await input.chain.isValidSignature(
      input.account,
      hashTypedData(typed),
      signature,
    );
    return result !== null && result.toLowerCase() === erc1271Magic
      ? { status: "valid" }
      : invalid("The account contract rejected the consent");
  }
  let recovered: Address;
  try {
    recovered = await recoverTypedDataAddress({ ...typed, signature });
  } catch {
    return invalid("The consent signature is malformed");
  }
  return recovered !== zeroAddress && isAddressEqual(recovered, input.account)
    ? { status: "valid" }
    : invalid("The consent was not signed by the listed account");
}

const erc1271Abi = parseAbi([
  "function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)",
]);

export function createAccountChainReader(
  rpcUrl: string = hashioRpcUrl,
): AccountChainReader {
  const client = createPublicClient({
    chain: hederaTestnet,
    transport: http(rpcUrl, { retryCount: 0, timeout: 30_000 }),
  });
  return {
    getCode: (address) => client.getCode({ address }),
    async isValidSignature(address, hash, signature) {
      try {
        return await client.readContract({
          address,
          abi: erc1271Abi,
          functionName: "isValidSignature",
          args: [hash, signature],
        });
      } catch (error) {
        if (
          error instanceof BaseError &&
          error.walk((cause) => cause instanceof ContractFunctionRevertedError)
        )
          return null;
        throw error;
      }
    },
  };
}

