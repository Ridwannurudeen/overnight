import Image from "next/image";
import { ArrowTopRightOnSquareIcon } from "@heroicons/react/20/solid";
import { OvernightMark } from "~~/components/OvernightMark";

const links = [
  ["Hedera", "https://hedera.com/"],
  ["Hedera docs", "https://docs.hedera.com/"],
  ["HashScan testnet", "https://hashscan.io/testnet"],
  ["ENS on Sepolia", "https://sepolia.app.ens.domains/"],
] as const;

/**
 * Site footer
 */
export const Footer = () => (
  <footer className="ov border-t border-ov-line-subtle bg-ov-bg">
    <div className="mx-auto flex max-w-[75rem] flex-col gap-6 px-4 py-10 sm:px-6 lg:flex-row lg:items-center lg:justify-between lg:px-8">
      <div className="flex items-start gap-3">
        <OvernightMark className="mt-0.5 h-6 w-6 shrink-0 text-ov-t1" />
        <div>
          <p className="font-display text-sm font-semibold text-ov-t1">Overnight</p>
          <p className="mt-1 max-w-[46ch] text-[13px] leading-5 text-ov-t3">
            A testnet demonstration on Hedera Testnet and Ethereum Sepolia. Testnet tokens only; no real funds and no
            financial advice.
          </p>
        </div>
      </div>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-5">
        <span className="inline-flex items-center gap-2 text-[13px] text-ov-t2">
          <span className="relative h-4 w-4">
            <Image alt="" fill src="/Hedera-Icon-Dark.svg" className="hidden [[data-theme=light]_&]:block" />
            <Image alt="" fill src="/Hedera-Icon-White.svg" className="[[data-theme=light]_&]:hidden" />
          </span>
          Built on Hedera
        </span>
        <ul className="flex flex-wrap gap-x-4 gap-y-1">
          {links.map(([text, href]) => (
            <li key={href}>
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-h-11 items-center gap-1 text-[13px] text-ov-t2 underline-offset-4 transition-colors duration-150 hover:text-ov-t1 hover:underline sm:min-h-8"
              >
                {text}
                <ArrowTopRightOnSquareIcon aria-hidden="true" className="h-3.5 w-3.5 text-ov-t3" />
                <span className="sr-only">(opens in a new tab)</span>
              </a>
            </li>
          ))}
        </ul>
      </div>
    </div>
  </footer>
);
