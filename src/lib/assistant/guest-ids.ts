import { AGENT_ROLE_LABELS, COLUMN_AGENT_ROLE, type AgentRole } from "@/lib/domain/entities";
import { SENTINELS } from "@/lib/sentinels/roster";

/** Who can answer in the assistant chat: the assistant, a column's agent, a Sentinel, or a scout the PM sent. */
export type GuestId = "assistant" | AgentRole | `sentinel:${string}` | typeof SCOUT_GUEST;

/** A scout sent from the PM chat to explore (src/lib/assistant/turn.ts). */
export const SCOUT_GUEST = "scout";

const SENTINEL_PREFIX = "sentinel:";

/**
 * The column agents that can answer, in column order. The Done column's PM
 * is the board's PM, who joins as "assistant", so it is not a second guest.
 */
export const COLUMN_AGENT_GUESTS: readonly AgentRole[] = [...new Set(Object.values(COLUMN_AGENT_ROLE))].filter((r) => r !== "pm");

/** The name a guest goes by. */
export function guestLabel(id: GuestId): string {
  if (id === "assistant") return "PM";
  if (id === SCOUT_GUEST) return "Scout";
  if (id.startsWith(SENTINEL_PREFIX)) {
    return SENTINELS.find((s) => `${SENTINEL_PREFIX}${s.id}` === id)?.name ?? id;
  }
  return AGENT_ROLE_LABELS[id as AgentRole] ?? id;
}

export function isGuestId(value: unknown): value is GuestId {
  if (typeof value !== "string") return false;
  if (value === "assistant" || value === SCOUT_GUEST) return true;
  if (value.startsWith(SENTINEL_PREFIX)) {
    return SENTINELS.some((s) => `${SENTINEL_PREFIX}${s.id}` === value);
  }
  // "pm" stays readable: older replies saved before the PM led the board name it.
  return value === "pm" || (COLUMN_AGENT_GUESTS as readonly string[]).includes(value);
}
