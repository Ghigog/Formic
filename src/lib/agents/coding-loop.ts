import "server-only";

import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

import type { AgentContext, AgentOutcome, BlockedByFix, CodeChange, Usage } from "./ports";
import { budgetTokens } from "./ports";
import type { Workspace } from "@/lib/sandbox/workspace";
import { ScopeError } from "@/lib/domain/scope";
import type { PlanStep } from "@/lib/domain/entities";
import { DEFAULT_TOKENS_PER_STORY_POINT, PATH_RAILS } from "@/lib/budget/budget-for";
import { estimateCostCents, turnCeiling } from "@/lib/budget/limits";
import { timeLimitNote, tokenLimitNote } from "@/lib/budget/stop-notes";
import {
  anthropicClient,
  billedInputTokens,
  cachedSystem,
  cachedToHere,
  describeError,
} from "./anthropic";
import { HELPER_MODEL, requestShape } from "./models";
import { SHARED_NOTES_INTRO } from "./prompts";
import { MAX_SHARED_NOTE } from "@/lib/domain/events";
import { MAX_PLAN_STEPS, checkPlan, currentStep, planFraction } from "./plan";
import { checkRubricFixFlags } from "@/lib/sentinels/rubric-fix";
import { checkFollowUps } from "./follow-ups";
import { checkHandoff } from "./handoff";
import { questionReason } from "@/lib/domain/question";
import { type ProviderId, type ProviderInfo, provider } from "@/lib/llm/providers";
import { type ChatMessage, type ModelInfo, type ToolSpec, advertisedModel, chat } from "@/lib/llm/openai-compat";
import { reasoningFor } from "@/lib/agents/reasoning";
import { type Observation, maskedNote, staleObservations, tidyOutput } from "./observations";

/**
 * The agentic loop both PROT-06 and PROT-07 run on.
 *
 * The Coder Agent and the Reviewer Agent differ in their brief, not in their
 * mechanics: both read a checkout, edit files, run commands and report what
 * they changed. Sharing the loop means the file-scope enforcement, the
 * truncation rules, the budget checks and the streaming all have one
 * implementation to get right.
 *
 * The tools execute in the sandbox, not on this host, which is why this is a
 * Messages API loop rather than a local coding harness: the harness would run
 * its file tools in the wrong process.
 */

export const CODER_MODEL = "claude-opus-5";


/**
 * A loop that has not converged in this many turns is not about to. The
 * fallback for a run that carries no budget: the in-process window. A run
 * with a budget gets the ceiling its minutes are worth instead (see
 * `turnCeiling`), because a ticket with half an hour to spend should not be
 * stopped by a wall meant for a five-minute run.
 */
const MAX_TURNS = turnCeiling(PATH_RAILS["in-process"].minutes * 60_000);

/**
 * The task budget handed to the model so it paces itself: 80% of the run's
 * token budget, so the hard stop is the backstop, not the plan. The API
 * rejects a task budget under 20k, and a run with no budget of its own gets
 * the one-point default.
 */
function advisoryTokens(tokens: number | null | undefined): number {
  return Math.max(20_000, Math.floor((tokens ?? DEFAULT_TOKENS_PER_STORY_POINT) * 0.8));
}

/** Tool output past this is padding; the middle is what gets dropped. */
const MAX_TOOL_OUTPUT = 16_000;
/** Longest thought the board is sent in one piece. */
const MAX_THOUGHT = 4_000;
/**
 * A command's output past its first lines is noise to the person watching and
 * a stored frame apiece: an `npm install` is thousands. Past the head, the
 * board gets a line now and then to show it is alive, then the tail.
 */
const LOG_HEAD_LINES = 200;
const LOG_TAIL_LINES = 50;
const LOG_PULSE_MS = 2_000;

/**
 * A turn's transcript growth past its opening prompt that triggers compaction.
 * Below this the re-sent transcript is cheap enough that summarizing costs more
 * than it saves; above it every turn re-sends enough to matter.
 */
const COMPACT_GROWTH_TOKENS = 96_000;

/**
 * Asked of every coding agent, so the person watching a ticket can follow
 * it: the plan up front, kept current, and a word before each action.
 */
const PLANNING_RULES = `Working in the open:
- Your first call, before you read or change anything, is update_plan with every step you intend to take. Keep it current: mark a step in_progress when you start it and done when it is finished, and add or drop steps as you learn more.
- Exactly one step is in_progress, and it is the one you are working on. Mark the step you finished done in the same turn as the first action of the next one: a plan left on step one while you are on step four reads as a stalled run, and the person watching cannot tell the difference.
- Send each plan update in the same turn as the action it goes with, alongside that tool call, not in a turn of its own.
- Before each action, say in a sentence or two what you are about to do and why. The person watching the board reads it.`;

/**
 * The read-only helper behind `explore`: a few searches and reads, then an
 * answer. Bounded on its own so one question cannot spend the ticket's
 * budget, and on the run's time and tokens like any other turn.
 */
const EXPLORE_TURNS = 12;
const EXPLORE_TOKENS = 150_000;

const EXPLORER_BRIEF = `You answer one question about a repository for a coding agent working in it, so that it need not do the searching and reading itself. You can only look: list files, search, read. Be quick: a few targeted searches, then only the files that matter.

Answer in under 300 words: the paths and line numbers, and only the lines worth quoting. Say plainly what you looked for and could not find. Then call finish with a one-line summary and your answer in detail.`;

/** Turns a plan may sit still before the agent is asked about it again. */
const PLAN_NUDGE_TURNS = 6;

/** The plan as one line: which step it is on, of how many. */
function planLine(steps: readonly PlanStep[]): string {
  const at = currentStep(steps);
  const step = steps[at]?.step;
  return step ? `Step ${at + 1} of ${steps.length}: ${step}` : `All ${steps.length} steps done`;
}

/**
 * What is said when the plan has not moved. A model that is deep in its work
 * stops sending them, and the board then shows the first step while the run
 * is on the fourth: the person cannot tell that from a run that is stuck.
 */
function planNudge(steps: readonly PlanStep[], turns: number): string {
  if (steps.length === 0) {
    return "You have not sent a plan. Call update_plan now with every step you intend to take, marking the step you are on in_progress and the rest pending.";
  }
  const on = steps[currentStep(steps)];
  return `Your plan has not moved in ${turns} turns, and the board still shows ${on ? `"${on.step}"` : "the step you started on"}. If you have moved on, call update_plan in this same turn, with the steps you finished marked done and the one you are on in_progress. If you have not, say what is holding you up.`;
}

export function truncate(text: string, limit = MAX_TOOL_OUTPUT): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  const dropped = text.length - limit;
  return `${text.slice(0, half)}\n\n... [${dropped} characters omitted] ...\n\n${text.slice(-half)}`;
}

/**
 * A file as `read_file` returns it: whole, or the lines asked for. A file too
 * long to show whole says so at the top, which `truncate` keeps, so the agent
 * reads the middle in parts instead of reaching for sed.
 */
export function readWindow(contents: string, offset?: number, limit?: number): string {
  const lines = contents.split("\n");
  if (offset === undefined && limit === undefined) {
    if (contents.length <= MAX_TOOL_OUTPUT) return contents;
    return `[${lines.length} lines, too long to show whole: the middle is cut below. Read it in parts with offset and limit.]\n${contents}`;
  }
  const start = (offset ?? 1) - 1;
  const window = lines.slice(start, limit === undefined ? undefined : start + limit);
  if (window.length === 0) {
    return `[The file has ${lines.length} lines; offset ${start + 1} is past the end.]`;
  }
  return `[Lines ${start + 1}-${start + window.length} of ${lines.length}]\n${window.join("\n")}`;
}

/**
 * Streams a command's output to the board: the head as it comes, a line every
 * so often after that, and the tail once the command ends.
 */
function commandLog(ctx: AgentContext) {
  type Line = { stream: "stdout" | "stderr"; line: string };
  const send = ({ stream, line }: Line) =>
    ctx.emit({ type: "run.log", runId: ctx.runId, stream, line });
  let seen = 0;
  let pulses = 0;
  let lastPulse = 0;
  const tail: Array<Line & { sent: boolean }> = [];
  return {
    line(entry: Line) {
      seen++;
      if (seen <= LOG_HEAD_LINES) return send(entry);
      const now = Date.now();
      const pulse = now - lastPulse >= LOG_PULSE_MS;
      if (pulse) {
        lastPulse = now;
        pulses++;
        send(entry);
      }
      tail.push({ ...entry, sent: pulse });
      if (tail.length > LOG_TAIL_LINES) tail.shift();
    },
    end() {
      const rest = tail.filter((entry) => !entry.sent);
      const skipped = seen - LOG_HEAD_LINES - pulses - rest.length;
      if (skipped > 0) send({ stream: "stdout", line: `... [${skipped} lines not shown] ...` });
      rest.forEach(send);
    },
  };
}

/**
 * The transcript growth that triggers compaction: a fixed ceiling for a run
 * with no token budget, and a quarter of the budget when one is set, so the
 * run compacts and keeps going rather than spending its whole budget resending
 * a bloated transcript.
 */
function compactThreshold(tokens: number | null | undefined): number {
  const budgetCeiling = tokens == null ? Infinity : Math.max(1, Math.floor(tokens / 4));
  return Math.min(COMPACT_GROWTH_TOKENS, budgetCeiling);
}

/**
 * What the model is left with when its transcript is compacted: the plan it
 * sent and the files it changed, plus a pointer to re-read what it needs. The
 * detailed tool calls and outputs that came before are gone.
 */
function compactionSummary(
  plan: readonly PlanStep[],
  changed: ReadonlySet<string>,
  turns: number,
): string {
  const planLines =
    plan.length === 0
      ? "  (none sent yet)"
      : plan
          .map(
            (s) =>
              `  - [${s.status === "done" ? "x" : s.status === "in_progress" ? "~" : " "}] ${s.step}`,
          )
          .join("\n");
  const changedLines =
    changed.size === 0
      ? ""
      : `\nFiles changed so far:\n${[...changed].map((p) => `- ${p}`).join("\n")}`;
  return [
    `The first ${turns} turns of this run were compacted to stay within budget: their tool calls, outputs and thinking are no longer in the conversation. The plan below is the source of truth, and you can re-read any file you need.`,
    "",
    "Current plan:",
    planLines,
    changedLines,
    "",
    "Continue from here and call finish with a summary once the change is complete.",
  ].join("\n");
}

const bashInput = z.object({
  command: z.string().min(1),
  timeout_seconds: z.number().int().min(1).max(600).optional(),
});
const readInput = z.object({
  path: z.string().min(1),
  /** 1-based line to start at; omit to read from the top. */
  offset: z.number().int().min(1).optional(),
  /** How many lines to read; omit to read to the end. */
  limit: z.number().int().min(1).optional(),
});
const writeInput = z.object({ path: z.string().min(1), contents: z.string() });
const replaceInput = z.object({
  path: z.string().min(1),
  old_text: z.string().min(1),
  new_text: z.string(),
});
const shareInput = z.object({ note: z.string().trim().min(1) });
const rateInput = z.object({ note: z.number().int().positive(), verdict: z.enum(["helped", "outdated"]) });
const exploreInput = z.object({ question: z.string().trim().min(1) });
const listInput = z.object({ path: z.string().optional() });
const searchInput = z.object({ pattern: z.string().min(1), path: z.string().optional() });
const finishInput = z.object({
  summary: z.string().min(1),
  detail: z.string().min(1),
  // Optional here: the helper behind explore verifies nothing.
  verified_with: z.string().nullable().optional(),
  // Optional here: a model that leaves it out has changed something.
  already_done: z.boolean().optional(),
  send_back: z.string().nullable().optional(),
  blocked_by_fix: z
    .object({
      cause: z.string().trim().min(1),
      check: z.string().trim().min(1),
      assertion: z.string().trim().min(1),
      bug: z.object({
        title: z.string().trim().min(1),
        story: z.string().trim().min(1),
        scope: z.array(z.string()),
      }),
    })
    .nullable()
    .optional(),
  for_you: z.array(z.string()).optional(),
  follow_ups: z.array(z.unknown()).optional(),
  rubric_fixes: z.array(z.unknown()).optional(),
  blocked_reason: z.string().nullable().optional(),
  question: z.string().nullable().optional(),
});

const WORK_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: "bash",
    description:
      "Run a shell command at the repository root inside the sandbox. Use it to explore the tree, run tests, and check your work.",
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string" },
        timeout_seconds: { type: "number" },
      },
      required: ["command"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "read_file",
    description:
      "Read a file, relative to the repository root. A long file comes back with its middle cut; pass offset (1-based line) and limit (line count) to read any part of it.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        offset: { type: "integer" },
        limit: { type: "integer" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "write_file",
    description:
      "Write a file in full, relative to the repository root. Creates parent directories.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: { path: { type: "string" }, contents: { type: "string" } },
      required: ["path", "contents"],
      additionalProperties: false,
    },
  },
  {
    name: "str_replace",
    description:
      "Replace one exact, unique occurrence of old_text with new_text in a file. Prefer this over write_file for edits to existing files.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_text: { type: "string" },
        new_text: { type: "string" },
      },
      required: ["path", "old_text", "new_text"],
      additionalProperties: false,
    },
  },
  {
    name: "update_plan",
    description:
      "Share your plan for this ticket and keep it current. Call it before you change anything, with every step you intend to take, and again whenever a step starts or finishes. The person watching the board sees it.",
    input_schema: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: {
              step: { type: "string" },
              status: { type: "string", enum: ["pending", "in_progress", "done"] },
            },
            required: ["step", "status"],
            additionalProperties: false,
          },
        },
      },
      required: ["steps"],
      additionalProperties: false,
    },
    strict: true,
  },
];

/** For working beside the agents on the repository's other tickets. */
const TEAM_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: "share_note",
    description:
      "Tell the agents working on this repository's other tickets something they may rely on: an export you renamed, moved or removed, a signature or shared type you changed, a trap in the build. A sentence or two. They see it between their turns.",
    input_schema: {
      type: "object",
      properties: { note: { type: "string" } },
      required: ["note"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "rate_note",
    description:
      "Say whether a note another agent shared, numbered [note N], held up. helped: it saved you effort, so later agents are told it too. outdated: the code no longer matches it, so it stops being handed out. Only for a note you checked against the code.",
    input_schema: {
      type: "object",
      properties: {
        note: { type: "integer", description: "N from [note N]." },
        verdict: { type: "string", enum: ["helped", "outdated"] },
      },
      required: ["note", "verdict"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "explore",
    description:
      "Ask a helper agent a question about this repository: where something is defined or used, how a pattern is done across files, what calls a function. It searches and reads on a cheaper model and returns only its answer, so that reading stays out of your conversation. Use it for questions that need a broad search; read a file yourself before you edit it. Several explore calls in one turn run at the same time.",
    input_schema: {
      type: "object",
      properties: { question: { type: "string" } },
      required: ["question"],
      additionalProperties: false,
    },
    strict: true,
  },
];

/** What the helper behind explore can do: look, and nothing else. */
const LOOK_TOOLS: Anthropic.Beta.BetaTool[] = [
  WORK_TOOLS.find((t) => t.name === "read_file")!,
  {
    name: "list_files",
    description: "List the repository's files, under a directory if one is given.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "search",
    description:
      "Search the repository's files for an extended regular expression, under a directory if one is given. Returns matching lines with their paths and line numbers.",
    input_schema: {
      type: "object",
      properties: { pattern: { type: "string" }, path: { type: "string" } },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
];

const FOR_YOU = {
  type: "array",
  items: { type: "string" },
  description:
    "Steps outside the repository the person has to take themselves, one instruction each. Empty when there are none.",
};

const FOLLOW_UPS = {
  type: "array",
  items: {
    type: "object",
    properties: {
      title: { type: "string" },
      why: { type: "string", description: "What the work is and why it was left out of this ticket." },
      points: { type: ["integer", "null"], description: "The estimate: 1, 2, 3, 5, 8 or 13." },
      need: {
        type: "string",
        enum: ["needed", "nice"],
        description:
          "\"needed\" when the ticket's acceptance criteria are not met without this work, or you found a real defect you are not sending back. \"nice\" for everything else.",
      },
      scope: {
        type: "array",
        items: { type: "string" },
        description:
          "The files or directories the work is in, as repository paths. For a failing test, include the test's own file. Empty when you cannot tell.",
      },
      done: { type: "string", description: "One sentence saying when the work is done, to be its ticket's acceptance criterion. Empty when you cannot tell." },
    },
    required: ["title", "why", "points", "need", "scope", "done"],
    additionalProperties: false,
  },
  description:
    "Work this ticket uncovered that is not its own: a criterion too big for its estimate, or one that waits on other tickets. The person may add each as its own ticket. Empty when there is none.",
};

const RUBRIC_FIXES = {
  type: "array",
  items: {
    type: "object",
    properties: {
      sentinel: { type: "string", description: "The Sentinel's roster id." },
      check: { type: "string", description: "The check's id in its rubric, such as \"5b\"." },
      problem: { type: "string", description: "What is wrong with the check." },
      suggestion: { type: "string", description: "The change you suggest to its wording." },
    },
    required: ["sentinel", "check", "problem", "suggestion"],
    additionalProperties: false,
  },
  description:
    "A rubric check that is impossible to meet, names the wrong file or is outdated. Only the person can approve a change to it. Empty when there is none.",
};

const BLOCKED = {
  type: ["string", "null"],
  description:
    "Only when you cannot finish without something only the person can give that is not an answer, such as a credential or access: what it is and why. Null otherwise.",
};

const QUESTION = {
  type: ["string", "null"],
  description:
    "A question for the person, when the work cannot go on well without their answer: a choice between behaviours, what matters more, whether a follow-up is wanted, or a real doubt that the work still does what was asked. The PM reads it first and answers at once when the answer is clear, so a real doubt is cheap to ask and a wrong guess is not. In plain words, one or two sentences, with why it matters. The ticket waits for the answer and you are started again with it. Null when you can decide well yourself.",
};

/** How each role ends its run. */
const FINISH: Record<LoopInput["role"], Anthropic.Beta.BetaTool> = {
  coder: {
    name: "finish",
    description:
      "Call this once the change is complete and verified, or once you have confirmed the ticket was already done. Ends the run.",
    input_schema: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description:
            "One line for the card and the pull request's title: what changed, about 70 characters at most. No ticket key, no issue number, and not a paragraph.",
        },
        detail: { type: "string" },
        verified_with: { type: ["string", "null"] },
        already_done: {
          type: "boolean",
          description:
            "True only when the repository already met every acceptance criterion and you changed nothing.",
        },
        for_you: FOR_YOU,
        follow_ups: FOLLOW_UPS,
        rubric_fixes: RUBRIC_FIXES,
        blocked_reason: BLOCKED,
        question: QUESTION,
      },
      required: ["summary", "detail", "verified_with", "already_done", "for_you", "follow_ups", "rubric_fixes", "blocked_reason", "question"],
      additionalProperties: false,
    },
    strict: true,
  },
  reviewer: {
    name: "finish",
    description:
      "Call this once you have approved the pull request, fixed it and verified the fix, or decided to send it back. Ends the run.",
    input_schema: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description:
            "One line for the card and, when the review fixes something, the pull request title: about 70 characters at most. No ticket key, no issue number, and not a paragraph.",
        },
        detail: {
          type: "string",
          description: "Your review, criterion by criterion, and what you fixed if you fixed anything.",
        },
        verified_with: { type: ["string", "null"] },
        send_back: {
          type: ["string", "null"],
          description:
            "To send the ticket back to the Coder Agent: what is wrong and what to do about it. Change nothing when you send it back. Null to approve or fix.",
        },
        blocked_by_fix: {
          type: ["object", "null"],
          description:
            "Red CI this ticket's change did not cause (a check failing in code it does not touch): the ticket waits on a fix of its own. Change nothing. Null otherwise.",
          properties: {
            cause: { type: "string", description: "Why the check fails and why the change is not the reason." },
            check: { type: "string", description: "The failing check, such as the test's name." },
            assertion: {
              type: "string",
              description: "The failing assertion as the check's log shows it, with its file:line, such as `expect(handle.deadlineNudge).toBe(true)` (OverlayServiceTest.kt:88).",
            },
            bug: {
              type: "object",
              description: "The bug ticket that fixes it.",
              properties: {
                title: { type: "string" },
                story: { type: "string", description: "What is broken and what done looks like." },
                scope: { type: "array", items: { type: "string" }, description: "The files the fix is expected to touch." },
              },
              required: ["title", "story", "scope"],
              additionalProperties: false,
            },
          },
          required: ["cause", "check", "assertion", "bug"],
          additionalProperties: false,
        },
        for_you: FOR_YOU,
        follow_ups: FOLLOW_UPS,
        rubric_fixes: RUBRIC_FIXES,
        blocked_reason: BLOCKED,
        question: QUESTION,
      },
      required: ["summary", "detail", "verified_with", "send_back", "blocked_by_fix", "for_you", "follow_ups", "rubric_fixes", "blocked_reason", "question"],
      additionalProperties: false,
    },
    strict: true,
  },
  explorer: {
    name: "finish",
    description: "Call this with your answer. Ends the run.",
    input_schema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "The answer in one line." },
        detail: { type: "string", description: "The answer: paths, line numbers and the lines that matter." },
      },
      required: ["summary", "detail"],
      additionalProperties: false,
    },
    strict: true,
  },
};

function toolsFor(role: LoopInput["role"]): Anthropic.Beta.BetaTool[] {
  if (role === "explorer") return [...LOOK_TOOLS, FINISH.explorer];
  return [...WORK_TOOLS, ...TEAM_TOOLS, FINISH[role]];
}

interface LoopInput {
  ctx: AgentContext;
  workspace: Workspace;
  ticketId: string;
  /** An explorer is the read-only helper a coder or reviewer asks with explore. */
  role: "coder" | "reviewer" | "explorer";
  system: string;
  prompt: string;
  /**
   * How many turns this run gets. Unset is the in-process default, forty; a
   * job's loop is handed the ceiling its time budget is worth.
   */
  maxTurns?: number;
  /** Which provider, model and key; unset runs the built-in Claude coder. */
  provider?: ProviderId;
  model?: string;
  apiKey?: string | null;
}

/** A tool call, whichever provider asked for it. */
interface LoopCall {
  id: string;
  name: string;
  input: unknown;
}

interface Turn {
  calls: LoopCall[];
  /** What the model thought and said this turn, besides its tool calls. */
  thoughts: Array<{ kind: "thinking" | "text"; text: string }>;
  stop: "done" | "refusal" | "max_tokens";
  usage: Usage;
}

/** Thrown for a turn worth simply asking again, e.g. a garbled tool input. */
class RetryTurn extends Error {}

/**
 * One provider's side of the conversation. The loop drives it with plain
 * tool calls and results; the conversation keeps its own wire format,
 * which matters for Claude, whose thinking blocks must go back unchanged.
 */
interface Conversation {
  next(): Promise<Turn>;
  toolResults(results: Array<{ id: string; content: string; isError: boolean }>): void;
  say(text: string): void;
  /**
   * Adds a person's words to the turn about to be sent. For Claude they join
   * the tool results' message: two user messages in a row are refused.
   */
  note(text: string): void;
  /**
   * Replaces the transcript with the opening prompt plus `summary`, dropping
   * the tool calls, outputs and thinking that accumulated before it. Used when
   * the transcript grows past a ceiling, so the run keeps working instead of
   * re-sending everything and tripping the token budget.
   */
  compact(summary: string): void;
  /**
   * Swaps the tool results named for the text given, leaving the calls that
   * produced them, and everything the model said, as they were.
   */
  mask(notes: ReadonlyMap<string, string>): void;
}

function addUsage(a: Usage, b: Usage): Usage {
  return {
    model: a.model,
    tokensIn: a.tokensIn + b.tokensIn,
    tokensOut: a.tokensOut + b.tokensOut,
    costTokensIn: (a.costTokensIn ?? a.tokensIn) + (b.costTokensIn ?? b.tokensIn),
    costCents: a.costCents + b.costCents,
  };
}

function usageFrom(
  model: string,
  tokensIn: number,
  tokensOut: number,
  provider?: ProviderId | null,
  costTokensIn = tokensIn,
): Usage {
  return {
    model,
    tokensIn,
    tokensOut,
    costTokensIn,
    costCents: estimateCostCents(model, costTokensIn, tokensOut, provider),
  };
}

function claudeConversation(input: LoopInput, model: string): Conversation {
  const shape = requestShape(model, {
    // The ticket's size when effort follows story points; medium otherwise.
    effort: input.ctx.budget?.effort ?? "medium",
    taskBudgetTokens: advisoryTokens(input.ctx.budget?.tokens.value),
  });
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    { role: "user", content: input.prompt },
  ];
  return {
    async next() {
      let message: Anthropic.Beta.BetaMessage;
      try {
        const stream = anthropicClient(input.apiKey).beta.messages.stream({
          model,
          max_tokens: 64_000,
          system: cachedSystem(input.system),
          ...(shape.thinking ? { thinking: shape.thinking } : {}),
          ...(shape.fallbacks ? { fallbacks: shape.fallbacks } : {}),
          output_config: shape.outputConfig,
          betas: shape.betas,
          tools: toolsFor(input.role),
          messages: cachedToHere(messages),
        });
        message = await stream.finalMessage();
      } catch (e) {
        // Eager input streaming hands validation to us, so an unparseable
        // tool input is a turn to re-issue rather than a run to fail. API
        // errors are not: those are real.
        if (!(e instanceof Anthropic.APIError)) throw new RetryTurn(describeError(e));
        throw new Error(describeError(e));
      }
      messages.push({ role: "assistant", content: message.content });
      return {
        thoughts: message.content.flatMap((b): Turn["thoughts"] =>
          b.type === "thinking" && b.thinking.trim()
            ? [{ kind: "thinking" as const, text: b.thinking }]
            : b.type === "text" && b.text.trim()
              ? [{ kind: "text" as const, text: b.text }]
              : [],
        ),
        calls: message.content
          .filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use")
          .map((b) => ({ id: b.id, name: b.name, input: b.input })),
        stop:
          message.stop_reason === "refusal"
            ? "refusal"
            : message.stop_reason === "max_tokens"
              ? "max_tokens"
              : "done",
        usage: (() => {
          const { tokensIn, costTokensIn } = billedInputTokens(message.usage);
          return usageFrom(model, tokensIn, message.usage.output_tokens, input.provider, costTokensIn);
        })(),
      };
    },
    toolResults(results) {
      messages.push({
        role: "user",
        content: results.map((r) => ({
          type: "tool_result" as const,
          tool_use_id: r.id,
          is_error: r.isError,
          content: r.content,
        })),
      });
    },
    say(text) {
      messages.push({ role: "user", content: text });
    },
    note(text) {
      const last = messages.at(-1);
      if (last?.role === "user" && Array.isArray(last.content)) {
        last.content.push({ type: "text", text });
      } else {
        messages.push({ role: "user", content: text });
      }
    },
    compact(summary) {
      // The opening prompt and the summary become one user turn: two user
      // messages in a row are refused.
      messages.length = 0;
      messages.push({ role: "user", content: `${input.prompt}\n\n${summary}` });
    },
    mask(notes) {
      for (const m of messages) {
        if (m.role !== "user" || !Array.isArray(m.content)) continue;
        for (const block of m.content) {
          const note = block.type === "tool_result" ? notes.get(block.tool_use_id) : undefined;
          if (note !== undefined) (block as { content: unknown }).content = note;
        }
      }
    },
  };
}

/** The same tools, in OpenAI's function format. */
function openAiTools(role: LoopInput["role"]): ToolSpec[] {
  return toolsFor(role).map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description ?? "", parameters: t.input_schema },
  }));
}

function openAiConversation(
  input: LoopInput,
  info: ProviderInfo,
  model: string,
  apiKey: string,
): Conversation {
  const messages: ChatMessage[] = [
    { role: "system", content: input.system },
    { role: "user", content: input.prompt },
  ];
  let advertised: Promise<ModelInfo | undefined> | undefined;
  return {
    async next() {
      advertised ??= advertisedModel(info, apiKey, model, input.ctx.signal);
      const modelInfo = await advertised;
      // The budget can run out while the model list is fetched; do not start a reply after it.
      input.ctx.signal?.throwIfAborted();
      const result = await chat(info, apiKey, {
        model,
        messages,
        tools: openAiTools(input.role),
        // The helper answers a question, the way a chat does.
        ...reasoningFor(info, input.role === "explorer" ? "chat" : input.role, modelInfo, input.ctx.budget?.effort),
        signal: input.ctx.signal,
      }).catch((e: unknown) => {
        throw new Error(e instanceof Error ? e.message : String(e));
      });
      // The provider's whole message goes back, reasoning included: DeepSeek
      // rejects the next turn when a tool turn's reasoning is missing.
      messages.push(result.message);
      return {
        thoughts: [
          ...(result.message.reasoning_content?.trim()
            ? [{ kind: "thinking" as const, text: result.message.reasoning_content }]
            : []),
          ...(result.message.content?.trim()
            ? [{ kind: "text" as const, text: result.message.content }]
            : []),
        ],
        calls: (result.message.tool_calls ?? []).map((c) => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(c.function.arguments || "{}");
          } catch {
            // Garbled arguments fail the tool's own validation, which tells
            // the model exactly what to fix.
            parsed = { unparseable: c.function.arguments };
          }
          return { id: c.id, name: c.function.name, input: parsed };
        }),
        stop: result.finishReason === "length" ? "max_tokens" : "done",
        usage: usageFrom(model, result.tokensIn, result.tokensOut, info.id, result.costTokensIn),
      };
    },
    toolResults(results) {
      for (const r of results) {
        messages.push({
          role: "tool",
          tool_call_id: r.id,
          content: r.isError ? `Error: ${r.content}` : r.content,
        });
      }
    },
    say(text) {
      messages.push({ role: "user", content: text });
    },
    note(text) {
      messages.push({ role: "user", content: text });
    },
    compact(summary) {
      messages.length = 1; // keep the system prompt
      messages.push({ role: "user", content: `${input.prompt}\n\n${summary}` });
    },
    mask(notes) {
      for (const m of messages) {
        const note = m.role === "tool" && m.tool_call_id ? notes.get(m.tool_call_id) : undefined;
        if (note !== undefined) m.content = note;
      }
    },
  };
}

/** What the agent reported. A reviewer's `sendBack` is null for a coder. */
export type LoopResult = CodeChange & { sendBack: string | null; blockedByFix?: BlockedByFix | null };

/**
 * Runs the loop until the agent calls `finish`, the budget stops it, or it
 * runs out of turns. Returns what the agent changed; committing and pushing
 * are the pipeline's job, because they are policy and this is mechanism.
 */
export async function runCodingLoop(
  input: LoopInput,
): Promise<AgentOutcome<LoopResult>> {
  const { ctx, workspace, role, ticketId } = input;
  const info = provider(input.provider ?? "anthropic")!;
  const model = input.model ?? CODER_MODEL;
  const minutes = ctx.budget?.minutes.value;
  const maxTurns = Math.max(
    1,
    Math.round(input.maxTurns ?? (minutes ? turnCeiling(minutes * 60_000) : MAX_TURNS)),
  );
  const startedAt = ctx.startedAt ?? Date.now();
  let total: Usage = { model, tokensIn: 0, tokensOut: 0, costCents: 0 };
  let retries = 0;
  /** The plan as the agent last sent it: the board's progress while it works. */
  let plan: PlanStep[] = [];
  /** The turn the plan last moved, or was last asked about. */
  let planTurn = 0;
  /** The first turn's input tokens: the prompt, tools and system, sent every turn. */
  let baselineIn: number | null = null;
  /** Paths written or edited, kept in the summary when the transcript is compacted. */
  const changedFiles = new Set<string>();
  /** Every tool result sent since the last compaction, for observation masking. */
  let observations: Observation[] = [];

  const fail = (error: string, blocked = false): AgentOutcome<LoopResult> => ({
    ok: false,
    error,
    blocked,
    usage: total,
  });

  const briefed =
    role === "explorer" ? input : { ...input, system: `${input.system.trim()}\n\n${PLANNING_RULES}` };
  let conversation: Conversation;
  if (info.kind === "anthropic") {
    conversation = claudeConversation(briefed, model);
  } else {
    if (!input.apiKey) return fail(`This agent has no ${info.label} API key. Edit it and add one.`, true);
    conversation = openAiConversation(briefed, info, model, input.apiKey);
  }

  const progress = (label: string, iteration: number) => {
    ctx.emit({
      type: "run.progress",
      runId: ctx.runId,
      ticketId,
      // The helper's ctx shows nothing, but the event still names a role.
      role: role === "explorer" ? "coder" : role,
      label,
      // The plan is the progress once there is one, exactly as it is for a CLI
      // agent's run; the turn ceiling is the bar before the first plan lands.
      fraction: planFraction(plan) ?? Math.min(iteration / maxTurns, 0.95),
    });
  };

  // Said before the first model call, not after the first tool call: a turn
  // carries the whole brief and every tool, and a model that thinks takes a
  // while over it. A run that says nothing for its first minute reads as
  // stuck — in a job especially, where there is nothing else to look at.
  progress(role === "reviewer" ? "Reading the pull request" : "Reading the ticket and the repository", 1);

  for (let iteration = 1; iteration <= maxTurns; iteration++) {
    if (ctx.signal.aborted) {
      const { reason } = ctx.signal;
      return fail(
        reason instanceof Error ? reason.message : "Run stopped before the change was finished.",
        true,
      );
    }

    // The run's own limits, between turns: a turn already under way is not
    // cut short, and the next one is not begun past a limit.
    const { budget } = ctx;
    if (budget?.tokens.value != null && budgetTokens(total) >= budget.tokens.value) {
      return fail(tokenLimitNote(budget, budgetTokens(total)), true);
    }
    if (budget?.minutes.value != null && Date.now() - startedAt >= budget.minutes.value * 60_000) {
      return fail(timeLimitNote(budget), true);
    }

    let turn: Turn;
    try {
      turn = await conversation.next();
      retries = 0;
    } catch (e) {
      if (e instanceof RetryTurn && retries++ < 2) continue;
      return fail(e instanceof Error ? e.message : String(e));
    }

    total = addUsage(total, turn.usage);
    await ctx.charge?.(turn.usage);

    for (const thought of turn.thoughts) {
      ctx.emit({
        type: "run.thought",
        runId: ctx.runId,
        ticketId,
        kind: thought.kind,
        text: truncate(thought.text.trim(), MAX_THOUGHT),
      });
    }

    if (turn.stop === "refusal") {
      return fail("The model declined to work on this ticket.", true);
    }
    if (turn.stop === "max_tokens") {
      return fail("The agent's turn was cut off before it finished.");
    }

    if (turn.calls.length === 0) {
      // Ended its turn without finishing. One nudge, then give up: a model
      // that cannot say what it did probably did not do it.
      if (iteration >= maxTurns - 1) break;
      conversation.say(
        "Call finish with a summary once the change is complete, or keep working if it is not.",
      );
      continue;
    }

    const results: Array<{ id: string; content: string; isError: boolean }> = [];

    // Reads and questions change nothing, so the ones before this turn's
    // first command or edit run together; anything after that waits its
    // turn, since it may need to see the change. Neither ever rejects.
    const look = (call: LoopCall) =>
      call.name === "explore" ? explore(call, input) : runTool(call, workspace, ctx);
    const prefetched = new Map<string, Promise<ToolOutcome>>();
    for (const call of turn.calls) {
      if (call.name === "bash" || call.name === "write_file" || call.name === "str_replace") break;
      if (call.name === "read_file" || call.name === "explore") prefetched.set(call.id, look(call));
    }

    // One diff per file per turn, not one per edit: each is a git process.
    const edited = new Set<string>();
    const flushDiffs = async () => {
      for (const path of edited) await emitDiff(workspace, ctx, path);
      edited.clear();
    };

    for (const call of turn.calls) {
      if (call.name === "finish") {
        await flushDiffs();
        const parsed = finishInput.safeParse(call.input);
        if (parsed.success) {
          const blocked = parsed.data.blocked_reason?.trim();
          if (blocked) return fail(blocked, true);
          const question = parsed.data.question?.trim();
          if (question && role !== "explorer") {
            return fail(questionReason(role === "reviewer" ? "The Reviewer Agent" : "The Coder Agent", [{ question, why: "" }]), true);
          }
          progress(role === "reviewer" ? "Review complete" : "Change complete", maxTurns);
          return {
            ok: true,
            value: {
              summary: parsed.data.summary,
              detail: parsed.data.detail,
              verifiedWith: parsed.data.verified_with ?? null,
              alreadyDone: parsed.data.already_done ?? false,
              handoff: checkHandoff(parsed.data.for_you),
              followUps: checkFollowUps(parsed.data.follow_ups),
              rubricFixes: checkRubricFixFlags(parsed.data.rubric_fixes),
              sendBack: parsed.data.send_back?.trim() || null,
              blockedByFix: role === "reviewer" ? (parsed.data.blocked_by_fix ?? null) : null,
            },
            usage: total,
          };
        }
        results.push({
          id: call.id,
          isError: true,
          content: `finish was malformed: ${parsed.error.issues[0]?.message}`,
        });
        continue;
      }

      // The helper looks and nothing else, whatever tool it names.
      if (role === "explorer" && !LOOK_TOOLS.some((t) => t.name === call.name)) {
        results.push({ id: call.id, isError: true, content: `${call.name} is not available to you.` });
        continue;
      }

      if (call.name === "update_plan") {
        const steps = checkPlan(call.input);
        if (steps) {
          const stamped = steps.map((s): PlanStep => ({ ...s, role: role === "reviewer" ? "reviewer" : "coder" }));
          plan = stamped;
          planTurn = iteration;
          ctx.emit({ type: "ticket.plan", ticketId, steps: stamped });
          // In the feed and the job log as well as the plan itself: without
          // this a plan update is invisible, and a plan that stopped moving
          // is the only sign a run has lost its way that is not a tool call.
          progress(`Plan: ${planLine(steps)}`, iteration);
        }
        results.push({
          id: call.id,
          isError: !steps,
          content: steps
            ? "Plan updated."
            : `update_plan needs 1 to ${MAX_PLAN_STEPS} steps, each with a step and a status.`,
        });
        continue;
      }

      if (call.name === "share_note") {
        const parsed = shareInput.safeParse(call.input);
        if (parsed.success) {
          const note = parsed.data.note.slice(0, MAX_SHARED_NOTE);
          ctx.emit({ type: "repo.note", ticketId, text: note });
          progress(`Shared with the other agents: ${note}`.slice(0, 200), iteration);
        }
        results.push({
          id: call.id,
          isError: !parsed.success,
          content: parsed.success
            ? "Shared with the agents on this repository's other tickets."
            : "share_note needs a note.",
        });
        continue;
      }

      if (call.name === "rate_note") {
        const parsed = rateInput.safeParse(call.input);
        if (parsed.success) {
          ctx.emit({ type: "repo.note.rated", ticketId, noteSeq: parsed.data.note, verdict: parsed.data.verdict });
        }
        results.push({
          id: call.id,
          isError: !parsed.success,
          content: parsed.success ? "Noted." : "rate_note needs a note number and a verdict of helped or outdated.",
        });
        continue;
      }

      const outcome = await (prefetched.get(call.id) ?? look(call));
      // The helper's turns were charged as they ran; the run's total carries them.
      if (outcome.usage) total = addUsage(total, outcome.usage);
      progress(outcome.label, iteration);
      results.push({ id: call.id, isError: outcome.isError, content: truncate(outcome.content) });
      if (call.name === "write_file" || call.name === "str_replace") {
        const path = (call.input as { path?: unknown } | null)?.path;
        if (typeof path === "string") {
          changedFiles.add(path);
          if (!outcome.isError) edited.add(path);
        }
      }
    }

    await flushDiffs();
    conversation.toolResults(results);
    for (const r of results) {
      const tool = turn.calls.find((c) => c.id === r.id)?.name ?? "tool";
      observations.push({ id: r.id, tool, turn: iteration, size: r.content.length, masked: false });
    }

    // Outputs the agent has moved past are cleared in one batch once enough
    // has piled up, so every later turn re-sends less and compaction, which
    // drops everything, comes later or not at all.
    const moved = staleObservations(observations, iteration);
    if (moved.length > 0) {
      conversation.mask(new Map(moved.map((o) => [o.id, maskedNote(o)])));
      for (const o of moved) o.masked = true;
    }

    // The person watching can stop the run or steer it between turns.
    const heard = await ctx.interrupts?.().catch(() => null);
    if (heard?.stopped) return fail(heard.stopped, true);
    for (const note of heard?.notes ?? []) {
      conversation.note(
        `A note from the person watching this ticket. Take it into account from here on:\n\n${note}`,
      );
    }
    if (heard?.shared?.length) {
      conversation.note(`${SHARED_NOTES_INTRO}\n\n${heard.shared.map((n) => `- ${n}`).join("\n")}`);
    }

    // A plan that stopped moving is how the person watching tells a slow run
    // from a stuck one, and a model deep in its work forgets it. Asked as a
    // fact about the board, not as the rule it already has.
    const stale = iteration - planTurn;
    if (role !== "explorer" && stale >= PLAN_NUDGE_TURNS) {
      planTurn = iteration;
      conversation.note(planNudge(plan, stale));
    }

    // A transcript that has grown far past its opening prompt is compacted
    // here, so the run keeps working instead of re-sending everything and
    // tripping the token ceiling. Growth is measured on the last turn's input
    // tokens, which is the transcript exactly as it was sent.
    const grown = baselineIn === null ? 0 : turn.usage.tokensIn - baselineIn;
    if (baselineIn === null) {
      baselineIn = turn.usage.tokensIn;
    } else if (grown > compactThreshold(ctx.budget?.tokens.value)) {
      progress("Compacting the conversation to stay within budget", iteration);
      conversation.compact(compactionSummary(plan, changedFiles, iteration));
      observations = [];
      baselineIn = null;
    }
  }

  return fail(
    `The agent did not converge in ${maxTurns} turn${maxTurns === 1 ? "" : "s"}. This needs a human.`,
    true,
  );
}

interface ToolOutcome {
  content: string;
  isError: boolean;
  label: string;
  /** What a tool that calls a model used: explore's helper. */
  usage?: Usage;
}

/**
 * A question answered by a helper agent: its own short loop, on the same
 * provider and key, read-only, and on a cheaper model where Formic knows
 * one. Only the answer comes back, so the searching and reading behind it
 * never enter the asking agent's conversation, which every later turn
 * re-sends.
 */
async function explore(call: LoopCall, input: LoopInput): Promise<ToolOutcome> {
  const parsed = exploreInput.safeParse(call.input);
  if (!parsed.success) return invalid(parsed.error.issues[0]?.message, "explore");
  const { question } = parsed.data;
  const label = `Asked a helper: ${question.slice(0, 60)}`;
  const { ctx } = input;
  const info = provider(input.provider ?? "anthropic");
  const model = info?.kind === "anthropic" ? HELPER_MODEL : (input.model ?? CODER_MODEL);
  const outcome = await runCodingLoop({
    ...input,
    role: "explorer",
    system: EXPLORER_BRIEF,
    prompt: question,
    model,
    maxTurns: EXPLORE_TURNS,
    ctx: {
      runId: ctx.runId,
      projectId: ctx.projectId,
      signal: ctx.signal,
      // Its turns count against the run's budget as they happen; what it
      // thinks and reads is not the board's to show.
      charge: ctx.charge,
      emit: () => {},
      startedAt: ctx.startedAt,
      budget: {
        minutes: ctx.budget?.minutes ?? { value: null, requested: null, clamp: null },
        tokens: { value: EXPLORE_TOKENS, requested: null, clamp: null },
        attempts: { value: null, requested: null, clamp: null },
        maxCents: null,
        effort: "low",
        enforcement: { minutes: "between-turns", tokens: "between-turns", attempts: "between-turns" },
      },
    },
  }).catch(
    (e: unknown): AgentOutcome<LoopResult> => ({
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      blocked: false,
      usage: { model, tokensIn: 0, tokensOut: 0, costCents: 0 },
    }),
  );
  return outcome.ok
    ? { content: outcome.value.detail, isError: false, label, usage: outcome.usage }
    : {
        content: `The helper could not answer: ${outcome.error} Search and read it yourself.`,
        isError: true,
        label,
        usage: outcome.usage,
      };
}

/** A value as one shell word. */
function shellWord(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** At most this many lines of a listing or a search come back. */
const MAX_LOOK_LINES = 300;

async function runTool(
  call: LoopCall,
  workspace: Workspace,
  ctx: AgentContext,
): Promise<ToolOutcome> {
  try {
    switch (call.name) {
      case "bash": {
        const parsed = bashInput.safeParse(call.input);
        if (!parsed.success) {
          return invalid(parsed.error.issues[0]?.message, "bash");
        }
        const log = commandLog(ctx);
        const result = await workspace
          .exec(parsed.data.command, {
            timeoutMs: (parsed.data.timeout_seconds ?? 300) * 1000,
            signal: ctx.signal,
            onStdout: (line) => log.line({ stream: "stdout", line }),
            onStderr: (line) => log.line({ stream: "stderr", line }),
          })
          .finally(() => log.end());
        const stdout = tidyOutput(result.stdout);
        const stderr = tidyOutput(result.stderr);
        const body = [
          `exit ${result.exitCode}${result.timedOut ? " (timed out)" : ""}`,
          stdout && `stdout:\n${stdout}`,
          stderr && `stderr:\n${stderr}`,
        ]
          .filter(Boolean)
          .join("\n");
        return {
          content: body,
          // A non-zero exit is information, not a tool failure. Marking it an
          // error would tell the model its command was malformed when in fact
          // the tests it just ran are red, which is the thing it needs to see.
          isError: false,
          label: `$ ${parsed.data.command.slice(0, 60)}`,
        };
      }

      case "read_file": {
        const parsed = readInput.safeParse(call.input);
        if (!parsed.success) {
          return invalid(parsed.error.issues[0]?.message, "read_file");
        }
        const { path, offset, limit } = parsed.data;
        const contents = await workspace.readFile(path);
        return {
          content: readWindow(contents, offset, limit),
          isError: false,
          label: offset || limit ? `Reading ${path} from line ${offset ?? 1}` : `Reading ${path}`,
        };
      }

      case "list_files":
      case "search": {
        const listed = call.name === "list_files";
        const parsed = listed ? listInput.safeParse(call.input) : searchInput.safeParse(call.input);
        if (!parsed.success) return invalid(parsed.error.issues[0]?.message, call.name);
        const under = parsed.data.path?.trim() ? ` -- ${shellWord(parsed.data.path.trim())}` : "";
        const command = listed
          ? `git ls-files --cached --others --exclude-standard${under}`
          : `git grep --untracked -n -I -E -e ${shellWord((parsed.data as { pattern: string }).pattern)}${under}`;
        const result = await workspace.exec(`${command} | head -n ${MAX_LOOK_LINES + 1}`, {
          timeoutMs: 60_000,
          signal: ctx.signal,
        });
        const lines = result.stdout.split("\n").filter(Boolean);
        const body =
          lines.length === 0
            ? listed
              ? "No files there."
              : "No matches."
            : lines.length > MAX_LOOK_LINES
              ? `${lines.slice(0, MAX_LOOK_LINES).join("\n")}\n[More than ${MAX_LOOK_LINES} lines: narrow it down.]`
              : lines.join("\n");
        return { content: body, isError: false, label: listed ? "Listing files" : "Searching" };
      }

      case "write_file": {
        const parsed = writeInput.safeParse(call.input);
        if (!parsed.success) {
          return invalid(parsed.error.issues[0]?.message, "write_file");
        }
        await workspace.writeFile(parsed.data.path, parsed.data.contents);
        return {
          content: `Wrote ${parsed.data.path}.${outsideNote(workspace, parsed.data.path)}`,
          isError: false,
          label: `Writing ${parsed.data.path}`,
        };
      }

      case "str_replace": {
        const parsed = replaceInput.safeParse(call.input);
        if (!parsed.success) {
          return invalid(parsed.error.issues[0]?.message, "str_replace");
        }
        const { path, old_text, new_text } = parsed.data;
        const before = await workspace.readFile(path);
        const first = before.indexOf(old_text);
        if (first === -1) {
          return {
            content: `old_text was not found in ${path}. Read the file and match it exactly.`,
            isError: true,
            label: `Editing ${path}`,
          };
        }
        if (before.indexOf(old_text, first + 1) !== -1) {
          return {
            content: `old_text appears more than once in ${path}. Include enough surrounding context to make it unique.`,
            isError: true,
            label: `Editing ${path}`,
          };
        }
        await workspace.writeFile(
          path,
          before.slice(0, first) + new_text + before.slice(first + old_text.length),
        );
        return { content: `Edited ${path}.${outsideNote(workspace, path)}`, isError: false, label: `Editing ${path}` };
      }

      default:
        return { content: `Unknown tool ${call.name}.`, isError: true, label: call.name };
    }
  } catch (e) {
    if (e instanceof ScopeError) {
      // The one error worth phrasing carefully: it is the mechanism behind
      // the concurrency claim, and the agent can recover from it.
      return { content: e.message, isError: true, label: "Scope violation" };
    }
    return {
      content: e instanceof Error ? e.message : String(e),
      isError: true,
      label: call.name,
    };
  }
}

/** What a write outside the ticket's file scope means, told as it happens. */
function outsideNote(workspace: Workspace, path: string): string {
  if (!workspace.outsideScope?.(path)) return "";
  return " It is outside this ticket's file scope. That is fine when the right change needs it: Formic adds it to the scope on its own. Where an equally good change fits inside the scope, prefer that.";
}

function invalid(detail: string | undefined, tool: string): ToolOutcome {
  return {
    content: `${tool} input was invalid: ${detail ?? "unknown field"}`,
    isError: true,
    label: tool,
  };
}

async function emitDiff(
  workspace: Workspace,
  ctx: AgentContext,
  path: string,
): Promise<void> {
  const patch = await workspace.diff(path).catch(() => "");
  if (!patch) return;
  ctx.emit({
    type: "run.diff",
    runId: ctx.runId,
    path,
    patch: truncate(patch, 8_000),
  });
}
