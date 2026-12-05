import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import {
  BaseError, createTestClient, createWalletClient,
  encodeFunctionData, ExecutionRevertedError, http, isAddressEqual, keccak256, parseEther, zeroAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { labelhash } from "viem/ens";
import { registrarAbi, registryAbi, resolverAbi, tokenAbi, factoryAbi } from "../src/abis.js";
import { allRoles, createLender, dnsName, editRoles, proveIsolation, quoteParent, reader, registerParent, send, setLenderRecords, verifyDeployment, type Writer } from "../src/chain.js";
import { deployment } from "../src/deployment.js";
import { discoverLenders } from "../src/index.js";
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
  const anvil = spawn(process.env.ANVIL_PATH ?? join(homedir(), ".foundry", "bin", process.platform === "win32" ? "anvil.exe" : "anvil"), [
    "--fork-url", forkRpcUrl,
    "--fork-block-number", String(forkBlock), "--chain-id", "11155111", "--port", String(port),
    "--host", "127.0.0.1", "--accounts", "0", "--quiet", "--no-storage-caching",
  ], { stdio: "ignore", windowsHide: true });
  let spawnError: Error | undefined;
  anvil.on("error", error => { spawnError = error; });
  t.after(async () => {
    if (anvil.exitCode === null && anvil.pid) {
      const exited = once(anvil, "exit");
      anvil.kill();
      await exited;
    }
  });
  const rpcUrl = `http://127.0.0.1:${port}`;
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
  const accounts = Array.from({ length: 4 }, () => privateKeyToAccount(generatePrivateKey()));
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
  const options = { rpcUrl };
  const records: LenderRecords = {
    rateBps: 450, haircutBps: 2000, maxPrincipalCents: 10000000n, maxTermDays: 30,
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
    assert.equal(result.lenders[0].hederaAccountId, records.hederaAccountId);
    assert.equal(result.lenders[0].lendingContract.toLowerCase(), records.lendingContract.toLowerCase());
    assert.deepEqual(result.lenders[0].agentEndpoints, records.agentEndpoints);
    assert.equal(result.lenders[1].rateBps, 600);
  });

  await scenario("each lender can update its own records and remove a draft endpoint", async () => {
    await setLenderRecords(client, lenderA, a.name, { ...records, rateBps: 425, notice: "Alpha updated", agentEndpoints: {} });
    const result = await discoverLenders(parent, options);
    assert.equal(result.lenders[0].rateBps, 425);
    assert.equal(result.lenders[0].notice, "Alpha updated");
    assert.deepEqual(result.lenders[0].agentEndpoints, {});
    assert.equal(result.lenders[1].rateBps, 600);
  });

  let attackHash: `0x${string}`;
  await scenario("A-to-B write is mined as a revert; B stays unchanged", async () => {
    assert.deepEqual(await proveIsolation(client, lenderA.account.address, a.name, b.name), { attacker: a.name, victim: b.name, blocked: true, error: "EACUnauthorizedAccountRoles", mode: "eth_call simulation" });
    const before = (await discoverLenders(parent, options)).lenders.find(l => l.name === b.name);
    attackHash = await lenderA.sendTransaction({ to: b.resolver, data: encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dnsName(b.name), "notice", "Alpha tried to overwrite Beta"] }), gas: 200000n });
    assert.equal((await client.waitForTransactionReceipt({ hash: attackHash })).status, "reverted");
    assert.deepEqual((await discoverLenders(parent, options)).lenders.find(l => l.name === b.name), before);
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
    await send(client, owner, directory.subregistry, encodeFunctionData({ abi: registryAbi, functionName: "register", args: ["expired", owner.account.address, zeroAddress, a.resolver, 0n, now + 2n] }));
    await fork.increaseTime({ seconds: 3 });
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
