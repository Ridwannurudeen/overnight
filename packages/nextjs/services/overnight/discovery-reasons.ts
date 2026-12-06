import { endpointProtocols, keys } from "../../../ens/src/records";

const directoryReasons = new Set([
  "Beta ENS and Hedera account identities could not be verified.",
  "Noncanonical lender label",
  "Lender is outside the parent subregistry",
  "Name resolves through an unexpected resolver",
  "Incomplete resolver response",
  "Missing explicit Hedera testnet lending contract address record",
  "Empty resolver response",
  "Resolver response exceeds 16384 bytes",
  "Expected an ENS .eth name",
  "Missing or malformed lender ETH address",
  "Missing or malformed Hedera testnet lending contract address record (coin type 2147483944)",
  "Missing or malformed Hedera account address record (coin type 3030)",
  "hederaAccountId must be a canonical numeric shard.realm.account",
  "hederaAccountId is outside the supported numeric range",
]);
const fields = [...Object.values(keys), ...endpointProtocols.map(p => "agent-endpoint[" + p + "]")];
for (const field of fields)
  for (const prefix of [
    "Missing required text record",
    "Invalid UTF-8 in text record",
    "Malformed unsigned integer",
    "Out-of-range integer",
    "Malformed endpoint URL",
    "Unsupported endpoint URL",
    "Endpoint exceeds 512 bytes",
    ...[30, 200, 1000, 2000].map(n => "Text record exceeds " + n + " bytes"),
  ])
    directoryReasons.add(prefix + ": " + field);

export function safeDiscoveryRejection({ name, reason }: { name: string; reason: string }): {
  name: string;
  reason: string;
} {
  return {
    name,
    reason:
      directoryReasons.has(reason) || reason === "Name is not registered or has expired: " + name
        ? reason
        : "discovery-rejected",
  };
}
