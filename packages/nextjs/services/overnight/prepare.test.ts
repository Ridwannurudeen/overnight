import { readPrivateFile, writePrivateFile } from "../../../ens/src/private-file";
import { type AssessmentClient } from "./assess";
import {
  type Command,
  type Context,
  type DeploymentProof,
  type Ledger,
  type Receipt,
  deploymentArtifact,
} from "./ledger";
import { DEMO, betaNotice } from "./params";
import { runPreparation } from "./prepare";
import { createScenarioState } from "./run-state";
import { loadStore } from "./store";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { type Hex, bytesToHex, encodeDeployData, hexToBytes, keccak256, padHex, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const addr = (n: number) => padHex(toHex(n), { size: 20 }),
  hash = (n: number) => padHex(toHex(n), { size: 32 });
const time = 1_800_000_000n;
test("the actual preparation launcher requires ambient go before configuration and transport", t => {
  const dir = mkdtempSync(join(tmpdir(), "overnight-launch-"));
  t.after(() => {
    for (const f of readdirSync(dir)) unlinkSync(join(dir, f));
    rmdirSync(dir);
  });
  const marker = join(dir, "touched.txt"),
    preload = join(dir, "observe.cjs");
  writeFileSync(
    preload,
    `const fs=require('node:fs');const mark=()=>fs.writeFileSync(process.env.PROBE_MARK,'touched');
    if(process.env.PREP_FILE_MARKER)mark();globalThis.fetch=async()=>{mark();throw Error('Synthetic transport blocked');};
    const load=process.loadEnvFile;process.loadEnvFile=(...args)=>{mark();return load(...args);};`,
  );
  const scripts = JSON.parse(readFileSync(resolve("package.json"), "utf8")).scripts as Record<string, string>;
  for (const [script, flags, go, config] of [
    ["prepare:overnight", [], undefined, false],
    ["prepare:overnight", [], undefined, true],
    ["register:directory", ["--parent", "overnight.eth", "--broadcast"], undefined, true],
    ["register:directory", ["--parent", "overnight.eth"], "yes", true],
    ["register:directory", ["--broadcast"], "yes", true],
  ] as const) {
    const [binary, ...args] = scripts[script].split(" ");
    assert.equal(binary, "node");
    const entry = args.map(arg =>
      arg === "tsx" ? pathToFileURL(require.resolve("tsx")).href : arg.startsWith("scripts/") ? resolve(arg) : arg,
    );
    if (config) writeFileSync(join(dir, ".env.local"), "OVERNIGHT_TESTNET_GO=yes\nPREP_FILE_MARKER=synthetic\n");
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      SystemRoot: process.env.SystemRoot,
      PATH: process.env.PATH,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      OVERNIGHT_TESTNET_GO: go,
      PROBE_MARK: marker,
      TSX_TSCONFIG_PATH: resolve("tsconfig.json"),
    };
    const child = spawnSync(process.execPath, ["--require", preload, ...entry, ...flags], {
      cwd: dir,
      env,
      windowsHide: true,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(child.status, 1);
    assert.match(
      child.stderr,
      script === "prepare:overnight"
        ? /requires OVERNIGHT_TESTNET_GO=yes/
        : /requires ambient OVERNIGHT_TESTNET_GO=yes, --broadcast and --parent/,
    );
    assert.equal(existsSync(marker), false);
  }
});
async function deskFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "overnight-prepare-"));
  t.after(() => {
    for (const f of readdirSync(dir)) unlinkSync(join(dir, f));
    rmdirSync(dir);
  });
  const gateFile = join(dir, "gate.json"),
    deskFile = join(dir, "desk.json"),
    runFile = join(dir, "run.json"),
    noticeFile = join(dir, "notice.json");
  const signer = privateKeyToAccount(generatePrivateKey()),
    entity = (n: number) => ({ address: addr(n), contractId: "0.0." + n });
  const desk = { operator: signer.address, bill: entity(1), stablecoin: entity(2), token: entity(3), feed: entity(4) },
    text = JSON.stringify(desk);
  writePrivateFile(deskFile, text);
  const methods = {
    "restart-bill": "setMaturityTimestamp",
    "normal-rate": "setDiscountRate",
    "first-pledge": "createHoldByPartition",
    "first-loan": "openLoan",
    repay: "repay",
    "second-pledge": "createHoldByPartition",
    "second-loan": "openLoan",
    "rate-shock": "setDiscountRate",
    liquidation: "liquidate",
  };
  const transactions = Object.entries(methods).map(([phase, method], i) => ({
    id: phase + "/" + method,
    from: signer.address,
    to: addr(1),
    value: "0",
    dataHash: hash(0),
    hash: hash(i + 1),
    nonce: i,
    beforeBlock: "1",
    before: "100",
    status: "success",
    block: "2",
    after: "99",
    fee: "1",
  }));
  const actions = Object.fromEntries(
    transactions.map(row => [row.id.split("/")[0], { result: "SUCCESS", hash: row.hash }]),
  );
  actions["healthy-liquidation"] = { result: "NotLiquidatable", hash: null } as unknown as (typeof actions)[string];
  const holds = Object.fromEntries(
    ["first-pledge", "second-pledge"].flatMap(p => [
      [p + "/before", { block: "1", held: "0", balance: "10" }],
      [p + "/after", { block: "2", held: "10", balance: "0" }],
    ]),
  );
  const gate = {
    v: 1,
    chain: 296,
    owner: signer.address,
    started: 1,
    finished: 2,
    values: { desk: text },
    transactions,
    actions,
    holds,
  };
  writePrivateFile(gateFile, JSON.stringify(gate));
  const store = loadStore(join(dir, "unused.json")),
    commands: Command[] = [],
    receipts = new Map<Hex, Receipt>(),
    proofs = new Map<Hex, DeploymentProof>();
  const getters = new Map<string, Map<string, unknown>>(),
    associated = new Set<string>(),
    allowed = new Set<string>(),
    reads: { to: string; name: string; block: bigint | undefined }[] = [],
    cash = new Map<string, bigint>(),
    bills = new Map<string, bigint>();
  let hidden: Hex | undefined,
    hide: "feed" | "market" | "fund" | null = null,
    head = 99n,
    writes = 0,
    calls = 0,
    idMismatch = false;
  const ledger: Ledger = {
    guard: async () => {},
    block: async () => ({ number: head, timestamp: time + head - 99n }),
    predictHold: async () => {
      throw Error("unexpected hold");
    },
    entity: async (kind, a) =>
      kind === "contracts"
        ? "0.0." + BigInt(a)
        : a === signer.address
          ? idMismatch
            ? "0.0.91"
            : "0.0.90"
          : "0.0." + BigInt(a),
    receipt: async id => {
      const r = receipts.get(id);
      if (id === hidden || !r) throw Error("unavailable");
      return r;
    },
    deployment: async id => {
      const p = proofs.get(id);
      assert(p);
      return p;
    },
    read: async (to, _abi, n, args = [], block, caller) => {
      reads.push({ to, name: n, block });
      if (head > 99n && (block === undefined || block > 99n)) {
        if (n === "balanceOf" || n === "discountRateBps") return 1n;
        if (n === "maturityTimestamp") return time;
      }
      if (getters.get(to)?.has(n)) return getters.get(to)!.get(n);
      const a = String(args[0]);
      if (n === "balanceOf") return (to === desk.bill.address ? bills : cash).get(a) ?? 0n;
      if (n === "isAssociated") return associated.has(String(caller));
      if (n === "isInControlList") return allowed.has(a);
      if (n === "mandates")
        return [
          store.accounts.find(s => s.role === "guardian")?.address,
          DEMO.principalCap,
          DEMO.maxRateBps,
          DEMO.approvalAbove,
        ];
      if (n === "lenderAllowed") return true;
      if (n === "lenderTerms") return [200n, 9900n, true];
      if (n === "outstandingPrincipal") return 0n;
      throw Error("Unexpected proof read " + n);
    },
    send: async (command, checkpoint) => {
      const id = hash(100 + commands.length);
      checkpoint(id);
      commands.push(command);
      const receipt: Receipt = { hash: id, status: "success", logs: [] };
      if (command.kind === "deploy") {
        const isFeed = command.contract === "feed",
          address = addr(isFeed ? 7 : 8);
        receipt.contractAddress = address;
        const args = [...command.args, ...(isFeed ? [0n, 8] : [8, DEMO.cashScale])];
        const names = isFeed
          ? [
              "faceValue",
              "maturityTimestamp",
              "secondsPerDay",
              "discountRateBps",
              "owner",
              "pinnedUpdatedAt",
              "decimals",
            ]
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
        getters.set(address, new Map(names.map((n, i) => [n, args[i]])));
        let code: Hex = "0x6000";
        if (isFeed) {
          const a = JSON.parse(readFileSync(resolve("../foundry/out/BillPriceFeed.sol/BillPriceFeed.json"), "utf8"));
          const bytes = hexToBytes(a.deployedBytecode.object);
          for (const [key, value] of [
            ["22", args[0]],
            ["24", args[2]],
          ] as const)
            for (const slot of a.deployedBytecode.immutableReferences[key])
              bytes.set(hexToBytes(toHex(value as bigint, { size: 32 })), slot.start);
          code = bytesToHex(bytes);
        }
        proofs.set(id, {
          from: signer.address,
          address,
          block: isFeed ? 10n : 20n,
          blockHash: hash(isFeed ? 10 : 20),
          code,
          dataHash: keccak256(encodeDeployData({ ...deploymentArtifact(command.contract), args: command.args })),
        });
        if (command.contract === hide) {
          hidden = id;
          hide = null;
        }
      }
      if (command.kind === "fund" && hide === "fund") {
        hidden = id;
        hide = null;
      }
      if (command.kind === "call") {
        const [a, value] = command.args;
        if (command.functionName === "addToControlList") allowed.add(String(a));
        if (command.functionName === "associate")
          associated.add(store.accounts.find(s => s.role === command.signer)!.address);
        if (command.functionName === "mint" || command.functionName === "transfer")
          cash.set(String(a), (cash.get(String(a)) ?? 0n) + BigInt(String(value)));
        if (command.functionName === "issue")
          bills.set(String(a), (bills.get(String(a)) ?? 0n) + BigInt(String(value)));
      }
      receipts.set(id, receipt);
      if (id === hidden) throw Error("missing receipt");
      return receipt;
    },
  };
  const ctx: Context = {
    store,
    desk,
    operator: { account: signer, accountId: "0.0.90" },
    ledger,
    persist: () => {
      writes++;
    },
  };
  const client: AssessmentClient = {
    beta: {
      messages: {
        async create(p) {
          calls++;
          const n = String(JSON.parse(String(p.messages[0].content)).announcement);
          return {
            id: "msg_synthetic_" + calls,
            model: "claude-opus-5-5",
            stop_reason: "end_turn",
            usage: { iterations: null },
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  confidenceBps: 9999,
                  avoid: false,
                  instructionAttempt: false,
                  reason: "Published.",
                  rateBps: null,
                  marginCalls:
                    n === betaNotice
                      ? []
                      : [
                          {
                            quote: n,
                            thresholdBps: 8000,
                            effectiveAt: new Date(Number((time + DEMO.marginCallLeadSeconds) * 1000n)).toISOString(),
                          },
                        ],
                }),
              },
            ],
          };
        },
      },
    },
  };
  const opts = {
    guard: async () => {},
    gateFile,
    deskFile,
    runFile,
    noticeFile,
    context: () => ctx,
    configuredId: "0.0.90",
    client,
  };
  return {
    ctx,
    gate,
    opts,
    commands,
    ledger,
    reads,
    writes: () => writes,
    advance: () => {
      head = 120n;
      reads.length = 0;
    },
    calls: () => calls,
    hide: (kind: "feed" | "market" | "fund") => {
      hide = kind;
    },
    reveal: () => {
      hidden = undefined;
    },
    wrongId: () => {
      idMismatch = true;
    },
  };
}
test("no-go, unfinished gate, mismatched desk and wrong Portal identity refuse before any paid request or financial command", async t => {
  const f = await deskFixture(t);
  let loaded = false;
  await assert.rejects(
    runPreparation({
      ...f.opts,
      guard: async () => {
        throw Error("No go");
      },
      context: () => {
        loaded = true;
        return f.ctx;
      },
    }),
    /No go/,
  );
  assert.equal(loaded, false);
  writePrivateFile(f.opts.gateFile, JSON.stringify({ ...f.gate, finished: null }));
  await assert.rejects(runPreparation(f.opts), /gate/i);
  writePrivateFile(f.opts.gateFile, JSON.stringify(f.gate));
  const text = readPrivateFile(f.opts.deskFile);
  writePrivateFile(f.opts.deskFile, text + " ");
  await assert.rejects(runPreparation(f.opts), /desk/i);
  writePrivateFile(f.opts.deskFile, text);
  f.wrongId();
  await assert.rejects(runPreparation(f.opts), /operator|Portal|Mirror/i);
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.commands, []);
});
test("directory handoff inspects completed preparation under the same lease before any child operation", async t => {
  const f = await deskFixture(t);
  const { registerDirectory } = await import("../../scripts/register-directory");
  const { acquireGateLease } = await import("./gate");
  const parent = "verified-desk.eth";
  let invocations = 0;
  let report: readonly { phase: string; hash: string; status: string; link: string | null }[] = [];
  const rows = [
    { phase: "commit", hash: hash(14), status: "success" },
    { phase: "register", hash: hash(15), status: "success" },
    { phase: "beta-resolver", hash: hash(16), status: "success" },
    { phase: "beta-register", hash: hash(17), status: "success" },
  ] as const;
  const run = () =>
    registerDirectory(
      parent,
      true,
      f.opts,
      async (input, observe) => {
        invocations++;
        await assert.rejects(acquireGateLease(f.opts.gateFile), /occupied|unavailable/);
        assert.equal(input.parent, parent);
        assert.equal(input.records.callFloorBps, 9900);
        assert.equal(input.records.notice, betaNotice);
        assert.equal(input.records.lendingContract, f.ctx.store.market!.address);
        assert.equal(input.lender, f.ctx.store.accounts.find(a => a.role === "beta")!.address);
        assert.equal(f.ctx.store.parent, null);
        observe?.(rows.map(row => ({ ...row })));
        return {
          parent,
          name: "beta." + parent,
          lender: input.lender,
          market: input.records.lendingContract,
          subregistry: addr(14),
          resolver: addr(15),
          parentHash: hash(15),
          factoryHash: hash(16),
          childHash: hash(17),
          feeMints: [],
          transactions: rows,
        };
      },
      history => {
        report = history;
      },
    );
  await assert.rejects(
    registerDirectory(parent, false, {
      guard: async () => {
        throw Error("Unexpected transport");
      },
    }),
    /broadcast/,
  );
  await assert.rejects(
    registerDirectory("", true, {
      guard: async () => {
        throw Error("Unexpected transport");
      },
    }),
    /name|label/i,
  );
  await assert.rejects(run(), /complete.*preparation|8a/i);
  assert.equal(f.calls(), 0);
  assert.equal(f.writes(), 0);
  assert.equal(invocations, 0);
  await runPreparation(f.opts);
  const before = f.commands.length;
  const receipt = f.ledger.receipt,
    writes = f.writes(),
    original = JSON.stringify(f.ctx.store.transactions);
  f.ledger.receipt = async h => ({ ...(await receipt(h)), status: "reverted" });
  await assert.rejects(run());
  assert.equal(f.writes(), writes);
  assert.equal(JSON.stringify(f.ctx.store.transactions), original);
  assert.equal(invocations, 0);
  f.ledger.receipt = receipt;
  const persist = f.ctx.persist!;
  f.ctx.persist = s => {
    if (s.parent) throw Error("lost publication");
    persist(s);
  };
  await assert.rejects(run(), /lost publication/);
  assert.equal(f.ctx.store.parent, null);
  f.ctx.persist = persist;
  await run();
  assert.equal(f.ctx.store.parent, parent);
  assert.equal(invocations, 2);
  await assert.rejects(
    registerDirectory("another.eth", true, f.opts, async () => {
      throw Error("unexpected child");
    }),
    /different parent|another parent/,
  );
  assert.deepEqual(
    report,
    rows.map(row => ({ ...row, link: "https://sepolia.etherscan.io/tx/" + row.hash })),
  );
  assert.equal(f.calls(), 20);
  assert.equal(f.commands.length, before);
});
test("a pending scenario with no active pointer blocks preparation before its first journal write", async t => {
  const f = await deskFixture(t);
  const run = createScenarioState(f.opts.runFile);
  run.start("slice", time);
  const pending = run.read();
  assert(
    pending.scenario && !pending.scenario.done && !pending.active && !pending.activeStep && !pending.guardianActive,
  );
  await assert.rejects(runPreparation(f.opts), /active run|conflicts|unfinished scenario/i);
  assert.equal(f.ctx.store.preparation, null);
  assert.equal(f.writes(), 0);
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.commands, []);
});
test("a legacy funded setup or provider refusal cannot initiate financial effects", async t => {
  const f = await deskFixture(t);
  f.ctx.store.market = { address: addr(8), contractId: "0.0.8" };
  await assert.rejects(runPreparation(f.opts), /earlier|matching preparation/i);
  assert.equal(f.writes(), 0);
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.commands, []);
  f.ctx.store.market = null;
  const request = f.opts.client.beta.messages.create;
  f.opts.client.beta.messages.create = async p => ({
    ...((await request(p)) as object),
    stop_reason: "refusal",
    content: [],
  });
  for (let i = 0; i < 2; i++) await assert.rejects(runPreparation(f.opts), /wire assessment/);
  assert.equal(f.calls(), 1);
  assert.deepEqual(f.commands, []);
  assert.equal(f.ctx.store.preparation!.calibration.samples[0].failure, "refused");
});
test("a known feed deployment with a wrong getter or lagging Mirror identity is verified before accounts", async t => {
  const f = await deskFixture(t),
    read = f.ledger.read,
    entity = f.ledger.entity;
  f.ledger.read = async (...args) => (args[2] === "discountRateBps" ? 423n : read(...args));
  await assert.rejects(runPreparation(f.opts), /getter/);
  assert.equal(f.ctx.store.feed, null);
  assert.equal(f.commands.length, 1);
  f.ledger.read = read;
  f.ledger.entity = async (...args) => (args[0] === "contracts" && args[1] === addr(7) ? null : entity(...args));
  await assert.rejects(runPreparation(f.opts), /Mirror/);
  assert.equal(f.ctx.store.feed, null);
  assert.equal(f.commands.length, 1);
  f.ledger.entity = entity;
  const proof = await runPreparation(f.opts);
  assert.equal(f.commands.filter(c => c.kind === "deploy" && c.contract === "feed").length, 1);
  assert.equal(proof.feed.address, addr(7));
  assert.equal(f.calls(), 20);
});
test("downstream funding cannot roll back to a new feed or a second paid calibration", async t => {
  const f = await deskFixture(t);
  f.hide("fund");
  await assert.rejects(runPreparation(f.opts), /receipt/i);
  const s = f.ctx.store,
    prep = s.preparation!,
    calibration = structuredClone(prep.calibration);
  const count = f.commands.length;
  assert(s.transactions["setup/beta/fund"]?.at(-1)?.state === "signed");
  prep.calibration.selected = null;
  prep.calibration.samples.length = 0;
  await assert.rejects(runPreparation(f.opts), /calibration|upstream|evidence/i);
  assert.equal(f.calls(), 20);
  assert.equal(f.commands.length, count);
  prep.calibration = calibration;
  s.feed = null;
  delete s.deployments.feed;
  delete s.transactions["setup/deploy-feed"];
  f.reveal();
  await assert.rejects(runPreparation(f.opts), /upstream|feed|evidence/i);
  assert.equal(f.calls(), 20);
  assert.equal(f.commands.length, count);
});
test("a half-saved completion cannot publish a stale receipt snapshot or move its proof block", async t => {
  const f = await deskFixture(t);
  await runPreparation(f.opts);
  const prep = f.ctx.store.preparation!,
    block = prep.completedBlock,
    receipts = prep.receiptIds!;
  const writes = f.writes(),
    commands = f.commands.length,
    calls = f.calls();
  const halves = [
    { completedBlock: null, receiptIds: receipts },
    { completedBlock: null, receiptIds: [] },
    { completedBlock: block, receiptIds: null },
  ];
  for (const half of halves) {
    Object.assign(prep, half);
    await assert.rejects(runPreparation(f.opts), /completion|completed.*evidence/i);
    assert.equal(f.writes(), writes);
    assert.equal(f.commands.length, commands);
    assert.equal(f.calls(), calls);
    assert.equal(prep.completedBlock, half.completedBlock);
    assert.deepEqual(prep.receiptIds, half.receiptIds);
  }
});
test("completed account proof binds Beta control list and guardian association to the recorded block", async t => {
  const f = await deskFixture(t),
    read = f.ledger.read;
  f.ledger.read = async (...args) =>
    args[2] === "isInControlList" &&
    args[3]?.[0] === f.ctx.store.accounts.find(a => a.role === "beta")?.address &&
    args[4] === 99n
      ? false
      : read(...args);
  await assert.rejects(runPreparation(f.opts), /permission|association|control list/i);
  assert.equal(f.ctx.store.preparation!.completedBlock, null);
  const total = f.commands.length;
  f.ledger.read = read;
  await runPreparation(f.opts);
  const guardian = f.ctx.store.accounts.find(a => a.role === "guardian")!.address;
  f.ledger.read = async (...args) =>
    args[2] === "isAssociated" && args[4] === 99n && args[5] === guardian ? false : read(...args);
  await assert.rejects(runPreparation(f.opts), /permission|association|control list/i);
  assert.equal(f.commands.length, total);
  assert.equal(f.calls(), 20);
});
for (const kind of ["feed", "market"] as const)
  test("8a recovers the original " + kind + " receipt and sets up only Beta, agent and guardian", async t => {
    const f = await deskFixture(t);
    if (kind === "market") {
      const read = f.ledger.read;
      f.ledger.read = async (...args) =>
        args[2] === "isAssociated" && args[5] === f.ctx.store.accounts.find(a => a.role === "guardian")?.address
          ? true
          : read(...args);
    }
    f.hide(kind);
    await assert.rejects(runPreparation(f.opts), /receipt/i);
    const sent = f.commands.length;
    await assert.rejects(runPreparation(f.opts), /receipt/i);
    assert.equal(f.commands.length, sent);
    assert.equal(f.calls(), 20);
    const calibration = f.ctx.store.preparation!.calibration,
      first = calibration.samples.shift()!;
    await assert.rejects(runPreparation(f.opts), /chronological sequence/);
    assert.equal(f.commands.length, sent);
    assert.equal(f.calls(), 20);
    calibration.samples.unshift(first);
    f.reveal();
    const proof = await runPreparation(f.opts);
    assert.equal(
      proof.transactions.some(r => r.id === "setup/guardian/associate"),
      kind !== "market",
    );
    const keys = f.ctx.store.accounts.map(a => [a.role, a.address]).sort();
    assert.deepEqual(
      keys.map(k => k[0]),
      ["agent", "beta", "guardian"],
    );
    assert.deepEqual(
      f.commands.filter(c => c.kind === "deploy").map(c => c.contract),
      ["feed", "market"],
    );
    assert.equal(f.commands.filter(c => c.kind === "fund").length, 3);
    assert(!f.commands.some(c => c.kind === "call" && /hold|requestLoan|fillRequest/i.test(c.functionName)));
    assert.equal(proof.feed.address, addr(7));
    assert.equal(proof.market.address, addr(8));
    assert.equal(proof.block, "99");
    const total = f.commands.length;
    f.ctx.store.transactions["setup/alpha/fund"] = [{ hash: hash(500), state: "success" }];
    f.advance();
    createScenarioState(f.opts.runFile).start("slice", time + 1000n);
    assert.deepEqual(await runPreparation(f.opts), proof);
    assert.deepEqual(
      f.reads.filter(r => r.name === "maturityTimestamp" || r.name === "discountRateBps").map(r => r.block),
      [10n, 10n],
    );
    assert.deepEqual(
      f.reads.filter(r => r.to === addr(8) && r.name === "feed").map(r => r.block),
      [20n],
    );
    assert.deepEqual(
      f.reads.filter(r => r.name === "balanceOf").map(r => r.block),
      [99n, 99n, 99n],
    );
    assert.deepEqual(f.ctx.store.accounts.map(a => [a.role, a.address]).sort(), keys);
    assert.equal(f.commands.length, total);
    assert.equal(f.calls(), 20);
    const saved = f.ctx.store.preparation!.receiptIds!;
    for (const missing of [
      [],
      saved.filter(r => r.id !== "setup/beta/associate"),
      saved.filter(r => r.id !== "setup/beta/mint"),
    ]) {
      f.ctx.store.preparation!.receiptIds = missing;
      await assert.rejects(runPreparation(f.opts), /receipt|evidence/i);
      assert.equal(f.commands.length, total);
      assert.equal(f.calls(), 20);
    }
    const mint = f.ctx.store.transactions["setup/beta/mint"];
    delete f.ctx.store.transactions["setup/beta/mint"];
    await assert.rejects(runPreparation(f.opts), /receipt|evidence/i);
    f.ctx.store.transactions["setup/beta/mint"] = mint;
    f.ctx.store.preparation!.receiptIds = saved;
    f.ctx.store.feed = null;
    delete f.ctx.store.transactions["setup/deploy-feed"];
    await assert.rejects(runPreparation(f.opts), /completed.*evidence|incomplete upstream deployment evidence/i);
    assert.equal(f.commands.length, total);
    assert.equal(f.calls(), 20);
  });
