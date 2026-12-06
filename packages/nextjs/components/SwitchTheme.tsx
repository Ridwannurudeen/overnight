"use client";

import { useEffect, useState } from "react";
import { useTheme } from "next-themes";
import { MoonIcon, SunIcon } from "@heroicons/react/24/outline";

export const SwitchTheme = ({ className = "" }: { className?: string }) => {
  const { setTheme, resolvedTheme } = useTheme();
  const [mounted, setMounted] = useState(false);

  const isDarkMode = resolvedTheme === "dark";

  useEffect(() => {
    setMounted(true);
  }, []);

  const box = `relative inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] lg:h-10 lg:w-10 ${className}`;
  if (!mounted) return <span aria-hidden="true" className={box} />;

  const icon = "absolute h-5 w-5 transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none";
  return (
    <button
      type="button"
      onClick={() => setTheme(isDarkMode ? "light" : "dark")}
      aria-label={isDarkMode ? "Switch to light theme" : "Switch to dark theme"}
      title={isDarkMode ? "Switch to light theme" : "Switch to dark theme"}
      className={`${box} border border-ov-line bg-ov-s1 text-ov-t2 transition-colors duration-150 hover:border-ov-line-strong hover:bg-ov-s3 hover:text-ov-t1`}
    >
      <SunIcon
        aria-hidden="true"
        className={`${icon} ${isDarkMode ? "rotate-0 scale-100 opacity-100" : "-rotate-90 scale-50 opacity-0"}`}
      />
      <MoonIcon
        aria-hidden="true"
        className={`${icon} ${isDarkMode ? "rotate-90 scale-50 opacity-0" : "rotate-0 scale-100 opacity-100"}`}
      />
    </button>
  );
};
