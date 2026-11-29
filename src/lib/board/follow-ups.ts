import "server-only";

import { startedBy } from "@/lib/auth/actor";
import { repository } from "@/lib/db";
import type { TicketDetail } from "@/lib/db/repository";
import type { BoardCard } from "@/lib/domain/entities";
import { mergeFollowUps, type FollowUp } from "@/lib/agents/follow-ups";
import { publish } from "@/lib/events/bus";
import { positionBetween } from "@/lib/ordering";
import { boardPorts } from "@/lib/board/ports";
import { waitingOnReason } from "@/lib/domain/notice";
import { columnOf } from "@/lib/domain/status";
import { postPmMessage } from "@/lib/assistant/pm-messages";
import type { BlockedByFix } from "@/lib/agents/ports";

/**
 * What agents propose as tickets of their own (FOLLOW_UP_RULE), kept on the
 * ticket that found them until the person adds or dismisses each one.
 */

/**
 * Keeps what an agent proposed on its ticket, beside what was there. A needed
 * follow-up becomes a ticket at the end of To Do at once, depending on the
 * ticket it came from; a nice one waits as pending. A repeat of one already recorded does neither.
 */
export async function recordFollowUps(ticketId: string, more: FollowUp[]): Promise<void> {
  if (more.length === 0) return;
  const repo = repository();
  const ticket = await repo.ticketDetail(ticketId);
  if (!ticket) return;
  const had = new Set(ticket.followUps.map((f) => f.title.toLowerCase()));
  const merged: FollowUp[] = [];
  for (const f of mergeFollowUps(ticket.followUps, more)) {
    if (had.has(f.title.toLowerCase())) {
      merged.push(f);
    } else if (f.need === "needed") {
      const card = await addFollowUpTicket(ticket.projectId, ticket, f);
      merged.push({ ...f, outcome: { kind: "added", key: card.key, cardId: card.id } });
    } else {
      merged.push({ ...f, outcome: { kind: "pending" } });
    }
  }
  await repo.updateTicket(ticketId, { followUps: merged });
}

/** The next key on an Epic, after the tickets it already has: EPIC-n-Tm. */
export function nextTicketKey(epicKey: string, taken: readonly string[]): string {
  const prefix = `${epicKey}-T`;
  const highest = taken
    .filter((k) => k.startsWith(prefix))
    .map((k) => Number.parseInt(k.slice(prefix.length), 10))
    .filter((n) => Number.isFinite(n))
    .reduce((a, b) => Math.max(a, b), 0);
  return `${prefix}${highest + 1}`;
}

export type FollowUpAnswer = { ok: true; message: string } | { ok: false; error: string };

/**
 * Makes a follow-up a tech debt ticket at the end of To Do. On a real Epic it
 * joins that Epic (EPIC-n-Tm); from a standalone ticket it becomes a
 * standalone ticket of its own (T-n), as createTodoItem makes them. It builds
 * on the ticket it came from, so it waits for that to merge (releaseWaiting
 * starts it); from a merged ticket it is ready at once.
 */
export async function addFollowUpTicket(
  projectId: string,
  source: TicketDetail,
  followUp: FollowUp,
): Promise<BoardCard> {
  const repo = repository();
  // cardById is null for a standalone holder in the database, and the holder
  // itself in memory; either way only a real Epic has an EPIC-n key to extend.
  const epic = await repo.cardById(source.epicId);
  const realEpic = epic && !epic.standalone ? epic : null;

  let epicId = source.epicId;
  let key: string;
  if (realEpic) {
    const siblings = await repo.ticketsForEpic(epicId);
    key = nextTicketKey(realEpic.key, siblings.map((t) => t.key));
  } else {
    const holder = await repo.createEpic({
      projectId,
      title: followUp.title,
      rawRequest: followUp.title,
      position: 0,
    });
    await repo.setStandalone(holder.id, true);
    await startedBy(holder.id);
    epicId = holder.id;
    key = `T-${await repo.nextStandaloneTicketNumber(projectId)}`;
  }

  const sourceMerged = source.status === "merged";
  const positions = await repo.columnPositions(projectId, "todo");
  const [created] = await repo.createTickets([
    {
      epicId,
      key,
      title: followUp.title,
      description: [followUp.why, `Found while working on ${source.key}.`].filter(Boolean).join("\n\n"),
      acceptanceCriteria: followUp.done ? [followUp.done] : [],
      // The files the agent named for the work. Without them, where the work
      // was found; it widens on its own when it needs more. The parent's
      // scope alone once held none of a test fix's files but did hold the
      // production code the test checked, so the only in-scope change was
      // the wrong one.
      fileScope: followUp.scope?.length ? followUp.scope : source.fileScope,
      storyPoints: followUp.points,
      workType: "tech_debt",
      position: positionBetween(positions.at(-1) ?? null, null),
      dependsOnKeys: sourceMerged ? [] : [source.key],
    },
  ]);
  const card = created!;
  // createTickets only resolves keys inside its own batch, so the edge is added here.
  if (!sourceMerged) await repo.addDependencies([{ ticketId: card.id, dependsOnTicketId: source.id }]);
  if (!realEpic) {
    await repo.move({
      cardId: card.id,
      kind: "ticket",
      status: sourceMerged ? "ready" : "waiting",
      stalledIn: null,
      position: card.position,
      detached: true,
    });
  }
  await publish(projectId, { type: "card.created", cardId: card.id, kind: "ticket", epicId });
  return card;
}

/**
 * The person's answer to one follow-up: add it as a tech debt ticket on the
 * same Epic, at the end of To Do, or dismiss it. Either way it leaves the list.
 */
export async function answerFollowUp(
  projectId: string,
  ticketId: string,
  index: number,
  add: boolean,
): Promise<FollowUpAnswer> {
  const repo = repository();
  const ticket = await repo.ticketDetail(ticketId);
  const followUp = ticket?.followUps[index];
  if (!ticket || !followUp) return { ok: false, error: "That follow-up is no longer there." };

  const rest = ticket.followUps.filter((_, i) => i !== index);
  if (!add) {
    await repo.updateTicket(ticketId, { followUps: rest });
    return { ok: true, message: "Dismissed." };
  }

  const created = await addFollowUpTicket(projectId, ticket, followUp);
  await repo.updateTicket(ticketId, { followUps: rest });
  return { ok: true, message: `Added ${created.key}.` };
}

/** The reason a ticket shows while it waits on the fix it asked for. */
export function waitingOnFixReason(fix: BlockedByFix, key: string): string {
  return `${waitingOnReason(key)}\n${fix.check} fails and this change does not touch it. ${fix.cause.trim()}\nFailing assertion: ${fix.assertion.trim()}`;
}

/**
 * The Reviewer found red CI that is not this ticket's. The bug that fixes it
 * joins the ticket's Epic and the ticket depends on it. A Queen on the Epic
 * starts it at once; without one the PM tells the person it needs to go and
 * asks only for their confirmation.
 */
export async function requestFix(projectId: string, source: TicketDetail, fix: BlockedByFix): Promise<BoardCard> {
  const repo = repository();
  // The same red check blocks every ticket reviewed while it is red, and each
  // review asked for a fix of its own: two "fix the flaky test" tickets on
  // one board, beside the one already open for it. One fix is enough; the
  // ticket waits on that one, and the person is not asked about it again.
  const open = await openFixFor(projectId, fix, source.id);
  if (open) {
    const sourceCard = await repo.cardById(source.id);
    if (!sourceCard?.dependsOn.includes(open.id)) {
      await repo.addDependencies([{ ticketId: source.id, dependsOnTicketId: open.id }]);
    }
    return open;
  }
  const epic = await repo.cardById(source.epicId);
  const realEpic = epic && !epic.standalone ? epic : null;
  const siblings = await repo.ticketsForEpic(source.epicId);
  const key = realEpic ? nextTicketKey(realEpic.key, siblings.map((t) => t.key)) : `T-${await repo.nextStandaloneTicketNumber(projectId)}`;
  const positions = await repo.columnPositions(projectId, "todo");
  const [created] = await repo.createTickets([
    {
      epicId: source.epicId,
      key,
      title: fix.bug.title,
      description: [fix.bug.story, `Failing assertion: ${fix.assertion.trim()}`, `Blocks ${source.key}: ${fix.check} fails. ${fix.cause}`].join("\n\n"),
      acceptanceCriteria: [`${fix.check} passes on main, and ${source.key} is no longer blocked by it.`],
      fileScope: fixScope(fix),
      storyPoints: null,
      workType: "bug",
      position: positionBetween(positions.at(-1) ?? null, null),
      dependsOnKeys: [],
    },
  ]);
  const card = created!;
  await repo.addDependencies([{ ticketId: source.id, dependsOnTicketId: card.id }]);
  await publish(projectId, { type: "card.created", cardId: card.id, kind: "ticket", epicId: source.epicId });

  const queened = (await repo.listQueens(projectId)).some((q) => q.cardId === source.epicId);
  if (queened) {
    await boardPorts().service.applyTransition(projectId, {
      cardId: card.id,
      kind: "ticket",
      from: columnOf(card),
      to: "in_progress",
      position: card.position,
      actor: "system",
    });
  } else {
    await postPmMessage(projectId, {
      content: `${source.key} is blocked: ${fix.check} fails and its change does not touch it. ${fix.cause}\n\nThe fix needs to go first: added ${card.key}: ${fix.bug.title}. Start it?`,
      cards: [{ id: card.id, key: card.key, title: card.title }],
      proposals: [
        {
          summary: `Start ${card.key}: ${fix.bug.title}`,
          action: { type: "move_card", key: card.key, to: "in_progress" },
          state: "proposed",
        },
      ],
    });
  }
  return card;
}

/**
 * An open ticket that already fixes this failure: a bug with the same title,
 * one quoting the same failing assertion, or one raised for the same check
 * over files that overlap. Merged and archived tickets do not count.
 */
export async function openFixFor(projectId: string, fix: BlockedByFix, exceptId?: string): Promise<BoardCard | null> {
  const repo = repository();
  const title = norm(fix.bug.title);
  const assertion = norm(fix.assertion);
  const check = fix.check.trim();
  const candidates = (await repo.boardCards(projectId)).filter(
    (c) => c.kind === "ticket" && c.id !== exceptId && c.status !== "merged" && !c.archived,
  );
  for (const card of candidates) {
    if (norm(card.title) === title) return card;
    const detail = await repo.ticketDetail(card.id);
    if (!detail) continue;
    const text = norm(detail.description);
    if (assertion && text.includes(`failing assertion: ${assertion}`)) return card;
    const overlaps = detail.fileScope.some((f) => fix.bug.scope.some((g) => f === g || f.startsWith(`${g}/`) || g.startsWith(`${f}/`)));
    if (check && detail.description.includes(check) && overlaps) return card;
  }
  return null;
}

function norm(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * A fix's files: what the Reviewer named, plus the file the failing assertion
 * is in when the log gives its path. A test fix whose scope missed the test
 * could only change the code under test to make it pass.
 */
export function fixScope(fix: BlockedByFix): string[] {
  const at = /([\w@.-]+(?:\/[\w@.-]+)+\.\w+):\d+/.exec(fix.assertion)?.[1];
  const scope = fix.bug.scope.map((p) => p.trim()).filter(Boolean);
  if (at && !scope.some((p) => at === p || at.startsWith(`${p.replace(/\/$/, "")}/`))) scope.push(at);
  return scope;
}
