import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import {
  BaseError, createPublicClient, createTestClient, createWalletClient, decodeFunctionData, decodeFunctionResult, encodeAbiParameters, encodeErrorResult,
  encodeFunctionData, encodeFunctionResult, ExecutionRevertedError, http, isAddressEqual, keccak256, padHex, parseEther, parseTransaction, toHex, TransactionNotFoundError, zeroAddress, zeroHash, type Address, type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { labelhash } from "viem/ens";
import { registrarAbi, registryAbi, resolverAbi, tokenAbi, factoryAbi, universalAbi } from "../src/abis.js";
import { allRoles, createLender, dnsName, editRoles, proveIsolation, publishNotice, quoteParent, reader, registerParent, send, setLenderRecords, verifyDeployment, type Writer } from "../src/chain.js";
import { deployment } from "../src/deployment.js";
import { discoverLenders } from "../src/index.js";
import { readPrivateFile, writePrivateFile } from "../src/private-file.js";
import { keys, type LenderRecords } from "../src/records.js";

test("ENSv2 Sepolia fork: registration, enumeration, validation and EAC isolation", { timeout: 300000 }, async t => {
  if (existsSync(".fork-evidence.json")) unlinkSync(".fork-evidence.json");
  const portServer = createServer();
  portServer.listen(0, "127.0.0.1");
  await once(portServer, "listening");
  const address = portServer.address();
  assert(address && typeof address === "object");
  const port = address.port;
  await new Promise<void>((resolve, reject) => portServer.close(error => error ? reject(error) : resolve()));
  const forkRpcUrl = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
  const forkBlock = process.env.SEPOLIA_FORK_BLOCK ? BigInt(process.env.SEPOLIA_FORK_BLOCK) : await reader(forkRpcUrl).getBlockNumber();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const anvil = spawn(process.env.ANVIL_PATH ?? join(homedir(), ".foundry", "bin", process.platform === "win32" ? "anvil.exe" : "anvil"), [
    "--fork-url", forkRpcUrl,
    "--fork-block-number", String(forkBlock), "--chain-id", "11155111", "--port", String(port),
    "--host", "127.0.0.1", "--accounts", "0", "--quiet", "--no-storage-caching",
  ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  // Keep only known diagnostic tokens: Anvil may include upstream credentials and signed payloads in its errors.
  const stderr: string[] = [];
  anvil.stderr.on("data", (chunk: Buffer) => {
    const tokens = chunk.subarray(0, 20480).toString("utf8").toLowerCase().match(/\b(?:timeout|timed out|connection reset|connection refused|rate limit|429|401|403|502|503|504|insufficient funds|nonce|fee|reverted|panic|database|fork|upstream)\b|-(?:32000|32603)\b/g);
    if (stderr.length === 8) stderr.shift();
    stderr.push([...new Set(tokens)].join(",") || "unclassified");
  });
  let isolation: { stage: string; since: number; address: Address } | undefined;
  let attackHash: Hex;
  let diagnostic: Promise<void> | undefined;
  function reportIsolation() {
    if (!isolation || diagnostic) return diagnostic;
    const { stage, since, address } = isolation;
    const hash = /^0x[0-9a-f]{64}$/i.test(attackHash ?? "") ? attackHash : undefined;
    process.stderr.write(`ENS fork block ${forkBlock} | isolation ${stage} | elapsed ${Date.now() - since} ms | transaction ${hash ?? "not returned"}\n`);
    const local = createPublicClient({ chain: sepolia, transport: http(rpcUrl, { retryCount: 0, timeout: 1500 }) });
    diagnostic = Promise.all([
      local.getBlockNumber({ cacheTime: 0 }).then(String, () => "unavailable"),
      ...(["latest", "pending"] as const).map(blockTag => local.getTransactionCount({ address, blockTag }).then(String, () => "unavailable")),
      hash ? local.getTransaction({ hash }).then(tx => tx.blockNumber === null ? "pending" : "mined@" + tx.blockNumber, () => "unavailable") : "no hash",
      hash ? local.getTransactionReceipt({ hash }).then(r => r.status + "@" + r.blockNumber, () => "unavailable") : "no hash",
    ]).then(([head, latest, pending, tx, receipt]) => {
      process.stderr.write(`ENS fork head ${head} | nonces latest ${latest}, pending ${pending} | tx ${tx} | receipt ${receipt} | Anvil stderr signals ${stderr.join(" / ") || "none"}\n`);
    });
    return diagnostic;
  }
  t.signal.addEventListener("abort", () => { void reportIsolation(); }, { once: true });
  let spawnError: Error | undefined;
  anvil.on("error", error => { spawnError = error; });
  t.after(async () => {
    try { await reportIsolation(); } finally {
      if (anvil.exitCode === null && anvil.pid) {
        const exited = once(anvil, "exit");
        anvil.kill();
        await exited;
      }
    }
  });
  const client = reader(rpcUrl);
  const fork = createTestClient({ chain: sepolia, mode: "anvil", transport: http(rpcUrl) });
  const readyBy = Date.now() + 45000;
  for (;;) {
    if (spawnError) throw spawnError;
    if (anvil.exitCode !== null) throw new Error(`Anvil exited before readiness (code ${anvil.exitCode})`);
    try { await client.getChainId(); break; } catch (error) {
      if (Date.now() >= readyBy) throw error;
      await setTimeout(200);
    }
  }
  assert.equal(await client.getBlockNumber(), forkBlock);
  const ownerKey = generatePrivateKey();
  const accounts = [ownerKey, ...Array.from({ length: 3 }, () => generatePrivateKey())].map(key => privateKeyToAccount(key));
  const wallets: Writer[] = accounts.map(account => createWalletClient({ chain: sepolia, transport: http(rpcUrl), account }));
  const [owner, lenderA, lenderB, lenderC] = wallets;
  let scenarios = 0;
  let passedScenarios = 0;
  const scenario = (name: string, run: () => Promise<void>) => {
    scenarios++;
    return t.test(name, async () => { await run(); passedScenarios++; });
  };
  const runCli = (args: string[]) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/cli.ts", ...args, "--rpc", rpcUrl], {
      env: { ...process.env, SEPOLIA_PRIVATE_KEY: "" },
      encoding: "utf8", windowsHide: true, timeout: 20000,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as unknown;
  };
  for (const account of accounts) await fork.setBalance({ address: account.address, value: parseEther("10") });
  const parent = `overnight-fork-${Date.now()}.eth`;
  const checkpoint = `.register-${parent.slice(0, -4)}.json`;
  t.after(() => { if (existsSync(checkpoint)) unlinkSync(checkpoint); });
  const options = { rpcUrl };
  const records: LenderRecords = {
    rateBps: 450, haircutBps: 2000, liquidationThresholdBps: 9900, maxPrincipalCents: 10000000n, maxTermDays: 30,
    repaymentPreference: "USDC on Hedera testnet", hederaAccountId: "0.0.123456",
    lendingContract: "0x0000000000000000000000000000000000001234",
    notice: "Fork fixture; Hedera deployment is not asserted", agentContext: "Treasury bill lender fork fixture",
    agentEndpoints: { a2a: "https://example.com/a2a" },
  };
  await verifyDeployment(client);
  const quote = await quoteParent(client, parent);
  await send(client, owner, deployment.paymentToken, encodeFunctionData({ abi: tokenAbi, functionName: "mint", args: [owner.account.address, quote.total] }));
  const directory = await registerParent(client, owner, parent, async seconds => {
    await fork.increaseTime({ seconds });
    await fork.mine({ blocks: 1 });
  });
  const a = await createLender(client, owner, parent, "alpha", lenderA.account.address, records);
  const b = await createLender(client, owner, parent, "beta", lenderB.account.address, { ...records, rateBps: 600 });
  const setupHead = await client.getBlockNumber();

  await scenario("official registrar commit/reveal and lender records resolve through the active Universal Resolver", async () => {
    const state = await client.readContract({ address: deployment.ethRegistry, abi: registryAbi, functionName: "getState", args: [BigInt(labelhash(parent.split(".")[0]))] });
    assert.equal(state.status, 2);
    assert(isAddressEqual(state.latestOwner, owner.account.address));
    const result = await discoverLenders(parent, options);
    assert.deepEqual(result.rejected, []);
    assert.deepEqual(result.lenders.map(l => l.name), [a.name, b.name]);
    assert.equal(result.lenders[0].maxPrincipalCents, records.maxPrincipalCents);
    assert.equal(result.lenders[0].liquidationThresholdBps, records.liquidationThresholdBps);
    assert.equal(result.lenders[0].hederaAccountId, records.hederaAccountId);
    assert.equal(result.lenders[0].lendingContract.toLowerCase(), records.lendingContract.toLowerCase());
    assert.deepEqual(result.lenders[0].agentEndpoints, records.agentEndpoints);
    assert.equal(result.lenders[1].rateBps, 600);
  });

  type RpcRequest = { method: string; params: [string | { to: Address; data: Hex }] };
  type RpcReply = { id: number; jsonrpc: string; result?: unknown; error?: { code: number; message: string; data: Hex } };
  async function withRpcFixture(change: (request: RpcRequest, reply: RpcReply) => void, check: () => Promise<void>) {
    const original = globalThis.fetch;
    let outside = 0;
    const mock = t.mock.method(globalThis, "fetch", async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(url) !== new URL(rpcUrl).href) { outside++; throw new Error("Fixture refused a non-fork URL"); }
      const response = await original(url, init);
      if (!init || typeof init.body !== "string") return response;
      const request: RpcRequest = JSON.parse(init.body);
      const reply = await response.json() as RpcReply;
      if ("result" in reply) change(request, reply);
      return Response.json(reply, { status: response.status });
    });
    try { await check(); } finally { mock.mock.restore(); }
    assert.equal(outside, 0, "Discovery must use only the configured RPC");
  }
  async function withAlphaReply(change: (reply: RpcReply) => void, check: () => Promise<void>) {
    let changed = 0;
    await withRpcFixture((req, reply) => {
      const call = req.params?.[0];
      if (req.method !== "eth_call" || typeof call !== "object" || !isAddressEqual(call.to, deployment.universalResolver)
          || !call.data.includes(dnsName(a.name).slice(2))) return;
      changed++;
      change(reply);
    }, check);
    assert.equal(changed, 1, "The fixture must change exactly one lender's resolver reply");
  }
  function replaceNotice(raw: Hex, bytes: Hex): Hex {
    const [data, resolver] = decodeFunctionResult({ abi: universalAbi, functionName: "resolve", data: raw });
    const results = [...decodeFunctionResult({ abi: resolverAbi, functionName: "multicall", data })];
    results[3 + Object.values(keys).indexOf(keys.notice)] = encodeAbiParameters([{ type: "bytes" }], [bytes]);
    const multicall = encodeFunctionResult({ abi: resolverAbi, functionName: "multicall", result: results });
    return encodeFunctionResult({ abi: universalAbi, functionName: "resolve", result: [multicall, resolver] });
  }
  for (const [title, change, reason] of [
    ["oversized text rejects only that lender", (raw: Hex) => replaceNotice(raw, toHex("é".repeat(1001))), /notice/],
    ["a 0xff byte in the notice rejects the lender", (raw: Hex) => replaceNotice(raw, "0xff"), /UTF-8/i],
    ["a resolver reply over 16,384 bytes rejects only that lender", (raw: Hex) => padHex(raw, { size: 16385, dir: "right" }), /16384|16,384/],
  ] as const) {
    await scenario(title, () => withAlphaReply(reply => { reply.result = change(reply.result as Hex); }, async () => {
      const result = await discoverLenders(parent, options);
      assert.deepEqual(result.lenders.map(lender => lender.name), [b.name]);
      assert.equal(result.rejected.length, 1);
      assert.equal(result.rejected[0].name, a.name);
      assert.match(result.rejected[0].reason, reason);
    }));
  }
  await scenario("a resolver reply at the whole-response limit is accepted", () =>
    withAlphaReply(reply => { reply.result = padHex(reply.result as Hex, { size: 16384, dir: "right" }); }, async () => {
      assert.deepEqual((await discoverLenders(parent, options)).rejected, []);
    }));

  await scenario("an offchain-only resolver rejects that lender without a gateway fetch", () =>
    withAlphaReply(reply => {
      delete reply.result;
      reply.error = { code: 3, message: "execution reverted", data: encodeErrorResult({ abi: universalAbi, errorName: "OffchainLookup", args: [deployment.universalResolver, ["https://offline-fixture.invalid"], "0x", "0x00000000", "0x"] }) };
    }, async () => {
      const result = await discoverLenders(parent, options);
      assert.deepEqual(result.lenders.map(lender => lender.name), [b.name]);
      assert.deepEqual(result.rejected.map(lender => lender.name), [a.name]);
    }));

  for (const mismatches of [1, 3]) {
    await scenario(`discovery rechecks the block hash after every scan (${mismatches} changed hashes)`, async () => {
      let heads = 0;
      let checks = 0;
      await withRpcFixture((req, reply) => {
        if (req.method !== "eth_getBlockByNumber") return;
        if (req.params[0] === "latest") { heads++; return; }
        checks++;
        if (checks <= mismatches) reply.result = { ...reply.result as object, hash: zeroHash };
      }, async () => {
        if (mismatches === 3) await assert.rejects(discoverLenders(parent, options), /snapshot|block hash/i);
        else assert.deepEqual((await discoverLenders(parent, options)).lenders.map(lender => lender.name), [a.name, b.name]);
      });
      assert.equal(heads, Math.min(3, mismatches + 1));
      assert.equal(checks, heads);
    });
  }

  await scenario("register resumes after being stopped during the commitment wait", async () => {
    const name = `overnight-resume-${Date.now()}.eth`;
    const file = `.register-${name.slice(0, -4)}.json`;
    t.after(() => { if (existsSync(file)) unlinkSync(file); });
    const price = await quoteParent(client, name);
    await send(client, owner, deployment.paymentToken, encodeFunctionData({ abi: tokenAbi, functionName: "mint", args: [owner.account.address, price.total] }));
    const nonce = () => client.getTransactionCount({ address: owner.account.address });
    const before = await nonce();
    const broadcast = owner.sendRawTransaction;
    const stoppedBeforeSend = t.mock.method(owner, "sendRawTransaction", async () => {
      assert(existsSync(file), "The checkpoint must precede the first broadcast");
      throw new Error("Local interruption before first submission");
    });
    try {
      await assert.rejects(registerParent(client, owner, name), /Local interruption before first submission/);
    } finally { stoppedBeforeSend.mock.restore(); }
    assert.equal(await nonce(), before);
    const previousFile = statSync(file, { bigint: true }).ino;
    const lostResponse = t.mock.method(owner, "sendRawTransaction", async (args: Parameters<typeof broadcast>[0]) => {
      assert(existsSync(file), "The checkpoint must precede the first broadcast");
      assert.notEqual(statSync(file, { bigint: true }).ino, previousFile, "Restored pending intent must be durably republished before its first send");
      await broadcast(args);
      throw new Error("Local fork dropped the response");
    });
    try {
      await assert.rejects(registerParent(client, owner, name, async () => assert.fail("Unexpected commitment wait")), /Local fork dropped the response/);
    } finally { lostResponse.mock.restore(); }
    assert.equal(await nonce(), before + 1);
    const command = spawn(process.execPath, ["--import", "tsx", "scripts/cli.ts", "register", "--parent", name, "--rpc", rpcUrl, "--broadcast"], {
      env: { ...process.env, SEPOLIA_PRIVATE_KEY: ownerKey }, stdio: "ignore", windowsHide: true,
    });
    const stopped = once(command, "exit");
    try {
      const deadline = Date.now() + 45000;
      while (await nonce() < before + 3) {
        assert.equal(command.exitCode, null, "Registration exited before the commitment was mined");
        assert(Date.now() < deadline, "Registration did not reach the commitment wait");
        await setTimeout(100);
      }
    } finally {
      if (command.exitCode === null && command.pid) command.kill();
      await stopped;
    }
    assert(existsSync(file), "The checkpoint must survive the registering process");
    const advance = async (seconds: number) => { await fork.increaseTime({ seconds }); await fork.mine({ blocks: 1 }); };
    const resumed = await registerParent(client, owner, name, advance);
    assert.equal(await nonce(), before + 5, "Only approval and reveal were still needed");
    assert.deepEqual(await registerParent(client, owner, name, advance), resumed);
    assert.equal(await nonce(), before + 5, "A completed registration sends nothing");
  });

  await scenario("a stale unbroadcast reveal is discarded before renewing an expired commitment", async () => {
    const name = `overnight-expired-${Date.now()}.eth`;
    const file = `.register-${name.slice(0, -4)}.json`;
    t.after(() => { if (existsSync(file)) unlinkSync(file); });
    const price = await quoteParent(client, name);
    await send(client, owner, deployment.paymentToken, encodeFunctionData({ abi: tokenAbi, functionName: "mint", args: [owner.account.address, price.total] }));
    const before = await client.getTransactionCount({ address: owner.account.address });
    const advance = async (seconds: number) => { await fork.increaseTime({ seconds }); await fork.mine({ blocks: 1 }); };
    const broadcast = owner.sendRawTransaction;
    let stale: Hex | undefined;
    const stopAtReveal = t.mock.method(owner, "sendRawTransaction", async (args: Parameters<typeof broadcast>[0]) => {
      const tx = parseTransaction(args.serializedTransaction);
      if (tx.to && isAddressEqual(tx.to, deployment.registrar) && tx.data && decodeFunctionData({ abi: registrarAbi, data: tx.data }).functionName === "register") {
        stale = keccak256(args.serializedTransaction);
        throw new Error("Local interruption before reveal");
      }
      return broadcast(args);
    });
    try { await assert.rejects(registerParent(client, owner, name, advance), /Local interruption before reveal/); }
    finally { stopAtReveal.mock.restore(); }
    assert(stale);
    await advance(Number(price.maxAge + 1n));
    await registerParent(client, owner, name, advance);
    await assert.rejects(client.getTransaction({ hash: stale }), TransactionNotFoundError);
    assert.equal(await client.getTransactionCount({ address: owner.account.address }), before + 6);
  });

  await scenario("a successful proxy transaction cannot serve as completed reveal evidence", async () => {
    const original = readPrivateFile(checkpoint);
    const fixture: { transactions: { step: string; hash: Hex }[] } = JSON.parse(original);
    const proxy = fixture.transactions.find(tx => tx.step === "subregistry");
    const reveal = fixture.transactions.find(tx => tx.step === "register");
    assert(proxy && reveal);
    reveal.hash = proxy.hash;
    writePrivateFile(checkpoint, JSON.stringify(fixture));
    try { await assert.rejects(registerParent(client, owner, parent), /reveal|receipt/i); }
    finally { writePrivateFile(checkpoint, original); }
  });

  await scenario("each lender can update its own records and remove a draft endpoint", async () => {
    await setLenderRecords(client, lenderA, a.name, { ...records, rateBps: 425, notice: "Alpha updated", agentEndpoints: {} });
    const result = await discoverLenders(parent, options);
    assert.equal(result.lenders[0].rateBps, 425);
    assert.equal(result.lenders[0].notice, "Alpha updated");
    assert.deepEqual(result.lenders[0].agentEndpoints, {});
    assert.equal(result.lenders[1].rateBps, 600);
  });

  await scenario("notice publication confirms the exact UTF-8 record under the lender's own transaction", async () => {
    const notice = "Terms unchanged \u2013 caf\u00e9";
    const receipt = await publishNotice(client, lenderA, a.name, a.resolver, records.lendingContract, notice);
    assert.equal(receipt.status, "success");
    const found = (await discoverLenders(parent, options)).lenders.find(l => l.name === a.name)!;
    assert.equal(found.notice, notice);
    assert.equal(found.rateBps, 425);
  });
  await scenario("a rotated lender account or market at the notice receipt block cannot confirm publication", async () => {
    for (const index of [1, 2]) {
      const notice = "Identity check " + index;
      await withAlphaReply(reply => {
        const [data, resolver] = decodeFunctionResult({ abi: universalAbi, functionName: "resolve", data: reply.result as Hex });
        const results = [...decodeFunctionResult({ abi: resolverAbi, functionName: "multicall", data })];
        results[index] = index === 1 ? encodeAbiParameters([{ type:"address" }], [lenderB.account.address]) : encodeAbiParameters([{ type:"bytes" }], [lenderB.account.address]);
        const multi = encodeFunctionResult({ abi: resolverAbi, functionName: "multicall", result: results });
        reply.result = encodeFunctionResult({ abi: universalAbi, functionName: "resolve", result: [multi, resolver] });
      }, () => assert.rejects(publishNotice(client, lenderA, a.name, a.resolver, records.lendingContract, notice), /confirmed notice/));
    }
  });
  await scenario("A-to-B write is mined as a revert; B stays unchanged", async () => {
    const stage = (name: string) => { isolation = { stage: name, since: Date.now(), address: lenderA.account.address }; };
    stage("proveIsolation");
    assert.deepEqual(await proveIsolation(client, lenderA.account.address, a.name, b.name), { attacker: a.name, victim: b.name, blocked: true, error: "EACUnauthorizedAccountRoles", mode: "eth_call simulation" });
    stage("discovery before");
    const before = (await discoverLenders(parent, options)).lenders.find(l => l.name === b.name);
    stage("send");
    attackHash = await lenderA.sendTransaction({ to: b.resolver, data: encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dnsName(b.name), "notice", "Alpha tried to overwrite Beta"] }), gas: 200000n });
    stage("receipt");
    assert.equal((await client.waitForTransactionReceipt({ hash: attackHash })).status, "reverted");
    stage("discovery after");
    assert.deepEqual((await discoverLenders(parent, options)).lenders.find(l => l.name === b.name), before);
    isolation = undefined;
  });

  await scenario("lenders have edit roles only and cannot grant roles, change registry pointers, register siblings or change the parent", async () => {
    assert.equal(await client.readContract({ address: a.resolver, abi: resolverAbi, functionName: "roles", args: [0n, lenderA.account.address] }), editRoles);
    assert.equal(await client.readContract({ address: b.resolver, abi: resolverAbi, functionName: "roles", args: [0n, lenderA.account.address] }), 0n);
    const denied = (error: unknown) => error instanceof BaseError && error.walk(e => e instanceof ExecutionRevertedError) instanceof ExecutionRevertedError;
    for (const [to, data] of [
      [a.resolver, encodeFunctionData({ abi: resolverAbi, functionName: "grantRootRoles", args: [allRoles, lenderA.account.address] })],
      [directory.subregistry, encodeFunctionData({ abi: registryAbi, functionName: "setResolver", args: [BigInt(labelhash("beta")), a.resolver] })],
      [directory.subregistry, encodeFunctionData({ abi: registryAbi, functionName: "register", args: ["intruder", lenderA.account.address, zeroAddress, a.resolver, 0n, 9999999999n] })],
      [deployment.ethRegistry, encodeFunctionData({ abi: registryAbi, functionName: "setSubregistry", args: [BigInt(labelhash(parent.split(".")[0])), zeroAddress] })],
    ] as const) await assert.rejects(client.call({ account: lenderA.account, to, data }), denied);
    await send(client, lenderA, a.resolver, encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dnsName(b.name), "notice", "Non-authoritative shadow in Alpha resolver"] }));
    assert.equal((await discoverLenders(parent, options)).lenders.find(l => l.name === b.name)?.notice, records.notice);
  });

  await scenario("new lenders are found without a list; missing, malformed, unresolved, unwired and removed names are rejected", async () => {
    const cases = ["missing", "malformed", "unresolved", "removed"];
    for (const label of cases) {
      const entry = await createLender(client, owner, parent, label, lenderC.account.address, records);
      if (label === "removed") await send(client, owner, directory.subregistry, encodeFunctionData({ abi: registryAbi, functionName: "unregister", args: [BigInt(labelhash(label))] }));
      else {
        const data = label === "unresolved"
          ? encodeFunctionData({ abi: resolverAbi, functionName: "setAddress", args: [dnsName(entry.name), 60n, zeroAddress] })
          : encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dnsName(entry.name), label === "missing" ? "notice" : keys.rateBps, label === "missing" ? "" : "4.5"] });
        await send(client, lenderC, entry.resolver, data);
      }
    }
    await send(client, owner, directory.subregistry, encodeFunctionData({ abi: registryAbi, functionName: "register", args: ["unwired", owner.account.address, zeroAddress, zeroAddress, 0n, 9999999999n] }));
    const c = await createLender(client, owner, parent, "charlie", lenderC.account.address, { ...records, rateBps: 350 });
    const result = await discoverLenders(parent, options);
    assert.deepEqual(result.lenders.map(l => l.name), [a.name, b.name, c.name]);
    assert.equal(result.rejected.length, 5);
    for (const [label, pattern] of [["missing", /Missing required text record: notice/], ["malformed", /Malformed unsigned integer/], ["unresolved", /lender ETH address/], ["unwired", /lender resolver/], ["removed", /not registered or has expired/]] as const) assert.match(result.rejected.find(r => r.name === `${label}.${parent}`)?.reason ?? "", pattern);
  });

  await scenario("expiry and repeated registration events cannot leave an accepted stale or duplicated lender", async () => {
    await send(client, owner, directory.subregistry, encodeFunctionData({ abi: registryAbi, functionName: "unregister", args: [BigInt(labelhash("beta"))] }));
    await send(client, owner, directory.subregistry, encodeFunctionData({ abi: registryAbi, functionName: "register", args: ["beta", owner.account.address, zeroAddress, b.resolver, 0n, 9999999999n] }));
    const now = (await client.getBlock()).timestamp;
    await fork.setNextBlockTimestamp({ timestamp: now + 1n });
    const registered = await send(client, owner, directory.subregistry, encodeFunctionData({ abi: registryAbi, functionName: "register", args: ["expired", owner.account.address, zeroAddress, a.resolver, 0n, now + 2n] }));
    assert.equal((await client.getBlock({ blockHash: registered.blockHash })).timestamp, now + 1n);
    await fork.setNextBlockTimestamp({ timestamp: now + 3n });
    await fork.mine({ blocks: 1 });
    const result = await discoverLenders(parent, options);
    assert.equal(result.lenders.filter(l => l.name === b.name).length, 1);
    assert.match(result.rejected.find(r => r.name === `expired.${parent}`)?.reason ?? "", /not registered or has expired/);
  });

  await scenario("a generic EVM fallback cannot replace the required Hedera testnet contract record", async () => {
    const entry = await createLender(client, owner, parent, "fallback", lenderC.account.address, records);
    await send(client, lenderC, entry.resolver, encodeFunctionData({ abi: resolverAbi, functionName: "multicall", args: [[
      encodeFunctionData({ abi: resolverAbi, functionName: "setAddress", args: [dnsName(entry.name), 2147483944n, "0x"] }),
      encodeFunctionData({ abi: resolverAbi, functionName: "setAddress", args: [dnsName(entry.name), 2147483648n, lenderC.account.address] }),
    ]] }));
    const result = await discoverLenders(parent, options);
    assert(!result.lenders.some(l => l.name === entry.name));
    assert.match(result.rejected.find(r => r.name === entry.name)?.reason ?? "", /explicit Hedera testnet lending contract/);
  });

  await scenario("a removed lender can be created again with a different account and fresh records", async () => {
    const recreated = await createLender(client, owner, parent, "removed", lenderB.account.address, { ...records, notice: "New registration" });
    const result = await discoverLenders(parent, options);
    const lender = result.lenders.find(l => l.name === recreated.name);
    assert(lender);
    assert(isAddressEqual(lender.account, lenderB.account.address));
    assert.equal(lender.notice, "New registration");
    assert(!result.rejected.some(r => r.name === recreated.name));
  });

  await scenario("CLI read commands use the explicit fork RPC", async () => {
    const quoted = runCli(["quote", "--parent", `quoteonly-${Date.now()}.eth`]);
    assert(quoted && typeof quoted === "object" && "paymentToken" in quoted);
    const discovered = runCli(["discover", "--parent", parent]);
    assert(discovered && typeof discovered === "object" && "lenders" in discovered);
    const proof = runCli(["prove-isolation", "--name", a.name, "--victim", b.name, "--account", lenderA.account.address]);
    assert(proof && typeof proof === "object" && "blocked" in proof && proof.blocked === true);
  });

  await scenario("discovery follows a replaced subregistry using only the parent name", async () => {
    const salt = BigInt(Date.now());
    const replacement = await client.readContract({ address: deployment.factory, abi: factoryAbi, functionName: "predictProxyAddress", args: [owner.account.address, salt] });
    await send(client, owner, deployment.factory, encodeFunctionData({ abi: factoryAbi, functionName: "deployProxy", args: [deployment.registryImplementation, salt, encodeFunctionData({ abi: registryAbi, functionName: "initialize", args: [[{ account: owner.account.address, roleBitmap: allRoles }]] })] }));
    await send(client, owner, deployment.ethRegistry, encodeFunctionData({ abi: registryAbi, functionName: "setSubregistry", args: [BigInt(labelhash(parent.split(".")[0])), replacement] }));
    const fresh = await createLender(client, owner, parent, "fresh", lenderC.account.address, records);
    const result = await discoverLenders(parent, options);
    assert.deepEqual(result.lenders.map(l => l.name), [fresh.name]);
    assert.deepEqual(result.rejected, []);
  });

  const head = await client.getBlockNumber();
  assert.equal(passedScenarios, scenarios, "Fork scenarios failed; refusing to write success evidence");
  assert(attackHash!, "Unauthorized transaction proof did not finish");
  let gasUsed = 0n;
  let gasCostWei = 0n;
  let setupGasUsed = 0n;
  let setupGasCostWei = 0n;
  let transactions = 0;
  for (let number = forkBlock + 1n; number <= head; number++) {
    const block = await client.getBlock({ blockNumber: number });
    for (const hash of block.transactions) {
      const receipt = await client.getTransactionReceipt({ hash });
      gasUsed += receipt.gasUsed;
      gasCostWei += receipt.gasUsed * receipt.effectiveGasPrice;
      if (number <= setupHead) {
        setupGasUsed += receipt.gasUsed;
        setupGasCostWei += receipt.gasUsed * receipt.effectiveGasPrice;
      }
      transactions++;
    }
  }
  const codeHashes = Object.fromEntries(await Promise.all(Object.entries(deployment).map(async ([key, address]) => {
    const code = await client.getCode({ address });
    assert(code);
    return [key, keccak256(code)];
  })));
  const minimum = await client.readContract({ address: deployment.registrar, abi: registrarAbi, functionName: "MIN_REGISTER_DURATION" });
  writeFileSync(".fork-evidence.json", JSON.stringify({ forkBlock: String(forkBlock), chainId: sepolia.id, parent, registration: directory, unauthorizedTransaction: attackHash!, codeHashes, scenariosPassed: passedScenarios, minRegisterDuration: String(minimum), quote: { rawUnits: String(quote.total), decimals: quote.decimals, minCommitmentAge: String(quote.minAge), maxCommitmentAge: String(quote.maxAge) }, setupGasUsed: String(setupGasUsed), setupGasCostWei: String(setupGasCostWei), transactions, gasUsed: String(gasUsed), gasCostWei: String(gasCostWei), anvilPid: anvil.pid }, null, 2));
  t.diagnostic(`Fork ${forkBlock}: ${transactions} local transactions, ${gasUsed} gas; unauthorized write reverted. Anvil PID ${anvil.pid} will be stopped.`);
});
