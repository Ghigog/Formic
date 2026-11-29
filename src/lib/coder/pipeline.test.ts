import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ATTEMPT_DEFAULTS } from "@/lib/budget/budget-for";
import { runCoderAgent, taskFor } from "./pipeline";
import { settleLaunched } from "@/lib/agents/pipeline";
import { reviewBrief } from "@/lib/agents/coder";
import type { FollowUp } from "@/lib/agents/follow-ups";
import { setCheckoutFactory } from "./checkout";
import {
  resetPullRequestSweep,
  reviewPullRequest,
  startShowcase,
  sweepOpenPullRequests,
} from "@/lib/review/pipeline";
import { projectFor } from "@/lib/board/project";
import { resetMergeLanes } from "@/lib/review/lane";
import { repository } from "@/lib/db";
import type { TicketDetail } from "@/lib/db/repository";
import { resetAgents, setAgents } from "@/lib/agents/registry";
import type {
  AgentContext,
  AgentOutcome,
  CodeChange,
  CoderAgent,
  CoderTask,
  ReviewTask,
  ReviewVerdict,
  ReviewerAgent,
} from "@/lib/agents/ports";
import {
  MemoryWorkspace,
  type Workspace,
  scopedWorkspace,
} from "@/lib/sandbox/workspace";
import { MockVcsClient, type VcsClient, resetVcs, setVcs } from "@/lib/vcs";
import { publish } from "@/lib/events/bus";
import { addNote, noteTexts } from "./notes";
import { resetEnvCache } from "@/lib/secrets/env";
import {
  MockArchitectAgent,
  MockProductAgent,
  MockShowcaseAgent,
} from "@/lib/agents/mock";

/**
 * The Coder and Reviewer pipelines end to end, on the in-memory store and a
 * mock GitHub. What is being tested is the platform's half of PROT-06 and
 * PROT-07 — the file-scope check, the state transitions, the merge lane and
 * the retry ceiling — with the model replaced by a stub, because none of
 * those guarantees may depend on what a model happened to return.
 */

const PROJECT = "project_default";
const REPO = "acme/widgets";

const NO_USAGE = { model: "stub", tokensIn: 0, tokensOut: 0, costCents: 0 };

/** A coder that does whatever the test tells it to, to whichever workspace. */
class StubCoder implements CoderAgent {
  tasks: CoderTask[] = [];

  constructor(
    private readonly act: (
      workspace: Workspace,
      task: CoderTask,
    ) => Promise<void>,
    private readonly handoff: string[] = [],
    private readonly followUps: FollowUp[] = [],
  ) {}

  async implement(
    _ctx: AgentContext,
    input: { task: CoderTask; workspace: Workspace },
  ): Promise<AgentOutcome<CodeChange>> {
    this.tasks.push(input.task);
    await this.act(input.workspace, input.task);
    return {
      ok: true,
      value: {
        summary: "did the thing",
        detail: "details",
        verifiedWith: "npm test",
        handoff: this.handoff,
        followUps: this.followUps,
      },
      usage: NO_USAGE,
    };
  }
}

/**
 * A reviewer that does whatever the test tells it to. What it returns from
 * `act` is its reason to send the ticket back; nothing approves or fixes,
 * depending on whether it wrote anything.
 */
class StubReviewer implements ReviewerAgent {
  reviews: ReviewTask[] = [];

  constructor(
    private readonly act: (
      workspace: Workspace,
      input: ReviewTask,
    ) => Promise<string | void> = async () => {},
    private readonly followUps: FollowUp[] = [],
  ) {}

  async review(_ctx: AgentContext, input: ReviewTask): Promise<AgentOutcome<ReviewVerdict>> {
    this.reviews.push(input);
    const sendBack = await this.act(input.workspace, input);
    return {
      ok: true,
      value: {
        summary: "reviewed it",
        detail: "details",
        verifiedWith: null,
        sendBack: sendBack ?? null,
        followUps: this.followUps,
      },
      usage: NO_USAGE,
    };
  }
}

/**
 * A reviewer whose own provider fell over before it read anything: a quota
 * exhausted, a key rejected. It is the difference between a review that came
 * back with an answer and one that never ran at all.
 */
class FallingOverReviewer implements ReviewerAgent {
  reviews: ReviewTask[] = [];

  constructor(private readonly error: string) {}

  async review(_ctx: AgentContext, input: ReviewTask): Promise<AgentOutcome<ReviewVerdict>> {
    this.reviews.push(input);
    return { ok: false, blocked: false, error: this.error, usage: NO_USAGE };
  }
}

const fixesInScope = async (workspace: Workspace, input: ReviewTask) => {
  await workspace.writeFile(`${input.task.fileScope[0]}/fix.ts`, "export const b = 2;\n");
};

function useAgents(coder: CoderAgent, reviewer: ReviewerAgent): void {
  setAgents({
    product: new MockProductAgent(),
    architect: new MockArchitectAgent(),
    coder,
    reviewer,
    showcase: new MockShowcaseAgent(),
  });
}

const writesInScope = (name = "thing.ts") =>
  async (workspace: Workspace, task: CoderTask) => {
    await workspace.writeFile(`${task.fileScope[0]}/${name}`, "export const a = 1;\n");
  };

async function seedTicket(options?: {
  fileScope?: string[];
  dependsOnKeys?: string[];
}): Promise<TicketDetail> {
  const repo = repository();
  const epic = await repo.createEpic({
    projectId: PROJECT,
    title: "An epic",
    rawRequest: "Do a thing",
    position: 1,
  });
  const [ticket] = await repo.createTickets([
    {
      epicId: epic.id,
      key: "T-1",
      title: "Do the thing",
      description: "The thing, done.",
      acceptanceCriteria: ["It is done"],
      fileScope: options?.fileScope ?? ["src/lib/feature"],
      size: "M",
      position: 1,
      dependsOnKeys: options?.dependsOnKeys ?? [],
    },
  ]);
  return (await repo.ticketDetail(ticket!.id))!;
}

/** The head of a mock pull request now. */
async function vcsHead(number: number): Promise<string> {
  return (await new MockVcsClient(REPO).pullRequest(number)).headSha;
}

/** Waits for detached work (launch()) to reach a state, or gives up loudly. */
async function until(
  predicate: () => Promise<boolean>,
  what: string,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

// Work a test launched finishes before the next test's store exists. The wait
// is long on purpose: on a busy CI runner a review loop can outlast the
// default 2s, then land in the next test's store, where ticket ids repeat
// and its pull request (same branch name) is found instead of the new one.
afterEach(() => settleLaunched(15_000), 20_000);

beforeEach(() => {
  // A fresh board per test: the in-memory store is a module global, which is
  // the point of it, and is also the thing that leaks between tests.
  (globalThis as { __formicMemoryStore?: unknown }).__formicMemoryStore = undefined;
  MockVcsClient.reset();
  resetMergeLanes();
  resetAgents();
  resetVcs();
  resetPullRequestSweep();
  setCheckoutFactory(null);
  setVcs(new MockVcsClient(REPO));
});

/** Records what each checkout was asked for, and hands back a memory one. */
function recordCheckouts() {
  const requests: Array<{ fromBranch: string; newBranch: string | null }> = [];
  setCheckoutFactory(async (request) => {
    requests.push({ fromBranch: request.fromBranch, newBranch: request.newBranch });
    const raw = new MemoryWorkspace();
    return {
      workspace: scopedWorkspace(raw, request.ticket.fileScope),
      raw,
      sandboxId: null,
      async dispose() {},
    };
  });
  return requests;
}

describe("where a ticket starts", () => {
  it("starts from the base branch, and its pull request merges straight into it", async () => {
    const checkouts = recordCheckouts();
    useAgents(new StubCoder(writesInScope()), new StubReviewer());
    const ticket = await seedTicket();
    const base = (await projectFor(PROJECT)).baseBranch;

    await runCoderAgent(PROJECT, ticket.id);

    expect(checkouts[0]).toMatchObject({ fromBranch: base });
    expect(MockVcsClient.runner().merges).toEqual([]);
    const prNumber = (await repository().ticketDetail(ticket.id))!.prNumber!;
    expect((await new MockVcsClient(REPO).pullRequest(prNumber)).baseBranch).toBe(base);
  });
});

describe("where a ticket starts, with MERGE_TARGET=integration", () => {
  beforeEach(() => {
    vi.stubEnv("MERGE_TARGET", "integration");
    resetEnvCache();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetEnvCache();
  });

  it("starts from the branch its pull request merges into, brought up to date first", async () => {
    const checkouts = recordCheckouts();
    useAgents(new StubCoder(writesInScope()), new StubReviewer());
    const ticket = await seedTicket();
    const base = (await projectFor(PROJECT)).baseBranch;

    await runCoderAgent(PROJECT, ticket.id);

    expect(MockVcsClient.runner().merges[0]).toEqual({ base: "formic/integration", head: base });
    expect(checkouts[0]).toMatchObject({ fromBranch: "formic/integration" });
    const prNumber = (await repository().ticketDetail(ticket.id))!.prNumber!;
    expect((await new MockVcsClient(REPO).pullRequest(prNumber)).baseBranch).toBe("formic/integration");
  });

  it("does not start, and says why, when the two branches conflict", async () => {
    const checkouts = recordCheckouts();
    const coder = new StubCoder(writesInScope());
    useAgents(coder, new StubReviewer());
    const ticket = await seedTicket();
    MockVcsClient.conflictOn("formic/integration", (await projectFor(PROJECT)).baseBranch);

    await runCoderAgent(PROJECT, ticket.id);

    const after = (await repository().ticketDetail(ticket.id))!;
    expect(after.status).toBe("blocked");
    expect(after.stalledIn).toBe("in_progress");
    expect(after.blockedReason).toContain("cannot be merged automatically");
    expect(after.prNumber).toBeNull();
    expect(coder.tasks).toHaveLength(0);
    expect(checkouts).toHaveLength(0);
  });

  it("starts over on a new branch when its last pull request was closed without merging", async () => {
    const client = new MockVcsClient(REPO);
    const old = await client.openPullRequest({
      headBranch: "formic/t-1-old111",
      baseBranch: "formic/integration",
      title: "T-1",
      body: "",
    });
    MockVcsClient.setPull(old.number, { state: "closed" });
    const ticket = await seedTicket();
    await repository().updateTicket(ticket.id, {
      branchName: old.headBranch,
      prNumber: old.number,
      prUrl: old.url,
    });
    const checkouts = recordCheckouts();
    useAgents(new StubCoder(writesInScope()), new StubReviewer());

    await runCoderAgent(PROJECT, ticket.id);

    expect(checkouts[0]!.fromBranch).toBe("formic/integration");
    expect(checkouts[0]!.newBranch).not.toBe(old.headBranch);
    const after = (await repository().ticketDetail(ticket.id))!;
    expect(after.branchName).not.toBe(old.headBranch);
    expect(after.prNumber).not.toBe(old.number);
  });
});

describe("the Coder Agent pipeline", () => {
  it("takes a ticket to a pull request, and on to merged once CI is green", async () => {
    useAgents(new StubCoder(writesInScope()), new StubReviewer());
    const ticket = await seedTicket();

    await runCoderAgent(PROJECT, ticket.id);

    const afterCoder = (await repository().ticketDetail(ticket.id))!;
    expect(afterCoder.prNumber).toBeGreaterThan(0);
    expect(afterCoder.prUrl).toContain(REPO);
    expect(afterCoder.branchName).toMatch(/^formic\/t-1-/);
    expect(afterCoder.summary).toBe("did the thing");

    // With a mock GitHub no webhook arrives, so the pipeline drives the
    // review itself. The card should land in Done without further input.
    await until(async () => {
      const t = await repository().ticketDetail(ticket.id);
      return t?.status === "merged";
    }, "the ticket to merge");

    // Every ticket under the Epic has merged, so the Epic is done. Its
    // showcase waits until someone asks for it.
    await until(async () => {
      const epic = await repository().cardById(ticket.epicId);
      return epic?.status === "merged";
    }, "the Epic to be done");
  });

  it("keeps the follow-ups the Coder and Reviewer Agents propose on the ticket", async () => {
    const coderFound: FollowUp = { title: "Raise branch coverage to 78%", why: "About 540 branches are uncovered.", points: 5, need: "nice" as const };
    const reviewerFound: FollowUp = { title: "Fix order-dependent tests", why: "They fail when shuffled.", points: 2, need: "nice" as const };
    const reviewer = new StubReviewer(async () => {}, [reviewerFound]);
    useAgents(new StubCoder(writesInScope(), [], [coderFound]), reviewer);
    const ticket = await seedTicket();

    await runCoderAgent(PROJECT, ticket.id);
    await until(async () => reviewer.reviews.length > 0, "the review");

    await until(
      async () => {
        const followUps = (await repository().ticketDetail(ticket.id))!.followUps;
        return followUps.length === 2 && followUps.every((f) => f.outcome?.kind === "proposed");
      },
      "both follow-ups proposed in the chat",
    );
    const followUps = (await repository().ticketDetail(ticket.id))!.followUps;
    expect(followUps).toEqual([
      { ...coderFound, outcome: { kind: "proposed", messageId: expect.any(String) } },
      { ...reviewerFound, outcome: { kind: "proposed", messageId: expect.any(String) } },
    ]);
    expect(followUps[0]?.outcome).toEqual(followUps[1]?.outcome);
  });

  it("carries steps outside the repository through to the Epic's showcase", async () => {
    const step = "Add STRIPE_SECRET_KEY to the Vercel project's environment variables";
    useAgents(new StubCoder(writesInScope(), [step]), new StubReviewer());
    const ticket = await seedTicket();

    await runCoderAgent(PROJECT, ticket.id);
    expect((await repository().ticketDetail(ticket.id))!.handoff).toEqual([step]);

    await until(async () => (await repository().cardById(ticket.epicId))?.status === "merged", "the Epic to be done");
    await startShowcase(PROJECT, ticket.epicId);
    const store = (globalThis as { __formicMemoryStore?: { showcases: Map<string, string> } })
      .__formicMemoryStore!;
    await until(async () => store.showcases.has(ticket.epicId), "the Epic showcase");
    const showcase = store.showcases.get(ticket.epicId)!;
    expect(showcase.startsWith("## For you")).toBe(true);
    expect(showcase).toContain(`- [ ] ${step} (T-1)`);
  });

  it("fails a run that changed nothing rather than opening an empty pull request", async () => {
    useAgents(
      new StubCoder(async () => {}),
      new StubReviewer(),
    );
    const ticket = await seedTicket();

    await runCoderAgent(PROJECT, ticket.id);

    const after = (await repository().ticketDetail(ticket.id))!;
    expect(after.status).toBe("failed");
    expect(after.blockedReason).toBe("The agent changed nothing\ndid the thing");
    expect(after.prNumber).toBeNull();
  });

  it("runs two tickets with disjoint scopes without their changes meeting", async () => {
    useAgents(new StubCoder(writesInScope()), new StubReviewer());

    const repo = repository();
    const epic = await repo.createEpic({
      projectId: PROJECT,
      title: "Two tracks",
      rawRequest: "Two things at once",
      position: 1,
    });
    const created = await repo.createTickets([
      {
        epicId: epic.id,
        key: "T-1",
        title: "One",
        description: "One",
        acceptanceCriteria: ["a"],
        fileScope: ["src/lib/one"],
        size: "S",
        position: 1,
        dependsOnKeys: [],
      },
      {
        epicId: epic.id,
        key: "T-2",
        title: "Two",
        description: "Two",
        acceptanceCriteria: ["b"],
        fileScope: ["src/lib/two"],
        size: "S",
        position: 2,
        dependsOnKeys: [],
      },
    ]);

    await Promise.all(created.map((c) => runCoderAgent(PROJECT, c.id)));

    const details = await repo.ticketsForEpic(epic.id);
    const prNumbers = details.map((d) => d.prNumber);
    expect(prNumbers.every((n) => typeof n === "number")).toBe(true);
    expect(new Set(prNumbers).size).toBe(2);
  });
});

describe("the Reviewer Agent pipeline", () => {
  // These follow a pull request all the way to its merge: the project opts in.
  beforeEach(async () => {
    await repository().setAutoMerge(PROJECT, true);
  });

  async function openPullRequestFor(ticket: TicketDetail, checksPass: boolean) {
    resetVcs();
    const client = new MockVcsClient(REPO, checksPass);
    setVcs(client);

    const pull = await client.openPullRequest({
      headBranch: "formic/t-1-abc123",
      baseBranch: "formic/integration",
      title: "T-1",
      body: "",
    });

    await repository().updateTicket(ticket.id, {
      status: "review",
      stage: 6,
      branchName: pull.headBranch,
      prNumber: pull.number,
      prUrl: pull.url,
    });

    return pull;
  }

  /**
   * A checkout in a sandbox where git can be told to fail, so the merge path
   * that needs a real one is reachable. It hands back the raw workspaces it
   * made, so a test can count the attempts made inside them.
   */
  function sandboxCheckouts(fail: (command: string) => boolean): MemoryWorkspace[] {
    const raws: MemoryWorkspace[] = [];
    setCheckoutFactory(async (request) => {
      const raw = new MemoryWorkspace({}, (command) =>
        fail(command)
          ? {
              exitCode: 128,
              stdout: "",
              stderr: "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
              timedOut: false,
            }
          : { exitCode: 0, stdout: "", stderr: "", timedOut: false },
      );
      raws.push(raw);
      return {
        workspace: scopedWorkspace(raw, request.ticket.fileScope),
        raw,
        sandboxId: "e2b_test",
        async dispose() {},
      };
    });
    return raws;
  }

  it("has the Reviewer Agent resolve a conflicted pull request instead of parking it", async () => {
    const reviewer = new StubReviewer();
    useAgents(new StubCoder(writesInScope()), reviewer);
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, true);
    MockVcsClient.setPull(pull.number, { mergeable: false });

    await sweepOpenPullRequests(PROJECT);
    await until(async () => reviewer.reviews.length > 0, "the Reviewer Agent to be handed the conflict");
    await until(
      async () => (await new MockVcsClient(REPO).pullRequest(pull.number)).mergeable === true,
      "the base to be brought in",
    );

    expect(reviewer.reviews[0]!.conflicts).toBeDefined();
    expect((await repository().ticketDetail(ticket.id))!.status).not.toBe("blocked");
  });

  it("parks a pull request that was closed without merging", async () => {
    useAgents(new StubCoder(writesInScope()), new StubReviewer());
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, true);
    MockVcsClient.setPull(pull.number, { state: "closed" });

    await sweepOpenPullRequests(PROJECT);

    const after = (await repository().ticketDetail(ticket.id))!;
    expect(after.status).toBe("blocked");
    expect(after.blockedReason).toContain("was closed without merging");
  });

  it("merges a head no report is coming for, rather than waiting on one", async () => {
    useAgents(new StubCoder(writesInScope()), new StubReviewer());
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, true);
    // The review vouched for the head it was made on, and GitHub then brought
    // the base in — which moves the head without a `synchronize` this board
    // acts on. No check on the new head ever reports here, so the sweep is the
    // only thing left looking at the card.
    await repository().updateTicket(ticket.id, { reviewedSha: pull.headSha });
    const moved = MockVcsClient.bringBaseIn(pull.number);
    MockVcsClient.setChecks(pull.number, "success");

    await sweepOpenPullRequests(PROJECT);
    await until(
      async () => (await repository().ticketDetail(ticket.id))!.status === "merged",
      "the sweep to carry the approval and merge",
    );

    // The approval carried across the base GitHub brought in, and the green
    // head merged on it: nobody was asked for anything.
    expect((await repository().ticketDetail(ticket.id))!.reviewedSha).toBe(moved);
  });

  it("starts no review when a sweep asks and no report has", async () => {
    const reviewer = new StubReviewer();
    useAgents(new StubCoder(writesInScope()), reviewer);
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, true);

    // Green CI and nothing reviewed: a report is what starts a review. The
    // sweep asks every half-minute, so an attempt spent per tick would park
    // the card at its review ceiling within two minutes of waiting.
    await reviewPullRequest(PROJECT, pull.number, pull.headSha, { startReview: false });

    expect(reviewer.reviews).toHaveLength(0);
    const after = (await repository().ticketDetail(ticket.id))!;
    expect(after.attempts).toBe(0);
    expect(after.status).toBe("review");
  });

  describe("with GitHub's reports switched on", () => {
    beforeEach(() => {
      vi.stubEnv("GITHUB_WEBHOOK_SECRET", "secret");
      resetEnvCache();
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      resetEnvCache();
    });

    it("reviews a green head whose report never came, once however often it sweeps", async () => {
      const reviewer = new StubReviewer();
      useAgents(new StubCoder(writesInScope()), reviewer);
      const ticket = await seedTicket();
      const pull = await openPullRequestFor(ticket, true);
      // CI finished while the Coder Agent still had the card, so its report
      // was dropped: nothing else will start this review.
      MockVcsClient.setChecks(pull.number, "success");

      await sweepOpenPullRequests(PROJECT);
      await until(
        async () => (await repository().ticketDetail(ticket.id))!.status === "merged",
        "the sweep to review and merge the unreviewed head",
      );
      resetPullRequestSweep();
      await sweepOpenPullRequests(PROJECT);

      expect(reviewer.reviews).toHaveLength(1);
    });

    it("starts no second review of a head a review was already handed", async () => {
      const reviewer = new StubReviewer();
      useAgents(new StubCoder(writesInScope()), reviewer);
      const ticket = await seedTicket();
      const pull = await openPullRequestFor(ticket, true);
      await repository().updateTicket(ticket.id, { reviewedHead: pull.headSha });

      await reviewPullRequest(PROJECT, pull.number, pull.headSha, { startReview: false, startUnreviewed: true });

      expect(reviewer.reviews).toHaveLength(0);
      expect((await repository().ticketDetail(ticket.id))!.attempts).toBe(0);
    });
  });

  it("resolves a conflict noticed when CI reports, too", async () => {
    const reviewer = new StubReviewer();
    useAgents(new StubCoder(writesInScope()), reviewer);
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, true);
    MockVcsClient.setPull(pull.number, { mergeable: false });

    await reviewPullRequest(PROJECT, pull.number, pull.headSha);

    expect(reviewer.reviews).toHaveLength(1);
    expect(reviewer.reviews[0]!.conflicts).toBeDefined();
    expect((await new MockVcsClient(REPO).pullRequest(pull.number)).mergeable).toBe(true);
  });

  it("shows the Reviewer Agent the common ancestor, and why each side changed the conflicted files", async () => {
    const reviewer = new StubReviewer();
    useAgents(new StubCoder(writesInScope()), reviewer);
    const commands: string[] = [];
    setCheckoutFactory(async (request) => {
      const raw = new MemoryWorkspace({}, (command) => {
        commands.push(command);
        const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
        if (command.includes("--diff-filter=U")) return ok("src/lib/feature/load.ts\n");
        if (command.includes("merge --no-commit")) return { exitCode: 1, stdout: "", stderr: "CONFLICT", timedOut: false };
        if (command.includes("grep -qE")) return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
        if (command.startsWith("git log") && command.includes("HEAD..refs/formic/base")) {
          return ok("abc1234 T-9: rename load to fetch\nOne name for it everywhere.\n@@formic-commit-end@@\n");
        }
        if (command.startsWith("git log")) return ok("def5678 T-1: validate input\n\n@@formic-commit-end@@\n");
        return ok();
      });
      return { workspace: scopedWorkspace(raw, request.ticket.fileScope), raw, sandboxId: "e2b_test", async dispose() {} };
    });
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, true);
    MockVcsClient.setPull(pull.number, { mergeable: false });

    await reviewPullRequest(PROJECT, pull.number, pull.headSha);

    expect(commands.some((c) => c.includes("-c merge.conflictStyle=diff3 merge --no-commit"))).toBe(true);
    const review = reviewer.reviews[0]!;
    expect(review.conflicts).toEqual(["src/lib/feature/load.ts"]);
    expect(review.conflictHistory).toEqual({
      base: ["abc1234 T-9: rename load to fetch\nOne name for it everywhere."],
      branch: ["def5678 T-1: validate input"],
    });
    const brief = reviewBrief(review);
    expect(brief).toContain("the common ancestor both started from");
    expect(brief).toContain("- abc1234 T-9: rename load to fetch\n  One name for it everywhere.");
    expect(brief).toContain("- def5678 T-1: validate input");
  });

  it("rebuilds a conflict the Reviewer Agent is out of goes on, on the current code, rather than park it", async () => {
    const reviewer = new StubReviewer();
    useAgents(new StubCoder(writesInScope()), reviewer);
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, true);
    const oldBranch = (await repository().ticketDetail(ticket.id))!.branchName;
    await repository().updateTicket(ticket.id, { attempts: ATTEMPT_DEFAULTS.review });
    MockVcsClient.setPull(pull.number, { mergeable: false });

    await reviewPullRequest(PROJECT, pull.number, pull.headSha);

    // Not parked: the old pull request is closed, its branch kept, and the
    // Coder builds the change again from the current code, on a new one.
    expect(reviewer.reviews).toHaveLength(0);
    expect((await new MockVcsClient(REPO).pullRequest(pull.number)).state).toBe("closed");
    await until(async () => {
      const t = (await repository().ticketDetail(ticket.id))!;
      return t.prNumber !== null && t.prNumber !== pull.number;
    }, "the rebuilt pull request");
    const rebuilt = (await repository().ticketDetail(ticket.id))!;
    expect(rebuilt.status).not.toBe("blocked");
    expect(rebuilt.branchName).not.toBe(oldBranch);
    expect((await noteTexts(PROJECT, ticket.id)).some((n) => n.includes(`on the branch ${oldBranch}`))).toBe(true);

  });

  it("parks a conflict for the person, asking which change should win, when the ticket was already rebuilt once", async () => {
    const reviewer = new StubReviewer();
    useAgents(new StubCoder(writesInScope()), reviewer);
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, true);
    await addNote(PROJECT, ticket.id, "Rebuilt on the current code after a conflict the review could not resolve. The previous attempt is pull request #1.");
    await repository().updateTicket(ticket.id, { attempts: ATTEMPT_DEFAULTS.review });
    MockVcsClient.setPull(pull.number, { mergeable: false });

    await reviewPullRequest(PROJECT, pull.number, pull.headSha);

    const after = (await repository().ticketDetail(ticket.id))!;
    expect(reviewer.reviews).toHaveLength(0);
    expect(after.status).toBe("blocked");
    expect(after.stalledIn).toBe("in_review");
    expect(after.blockedReason).toContain(`#${pull.number} conflicts with`);
    expect(after.blockedReason).toContain("which should win");
    expect((await new MockVcsClient(REPO).pullRequest(pull.number)).state).toBe("open");
  });

  it("brings the base in through GitHub when the sandbox cannot fetch it", async () => {
    const reviewer = new StubReviewer();
    useAgents(new StubCoder(writesInScope()), reviewer);
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, true);
    MockVcsClient.setPull(pull.number, { mergeable: false });
    // The mock's pull request is a live object it moves the head of, so the
    // head the review approved is read out before anything can move it.
    const approved = pull.headSha;
    await repository().updateTicket(ticket.id, { reviewedSha: approved });
    // A sandbox that cannot reach GitHub: the fetch fails, and says why.
    const raws = sandboxCheckouts((command) => command.includes("refs/formic/base"));

    await reviewPullRequest(PROJECT, pull.number, approved);
    // CI on the head GitHub made merges it, with nobody in the loop.
    await until(
      async () => (await repository().ticketDetail(ticket.id))!.status === "merged",
      "the card to merge on its own",
    );

    const after = (await repository().ticketDetail(ticket.id))!;
    // Nobody was handed a conflict nobody had looked at.
    expect(reviewer.reviews.filter((r) => (r.conflicts?.length ?? 0) > 0)).toHaveLength(0);
    // It went at the fetch more than once before going around the sandbox.
    const tries = raws[0]!.commands.filter((c) => c.includes("refs/formic/base"));
    expect(tries.length).toBeGreaterThan(1);
    // GitHub brought the base in, and the approval carried across it.
    expect(after.reviewedSha).not.toBe(approved);
    const client: VcsClient = new MockVcsClient(REPO);
    expect(await client.bringsInBase(approved, after.reviewedSha!, "formic/integration")).toBe(true);
  });

  it("parks a conflict it could not reach, saying what each side said", async () => {
    useAgents(new StubCoder(writesInScope()), new StubReviewer());
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, true);
    MockVcsClient.setPull(pull.number, { mergeable: false });
    MockVcsClient.refuseBaseUpdate(pull.number, "Branch cannot be updated. The head branch is behind.");
    sandboxCheckouts(() => true);

    await reviewPullRequest(PROJECT, pull.number, pull.headSha);

    const after = (await repository().ticketDetail(ticket.id))!;
    expect(after.status).toBe("blocked");
    expect(after.stalledIn).toBe("in_review");
    expect(after.blockedReason).toContain("could not bring the base in");
    // The sandbox's own words reach the card, not just its exit code, and so
    // does GitHub's: they are the two halves of why nobody could fix it.
    expect(after.blockedReason).toContain("git fetch exited 128: fatal: could not read Username");
    expect(after.blockedReason).toContain("The head branch is behind");
    // And what a person can do about it.
    expect(after.blockedReason).toContain('Say "resume"');
    // A plain "resume" needs no agent to act on it, and lands the card back in
    // the column whose agent re-runs — which is what clears the ceiling too.
    expect(after.blockedReason).toContain("Reviewer Agent tries again");
  });

  it("sends the ticket back when the Reviewer Agent says the conflict needs the work redone", async () => {
    const reviewer = new StubReviewer(async () => "Both sides rewrote the same function.");
    useAgents(new StubCoder(writesInScope()), reviewer);
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, true);
    MockVcsClient.setPull(pull.number, { mergeable: false });

    await reviewPullRequest(PROJECT, pull.number, pull.headSha);

    expect(await noteTexts(PROJECT, ticket.id)).toContain(
      "Sent back by review: Both sides rewrote the same function.",
    );
  });

  it("stops after the retry ceiling and says which check is failing", async () => {
    useAgents(new StubCoder(writesInScope()), new StubReviewer(fixesInScope));
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, false);

    // Red results on the same commit: a fix each time, then the card stops.
    for (let i = 0; i <= ATTEMPT_DEFAULTS.review; i++) {
      await reviewPullRequest(PROJECT, pull.number, pull.headSha);
    }
    await until(
      async () => (await repository().ticketDetail(ticket.id))?.status === "blocked",
      "the card to stop",
    );

    const after = (await repository().ticketDetail(ticket.id))!;
    expect(after.attempts).toBe(ATTEMPT_DEFAULTS.review);
    expect(after.status).toBe("blocked");
    expect(after.stalledIn).toBe("in_review");
    expect(after.blockedReason).toContain("ci / test");
    // Title / subtitle / description: the subtitle is line 1, the rest says what to do.
    expect(after.blockedReason?.startsWith("Out of reviews")).toBe(true);
    expect(after.blockedReason?.split("\n").length).toBeGreaterThan(1);
  });

  it("says the failing commit was approved when a check fails on it at the ceiling", async () => {
    useAgents(new StubCoder(writesInScope()), new StubReviewer());
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, false);
    // The reviewer approved this head, CI went red on exactly it, and the
    // ceiling is reached before another review can be spent on it.
    await repository().updateTicket(ticket.id, { attempts: ATTEMPT_DEFAULTS.review, reviewedSha: pull.headSha });

    await reviewPullRequest(PROJECT, pull.number, pull.headSha);

    const after = (await repository().ticketDetail(ticket.id))!;
    expect(after.status).toBe("blocked");
    expect(after.stalledIn).toBe("in_review");
    // Not "a check is failing": which check, on an approved commit, and what
    // the person is being asked to decide.
    expect(after.blockedReason).toContain("the commit the Reviewer Agent approved");
    expect(after.blockedReason).toContain("ci / test");
    expect(after.blockedReason).toContain("Re-run ci / test on GitHub");
    // The cheap way out on the board is named too, since a plain "resume"
    // lands the card back in In Review, which gives the reviews a fresh count.
    expect(after.blockedReason).toContain('say "resume"');
    expect(after.blockedReason?.startsWith("Out of reviews")).toBe(true);
  });

  it("announces a ticket parked at the ceiling once, however often it is reviewed again", async () => {
    useAgents(new StubCoder(writesInScope()), new StubReviewer());
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, false);
    await repository().updateTicket(ticket.id, { attempts: ATTEMPT_DEFAULTS.review, reviewedSha: pull.headSha });

    const stops = async () =>
      (await repository().eventsAfter(PROJECT, 0)).filter((e) => {
        const p = e.payload as { type: string; cardId?: string; status?: string };
        return p.type === "card.status" && p.cardId === ticket.id && p.status === "blocked";
      }).length;
    await reviewPullRequest(PROJECT, pull.number, pull.headSha);
    expect(await stops()).toBe(1);

    // A sweep or another CI report looks at the parked ticket again.
    await reviewPullRequest(PROJECT, pull.number, pull.headSha);
    await reviewPullRequest(PROJECT, pull.number, pull.headSha);
    expect(await stops()).toBe(1);
  });

  it("ignores a result about a commit that is no longer the head", async () => {
    useAgents(new StubCoder(writesInScope()), new StubReviewer());
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, false);

    await reviewPullRequest(PROJECT, pull.number, "a-sha-from-two-pushes-ago");

    const after = (await repository().ticketDetail(ticket.id))!;
    expect(after.attempts).toBe(0);
  });

  it("reviews a green pull request against the ticket before it merges", async () => {
    const reviewer = new StubReviewer();
    useAgents(new StubCoder(writesInScope()), reviewer);
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, true);

    await reviewPullRequest(PROJECT, pull.number, pull.headSha);

    expect(reviewer.reviews).toHaveLength(1);
    expect(reviewer.reviews[0]!.checks).toEqual([]);
    expect(reviewer.reviews[0]!.task.acceptanceCriteria).toEqual(["It is done"]);
    const after = (await repository().ticketDetail(ticket.id))!;
    expect(after.status).toBe("merged");
    expect(after.reviewedSha).toBe(pull.headSha);
  });

  it("hands the reviewer red CI, and sends it back to the Coder with the failure when the review has no fix", async () => {
    const reviewer = new StubReviewer();
    useAgents(new StubCoder(writesInScope()), reviewer);
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, false);

    await reviewPullRequest(PROJECT, pull.number, pull.headSha);

    expect(reviewer.reviews[0]!.checks.map((c) => c.name)).toEqual(["ci / test"]);
    const after = (await repository().ticketDetail(ticket.id))!;
    // Not stopped for the person: the Coder takes it on the same pull request.
    expect(after.status).not.toBe("blocked");
    expect(after.blockedReason ?? "").not.toContain("Close the pull request");
    expect((await noteTexts(PROJECT, ticket.id)).some((n) => n.includes("the review found no fix") && n.includes("ci / test"))).toBe(true);
  });

  it("brings main in rather than stop, when red CI has no fix and the branch is behind main", async () => {
    useAgents(new StubCoder(writesInScope()), new StubReviewer());
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, false);
    MockVcsClient.behindBase(pull.number);

    await reviewPullRequest(PROJECT, pull.number, pull.headSha);

    await until(async () => (await repository().ticketDetail(ticket.id))!.status !== "blocked" &&
      (await vcsHead(pull.number)) !== pull.headSha, "main brought in");
    expect((await repository().ticketDetail(ticket.id))!.blockedReason ?? "").not.toContain("had no fix");
  });

  it("has the reviewer fix CI that went red while it approved the diff", async () => {
    let reviews = 0;
    const reviewer = new StubReviewer(async (workspace, input) => {
      if (++reviews === 1) {
        // CI fails while it reads the diff; it approves without a change.
        MockVcsClient.setChecks(pull.number, "failure");
        return;
      }
      await fixesInScope(workspace, input);
      MockVcsClient.setChecks(pull.number, "success");
    });
    useAgents(new StubCoder(writesInScope()), reviewer);
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, false);
    MockVcsClient.setChecks(pull.number, "cancelled");

    await reviewPullRequest(PROJECT, pull.number, pull.headSha);

    await until(
      async () => (await repository().ticketDetail(ticket.id))?.status === "merged",
      "the fixed ticket to merge",
    );
    expect(reviewer.reviews[0]!.ciRunning).toBe(true);
    expect(reviewer.reviews[1]!.checks.map((c) => c.name)).toEqual(["ci / test"]);
  });

  it("sends a ticket back to the Coder Agent with the reviewer's reason", async () => {
    let reviews = 0;
    const reviewer = new StubReviewer(async () =>
      ++reviews === 1 ? "The export ignores archived cards." : undefined,
    );
    const coder = new StubCoder(writesInScope());
    useAgents(coder, reviewer);
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, true);

    await reviewPullRequest(PROJECT, pull.number, pull.headSha);

    await until(
      async () => (await repository().ticketDetail(ticket.id))?.status === "merged",
      "the reworked ticket to merge",
    );
    expect(reviews).toBe(2);
    // The coder was briefed with the reason, and worked on the same pull request.
    expect(coder.tasks[0]!.notes?.at(-1)).toContain("The export ignores archived cards.");
    expect((await repository().ticketDetail(ticket.id))!.prNumber).toBe(pull.number);
  });

  it("does not treat a cancelled check as a failure", async () => {
    useAgents(new StubCoder(writesInScope()), new StubReviewer());
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, false);

    // Nothing ran, so there is nothing to fix and nothing to merge: the
    // diff is reviewed as it would be alongside running CI, and waits.
    MockVcsClient.setChecks(pull.number, "cancelled");
    await reviewPullRequest(PROJECT, pull.number, pull.headSha);

    const after = (await repository().ticketDetail(ticket.id))!;
    expect(after.reviewedSha).toBe(pull.headSha);

    // Another report on the same head does not review it again.
    await reviewPullRequest(PROJECT, pull.number, pull.headSha);
    expect((await repository().ticketDetail(ticket.id))!.attempts).toBe(after.attempts);
  });

  it("spends one review on a head whose review fell over, not one per report", async () => {
    // The provider is out of quota, so nothing was read. A commit finishing
    // four checks arrives as four reports, and each of them used to start a
    // review of its own: four runs of the In Review agent, and a card parked
    // at its ceiling saying it had been reviewed four times.
    const reviewer = new FallingOverReviewer(
      "ClinePass is rate limiting this key (HTTP 429). Wait a minute, then move the card back to retry.",
    );
    useAgents(new StubCoder(writesInScope()), reviewer);
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, true);

    for (let i = 0; i < 4; i++) {
      await reviewPullRequest(PROJECT, pull.number, pull.headSha);
    }

    const after = (await repository().ticketDetail(ticket.id))!;
    expect(reviewer.reviews).toHaveLength(1);
    expect(after.attempts).toBe(1);
    // The card says what actually happened, rather than asking a person to
    // settle four reviews that never read the diff.
    expect(after.blockedReason).toContain("429");
    expect(after.blockedReason).not.toContain("without being approved");
  });

  it("merges an approved pull request once its base is brought in, without reviewing it again", async () => {
    const reviewer = new StubReviewer();
    useAgents(new StubCoder(writesInScope()), reviewer);
    const ticket = await seedTicket();
    const pull = await openPullRequestFor(ticket, false);

    // Approved while CI runs.
    MockVcsClient.setChecks(pull.number, "cancelled");
    await reviewPullRequest(PROJECT, pull.number, pull.headSha);
    expect(reviewer.reviews).toHaveLength(1);

    // Bringing the base in moves the head; CI on the new head passes.
    const head = MockVcsClient.bringBaseIn(pull.number);
    MockVcsClient.setChecks(pull.number, "success");
    await reviewPullRequest(PROJECT, pull.number, head);

    expect(reviewer.reviews).toHaveLength(1);
    const after = (await repository().ticketDetail(ticket.id))!;
    expect(after.status).toBe("merged");
    expect(after.reviewedSha).toBe(head);
  });

  it("releases a dependent ticket when the one it waits on merges", async () => {
    useAgents(new StubCoder(writesInScope()), new StubReviewer());

    const repo = repository();
    const epic = await repo.createEpic({
      projectId: PROJECT,
      title: "Chained",
      rawRequest: "One then the other",
      position: 1,
    });
    const created = await repo.createTickets([
      {
        epicId: epic.id,
        key: "T-1",
        title: "First",
        description: "First",
        acceptanceCriteria: ["a"],
        fileScope: ["src/lib/one"],
        size: "S",
        position: 1,
        dependsOnKeys: [],
      },
      {
        epicId: epic.id,
        key: "T-2",
        title: "Second",
        description: "Second",
        acceptanceCriteria: ["b"],
        fileScope: ["src/lib/two"],
        size: "S",
        position: 2,
        dependsOnKeys: ["T-1"],
      },
    ]);

    const second = created.find((c) => c.key === "T-2")!;
    expect(second.status).toBe("waiting");

    const first = (await repo.ticketDetail(created[0]!.id))!;
    const pull = await openPullRequestFor(first, true);
    await reviewPullRequest(PROJECT, pull.number, pull.headSha);

    expect((await repo.ticketDetail(first.id))!.status).toBe("merged");
    expect((await repo.ticketDetail(second.id))!.status).toBe("ready");
  });

  it("treats a redelivered result as already handled", async () => {
    const repo = repository();
    expect(await repo.claimDelivery("7:abc:ci")).toBe(true);
    expect(await repo.claimDelivery("7:abc:ci")).toBe(false);
    expect(await repo.claimDelivery("7:def:ci")).toBe(true);
  });
});

describe("work that needs files outside the ticket's scope", () => {
  const writesOutside = async (workspace: Workspace, task: CoderTask) => {
    await workspace.writeFile(`${task.fileScope[0]}/thing.ts`, "export const a = 1;\n");
    await workspace.writeFile("src/app/page.tsx", "export default null;\n");
  };

  /** Another ticket, running in src/app for as long as it takes `work`. */
  async function whileRunningInApp<T>(epicId: string, work: () => Promise<T>): Promise<T> {
    const repo = repository();
    const [other] = await repo.createTickets([
      {
        epicId,
        key: "T-9",
        title: "The app shell",
        description: "The app shell.",
        acceptanceCriteria: ["It renders"],
        fileScope: ["src/app"],
        size: "M",
        position: 9,
        dependsOnKeys: [],
      },
    ]);
    await repo.updateTicket(other!.id, { status: "running" });
    try {
      return await work();
    } finally {
      await repo.updateTicket(other!.id, { status: "review" });
    }
  }

  /**
   * Runs the coder until it asks, and stands its kept work on the branch.
   * It only asks when a running ticket is using the files it needs.
   */
  async function asked(): Promise<TicketDetail> {
    const ticket = await seedTicket({ fileScope: ["src/lib/feature"] });
    await whileRunningInApp(ticket.epicId, () => runCoderAgent(PROJECT, ticket.id));
    const after = (await repository().ticketDetail(ticket.id))!;
    MockVcsClient.stage(
      after.branchName!,
      ["src/lib/feature/thing.ts", "src/app/page.tsx"],
      "T-1: did the thing\n\ndetails",
    );
    return after;
  }

  it("takes the files into its scope when no running ticket is using them, and carries on", async () => {
    useAgents(new StubCoder(writesOutside), new StubReviewer());
    const ticket = await seedTicket({ fileScope: ["src/lib/feature"] });

    await runCoderAgent(PROJECT, ticket.id);

    const after = (await repository().ticketDetail(ticket.id))!;
    expect(after.fileScope).toEqual(["src/app/page.tsx", "src/lib/feature"]);
    expect(after.scopeRequest).toEqual([]);
    expect(after.prNumber).not.toBeNull();
    const chat = (await repository().cardChatMessages(after.id)).messages;
    expect(chat.at(-1)!.content).toContain("src/app/page.tsx");
  });

  it("keeps the work, takes the files into its scope and queues, without asking", async () => {
    useAgents(new StubCoder(writesOutside), new StubReviewer());
    const after = await asked();

    expect(after.status).toBe("queued");
    expect(after.fileScope).toEqual(["src/app/page.tsx", "src/lib/feature"]);
    expect(after.scopeRequest).toEqual(["src/app/page.tsx"]);
    expect(after.blockedReason).toContain("T-9");
    expect(after.prNumber).toBeNull();
    const chat = (await repository().cardChatMessages(after.id)).messages;
    expect(chat.at(-1)).toMatchObject({ role: "assistant" });
    expect(chat.at(-1)!.content).toContain("src/app/page.tsx");
    expect(chat.at(-1)!.content).not.toMatch(/say yes/i);
  });

  it("carries the kept work on to a pull request once the files are free, with no one answering", async () => {
    const coder = new StubCoder(writesOutside);
    useAgents(coder, new StubReviewer());
    const ticket = await asked();
    const repo = repository();
    const other = (await repo.boardCards(PROJECT)).find((c) => c.key === "T-9")!;

    // T-9 stops running: T-1's turn comes, with no one moving it.
    await publish(PROJECT, {
      type: "card.status",
      cardId: other.id,
      kind: "ticket",
      status: "review",
      stalledIn: null,
      stage: 0,
      blockedReason: null,
    });

    await until(async () => !!(await repo.ticketDetail(ticket.id))?.prNumber, "the kept work's pull request");
    const after = (await repo.ticketDetail(ticket.id))!;
    expect(after.fileScope).toEqual(["src/app/page.tsx", "src/lib/feature"]);
    expect(after.scopeRequest).toEqual([]);
    expect(after.summary).toBe("did the thing");
    // Carried on, not done again.
    expect(coder.tasks).toHaveLength(1);
  });
});

describe("taskFor's follow-ups", () => {
  const base = { id: "t", key: "T-1", title: "x", description: "", acceptanceCriteria: [], fileScope: [] } as unknown as TicketDetail;

  it("turns each recorded follow-up into a line with what became of it", () => {
    const followUps: FollowUp[] = [
      { title: "Added one", why: "", points: 1, need: "needed", outcome: { kind: "added", key: "EPIC-6-T14", cardId: "c" } },
      { title: "Asked one", why: "", points: 2, need: "nice", outcome: { kind: "pending" } },
      { title: "Sent one", why: "", points: null, need: "nice", outcome: { kind: "proposed", messageId: "m" } },
      { title: "Dismissed one", why: "", points: 3, need: "nice", outcome: { kind: "dismissed" } },
    ];
    expect(taskFor({ ...base, followUps }).followUps).toEqual([
      "Added one (1 pt): added as EPIC-6-T14",
      "Asked one (2 pt): waiting for the person",
      "Sent one: waiting for the person",
      "Dismissed one (3 pt): dismissed",
    ]);
  });

  it("leaves the field out when there are none", () => {
    expect(taskFor({ ...base, followUps: [] })).not.toHaveProperty("followUps");
  });
});
