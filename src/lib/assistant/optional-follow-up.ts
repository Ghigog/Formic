import "server-only";

import type { FollowUp } from "@/lib/agents/follow-ups";
import { repository } from "@/lib/db";

/* Follow-ups nobody asked for, however a create call words them. Apart from
   the PM tools, so the in-process PM can check without an import cycle. */

const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * A nice-to-have follow-up an agent left on one of the board's tickets that
 * a new card's text repeats, if any. Creating that card is creating the
 * follow-up, so it goes to the person like add_follow_up does.
 */
export async function optionalFollowUpIn(
  projectId: string,
  texts: string[],
): Promise<{ ticket: string; followUp: FollowUp } | null> {
  const repo = repository();
  const said = texts.map(squash).filter(Boolean);
  if (!said.length) return null;
  const tickets = (await repo.boardCards(projectId)).filter((c) => c.kind === "ticket" && !c.archived);
  for (const card of tickets) {
    const detail = await repo.ticketDetail(card.id);
    for (const f of detail?.followUps ?? []) {
      const open = !f.outcome || f.outcome.kind === "pending" || f.outcome.kind === "proposed";
      const title = squash(f.title);
      if (f.need === "nice" && open && title && said.some((s) => s === title || s.includes(title))) {
        return { ticket: card.key, followUp: f };
      }
    }
  }
  return null;
}
