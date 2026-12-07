import "server-only";

import { assistantAgentFor } from "@/lib/agents/presets";
import { postPmMessage } from "@/lib/assistant/pm-messages";
import { startQueued } from "@/lib/board/queue";
import { dependentsToRecheck, hold, RECHECK_MS, recheckReason } from "@/lib/board/recheck";
import { repository } from "@/lib/db";
import type { TicketUpdate } from "@/lib/db/repository";
import { admitWake } from "./wake-gate";

/** The fields whose change can make a ticket's dependents wrong. */
const SPEC_FIELDS = ["description", "acceptanceCriteria", "fileScope"] as const;

/** Whether an edit changes what a ticket is to deliver. */
export function changesSpec(update: TicketUpdate): boolean {
  return SPEC_FIELDS.some((f) => update[f] !== undefined);
}

export function recheckPrompt(changed: { key: string; title: string }, dependents: ReadonlyArray<{ key: string; title: string }>): string {
  const list = dependents.map((d) => `${d.key} (${d.title})`).join(", ");
  return [
    `[From Formic, not the person] ${changed.key} (${changed.title}) just had its spec changed. ${list} ${dependents.length === 1 ? "depends" : "depend"} on it and ${dependents.length === 1 ? "has" : "have"} not started; ${dependents.length === 1 ? "it waits" : "they wait"} until this turn ends.`,
    "",
    `Read ${changed.key} as it is now, then each of them. Where one no longer fits the change, fix its description, criteria or scope now, or close it. Where all still fit, say so in one line. Put it to the person only when the change raises a product choice only they can make.`,
  ].join("\n");
}

/**
 * A ticket's spec changed: its unstarted dependents wait while the PM
 * rechecks them. Nothing waits when the PM cannot wake (no agent, a limit),
 * so the hold never lands on the person. Returns the keys held.
 */
export async function specChanged(projectId: string, ticketId: string, now = new Date()): Promise<string[]> {
  const repo = repository();
  const cards = await repo.boardCards(projectId);
  const changed = cards.find((c) => c.id === ticketId);
  if (!changed || changed.status === "draft") return [];
  const dependents = dependentsToRecheck(ticketId, cards);
  if (!dependents.length) return [];
  // Edits in a row: the turn already rechecking them reads the latest spec.
  const open = await Promise.all(dependents.map((d) => recheckReason(d.id, now.getTime())));
  if (open.every(Boolean)) return dependents.map((d) => d.key);

  const agent = await assistantAgentFor(projectId);
  if (agent.kind === "none" || agent.kind === "limited") return [];
  const verdict = await admitWake({ projectId, cardId: changed.id, cardKey: changed.key, head: "", kind: "recheck", now });
  if (!verdict.ok) {
    if (verdict.say) await postPmMessage(projectId, { content: verdict.say, cards: [{ id: changed.id, key: changed.key, title: changed.title }] });
    return [];
  }
  const pending = await repo.addAssistantMessage({ projectId, role: "assistant", content: "", status: "pending" });
  hold(dependents.map((d) => d.id), pending.id, changed.key, now.getTime());
  const release = () => startQueued(projectId);
  // Its expiry, in case the turn outlives it: something must start them then.
  setTimeout(() => void release(), RECHECK_MS + 1000).unref?.();
  const { answer } = await import("@/lib/assistant/turn");
  void answer(projectId, pending.id, recheckPrompt(changed, dependents))
    .catch((e) => console.error("[formic] PM recheck failed:", e))
    .finally(() => void release());
  return dependents.map((d) => d.key);
}
