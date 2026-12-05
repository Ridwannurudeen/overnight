import { verifyFeedRuntime } from "./feed";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { type Hex, bytesToHex, hexToBytes, toHex } from "viem";

test("the installed feed runtime is pinned outside its compiler immutable words, and each word matches its constructor", () => {
  const artifact = JSON.parse(readFileSync(resolve("../foundry/out/BillPriceFeed.sol/BillPriceFeed.json"), "utf8"));
  const bytes = hexToBytes(artifact.deployedBytecode.object as Hex);
  const face = 100_000_000_000n,
    day = 60n;
  for (const [id, n] of [
    ["22", face],
    ["24", day],
  ] as const)
    for (const ref of artifact.deployedBytecode.immutableReferences[id])
      bytes.set(hexToBytes(toHex(n, { size: ref.length })), ref.start);
  assert.doesNotThrow(() => verifyFeedRuntime(bytesToHex(bytes), face, day));
  assert.throws(() => verifyFeedRuntime(bytesToHex(bytes), face, 59n), /immutable|runtime/);
  const offset = artifact.deployedBytecode.immutableReferences["22"][0].start;
  bytes[offset] ^= 1;
  assert.throws(() => verifyFeedRuntime(bytesToHex(bytes), face, day), /immutable|runtime/);
  bytes[offset] ^= 1;
  bytes[0] ^= 1;
  assert.throws(() => verifyFeedRuntime(bytesToHex(bytes), face, day), /pin|runtime/);
});
