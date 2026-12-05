// Pledge, borrow, repay and liquidate on Hedera testnet through the starter kit's desk.
// Run from packages/nextjs: yarn gate
import { readPrivateFile, writePrivateFile } from "../../ens/src/private-file";
import fs from "node:fs";
import { requireTestnetGo } from "~~/services/overnight/ledger";
import { runAction } from "~~/services/repo/actions";
import { HASHSCAN_URL } from "~~/services/repo/constants";
import { type Desk, completeSetup, getDesk, state } from "~~/services/repo/desk";
import { runSetup } from "~~/services/repo/setup";
import type { ActionRequest } from "~~/types/repo";

// Setup takes minutes and spends test HBAR, so the desk is kept between runs. It holds the demo borrower's key
// and is ignored by git.
const DESK_FILE = ".desk.json";

const save = () =>
  writePrivateFile(
    DESK_FILE,
    JSON.stringify(getDesk(), (_, value) => (typeof value === "bigint" ? value.toString() : value), 2),
  );

const load = (): Desk =>
  JSON.parse(readPrivateFile(DESK_FILE), (key, value) =>
    (key === "holdId" || key === "loanId") && value !== null ? BigInt(value) : value,
  );

async function setUp() {
  const reported = new Set<string>();
  const report = () => {
    for (const step of state().setup.steps) {
      if (step.status !== "done" || reported.has(step.id)) continue;
      reported.add(step.id);
      console.log(`setup ${step.id}: ${step.detail}`);
    }
  };
  const timer = setInterval(report, 2_000);
  await runSetup();
  clearInterval(timer);
  report();
  const { error } = state().setup;
  if (error) throw new Error(error);
  save();
}

async function act(request: ActionRequest, expected = "SUCCESS") {
  const result = await runAction(request);
  save();
  const link = result.txHash ? ` ${HASHSCAN_URL}/transaction/${result.txHash}` : "";
  console.log(`${request.type}: ${result.result}. ${result.message}${link}`);
  if (result.result !== expected) throw new Error(`${request.type}: expected ${expected}, got ${result.result}`);
}

async function main() {
  await requireTestnetGo();
  const started = Date.now();
  if (fs.existsSync(DESK_FILE)) completeSetup(load());
  else await setUp();

  await act({ type: "restart-bill" });
  await act({ type: "shock", bps: "500" });

  // Borrow and repay: the bills never leave the borrower.
  await act({ type: "pledge", amount: "10" });
  await act({ type: "open", amount: "5000" });
  await act({ type: "repay" });

  // Borrow near the limit, then let a rate shock take the collateral.
  await act({ type: "pledge", amount: "10" });
  await act({ type: "open", amount: "9600" });
  await act({ type: "liquidate" }, "NotLiquidatable");
  await act({ type: "shock", bps: "3000" });
  await act({ type: "liquidate" });

  console.log(`gate passed in ${Math.round((Date.now() - started) / 1000)} s`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
