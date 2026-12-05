import "server-only";

import { specChanged } from "@/lib/pm/recheck";
import { startedBy } from "@/lib/auth/actor";
import { z } from "zod";

import { decomposeEpic, launch, runProductAgent } from "./pipeline";
import { checkSplit, ticketSpecSchema, toDraftTicket, typeOf, type TicketSpec } from "./decomposition";
import { projectFor } from "@/lib/board/project";
import { boardPorts } from "@/lib/board/ports";
import { credentialsForProject } from "@/lib/auth/credentials";
import { stopEpic } from "@/lib/budget/controller";
import { runCoderAgent } from "@/lib/coder/pipeline";
import { MAX_NOTE, addNote } from "@/lib/coder/notes";
import { answerScope, hasKeptWork, resolveScopeRequest, scopeAsked, stillAsked } from "@/lib/coder/scope-request";
import { repository } from "@/lib/db";
import { fileScopeSchema, prdSchema, type BoardCard } from "@/lib/domain/entities";
import { claimLabel } from "@/lib/domain/queue";
import { blockerOf, colonyHold } from "@/lib/board/queue";
import { COLUMNS, COLUMN_LABELS, columnFor, columnOf, isStalled, type ColumnId } from "@/lib/domain/status";
import { publish } from "@/lib/events/bus";
import { cancelJob, stopTicket } from "@/lib/runner/runner";
import { positionBetween } from "@/lib/ordering";
import { vcs } from "@/lib/vcs";

/**
 * What a column's agent can do to its card when the person asks in the
 * card's chat. The person talks to the agent; the agent acts. Each action
 * says what happened, in a line the person reads.
 */

export const cardActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("move"),
    to: z.enum(COLUMNS).describe("The column to move the card to."),
  }),
  z.object({
    type: z.literal("close"),
    summary: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .describe("Tickets only. What was done, or why nothing is needed, in one line."),
  }),
  z.object({
    type: z.literal("redo"),
    instruction: z
      .string()
      .trim()
      .min(1)
      .max(MAX_NOTE)
      .describe("What the person wants this column's work to do now, in their terms."),
  }),
  z.object({ type: z.literal("stop") }),
  z.object({
    type: z.literal("edit_ticket"),
    title: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().min(1).optional().describe("The whole new description, in Markdown."),
    acceptanceCriteria: z.array(z.string().trim().min(1)).min(1).optional(),
    fileScope: fileScopeSchema.optional(),
    storyPoints: z
      .union([z.literal(1), z.literal(2), z.literal(3), z.literal(5), z.literal(8), z.literal(13)])
      .optional()
      .describe("The ticket's estimate in story points: 1, 2, 3, 5, 8 or 13."),
    results: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("What the person reported doing or finding, added to the description under Results."),
  }),
  z.object({
    type: z.literal("widen_scope"),
    allow: z
      .boolean()
      .describe("True when the person lets the ticket have the files outside its scope it asked for, false when they say no."),
  }),
  z.object({
    type: z.literal("needs_human"),
    reason: z
      .string()
      .trim()
      .min(1)
      .nullable()
      .describe("What the person has to do themselves, or null when an agent can do it after all."),
  }),
  z.object({
    type: z.literal("split_ticket"),
    tickets: z
      .array(ticketSpecSchema)
      .min(2)
      .max(12)
      .describe(
        "The tickets this one becomes, 2 to 12 of them, each with its key, title, user story, requirements, acceptance criteria, file scope, story points and dependencies. The first replaces this ticket; the rest are added beside it. Give each a file scope disjoint from its siblings (unless one depends on the other), and only depend on one of these tickets or on an existing ticket of this Epic.",
      ),
  }),
]);

export type CardAction = z.infer<typeof cardActionSchema>;

/** What each action is for, for the agent deciding what to do. */
export const CARD_ACTIONS_GUIDE = `What you can do, besides answering:
- move: move the card to another column, as dragging it would. Moving a ticket into In Progress starts the Coder Agent on it. A card that stopped (failed or blocked) is resumed by moving it to the column it is already in: that starts its column's agent again.
- move to done: for a ticket with a pull request, merges it (when CI is green) and the ticket goes to Done only once it has merged. "Merge it" asks for this.
- close: tickets only. Put the ticket in Done without merging anything, with a one-line summary: for work the person did themselves, or work that is not needed after all. Never use it when the person asks to merge. Whatever waits on it can go ahead.
- redo: start this column's work on the card again, doing what the person asks now (stopping any agent working it first). In Backlog it rewrites an Epic's PRD, in To Do it breaks an Epic down again, in In Progress it has the Coder Agent do what was asked, in In Review it has the Reviewer Agent review again. A ticket in To Do or Backlog has no work to redo: change the ticket with edit_ticket instead, or move it to In Progress to start it.
- stop: stop the agent working on the card.
- edit_ticket: tickets only. Rewrite the ticket's title, description, acceptance criteria, file scope or story points (1, 2, 3, 5, 8 or 13), or add what the person reported doing or finding under Results. Widening its file scope this way also carries the ticket on if it was blocked waiting on exactly those files.
- widen_scope: tickets only, when the ticket is asking for files outside its file scope. With allow true, the files join its scope and it goes back to In Progress, carrying on from its kept work, as soon as nothing running uses them. With allow false, its kept work is dropped and it starts again within its scope.
- needs_human: tickets only. Mark the ticket as work for the person, not an agent, with what they have to do; or null to hand it back to agents.
- split_ticket: tickets only. Split this ticket into two or more smaller tickets on the same Epic, for work too large for one run. The first of them replaces this ticket; the rest are new. Each must have a file scope disjoint from its siblings (unless one depends on the other), and a dependency must name one of the new tickets or an existing ticket on this Epic.

When to act:
- Act when the person asks for something, in whatever words. "This has already been done" asks you to close the ticket. "Yes", "go ahead" or "ok" to a ticket asking for files outside its scope is widen_scope with allow true; "no" is allow false. "Change it to use X" asks you to redo, or on a ticket nobody has started, to edit_ticket.
- Advice to take into account is already saved as a note that every run of this card reads, and any agent working it now reads it too. Do not redo for advice alone; say it will be taken into account.
- Do nothing the person did not ask for. When you are unsure what they want, ask.
- After acting, say in a line or two what you did. Never say you did something you did not.`;

const END = Number.MAX_SAFE_INTEGER;

/** Carries out an action on a card and says what happened. Never throws. */
export async function applyCardAction(
  projectId: string,
  cardKind: "epic" | "ticket",
  cardId: string,
  action: CardAction,
): Promise<string> {
  try {
    const card = await repository().cardById(cardId);
    if (!card) return "This card no longer exists.";
    // Whoever directs a card from its chat now drives it: its agents run on their keys.
    await startedBy(cardId);
    switch (action.type) {
      case "move":
        return await move(projectId, card, action.to);
      case "close":
        return cardKind === "ticket"
          ? await close(projectId, card, action.summary)
          : "An Epic reaches Done when its tickets do; close its tickets instead.";
      case "redo":
        return cardKind === "ticket"
          ? await redoTicket(projectId, card, action.instruction)
          : await redoEpic(projectId, card);
      case "stop":
        return cardKind === "ticket" ? await stopWork(projectId, card) : await stopEpicWork(projectId, card);
      case "edit_ticket":
        return cardKind === "ticket" ? await edit(projectId, card, action) : "Only a ticket can be edited this way.";
      case "widen_scope":
        return cardKind === "ticket" ? await widenScope(projectId, card, action.allow) : "Only a ticket has a file scope.";
      case "needs_human":
        return cardKind === "ticket" ? await markNeedsHuman(projectId, card, action.reason) : "Only a ticket can be marked.";
      case "split_ticket":
        return cardKind === "ticket"
          ? await splitTicket(projectId, card, action.tickets)
          : "Only a ticket can be split.";
    }
  } catch (e) {
    return `Could not ${action.type.replace("_", " ")}: ${e instanceof Error ? e.message : String(e)}`;
  }
}

async function working(card: BoardCard): Promise<boolean> {
  if (card.status === "running" || card.workingSince) return true;
  const repo = repository();
  const job =
    card.kind === "ticket"
      ? (await repo.ticketDetail(card.id))?.runnerJob
      : (await repo.epicDetail(card.id))?.runnerJob;
  return !!job;
}

/**
 * Waits for a stopped ticket's run to end before starting another, so the
 * old one cannot stall the new one on its way out. A CLI agent's job is
 * forgotten the moment it is stopped; a built-in agent stops at its next turn.
 */
async function untilIdle(ticketId: string, ms = 90_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const card = await repository().cardById(ticketId);
    if (!card?.workingSince) return;
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

async function move(projectId: string, card: BoardCard, to: ColumnId): Promise<string> {
  // A ticket with a pull request reaches Done by merging it, never by being
  // closed around it. That holds for one already in Done whose pull request
  // is still open, too.
  if (card.kind === "ticket" && to === "done" && card.prNumber) {
    return mergeTicket(projectId, card, card.prNumber);
  }
  const from = columnOf(card);
  if (to === from) {
    // A stalled card sits in the column it stopped in. Moving it back there
    // is how a person says "go again", so its agent starts over.
    if (isStalled(card.status) && !card.misplacedIn) return resume(projectId, card);
    return `${card.key} is already in ${COLUMN_LABELS[to]}.`;
  }
  if (card.kind === "ticket" && to === "done") {
    return close(projectId, card, "Done, as you said in its chat.");
  }

  // Moving it on is a new start: whatever was working on it stops first.
  if (card.kind === "ticket" && (await working(card))) {
    await stopTicket(projectId, card.id);
    await untilIdle(card.id);
  }
  const now = (await repository().cardById(card.id)) ?? card;
  const shown = columnOf(now);
  if (to === shown) return `${card.key} is in ${COLUMN_LABELS[to]}.`;

  const result = await boardPorts().service.applyTransition(projectId, {
    cardId: card.id,
    kind: card.kind,
    from: shown,
    to,
    position: END,
    actor: "agent",
  });
  if (!result.ok) return `Could not move ${card.key}: ${result.reason}`;
  if (result.problem) {
    // Somewhere it cannot work: a drag leaves it there to show why, but
    // asked in words, it stays where it was and the reason is the answer.
    await boardPorts().service.applyTransition(projectId, {
      cardId: card.id,
      kind: card.kind,
      from: to,
      to: shown,
      position: now.position,
      actor: "agent",
    });
    return `Could not move ${card.key}: ${result.problem.replace(/\s*Drag it back to [^.]+ to undo this\./, "")}`;
  }
  if (result.status === "queued") {
    const blocker = await blockerOf(projectId, now);
    const held = blocker ? null : await colonyHold(projectId, now);
    if (held) return `Moved ${card.key} to In Progress, up next. ${held} It starts when a slot frees.`;
    return `Moved ${card.key} to In Progress, queued behind ${blocker ? claimLabel(blocker, projectId) : "a ticket writing the same files"}. The Coder Agent starts on it once that one is done.`;
  }
  return `Moved ${card.key} to ${COLUMN_LABELS[to]}.${
    card.kind === "ticket" && to === "in_progress" ? " The Coder Agent is starting on it." : ""
  }`;
}

/** Starts a stalled card's column agent again, where it stopped. */
export async function resume(projectId: string, card: BoardCard): Promise<string> {
  if (card.kind === "epic") {
    const result = await boardPorts().service.retryEpic(projectId, card.id);
    return result.ok ? `Starting ${card.key} again where it stopped.` : `Could not restart ${card.key}: ${result.reason}`;
  }
  const home = columnFor(card.status, card.stalledIn);
  if (home !== "in_progress" || card.needsHuman) return redoTicket(projectId, card, undefined);

  if (await working(card)) {
    await stopTicket(projectId, card.id);
    await untilIdle(card.id);
  }
  // Out of its stall at once, so the board shows it working while the
  // Coder Agent gets going.
  const repo = repository();
  await repo.updateTicket(card.id, {
    status: "running",
    stalledIn: null,
    blockedReason: null,
    attempts: 0,
    reviewedHead: null,
  });
  await publish(projectId, {
    type: "card.status",
    cardId: card.id,
    kind: "ticket",
    status: "running",
    stalledIn: null,
    stage: card.stage,
    blockedReason: null,
  });
  launch(() => runCoderAgent(projectId, card.id), `coder agent for ${card.key}, from its chat`);
  return `Starting the Coder Agent on ${card.key} again, from where it left off.`;
}

async function mergeTicket(projectId: string, card: BoardCard, prNumber: number): Promise<string> {
  const ticket = await repository().ticketDetail(card.id);
  if (!ticket) return "This ticket no longer exists.";
  if (await working(card)) return `An agent is still working on ${card.key}. Stop it first, or wait for it to finish.`;
  const { mergeByPerson } = await import("@/lib/review/pipeline");
  return mergeByPerson(projectId, ticket, prNumber);
}

async function close(projectId: string, card: BoardCard, summary: string): Promise<string> {
  if (card.status === "merged") return `${card.key} is already in Done.`;
  if (await working(card)) await stopTicket(projectId, card.id);
  const ticket = await repository().ticketDetail(card.id);
  if (!ticket) return "This ticket no longer exists.";
  const { closeByPerson } = await import("@/lib/review/pipeline");
  await closeByPerson(projectId, ticket, summary);
  const pull = ticket.prNumber
    ? ` Its pull request #${ticket.prNumber} is still open on GitHub; close it there if it is not needed.`
    : "";
  return `Closed ${card.key}: it is in Done, and anything waiting on it can go ahead.${pull}`;
}

async function redoTicket(projectId: string, card: BoardCard, instruction: string | undefined): Promise<string> {
  const home = columnFor(card.status, card.stalledIn);
  if (home === "in_progress") {
    if (card.needsHuman) {
      return `${card.key} is marked as work for you: ${card.needsHuman} Clear that with needs_human first if an agent should do it.`;
    }
    if (await working(card)) await stopTicket(projectId, card.id);
    launch(async () => {
      await untilIdle(card.id);
      await repository().updateTicket(card.id, { attempts: 0, reviewedHead: null });
      await runCoderAgent(projectId, card.id, { instruction });
    }, `coder agent for ${card.key}, from its chat`);
    return `Starting the Coder Agent on ${card.key} again, to do what you asked.`;
  }

  if (home === "in_review") {
    if (!card.prNumber) return `${card.key} has no pull request to review.`;
    if (await working(card)) await stopTicket(projectId, card.id);
    const prNumber = card.prNumber;
    launch(async () => {
      await untilIdle(card.id);
      const repo = repository();
      await repo.updateTicket(card.id, {
        status: "review",
        stalledIn: null,
        blockedReason: null,
        reviewedSha: null,
        reviewedHead: null,
        attempts: 0,
      });
      const ticket = await repo.ticketDetail(card.id);
      await publish(projectId, {
        type: "card.status",
        cardId: card.id,
        kind: "ticket",
        status: "review",
        stalledIn: null,
        stage: ticket?.stage ?? card.stage,
        blockedReason: null,
      });
      const project = await projectFor(projectId);
      const creds = await credentialsForProject(project);
      const pull = await vcs(project.repoFullName, creds.repoToken).pullRequest(prNumber);
      const { reviewPullRequest } = await import("@/lib/review/pipeline");
      await reviewPullRequest(projectId, prNumber, pull.headSha);
    }, `review for ${card.key}, from its chat`);
    return `The Reviewer Agent is looking at ${card.key} again${instruction ? ", with what you asked" : ""}. It starts once CI has a result.`;
  }

  if (home === "todo" && (await boardPorts().service.redraftTicket(projectId, card.id))) {
    return `The Architect Agent is drafting ${card.key} again.`;
  }

  if (home === "done") return `${card.key} is done. Move it back to To Do, then In Progress, to work on it again.`;
  return `Nothing has been built for ${card.key} yet. Change the ticket with edit_ticket, or move it to In Progress to start it.`;
}

async function redoEpic(projectId: string, card: BoardCard): Promise<string> {
  const repo = repository();
  const home = columnFor(card.status, card.stalledIn);
  const detail = await repo.epicDetail(card.id);
  if (!detail) return "This Epic no longer exists.";
  // What the person said is already one of the Epic's notes, which both
  // agents are briefed with.
  if (home === "backlog") {
    if (await working(card)) return "The Product Agent is already writing this PRD. It reads what you said.";
    await repo.setEpicRunnerJob(card.id, null);
    launch(
      () => runProductAgent(projectId, card.id, detail.rawRequest),
      `product agent for ${card.key}, from its chat`,
    );
    return "Writing the PRD again, with what you said.";
  }
  if (home === "todo") {
    if (!prdSchema.safeParse(detail.prd).success) {
      // Dropped here while the agent was out of usage, it never got its PRD:
      // start the Product Agent as moving it into To Do would have.
      if (await working(card)) return "The Product Agent is already writing this PRD.";
      await repo.setEpicRunnerJob(card.id, null);
      launch(() => runProductAgent(projectId, card.id, detail.rawRequest), `product agent for ${card.key}, from its chat`);
      return "Writing the PRD, then the Architect Agent breaks it down.";
    }
    if (await working(card)) return "The Architect Agent is already breaking this Epic down. It reads what you said.";
    launch(() => decomposeEpic(projectId, card.id), `architect agent for ${card.key}, from its chat`);
    return "Breaking it down again with what you said. Tickets already started stay; the rest follow it.";
  }
  return `There is nothing to redo on an Epic in ${COLUMN_LABELS[home]}; its tickets carry the work.`;
}

async function stopWork(projectId: string, card: BoardCard): Promise<string> {
  return (await stopTicket(projectId, card.id))
    ? `Stopped the agent working on ${card.key}.`
    : `Nothing is working on ${card.key} right now.`;
}

async function stopEpicWork(projectId: string, card: BoardCard): Promise<string> {
  return (await stopEpicAgent(projectId, card.id))
    ? `Stopped the agent working on ${card.key}.`
    : `Nothing is working on ${card.key} right now.`;
}

/**
 * Stops the agent working an Epic (writing its PRD, breaking it down, its
 * showcase), wherever it runs. An Epic that already has its tickets then
 * takes its plan from them and is ready: nothing more needs writing. False
 * when nothing was working on it.
 */
export async function stopEpicAgent(projectId: string, epicId: string): Promise<boolean> {
  const repo = repository();
  const card = await repo.cardById(epicId);
  if (!card || card.kind !== "epic" || !(await working(card))) return false;
  const detail = await repo.epicDetail(card.id);
  if (detail?.runnerJob) {
    await repo.setEpicRunnerJob(card.id, null);
    await cancelJob(projectId, detail.runnerJob);
  }
  await stopEpic(card.id, "Stopped by you.");
  const tickets = await repo.ticketsForEpic(card.id);
  if (tickets.length > 0 && !prdSchema.safeParse(detail?.prd).success && columnOf(card) === "todo") {
    const { placePlannedEpic } = await import("@/lib/assistant/actions");
    await placePlannedEpic(projectId, card.id, { summary: detail?.rawRequest || card.title, tickets });
  }
  return true;
}

async function edit(
  projectId: string,
  card: BoardCard,
  action: Extract<CardAction, { type: "edit_ticket" }>,
): Promise<string> {
  const repo = repository();
  const ticket = await repo.ticketDetail(card.id);
  if (!ticket) return "This ticket no longer exists.";

  const changed: string[] = [];
  let description = action.description ?? ticket.description;
  if (action.description) changed.push("description");
  if (action.results) {
    description = `${description.trimEnd()}\n\n### Results\n${action.results}`;
    changed.push("results");
  }
  if (action.title) changed.push("title");
  if (action.acceptanceCriteria) changed.push("acceptance criteria");
  if (action.fileScope) changed.push("file scope");
  if (action.storyPoints !== undefined) changed.push("story points");
  if (changed.length === 0) return "Nothing to change.";

  // A scope the ticket was blocked asking for may be granted this way rather
  // than through widen_scope: the person said yes in whatever words, and the
  // agent carried it out as an edit. What was asked for before this edit is
  // what decides whether the block is over.
  const asked = scopeAsked(ticket);
  const fileScope = action.fileScope ?? ticket.fileScope;
  const missing = stillAsked(ticket.scopeRequest, fileScope);

  await repo.updateTicket(card.id, {
    ...(action.title ? { title: action.title } : {}),
    ...(description !== ticket.description ? { description } : {}),
    ...(action.acceptanceCriteria ? { acceptanceCriteria: action.acceptanceCriteria } : {}),
    ...(action.fileScope ? { fileScope: action.fileScope } : {}),
    ...(action.storyPoints !== undefined ? { storyPoints: action.storyPoints } : {}),
    // Some of what it asked for is still not covered: it stays blocked, and
    // the request narrows to what the person has not granted yet.
    ...(asked.length > 0 && missing.length > 0 ? { scopeRequest: missing } : {}),
  });
  await publish(projectId, { type: "card.created", cardId: card.id, kind: "ticket", epicId: card.epicId });
  if (action.description || action.acceptanceCriteria || action.fileScope) await specChanged(projectId, card.id);

  // The edit granted everything the ticket was blocked asking for: it goes
  // back to In Progress and its agent starts again, the way widen_scope does.
  if (asked.length > 0 && missing.length === 0) {
    // Kept work waits on the ticket's branch: the run that follows picks it
    // up from `scopeRequest`, so the request stays as widen_scope leaves it.
    await resolveScopeRequest(projectId, ticket, hasKeptWork(ticket) ? ticket.scopeRequest : []);
    const moved = await move(projectId, (await repository().cardById(card.id)) ?? card, "in_progress");
    const done = moved.startsWith("Could not")
      ? `Updated ${card.key}'s ${list(changed)}. It stays in To Do for now. ${moved.replace(/^Could not move [^:]+: /, "")}`
      : `Updated ${card.key}'s ${list(changed)}, which covers everything it was asking for. ${moved}`;
    return done;
  }
  return `Updated ${card.key}'s ${list(changed)}.`;
}

async function widenScope(projectId: string, card: BoardCard, allow: boolean): Promise<string> {
  const ticket = await repository().ticketDetail(card.id);
  if (!ticket) return "This ticket no longer exists.";
  const asked = scopeAsked(ticket);
  if (asked.length === 0) return `${card.key} is not asking for any files outside its scope.`;
  await answerScope(projectId, ticket, allow);
  if (!allow) {
    await addNote(projectId, card.id, `Keep this change inside the file scope (${ticket.fileScope.join(", ")}).`);
  }
  const done = allow
    ? `Added ${asked.map((p) => `\`${p}\``).join(", ")} to ${card.key}'s scope.`
    : `${card.key} keeps to its scope and starts again.`;
  // Back in To Do, it goes on the way any ticket does: queued behind
  // anything running in its scope.
  const moved = await move(projectId, (await repository().cardById(card.id)) ?? card, "in_progress");
  return moved.startsWith("Could not")
    ? `${done} It stays in To Do for now. ${moved.replace(/^Could not move [^:]+: /, "")}`
    : `${done} ${moved}`;
}

async function markNeedsHuman(projectId: string, card: BoardCard, reason: string | null): Promise<string> {
  await repository().updateTicket(card.id, { needsHuman: reason });
  await publish(projectId, { type: "card.created", cardId: card.id, kind: "ticket", epicId: card.epicId });
  return reason
    ? `Marked ${card.key} as work for you: ${reason}`
    : `${card.key} is back in agents' hands.`;
}

function list(items: string[]): string {
  return items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/**
 * Splits a ticket that is too large for one run into smaller tickets on the
 * same Epic. The first of them takes this ticket's place; the rest are new.
 * A ticket with an open pull request, or one an agent is still working, is
 * refused, and a split the person can correct is preferred over one the board
 * half-applies.
 */
async function splitTicket(projectId: string, card: BoardCard, specs: TicketSpec[]): Promise<string> {
  const repo = repository();
  const ticket = await repo.ticketDetail(card.id);
  if (!ticket) return "This ticket no longer exists.";
  if (await working(card)) {
    return `An agent is still working on ${card.key}. Stop it first, or wait for it to finish.`;
  }
  if (ticket.prNumber) {
    return `${card.key} has an open pull request; merge or close it before splitting.`;
  }

  const tickets = specs.map(toDraftTicket);
  const siblings = await repo.ticketsForEpic(ticket.epicId);
  const existingKeys = new Set(siblings.filter((t) => t.id !== card.id).map((t) => t.key));
  const check = checkSplit(tickets, existingKeys);
  if (!check.ok) return check.correction;

  const childKeys = new Set(tickets.map((t) => t.key));
  const existingById = new Map(siblings.filter((t) => t.id !== card.id).map((t) => [t.key, t.id]));

  // The first child keeps this ticket's place; the rest are appended after
  // everything currently in To Do, so the split never reorders the column.
  const positions = await repo.columnPositions(projectId, "todo");
  const tail = positions.length > 0 ? positions[positions.length - 1]! : 0;
  let next = tail;
  const childPositions = tickets.map((_, i) =>
    i === 0 ? card.position : (next = positionBetween(next, null)),
  );

  await repo.deleteTickets([card.id]);

  const created = await repo.createTickets(
    tickets.map((t, i) => ({
      epicId: ticket.epicId,
      key: t.key,
      title: t.title,
      description: t.description,
      acceptanceCriteria: t.acceptanceCriteria,
      fileScope: t.fileScope,
      storyPoints: t.storyPoints ?? null,
      needsHuman: t.needsHuman ?? null,
      ...typeOf(t),
      position: childPositions[i]!,
      dependsOnKeys: t.dependsOn,
    })),
  );

  // The original is gone, and its changes with it: the split is recorded on
  // the first child, the ticket that takes its place.
  if (created[0]) {
    await repo.recordTicketChange(created[0].id, {
      kind: "split",
      detail: { from: card.key, into: created.map((c) => c.key) },
    });
  }

  // Dependencies onto tickets that already exist are added after the batch,
  // because createTickets only resolves keys within its own batch.
  const createdByKey = new Map(created.map((c) => [c.key, c.id]));
  const edges: Array<{ ticketId: string; dependsOnTicketId: string }> = [];
  for (const t of tickets) {
    const childId = createdByKey.get(t.key);
    if (!childId) continue;
    for (const dep of t.dependsOn) {
      if (childKeys.has(dep)) continue;
      const existingId = existingById.get(dep);
      if (existingId) edges.push({ ticketId: childId, dependsOnTicketId: existingId });
    }
  }
  if (edges.length > 0) await repo.addDependencies(edges);

  await publish(projectId, {
    type: "card.deleted",
    cardId: card.id,
    kind: "ticket",
    issueNumbers: ticket.issueNumber ? [ticket.issueNumber] : [],
  });
  for (const c of created) {
    await publish(projectId, { type: "card.created", cardId: c.id, kind: "ticket", epicId: ticket.epicId });
  }

  return `Split ${card.key} into ${created.map((c) => c.key).join(", ")}.`;
}
