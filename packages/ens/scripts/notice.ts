import {
  createWalletClient,
  http,
  isAddress,
  isAddressEqual,
  isHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { publishNotice, reader, verifyDeployment } from "../src/chain.js";
import { discoverLenders } from "../src/index.js";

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
  const { parent, name, notice, market, address } = payload;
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
  const lender = (await discoverLenders(parent)).lenders.find(
    (l) => l.name === name,
  );
  if (
    !lender ||
    !isAddressEqual(lender.account, account.address) ||
    !isAddressEqual(address, account.address) ||
    !isAddressEqual(lender.lendingContract, market)
  )
    throw Error("Lender identity mismatch");
  if (lender.notice === notice) {
    process.stdout.write("unchanged");
    return;
  }
  const wallet = createWalletClient({
    account,
    chain: sepolia,
    transport: http(
      process.env.SEPOLIA_RPC_URL ??
        "https://ethereum-sepolia-rpc.publicnode.com",
    ),
  });
  const receipt = await publishNotice(client, wallet, name, lender.resolver, market, notice);
  process.stdout.write(receipt.transactionHash);
}
main().catch(() => {
  process.stderr.write("ENS notice was not confirmed.\n");
  process.exitCode = 1;
});
