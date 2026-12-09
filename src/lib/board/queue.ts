import "server-only";

import { repository } from "@/lib/db";
import type { BoardCard } from "@/lib/domain/entities";
import type { Reservation } from "@/lib/db/repository";
import { publish } from "@/lib/events/bus";
import { claimLabel, heldBy } from "@/lib/domain/queue";
import { byPosition } from "@/lib/ordering";
import { readiness } from "@/lib/domain/stack";
import { LeaseBusy, repoKey, withLease } from "./lease";
import { recheckReason } from "./recheck";
import { boardPorts } from "./ports";
import type { ProjectSummary } from "@/lib/db/repository";
import { scoreOf } from "@/lib/colony/game";
import { hasRoom, pointsOf } from "@/lib/domain/factory";
import { atWork, workshopFor, type Workshop } from "@/lib/factory/stage";
import { colonyAdmits, effectiveColony, isTopPriority, isUrgent, slotsInUse, slotsOf, type ColonySettings } from "@/lib/colony/reserve";

/**
 * Starts every queued ticket whose files no running ticket is writing any
 * more, in the order they sit in In Progress, so a person orders the queue
 * by ordering the column. Each one started counts against the ones after it.
 *
 * Path reservations belong to the repository, not to one board: two people
 * on one repository each have a board, and their agents write the same files.
 * So a pass looks at every board on the repository, and one pass runs at a
 * time per repository across every server instance (./lease.ts): two status
 * changes landing together would otherwise both see the same files free and
 * start two agents on them.
 */
export async function startQueued(projectId: string): Promise<void> {
  const project = await repository().projectById(projectId);
  if (!project) return;
  const pass = (repoFullName: string) =>
    startQueuedOn(repoFullName).catch((e: unknown) => {
      // Another instance is already starting this repository's queue; what it
      // misses, the next run that stops or the idle sweep picks up.
      if (e instanceof LeaseBusy) return;
      console.error("[formic] starting queued tickets failed:", e);
    });
  await pass(project.repoFullName);
  // Room freed here is room in the Coders building this board shares: the
  // other projects' tickets waiting on it are on other repositories' queues.
  const shared = await workshopFor(project);
  const others = await Promise.all((shared?.projectIds ?? []).map((id) => repository().projectById(id)));
  const repos = new Set(others.flatMap((p) => (p && p.repoFullName !== project.repoFullName ? [p.repoFullName] : [])));
  for (const repoFullName of repos) await pass(repoFullName);
}

/** Why a ticket waits on the Coders building its board shares. */
export function workshopReason(workshop: Pick<Workshop, "used" | "building">): string {
  return `Coders is full: ${workshop.used} of ${workshop.building.capacity} points in use across the projects that share it.`;
}

/** The lease every start on a repository's files is decided under. */
export function reservationLease(repoFullName: string): string {
  return `reserve:${repoKey(repoFullName)}`;
}

async function startQueuedOn(repoFullName: string): Promise<void> {
  const recalled: BoardCard[] = [];
  const waiting: Array<{ projectId: string; card: BoardCard }> = [];
  const pulled: Array<{ projectId: string; card: BoardCard; position: number }> = [];
  const started = await withLease(reservationLease(repoFullName), () => claimQueued(repoFullName, recalled, waiting, pulled));
  // Moved after the lease: a move decides its own start under it.
  const { applyTransition } = boardPorts().service;
  const moved = new Set<string>();
  for (const { projectId, card, position } of pulled) {
    if (moved.has(card.id)) continue;
    moved.add(card.id);
    await applyTransition(projectId, { cardId: card.id, kind: "ticket", from: "todo", to: "in_progress", position, actor: "system" }).catch(
      (e: unknown) => console.error(`[formic] could not start ${card.key}, which a queued ticket waits on:`, e),
    );
  }
  for (const { projectId, card } of waiting) {
    await publish(projectId, {
      type: "card.status",
      cardId: card.id,
      kind: "ticket",
      status: "queued",
      stalledIn: null,
      stage: card.stage,
      blockedReason: card.blockedReason,
    });
  }
  for (const card of recalled) {
    const projectId = await repository().projectOfCard(card.id);
    if (!projectId) continue;
    await publish(projectId, {
      type: "card.status",
      cardId: card.id,
      kind: "ticket",
      status: "ready",
      stalledIn: null,
      stage: card.stage,
      blockedReason: "Its scouts were called back for urgent work.",
    });
  }

  // Announced and launched after the lease is let go: an agent's events go
  // through the bus, and the bus starts queue passes of its own.
  const { runCoderAgent } = await import("@/lib/coder/pipeline");
  const { waitsForReviewFiles } = await import("@/lib/review/pipeline");
  const { launch } = await import("@/lib/agents/pipeline");
  for (const { projectId, card } of started) {
    await publish(projectId, {
      type: "card.status",
      cardId: card.id,
      kind: "ticket",
      status: "running",
      stalledIn: null,
      stage: card.stage,
      blockedReason: null,
    });
    const ticket = card.prNumber ? await repository().ticketDetail(card.id) : null;
    if (ticket && waitsForReviewFiles(ticket)) {
      const { reviewWithFiles } = await import("@/lib/review/pipeline");
      launch(() => reviewWithFiles(projectId, card.id), `review for ${card.key}, with the files it asked for`);
      continue;
    }
    launch(() => runCoderAgent(projectId, card.id), `coder agent for ${card.key}`);
  }
}

async function claimQueued(
  repoFullName: string,
  recalled: BoardCard[],
  /** Queued tickets still waiting whose reason changed, to announce. */
  waiting: Array<{ projectId: string; card: BoardCard }>,
  /** Prerequisites in To Do that a queued ticket waits on, to move into In Progress. */
  pulled: Array<{ projectId: string; card: BoardCard; position: number }>,
): Promise<Array<{ projectId: string; card: BoardCard }>> {
  const repo = repository();
  const projects = await repo.projectsForRepo(repoFullName);
  const boards = await Promise.all(
    projects.map(async (p) => ({ project: p, projectId: p.id, cards: await repo.boardCards(p.id) })),
  );
  if (!boards.some((b) => b.cards.some(isQueued))) return [];

  const claims: Reservation[] = await repo.reservations(repoFullName);
  const started: Array<{ projectId: string; card: BoardCard }> = [];
  // One count per Coders building, so boards that share it in this pass share its room.
  const workshops = new Map<string, Workshop>();
  for (const { project, projectId, cards } of boards) {
    const found = await workshopFor(project);
    const key = found && [...found.projectIds].sort().join();
    const workshop = found && key ? (workshops.get(key) ?? workshops.set(key, found).get(key)!) : null;
    // Each board's colony is its own: its person's slots, at its level.
    const colony = colonyOf(project, cards);
    const epics = epicsOf(cards);
    let inUse = slotsInUse(cards);
    // Says on the card what a ticket still waits on, when that has changed.
    const stillWaits = async (card: BoardCard, reason: string) => {
      if (card.blockedReason === reason) return;
      await repo.updateTicket(card.id, { blockedReason: reason });
      card.blockedReason = reason;
      waiting.push({ projectId, card });
    };
    // Critical and high bugs go first, and while one is queued or running on
    // this board nothing else starts. Only starts are held: a running agent is left alone.
    const topPriority = (c: BoardCard) => c.kind === "ticket" && isTopPriority(c, epics);
    const topOnBoard = cards.some((c) => topPriority(c) && (c.status === "queued" || c.status === "running"));
    const queue = cards
      .filter(isQueued)
      .sort((a, b) => Number(topPriority(b)) - Number(topPriority(a)) || byPosition(a, b));
    for (const card of queue) {
      if (topOnBoard && !topPriority(card)) {
        await stillWaits(card, TOP_PRIORITY_REASON);
        continue;
      }
      const recheck = await recheckReason(card.id);
      if (recheck) {
        await stillWaits(card, recheck);
        continue;
      }
      const prerequisite = card.waitsForMerge ? cards.find((c) => c.id === card.waitsForMerge) : undefined;
      if (prerequisite && prerequisite.status !== "merged") {
        await stillWaits(card, card.blockedReason ?? `Waiting for ${prerequisite.key} to merge. It starts on its own then.`);
        continue;
      }
      if (!readiness(card, cards).ready) {
        await stillWaits(card, prerequisiteReason(card, cards));
        // A prerequisite left in To Do would keep it waiting forever: it is
        // pulled into In Progress, just ahead of the ticket waiting on it.
        for (const id of card.dependsOn) {
          const dep = cards.find((c) => c.id === id);
          if (dep && idleInTodo(dep)) pulled.push({ projectId, card: dep, position: card.position - 0.5 });
        }
        continue;
      }
      // A review waiting on files holds its claim on those too.
      const asked = card.prNumber ? ((await repo.ticketDetail(card.id))?.scopeRequest ?? []) : [];
      const blocker = heldBy(asked.length ? { ...card, fileScope: [...card.fileScope, ...asked] } : card, claims);
      if (blocker) {
        await stillWaits(card, heldReason(blocker, projectId));
        continue;
      }
      let admits = colonyAdmits(card, inUse, colony, epics);
      if (!admits.ok) {
        // Urgent work calls auto-scouts back out of the reserve it needs.
        const freed = isUrgent(card, epics) ? await recallAutoScouts(projectId, cards, recalled) : 0;
        inUse -= freed;
        if (freed) admits = colonyAdmits(card, inUse, colony, epics);
        if (!admits.ok) {
          await stillWaits(card, admits.reason);
          continue;
        }
      }
      if (workshop && !hasRoom(workshop.building.capacity, workshop.used, pointsOf(card))) {
        await stillWaits(card, workshopReason(workshop));
        continue;
      }
      if (workshop) workshop.used += pointsOf(card);
      inUse += slotsOf(card);
      // A ticket sent back from review keeps its count of reviews: waiting
      // its turn is not a fresh start (a person's move already reset it).
      await repo.updateTicket(card.id, {
        status: "running",
        blockedReason: null,
        waitsForMerge: null,
        ...(card.prNumber ? {} : { attempts: 0 }),
      });
      card.status = "running";
      claims.push({ ticketId: card.id, key: card.key, projectId, ownerLogin: null, fileScope: card.fileScope });
      started.push({ projectId, card });
    }
  }
  return started;
}

/** What a queued ticket's card says while a critical or high bug is ahead of it. */
export const TOP_PRIORITY_REASON = "Waiting for critical and high bugs to be cleared first.";

/** What a queued ticket's card says while prerequisites it needs are not ready. */
export function prerequisiteReason(card: BoardCard, cards: readonly BoardCard[]): string {
  const keys = readiness(card, cards).ready
    ? []
    : card.dependsOn.map((id) => cards.find((c) => c.id === id)).filter((c) => c && c.status !== "merged").map((c) => c!.key);
  return keys.length > 0
    ? `Waiting for ${keys.join(", ")} to merge or open ${keys.length > 1 ? "their pull requests" : "its pull request"}. It starts on its own then.`
    : "Waiting for what it depends on. It starts on its own then.";
}

/** What a queued ticket's card says while another ticket holds its files. */
export function heldReason(blocker: Reservation, projectId: string): string {
  return `Waiting for ${claimLabel(blocker, projectId)}, which is writing the same files. It starts on its own then.`;
}

/** A ticket sitting in To Do that an agent can start: not stopped, not the person's. */
function idleInTodo(card: BoardCard): boolean {
  return card.kind === "ticket" && card.status === "ready" && !card.stalledIn && !card.needsHuman && !card.archived;
}

function isQueued(card: BoardCard): boolean {
  return card.kind === "ticket" && card.status === "queued";
}

/**
 * Sends a ticket the reserve scouted on its own back to where it came from,
 * its scouts recalled. Returns the slots freed, 0 when none was out. Runs
 * inside the reservation lease, so it publishes nothing itself.
 */
async function recallAutoScouts(projectId: string, cards: readonly BoardCard[], recalled: BoardCard[]): Promise<number> {
  const repo = repository();
  for (const card of cards) {
    if (card.kind !== "ticket" || card.status !== "running" || !card.scouts || card.scoutPick) continue;
    const ticket = await repo.ticketDetail(card.id);
    if (ticket?.scoutWhy !== AUTO_SCOUTED) continue;
    const { recallScouts } = await import("@/lib/coder/scouts");
    await recallScouts(projectId, card.id);
    await repo.updateTicket(card.id, { status: "ready", stalledIn: null, blockedReason: "Its scouts were called back for urgent work." });
    card.status = "ready";
    recalled.push(card);
    return slotsOf(card);
  }
  return 0;
}

/** What scoutWhy holds on a ticket the reserve is scouting on its own, until a pick. */
export const AUTO_SCOUTED = "auto";

/** A board's colony settings, held to what its level allows. */
export function colonyOf(project: ProjectSummary, cards: readonly BoardCard[]): ColonySettings {
  return effectiveColony(project, scoreOf([...cards]).level);
}

function epicsOf(cards: readonly BoardCard[]): Map<string, BoardCard> {
  return new Map(cards.filter((c) => c.kind === "epic").map((c) => [c.id, c]));
}

/** Why a ticket the colony holds back waits: null when it has room for it. */
export async function colonyHold(projectId: string, card: BoardCard): Promise<string | null> {
  const repo = repository();
  const project = await repo.projectById(projectId);
  if (!project) return null;
  const cards = await repo.boardCards(projectId);
  const answer = colonyAdmits(card, slotsInUse(cards.filter((c) => c.id !== card.id)), colonyOf(project, cards), epicsOf(cards));
  if (!answer.ok) return answer.reason;
  const workshop = await workshopFor(project);
  if (!workshop) return null;
  // Its own points are not in its way when it is already at work.
  const own = cards.some((c) => c.id === card.id && atWork(c)) ? pointsOf(card) : 0;
  const used = workshop.used - own;
  return hasRoom(workshop.building.capacity, used, pointsOf(card)) ? null : workshopReason({ ...workshop, used });
}

/**
 * Decides, under the repository's reservation lease, whether a ticket a
 * person just moved into In Progress may start now or waits its turn, and
 * writes that decision before anyone else can decide against it.
 *
 * `write` is handed the answer and must persist it; it runs inside the
 * lease, so it must not publish (see ./lease.ts).
 */
export async function claimOrQueue(
  projectId: string,
  card: BoardCard,
  write: (status: "running" | "queued") => Promise<void>,
  /** Auto-scouting runs in the reserve itself: only its files are checked. */
  options: { reserve?: boolean } = {},
): Promise<{ status: "running" | "queued"; blocker: Reservation | null; reason: string | null }> {
  const repo = repository();
  const project = await repo.projectById(projectId);
  if (!project) {
    await write("running");
    return { status: "running", blocker: null, reason: null };
  }
  return withLease(reservationLease(project.repoFullName), async () => {
    const blocker = heldBy(card, await repo.reservations(project.repoFullName));
    const reason = (await recheckReason(card.id)) ?? (blocker
      ? heldReason(blocker, projectId)
      : options.reserve
        ? null
        : await colonyHold(projectId, card));
    const status = reason ? "queued" : "running";
    await write(status);
    // Written after: every `write` clears the reason with the status.
    if (reason) await repo.updateTicket(card.id, { blockedReason: reason });
    return { status, blocker, reason };
  });
}

/** The running ticket, on any board on the repository, holding this card's files. */
export async function blockerOf(projectId: string, card: BoardCard): Promise<Reservation | null> {
  const repo = repository();
  const project = await repo.projectById(projectId);
  if (!project) return null;
  return heldBy(card, await repo.reservations(project.repoFullName));
}

/**
 * Adds files to a running ticket's claim when nothing else on the repository
 * holds them. `write` persists the wider scope, inside the lease. False when
 * another ticket holds some of them.
 */
export async function widenClaim(
  projectId: string,
  card: { id: string; fileScope: readonly string[] },
  write: () => Promise<void>,
  /** Tickets sharing the claim, whose files do not stand in its way. */
  together: readonly string[] = [],
): Promise<boolean> {
  const repo = repository();
  const project = await repo.projectById(projectId);
  if (!project) return false;
  return withLease(reservationLease(project.repoFullName), async () => {
    if (heldBy(card, await repo.reservations(project.repoFullName), together)) return false;
    await write();
    return true;
  });
}
