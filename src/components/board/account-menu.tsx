"use client";

import { replayTours } from "@/components/onboarding/store";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";

export interface Account {
  login: string;
  name: string | null;
  avatarUrl: string | null;
  /** False in local mode, where there is no sign-in and so no sign-out. */
  signedIn: boolean;
  /** Whether this deployment has the factory (FORMIC_FACTORY). */
  factory?: boolean;
  /** The address they sign in with, when they signed up by email. */
  email?: string | null;
  /**
   * GitHub, with accounts: whether it is connected, whether this deployment
   * can connect it at all, and whether disconnecting would leave a way back
   * in (an email). Absent in local mode.
   */
  github?: { connected: boolean; canConnect: boolean; canDisconnect: boolean } | null;
  /**
   * gitlab.com, with accounts, when this deployment has a GitLab application:
   * whether it is connected, and as whom. Absent otherwise.
   */
  gitlab?: { connected: boolean; login: string | null } | null;
}

export const SUPPORT_EMAIL = "support@formic.dev";
export const BUG_REPORT_URL = "https://github.com/Ghigog/Formic/issues/new?labels=bug";

/** Who is signed in, with the way to Settings and out, and, on the board, to the factory and back. */
export function AccountMenu({
  account,
  factory,
}: {
  account: Account;
  factory?: { open: boolean; onToggle: () => void };
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const label = account.name ?? account.login;
  const item =
    "flex h-9 w-full items-center rounded-md px-2.5 text-left text-[13px] text-ink hover:bg-cream";

  return (
    <div ref={root} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Account: ${label}`}
        data-tour="account"
        className="border-line bg-cream inline-flex size-11 items-center justify-center overflow-hidden rounded-full border md:size-9"
      >
        {account.avatarUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={account.avatarUrl} alt="" className="size-full object-cover" />
        ) : (
          <span className="text-ink text-[13px] font-semibold uppercase">
            {label.slice(0, 1)}
          </span>
        )}
      </button>

      {open && (
        <div
          role="menu"
          className="bg-card border-line shadow-lift absolute top-full right-0 z-50 mt-2 w-56 rounded-lg border p-1"
        >
          <div className="border-hairline mb-1 border-b px-2.5 pt-1.5 pb-2">
            <p className="text-ink truncate text-[13px] font-semibold">{label}</p>
            {account.signedIn && (
              <p className="text-muted truncate font-mono text-[11px]">
                {account.github?.connected === false && account.email ? account.email : `@${account.login}`}
              </p>
            )}
          </div>
          <a role="menuitem" href="/settings" className={item}>
            Settings
          </a>
          {factory && (
            <button
              role="menuitem"
              type="button"
              className={item}
              onClick={() => {
                setOpen(false);
                factory.onToggle();
              }}
            >
              {factory.open ? "Board" : "Factory"}
            </button>
          )}
          {/* On the board the tour starts here; anywhere else the link goes to the board, where it plays. */}
          <Link
            role="menuitem"
            href="/"
            className={item}
            onClick={(e) => {
              setOpen(false);
              if (replayTours()) e.preventDefault();
            }}
          >
            Show tours again
          </Link>
          <a role="menuitem" href={`mailto:${SUPPORT_EMAIL}`} className={item}>
            Contact support
          </a>
          <a
            role="menuitem"
            href={BUG_REPORT_URL}
            target="_blank"
            rel="noopener noreferrer"
            className={item}
          >
            Report a bug
          </a>
          {account.signedIn && (
            <form method="post" action="/api/auth/logout">
              <button role="menuitem" type="submit" className={item}>
                Sign out
              </button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
