import { GATE_FILE } from "../services/overnight/gate";
import { deploymentArtifact } from "../services/overnight/ledger";
import {
  EXIT,
  STOP_FILE,
  WORKER_FILE,
  WORKER_LOCK,
  acquireLock,
  journalsIdle,
  runWorker,
  workerApi,
} from "../services/overnight/live-worker";
import { RUN_FILE, createScenarioState } from "../services/overnight/run-state";
import { sliceNetwork } from "../services/overnight/slice";
import { loadMarketDesk, readPublicStore } from "../services/overnight/store";
import { runLiveSlice } from "./slice";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

// Started once by the owner's systemd unit, from the worker's own state directory, which holds the
// journals. After that it serves visitor requests unattended within its caps. It never prints keys,
// journals or environment values, and it only talks to the web app over loopback.
const weibar = (hbar: string) => {
  if (!/^\d{1,9}(\.\d{1,8})?$/.test(hbar)) refuse("Balance floors are HBAR amounts with up to 8 decimals.");
  const [whole, fraction = ""] = hbar.split(".");
  return (BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, "0"))) * 10_000_000_000n;
};
function refuse(message: string): never {
  console.error(message);
  process.exit(EXIT.refused);
}
async function main() {
  const { values } = parseArgs({
    options: {
      broadcast: { type: "boolean" },
      web: { type: "string", default: "http://127.0.0.1:3076" },
      "daily-max": { type: "string", default: "12" },
      "min-operator-hbar": { type: "string", default: "25" },
      "min-agent-hbar": { type: "string", default: "5" },
      "poll-seconds": { type: "string", default: "5" },
    },
  });
  if (!values.broadcast || process.env.OVERNIGHT_TESTNET_GO !== "yes")
    refuse("The live worker requires ambient OVERNIGHT_TESTNET_GO=yes and --broadcast.");
  if (process.env.OVERNIGHT_LIVE_LANE === "off") refuse("The live lane is switched off for this worker.");
  const token = process.env.OVERNIGHT_LIVE_WORKER_TOKEN?.trim() ?? "";
  if (token.length < 32) refuse("Set OVERNIGHT_LIVE_WORKER_TOKEN to the same 32 or more characters as the web app.");
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/.test(values.web))
    refuse("The worker only talks to the web app over loopback HTTP, for example http://127.0.0.1:3076.");
  const dailyMax = Number(values["daily-max"]),
    pollMs = Number(values["poll-seconds"]) * 1000;
  if (!Number.isInteger(dailyMax) || dailyMax < 1 || dailyMax > 100) refuse("--daily-max must be 1 to 100.");
  if (!Number.isInteger(pollMs) || pollMs < 1000 || pollMs > 60_000) refuse("--poll-seconds must be 1 to 60.");
  const floors = { operator: weibar(values["min-operator-hbar"]), agent: weibar(values["min-agent-hbar"]) };
  if (existsSync(STOP_FILE)) {
    console.log("STOP file present. The worker exits without claiming.");
    return EXIT.stopped;
  }
  for (const name of ["HEDERA_OPERATOR_ID", "HEDERA_OPERATOR_KEY"])
    if (!process.env[name]?.trim()) refuse("Set " + name + " in the worker's protected environment file.");
  for (const file of [".overnight.json", ".desk.json", GATE_FILE, RUN_FILE])
    if (!existsSync(file)) refuse("Start the worker from its state directory, which holds the signing journals.");
  try {
    deploymentArtifact("feed");
    deploymentArtifact("market");
  } catch {
    refuse(
      "The verified Foundry deployment artifacts are missing or differ from their pins. Copy packages/foundry/out from the signing computer into the state directory.",
    );
  }
  const release = acquireLock(WORKER_LOCK);
  if (!release) refuse("Another worker holds this state directory, or its lock is unreadable.");
  let stopping = false;
  process.on("SIGTERM", () => (stopping = true));
  process.on("SIGINT", () => (stopping = true));
  try {
    const idle = async () => journalsIdle(createScenarioState(RUN_FILE).read());
    if (!(await idle())) {
      console.error("The journals have unfinished work. Resume it with the CLI before starting the worker.");
      return EXIT.refused;
    }
    const outcome = await runWorker({
      api: workerApi(values.web, token),
      async run(report) {
        const result = await runLiveSlice(true, { gateFile: resolve(GATE_FILE) }, report);
        if ("status" in result) throw Error("The slice returned an explicit closure instead of a repaid run.");
        return result;
      },
      idle,
      async funds() {
        const agent = readPublicStore()?.accounts.find(a => a.role === "agent");
        if (!agent) throw Error("The agent account is not set up.");
        const network = sliceNetwork(),
          head = await network.head!();
        const [operator, borrower] = await Promise.all([
          network.balance(loadMarketDesk().operator, head.number),
          network.balance(agent.address, head.number),
        ]);
        return operator >= floors.operator && borrower >= floors.agent;
      },
      stopped: () => stopping || existsSync(STOP_FILE),
      now: Date.now,
      sleep: ms => new Promise(done => setTimeout(done, ms)),
      log: line => console.log(line),
      dailyMax,
      pollMs,
      file: WORKER_FILE,
    });
    return outcome === "stopped" ? EXIT.stopped : EXIT.halted;
  } finally {
    release();
  }
}
if (require.main === module)
  main().then(
    code => process.exit(code),
    () => {
      console.error("The live worker stopped unexpectedly. Preserve the journals before restarting it.");
      process.exit(1);
    },
  );
