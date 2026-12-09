import "server-only";

import { withCardActor } from "@/lib/auth/actor";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import {
  applyPrd,
  applyReroute,
  applyShowcase,
  applyDraftedTicket,
  applyTickets,
  existingTicketsFor,
  stallDraftingTicket,
  stallEpic,
  showMockup,
  mockupRequestFor,
  startRun,
  type RunHandle,
} from "@/lib/agents/pipeline";
import { cliAgentFor, markKeyLimited, type CliAgent } from "@/lib/agents/presets";
import { workedOn } from "@/lib/agents/limit-lift";
import { ATTEMPT_DEFAULTS, type Budget } from "@/lib/budget/budget-for";
import { attemptsFor } from "@/lib/budget/in-process";
import { diagnose, finalMessage, lastWords } from "@/lib/agents/limits";
import { handedInPlan, mergePlan, planFraction, planFromSummary } from "@/lib/agents/plan";
import { provider as providerInfo, secretNameFor, type ProviderInfo } from "@/lib/llm/providers";
import { epicNoteTexts, withEpicNotes } from "@/lib/agents/epic-notes";
import { decompositionGuidance } from "@/lib/agents/decomposition-guidance";
import { reviewBrief, taskBrief } from "@/lib/agents/coder";
import { hasActiveRun } from "@/lib/domain/status";
import { detectToolchains } from "@/lib/toolchains";
import { CHECKS_WORKFLOW_PATH, checksWorkflow } from "@/lib/toolchains/actions";
import {
  ALREADY_DONE_RULE,
  ARCHITECT_BRIEF,
  CHECKPOINT_RULE,
  CODER_BRIEF,
  CODER_DESIGN_RULE,
  CODER_SCOPE_RULE,
  FOLLOW_UP_RULE,
  RUBRIC_FIX_RULE,
  PRODUCT_BRIEF,
  REVIEWER_BLOCKED_RULE,
  REVIEWER_BRIEF,
  SHARED_CODE_RULE,
  REVIEWER_AUDIT_RULE,
  REVIEWER_PROOF_RULE,
  REVIEWER_FOLLOW_UP_RULE,
  REVIEWER_SCOPE_RULE,
  SHOWCASE_BRIEF,
  DESIGN_RULE,
  ENGINEERING_PRACTICES,
  HANDOFF_RULE,
  CHECKS_RULE,
  DISPLAY_RULE,
  VERIFY_RULE,
  withPlanningConventions,
  withProductConventions,
} from "@/lib/agents/prompts";
import type { DraftTicket, ReviewTask, Usage } from "@/lib/agents/ports";
import type { Origin } from "@/lib/agents/origin";
import type { Mockup } from "@/lib/domain/mockup";
import { withMockupRule, type MockupRequest } from "@/lib/agents/prompts";
import { MAX_QUESTIONS, questionReason, questionsFromSummary, type AgentQuestion } from "@/lib/domain/question";
import type { AttachmentSummary } from "@/lib/domain/entities";
import { handoffFromSummary, withoutHandoff } from "@/lib/agents/handoff";
import { followUpsFromSummary } from "@/lib/agents/follow-ups";
import { recordFollowUps } from "@/lib/board/follow-ups";
import { recordRubricFixes } from "@/lib/board/rubric-fixes";
import { rubricFixesFromSummary } from "@/lib/sentinels/rubric-fix";
import { askForScope, widenScope } from "@/lib/coder/scope-request";
import {
  checkDecomposition,
  decompositionSchema,
  ticketSpecSchema,
  toDraftTicket,
} from "@/lib/agents/decomposition";
import { productOutput } from "@/lib/agents/openai-agents";
import { extractJson } from "@/lib/llm/openai-compat";
import { prdSchema, type PlanStep } from "@/lib/domain/entities";
import { directoryTree } from "@/lib/vcs/repositories";
import { projectFor } from "@/lib/board/project";
import { credentialsForProject } from "@/lib/auth/credentials";
import { repository } from "@/lib/db";
import type { AuditRecord, TicketDetail } from "@/lib/db/repository";
import type { Goal } from "@/lib/sentinels/rubric";
import { violationsInDiff } from "@/lib/domain/scope";
import { publish } from "@/lib/events/bus";
import { authMode, signingSecret } from "@/lib/auth/session";
import { abortTicketRuns } from "@/lib/budget/controller";
import { ticketNotes } from "@/lib/coder/notes";
import { rateNote, shareNote } from "@/lib/coder/shared-notes";
import { readStream } from "./stream";
import type { LoopEntryPayload } from "./loop-entry";
import {
  STAGING_PREFIX,
  VcsError,
  BranchMovedError,
  mergeTarget,
  vcs,
  type Checkpoint,
  type CheckpointFile,
  type VcsClient,
} from "@/lib/vcs";
import { NO_CHANGES } from "@/lib/domain/notice";
import { hostName, repoHost } from "@/lib/vcs/host";
import { SCREENSHOT_RULE, isScreenshotPath, screenshotSection, skippedScreenshots, withoutScreenshotTrailers } from "./screenshots";
import { openTicketPullRequest, stallTicket, taskFor } from "@/lib/coder/pipeline";
import {
  ALREADY_DONE_TRAILER,
  ANSWER_PATH,
  ASSISTANT_CHANGE_SUFFIX,
  ATTACHMENTS_DIR_VAR,
  CHECKPOINT_TRAILER,
  JOB_HEADROOM_MINUTES,
  MERGED_TRAILER,
  RUNNER_SETUP_PREFIX,
  RUNNER_WORKFLOW_FILE,
  RUNNER_WORKFLOW_PATH,
  USAGE_TRAILER,
  attemptOfJob,
  workflowCeiling,
  workflowTakesSession,
  RUNNER_JOB_MINUTES,
  cardOfJob,
  isAnswerMode,
  isCarried,
  isTicketImplementation,
  jobId,
  parseRunTitle,
  runnerResultKey,
  runnerSetupBranch,
  runnerVersion,
  runnerWorkflow,
  type AnswerMode,
  type CodeMode,
  type LoopMode,
  type RunnerMode,
} from "./workflow";
import { GITLAB_CI_PATH, GITLAB_RUNNER_PATH } from "./gitlab-ci";
import { lockForRun, runHolder, unlockBranch } from "./branch-lock";
import { gitlabRunnerConfig, gitlabRunnerVersion, gitlabSetupBody, gitlabSetupBranch, withRunnerInclude } from "./gitlab-ci-config";
import { gitlabHookToken, gitlabHookUrl } from "./gitlab-hook";
import { sweepInterval } from "@/lib/usage/governor";
import { configuredOrigin } from "@/lib/origin";

export { ALREADY_DONE_TRAILER, USAGE_TRAILER };

/**
 * The cloud runner: a CLI agent on the person's own plan, working in their
 * repository's GitHub Actions.
 *
 * Starting a run is a dispatch and returns at once; the agent can take an
 * hour, which no request here can wait for. Its result comes back on the
 * workflow_run webhook and goes through the same gates as every other agent's
 * work: the file scope first, then the pull request, CI, and the merge loop.
 */

/**
 * The ticket's plan and its progress bar are read live from the agent's todo
 * tool, so the plan comes first and is kept current, not only in the summary.
 */
export const PLAN_FIRST_RULE = `Your first action, before you read or change anything, is to write your plan with your todo tool (TodoWrite in Claude Code, the plan tool in Codex, write_todos in Gemini CLI): the steps you expect to take, one per item. Formic shows it on the ticket and tracks progress by it. Mark each step in progress when you start it and done when you finish it, and add, split or drop steps as you learn more. If you have no todo tool, write the plan in your message as a checklist, one "- [ ] step" per line, and post the whole checklist again, with "- [x]" for done steps, each time a step's status changes.`;

/** Dispatch inputs are capped at 65,535 characters in total. */
const MAX_PROMPT = 50_000;

/** How much of an agent's report the ticket view shows. */
const MAX_REPORT = 20_000;

const cliRules = (mode: CodeMode) => `Rules that are enforced, not advisory:
- ${PLAN_FIRST_RULE}
- ${CHECKPOINT_RULE}
- ${mode === "implement" ? `${CODER_DESIGN_RULE}\n- ${CODER_SCOPE_RULE}\n- ${FOLLOW_UP_RULE}` : `${REVIEWER_SCOPE_RULE}\n- ${REVIEWER_FOLLOW_UP_RULE}`} Put follow-ups in the summary as a "Follow-ups:" section, one "- [needed] Title (N pt): what and why" or "- [nice to have] Title (N pt): what and why" per line, before the plan.\n- ${RUBRIC_FIX_RULE} Put them in the summary as a "Rubric fixes:" section, one "- Collum 5b: what is wrong -> the change you suggest" per line.${mode === "implement" ? "" : `\n- ${REVIEWER_PROOF_RULE}\n- ${REVIEWER_AUDIT_RULE}\n- ${REVIEWER_BLOCKED_RULE}`}
- Match the surrounding code. Read neighbouring files before you write.
- ${SHARED_CODE_RULE}
- ${CHECKS_RULE}
- ${DISPLAY_RULE}
- ${VERIFY_RULE}
- ${SCREENSHOT_RULE}
- The project's own checks must pass on your change, whatever the ticket says. A ticket that calls a failing check expected or fine is wrong about that.
- Do not commit, push, or create branches. Formic does that after checking your changes.
- Do not skip, delete or weaken a test to make a command pass.
- When you are done, write a summary to the file named by the FORMIC_SUMMARY environment variable: a one-line summary under 70 characters (no ticket key and no issue number), a blank line, then what changed and why. End it with a "Plan:" section listing the steps you took, one per line, as "- [x] step", or "- [ ] step" for any you left undone.
- ${HANDOFF_RULE} Put them in the summary as a "For you:" section, one "- step" per line, before the plan.
- When the work cannot go on well without the person's answer (a choice between behaviours, what matters more, whether a follow-up is wanted, or a real doubt that the work still does what was asked), ask instead of guessing; the PM reads it first and answers at once when the answer is clear: change no files, write the summary file with a "Question for you:" section, one "- question Why: why it matters Proposal: what you would do Because: why" per line in plain words, adding "Objection: what is wrong with it" when the ticket asks for something you think is a mistake; never ask without a proposal, then run exactly this, the one commit you may make: git -c user.name="Formic Agent" -c user.email=formic-agent@users.noreply.github.com commit --allow-empty -q -F "$FORMIC_SUMMARY". The ticket waits for the answer and you are started again with it. Do not ask what you can decide well yourself.`;

const CLI_ALREADY_DONE = `To report it as already done: change no files, write the summary file as usual with the evidence as its body and \`${ALREADY_DONE_TRAILER}\` as its last line, then run exactly this, the one commit you may make:
git -c user.name="Formic Agent" -c user.email=formic-agent@users.noreply.github.com commit --allow-empty -q -F "$FORMIC_SUMMARY"`;

/** The commit a run merged in before its agent started, from its commit's trailer. */
export function mergedFrom(messages: string[]): string | null {
  for (const line of (messages.at(-1) ?? "").split("\n")) {
    const m = new RegExp(`^${MERGED_TRAILER}\\s+([0-9a-f]{40})\\s*$`).exec(line.trim());
    if (m) return m[1]!;
  }
  return null;
}

/** Whether a CLI agent's commits report the ticket as already done. */
export function reportsAlreadyDone(messages: string[]): boolean {
  return messages.some((m) => m.split("\n").some((line) => line.trim() === ALREADY_DONE_TRAILER));
}

const reportedUsage = z.object({
  model: z.string().max(200),
  tokensIn: z.number().nonnegative(),
  tokensOut: z.number().nonnegative(),
  costCents: z.number().nonnegative(),
});

/**
 * What a run reported it used, from the trailer its summary carries. The loop
 * entry reports its tokens and what they cost, because a run on a metered key
 * is money spent and has to be counted; a CLI agent on a plan reports none,
 * and none is what it gets. Null when nothing usable was reported.
 */
export function usageOf(messages: string[]): Usage | null {
  for (const line of messages.flatMap((m) => m.split("\n")).reverse()) {
    const m = new RegExp(`^${USAGE_TRAILER}\\s*(\\{.*\\})\\s*$`).exec(line.trim());
    if (!m) continue;
    const parsed = reportedUsage.safeParse(readJson(m[1]!));
    if (parsed.success) return parsed.data;
  }
  return null;
}

/**
 * Where a repository's host keeps Formic's runner, and which version is
 * current there: GitHub's Actions workflow, or the GitLab CI file.
 */
export function hostRunner(client: VcsClient): { path: string; version: string; setupBranch: string } {
  return client.name === "gitlab"
    ? { path: GITLAB_RUNNER_PATH, version: gitlabRunnerVersion(), setupBranch: gitlabSetupBranch() }
    : { path: RUNNER_WORKFLOW_PATH, version: runnerVersion(), setupBranch: runnerSetupBranch() };
}

/**
 * Closes setup pull requests for other versions of the workflow. One left
 * open would install a stale file and fail the repository's own check that
 * the file matches its generator, whether or not a new one is needed: a
 * deploy that lags a merged workflow change opens one for the old version.
 */
export async function closeStaleSetupPulls(client: VcsClient): Promise<void> {
  await client.closeSupersededPulls(
    RUNNER_SETUP_PREFIX,
    hostRunner(client).setupBranch,
    "The Formic agent workflow changed since this was opened, so this version is out of date. Closing it.",
  );
}

export type RunnerState =
  | { ready: true }
  /** `update` when an older version of the workflow is already there. */
  | { ready: false; setupUrl: string; update: boolean }
  /** The base branch has a newer workflow than this server: see serverBehind. */
  | { ready: false; behind: true };

/** What a card or the setup dialog says when serverBehind holds. */
export const SERVER_BEHIND_REASON =
  "This repository has a newer Formic agent workflow than the Formic server running it. Deploy Formic from main (Actions → Deploy → Run workflow), then try again.";

/**
 * Whether the base branch changed the workflow after the commit this server
 * was deployed from. Then the server is behind its own repository, and the
 * setup pull request it would open puts the older workflow back. Only the
 * repository Formic deploys from has that commit: for any other the
 * comparison fails, and the answer is no.
 */
export async function serverBehind(client: VcsClient, baseBranch: string): Promise<boolean> {
  const deployed = process.env.FORMIC_COMMIT ?? process.env.VERCEL_GIT_COMMIT_SHA;
  if (!deployed) return false;
  const { path } = hostRunner(client);
  try {
    const { files } = await client.compare(deployed, baseBranch);
    return files.includes(path);
  } catch {
    return false;
  }
}

/**
 * Whether the repository has the current runner workflow on its base
 * branch. If not, opens (or refreshes) a pull request that adds it: a
 * workflow is code that runs with the repository's secrets, so a person
 * merges it, once.
 */
export async function ensureRunner(client: VcsClient, baseBranch: string): Promise<RunnerState> {
  if (client.name === "gitlab") return ensureGitlabRunner(client, baseBranch);
  const version = runnerVersion();
  const branch = runnerSetupBranch();

  await closeStaleSetupPulls(client);
  const current = await client.readFile(RUNNER_WORKFLOW_PATH, baseBranch);
  if (current?.includes(version)) return { ready: true };
  const update = current !== null;
  if (update && (await serverBehind(client, baseBranch))) return { ready: false, behind: true };

  await client.ensureBranch(branch, baseBranch);
  const onBranch = await client.readFile(RUNNER_WORKFLOW_PATH, branch);
  if (!onBranch?.includes(version)) {
    await client.commitFile(branch, RUNNER_WORKFLOW_PATH, runnerWorkflow(), "Add the Formic agent workflow");
  }
  const checks = await proposedChecks(client, baseBranch);
  if (checks && (await client.readFile(CHECKS_WORKFLOW_PATH, branch)) === null) {
    await client.commitFile(branch, CHECKS_WORKFLOW_PATH, checks.workflow, `Add CI for ${checks.names}`);
  }

  const pull =
    (await client.findPullRequest(branch)) ??
    (await client.openPullRequest({
      headBranch: branch,
      baseBranch,
      title: "Let Formic run agents in GitHub Actions",
      body: [
        "Formic runs CLI agents (Claude Code, Codex, Gemini CLI) in this repository's GitHub Actions, on your own plan.",
        "",
        "This adds the workflow that does it. For an agent on an API key it uses Formic's runner Action, pinned to one release by its commit SHA, so nothing is downloaded from Formic when a job runs. The workflow only runs when Formic starts it, pushes the agent's work to a `formic-staging/` branch, and never to a real branch: Formic checks the change against the ticket's file scope first, then opens a pull request as usual.",
        "",
        "Planning agents (PRDs, tickets, showcases) run here too. They read the repository and hand back an answer; nothing they touch is kept.",
        "",
        ...(checks
          ? [
              `This repository has no CI, so it also adds \`${CHECKS_WORKFLOW_PATH}\`: ${checks.names}'s checks on every pull request, the same setup Formic's agents get. Without CI, Formic's Reviewer Agent cannot tell a change that works from one that does not. It is yours once merged; Formic never replaces it.`,
              "",
            ]
          : []),
        "Merge this once, then retry the card.",
      ].join("\n"),
    }));
  return { ready: false, setupUrl: pull.url, update };
}

/**
 * The CI workflow the setup pull request carries, for a repository with no CI
 * whose toolchains Formic has checks for (src/lib/toolchains). Anything Formic
 * cannot read proposes nothing: a second CI on top of one it could not see
 * would run every check twice.
 */
async function proposedChecks(
  client: VcsClient,
  baseBranch: string,
): Promise<{ workflow: string; names: string } | null> {
  if (await client.hasCi(baseBranch).catch(() => true)) return null;
  const files = await client.listFiles(baseBranch).catch(() => null);
  if (!files) return null;
  const toolchains = detectToolchains(files);
  const workflow = checksWorkflow(toolchains, baseBranch);
  if (!workflow) return null;
  const names = toolchains.filter((t) => t.ci).map((t) => t.name).join(" and ");
  return { workflow, names };
}

/** The project path a GitLab client works on, for its webhook token. */
function repoPathOf(client: VcsClient): string {
  return client.repoPath ?? "";
}

/**
 * The GitLab side of ensureRunner: Formic's CI file, included from the
 * project's .gitlab-ci.yml, in one merge request a person merges once. The
 * project settings the job needs (pushing with its own token, pipelines run
 * with variables) are switched on first, as the person the board acts for.
 */
async function ensureGitlabRunner(client: VcsClient, baseBranch: string): Promise<RunnerState> {
  const { version, setupBranch: branch } = hostRunner(client);
  await closeStaleSetupPulls(client);
  const [current, ci] = await Promise.all([
    client.readFile(GITLAB_RUNNER_PATH, baseBranch),
    client.readFile(GITLAB_CI_PATH, baseBranch),
  ]);
  if (current?.includes(version) && ci?.includes(GITLAB_RUNNER_PATH)) return { ready: true };
  const update = current !== null;

  await client.prepareRunner?.();
  // Results come back at once through a webhook, where this Formic has a public address.
  const hook = gitlabHookUrl();
  if (hook) await client.ensureWebhook?.(hook, gitlabHookToken(repoPathOf(client)));
  await client.ensureBranch(branch, baseBranch);
  if (!(await client.readFile(GITLAB_RUNNER_PATH, branch))?.includes(version)) {
    await client.commitFile(branch, GITLAB_RUNNER_PATH, gitlabRunnerConfig(), "Add the Formic agent job");
  }
  // The branch was cut from the base, so its CI file is the base's until the include is added.
  const included = withRunnerInclude((await client.readFile(GITLAB_CI_PATH, branch)) ?? ci);
  if (included !== null) {
    await client.commitFile(branch, GITLAB_CI_PATH, included, "Include the Formic agent job");
  }
  const pull =
    (await client.findPullRequest(branch)) ??
    (await client.openPullRequest({
      headBranch: branch,
      baseBranch,
      title: "Let Formic run agents in GitLab CI",
      body: gitlabSetupBody(),
    }));
  return { ready: false, setupUrl: pull.url, update };
}

/**
 * Whether this repository can run Formic's own loop: it has the current
 * workflow installed. A repository on an older one keeps running its API-key
 * coders in-process, exactly as it did before, until a CLI run — or the
 * person — brings the workflow up to date. That is deliberate: no card may
 * start behaving differently, or start asking for a setup pull request,
 * because a feature exists.
 */
export async function loopRunnerReady(client: VcsClient, baseBranch: string): Promise<boolean> {
  const { path, version } = hostRunner(client);
  const current = await client.readFile(path, baseBranch).catch(() => null);
  return current !== null && current.includes(version);
}

/** What a 403 or 404 from the runner's endpoints usually means. */
export function explain(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  // GitLab says what it wants in its own words; the advice below is GitHub's.
  if (message.startsWith("GitLab")) return message;
  if (e instanceof VcsError && (e.status === 403 || e.status === 404)) {
    return `${message}. Formic's GitHub App needs Actions, Secrets and Workflows (read and write) on this repository, and the workflow must be on its default branch.`;
  }
  return message;
}

/**
 * Why a run did not succeed, in words a card can show. GitHub only says
 * "failure"; the agent's reason is in the log, so this reads it. A usage
 * limit with a reset time also marks the agent out until then, which greys
 * its column out on the board.
 *
 * `presetId` is the agent the failed run was actually dispatched with,
 * recorded at dispatch time. It is never re-derived from the column's
 * current agent: by the time a run's failure is processed, a person may
 * already have switched that column to a different agent, and blaming the
 * new one for the old run's limit would mark it out of usage it never used.
 */
export async function whyItFailed(
  projectId: string,
  client: VcsClient,
  result: RunnerResult,
  presetId: string | null,
  /** Told when the run stopped on a usage limit, with when it resets if known. */
  onLimit?: (until: Date | null) => void,
): Promise<string> {
  const log = result.url ? `Log: ${result.url}` : "";
  if (result.conclusion === "cancelled") {
    // GitHub concludes a job that hit its timeout-minutes as cancelled too.
    const limit = result.url ? await client.runTimeout(result.url).catch(() => null) : null;
    return failure(limit ? `The run timed out after ${duration(limit)}` : "The run was cancelled", log);
  }
  if (result.conclusion === "timed_out") return failure("The run timed out", log);
  const plain = failure(`The run ended as ${result.conclusion}`, log);
  const text = result.url ? await client.runLog(result.url).catch(() => null) : null;
  if (!text) return plain;

  const repo = repository();
  const found = presetId ? await repo.presetForRun(presetId) : null;
  const info = found ? providerInfo(found.preset.provider) : undefined;
  const label = (info?.label ?? "The agent").split(" (")[0]!;

  const diagnosis = diagnose(text, label, { reportsLimits: info?.cli === "claude" });
  if (!diagnosis) {
    const last = lastWords(text);
    if (last === NO_CHANGES_ECHO) {
      const said = finalMessage(text);
      if (!said) return failure(NO_CHANGES, `${label} finished without changing any files`, log);
      return failure(NO_CHANGES, subtitleOf(said), said, log);
    }
    return last
      ? failure(
          `${label} stopped before finishing`,
          `${label} ran into an error and stopped before the work was done. The last thing it said: "${last}"`,
          log,
        )
      : plain;
  }
  if (diagnosis.kind === "limit") onLimit?.(diagnosis.until);
  if (diagnosis.kind === "limit" && diagnosis.until && found) {
    const marked = await markKeyLimited(found.preset.id, { until: diagnosis.until, note: diagnosis.message });
    for (const presetId of marked) {
      await publish(projectId, {
        type: "agent.limited",
        presetId,
        until: diagnosis.until.toISOString(),
        note: diagnosis.message,
      });
    }
  }
  const type = {
    limit: "Usage limit reached",
    credit: "Out of credit",
    auth: "Sign-in rejected",
    silent: `${label} never reached its model`,
  }[diagnosis.kind];
  return failure(type, diagnosis.message, log);
}

/**
 * A failure reason: the error type on the first line, then the detail (the
 * agent's own words, then the log link). classifyNotice splits it there.
 */
/** GitHub's "15m0s" or "1h30m0s" as "15 minutes" or "90 minutes". */
function duration(limit: string): string {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(limit);
  if (!m || m[3] && m[3] !== "0") return limit;
  const minutes = Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0);
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

/** What the hand-off step prints when the agent ended without changing a file. */
const NO_CHANGES_ECHO = "The agent finished without changing anything.";

/** The first sentence of the agent's message, on one line and cut to about 120 characters. */
function subtitleOf(message: string): string {
  const one = message.replace(/\s+/g, " ").trim();
  const sentence = /^.*?[.!?](?=\s|$)/.exec(one)?.[0] ?? one;
  return sentence.length > 120 ? `${sentence.slice(0, 119).trimEnd()}…` : sentence;
}

function failure(type: string, ...detail: string[]): string {
  return [type, ...detail.filter(Boolean)].join("\n");
}

export { secretNameFor };

/**
 * The agent a job runs. A CLI tool loops itself on the person's plan; Formic's
 * own loop runs there on an API key, which is what `mode: loop` is for. Both
 * are dispatched, reported on and collected the same way.
 */
export type JobAgent = {
  presetId: string | null;
  info: ProviderInfo;
  model: string | null;
  /** A CLI agent's chosen Actions secret, or null for its default name. */
  secretName?: string | null;
};

/**
 * The minutes a job is given: the run's budget plus what a job needs for
 * cloning and reporting, and never past the workflow's own ceiling.
 */
export function jobTimeoutMinutes(budgetMinutes: number | null, ceiling: number): number {
  return budgetMinutes == null ? ceiling : Math.min(budgetMinutes + JOB_HEADROOM_MINUTES, ceiling);
}

/**
 * What a loop run hands the entry, from the ticket and the agent it runs.
 *
 * The key is deliberately not here. The job reads it from the repository's
 * Actions secrets — `secrets[inputs.secret]`, the same place a CLI agent's
 * sign-in lives — and puts it in itself, so it never travels in a dispatch
 * input, which the run's own event keeps for anyone who can read the
 * repository.
 */
export function loopPayload(input: {
  runId: string;
  projectId: string;
  ticket: TicketDetail;
  repoFullName: string;
  baseBranch: string;
  provider: string;
  model: string;
  /** What the person told this ticket, oldest first: it goes into the prompt. */
  notes: string[];
  /** What agents on the repository's other tickets shared, one line each. */
  sharedNotes?: string[];
  /** Lint rules failing on several pull requests, one line each. */
  recurringLint?: string[];
  /** What the ticket already proposed as follow-ups, one line each. */
  followUps?: string[];
  /** What this run was asked to do from the ticket's chat, if anything. */
  instruction?: string;
  /** The request the ticket's Epic came from, in the person's own words. */
  origin?: Origin;
  /** What budgetFor gave this run on the loop path, fixed when the run starts. */
  budget: Budget;
}): Omit<LoopEntryPayload, "apiKey"> {
  const { ticket, budget } = input;
  return {
    runId: input.runId,
    ticketId: ticket.id,
    projectId: input.projectId,
    ticket: {
      key: ticket.key,
      title: ticket.title,
      description: ticket.description,
      acceptanceCriteria: ticket.acceptanceCriteria,
      fileScope: ticket.fileScope,
      workType: ticket.workType,
      storyPoints: ticket.storyPoints,
      ...(input.notes.length ? { notes: input.notes } : {}),
      ...(input.sharedNotes?.length ? { sharedNotes: input.sharedNotes } : {}),
      ...(input.recurringLint?.length ? { recurringLint: input.recurringLint } : {}),
      ...(input.followUps?.length ? { followUps: input.followUps } : {}),
      ...(input.instruction ? { instruction: input.instruction } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
    },
    repo: { fullName: input.repoFullName, baseBranch: input.baseBranch },
    provider: input.provider,
    model: input.model,
    // The person's budget is the plan, clamped to the job's room. The clamped
    // value stops the run; the requested one lets the note say which ceiling
    // it was. Money is derived from tokens and only ever checked, never shown.
    limits: {
      ...(budget.minutes.value != null ? { maxDurationMs: budget.minutes.value * 60_000 } : {}),
      ...(budget.minutes.requested != null ? { budgetMs: budget.minutes.requested * 60_000 } : {}),
      ...(budget.tokens.value != null ? { maxTokens: budget.tokens.value } : {}),
      ...(budget.maxCents != null ? { maxCents: budget.maxCents } : {}),
      ...(budget.effort ? { effort: budget.effort } : {}),
    },
  };
}

/**
 * What a CLI agent's run leaves for the ticket view: it works out of sight
 * in GitHub Actions, so its plan and its account of the work are read from
 * its summary once it is done.
 */
async function recordCliWork(
  projectId: string,
  ticketId: string,
  messages: string[],
  role: "coder" | "reviewer" = "coder",
): Promise<void> {
  const summary = messages.at(-1) ?? "";
  // The checklist is on the agent's own commit, which a later merge or
  // carried-workflow commit on top of it does not repeat.
  const checklist = [...messages].reverse().map(planFromSummary).find((c) => c.length > 0) ?? [];
  const stored = (await repository().ticketDetail(ticketId))?.plan ?? [];
  const own = stored.filter((s) => (s.role ?? "coder") === role);
  const incoming = role === "coder" ? handedInPlan(own, checklist) : checklist;
  if (incoming.length > 0) {
    const steps = mergePlan(stored, incoming, role);
    await repository().updateTicket(ticketId, { plan: steps });
    await publish(projectId, { type: "ticket.plan", ticketId, steps: steps.filter((s) => (s.role ?? "coder") === role) });
  }
  const text = summary.trim();
  if (text) {
    const shown =
      text.length > MAX_REPORT
        ? `${text.slice(0, MAX_REPORT)}…\n\n[Cut short here. The full report is on the pull request.]`
        : text;
    await publish(projectId, { type: "run.thought", runId: "", ticketId, kind: "text", text: shown });
  }
}

function cap(text: string): string {
  return text.length > MAX_PROMPT ? `${text.slice(0, MAX_PROMPT)}\n\n[cut short]` : text;
}

/** The trailer that ends a CLI reviewer's summary when it changed nothing. */
export const REVIEW_TRAILER = "Formic-Review:";

const CLI_REVIEW = `How to finish your review. Do exactly one of these:
- Fix: change the files, then write the summary file as usual.
- Approve: change no files. Write the summary file with your review, criterion by criterion, as its body and \`${REVIEW_TRAILER} approved\` as its last line.
- Send back: change no files. Write the summary file with what is wrong and what the Coder Agent should do about it as its body and \`${REVIEW_TRAILER} send-back\` as its last line.
To approve or send back, then run exactly this, the one commit you may make:
git -c user.name="Formic Agent" -c user.email=formic-agent@users.noreply.github.com commit --allow-empty -q -F "$FORMIC_SUMMARY"`;

const CLI_RESOLVE = [
  "The conflicted files are the ones `git diff --name-only --diff-filter=U` lists.",
  "To see what each side changed rather than only how it ended up, rewrite a file's markers with the common ancestor in them: `git checkout --conflict=diff3 -- <file>`. To see why, read the commits each side made to it since they diverged: `git log HEAD..MERGE_HEAD -- <file>` for the base, `git log MERGE_HEAD..HEAD -- <file>` for this branch.",
  "Write the code both changes would have written had they known about each other, and check the call sites, types and tests of whatever either side renamed or added still agree.",
  "When every conflict is resolved, write the summary file as usual: what each conflict was and how you kept both sides. Do not commit.",
].join(" ");

/** What a CLI reviewer decided when it changed nothing, if it said. */
export function reviewVerdictOf(messages: string[]): "approved" | "send-back" | null {
  for (const line of messages.flatMap((m) => m.split("\n")).reverse()) {
    const m = /^\s*Formic-Review:\s*(approved|send-back)\s*$/i.exec(line);
    if (m) return m[1]!.toLowerCase() as "approved" | "send-back";
  }
  return null;
}

/** A commit message's body, without its subject and without Formic's trailers. */
function bodyOf(message: string): string {
  return message
    .split("\n")
    .slice(1)
    .filter((l) => !l.trim().startsWith(REVIEW_TRAILER) && l.trim() !== ALREADY_DONE_TRAILER)
    .join("\n")
    .trim();
}

export function cliPrompt(
  agent: CliAgent,
  mode: CodeMode,
  ticket: TicketDetail,
  review?: Omit<ReviewTask, "task" | "workspace">,
  notes: string[] = [],
  /** What the person asked this run to do, from the ticket's chat. */
  instruction?: string,
  /** What agents on the repository's other tickets shared, one line each. */
  sharedNotes: string[] = [],
  /** The request the ticket's Epic came from, in the person's own words. */
  origin?: Origin,
  /** Lint rules failing on several pull requests here, one line each. */
  recurringLint: string[] = [],
): string {
  const brief = agent.brief ?? (mode === "implement" ? CODER_BRIEF : REVIEWER_BRIEF);
  const task = taskFor(ticket, notes, instruction, sharedNotes, origin, recurringLint);
  const work = review
    ? [reviewBrief({ ...review, task }), "", review.conflicts ? CLI_RESOLVE : CLI_REVIEW]
    : [
        taskBrief(task),
        "",
        instruction ? "Do what the person asked." : "Implement it.",
        "",
        ALREADY_DONE_RULE,
        "",
        CLI_ALREADY_DONE,
      ];
  return cap([brief.trim(), "", cliRules(mode), "", DESIGN_RULE, "", ENGINEERING_PRACTICES, "", ...work].join("\n"));
}

/** A checkpoint's commit message: the agent's progress notes, then the trailer. */
export function checkpointMessage(key: string, job: string, note: string): string {
  const body = note.trim();
  return `${key}: checkpoint\n\n${body ? `${body}\n\n` : ""}${CHECKPOINT_TRAILER} ${job}`;
}

/** The progress notes a checkpoint carries, from its commit message. */
export function checkpointNote(message: string): string {
  return message
    .split("\n")
    .slice(1)
    .filter((line) => !line.startsWith(CHECKPOINT_TRAILER))
    .join("\n")
    .trim()
    .slice(0, 6_000);
}

/** What a run carrying on from a checkpoint is told: where the last one got to. */
export function resumeBrief(checkpoint: Checkpoint, plan: PlanStep[]): string {
  const note = checkpointNote(checkpoint.message);
  const steps = plan.map((s) => `- [${s.status === "done" ? "x" : " "}] ${s.step}`);
  return [
    "Carrying on. An earlier run on this ticket stopped before it finished. Its work is already in your checkout, uncommitted: git status and git diff show it.",
    ...(steps.length > 0 ? ["", "Its plan, as it left it:", ...steps] : []),
    ...(note ? ["", "Its progress notes, which are also in your progress file to keep current:", note] : []),
    "",
    "Write your plan from its plan, then start at the first step not done. Trust the finished steps: check them only as far as the next step needs, and do not do them again. Where a note from the person asks for something different, the note wins: undo what does not fit it.",
  ].join("\n");
}

/**
 * The checkpoint a run carries on from, if it has one it can. A new ticket's
 * work starts on the branch it merges into, which moves as other work lands,
 * and its checkpoint stays good; a branch Formic only ever fast-forwards has
 * to be where the checkpoint left it, or the work would not land on it.
 */
async function carryOnFrom(
  client: VcsClient,
  ticket: TicketDetail,
  mode: CodeMode,
  from: string,
): Promise<Checkpoint | null> {
  const saved = await client.checkpoint(ticket.id);
  if (!saved) return null;
  if ((mode === "implement" && !ticket.prNumber) || (await client.branchHead(from)) === saved.parent) return saved;
  await client.deleteCheckpoint(ticket.id);
  return null;
}

/**
 * Sets the repository up, records the job and
 * dispatches it. Returns why it could not, if it could not.
 */
async function dispatch(input: {
  client: VcsClient;
  baseBranch: string;
  agent: JobAgent;
  job: string;
  mode: RunnerMode;
  cardKey: string;
  from: string;
  prompt: string;
  /** A branch to merge in before the agent starts, its conflicts left for it. */
  merge?: string;
  /** The run's time budget; the job's timeout follows it, within the workflow's ceiling. */
  budgetMinutes?: number | null;
  /** The board's PM session: where the job collects and saves it. Only for a runner that takes it. */
  session?: string;
  /** Recorded before the dispatch: only this job's result is taken. */
  record: (job: string) => Promise<void>;
}): Promise<{ ok: true } | { ok: false; reason: string; blocked: boolean }> {
  const { client, agent } = input;
  try {
    const runner = await ensureRunner(client, input.baseBranch);
    if (!runner.ready) {
      if ("behind" in runner) return { ok: false, reason: SERVER_BEHIND_REASON, blocked: true };
      return {
        ok: false,
        reason: `${agent.info.label} runs in this repository's GitHub Actions. Merge the setup pull request once (${runner.setupUrl}), then try again.`,
        blocked: true,
      };
    }

    // The job reads the credential from the repository's secrets by this name;
    // Formic never writes it there.
    const secret = secretNameFor(agent);

    // A workflow from before the timeout input keeps its own ceiling.
    // GitLab's job always takes the run's own timeout.
    const ceiling =
      client.name === "gitlab"
        ? { minutes: RUNNER_JOB_MINUTES, takesTimeout: true }
        : workflowCeiling(await client.readFile(RUNNER_WORKFLOW_PATH, input.baseBranch));

    await input.record(input.job);
    await client.dispatchWorkflow(RUNNER_WORKFLOW_FILE, input.baseBranch, {
      job: input.job,
      mode: input.mode,
      ticket: input.cardKey,
      // There is no CLI to install for a loop run: the job runs the pinned
      // runner Action.
      cli: input.mode === "loop" ? "loop" : agent.info.cli ?? "",
      model: agent.model ?? "",
      from: input.from,
      secret,
      prompt: cap(input.prompt),
      report: reportUrl(input.job, Date.now()) ?? "",
      ...(input.merge ? { merge: input.merge } : {}),
      ...(ceiling.takesTimeout
        ? { timeout: String(jobTimeoutMinutes(input.budgetMinutes ?? null, ceiling.minutes)) }
        : {}),
      ...(input.session ? { session: input.session } : {}),
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `Could not start ${agent.info.label}: ${explain(e)}`, blocked: false };
  }
}

function noUsage(agent: JobAgent) {
  return { model: agent.model ?? agent.info.label, tokensIn: 0, tokensOut: 0, costCents: 0 };
}

function working(agent: JobAgent, run: RunHandle, ticketId: string | null): void {
  run.ctx.emit({
    type: "run.log",
    runId: run.runId,
    ticketId,
    stream: "stdout",
    line: `${agent.info.label} is working in GitHub Actions. This card moves on when it finishes.`,
  });
}

/**
 * Starts a job on a ticket: a CLI agent on the person's own plan, or Formic's
 * own loop on an API key (`mode: loop`), which is what lets an API-model coder
 * work for as long as a CLI agent instead of inside a serverless window. The
 * Formic run records the dispatch and ends there; the ticket stays running
 * until the workflow reports back on the workflow_run webhook.
 */
export async function startJobRun(input: {
  projectId: string;
  ticket: TicketDetail;
  mode: CodeMode | LoopMode;
  agent: JobAgent;
  /** The branch the agent starts from. */
  from: string;
  /**
   * What the job is handed: a CLI agent's brief, or — for a loop run — the
   * JSON payload the loop entry reads (see src/lib/runner/loop-entry.ts).
   *
   * A function instead of a string when what the run is handed depends on
   * where it starts: a loop run's payload carries a resumed run's notes in
   * words, because its prompt is JSON and cannot have a paragraph appended.
   */
  prompt: string | ((resumed: Checkpoint | null) => string);
  /** A branch to merge in first, for the agent to resolve its conflicts. */
  merge?: string;
  /** What budgetFor gave this run; its minutes set the job's timeout. */
  budget?: Budget;
  run: RunHandle;
  stalledIn: "in_progress" | "in_review";
  stage?: number;
}): Promise<void> {
  const { projectId, ticket, agent, run } = input;
  const project = await projectFor(projectId);
  const creds = await credentialsForProject(project);
  const client = vcs(project.repoFullName, creds.repoToken);

  // Resolving merge conflicts starts over: the merge is the work. A loop run
  // is a fresh implementation, so it carries on the way one does.
  const mode = input.mode === "loop" ? "implement" : input.mode;
  const resumed = input.merge ? null : await carryOnFrom(client, ticket, mode, input.from).catch(() => null);

  // A CLI agent's links are signed now, at dispatch, so they are good while
  // the job runs: a link copied into the ticket's text when it was planned
  // has long expired by then. A loop run's prompt is JSON, not prose.
  const files = input.mode === "loop" ? null : attachmentsPrompt(await jobAttachments(ticket));
  const withFiles = (prompt: string) => (files ? `${prompt}\n\n${files}` : prompt);

  const job = jobId(ticket.id, randomUUID().slice(0, 8));
  // The run holds its branch for as long as its job may run, so the PM never
  // pushes under it; it waits a moment if the PM is moving it right now.
  if (ticket.branchName) {
    await lockForRun(projectId, ticket.branchName, job, (RUNNER_JOB_MINUTES + JOB_HEADROOM_MINUTES) * 60_000).catch(() => false);
  }
  const started = await dispatch({
    client,
    baseBranch: project.baseBranch,
    agent,
    job,
    mode: input.mode,
    cardKey: ticket.key,
    from: resumed?.sha ?? input.from,
    prompt: withFiles(
      typeof input.prompt === "string"
        ? resumed
          ? `${input.prompt}\n\n${resumeBrief(resumed, ticket.plan)}`
          : input.prompt
        : input.prompt(resumed),
    ),
    merge: input.merge,
    budgetMinutes: input.budget?.minutes.value ?? null,
    record: (job) => repository().updateTicket(ticket.id, { runnerJob: job, runnerAgent: agent.presetId }),
  });

  if (!started.ok) {
    await repository().updateTicket(ticket.id, { runnerJob: null, runnerAgent: null });
    if (ticket.branchName) await unlockBranch(projectId, ticket.branchName, runHolder(job)).catch(() => undefined);
    await stallTicket(projectId, ticket, started.reason, {
      blocked: started.blocked,
      stalledIn: input.stalledIn,
      stage: input.stage,
    });
    await run.finish({ ok: false, error: started.reason, blocked: started.blocked, usage: noUsage(agent) });
    return;
  }

  working(agent, run, ticket.id);
  if (resumed) {
    run.ctx.emit({
      type: "run.log",
      runId: run.runId,
      ticketId: ticket.id,
      stream: "stdout",
      line: "It carries on from where the last run stopped.",
    });
  }
  await run.finish({ ok: true, value: null, usage: noUsage(agent) });
}

/* ------------------------------------------------------------------------ */
/* Planning agents: an answer, not a change.                                 */
/* ------------------------------------------------------------------------ */

/** Where each planning stage stalls, and the attempts it gets; the Architect Agent's are the owner's attempts limit (see stageAttempts). */
const ANSWER_STAGE: Record<
  AnswerMode,
  { stalledIn: "backlog" | "todo" | null; stage: number; attempts: number; role: "product" | "architect" | "pm" }
> = {
  product: { stalledIn: "backlog", stage: 2, attempts: 2, role: "product" },
  architect: { stalledIn: "todo", stage: 3, attempts: ATTEMPT_DEFAULTS.decomposition, role: "architect" },
  showcase: { stalledIn: null, stage: 8, attempts: 1, role: "pm" },
};

const ANSWER_RULES = `How to answer:
- Read the repository as much as you need to ground your answer in what is really there.
- Do not change, create or delete any file in the repository. Nothing you change is kept.
- Do not commit, push, or create branches.
- Write your final answer, and nothing else, to the file named by the FORMIC_OUTPUT environment variable.`;

function jsonShape(schema: z.ZodType): string {
  return `Your answer is a single JSON object and nothing else, matching this JSON Schema:\n${JSON.stringify(z.toJSONSchema(schema))}`;
}

/** What the merged tickets of an Epic did, for its showcase. */
export function showcaseSummaries(
  tickets: TicketDetail[],
): Array<{ key: string; title: string; summary: string }> {
  return tickets.map((t) => ({
    key: t.key,
    title: t.title,
    summary: t.summary ?? t.description.split("\n")[0] ?? t.title,
  }));
}

/** The attempts a planning stage gets: the owner's limit for the Architect Agent, a fixed count for the others. */
async function stageAttempts(mode: AnswerMode, ownerId: string | null): Promise<number> {
  return mode === "architect" ? attemptsFor(ownerId, "decomposition") : ANSWER_STAGE[mode].attempts;
}

/** A CLI agent has the checkout, so a mockup request needs only the rule, not the design document. */
async function cliMockupRequest(projectId: string, epicId: string): Promise<MockupRequest | undefined> {
  const request = await mockupRequestFor(projectId, epicId);
  return request && { designDoc: null };
}

/** The prompt for a planning stage, built from the Epic as it is now. */
async function answerPrompt(
  projectId: string,
  epicId: string,
  mode: AnswerMode,
  agent: CliAgent,
  tree: () => Promise<string[]>,
): Promise<string | null> {
  const repo = repository();
  const epic = await repo.epicDetail(epicId);
  if (!epic) return null;

  if (mode === "product") {
    const attachments = attachmentsPrompt(await repo.attachmentsFor({ epicId }));
    return [
      withProductConventions(withMockupRule(agent.brief ?? PRODUCT_BRIEF, await cliMockupRequest(projectId, epicId))),
      "",
      ANSWER_RULES,
      jsonShape(productOutput),
      "",
      "Raw feature request:",
      "",
      withEpicNotes(epic.rawRequest, await epicNoteTexts(projectId, epicId)),
      ...(attachments ? ["", attachments] : []),
    ].join("\n");
  }

  const prd = prdSchema.safeParse(epic.prd);
  if (mode === "architect") {
    if (!prd.success) return null;
    const instructions = await epicNoteTexts(projectId, epicId);
    const existing = instructions.length ? await existingTicketsFor(epicId) : [];
    const attachments = attachmentsPrompt(await repo.attachmentsFor({ epicId }));
    return [
      withPlanningConventions(withMockupRule(agent.brief ?? ARCHITECT_BRIEF, await cliMockupRequest(projectId, epicId))),
      "",
      ANSWER_RULES,
      jsonShape(decompositionSchema),
      "",
      `Epic: ${epic.title}`,
      "",
      "The person's request, in their own words. The PRD is your brief, but every explicit choice here is a requirement:",
      ...epic.rawRequest.trim().split("\n").map((l) => `> ${l}`),
      "",
      "PRD:",
      JSON.stringify(prd.data, null, 2),
      "",
      "Existing top-level directories in the repository:",
      (await tree()).slice(0, 200).join("\n") || "(empty repository)",
      decompositionGuidance(existing, instructions),
      ...(attachments ? ["", attachments] : []),
    ].join("\n");
  }

  const tickets = await repo.ticketsForEpic(epicId);
  return [
    (agent.brief ?? SHOWCASE_BRIEF).trim(),
    "",
    ANSWER_RULES,
    "Your answer is Markdown.",
    "",
    `Epic: ${epic.title}`,
    prd.success ? `\nOriginal intent: ${prd.data.summary}` : "",
    "",
    "Merged tickets:",
    ...showcaseSummaries(tickets).map((t) => `- ${t.key} ${t.title}: ${t.summary}`),
  ].join("\n");
}

/**
 * Starts a CLI agent on a planning stage of an Epic: the PRD, the ticket
 * graph, or the showcase. Like a coding run, it returns once dispatched and
 * the answer arrives on the workflow_run webhook.
 */
export async function startCliAnswer(input: {
  projectId: string;
  epicId: string;
  mode: AnswerMode;
  agent: CliAgent;
  run: RunHandle;
  /** A second or later attempt: the previous answer and what was wrong. */
  retry?: { attempt: number; answer: string; correction: string };
}): Promise<void> {
  const { projectId, epicId, mode, agent, run } = input;
  const repo = repository();
  const stage = ANSWER_STAGE[mode];
  const project = await projectFor(projectId);
  const attempts = await stageAttempts(mode, project.ownerId);
  const creds = await credentialsForProject(project);
  const card = await repo.cardById(epicId);

  const fail = async (reason: string, blocked: boolean) => {
    await repo.setEpicRunnerJob(epicId, null);
    if (stage.stalledIn) {
      await stallEpic(projectId, epicId, reason, { blocked, stalledIn: stage.stalledIn, stage: stage.stage });
    }
    await run.finish({ ok: false, error: reason, blocked, usage: noUsage(agent) });
  };

  const base = await answerPrompt(projectId, epicId, mode, agent, async () =>
    creds.repoToken
      ? ((await directoryTree(project.repoFullName, project.baseBranch, creds.repoToken)) ?? [])
      : [],
  );
  if (!card || !base) {
    await fail("This Epic has nothing to work from yet.", true);
    return;
  }

  const prompt = input.retry
    ? [
        base,
        "",
        `This is attempt ${input.retry.attempt} of ${attempts}. Your previous answer was:`,
        "",
        input.retry.answer.slice(0, 20_000),
        "",
        input.retry.correction,
      ].join("\n")
    : base;

  const started = await dispatch({
    client: vcs(project.repoFullName, creds.repoToken),
    baseBranch: project.baseBranch,
    agent,
    job: jobId(epicId, randomUUID().slice(0, 8), input.retry?.attempt ?? 1),
    mode,
    cardKey: card.key,
    from: project.baseBranch,
    prompt,
    record: (job) => repo.setEpicRunnerJob(epicId, job, agent.presetId),
  });
  if (!started.ok) {
    await fail(started.reason, started.blocked);
    return;
  }

  working(agent, run, null);
  await run.finish({ ok: true, value: null, usage: noUsage(agent) });
}

/**
 * Starts a CLI agent drafting a To Do request's single ticket: the Architect
 * Agent's work, with no PRD, straight from the raw text. The job hangs off
 * the placeholder ticket, whose standalone Epic is never a card of its own.
 */
export async function startCliDraftTicket(input: {
  projectId: string;
  ticketId: string;
  agent: CliAgent;
  run: RunHandle;
  /** A second attempt: the previous answer and what was wrong. */
  retry?: { attempt: number; answer: string; correction: string };
}): Promise<void> {
  const { projectId, ticketId, agent, run } = input;
  const repo = repository();
  const project = await projectFor(projectId);
  const draftAttempts = await attemptsFor(project.ownerId, "draft");
  const creds = await credentialsForProject(project);
  const ticket = await repo.ticketDetail(ticketId);
  const epic = ticket ? await repo.epicDetail(ticket.epicId) : null;

  const fail = async (reason: string, blocked: boolean) => {
    await repo.updateTicket(ticketId, { runnerJob: null, runnerAgent: null });
    await stallDraftingTicket(projectId, ticketId, reason, blocked);
    await run.finish({ ok: false, error: reason, blocked, usage: noUsage(agent) });
  };

  if (!ticket || !epic?.rawRequest.trim()) {
    await fail("This ticket has nothing to work from yet.", true);
    return;
  }

  const tree = creds.repoToken
    ? ((await directoryTree(project.repoFullName, project.baseBranch, creds.repoToken)) ?? [])
    : [];
  const attachments = attachmentsPrompt(await repo.attachmentsFor({ ticketId }));
  const base = [
    withPlanningConventions(agent.brief ?? ARCHITECT_BRIEF),
    "",
    ANSWER_RULES,
    "Draft exactly one ticket for the request below: it needs no breakdown.",
    jsonShape(ticketSpecSchema),
    "",
    "Raw feature request:",
    "",
    epic.rawRequest,
    "",
    "Existing top-level directories in the repository:",
    tree.slice(0, 200).join("\n") || "(empty repository)",
    ...(attachments ? ["", attachments] : []),
  ].join("\n");

  const prompt = input.retry
    ? [
        base,
        "",
        `This is attempt ${input.retry.attempt} of ${draftAttempts}. Your previous answer was:`,
        "",
        input.retry.answer.slice(0, 20_000),
        "",
        input.retry.correction,
      ].join("\n")
    : base;

  const started = await dispatch({
    client: vcs(project.repoFullName, creds.repoToken),
    baseBranch: project.baseBranch,
    agent,
    job: jobId(ticketId, randomUUID().slice(0, 8), input.retry?.attempt ?? 1),
    mode: "architect",
    cardKey: ticket.key,
    from: project.baseBranch,
    prompt,
    record: (job) => repo.updateTicket(ticketId, { runnerJob: job, runnerAgent: agent.presetId }),
  });
  if (!started.ok) {
    await fail(started.reason, started.blocked);
    return;
  }

  working(agent, run, ticketId);
  await run.finish({ ok: true, value: null, usage: noUsage(agent) });
}

type Checked<T> = { ok: true; value: T } | { ok: false; correction: string };

function readJson(text: string): unknown {
  try {
    return extractJson(text);
  } catch {
    return null;
  }
}

function checkProduct(text: string): Checked<z.infer<typeof productOutput>> {
  const raw = readJson(text);
  if (raw === null) {
    return { ok: false, correction: "That was not a JSON object. Answer with only the JSON object." };
  }
  const parsed = productOutput.safeParse(raw);
  if (parsed.success) return { ok: true, value: parsed.data };
  const issue = parsed.error.issues[0];
  return {
    ok: false,
    correction: `That PRD does not match the schema: ${issue?.path.join(".")}: ${issue?.message}. Answer with the corrected JSON object.`,
  };
}

function checkDraft(text: string): Checked<DraftTicket> {
  const raw = readJson(text);
  if (raw === null) {
    return { ok: false, correction: "That was not a JSON object. Answer with only the JSON object." };
  }
  const parsed = ticketSpecSchema.safeParse(raw);
  if (parsed.success) return { ok: true, value: toDraftTicket(parsed.data) };
  const issue = parsed.error.issues[0];
  return {
    ok: false,
    correction: `That ticket does not match the schema: ${issue?.path.join(".")}: ${issue?.message}. Answer with the corrected JSON object.`,
  };
}

function checkTickets(text: string): Checked<{ tickets: DraftTicket[]; questions: AgentQuestion[]; mockup?: Mockup }> {
  const raw = readJson(text);
  if (raw === null) {
    return { ok: false, correction: "That was not a JSON object. Answer with only the JSON object." };
  }
  const checked = checkDecomposition(raw);
  return checked.ok ? { ok: true, value: checked } : checked;
}

/**
 * A planning agent's workflow finished. Reads its answer off the staging
 * branch and checks it exactly as an API agent's answer is checked: a
 * wrong answer goes back to the agent as a correction, a right one onto
 * the board.
 */
async function completeCliAnswer(
  projectId: string,
  result: RunnerResult & { mode: AnswerMode },
): Promise<void> {
  const repo = repository();
  const epicId = cardOfJob(result.job);
  if (!epicId) return;
  if ((await repo.projectOfCard(epicId)) !== projectId) return;
  // A To Do request's single ticket: the job hangs off the ticket itself.
  if (result.mode === "architect" && (await repo.cardById(epicId))?.kind === "ticket") {
    await completeCliDraft(projectId, result);
    return;
  }
  const epic = await repo.epicDetail(epicId);
  if (!epic) return;

  const project = await projectFor(projectId);
  const creds = await credentialsForProject(project);
  const client = vcs(project.repoFullName, creds.repoToken);
  const staging = `${STAGING_PREFIX}${result.job}`;
  const cleanUp = () => client.deleteStagingBranch(staging).catch(() => undefined);

  if (epic.runnerJob !== result.job) {
    await cleanUp();
    return;
  }
  await repo.setEpicRunnerJob(epicId, null);

  const stage = ANSWER_STAGE[result.mode];
  const log = result.url ? ` Its log: ${result.url}` : "";
  const stall = async (reason: string, blocked: boolean) => {
    if (stage.stalledIn) {
      await stallEpic(projectId, epicId, reason, { blocked, stalledIn: stage.stalledIn, stage: stage.stage });
    }
  };

  if (result.conclusion !== "success") {
    await cleanUp();
    await stall(await whyItFailed(projectId, client, result, epic.runnerAgent), false);
    return;
  }

  let answer: string | null;
  try {
    answer = await client.readFile(ANSWER_PATH, staging);
  } catch (e) {
    answer = null;
    console.error("[formic] could not read the agent's answer:", e);
  }
  await cleanUp();
  if (!answer?.trim()) {
    await stall(`The agent finished without an answer.${log}`, false);
    return;
  }

  let checked: Checked<unknown>;
  if (result.mode === "product") {
    const product = checkProduct(answer);
    if (product.ok) {
      const value = product.value;
      return "kind" in value
        ? applyReroute(projectId, {
            from: "backlog",
            epicId,
            reason: value.reason,
            ticket: toDraftTicket(value.ticket),
          })
        : applyPrd(projectId, epicId, value.prd, false, value.questions.slice(0, MAX_QUESTIONS), value.title, value.mockup);
    }
    checked = product;
  } else if (result.mode === "architect") {
    const tickets = checkTickets(answer);
    if (tickets.ok && tickets.value.mockup) {
      return showMockup(projectId, epicId, tickets.value.mockup, "The Architect Agent", tickets.value.questions, { stalledIn: "todo", stage: 3 });
    }
    if (tickets.ok && tickets.value.questions.length > 0) {
      return stallEpic(projectId, epicId, questionReason("The Architect Agent", tickets.value.questions), {
        blocked: true,
        stalledIn: "todo",
        stage: 3,
      });
    }
    if (tickets.ok) return applyTickets(projectId, epicId, tickets.value.tickets);
    checked = tickets;
  } else {
    return applyShowcase(projectId, epicId, answer.trim());
  }

  const attempt = attemptOfJob(result.job);
  const attempts = await stageAttempts(result.mode, project.ownerId);
  if (attempt >= attempts) {
    await stall(
      result.mode === "architect"
        ? `The Architect Agent could not produce a valid dependency graph in ${attempts} attempts. This Epic needs a human to split it.`
        : `The agent's answer could not be used: ${checked.correction}`,
      result.mode === "architect",
    );
    return;
  }

  // Ask again, with what was wrong. Its own run, so the board shows it.
  const agent = await cliAgentFor(projectId, result.mode === "product" ? "backlog" : "todo");
  if (!agent) {
    await stall(`The agent's answer could not be used: ${checked.correction}`, false);
    return;
  }
  await startCliAnswer({
    projectId,
    epicId,
    mode: result.mode,
    agent,
    run: startRun(projectId, stage.role, {
      epicId,
      model: agent.model ?? agent.info.label,
      provider: agent.info.id,
    }),
    retry: { attempt: attempt + 1, answer, correction: checked.correction },
  });
}

/**
 * A CLI agent finished drafting a To Do request's single ticket. A right
 * answer replaces the placeholder; a wrong one goes back once as a
 * correction, then the ticket stalls in To Do.
 */
async function completeCliDraft(projectId: string, result: RunnerResult): Promise<void> {
  const repo = repository();
  const ticketId = cardOfJob(result.job);
  const ticket = ticketId ? await repo.ticketDetail(ticketId) : null;
  if (!ticketId || !ticket) return;

  const project = await projectFor(projectId);
  const creds = await credentialsForProject(project);
  const client = vcs(project.repoFullName, creds.repoToken);
  const staging = `${STAGING_PREFIX}${result.job}`;
  const cleanUp = () => client.deleteStagingBranch(staging).catch(() => undefined);

  if (ticket.runnerJob !== result.job) {
    await cleanUp();
    return;
  }
  await repo.updateTicket(ticketId, { runnerJob: null, runnerAgent: null });

  const log = result.url ? ` Its log: ${result.url}` : "";
  if (result.conclusion !== "success") {
    await cleanUp();
    const reason = await whyItFailed(projectId, client, result, ticket.runnerAgent);
    await stallDraftingTicket(projectId, ticketId, reason, false);
    return;
  }

  const answer = await client.readFile(ANSWER_PATH, staging).catch((e: unknown) => {
    console.error("[formic] could not read the agent's answer:", e);
    return null;
  });
  await cleanUp();
  if (!answer?.trim()) {
    await stallDraftingTicket(projectId, ticketId, `The agent finished without an answer.${log}`, false);
    return;
  }

  const checked = checkDraft(answer);
  if (checked.ok) {
    await applyDraftedTicket(projectId, ticket.epicId, ticketId, checked.value);
    return;
  }

  const attempt = attemptOfJob(result.job);
  const draftAttempts = await attemptsFor(project.ownerId, "draft");
  const agent = attempt < draftAttempts ? await cliAgentFor(projectId, "todo") : null;
  if (!agent) {
    await stallDraftingTicket(projectId, ticketId, `The agent's answer could not be used: ${checked.correction}`, false);
    return;
  }
  await startCliDraftTicket({
    projectId,
    ticketId,
    agent,
    run: startRun(projectId, "architect", {
      epicId: ticket.epicId,
      ticketId,
      model: agent.model ?? agent.info.label,
      provider: agent.info.id,
    }),
    retry: { attempt: attempt + 1, answer, correction: checked.correction },
  });
}

export interface RunnerResult {
  job: string;
  mode: RunnerMode;
  /** The workflow run's conclusion: success, failure, cancelled, timed_out… */
  conclusion: string;
  /** The run on GitHub, for a human to read the log. */
  url: string | null;
}

/**
 * The workflow finished. Takes the agent's work from its staging branch,
 * checks it, and moves it onto the ticket's branch: a new pull request for
 * an implementation, one more commit on the existing one for a fix.
 */
/**
 * Starts a CLI agent answering the board's assistant. Its answer comes back
 * like a planning agent's, and the conversation shows it when it does.
 */
export async function startCliAsk(input: {
  projectId: string;
  messageId: string;
  agent: CliAgent;
  prompt: string;
  /** A second attempt, after its proposals were sent back. */
  attempt?: number;
}): Promise<void> {
  const repo = repository();
  const project = await projectFor(input.projectId);
  const creds = await credentialsForProject(project);
  const started = await dispatch({
    client: vcs(project.repoFullName, creds.repoToken),
    baseBranch: project.baseBranch,
    agent: input.agent,
    job: jobId(input.messageId, randomUUID().slice(0, 8), input.attempt ?? 1),
    mode: "ask",
    cardKey: "assistant",
    from: project.baseBranch,
    prompt: input.prompt,
    record: (job) =>
      repo.updateAssistantMessage(input.messageId, { runnerJob: job, runnerAgent: input.agent.presetId }),
  });
  if (!started.ok) {
    const { finishCliAnswer } = await import("@/lib/assistant/turn");
    await finishCliAnswer(input.messageId, null, started.reason);
  }
}

/**
 * Whether the repository's installed runner can run the board's PM as a
 * resumable session: a workflow or GitLab job from before the `session`
 * input cannot, and its PM answers the old way until the setup refreshes it.
 */
export async function runnerTakesSession(client: VcsClient, baseBranch: string): Promise<boolean> {
  if (client.name === "gitlab") {
    return ((await client.readFile(GITLAB_RUNNER_PATH, baseBranch).catch(() => null)) ?? "").includes("FORMIC_SESSION");
  }
  return workflowTakesSession(await client.readFile(RUNNER_WORKFLOW_PATH, baseBranch).catch(() => null));
}

/**
 * Starts one turn of the board's PM session in the repository's CI: an
 * "ask" run for the assistant, with the address its job collects the
 * session from and hands it back to (src/lib/assistant/session).
 */
export async function dispatchPmTurn(input: {
  projectId: string;
  messageId: string;
  agent: CliAgent;
  job: string;
  prompt: string;
  session: string;
  /** The turn's time limit; the job's timeout follows it. */
  minutes: number;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const project = await projectFor(input.projectId);
  const creds = await credentialsForProject(project);
  const started = await dispatch({
    client: vcs(project.repoFullName, creds.repoToken),
    baseBranch: project.baseBranch,
    agent: input.agent,
    job: input.job,
    mode: "ask",
    cardKey: "assistant",
    from: project.baseBranch,
    prompt: input.prompt,
    session: input.session,
    budgetMinutes: input.minutes,
    record: (job) =>
      repository().updateAssistantMessage(input.messageId, { runnerJob: job, runnerAgent: input.agent.presetId }),
  });
  return started.ok ? { ok: true } : { ok: false, reason: started.reason };
}

/**
 * Starts a CLI agent auditing as a sentinel, in the "ask" mode the board's
 * assistant uses: a report, not a change. The audit finishes when the job's
 * answer comes back, in completeCliSentinel.
 */
export async function startCliSentinel(input: {
  projectId: string;
  auditId: string;
  sentinelId: string;
  goal: Goal;
  agent: CliAgent;
  /** A second attempt, after its report was sent back. */
  attempt?: number;
  retry?: { answer: string; problem: string };
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const repo = repository();
  const { sentinel } = await import("@/lib/sentinels/roster");
  const { cliAuditPrompt } = await import("@/lib/sentinels/cli");
  const s = sentinel(input.sentinelId);
  if (!s) return { ok: false, reason: "No such sentinel." };
  const project = await projectFor(input.projectId);
  const creds = await credentialsForProject(project);
  const client = vcs(project.repoFullName, creds.repoToken);
  // The security audit is handed what the job's token cannot read: alerts, branch protection, licences.
  let facts: string[] = [];
  if (input.goal.kind === "security" && s.evidence?.length) {
    await repo.logAudit(input.auditId, "Gathering the facts");
    const { gatherEvidence } = await import("@/lib/sentinels/gather");
    const files = await client.listFiles(project.baseBranch).catch(() => []);
    facts = (await gatherEvidence({ client, branch: project.baseBranch, files, kinds: s.evidence })).sections;
  }
  const started = await dispatch({
    client,
    baseBranch: project.baseBranch,
    agent: input.agent,
    job: jobId(input.auditId, randomUUID().slice(0, 8), input.attempt ?? 1),
    mode: "ask",
    cardKey: "sentinel",
    from: project.baseBranch,
    prompt: cliAuditPrompt(s, project.repoFullName, input.goal, input.retry, facts),
    record: (job) => repo.setAuditJob(input.auditId, job, input.agent.presetId),
  });
  return started.ok ? { ok: true } : { ok: false, reason: started.reason };
}

/** A sentinel's report from a CLI agent arrived, or its run failed. */
async function completeCliSentinel(
  projectId: string,
  result: RunnerResult,
  audit: AuditRecord,
  client: VcsClient,
  cleanUp: () => Promise<unknown>,
): Promise<void> {
  const repo = repository();
  // A result nobody is waiting for any more: the audit finished, or was run again.
  if (audit.status !== "running" || audit.runnerJob !== result.job) {
    await cleanUp();
    return;
  }
  const fail = async (error: string) => {
    await repo.finishAudit(audit.id, { status: "failed", error, model: null });
    if (audit.kind === "revise") await failRevision(audit.id, error);
  };
  if (result.conclusion !== "success") {
    await cleanUp();
    await fail(await whyItFailed(projectId, client, result, audit.runnerAgent));
    return;
  }
  const answer = await client.readFile(ANSWER_PATH, `${STAGING_PREFIX}${result.job}`).catch(() => null);
  await cleanUp();

  const { goalOf } = await import("@/lib/sentinels/rubric");
  const { landRevision, failRevision, fixOf } = await import("@/lib/sentinels/revise");
  let goal = goalOf(audit);
  if (audit.kind === "revise") {
    const fix = await fixOf(audit);
    goal = fix && audit.rubric ? { kind: "revise", rubric: audit.rubric, checkId: fix.checkId, note: fix.suggestion } : null;
  }
  if (!goal) return void (await fail("This audit started without a rubric. Calibrate, then audit again."));
  const { parseCliReport } = await import("@/lib/sentinels/cli");
  const report = parseCliReport(answer, goal);
  if (report.ok) {
    const { ok: _, check, ...done } = report;
    if (goal.kind === "revise") {
      const landed = check ? await landRevision(audit.id, check) : { ok: false as const, reason: "The run gave no check." };
      if (!landed.ok) return await repo.finishAudit(audit.id, { status: "failed", error: landed.reason, model: null });
    }
    await repo.finishAudit(audit.id, { status: "done", ...done, model: null });
    return;
  }

  // Asked once more, with what was wrong, before the audit is called failed.
  const attempt = attemptOfJob(result.job);
  if (attempt < 2) {
    const { assistantAgentFor } = await import("@/lib/agents/presets");
    const agent = await assistantAgentFor(projectId);
    if (agent.kind === "cli") {
      await repo.logAudit(audit.id, "Asking for the report again");
      const again = await startCliSentinel({
        projectId,
        auditId: audit.id,
        sentinelId: audit.sentinel,
        goal,
        agent: agent.agent,
        attempt: attempt + 1,
        retry: { answer: answer ?? "", problem: report.problem },
      }).catch(() => ({ ok: false as const }));
      if (again.ok) return;
    }
  }
  await fail(`${report.problem}${result.url ? ` Its log: ${result.url}` : ""}`);
}

/**
 * Starts a CLI agent answering a card's chat, in the "ask" mode the board's
 * assistant uses: an answer, not a change. Returns why it could not start,
 * or null once it is on its way.
 */
export async function startCliCardChat(input: {
  projectId: string;
  messageId: string;
  cardKey: string;
  agent: CliAgent;
  prompt: string;
}): Promise<string | null> {
  const repo = repository();
  const project = await projectFor(input.projectId);
  const creds = await credentialsForProject(project);
  const started = await dispatch({
    client: vcs(project.repoFullName, creds.repoToken),
    baseBranch: project.baseBranch,
    agent: input.agent,
    job: jobId(input.messageId, randomUUID().slice(0, 8)),
    mode: "ask",
    cardKey: input.cardKey,
    from: project.baseBranch,
    prompt: input.prompt,
    record: (job) =>
      repo.updateCardChatMessage(input.messageId, { runnerJob: job, agentPresetId: input.agent.presetId }),
  });
  return started.ok ? null : started.reason;
}

/** When each board's runs were last looked up on GitHub, to go easy on the API. */
const lastLooked = new Map<string, number>();
const LOOK_EVERY_MS = 15_000;

/**
 * Collects finished CLI agent runs without waiting for the webhook: asks
 * GitHub which of the runs this board is waiting on have finished. The
 * webhook is the fast path; this is the one that cannot be missed, so a lost
 * delivery or an app not subscribed to workflow runs never leaves a card,
 * an Epic or a question hanging. Each result is claimed under the webhook's
 * own key, so whichever arrives first takes it and the other does nothing.
 */
export async function collectCliRuns(projectId: string, options: { now?: boolean } = {}): Promise<void> {
  const now = Date.now();
  // A webhook saying a run just finished looks straight away.
  if (!options.now && now - (lastLooked.get(projectId) ?? 0) < sweepInterval(LOOK_EVERY_MS)) return;
  lastLooked.set(projectId, now);

  const repo = repository();
  const waiting = new Set<string>();
  for (const card of await repo.boardCards(projectId)) {
    const job =
      card.kind === "epic"
        ? (await repo.epicDetail(card.id))?.runnerJob
        : card.status === "running" || card.status === "review" || card.stalledIn === "todo"
          ? (await repo.ticketDetail(card.id))?.runnerJob
          : null;
    if (job) waiting.add(job);
  }
  // Replies queue, and only the oldest pending one is being answered.
  const answering = await repo.pendingAssistantMessage(projectId);
  if (answering?.runnerJob) waiting.add(answering.runnerJob);
  for (const m of await repo.pendingCardChatJobs(projectId)) {
    if (m.runnerJob) waiting.add(m.runnerJob);
  }
  for (const a of await repo.runningAuditJobs(projectId)) {
    if (a.runnerJob) waiting.add(a.runnerJob);
  }
  if (waiting.size === 0) return;

  const project = await projectFor(projectId);
  const creds = await credentialsForProject(project);
  // A failed lookup reaches the caller's log: swallowed, a late webhook
  // left cards waiting an hour with no trace of why.
  const runs = await vcs(project.repoFullName, creds.repoToken).recentRuns(RUNNER_WORKFLOW_FILE);
  for (const run of runs) {
    const parsed = parseRunTitle(run.title);
    if (!parsed || !waiting.has(parsed.job) || run.status !== "completed") continue;
    if (!(await repo.claimDelivery(runnerResultKey(parsed.job, run.id)))) continue;
    await completeCliRun(projectId, {
      job: parsed.job,
      mode: parsed.mode,
      conclusion: run.conclusion ?? "failure",
      url: run.url,
    });
  }
}

async function completeCliAsk(projectId: string, result: RunnerResult): Promise<void> {
  const repo = repository();
  const messageId = cardOfJob(result.job);
  const message = messageId ? await repo.assistantMessage(messageId) : null;
  const project = await projectFor(projectId);
  const creds = await credentialsForProject(project);
  const client = vcs(project.repoFullName, creds.repoToken);
  const staging = `${STAGING_PREFIX}${result.job}`;
  // The board's assistant may also have changed the code: the workflow
  // keeps that on a staging branch of its own, beside the answer.
  const changed = `${staging}${ASSISTANT_CHANGE_SUFFIX}`;
  const cleanUp = () =>
    Promise.all([
      client.deleteStagingBranch(staging).catch(() => undefined),
      client.deleteStagingBranch(changed).catch(() => undefined),
    ]);

  // A sentinel's audit is the other thing an "ask" run can be for.
  const found = messageId ? await repo.auditDetail(messageId) : null;
  const audit = found?.projectId === projectId ? found : null;
  if (audit) {
    await completeCliSentinel(projectId, result, audit, client, cleanUp);
    return;
  }

  if (!message) {
    await completeCliCardChat(projectId, result, messageId, client);
    return;
  }
  if (message.projectId !== projectId || message.runnerJob !== result.job) {
    await cleanUp();
    return;
  }

  // The board's PM session: its reply is its own words, and its change lands
  // on the branch it worked on, under the branch rules.
  if (await repo.pmSessionByJob(result.job)) {
    const { finishSessionAnswer } = await import("@/lib/assistant/turn");
    if (result.conclusion !== "success") {
      await cleanUp();
      let limited: { until: Date | null } | undefined;
      const failure = await whyItFailed(projectId, client, result, message.runnerAgent, (until) => (limited = { until }));
      await finishSessionAnswer(projectId, message.id, result.job, { reply: null, failure, changeSha: null, limited });
      return;
    }
    const reply = await client.readFile(ANSWER_PATH, staging).catch(() => null);
    const changeSha = await client.branchHead(changed).catch(() => null);
    await finishSessionAnswer(projectId, message.id, result.job, { reply, failure: null, changeSha });
    await cleanUp();
    return;
  }

  const { finishCliAnswer } = await import("@/lib/assistant/turn");
  // Without a token the client is the mock, which has no answer to read: say
  // so, rather than blame an agent whose answer is waiting on GitHub.
  if (!creds.repoToken && authMode() === "accounts") {
    await finishCliAnswer(
      message.id,
      null,
      `${hostName(repoHost(project.repoFullName))} isn't connected for this board. Connect it in Settings, then ask again.`,
    );
    return;
  }
  if (result.conclusion !== "success") {
    await cleanUp();
    await finishCliAnswer(message.id, null, await whyItFailed(projectId, client, result, message.runnerAgent));
    return;
  }
  const answer = await client.readFile(ANSWER_PATH, staging).catch(() => null);
  // Its change moves to a branch that outlives the run, for the pull request.
  const changeSha = await client.branchHead(changed).catch(() => null);
  let change: string | null = null;
  if (changeSha) {
    const { changeBranchFor } = await import("@/lib/assistant/turn");
    change = changeBranchFor(result.job.slice(result.job.lastIndexOf("--") + 2));
    await client.moveBranch(change, changeSha).catch(() => {
      change = null;
    });
  }
  await cleanUp();
  await finishCliAnswer(message.id, answer, undefined, {
    projectId,
    attempt: attemptOfJob(result.job),
    change,
  });
}

/** A card chat's answer from a CLI agent arrived, or its run failed. */
async function completeCliCardChat(
  projectId: string,
  result: RunnerResult,
  messageId: string | null,
  client: VcsClient,
): Promise<void> {
  const repo = repository();
  const message = messageId ? await repo.cardChatMessage(messageId) : null;
  const staging = `${STAGING_PREFIX}${result.job}`;
  const cleanUp = () => client.deleteStagingBranch(staging).catch(() => undefined);
  if (!message || message.projectId !== projectId || message.runnerJob !== result.job) {
    await cleanUp();
    return;
  }

  const { finishCliCardChat } = await import("@/lib/agents/card-chat");
  if (result.conclusion !== "success") {
    await cleanUp();
    await finishCliCardChat(message.id, null, await whyItFailed(projectId, client, result, message.agentPresetId));
    return;
  }
  const answer = await client.readFile(ANSWER_PATH, staging).catch(() => null);
  await cleanUp();
  await finishCliCardChat(message.id, answer);
}

/** A finished CLI run, taken on the keys of whoever set its card going. */
export async function completeCliRun(projectId: string, result: RunnerResult): Promise<void> {
  const card = cardOfJob(result.job);
  return card ? withCardActor(card, () => takeCliRun(projectId, result)) : takeCliRun(projectId, result);
}

async function takeCliRun(projectId: string, result: RunnerResult): Promise<void> {
  const { mode } = result;
  if (mode === "ask") {
    await completeCliAsk(projectId, result);
    return;
  }
  if (isAnswerMode(mode)) {
    await completeCliAnswer(projectId, { ...result, mode });
    return;
  }
  const repo = repository();
  const ticketId = cardOfJob(result.job);
  if (!ticketId) return;
  if ((await repo.projectOfCard(ticketId)) !== projectId) return;

  const ticket = await repo.ticketDetail(ticketId);
  if (!ticket) return;

  const project = await projectFor(projectId);
  const creds = await credentialsForProject(project);
  const client = vcs(project.repoFullName, creds.repoToken);
  const staging = `${STAGING_PREFIX}${result.job}`;
  const cleanUp = () => client.deleteStagingBranch(staging).catch(() => undefined);

  // A result nobody is waiting for any more: the card was moved or retried,
  // or this result was already taken.
  const waiting =
    ticket.runnerJob === result.job &&
    !!ticket.branchName &&
    (isTicketImplementation(result.mode)
      ? ticket.status === "running"
      : ticket.status === "review" && !!ticket.prNumber);
  if (!waiting) {
    await cleanUp();
    return;
  }
  await repo.updateTicket(ticket.id, { runnerJob: null, runnerAgent: null });
  if (ticket.branchName) await unlockBranch(projectId, ticket.branchName, runHolder(result.job)).catch(() => undefined);

  const stalledIn = isTicketImplementation(result.mode) ? "in_progress" : "in_review";
  const logLink = result.url ? `Log: ${result.url}` : "";
  const stop = async (reason: string, blocked: boolean) => {
    await cleanUp();
    await stallTicket(projectId, ticket, reason, { blocked, stalledIn });
  };

  if (result.conclusion !== "success") {
    await stop(await whyItFailed(projectId, client, result, ticket.runnerAgent), false);
    return;
  }
  // The agent ran to the end on its model: its account has usage.
  await workedOn(projectId, ticket.runnerAgent);

  const branch = ticket.branchName!;
  // A new ticket started from the branch it merges into, or the branch it is
  // stacked on; a re-run with its pull request open started from the
  // ticket's own branch.
  const from =
    isTicketImplementation(result.mode) && !ticket.prNumber
      ? (ticket.stackedOn ?? mergeTarget(project.baseBranch))
      : branch;

  // The run finished and handed its work back whole: its checkpoint has
  // nothing more to give, unless taking the work fails and loses it.
  let lost = false;
  try {
    const change = await client.compare(from, staging);
    // What it proposed as tickets of their own stands whatever else it did,
    // a send-back included.
    await recordFollowUps(ticket.id, followUpsFromSummary(change.messages.at(-1) ?? ""));
    await recordRubricFixes(ticket.id, rubricFixesFromSummary(change.messages.at(-1) ?? ""));
    const asked = change.files.length === 0 ? questionsFromSummary(change.messages.at(-1) ?? "") : [];
    if (asked.length > 0) {
      await stop(questionReason(isTicketImplementation(result.mode) ? "The Coder Agent" : "The Reviewer Agent", asked), true);
      return;
    }
    if (
      isTicketImplementation(result.mode) &&
      change.files.length === 0 &&
      reportsAlreadyDone(change.messages)
    ) {
      await cleanUp();
      const message = change.messages.find((m) => m.includes(ALREADY_DONE_TRAILER)) ?? "";
      const [first, ...rest] = message.split("\n");
      const line = (first ?? "").trim();
      const { closeAlreadyDone } = await import("@/lib/review/pipeline");
      await closeAlreadyDone(projectId, ticket, {
        summary:
          (line.startsWith(`${ticket.key}:`) ? line.slice(ticket.key.length + 1).trim() : line) ||
          ticket.title,
        detail: rest
          .filter((l) => l.trim() !== ALREADY_DONE_TRAILER)
          .join("\n")
          .trim(),
      });
      return;
    }
    if (result.mode === "fix" && change.files.length === 0) {
      const verdict = reviewVerdictOf(change.messages);
      const message = change.messages.at(-1) ?? "";
      if (verdict) {
        await cleanUp();
        const review = await import("@/lib/review/pipeline");
        const reason = bodyOf(message) || "The Reviewer Agent sent it back without a reason.";
        if (verdict === "send-back") {
          await review.sendBack(projectId, ticket, reason);
          return;
        }
        const pull = await client.pullRequest(ticket.prNumber!);
        await review.approve(projectId, ticket, pull.number, pull.headSha, {
          summary: "Approved",
          detail: withoutHandoff(bodyOf(message)),
          handoff: handoffFromSummary(message),
        });
        return;
      }
    }
    // A merge whose resolution kept the branch's side changes no files, and
    // is still the change: the branch now counts the base as brought in.
    const merged = result.mode === "fix" ? mergedFrom(change.messages) : null;
    if ((change.files.length === 0 && !merged) || !change.headSha) {
      const said = (change.messages.at(-1) ?? "").trim();
      await stop(failure("The agent changed nothing", said, logLink), result.mode === "fix");
      return;
    }

    // Workflow changes come carried, not in place: land them, then judge
    // the change by where its files will really be.
    let head = change.headSha;
    let files = change.files;
    if (files.some(isCarried)) {
      const landed = await client.landCarried(head);
      head = landed.sha;
      files = [...new Set([...files.filter((f) => !isCarried(f)), ...landed.files])];
    }

    // It merged another branch in: what came with that branch is not the
    // agent's change, so only the rest is held to the scope.
    if (merged) {
      const brought = new Set((await client.compare(branch, merged)).files);
      files = files.filter((f) => !brought.has(f));
    }

    // Screenshots are evidence, not the change: the scope does not judge them.
    let violations = violationsInDiff(files.filter((f) => !isScreenshotPath(f)), ticket.fileScope);
    if (violations.length > 0 && isTicketImplementation(result.mode) && (await widenScope(projectId, ticket, violations))) {
      violations = [];
    }
    // A new ticket's work that needed more is kept on its own branch, which
    // no other ticket reads, while the person is asked for the files. With
    // a pull request open, that branch is the pull request: nothing is kept.
    if (violations.length > 0 && isTicketImplementation(result.mode)) {
      const keep = !ticket.prNumber;
      if (keep) await client.moveBranch(branch, head);
      await cleanUp();
      await askForScope(projectId, ticket, violations, { kept: keep });
      return;
    }
    // A review's fix is held to the same rule as the Coder's work, and as a
    // review run in a sandbox (review/pipeline.ts): files nothing running is
    // using join the scope; files a running ticket holds mean nothing is
    // pushed, and the review runs again with them once they are free. It
    // used to stop the card ("Out of scope … Nothing was pushed") for a need
    // the same ticket's Coder had been allowed.
    // A merge resolution is still refused for files neither side brought:
    // a resolution has no business there, whoever holds them.
    if (violations.length > 0 && result.mode === "fix" && !merged) {
      if (await widenScope(projectId, ticket, violations)) {
        violations = [];
      } else {
        await cleanUp();
        const { waitForFiles } = await import("@/lib/review/pipeline");
        await waitForFiles(projectId, ticket, violations);
        return;
      }
    }
    if (violations.length > 0) {
      await stop(
        `Out of scope: ${violations.slice(0, 5).join(", ")}` +
          `${violations.length > 5 ? ` and ${violations.length - 5} more` : ""}. ` +
          `${ticket.key} may only touch ${ticket.fileScope.join(", ")}. Nothing was pushed.`,
        true,
      );
      return;
    }

    // Recorded as the merge it was, so GitHub counts the branch as brought in.
    if (merged) head = await client.recordMerge(head, merged);

    // Fast-forward only: it never overwrites what moved the branch. When the
    // branch gained a commit while the agent worked, the agent's work is
    // carried onto the new tip instead; a real conflict keeps it on a side
    // branch and stops the card.
    try {
      await client.moveBranch(branch, head);
    } catch (e) {
      if (!(e instanceof BranchMovedError)) throw e;
      const carried = await client.mergeOntoBranch(branch, head);
      if (!carried.ok) {
        const side = `${branch}-agent-work`;
        await client.moveBranch(side, head);
        lost = true;
        await stop(
          `The branch ${branch} moved while the agent worked, and its work conflicts with the new commit` +
            `${carried.conflict ? "" : ` (${carried.reason})`}. The agent's work is kept on the branch ${side}.`,
          true,
        );
        return;
      }
      head = carried.sha;
    }
    await cleanUp();

    if (result.mode === "fix") {
      const message = change.messages.at(-1) ?? "";
      await recordCliWork(projectId, ticket.id, change.messages, ticket.status === "review" ? "reviewer" : "coder");
      const { recordFix } = await import("@/lib/review/pipeline");
      await recordFix(projectId, ticket, ticket.prNumber!, head, handoffFromSummary(message));
      return;
    }

    const message = change.messages.at(-1) ?? "";
    await recordCliWork(projectId, ticket.id, change.messages, ticket.status === "review" ? "reviewer" : "coder");
    const [first, ...rest] = message.split("\n");
    const line = (first ?? "").trim();
    const summary =
      (line.startsWith(`${ticket.key}:`) ? line.slice(ticket.key.length + 1).trim() : line) ||
      ticket.title;
    // Every run reports what it used, in the trailer its summary carries: a
    // loop run on a metered key spends money, a CLI agent reports tokens only.
    const usage = usageOf(change.messages);
    await openTicketPullRequest(projectId, ticket, client, {
      branch,
      change: {
        summary,
        detail: withoutScreenshotTrailers(withoutHandoff(rest.join("\n").trim())),
        verifiedWith: null,
        handoff: handoffFromSummary(message),
      },
      screenshots: screenshotSection({
        repoFullName: project.repoFullName,
        branch,
        files,
        skipped: skippedScreenshots(change.messages),
      }),
      ...(usage ? { usage } : {}),
    });
  } catch (e) {
    lost = true;
    await stop(`Could not take the agent's work: ${explain(e)}`, false);
  } finally {
    if (!lost) await client.deleteCheckpoint(ticket.id).catch(() => undefined);
  }
}

/* ------------------------------------------------------------------------ */
/* While it works: what it is doing, and a person stopping or steering it.  */
/* ------------------------------------------------------------------------ */

/**
 * Where the board is, for the workflow to report to. Null when it has no
 * public address, such as a laptop: the run then works as before, silently.
 */
export function formicOrigin(): string | null {
  const explicit = configuredOrigin();
  if (explicit) return explicit;
  const vercel = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  return vercel ? `https://${vercel}` : null;
}

function reportToken(job: string, since: number): string {
  return createHmac("sha256", signingSecret()).update(`runner-report:${job}:${since}`).digest("hex");
}

/**
 * The address a run posts its output to. It carries its own proof: a token
 * that is good for this one job only, and only while the job is the one its
 * card waits on.
 */
export function reportUrl(job: string, since: number): string | null {
  const origin = formicOrigin();
  if (!origin) return null;
  const q = new URLSearchParams({ job, since: String(since), token: reportToken(job, since) });
  return `${origin}/api/runner/report?${q.toString()}`;
}

export function reportAllowed(job: string, since: string, token: string): boolean {
  if (!/^\d+$/.test(since)) return false;
  const expected = Buffer.from(reportToken(job, Number(since)));
  const given = Buffer.from(token);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * The files a coding job on a ticket can read: the ticket's own, then its
 * Epic's, since a design document attached to the request stays on the Epic
 * when the Architect Agent breaks it into tickets.
 */
async function jobAttachments(ticket: TicketDetail): Promise<AttachmentSummary[]> {
  const repo = repository();
  const [own, epic] = await Promise.all([
    repo.attachmentsFor({ ticketId: ticket.id }),
    repo.attachmentsFor({ epicId: ticket.epicId }),
  ]);
  const seen = new Set(own.map((a) => a.id));
  return [...own, ...epic.filter((a) => !seen.has(a.id))];
}

/** How long a signed attachment URL stays good: past the workflow's 60-minute cap on a job, so a job that is slow to start never finds it expired. */
const ATTACHMENT_URL_TTL_MS = 90 * 60 * 1000;

function attachmentToken(id: string, expires: number): string {
  return createHmac("sha256", signingSecret()).update(`attachment:${id}:${expires}`).digest("hex");
}

/**
 * A time-limited URL for one attachment's bytes, for a CLI agent with no
 * Formic session to curl into its own workspace: the same signed-token
 * machinery as reportUrl, over the attachment id and its expiry instead of a
 * job. Null with no public origin to build one from, same as reportUrl.
 */
export function signedAttachmentUrl(id: string): string | null {
  const origin = formicOrigin();
  if (!origin) return null;
  const expires = Date.now() + ATTACHMENT_URL_TTL_MS;
  const q = new URLSearchParams({ expires: String(expires), token: attachmentToken(id, expires) });
  return `${origin}/api/attachments/${id}?${q.toString()}`;
}

/** Whether a signed attachment URL's token is genuine and has not expired. */
export function attachmentUrlAllowed(id: string, expires: string, token: string): boolean {
  if (!/^\d+$/.test(expires) || Date.now() > Number(expires)) return false;
  const expected = Buffer.from(attachmentToken(id, Number(expires)));
  const given = Buffer.from(token);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * The prompt text for an epic or ticket's attachments: one line per
 * attachment with its filename, kind and a signed URL, since a CLI agent
 * running in someone else's GitHub Actions cannot reach Formic's database to
 * read the bytes directly the way an API agent does. Without a public origin
 * to sign a URL from it says the files cannot be downloaded, naming them, so
 * the agent reports the real cause. Null when there are no attachments.
 */
export function attachmentsPrompt(attachments: AttachmentSummary[]): string | null {
  if (attachments.length === 0) return null;
  const lines = attachments.map((a) => {
    const url = signedAttachmentUrl(a.id);
    return url ? `- ${a.filename} (${a.kind}): ${url}` : null;
  });
  if (lines.some((line) => line === null)) {
    return [
      "Attachments exist but could not be made available: this board has no public origin (FORMIC_URL is unset), so there is no URL to download them from. Tell the person this is why you cannot read them:",
      ...attachments.map((a) => `- ${a.filename} (${a.kind})`),
    ].join("\n");
  }
  return [
    `Attachments. Download each with curl into the directory named by the ${ATTACHMENTS_DIR_VAR} environment variable, and read them from there. Do not commit that directory. These links are signed for this run: an attachment link anywhere else in this prompt, such as one copied into the ticket, may have expired, so use these instead.`,
    ...(lines as string[]),
  ].join("\n");
}

/** The most a batch publishes; a flood of output keeps its latest part. */
const MAX_REPORT_ITEMS = 200;

export interface ReportReply {
  /** Notes the agent has not been sent yet, newest last. */
  notes: Array<{ seq: number; text: string }>;
  /** The card no longer waits on this job: stop reporting. */
  stop: boolean;
  /** The checkpoint that came with the report was saved. */
  checkpointed?: boolean;
}

export interface ReportedCheckpoint {
  base: string;
  files: CheckpointFile[];
  deleted: string[];
  note: string;
}

/** Saves a run's checkpoint on the repository. Says whether it could. */
async function saveCheckpoint(
  projectId: string,
  ticket: TicketDetail,
  job: string,
  checkpoint: ReportedCheckpoint,
): Promise<boolean> {
  try {
    const project = await projectFor(projectId);
    const creds = await credentialsForProject(project);
    await vcs(project.repoFullName, creds.repoToken).saveCheckpoint(ticket.id, {
      base: checkpoint.base,
      files: checkpoint.files,
      deleted: checkpoint.deleted,
      message: checkpointMessage(ticket.key, job, checkpoint.note),
    });
    // A new commit is the clock's proof of life, and moves a stuck ticket on.
    await repository().updateTicket(ticket.id, { lastCommitAt: new Date(), stuckNote: null });
    return true;
  } catch (e) {
    console.error("[formic] could not save a checkpoint:", explain(e));
    return false;
  }
}

const MAX_AUDIT_STEP = 120;

/** What each ticket's CLI run last reported doing, for the no-commit clock to quote. */
const lastSteps = new Map<string, string>();

/** What a ticket's run last did, as one line; null when it has said nothing. */
export function lastStepOf(ticketId: string): string | null {
  return lastSteps.get(ticketId) ?? null;
}

/** The newest thing a batch says or does, as one short line; null when it has none. */
function latestStep(lines: string[]): string | null {
  for (const item of readStream(lines).reverse()) {
    const text = item.kind === "thought" ? item.text : item.kind === "action" ? item.label : item.kind === "log" ? item.line : "";
    const one = text.replace(/\s+/g, " ").trim();
    if (one) return one.length > MAX_AUDIT_STEP ? `${one.slice(0, MAX_AUDIT_STEP - 1)}…` : one;
  }
  return null;
}

/**
 * A batch of a CLI agent's output, posted by the workflow while it works.
 * Publishes it as the ticket's thoughts, actions, plan and terminal lines,
 * and answers with any notes the person has left since `after`.
 */
export async function receiveReport(input: {
  job: string;
  since: number;
  lines: string[];
  after: number;
  checkpoint?: ReportedCheckpoint;
}): Promise<ReportReply> {
  const repo = repository();
  const cardId = cardOfJob(input.job);
  const ticket = cardId ? await repo.ticketDetail(cardId) : null;
  if (!ticket || ticket.runnerJob !== input.job) {
    // A planning column's run: its output is for the terminal only.
    const epic = cardId ? await repo.epicDetail(cardId) : null;
    if (epic && epic.runnerJob === input.job) {
      const projectId = await repo.projectOfCard(cardId!);
      if (projectId) {
        for (const item of readStream(input.lines).slice(-MAX_REPORT_ITEMS)) {
          if (item.kind !== "log") continue;
          await publish(projectId, { type: "run.log", runId: input.job, stream: item.stream, line: item.line });
        }
        return { notes: [], stop: false };
      }
    }
    // An assistant or card-chat "ask": live while its message is pending.
    const message = cardId
      ? ((await repo.assistantMessage(cardId)) ?? (await repo.cardChatMessage(cardId)))
      : null;
    if (message && message.runnerJob === input.job && message.status === "pending") {
      // The PM session's reply streams into its own message as it is written.
      if ("speaker" in message && message.speaker === "assistant" && (await repo.pmSessionByJob(input.job))) {
        const { recordSessionUsage, streamSessionReply } = await import("@/lib/assistant/session");
        await streamSessionReply(message.projectId, message.id, readStream(input.lines));
        await recordSessionUsage(message.id, input.lines);
      }
      for (const item of readStream(input.lines).slice(-MAX_REPORT_ITEMS)) {
        if (item.kind !== "log") continue;
        await publish(message.projectId, { type: "run.log", runId: input.job, stream: item.stream, line: item.line });
      }
      return { notes: [], stop: false };
    }
    // A sentinel's audit: the newest readable item is the step it shows.
    const audit = cardId ? await repo.auditDetail(cardId) : null;
    if (audit && audit.status === "running" && audit.runnerJob === input.job) {
      const step = latestStep(input.lines);
      if (step) await repo.logAudit(audit.id, step, true);
      return { notes: [], stop: false };
    }
    return { notes: [], stop: true };
  }

  const projectId = await repo.projectOfCard(ticket.id);
  if (!projectId) return { notes: [], stop: true };

  const runId = input.job;
  // Seeded from the ticket's last known plan, so early actions in a batch
  // still get a real fraction instead of falling back to indeterminate.
  let plan: PlanStep[] = ticket.plan;
  const planOwner = ticket.status === "review" ? "reviewer" : "coder";
  let planChanged = false;
  for (const item of readStream(input.lines).slice(-MAX_REPORT_ITEMS)) {
    switch (item.kind) {
      case "thought":
        await publish(projectId, { type: "run.thought", runId, ticketId: ticket.id, kind: item.thought, text: item.text });
        break;
      case "action":
        await publish(projectId, {
          type: "run.progress",
          runId,
          ticketId: ticket.id,
          role: ticket.status === "review" ? "reviewer" : ticket.stalledIn === "todo" ? "architect" : "coder",
          label: item.label,
          fraction: planFraction(plan),
        });
        break;
      case "plan":
        plan = mergePlan(plan, item.steps, planOwner);
        planChanged = true;
        await publish(projectId, {
          type: "ticket.plan",
          ticketId: ticket.id,
          steps: plan.filter((s) => s.role === planOwner),
        });
        break;
      case "log":
        await publish(projectId, { type: "run.log", runId, ticketId: ticket.id, stream: item.stream, line: item.line });
        break;
      case "share":
        await shareNote(projectId, ticket.id, item.text);
        break;
      case "rate":
        await rateNote(projectId, ticket.id, item.noteSeq, item.verdict);
        break;
    }
  }
  if (planChanged) await repo.updateTicket(ticket.id, { plan });
  const step = latestStep(input.lines);
  if (step) lastSteps.set(ticket.id, step);

  const checkpointed = input.checkpoint
    ? await saveCheckpoint(projectId, ticket, input.job, input.checkpoint)
    : undefined;

  const notes = (await ticketNotes(projectId, ticket.id, new Date(input.since)))
    .filter((n) => n.seq > input.after)
    .map((n) => ({ seq: n.seq, text: n.text }));
  return { notes, stop: false, ...(checkpointed === undefined ? {} : { checkpointed }) };
}

export const STOPPED_BY_PERSON =
  "Stopped by you. Leave a note on what to do differently, then move it back to run it again.";

/**
 * A person stopped the agent working a ticket. The card stalls where it is,
 * so nothing the agent still hands back is taken, and the agent is stopped
 * wherever it runs: its GitHub Actions run is cancelled, and a built-in
 * agent stops at its next turn. Returns whether there was anything to stop.
 */
export async function stopTicket(projectId: string, ticketId: string): Promise<boolean> {
  // Its sandbox was made with the key of whoever set it going; only that
  // account can dispose of it.
  return withCardActor(ticketId, () => stopTicketRun(projectId, ticketId));
}

async function stopTicketRun(projectId: string, ticketId: string): Promise<boolean> {
  const repo = repository();
  const ticket = await repo.ticketDetail(ticketId);
  if (!ticket) return false;
  const card = await repo.cardById(ticketId);
  if (!hasActiveRun(ticket, card)) return false;

  const job = ticket.runnerJob;
  await repo.updateTicket(ticket.id, { runnerJob: null, runnerAgent: null });
  if (job && ticket.branchName) await unlockBranch(projectId, ticket.branchName, runHolder(job)).catch(() => undefined);
  await stallTicket(projectId, ticket, STOPPED_BY_PERSON, {
    blocked: true,
    stalledIn: ticket.status === "review" ? "in_review" : "in_progress",
  });
  abortTicketRuns(ticket.id, STOPPED_BY_PERSON);

  // The card has stopped either way: whatever the run hands back is for a
  // job nobody waits on, and is thrown away.
  if (job) await cancelJob(projectId, job);
  return true;
}

/** Cancels a CLI agent's GitHub Actions run, if it is still going. Never throws. */
export async function cancelJob(projectId: string, job: string): Promise<void> {
  try {
    const project = await projectFor(projectId);
    const creds = await credentialsForProject(project);
    const client = vcs(project.repoFullName, creds.repoToken);
    for (const run of await client.recentRuns(RUNNER_WORKFLOW_FILE)) {
      if (parseRunTitle(run.title)?.job === job && run.status !== "completed") {
        await client.cancelRun(run.id);
      }
    }
  } catch (e) {
    console.error("[formic] could not cancel the run:", explain(e));
  }
}
