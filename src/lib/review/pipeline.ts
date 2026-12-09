import "server-only";

import { withCardActor } from "@/lib/auth/actor";
import { attemptsFor, inProcessBudget } from "@/lib/budget/in-process";
import { applyShowcase, launch, startRun } from "@/lib/agents/pipeline";
import type { FailingCheck, ReviewVerdict } from "@/lib/agents/ports";
import type { BoardCard } from "@/lib/domain/entities";
import { type Checkout, commitAndPush, openCheckout, rebaseOntoTarget } from "@/lib/coder/checkout";
import { runCoderAgent, stallTicket, taskFor, ticketOrigin } from "@/lib/coder/pipeline";
import { repository } from "@/lib/db";
import { projectFor } from "@/lib/board/project";
import { credentialsForProject } from "@/lib/auth/credentials";
import { env } from "@/lib/secrets/env";
import type { TicketDetail } from "@/lib/db/repository";
import { prdSchema } from "@/lib/domain/entities";
import { REVIEW_CEILING, waitedOn } from "@/lib/domain/notice";
import { violationsInDiff } from "@/lib/domain/scope";
import { publish } from "@/lib/events/bus";
import { proposeFollowUps } from "@/lib/assistant/follow-up-messages";
import { recordFollowUps } from "@/lib/board/follow-ups";
import { recordRubricFixes } from "@/lib/board/rubric-fixes";
import { positionForIndex } from "@/lib/ordering";
import {
  AGENT_COMMIT_AUTHOR,
  type CheckSummary,
  type MergeOutcome,
  type PullRequestDetail,
  STAGING_PREFIX,
  type VcsClient,
  mergeNeedsPromotion,
  mergeTarget,
  vcs,
} from "@/lib/vcs";
import { type Workspace, commandFailure, guidedWorkspace, scopedWorkspace } from "@/lib/sandbox/workspace";
import { inTicketLane } from "./lane";
import {
  type MergeBatch,
  claimMergeSlot,
  closeBatchRecord,
  inRepoMergeLane,
  mergeAlone,
  mustMergeAlone,
  openBatch,
  recordBatch,
  releaseMergeSlot,
} from "./merge-lane";
import { claimOrQueue } from "@/lib/board/queue";
import { widenScope } from "@/lib/coder/scope-request";
import { normalizeScope } from "@/lib/domain/scope";
import { handOffToReviewer, releaseWaiting, restack, restackOnto, ticketBelow } from "@/lib/coder/stack";
import { sweepInterval } from "@/lib/usage/governor";
import { addNote, noteTexts } from "@/lib/coder/notes";
import { agentFor, cliAgentFor, runTargetFor, withColumnPreset } from "@/lib/agents/presets";
import { stationFor } from "@/lib/factory/stage";
import { recordLintFailures } from "@/lib/coder/recurring-lint";
import { cliPrompt, showcaseSummaries, startCliAnswer, startJobRun } from "@/lib/runner/runner";

/**
 * PROT-07. Every pull request is reviewed before it merges.
 *
 * Once CI has finished on a head, the Reviewer Agent reads the diff against
 * the ticket's acceptance criteria and approves it, fixes it, or sends the
 * ticket back to the Coder Agent with a reason. Red CI is one more thing it
 * deals with: it is never approved. Only green CI on the exact commit the
 * reviewer approved or pushed merges.
 *
 * Every path out of here is terminal or waiting on a named event. A card that
 * is neither merged, nor being reviewed, nor waiting for a check, is parked
 * with a reason on it — "still going" is not a state this system is allowed
 * to sit in indefinitely.
 */

export const STAGE_PR = 6;
const STAGE_MERGE = 7;

/**
 * After this many reviews the card stops and waits for a human. One more
 * than the attempt budget: the review that reads the diff alongside CI
 * should not cost a fix attempt when CI then comes back red.
 */

/** A green-enough result. Skipped and neutral checks block nothing. */
const GREEN = ["success", "neutral", "skipped"];

/**
 * A cancelled or stale check is not a failing test — nothing ran. Spending a
 * review on one is how a queue full of superseded jobs turns into a bill,
 * so they count as unresolved and the card waits for a real result.
 */
const NOT_A_RESULT = ["cancelled", "stale"];

function failing(checks: CheckSummary[]): CheckSummary[] {
  return checks.filter(
    (c) =>
      c.status === "completed" &&
      c.conclusion !== null &&
      !GREEN.includes(c.conclusion) &&
      !NOT_A_RESULT.includes(c.conclusion),
  );
}

function pending(checks: CheckSummary[]): CheckSummary[] {
  return checks.filter(
    (c) =>
      c.status !== "completed" ||
      (c.conclusion !== null && NOT_A_RESULT.includes(c.conclusion)),
  );
}

/**
 * Whether CI on this head has yet to report. No checks at all is CI that has
 * not started, unless the repository runs none: a brand-new one has no
 * workflow yet, and waiting on it would leave the card in review for good.
 */
async function ciPending(client: Client, checks: CheckSummary[], baseBranch: string): Promise<boolean> {
  if (pending(checks).length > 0) return true;
  return checks.length === 0 && (await client.hasCi(baseBranch));
}

/**
 * The entry point every CI signal funnels into. Idempotency is the caller's
 * (see ./deliveries.ts): by the time this runs, the event is known to be new.
 *
 * `startReview: false` is the sweep's ask rather than a report's: finish what
 * is already decided — an approval to carry across a base GitHub brought in,
 * a green head to merge — and begin nothing. A review begun from a sweep
 * would spend an attempt of the ticket's review ceiling every half-minute.
 */
export async function reviewPullRequest(
  projectId: string,
  prNumber: number,
  headSha: string,
  options: ReactOptions = {},
): Promise<void> {
  const repo = repository();
  const ticket = await repo.ticketByPrNumber(projectId, prNumber);

  // A pull request Formic did not open. Not an error: the webhook is
  // repository-wide and humans open pull requests too. A merge batch's is
  // Formic's, though, and its CI is news for the pull requests in it.
  if (!ticket) return await reactToBatch(projectId, prNumber);
  if (ticket.status === "merged") return;

  await inTicketLane(ticket.id, () =>
    withCardActor(ticket.id, () => react(projectId, ticket.id, prNumber, headSha, options)),
  );
}

/**
 * `startReview` is a report's ask. `startUnreviewed` is the sweep's: start a
 * review only of a head that was never handed to one, for the card whose
 * report went missing (it finished while the Coder Agent still had the card,
 * say). Asked again every half-minute, it still starts at most one review per
 * head, since a review records its head before it begins.
 */
type ReactOptions = { startReview?: boolean; startUnreviewed?: boolean };

/**
 * Whether no review has begun on, approved or pushed this head, and nothing
 * parks the card for a person. Read under the ticket's lane, so a review a
 * report started a moment ago counts.
 */
export function neverReviewed(ticket: TicketDetail, headSha: string): boolean {
  return (
    !ticket.runnerJob &&
    ticket.blockedReason === null &&
    ticket.reviewedHead !== headSha &&
    ticket.reviewedSha !== headSha
  );
}

/**
 * Whether this card is already parked on a review of this commit, and so is
 * waiting for the person its reason names rather than for another report.
 *
 * A commit finishing four checks arrives as four deliveries, and reports keep
 * coming after a review has fallen over — a provider out of quota, a sandbox
 * that would not open, a base that would not come in. Each of them would
 * start its own review of the same head: four runs of the In Review agent,
 * four of the ticket's reviews spent on one CI run, and a card parked at its
 * ceiling saying it had been reviewed four times when nothing was read. The
 * reason from the review that fell over is what the person acts on, and a new
 * head or a person moving the card is what asks for another go.
 */
function parkedOnReview(ticket: TicketDetail, headSha: string): boolean {
  return ticket.reviewedHead === headSha && ticket.blockedReason !== null;
}

/**
 * One reaction per ticket at a time, and only to the commit that is currently
 * at the head. Webhooks arrive at least once and out of order, so an event
 * about a commit the reviewer has already replaced is not history worth
 * repeating.
 */
async function react(
  projectId: string,
  ticketId: string,
  prNumber: number,
  headSha: string,
  options: ReactOptions = {},
): Promise<void> {
  // Only a report announces a status change. The sweep runs over every card
  // in In Review every half-minute, and a tick that found nothing new should
  // invent no board event, nor a second review of a head already handed to one.
  const announce = options.startReview ?? true;
  const repo = repository();
  const ticket = await repo.ticketDetail(ticketId);
  if (!ticket || ticket.status === "merged") return;
  // Sent back: the Coder Agent has it, and its push is what gets reviewed.
  if (ticket.status === "running") return;
  const startReview = announce || (options.startUnreviewed === true && neverReviewed(ticket, headSha));

  const project = await projectFor(projectId);
  const creds = await credentialsForProject(project);
  const client = vcs(project.repoFullName, creds.repoToken);

  const pull = await client.pullRequest(prNumber);
  // Anything but an approved head on its way to merging gives up the merge
  // slot, if it has it, so the next one in line can go.
  if (pull.merged) return await leaveMergeSlot(projectId, ticket.id);
  if (!ticket.runnerJob && pull.state === "open" && pull.mergeable === false) {
    await leaveMergeSlot(projectId, ticket.id);
    if (parkedOnReview(ticket, pull.headSha)) return;
    await resolveConflicts(projectId, ticket, pull);
    return;
  }
  const stuck = ticket.runnerJob ? null : whyStuck(ticket.key, pull);
  if (stuck) {
    await leaveMergeSlot(projectId, ticket.id);
    await stallTicket(projectId, ticket, stuck, { blocked: true, stalledIn: "in_review" });
    return;
  }
  if (pull.state === "closed") return await leaveMergeSlot(projectId, ticket.id);
  if (pull.headSha !== headSha) return;

  // Bringing the base in moves the head without changing the work, so the
  // approval of the head it was made on still stands. CI on the new head
  // decides the merge, rather than a second review of the same change.
  let reviewedSha = ticket.reviewedSha;
  if (
    reviewedSha &&
    reviewedSha !== headSha &&
    (await client.bringsInBase(reviewedSha, headSha, pull.baseBranch))
  ) {
    reviewedSha = headSha;
    await repo.updateTicket(ticket.id, { reviewedSha });
  }

  const checks = await client.checksFor(headSha);
  const red = failing(checks);

  if (await ciPending(client, checks, pull.baseBranch)) {
    if (announce) {
      await publish(projectId, {
        type: "ci.status",
        ticketId: ticket.id,
        prNumber,
        state: "pending",
        checkName: pending(checks)[0]?.name ?? null,
      });
    }
    // CI on the head it brought the base into is what the slot waits for.
    if (reviewedSha !== headSha || red.length > 0) await leaveMergeSlot(projectId, ticket.id);
    // The review reads the diff while CI runs, rather than after it, and
    // the merge waits for both. Once it has approved this head, or once a
    // check has already failed, the rest of CI is worth waiting for.
    if (ticket.runnerJob || reviewedSha === headSha || red.length > 0) return;
    if (!startReview || parkedOnReview(ticket, headSha)) return;
    await reviewTicket(projectId, ticket, pull, [], { ciRunning: true });
    return;
  }

  if (announce) {
    await publish(projectId, {
      type: "ci.status",
      ticketId: ticket.id,
      prNumber,
      state: checks.length === 0 ? "none" : red.length === 0 ? "passing" : "failing",
      checkName: red[0]?.name ?? null,
    });
  }

  // A reviewer is already on this pull request in GitHub Actions. More
  // reports about the same head are not a reason to start another.
  if (ticket.runnerJob) return await leaveMergeSlot(projectId, ticket.id);

  // Approved, on a board whose factory has a QA building: QA tests this head
  // before anything merges, and red CI on it is QA's to send back.
  const qa = reviewedSha === headSha ? await qaOwed(projectId, ticket, pull, client) : null;
  if (qa) {
    await leaveMergeSlot(projectId, ticket.id);
    if (!startReview || parkedOnReview(ticket, headSha)) return;
    await repo.updateTicket(ticket.id, { qaHead: headSha });
    await withColumnPreset(
      "in_review",
      qa.presetId,
      () => reviewTicket(projectId, { ...ticket, qaHead: headSha }, pull, red),
      { brief: qa.brief, qa: true },
    );
    return;
  }

  if (red.length === 0 && reviewedSha === headSha) {
    // Stacked on a pull request that has not merged: this one merges after
    // it, once it has been pointed at the merge target (restackOnto).
    if (ticket.stackedOn && pull.baseBranch === ticket.stackedOn) return;
    if (!project.autoMerge) {
      await awaitPersonMerge(projectId, ticket);
      return;
    }
    // Another pull request is bringing the base in and waiting on CI. This
    // one waits as it is, green on its own head: bringing the base in now
    // would only be undone by that one landing. Its turn comes when that one
    // lets go (leaveMergeSlot), or from the sweep.
    if (!(await claimMergeSlot(projectId, ticket.id))) return;
    const step = await inRepoMergeLane(
      projectId,
      () => mergeInBatch(projectId, client, ticket, pull, mergeTarget(project.baseBranch)),
      (): BatchStep => "waiting",
    );
    if (step === "waiting") return;
    if (step === "landed") return await leaveMergeSlot(projectId, ticket.id);
    const result = await inRepoMergeLane(projectId, () => mergeTicket(projectId, ticket, prNumber), laneBusy);
    if (result.merged || !result.waiting) await leaveMergeSlot(projectId, ticket.id);
    return;
  }

  await leaveMergeSlot(projectId, ticket.id);

  // An approved head still merges above, on its own reports; what a card
  // parked on a review of this head is not asked for again is another review.
  if (!startReview || parkedOnReview(ticket, headSha)) return;
  await reviewTicket(projectId, ticket, pull, red);
}

/**
 * The factory's QA building for this board, when it has yet to pass this
 * head. Bringing the base in moves the head without changing the work, so a
 * pass of the head it was made on still stands, as an approval does.
 */
async function qaOwed(
  projectId: string,
  ticket: TicketDetail,
  pull: PullRequestDetail,
  client: Client,
): Promise<{ presetId: string; brief: string | null } | null> {
  const qa = await stationFor(projectId, "qa");
  if (!qa || ticket.qaSha === pull.headSha) return null;
  if (ticket.qaSha && (await client.bringsInBase(ticket.qaSha, pull.headSha, pull.baseBranch))) {
    await repository().updateTicket(ticket.id, { qaSha: pull.headSha });
    return null;
  }
  return qa;
}

/**
 * Auto-merge is off: the approved pull request waits in Merging for a person
 * to merge it. The ticket is not merged until the merge is seen to happen.
 */
async function awaitPersonMerge(projectId: string, ticket: TicketDetail): Promise<void> {
  if (ticket.status === "review" && ticket.stage === STAGE_MERGE) return;
  await repository().updateTicket(ticket.id, { stage: STAGE_MERGE, blockedReason: null });
  await publish(projectId, {
    type: "card.status",
    cardId: ticket.id,
    kind: "ticket",
    status: ticket.status,
    stalledIn: ticket.stalledIn ?? null,
    stage: STAGE_MERGE,
    blockedReason: null,
  });
}

/**
 * Why a pull request can never move on by itself, or null when it can. A
 * conflicted one gets no CI, because GitHub cannot build its merge; a closed
 * one gets nothing at all. Either would leave the card waiting forever for a
 * webhook that is not coming.
 */
function whyStuck(key: string, pull: PullRequestDetail): string | null {
  if (pull.state === "closed") {
    return `${key}'s pull request #${pull.number} was closed without merging. Move ${key} to To Do, then In Progress, to start it over on the current code.`;
  }
  if (pull.mergeable === false) return conflictReason(key, pull, "");
  return null;
}

/** What a person can do about a conflict Formic could not resolve itself. */
function conflictAdvice(key: string): string {
  return `Resolve the conflict on GitHub and it carries on once CI passes, or close the pull request and move ${key} to To Do, then In Progress, to redo it on the current code.`;
}

function conflictReason(key: string, pull: PullRequestDetail, why: string): string {
  return `${key}'s pull request #${pull.number} conflicts with ${pull.baseBranch}, so CI cannot run on it.${why ? ` ${why}` : ""} ${conflictAdvice(key)}`;
}

/**
 * The conflict is real, but Formic could not get at it: the base would not
 * come into a sandbox and GitHub would not bring it in either. Nothing has
 * looked at the conflict, so the person is not being asked to settle one —
 * they are being asked to unstick the two things that failed — and the reason
 * says what each of them said.
 */
function unreachableConflictReason(
  key: string,
  pull: PullRequestDetail,
  sandbox: string,
  github: string,
): string {
  return (
    `${key}'s pull request #${pull.number} conflicts with ${pull.baseBranch}, and the Reviewer Agent could not bring the base in to resolve it. ` +
    `In the sandbox: ${sandbox} GitHub: ${github} ` +
    `Say "resume" in ${key}'s chat and the Reviewer Agent tries again, or resolve the conflict on GitHub by hand; either way it carries on once CI passes.`
  );
}

/**
 * Why a card stops at the review ceiling, and what the person is being asked.
 *
 * A park that says only that a check fails hides the one thing the reviewer
 * already worked out — whether the change itself is good — and leaves the
 * person to guess which of the two the ticket is waiting on. When the failing
 * commit is the one the reviewer approved, the check is the question, and the
 * reason says so.
 */
function ceilingReason(
  ticket: TicketDetail,
  pull: PullRequestDetail,
  red: CheckSummary[],
  maxReviews: number,
  logs: FailingCheck[],
  /** Whether the board already ran the red checks a second time, on a branch up to date with its base. */
  retried = false,
): string {
  if (red.length === 0) {
    return `${REVIEW_CEILING}: ${ticket.key} was reviewed ${maxReviews} times without being approved`;
  }
  const names = red.map((c) => c.name).join(", ");
  const approved = ticket.reviewedSha === pull.headSha;
  const failed = logs.flatMap((log) => {
    const notes = log.annotations.slice(0, 3).map((a) => `${a.path}${a.line ? `:${a.line}` : ""} ${a.message}`);
    return [`${log.name}: ${log.summary}`, ...notes];
  });
  const again = retried ? `, again after the board ran it a second time on a branch up to date with ${pull.baseBranch}` : "";
  const rerun = retried
    ? `A green run of ${names} still merges it by itself. Or say`
    : `Re-run ${names} on GitHub and the card carries on by itself if it passes, or say`;
  const options = approved
    ? [
        `${names} fails on the commit the Reviewer Agent approved on pull request #${pull.number}${again}, so the change is vouched for and the check is the question.`,
        `${rerun} "resume" in ${ticket.key}'s chat to give the reviews another go at it, or close the pull request and move ${ticket.key} to To Do, then In Progress, to redo it on the current code.`,
      ]
    : [
        `You can re-run ${names} on GitHub, say "resume" in ${ticket.key}'s chat to give the reviews another go, or close the pull request and move ${ticket.key} to To Do, then In Progress, to redo it.`,
      ];
  const subtitle = approved
    ? `${REVIEW_CEILING}: ${names} fails on the approved commit of pull request #${pull.number}`
    : `${REVIEW_CEILING}: ${names} still failing after ${maxReviews} reviews of pull request #${pull.number}`;
  // The log is capped, not the options after it: about 1,500 characters in all.
  const log = failed.join("\n");
  const quoted = log.length > 900 ? `${log.slice(0, 899)}…` : log;
  return [subtitle, ...(quoted ? ["What failed:", quoted, ""] : []), ...options].join("\n");
}

/** When each board's open pull requests were last looked at, to go easy on the API. */
const lastSwept = new Map<string, number>();
const SWEEP_EVERY_MS = 30_000;

/**
 * Looks at every pull request the board is waiting on in In Review. Nothing
 * else notices one that conflicted or was closed, since neither sends the CI
 * webhook the reviewer waits for; this parks it with a reason instead.
 */
export async function sweepOpenPullRequests(projectId: string): Promise<void> {
  const now = Date.now();
  if (now - (lastSwept.get(projectId) ?? 0) < sweepInterval(SWEEP_EVERY_MS)) return;
  lastSwept.set(projectId, now);

  const repo = repository();
  const cards = await repo.boardCards(projectId);

  // An Epic whose tickets all merged before Epics completed themselves.
  for (const epic of cards) {
    if (epic.kind !== "epic" || epic.status === "merged") continue;
    if (epic.childCount > 0 && epic.doneCount === epic.childCount) {
      await completeEpic(projectId, epic.id);
    }
  }

  const waiting = cards.filter(
    (c) => c.kind === "ticket" && c.status === "review" && c.prNumber,
  );
  if (waiting.length === 0) return;

  const project = await projectFor(projectId);
  const creds = await credentialsForProject(project);
  const client = vcs(project.repoFullName, creds.repoToken);
  // With no webhook secret, GitHub has no address to report to, so no report
  // will ever start a review: the sweep has to. Configured, the report starts
  // them and the sweep only finishes, to avoid a poll racing a push.
  const webhookConfigured = Boolean(env().GITHUB_WEBHOOK_SECRET);

  for (const card of waiting) {
    const ticket = await repo.ticketDetail(card.id);
    // A reviewer at work in GitHub Actions reports back on its own.
    if (!ticket?.prNumber || ticket.status !== "review" || ticket.runnerJob) continue;
    const pull = await client.pullRequest(ticket.prNumber).catch(() => null);
    if (!pull) continue;
    if (pull.merged) {
      await markMergedExternally(projectId, pull.number);
      continue;
    }
    if (ticket.stackedOn && pull.state === "open") {
      const below = await ticketBelow(ticket);
      // The one under it merged where this board did not see it (a person on
      // GitHub, while no instance was listening): it moves on now.
      if (below?.status === "merged") {
        await restack(projectId, ticket, client, mergeTarget(project.baseBranch), below, handToReviewer(projectId));
        continue;
      }
      // The one under it started over on a new branch, or is gone: what this
      // pull request was built on will never merge, so it is pointed at the
      // merge target and the Reviewer Agent takes what conflicts there.
      if (!below) {
        await handOffToReviewer(ticket, client, mergeTarget(project.baseBranch), handToReviewer(projectId), { unstack: true });
        continue;
      }
    }
    if (pull.state === "open" && pull.mergeable === false) {
      // Detached: resolving is an agent's run, and the sweep has other
      // cards to look at meanwhile.
      const prNumber = pull.number;
      launch(
        () => inTicketLane(ticket.id, () => resolveIfStillConflicted(projectId, ticket.id, prNumber)),
        `conflict resolution for ${ticket.key}`,
      );
      continue;
    }
    const stuck = whyStuck(ticket.key, pull);
    if (stuck) {
      await stallTicket(projectId, ticket, stuck, { blocked: true, stalledIn: "in_review" });
      continue;
    }

    // A card nothing else is driving is why the sweep looks at all. GitHub
    // brings the base in by moving the head, and the report about that head is
    // what carries an approval across it — but a `synchronize` is not an event
    // this board acts on, and a head whose checks deliver nothing sends
    // nothing either. Without this, a change the reviewer vouched for, with
    // green CI, waits on a report that is never coming. Finishing that is the
    // sweep's job. Starting a review is the report's — except when there is no
    // webhook to deliver one, in which case the sweep starts it too, and
    // except for a head no review was ever handed: its report was dropped
    // (it finished while the Coder Agent still had the card), and none other
    // is coming, so the card would wait in review for good.
    launch(
      () =>
        reviewPullRequest(projectId, pull.number, pull.headSha, {
          startReview: !webhookConfigured,
          startUnreviewed: true,
        }),
      `the sweep of ${ticket.key}'s pull request`,
    );
  }
}

/** Test seam. */
export function resetPullRequestSweep(): void {
  lastSwept.clear();
}

/**
 * A human merged it. The card follows reality rather than waiting for a merge
 * the platform is no longer going to perform.
 */
export async function markMergedExternally(
  projectId: string,
  prNumber: number,
): Promise<void> {
  const repo = repository();
  const ticket = await repo.ticketByPrNumber(projectId, prNumber);
  if (!ticket) {
    // A pull request no ticket owns (the PM's own fix): cards that waited on it can take main now.
    await updateWaiters(projectId, prNumber);
    return;
  }
  if (ticket.status === "merged") return;

  await repo.updateTicket(ticket.id, {
    status: "merged",
    stalledIn: null,
    stage: STAGE_MERGE,
    blockedReason: null,
  });
  await publish(projectId, {
    type: "card.status",
    cardId: ticket.id,
    kind: "ticket",
    status: "merged",
    stalledIn: null,
    stage: STAGE_MERGE,
    blockedReason: null,
  });
  await proposeFollowUps(projectId, ticket.id).catch(() => undefined);

  // Merged by a person: whatever was stacked on it moves onto the target
  // just as it would after a merge from the queue.
  const project = await projectFor(projectId);
  const creds = await credentialsForProject(project);
  await restackOnto(projectId, ticket, vcs(project.repoFullName, creds.repoToken), mergeTarget(project.baseBranch), handToReviewer(projectId)).catch(
    (e: unknown) => console.error(`[formic] restacking on ${ticket.key} failed:`, e),
  );
  await releaseDependents(projectId, ticket);
  await completeEpic(projectId, ticket.epicId);
}

/**
 * The coding agent found the ticket's work already in the repository and
 * changed nothing. There is nothing to review or merge, so the ticket goes
 * straight to Done with the agent's evidence as its summary, and whatever
 * was waiting on it is released exactly as a merge would release it.
 *
 * A re-run with its pull request open starts from that pull request's
 * branch, so the work it finds in place is the pull request's own, not the
 * base's. That ticket is done only when the pull request merges: it goes
 * back to In Review, where a conflict or red CI is dealt with as usual.
 */
export async function closeAlreadyDone(
  projectId: string,
  ticket: TicketDetail,
  evidence: { summary: string; detail: string },
): Promise<void> {
  // A scout that finds nothing to do brings back no change; if they all do,
  // the ticket says so with their reasons.
  if (ticket.scoutOf) {
    const { scoutReturned } = await import("@/lib/coder/scouts");
    await scoutReturned(projectId, ticket, { ok: false, reason: `Found it already done: ${evidence.summary}` });
    return;
  }
  if (ticket.prNumber) {
    const project = await projectFor(projectId);
    const creds = await credentialsForProject(project);
    const client = vcs(project.repoFullName, creds.repoToken);
    const pull = await client.pullRequest(ticket.prNumber);
    if (pull.merged) {
      await markMergedExternally(projectId, pull.number);
      return;
    }
    if (pull.state !== "open") {
      await stallTicket(
        projectId,
        ticket,
        `${ticket.key}'s work is on its own branch, but pull request #${pull.number} was closed without merging. Reopen it, or move ${ticket.key} to To Do, then In Progress, to redo it on the current code.`,
        { blocked: true, stalledIn: "in_progress" },
      );
      return;
    }
    // Nothing in the code needed changing, so a red check on this unchanged
    // head is not the code's: it failed on its own (a network stall in an
    // install, a lost runner, a slow test). Left as it is, the review sends
    // the ticket back for the same red check, the coder finds nothing to do
    // again, and the two go round for as long as the attempts last.
    // Still red after that: the review fixes it in the pull request, whoever
    // caused it, rather than the card stopping to say "the failure needs a fix".
    const retry = await retryBeforeStopping(projectId, ticket, client, pull);
    if (retry === "updating") return;
    await repository().updateTicket(ticket.id, {
      status: "review",
      stalledIn: null,
      stage: STAGE_PR,
      blockedReason: null,
      runnerJob: null,
      runnerAgent: null,
    });
    await publish(projectId, {
      type: "card.status",
      cardId: ticket.id,
      kind: "ticket",
      status: "review",
      stalledIn: null,
      stage: STAGE_PR,
      blockedReason: null,
    });
    launch(() => reviewPullRequest(projectId, pull.number, pull.headSha), `review for ${ticket.key}`);
    return;
  }

  await closeWithoutMerge(projectId, ticket, {
    summary: `Already done: ${evidence.summary}`,
    comment: evidence.detail.trim()
      ? `**Already done.** The Coder Agent found this in place and changed nothing.\n\n${evidence.detail.trim()}`
      : null,
  });
}

/**
 * Runs the failed jobs of each red Actions check again, once: a run already
 * on a later attempt failed twice, and that is the code's. Returns how many
 * runs it started again. Checks from outside Actions have no run to repeat.
 */
export async function rerunRedActions(
  client: VcsClient,
  branch: string,
  checks: CheckSummary[],
  /** A re-run a person asked for goes through on any attempt; the board's own stop at one. */
  options: { asked?: boolean } = {},
): Promise<number> {
  const runIds = redRunIds(checks);
  let started = 0;
  if (runIds.length > 0) {
    const runs = await client.branchRuns(branch);
    for (const id of runIds) {
      const run = runs.find((r) => /\/runs\/(\d+)/.exec(r.url)?.[1] === id);
      if (run && run.attempt > 1 && !options.asked) continue;
      await client.rerunFailedJobs(Number(id));
      started++;
    }
  }
  return started;
}

/** The Actions run ids behind the red checks, each once. */
function redRunIds(checks: CheckSummary[]): string[] {
  const ids = failing(checks).map((c) => /\/actions\/runs\/(\d+)/.exec(c.detailsUrl ?? "")?.[1]);
  return [...new Set(ids.filter((id): id is string => !!id))];
}

function failingNames(checks: CheckSummary[]): string {
  return failing(checks).map((c) => c.name).join(", ") || "CI";
}

/**
 * What the board does about red CI on a head nobody is changing, before it
 * stops for a person: bring the base in if the branch is behind it (main may
 * hold the fix, and it runs CI afresh), else run the failed jobs again once.
 *
 * A red check is not proof the code is wrong: a slow test, a lost runner or a
 * network stall fails on its own, and a person asked to "re-run it on GitHub"
 * was being asked to do what the board can. "spent" means both are used up:
 * red again after a re-run, on a branch up to date with its base. Only then
 * is there something for a person, or a fix, to decide. "none" means there
 * was no red Actions run to repeat.
 */
export async function retryBeforeStopping(
  projectId: string,
  ticket: TicketDetail,
  client: VcsClient,
  pull: PullRequestDetail,
): Promise<"updating" | "rerun" | "spent" | "none"> {
  if (await bringMainInIfBehind(projectId, ticket, client, pull).catch(() => false)) return "updating";
  const checks = await client.checksFor(pull.headSha).catch(() => [] as CheckSummary[]);
  if (redRunIds(checks).length === 0) return "none";
  const started = await rerunRedActions(client, pull.headBranch, checks).catch(() => 0);
  if (started === 0) return "spent";
  await publish(projectId, {
    type: "run.thought",
    runId: "",
    ticketId: ticket.id,
    kind: "text",
    text: `${failingNames(checks)} failed on a commit nobody is changing, so the board is running it again once.`,
  });
  return "rerun";
}

/**
 * A person says the ticket is done, and nothing is left to merge: work a
 * person did themselves, or work that turned out not to be needed. It goes
 * to Done like a merge, with what they said as its summary.
 */
export async function closeByPerson(projectId: string, ticket: TicketDetail, summary: string): Promise<void> {
  await closeWithoutMerge(projectId, ticket, {
    summary: `Closed by you: ${summary}`,
    comment: `**Closed from Formic.** ${summary}`,
  });
}

async function closeWithoutMerge(
  projectId: string,
  ticket: TicketDetail,
  input: { summary: string; comment: string | null },
): Promise<void> {
  const repo = repository();
  await repo.updateTicket(ticket.id, {
    status: "merged",
    stalledIn: null,
    stage: STAGE_MERGE,
    blockedReason: null,
    runnerJob: null,
    runnerAgent: null,
    needsHuman: null,
    summary: input.summary.slice(0, 200),
  });
  await publish(projectId, {
    type: "card.status",
    cardId: ticket.id,
    kind: "ticket",
    status: "merged",
    stalledIn: null,
    stage: STAGE_MERGE,
    blockedReason: null,
  });

  // The record of why nothing merged goes on the ticket's own issue, which
  // the move to Done closes.
  if (ticket.issueNumber && input.comment) {
    const project = await projectFor(projectId);
    const creds = await credentialsForProject(project);
    await vcs(project.repoFullName, creds.repoToken)
      .comment(ticket.issueNumber, input.comment, "issue")
      .catch((e) => console.warn("[formic] could not note a closed ticket:", e));
  }

  await releaseDependents(projectId, ticket);
  await completeEpic(projectId, ticket.epicId);
}

/** `waiting`: not merged yet, but still on its way, so it keeps the merge slot. */
type MergeResult = { merged: true } | { merged: false; reason: string; waiting?: boolean };

const laneBusy = (reason: string): MergeResult => ({ merged: false, reason, waiting: true });

/**
 * Lets go of the merge slot if this ticket has it, and starts the next one in
 * line straight away rather than at the next sweep.
 */
async function leaveMergeSlot(projectId: string, ticketId: string): Promise<void> {
  if (!(await releaseMergeSlot(projectId, ticketId))) return;
  lastSwept.delete(projectId);
  launch(() => sweepOpenPullRequests(projectId), "the next merge in line");
}

/** At most this many pull requests are tested together. */
const BATCH_MAX = 5;

/**
 * Where a batch goes next, for the ticket holding the merge slot: "waiting" on
 * the batch's CI, "landed" with it merged, or "alone" to merge by itself,
 * bringing the base in as it always has.
 */
type BatchStep = "waiting" | "landed" | "alone";
type Client = ReturnType<typeof vcs>;
type BatchMember = MergeBatch["members"][number];

/**
 * Merge batches. With several approved, green pull requests waiting, the
 * slot holder does not bring the base into its own head: it merges itself and
 * up to BATCH_MAX - 1 of the others onto the target on a branch of their own,
 * and a pull request from that branch runs CI on exactly what they make
 * together. Green, they land one after another with no CI in between; red,
 * each goes back to merging alone, so the one that broke it meets its own red
 * CI and the review that comes with it. One CI run then lands several pull
 * requests where it used to land one.
 *
 * Runs inside the merge lane, so only one instance at a time opens, moves or
 * ends a batch.
 */
async function mergeInBatch(
  projectId: string,
  client: Client,
  lead: TicketDetail,
  leadPull: PullRequestDetail,
  target: string,
): Promise<BatchStep> {
  const open = await openBatch(projectId);
  if (open) {
    if (open.members.some((m) => m.ticketId === lead.id)) return driveBatch(projectId, client, open);
    // The slot passed to a pull request outside it, so the one that held it
    // for the batch dropped out, and nothing is going to land it.
    await endBatch(client, open, "The pull request holding the merge queue for this batch dropped out of it, so it will not land.");
  }
  if (await mustMergeAlone(lead.id, leadPull.headSha)) return "alone";
  const others = await batchCandidates(projectId, client, lead, target);
  if (others.length === 0) return "alone";
  const first = { ticketId: lead.id, key: lead.key, prNumber: leadPull.number, headSha: leadPull.headSha };
  try {
    return await startBatch(projectId, client, target, [first, ...others]);
  } catch (e) {
    console.error(`[formic] building a merge batch for ${lead.key} failed:`, e);
    return "alone";
  }
}

/** Other approved pull requests that could land alongside `lead`: green on the head that was approved, not stacked. */
async function batchCandidates(
  projectId: string,
  client: Client,
  lead: TicketDetail,
  target: string,
): Promise<BatchMember[]> {
  const repo = repository();
  const found: BatchMember[] = [];
  for (const card of await repo.boardCards(projectId)) {
    if (found.length >= BATCH_MAX - 1) break;
    if (card.kind !== "ticket" || card.status !== "review" || !card.prNumber || card.id === lead.id) continue;
    const ticket = await repo.ticketDetail(card.id);
    if (!ticket?.prNumber || !ticket.reviewedSha || ticket.runnerJob || ticket.blockedReason) continue;
    const pull = await client.pullRequest(ticket.prNumber).catch(() => null);
    if (!pull || pull.merged || pull.state !== "open" || pull.mergeable === false) continue;
    if (pull.baseBranch !== target || pull.headSha !== ticket.reviewedSha) continue;
    const checks = await client.checksFor(pull.headSha);
    if (failing(checks).length > 0 || (await ciPending(client, checks, pull.baseBranch))) continue;
    if (await mustMergeAlone(ticket.id, pull.headSha)) continue;
    found.push({ ticketId: ticket.id, key: ticket.key, prNumber: pull.number, headSha: pull.headSha });
  }
  return found;
}

async function startBatch(
  projectId: string,
  client: Client,
  target: string,
  candidates: BatchMember[],
): Promise<BatchStep> {
  const targetSha = await client.branchHead(target);
  if (!targetSha) return "alone";
  const branch = `${STAGING_PREFIX}merge-batch-${target.replace(/[^\w.-]/g, "-")}`;
  // One left behind by an instance that died mid-batch starts over.
  await client.deleteStagingBranch(branch).catch(() => undefined);
  await client.moveBranch(branch, targetSha);

  const members: BatchMember[] = [];
  for (const candidate of candidates) {
    const merged = await client.mergeBranch(branch, candidate.headSha);
    if (merged.ok) members.push(candidate);
    // The slot holder conflicts with the target itself: bringing the base in
    // alone is what hands that conflict to the Reviewer Agent.
    else if (members.length === 0) break;
    // Any other that conflicts with the rest waits for a turn of its own.
  }
  if (members.length < 2) {
    await client.deleteStagingBranch(branch).catch(() => undefined);
    return "alone";
  }

  const keys = members.map((m) => m.key).join(", ");
  const pull = await client.openPullRequest({
    headBranch: branch,
    baseBranch: target,
    title: `Merge batch: ${keys}`,
    body: [
      `Formic is testing these pull requests together, merged onto \`${target}\` exactly as they will land:`,
      "",
      ...members.map((m) => `- #${m.prNumber} (${m.key})`),
      "",
      "Once CI passes here, Formic merges each of them and closes this one. Do not merge this pull request itself.",
    ].join("\n"),
  });
  const batch: MergeBatch = { projectId, pr: pull.number, branch, targetSha, members, startedAt: Date.now() };
  if (!(await recordBatch(projectId, batch, null))) {
    await endBatch(client, batch, "Another merge batch is already open.");
    return "alone";
  }
  return "waiting";
}

/** Moves an open batch on: waits for its CI, lands it, or gives it up. */
async function driveBatch(projectId: string, client: Client, batch: MergeBatch): Promise<BatchStep> {
  const batchPull = await client.pullRequest(batch.pr);
  if (batchPull.state !== "open") {
    await endBatch(client, batch, "");
    return "alone";
  }

  const repo = repository();
  const left: BatchMember[] = [];
  for (const m of batch.members) {
    const pull = await client.pullRequest(m.prNumber);
    if (pull.merged) continue;
    const ticket = await repo.ticketDetail(m.ticketId);
    if (pull.state !== "open" || pull.headSha !== m.headSha || ticket?.status !== "review") {
      await endBatch(client, batch, `${m.key} changed since this batch was built, so it no longer tests what would land.`);
      return "alone";
    }
    left.push(m);
  }
  if (left.length === 0) {
    await endBatch(client, batch, "Every pull request in it has merged.");
    return "landed";
  }

  const checks = await client.checksFor(batchPull.headSha);
  if (await ciPending(client, checks, batchPull.baseBranch)) {
    // A batch holds the whole merge queue, so CI that will never report on it
    // (a cancelled run nobody re-runs, or one that never started) must not
    // keep everything behind it waiting.
    const stuck = stuckBatchCi(batch, checks);
    if (!stuck) return "waiting";
    for (const m of left) await mergeAlone(m.ticketId, m.headSha);
    await endBatch(client, batch, `${stuck} Each pull request in it now merges on its own, with its own CI.`);
    return "alone";
  }
  const red = failing(checks);
  if (red.length > 0) {
    for (const m of left) await mergeAlone(m.ticketId, m.headSha);
    await endBatch(
      client,
      batch,
      `${red.map((c) => c.name).join(", ")} failed with these pull requests together, so each now merges on its own, with its own CI.`,
    );
    return "alone";
  }

  let current = batch;
  for (const m of left) {
    // Landing on anything but what CI ran on would land untested code.
    if ((await client.branchHead(batchPull.baseBranch)) !== current.targetSha) {
      await endBatch(client, current, `${batchPull.baseBranch} moved while this batch was landing, so the rest would not land as tested.`);
      return "alone";
    }
    const merged = await mergeAsTested(client, m);
    if (!merged.ok) {
      await endBatch(client, current, `GitHub refused to merge ${m.key}: ${merged.reason}`);
      return "alone";
    }
    const next = { ...current, targetSha: merged.sha };
    await recordBatch(projectId, next, current);
    current = next;
    await markMergedExternally(projectId, m.prNumber);
  }
  await endBatch(client, current, `Landed ${left.map((m) => m.key).join(", ")}.`);
  return "landed";
}

/** How long a batch waits on its CI before the queue goes on without it. */
export const BATCH_CI_LIMIT_MS = 40 * 60_000;

/** Why a batch's unfinished CI is never going to finish, or null while it may. */
function stuckBatchCi(batch: MergeBatch, checks: CheckSummary[]): string | null {
  const cancelled = checks.filter(
    (c) => c.status === "completed" && c.conclusion !== null && NOT_A_RESULT.includes(c.conclusion),
  );
  if (cancelled.length > 0) {
    return `${cancelled.map((c) => c.name).join(", ")} was cancelled on this batch.`;
  }
  if (batch.startedAt !== undefined && Date.now() - batch.startedAt > BATCH_CI_LIMIT_MS) {
    return `CI on this batch had not finished after ${BATCH_CI_LIMIT_MS / 60_000} minutes.`;
  }
  return null;
}

/**
 * Merges one batch member at the head the batch tested. GitHub works out a
 * pull request's mergeability again after each merge into its base, and
 * refuses one asked for meanwhile, so it waits that out.
 */
async function mergeAsTested(client: Client, m: BatchMember): Promise<MergeOutcome> {
  let last: MergeOutcome = { ok: false, reason: "GitHub never said whether it could be merged.", conflict: false };
  for (let i = 0; i < SETTLE_TRIES; i++) {
    const pull = await client.pullRequest(m.prNumber);
    if (pull.mergeable !== null) {
      last = await client.merge(m.prNumber, m.headSha).catch(
        (e): MergeOutcome => ({ ok: false, reason: e instanceof Error ? e.message : String(e), conflict: false }),
      );
      if (last.ok || pull.mergeable === false) return last;
    }
    await new Promise((r) => setTimeout(r, SETTLE_EVERY_MS));
  }
  return last;
}

/** Closes a batch's pull request with `reason`, deletes its branch and forgets it. */
async function endBatch(client: Client, batch: MergeBatch, reason: string): Promise<void> {
  if (reason) {
    await client
      .closeSupersededPulls(batch.branch, "", reason)
      .catch((e: unknown) => console.error(`[formic] closing merge batch #${batch.pr} failed:`, e));
  }
  await client.deleteStagingBranch(batch.branch).catch(() => undefined);
  await closeBatchRecord(batch.projectId, batch);
}

/** A batch's CI reported: whichever of its pull requests holds the slot moves it on. */
async function reactToBatch(projectId: string, prNumber: number): Promise<void> {
  const batch = await openBatch(projectId);
  if (!batch || batch.pr !== prNumber) return;
  for (const m of batch.members) {
    await inTicketLane(m.ticketId, () => react(projectId, m.ticketId, m.prNumber, m.headSha, { startReview: false }));
  }
}

/**
 * A person asks for the ticket's pull request to merge, in its chat. Their
 * word stands in for the review, but red CI still does not merge, and a
 * merge GitHub refuses leaves the ticket in In Review saying why. It never
 * reaches Done without the merge. Returns what happened, in a line.
 */
export async function mergeByPerson(
  projectId: string,
  ticket: TicketDetail,
  prNumber: number,
): Promise<string> {
  const project = await projectFor(projectId);
  const creds = await credentialsForProject(project);
  const client = vcs(project.repoFullName, creds.repoToken);

  const pull = await client.pullRequest(prNumber);
  if (pull.merged) {
    await markMergedExternally(projectId, prNumber);
    return `Pull request #${prNumber} has already merged; ${ticket.key} is in Done.`;
  }
  if (pull.state === "closed") {
    return `Pull request #${prNumber} is closed on GitHub, so there is nothing to merge. Reopen it there, or close ${ticket.key} if the work is not needed.`;
  }
  const checks = await client.checksFor(pull.headSha);
  const red = failing(checks);
  if (red.length > 0) {
    return `${red.map((c) => c.name).join(", ")} is failing on pull request #${prNumber}. Red CI does not merge.`;
  }
  if (await ciPending(client, checks, pull.baseBranch)) {
    return `CI is still running on pull request #${prNumber}. Ask again once it passes.`;
  }

  // The person vouches for this head, so bringing the base in carries it
  // across exactly as a review's approval would.
  await repository().updateTicket(ticket.id, { reviewedSha: pull.headSha });
  const result = await inRepoMergeLane(
    projectId,
    async () => {
      const fresh = (await repository().ticketDetail(ticket.id)) ?? ticket;
      return mergeTicket(projectId, fresh, prNumber);
    },
    laneBusy,
  );
  if (result.merged) await leaveMergeSlot(projectId, ticket.id);
  if (!result.merged) return `Did not merge pull request #${prNumber}: ${result.reason}`;
  // Merged already, or just now by the lane: either way the card says so.
  await markMergedExternally(projectId, prNumber);
  return `Merged pull request #${prNumber}; ${ticket.key} is in Done, and anything waiting on it can go ahead.`;
}

/**
 * One merge at a time, each rebased on the result of the last. Conflicts the
 * agent cannot resolve cleanly park the card rather than being forced
 * through.
 */
async function mergeTicket(
  projectId: string,
  ticket: TicketDetail,
  prNumber: number,
): Promise<MergeResult> {
  const repo = repository();
  const project = await projectFor(projectId);
  const creds = await credentialsForProject(project);
  const client = vcs(project.repoFullName, creds.repoToken);

  const before = await client.pullRequest(prNumber);
  if (before.merged) return { merged: true };
  const target = mergeTarget(project.baseBranch);
  if (ticket.stackedOn && before.baseBranch === ticket.stackedOn) {
    return {
      merged: false,
      reason: `${ticket.key} is stacked on ${ticket.stackedOn}, so it merges after that does, once it is pointed at ${target}.`,
    };
  }

  const update = await client.updateBranch(prNumber);
  if (!update.ok && update.conflict) {
    // The In Review agent resolves it, once this lane and the ticket's are free.
    launch(
      () => inTicketLane(ticket.id, () => resolveIfStillConflicted(projectId, ticket.id, prNumber)),
      `conflict resolution for ${ticket.key}`,
    );
    return { merged: false, reason: `${ticket.key} conflicts with ${before.baseBranch}; the Reviewer Agent is resolving it.` };
  }

  // GitHub brings the base in after it answers, so the new head, its
  // mergeability and its CI all arrive later. Merging straight away races
  // that and GitHub refuses with "not mergeable". Once the head has moved,
  // CI on it merges it, under the approval react() carries across.
  if (update.ok && update.updated) {
    const moved = await settle(client, prNumber, (p) => p.headSha !== before.headSha);
    if (moved) {
      return {
        merged: false,
        reason: `Brought ${before.baseBranch} into it first; it merges once CI passes on the new head.`,
        waiting: true,
      };
    }
  }

  // Re-read: merging a sha that no longer exists is how a serialized lane
  // quietly stops being one. GitHub works out mergeability lazily, and a
  // merge asked for while it is still null is refused.
  const pull =
    (await settle(client, prNumber, (p) => p.mergeable !== null)) ??
    (await client.pullRequest(prNumber));
  if (pull.merged) return { merged: true };

  const merged = await client.merge(prNumber, pull.headSha).catch(
    (e): { ok: false; conflict: false; reason: string } => ({
      ok: false,
      conflict: false,
      reason: e instanceof Error ? e.message : String(e),
    }),
  );
  if (!merged.ok) {
    // A 405 means a conflict only when GitHub says so; otherwise it is a
    // refusal worth reporting as what it was.
    const after = await client.pullRequest(prNumber).catch(() => null);
    const conflict = merged.conflict && after?.mergeable === false;
    // Required checks still running on the head are not a refusal to park
    // the card over: CI reporting in merges it, as above.
    if (!conflict && after) {
      const checks = await client.checksFor(after.headSha).catch(() => []);
      if (await ciPending(client, checks, after.baseBranch)) {
        return { merged: false, reason: `CI is still running on ${ticket.key}; it merges once it passes.`, waiting: true };
      }
    }
    const reason = conflict
      ? `${ticket.key} could not be merged cleanly: ${merged.reason}`
      : `GitHub refused the merge: ${merged.reason}`;
    // Back to where it was before the merge was tried, with the reason.
    await stallTicket(projectId, ticket, reason, {
      blocked: true,
      stalledIn: "in_review",
      stage: STAGE_PR,
    });
    return { merged: false, reason };
  }

  await repo.updateTicket(ticket.id, {
    status: "merged",
    stalledIn: null,
    stage: STAGE_MERGE,
    blockedReason: null,
  });
  await publish(projectId, {
    type: "card.status",
    cardId: ticket.id,
    kind: "ticket",
    status: "merged",
    stalledIn: null,
    stage: STAGE_MERGE,
    blockedReason: null,
  });
  await proposeFollowUps(projectId, ticket.id).catch(() => undefined);

  if (mergeNeedsPromotion(project.baseBranch)) {
    await client.comment(
      prNumber,
      `Merged into \`${pull.baseBranch}\`. Promoting to \`${project.baseBranch}\` is a human's call.`,
    );
  }

  await restackOnto(projectId, ticket, client, target, handToReviewer(projectId));
  await releaseDependents(projectId, ticket);
  await completeEpic(projectId, ticket.epicId);
  return { merged: true };
}

const SETTLE_TRIES = 10;
const SETTLE_EVERY_MS = 1_000;

/**
 * Re-reads a pull request until `ready` holds, for the few seconds GitHub
 * takes to catch up after a write. Null when it never did.
 */
async function settle(
  client: ReturnType<typeof vcs>,
  prNumber: number,
  ready: (pull: PullRequestDetail) => boolean,
): Promise<PullRequestDetail | null> {
  for (let i = 0; i < SETTLE_TRIES; i++) {
    const pull = await client.pullRequest(prNumber);
    if (pull.merged || ready(pull)) return pull;
    await new Promise((r) => setTimeout(r, SETTLE_EVERY_MS));
  }
  return null;
}

/**
 * A merge can unblock siblings: anything waiting only on it, and anything
 * that can now build on the one pull request still open under it.
 */
async function releaseDependents(
  projectId: string,
  merged: TicketDetail,
): Promise<void> {
  const cards = await repository().boardCards(projectId);
  // The store may not show it merged yet to every reader; this one knows.
  for (const card of cards) if (card.id === merged.id) card.status = "merged";
  await releaseWaiting(projectId, cards);
  await reviewAgainAfterFix(projectId, merged, cards);
  await updateBehind(projectId, merged, cards).catch((e: unknown) => console.error("[formic] updating branches from main failed:", e));
}

/** Blocked cards whose reason waited on this pull request take main into their branch. */
async function updateWaiters(projectId: string, prNumber: number): Promise<void> {
  const repo = repository();
  for (const card of await repo.boardCards(projectId)) {
    if (card.kind !== "ticket" || card.status !== "blocked" || waitedOn(card.blockedReason)?.pull !== prNumber) continue;
    const waiting = await repo.ticketDetail(card.id);
    if (!waiting?.prNumber) continue;
    launch(async () => void (await updateFromMain(projectId, waiting)), `update of ${card.key} after #${prNumber} merged`);
  }
}

/**
 * A blocked ticket waited on another ticket that has now merged (a fix it
 * needed, or one raised before the Reviewer fixed red CI in place): bring
 * main into its branch, which reviews the new head.
 */
async function reviewAgainAfterFix(projectId: string, merged: TicketDetail, cards: BoardCard[]): Promise<void> {
  for (const card of cards) {
    if (card.kind !== "ticket" || card.status !== "blocked" || !card.dependsOn.includes(merged.id)) continue;
    const waiting = await repository().ticketDetail(card.id);
    if (!waiting?.prNumber || waiting.stage < STAGE_PR) continue;
    // Still waiting on another unmerged ticket: that one's merge brings it back.
    if (card.dependsOn.some((id) => id !== merged.id && cards.find((c) => c.id === id)?.status !== "merged")) continue;
    launch(async () => void (await updateFromMain(projectId, waiting)), `update of ${card.key} after the fix it waited on merged`);
  }
}

/**
 * Blocked tickets with an open pull request that is behind the base, and are
 * not waiting on a fix that has yet to land, take main into their branch on
 * their own: bringing the base in is what can turn them green, and nobody
 * needs to be asked for it.
 */
async function updateBehind(projectId: string, merged: TicketDetail, cards: BoardCard[]): Promise<void> {
  const repo = repository();
  const candidates = cards.filter((c) => {
    if (c.kind !== "ticket" || c.status !== "blocked" || !c.prNumber || c.archived || c.id === merged.id) return false;
    if (c.dependsOn.includes(merged.id)) return false; // reviewAgainAfterFix has it
    const waits = waitedOn(c.blockedReason);
    if (!waits) return true;
    if (waits.pull !== null) return false;
    return cards.find((o) => o.key === waits.key)?.status === "merged" && waits.key !== merged.key;
  });
  if (candidates.length === 0) return;
  const project = await projectFor(projectId);
  const client = vcs(project.repoFullName, (await credentialsForProject(project)).repoToken);
  for (const card of candidates) {
    const pull = await client.pullRequest(card.prNumber!).catch(() => null);
    if (!pull || pull.merged || pull.state !== "open") continue;
    const behind = await client.compare(pull.headSha, pull.baseBranch).catch(() => null);
    if (!behind || behind.messages.length === 0) continue;
    const waiting = await repo.ticketDetail(card.id);
    if (!waiting?.prNumber) continue;
    launch(async () => void (await updateFromMain(projectId, waiting)), `update of ${card.key} from ${pull.baseBranch}`);
  }
}


/**
 * PROT-08. Once every ticket under an Epic has merged, the Epic is done: it
 * moves to the top of Done on its own. Its showcase is written only when
 * someone asks for it (startShowcase), so no agent runs here.
 */
export async function completeEpic(
  projectId: string,
  epicId: string,
  position?: number,
): Promise<void> {
  const repo = repository();
  const siblings = await repo.ticketsForEpic(epicId);
  if (siblings.length === 0) return;
  if (!siblings.every((t) => t.status === "merged")) return;

  const detail = await repo.epicDetail(epicId);
  if (!detail) return;
  const card = await repo.cardById(epicId);
  if (card?.status === "merged") return;

  const done = await repo.columnPositions(projectId, "done");
  await repo.move({
    cardId: epicId,
    kind: "epic",
    status: "merged",
    stalledIn: null,
    position: position ?? positionForIndex(done, 0),
  });
  await repo.rebalanceColumn(projectId, "done");
  await publish(projectId, {
    type: "card.status",
    cardId: epicId,
    kind: "epic",
    status: "merged",
    stalledIn: null,
    stage: card?.stage ?? 8,
    blockedReason: null,
  });
}

/**
 * Starts the PM Agent on an Epic's showcase. Only ever on request: finishing
 * an Epic spends nothing. The caller has checked the Epic is done, has no
 * showcase and has no PM run active.
 */
/** The showcase for a finished Epic, on the keys of whoever set it going. */
export async function startShowcase(projectId: string, epicId: string): Promise<void> {
  return withCardActor(epicId, () => showcaseEpic(projectId, epicId));
}

async function showcaseEpic(projectId: string, epicId: string): Promise<void> {
  const repo = repository();
  const detail = await repo.epicDetail(epicId);
  if (!detail) return;
  const siblings = await repo.ticketsForEpic(epicId);

  const prd = prdSchema.safeParse(detail.prd);
  const run = startRun(projectId, "pm", {
    epicId,
    ...(await runTargetFor(projectId, "showcase")),
  });

  launch(async () => {
    const cli = await cliAgentFor(projectId, "done");
    if (cli) {
      await startCliAnswer({ projectId, epicId, mode: "showcase", agent: cli, run });
      return;
    }

    const outcome = await (await agentFor(projectId, "showcase")).summarize(run.ctx, {
      epicId,
      title: detail.title,
      prd: prd.success ? prd.data : null,
      ticketSummaries: showcaseSummaries(siblings),
    });

    if (outcome.ok) await applyShowcase(projectId, epicId, outcome.value);

    await run.finish(outcome);
  }, `showcase for epic ${epicId}`);
}

/**
 * The review, under a hard ceiling. A ticket going round between the Coder
 * and the Reviewer, or a reviewer iterating on a failing test, is the most
 * expensive failure mode in this system, so the count is persisted on the
 * ticket rather than held in memory where a restart would reset it to zero.
 */
async function reviewTicket(
  projectId: string,
  ticket: TicketDetail,
  pull: PullRequestDetail,
  red: CheckSummary[],
  options: { ciRunning?: boolean } = {},
): Promise<void> {
  const repo = repository();
  const attempt = ticket.attempts + 1;
  const names = red.map((c) => c.name).join(", ");
  const project = await projectFor(projectId);
  const maxReviews = await attemptsFor(project.ownerId, "review");

  if (attempt > maxReviews) {
    const ceilingClient = vcs(project.repoFullName, (await credentialsForProject(project)).repoToken);
    // Out of reviews is not out of options: red CI gets the base brought in,
    // or one more run, before anyone is asked.
    const retry = red.length > 0 ? await retryBeforeStopping(projectId, ticket, ceilingClient, pull) : "none";
    if (retry === "updating" || retry === "rerun") return;
    const failing: FailingCheck[] = [];
    for (const check of red) {
      const log = await ceilingClient.checkLog(check.id).catch(() => null);
      if (log) failing.push(log);
    }
    await stallTicket(projectId, ticket, ceilingReason(ticket, pull, red, maxReviews, failing, retry === "spent"), {
      blocked: true,
      stalledIn: "in_review",
    });
    return;
  }

  if (!ticket.branchName) {
    await stallTicket(
      projectId,
      ticket,
      `${ticket.key} has no branch recorded, so its pull request cannot be reviewed automatically.`,
      { blocked: true, stalledIn: "in_review" },
    );
    return;
  }

  const creds = await credentialsForProject(project);
  const client = vcs(project.repoFullName, creds.repoToken);
  // Written down before the review runs, so the other reports about this same
  // commit do not each start one of their own; see parkedOnReview.
  await repo.updateTicket(ticket.id, { attempts: attempt, reviewedHead: pull.headSha });

  const logs: FailingCheck[] = [];
  for (const check of red) {
    const log = await client.checkLog(check.id).catch(() => null);
    logs.push(
      log ?? { name: check.name, summary: "No log was available.", annotations: [] },
    );
  }
  // Not awaited: the review does not wait on a note for later coders.
  void recordLintFailures(projectId, ticket.id, pull.number, logs).catch(() => undefined);
  const changedFiles = await client
    .compare(pull.baseBranch, ticket.branchName)
    .then((c) => c.files)
    .catch(() => []);
  const review = {
    baseBranch: pull.baseBranch,
    changedFiles,
    checks: logs,
    ciRunning: options.ciRunning ?? false,
    attempt,
    maxAttempts: maxReviews,
  };

  const origin = await ticketOrigin(ticket).catch(() => undefined);

  const run = startRun(projectId, "reviewer", {
    ...(await runTargetFor(projectId, "reviewer")),
    epicId: ticket.epicId,
    ticketId: ticket.id,
    budget: await inProcessBudget(project.ownerId, ticket),
  });

  const cli = await cliAgentFor(projectId, "in_review");
  if (cli) {
    await startJobRun({
      projectId,
      ticket,
      mode: "fix",
      agent: cli,
      from: ticket.branchName,
      prompt: cliPrompt(cli, "fix", ticket, review, await noteTexts(projectId, ticket.id), undefined, [], origin),
      run,
      stalledIn: "in_review",
    });
    return;
  }

  const checkout = await openCheckout({
    projectId,
    repoFullName: project.repoFullName,
    fromBranch: ticket.branchName,
    newBranch: null,
    ticket,
    ctx: run.ctx,
    repoToken: creds.repoToken,
    e2bKey: creds.e2bKey,
    e2bFallbackUserId: creds.e2bFallbackUserId,
  }).catch((e: unknown) => e as Error);

  if (checkout instanceof Error) {
    await stallTicket(projectId, ticket, `Could not open a sandbox: ${checkout.message}`, {
      blocked: false,
      stalledIn: "in_review",
    });
    await run.finish({
      ok: false,
      error: checkout.message,
      blocked: false,
      usage: { model: "none", tokensIn: 0, tokensOut: 0, costCents: 0 },
    });
    return;
  }

  if (checkout.sandboxId) await run.attachSandbox(checkout.sandboxId);

  try {
    const outcome = await (await agentFor(projectId, "reviewer")).review(run.ctx, {
      task: taskFor(ticket, await noteTexts(projectId, ticket.id), undefined, [], origin),
      // Guided, not strict: a write outside the scope goes through and the
      // widen-or-wait check below decides what happens to it.
      workspace: guidedWorkspace(checkout.raw, ticket.fileScope),
      ...review,
    });

    if (!outcome.ok) {
      await stallTicket(projectId, ticket, outcome.error, {
        blocked: outcome.blocked,
        stalledIn: "in_review",
      });
      await run.finish(outcome);
      return;
    }

    const verdict = outcome.value;
    await recordFollowUps(ticket.id, verdict.followUps ?? []);
    await recordRubricFixes(ticket.id, verdict.rubricFixes ?? []);
    // The review answered, whatever it is about to be asked to do with the
    // answer: this head is no longer one a report can hand to it again.
    await repo.updateTicket(ticket.id, {
      costCents: outcome.usage.costCents,
      tokensIn: outcome.usage.tokensIn,
      tokensOut: outcome.usage.tokensOut,
      reviewedHead: null,
    });

    if (verdict.sendBack) {
      // Whatever it edited on the way to deciding this is not pushed.
      await sendBack(projectId, ticket, verdict.sendBack);
      await run.finish(outcome);
      return;
    }

    const changed = await checkout.raw.changedFiles();
    if (changed.length === 0) {
      if (red.length > 0) {
        // Main may already hold the fix, or the check failed on its own:
        // bring main in, or run it again once, before giving up.
        const retry = await retryBeforeStopping(projectId, ticket, client, pull);
        if (retry === "updating" || retry === "rerun") {
          await run.finish(outcome);
          return;
        }
        // The Coder Agent takes it with the failure, on the same pull
        // request: redoing the work is the board's to do, not the person's.
        // Reviews keep their count, so the ceiling still ends a loop.
        const reason =
          `${names} is failing on pull request #${pull.number}, again after the board ran it a second time on a branch up to date with ${pull.baseBranch}, ` +
          `and the review found no fix. Find the failing assertion in the check's log and fix its cause in this pull request, whoever's change caused it. ` +
          `${verdict.detail.trim() || verdict.summary}`;
        await run.finish(outcome);
        await sendBack(projectId, ticket, reason);
        return;
      }
      await run.finish(outcome);
      await approve(projectId, ticket, pull.number, pull.headSha, verdict);
      return;
    }

    // The scope keeps parallel tickets apart; it does not limit a good fix.
    // Files nothing running is using join it, as for the Coder Agent. When a
    // running ticket holds them, nothing is pushed and the review is done
    // again with the files once they are free.
    const violations = violationsInDiff(changed, ticket.fileScope);
    if (violations.length > 0 && !(await widenScope(projectId, ticket, violations))) {
      // Give the round back: the review run with the files counts as this one.
      await repo.updateTicket(ticket.id, { attempts: ticket.attempts });
      await waitForFiles(projectId, ticket, violations);
      await run.finish(outcome);
      return;
    }

    const pushed = await commitAndPush(checkout, {
      branch: ticket.branchName,
      subject: `${ticket.key}: ${verdict.summary}`,
      body: `${verdict.detail}\n\nFrom review ${attempt} of ${maxReviews}${names ? `, for ${names}` : ""}.`,
    });

    if (!pushed.ok) {
      await stallTicket(projectId, ticket, pushed.reason, {
        blocked: false,
        stalledIn: "in_review",
      });
      await run.finish({ ...outcome, ok: false, error: pushed.reason, blocked: false });
      return;
    }

    await run.finish(outcome);
    await recordFix(projectId, ticket, pull.number, pushed.sha, verdict.handoff ?? []);
  } finally {
    await checkout.dispose();
  }
}

/**
 * A person asks for main to be brought into a blocked card's branch, the move
 * that can turn it green once the fix it waited on has merged. A conflict goes
 * to the Reviewer Agent in the ticket's lane. Once the head has moved the
 * card is back in review and the new head is reviewed. Returns what happened.
 */
export async function updateFromMain(projectId: string, ticket: TicketDetail): Promise<string> {
  const prNumber = ticket.prNumber;
  if (!prNumber) throw new Error(`${ticket.key} has no pull request to bring up to date.`);
  const project = await projectFor(projectId);
  const creds = await credentialsForProject(project);
  const client = vcs(project.repoFullName, creds.repoToken);
  const before = await client.pullRequest(prNumber);
  if (before.merged || before.state === "closed") throw new Error(`Pull request #${prNumber} is not open.`);

  const update = await client.updateBranch(prNumber);
  if (!update.ok) {
    if (!update.conflict) throw new Error(`GitHub would not update ${before.headBranch}: ${update.reason}`);
    launch(
      () => inTicketLane(ticket.id, () => resolveIfStillConflicted(projectId, ticket.id, prNumber)),
      `conflict resolution for ${ticket.key}`,
    );
    return `${ticket.key} conflicts with ${before.baseBranch}; the Reviewer Agent is resolving it.`;
  }
  if (!update.updated) return `${ticket.key}'s pull request #${prNumber} already has everything on ${before.baseBranch}.`;

  const moved = await settle(client, prNumber, (p) => p.headSha !== before.headSha);
  const repo = repository();
  await repo.updateTicket(ticket.id, {
    status: "review",
    stalledIn: null,
    blockedReason: null,
    reviewedHead: null,
    stage: STAGE_PR,
  });
  await publish(projectId, {
    type: "card.status",
    cardId: ticket.id,
    kind: "ticket",
    status: "review",
    stalledIn: null,
    stage: STAGE_PR,
    blockedReason: null,
  });
  if (moved) {
    launch(
      () => reviewPullRequest(projectId, prNumber, moved.headSha, { startReview: true }),
      `review of ${ticket.key} after main was brought in`,
    );
  }
  return `Brought ${before.baseBranch} into ${ticket.key}; it is in In Review and its new head is reviewed.`;
}

/**
 * A red ticket nothing else can fix: when its branch is behind the base,
 * main is brought in (it may hold the fix) instead of stopping for the
 * person. True when it was, and the card is in review again.
 */
async function bringMainInIfBehind(
  projectId: string,
  ticket: TicketDetail,
  client: ReturnType<typeof vcs>,
  pull: PullRequestDetail,
): Promise<boolean> {
  const behind = await client.compare(pull.headSha, pull.baseBranch).catch(() => null);
  if (!behind || behind.messages.length === 0) return false;
  const fresh = await repository().ticketDetail(ticket.id);
  if (!fresh?.prNumber) return false;
  launch(async () => void (await updateFromMain(projectId, fresh)), `update of ${ticket.key} from ${pull.baseBranch}`);
  return true;
}

/** The hand-off a restack uses for a pull request it could not rebase: the Reviewer Agent, in the ticket's lane. */
export function handToReviewer(projectId: string): (ticketId: string, prNumber: number) => void {
  return (ticketId, prNumber) =>
    launch(
      () => inTicketLane(ticketId, () => resolveIfStillConflicted(projectId, ticketId, prNumber)),
      `conflict resolution for the restacked pull request #${prNumber}`,
    );
}

/**
 * Re-read under the ticket's lane: by the time a queued resolution runs,
 * one before it may have resolved the conflict, or a person moved the card.
 */
async function resolveIfStillConflicted(
  projectId: string,
  ticketId: string,
  prNumber: number,
): Promise<void> {
  const ticket = await repository().ticketDetail(ticketId);
  if (!ticket || ticket.status !== "review" || ticket.runnerJob || ticket.prNumber !== prNumber) return;
  const project = await projectFor(projectId);
  const creds = await credentialsForProject(project);
  const client = vcs(project.repoFullName, creds.repoToken);
  const pull =
    (await settle(client, prNumber, (p) => p.mergeable !== null)) ??
    (await client.pullRequest(prNumber));
  if (pull.merged || pull.state !== "open" || pull.mergeable === true) return;
  await resolveConflicts(projectId, ticket, pull);
}

/**
 * Whether the branch carries the final commits of a dependency that has
 * merged and was rebuilt without them (T-1's `rebaseOntoTarget`). False when
 * there is no such dependency, or the ticket's own commits conflict too.
 */
async function rebuildWithoutMerged(
  checkout: Checkout,
  ticket: TicketDetail,
  client: ReturnType<typeof vcs>,
  branch: string,
  target: string,
): Promise<boolean> {
  const repo = repository();
  const card = await repo.cardById(ticket.id);
  for (const id of card?.dependsOn ?? []) {
    const dep = await repo.ticketDetail(id);
    if (!dep || dep.status !== "merged" || !dep.prNumber) continue;
    const cut = await client.pullRequest(dep.prNumber).then((p) => p.headSha, () => null);
    if (!cut) continue;
    const carried = await checkout.raw.exec(`git merge-base --is-ancestor '${cut}' HEAD`);
    if (carried.exitCode !== 0) continue;
    const rebuilt = await rebaseOntoTarget(checkout, { branch, target, cut });
    return rebuilt.ok;
  }
  return false;
}

const NO_USAGE = { model: "none", tokensIn: 0, tokensOut: 0, costCents: 0 };

/**
 * The pull request conflicts with its base, so CI cannot run and nothing
 * merges. The In Review column's agent resolves it: the base is merged into
 * the branch with its conflicts left in, the agent resolves them, and the
 * merge is pushed as a merge. When the base will not even come into the
 * sandbox, GitHub is asked to bring it in first — the same move the path with
 * no checkout makes — so that only a conflict nobody could resolve, or one
 * that keeps coming back, waits for a person. It counts against the same
 * ceiling as reviews.
 */
/** The note that marks a ticket already rebuilt once, so a second conflict stops instead of looping. */
const REBUILT_NOTE = "Rebuilt on the current code after a conflict the review could not resolve.";

/**
 * A conflict the review could not resolve in all its goes: the base moved a
 * long way under the ticket. A person told to "close the pull request and
 * redo it on the current code" hands that straight back to an agent, so the
 * board does it: the pull request is closed with the reason, its branch kept
 * for reference, and the Coder Agent builds the same change again from the
 * current base, briefed with where the old one is. Once only: a rebuild that
 * conflicts as badly means two tickets want different things, a product
 * decision, and the card stops then. Not for a ticket other pull requests are
 * stacked on, whose base would vanish.
 */
async function rebuildOnBase(projectId: string, ticket: TicketDetail, pull: PullRequestDetail, maxReviews: number): Promise<boolean> {
  if (!ticket.branchName) return false;
  if ((await noteTexts(projectId, ticket.id)).some((n) => n.includes(REBUILT_NOTE))) return false;
  const repo = repository();
  const stackedOn = (await repo.boardCards(projectId)).some(
    (c) => c.kind === "ticket" && c.dependsOn.includes(ticket.id) && c.prNumber !== null && c.status !== "merged",
  );
  if (stackedOn) return false;
  const project = await projectFor(projectId);
  const client = vcs(project.repoFullName, (await credentialsForProject(project)).repoToken);
  const closed = await client
    .closePullRequest(
      pull.number,
      `Closed without merging: this conflicts with \`${pull.baseBranch}\` in a way the review could not resolve in ${maxReviews} goes. ` +
        `${ticket.key} is being rebuilt on the current code in a new pull request; the branch \`${ticket.branchName}\` is kept for reference.`,
    )
    .then(() => true, () => false);
  if (!closed) return false;
  await addNote(
    projectId,
    ticket.id,
    `${REBUILT_NOTE} The previous attempt is pull request #${pull.number}, on the branch ${ticket.branchName}: fetch it and read its diff ` +
      `against ${pull.baseBranch} (git fetch origin ${ticket.branchName} && git diff origin/${pull.baseBranch}...FETCH_HEAD), then make the same ` +
      `change on the current code. Do not merge or copy that branch: ${pull.baseBranch} has moved under it, and what changed there may be why.`,
  );
  await repo.updateTicket(ticket.id, { attempts: 0, reviewedSha: null, reviewedHead: null, stackedOn: null });
  await sendBack(projectId, ticket, `${ticket.key} conflicted with ${pull.baseBranch} beyond what the review could resolve, so it is rebuilt on the current code.`);
  return true;
}

async function resolveConflicts(
  projectId: string,
  ticket: TicketDetail,
  pull: PullRequestDetail,
): Promise<void> {
  const repo = repository();
  const attempt = ticket.attempts + 1;
  const stall = (why: string) =>
    stallTicket(projectId, ticket, conflictReason(ticket.key, pull, why), {
      blocked: true,
      stalledIn: "in_review",
    });

  if (!ticket.branchName) return stall("It has no branch recorded to resolve it on.");
  const project = await projectFor(projectId);
  const maxReviews = await attemptsFor(project.ownerId, "review");
  if (attempt > maxReviews) {
    if (await rebuildOnBase(projectId, ticket, pull, maxReviews)) return;
    const rebuilt = (await noteTexts(projectId, ticket.id)).some((n) => n.includes(REBUILT_NOTE));
    if (rebuilt) {
      // Rebuilt on the current code and in conflict again: the two changes
      // likely want different things, which is the person's to decide.
      return stallTicket(
        projectId,
        ticket,
        `${ticket.key}'s pull request #${pull.number} conflicts with ${pull.baseBranch} again, after the review's ${maxReviews} goes and a rebuild on the current code: ` +
          `it and what changed on ${pull.baseBranch} may want different things. Say in ${ticket.key}'s chat which should win, and it is redone that way.`,
        { blocked: true, stalledIn: "in_review" },
      );
    }
    return stall(`The Reviewer Agent has already had ${maxReviews} goes at this pull request.`);
  }
  const branch = ticket.branchName;

  const creds = await credentialsForProject(project);
  const client = vcs(project.repoFullName, creds.repoToken);
  // A pass counts as an attempt only once the agent has had something to
  // resolve (or, in a runner job, started on it): GitHub being unable to build
  // the pull request is not the code's fault.
  await repo.updateTicket(ticket.id, { reviewedHead: pull.headSha });
  const countAttempt = () => repo.updateTicket(ticket.id, { attempts: attempt });

  const changedFiles = await client
    .compare(pull.baseBranch, branch)
    .then((c) => c.files)
    .catch(() => []);
  const review = {
    baseBranch: pull.baseBranch,
    changedFiles,
    checks: [],
    attempt,
    maxAttempts: maxReviews,
  };
  const notes = await noteTexts(projectId, ticket.id);

  const run = startRun(projectId, "reviewer", {
    ...(await runTargetFor(projectId, "reviewer")),
    epicId: ticket.epicId,
    ticketId: ticket.id,
    budget: await inProcessBudget(project.ownerId, ticket),
  });

  // In GitHub Actions the workflow merges the base in before the agent
  // starts, and the run's result is recorded as the merge when it lands.
  const cli = await cliAgentFor(projectId, "in_review");
  if (cli) {
    await countAttempt();
    await startJobRun({
      projectId,
      ticket,
      mode: "fix",
      agent: cli,
      from: branch,
      merge: pull.baseBranch,
      prompt: cliPrompt(cli, "fix", ticket, { ...review, conflicts: [] }, notes),
      run,
      stalledIn: "in_review",
    });
    return;
  }

  const checkout = await openCheckout({
    projectId,
    repoFullName: project.repoFullName,
    fromBranch: branch,
    newBranch: null,
    ticket,
    ctx: run.ctx,
    repoToken: creds.repoToken,
    e2bKey: creds.e2bKey,
    e2bFallbackUserId: creds.e2bFallbackUserId,
  }).catch((e: unknown) => e as Error);

  if (checkout instanceof Error) {
    await stallTicket(projectId, ticket, `Could not open a sandbox: ${checkout.message}`, {
      blocked: false,
      stalledIn: "in_review",
    });
    await run.finish({ ok: false, error: checkout.message, blocked: false, usage: NO_USAGE });
    return;
  }
  if (checkout.sandboxId) await run.attachSandbox(checkout.sandboxId);

  const fail = async (why: string) => {
    await stall(why);
    await run.finish({ ok: false, error: why, blocked: true, usage: NO_USAGE });
  };

  /** Parks the card with a reason that is already the whole sentence. */
  const failWith = async (reason: string) => {
    await stallTicket(projectId, ticket, reason, { blocked: true, stalledIn: "in_review" });
    await run.finish({ ok: false, error: reason, blocked: true, usage: NO_USAGE });
  };

  try {
    // With no real checkout (a board with no GitHub token) there is nothing
    // to merge here: the agent is pointed at the files the pull request
    // changes (or its scope), and GitHub brings the base in.
    const real = checkout.sandboxId !== null;
    let conflicts = changedFiles.length ? changedFiles : ticket.fileScope;
    let conflictHistory: { base: string[]; branch: string[] } | undefined;
    if (real) {
      // The conflict may be only the old commits of a dependency that has
      // since merged: rebuild the branch on the base without them instead of
      // asking the agent to resolve work that is already there.
      if (await rebuildWithoutMerged(checkout, ticket, client, branch, pull.baseBranch)) {
        const after = await client.pullRequest(pull.number);
        await run.finish({ ok: true, value: null, usage: NO_USAGE });
        // CI runs on the new head; a mock GitHub reports nothing, so drive it.
        if (client.name === "mock") {
          launch(
            () => reviewPullRequest(projectId, pull.number, after.headSha),
            `reaction to the rebuilt branch of ${ticket.key}`,
          );
        }
        return;
      }
      const merged = await mergeInBase(checkout.raw, pull.baseBranch);
      if (!merged.ok) {
        // The base never arrived, so nothing here has seen a conflict to
        // resolve. GitHub brings bases into branches for a living: ask it to,
        // exactly as the path with no sandbox does, rather than send a person
        // after a conflict Formic has not even looked at.
        const update = await client.updateBranch(pull.number);
        if (!update.ok) {
          return await failWith(
            unreachableConflictReason(ticket.key, pull, merged.reason, update.reason),
          );
        }
        const after = await client.pullRequest(pull.number);
        await run.finish({ ok: true, value: null, usage: NO_USAGE });
        // The work did not change, so whoever vouched for it — a review's
        // approval — still stands, and CI on the new head decides the merge.
        // That is exactly the reaction a report about the new head gets; a
        // mock GitHub sends none, so the next stage is driven from here.
        if (client.name === "mock") {
          launch(
            () => reviewPullRequest(projectId, pull.number, after.headSha),
            `reaction to the base brought in for ${ticket.key}`,
          );
        }
        return;
      }
      conflicts = merged.conflicts;
      if (conflicts.length > 0) conflictHistory = await historyOf(checkout.raw, conflicts);
    }

    let resolved: ReviewVerdict | null = null;
    let usage = NO_USAGE;
    if (conflicts.length > 0) {
      const outcome = await (await agentFor(projectId, "reviewer")).review(run.ctx, {
        task: taskFor(ticket, notes),
        // The conflicted files are the job, whatever the ticket's scope says.
        workspace: scopedWorkspace(checkout.raw, [...ticket.fileScope, ...conflicts]),
        ...review,
        conflicts,
        ...(conflictHistory ? { conflictHistory } : {}),
      });
      if (!outcome.ok) {
        await stallTicket(projectId, ticket, outcome.error, { blocked: outcome.blocked, stalledIn: "in_review" });
        await run.finish(outcome);
        return;
      }
      if (outcome.value.sendBack) {
        await sendBack(projectId, ticket, outcome.value.sendBack);
        await run.finish(outcome);
        return;
      }
      resolved = outcome.value;
      usage = outcome.usage;
      await countAttempt();
    }
    const said = resolved ? resolved.detail.trim() || resolved.summary : "";

    if (!real) {
      const update = await client.updateBranch(pull.number);
      if (!update.ok) return await fail(said ? `The Reviewer Agent could not resolve it: ${said}` : "");
      const after = await client.pullRequest(pull.number);
      await run.finish({ ok: true, value: null, usage });
      await recordFix(projectId, ticket, pull.number, after.headSha, resolved?.handoff ?? []);
      return;
    }

    const { raw } = checkout;
    const left = await raw.exec(
      `git add -A && git diff --cached HEAD | grep -qE '^\\+(<<<<<<<|\\|\\|\\|\\|\\|\\|\\||>>>>>>>)( |$)'`,
    );
    if (left.exitCode === 0) {
      return await fail(`The Reviewer Agent could not resolve it${said ? `: ${said}` : "."}`);
    }

    // What the base brought is not the agent's change: only the rest is
    // held to the scope.
    const brought = new Set(lines((await raw.exec(`git diff --name-only HEAD...${BASE_REF}`)).stdout));
    const changed = lines((await raw.exec("git diff --cached --name-only HEAD")).stdout);
    const violations = violationsInDiff(
      changed.filter((f) => !brought.has(f)),
      ticket.fileScope,
    );
    if (violations.length > 0) {
      return await fail(
        `Resolving it touched ${violations.slice(0, 5).join(", ")}, outside ${ticket.key}'s file scope. Nothing was pushed.`,
      );
    }

    // Committed with the merge still in progress, so it lands as the merge.
    const pushed = await commitAndPush(checkout, {
      branch,
      subject: `${ticket.key}: bring ${pull.baseBranch} in`,
      body: said || `${pull.baseBranch} merged in cleanly.`,
    });
    if (!pushed.ok) {
      await stallTicket(projectId, ticket, pushed.reason, { blocked: false, stalledIn: "in_review" });
      await run.finish({ ok: false, error: pushed.reason, blocked: false, usage });
      return;
    }

    await run.finish({ ok: true, value: null, usage });
    await recordFix(projectId, ticket, pull.number, pushed.sha, resolved?.handoff ?? []);
  } finally {
    await checkout.dispose();
  }
}

/** How many commits on each side a resolver is told about. */
const HISTORY_COMMITS = 15;
/** Ends each commit in the log historyOf reads; no commit message has it. */
const COMMIT_END = "@@formic-commit-end@@";

/**
 * Why each side changed the conflicted files: the commits on the base and on
 * the branch since they diverged, newest first. The base's are often other
 * tickets, from this board or another on the repository, whose subject and
 * body say what they were for.
 */
async function historyOf(raw: Workspace, files: string[]): Promise<{ base: string[]; branch: string[] }> {
  const paths = files.map(shellQuote).join(" ");
  const read = async (range: string) => {
    const log = await raw.exec(
      `git log --no-merges --max-count=${HISTORY_COMMITS} --format='%h %s%n%b%n${COMMIT_END}' ${range} -- ${paths}`,
    );
    if (log.exitCode !== 0) return [];
    return log.stdout
      .split(COMMIT_END)
      .map((c) => c.trim().slice(0, 1_500))
      .filter(Boolean);
  };
  // One at a time: a sandbox runs one command at a time.
  const base = await read(`HEAD..${BASE_REF}`);
  const branch = await read(`${BASE_REF}..HEAD`);
  return { base, branch };
}

/** Where the base branch is fetched to in a checkout, to merge it from. */
const BASE_REF = "refs/formic/base";

/** How many goes a fetch of the base gets before the column gives up on it. */
const BASE_FETCH_TRIES = 3;
const BASE_FETCH_EVERY_MS = 500;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function lines(text: string): string[] {
  return text.split("\n").map((l) => l.trim()).filter(Boolean);
}

/**
 * Merges `base` into the checkout's branch, leaving any conflicts in place
 * for the agent. The clone is shallow, and a merge needs the history both
 * sides share, so that comes first.
 */
async function mergeInBase(
  raw: Workspace,
  base: string,
): Promise<{ ok: true; conflicts: string[] } | { ok: false; reason: string }> {
  const long = { timeoutMs: 5 * 60 * 1000 };
  // A clone that already has the history refuses --unshallow, which is not a
  // failure worth reporting: the fetch below is what has to work.
  await raw.exec("git fetch -q --unshallow origin", long);

  // A sandbox's network is not the merge. One attempt at a refspec is a thin
  // reed to stop a card on, and a second and third cost seconds where a
  // person costs a day.
  const refspec = `git fetch -q origin ${shellQuote(`+refs/heads/${base}:${BASE_REF}`)}`;
  let fetched = await raw.exec(refspec, long);
  for (let i = 1; i < BASE_FETCH_TRIES && fetched.exitCode !== 0; i++) {
    await new Promise((r) => setTimeout(r, BASE_FETCH_EVERY_MS));
    fetched = await raw.exec(refspec, long);
  }
  if (fetched.exitCode !== 0) {
    return {
      ok: false,
      reason: `Could not fetch ${base}: ${commandFailure(`git fetch exited ${fetched.exitCode}`, fetched)}`,
    };
  }
  const identity = `-c user.name=${shellQuote(AGENT_COMMIT_AUTHOR.name)} -c user.email=${shellQuote(AGENT_COMMIT_AUTHOR.email)}`;
  // diff3 markers carry the common ancestor between the two sides, which is
  // what tells a resolver what each side changed rather than only how each
  // side ended up.
  const merge = await raw.exec(`git ${identity} -c merge.conflictStyle=diff3 merge --no-commit --no-ff ${BASE_REF}`);
  const conflicts = lines((await raw.exec("git diff --name-only --diff-filter=U")).stdout);
  if (merge.exitCode !== 0 && conflicts.length === 0) {
    return {
      ok: false,
      reason: `Could not merge ${base}: ${commandFailure(`git merge exited ${merge.exitCode}`, merge)}`,
    };
  }
  return { ok: true, conflicts };
}

/**
 * The reviewer approved the head it was given. Green CI on exactly that
 * commit merges it. Red CI on it goes straight back to the reviewer, now
 * with the failing logs, to fix: the approval covers the diff, not the build.
 */
export async function approve(
  projectId: string,
  ticket: TicketDetail,
  prNumber: number,
  headSha: string,
  verdict: { summary: string; detail: string; handoff?: string[] },
): Promise<void> {
  const repo = repository();
  // The head was with QA: this is QA passing it, not a second approval.
  const byQa = ticket.qaHead === headSha;
  await repo.updateTicket(ticket.id, {
    ...(byQa ? { qaSha: headSha, qaHead: null } : { reviewedSha: headSha }),
    // The review has answered about this head; a report about it is not a
    // reason to hand the same commit back to it again.
    reviewedHead: null,
    handoff: mergeHandoff(ticket.handoff, verdict.handoff),
  });
  await publish(projectId, {
    type: "run.thought",
    runId: "",
    ticketId: ticket.id,
    kind: "text",
    text: `${byQa ? "QA passed" : "Approved"}: ${verdict.detail.trim() || verdict.summary}`.slice(0, 4_000),
  });

  // Follow-ups and "is done" wait for the merge: approved is not done.

  // Re-read: a push could have landed while it reviewed, and a result could
  // have changed. The lane decides again from what is true now.
  const project = await projectFor(projectId);
  const creds = await credentialsForProject(project);
  const client = vcs(project.repoFullName, creds.repoToken);
  const pull = await client.pullRequest(prNumber);
  if (pull.merged || pull.state === "closed" || pull.headSha !== headSha) return;
  // Approved, and QA has yet to test it: QA goes next, queued behind this
  // lane, whatever CI says. The merge is decided once it has answered.
  if (!byQa && (await qaOwed(projectId, ticket, pull, client))) {
    launch(() => reviewPullRequest(projectId, prNumber, headSha), `QA for ${ticket.key}`);
    return;
  }
  const checks = await client.checksFor(headSha);
  if (await ciPending(client, checks, pull.baseBranch)) return;
  const red = failing(checks);
  if (red.length > 0 && ticket.reviewedSha === headSha) {
    // Approved again, unchanged, on a commit whose CI is still red: another
    // review would approve it again and spend the person's usage doing so
    // (four quick fix runs in a row on a test the agent cannot fix). The
    // person decides: re-run the check, or give the reviews another go.
    const logs: FailingCheck[] = [];
    for (const check of red) {
      const log = await client.checkLog(check.id).catch(() => null);
      if (log) logs.push(log);
    }
    const fresh = await repo.ticketDetail(ticket.id);
    if (!fresh || fresh.status === "merged") return;
    // A green re-run, or green CI on the base brought in, merges it from
    // react(): an approved head with green CI merges whatever the card says.
    const retry = await retryBeforeStopping(projectId, fresh, client, pull);
    if (retry === "updating" || retry === "rerun") return;
    await stallTicket(projectId, fresh, ceilingReason(fresh, pull, red, fresh.attempts, logs, retry === "spent"), { blocked: true, stalledIn: "in_review" });
    return;
  }
  if (red.length > 0) {
    // CI failed while it read the diff, and that report was not a reason to
    // start a second reviewer alongside the first. Now it is: queued behind
    // this lane, it reviews the same head again with the logs in hand, under
    // the same ceiling as every other review.
    launch(
      () => reviewPullRequest(projectId, prNumber, headSha),
      `fix of red CI for ${ticket.key}`,
    );
    return;
  }
  const fresh = await repo.ticketDetail(ticket.id);
  if (!fresh || fresh.status === "merged") return;
  await inRepoMergeLane(projectId, () => mergeTicket(projectId, fresh, prNumber), laneBusy);
}

/**
 * The reviewer pushed a fix. It vouches for that commit, so green CI on it
 * merges without another review; red CI on it is reviewed again.
 */
export async function recordFix(
  projectId: string,
  ticket: TicketDetail,
  prNumber: number,
  sha: string,
  handoff: string[],
): Promise<void> {
  await repository().updateTicket(ticket.id, {
    reviewedSha: sha,
    // QA pushed it (the one test its brief allows): it vouches for it too.
    ...(ticket.qaHead ? { qaSha: sha, qaHead: null } : {}),
    // It vouched for this one with a fix of its own, so it is no longer a
    // commit a report can hand to it as an unread review.
    reviewedHead: null,
    handoff: mergeHandoff(ticket.handoff, handoff),
  });
  await publish(projectId, {
    type: "ci.status",
    ticketId: ticket.id,
    prNumber,
    state: "pending",
    checkName: null,
  });

  // A mock GitHub sends no webhook for the new head, so drive the next
  // stage directly, as opening the pull request does.
  const project = await projectFor(projectId);
  const creds = await credentialsForProject(project);
  const client = vcs(project.repoFullName, creds.repoToken);
  const pull = client.name === "mock" ? await client.pullRequest(prNumber).catch(() => null) : null;
  if (pull) {
    await repository().updateTicket(ticket.id, { reviewedSha: pull.headSha, ...(ticket.qaHead ? { qaSha: pull.headSha } : {}) });
    launch(
      () => reviewPullRequest(projectId, prNumber, pull.headSha),
      `mock review for ${ticket.key}`,
    );
  }
}

/**
 * The change misses the ticket. The reason goes on the ticket as a note,
 * which briefs every later run of it, and the Coder Agent takes it again on
 * the same pull request.
 */
export async function sendBack(
  projectId: string,
  ticket: TicketDetail,
  reason: string,
): Promise<void> {
  await addNote(projectId, ticket.id, `Sent back by ${ticket.qaHead ? "QA" : "review"}: ${reason}`);
  // Running from here, not from when the Coder Agent gets going: a CI
  // result arriving in between would otherwise review the same head again.
  // Back to writing code, it claims its files like any start: while another
  // ticket on the repository is writing them, it waits its turn.
  const repo = repository();
  const write = (status: "running" | "queued") =>
    repo.updateTicket(ticket.id, { reviewedSha: null, reviewedHead: null, qaHead: null, qaSha: null, status });
  const card = await repo.cardById(ticket.id);
  const { status, reason: waitReason } = card
    ? await claimOrQueue(projectId, card, write)
    : (await write("running"), { status: "running", reason: null });
  if (status === "queued") {
    await publish(projectId, {
      type: "card.status",
      cardId: ticket.id,
      kind: "ticket",
      status: "queued",
      stalledIn: null,
      stage: card?.stage ?? ticket.stage,
      blockedReason: waitReason,
    });
    return;
  }
  launch(() => runCoderAgent(projectId, ticket.id), `coder agent for ${ticket.key}, sent back`);
}

/**
 * The review's fix needs `files` a running ticket holds. Nothing is pushed:
 * the ticket asks for them (scopeRequest) and goes through the same
 * claim-or-queue as a send-back, so it waits while they are held and is
 * reviewed again with them (see reviewWithFiles) once they are free.
 */
export async function waitForFiles(projectId: string, ticket: TicketDetail, files: string[]): Promise<void> {
  const requested = normalizeScope(files);
  const repo = repository();
  await repo.updateTicket(ticket.id, { scopeRequest: requested });
  const card = await repo.cardById(ticket.id);
  const wanted = card && { ...card, fileScope: normalizeScope([...card.fileScope, ...requested]) };
  const write = (status: "running" | "queued") =>
    repo.updateTicket(ticket.id, { reviewedSha: null, reviewedHead: null, qaHead: null, qaSha: null, status });
  const { status, reason } = wanted
    ? await claimOrQueue(projectId, wanted, write)
    : (await write("running"), { status: "running" as const, reason: null });
  if (status === "queued") {
    await publish(projectId, {
      type: "card.status",
      cardId: ticket.id,
      kind: "ticket",
      status: "queued",
      stalledIn: null,
      stage: card?.stage ?? ticket.stage,
      blockedReason: reason,
    });
    return;
  }
  await reviewWithFiles(projectId, ticket.id);
}

/** Whether a ticket in the queue is a review waiting on files, not a Coder Agent run. */
export function waitsForReviewFiles(ticket: Pick<TicketDetail, "scopeRequest" | "prNumber" | "stage">): boolean {
  return ticket.scopeRequest.length > 0 && !!ticket.prNumber && ticket.stage >= 6;
}

/** The files a waiting review asked for are free: take them into the scope and review again. */
export async function reviewWithFiles(projectId: string, ticketId: string): Promise<void> {
  const repo = repository();
  const ticket = await repo.ticketDetail(ticketId);
  if (!ticket?.prNumber) return;
  const asked = ticket.scopeRequest;
  await repo.updateTicket(ticket.id, { scopeRequest: [], status: "review" });
  if (asked.length > 0 && !(await widenScope(projectId, ticket, asked))) {
    // Taken by another ticket after all: wait again.
    await waitForFiles(projectId, ticket, asked);
    return;
  }
  const project = await projectFor(projectId);
  const pull = await vcs(project.repoFullName, (await credentialsForProject(project)).repoToken).pullRequest(
    ticket.prNumber,
  );
  await reviewPullRequest(projectId, ticket.prNumber, pull.headSha);
}

/** Steps outside the repository, from every run of the ticket, once each. */
function mergeHandoff(had: string[], more: string[] = []): string[] {
  return [...new Set([...had, ...more])];
}
