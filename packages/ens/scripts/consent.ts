import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createWalletClient,
  http,
  isAddressEqual,
  isHex,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { reader, verifyDeployment } from "../src/chain.js";
import {
  publishConsent,
  type ConsentCheckpoint,
} from "../src/consent-chain.js";
import {
  ContractAccountError,
  createAccountChainReader,
  hederaTestnetChainId,
  signConsent,
} from "../src/consent.js";
import { discoverLenders } from "../src/index.js";
import { readPrivateFile, writePrivateFile } from "../src/private-file.js";
import { claimWriter } from "../src/registration.js";
import { namehash } from "viem/ens";

async function main() {
  if (process.env.OVERNIGHT_TESTNET_GO !== "yes")
    throw Error("Signing disabled");
  const key = process.env.SEPOLIA_PRIVATE_KEY;
  if (!key || !isHex(key) || key.length !== 66) throw Error("Missing lender");
  const chunks: Buffer[] = [];
  let count = 0;
  for await (const input of process.stdin) {
    const bytes = Buffer.from(input);
    count += bytes.byteLength;
    if (count > 4096) throw Error("Invalid input");
    chunks.push(bytes);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object") throw Error("Invalid input");
  const { parent, name, expiresAt } = value as Record<string, unknown>;
  if (
    typeof parent !== "string" ||
    typeof name !== "string" ||
    !name.endsWith("." + parent) ||
    typeof expiresAt !== "string" ||
    !/^[1-9][0-9]{9}$/.test(expiresAt)
  )
    throw Error("Invalid consent request");
  const client = reader();
  await verifyDeployment(client);
  const signer = privateKeyToAccount(key as Hex);
  const lender = (await discoverLenders(parent)).lenders.find(
    (row) => row.name === name,
  );
  if (!lender || !isAddressEqual(lender.account, signer.address))
    throw Error("Lender identity mismatch");
  const proof = await signConsent({
    signer,
    node: namehash(name),
    account: lender.account,
    accountChainId: hederaTestnetChainId,
    expiresAt: BigInt(expiresAt),
  });
  const wallet = createWalletClient({
    account: signer,
    chain: sepolia,
    transport: http(
      process.env.SEPOLIA_RPC_URL ??
        "https://ethereum-sepolia-rpc.publicnode.com",
    ),
  });
  const directory = dirname(
    fileURLToPath(new URL("../package.json", import.meta.url)),
  );
  const filename = ".register-consent-" + name.split(".")[0] + ".json",
    file = join(directory, filename);
  const claim = claimWriter(directory, filename);
  try {
    const receipt = await publishConsent(
      client,
      wallet,
      { name, resolver: lender.resolver, account: lender.account, proof },
      {
        read: () =>
          existsSync(file)
            ? (JSON.parse(readPrivateFile(file)) as ConsentCheckpoint)
            : undefined,
        save: (checkpoint) =>
          writePrivateFile(file, JSON.stringify(checkpoint)),
      },
      createAccountChainReader(),
      async () => {
        if (process.env.OVERNIGHT_TESTNET_GO !== "yes")
          throw Error("Signing disabled");
      },
    );
    process.stdout.write(receipt.transactionHash);
  } finally {
    rmSync(claim, { force: true });
  }
}
main().catch((error: unknown) => {
  if (error instanceof ContractAccountError) {
    process.stderr.write(
      `CONTRACT_ACCOUNT account=${error.account} block=${error.observation.blockNumber} code=${error.observation.code} isValidSignature=${error.verdict ?? "reverted"}\n`,
    );
  } else {
    process.stderr.write("ENS consent was not confirmed.\n");
  }
  process.exitCode = 1;
});
