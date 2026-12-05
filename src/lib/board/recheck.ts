import "server-only";

import { repository } from "@/lib/db";
import type { BoardCard } from "@/lib/domain/entities";

/**
 * A ticket whose prerequisite's spec changed waits, before it starts, for the
 * PM to recheck it against the change (docs/plans/dialogue-first.md, 6).
 *
 * The hold lasts only while the PM's turn for it runs, and never longer than
 * RECHECK_MS: it clears itself, so it can never become a bottleneck. Kept in
 * memory: a restart drops every hold, which fails open.
 */

export const RECHECK_MS = 15 * 60_000;

interface Hold {
  /** The PM reply that rechecks it: the hold ends when it is no longer pending. */
  reply: string;
  /** The prerequisite whose spec changed. */
  because: string;
  until: number;
}

const holds = new Map<string, Hold>();

/** Not started: no agent has worked on it and it has no pull request. */
export function unstarted(card: BoardCard): boolean {
  return card.kind === "ticket" && ["draft", "ready", "waiting", "queued"].includes(card.status) && !card.prNumber;
}

/** The unstarted tickets that depend on `ticketId`. */
export function dependentsToRecheck(ticketId: string, cards: readonly BoardCard[]): BoardCard[] {
  return cards.filter((c) => unstarted(c) && c.dependsOn.includes(ticketId));
}

export function hold(ticketIds: readonly string[], reply: string, because: string, now = Date.now()): void {
  for (const id of ticketIds) holds.set(id, { reply, because, until: now + RECHECK_MS });
}

/** Why the ticket waits for the PM's recheck, or null when it does not (any more). */
export async function recheckReason(cardId: string, now = Date.now()): Promise<string | null> {
  const h = holds.get(cardId);
  if (!h) return null;
  const reply = h.until > now ? await repository().assistantMessage(h.reply) : null;
  if (reply?.status !== "pending") {
    holds.delete(cardId);
    return null;
  }
  return `Waiting for the PM to recheck it: ${h.because}'s spec changed. It starts on its own then.`;
}

/** For tests. */
export function resetRechecks(): void {
  holds.clear();
}
