import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BaseError,
  RpcRequestError,
  createPublicClient,
  decodeFunctionData,
  encodeFunctionResult,
  http,
  type Hex,
} from "viem";
import { sepolia } from "viem/chains";
import type { Reader } from "../src/chain.js";
import { registrarAbi, registryAbi, universalAbi } from "../src/abis.js";
import { deployment, factoryDeploymentBlock } from "../src/deployment.js";
import { discoverAtBlock, discoverLenders } from "../src/index.js";

test("lender-local contract reverts remain isolated while a transport or unrelated RPC failure aborts discovery", async (t) => {
  const url = "https://resolver-fixture.invalid/",
    base = createPublicClient({
      chain: sepolia,
      transport: http(url, { retryCount: 0 }),
      ccipRead: false,
    });
  let code: number | null = 3,
    status = 200;
  t.mock.method(
    globalThis,
    "fetch",
    async (u: Parameters<typeof fetch>[0], init: RequestInit) => {
      assert.equal(String(u), url);
      if (code === null) return new Response("Unavailable", { status: 503 });
      return Response.json({
        jsonrpc: "2.0",
        id: JSON.parse(String(init.body)).id,
        error: {
          code,
          message:
            code === -32001 ? "unavailable history" : "execution reverted",
          data: "0x12345678",
        },
      }, { status });
    },
  );
  const client = {
    ...base,
    getChainId: async () => sepolia.id,
    getCode: async () => "0x01",
    getContractEvents: async ({ eventName }: { eventName: string }) =>
      eventName === "ProxyDeployed"
        ? [{ blockNumber: factoryDeploymentBlock }]
        : [{ args: { label: "alpha" } }, { args: { label: "beta" } }],
    readContract: async ({
      functionName,
      args,
    }: {
      functionName: string;
      args?: readonly unknown[];
    }) => {
      if (functionName === "isENSv2") return true;
      if (functionName === "ROOT_REGISTRY") return deployment.rootRegistry;
      if (functionName === "getState") return { status: 2 };
      if (functionName === "getResolver" && args?.[0] === "alpha")
        return "0x0000000000000000000000000000000000000000";
      return deployment.ethRegistry;
    },
  } as unknown as Reader;
  for (code of [3, -32000, -32603]) {
    const result = await discoverAtBlock(
      client,
      "directory.eth",
      factoryDeploymentBlock,
    );
    assert.deepEqual(
      result.rejected.map((r) => r.name),
      ["alpha.directory.eth", "beta.directory.eth"],
    );
  }
  for (code of [null, -32001])
    await assert.rejects(
      discoverAtBlock(client, "directory.eth", factoryDeploymentBlock),
      /503|unavailable history/i,
    );
  code = 3;
  for (status of [401, 403, 429, 503])
    await assert.rejects(
      discoverAtBlock(client, "directory.eth", factoryDeploymentBlock),
      (error: unknown) => error instanceof BaseError &&
        Boolean(error.walk(cause => cause instanceof RpcRequestError && cause.status === status && cause.code === 3)),
    );
});

test("generic discovery retries only genuine missing headers and requires the canonical mined height and hash", async (t) => {
  const url = "https://discovery-fixture.invalid/";
  const number = "0x" + (factoryDeploymentBlock - 1n).toString(16);
  const hash = ("0x" + "12".repeat(32)) as Hex;
  let mode = "",
    heads = 0,
    rechecks = 0,
    codeReads = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: Parameters<typeof fetch>[0], init: RequestInit) => {
      assert.equal(String(input), url);
      const { id, method, params } = JSON.parse(String(init.body));
      const ok = (result: unknown) =>
        Response.json({ jsonrpc: "2.0", id, result });
      if (method === "eth_getBlockByNumber") {
        if (params[0] === "latest") heads++;
        if (params[0] !== "latest") {
          rechecks++;
          if (mode === "other RPC error and missing header") return ok(null);
          if (mode === "other RPC error and changed header" || (mode === "orphaned contract revert" && heads === 1))
            return ok({ number, hash: "0x" + "34".repeat(32), transactions: [] });
        }
        return ok({
          number:
            mode === "wrong recheck height" && params[0] !== "latest"
              ? "0x1"
              : number,
          hash: mode === "missing hashes" ? null : hash,
          transactions: [],
        });
      }
      if (method === "eth_chainId") return ok("0xaa36a7");
      if (method === "eth_getCode") {
        codeReads++;
        if (
          mode === "persistent header lag" ||
          (mode === "temporary header lag" && codeReads === 1) ||
          mode.startsWith("other RPC error")
        )
          return Response.json({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32000,
              message:
                mode.startsWith("other RPC error")
                  ? "invalid historic request"
                  : "header not found",
            },
          });
        return ok("0x01");
      }
      assert.equal(method, "eth_call");
      const call = decodeFunctionData({
        abi: [...registryAbi, ...universalAbi, ...registrarAbi],
        data: params[0].data,
      });
      switch (call.functionName) {
        case "isENSv2":
          if (mode === "orphaned contract revert" && heads === 1)
            return Response.json({ jsonrpc: "2.0", id, error: { code: 3, message: "execution reverted", data: "0x" } });
          return ok(
            encodeFunctionResult({
              abi: universalAbi,
              functionName: "isENSv2",
              result: true,
            }),
          );
        case "ROOT_REGISTRY":
          return ok(
            encodeFunctionResult({
              abi: universalAbi,
              functionName: "ROOT_REGISTRY",
              result: deployment.rootRegistry,
            }),
          );
        case "ETH_REGISTRY":
          return ok(
            encodeFunctionResult({
              abi: registrarAbi,
              functionName: "ETH_REGISTRY",
              result: deployment.ethRegistry,
            }),
          );
        case "getSubregistry":
          return ok(
            encodeFunctionResult({
              abi: registryAbi,
              functionName: "getSubregistry",
              result: deployment.ethRegistry,
            }),
          );
        case "getState":
          return ok(
            encodeFunctionResult({
              abi: registryAbi,
              functionName: "getState",
              result: {
                status: 2,
                expiry: 100n,
                latestOwner: deployment.ethRegistry,
                tokenId: 1n,
                resource: 1n,
              },
            }),
          );
        default:
          return assert.fail("Unexpected fixture call " + call.functionName);
      }
    },
  );
  for (const [scenario, message, expectedHeads, expectedCodeReads] of [
    ["temporary header lag", /not deployed by the pinned/, 2, 2],
    ["persistent header lag", /snapshot/i, 3, 3],
    ["other RPC error", /invalid historic request/, 1, 1],
    ["other RPC error and changed header", /invalid historic request/, 1, 1],
    ["other RPC error and missing header", /invalid historic request/, 1, 1],
    ["orphaned contract revert", /not deployed by the pinned/, 2, 1],
    ["missing hashes", /snapshot/i, 3, 0],
    ["wrong recheck height", /snapshot/i, 3, 3],
  ] as const) {
    mode = scenario;
    heads = 0;
    rechecks = 0;
    codeReads = 0;
    await assert.rejects(
      discoverLenders("directory.eth", { rpcUrl: url }),
      message,
    );
    assert.equal(heads, expectedHeads, mode);
    assert.equal(codeReads, expectedCodeReads, mode);
    if (mode.startsWith("other RPC error")) assert.equal(rechecks, 0, mode);
  }
});
