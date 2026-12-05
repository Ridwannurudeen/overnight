import type { Entity } from "../repo/desk";
import { type Context, deploymentArtifact, getLedger, put, transact } from "./ledger";
import { DEMO } from "./params";
import { sequence } from "./store";
import {
  type Address,
  type Hex,
  bytesToHex,
  encodeDeployData,
  hexToBytes,
  isAddressEqual,
  keccak256,
  toHex,
} from "viem";

const face = 100_000_000_000n;
export function verifyFeedRuntime(code: Hex, expectedFace: bigint, day: bigint) {
  const bytes = hexToBytes(code);
  if (bytes.length !== 3155) throw Error("Unexpected BillPriceFeed runtime length.");
  for (const [value, offsets] of [
    [expectedFace, [966, 1310]],
    [day, [885, 1010]],
  ] as const) {
    const word = toHex(value, { size: 32 });
    for (const at of offsets) {
      if (bytesToHex(bytes.subarray(at, at + 32)) !== word)
        throw Error("BillPriceFeed runtime immutable differs from its constructor.");
      bytes.fill(0, at, at + 32);
    }
  }
  if (keccak256(bytes) !== "0xf238fbe9946fbfe66bb08a1c0786e3dea48772547a2c7b575a6386fc65540017")
    throw Error("BillPriceFeed runtime differs from its deployed bytecode pin.");
}
export async function verifiedDeployment(
  ctx: Context,
  contract: "feed" | "market",
  args: readonly (bigint | Address)[],
): Promise<Entity> {
  const ledger = getLedger(ctx),
    artifact = deploymentArtifact(contract),
    owner = ctx.operator.account.address;
  const dataHash = keccak256(encodeDeployData({ ...artifact, args }));
  const id = contract === "feed" ? "setup/deploy-feed" : "setup/deploy";
  const intent = ctx.store.deployments[contract],
    existing = ctx.store[contract];
  if (
    intent &&
    (!isAddressEqual(intent.from, owner) ||
      intent.dataHash !== dataHash ||
      JSON.stringify(intent.args) !== JSON.stringify(args.map(String)))
  )
    throw Error("Deployment is bound to different constructor inputs or operator.");
  if ((existing || ctx.store.transactions[id]?.length) && !intent)
    throw Error("Earlier deployment lacks a matching immutable intent. Reconcile it before preparing.");
  if (existing && ctx.store.transactions[id]?.at(-1)?.state !== "success")
    throw Error("Saved deployment has no confirmed receipt.");
  if (!intent)
    put(ctx, () => {
      ctx.store.deployments[contract] = { from: owner, dataHash, args: args.map(String) };
    });
  const receipt = await transact(ctx, ledger, id, { kind: "deploy", contract, signer: "operator", args });
  const proof = await ledger.deployment(receipt.hash);
  if (
    !receipt.contractAddress ||
    !isAddressEqual(proof.address, receipt.contractAddress) ||
    !isAddressEqual(proof.from, owner) ||
    proof.dataHash !== dataHash ||
    (existing && !isAddressEqual(existing.address, proof.address))
  )
    throw Error("Confirmed deployment does not match its recorded address, operator and constructor.");
  if (contract === "feed") {
    if (isAddressEqual(proof.address, ctx.desk.feed.address)) throw Error("Overnight requires its own price feed.");
    verifyFeedRuntime(proof.code, face, DEMO.secondsPerDay);
  }
  const names =
    contract === "feed"
      ? ["faceValue", "maturityTimestamp", "secondsPerDay", "discountRateBps", "owner", "pinnedUpdatedAt", "decimals"]
      : [
          "bill",
          "stablecoinProxy",
          "cash",
          "feed",
          "maxPriceAge",
          "graceSeconds",
          "secondsPerDay",
          "minNoticeSeconds",
          "feedDecimals",
          "cashScale",
        ];
  const expected = contract === "feed" ? [...args, 0n, 8] : [...args, 8, DEMO.cashScale];
  const values = await Promise.all(names.map(name => ledger.read(proof.address, artifact.abi, name, [], proof.block)));
  if (
    values.some((v, i) =>
      typeof v === "string" && typeof expected[i] === "string"
        ? v.toLowerCase() !== String(expected[i]).toLowerCase()
        : v !== expected[i],
    )
  )
    throw Error("Deployed contract getter differs from its confirmed constructor or price units.");
  const contractId = await ledger.entity("contracts", proof.address);
  if (!contractId || !/^\d+\.\d+\.\d+$/.test(contractId) || (existing && existing.contractId !== contractId))
    throw Error("Deployment has no matching confirmed Mirror contract ID.");
  const final = await ledger.deployment(receipt.hash);
  if (
    final.block !== proof.block ||
    final.blockHash !== proof.blockHash ||
    final.code !== proof.code ||
    final.dataHash !== proof.dataHash ||
    !isAddressEqual(final.address, proof.address) ||
    !isAddressEqual(final.from, proof.from)
  )
    throw Error("The canonical deployment proof changed during verification.");
  const entity = { address: proof.address, contractId };
  if (!existing)
    put(ctx, () => {
      ctx.store[contract] = entity;
    });
  return entity;
}
export async function deployFeed(ctx: Context): Promise<Entity> {
  return sequence(ctx.store, async () => {
    const ledger = getLedger(ctx);
    await ledger.guard();
    const prep = ctx.store.preparation;
    if (!prep?.calibration.selected) throw Error("Complete notice calibration before deploying the Overnight feed.");
    if (!prep.maturity) {
      const now = (await ledger.block()).timestamp;
      put(ctx, () => {
        prep.maturity = String(now + DEMO.billDays * DEMO.secondsPerDay);
      });
    }
    return verifiedDeployment(ctx, "feed", [
      face,
      BigInt(prep.maturity!),
      DEMO.secondsPerDay,
      DEMO.discountRateBps,
      ctx.operator.account.address,
    ]);
  });
}
