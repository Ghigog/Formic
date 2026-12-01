/**
 * The version-control boundary.
 *
 * Everything the agents do to GitHub goes through this: open a pull request,
 * read its checks, bring it up to date, merge it. Narrow on purpose — the
 * surface an autonomous agent can reach is a security property, not an
 * implementation detail. There is no force-push here, and the only branches
 * that can be deleted are Formic's own staging branches.
 */

/** Branches the cloud runner pushes to. The only ones Formic may delete. */
export const STAGING_PREFIX = "formic-staging/";

/** Where each card's checkpoint lives: a ref outside refs/heads, so no push trigger fires for it. */
export const CHECKPOINT_REF_PREFIX = "refs/formic/checkpoints/";

export interface Comparison {
  /** Paths changed between the two refs. */
  files: string[];
  /** Commit messages on the head side, oldest first. */
  messages: string[];
  headSha: string;
  /** Each changed file's patch, where the host gives one (not for binaries or huge files). */
  patches?: Array<{ path: string; patch: string }>;
}

export interface PullRequestRef {
  number: number;
  url: string;
  headSha: string;
  headBranch: string;
  baseBranch: string;
}

export interface PullRequestDetail extends PullRequestRef {
  state: "open" | "closed";
  merged: boolean;
  /** Null while GitHub is still computing mergeability. */
  mergeable: boolean | null;
  title: string;
}

export type CheckConclusion =
  | "success"
  | "failure"
  | "cancelled"
  | "timed_out"
  | "action_required"
  | "neutral"
  | "skipped"
  | "stale";

export interface CheckSummary {
  id: number;
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: CheckConclusion | null;
  detailsUrl: string | null;
}

/** What the Reviewer Agent is given to diagnose a red check. */
export interface CheckLog {
  name: string;
  summary: string;
  /** Per-line annotations, the closest thing the API gives to a stack trace. */
  annotations: Array<{ path: string; line: number | null; message: string }>;
}

export type MergeOutcome =
  | { ok: true; sha: string }
  | { ok: false; reason: string; conflict: boolean };

export type UpdateOutcome =
  | { ok: true; updated: boolean }
  | { ok: false; reason: string; conflict: boolean };

export interface OpenPullRequestInput {
  headBranch: string;
  baseBranch: string;
  title: string;
  body: string;
}

export interface WorkflowRunRef {
  status: string;
  /** Null until it completes. */
  conclusion: string | null;
  url: string;
}

/** One finished or running Actions run on a branch, for the history behind its checks. */
export interface BranchRun {
  /** The workflow's name. */
  name: string;
  sha: string;
  status: string;
  /** Null until it completes. */
  conclusion: string | null;
  /** 1 for a first run; higher when someone re-ran it. */
  attempt: number;
  startedAt: string;
  updatedAt: string;
  url: string;
}

/** A ref's files, as raw bytes, for reading a whole repository in one request. */
export interface Snapshot {
  files: Map<string, Buffer>;
  /** True when the repository was larger than the snapshot keeps. */
  truncated: boolean;
}

/** Files from the Actions artifacts of a branch's latest finished run. */
export interface ArtifactFiles {
  /** The run they came from. */
  runUrl: string;
  /** `${artifactName}/${path}` to bytes. */
  files: Map<string, Buffer>;
}

/** One finding from GitHub's own security features, or why it could not be read. */
export type SecurityList<T> = { ok: true; items: T[] } | { ok: false; reason: string };

export interface SecurityFacts {
  /** Open Dependabot alerts. */
  dependabot: SecurityList<{ package: string; ecosystem: string; severity: string; summary: string; manifest: string; fixedIn: string | null }>;
  /** Open secret-scanning alerts. Never the secret itself. */
  secrets: SecurityList<{ type: string; createdAt: string; pushProtectionBypassed: boolean }>;
  /** Open code-scanning alerts. */
  codeScanning: SecurityList<{ rule: string; severity: string; tool: string; path: string; line: number | null }>;
  /** Whether the base branch is protected, and what it requires. */
  protection: { ok: true; protected: boolean; requiredChecks: string[] } | { ok: false; reason: string };
  /** The repository's visibility and security features, where the token may see them. */
  settings: { ok: true; visibility: string; features: Record<string, string> } | { ok: false; reason: string };
}

/**
 * Where a repository's Actions jobs can run: whether they are billed (a
 * private repository's minutes count against the owner's plan), and the
 * machines of its own it has registered. Null where the token may not see.
 */
export interface ActionsMachines {
  private: boolean | null;
  runners: Array<{ name: string; online: boolean; busy: boolean; labels: string[] }> | null;
}

export interface IssueRef {
  number: number;
  /** GitHub's internal id, which linking a sub-issue needs. */
  id: number;
  url: string;
}

export type IssueState = "open" | "closed";

/** What an issue listing can be narrowed to. */
export interface IssueFilter {
  /** Only issues carrying every one of these labels. */
  labels?: string[];
  /** Only issues updated at or after this time, ISO. What keeps a poll cheap. */
  since?: string;
}

/**
 * One issue, as much of it as the intake reads. Deliberately smaller than a
 * `TicketDetail`: this crosses a network, on a timer.
 */
export interface IssueSummary {
  number: number;
  /** GitHub's internal id, which linking a sub-issue needs. */
  id: number;
  title: string;
  body: string;
  state: IssueState;
  labels: string[];
  /** True when the issue is a sub-issue of another. */
  subIssue: boolean;
}

export interface IssuePatch {
  title?: string;
  body?: string;
  state?: "open" | "closed";
  /** Why it closed. GitHub's own field name. */
  state_reason?: "completed" | "not_planned";
  /** Replaces every label on the issue. */
  labels?: string[];
}

export interface VcsClient {
  readonly name: string;
  /** Creates `branch` from `fromRef` when it does not already exist. */
  ensureBranch(branch: string, fromRef: string): Promise<void>;
  openPullRequest(input: OpenPullRequestInput): Promise<PullRequestRef>;
  pullRequest(number: number): Promise<PullRequestDetail>;
  checksFor(sha: string): Promise<CheckSummary[]>;
  /**
   * Whether anything in the repository reports checks on a pull request into
   * `baseBranch`: a workflow besides Formic's own runner that runs on pull
   * requests, or a check the branch requires. A brand-new repository has neither, and a head with no
   * checks there is done with CI rather than waiting for it.
   */
  hasCi(baseBranch: string): Promise<boolean>;
  checkLog(checkRunId: number): Promise<CheckLog>;
  /**
   * Points an open pull request at another base: a stacked one at the merge
   * target, once the pull request it was built on has merged.
   */
  retargetPullRequest(number: number, baseBranch: string): Promise<void>;
  /** Merges the base branch into the PR head. Never rewrites history. */
  updateBranch(number: number): Promise<UpdateOutcome>;
  /**
   * Whether `to` is `from` with only `base` merged in: a merge commit whose
   * first parent is `from` and whose second is already on `base`. That is
   * what bringing a pull request up to date makes, and it adds nothing a
   * reviewer of `from` has not seen.
   */
  bringsInBase(from: string, to: string, base: string): Promise<boolean>;
  /** Merges `head` into the branch `base` with a merge commit. Never rewrites history. */
  mergeBranch(base: string, head: string): Promise<UpdateOutcome>;
  /** `expectedHeadSha` guards against merging a commit nobody reviewed. */
  merge(number: number, expectedHeadSha: string): Promise<MergeOutcome>;
  /**
   * Comments on a pull request, or on an issue with `on: "issue"`. GitHub
   * numbers both the same way and ignores `on`; GitLab numbers merge requests
   * and issues apart, so it needs to know which.
   */
  comment(number: number, body: string, on?: "pull" | "issue"): Promise<void>;

  /* Issues: every Epic and ticket is tracked as one, for people on GitHub. */

  createIssue(input: { title: string; body: string; labels: string[] }): Promise<IssueRef>;
  updateIssue(number: number, patch: IssuePatch): Promise<void>;
  /**
   * One page of a repository's issues, newest first, narrowed by `filter`.
   * Pull requests are not issues here: GitHub serves them from the same
   * endpoint and their numbers collide with real issues, so they are dropped.
   */
  issues(state: IssueState, filter?: IssueFilter): Promise<IssueSummary[]>;
  /** One issue by number, or null when there is none (or it is a pull request). */
  issue(number: number): Promise<IssueSummary | null>;
  /** Files an issue under a parent, by the child's internal id. */
  addSubIssue(parentNumber: number, childId: number): Promise<void>;
  /** Creates a label when the repository does not have it yet. */
  ensureLabel(name: string, color: string, description: string): Promise<void>;

  /* The cloud runner: CLI agents that work in the repository's own Actions. */

  /** Every file path on a ref, capped by GitHub at about 100,000. */
  listFiles(ref: string): Promise<string[]>;
  /** A file's text on a ref, or null when it is not there. */
  readFile(path: string, ref: string): Promise<string | null>;
  /** Creates or replaces one file on a branch, as one commit. */
  commitFile(branch: string, path: string, content: string, message: string): Promise<void>;
  /** The open pull request from a branch, if there is one. */
  findPullRequest(headBranch: string): Promise<PullRequestRef | null>;
  /**
   * Closes every open pull request whose head branch starts with `prefix`,
   * except `keepBranch`, each with `reason` as its last comment. Returns the
   * numbers it closed.
   */
  closeSupersededPulls(prefix: string, keepBranch: string, reason: string): Promise<number[]>;
  /** Closes one pull request without merging it, with `reason` as its last comment. Its branch is kept. */
  closePullRequest(number: number, reason: string): Promise<void>;
  dispatchWorkflow(file: string, ref: string, inputs: Record<string, string>): Promise<void>;
  /**
   * A recent dispatched run of a workflow, found by its title. For when the
   * webhook that reports it finishing never arrives.
   */
  findRun(file: string, title: string): Promise<WorkflowRunRef | null>;
  /** The workflow's recent dispatched runs, newest first, with their titles. */
  recentRuns(file: string): Promise<Array<WorkflowRunRef & { id: number; title: string }>>;
  /** Cancels a workflow run that has not finished. */
  cancelRun(runId: number): Promise<void>;
  /** Runs a finished workflow run's failed jobs again, as a new attempt of the same run. */
  rerunFailedJobs(runId: number): Promise<void>;
  /**
   * The log of a finished run's failed job, by the run's URL, or null when
   * there is none to read.
   */
  runLog(runUrl: string): Promise<string | null>;
  /**
   * The time limit a finished run's job hit, as GitHub words it ("15m0s"),
   * or null when none did. GitHub concludes a timed-out job as "cancelled";
   * only its annotation tells the two apart.
   */
  runTimeout(runUrl: string): Promise<string | null>;
  compare(base: string, head: string): Promise<Comparison>;
  /**
   * Rewrites the commit at `sha` with its carried workflow changes (CARRY_DIR,
   * CARRY_DELETED) put back at their real paths. Returns the new commit and
   * the real paths it changed that way.
   */
  landCarried(sha: string): Promise<{ sha: string; files: string[] }>;
  /**
   * Rewrites the commit at `sha` as a merge of `merged`: the same tree and
   * message, with `merged` added as its second parent. That is what makes
   * GitHub count a conflict an agent resolved by hand as brought in.
   */
  recordMerge(sha: string, merged: string): Promise<string>;
  /**
   * Creates `branch` at `sha`, or fast-forwards it there. Never forces.
   * Throws BranchMovedError when the branch exists and `sha` does not follow
   * from where it is now.
   */
  moveBranch(branch: string, sha: string): Promise<void>;
  /**
   * Brings the commit at `sha` onto `branch`'s current head as a new commit on
   * that branch, so the branch holds both. Returns the branch's new head, or
   * says the changes conflict. The branch does not move on a conflict.
   */
  mergeOntoBranch(branch: string, sha: string): Promise<MergeOutcome>;
  /** Deletes a staging branch. Refuses any branch outside STAGING_PREFIX. */
  deleteStagingBranch(branch: string): Promise<void>;
  /** The commit a branch points at, or null when there is no such branch. */
  branchHead(branch: string): Promise<string | null>;
  /** How many commits a branch holds (only those made by `until`, if given); 0 when there is no such branch. */
  countCommits(branch: string, until?: Date): Promise<number>;
  /** The latest Actions runs on a branch, from any workflow, newest first. */
  branchRuns(branch: string): Promise<BranchRun[]>;
  /**
   * A ref's files in one download, keeping only what `keep` accepts, up to
   * `budget` bytes in all.
   */
  snapshot(ref: string, keep: (path: string, size: number) => boolean, budget: number): Promise<Snapshot>;
  /**
   * The files in the artifacts whose names match `name`, from the newest
   * finished run on `branch` that uploaded any. Null when none did.
   */
  artifacts(branch: string, name: RegExp, keep: (path: string, size: number) => boolean, budget: number): Promise<ArtifactFiles | null>;
  /** What GitHub's security features know about the repository. */
  security(branch: string): Promise<SecurityFacts>;
  /** Whether its Actions minutes are billed, and its self-hosted runners. */
  actionsMachines(): Promise<ActionsMachines>;

  /*
   * Checkpoints: an agent's work in progress, saved while it works, so a run
   * that stops for any reason is carried on rather than done again. One per
   * card, on a hidden ref that is not a branch, so saving one runs no CI.
   */

  /** Saves a card's work in progress as one commit on `base`, replacing its last. */
  saveCheckpoint(card: string, input: CheckpointInput): Promise<string>;
  /** A card's last checkpoint, or null when it has none. */
  checkpoint(card: string): Promise<Checkpoint | null>;
  /**
   * Switches on what the host needs before Formic's runner can work, as the
   * person the board acts for. GitLab only: pushing from a job with its own
   * token, and pipelines run with variables. Absent where there is nothing.
   */
  prepareRunner?(): Promise<void>;
  /**
   * Makes sure the host tells Formic when its agent job finishes: a webhook
   * to `url` carrying `token`. GitLab only; GitHub's comes with the App.
   */
  ensureWebhook?(url: string, token: string): Promise<void>;
  /** The repository's path on its host, where a client knows it. */
  readonly repoPath?: string;
  /** Drops a card's checkpoint. Quiet when there is none. */
  deleteCheckpoint(card: string): Promise<void>;
  /**
   * Writes (or replaces) the secret a CLI agent signs in with, where the
   * repository's CI reads it: an Actions secret on GitHub, a masked CI/CD
   * variable on GitLab. Write-only: neither host lets anyone read it back.
   */
  saveAgentSecret(name: string, value: string): Promise<void>;
}

export interface CheckpointFile {
  path: string;
  mode: "100644" | "100755" | "120000";
  /** The file's bytes, base64. */
  content: string;
}

export interface CheckpointInput {
  /** The commit the work started from. */
  base: string;
  files: CheckpointFile[];
  deleted: string[];
  message: string;
}

export interface Checkpoint {
  sha: string;
  /** The commit the work started from. */
  parent: string;
  message: string;
}

export class VcsError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "VcsError";
  }
}

/** A branch gained commits since the one being moved onto it was made. */
export class BranchMovedError extends VcsError {
  constructor(
    readonly branch: string,
    /** Where the branch points now. */
    readonly head: string,
  ) {
    super(`The branch ${branch} moved on to ${head.slice(0, 7)}; the new commit does not follow from it.`, 422);
    this.name = "BranchMovedError";
  }
}

/** The author every agent commit is attributed to. */
export const AGENT_COMMIT_AUTHOR = {
  name: "Formic Agent",
  email: "formic-agent@users.noreply.github.com",
} as const;

/**
 * Whether a commit is one of ours. The fix loop reacts to CI, and CI runs on
 * the commits the fix loop pushes; without an authorship gate that is a
 * perpetual motion machine with a credit card attached.
 */
export function isAgentAuthored(email: string | null | undefined): boolean {
  return email?.toLowerCase() === AGENT_COMMIT_AUTHOR.email;
}
