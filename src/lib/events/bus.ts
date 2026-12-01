import "server-only";

import { repository } from "@/lib/db";
import type { FormicEvent, SequencedEvent } from "@/lib/domain/events";
import { redactDeep } from "@/lib/secrets/redact";
import { syncIssues } from "@/lib/issues/sync";
import { reportStall } from "@/lib/assistant/stall-messages";
import { notifyOwner } from "@/lib/notifications/notify";
import { boardPorts } from "@/lib/board/ports";
import { pingBoards } from "./realtime";

/**
 * In-process pub/sub with a durable tail.
 *
 * Every event is appended to the `event` table before it is delivered, so a
 * client that reconnects can ask for everything after the last sequence it saw
 * instead of showing a gap. Delivery itself is best-effort: a subscriber whose
 * queue is full loses log lines, never state changes (see `isDroppable`).
 *
 * Single-process only. Running more than one Next.js instance needs this
 * swapped for Postgres LISTEN/NOTIFY or Redis; the interface does not change.
 */

type Subscriber = (event: SequencedEvent) => void;

declare global {
  var __formicSubscribers: Map<string, Set<Subscriber>> | undefined;
}

function subscribers(): Map<string, Set<Subscriber>> {
  if (!globalThis.__formicSubscribers) {
    globalThis.__formicSubscribers = new Map();
  }
  return globalThis.__formicSubscribers;
}

export function subscribe(projectId: string, fn: Subscriber): () => void {
  const map = subscribers();
  const set = map.get(projectId) ?? new Set<Subscriber>();
  set.add(fn);
  map.set(projectId, set);

  return () => {
    set.delete(fn);
    if (set.size === 0) map.delete(projectId);
  };
}

export function subscriberCount(projectId: string): number {
  return subscribers().get(projectId)?.size ?? 0;
}

export async function publish(
  projectId: string,
  raw: FormicEvent,
): Promise<number> {
  // Single choke point for secret scrubbing. Everything the UI ever sees
  // passes through here, so redaction happens once rather than at every
  // call site that might log a command line or a clone URL.
  const event = redactDeep(raw);

  const seq = await repository().appendEvent(projectId, event.type, event);
  const sequenced: SequencedEvent = {
    seq,
    projectId,
    at: new Date().toISOString(),
    event,
  };

  for (const fn of subscribers().get(projectId) ?? []) {
    try {
      fn(sequenced);
    } catch {
      // A broken subscriber must not take down the publisher.
    }
  }

  // Boards open elsewhere hear about it through Supabase Realtime, when set
  // up (./realtime.ts). Awaited, for the same reason as below; never throws.
  await pingBoards(projectId, isDroppable(event));

  // Card changes are mirrored onto GitHub issues, after the board has them.
  // Awaited, because a serverless function may stop once this returns; it
  // never throws.
  if (event.type === "card.status" || event.type === "card.created" || event.type === "card.deleted") {
    await syncIssues(projectId, event);
  }

  // The board's owner hears about moves, finished Epics and anything that
  // waits on them. Awaited like the above; never throws.
  await notifyOwner(projectId, event, seq);

  // The PM tells the person in the chat when a ticket stalls on them.
  // Awaited; never throws.
  await reportStall(projectId, event, seq);

  // A ticket moved out of In Progress before its scouts were back calls
  // them back (src/lib/coder/scouts.ts).
  if (
    event.type === "card.status" &&
    event.kind === "ticket" &&
    (event.status === "ready" || event.status === "blocked" || event.status === "failed")
  ) {
    const ticket = await repository().ticketDetail(event.cardId);
    if (ticket && !ticket.scoutOf && ticket.scouts > 0 && !ticket.scoutPick) {
      const { recallScouts } = await import("@/lib/coder/scouts");
      await recallScouts(projectId, ticket.id);
    }
  }

  // A ticket that stopped running may free files a queued one is waiting
  // on. Every way a run ends says so here, so the queue is moved on here.
  // Imported late: the queue starts agents, and they publish.
  if (
    (event.type === "card.status" && event.kind === "ticket" && event.status !== "running") ||
    event.type === "card.deleted"
  ) {
    const { startQueued } = await import("@/lib/board/queue");
    await startQueued(projectId);
  }

  // A Queen pushes its card's prerequisites along (see movesQueens).
  if (movesQueens(event)) {
    const { advanceQueens } = boardPorts().service;
    await advanceQueens(projectId);
  }
  return seq;
}

/**
 * Whether an event can let a Queen start something: one is placed, something
 * merges, a pull request opens (a ticket can build on an open one, see
 * src/lib/domain/stack.ts), or a ticket comes back to To Do. A person
 * resumes a blocked or failed one by sending it into In Progress, which
 * applyTransition follows with advanceQueens itself.
 */
export function movesQueens(event: FormicEvent): boolean {
  if (event.type === "card.queen") return true;
  if (event.type !== "card.status") return false;
  if (event.status === "merged") return true;
  return event.kind === "ticket" && (event.status === "review" || event.status === "ready" || event.status === "waiting");
}

/**
 * Log and diff frames are high-volume and individually worthless; state
 * changes are neither. Backpressure drops the former and never the latter.
 */
export function isDroppable(event: FormicEvent): boolean {
  return (
    event.type === "run.log" ||
    event.type === "run.diff" ||
    event.type === "run.progress" ||
    event.type === "run.usage"
  );
}

export async function replay(
  projectId: string,
  afterSeq: number,
): Promise<SequencedEvent[]> {
  const rows = await repository().eventsAfter(projectId, afterSeq);
  return rows.map((r) => ({
    seq: r.seq,
    projectId,
    at: r.at.toISOString(),
    event: r.payload as FormicEvent,
  }));
}
