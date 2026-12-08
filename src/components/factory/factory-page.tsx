"use client";

import Link from "next/link";
import { AccountMenu, type Account } from "@/components/board/account-menu";
import { FactoryEditor } from "./factory-editor";
import type { FactoryView } from "@/lib/factory/view";

/** The factory: the map once it is unlocked, and until then how far there is to go. */
export function FactoryPage({
  account,
  view,
}: {
  account: Account;
  view: FactoryView;
}) {
  const { progress } = view;
  return (
    <div className="bg-cream flex h-dvh flex-col">
      <header className="border-line bg-card flex h-16 shrink-0 items-center gap-3 border-b px-4 md:px-6">
        <span
          aria-hidden
          className="oct-lg bg-terracotta inline-block size-[22px] flex-none"
        />
        <h1 className="flex-1 font-serif text-[18px] font-semibold">Factory</h1>
        <nav
          aria-label="View"
          className="border-line bg-column flex rounded-lg border p-0.5"
        >
          <Link
            href="/"
            className="text-muted hover:text-ink flex h-9 items-center rounded-md px-3 text-[13px] font-semibold"
          >
            Boards
          </Link>
          <span
            aria-current="page"
            className="bg-anthracite text-on-anthracite flex h-9 items-center rounded-md px-3 text-[13px] font-semibold"
          >
            Factory
          </span>
        </nav>
        <AccountMenu account={account} />
      </header>
      {progress.unlocked ? (
        <FactoryEditor view={view} />
      ) : (
        <main className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center">
          <h2 className="font-serif text-[22px] font-semibold">
            The factory is still underground
          </h2>
          <p className="text-muted max-w-md text-[13px] leading-6">
            It opens when {progress.needed} of your projects reach Lv{" "}
            {progress.level}. {progress.ready} of {progress.needed} are there.
          </p>
          <ul className="text-muted font-mono text-[12px] leading-6">
            {view.projects.map((p) => (
              <li key={p.id}>
                {p.name} · Lv {p.level}
              </li>
            ))}
          </ul>
          <Link
            href="/"
            className="bg-cta text-white mt-2 flex h-11 items-center rounded-lg px-4 text-[13px] font-semibold md:h-9"
          >
            Back to the boards
          </Link>
        </main>
      )}
    </div>
  );
}
