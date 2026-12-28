import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCoderAgent } from "@/lib/coder/pipeline";
import { setCheckoutFactory } from "@/lib/coder/checkout";
import { approve, markMergedExternally, resetPullRequestSweep, reviewPullRequest } from "@/lib/review/pipeline";
import { resetMergeLanes } from "@/lib/review/lane";
import { settleLaunched, startRun } from "@/lib/agents/pipeline";
import { savePreset } from "@/lib/agents/presets";
import { applyTransition, createTodoItem, redraftTicket, advanceQueens } from "@/lib/board/service";
import { startQueued } from "@/lib/board/queue";
import { orderNewEpic } from "@/lib/board/epic-order";
import { resetAgents, setAgents } from "@/lib/agents/registry";
import { MockArchitectAgent, MockProductAgent, MockShowcaseAgent } from "@/lib/agents/mock";
import type { AgentContext, AgentOutcome, CodeChange, CoderAgent, CoderTask, ReviewTask, ReviewVerdict, ReviewerAgent } from "@/lib/agents/ports";
import { MemoryWorkspace, scopedWorkspace, type Workspace } from "@/lib/sandbox/workspace";
import { ask } from "@/lib/agents/card-chat";
import { questionReason } from "@/lib/domain/question";
import { repository } from "@/lib/db";
import { scoreOf } from "@/lib/colony/game";
import { publish } from "@/lib/events/bus";
import { MockVcsClient, resetVcs, setVcs } from "@/lib/vcs";
import { whyItFailed } from "@/lib/runner/runner";
import { workedOn } from "@/lib/agents/limit-lift";
import { hold, RECHECK_MS, recheckReason, resetRechecks } from "@/lib/board/recheck";
import { specChanged } from "@/lib/pm/recheck";
import { connect, defaultFactory } from "@/lib/domain/factory";
import { build, carriers, tune } from "@/lib/factory/edit";
import { localUser } from "@/lib/auth/user";
import { noteTexts } from "@/lib/coder/notes";

/**
 * A busy board, end to end: several tickets overlapping, a merge, and a
 * misread usage limit, all at once. Each of these is tested on its own
 * elsewhere; this is where they meet, because that is where the board
 * broke before (AGENTS.md, "The board decides what it can").
 *
 * The one rule held here: none of it lands on the person. No ticket stops
 * to ask, no proposal appears in the PM chat, and no mark outlives the
 * evidence against it.
 */

const PROJECT = "project_default";
const REPO = "acme/widgets";
const NO_USAGE = { model: "stub", tokensIn: 0, tokensOut: 0, costCents: 0 };

/** Writes inside its scope and in src/app, which another ticket is writing. */
class OverlappingCoder implements CoderAgent {
  tasks: CoderTask[] = [];
  async implement(_ctx: AgentContext, input: { task: CoderTask; workspace: Workspace }): Promise<AgentOutcome<CodeChange>> {
    this.tasks.push(input.task);
    await input.workspace.writeFile(`${input.task.fileScope.find((p) => p.startsWith("src/lib"))}/thing.ts`, "export const a = 1;\n");
    await input.workspace.writeFile("src/app/page.tsx", "export default null;\n");
    return { ok: true, value: { summary: "did the thing", detail: "details", verifiedWith: "npm test", handoff: [], followUps: [] }, usage: NO_USAGE };
  }
}

/** Holds every ticket it is given until `release`, so the colony stays full while the test looks. */
class GatedCoder implements CoderAgent {
  started: string[] = [];
  release!: () => void;
  private gate = new Promise<void>((resolve) => (this.release = resolve));
  async implement(_ctx: AgentContext, input: { task: CoderTask; workspace: Workspace }): Promise<AgentOutcome<CodeChange>> {
    this.started.push(input.task.key);
    await this.gate;
    return { ok: true, value: { summary: "did the thing", detail: "details", verifiedWith: "npm test", handoff: [], followUps: [] }, usage: NO_USAGE };
  }
}

class ApprovingReviewer implements ReviewerAgent {
  async review(_ctx: AgentContext, _input: ReviewTask): Promise<AgentOutcome<ReviewVerdict>> {
    return { ok: true, value: { summary: "ok", detail: "", verifiedWith: null, sendBack: null, followUps: [] }, usage: NO_USAGE };
  }
}

async function until(predicate: () => Promise<boolean>, what: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

let vcs: MockVcsClient;

beforeEach(() => {
  // The first repository() call in a process loads the demo board, with two
  // tickets already running. Make that call here, then drop the store, so
  // every test starts on the same empty board whichever runs first. CI
  // shuffles the order: the Lv 3 burst test, run first, found two of its
  // three slots taken.
  repository();
  (globalThis as { __formicMemoryStore?: unknown }).__formicMemoryStore = undefined;
  MockVcsClient.reset();
  resetMergeLanes();
  resetAgents();
  resetVcs();
  resetPullRequestSweep();
  setCheckoutFactory(null);
  vi.stubEnv("FORMIC_FACTORY", "on");
  vcs = new MockVcsClient(REPO);
  setVcs(vcs);
});

afterEach(() => settleLaunched(15_000), 20_000);

describe("a busy board", () => {
  it("settles overlapping scope, a merge and a misread limit without asking the person anything", async () => {
    const coder = new OverlappingCoder();
    setAgents({
      product: new MockProductAgent(),
      architect: new MockArchitectAgent(),
      coder,
      reviewer: new ApprovingReviewer(),
      showcase: new MockShowcaseAgent(),
    });
    const repo = repository();
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const base = { epicId: epic.id, description: "d", acceptanceCriteria: ["c"], size: "M" as const, dependsOnKeys: [] };
    const [feature, shell, red, merging] = await repo.createTickets([
      { ...base, key: "T-1", title: "Feature", fileScope: ["src/lib/feature"], position: 1 },
      { ...base, key: "T-2", title: "Shell", fileScope: ["src/app"], position: 2 },
      { ...base, key: "T-3", title: "Red", fileScope: ["src/lib/red"], position: 3 },
      { ...base, key: "T-4", title: "Merging", fileScope: ["src/lib/merging"], position: 4 },
    ]);

    // T-2 is running in src/app, which T-1's work turns out to need.
    await repo.updateTicket(shell!.id, { status: "running" });

    // T-3 is blocked on red CI, its branch behind main.
    const redPull = await vcs.openPullRequest({ headBranch: "t-3", baseBranch: "main", title: "T-3", body: "" });
    await repo.updateTicket(red!.id, { status: "blocked", stalledIn: "in_review", stage: 6, prNumber: redPull.number, branchName: "t-3", blockedReason: "CI is red." });
    MockVcsClient.behindBase(redPull.number);

    // T-4 is in review and about to merge.
    const mergingPull = await vcs.openPullRequest({ headBranch: "t-4", baseBranch: "main", title: "T-4", body: "" });
    await repo.updateTicket(merging!.id, { status: "review", stage: 6, prNumber: mergingPull.number, branchName: "t-4" });

    // An agent was marked out of usage off a misread log.
    const worker = await savePreset({ name: "worker", provider: "claude-code", model: "", prompt: "x", ownerId: "u1", secretName: "SHARED" });
    const sibling = await savePreset({ name: "sibling", provider: "claude-code", model: "", prompt: "x", ownerId: "u1", secretName: "SHARED" });
    for (const p of [worker, sibling]) {
      await repo.setPresetLimit(p.id, { until: new Date(Date.now() + 5 * 3_600_000), note: "Claude Code hit its usage limit." });
    }

    // T-1 runs and needs T-2's files.
    await repo.updateTicket(feature!.id, { status: "running" });
    await runCoderAgent(PROJECT, feature!.id);
    const queued = (await repo.ticketDetail(feature!.id))!;
    expect(queued.status).toBe("queued");
    expect(queued.fileScope).toContain("src/app/page.tsx");
    // The mock checkout pushes nothing: stand the kept work on its branch.
    MockVcsClient.stage(queued.branchName!, ["src/lib/feature/thing.ts", "src/app/page.tsx"], "T-1: did the thing");

    // T-4 merges: T-3 takes main in on its own.
    await markMergedExternally(PROJECT, mergingPull.number);
    await until(async () => (await repo.ticketDetail(red!.id))!.status === "review", "T-3 brought up to date");

    // The account is seen working: the mark lifts from both agents on it.
    const run = startRun(PROJECT, "coder", { presetId: worker.id });
    await run.finish({ ok: true, value: null, usage: { model: "m", tokensIn: 10, tokensOut: 10, costCents: 0 } });
    for (const p of [worker, sibling]) {
      expect((await repo.presetForRun(p.id))!.preset.limitedUntil).toBeNull();
    }

    // T-2 stops: T-1 carries on from its kept work, on its own.
    await repo.updateTicket(shell!.id, { status: "review" });
    await publish(PROJECT, { type: "card.status", cardId: shell!.id, kind: "ticket", status: "review", stalledIn: null, stage: 0, blockedReason: null });
    await until(async () => !!(await repo.ticketDetail(feature!.id))?.prNumber, "T-1's pull request");
    expect(coder.tasks).toHaveLength(1);

    // Nothing landed on the person.
    const proposals = (await repo.assistantMessages(PROJECT)).messages.flatMap((m) => m.proposals);
    expect(proposals).toEqual([]);
    const cards = await repo.boardCards(PROJECT);
    expect(cards.filter((c) => c.kind === "ticket" && c.status === "blocked").map((c) => c.key)).toEqual([]);
    for (const card of cards) {
      const chat = (await repo.cardChatMessages(card.id)).messages;
      expect(chat.map((m) => m.content).join("\n")).not.toMatch(/say yes|allow them/i);
    }
  });

  it("keeps a review fix that needs a held file off the person: it waits, is not counted, and lands once the file is free", async () => {
    const repo = repository();
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const base = { epicId: epic.id, description: "d", acceptanceCriteria: ["c"], size: "M" as const, dependsOnKeys: [] };
    const [fixing, holder] = await repo.createTickets([
      { ...base, key: "T-1", title: "Fixing", fileScope: ["src"], position: 1 },
      { ...base, key: "T-2", title: "Holder", fileScope: ["tests/test_seat.gd.uid"], position: 2 },
    ]);
    await repo.updateTicket(holder!.id, { status: "running" });
    const pull = await vcs.openPullRequest({ headBranch: "t-1", baseBranch: "main", title: "T-1", body: "" });
    MockVcsClient.setChecks(pull.number, "failure");
    await repo.updateTicket(fixing!.id, { status: "review", stage: 6, prNumber: pull.number, branchName: "t-1", attempts: 0 });

    const commands: string[] = [];
    setCheckoutFactory(async (request) => {
      const raw: Workspace = Object.create(new MemoryWorkspace(), {
        changedFiles: { value: async () => ["tests/test_seat.gd", "tests/test_seat.gd.uid"] },
        exec: { value: async (cmd: string) => (commands.push(cmd), { exitCode: 0, stdout: "abc123\n", stderr: "" }) },
      });
      return { workspace: scopedWorkspace(raw, request.ticket.fileScope), raw, sandboxId: "sbx", async dispose() {} };
    });
    setAgents({
      reviewer: {
        review: async () => ({ ok: true, value: { summary: "fix", detail: "", verifiedWith: null, sendBack: null, followUps: [] }, usage: NO_USAGE }),
      },
    } as never);
    const pushed = () => commands.some((c) => c.includes("git push"));

    await reviewPullRequest(PROJECT, pull.number, (await vcs.pullRequest(pull.number)).headSha);
    const waiting = (await repo.ticketDetail(fixing!.id))!;
    expect(waiting.status).toBe("queued");
    expect(waiting.attempts).toBe(0);
    expect(pushed()).toBe(false);

    MockVcsClient.setChecks(pull.number, "success");
    await repo.updateTicket(holder!.id, { status: "review" });
    await startQueued(PROJECT);
    await until(async () => pushed(), "the fix pushed");

    const proposals = (await repo.assistantMessages(PROJECT)).messages.flatMap((m) => m.proposals);
    expect(proposals).toEqual([]);
    const cards = await repo.boardCards(PROJECT);
    expect(cards.filter((c) => c.kind === "ticket" && c.status === "blocked").map((c) => c.key)).toEqual([]);
    expect((await repo.ticketDetail(fixing!.id))!.attempts).toBeLessThanOrEqual(1);
    const chat = (await repo.cardChatMessages(fixing!.id)).messages.map((m) => m.content).join("\n");
    expect(chat).not.toMatch(/Out of reviews|say yes|allow them/i);
  });

  it("runs an approved ticket's red check again on its own, and merges it when it passes, without asking the person", async () => {
    // A check that fails by chance (a slow browser test) on a commit the
    // Reviewer approved. EPIC-293-T1 sat blocked 17 hours on exactly this,
    // its card telling the person to re-run the check on GitHub.
    const repo = repository();
    await repo.setAutoMerge(PROJECT, true);
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const [approved] = await repo.createTickets([
      { epicId: epic.id, key: "T-1", title: "Approved", description: "d", acceptanceCriteria: ["c"], fileScope: ["src/lib/a"], size: "M", position: 1, dependsOnKeys: [] },
    ]);
    const pull = await vcs.openPullRequest({ headBranch: "t-1", baseBranch: "main", title: "T-1", body: "" });
    const head = MockVcsClient.setChecks(pull.number, "failure");
    (await vcs.checksFor(head))[0]!.detailsUrl = `https://github.com/${REPO}/actions/runs/501/job/1`;
    MockVcsClient.runner().branchRuns.set("t-1", [
      { name: "CI", sha: head, status: "completed", conclusion: "failure", attempt: 1, startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", url: `https://github.com/${REPO}/actions/runs/501` },
    ]);
    await repo.updateTicket(approved!.id, { status: "review", stage: 6, prNumber: pull.number, branchName: "t-1", reviewedSha: head });
    setAgents({ reviewer: new ApprovingReviewer() } as never);

    // Approved again, unchanged, on red: the board runs the check again itself.
    await approve(PROJECT, (await repo.ticketDetail(approved!.id))!, pull.number, head, { summary: "ok", detail: "" });
    expect(MockVcsClient.runner().reruns).toEqual([501]);
    expect((await repo.ticketDetail(approved!.id))!.status).toBe("review");

    // The re-run passes: the approved head merges on that report alone.
    MockVcsClient.setChecks(pull.number, "success");
    await reviewPullRequest(PROJECT, pull.number, (await vcs.pullRequest(pull.number)).headSha);
    await until(async () => (await repo.ticketDetail(approved!.id))!.status === "merged", "T-1 merged");

    expect((await repo.assistantMessages(PROJECT)).messages.flatMap((m) => m.proposals)).toEqual([]);
    const chat = (await repo.cardChatMessages(approved!.id)).messages.map((m) => m.content).join("\n");
    expect(chat).not.toMatch(/Re-run .* on GitHub/);
  });

  it("fixes a failure two tickets did not cause inside each of their pull requests, raising no ticket and asking nothing", async () => {
    // A test broken on main turns every pull request red. Each review fixes
    // it in its own pull request: neither ticket waits on a third.
    const repo = repository();
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const base = { epicId: epic.id, description: "d", acceptanceCriteria: ["c"], size: "M" as const, dependsOnKeys: [] };
    const tickets = await repo.createTickets([
      { ...base, key: "T-1", title: "One", fileScope: ["src/lib/one"], position: 1 },
      { ...base, key: "T-2", title: "Two", fileScope: ["src/lib/two"], position: 2 },
    ]);
    const pulls = [];
    for (const [i, t] of tickets.entries()) {
      const pull = await vcs.openPullRequest({ headBranch: `t-${i + 1}`, baseBranch: "main", title: t.key, body: "" });
      MockVcsClient.setChecks(pull.number, "failure");
      await repo.updateTicket(t.id, { status: "review", stage: 6, prNumber: pull.number, branchName: `t-${i + 1}`, attempts: 0 });
      pulls.push(pull);
    }
    const pushes: string[] = [];
    setCheckoutFactory(async (request) => {
      const raw: Workspace = Object.create(new MemoryWorkspace(), {
        changedFiles: { value: async () => ["src/lib/board/broken.test.ts"] },
        exec: { value: async (cmd: string) => (cmd.includes("git push") && pushes.push(request.ticket.key), { exitCode: 0, stdout: "abc123\n", stderr: "" }) },
      });
      return { workspace: scopedWorkspace(raw, request.ticket.fileScope), raw, sandboxId: "sbx", async dispose() {} };
    });
    setAgents({ reviewer: { review: async () => ({ ok: true, value: { summary: "fix the test broken on main", detail: "", verifiedWith: null, sendBack: null, followUps: [] }, usage: NO_USAGE }) } } as never);

    for (const pull of pulls) await reviewPullRequest(PROJECT, pull.number, (await vcs.pullRequest(pull.number)).headSha);

    expect(await repo.ticketsForEpic(epic.id)).toHaveLength(2);
    expect([...new Set(pushes)].sort()).toEqual(["T-1", "T-2"]);
    const cards = await repo.boardCards(PROJECT);
    expect(cards.filter((c) => c.epicId === epic.id && c.status === "blocked")).toEqual([]);
    expect((await repo.assistantMessages(PROJECT)).messages.flatMap((m) => m.proposals)).toEqual([]);
  });

  it("sends red CI the review cannot fix back to the Coder on the same pull request, rather than stop the card", async () => {
    const repo = repository();
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const [ticket] = await repo.createTickets([
      { epicId: epic.id, key: "T-1", title: "One", description: "d", acceptanceCriteria: ["c"], fileScope: ["src/lib/one"], size: "M", position: 1, dependsOnKeys: [] },
    ]);
    const pull = await vcs.openPullRequest({ headBranch: "t-1", baseBranch: "main", title: "T-1", body: "" });
    MockVcsClient.setChecks(pull.number, "failure");
    await repo.updateTicket(ticket!.id, { status: "review", stage: 6, prNumber: pull.number, branchName: "t-1", attempts: 0 });
    setCheckoutFactory(async (request) => {
      const raw: Workspace = Object.create(new MemoryWorkspace(), { changedFiles: { value: async () => [] } });
      return { workspace: scopedWorkspace(raw, request.ticket.fileScope), raw, sandboxId: "sbx", async dispose() {} };
    });
    const coder = new GatedCoder();
    setAgents({ coder, reviewer: new ApprovingReviewer() } as never);

    await reviewPullRequest(PROJECT, pull.number, (await vcs.pullRequest(pull.number)).headSha);
    await until(async () => coder.started.includes("T-1"), "the Coder to take it back");

    expect((await repo.ticketDetail(ticket!.id))!.status).not.toBe("blocked");
    expect((await repo.assistantMessages(PROJECT)).messages.flatMap((m) => m.proposals)).toEqual([]);
    coder.release();
  });

  it("builds a ticket on an open pull request changing its files, rather than beside it, and carries both through without a conflict", async () => {
    // A ticket in review holds no reservation, so another could start on the
    // same files from main and meet a conflict when the first merged. It
    // builds on the first instead, and moves onto main once that one lands.
    const repo = repository();
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const base = { epicId: epic.id, description: "d", acceptanceCriteria: ["c"], size: "M" as const, dependsOnKeys: [] };
    const [first, second] = await repo.createTickets([
      { ...base, key: "T-1", title: "Tiles", fileScope: ["src/lib/kpi"], position: 1 },
      { ...base, key: "T-2", title: "Charts", fileScope: ["src/lib/kpi"], position: 2 },
    ]);
    setCheckoutFactory(async (request) => {
      const raw = new MemoryWorkspace();
      return { workspace: scopedWorkspace(raw, request.ticket.fileScope), raw, sandboxId: null, async dispose() {} };
    });
    setAgents({ coder: new OverlappingCoder(), reviewer: new ApprovingReviewer() } as never);

    await repo.updateTicket(first!.id, { status: "running" });
    await runCoderAgent(PROJECT, first!.id);
    const one = (await repo.ticketDetail(first!.id))!;
    expect(one.prNumber).not.toBeNull();
    MockVcsClient.stage(one.branchName!, ["src/lib/kpi/tiles.ts"], "T-1: tiles");
    await repo.updateTicket(first!.id, { status: "review" });

    await repo.updateTicket(second!.id, { status: "running" });
    await runCoderAgent(PROJECT, second!.id);
    // It built on T-1, and said so; T-1 then merged and it moved onto main.
    expect((await repo.cardById(second!.id))!.dependsOn).toEqual([first!.id]);
    const chat = (await repo.cardChatMessages(second!.id)).messages.map((m) => m.content).join("\n");
    expect(chat).toContain("builds on it rather than beside it");
    if ((await repo.ticketDetail(first!.id))!.status !== "merged") await markMergedExternally(PROJECT, one.prNumber!);
    await until(async () => (await repo.ticketDetail(second!.id))!.stackedOn === null, "T-2 moved onto main");
    expect((await vcs.pullRequest((await repo.ticketDetail(second!.id))!.prNumber!)).baseBranch).not.toBe(one.branchName);

    const cards = await repo.boardCards(PROJECT);
    expect(cards.filter((c) => c.epicId === epic.id && c.status === "blocked")).toEqual([]);
    expect((await repo.assistantMessages(PROJECT)).messages.flatMap((m) => m.proposals)).toEqual([]);
  });

  it("rebuilds a ticket on the current code when its conflict outlasts the review, without asking the person", async () => {
    const repo = repository();
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const [ticket] = await repo.createTickets([
      { epicId: epic.id, key: "T-1", title: "One", description: "d", acceptanceCriteria: ["c"], fileScope: ["src/lib/one"], size: "M", position: 1, dependsOnKeys: [] },
    ]);
    const pull = await vcs.openPullRequest({ headBranch: "t-1", baseBranch: "main", title: "T-1", body: "" });
    MockVcsClient.setPull(pull.number, { mergeable: false });
    await repo.updateTicket(ticket!.id, { status: "review", stage: 6, prNumber: pull.number, branchName: "t-1", attempts: 99 });
    setCheckoutFactory(async (request) => {
      const raw = new MemoryWorkspace();
      return { workspace: scopedWorkspace(raw, request.ticket.fileScope), raw, sandboxId: null, async dispose() {} };
    });
    const coder = new GatedCoder();
    setAgents({ coder, reviewer: new ApprovingReviewer() } as never);

    await reviewPullRequest(PROJECT, pull.number, pull.headSha);
    await until(async () => coder.started.includes("T-1"), "the rebuild to start");

    expect((await vcs.pullRequest(pull.number)).state).toBe("closed");
    expect((await repo.ticketDetail(ticket!.id))!.status).not.toBe("blocked");
    expect((await repo.assistantMessages(PROJECT)).messages.flatMap((m) => m.proposals)).toEqual([]);
    coder.release();
  });

  it("drafts requests added during a usage limit once it lifts, and tells the person nothing", async () => {
    setAgents({
      product: new MockProductAgent(),
      architect: new MockArchitectAgent(),
      coder: new OverlappingCoder(),
      reviewer: new ApprovingReviewer(),
      showcase: new MockShowcaseAgent(),
    });
    const repo = repository();
    const architect = await savePreset({ name: "architect", provider: "claude-code", model: "", prompt: "x", ownerId: "u1", secretName: "ARCH" });
    await repo.setColumnAgent(PROJECT, "todo", architect.id);
    await repo.setPresetLimit(architect.id, { until: new Date(Date.now() + 3_600_000), note: "Claude Code hit its usage limit." });

    const added = [];
    for (const text of ["A bug in the fridge", "Add a practice mode", "Sink holds ten items"]) {
      added.push(await createTodoItem(PROJECT, text));
    }

    // The limit lifts; the idle sweep redrafts each placeholder.
    await repo.setPresetLimit(architect.id, null);
    for (const card of added) expect(await redraftTicket(PROJECT, card.id)).toBe(true);
    await settleLaunched(15_000);

    const chat = (await repo.assistantMessages(PROJECT)).messages.map((m) => m.content).join("\n");
    expect(chat).not.toMatch(/needs you|Waiting for you|Drafting the ticket/);
    expect((await repo.assistantMessages(PROJECT)).messages.flatMap((m) => m.proposals)).toEqual([]);
  }, 40_000);

  it("keeps a burst of activated tickets from starting at once on a Lv 3 Automatic board, and still gives an urgent bug its slot", async () => {
    const coder = new GatedCoder();
    setAgents({
      product: new MockProductAgent(),
      architect: new MockArchitectAgent(),
      coder,
      reviewer: new ApprovingReviewer(),
      showcase: new MockShowcaseAgent(),
    });
    const repo = repository();
    expect((await repo.projectById(PROJECT))!.colonyMode).toBe("auto");

    // Lv 3 (100-149 XP): the board already holds seeded merges, and the heat
    // multiplier scales later merges, so size one merge (the first, at 1x) from
    // what is earned now to land mid-level.
    const before = scoreOf(await repo.boardCards(PROJECT)).earned;
    const done = await repo.createEpic({ projectId: PROJECT, title: "Done", rawRequest: "r", position: 1 });
    const merged = await repo.createTickets([
      {
        epicId: done.id,
        key: "D-1",
        title: "Done",
        description: "d",
        acceptanceCriteria: ["c"],
        fileScope: ["docs/done1"],
        size: "M" as const,
        storyPoints: 125 - before,
        position: 1,
        dependsOnKeys: [],
      },
    ]);
    for (const t of merged) await repo.updateTicket(t.id, { status: "merged" });
    expect(scoreOf(await repo.boardCards(PROJECT)).level).toBe(3);

    // A burst of ten routine tickets, each on its own files, activated together.
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 2 });
    const routine = await repo.createTickets(
      Array.from({ length: 10 }, (_, i) => ({
        epicId: epic.id,
        key: `R-${i + 1}`,
        title: `Routine ${i + 1}`,
        description: "d",
        acceptanceCriteria: ["c"],
        fileScope: [`src/lib/routine${i + 1}`],
        size: "M" as const,
        position: i + 1,
        dependsOnKeys: [],
      })),
    );
    for (const t of routine) await repo.updateTicket(t.id, { status: "queued" });
    const ticketsNow = async () => (await repo.boardCards(PROJECT)).filter((c) => c.kind === "ticket" && c.epicId === epic.id);
    const count = async (status: string) => (await ticketsNow()).filter((c) => c.status === status).length;

    await startQueued(PROJECT);
    // 4 slots, 1 kept for urgent work: 3 start, the rest wait with the reason.
    expect(await count("running")).toBe(3);
    const waiting = (await ticketsNow()).filter((c) => c.status === "queued");
    expect(waiting).toHaveLength(7);
    for (const c of waiting) {
      expect(c.blockedReason).toBe("The colony is full: 3 of 4 slots in use, 1 kept in reserve for urgent work.");
    }

    // An urgent bug takes the reserved slot while routine work fills the rest.
    const bug = (await repo.createTickets([
      { epicId: epic.id, key: "B-1", title: "Bug", description: "d", acceptanceCriteria: ["c"], fileScope: ["src/lib/bug"], size: "S", position: 20, dependsOnKeys: [], workType: "bug" },
    ]))[0]!;
    await repo.updateTicket(bug.id, { status: "queued" });
    await startQueued(PROJECT);
    expect((await repo.cardById(bug.id))!.status).toBe("running");
    expect(await count("running")).toBe(4);

    // A ticket back from review with its pull request open takes the slot as well.
    await until(async () => coder.started.includes("B-1"), "the bug's agent to start");
    const fix = (await ticketsNow()).find((c) => c.status === "queued")!;
    await repo.updateTicket(bug.id, { status: "review" });
    await repo.updateTicket(fix.id, { prNumber: 99, branchName: "fix" });
    await startQueued(PROJECT);
    expect((await repo.cardById(fix.id))!.blockedReason).toBeNull();
    expect((await repo.cardById(fix.id))!.status).toBe("running");

    // As slots free, the rest start one by one.
    await until(async () => coder.started.length === 5, "the agents to start");
    for (const c of (await ticketsNow()).filter((c) => c.status === "running")) await repo.updateTicket(c.id, { status: "review" });
    await startQueued(PROJECT);
    expect(await count("running")).toBe(3);
    expect(await count("queued")).toBe(3);

    // Nothing landed on the person.
    expect((await ticketsNow()).filter((c) => c.status === "blocked" || c.needsHuman)).toEqual([]);
    expect((await repo.assistantMessages(PROJECT)).messages.flatMap((m) => m.proposals)).toEqual([]);
    coder.release();
  });
});

describe("a busy board with two Epics on the same files", () => {
  it("keeps the later Epic waiting when the earlier one is planned again, so the earlier one's tickets still start", async () => {
    const coder = new GatedCoder();
    setAgents({ product: new MockProductAgent(), architect: new MockArchitectAgent(), coder, reviewer: new ApprovingReviewer(), showcase: new MockShowcaseAgent() });
    const repo = repository();
    const first = await repo.createEpic({ projectId: PROJECT, title: "First", rawRequest: "r", position: 1 });
    const second = await repo.createEpic({ projectId: PROJECT, title: "Second", rawRequest: "r", position: 2 });
    const base = { description: "d", acceptanceCriteria: ["c"], size: "M" as const, dependsOnKeys: [], fileScope: ["src/lib/shared"] };
    const [one, two] = await repo.createTickets([
      { ...base, epicId: first.id, key: "A-1", title: "One", position: 1 },
      { ...base, epicId: second.id, key: "B-1", title: "Two", position: 2 },
    ]);
    await repo.setEpicWaits(second.id, [first.id]);

    // The earlier Epic is broken down again after a PRD edit.
    await orderNewEpic(PROJECT, first.id);

    const epics = await repo.boardCards(PROJECT);
    expect(epics.find((c) => c.id === first.id)!.waitsFor ?? []).toEqual([]);
    expect(epics.find((c) => c.id === second.id)!.waitsFor).toEqual([first.id]);

    for (const t of [one!, two!]) await repo.updateTicket(t.id, { status: "queued" });
    await startQueued(PROJECT);
    expect((await repo.cardById(one!.id))!.status).toBe("running");
    expect((await repo.cardById(two!.id))!.status).toBe("queued");
    coder.release();
  });
});

describe("a busy board with a mockup on offer", () => {
  /** An Epic waiting on a question with an open offer, beside an Epic whose tickets run, queue and wait on a merge. */
  async function setup() {
    setAgents({
      product: new MockProductAgent(),
      architect: new MockArchitectAgent(),
      coder: new GatedCoder(),
      reviewer: new ApprovingReviewer(),
      showcase: new MockShowcaseAgent(),
    });
    const repo = repository();
    const asking = await repo.createEpic({ projectId: PROJECT, title: "Asking", rawRequest: "r", position: 1 });
    await repo.stallEpic(asking.id, {
      status: "blocked",
      stalledIn: "backlog",
      stage: 2,
      reason: questionReason("The Product Agent", [{ question: "Where does the bell go?", why: "", proposal: "", because: "", mockupOffer: true }]),
    });
    const other = await repo.createEpic({ projectId: PROJECT, title: "Other", rawRequest: "r", position: 2 });
    const base = { epicId: other.id, description: "d", acceptanceCriteria: ["c"], size: "M" as const, dependsOnKeys: [] };
    const [running, merging, waiting] = await repo.createTickets([
      { ...base, key: "S-1", title: "Running", fileScope: ["src/lib/s1"], position: 1 },
      { ...base, key: "S-2", title: "Merging", fileScope: ["src/lib/s2"], position: 2 },
      { ...base, key: "S-3", title: "Waiting", fileScope: ["src/lib/s3"], position: 3 },
    ]);
    await repo.updateTicket(running!.id, { status: "running" });
    const pull = await vcs.openPullRequest({ headBranch: "s-2", baseBranch: "main", title: "S-2", body: "" });
    await repo.updateTicket(merging!.id, { status: "review", stage: 6, prNumber: pull.number, branchName: "s-2" });
    await repo.updateTicket(waiting!.id, { status: "queued" });
    // A misread limit sits on an agent until it is seen working.
    const worker = await savePreset({ name: "worker", provider: "claude-code", model: "", prompt: "x", ownerId: "u1", secretName: "SHARED" });
    await repo.setPresetLimit(worker.id, { until: new Date(Date.now() + 5 * 3_600_000), note: "Claude Code hit its usage limit." });
    return { repo, asking, pull, running: running!, merging: merging!, waiting: waiting!, worker };
  }

  async function expectNothingOnThePerson(repo: ReturnType<typeof repository>, exceptEpicId?: string) {
    const cards = await repo.boardCards(PROJECT);
    expect(cards.filter((c) => c.kind === "ticket" && c.status === "blocked").map((c) => c.key)).toEqual([]);
    expect(cards.filter((c) => c.kind === "epic" && c.status === "blocked" && c.id !== exceptEpicId).map((c) => c.key)).toEqual([]);
    expect((await repo.assistantMessages(PROJECT)).messages.flatMap((m) => m.proposals)).toEqual([]);
  }

  for (const [what, words] of [
    ["a decline", "no thanks"],
    ["a direct answer", "Top right."],
  ] as const) {
    it(`lifts the stop on ${what}, runs no mockup, and holds no sibling while siblings run, merge and hit a misread limit`, async () => {
      const { repo, asking, pull, running, merging, worker } = await setup();

      await ask(PROJECT, "epic", asking.id, words);
      await settleLaunched(15_000);
      expect((await repo.cardById(asking.id))!.blockedReason ?? null).toBeNull();
      expect((await repo.cardById(asking.id))!.status).not.toBe("blocked");

      // The sibling merges, the misread limit lifts on seeing the account work.
      await markMergedExternally(PROJECT, pull.number);
      const run = startRun(PROJECT, "coder", { presetId: worker.id });
      await run.finish({ ok: true, value: null, usage: { model: "m", tokensIn: 10, tokensOut: 10, costCents: 0 } });
      expect((await repo.presetForRun(worker.id))!.preset.limitedUntil).toBeNull();
      expect((await repo.ticketDetail(running.id))!.status).toBe("running");
      expect((await repo.ticketDetail(merging.id))!.status).toBe("merged");

      // Nothing built a mockup: no attachment, no marker.
      const chat = (await repo.cardChatMessages(asking.id)).messages.map((m) => m.content).join("\n");
      expect(chat).not.toMatch(/\[mockup:/);
      await expectNothingOnThePerson(repo);
    }, 30_000);
  }

  it("holds only its own Epic when the PM leaves the offer alone", async () => {
    const { repo, asking, running, waiting } = await setup();

    await startQueued(PROJECT);
    await settleLaunched(15_000);

    // The offer still holds the Epic that asked, and nothing else.
    expect((await repo.cardById(asking.id))!.status).toBe("blocked");
    expect((await repo.ticketDetail(running.id))!.status).toBe("running");
    const next = (await repo.ticketDetail(waiting.id))!;
    expect(next.blockedReason ?? "").not.toMatch(/mockup|Where does the bell go/i);
    expect(next.status).not.toBe("blocked");
    await expectNothingOnThePerson(repo, asking.id);
  }, 30_000);
});

describe("a usage limit on a busy board", () => {
  const resetsAt = Math.floor(Date.now() / 1000) + 5 * 3600;
  /** A failed Claude Code run's log: its rate_limit_event, then its closing report. */
  const runLog = (status: string, result: string) =>
    [
      "2026-09-23T15:40:38.0000000Z ##[group]Run the agent",
      "2026-09-23T15:40:38.1000000Z ##[endgroup]",
      `2026-09-23T15:41:30.0000000Z ${JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status, resetsAt, isUsingOverage: false }, uuid: "u", session_id: "s" })}`,
      `2026-09-23T15:41:32.0000000Z ${JSON.stringify({ type: "result", is_error: true, result, session_id: "s" })}`,
      "2026-09-23T15:41:32.5000000Z ##[error]Process completed with exit code 1.",
    ].join("\n");
  const failed = (log: string) =>
    [{ runLog: async () => log } as never, { conclusion: "failure", url: "https://github.com/acme/widgets/actions/runs/1" } as never] as const;

  it("marks the key only on Claude Code's own report, until its reset, and lifts it when the account works", async () => {
    const make = (name: string) => savePreset({ name, provider: "claude-code", model: "", prompt: "x", ownerId: "u1", secretName: "SHARED" });
    const worker = await make("worker");
    const sibling = await make("sibling");
    const repo = repository();
    const until = async () => [(await repo.presetForRun(worker.id))!.preset.limitedUntil, (await repo.presetForRun(sibling.id))!.preset.limitedUntil];

    // The agent quoted Formic's own fixture while its plan was fine: no mark.
    await whyItFailed(PROJECT, ...failed(runLog("allowed", "Claude Code hit its usage limit.")), worker.id);
    expect(await until()).toEqual([null, null]);

    // Its own report says rejected: every agent on the key waits for the real reset.
    const reason = await whyItFailed(PROJECT, ...failed(runLog("rejected", "You've hit your session limit")), worker.id);
    expect(reason).toMatch(/^Usage limit reached/);
    const reset = new Date(resetsAt * 1000).toISOString();
    expect(await until()).toEqual([reset, reset]);

    // Seen working, the mark lifts whatever set it.
    await workedOn(PROJECT, sibling.id);
    expect(await until()).toEqual([null, null]);
  });
});

describe("a Queen on a board where a blocked ticket is pulled back to edit", () => {
  it("keeps the Epic paused and the ticket stopped until it is sent forward", async () => {
    const coder = new GatedCoder();
    setAgents({ product: new MockProductAgent(), architect: new MockArchitectAgent(), coder, reviewer: new ApprovingReviewer(), showcase: new MockShowcaseAgent() });
    const repo = repository();
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const base = { epicId: epic.id, description: "d", acceptanceCriteria: ["c"], size: "M" as const, dependsOnKeys: [] };
    const [blocked, sibling] = await repo.createTickets([
      { ...base, key: "Q-1", title: "Blocked", fileScope: ["docs/q1"], position: 1 },
      { ...base, key: "Q-2", title: "Sibling", fileScope: ["docs/q2"], position: 2 },
    ]);
    await repo.move({ cardId: blocked!.id, kind: "ticket", status: "blocked", stalledIn: "in_progress", position: 1 });
    await repo.updateTicket(sibling!.id, { status: "ready", stage: 3 });
    await repo.placeQueen(PROJECT, epic.id, "epic");
    const statusOf = async (id: string) => (await repo.cardById(id))!;

    await advanceQueens(PROJECT);
    expect((await statusOf(sibling!.id)).status).toBe("ready");

    const move = (from: "in_progress" | "todo", to: "in_progress" | "todo") =>
      applyTransition(PROJECT, { cardId: blocked!.id, kind: "ticket", from, to, position: 1, actor: "user" });
    expect((await move("in_progress", "todo")).ok).toBe(true);
    await advanceQueens(PROJECT);
    const pulled = await statusOf(blocked!.id);
    expect(pulled.status).toBe("blocked");
    expect(pulled.stalledIn).toBe("todo");
    expect((await statusOf(sibling!.id)).status).toBe("ready");
    expect(coder.started).toEqual([]);

    // Reordering within To Do keeps it stalled.
    await move("todo", "todo");
    expect((await statusOf(blocked!.id)).status).toBe("blocked");

    expect((await move("todo", "in_progress")).ok).toBe(true);
    await until(async () => coder.started.includes("Q-1") && coder.started.includes("Q-2"), "both tickets started");
    expect((await statusOf(blocked!.id)).status).toBe("running");
    coder.release();
  });
});

describe("a changed spec", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetRechecks();
  });

  /** T-1, merged, whose criteria change; T-2, queued on it, which could start now. */
  async function setup() {
    const coder = new GatedCoder();
    setAgents({
      product: new MockProductAgent(),
      architect: new MockArchitectAgent(),
      coder,
      reviewer: new ApprovingReviewer(),
      showcase: new MockShowcaseAgent(),
    });
    const repo = repository();
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 1 });
    const base = { epicId: epic.id, description: "d", acceptanceCriteria: ["c"], size: "M" as const };
    const [changed, dependent] = await repo.createTickets([
      { ...base, key: "R-1", title: "Changed", fileScope: ["src/lib/r1"], position: 1, dependsOnKeys: [] },
      { ...base, key: "R-2", title: "Dependent", fileScope: ["src/lib/r2"], position: 2, dependsOnKeys: ["R-1"] },
    ]);
    await repo.updateTicket(changed!.id, { status: "merged" });
    await repo.updateTicket(dependent!.id, { status: "queued" });
    await repo.updateTicket(changed!.id, { acceptanceCriteria: ["c", "and now this"] });
    return { repo, coder, changed: changed!, dependent: dependent! };
  }

  it("holds an unstarted dependent while the PM rechecks it, then starts it without the person", async () => {
    const { repo, coder, changed, dependent } = await setup();
    const pm = await savePreset({ name: "pm", provider: "groq", model: "llama-3.3-70b", prompt: "", apiKey: "gsk_test" });
    await repo.setAssistantAgent(PROJECT, pm.id);
    let answer!: () => void;
    const thinking = new Promise<void>((resolve) => (answer = resolve));
    vi.stubGlobal("fetch", async () => {
      await thinking;
      return Response.json({
        choices: [{ message: { role: "assistant", content: "R-2 still fits." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    });

    expect(await specChanged(PROJECT, changed.id)).toEqual(["R-2"]);
    await startQueued(PROJECT);
    const held = (await repo.ticketDetail(dependent.id))!;
    expect(held.status).toBe("queued");
    expect(held.blockedReason).toContain("Waiting for the PM to recheck it: R-1's spec changed");

    // The PM's turn ends: the hold is gone and the queue starts it on its own.
    answer();
    await until(async () => coder.started.includes("R-2"), "R-2 to start");
    expect(await recheckReason(dependent.id)).toBeNull();
    coder.release();
    await expectNothingOnThePerson();
  });

  it("lets go of it on its own when the PM's turn never ends", async () => {
    const { repo, dependent } = await setup();
    const stuck = await repo.addAssistantMessage({ projectId: PROJECT, role: "assistant", content: "", status: "pending" });
    const now = Date.now();
    hold([dependent.id], stuck.id, "R-1", now);
    expect(await recheckReason(dependent.id, now)).toContain("R-1's spec changed");
    expect(await recheckReason(dependent.id, now + RECHECK_MS + 1)).toBeNull();
  });

  it("holds nothing when no PM can recheck it", async () => {
    const { repo, coder, changed, dependent } = await setup();

    expect(await specChanged(PROJECT, changed.id)).toEqual([]);
    await startQueued(PROJECT);
    await until(async () => coder.started.includes("R-2"), "R-2 to start");
    expect((await repo.ticketDetail(dependent.id))!.blockedReason ?? null).toBeNull();
    coder.release();
  });

  async function expectNothingOnThePerson() {
    const repo = repository();
    const cards = await repo.boardCards(PROJECT);
    expect(cards.filter((c) => c.kind === "ticket" && c.status === "blocked").map((c) => c.key)).toEqual([]);
    expect((await repo.assistantMessages(PROJECT)).messages.flatMap((m) => m.proposals)).toEqual([]);
  }
});

describe("two busy boards sharing the Coders building of one factory", () => {
  it("fills the building across both, makes the rest wait with the reason, and starts them as room frees, asking the person nothing", async () => {
    const coder = new GatedCoder();
    setAgents({
      product: new MockProductAgent(),
      architect: new MockArchitectAgent(),
      coder,
      reviewer: new ApprovingReviewer(),
      showcase: new MockShowcaseAgent(),
    });
    const repo = repository();
    const second = await repo.ensureProject({ ownerId: null, repoFullName: "acme/second", baseBranch: "main" });
    for (const c of await repo.boardCards(PROJECT)) if (c.status === "running") await repo.updateTicket(c.id, { status: "review" });

    // One map: both projects carry the same agent to a Coders building that holds 5 points.
    const worker = await savePreset({ name: "worker", provider: "anthropic", model: "m", prompt: "x" });
    const map = defaultFactory([{ id: PROJECT }, { id: second.id }], {
      [PROJECT]: { in_progress: worker.id },
      [second.id]: { in_progress: worker.id },
    });
    await repo.saveFactory((await localUser()).id, tune(map, "coders", { capacity: 5 }));

    const ticketsOn = async (projectId: string, points: number[], prefix: string) => {
      const epic = await repo.createEpic({ projectId, title: "E", rawRequest: "r", position: 50 });
      const made = await repo.createTickets(
        points.map((storyPoints, i) => ({ epicId: epic.id, key: `${prefix}-${i + 1}`, title: "t", description: "d", acceptanceCriteria: ["c"], fileScope: [`src/lib/${prefix}${i}`], size: "M" as const, storyPoints, position: i + 1, dependsOnKeys: [] })),
      );
      for (const t of made) await repo.updateTicket(t.id, { status: "queued" });
      return made.map((t) => t.id);
    };
    const [first, big] = await ticketsOn(PROJECT, [3, 8], "FA");
    const [theirs] = await ticketsOn(second.id, [3], "FB");
    const card = async (id: string) => (await repo.cardById(id))!;
    const full = "Coders is full: 3 of 5 points in use across the projects that share it.";

    // 3 of 5 points start. Neither the 8 on this board nor the 3 on the other fits beside it.
    await startQueued(PROJECT);
    expect((await card(first!)).status).toBe("running");
    expect(await card(big!)).toMatchObject({ status: "queued", blockedReason: full });
    expect(await card(theirs!)).toMatchObject({ status: "queued", blockedReason: full });

    // Asking again on the other board changes nothing: the room is one room.
    await startQueued(second.id);
    expect(await card(theirs!)).toMatchObject({ status: "queued", blockedReason: full });

    // The first goes to review on this board. That frees the building for the other
    // board's ticket too, with no pass asked for there; the 8 would not fit beside it.
    await until(async () => coder.started.includes("FA-1"), "the first agent to start");
    await repo.updateTicket(first!, { status: "review" });
    await startQueued(PROJECT);
    const running = [await card(big!), await card(theirs!)].filter((c) => c.status === "running");
    expect(running).toHaveLength(1);
    expect(running[0]!.blockedReason).toBeNull();

    // A ticket bigger than the whole building still gets built: alone, once it is empty.
    await until(async () => coder.started.length === 2, "the second agent to start");
    await repo.updateTicket(running[0]!.id, { status: "review" });
    await startQueued(second.id);
    await startQueued(PROJECT);
    expect([(await card(big!)).status, (await card(theirs!)).status]).not.toContain("queued");

    // Nothing landed on the person, on either board.
    for (const projectId of [PROJECT, second.id]) {
      expect((await repo.boardCards(projectId)).filter((c) => c.status === "blocked" || c.needsHuman)).toEqual([]);
      expect((await repo.assistantMessages(projectId)).messages.flatMap((m) => m.proposals)).toEqual([]);
    }
    coder.release();
  });

  it("gives each board its own room once a second Coders stands for the other", async () => {
    const coder = new GatedCoder();
    setAgents({ product: new MockProductAgent(), architect: new MockArchitectAgent(), coder, reviewer: new ApprovingReviewer(), showcase: new MockShowcaseAgent() });
    const repo = repository();
    const second = await repo.ensureProject({ ownerId: null, repoFullName: "acme/second", baseBranch: "main" });
    for (const c of await repo.boardCards(PROJECT)) if (c.status === "running") await repo.updateTicket(c.id, { status: "review" });

    // Both carry the same agent, but the other board's trail runs to a Coders of its own.
    const worker = await savePreset({ name: "worker", provider: "anthropic", model: "m", prompt: "x" });
    let map = defaultFactory([{ id: PROJECT }, { id: second.id }], {
      [PROJECT]: { in_progress: worker.id },
      [second.id]: { in_progress: worker.id },
    });
    map = build(map, "coders", { x: 900, y: 700 });
    const trail = map.trails.find((t) => t.to === "coders" && t.from === `pile-${worker.id}`)!;
    map = carriers(map, trail.id, [PROJECT]);
    map = connect(map, `pile-${worker.id}`, "coders-2", "to-coders-2", second.id);
    map = tune(tune(map, "coders", { capacity: 5 }), "coders-2", { capacity: 5 });
    await repo.saveFactory((await localUser()).id, map);

    const queue = async (projectId: string, prefix: string) => {
      const epic = await repo.createEpic({ projectId, title: "E", rawRequest: "r", position: 50 });
      const [t] = await repo.createTickets([{ epicId: epic.id, key: `${prefix}-1`, title: "t", description: "d", acceptanceCriteria: ["c"], fileScope: [`src/lib/${prefix}`], size: "M" as const, storyPoints: 5, position: 1, dependsOnKeys: [] }]);
      await repo.updateTicket(t!.id, { status: "queued" });
      return t!.id;
    };
    const ours = await queue(PROJECT, "SA");
    const theirs = await queue(second.id, "SB");

    // 5 of 5 points on each: neither waits on the other's.
    await startQueued(PROJECT);
    await startQueued(second.id);
    expect((await repo.cardById(ours))!.status).toBe("running");
    expect((await repo.cardById(theirs))!.status).toBe("running");
    coder.release();
  });

  it("leaves a board with no trail to Coders to its own colony, and a board with no saved map as it was", async () => {
    const coder = new GatedCoder();
    setAgents({ product: new MockProductAgent(), architect: new MockArchitectAgent(), coder, reviewer: new ApprovingReviewer(), showcase: new MockShowcaseAgent() });
    const repo = repository();
    for (const c of await repo.boardCards(PROJECT)) if (c.status === "running") await repo.updateTicket(c.id, { status: "review" });
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 50 });
    const [a, b] = await repo.createTickets(
      [8, 8].map((storyPoints, i) => ({ epicId: epic.id, key: `N-${i + 1}`, title: "t", description: "d", acceptanceCriteria: ["c"], fileScope: [`src/lib/n${i}`], size: "M" as const, storyPoints, position: i + 1, dependsOnKeys: [] })),
    );

    // A saved map whose Coders building this project brings nothing to: 16 points start, as today.
    const map = tune(defaultFactory([{ id: PROJECT }], {}), "coders", { capacity: 5 });
    await repo.saveFactory((await localUser()).id, map);
    for (const t of [a!, b!]) await repo.updateTicket(t.id, { status: "queued" });
    await startQueued(PROJECT);
    expect((await repo.cardById(a!.id))!.status).toBe("running");
    expect((await repo.cardById(b!.id))!.status).toBe("running");
    coder.release();
  });
});

describe("a busy board when the factory is turned off", () => {
  it("starts the ticket that waited on the Coders building, asking the person nothing", async () => {
    const coder = new GatedCoder();
    setAgents({ product: new MockProductAgent(), architect: new MockArchitectAgent(), coder, reviewer: new ApprovingReviewer(), showcase: new MockShowcaseAgent() });
    const repo = repository();
    for (const c of await repo.boardCards(PROJECT)) if (c.status === "running") await repo.updateTicket(c.id, { status: "review" });
    const worker = await savePreset({ name: "worker", provider: "anthropic", model: "m", prompt: "x" });
    const map = defaultFactory([{ id: PROJECT }], { [PROJECT]: { in_progress: worker.id } });
    await repo.saveFactory((await localUser()).id, tune(map, "coders", { capacity: 5 }));
    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 50 });
    const [a, b] = await repo.createTickets(
      [5, 5].map((storyPoints, i) => ({ epicId: epic.id, key: `OFF-${i + 1}`, title: "t", description: "d", acceptanceCriteria: ["c"], fileScope: [`src/lib/off${i}`], size: "M" as const, storyPoints, position: i + 1, dependsOnKeys: [] })),
    );
    for (const t of [a!, b!]) await repo.updateTicket(t.id, { status: "queued" });
    await startQueued(PROJECT);
    expect((await repo.cardById(a!.id))!.status).toBe("running");
    expect(await repo.cardById(b!.id)).toMatchObject({ status: "queued", blockedReason: expect.stringContaining("Coders is full") });

    vi.stubEnv("FORMIC_FACTORY", "");
    await startQueued(PROJECT);
    expect(await repo.cardById(b!.id)).toMatchObject({ status: "running", blockedReason: null });
    expect((await repo.boardCards(PROJECT)).filter((c) => c.status === "blocked" || c.needsHuman)).toEqual([]);
    coder.release();
  });
});

describe("a busy board whose factory has a QA building", () => {
  /** A ticket in review on green CI, on a board that carries a model to the Reviewers and, when asked, to QA. */
  async function seed(options: { qa: boolean }) {
    const repo = repository();
    await repo.setAutoMerge(PROJECT, true);
    for (const c of await repo.boardCards(PROJECT)) if (c.status === "running") await repo.updateTicket(c.id, { status: "review" });
    const worker = await savePreset({ name: "worker", provider: "anthropic", model: "m", prompt: "" });
    let map = build(defaultFactory([{ id: PROJECT }], { [PROJECT]: { in_progress: worker.id, in_review: worker.id } }), "qa", { x: 900, y: 500 });
    if (options.qa) map = connect(map, `pile-${worker.id}`, "qa", "to-qa");
    await repo.saveFactory((await localUser()).id, map);

    const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "r", position: 60 });
    const [ticket] = await repo.createTickets([
      { epicId: epic.id, key: "Q-1", title: "Save button", description: "d", acceptanceCriteria: ["c"], fileScope: ["src/lib/q"], size: "M", position: 1, dependsOnKeys: [] },
    ]);
    const pull = await vcs.openPullRequest({ headBranch: "q-1", baseBranch: "main", title: "Q-1", body: "" });
    const head = MockVcsClient.setChecks(pull.number, "success");
    await repo.updateTicket(ticket!.id, { status: "review", stage: 6, prNumber: pull.number, branchName: "q-1" });

    // One agent stands in for both: who it is on each call is read off the ticket.
    const calls: string[] = [];
    const verdicts: Array<string | null> = [];
    const reviewer: ReviewerAgent = {
      async review() {
        calls.push((await repo.ticketDetail(ticket!.id))!.qaHead ? "qa" : "review");
        const sendBack = verdicts.shift() ?? null;
        return { ok: true, value: { summary: "ok", detail: "saw it work", verifiedWith: null, sendBack, followUps: [] }, usage: NO_USAGE };
      },
    };
    const coder = new GatedCoder();
    setAgents({ product: new MockProductAgent(), architect: new MockArchitectAgent(), coder, reviewer, showcase: new MockShowcaseAgent() });
    const detail = async () => (await repo.ticketDetail(ticket!.id))!;
    return { repo, pull, head, calls, verdicts, coder, detail };
  }

  it("has QA test an approved change before it merges, and merges it once QA passes, asking the person nothing", async () => {
    const { repo, pull, head, calls, detail } = await seed({ qa: true });

    await reviewPullRequest(PROJECT, pull.number, head);
    await until(async () => (await detail()).status === "merged", "Q-1 merged");

    // Reviewed once, tested once, in that order; neither was asked twice.
    expect(calls).toEqual(["review", "qa"]);
    expect(await detail()).toMatchObject({ reviewedSha: head, qaSha: head, qaHead: null });
    expect((await repo.boardCards(PROJECT)).filter((c) => c.status === "blocked" || c.needsHuman)).toEqual([]);
    expect((await repo.assistantMessages(PROJECT)).messages.flatMap((m) => m.proposals)).toEqual([]);
  });

  it("does not merge what QA sends back: it goes to the Coder with QA's finding, and both passes are owed again", async () => {
    const { pull, head, calls, verdicts, coder, detail, repo } = await seed({ qa: true });
    verdicts.push(null, "Tapping Save does nothing: expected a toast, saw none.");

    await reviewPullRequest(PROJECT, pull.number, head);
    await until(async () => coder.started.includes("Q-1"), "the Coder to take Q-1 back");

    expect(calls).toEqual(["review", "qa"]);
    expect((await vcs.pullRequest(pull.number)).merged).toBe(false);
    expect(await detail()).toMatchObject({ status: "running", reviewedSha: null, qaSha: null, qaHead: null });
    const notes = (await noteTexts(PROJECT, (await detail()).id)).join("\n");
    expect(notes).toContain("Sent back by QA: Tapping Save does nothing: expected a toast, saw none.");
    expect((await repo.boardCards(PROJECT)).filter((c) => c.status === "blocked" || c.needsHuman)).toEqual([]);
    coder.release();
  });

  it("merges on the review alone when the board carries nothing to the QA building", async () => {
    const { pull, head, calls, detail } = await seed({ qa: false });

    await reviewPullRequest(PROJECT, pull.number, head);
    await until(async () => (await detail()).status === "merged", "Q-1 merged");

    expect(calls).toEqual(["review"]);
    expect(await detail()).toMatchObject({ qaSha: null, qaHead: null });
  });
});
