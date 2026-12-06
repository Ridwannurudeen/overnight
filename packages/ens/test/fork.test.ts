import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import childProcess, { spawn, spawnSync, type SpawnSyncOptions } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { existsSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, createTestClient, createWalletClient, decodeFunctionData, decodeFunctionResult, encodeAbiParameters, encodeErrorResult,
  encodeFunctionData, encodeFunctionResult, ExecutionRevertedError, http, isAddressEqual, keccak256, padHex, parseEther, parseTransaction, toHex, TransactionNotFoundError, TransactionReceiptNotFoundError, zeroAddress, zeroHash, type Address, type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { labelhash, namehash } from "viem/ens";
import { registrarAbi, registryAbi, resolverAbi, tokenAbi, factoryAbi, universalAbi } from "../src/abis.js";
import { addressQuery, allRoles, createLender, dnsName, editRoles, profileAbi, proveIsolation, publishNotice, quoteParent, reader, registerParent, resolveCalls, send, setLenderRecords, verifyDeployment, type Writer } from "../src/chain.js";
import { deployment } from "../src/deployment.js";
import { createBetaDirectory, createDirectoryChild } from "../src/directory.js";
import { discoverLenders } from "../src/index.js";
import type { AccountChainReader } from "../src/consent.js";
import { readPrivateFile, writePrivateFile } from "../src/private-file.js";
import { keys, type LenderRecords } from "../src/records.js";

test("lender root permissions grant only address, text and data and their matching admin bits", () => {
  const families = (1n << 0n) | (1n << 4n) | (1n << 24n);
  assert.equal(editRoles, families | (families << 128n));
});

test("resolver data profile uses a DNS name for writing and a node for reading binary data", () => {
  const setter = encodeFunctionData({ abi: resolverAbi, functionName: "setData", args: [dnsName("alpha.eth"), "notice", "0x00ff"] });
  const getter = encodeFunctionData({ abi: profileAbi, functionName: "data", args: [namehash("alpha.eth"), "notice"] });
  assert.equal(setter.slice(0, 10), keccak256(toHex("setData(bytes,string,bytes)")).slice(0, 10));
  assert.equal(getter.slice(0, 10), keccak256(toHex("data(bytes32,string)")).slice(0, 10));
  assert.equal(decodeFunctionResult({ abi: profileAbi, functionName: "data", data: encodeAbiParameters([{ type: "bytes" }], ["0x00ff"]) }), "0x00ff");
});

test("ENSv2 Sepolia fork: registration, enumeration, validation and EAC isolation", { timeout: 300000 }, async t => {
  const started = Date.now();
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
  const wsl = process.platform === "win32" && process.env.ANVIL_WSL === "1";
  const anvil = spawn(wsl ? "wsl.exe" : process.env.ANVIL_PATH ?? join(homedir(), ".foundry", "bin", process.platform === "win32" ? "anvil.exe" : "anvil"), [
    ...(wsl ? ["-d", "Ubuntu-24.04", "-u", "hands", "--", "/home/hands/.foundry/bin/anvil"] : []),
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
  let stage = "setup/choose fork and launch", since = started, complete = false;
  let sender: Address | undefined, probeHash: Hex | undefined, nonceBefore: number | undefined;
  const timing = () => ({ count: 0, totalMs: 0, maxMs: 0 });
  const totals: Record<string, ReturnType<typeof timing>> = {};
  type Sample = { name: string; ms: number };
  let privateStageMs = 0;
  const stages: (Sample & { privateMs: number })[] = [], recent: Sample[] = [], slowest: Sample[] = [];
  const active = new Set<{ name: string; at: number }>();
  const commitment = { advances: 0, seconds: 0, lastBlockTime: "", lastCommittedAt: "" };
  let lastRpc = "none";
  function mark(name: string) {
    if (stages.length < 96) stages.push({ name: stage, ms: Date.now() - since, privateMs: privateStageMs });
    privateStageMs = 0;
    stage = name;
    since = Date.now();
  }
  function begin(name: string) {
    const row = totals[name] ??= timing();
    const item = { name, at: Date.now() }, phase = stage;
    row.count++;
    if (active.size < 32) active.add(item);
    return () => {
      const ms = Date.now() - item.at;
      active.delete(item);
      row.totalMs += ms;
      row.maxMs = Math.max(row.maxMs, ms);
      if (name === "private.read" || name === "private.write") privateStageMs += ms;
      const sample = { name: phase + "/" + name, ms };
      recent.push(sample);
      if (recent.length > 6) recent.shift();
      slowest.push(sample);
      slowest.sort((a, b) => b.ms - a.ms);
      if (slowest.length > 6) slowest.pop();
    };
  }
  // Record only fixed method names. Never retain RPC parameters, helper input or returned transaction bytes.
  const methods = new Set("eth_chainId eth_call eth_getBalance eth_getCode eth_blockNumber eth_getBlockByNumber eth_getBlockByHash eth_getTransactionCount eth_getTransactionByHash eth_getTransactionReceipt eth_gasPrice eth_maxPriorityFeePerGas eth_feeHistory eth_estimateGas eth_fillTransaction eth_sendRawTransaction eth_getLogs anvil_setBalance anvil_mine evm_increaseTime evm_mine evm_setNextBlockTimestamp".split(" "));
  const originalFetch = globalThis.fetch, loopback = new URL(rpcUrl).href;
  // Fetch resolves at headers. Observe the original HTTP request through its last byte or transport error.
  const fetchTiming = new AsyncLocalStorage<{ end: () => void; bound: boolean }>();
  const pendingHttp = new WeakMap<object, () => void>();
  let httpCount = 0;
  function httpStart(message: unknown) {
    const context = fetchTiming.getStore();
    if (context && !context.bound && httpCount < 32) {
      context.bound = true;
      httpCount++;
      pendingHttp.set((message as { request: object }).request, context.end);
    }
  }
  function httpEnd(message: unknown) {
    const request = (message as { request: object }).request;
    const end = pendingHttp.get(request);
    if (end) { pendingHttp.delete(request); httpCount--; end(); }
  }
  subscribe("undici:request:create", httpStart);
  subscribe("undici:request:trailers", httpEnd);
  subscribe("undici:request:error", httpEnd);
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if ((url !== rpcUrl && url !== loopback) || typeof init?.body !== "string") return originalFetch(input, init);
    const method = /"method"\s*:\s*"([a-zA-Z0-9_]{1,48})"/.exec(init.body)?.[1];
    lastRpc = method && methods.has(method) ? method : "other";
    const context = { end: begin("rpc." + lastRpc), bound: false };
    try { return await fetchTiming.run(context, () => originalFetch(input, init)); }
    finally { if (!context.bound) context.end(); }
  };
  const originalSpawn = childProcess.spawnSync;
  if (process.platform === "win32") {
    const shell = join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
    childProcess.spawnSync = new Proxy(originalSpawn, { apply(target, self, args) {
      const mode = (args[2] as SpawnSyncOptions | undefined)?.env?.OVERNIGHT_PRIVATE_MODE;
      if (args[0] !== shell || (mode !== "read" && mode !== "write")) return Reflect.apply(target, self, args);
      const end = begin("private." + mode);
      try { return Reflect.apply(target, self, args); } finally { end(); }
    } });
    syncBuiltinESMExports();
  }
  const actions = new Set("call getBlock getBlockNumber getChainId getCode getTransaction getTransactionCount getTransactionReceipt waitForTransactionReceipt readContract simulateContract prepareTransactionRequest signTransaction sendRawTransaction sendTransaction setBalance increaseTime mine setNextBlockTimestamp".split(" "));
  function observe<C extends object>(client: C, group: "client" | "wallet" | "fork"): C {
    return new Proxy(client, { get(target, key, receiver) {
      const fn: unknown = Reflect.get(target, key, receiver);
      if (typeof key !== "string" || !actions.has(key) || typeof fn !== "function") return fn;
      return async (...args: unknown[]) => {
        const arg = args[0] as { hash?: Hex; functionName?: string } | undefined;
        const readTime = key === "readContract" && arg?.functionName === "commitmentAt";
        const end = begin(group + "." + key + (readTime ? ".commitmentAt" : ""));
        if ((key === "getTransaction" || key === "getTransactionReceipt" || key === "waitForTransactionReceipt") && arg?.hash && /^0x[0-9a-f]{64}$/i.test(arg.hash)) probeHash = arg.hash;
        try {
          const result: unknown = await Reflect.apply(fn, target, args);
          if (readTime && typeof result === "bigint") commitment.lastCommittedAt = String(result);
          if (key === "getBlock" && result && typeof result === "object" && "timestamp" in result && typeof result.timestamp === "bigint") commitment.lastBlockTime = String(result.timestamp);
          if ((key === "sendTransaction" || key === "sendRawTransaction") && typeof result === "string" && /^0x[0-9a-f]{64}$/i.test(result)) probeHash = result as Hex;
          return result;
        } finally { end(); }
      };
    } });
  }
  let attackHash: Hex;
  let diagnostic: Promise<void> | undefined;
  function reportFailure() {
    if (complete || diagnostic) return diagnostic;
    const at = Date.now(), hash = probeHash, address = sender, signals = stderr.join(" / ") || "none";
    process.stderr.write("ENS fork timings " + JSON.stringify({
      stage, stageMs: at - since, inFlight: [...active].map(x => ({ name: x.name, ms: at - x.at })),
      lastRpc, lastRpcTiming: totals["rpc." + lastRpc], privateHelper: { read: totals["private.read"], write: totals["private.write"], stageMs: privateStageMs },
      forkBlock: String(forkBlock), elapsedMs: at - started, commitment, nonceBefore, transactionKnown: Boolean(hash),
      recentStages: stages.slice(-8), slowStages: [...stages].sort((a, b) => b.ms - a.ms).slice(0, 6), recent, slowest,
      slowTotals: Object.fromEntries(Object.entries(totals).sort(([, a], [, b]) => b.totalMs - a.totalMs).slice(0, 6)),
    }) + "\n");
    const local = createPublicClient({ chain: sepolia, transport: http(rpcUrl, { retryCount: 0, timeout: 1500 }) });
    diagnostic = Promise.all([
      local.getBlockNumber({ cacheTime: 0 }).then(String, () => "unavailable"),
      ...(["latest", "pending"] as const).map(blockTag => address ? local.getTransactionCount({ address, blockTag }).then(String, () => "unavailable") : "no sender"),
      hash ? local.getTransaction({ hash }).then(tx => tx.blockNumber === null ? "pending" : "mined@" + tx.blockNumber, e => e instanceof TransactionNotFoundError ? "not found" : "unavailable") : "no hash",
      hash ? local.getTransactionReceipt({ hash }).then(r => r.status + "@" + r.blockNumber, e => e instanceof TransactionReceiptNotFoundError ? "not found" : "unavailable") : "no hash",
    ]).then(([head, latest, pending, tx, receipt]) => {
      process.stderr.write(`ENS fork head ${head} | nonces latest ${latest}, pending ${pending} | tx ${tx} | receipt ${receipt} | Anvil stderr signals ${signals}\n`);
    });
    return diagnostic;
  }
  t.signal.addEventListener("abort", () => { void reportFailure(); }, { once: true });
  let spawnError: Error | undefined;
  anvil.on("error", error => { spawnError = error; });
  t.after(async () => {
    try { await reportFailure(); } finally {
      globalThis.fetch = originalFetch;
      unsubscribe("undici:request:create", httpStart);
      unsubscribe("undici:request:trailers", httpEnd);
      unsubscribe("undici:request:error", httpEnd);
      if (process.platform === "win32") { childProcess.spawnSync = originalSpawn; syncBuiltinESMExports(); }
      if (anvil.exitCode === null && anvil.pid) {
        const exited = once(anvil, "exit");
        anvil.kill();
        await exited;
      }
    }
  });
  mark("setup/Anvil readiness");
  const client = observe(reader(rpcUrl), "client");
  const fork = observe(createTestClient({ chain: sepolia, mode: "anvil", transport: http(rpcUrl) }), "fork");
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
  const wallets: Writer[] = accounts.map(account => observe(createWalletClient({ chain: sepolia, transport: http(rpcUrl), account }), "wallet"));
  const [owner, lenderA, lenderB, lenderC] = wallets;
  sender = owner.account.address;
  let scenarios = 0;
  let passedScenarios = 0;
  const scenario = (name: string, run: () => Promise<void>) => {
    scenarios++;
    return t.test(name, async child => {
      mark(name);
      const abort = () => { void reportFailure(); };
      child.signal.addEventListener("abort", abort, { once: true });
      try { await run(); passedScenarios++; }
      catch (error) { await reportFailure(); throw error; }
      finally { child.signal.removeEventListener("abort", abort); }
    });
  };
  const runCli = (args: string[]) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/cli.ts", ...args, "--rpc", rpcUrl], {
      env: { ...process.env, SEPOLIA_PRIVATE_KEY: "" },
      encoding: "utf8", windowsHide: true, timeout: 20000,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as unknown;
  };
  mark("setup/fund accounts");
  for (const account of accounts) await fork.setBalance({ address: account.address, value: parseEther("10") });
  const parent = `overnight-fork-${Date.now()}.eth`;
  const checkpoint = `.register-${parent.slice(0, -4)}.json`;
  t.after(() => { if (existsSync(checkpoint)) unlinkSync(checkpoint); });
  const accountChain: AccountChainReader = { pin: async () => 1n, getCode: async () => "0x", isValidSignature: async () => null };
  const options = { rpcUrl, accountChain };
  const records: LenderRecords = {
    rateBps: 450, haircutBps: 2000, liquidationThresholdBps: 9900, callFloorBps: 8000, maxPrincipalCents: 10000000n, maxTermDays: 30,
    repaymentPreference: "USDC on Hedera testnet", hederaAccountId: "0.0.123456",
    lendingContract: "0x0000000000000000000000000000000000001234",
    notice: "Fork fixture; Hedera deployment is not asserted", agentContext: "Treasury bill lender fork fixture",
    agentEndpoints: { a2a: "https://example.com/a2a" },
  };
  mark("setup/verify deployment");
  await verifyDeployment(client);
  mark("setup/quote");
  const quote = await quoteParent(client, parent);
  mark("setup/mint");
  await send(client, owner, deployment.paymentToken, encodeFunctionData({ abi: tokenAbi, functionName: "mint", args: [owner.account.address, quote.total] }));
  async function advanceCommitment(seconds: number) {
    commitment.advances++;
    commitment.seconds += seconds;
    await fork.increaseTime({ seconds });
    await fork.mine({ blocks: 1 });
  }
  mark("setup/register");
  const directory = await registerParent(client, owner, parent, advanceCommitment);
  mark("setup/create alpha");
  const completed = {runId:"19a2ef8b-ec12-428f-9f7b-56d692b72d04",repaymentHash:zeroHash,parentHash:directory.transactionHash,accountsBlockHash:zeroHash};
  const childInput = (label:"alpha"|"gamma", account:Address) => ({
    parent,label,lender:account,gateHash:zeroHash,completedBlock:"99",published:false,completed,
    records:{...records,callFloorBps:label==="alpha"?8000:9900,maxPrincipalCents:String(records.maxPrincipalCents)},
  });
  const childFile=(label:string)=>{
    const file=join(process.cwd(),".register-"+parent.slice(0,-4)+"."+label+".json");
    t.after(()=>{if(existsSync(file)) unlinkSync(file);});
    return file;
  };
  const alphaFile=childFile("alpha"), alphaInput=childInput("alpha",lenderA.account.address);
  const a=await createDirectoryChild(client,owner,alphaInput,alphaFile,advanceCommitment);
  mark("setup/create beta");
  const betaFile = join(process.cwd(),".register-" + parent.slice(0,-4) + ".beta.json");
  t.after(()=>{if(existsSync(betaFile)) unlinkSync(betaFile);});
  const betaInput={parent,lender:lenderB.account.address,gateHash:zeroHash,completedBlock:"99",published:false,
    records:{...records,rateBps:600,callFloorBps:9900,maxPrincipalCents:String(records.maxPrincipalCents)}};
  const createBeta=()=>createBetaDirectory(client,owner,betaInput,betaFile,advanceCommitment);
  const betaNonce=await client.getTransactionCount({address:owner.account.address});
  const relay=owner.sendRawTransaction;
  async function rejectBlankDirectoryHead() {
    let latestReads=0, target:string|undefined;
    const blocked=t.mock.method(owner,"sendRawTransaction",async()=>{throw Error("Unexpected send on an unverified directory head");});
    try {
      await withRpcFixture((request,reply)=>{
        if(request.method!=="eth_getBlockByNumber" || !reply.result || typeof reply.result!=="object" || !("number" in reply.result) || !("hash" in reply.result)) return;
        const tag=request.params[0];
        // Parent replay verifies the first head. The second anchors Beta admission or its final membership proof.
        if(tag==="latest" && ++latestReads===2) target=String(reply.result.number);
        if(target && (tag==="latest" || tag===target)) reply.result.hash=null;
      },async()=>{await assert.rejects(createBeta(),/mined block/);});
    } finally {blocked.mock.restore();}
    assert(target,"The Beta snapshot must be exercised");
    assert.equal(blocked.mock.callCount(),0);
  }
  for(const step of ["factory","registry"] as const)for(const accepted of [false,true]){
    const previousInode=accepted?statSync(betaFile,{bigint:true}).ino:undefined;
    const interrupted=t.mock.method(owner,"sendRawTransaction",async(args:Parameters<typeof relay>[0])=>{
      assert(existsSync(betaFile),"The child intent must be durable before broadcast");
      if(previousInode!==undefined) assert.notEqual(statSync(betaFile,{bigint:true}).ino,previousInode,"A restored child intent must be republished before its send");
      const destination=parseTransaction(args.serializedTransaction).to;
      assert(destination && isAddressEqual(destination,step==="factory"?deployment.factory:directory.subregistry));
      if(accepted) await relay(args);
      throw Error("Synthetic Beta interruption");
    });
    try {await assert.rejects(createBeta(),/Synthetic Beta interruption/);}
    finally {interrupted.mock.restore();}
    if(step==="factory" && !accepted) {
      await rejectBlankDirectoryHead();
      const original=readPrivateFile(betaFile);
      for(const changed of [
        {notice:"A different calibrated notice."},
        {hederaAccountId:"0.0.7654321"},
        {lendingContract:lenderC.account.address},
      ]) {
        const different={...betaInput,records:{...betaInput.records,...changed}};
        await assert.rejects(createBetaDirectory(client,owner,different,betaFile,advanceCommitment),/different inputs/);
      }
      assert(readPrivateFile(betaFile)===original,"A conflicting offer must preserve the original signed intent");
      const fixture=JSON.parse(original);
      fixture.registration.expiry=String(BigInt(fixture.registration.expiry)-1n);
      writePrivateFile(betaFile,JSON.stringify(fixture));
      try {await assert.rejects(createBeta(),/original expiry|call intent/);}
      finally {writePrivateFile(betaFile,original);}
      assert.equal(await client.getTransactionCount({address:owner.account.address}),betaNonce);
    }
  }
  const b=await createBeta();
  assert.equal(await client.getTransactionCount({address:owner.account.address}),betaNonce+2);
  assert.deepEqual(await createBeta(),b);
  await rejectBlankDirectoryHead();
  assert.deepEqual(b.feeMints,[]);
  assert.deepEqual(b.transactions.map(row=>row.phase),["subregistry","resolver","commit","approve","register","beta-resolver","beta-register"]);
  assert(b.transactions.every(row=>row.status==="success"));
  const savedBeta=readPrivateFile(betaFile);
  for(const field of ["nonce","block"] as const) {
    const fixture=JSON.parse(savedBeta);
    if(field==="nonce") fixture.factory.nonce++;
    else fixture.child.block.hash=zeroHash;
    writePrivateFile(betaFile,JSON.stringify(fixture));
    try {await assert.rejects(createBeta(),/receipt|transaction/);}
    finally {writePrivateFile(betaFile,savedBeta);}
  }
  assert.equal(await client.getTransactionCount({address:owner.account.address}),betaNonce+2);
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
    assert.equal(result.lenders[0].callFloorBps, records.callFloorBps);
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
      if (changed++ === 0) change(reply);
    }, check);
    assert(changed >= 1, "The fixture must change the lender's records reply; a rejected lender is never read for consent");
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

  await scenario("a missing header during a lender read retries the whole snapshot", async () => {
    let reads = 0, heads = 0;
    await withRpcFixture((req, reply) => {
      if (req.method === "eth_getBlockByNumber" && req.params[0] === "latest") heads++;
      const call = req.params?.[0];
      if (req.method !== "eth_call" || typeof call !== "object" || !isAddressEqual(call.to, deployment.universalResolver)
          || !call.data.includes(dnsName(b.name).slice(2)) || ++reads !== 1) return;
      delete reply.result;
      reply.error = { code: -32000, message: "header not found", data: "0x" };
    }, async () => {
      const result = await discoverLenders(parent, options);
      assert.deepEqual(result.lenders.map(lender => lender.name), [a.name, b.name]);
      assert.deepEqual(result.rejected, []);
    });
    assert.equal(heads, 2);
    assert.equal(reads, 3);
  });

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
    mark("interrupted/quote");
    const price = await quoteParent(client, name);
    mark("interrupted/mint");
    await send(client, owner, deployment.paymentToken, encodeFunctionData({ abi: tokenAbi, functionName: "mint", args: [owner.account.address, price.total] }));
    mark("interrupted/initial nonce");
    const nonce = () => client.getTransactionCount({ address: owner.account.address });
    const before = await nonce();
    nonceBefore = before;
    const broadcast = owner.sendRawTransaction;
    const stoppedBeforeSend = t.mock.method(owner, "sendRawTransaction", async () => {
      assert(existsSync(file), "The checkpoint must precede the first broadcast");
      throw new Error("Local interruption before first submission");
    });
    mark("interrupted/first submission");
    try {
      await assert.rejects(registerParent(client, owner, name), /Local interruption before first submission/);
    } finally { stoppedBeforeSend.mock.restore(); }
    mark("interrupted/check unsigned submission");
    assert.equal(await nonce(), before);
    const previousFile = statSync(file, { bigint: true }).ino;
    const lostResponse = t.mock.method(owner, "sendRawTransaction", async (args: Parameters<typeof broadcast>[0]) => {
      assert(existsSync(file), "The checkpoint must precede the first broadcast");
      assert.notEqual(statSync(file, { bigint: true }).ino, previousFile, "Restored pending intent must be durably republished before its first send");
      await broadcast(args);
      throw new Error("Local fork dropped the response");
    });
    mark("interrupted/lost response");
    try {
      await assert.rejects(registerParent(client, owner, name, async () => assert.fail("Unexpected commitment wait")), /Local fork dropped the response/);
    } finally { lostResponse.mock.restore(); }
    mark("interrupted/check mined submission");
    assert.equal(await nonce(), before + 1);
    mark("interrupted/CLI child commitment wait");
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
    mark("interrupted/resume");
    const resumed = await registerParent(client, owner, name, advanceCommitment);
    mark("interrupted/resumed nonce");
    assert.equal(await nonce(), before + 5, "Only approval and reveal were still needed");
    mark("interrupted/replay");
    assert.deepEqual(await registerParent(client, owner, name, advanceCommitment), resumed);
    mark("interrupted/final nonce");
    assert.equal(await nonce(), before + 5, "A completed registration sends nothing");
  });

  await scenario("a stale unbroadcast reveal is discarded before renewing an expired commitment", async () => {
    const name = `overnight-expired-${Date.now()}.eth`;
    const file = `.register-${name.slice(0, -4)}.json`;
    t.after(() => { if (existsSync(file)) unlinkSync(file); });
    mark("stale/quote");
    const price = await quoteParent(client, name);
    mark("stale/mint");
    await send(client, owner, deployment.paymentToken, encodeFunctionData({ abi: tokenAbi, functionName: "mint", args: [owner.account.address, price.total] }));
    mark("stale/initial nonce");
    const before = await client.getTransactionCount({ address: owner.account.address });
    nonceBefore = before;
    const broadcast = owner.sendRawTransaction;
    let stale: Hex | undefined;
    const stopAtReveal = t.mock.method(owner, "sendRawTransaction", async (args: Parameters<typeof broadcast>[0]) => {
      const tx = parseTransaction(args.serializedTransaction);
      if (tx.to && isAddressEqual(tx.to, deployment.registrar) && tx.data && decodeFunctionData({ abi: registrarAbi, data: tx.data }).functionName === "register") {
        stale = keccak256(args.serializedTransaction);
        probeHash = stale;
        throw new Error("Local interruption before reveal");
      }
      return broadcast(args);
    });
    mark("stale/first registration");
    try { await assert.rejects(registerParent(client, owner, name, advanceCommitment), /Local interruption before reveal/); }
    finally { stopAtReveal.mock.restore(); }
    assert(stale);
    mark("stale/expire and mine");
    await fork.increaseTime({ seconds: Number(price.maxAge + 1n) });
    await fork.mine({ blocks: 1 });
    mark("stale/resume");
    await registerParent(client, owner, name, advanceCommitment);
    mark("stale/confirm stale transaction absent");
    await assert.rejects(client.getTransaction({ hash: stale }), TransactionNotFoundError);
    mark("stale/final nonce");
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

  await scenario("Beta creation proof requires explicit raw floor at its receipt even when latest resolves to 9900",async()=>{
    const receipt=await client.getTransactionReceipt({hash:b.childHash});
    let changed=0;
    for(const floor of ["","9800"]) {
      await withRpcFixture((req,reply)=>{
        if(req.method!=="eth_call") return;
        const call=req.params[0];
        if(typeof call!=="object" || !isAddressEqual(call.to,deployment.universalResolver) ||
          (req.params as unknown as unknown[])[1]!==toHex(receipt.blockNumber) || !call.data.includes(dnsName(b.name).slice(2))) return;
        const [data,resolver]=decodeFunctionResult({abi:universalAbi,functionName:"resolve",data:reply.result as Hex});
        const rows=[...decodeFunctionResult({abi:resolverAbi,functionName:"multicall",data})];
        rows[4+Object.values(keys).indexOf(keys.callFloorBps)]=encodeAbiParameters([{type:"bytes"}],[toHex(floor)]);
        reply.result=encodeFunctionResult({abi:universalAbi,functionName:"resolve",result:[encodeFunctionResult({abi:resolverAbi,functionName:"multicall",result:rows}),resolver]});
        changed++;
      },async()=>{await assert.rejects(createBeta(),/raw ENS/);});
    }
    assert.equal(changed,2);
    assert.equal((await discoverLenders(parent,options)).lenders.find(row=>row.name===b.name)?.callFloorBps,9900);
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
    sender = lenderA.account.address;
    probeHash = undefined;
    nonceBefore = undefined;
    const stage = (name: string) => mark("isolation/" + name);
    stage("proveIsolation");
    assert.deepEqual(await proveIsolation(client, lenderA.account.address, a.name, b.name), { attacker: a.name, victim: b.name, blocked: true, error: "EACUnauthorizedAccountRoles", mode: "eth_call simulation" });
    stage("discovery before");
    const before = (await discoverLenders(parent, options)).lenders.find(l => l.name === b.name);
    stage("send");
    attackHash = await lenderA.sendTransaction({ to: b.resolver, data: encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dnsName(b.name), "notice", "Alpha tried to overwrite Beta"] }), gas: 200000n });
    stage("receipt");
    const scoped = observe(client.scope({ signal: t.signal }), "client");
    let hidden = false;
    await withRpcFixture((request, reply) => {
      if (!hidden && request.method === "eth_getTransactionReceipt" && request.params[0] === attackHash &&
          reply.result && typeof reply.result === "object" && "transactionHash" in reply.result && reply.result.transactionHash === attackHash) {
        hidden = true;
        reply.result = null;
      }
    }, async () => {
      for (;;) {
        const receipt = await scoped.getTransactionReceipt({ hash: attackHash }).catch(error => {
          if (error instanceof TransactionReceiptNotFoundError) return null;
          throw error;
        });
        if (receipt) {
          assert(receipt.transactionHash === attackHash, "Receipt must identify the submitted transaction");
          assert.equal(receipt.status, "reverted");
          const block = await scoped.getBlock({ blockNumber: receipt.blockNumber });
          assert(block.hash === receipt.blockHash, "Receipt must be in the canonical block");
          break;
        }
        await setTimeout(scoped.pollingInterval, undefined, { signal: t.signal });
      }
    });
    assert(hidden, "The fixture must withhold one genuine receipt before recovery");
    stage("discovery after");
    assert.deepEqual((await discoverLenders(parent, options)).lenders.find(l => l.name === b.name), before);
    sender = owner.account.address;
    probeHash = undefined;
  });

  const noticeResource = BigInt(keccak256(toHex(keys.notice))), rateResource = BigInt(keccak256(toHex(keys.rateBps)));
  await scenario("remaining children preserve parent history, recover both original calls and isolate every sibling",async()=>{
    const gammaFile=childFile("gamma"),input=childInput("gamma",lenderC.account.address),start=await client.getTransactionCount({address:owner.account.address});
    const create=()=>createDirectoryChild(client,owner,input,gammaFile,advanceCommitment);
    for (const to of [deployment.factory,directory.subregistry]) {
      const drop=t.mock.method(owner,"sendRawTransaction",async(args:Parameters<typeof relay>[0])=>{
        assert(isAddressEqual(parseTransaction(args.serializedTransaction).to!,to));
        await relay(args);
        throw Error("Synthetic remaining child acknowledgement loss");
      });
      try { await assert.rejects(create(),/acknowledgement loss/); }
      finally {drop.mock.restore();}
    }
    const gamma=await create();
    assert.deepEqual(await create(),gamma);
    assert(gamma.transactions.some(r=>r.phase==="gamma-register"&&r.status==="success"));
    assert.deepEqual(await createDirectoryChild(client,owner,{...alphaInput,published:true},alphaFile),a);
    await assert.rejects(createDirectoryChild(client,owner,input,childFile("occupied-gamma")),/occupied/);
    assert.equal(await client.getTransactionCount({address:owner.account.address}),start+2);
    const block=await client.getBlock();
    const members=[a,b,gamma];
    for(const own of members)for(const other of members)if(own!==other)
      assert.equal((await proveIsolation(client,own.lender,own.name,other.name,{number:block.number,hash:block.hash})).blocked,true);
  });
  function deniedBy(name: "EACUnauthorizedAccountRoles" | "EACCannotGrantRoles", resource: bigint, role: bigint, caller: Address) {
    return (error: unknown) => {
      const cause = error instanceof BaseError ? error.walk(e => e instanceof ContractFunctionRevertedError) : undefined;
      if (!(cause instanceof ContractFunctionRevertedError) || cause.data?.errorName !== name) return false;
      const args = cause.data.args;
      return args?.[0] === resource && args[1] === role && typeof args[2] === "string" && args[2].toLowerCase() === caller.toLowerCase();
    };
  }
  async function resolvedAt(entry: Pick<typeof a, "name" | "resolver">, queries: Hex[], block: bigint) {
    const { resolver, results } = await resolveCalls(client, entry.name, queries, block);
    assert(isAddressEqual(resolver, entry.resolver), "Expected this lender's authoritative resolver");
    return results;
  }

  await scenario("an incorrect resolver grant stops child registration", async () => {
    const label = "wrong-grant";
    const query = encodeFunctionData({ abi: resolverAbi, functionName: "roles", args: [0n, lenderC.account.address] });
    let changed = false;
    await withRpcFixture((request, reply) => {
      const call = request.params?.[0];
      if (request.method !== "eth_call" || typeof call !== "object" || call.data !== query) return;
      assert.equal(decodeFunctionResult({ abi: resolverAbi, functionName: "roles", data: reply.result as Hex }), editRoles);
      reply.result = encodeFunctionResult({ abi: resolverAbi, functionName: "roles", result: editRoles | (1n << 28n) });
      changed = true;
    }, () => assert.rejects(createLender(client, owner, parent, label, lenderC.account.address, records), /resolver permissions/i));
    assert(changed);
    const state = await client.readContract({ address: directory.subregistry, abi: registryAbi, functionName: "getState", args: [BigInt(labelhash(label))] });
    assert.equal(state.status, 0);
  });

  await scenario("post-initialization lender writes change authoritative text, address and binary data", async () => {
    const node = namehash(a.name), dns = dnsName(a.name), coin = (1n << 31n) | BigInt(sepolia.id);
    const textQuery = encodeFunctionData({ abi: profileAbi, functionName: "text", args: [node, keys.notice] });
    const addrQuery = addressQuery(a.name, coin);
    const dataQuery = encodeFunctionData({ abi: profileAbi, functionName: "data", args: [node, keys.notice] });
    const before = await resolvedAt(a, [textQuery, addrQuery, dataQuery], await client.getBlockNumber());
    const text = "Published by the lender after initialization", bytes = "0x00ff8001";
    assert.notEqual(decodeFunctionResult({ abi: profileAbi, functionName: "text", data: before[0] }), text);
    assert.notEqual(decodeFunctionResult({ abi: profileAbi, functionName: "addr", args: [node, coin], data: before[1] }).toLowerCase(), lenderC.account.address.toLowerCase());
    assert.notEqual(decodeFunctionResult({ abi: profileAbi, functionName: "data", data: before[2] }), bytes);

    const textReceipt = await send(client, lenderA, a.resolver, encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dns, keys.notice, text] }));
    const addrReceipt = await send(client, lenderA, a.resolver, encodeFunctionData({ abi: resolverAbi, functionName: "setAddress", args: [dns, coin, lenderC.account.address] }));
    const dataReceipt = await send(client, lenderA, a.resolver, encodeFunctionData({ abi: resolverAbi, functionName: "setData", args: [dns, keys.notice, bytes] }));
    const [[gotText], [gotAddr], [gotData]] = await Promise.all([
      resolvedAt(a, [textQuery], textReceipt.blockNumber), resolvedAt(a, [addrQuery], addrReceipt.blockNumber), resolvedAt(a, [dataQuery], dataReceipt.blockNumber),
    ]);
    assert.equal(decodeFunctionResult({ abi: profileAbi, functionName: "text", data: gotText }), text);
    assert.equal(decodeFunctionResult({ abi: profileAbi, functionName: "addr", args: [node, coin], data: gotAddr }).toLowerCase(), lenderC.account.address.toLowerCase());
    assert.equal(decodeFunctionResult({ abi: profileAbi, functionName: "data", data: gotData }), bytes);
  });

  await scenario("a delegated notice key can publish only notice text on its lender's resolver", async () => {
    const delegate = lenderC.account.address, dns = dnsName(a.name);
    const setter = encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dns, keys.notice, ""] });
    const grant = await send(client, lenderA, a.resolver, encodeFunctionData({ abi: resolverAbi, functionName: "grantSetterRoles", args: [setter, delegate] }));
    for (const [resource, expected] of [[0n, 0n], [noticeResource, 0x10n], [rateResource, 0n]] as const) {
      assert.equal(await client.readContract({ address: a.resolver, abi: resolverAbi, functionName: "roles", args: [resource, delegate], blockNumber: grant.blockNumber }), expected);
    }
    const notice = "Second key notice";
    const receipt = await send(client, lenderC, a.resolver, encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dns, keys.notice, notice] }));
    const notices = await Promise.all([a, b].map(async entry => {
      const query = encodeFunctionData({ abi: profileAbi, functionName: "text", args: [namehash(entry.name), keys.notice] });
      const [reply] = await resolvedAt(entry, [query], receipt.blockNumber);
      return decodeFunctionResult({ abi: profileAbi, functionName: "text", data: reply });
    }));
    assert.deepEqual(notices, [notice, records.notice]);
    const own = { account: lenderC.account, address: a.resolver, abi: resolverAbi } as const;
    await assert.rejects(client.simulateContract({ ...own, functionName: "setText", args: [dns, keys.rateBps, "1"] }), deniedBy("EACUnauthorizedAccountRoles", rateResource, 0x10n, delegate));
    await assert.rejects(client.simulateContract({ ...own, functionName: "setData", args: [dns, keys.notice, "0x01"] }), deniedBy("EACUnauthorizedAccountRoles", noticeResource, 1n << 24n, delegate));
    await assert.rejects(client.simulateContract({ ...own, functionName: "grantSetterRoles", args: [setter, lenderB.account.address] }), deniedBy("EACCannotGrantRoles", noticeResource, 0x10n, delegate));
    await assert.rejects(client.simulateContract({ ...own, address: b.resolver, functionName: "setText", args: [dnsName(b.name), keys.notice, notice] }), deniedBy("EACUnauthorizedAccountRoles", noticeResource, 0x10n, delegate));
  });

  await scenario("lenders have separate resolver permissions and cannot grant all roles, change registry pointers, register siblings or change the parent", async () => {
    assert(!isAddressEqual(a.resolver, b.resolver));
    for (const [entry, own, other] of [[a, lenderA, lenderB], [b, lenderB, lenderA]] as const) {
      assert.equal(await client.readContract({ address: entry.resolver, abi: resolverAbi, functionName: "roles", args: [0n, own.account.address] }), editRoles);
      assert.equal(await client.readContract({ address: entry.resolver, abi: resolverAbi, functionName: "roles", args: [0n, other.account.address] }), 0n);
    }
    await assert.rejects(client.simulateContract({ account: lenderB.account, address: a.resolver, abi: resolverAbi, functionName: "setText", args: [dnsName(a.name), keys.notice, "Wrong lender"] }), deniedBy("EACUnauthorizedAccountRoles", noticeResource, 0x10n, lenderB.account.address));
    await assert.rejects(client.simulateContract({ account: lenderA.account, address: a.resolver, abi: resolverAbi, functionName: "grantRootRoles", args: [allRoles, lenderA.account.address] }), deniedBy("EACCannotGrantRoles", 0n, allRoles, lenderA.account.address));
    const denied = (error: unknown) => error instanceof BaseError && error.walk(e => e instanceof ExecutionRevertedError) instanceof ExecutionRevertedError;
    for (const [to, data] of [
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
    assert.deepEqual(result.lenders.map(l => l.name), [a.name, b.name, c.name, "gamma."+parent]);
    assert.equal(result.rejected.length, 5);
    for (const [label, pattern] of [["missing", /Missing required text record: notice/], ["malformed", /Malformed unsigned integer/], ["unresolved", /lender ETH address/], ["unwired", /lender resolver/], ["removed", /not registered or has expired/]] as const) assert.match(result.rejected.find(r => r.name === `${label}.${parent}`)?.reason ?? "", pattern);
  });

  await scenario("expiry and repeated registration events cannot leave an accepted stale or duplicated lender", async () => {
    await send(client, owner, directory.subregistry, encodeFunctionData({ abi: registryAbi, functionName: "unregister", args: [BigInt(labelhash("beta"))] }));
    const afterRemoval=await client.getTransactionCount({address:owner.account.address});
    await assert.rejects(createBeta(),/not registered|discovery|expired/);
    assert.equal(await client.getTransactionCount({address:owner.account.address}),afterRemoval);
    await send(client, owner, directory.subregistry, encodeFunctionData({ abi: registryAbi, functionName: "register", args: ["beta", owner.account.address, zeroAddress, b.resolver, 0n, 9999999999n] }));
    await assert.rejects(createBeta(),/discovery/);
    assert.equal(await client.getTransactionCount({address:owner.account.address}),afterRemoval+1);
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

  mark("evidence/blocks and receipts");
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
  complete = true;
});
