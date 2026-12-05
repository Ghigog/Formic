import "server-only";

import { repository } from "@/lib/db";
import { columnFor } from "@/lib/domain/status";
import { launch } from "./pipeline";
import { withColumnPreset } from "./presets";
import { answer } from "./card-chat";

/** What the person's side of the chat says when they send a scout. */
export const SCOUT_ASK = "Scout, give me a second opinion on this.";

export type ScoutOpinionAnswer = { ok: true } | { ok: false; reason: string };

/**
 * Sends a scout to a card outside In Progress: a second opinion on the
 * column's work, in the card's chat, on the agent the column's menu marks
 * with the ant (its own agent when none is marked). It reads and says what it
 * thinks; it acts on nothing (SCOUT_OPINION_RULE). In Progress sends scouts
 * that build (src/lib/coder/scouts.ts); Done has none.
 */
export async function sendOpinionScout(projectId: string, cardId: string): Promise<ScoutOpinionAnswer> {
  const repo = repository();
  const card = await repo.cardById(cardId);
  if (!card || (await repo.projectOfCard(cardId)) !== projectId) return { ok: false, reason: "That card is not on this board." };
  const column = columnFor(card.status, card.stalledIn);
  if (column === "in_progress" || column === "done") {
    return { ok: false, reason: "A second-opinion scout goes to a card in Backlog, To Do or In Review." };
  }
  if (await repo.pendingCardChatMessage(cardId)) return { ok: false, reason: "The card's chat is still answering." };

  const cardKind = card.kind;
  await repo.addCardChatMessage({ projectId, cardKind, cardId, role: "user", content: SCOUT_ASK });
  const pending = await repo.addCardChatMessage({ projectId, cardKind, cardId, role: "assistant", content: "", status: "pending", scout: true });
  const presetId = (await repo.scoutAgents(projectId))[column] ?? null;
  launch(() => withColumnPreset(column, presetId, () => answer(cardKind, cardId, pending.id)), `scout on ${card.key}`);
  return { ok: true };
}
