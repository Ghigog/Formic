import "server-only";

import { repository } from "@/lib/db";
import type { BoardCard } from "@/lib/domain/entities";
import {
  type ColumnId,
  COLUMN_LABELS,
  allowedUserMoves,
  canUserMove,
  columnFor,
  columnOf,
  DRAFTING_REASON,
  hasActiveRun,
  isStalled,
  statusForUserDrop,
  unstarted,
} from "@/lib/domain/status";
import type { CardTransition, TransitionResult } from "@/lib/domain/transitions";
import { positionForIndex } from "@/lib/ordering";
import { publish } from "@/lib/events/bus";
import {
  decomposeEpic,
  launch,
  repoTree,
  runArchitectDraftTicket,
  runProductAgent,
} from "@/lib/agents/pipeline";
import { boardPorts, type EpicActionResult } from "@/lib/board/ports";
import { projectFor } from "@/lib/board/project";
import { credentialsForProject } from "@/lib/auth/credentials";
import { vcs } from "@/lib/vcs";
import { spikeFindings } from "@/lib/board/spike-findings";
import { columnIsPlain, columnLimit } from "@/lib/agents/presets";
import { startedBy } from "@/lib/auth/actor";
import { prdFromTickets } from "@/lib/domain/planned-epic";
import { prdSchema } from "@/lib/domain/entities";
import { planQueen } from "@/lib/queen/plan";
import { openWaits, readiness } from "@/lib/domain/stack";
import { claimOrQueue, prerequisiteReason, startQueued } from "@/lib/board/queue";

/**
 * Server-side move handling. The board proposes; this decides.
 *
 * Every rejection names a reason the UI can show and a column to snap back to,
 * because a card that silently returns to where it started reads as a bug.
 */

function allMerged(epic: BoardCard): boolean {
  return epic.childCount > 0 && epic.doneCount === epic.childCount;
}

/**
 * Whether a ticket's prerequisites let it start: all merged, or all but one
 * that has its pull request open, which it then stacks on (src/lib/domain/stack.ts).
 */
function dependenciesMet(card: BoardCard, all: BoardCard[]): boolean {
  return readiness(card, all).ready;
}

/**
 * Why a card cannot work in the column it was dropped in, and how to fix it,
 * or null when it can. Written for the person who dropped it: each one says
 * what to do next, because the card stays where they put it.
 */
async function whatIsWrong(
  projectId: string,
  card: BoardCard,
  cards: BoardCard[],
  home: ColumnId,
  to: ColumnId,
): Promise<string | null> {
  const back = `Drag it back to ${COLUMN_LABELS[home]} to undo this.`;

  if (card.kind === "epic" && to === "done" && allMerged(card)) return null;

  if (card.kind === "epic" && (to === "in_progress" || to === "in_review" || to === "done")) {
    return card.childCount > 0
      ? `An Epic is not worked on itself; its tickets are. Drag it back to ${COLUMN_LABELS[home]} and move its tickets on from there.`
      : `An Epic is not worked on itself; its tickets are, and it has none yet. Drag it to To Do and the Architect Agent will make them.`;
  }

  // A ticket with a pull request never reaches here: dropping it on Done asks
  // for the merge (see applyTransition). One without a pull request has no
  // merge to make, so there is nowhere for it to land yet.
  if (to === "done") {
    return `${card.key} reaches Done when its pull request merges, and it has none yet. ${back}`;
  }

  if (to === "in_review" && !card.prNumber) {
    return `${card.key} has no pull request to review yet. Drag it to In Progress from To Do and its agent will open one. ${back}`;
  }

  const verdict = canUserMove(home, to);
  if (!verdict.ok) {
    const options = allowedUserMoves(home);
    const where =
      options.length > 0
        ? `From ${COLUMN_LABELS[home]}, drag it only to ${options.map((c) => COLUMN_LABELS[c]).join(" or ")}.`
        : `${COLUMN_LABELS[home]} is final; it cannot be dragged anywhere.`;
    return `${verdict.reason} ${where} ${back}`;
  }

  if (to === "in_progress" && card.needsHuman) {
    return `${card.key} is for you, not an agent: ${card.needsHuman} When it is done, say so in its chat and it closes. ${back}`;
  }

  if (to === "in_progress" && card.kind === "ticket") {
    const waits = openWaits(card.epicId ? cards.find((c) => c.id === card.epicId) : undefined, cards);
    if (waits.length > 0) {
      const keys = waits.map((e) => e.key).join(", ");
      return `Waits for ${keys}: it starts once ${waits.length > 1 ? "they are" : `${keys} is`} done.`;
    }
  }

  return null;
}

const PULLED_BACK_REASON = "Pulled back to edit. The Queen waits until it goes back to In Progress.";

export async function applyTransition(
  projectId: string,
  t: CardTransition,
): Promise<TransitionResult> {
  const repo = repository();
  const cards = await repo.boardCards(projectId);
  const card = cards.find((c) => c.id === t.cardId);

  if (!card) {
    return { ok: false, reason: "That card no longer exists.", revertTo: t.from };
  }

  // The repository may hand back the card it then moves, so read this now.
  const wasStalled = isStalled(card.status);
  const shown = columnOf(card);
  // Where it really is: a misplaced card's status never changed.
  const home = columnFor(card.status, card.stalledIn);

  // Trust the server's own view of where the card is, not the client's, so a
  // stale tab cannot move a card an agent already advanced.
  if (shown !== t.from) {
    return {
      ok: false,
      reason: "This card moved while you were dragging it.",
      revertTo: shown,
    };
  }

  const detached = card.kind === "ticket" ? (t.detached ?? false) : undefined;
  // Dropped on its own in To Do or Backlog, a ticket leaves its Epic for good.
  const separateIfDroppedAlone = async () => {
    if (card.kind === "ticket" && detached && (t.to === "todo" || t.to === "backlog")) {
      await separateFromEpic(projectId, card, cards);
    }
  };

  // A reorder within a column changes where the card sits and nothing else:
  // status, stall, misplacement and agents all stay as they are. Without
  // this, nudging an epic within To Do re-ran its Architect Agent, and
  // nudging a specified backlog epic reset it to draft. The same holds for a
  // misplaced card going back where it belongs: it simply stops being
  // misplaced.
  if (t.to === shown || t.to === home) {
    const position = await placeAmong(projectId, t.to, card, t.position);
    const misplaced =
      t.to === shown && card.misplacedIn && card.misplacedReason
        ? { in: card.misplacedIn, reason: card.misplacedReason }
        : null;
    await repo.move({
      cardId: card.id,
      kind: card.kind,
      status: card.status,
      stalledIn: card.stalledIn,
      position,
      detached,
      misplaced,
    });
    await repo.rebalanceColumn(projectId, t.to);
    await publish(projectId, {
      type: "card.status",
      cardId: card.id,
      kind: card.kind,
      status: card.status,
      stalledIn: card.stalledIn,
      stage: card.stage,
      blockedReason: card.blockedReason,
    });
    await separateIfDroppedAlone();
    return { ok: true, status: card.status, runId: null, problem: misplaced?.reason ?? null };
  }

  // Into a plain column ("No agent" chosen for it) a card is
  // only moved: nothing starts, nothing is asked of a provider or GitHub, and
  // a card dropped in Done is scored by the repository (see move).
  // Dependencies and column agents do not apply.
  if (await columnIsPlain(projectId, t.to)) {
    const status = card.kind === "epic" && t.to === "todo" ? "ready" : statusForUserDrop(t.to, true);
    const position = await placeAmong(projectId, t.to, card, t.position);
    await repo.move({
      cardId: card.id,
      kind: card.kind,
      status,
      stalledIn: null,
      position,
      detached,
      plain: true,
    });
    await repo.rebalanceColumn(projectId, t.to);
    await publish(projectId, {
      type: "card.status",
      cardId: card.id,
      kind: card.kind,
      status,
      stalledIn: null,
      stage: card.stage,
      blockedReason: null,
    });
    await separateIfDroppedAlone();
    return { ok: true, status, runId: null };
  }

  // A ticket reaches Done by its pull request merging — never by being closed
  // around it. Dragging it there is a person asking for exactly that: with
  // auto-merge off it is the "Merge when move to done" the Settings toggle
  // names, and it is the same move the card's chat makes with "Merge it". A
  // refusal leaves the card where it was, saying why, so it still never
  // reaches Done without the merge.
  if (card.kind === "ticket" && t.to === "done" && card.prNumber) {
    if (card.status === "running" || card.workingSince) {
      return {
        ok: false,
        reason: `An agent is still working on ${card.key}. Stop it first, or wait for it to finish.`,
        revertTo: shown,
      };
    }
    const ticket = await repo.ticketDetail(card.id);
    if (!ticket) return { ok: false, reason: "That card no longer exists.", revertTo: shown };
    const said = await boardPorts().review.mergeByPerson(projectId, ticket, card.prNumber);
    // Merging is what git does; the card is Done only once the merge is seen
    // to have happened. Anything short of that leaves it where it was, with
    // the merge's own reason (red CI, a conflict, a refusal) in the banner.
    if ((await repo.ticketDetail(card.id))?.status === "merged") {
      return { ok: true, status: "merged", runId: null };
    }
    return { ok: false, reason: said, revertTo: shown };
  }

  // A person pulling a blocked or failed ticket back to To Do is editing it,
  // not resolving the block: it stays stalled (so its Epic's Queen stays
  // paused) and nothing starts until it is sent forward again.
  if (card.kind === "ticket" && t.actor === "user" && t.to === "todo" && isStalled(card.status)) {
    const position = await placeAmong(projectId, "todo", card, t.position);
    await repo.move({
      cardId: card.id,
      kind: "ticket",
      status: card.status,
      stalledIn: "todo",
      position,
      detached,
      misplaced: null,
    });
    await repo.rebalanceColumn(projectId, "todo");
    await repo.updateTicket(card.id, { blockedReason: PULLED_BACK_REASON });
    await publish(projectId, {
      type: "card.status",
      cardId: card.id,
      kind: "ticket",
      status: card.status,
      stalledIn: "todo",
      stage: card.stage,
      blockedReason: PULLED_BACK_REASON,
    });
    await separateIfDroppedAlone();
    return { ok: true, status: card.status, runId: null };
  }

  // Somewhere it cannot work: it lands there anyway, as the person asked,
  // keeping its real status and saying what is wrong until it moves again.
  const problem = await whatIsWrong(projectId, card, cards, home, t.to);

  // Every ticket merged: the Epic is simply done, exactly as if its last
  // merge had just happened.
  if (!problem && card.kind === "epic" && t.to === "done") {
    await boardPorts().review.completeEpic(projectId, card.id, await placeAmong(projectId, "done", card, t.position));
    return { ok: true, status: "merged", runId: null };
  }

  if (problem) {
    const position = await placeAmong(projectId, t.to, card, t.position);
    await repo.move({
      cardId: card.id,
      kind: card.kind,
      status: card.status,
      stalledIn: card.stalledIn,
      position,
      detached,
      misplaced: { in: t.to, reason: problem },
    });
    await repo.rebalanceColumn(projectId, t.to);
    await publish(projectId, {
      type: "card.status",
      cardId: card.id,
      kind: card.kind,
      status: card.status,
      stalledIn: card.stalledIn,
      stage: card.stage,
      blockedReason: card.blockedReason,
    });
    return { ok: true, status: card.status, runId: null, problem };
  }

  // The column's agent is out of usage: that is not the person's mistake, so
  // the card waits there on the gray usage-limit clock, as a request in To Do
  // does (createTodoItem). The bell restarts it when the limit resets.
  const limited = await columnLimit(projectId, t.to);
  if (limited) {
    if (t.actor === "user") await startedBy(card.id);
    const position = await placeAmong(projectId, t.to, card, t.position);
    await repo.move({
      cardId: card.id,
      kind: card.kind,
      status: "blocked",
      stalledIn: t.to,
      position,
      detached,
      misplaced: null,
    });
    await repo.rebalanceColumn(projectId, t.to);
    if (card.kind === "ticket") await repo.updateTicket(card.id, { blockedReason: limited });
    else await repo.stallEpic(card.id, { status: "blocked", stalledIn: t.to, stage: card.stage, reason: limited });
    await publish(projectId, {
      type: "card.status",
      cardId: card.id,
      kind: card.kind,
      status: "blocked",
      stalledIn: t.to,
      stage: card.stage,
      blockedReason: limited,
    });
    await separateIfDroppedAlone();
    if (card.kind === "epic" && t.to === "backlog") await parkTickets(projectId, card.id);
    if (card.kind === "epic" && t.to === "todo") {
      const parked = await parkedTickets(card.id);
      if (parked.length > 0) await unparkTickets(projectId, parked, cards);
    }
    return { ok: true, status: "blocked", runId: null };
  }

  // An Epic is broken down from its PRD. With none yet it waits in To Do for
  // one: the Product Agent already writing it, or, when none is (it stalled,
  // it was rerouted back here, or the Epic was somewhere else meanwhile), one
  // started now. Either way the Architect Agent follows once the PRD lands.
  //
  // "Writing one" is the board's own answer to whether an agent is on the
  // Epic — a live run, or a CLI job still out on GitHub Actions — rather than
  // its status. A fresh Backlog item is `draft` with its Product Agent just
  // started, but so is one whose Product Agent was rerouted to a PRD and
  // never started, and that one waits forever if this guesses wrong.
  // Whoever moved it now drives it: its agents run on their keys. A move the
  // system makes (a Queen, the queue) leaves that as it was.
  if (t.actor === "user") {
    await startedBy(card.id);
    // A person moving a ticket on ends what the no-commit clock was holding against it.
    if (card.kind === "ticket") await repo.updateTicket(card.id, { stuckNote: null });
  }

  const met = dependenciesMet(card, cards);
  const toArchitect = card.kind === "epic" && t.to === "todo";
  const epicDetail = card.kind === "epic" ? await repo.epicDetail(card.id) : null;
  // An Epic that already has its tickets (the PM made it broken down) gets
  // its plan from them: no Product Agent to write one, and no Architect
  // Agent to break it down again and replace the tickets it has.
  const ownTickets = toArchitect && !prdSchema.safeParse(epicDetail?.prd).success ? await repo.ticketsForEpic(card.id) : [];
  const fromTickets = ownTickets.length > 0;
  if (fromTickets) {
    await repo.setEpicPrd(card.id, prdFromTickets(epicDetail?.rawRequest || card.title, ownTickets), false);
  }
  const hasPrd = fromTickets || prdSchema.safeParse(epicDetail?.prd).success;
  const needsPrd = toArchitect && !hasPrd && !card.workingSince;

  // The tickets an Epic took with it to Backlog come back with it. Made
  // from the PRD it still has, they are simply ready again; made from an
  // older one, the Architect Agent breaks it down afresh and replaces them.
  const parked = toArchitect ? await parkedTickets(card.id) : [];
  const madeBefore = (t: BoardCard) =>
    !!epicDetail?.prdUpdatedAt &&
    Date.parse(t.createdAt ?? "") < epicDetail.prdUpdatedAt.getTime();
  const breakDown = toArchitect && hasPrd && !fromTickets && (parked.length === 0 || parked.some(madeBefore));

  // Back in Backlog, an Epic that has its PRD is still specified, not a draft.
  const dropped =
    toArchitect && !hasPrd
      ? "waiting"
      : card.kind === "epic" && t.to === "backlog" && hasPrd
        ? "specified"
        : statusForUserDrop(t.to, met);
  const position = await placeAmong(projectId, t.to, card, t.position);
  const write = (status: typeof dropped) =>
    repo.move({
      cardId: card.id,
      kind: card.kind,
      status,
      stalledIn: null,
      position,
      detached,
    });

  // A ticket whose files another agent is writing, on this board or anyone
  // else's on the repository, waits its turn in In Progress and starts once
  // that one stops (see startQueued). Decided and written under the
  // repository's reservation, so two moves landing together cannot both win.
  let status = dropped;
  let waitReason: string | null = null;
  if (card.kind === "ticket" && dropped === "running" && !met) {
    // Prerequisites unfinished: it waits in In Progress like one waiting on
    // held files, and starts once they are ready (see startQueued).
    status = "queued";
    waitReason = prerequisiteReason(card, cards);
    await write(status);
    await repo.updateTicket(card.id, { blockedReason: waitReason });
  } else if (card.kind === "ticket" && dropped === "running") {
    ({ status, reason: waitReason } = await claimOrQueue(projectId, card, write));
  } else {
    await write(status);
  }
  await repo.rebalanceColumn(projectId, t.to);

  await publish(projectId, {
    type: "card.status",
    cardId: card.id,
    kind: card.kind,
    status,
    stalledIn: null,
    stage: needsPrd ? 1 : card.stage,
    blockedReason: waitReason,
  });

  await separateIfDroppedAlone();

  if (card.kind === "epic" && t.to === "backlog") await parkTickets(projectId, card.id);
  if (parked.length > 0) await unparkTickets(projectId, parked, cards);

  // Moving an Epic into To Do is the Architect Agent's trigger. It runs
  // detached so the drag returns immediately; progress arrives over SSE.
  if (breakDown) {
    launch(
      () => decomposeEpic(projectId, card.id),
      `architect agent for ${card.key}`,
    );
  }
  if (needsPrd) {
    const detail = await repo.epicDetail(card.id);
    await repo.setEpicRunnerJob(card.id, null);
    launch(
      () => runProductAgent(projectId, card.id, detail?.rawRequest ?? card.title),
      `product agent for ${card.key}`,
    );
  }

  // Moving a ticket into In Progress is the Coder Agent's trigger: sandbox,
  // implement, check the diff against the file scope, push, open a pull
  // request. Detached for the same reason as above.
  // A person moving a ticket on is a fresh start for its reviews: the count
  // goes back to zero, and no head is left marked as one already out for a
  // review nothing came back on.
  if (card.kind === "ticket" && (t.to === "in_progress" || t.to === "in_review")) {
    await repo.updateTicket(card.id, { attempts: 0, reviewedHead: null });
  }
  if (card.kind === "ticket" && status === "running") {
    launch(
      () => boardPorts().coder.runCoderAgent(projectId, card.id),
      `coder agent for ${card.key}`,
    );
  }

  // Dropped back into In Review, a stalled pull request is reviewed again
  // from its current head, instead of waiting for a webhook that may never
  // come.
  if (card.kind === "ticket" && t.to === "in_review" && card.prNumber) {
    const prNumber = card.prNumber;
    launch(async () => {
      const project = await projectFor(projectId);
      const creds = await credentialsForProject(project);
      const pull = await vcs(project.repoFullName, creds.repoToken).pullRequest(prNumber);
      await boardPorts().review.reviewPullRequest(projectId, prNumber, pull.headSha);
    }, `review for ${card.key}`);
  }

  // Sent forward after being pulled back, it no longer holds its Epic's Queen.
  if (card.kind === "ticket" && t.actor === "user" && t.to === "in_progress" && wasStalled) {
    await advanceQueens(projectId);
  }

  return { ok: true, status, runId: null };
}

/**
 * Moves every Queen along: a card whose target is merged or Done gets its
 * Queen cleared, and any other has its next prerequisites queued in In
 * Progress. Run when a Queen is placed and after anything merges. A
 * prerequisite that is blocked or failed stops the Queen (see planQueen).
 */
export async function advanceQueens(projectId: string): Promise<void> {
  const repo = repository();
  for (const queen of await repo.listQueens(projectId)) {
    const cards = await repo.boardCards(projectId);
    const target = cards.find((c) => c.id === queen.cardId);
    if (!target || target.status === "merged") {
      await repo.clearQueen(queen.cardId);
      continue;
    }
    for (const id of planQueen(cards, target)) {
      const card = cards.find((c) => c.id === id)!;
      await applyTransition(projectId, {
        cardId: id,
        kind: "ticket",
        from: columnOf(card),
        to: "in_progress",
        position: card.position,
        actor: "system",
      });
    }
  }
  await startQueued(projectId);
}

/** An Epic's tickets waiting with it in Backlog. */
async function parkedTickets(epicId: string): Promise<BoardCard[]> {
  const repo = repository();
  const projectId = await repo.projectOfCard(epicId);
  if (!projectId) return [];
  return (await repo.boardCards(projectId)).filter(
    (c) => c.epicId === epicId && c.status === "draft" && !c.misplacedIn,
  );
}

/**
 * An Epic went back to Backlog, most likely to have its PRD changed: the
 * tickets no agent has started go with it, as drafts under it, so they are
 * not left behind in To Do for a plan that is being rethought. Tickets a
 * person pulled out of the group, and any already worked on, stay put.
 */
async function parkTickets(projectId: string, epicId: string): Promise<void> {
  const repo = repository();
  const tickets = (await repo.ticketsForEpic(epicId)).filter((t) => t.status !== "draft");
  const cards = new Map((await repo.boardCards(projectId)).map((c) => [c.id, c]));
  for (const t of tickets) {
    const card = cards.get(t.id);
    if (!card || card.detached || card.misplacedIn || !unstarted(t)) continue;
    await repo.move({
      cardId: t.id,
      kind: "ticket",
      status: "draft",
      stalledIn: null,
      position: card.position,
      detached: false,
    });
    await publish(projectId, {
      type: "card.status",
      cardId: t.id,
      kind: "ticket",
      status: "draft",
      stalledIn: null,
      stage: t.stage,
      blockedReason: null,
    });
  }
}

/**
 * A ticket dropped on its own, outside its Epic's group, leaves that Epic for
 * good: it moves under a standalone holder with a key of its own, its
 * dependencies on and from its former siblings are cut, and siblings that were
 * only waiting on it become ready. File scope is untouched, so the queue still
 * keeps them off its files. Tickets already standalone are left alone.
 */
async function separateFromEpic(
  projectId: string,
  card: BoardCard,
  cards: BoardCard[],
): Promise<void> {
  const repo = repository();
  // A standalone holder is never a card on the board, so only a real Epic is found.
  const epic = card.epicId ? cards.find((c) => c.id === card.epicId && c.kind === "epic") : undefined;
  if (!epic) return;

  const holder = await repo.createEpic({
    projectId,
    title: card.title,
    rawRequest: card.title,
    position: 0,
  });
  await repo.setStandalone(holder.id, true);
  await repo.separateTicket(card.id, {
    epicId: holder.id,
    key: `T-${await repo.nextStandaloneTicketNumber(projectId)}`,
  });

  const fresh = await repo.boardCards(projectId);
  for (const sibling of fresh) {
    // The ticket itself may have been waiting only on its former siblings.
    if (sibling.kind !== "ticket" || (sibling.epicId !== epic.id && sibling.id !== card.id)) continue;
    if (sibling.status !== "waiting" || !dependenciesMet(sibling, fresh)) continue;
    await repo.move({
      cardId: sibling.id,
      kind: "ticket",
      status: "ready",
      stalledIn: null,
      position: sibling.position,
    });
    await publish(projectId, {
      type: "card.status",
      cardId: sibling.id,
      kind: "ticket",
      status: "ready",
      stalledIn: null,
      stage: sibling.stage,
      blockedReason: null,
    });
  }
  await publish(projectId, { type: "card.created", cardId: card.id, kind: "ticket", epicId: holder.id });
}

/** Parked tickets back in To Do, ready or waiting on what they depend on. */
async function unparkTickets(
  projectId: string,
  parked: BoardCard[],
  cards: BoardCard[],
): Promise<void> {
  const repo = repository();
  for (const t of parked) {
    const status = dependenciesMet(t, cards) ? "ready" : "waiting";
    await repo.move({
      cardId: t.id,
      kind: "ticket",
      status,
      stalledIn: null,
      position: t.position,
      detached: false,
    });
    await publish(projectId, {
      type: "card.status",
      cardId: t.id,
      kind: "ticket",
      status,
      stalledIn: null,
      stage: t.stage,
      blockedReason: null,
    });
  }
}

/**
 * The client's proposed position, re-derived against the server's column so
 * a card that moved meanwhile cannot produce a collision: the card lands
 * between the same two neighbours the client saw.
 */
async function placeAmong(
  projectId: string,
  column: ColumnId,
  card: BoardCard,
  proposed: number,
): Promise<number> {
  const positions = (await repository().columnPositions(projectId, column)).filter(
    (p) => p !== card.position,
  );
  const index = positions.findIndex((p) => p > proposed);
  return positionForIndex(positions, index === -1 ? positions.length : index);
}

export async function createBacklogItem(
  projectId: string,
  rawRequest: string,
  /** The id the request's attachments were uploaded against, to move onto the Epic. */
  requestId?: string,
): Promise<BoardCard> {
  return startBacklogEpic(projectId, rawRequest, { requestId });
}

/** The spike's findings are not on the board's branch: nothing to plan from. */
export class SpikeFindingsMissing extends Error {
  constructor() {
    super("The findings could not be found. Check that the spike's pull request is merged.");
  }
}

/**
 * A new Epic whose PRD the Product Agent writes from a merged spike's
 * findings. The whole document is attached to the Epic, so findings of any
 * length reach the PM. Asked twice, or at once, it returns the first Epic
 * and starts nothing.
 */
export async function createEpicFromSpike(
  projectId: string,
  ticketId: string,
): Promise<{ card: BoardCard | null; epicId: string; existing: boolean }> {
  const repo = repository();
  const existingCard = async (epicId: string) => ({
    card: (await repo.boardCards(projectId)).find((c) => c.id === epicId) ?? null,
    epicId,
    existing: true,
  });
  const already = await repo.epicForSpike(ticketId);
  if (already) return existingCard(already);

  const ticket = await repo.ticketDetail(ticketId);
  const project = await projectFor(projectId);
  if (!ticket || !project) throw new SpikeFindingsMissing();
  const findings = await spikeFindings(project, ticket);
  if (!findings.found) throw new SpikeFindingsMissing();

  const rawRequest =
    `Plan the work recommended by spike ${ticket.key}: ${ticket.title}. ` +
    `Its findings, ${findings.path}, are attached.`;
  try {
    const card = await startBacklogEpic(projectId, rawRequest, {
      spikeTicketId: ticketId,
      attachment: { filename: findings.path.split("/").pop()!, text: findings.markdown },
    });
    return { card, epicId: card.id, existing: false };
  } catch (err) {
    // A second press got there first: the unique spike column refused ours.
    const winner = await repo.epicForSpike(ticketId);
    if (winner) return existingCard(winner);
    throw err;
  }
}

interface BacklogEpicOptions {
  requestId?: string;
  spikeTicketId?: string;
  /** A text document to attach to the Epic before the Product Agent starts. */
  attachment?: { filename: string; text: string };
}

async function startBacklogEpic(
  projectId: string,
  rawRequest: string,
  options: BacklogEpicOptions,
): Promise<BoardCard> {
  const repo = repository();
  const positions = await repo.columnPositions(projectId, "backlog");
  const position = positionForIndex(positions, positions.length);

  const title =
    rawRequest.trim().split(/[.\n]/)[0]?.slice(0, 80) || "New backlog item";

  const card = await repo.createEpic({
    projectId,
    title,
    rawRequest: rawRequest.trim(),
    position,
    spikeTicketId: options.spikeTicketId,
  });

  if (options.requestId) await repo.claimAttachments(options.requestId, { epicId: card.id });
  if (options.attachment) {
    const bytes = new TextEncoder().encode(options.attachment.text);
    await repo.createAttachment({
      projectId,
      epicId: card.id,
      filename: options.attachment.filename,
      mimeType: "text/markdown",
      kind: "file",
      size: bytes.length,
      bytes,
    });
  }
  await startedBy(card.id);

  await publish(projectId, {
    type: "card.created",
    cardId: card.id,
    kind: "epic",
    epicId: null,
  });

  // Stage 1 -> 2. The Product Agent expands the raw request into a PRD.
  launch(
    () => runProductAgent(projectId, card.id, rawRequest.trim()),
    `product agent for ${card.key}`,
  );

  return card;
}

/** What a To Do request came in with, beyond its text. */
export interface CreateTodoItemInput {
  /** Attachments uploaded against the request, to move onto the ticket. */
  requestId?: string;
  /**
   * The GitHub issue it came in from, when it came in from one. Recorded
   * before the ticket is mirrored, so the mirror adopts that issue as this
   * ticket's own rather than filing a second one (see src/lib/issues/sync.ts).
   */
  sourceIssueNumber?: number;
}

const PLACEHOLDER_TITLE_MAX = 80;

/**
 * A short, clean title from the start of a raw request, shown while the real
 * one is drafted: the first non-empty line without a `#` heading marker or a
 * `Title:` label, up to the first period. Over 80 characters it is cut at a
 * word boundary and ends in "…" (a single over-long word is hard-cut).
 */
export function placeholderTitle(request: string, fallback: string): string {
  const firstLine = request.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const stripped = firstLine
    .replace(/^#+\s*/, "")
    .replace(/^title\s*:\s*/i, "");
  const sentence = (stripped.split(".")[0] ?? "").trim();
  if (!sentence) return fallback;
  if (sentence.length <= PLACEHOLDER_TITLE_MAX) return sentence;

  const room = PLACEHOLDER_TITLE_MAX - 1;
  // A space at index `room` means the first `room` characters end on a word.
  const cut = sentence.lastIndexOf(" ", room);
  const head = cut > 0 ? sentence.slice(0, cut) : sentence.slice(0, room);
  const clean = head.replace(/[\s\p{P}]+$/u, "");
  return `${clean || head}…`;
}

/**
 * A raw request with no PRD and no breakdown needed: one ticket, drafted by
 * the Architect Agent straight from the text. The Epic it sits under is a
 * holder only — never its own card — so the board shows just the ticket,
 * exactly as it would once a real Epic's breakdown left it on its own.
 */
export async function createTodoItem(
  projectId: string,
  rawRequest: string,
  input: CreateTodoItemInput = {},
): Promise<BoardCard> {
  const repo = repository();
  const trimmed = rawRequest.trim();
  const title = placeholderTitle(trimmed, "New ticket");

  const epic = await repo.createEpic({
    projectId,
    title,
    rawRequest: trimmed,
    position: 0,
  });
  await repo.setStandalone(epic.id, true);
  await startedBy(epic.id);

  const positions = await repo.columnPositions(projectId, "todo");
  const position = positionForIndex(positions, positions.length);

  const ticket = (
    await repo.createTickets([
      {
        epicId: epic.id,
        key: `T-${await repo.nextStandaloneTicketNumber(projectId)}`,
        title,
        description: trimmed,
        acceptanceCriteria: [],
        fileScope: [],
        size: "M",
        storyPoints: null,
        position,
        dependsOnKeys: [],
      },
    ])
  )[0]!;

  // Recorded before the card is published: the mirror runs on `card.created`,
  // and it has to see where this ticket came from by then.
  if (input.sourceIssueNumber !== undefined) {
    await repo.updateTicket(ticket.id, { sourceIssueNumber: input.sourceIssueNumber });
  }

  // Blocked from the start, so the card shows it is being drafted the moment
  // it appears rather than flashing as ready before its content exists.
  await repo.move({
    cardId: ticket.id,
    kind: "ticket",
    status: "blocked",
    stalledIn: "todo",
    position,
    detached: true,
  });
  // Out of usage: the card waits on the gray usage-limit clock with everything
  // the person wrote, and the idle sweep drafts it once the agent is back.
  const limited = await columnLimit(projectId, "todo");
  await repo.updateTicket(ticket.id, { blockedReason: limited ?? DRAFTING_REASON });

  if (input.requestId) await repo.claimAttachments(input.requestId, { ticketId: ticket.id });

  await publish(projectId, {
    type: "card.created",
    cardId: ticket.id,
    kind: "ticket",
    epicId: epic.id,
  });

  if (limited) {
    await publish(projectId, {
      type: "card.status",
      cardId: ticket.id,
      kind: "ticket",
      status: "blocked",
      stalledIn: "todo",
      stage: 3,
      blockedReason: limited,
    });
    return (await repo.cardById(ticket.id))!;
  }

  launch(async () => {
    const tree = await repoTree(projectId);
    await runArchitectDraftTicket(projectId, epic.id, ticket.id, trimmed, tree);
  }, `architect agent for ${ticket.key}`);

  return (await repo.cardById(ticket.id))!;
}

/**
 * Drafts a To Do request's single ticket again after its drafting stalled.
 * Only the placeholder qualifies: it has no acceptance criteria until the
 * Architect Agent writes it. Returns false for any other ticket.
 */
export async function redraftTicket(projectId: string, ticketId: string): Promise<boolean> {
  await startedBy(ticketId);
  const repo = repository();
  const card = await repo.cardById(ticketId);
  const ticket = await repo.ticketDetail(ticketId);
  if (!card || !ticket || card.stalledIn !== "todo" || !isStalled(card.status)) return false;
  if (ticket.acceptanceCriteria.length > 0 || ticket.runnerJob) return false;
  const epic = await repo.epicDetail(ticket.epicId);
  if (!epic) return false;

  const limited = await columnLimit(projectId, "todo");
  const blockedReason = limited ?? DRAFTING_REASON;
  await repo.updateTicket(ticketId, { status: "blocked", stalledIn: "todo", blockedReason });
  await publish(projectId, {
    type: "card.status",
    cardId: ticketId,
    kind: "ticket",
    status: "blocked",
    stalledIn: "todo",
    stage: 3,
    blockedReason,
  });
  if (limited) return true;

  launch(async () => {
    const tree = await repoTree(projectId);
    await runArchitectDraftTicket(projectId, ticket.epicId, ticketId, epic.rawRequest, tree);
  }, `architect agent for ${card.key}`);
  return true;
}

/**
 * How long a planning agent may go quiet before its Epic counts as stuck.
 * An API agent finishes well inside a function's lifetime; a CLI agent has
 * a runner job, and is waited on for as long as that runs.
 */
export const QUIET_MS = 15 * 60_000;
/** The runner workflow's own timeout, and a little over. */
const RUNNER_QUIET_MS = 65 * 60_000;

/**
 * Whether an Epic's planning stopped and needs a person to start it again:
 * it stalled, or it never got its PRD and nothing is still writing one.
 */
export function canRetryEpic(
  card: BoardCard,
  detail: { prd: unknown; runnerJob: string | null },
  now = Date.now(),
): boolean {
  if (card.kind !== "epic") return false;
  if (isStalled(card.status)) return true;
  if (prdSchema.safeParse(detail.prd).success) return false;
  if (card.status !== "draft" && card.status !== "waiting") return false;
  const since = Date.parse(card.updatedAt ?? card.createdAt ?? "");
  const quiet = Number.isFinite(since) ? now - since : 0;
  // A job on GitHub Actions is given its whole timeout before it counts as lost.
  return quiet > (detail.runnerJob ? RUNNER_QUIET_MS : QUIET_MS);
}

export type { EpicActionResult };

/**
 * Starts a stalled Epic's planning again from where it stopped: the Product
 * Agent when it has no PRD, the Architect Agent when it has one and sits in
 * To Do. Either way the card leaves its stall and shows it is working.
 */
export async function retryEpic(projectId: string, epicId: string): Promise<EpicActionResult> {
  const repo = repository();
  await startedBy(epicId);
  const card = await repo.cardById(epicId);
  const detail = await repo.epicDetail(epicId);
  if (!card || card.kind !== "epic" || !detail) {
    return { ok: false, reason: "That Epic no longer exists.", status: 404 };
  }
  if (!canRetryEpic(card, detail)) {
    return { ok: false, reason: `${card.key} is still being worked on.`, status: 409 };
  }

  const column = columnFor(card.status, card.stalledIn);
  const hasPrd = prdSchema.safeParse(detail.prd).success;
  const inTodo = column === "todo";
  // With no PRD, a To Do Epic waits for it and is then broken down; one in
  // Backlog just gets its PRD.
  const status = hasPrd ? (inTodo ? "ready" : "specified") : inTodo ? "waiting" : "draft";
  const stage = hasPrd ? 2 : 1;

  await repo.setEpicRunnerJob(epicId, null);
  await repo.move({ cardId: epicId, kind: "epic", status, stalledIn: null, position: card.position });
  await publish(projectId, {
    type: "card.status",
    cardId: epicId,
    kind: "epic",
    status,
    stalledIn: null,
    stage,
    blockedReason: null,
  });

  if (!hasPrd) {
    launch(
      () => runProductAgent(projectId, epicId, detail.rawRequest),
      `product agent for ${card.key}`,
    );
  } else if (inTodo) {
    launch(() => decomposeEpic(projectId, epicId), `architect agent for ${card.key}`);
  }
  return { ok: true };
}

/** Whether a done Epic can have its showcase written: it has none and no PM run is active. */
export function canGenerateShowcase(card: BoardCard, detail: { showcase: unknown }): boolean {
  return card.kind === "epic" && card.status === "merged" && !detail.showcase && card.agentRole !== "pm";
}

/** Starts the PM Agent on a done Epic's showcase, which is only ever written on request. */
export async function generateShowcase(projectId: string, epicId: string): Promise<EpicActionResult> {
  const repo = repository();
  const detail = await repo.epicDetail(epicId);
  const card = (await repo.boardCards(projectId)).find((c) => c.id === epicId);
  if (!card || card.kind !== "epic" || !detail) {
    return { ok: false, reason: "That Epic no longer exists.", status: 404 };
  }
  if (card.status !== "merged") {
    return { ok: false, reason: `${card.key} is not done yet.`, status: 409 };
  }
  if (detail.showcase) {
    return { ok: false, reason: `${card.key} already has a showcase.`, status: 409 };
  }
  if (!canGenerateShowcase(card, detail)) {
    return { ok: false, reason: `The PM Agent is already writing the showcase for ${card.key}.`, status: 409 };
  }
  await boardPorts().review.startShowcase(projectId, epicId);
  return { ok: true };
}

/**
 * Removes an Epic someone no longer wants, with its PRD and every ticket
 * under it. Refused while one of its tickets has an agent writing code: that
 * run would push to a branch nothing is tracking. Its GitHub issues close as
 * not planned.
 */
export async function deleteEpic(projectId: string, epicId: string): Promise<EpicActionResult> {
  const repo = repository();
  const card = await repo.cardById(epicId);
  const detail = await repo.epicDetail(epicId);
  if (!card || card.kind !== "epic" || !detail) {
    return { ok: false, reason: "That Epic no longer exists.", status: 404 };
  }

  const tickets = await repo.ticketsForEpic(epicId);
  const running = tickets.filter((t) => t.status === "running");
  if (running.length > 0) {
    return {
      ok: false,
      reason: `${running.map((t) => t.key).join(", ")} ${running.length === 1 ? "is" : "are"} still running. Stop ${running.length === 1 ? "it" : "them"} first.`,
      status: 409,
    };
  }

  const issueNumbers = [detail.issueNumber, ...tickets.map((t) => t.issueNumber)].filter(
    (n): n is number => n !== null,
  );
  await repo.deleteEpic(epicId);
  await publish(projectId, { type: "card.deleted", cardId: epicId, kind: "epic", issueNumbers });
  return { ok: true };
}

/**
 * Archives an Epic with its tickets: off the board, nothing deleted, no
 * GitHub issue changed. Refused while any ticket has an active run, as a
 * ticket's own archive is. Idempotent.
 */
export async function archiveEpic(projectId: string, epicId: string): Promise<EpicActionResult> {
  const repo = repository();
  const card = await repo.cardById(epicId);
  if (!card || card.kind !== "epic") {
    return { ok: false, reason: "That Epic no longer exists.", status: 404 };
  }

  const running: string[] = [];
  for (const t of await repo.ticketsForEpic(epicId)) {
    const detail = await repo.ticketDetail(t.id);
    if (detail && hasActiveRun(detail, await repo.cardById(t.id))) running.push(t.key);
  }
  if (running.length > 0) {
    return {
      ok: false,
      reason: `${running.join(", ")} ${running.length === 1 ? "has" : "have"} an agent working. Stop ${running.length === 1 ? "it" : "them"} before archiving ${card.key}.`,
      status: 409,
    };
  }

  await repo.archiveEpic(epicId);
  // Open boards refetch; no GitHub issue changes.
  await publish(projectId, { type: "card.deleted", cardId: epicId, kind: "epic", issueNumbers: [] });
  return { ok: true };
}

/** Brings an archived Epic back with the tickets its archive took. Idempotent. */
export async function restoreEpic(projectId: string, epicId: string): Promise<EpicActionResult> {
  const repo = repository();
  const card = await repo.cardById(epicId);
  if (!card || card.kind !== "epic") {
    return { ok: false, reason: "That Epic no longer exists.", status: 404 };
  }
  await repo.restoreEpic(epicId);
  await publish(projectId, { type: "card.deleted", cardId: epicId, kind: "epic", issueNumbers: [] });
  return { ok: true };
}
