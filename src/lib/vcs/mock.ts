import {
  type CheckLog,
  type CheckSummary,
  BranchMovedError,
  type MergeOutcome,
  type OpenPullRequestInput,
  type PullRequestDetail,
  type PullRequestRef,
  type UpdateOutcome,
  type VcsClient,
  type Comparison,
  type IssuePatch,
  type IssueRef,
  type IssueFilter,
  type IssueState,
  type IssueSummary,
  type WorkflowRunRef,
  type BranchRun,
  type Snapshot,
  type ArtifactFiles,
  type SecurityFacts,
  type ActionsMachines,
  STAGING_PREFIX,
  type Checkpoint,
  type CheckpointInput,
} from "./types";
import { CARRY_DELETED, CARRY_DIR, isCarried } from "@/lib/runner/workflow";

/**
 * A GitHub that only exists in this process.
 *
 * With no GITHUB_TOKEN there is nothing to clone and nowhere to push, and the
 * MVP's promise is that the board still runs end to end. This keeps that true:
 * pull requests get numbers, checks go green, merges succeed, and every one of
 * them is visibly labelled a mock in the UI rather than pretending.
 */

interface MockPull extends PullRequestDetail {
  checks: CheckSummary[];
}

declare global {
  var __formicMockPulls: Map<number, MockPull> | undefined;
}

function pulls(): Map<number, MockPull> {
  if (!globalThis.__formicMockPulls) globalThis.__formicMockPulls = new Map();
  return globalThis.__formicMockPulls;
}

/** Branches, files and dispatches: the rest of the mock repository. */
interface MockRepo {
  /** Branch name to head sha. */
  branches: Map<string, string>;
  /** Branch name to how many commits it holds, as a test says. */
  commitCounts: Map<string, number>;
  /** `${ref}:${path}` to file text. */
  files: Map<string, string>;
  dispatches: Array<{ file: string; ref: string; inputs: Record<string, string> }>;
  /** Head sha to what that commit changed relative to its base. */
  commits: Map<string, { files: string[]; message: string }>;
  issues: Map<number, MockIssue>;
  /** Workflow runs by title, as a test says they ended. */
  runs: Map<string, WorkflowRunRef>;
  /** Failed runs' logs by run URL. */
  logs: Map<string, string>;
  labels: Set<string>;
  /** Comments by pull request or issue number. */
  comments: Map<number, string[]>;
  /** `${base}<-${head}` pairs that conflict when merged, as a test says. */
  conflicts: Set<string>;
  /** Branches a test says gained a commit the next move does not follow from. */
  moved: Set<string>;
  /** Every branch merge asked for, in order. */
  merges: Array<{ base: string; head: string }>;
  /** Heads made by bringing the base into a PR, to the head they were made on. */
  baseMerges: Map<string, string>;
  /** Pull requests GitHub refuses to bring the base into, and what it says. */
  refusals: Map<number, string>;
  /** Pull requests whose base has moved on since their head was made. */
  behind: Set<number>;
  /** Merge commits Formic recorded, to the commit each merged in. */
  recordedMerges: Map<string, string>;
  /** Each card's checkpoint, with what it saved. */
  checkpoints: Map<string, Checkpoint & { input: CheckpointInput }>;
  /** Agent secrets written, by name: there only once one is, so a test can tell nothing was. */
  secrets?: Map<string, string>;
  /** Actions runs by branch, newest first, as a test says they went. */
  branchRuns: Map<string, BranchRun[]>;
  /** Artifact files by branch, as a test says CI uploaded them. */
  artifacts: Map<string, ArtifactFiles>;
  /** Set when a test says the repository runs no CI at all. */
  noCi: boolean;
  /** Every workflow run whose failed jobs were run again, in order. */
  reruns: number[];
}

export interface MockIssue {
  number: number;
  id: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  subIssues: number[];
}

function toSummary(issue: MockIssue, subIssue: boolean): IssueSummary {
  return {
    number: issue.number,
    id: issue.id,
    title: issue.title,
    body: issue.body,
    state: issue.state,
    labels: [...issue.labels],
    subIssue,
  };
}

function repo(): MockRepo {
  const g = globalThis as { __formicMockRepo?: MockRepo };
  g.__formicMockRepo ??= {
    branches: new Map(),
    commitCounts: new Map(),
    files: new Map(),
    dispatches: [],
    commits: new Map(),
    issues: new Map(),
    runs: new Map(),
    logs: new Map(),
    labels: new Set(),
    comments: new Map(),
    conflicts: new Set(),
    moved: new Set(),
    merges: [],
    baseMerges: new Map(),
    refusals: new Map(),
    behind: new Set(),
    recordedMerges: new Map(),
    checkpoints: new Map(),
    branchRuns: new Map(),
    artifacts: new Map(),
    noCi: false,
    reruns: [],
  };
  return g.__formicMockRepo;
}

let nextNumber = 1000;
/** Apart from pull request numbers, so tests that count those are unaffected. */
let nextIssue = 5000;

function fakeSha(): string {
  return Array.from({ length: 40 }, () =>
    "0123456789abcdef"[Math.floor(Math.random() * 16)],
  ).join("");
}

export class MockVcsClient implements VcsClient {
  readonly name = "mock";

  constructor(
    private readonly repoFullName: string,
    /** Set false to make the first check fail, exercising the fix loop. */
    private readonly checksPass = true,
  ) {}

  async ensureBranch(): Promise<void> {}

  async openPullRequest(input: OpenPullRequestInput): Promise<PullRequestRef> {
    const number = ++nextNumber;
    const pull: MockPull = {
      number,
      url: `https://github.com/${this.repoFullName}/pull/${number}`,
      headSha: fakeSha(),
      headBranch: input.headBranch,
      baseBranch: input.baseBranch,
      state: "open",
      merged: false,
      mergeable: true,
      title: input.title,
      checks: [],
    };
    pull.checks = [
      {
        id: number,
        name: "ci / test",
        status: "completed",
        conclusion: this.checksPass ? "success" : "failure",
        detailsUrl: null,
      },
    ];
    pulls().set(number, pull);
    return pull;
  }

  async pullRequest(number: number): Promise<PullRequestDetail> {
    const pull = pulls().get(number);
    if (!pull) throw new Error(`No mock pull request ${number}.`);
    return pull;
  }

  async checksFor(sha: string): Promise<CheckSummary[]> {
    for (const pull of pulls().values()) {
      if (pull.headSha === sha) return pull.checks;
    }
    return [];
  }

  async hasCi(): Promise<boolean> {
    return !repo().noCi;
  }

  async checkLog(checkRunId: number): Promise<CheckLog> {
    return {
      name: "ci / test",
      summary:
        "FAIL src/lib/example.test.ts\n  ● example › returns the sum\n\n    expected 3, received 2",
      annotations: [
        {
          path: "src/lib/example.ts",
          line: 12,
          message: `Mock failure for check run ${checkRunId}.`,
        },
      ],
    };
  }

  async retargetPullRequest(number: number, baseBranch: string): Promise<void> {
    const pull = pulls().get(number);
    if (!pull) throw new Error(`No mock pull request ${number}.`);
    pull.baseBranch = baseBranch;
  }

  async updateBranch(number: number): Promise<UpdateOutcome> {
    const refusal = repo().refusals.get(number);
    if (refusal) return { ok: false, reason: refusal, conflict: true };
    // A conflicted mock PR stands for one an agent just resolved: bringing
    // the base in now succeeds, as it would on GitHub.
    const pull = pulls().get(number);
    if (pull && repo().behind.delete(number)) {
      // A new head, so CI starts over on it. A new object too, as a fresh
      // read from GitHub would be: whoever read the pull request before still
      // holds the head it had.
      const sha = fakeSha();
      repo().baseMerges.set(sha, pull.headSha);
      pulls().set(number, {
        ...pull,
        headSha: sha,
        checks: pull.checks.map((c) => ({ ...c, status: "in_progress", conclusion: null })),
      });
      return { ok: true, updated: true };
    }
    if (pull?.mergeable !== false) return { ok: true, updated: false };
    pull.mergeable = true;
    const sha = fakeSha();
    repo().baseMerges.set(sha, pull.headSha);
    pull.headSha = sha;
    return { ok: true, updated: true };
  }

  async bringsInBase(from: string, to: string): Promise<boolean> {
    return repo().baseMerges.get(to) === from;
  }

  async mergeBranch(base: string, head: string): Promise<UpdateOutcome> {
    repo().merges.push({ base, head });
    if (repo().conflicts.has(`${base}<-${head}`)) {
      return { ok: false, reason: "Merge conflict", conflict: true };
    }
    return { ok: true, updated: false };
  }

  async merge(number: number, expectedHeadSha: string): Promise<MergeOutcome> {
    const pull = pulls().get(number);
    if (!pull) return { ok: false, reason: "Unknown pull request.", conflict: false };
    if (pull.headSha !== expectedHeadSha) {
      return { ok: false, reason: "Head moved since it was read.", conflict: true };
    }
    pull.merged = true;
    pull.state = "closed";
    const sha = fakeSha();
    // The base moves on to the merge, as on GitHub, where Formic has seen it.
    if (repo().branches.has(pull.baseBranch)) repo().branches.set(pull.baseBranch, sha);
    return { ok: true, sha };
  }

  async comment(number: number, body: string): Promise<void> {
    const list = repo().comments.get(number) ?? [];
    list.push(body);
    repo().comments.set(number, list);
  }

  async createIssue(input: { title: string; body: string; labels: string[] }): Promise<IssueRef> {
    const number = nextIssue++;
    const issue: MockIssue = { number, id: number * 10, state: "open", subIssues: [], ...input };
    repo().issues.set(number, issue);
    return { number, id: issue.id, url: `https://github.com/${this.repoFullName}/issues/${number}` };
  }

  async updateIssue(number: number, patch: IssuePatch): Promise<void> {
    const issue = repo().issues.get(number);
    if (!issue) throw new Error(`No mock issue ${number}.`);
    Object.assign(issue, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
  }

  async issues(state: IssueState, filter: IssueFilter = {}): Promise<IssueSummary[]> {
    // `since` is not applied: a mock issue has no updated time. The intake's
    // dedupe is what stops a second sweep importing the same issue, and
    // ignoring `since` is what makes that testable.
    const all = [...repo().issues.values()];
    const subIssues = new Set(all.flatMap((i) => i.subIssues));
    return all
      .filter((issue) => issue.state === state)
      .filter((issue) => (filter.labels ?? []).every((label) => issue.labels.includes(label)))
      .sort((a, b) => b.number - a.number)
      .map((issue) => toSummary(issue, subIssues.has(issue.number)));
  }

  async issue(number: number): Promise<IssueSummary | null> {
    const all = [...repo().issues.values()];
    const found = repo().issues.get(number);
    if (!found) return null;
    return toSummary(found, all.some((i) => i.subIssues.includes(number)));
  }

  async addSubIssue(parentNumber: number, childId: number): Promise<void> {
    const parent = repo().issues.get(parentNumber);
    const child = [...repo().issues.values()].find((i) => i.id === childId);
    if (!parent || !child) throw new Error("No such mock issue.");
    parent.subIssues.push(child.number);
  }

  async findRun(_file: string, title: string): Promise<WorkflowRunRef | null> {
    return repo().runs.get(title) ?? null;
  }

  async recentRuns(_file: string): Promise<Array<WorkflowRunRef & { id: number; title: string }>> {
    return [...repo().runs.entries()].map(([title, run], i) => ({
      ...run,
      title,
      id: Number(/\/runs\/(\d+)/.exec(run.url)?.[1] ?? i + 1),
    }));
  }

  async cancelRun(runId: number): Promise<void> {
    for (const run of repo().runs.values()) {
      if (run.url.endsWith(`/runs/${runId}`) && run.status !== "completed") {
        run.status = "completed";
        run.conclusion = "cancelled";
      }
    }
  }

  async rerunFailedJobs(runId: number): Promise<void> {
    repo().reruns.push(runId);
    for (const runs of repo().branchRuns.values()) {
      for (const run of runs) {
        if (!run.url.endsWith(`/runs/${runId}`)) continue;
        run.attempt += 1;
        run.status = "queued";
        run.conclusion = null;
      }
    }
  }

  async runLog(runUrl: string): Promise<string | null> {
    return repo().logs.get(runUrl) ?? null;
  }

  async runTimeout(): Promise<string | null> {
    return null;
  }

  async ensureLabel(name: string): Promise<void> {
    repo().labels.add(name);
  }

  async listFiles(ref: string): Promise<string[]> {
    return [...repo().files.keys()]
      .filter((k) => k.startsWith(`${ref}:`))
      .map((k) => k.slice(ref.length + 1));
  }

  async readFile(path: string, ref: string): Promise<string | null> {
    return repo().files.get(`${ref}:${path}`) ?? null;
  }

  async commitFile(branch: string, path: string, content: string, _message: string): Promise<void> {
    repo().files.set(`${branch}:${path}`, content);
    repo().branches.set(branch, fakeSha());
  }

  async findPullRequest(headBranch: string): Promise<PullRequestRef | null> {
    for (const pull of pulls().values()) {
      if (pull.headBranch === headBranch && pull.state === "open") return pull;
    }
    return null;
  }

  async closeSupersededPulls(prefix: string, keepBranch: string, reason: string): Promise<number[]> {
    const closed: number[] = [];
    for (const pull of pulls().values()) {
      if (pull.state !== "open" || !pull.headBranch.startsWith(prefix)) continue;
      if (pull.headBranch === keepBranch) continue;
      pull.state = "closed";
      await this.comment(pull.number, reason);
      closed.push(pull.number);
    }
    return closed;
  }

  async closePullRequest(number: number, reason: string): Promise<void> {
    const pull = pulls().get(number);
    if (!pull) throw new Error(`No mock pull request ${number}.`);
    await this.comment(number, reason);
    pull.state = "closed";
  }

  async dispatchWorkflow(file: string, ref: string, inputs: Record<string, string>): Promise<void> {
    repo().dispatches.push({ file, ref, inputs });
  }

  async compare(base: string, head: string): Promise<Comparison> {
    // Compared from a pull request's head to the base: what the base has that it lacks, as for a branch behind.
    for (const [number, pull] of pulls()) {
      if (pull.headSha === base && repo().behind.has(number)) return { files: [], messages: ["Commits on the base"], headSha: head };
    }
    const sha = repo().branches.get(head) ?? head;
    const commit = repo().commits.get(sha);
    return { files: commit?.files ?? [], messages: commit ? [commit.message] : [], headSha: sha };
  }

  async landCarried(sha: string): Promise<{ sha: string; files: string[] }> {
    const commit = repo().commits.get(sha);
    if (!commit) return { sha, files: [] };
    const files: string[] = [];
    for (const f of commit.files) {
      if (f === CARRY_DELETED) {
        const listed = repo().files.get(`${sha}:${CARRY_DELETED}`) ?? "";
        files.push(...listed.split("\n").map((l) => l.trim()).filter(Boolean));
      } else if (f.startsWith(`${CARRY_DIR}/`)) {
        files.push(f.slice(CARRY_DIR.length + 1));
      }
    }
    const landed = fakeSha();
    repo().commits.set(landed, {
      files: [...commit.files.filter((f) => !isCarried(f)), ...files],
      message: commit.message,
    });
    return { sha: landed, files };
  }

  async recordMerge(sha: string, merged: string): Promise<string> {
    const merge = fakeSha();
    repo().commits.set(merge, repo().commits.get(sha) ?? { files: [], message: "" });
    repo().recordedMerges.set(merge, merged);
    return merge;
  }

  async moveBranch(branch: string, sha: string): Promise<void> {
    const head = repo().branches.get(branch);
    if (head && head !== sha && repo().moved.has(branch)) throw new BranchMovedError(branch, head);
    repo().branches.set(branch, sha);
    // A PR from this branch now points at the new head, as on GitHub.
    for (const pull of pulls().values()) {
      if (pull.headBranch === branch) pull.headSha = sha;
    }
  }

  async mergeOntoBranch(branch: string, sha: string): Promise<MergeOutcome> {
    repo().merges.push({ base: branch, head: sha });
    const head = repo().branches.get(branch);
    if (!head) return { ok: false, reason: `No branch ${branch}.`, conflict: false };
    if (repo().conflicts.has(`${branch}<-${sha}`)) {
      return { ok: false, reason: "Merge conflict", conflict: true };
    }
    const ours = repo().commits.get(head);
    const theirs = repo().commits.get(sha);
    const merged = fakeSha();
    repo().commits.set(merged, {
      files: [...new Set([...(ours?.files ?? []), ...(theirs?.files ?? [])])],
      message: theirs?.message ?? ours?.message ?? "",
    });
    repo().branches.set(branch, merged);
    repo().moved.delete(branch);
    for (const pull of pulls().values()) {
      if (pull.headBranch === branch) pull.headSha = merged;
    }
    return { ok: true, sha: merged };
  }

  async deleteStagingBranch(branch: string): Promise<void> {
    if (!branch.startsWith(STAGING_PREFIX)) throw new Error(`Refusing to delete ${branch}.`);
    repo().branches.delete(branch);
  }

  async branchHead(branch: string): Promise<string | null> {
    return repo().branches.get(branch) ?? null;
  }

  async countCommits(branch: string): Promise<number> {
    return repo().commitCounts.get(branch) ?? (repo().branches.has(branch) ? 1 : 0);
  }

  async branchRuns(branch: string): Promise<BranchRun[]> {
    return repo().branchRuns.get(branch) ?? [];
  }

  async snapshot(ref: string, keep: (path: string, size: number) => boolean, budget: number): Promise<Snapshot> {
    const files = new Map<string, Buffer>();
    let left = budget;
    let truncated = false;
    for (const [key, text] of repo().files) {
      if (!key.startsWith(`${ref}:`)) continue;
      const path = key.slice(ref.length + 1);
      const bytes = Buffer.from(text);
      if (!keep(path, bytes.length)) continue;
      if (bytes.length > left) {
        truncated = true;
        continue;
      }
      files.set(path, bytes);
      left -= bytes.length;
    }
    return { files, truncated };
  }

  async artifacts(
    branch: string,
    name: RegExp,
    keep: (path: string, size: number) => boolean,
  ): Promise<ArtifactFiles | null> {
    const found = repo().artifacts.get(branch);
    if (!found) return null;
    const files = new Map(
      [...found.files].filter(([path, bytes]) => name.test(path.split("/")[0]!) && keep(path.slice(path.indexOf("/") + 1), bytes.length)),
    );
    return files.size ? { runUrl: found.runUrl, files } : null;
  }

  async security(): Promise<SecurityFacts> {
    const none = { ok: false as const, reason: "not available in the mock" };
    return { dependabot: none, secrets: none, codeScanning: none, protection: none, settings: none };
  }

  async actionsMachines(): Promise<ActionsMachines> {
    return { private: false, runners: [] };
  }

  async saveCheckpoint(card: string, input: CheckpointInput): Promise<string> {
    const sha = fakeSha();
    repo().checkpoints.set(card, { sha, parent: input.base, message: input.message, input });
    return sha;
  }

  async checkpoint(card: string): Promise<Checkpoint | null> {
    const saved = repo().checkpoints.get(card);
    return saved ? { sha: saved.sha, parent: saved.parent, message: saved.message } : null;
  }

  async deleteCheckpoint(card: string): Promise<void> {
    repo().checkpoints.delete(card);
  }

  async saveAgentSecret(name: string, value: string): Promise<void> {
    (repo().secrets ??= new Map()).set(name, value);
  }

  /** The agent secret saved under `name`, for tests. */
  static secret(name: string): string | undefined {
    return repo().secrets?.get(name);
  }

  /* Test seams for the runner. */

  /** What an Actions run pushed: a staging branch with these changes. */
  static stage(branch: string, files: string[], message: string): string {
    const sha = fakeSha();
    repo().branches.set(branch, sha);
    repo().commits.set(sha, { files, message });
    return sha;
  }

  static runner(): MockRepo {
    return repo();
  }

  /**
   * Test seam: an issue that was already on GitHub before Formic saw it. The
   * intake reads what a person wrote, so the tests have to be able to write it.
   */
  static seedIssue(input: {
    number: number;
    title: string;
    body?: string;
    labels?: string[];
    state?: "open" | "closed";
    /** The parent issue's number, when this one is a sub-issue. */
    parent?: number;
  }): MockIssue {
    const issue: MockIssue = {
      number: input.number,
      id: input.number * 10,
      title: input.title,
      body: input.body ?? "",
      state: input.state ?? "open",
      labels: input.labels ? [...input.labels] : [],
      subIssues: [],
    };
    repo().issues.set(issue.number, issue);
    if (input.parent !== undefined) {
      repo().issues.get(input.parent)?.subIssues.push(issue.number);
    }
    return issue;
  }

  /** Test seam: flip a mock PR's checks and hand back the head sha. */
  static setChecks(number: number, conclusion: CheckSummary["conclusion"]): string {
    const pull = pulls().get(number);
    if (!pull) throw new Error(`No mock pull request ${number}.`);
    pull.checks = pull.checks.map((c) => ({
      ...c,
      status: "completed",
      conclusion,
    }));
    return pull.headSha;
  }

  /** Test seam: CI on a mock PR's head is still running. */
  static checksRunning(number: number): string {
    const pull = pulls().get(number);
    if (!pull) throw new Error(`No mock pull request ${number}.`);
    pull.checks = pull.checks.map((c) => ({ ...c, status: "in_progress", conclusion: null }));
    return pull.headSha;
  }

  /** Test seam: the repository runs no CI, so a mock PR's head gets no checks. */
  static withoutCi(number: number): string {
    const pull = pulls().get(number);
    if (!pull) throw new Error(`No mock pull request ${number}.`);
    repo().noCi = true;
    pull.checks = [];
    return pull.headSha;
  }

  /** Test seam: make merging `head` into `base` conflict. */
  static conflictOn(base: string, head: string): void {
    repo().conflicts.add(`${base}<-${head}`);
  }

  /** Test seam: bring the base into a mock PR, as GitHub's update-branch does, and hand back the new head. */
  static bringBaseIn(number: number): string {
    const pull = pulls().get(number);
    if (!pull) throw new Error(`No mock pull request ${number}.`);
    const sha = fakeSha();
    repo().baseMerges.set(sha, pull.headSha);
    pull.headSha = sha;
    return sha;
  }

  /** Test seam: the base has moved on under a mock PR, so bringing it in makes a new head. */
  static behindBase(number: number): void {
    repo().behind.add(number);
  }

  /** Test seam: make GitHub refuse to bring the base into a mock PR. */
  static refuseBaseUpdate(number: number, reason: string): void {
    repo().refusals.set(number, reason);
  }

  /** Test seam: change what GitHub says about a mock PR. */
  static setPull(number: number, patch: Partial<Pick<PullRequestDetail, "state" | "merged" | "mergeable">>): void {
    const pull = pulls().get(number);
    if (!pull) throw new Error(`No mock pull request ${number}.`);
    Object.assign(pull, patch);
  }

  static reset(): void {
    pulls().clear();
    (globalThis as { __formicMockRepo?: MockRepo }).__formicMockRepo = undefined;
  }
}
