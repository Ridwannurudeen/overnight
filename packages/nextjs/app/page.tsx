import { TreasuryDesk } from "./_overnight/TreasuryDesk";
import type { Metadata } from "next";
import { dashboard } from "~~/services/overnight/public-runtime";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: { absolute: "Overnight | Model reads prose, plain code decides" },
  description:
    "A treasury agent and a fixed-rule bot borrow against tokenised Treasury bills on Hedera testnet. Lenders are found through ENSv2 names on Sepolia, a model reads their notices, plain code decides, and every decision is logged to Hedera Consensus Service.",
};
export default async function Home() {
  return <TreasuryDesk initial={await dashboard.state()} />;
}
