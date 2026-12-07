import "server-only";

import { repository } from "@/lib/db";
import { publish } from "@/lib/events/bus";
import { SCOUT_GUEST } from "./guest-ids";
import { postPmMessage } from "./pm-messages";

/** The most a scout's brief may say; the chat around it says the rest. */
export const MAX_SCOUT_BRIEF = 2_000;

/**
 * The PM sends a scout from its chat to explore before anything is planned:
 * a notice says what it went to look at, and the scout's reply queues like
 * any other, on the chat's scout agent. It answers once the turn in hand is
 * done, so the PM reads its findings on its next turn.
 */
export async function sendChatScout(projectId: string, brief: string): Promise<string> {
  const repo = repository();
  const busy = !!(await repo.pendingAssistantMessage(projectId, "assistant"));
  await postPmMessage(projectId, { content: `The PM sent a scout to look into: ${brief.trim().slice(0, MAX_SCOUT_BRIEF)}` });
  const pending = await repo.addAssistantMessage({ projectId, role: "assistant", content: "", status: "pending", speaker: SCOUT_GUEST });
  await publish(projectId, { type: "assistant.message", messageId: pending.id });
  if (!busy) {
    const [{ launch }, { answer }] = await Promise.all([import("@/lib/agents/pipeline"), import("./turn")]);
    launch(() => answer(projectId, pending.id), `scout ${pending.id}`);
  }
  return "A scout is out. Its findings land in this chat when it is back; read them on your next turn before you plan.";
}
