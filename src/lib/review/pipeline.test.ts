import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { approve, BATCH_CI_LIMIT_MS, closeAlreadyDone, markMergedExternally, resetPullRequestSweep, reviewPullRequest, updateFromMain } from "./pipeline";
import { resetMergeLanes } from "./lane";
import { repository } from "@/lib/db";
import { subscribe } from "@/lib/events/bus";
import type { FormicEvent } from "@/lib/domain/events";
import { MockVcsClient, resetVcs, setVcs } from "@/lib/vcs";
import { setCheckoutFactory } from "@/lib/coder/checkout";
import { MemoryWorkspace, scopedWorkspace, type Workspace } from "@/lib/sandbox/workspace";
import { resetAgents, setAgents } from "@/lib/agents/registry";
import { settleLaunched } from "@/lib/agents/pipeline";

/**
 * The merge gate: what happens to an approved pull request with auto-merge
 * off, when it is merged, and when a merge Formic attempts fails. On the
 * in-memory store and a mock GitHub.
 */

const PROJECT = "project_default";
const REPO = "acme/widgets";

let vcs: MockVcsClient;

beforeEach(() => {
  (globalThis as { __formicMemoryStore?: unknown }).__formicMemoryStore = undefined;
  MockVcsClient.reset();
  resetMergeLanes();
  resetVcs();
  resetPullRequestSweep();
  vcs = new MockVcsClient(REPO);
  setVcs(vcs);
});

/** An approved ticket in review with green CI, and one ticket waiting on it. */
async function seedApproved(autoMerge: boolean) {
  const repo = repository();
  (await repo.projectById(PROJECT))!.autoMerge = autoMerge;
  const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
  const base = {
    epicId: epic.id,
    description: "d",
    acceptanceCriteria: ["c"],
    fileScope: ["src"],
    storyPoints: 3,
    position: 1,
  };
  const [ticket, dependent] = await repo.createTickets([
    { ...base, key: "T-1", title: "First", dependsOnKeys: [] },
    { ...base, key: "T-2", title: "Second", dependsOnKeys: ["T-1"] },
  ]);
  const pull = await vcs.openPullRequest({ headBranch: "t-1", baseBranch: "main", title: "T-1", body: "" });
  const headSha = MockVcsClient.setChecks(pull.number, "success");
  await repo.updateTicket(ticket!.id, {
    status: "review",
    stage: 6,
    prNumber: pull.number,
    reviewedSha: headSha,
  });
  return { ticketId: ticket!.id, dependentId: dependent!.id, prNumber: pull.number, headSha };
}

function collectEvents() {
  const events: FormicEvent[] = [];
  subscribe(PROJECT, (e) => events.push(e.event));
  return events;
}

describe("the manual-merge gate", () => {
  it("leaves an approved pull request unmerged and shows the Merging stage", async () => {
    const { ticketId, prNumber, headSha } = await seedApproved(false);
    const events = collectEvents();

    await reviewPullRequest(PROJECT, prNumber, headSha);

    expect((await vcs.pullRequest(prNumber)).merged).toBe(false);
    const ticket = (await repository().ticketDetail(ticketId))!;
    expect(ticket.status).toBe("review");
    expect(ticket.stage).toBe(7);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "card.status", cardId: ticketId, status: "review", stage: 7 }),
    );
  });

  it("merges, marks the ticket merged and releases dependents once a person merges", async () => {
    const { ticketId, dependentId, prNumber, headSha } = await seedApproved(false);
    await reviewPullRequest(PROJECT, prNumber, headSha);
    expect((await repository().ticketDetail(dependentId))!.status).toBe("waiting");

    MockVcsClient.setPull(prNumber, { merged: true, state: "closed" });
    await markMergedExternally(PROJECT, prNumber);

    const ticket = (await repository().ticketDetail(ticketId))!;
    expect(ticket.status).toBe("merged");
    expect((await repository().cardById(ticketId))!.mergePoints).toBeGreaterThan(0);
    expect((await repository().ticketDetail(dependentId))!.status).toBe("ready");
  });

  it("merges by itself when auto-merge is on", async () => {
    const { ticketId, prNumber, headSha } = await seedApproved(true);

    await reviewPullRequest(PROJECT, prNumber, headSha);

    expect((await vcs.pullRequest(prNumber)).merged).toBe(true);
    expect((await repository().ticketDetail(ticketId))!.status).toBe("merged");
  });
});

describe("a repository with no CI", () => {
  it("merges an approved pull request that has no checks to wait for", async () => {
    const { ticketId, prNumber } = await seedApproved(true);
    const headSha = MockVcsClient.withoutCi(prNumber);

    await reviewPullRequest(PROJECT, prNumber, headSha);

    expect((await vcs.pullRequest(prNumber)).merged).toBe(true);
    expect((await repository().ticketDetail(ticketId))!.status).toBe("merged");
  });

  it("still waits when the repository has CI that has not reported yet", async () => {
    const { ticketId, prNumber, headSha } = await seedApproved(true);
    (await vcs.pullRequest(prNumber) as { checks?: unknown[] }).checks = [];

    await reviewPullRequest(PROJECT, prNumber, headSha);

    expect((await vcs.pullRequest(prNumber)).merged).toBe(false);
    expect((await repository().ticketDetail(ticketId))!.status).toBe("review");
  });
});

describe("approval arriving after the last CI report", () => {
  const verdict = { summary: "ok", detail: "ok" };
  async function approveHead(prNumber: number, ticketId: string, headSha: string) {
    // Approval is not yet recorded: the reviewer finishes after every report.
    await repository().updateTicket(ticketId, { reviewedSha: null });
    await approve(PROJECT, (await repository().ticketDetail(ticketId))!, prNumber, headSha, verdict);
  }

  it("merges on approval when the repository runs no CI, with no report to come", async () => {
    const { ticketId, prNumber } = await seedApproved(true);
    const headSha = MockVcsClient.withoutCi(prNumber);

    await approveHead(prNumber, ticketId, headSha);

    expect((await vcs.pullRequest(prNumber)).merged).toBe(true);
    expect((await repository().ticketDetail(ticketId))!.status).toBe("merged");
  });

  it("does not merge on approval while checks are still running", async () => {
    const { ticketId, prNumber, headSha } = await seedApproved(true);
    (await vcs.pullRequest(prNumber) as { checks?: unknown[] }).checks = [
      { name: "ci", status: "in_progress", conclusion: null },
    ];

    await approveHead(prNumber, ticketId, headSha);

    expect((await vcs.pullRequest(prNumber)).merged).toBe(false);
  });

  it("stops at the review ceiling with a note that says what failed", async () => {
    const { ticketId, prNumber } = await seedApproved(true);
    await repository().updateTicket(ticketId, { reviewedSha: null, attempts: 50, branchName: "t-1" });
    MockVcsClient.setChecks(prNumber, "failure");

    await reviewPullRequest(PROJECT, prNumber, (await vcs.pullRequest(prNumber)).headSha);

    const [first, ...rest] = ((await repository().ticketDetail(ticketId))!.blockedReason ?? "").split("\n");
    expect(first!.startsWith("Out of reviews")).toBe(true);
    expect(first).toContain(`pull request #${prNumber}`);
    const description = rest.join("\n");
    expect(description).toContain("expected 3, received 2");
    expect(description).toContain("src/lib/example.ts:12");
    expect(description).toContain('say "resume"');
    expect(description).not.toContain("This needs a human");
  });

  it("does not merge on approval when a check has failed", async () => {
    const { ticketId, prNumber } = await seedApproved(true);
    const headSha = MockVcsClient.setChecks(prNumber, "failure");

    await approveHead(prNumber, ticketId, headSha);

    expect((await vcs.pullRequest(prNumber)).merged).toBe(false);
  });
});

describe("follow-ups and \"is done\"", () => {
  const verdict = { summary: "ok", detail: "ok" };
  const notices = async () => (await repository().assistantMessages(PROJECT)).messages.filter((m) => m.kind === "notice");

  it("says nothing when the Reviewer approves, and tells the person once the pull request merges", async () => {
    const { ticketId, prNumber, headSha } = await seedApproved(true);
    // Still running: the approval cannot merge it yet.
    (await vcs.pullRequest(prNumber) as { checks?: unknown[] }).checks = [
      { name: "ci", status: "in_progress", conclusion: null },
    ];
    await repository().updateTicket(ticketId, {
      reviewedSha: null,
      followUps: [{ title: "Polish the copy", why: "Nice to have.", points: 1, need: "nice", outcome: { kind: "pending" } }],
    });

    await approve(PROJECT, (await repository().ticketDetail(ticketId))!, prNumber, headSha, verdict);
    expect((await vcs.pullRequest(prNumber)).merged).toBe(false);
    expect(await notices()).toEqual([]);

    MockVcsClient.setPull(prNumber, { merged: true, state: "closed" });
    await markMergedExternally(PROJECT, prNumber);
    const [done, ...rest] = await notices();
    expect(rest).toEqual([]);
    expect(done!.content).toContain("T-1 · First is done.");
    expect(done!.proposals.map((p) => p.summary)).toEqual(["Add ticket: Polish the copy (1 pt)"]);
  });
});

describe("an approval of a commit whose CI is red", () => {
  const verdict = { summary: "Approved", detail: "Looks right." };

  it("reviews once more the first time, then stops for the person when the same commit is approved again", async () => {
    const { ticketId, prNumber } = await seedApproved(true);
    const headSha = MockVcsClient.setChecks(prNumber, "failure");
    await repository().updateTicket(ticketId, { reviewedSha: null });

    await approve(PROJECT, (await repository().ticketDetail(ticketId))!, prNumber, headSha, verdict);
    expect((await repository().ticketDetail(ticketId))!.status).not.toBe("blocked");

    // The second review approved the same commit, changing nothing.
    await settleLaunched();
    await repository().updateTicket(ticketId, { status: "review", blockedReason: null, reviewedSha: headSha });
    await approve(PROJECT, (await repository().ticketDetail(ticketId))!, prNumber, headSha, verdict);
    const ticket = (await repository().ticketDetail(ticketId))!;
    expect(ticket.status).toBe("blocked");
    expect(ticket.blockedReason).toContain("fails on the approved commit");
    expect((await vcs.pullRequest(prNumber)).merged).toBe(false);
  });

  it("runs the red check again once before it stops anyone, and a green run merges it", async () => {
    const { ticketId, prNumber } = await seedApproved(true);
    const headSha = MockVcsClient.setChecks(prNumber, "failure");
    const pull = await vcs.pullRequest(prNumber);
    (await vcs.checksFor(headSha))[0]!.detailsUrl = `https://github.com/${REPO}/actions/runs/91/job/1`;
    const run = { name: "CI", sha: headSha, status: "completed", conclusion: "failure", attempt: 1, startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", url: `https://github.com/${REPO}/actions/runs/91` };
    MockVcsClient.runner().branchRuns.set(pull.headBranch, [run]);
    await repository().updateTicket(ticketId, { reviewedSha: headSha });

    // Approved again, unchanged, on red CI: the board re-runs it rather than ask.
    await approve(PROJECT, (await repository().ticketDetail(ticketId))!, prNumber, headSha, verdict);
    expect(MockVcsClient.runner().reruns).toEqual([91]);
    expect((await repository().ticketDetail(ticketId))!.status).not.toBe("blocked");

    // Red again on the second attempt: now it stops, saying the board tried.
    run.attempt = 2;
    await approve(PROJECT, (await repository().ticketDetail(ticketId))!, prNumber, headSha, verdict);
    expect(MockVcsClient.runner().reruns).toEqual([91]);
    const blocked = (await repository().ticketDetail(ticketId))!;
    expect(blocked.status).toBe("blocked");
    expect(blocked.blockedReason).toContain("again after the board ran it a second time");
  });
});

describe("a merge that fails", () => {
  it("rolls the ticket back with the reason, awarding nothing and releasing nothing", async () => {
    const { ticketId, dependentId, prNumber, headSha } = await seedApproved(true);
    vcs.merge = async () => ({ ok: false, reason: "Required review missing.", conflict: false });
    const events = collectEvents();

    await reviewPullRequest(PROJECT, prNumber, headSha);

    const ticket = (await repository().ticketDetail(ticketId))!;
    expect(ticket.status).toBe("blocked");
    expect(ticket.stage).toBe(6);
    expect(ticket.blockedReason).toContain("Required review missing.");
    expect((await repository().cardById(ticketId))!.mergePoints ?? null).toBeNull();
    expect((await repository().ticketDetail(dependentId))!.status).toBe("waiting");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "card.status",
        cardId: ticketId,
        blockedReason: expect.stringContaining("Required review missing."),
      }),
    );
  });
});

describe("the merge slot", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** `count` approved tickets in review, green on their own heads, every one behind its base. */
  async function seedQueue(count: number) {
    const repo = repository();
    (await repo.projectById(PROJECT))!.autoMerge = true;
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const created = await repo.createTickets(
      Array.from({ length: count }, (_, i) => ({
        epicId: epic.id,
        key: `T-${i + 1}`,
        title: `Ticket ${i + 1}`,
        description: "d",
        acceptanceCriteria: ["c"],
        fileScope: [`src/${i}`],
        storyPoints: 3,
        position: i + 1,
        dependsOnKeys: [],
      })),
    );
    const queue = [];
    for (const [i, ticket] of created.entries()) {
      const pull = await vcs.openPullRequest({ headBranch: `t-${i + 1}`, baseBranch: "main", title: `T-${i + 1}`, body: "" });
      const headSha = MockVcsClient.setChecks(pull.number, "success");
      MockVcsClient.behindBase(pull.number);
      await repo.updateTicket(ticket!.id, { status: "review", stage: 6, prNumber: pull.number, reviewedSha: headSha });
      queue.push({ ticketId: ticket!.id, prNumber: pull.number, headSha });
    }
    return queue;
  }

  const head = async (prNumber: number) => (await vcs.pullRequest(prNumber)).headSha;

  it("lets one pull request bring the base in while the rest wait on their own heads", async () => {
    const [first, second, third] = await seedQueue(3);

    for (const q of [first!, second!, third!]) await reviewPullRequest(PROJECT, q.prNumber, q.headSha);

    expect(await head(first!.prNumber)).not.toBe(first!.headSha);
    expect(await head(second!.prNumber)).toBe(second!.headSha);
    expect(await head(third!.prNumber)).toBe(third!.headSha);
    for (const q of [first!, second!, third!]) {
      expect((await vcs.pullRequest(q.prNumber)).merged).toBe(false);
    }
  });

  it("merges the one in the slot once CI passes on its new head, then the next one takes its turn", async () => {
    const [first, second, third] = await seedQueue(3);
    for (const q of [first!, second!, third!]) await reviewPullRequest(PROJECT, q.prNumber, q.headSha);

    const moved = MockVcsClient.setChecks(first!.prNumber, "success");
    await reviewPullRequest(PROJECT, first!.prNumber, moved);

    expect((await vcs.pullRequest(first!.prNumber)).merged).toBe(true);
    expect((await repository().ticketDetail(first!.ticketId))!.status).toBe("merged");
    // The approval carried across the base it brought in: no second review.
    expect((await repository().ticketDetail(first!.ticketId))!.reviewedSha).toBe(moved);
    // Letting go starts the next in line, and only one of them.
    await vi.waitFor(async () => {
      const heads = [await head(second!.prNumber), await head(third!.prNumber)];
      expect(heads.filter((h, i) => h !== [second!, third!][i]!.headSha)).toHaveLength(1);
    });
    await new Promise((r) => setTimeout(r, 50));
    const heads = [await head(second!.prNumber), await head(third!.prNumber)];
    expect(heads.filter((h, i) => h !== [second!, third!][i]!.headSha)).toHaveLength(1);
  });

  it("lets go when CI goes red on the head it brought the base into", async () => {
    const [first, second] = await seedQueue(2);
    await reviewPullRequest(PROJECT, first!.prNumber, first!.headSha);
    await reviewPullRequest(PROJECT, second!.prNumber, second!.headSha);
    expect(await head(second!.prNumber)).toBe(second!.headSha);

    const red = MockVcsClient.setChecks(first!.prNumber, "failure");
    await reviewPullRequest(PROJECT, first!.prNumber, red, { startReview: false });
    await reviewPullRequest(PROJECT, second!.prNumber, second!.headSha);

    expect((await vcs.pullRequest(first!.prNumber)).merged).toBe(false);
    expect(await head(second!.prNumber)).not.toBe(second!.headSha);
  });

  it("lets the next one in once a holder that never hears back lapses", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const [first, second] = await seedQueue(2);
    await reviewPullRequest(PROJECT, first!.prNumber, first!.headSha);
    await reviewPullRequest(PROJECT, second!.prNumber, second!.headSha);
    expect(await head(second!.prNumber)).toBe(second!.headSha);

    vi.setSystemTime(Date.now() + 21 * 60 * 1000);
    await reviewPullRequest(PROJECT, second!.prNumber, second!.headSha);

    expect(await head(second!.prNumber)).not.toBe(second!.headSha);
  });

  it("does not wait on a holder that merged where the board did not see it", async () => {
    const [first, second] = await seedQueue(2);
    await reviewPullRequest(PROJECT, first!.prNumber, first!.headSha);
    MockVcsClient.setPull(first!.prNumber, { merged: true, state: "closed" });
    await markMergedExternally(PROJECT, first!.prNumber);

    await reviewPullRequest(PROJECT, second!.prNumber, second!.headSha);

    expect(await head(second!.prNumber)).not.toBe(second!.headSha);
  });
});

describe("merge batches", () => {
  const BATCH = "formic-staging/merge-batch-main";

  /** `count` approved, green tickets in review, behind a target Formic can see the head of. */
  async function seedApproved(count: number) {
    await vcs.moveBranch("main", "base-0");
    const repo = repository();
    (await repo.projectById(PROJECT))!.autoMerge = true;
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const created = await repo.createTickets(
      Array.from({ length: count }, (_, i) => ({
        epicId: epic.id,
        key: `T-${i + 1}`,
        title: `Ticket ${i + 1}`,
        description: "d",
        acceptanceCriteria: ["c"],
        fileScope: [`src/${i}`],
        storyPoints: 3,
        position: i + 1,
        dependsOnKeys: [],
      })),
    );
    const queue = [];
    for (const [i, ticket] of created.entries()) {
      const pull = await vcs.openPullRequest({ headBranch: `t-${i + 1}`, baseBranch: "main", title: `T-${i + 1}`, body: "" });
      const headSha = MockVcsClient.setChecks(pull.number, "success");
      MockVcsClient.behindBase(pull.number);
      await repo.updateTicket(ticket!.id, { status: "review", stage: 6, prNumber: pull.number, reviewedSha: headSha });
      queue.push({ ticketId: ticket!.id, prNumber: pull.number, headSha });
    }
    return queue;
  }

  const merged = async (prNumber: number) => (await vcs.pullRequest(prNumber)).merged;

  it("tests the waiting pull requests together on a branch of their own, moving none of their heads", async () => {
    const queue = await seedApproved(3);

    await reviewPullRequest(PROJECT, queue[0]!.prNumber, queue[0]!.headSha);

    const batch = await vcs.findPullRequest(BATCH);
    expect(batch).not.toBeNull();
    expect(batch!.baseBranch).toBe("main");
    expect((await vcs.pullRequest(batch!.number)).title).toBe("Merge batch: T-1, T-2, T-3");
    for (const q of queue) {
      expect((await vcs.pullRequest(q.prNumber)).headSha).toBe(q.headSha);
      expect(await merged(q.prNumber)).toBe(false);
    }
  });

  it("lands every pull request in it, in order, once CI passes on the batch", async () => {
    const queue = await seedApproved(3);
    await reviewPullRequest(PROJECT, queue[0]!.prNumber, queue[0]!.headSha);
    const batch = (await vcs.findPullRequest(BATCH))!;

    await reviewPullRequest(PROJECT, batch.number, MockVcsClient.setChecks(batch.number, "success"));

    for (const q of queue) {
      expect(await merged(q.prNumber)).toBe(true);
      expect((await repository().ticketDetail(q.ticketId))!.status).toBe("merged");
    }
    expect((await vcs.pullRequest(batch.number)).state).toBe("closed");
    expect((await vcs.pullRequest(batch.number)).merged).toBe(false);
  });

  it("sends each back to merging alone when CI fails on the batch, landing none of them", async () => {
    const queue = await seedApproved(3);
    await reviewPullRequest(PROJECT, queue[0]!.prNumber, queue[0]!.headSha);
    const batch = (await vcs.findPullRequest(BATCH))!;

    await reviewPullRequest(PROJECT, batch.number, MockVcsClient.setChecks(batch.number, "failure"));

    expect((await vcs.pullRequest(batch.number)).state).toBe("closed");
    for (const q of queue) expect(await merged(q.prNumber)).toBe(false);
    // The first goes on alone: it brings the base in and waits on its own CI.
    expect((await vcs.pullRequest(queue[0]!.prNumber)).headSha).not.toBe(queue[0]!.headSha);
    // And none of them joins another batch on the head that failed.
    await vi.waitFor(async () => expect(await vcs.findPullRequest(BATCH)).toBeNull());
  });

  it("gives the batch up when its CI is cancelled, so the queue goes on without it", async () => {
    const queue = await seedApproved(3);
    await reviewPullRequest(PROJECT, queue[0]!.prNumber, queue[0]!.headSha);
    const batch = (await vcs.findPullRequest(BATCH))!;

    await reviewPullRequest(PROJECT, batch.number, MockVcsClient.setChecks(batch.number, "cancelled"));

    expect((await vcs.pullRequest(batch.number)).state).toBe("closed");
    for (const q of queue) expect(await merged(q.prNumber)).toBe(false);
    expect((await vcs.pullRequest(queue[0]!.prNumber)).headSha).not.toBe(queue[0]!.headSha);
    await vi.waitFor(async () => expect(await vcs.findPullRequest(BATCH)).toBeNull());
  });

  it("gives the batch up when its CI has not finished in time", async () => {
    const queue = await seedApproved(3);
    await reviewPullRequest(PROJECT, queue[0]!.prNumber, queue[0]!.headSha);
    const batch = (await vcs.findPullRequest(BATCH))!;

    // Still running: it waits.
    MockVcsClient.checksRunning(batch.number);
    await reviewPullRequest(PROJECT, queue[0]!.prNumber, queue[0]!.headSha);
    expect((await vcs.pullRequest(batch.number)).state).toBe("open");

    const later = Date.now() + BATCH_CI_LIMIT_MS + 60_000;
    const now = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      await reviewPullRequest(PROJECT, queue[0]!.prNumber, queue[0]!.headSha);
    } finally {
      now.mockRestore();
    }

    expect((await vcs.pullRequest(batch.number)).state).toBe("closed");
    for (const q of queue) expect(await merged(q.prNumber)).toBe(false);
    expect((await vcs.pullRequest(queue[0]!.prNumber)).headSha).not.toBe(queue[0]!.headSha);
  });

  it("leaves out one that conflicts with the rest", async () => {
    const queue = await seedApproved(3);
    MockVcsClient.conflictOn(BATCH, queue[1]!.headSha);

    await reviewPullRequest(PROJECT, queue[0]!.prNumber, queue[0]!.headSha);

    const batch = (await vcs.findPullRequest(BATCH))!;
    expect((await vcs.pullRequest(batch.number)).title).toBe("Merge batch: T-1, T-3");
  });

  it("gives the batch up when one of its pull requests changes before it lands", async () => {
    const queue = await seedApproved(3);
    await reviewPullRequest(PROJECT, queue[0]!.prNumber, queue[0]!.headSha);
    const batch = (await vcs.findPullRequest(BATCH))!;
    MockVcsClient.bringBaseIn(queue[1]!.prNumber);

    await reviewPullRequest(PROJECT, batch.number, MockVcsClient.setChecks(batch.number, "success"));

    expect((await vcs.pullRequest(batch.number)).state).toBe("closed");
    expect(await merged(queue[1]!.prNumber)).toBe(false);
    expect(await merged(queue[2]!.prNumber)).toBe(false);
  });

  it("stops landing when the target moves under it", async () => {
    const queue = await seedApproved(2);
    await reviewPullRequest(PROJECT, queue[0]!.prNumber, queue[0]!.headSha);
    const batch = (await vcs.findPullRequest(BATCH))!;
    await vcs.moveBranch("main", "someone-elses-push");

    await reviewPullRequest(PROJECT, batch.number, MockVcsClient.setChecks(batch.number, "success"));

    expect((await vcs.pullRequest(batch.number)).state).toBe("closed");
    expect(await merged(queue[1]!.prNumber)).toBe(false);
  });

  it("merges alone when nothing else is waiting", async () => {
    const [only] = await seedApproved(1);

    await reviewPullRequest(PROJECT, only!.prNumber, only!.headSha);

    expect(await vcs.findPullRequest(BATCH)).toBeNull();
    expect((await vcs.pullRequest(only!.prNumber)).headSha).not.toBe(only!.headSha);
  });
});

describe("closeAlreadyDone", () => {
  /** A ticket already in progress with an open pull request, in the given state. */
  async function seedTicketWithPull(pullState: { merged: boolean; state: "open" | "closed" }) {
    const repo = repository();
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const [ticket] = await repo.createTickets([
      {
        epicId: epic.id,
        key: "T-1",
        title: "T",
        description: "d",
        acceptanceCriteria: ["c"],
        fileScope: ["src"],
        storyPoints: 3,
        position: 1,
        dependsOnKeys: [],
      },
    ]);
    const pull = await vcs.openPullRequest({ headBranch: "t-1", baseBranch: "main", title: "T", body: "" });
    await repo.updateTicket(ticket!.id, { status: "running", stage: 3, prNumber: pull.number });
    MockVcsClient.setPull(pull.number, pullState);
    return { ticketId: ticket!.id };
  }

  it("marks the ticket merged when its open pull request was already merged", async () => {
    const { ticketId } = await seedTicketWithPull({ merged: true, state: "closed" });
    const ticket = (await repository().ticketDetail(ticketId))!;

    await closeAlreadyDone(PROJECT, ticket, { summary: "already there", detail: "found in place" });

    expect((await repository().ticketDetail(ticketId))!.status).toBe("merged");
  });

  it("blocks the ticket when its pull request was closed without merging", async () => {
    const { ticketId } = await seedTicketWithPull({ merged: false, state: "closed" });
    const ticket = (await repository().ticketDetail(ticketId))!;

    await closeAlreadyDone(PROJECT, ticket, { summary: "already there", detail: "found in place" });

    const after = (await repository().ticketDetail(ticketId))!;
    expect(after.status).toBe("blocked");
    expect(after.blockedReason).toContain("closed without merging");
  });
  it("runs a red check again once, rather than send the unchanged head back for it", async () => {
    // A check that failed on its own (a network stall in npm ci) stays red on
    // a head nobody changes: review sent the ticket back for it, the coder
    // found nothing to do, and the two went round until the attempts ran out.
    const { ticketId } = await seedTicketWithPull({ merged: false, state: "open" });
    const ticket = (await repository().ticketDetail(ticketId))!;
    const pull = await vcs.pullRequest(ticket.prNumber!);
    MockVcsClient.setChecks(pull.number, "failure");
    (await vcs.checksFor(pull.headSha))[0]!.detailsUrl = `https://github.com/${REPO}/actions/runs/77/job/9`;
    const run = {
      name: "CI",
      sha: pull.headSha,
      status: "completed",
      conclusion: "failure",
      attempt: 1,
      startedAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      url: `https://github.com/${REPO}/actions/runs/77`,
    };
    MockVcsClient.runner().branchRuns.set(pull.headBranch, [run]);
    MockVcsClient.runner().logs.set(run.url, "npm ERR! network request failed: ECONNRESET");

    await closeAlreadyDone(PROJECT, ticket, { summary: "already there", detail: "found in place" });
    expect(MockVcsClient.runner().reruns).toEqual([77]);
    expect((await repository().ticketDetail(ticketId))!.status).toBe("review");

    // Red again on its second attempt: that is the code's, and it is not run a third time.
    run.attempt = 2;
    await closeAlreadyDone(PROJECT, (await repository().ticketDetail(ticketId))!, { summary: "s", detail: "d" });
    expect(MockVcsClient.runner().reruns).toEqual([77]);
  });

  it("runs a failing assertion again once too, and blocks only when it fails a second time", async () => {
    // An assertion fails on its own as well: a slow page, an order-dependent
    // test. The board runs it once more before it asks anyone.
    const { ticketId } = await seedTicketWithPull({ merged: false, state: "open" });
    const ticket = (await repository().ticketDetail(ticketId))!;
    const pull = await vcs.pullRequest(ticket.prNumber!);
    MockVcsClient.setChecks(pull.number, "failure");
    (await vcs.checksFor(pull.headSha))[0]!.detailsUrl = `https://github.com/${REPO}/actions/runs/78/job/9`;
    const url = `https://github.com/${REPO}/actions/runs/78`;
    const run = { name: "CI", sha: pull.headSha, status: "completed", conclusion: "failure", attempt: 1, startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", url };
    MockVcsClient.runner().branchRuns.set(pull.headBranch, [run]);
    MockVcsClient.runner().logs.set(url, "AssertionError: expected 2 to be 3");
    await repository().updateTicket(ticketId, { branchName: pull.headBranch });

    await closeAlreadyDone(PROJECT, (await repository().ticketDetail(ticketId))!, { summary: "already there", detail: "found in place" });
    expect(MockVcsClient.runner().reruns).toEqual([78]);
    expect((await repository().ticketDetail(ticketId))!.status).toBe("review");
    await settleLaunched();

    run.attempt = 2;
    run.conclusion = "failure";
    await closeAlreadyDone(PROJECT, (await repository().ticketDetail(ticketId))!, { summary: "s", detail: "d" });
    expect(MockVcsClient.runner().reruns).toEqual([78]);
    const after = (await repository().ticketDetail(ticketId))!;
    expect(after.status).toBe("blocked");
    expect(after.blockedReason).toContain("again after the board ran it a second time");
  });

  it("brings main in rather than block, when the branch is behind it", async () => {
    const { ticketId } = await seedTicketWithPull({ merged: false, state: "open" });
    const ticket = (await repository().ticketDetail(ticketId))!;
    const pull = await vcs.pullRequest(ticket.prNumber!);
    MockVcsClient.setChecks(pull.number, "failure");
    (await vcs.checksFor(pull.headSha))[0]!.detailsUrl = `https://github.com/${REPO}/actions/runs/79/job/9`;
    const url = `https://github.com/${REPO}/actions/runs/79`;
    MockVcsClient.runner().branchRuns.set(pull.headBranch, [
      { name: "CI", sha: pull.headSha, status: "completed", conclusion: "failure", attempt: 1, startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", url },
    ]);
    MockVcsClient.runner().logs.set(url, "AssertionError: expected 2 to be 3");
    MockVcsClient.behindBase(pull.number);
    setAgents({ reviewer: { review: async () => ({ ok: true, value: { summary: "ok", detail: "", verifiedWith: null, sendBack: null }, usage: { model: "s", tokensIn: 0, tokensOut: 0, costCents: 0 } }) } } as never);

    await closeAlreadyDone(PROJECT, ticket, { summary: "already there", detail: "found in place" });

    const head = (await vcs.pullRequest(pull.number)).headSha;
    await vi.waitFor(async () => expect((await vcs.pullRequest(pull.number)).headSha).not.toBe(head));
    expect((await repository().ticketDetail(ticketId))!.blockedReason ?? "").not.toContain("needs a fix");
  });
});

describe("a conflict in review", () => {
  const NO_USAGE = { model: "stub", tokensIn: 0, tokensOut: 0, costCents: 0 };

  /** T-2 stacked on T-1; T-1 merged, T-2's pull request conflicts. */
  async function seedConflict() {
    const repo = repository();
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const base = { epicId: epic.id, description: "d", acceptanceCriteria: ["c"], fileScope: ["src"], storyPoints: 3 };
    const [first, second] = await repo.createTickets([
      { ...base, key: "T-1", title: "First", position: 1, dependsOnKeys: [] },
      { ...base, key: "T-2", title: "Second", position: 2, dependsOnKeys: ["T-1"] },
    ]);
    const below = await vcs.openPullRequest({ headBranch: "t-1", baseBranch: "main", title: "T-1", body: "" });
    await repo.updateTicket(first!.id, { status: "merged", prNumber: below.number, branchName: "t-1" });
    const pull = await vcs.openPullRequest({ headBranch: "t-2", baseBranch: "main", title: "T-2", body: "" });
    await repo.updateTicket(second!.id, { status: "review", stage: 6, prNumber: pull.number, branchName: "t-2", attempts: 1 });
    MockVcsClient.setPull(pull.number, { mergeable: false });
    return { ticketId: second!.id, prNumber: pull.number, belowHead: below.headSha };
  }

  /** A sandbox whose git says whether the dependency's commits are in the branch. */
  function sandbox(carriesMerged: boolean) {
    const commands: string[] = [];
    setCheckoutFactory(async (request) => {
      const memory = new MemoryWorkspace();
      const raw: Workspace = Object.create(memory, {
        exec: {
          value: async (cmd: string) => {
            commands.push(cmd);
            if (cmd.includes("merge-base --is-ancestor")) return { exitCode: carriesMerged ? 0 : 1, stdout: "", stderr: "" };
            if (cmd.includes("git diff --name-only --diff-filter=U")) return { exitCode: 0, stdout: "a.ts\n", stderr: "" };
            if (cmd.includes("grep -qE")) return { exitCode: 1, stdout: "", stderr: "" };
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      });
      return { workspace: scopedWorkspace(raw, request.ticket.fileScope), raw, sandboxId: "sbx", async dispose() {} };
    });
    return commands;
  }

  afterEach(() => {
    setCheckoutFactory(null);
    resetAgents();
  });

  it("rebuilds the branch on main, without spending an attempt, when it only carries merged work", async () => {
    const { ticketId, prNumber, belowHead } = await seedConflict();
    const commands = sandbox(true);
    const asked = vi.fn();
    setAgents({ reviewer: { review: async () => (asked(), { ok: true, value: { summary: "", detail: "", verifiedWith: null, sendBack: null }, usage: NO_USAGE }) } } as never);

    await reviewPullRequest(PROJECT, prNumber, (await vcs.pullRequest(prNumber)).headSha);

    expect(commands.some((c) => c.includes("rebase --onto") && c.includes(belowHead))).toBe(true);
    expect(asked).not.toHaveBeenCalled();
    expect((await repository().ticketDetail(ticketId))!.attempts).toBe(1);
  });

  it("has the agent resolve a conflict on the ticket's own change, and counts the attempt", async () => {
    const { ticketId, prNumber } = await seedConflict();
    const commands = sandbox(false);
    const asked = vi.fn();
    setAgents({ reviewer: { review: async () => (asked(), { ok: true, value: { summary: "ok", detail: "", verifiedWith: null, sendBack: null, handoff: [] }, usage: NO_USAGE }) } } as never);

    await reviewPullRequest(PROJECT, prNumber, (await vcs.pullRequest(prNumber)).headSha);

    expect(commands.some((c) => c.includes("rebase --onto"))).toBe(false);
    expect(asked).toHaveBeenCalledOnce();
    expect((await repository().ticketDetail(ticketId))!.attempts).toBe(2);
  });

  it("hands a stacked ticket whose rebase conflicts to the Reviewer Agent, and blocks it with the conflict when that cannot resolve it", async () => {
    const repo = repository();
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const base = { epicId: epic.id, description: "d", acceptanceCriteria: ["c"], fileScope: ["src"], storyPoints: 3 };
    const [first, second] = await repo.createTickets([
      { ...base, key: "T-1", title: "First", position: 1, dependsOnKeys: [] },
      { ...base, key: "T-2", title: "Second", position: 2, dependsOnKeys: ["T-1"] },
    ]);
    const below = await vcs.openPullRequest({ headBranch: "t-1", baseBranch: "main", title: "T-1", body: "" });
    await repo.updateTicket(first!.id, { status: "review", prNumber: below.number, branchName: "t-1" });
    const pull = await vcs.openPullRequest({ headBranch: "t-2", baseBranch: "t-1", title: "T-2", body: "" });
    await repo.updateTicket(second!.id, { status: "review", stage: 6, prNumber: pull.number, branchName: "t-2", stackedOn: "t-1" });
    MockVcsClient.setPull(pull.number, { mergeable: false });
    MockVcsClient.refuseBaseUpdate(pull.number, "Merge conflict");
    setCheckoutFactory(async (request) => {
      const raw = new MemoryWorkspace();
      const conflicting: Workspace = Object.create(raw, {
        exec: { value: async (cmd: string) => ({ exitCode: cmd.includes(" rebase --onto ") ? 1 : 0, stdout: "", stderr: "CONFLICT" }) },
      });
      return { workspace: scopedWorkspace(conflicting, request.ticket.fileScope), raw: conflicting, sandboxId: "sbx", async dispose() {} };
    });
    // Every command "succeeds" but the rebase, so the Reviewer Agent finds conflict markers it cannot clear.
    await markMergedExternally(PROJECT, below.number);

    // Pointed at the merge target, and the Reviewer Agent had it.
    expect((await vcs.pullRequest(pull.number)).baseBranch).toBe("main");
    await vi.waitFor(async () => expect((await repository().ticketDetail(second!.id))!.status).toBe("blocked"));
    expect((await repository().ticketDetail(second!.id))!.blockedReason).toContain("conflicts with main");
  });
});

describe("a review's fix that needs files outside the ticket's scope", () => {
  const NO_USAGE = { model: "stub", tokensIn: 0, tokensOut: 0, costCents: 0 };

  /** T-1 in review with red CI, scope `src`; the reviewer's fix changes `changed`. */
  async function seedRed(changed: string[]) {
    const repo = repository();
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const [ticket] = await repo.createTickets([
      {
        epicId: epic.id,
        key: "T-1",
        title: "T",
        description: "d",
        acceptanceCriteria: ["c"],
        fileScope: ["src"],
        storyPoints: 3,
        position: 1,
        dependsOnKeys: [],
      },
    ]);
    const pull = await vcs.openPullRequest({ headBranch: "t-1", baseBranch: "main", title: "T", body: "" });
    MockVcsClient.setChecks(pull.number, "failure");
    await repo.updateTicket(ticket!.id, {
      status: "review",
      stage: 6,
      prNumber: pull.number,
      branchName: "t-1",
      attempts: 0,
    });
    const commands: string[] = [];
    setCheckoutFactory(async (request) => {
      const memory = new MemoryWorkspace();
      const raw: Workspace = Object.create(memory, {
        changedFiles: { value: async () => changed },
        exec: {
          value: async (cmd: string) => {
            commands.push(cmd);
            return { exitCode: 0, stdout: "abc123\n", stderr: "" };
          },
        },
      });
      return { workspace: scopedWorkspace(raw, request.ticket.fileScope), raw, sandboxId: "sbx", async dispose() {} };
    });
    setAgents({
      reviewer: {
        review: async () => ({
          ok: true,
          value: { summary: "fix", detail: "", verifiedWith: null, sendBack: null, handoff: [] },
          usage: NO_USAGE,
        }),
      },
    } as never);
    return { ticketId: ticket!.id, epicId: epic.id, prNumber: pull.number, commands };
  }

  /** Another ticket, running in `app`. */
  async function holdApp(epicId: string, status: "running" | "review") {
    const repo = repository();
    const [other] = await repo.createTickets([
      {
        epicId,
        key: "T-9",
        title: "App",
        description: "d",
        acceptanceCriteria: ["c"],
        fileScope: ["app"],
        storyPoints: 1,
        position: 9,
        dependsOnKeys: [],
      },
    ]);
    await repo.updateTicket(other!.id, { status });
    return other!.id;
  }

  afterEach(() => {
    setCheckoutFactory(null);
    resetAgents();
  });

  const pushed = (commands: string[]) => commands.some((c) => c.includes("git push"));

  it("takes files no running ticket claims into the scope, pushes, and says so in the chat", async () => {
    const { ticketId, prNumber, commands } = await seedRed(["src/a.ts", "app/b.ts"]);

    await reviewPullRequest(PROJECT, prNumber, (await vcs.pullRequest(prNumber)).headSha);

    const after = (await repository().ticketDetail(ticketId))!;
    expect(after.fileScope).toEqual(["app/b.ts", "src"]);
    expect(pushed(commands)).toBe(true);
    const chat = (await repository().cardChatMessages(ticketId)).messages;
    expect(chat.some((m) => m.content.includes("app/b.ts"))).toBe(true);
  });

  it("pushes nothing and waits while a running ticket holds the files, then reviews again with them", async () => {
    const { ticketId, epicId, prNumber, commands } = await seedRed(["src/a.ts", "app/b.ts"]);
    const otherId = await holdApp(epicId, "running");

    await reviewPullRequest(PROJECT, prNumber, (await vcs.pullRequest(prNumber)).headSha);

    const waiting = (await repository().ticketDetail(ticketId))!;
    expect(pushed(commands)).toBe(false);
    expect(waiting.status).toBe("queued");
    expect(waiting.scopeRequest).toEqual(["app/b.ts"]);
    expect(waiting.blockedReason).toContain("T-9");
    expect(waiting.fileScope).toEqual(["src"]);
    // The refused review does not use up a round.
    expect(waiting.attempts).toBe(0);

    // The other ticket lets go: the review runs again with the files.
    await repository().updateTicket(otherId, { status: "review" });
    commands.length = 0;
    const { startQueued } = await import("@/lib/board/queue");
    await startQueued(PROJECT);
    await vi.waitFor(async () => {
      expect((await repository().ticketDetail(ticketId))!.fileScope).toEqual(["app/b.ts", "src"]);
      expect(pushed(commands)).toBe(true);
    });
    expect((await repository().ticketDetail(ticketId))!.scopeRequest).toEqual([]);
  });

  it("pushes a fix inside the scope as it is", async () => {
    const { ticketId, prNumber, commands } = await seedRed(["src/a.ts"]);

    await reviewPullRequest(PROJECT, prNumber, (await vcs.pullRequest(prNumber)).headSha);

    expect(pushed(commands)).toBe(true);
    expect((await repository().ticketDetail(ticketId))!.fileScope).toEqual(["src"]);
  });
});

describe("red CI the ticket's change did not cause", () => {
  const NO_USAGE = { model: "stub", tokensIn: 0, tokensOut: 0, costCents: 0 };
  const fix = {
    cause: "The date helper broke on a leap day.",
    check: "dates.test.ts > formats 29 February",
    assertion: "expect(format(leapDay)).toBe('29 Feb') (dates.test.ts:12)",
    bug: { title: "Fix leap-day formatting", story: "29 February formats wrongly.", scope: ["src/dates.ts"] },
  };

  async function seed() {
    const repo = repository();
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const [ticket] = await repo.createTickets([
      { epicId: epic.id, key: "T-1", title: "T", description: "d", acceptanceCriteria: ["c"], fileScope: ["app"], storyPoints: 3, position: 1, dependsOnKeys: [] },
    ]);
    const pull = await vcs.openPullRequest({ headBranch: "t-1", baseBranch: "main", title: "T", body: "" });
    MockVcsClient.setChecks(pull.number, "failure");
    await repo.updateTicket(ticket!.id, { status: "review", stage: 6, prNumber: pull.number, branchName: "t-1", attempts: 0 });
    setCheckoutFactory(async (request) => {
      const raw = new MemoryWorkspace();
      return { workspace: scopedWorkspace(raw, request.ticket.fileScope), raw, sandboxId: "sbx", async dispose() {} };
    });
    setAgents({
      reviewer: {
        review: async () => ({
          ok: true,
          value: { summary: "blocked", detail: "", verifiedWith: null, sendBack: null, blockedByFix: fix },
          usage: NO_USAGE,
        }),
      },
    } as never);
    return { ticketId: ticket!.id, epicId: epic.id, prNumber: pull.number };
  }

  afterEach(() => {
    setCheckoutFactory(null);
    resetAgents();
  });

  it("blocks the ticket on a bug ticket in its Epic and names both on the card", async () => {
    const { ticketId, epicId, prNumber } = await seed();

    await reviewPullRequest(PROJECT, prNumber, (await vcs.pullRequest(prNumber)).headSha);

    const repo = repository();
    const after = (await repo.ticketDetail(ticketId))!;
    const bug = (await repo.ticketsForEpic(epicId)).find((t) => t.id !== ticketId)!;
    expect(bug.title).toBe("Fix leap-day formatting");
    expect(bug.workType).toBe("bug");
    expect(after.status).toBe("blocked");
    expect(after.blockedReason).toContain(fix.check);
    expect(after.blockedReason).toContain(bug.key);
    const card = (await repo.boardCards(PROJECT)).find((c) => c.id === ticketId)!;
    expect(card.dependsOn).toEqual([bug.id]);
  });

  it("starts the fix at once without a Queen too, and asks the person nothing", async () => {
    const { ticketId, epicId, prNumber } = await seed();

    await reviewPullRequest(PROJECT, prNumber, (await vcs.pullRequest(prNumber)).headSha);

    const bug = (await repository().ticketsForEpic(epicId)).find((t) => t.id !== ticketId)!;
    expect(["queued", "running"]).toContain(bug.status);
    const messages = (await repository().assistantMessages(PROJECT)).messages;
    expect(messages.flatMap((m) => m.proposals ?? [])).toEqual([]);
  });

  it("starts the fix at once when a Queen is running the Epic", async () => {
    const { epicId, prNumber } = await seed();
    await repository().placeQueen(PROJECT, epicId, "epic");
    // The fix's own coder run starts on its own; stand in for it, held until the end, so the test can wait for it.
    let finishFix = () => {};
    const held = new Promise<void>((resolve) => (finishFix = resolve));
    const implement = vi.fn(async () => {
      await held;
      return { ok: false, error: "stopped", usage: NO_USAGE };
    });
    setAgents({
      reviewer: {
        review: async () => ({
          ok: true,
          value: { summary: "blocked", detail: "", verifiedWith: null, sendBack: null, blockedByFix: fix },
          usage: NO_USAGE,
        }),
      },
      coder: { implement },
    } as never);

    await reviewPullRequest(PROJECT, prNumber, (await vcs.pullRequest(prNumber)).headSha);
    await vi.waitFor(() => expect(implement).toHaveBeenCalled());

    const bug = (await repository().ticketsForEpic(epicId)).find((t) => t.title === fix.bug.title)!;
    expect(["running", "queued"]).toContain(bug.status);
    // Let the fix's run finish, so chat holds everything it will post before we read it.
    await settleLaunched();
    const messages = (await repository().assistantMessages(PROJECT)).messages;
    // No confirmation to start the fix is asked: with a Queen, requestFix starts it and posts nothing.
    const asksToStart = messages.some((m) =>
      m.proposals?.some((p) => {
        const action = p.action as { type?: string; key?: string };
        return action.type === "move_card" && action.key === bug.key;
      }),
    );
    expect(asksToStart).toBe(false);
    finishFix();
  });

  it("reviews the blocked ticket again when the fix merges", async () => {
    const { ticketId, epicId, prNumber } = await seed();
    await reviewPullRequest(PROJECT, prNumber, (await vcs.pullRequest(prNumber)).headSha);
    const repo = repository();
    const bug = (await repo.ticketsForEpic(epicId)).find((t) => t.id !== ticketId)!;
    const bugPull = await vcs.openPullRequest({ headBranch: "t-2", baseBranch: "main", title: "Fix", body: "" });
    await repo.updateTicket(bug.id, { prNumber: bugPull.number, status: "review", stage: 6 });
    const reviewed = vi.fn(async () => ({ ok: true, value: { summary: "ok", detail: "", verifiedWith: null, sendBack: null }, usage: NO_USAGE }));
    setAgents({ reviewer: { review: reviewed } } as never);
    MockVcsClient.setChecks(prNumber, "success");
    MockVcsClient.behindBase(prNumber);
    const oldHead = (await vcs.pullRequest(prNumber)).headSha;

    await markMergedExternally(PROJECT, bugPull.number);
    await vi.waitFor(async () => expect((await repo.ticketDetail(ticketId))!.status).not.toBe("blocked"));
    // Main was brought in, so the new head is the one reviewed.
    expect((await vcs.pullRequest(prNumber)).headSha).not.toBe(oldHead);
  });
});

describe("updating a blocked card from main", () => {
  const NO_USAGE = { model: "stub", tokensIn: 0, tokensOut: 0, costCents: 0 };

  async function seedBlocked() {
    const repo = repository();
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const [ticket] = await repo.createTickets([
      { epicId: epic.id, key: "T-1", title: "First", description: "d", acceptanceCriteria: ["c"], fileScope: ["src"], storyPoints: 3, position: 1, dependsOnKeys: [] },
    ]);
    const pull = await vcs.openPullRequest({ headBranch: "t-1", baseBranch: "main", title: "T-1", body: "" });
    MockVcsClient.setChecks(pull.number, "failure");
    await repo.updateTicket(ticket!.id, {
      status: "blocked",
      stalledIn: "in_review",
      stage: 6,
      prNumber: pull.number,
      branchName: "t-1",
      blockedReason: "Waiting on #726, then updates from main",
      reviewedHead: pull.headSha,
    });
    return { ticketId: ticket!.id, prNumber: pull.number, headSha: pull.headSha };
  }

  afterEach(() => {
    setCheckoutFactory(null);
    resetAgents();
  });

  it("brings main in and puts the card back in review on the new head", async () => {
    const { ticketId, prNumber, headSha } = await seedBlocked();
    MockVcsClient.behindBase(prNumber);
    const events = collectEvents();

    const said = await updateFromMain(PROJECT, (await repository().ticketDetail(ticketId))!);

    expect(said).toContain("In Review");
    expect((await vcs.pullRequest(prNumber)).headSha).not.toBe(headSha);
    const after = (await repository().ticketDetail(ticketId))!;
    expect([after.status, after.stalledIn, after.blockedReason, after.reviewedHead]).toEqual(["review", null, null, null]);
    expect(events.some((e) => e.type === "card.status" && e.cardId === ticketId && e.status === "review")).toBe(true);
  });

  it("says so when the branch is already up to date, and leaves the card alone", async () => {
    const { ticketId } = await seedBlocked();

    const said = await updateFromMain(PROJECT, (await repository().ticketDetail(ticketId))!);

    expect(said).toContain("already has everything");
    expect((await repository().ticketDetail(ticketId))!.status).toBe("blocked");
  });

  it("hands a conflict to the Reviewer Agent instead of leaving the card blocked", async () => {
    const { ticketId, prNumber } = await seedBlocked();
    await repository().updateTicket(ticketId, { status: "review", stalledIn: null, blockedReason: null });
    MockVcsClient.setPull(prNumber, { mergeable: false });
    MockVcsClient.refuseBaseUpdate(prNumber, "Merge conflict");
    setCheckoutFactory(async (request) => {
      const memory = new MemoryWorkspace();
      const raw: Workspace = Object.create(memory, {
        exec: {
          value: async (cmd: string) => ({
            exitCode: cmd.includes("grep -qE") ? 1 : 0,
            stdout: cmd.includes("git diff --name-only --diff-filter=U") ? "a.ts\n" : "",
            stderr: "",
          }),
        },
      });
      return { workspace: scopedWorkspace(raw, request.ticket.fileScope), raw, sandboxId: "sbx", async dispose() {} };
    });
    const asked = vi.fn();
    setAgents({ reviewer: { review: async () => (asked(), { ok: true, value: { summary: "ok", detail: "", verifiedWith: null, sendBack: null, handoff: [] }, usage: NO_USAGE }) } } as never);

    const said = await updateFromMain(PROJECT, (await repository().ticketDetail(ticketId))!);

    expect(said).toContain("Reviewer Agent is resolving");
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
  });
});

describe("a merge frees the blocked cards behind main", () => {
  async function blocked(key: string, branch: string, blockedReason: string) {
    const repo = repository();
    const epic = await repo.createEpic({ projectId: PROJECT, title: key, rawRequest: "r", position: 1 });
    const [ticket] = await repo.createTickets([
      { epicId: epic.id, key, title: key, description: "d", acceptanceCriteria: ["c"], fileScope: ["src"], storyPoints: 3, position: 1, dependsOnKeys: [] },
    ]);
    const pull = await vcs.openPullRequest({ headBranch: branch, baseBranch: "main", title: key, body: "" });
    await repo.updateTicket(ticket!.id, { status: "blocked", stalledIn: "in_review", stage: 6, prNumber: pull.number, branchName: branch, blockedReason });
    return { id: ticket!.id, prNumber: pull.number, headSha: pull.headSha };
  }

  afterEach(() => resetAgents());

  it("updates a card that waited on a pull request no ticket owns, once it merges", async () => {
    const card = await blocked("T-1", "t-1", "Waiting on #726, then updates from main");
    MockVcsClient.behindBase(card.prNumber);
    setAgents({ reviewer: { review: async () => ({ ok: true, value: { summary: "ok", detail: "", verifiedWith: null, sendBack: null }, usage: { model: "s", tokensIn: 0, tokensOut: 0, costCents: 0 } }) } } as never);

    await markMergedExternally(PROJECT, 726);

    await vi.waitFor(async () => expect((await repository().ticketDetail(card.id))!.status).toBe("review"));
    expect((await vcs.pullRequest(card.prNumber)).headSha).not.toBe(card.headSha);
  });

  it("leaves a card waiting on another pull request alone", async () => {
    const card = await blocked("T-1", "t-1", "Waiting on #727, then updates from main");
    MockVcsClient.behindBase(card.prNumber);

    await markMergedExternally(PROJECT, 726);

    expect((await repository().ticketDetail(card.id))!.status).toBe("blocked");
  });

  it("brings main into a blocked card that is behind it when a ticket merges, without asking", async () => {
    const stuck = await blocked("T-1", "t-1", "CI is red.");
    const waiting = await blocked("T-3", "t-3", "Waiting on #900, then updates from main");
    MockVcsClient.behindBase(stuck.prNumber);
    MockVcsClient.behindBase(waiting.prNumber);
    const merging = await blocked("T-4", "t-4", "x");
    await repository().updateTicket(merging.id, { status: "review", stalledIn: null, blockedReason: null });
    setAgents({ reviewer: { review: async () => ({ ok: true, value: { summary: "ok", detail: "", verifiedWith: null, sendBack: null }, usage: { model: "s", tokensIn: 0, tokensOut: 0, costCents: 0 } }) } } as never);

    await markMergedExternally(PROJECT, merging.prNumber);

    await vi.waitFor(async () => expect((await repository().ticketDetail(stuck.id))!.status).toBe("review"));
    expect((await vcs.pullRequest(stuck.prNumber)).headSha).not.toBe(stuck.headSha);
    expect((await repository().ticketDetail(waiting.id))!.status).toBe("blocked");
    const proposals = (await repository().assistantMessages(PROJECT)).messages.flatMap((m) => m.proposals);
    expect(proposals).toEqual([]);
  });

});
