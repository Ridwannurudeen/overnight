import { existsSync, readFileSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BaseError, createWalletClient, encodeFunctionData, http, isHex, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { tokenAbi } from "../src/abis.js";
import { createLender, proveIsolation, quoteParent, reader, registerParent, send, setLenderRecords, verifyDeployment, type Writer } from "../src/chain.js";
import { deployment } from "../src/deployment.js";
import { discoverLenders } from "../src/index.js";
import { endpointProtocols, nonzeroAddress, textRecords, type LenderRecords } from "../src/records.js";

const envPath = fileURLToPath(new URL("../.env", import.meta.url));
if (existsSync(envPath)) loadEnvFile(envPath);

const command = process.argv[2];
const { values } = parseArgs({ args: process.argv.slice(3), options: {
  parent: { type: "string" }, name: { type: "string" }, label: { type: "string" },
  account: { type: "string" }, records: { type: "string" }, victim: { type: "string" },
  amount: { type: "string" }, rpc: { type: "string" }, broadcast: { type: "boolean", default: false },
} });

function required(field: keyof typeof values): string {
  const value = values[field];
  if (typeof value !== "string" || !value) throw new Error(`Pass --${field}`);
  return value;
}

function recordsFile(): LenderRecords {
  const value: unknown = JSON.parse(readFileSync(required("records"), "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a lender records JSON object");
  const data = value as Record<string, unknown>;
  for (const field of ["rateBps", "haircutBps", "liquidationThresholdBps", "maxTermDays"]) if (typeof data[field] !== "number") throw new Error(`${field} must be a JSON number`);
  for (const field of ["repaymentPreference", "hederaAccountId", "lendingContract", "notice", "agentContext"]) if (typeof data[field] !== "string") throw new Error(`${field} must be a string`);
  if (typeof data.maxPrincipalCents !== "string" || !/^[1-9]\d{0,29}$/.test(data.maxPrincipalCents)) throw new Error("maxPrincipalCents must be a positive decimal string of at most 30 digits");
  if (data.agentEndpoints !== undefined) {
    if (!data.agentEndpoints || typeof data.agentEndpoints !== "object" || Array.isArray(data.agentEndpoints)) throw new Error("agentEndpoints must be an object");
    for (const [protocol, endpoint] of Object.entries(data.agentEndpoints)) {
      if (!(endpointProtocols as readonly string[]).includes(protocol) || typeof endpoint !== "string") throw new Error("Use string a2a, mcp or web agent endpoints");
    }
  }
  if (data.callFloorBps !== undefined && typeof data.callFloorBps !== "number") throw new Error("callFloorBps must be a JSON number");
  const records = { ...data, callFloorBps: data.callFloorBps ?? data.liquidationThresholdBps, maxPrincipalCents: BigInt(data.maxPrincipalCents) } as unknown as LenderRecords;
  textRecords(records);
  return records;
}

async function main() {
  const client = reader(values.rpc);
  if (command === "discover") return discoverLenders(required("parent"), { rpcUrl: values.rpc });
  if (command === "quote") return quoteParent(client, required("parent"));
  if (command === "prove-isolation") return proveIsolation(client, nonzeroAddress(required("account"), "attacker account"), required("name"), required("victim"));
  if (!["register", "create", "set", "mint-test-token"].includes(command)) throw new Error("Commands: quote, register, create, set, discover, prove-isolation, mint-test-token");
  if (!values.broadcast) throw new Error("Writes require --broadcast. This sends transactions to the selected RPC; use a local fork for testing.");
  const key = process.env.SEPOLIA_PRIVATE_KEY;
  if (!key || !isHex(key) || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("Set SEPOLIA_PRIVATE_KEY in packages/ens/.env");
  const wallet: Writer = createWalletClient({ chain: sepolia, transport: http(values.rpc ?? process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com"), account: privateKeyToAccount(key) });
  await verifyDeployment(client);
  if (command === "register") return registerParent(client, wallet, required("parent"));
  if (command === "create") return createLender(client, wallet, required("parent"), required("label"), nonzeroAddress(required("account"), "lender account"), recordsFile());
  if (command === "set") {
    const receipt = await setLenderRecords(client, wallet, required("name"), recordsFile());
    return { transactionHash: receipt.transactionHash };
  }
  const amount = required("amount");
  if (!/^[1-9]\d*$/.test(amount)) throw new Error("--amount must be positive raw token units");
  const receipt = await send(client, wallet, deployment.paymentToken as Address, encodeFunctionData({ abi: tokenAbi, functionName: "mint", args: [wallet.account.address, BigInt(amount)] }));
  return { transactionHash: receipt.transactionHash };
}

main().then(result => console.log(JSON.stringify(result, (_, value: unknown) => typeof value === "bigint" ? value.toString() : value, 2))).catch((error: unknown) => {
  console.error(error instanceof BaseError ? error.shortMessage : error instanceof Error ? error.message : "Command failed");
  process.exitCode = 1;
});
