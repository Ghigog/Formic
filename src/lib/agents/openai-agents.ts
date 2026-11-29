import "server-only";

import { z } from "zod";
import { mockupSchema, type Mockup } from "@/lib/domain/mockup";
import { MAX_QUESTIONS, productQuestions, type AgentQuestion } from "@/lib/domain/question";
import type {
  AgentAttachment,
  AgentConfig,
  AgentContext,
  AgentOutcome,
  ArchitectAgent,
  CoderTask,
  DraftTicket,
  ExistingTicket,
  ProductAgent,
  ShowcaseAgent,
  Usage,
} from "./ports";
import { decompositionGuidance } from "./decomposition-guidance";
import { type Prd, prdSchema } from "@/lib/domain/entities";
import { ATTEMPT_DEFAULTS } from "@/lib/budget/budget-for";
import { estimateCostCents } from "@/lib/budget/limits";
import {
  ARCHITECT_BRIEF,
  PRODUCT_BRIEF,
  withMockupRule,
  type MockupRequest,
  SHOWCASE_BRIEF,
  withPlanningConventions,
  withProductConventions,
} from "./prompts";
import {
  checkDecomposition,
  decompositionSchema,
  ticketOrRerouteSchema,
  ticketSpecSchema,
  toDraftTicket,
} from "./decomposition";
import { type ChatMessage, chat, extractJson } from "@/lib/llm/openai-compat";
import { type ProviderInfo, provider } from "@/lib/llm/providers";
import { JUDGE_BRIEF, acceptVerdict, judgePrompt, scoutVerdictSchema, type ScoutCandidate, type ScoutVerdict } from "./judge";

/**
 * The Product, Architect and Showcase agents on any provider that speaks
 * OpenAI's format: Gemini, DeepSeek, OpenRouter, Groq, OpenAI itself.
 *
 * Same briefs and the same checks as the Claude versions. What differs is
 * how structure is asked for: not every model here supports a schema, so
 * the schema goes in the prompt, JSON mode is requested where it exists,
 * and the answer is validated here either way.
 */

interface Resolved {
  info: ProviderInfo;
  model: string;
  apiKey: string;
}

function resolve(config: AgentConfig): Resolved | string {
  const info = provider(config.provider ?? "");
  if (!info || info.kind !== "openai") return "This agent's provider is not set up.";
  if (!config.model) return `This agent has no ${info.label} model. Edit it and pick one.`;
  if (!config.apiKey) return `This agent has no ${info.label} API key. Edit it and add one.`;
  return { info, model: config.model, apiKey: config.apiKey };
}

function usage(model: string, tokensIn: number, tokensOut: number, provider?: string | null, costTokensIn = tokensIn): Usage {
  return { model, tokensIn, tokensOut, costTokensIn, costCents: estimateCostCents(model, costTokensIn, tokensOut, provider) };
}

function add(a: Usage, b: Usage): Usage {
  return {
    model: a.model,
    tokensIn: a.tokensIn + b.tokensIn,
    tokensOut: a.tokensOut + b.tokensOut,
    costTokensIn: (a.costTokensIn ?? a.tokensIn) + (b.costTokensIn ?? b.tokensIn),
    costCents: a.costCents + b.costCents,
  };
}

/**
 * A user turn, with any attachments ahead of its text. OpenAI-format providers
 * take content as parts, so an image becomes a data-URL image part and a text
 * file its own text part. `ChatMessage.content` is typed as a string because
 * nothing here needed more before, so the object sent over the wire is the real
 * shape and the cast only gets past that type.
 */
function withAttachments(text: string, attachments: AgentAttachment[]): ChatMessage {
  const parts: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = [];
  for (const a of attachments) {
    if (a.kind === "image" && a.base64) {
      parts.push({ type: "image_url", image_url: { url: `data:${a.mimeType};base64,${a.base64}` } });
    } else if (a.kind === "file" && a.text) {
      parts.push({ type: "text", text: `Attached file "${a.filename}":\n\n${a.text}` });
    }
  }
  if (parts.length === 0) return { role: "user", content: text };
  parts.push({ type: "text", text });
  return { role: "user", content: parts as unknown as string };
}

function failure(model: string, error: string, blocked = false, used?: Usage): AgentOutcome<never> {
  return {
    ok: false,
    error,
    blocked,
    usage: used ?? { model, tokensIn: 0, tokensOut: 0, costCents: 0 },
  };
}

/** The brief, plus the exact shape the answer has to take. */
function jsonSystem(brief: string, schema: z.ZodType): string {
  return `${brief}

Respond with a single JSON object and nothing else, matching this JSON Schema:
${JSON.stringify(z.toJSONSchema(schema))}`;
}

/** Asks until the answer parses as `schema`, feeding each problem back. */
async function askForJson<T>(
  r: Resolved,
  ctx: AgentContext,
  messages: ChatMessage[],
  accept: (raw: unknown) => { ok: true; value: T } | { ok: false; correction: string },
  attempts: number,
  onAttempt?: (attempt: number) => void,
): Promise<{ ok: true; value: T; usage: Usage } | { ok: false; error: string; usage: Usage }> {
  let total = usage(r.model, 0, 0, r.info.id);
  let lastProblem = "";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (ctx.signal.aborted) return { ok: false, error: "Run stopped before it finished.", usage: total };
    onAttempt?.(attempt);
    let result;
    try {
      result = await chat(r.info, r.apiKey, {
        model: r.model,
        messages,
        json: true,
        signal: ctx.signal,
      });
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e), usage: total };
    }
    total = add(total, usage(r.model, result.tokensIn, result.tokensOut, r.info.id, result.costTokensIn));
    const text = result.message.content ?? "";

    let raw: unknown = null;
    try {
      raw = extractJson(text);
    } catch {
      // Handled as a correction below.
    }
    const checked = raw === null
      ? { ok: false as const, correction: "That was not a JSON object. Respond with only the JSON object." }
      : accept(raw);
    if (checked.ok) return { ok: true, value: checked.value, usage: total };

    lastProblem = checked.correction;
    messages.push({ role: "assistant", content: text }, { role: "user", content: checked.correction });
  }
  return { ok: false, error: lastProblem, usage: total };
}

const productPrdAnswer = z.object({
  title: z.string().describe("A short imperative Epic title, under 80 characters."),
  prd: prdSchema,
  questions: productQuestions.default([]),
  mockup: mockupSchema.optional(),
});

const productRerouteAnswer = z.object({
  kind: z.literal("reroute"),
  reason: z
    .string()
    .min(1)
    .describe("Why this belongs in To Do as one ticket instead of an Epic with a PRD."),
  ticket: ticketSpecSchema,
});

/** The PRD shape, unchanged so an existing answer still parses, or a reroute to To Do. */
export const productOutput = z.union([productRerouteAnswer, productPrdAnswer]);

export class OpenAiProductAgent implements ProductAgent {
  constructor(private readonly config: AgentConfig) {}

  async draftPrd(
    ctx: AgentContext,
    input: { epicId: string; rawRequest: string; attachments: AgentAttachment[]; mockupRequest?: MockupRequest },
  ): Promise<
    AgentOutcome<
      | { kind: "prd"; title: string; prd: Prd; questions?: AgentQuestion[]; mockup?: Mockup }
      | { kind: "reroute"; reason: string; ticket: DraftTicket }
    >
  > {
    const r = resolve(this.config);
    if (typeof r === "string") return failure(this.config.model ?? "", r, true);

    const result = await askForJson(
      r,
      ctx,
      [
        { role: "system", content: jsonSystem(withProductConventions(withMockupRule(this.config.brief ?? PRODUCT_BRIEF, input.mockupRequest)), productOutput) },
        withAttachments(`Raw feature request:\n\n${input.rawRequest}`, input.attachments),
      ],
      (raw) => {
        const parsed = productOutput.safeParse(raw);
        return parsed.success
          ? { ok: true, value: parsed.data }
          : {
              ok: false,
              correction: `That PRD does not match the schema: ${parsed.error.issues[0]?.path.join(".")}: ${parsed.error.issues[0]?.message}. Return the corrected JSON object.`,
            };
      },
      2,
    );
    ctx.emit({ type: "epic.prd", epicId: input.epicId, delta: "", done: true });

    if (!result.ok) {
      return failure(r.model, `The Product Agent returned a malformed PRD: ${result.error}`, false, result.usage);
    }
    if ("kind" in result.value) {
      return {
        ok: true,
        value: { kind: "reroute", reason: result.value.reason, ticket: toDraftTicket(result.value.ticket) },
        usage: result.usage,
      };
    }
    return {
      ok: true,
      value: { kind: "prd", ...result.value, questions: result.value.questions.slice(0, MAX_QUESTIONS) },
      usage: result.usage,
    };
  }
}

export class OpenAiArchitectAgent implements ArchitectAgent {
  constructor(private readonly config: AgentConfig) {}

  async decompose(
    ctx: AgentContext,
    input: {
      epicId: string;
      title: string;
      prd: Prd;
      repoTree: string[];
      existing?: ExistingTicket[];
      instructions?: string[];
      request?: string;
      maxAttempts?: number;
      mockupRequest?: MockupRequest;
    },
  ): Promise<AgentOutcome<DraftTicket[]> & { questions?: AgentQuestion[]; mockup?: Mockup }> {
    const maxAttempts = input.maxAttempts ?? ATTEMPT_DEFAULTS.decomposition;
    const r = resolve(this.config);
    if (typeof r === "string") return failure(this.config.model ?? "", r, true);

    const result = await askForJson(
      r,
      ctx,
      [
        {
          role: "system",
          content: jsonSystem(withPlanningConventions(withMockupRule(this.config.brief ?? ARCHITECT_BRIEF, input.mockupRequest)), decompositionSchema),
        },
        {
          role: "user",
          content: [
            `Epic: ${input.title}`,
            ...(input.request ? ["", "The person's request, in their own words. The PRD is your brief, but every explicit choice here is a requirement:", ...input.request.trim().split("\n").map((l) => `> ${l}`)] : []),
            "",
            "PRD:",
            JSON.stringify(input.prd, null, 2),
            "",
            "The repository's layout, each directory with its files:",
            input.repoTree.join("\n") || "(empty repository)",
            decompositionGuidance(input.existing, input.instructions),
          ].join("\n"),
        },
      ],
      (raw) => {
        const checked = checkDecomposition(raw);
        return checked.ok ? { ok: true, value: checked } : checked;
      },
      maxAttempts,
      (attempt) =>
        ctx.emit({
          type: "run.progress",
          runId: ctx.runId,
          ticketId: null,
          role: "architect",
          label: attempt === 1 ? "Decomposing epic" : `Correcting the graph (attempt ${attempt})`,
          fraction: attempt / maxAttempts,
        }),
    );

    if (!result.ok) {
      return failure(
        r.model,
        `The Architect Agent could not produce a valid dependency graph in ${maxAttempts} attempts. This Epic needs a human to split it.`,
        true,
        result.usage,
      );
    }
    return { ok: true, value: result.value.tickets, questions: result.value.questions, ...(result.value.mockup && { mockup: result.value.mockup }), usage: result.usage };
  }

  async draftTicket(
    ctx: AgentContext,
    input: { rawRequest: string; repoTree: string[]; attachments: AgentAttachment[] },
  ): Promise<
    AgentOutcome<{ kind: "ticket"; ticket: DraftTicket } | { kind: "reroute"; reason: string }>
  > {
    const r = resolve(this.config);
    if (typeof r === "string") return failure(this.config.model ?? "", r, true);

    const result = await askForJson(
      r,
      ctx,
      [
        {
          role: "system",
          content: jsonSystem(withPlanningConventions(this.config.brief ?? ARCHITECT_BRIEF), ticketOrRerouteSchema),
        },
        withAttachments(
          [
            "Raw feature request:",
            input.rawRequest,
            "",
            "The repository's layout, each directory with its files:",
            input.repoTree.join("\n") || "(empty repository)",
          ].join("\n"),
          input.attachments,
        ),
      ],
      (raw) => {
        const parsed = ticketOrRerouteSchema.safeParse(raw);
        return parsed.success
          ? { ok: true, value: parsed.data }
          : {
              ok: false,
              correction: `That answer does not match the schema: ${parsed.error.issues[0]?.path.join(".")}: ${parsed.error.issues[0]?.message}. Return the corrected JSON object: the whole ticket, or a reroute.`,
            };
      },
      2,
    );

    if (!result.ok) {
      return failure(r.model, `The Architect Agent returned a malformed ticket: ${result.error}`, false, result.usage);
    }
    if ("kind" in result.value) {
      return { ok: true, value: { kind: "reroute", reason: result.value.reason }, usage: result.usage };
    }
    return { ok: true, value: { kind: "ticket", ticket: toDraftTicket(result.value) }, usage: result.usage };
  }
}

export class OpenAiShowcaseAgent implements ShowcaseAgent {
  constructor(private readonly config: AgentConfig) {}

  async summarize(
    ctx: AgentContext,
    input: {
      epicId: string;
      title: string;
      prd: Prd | null;
      ticketSummaries: Array<{ key: string; title: string; summary: string }>;
    },
  ): Promise<AgentOutcome<string>> {
    const r = resolve(this.config);
    if (typeof r === "string") return failure(this.config.model ?? "", r, true);

    try {
      const result = await chat(r.info, r.apiKey, {
        model: r.model,
        signal: ctx.signal,
        messages: [
          { role: "system", content: this.config.brief ?? SHOWCASE_BRIEF },
          {
            role: "user",
            content: [
              `Epic: ${input.title}`,
              input.prd ? `\nOriginal intent: ${input.prd.summary}` : "",
              "",
              "Merged tickets:",
              ...input.ticketSummaries.map((t) => `- ${t.key} ${t.title}: ${t.summary}`),
            ].join("\n"),
          },
        ],
      });
      const used = usage(r.model, result.tokensIn, result.tokensOut, r.info.id, result.costTokensIn);
      const markdown = (result.message.content ?? "").trim();
      if (!markdown) return failure(r.model, "The showcase came back empty.", false, used);
      ctx.emit({ type: "epic.showcase", epicId: input.epicId, markdown });
      return { ok: true, value: markdown, usage: used };
    } catch (e) {
      return failure(r.model, e instanceof Error ? e.message : String(e));
    }
  }
}

/** The Reviewer Agent's pick among a ticket's scouts, on an OpenAI-format provider. */
export async function compareScoutsOnOpenAi(
  config: AgentConfig,
  ctx: AgentContext,
  input: { task: CoderTask; candidates: ScoutCandidate[] },
): Promise<AgentOutcome<ScoutVerdict>> {
  const r = resolve(config);
  if (typeof r === "string") return failure(config.model ?? "", r, true);
  const result = await askForJson(
    r,
    ctx,
    [
      { role: "system", content: jsonSystem(JUDGE_BRIEF, scoutVerdictSchema) },
      { role: "user", content: judgePrompt(input.task, input.candidates) },
    ],
    (raw) => {
      const verdict = acceptVerdict(raw, input.candidates);
      return typeof verdict === "string" ? { ok: false, correction: `${verdict} Return the corrected JSON object.` } : { ok: true, value: verdict };
    },
    2,
  );
  if (!result.ok) return failure(r.model, `The Reviewer Agent could not compare the scouts: ${result.error}`, false, result.usage);
  return { ok: true, value: result.value, usage: result.usage };
}
