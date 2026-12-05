"use client";

import Image from "next/image";
import Link from "next/link";
import { RainbowKitCustomConnectButton } from "~~/components/scaffold-hbar";

export const Header = () => (
  <header className="sticky top-0 z-20 border-b border-base-300 bg-base-100 lg:static">
    <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 sm:gap-x-5 sm:px-6">
      <Link
        href="/"
        className="mr-auto inline-flex min-h-11 items-center gap-2 rounded-sm text-base font-semibold focus-visible:outline-2 focus-visible:outline-primary"
      >
        <span className="relative h-7 w-7">
          <Image alt="" fill src="/Hedera-Icon-Dark.svg" className="dark:hidden" />
          <Image alt="" fill src="/Hedera-Icon-White.svg" className="hidden dark:block" />
        </span>
        <span className="flex flex-col">
          <span className="leading-tight">Overnight</span>
          <span className="text-[10px] font-medium uppercase tracking-wider text-base-content/70">Built on Hedera</span>
        </span>
      </Link>
      <nav aria-label="Site navigation">
        <a
          className="inline-flex min-h-11 flex-col justify-center text-sm leading-tight underline-offset-4 transition-colors hover:text-primary focus-visible:outline-2 focus-visible:outline-primary motion-reduce:transition-none"
          href="https://github.com/hedera-dev/hedera-finance-templates/tree/4b4fe84bfdd7001813b8fc37cf6f3b39dfdddd4e"
        >
          <span className="underline">Starter kit</span>
          <span className="text-xs text-base-content/70">Scaffold-HBAR</span>
        </a>
      </nav>
      <RainbowKitCustomConnectButton />
    </div>
  </header>
);
