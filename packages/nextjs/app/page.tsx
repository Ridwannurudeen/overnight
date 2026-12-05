import { TreasuryDesk } from "./_overnight/TreasuryDesk";
import type { Metadata } from "next";
import { dashboard } from "~~/services/overnight/public-runtime";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: { absolute: "Overnight | Treasury desk" },
  description: "Compare a treasury agent and a fixed-rule bot borrowing against Treasury bills on Hedera testnet.",
};
export default async function Home() {
  return <TreasuryDesk initial={await dashboard.state()} />;
}
