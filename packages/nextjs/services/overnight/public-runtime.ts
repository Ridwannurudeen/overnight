import { readAuditTopic } from "./audit";
import { readAuditMessages } from "./audit-wire";
import { ApiError } from "./guard";
import { NOTICE_FILE, readNoticeAssessments } from "./notices";
import { observePosition, readLedger } from "./observation";
import { createChainOfferReader, discoverLenders, loadOffers } from "./offers";
import { DEMO } from "./params";
import { type PublicReads, createDashboard } from "./public";
import { readScenarioPlan } from "./run-state";
import { loadMarketDesk, readPublicStore } from "./store";
import { existsSync } from "node:fs";

const reads: PublicReads = {
  async directory() {
    const store = readPublicStore();
    const missing = [];
    if (!store?.market) missing.push("The Hedera testnet market is not set up.");
    if (!store?.parent) missing.push("The ENS lender directory is not configured.");
    if (!existsSync(".desk.json")) missing.push("The collateral desk is not set up.");
    if (missing.length || !store?.market || !store.parent)
      return { offers: [], notices: {}, rejected: [], issues: missing };
    const desk = loadMarketDesk(),
      ledger = readLedger();
    const loaded = await loadOffers(
      {
        discover: discoverLenders,
        chain: createChainOfferReader(store.market.address, desk.token.address),
        notices: readNoticeAssessments(NOTICE_FILE),
      },
      store.parent,
      store.market.address,
      DEMO.cashDecimals,
      (await ledger.block()).timestamp,
    );
    return { ...loaded, issues: [] };
  },
  async observe(actor, offers) {
    const source = readPublicStore();
    if (!source?.market || !source.feed || !existsSync(".desk.json"))
      throw new ApiError(503, "The testnet market and its dedicated feed are not set up.");
    if (!source.accounts.some(a => a.role === actor)) throw new ApiError(503, "This borrower account is not set up.");
    const plan = () => {
      const current = readScenarioPlan(actor);
      if (!current) throw new ApiError(503, "A scenario cash plan has not been started.");
      return current;
    };
    const market = source.market.address,
      feed = source.feed.address,
      accts = source.accounts;
    return observePosition(
      {
        market,
        feed,
        desk: loadMarketDesk(),
        ledger: readLedger(),
        accounts: accts,
        loan(who) {
          const current = readPublicStore();
          if (
            !current ||
            current.market?.address !== market ||
            current.feed?.address !== feed ||
            current.accounts.find(a => a.role === who)?.address !== accts.find(a => a.role === who)?.address
          )
            throw new ApiError(409, "The active market changed. Refresh to read its current position.");
          return current.loans[who];
        },
      },
      actor,
      offers,
      plan,
    );
  },
  async history() {
    const topic = readAuditTopic();
    return { topic, records: topic ? await readAuditMessages(topic, 25) : [] };
  },
};
const shared = globalThis as unknown as { __overnightDashboard?: ReturnType<typeof createDashboard> };
export const dashboard = (shared.__overnightDashboard ??= createDashboard(reads));
