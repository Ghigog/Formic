"use client";

import { useCallback, useEffect, useState } from "react";
import type { BoardCard } from "@/lib/domain/entities";
import { columnFor } from "@/lib/domain/status";
import { ScoutAnt } from "./scout-agents";

interface ScoutView {
  id: string;
  label: string;
  approach: string;
  status: "out" | "back" | "empty";
  summary: string | null;
  reason: string | null;
  picked: boolean;
}

interface ScoutsAnswer {
  why: string | null;
  scouts: ScoutView[];
  error?: string;
}

const STATUS_TEXT: Record<ScoutView["status"], string> = { out: "Out", back: "Back", empty: "Came back empty" };

/**
 * A ticket's scouts in its drawer: sent from In Progress, watched while they are
 * out, and the pick swappable until the ticket merges (src/lib/coder/scouts.ts).
 */
export function ScoutsPanel({ card, onChanged }: { card: BoardCard; onChanged: () => void }) {
  const [answer, setAnswer] = useState<ScoutsAnswer | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canSend =
    card.kind === "ticket" && columnFor(card.status, card.stalledIn) === "in_progress";
  const hasScouts = (card.scouts ?? 0) > 0 || !!card.scoutPick;

  const load = useCallback(
    () =>
      fetch(`/api/scouts?ticketId=${encodeURIComponent(card.id)}`, { cache: "no-store" })
        .then((res) => (res.ok ? (res.json() as Promise<ScoutsAnswer>) : null))
        .then(
          (found) => found && setAnswer(found),
          () => {},
        ),
    [card.id],
  );

  // Fetched again as the ticket moves: scouts come back, a pick is made.
  const shown = canSend || hasScouts;
  useEffect(() => {
    if (shown) void load();
  }, [load, shown, card.status, card.scoutPick, card.updatedAt]);

  const post = async (body: object) => {
    setBusy(true);
    try {
      const res = await fetch("/api/scouts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const next = (await res.json().catch(() => ({}))) as ScoutsAnswer;
      if (!res.ok) return setError(next.error ?? "Could not do that.");
      setError(null);
      setAnswer((a) => ({ ...a, ...next }));
      onChanged();
    } catch {
      setError("Could not do that.");
    } finally {
      setBusy(false);
    }
  };

  if (!canSend && !hasScouts) return <OpinionScoutButton card={card} onChanged={onChanged} />;
  const scouts = answer?.scouts ?? [];
  const swappable = card.status === "review" && !!card.scoutPick;

  const count = card.scouts ?? scouts.length;
  const label = `Scouts: ${count}`;

  return (
    <div data-scouts className="relative flex items-center gap-1 text-[12px]">
      {canSend ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => void post({ action: "send", ticketId: card.id })}
          className="bg-ink text-bg rounded px-2.5 py-1 font-medium whitespace-nowrap disabled:opacity-50"
        >
          {label}
        </button>
      ) : (
        <span className="text-ink font-semibold whitespace-nowrap">{label}</span>
      )}
      {count > 0 && scouts.length > 0 && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void post({ action: "remove", ticketId: card.id, scoutId: scouts[scouts.length - 1]!.id })}
          className="border-line bg-card rounded border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap disabled:opacity-50"
        >
          Remove scout
        </button>
      )}
      {hasScouts && (
        <button
          type="button"
          aria-expanded={open}
          aria-label="Scout details"
          onClick={() => setOpen((o) => !o)}
          className="text-fg-muted px-1 py-0.5"
        >
          {open ? "▴" : "▾"}
        </button>
      )}
      {open && (
        <div className="bg-sunken border-line absolute top-full left-0 z-10 mt-1 flex w-80 flex-col gap-2 rounded-md border px-3 py-2">
          {answer?.why && <p className="text-fg-muted m-0">{answer.why}</p>}
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {scouts.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-[11px] font-semibold">{s.label}</span>
                <span className="text-fg-muted">{s.approach}</span>
                <span className={s.picked ? "text-jade font-medium" : "text-fg-muted"}>
                  {s.picked ? "Kept" : STATUS_TEXT[s.status]}
                </span>
                {(s.summary || s.reason) && <span className="text-fg-muted truncate">· {s.summary ?? s.reason}</span>}
                {swappable && s.status === "back" && !s.picked && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void post({ action: "swap", ticketId: card.id, scoutId: s.id })}
                    className="border-line bg-card rounded border px-2 py-0.5 text-[11px] font-medium disabled:opacity-50"
                  >
                    Keep this one
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && (
        <span role="alert" className="text-log-error text-[11px]">
          {error}
        </span>
      )}
    </div>
  );
}

/**
 * Outside In Progress a scout is a second opinion, not a build: it reads the
 * card's work on the column's scout agent and answers in the card's chat.
 */
export function OpinionScoutButton({ card, onChanged }: { card: BoardCard; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const column = columnFor(card.status, card.stalledIn);
  if (column === "in_progress" || column === "done") return null;

  const send = async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/scouts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "opinion", cardId: card.id }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      setSaid(res.ok ? { ok: true, text: "Scout sent: its opinion lands in the chat." } : { ok: false, text: body.error ?? "Could not send a scout." });
      if (res.ok) onChanged();
    } catch {
      setSaid({ ok: false, text: "Could not send a scout." });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-scouts className="flex items-center gap-1 text-[12px]">
      <button
        type="button"
        disabled={busy}
        onClick={() => void send()}
        title="A second opinion on this card's work, from the column's scout agent"
        className="border-line bg-card inline-flex items-center gap-1 rounded border px-2.5 py-1 font-medium whitespace-nowrap disabled:opacity-50"
      >
        <ScoutAnt size={12} />
        Send a scout
      </button>
      {said && (
        <span role={said.ok ? "status" : "alert"} className={said.ok ? "text-fg-muted text-[11px]" : "text-log-error text-[11px]"}>
          {said.text}
        </span>
      )}
    </div>
  );
}
