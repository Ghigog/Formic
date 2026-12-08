import "server-only";

import type {
  AgentConfig,
  AgentContext,
  AgentOutcome,
  CodeChange,
  CoderAgent,
  CoderTask,
  FailingCheck,
  ReviewTask,
  ReviewVerdict,
  ReviewerAgent,
} from "./ports";
import { runCodingLoop } from "./coding-loop";
import type { ScoutCandidate, ScoutVerdict } from "./judge";
import { provider as providerInfo } from "@/lib/llm/providers";
import type { Workspace } from "@/lib/sandbox/workspace";
import { originLines } from "./origin";
import { ALREADY_DONE_RULE, CODER_BRIEF, REVIEWER_BRIEF, SHARED_NOTES_INTRO, withCodingRules } from "./prompts";

/**
 * The two agents that write code. Same loop, different brief, and any
 * provider: the loop picks the connector from the agent's config.
 */

export function taskBrief(task: CoderTask): string {
  return [
    ...(task.instruction
      ? [
          "The person asked for this run from the ticket's chat. Do what they ask here; the ticket below is the background it belongs to. Do not start the ticket over, and do not redo work that is already there.",
          "",
          task.instruction,
          "",
          "---",
          "",
        ]
      : []),
    ...(task.origin ? [...originLines(task.origin), "", "---", ""] : []),
    `Ticket ${task.key}: ${task.title}`,
    "",
    task.description,
    "",
    "Acceptance criteria:",
    ...task.acceptanceCriteria.map((c) => `- ${c}`),
    "",
    `File scope (where this change is expected to go): ${task.fileScope.join(", ")}`,
    ...(task.storyPoints ? [`Estimate: ${task.storyPoints} story points.`] : []),
    ...(task.notes?.length
      ? [
          "",
          "Notes on this ticket, from the person watching it or from its review. Follow them; where they disagree, the newest wins:",
          ...task.notes.map((n) => `- ${n}`),
        ]
      : []),
    ...(task.sharedNotes?.length
      ? [
          "",
          SHARED_NOTES_INTRO,
          ...task.sharedNotes.map((n) => `- ${n}`),
        ]
      : []),
    ...(task.recurringLint?.length
      ? [
          "",
          `Lint rules that failed on several pull requests here: ${task.recurringLint.join(", ")}. Run lint and check for them before you push.`,
        ]
      : []),
    ...(task.followUps?.length
      ? [
          "",
          "Follow-ups already proposed on this ticket. Do not propose any of them again, even reworded or re-estimated; propose only work none of them covers:",
          ...task.followUps.map((f) => `- ${f}`),
        ]
      : []),
  ].join("\n");
}

/**
 * What the Coder Agent is told, whoever drives the loop. The prompt is part
 * of the brief, so it lives here rather than at each call site: the in-process
 * pipeline and the loop entry a GitHub Actions job runs (see
 * `src/lib/runner/loop-entry.ts`) must not drift apart on what a coder is
 * asked to do.
 */
export function coderPrompt(task: CoderTask): string {
  return [
    taskBrief(task),
    "",
    "Implement it.",
    "",
    `${ALREADY_DONE_RULE} To report it, call finish with already_done set to true and the evidence in detail.`,
  ].join("\n");
}

/** What each red check reported, for the agent fixing it. */
export function failuresBrief(checks: FailingCheck[]): string {
  return checks
    .map((check) =>
      [
        `Check "${check.name}" failed.`,
        check.summary,
        ...check.annotations.map(
          (a) => `${a.path}${a.line ? `:${a.line}` : ""} — ${a.message}`,
        ),
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n");
}

function withoutSendBack({ sendBack: _, ...change }: CodeChange & { sendBack: string | null }): CodeChange {
  return change;
}

export class LoopCoderAgent implements CoderAgent {
  constructor(private readonly config: AgentConfig = {}) {}

  implement(
    ctx: AgentContext,
    input: { task: CoderTask; workspace: Workspace },
  ): Promise<AgentOutcome<CodeChange>> {
    return runCodingLoop({
      ctx,
      workspace: input.workspace,
      ticketId: input.task.ticketId,
      role: "coder",
      system: withCodingRules(this.config.brief ?? CODER_BRIEF, "coder", { spike: input.task.workType === "spike" }),
      provider: this.config.provider,
      model: this.config.model,
      apiKey: this.config.apiKey,
      prompt: coderPrompt(input.task),
    }).then((outcome) =>
      outcome.ok ? { ...outcome, value: withoutSendBack(outcome.value) } : outcome,
    );
  }
}

export class LoopReviewerAgent implements ReviewerAgent {
  constructor(private readonly config: AgentConfig = {}) {}

  async compare(
    ctx: AgentContext,
    input: { task: CoderTask; candidates: ScoutCandidate[] },
  ): Promise<AgentOutcome<ScoutVerdict>> {
    // The same provider and model the reviews run on, asked once.
    if (providerInfo(this.config.provider ?? "anthropic")?.kind === "openai") {
      const { compareScoutsOnOpenAi } = await import("./openai-agents");
      return compareScoutsOnOpenAi(this.config, ctx, input);
    }
    const { compareScoutsOnClaude } = await import("./anthropic");
    return compareScoutsOnClaude(this.config, ctx, input);
  }

  review(ctx: AgentContext, input: ReviewTask): Promise<AgentOutcome<ReviewVerdict>> {
    return runCodingLoop({
      ctx,
      workspace: input.workspace,
      ticketId: input.task.ticketId,
      role: "reviewer",
      system: withCodingRules(this.config.brief ?? REVIEWER_BRIEF, this.config.qa ? "qa" : "reviewer"),
      provider: this.config.provider,
      model: this.config.model,
      apiKey: this.config.apiKey,
      prompt: reviewBrief(input),
    });
  }
}

/** A pull request that conflicts with its base: resolving that is the whole job. */
function conflictsBrief(
  baseBranch: string,
  files: string[],
  history?: { base: string[]; branch: string[] },
): string {
  const commits = (title: string, list: string[] | undefined) =>
    list?.length ? ["", title, ...list.map((c) => indent(c))] : [];
  return [
    `This pull request conflicts with ${baseBranch}, so CI cannot run on it. ${baseBranch} is already merged into the checkout, and the conflicted files still hold its conflict markers${files.length ? ":" : "."}`,
    ...files.map((f) => `- ${f}`),
    ...commits(`Why ${baseBranch} changed them, newest first:`, history?.base),
    ...commits("Why this pull request changed them, newest first:", history?.branch),
    "",
    "Your job this time is only to resolve them, keeping what both sides meant:",
    "1. Each conflict has three parts: this branch (<<<<<<< to |||||||), the common ancestor both started from (||||||| to =======), and the base (======= to >>>>>>>). Compare each side with the ancestor to see what it changed, and the commits above to see why.",
    "2. Write the code both changes would have written had they known about each other. Usually both belong: a function one side renamed and the other gave a new check is the new name with the new check. Do not drop a side because it is harder to keep.",
    "3. Check that what you settled still agrees with the code around it: search for the names either side changed or added, and fix their call sites, types and tests in the conflicted files to match. Run the tests that cover them if that is quick.",
    "Remove every conflict marker. Change nothing else, and do not review the ticket's work again.",
    "Do not commit, abort the merge, or run git merge yourself: Formic records the merge once you are done.",
    "If the two sides cannot both be kept without redoing the ticket, leave the markers in place and say why in your summary: a person takes it from there.",
  ].join("\n");
}

function indent(text: string): string {
  return text
    .trim()
    .split("\n")
    .map((l, i) => (i === 0 ? `- ${l}` : `  ${l}`))
    .join("\n");
}

/** What the Reviewer Agent is told about the pull request in front of it. */
export function reviewBrief(input: Omit<ReviewTask, "workspace">): string {
  return [
    taskBrief(input.task),
    "",
    `The checkout is the pull request's branch. It merges into ${input.baseBranch}. To see the diff:`,
    `git fetch --depth 50 origin ${input.baseBranch} && git diff FETCH_HEAD...HEAD`,
    "",
    "Files it changes:",
    ...(input.changedFiles.length ? input.changedFiles.map((f) => `- ${f}`) : ["(none listed)"]),
    "",
    input.conflicts
      ? conflictsBrief(input.baseBranch, input.conflicts, input.conflictHistory)
      : input.checks.length
      ? ["CI is red. Failing checks:", "", failuresBrief(input.checks)].join("\n")
      : input.ciRunning
        ? "CI is still running on this head. Do not run the checks yourself: if one fails, the pull request comes back to you with the failure."
        : "CI is green on this head. That is the verification; do not run the checks again.",
    "",
    `This is review ${input.attempt} of ${input.maxAttempts}. After the last one the card stops and waits for a human.`,
  ].join("\n");
}
