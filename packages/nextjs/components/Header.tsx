"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { OvernightMark } from "~~/components/OvernightMark";
import { SwitchTheme } from "~~/components/SwitchTheme";
import { RainbowKitCustomConnectButton } from "~~/components/scaffold-hbar";

const sections = [
  ["how-it-works", "How it works"],
  ["lenders", "Lenders"],
  ["positions", "Positions"],
  ["playground", "Playground"],
  ["log", "Audit log"],
] as const;

function useActiveSection(enabled: boolean) {
  const [active, setActive] = useState("");
  useEffect(() => {
    if (!enabled) return;
    const seen = new Map<string, boolean>();
    const observer = new IntersectionObserver(
      entries => {
        for (const e of entries) seen.set(e.target.id, e.isIntersecting);
        setActive(sections.find(([id]) => seen.get(id))?.[0] ?? "");
      },
      { rootMargin: "-30% 0px -60% 0px" },
    );
    for (const [id] of sections) {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [enabled]);
  return active;
}

export const Header = () => {
  const path = usePathname();
  const home = path === "/";
  const wallet = path.startsWith("/debug") || path.startsWith("/blockexplorer");
  const active = useActiveSection(home);
  const links = sections.map(([id, text]) => {
    const current = active === id;
    return (
      <a
        key={id}
        href={(home ? "" : "/") + "#" + id}
        aria-current={current ? "location" : undefined}
        className={`inline-flex min-h-11 shrink-0 items-center rounded-[8px] px-3 text-sm transition-colors duration-150 lg:min-h-9 ${
          current ? "bg-ov-s3 text-ov-t1" : "text-ov-t2 hover:text-ov-t1"
        }`}
      >
        {text}
      </a>
    );
  });
  return (
    <header className="ov sticky top-0 z-30 border-b border-ov-line-subtle bg-[var(--ov-header)] backdrop-blur-md">
      <a
        href="#main-content"
        className="sr-only z-50 rounded-[10px] bg-ov-accent px-4 py-2 text-sm font-semibold text-white focus:not-sr-only focus:absolute focus:left-4 focus:top-3"
      >
        Skip to content
      </a>
      <div className="mx-auto flex h-16 max-w-[75rem] items-center gap-3 px-4 sm:px-6 lg:px-8">
        <Link href="/" className="mr-auto inline-flex min-h-11 items-center gap-2.5 rounded-[8px] text-ov-t1">
          <OvernightMark className="h-7 w-7" />
          <span className="font-display text-base font-semibold tracking-[-0.015em]">Overnight</span>
          <span className="rounded-full border border-ov-acc-line bg-ov-acc-soft px-2 py-0.5 text-[11px] font-semibold uppercase leading-4 tracking-[0.06em] text-ov-acc-t">
            Testnet
          </span>
        </Link>
        <nav aria-label="Section navigation" className="hidden items-center gap-0.5 md:flex">
          {links}
        </nav>
        <span className="hidden whitespace-nowrap rounded-full border border-ov-line px-3 py-1 font-mono text-xs text-ov-t2 xl:inline-flex">
          Hedera Testnet · Sepolia ENSv2
        </span>
        {wallet && <RainbowKitCustomConnectButton />}
        <SwitchTheme />
      </div>
      <nav
        aria-label="Section navigation"
        className="ov-scroll-x flex items-center gap-1 overflow-x-auto border-t border-ov-line-subtle px-2 md:hidden"
      >
        {links}
      </nav>
    </header>
  );
};
