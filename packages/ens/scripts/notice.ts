import {
  createWalletClient,
  http,
  isAddress,
  isAddressEqual,
  isHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import {
  publishNotice,
  publishRunNotice,
  reader,
  verifyDeployment,
  type NoticeCheckpoint,
} from "../src/chain.js";
import { discoverLenders } from "../src/index.js";
import { readPrivateFile, writePrivateFile } from "../src/private-file.js";
import { claimWriter } from "../src/registration.js";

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
    if (count > 32768) throw Error("Invalid input");
    chunks.push(bytes);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object") throw Error("Invalid input");
  const payload = value as Record<string, unknown>;
  const { parent, name, notice, market, address, runId, resolver, verifyOnly } =
    payload;
  if (
    typeof parent !== "string" ||
    typeof name !== "string" ||
    typeof notice !== "string" ||
    !notice.trim() ||
    Buffer.byteLength(notice, "utf8") > 2000 ||
    typeof market !== "string" ||
    !isAddress(market) ||
    typeof address !== "string" ||
    !isAddress(address)
  )
    throw Error("Invalid notice");
  const client = reader();
  await verifyDeployment(client);
  const account = privateKeyToAccount(key);
  if (!isAddressEqual(address, account.address))
    throw Error("Lender identity mismatch");
  const currentLender = async () => {
    const lender = (await discoverLenders(parent)).lenders.find(
      (l) => l.name === name,
    );
    if (
      !lender ||
      !isAddressEqual(lender.account, address) ||
      !isAddressEqual(lender.lendingContract, market)
    )
      throw Error("Lender identity mismatch");
    return lender;
  };
  const wallet = createWalletClient({
    account,
    chain: sepolia,
    transport: http(
      process.env.SEPOLIA_RPC_URL ??
        "https://ethereum-sepolia-rpc.publicnode.com",
    ),
  });
  if (runId !== undefined) {
    if (
      typeof runId !== "string" ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(runId) ||
      typeof resolver !== "string" ||
      !isAddress(resolver) ||
      typeof verifyOnly !== "boolean" ||
      name !== "alpha." + parent
    )
      throw Error("Invalid run notice identity");
    const directory = dirname(
      fileURLToPath(new URL("../package.json", import.meta.url)),
    );
    const filename = ".register-notice-" + runId + ".json",
      file = join(directory, filename);
    const claim = claimWriter(directory, filename);
    try {
      const receipt = await publishRunNotice(
        client,
        wallet,
        { runId, name, notice, resolver, market },
        {
          read: () =>
            existsSync(file)
              ? (JSON.parse(readPrivateFile(file)) as NoticeCheckpoint)
              : undefined,
          save: (checkpoint) =>
            writePrivateFile(file, JSON.stringify(checkpoint)),
        },
        async () => {
          if (!isAddressEqual((await currentLender()).resolver, resolver))
            throw Error("The authenticated resolver changed");
        },
        verifyOnly,
      );
      process.stdout.write(receipt.transactionHash);
    } finally {
      rmSync(claim, { force: true });
    }
    return;
  }
  const lender = await currentLender();
  if (lender.notice === notice) {
    process.stdout.write("unchanged");
    return;
  }
  const receipt = await publishNotice(
    client,
    wallet,
    name,
    lender.resolver,
    market,
    notice,
  );
  process.stdout.write(receipt.transactionHash);
}
main().catch(() => {
  process.stderr.write("ENS notice was not confirmed.\n");
  process.exitCode = 1;
});
import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
