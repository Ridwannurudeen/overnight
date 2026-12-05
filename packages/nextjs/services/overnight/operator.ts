import { isRunning } from "../repo/desk";
import { assessAnnouncement } from "./assess";
import { AUDIT_FILE, createHcsAudit } from "./audit";
import { GATE_FILE, GateError, acquireGateLease } from "./gate";
import { ApiError } from "./guard";
import { exclusive } from "./journal";
import { type Context, loadContext, requireTestnetGo } from "./ledger";
import { createMarket } from "./market";
import { NOTICE_FILE, NoticeCacheVersionError, createNoticeCache, readNoticeAssessments } from "./notices";
import { createChainOfferReader, discoverLenders, loadOffers } from "./offers";
import { DEMO, lenders } from "./params";
import { dashboard } from "./public-runtime";
import type { RunDeps } from "./run";
import { DecisionJournalVersionError, RUN_FILE, createScenarioState } from "./run-state";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export async function withSigning(work: (context: () => Context) => Promise<unknown>) {
  return exclusive("overnight/web-signing", async () => {
    if (process.env.OVERNIGHT_TESTNET_GO !== "yes") throw new ApiError(503, "Testnet signing is disabled.");
    await requireTestnetGo();
    const release = await acquireGateLease(GATE_FILE).catch(error => {
      if (error instanceof GateError) throw new ApiError(409, error.message);
      throw error;
    });
    try {
      if (isRunning()) throw new ApiError(409, "Desk setup is already running.");
      const state = createScenarioState(RUN_FILE);
      let run: ReturnType<typeof state.read>;
      try {
        run = state.read();
        readNoticeAssessments(NOTICE_FILE);
      } catch (error) {
        if (error instanceof NoticeCacheVersionError || error instanceof DecisionJournalVersionError)
          throw new ApiError(409, error.message);
        throw error;
      }
      const kind = run.activeStep && run.steps[run.activeStep]?.command.kind;
      if (kind === "inflow" || kind === "mandate")
        throw new ApiError(
          409,
          "A CLI scenario step is awaiting its operator. Resume it in the CLI before using these controls.",
        );
      let current: Context | undefined;
      const context = () => (current ??= loadContext(undefined, undefined, "handoff"));
      if (existsSync(AUDIT_FILE)) await createHcsAudit(context()).flush();
      return await work(context);
    } finally {
      dashboard.invalidate();
      await release();
    }
  });
}
export function runDeps(ctx: Context): RunDeps {
  const notices = createNoticeCache(assessAnnouncement, NOTICE_FILE, "handoff");
  const market = createMarket(ctx),
    state = createScenarioState(RUN_FILE);
  return {
    market,
    state,
    plan: actor => state.plan(actor),
    audit: createHcsAudit(ctx),
    offers: async () => {
      if (!ctx.store.market || !ctx.store.parent)
        throw new ApiError(503, "The market and lender directory must be configured.");
      return loadOffers(
        {
          discover: discoverLenders,
          chain: createChainOfferReader(ctx.store.market.address, ctx.desk.token.address),
          notices,
        },
        ctx.store.parent,
        ctx.store.market.address,
        DEMO.cashDecimals,
        await market.chainNow(),
      );
    },
  };
}
export async function publishNotice(
  ctx: Context,
  name: string,
  notice: string,
): Promise<{ transactionId: string | null }> {
  const parent = ctx.store.parent,
    market = ctx.store.market;
  if (!parent || !market) throw new ApiError(503, "The market and lender directory must be configured.");
  const role = lenders.find(l => name === l + "." + parent);
  const lender = ctx.store.accounts.find(a => a.role === role);
  if (!lender) throw new ApiError(400, "Select a configured lender.");
  // The child receives only this lender's signer. Neither the notice nor the key is placed on the command line.
  return new Promise((resolveResult, reject) => {
    const child = execFile(
      process.execPath,
      ["--import", "tsx", "scripts/notice.ts"],
      {
        cwd: resolve(process.cwd(), "../ens"),
        windowsHide: true,
        timeout: 120_000,
        maxBuffer: 2048,
        encoding: "utf8",
        env: {
          NODE_ENV: process.env.NODE_ENV,
          SystemRoot: process.env.SystemRoot,
          PATH: process.env.PATH,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
          OVERNIGHT_TESTNET_GO: process.env.OVERNIGHT_TESTNET_GO,
          SEPOLIA_RPC_URL: process.env.SEPOLIA_RPC_URL,
          SEPOLIA_PRIVATE_KEY: lender.key,
        },
      },
      (error, stdout) => {
        if (error) {
          reject(
            new ApiError(502, "The ENS notice could not be confirmed. Read the current notice before trying again."),
          );
          return;
        }
        const hash = stdout.trim();
        if (hash === "unchanged") resolveResult({ transactionId: null });
        else if (/^0x[0-9a-fA-F]{64}$/.test(hash)) resolveResult({ transactionId: hash });
        else reject(new ApiError(502, "ENS returned an unrecognized confirmation."));
      },
    );
    child.stdin?.on("error", () => reject(new ApiError(502, "The ENS publisher could not receive the notice.")));
    child.stdin?.end(JSON.stringify({ parent, name, notice, market: market.address, address: lender.address }));
  });
}
