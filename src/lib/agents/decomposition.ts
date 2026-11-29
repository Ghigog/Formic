import { z } from "zod";
import { MAX_QUESTIONS, productQuestions, type AgentQuestion } from "@/lib/domain/question";
import { BUG_SEVERITIES, STORY_POINTS, WORK_TYPES, fileScopeSchema, severityFor } from "@/lib/domain/entities";
import { mockupSchema, type Mockup } from "@/lib/domain/mockup";
import { validateDag } from "@/lib/domain/dag";
import { describeProblem, describeProblems } from "@/lib/domain/problems";
import { normalizeScope } from "@/lib/domain/scope";
import type { DraftTicket } from "./ports";

/**
 * What the Architect Agent must return, and the check it must pass, whichever
 * provider it runs on. The model is not trusted to get the graph right: a
 * failure goes back to it as a correction rather than onto the board.
 */

/**
 * The ticket template every agent writes to: a user story, requirements (the
 * how, when the approach is not already obvious), and acceptance criteria in
 * Gherkin. The story carries the what and the why, so there is no separate
 * context or description field. A schema rather than a suggestion in a
 * prompt, so every provider fills in every required part.
 */
export const ticketSpecSchema = z
  .object({
  key: z.string().describe('Short local key, e.g. "T-1", used only so dependsOn can refer to it. The code stores the ticket as EPIC-n-Tm.'),
  title: z.string(),
  userStory: z
    .object({
      as: z.string().min(1).describe('Who wants this, e.g. "a board owner".'),
      want: z.string().min(1).describe('What they would like to do, e.g. "export my board as CSV".'),
      soThat: z.string().min(1).describe('Why it matters to them, e.g. "I can report on it elsewhere".'),
    })
    .describe("As a <as>, I'd like to <want>, so that <soThat>."),
  requirements: z
    .array(z.string().min(1))
    .default([])
    .describe(
      "How: technical requirements, constraints and the approach to take. Leave empty when the acceptance criteria already make the approach obvious.",
    ),
  acceptanceCriteria: z
    .array(
      z.object({
        given: z.string().min(1),
        when: z.string().min(1),
        then: z.string().min(1),
      }),
    )
    .min(1)
    .describe("Gherkin scenarios: Given <context>, When <action>, Then <outcome>."),
  fileScope: fileScopeSchema,
  storyPoints: z
    .literal(STORY_POINTS)
    .describe(
      "The estimate in story points, on the Fibonacci scale: 1, 2, 3, 5, 8 or 13. Size the work rather than the change: the code a ticket must read before it can be written counts, so a ticket that has to learn the codebase first is not a 2.",
    ),
  dependsOn: z.array(z.string()),
  needsHuman: z
    .string()
    .optional()
    .describe(
      "Only for a ticket no coding agent can do, such as setting up an account, a manual test on production, or a decision: why it needs a person. Leave it out for every ticket an agent can do in the repository.",
    ),
  moveOnly: z
    .boolean()
    .optional()
    .describe("True only for a ticket that does nothing but move or rename files. Leave it out for every other ticket (false)."),
  type: z.enum(WORK_TYPES).describe("What kind of ticket this is: user_story, task, feature, bug or spike."),
  severity: z
    .enum(BUG_SEVERITIES)
    .optional()
    .describe("How bad the bug is: low, medium, high or critical. Required when type is bug; leave it out for every other type."),
  })
  .refine((t) => (t.type === "bug") === (t.severity !== undefined), {
    message: "severity is required when type is bug, and must be left out for any other type",
    path: ["severity"],
  });

export type TicketSpec = z.infer<typeof ticketSpecSchema>;

/** The type fields of a drafted ticket, as the repository stores them. A severity goes only with a bug. */
export function typeOf(t: Pick<DraftTicket, "workType" | "bugSeverity">) {
  return { workType: t.workType ?? null, bugSeverity: severityFor(t.workType, t.bugSeverity) };
}

/** One Gherkin scenario on one line, as tickets store acceptance criteria. */
export function gherkin(c: { given: string; when: string; then: string }): string {
  const clause = (s: string) => s.trim().replace(/^(given|when|then)\s+/i, "").replace(/[.\s]+$/, "");
  return `Given ${clause(c.given)}, when ${clause(c.when)}, then ${clause(c.then)}.`;
}

/**
 * A ticket as the board stores it: the user story, then the requirements
 * under a heading when there are any. It reads well in the GitHub issue, the
 * pull request and the coding agent's brief alike.
 */
export function toDraftTicket(spec: TicketSpec): DraftTicket {
  const { as, want, soThat } = spec.userStory;
  const description = [
    `**User story:** As ${/^(a|an|the)\s/i.test(as.trim()) ? as.trim() : `a ${as.trim()}`}, I'd like to ${want.trim()}, so that ${soThat.trim().replace(/\.$/, "")}.`,
    ...(spec.requirements.length
      ? ["", "### Requirements", ...spec.requirements.map((r) => `- ${r.trim()}`)]
      : []),
  ].join("\n");
  return {
    key: spec.key,
    title: spec.title,
    description,
    acceptanceCriteria: spec.acceptanceCriteria.map(gherkin),
    fileScope: normalizeScope(spec.fileScope),
    storyPoints: spec.storyPoints,
    dependsOn: spec.dependsOn,
    ...(spec.needsHuman?.trim() ? { needsHuman: spec.needsHuman.trim() } : {}),
    ...(spec.moveOnly ? { moveOnly: true } : {}),
    workType: spec.type,
    ...(spec.severity ? { bugSeverity: spec.severity } : {}),
  };
}

/**
 * A raw request that turns out to need a PRD and a breakdown rather than one
 * ticket. The Architect Agent answers this instead of a ticket, and the card
 * goes back to the Backlog for the Product Agent to scope properly. The
 * pipeline path that handles it is the same one the Product Agent's reroute
 * uses, so the two agree on the shape.
 */
export const ticketRerouteAnswer = z.object({
  kind: z.literal("reroute"),
  reason: z.string().min(1).describe("Why this needs a PRD and a breakdown, not one ticket."),
});

/**
 * What a draft from a raw request must be: the one ticket asked for, or a
 * reroute. The reroute comes first because a ticket spec has no `kind` field,
 * so nothing that is a ticket can match it, and nothing that is a reroute can
 * satisfy the ticket's required fields.
 */
export const ticketOrRerouteSchema = z.union([ticketRerouteAnswer, ticketSpecSchema]);

export const decompositionSchema = z.object({
  tickets: z.array(ticketSpecSchema).min(1).max(12),
  questions: productQuestions
    .describe(
      `Questions for the person, at most ${MAX_QUESTIONS}, when the PRD leaves open a choice that changes the design and neither it, their own words nor the code settles it, or when you doubt the plan covers what they asked. The PM reads them first and answers at once when the answer is clear. Empty otherwise. With any here, the tickets are your draft and the Epic waits for their answer.`,
    )
    .default([]),
  mockup: mockupSchema
    .optional()
    .describe(
      "Only when the person asked for a mockup of a visual choice: the one HTML file showing it. Leave it out otherwise; never build one unasked.",
    ),
});

export function checkDecomposition(
  raw: unknown,
): { ok: true; tickets: DraftTicket[]; questions: AgentQuestion[]; mockup?: Mockup } | { ok: false; correction: string } {
  const parsed = decompositionSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      correction: `That response could not be read as the required shape: ${parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}\n\nReturn the same decomposition in the required format.`,
    };
  }

  const tickets = parsed.data.tickets.map(toDraftTicket);
  const validation = validateDag(
    tickets.map((t) => ({ key: t.key, dependsOn: t.dependsOn, fileScope: t.fileScope })),
  );
  if (validation.ok) {
    return {
      ok: true,
      tickets,
      questions: parsed.data.questions.slice(0, MAX_QUESTIONS),
      ...(parsed.data.mockup ? { mockup: parsed.data.mockup } : {}),
    };
  }

  return {
    ok: false,
    correction: [
      "That decomposition is not safe to run. Problems:",
      "",
      describeProblems(validation.problems),
      "",
      "Return a corrected decomposition in the same format.",
    ].join("\n"),
  };
}

/**
 * What the Architect Agent returns when a person asks it to split a ticket
 * that is too large for one run. Like `checkDecomposition`, the graph is never
 * trusted: a failure goes back as a correction. Unlike it, a split may depend
 * on tickets already on the Epic, so `existingKeys` widens what a dependency
 * may name.
 */
export function checkSplit(
  tickets: DraftTicket[],
  existingKeys: ReadonlySet<string>,
): { ok: true } | { ok: false; correction: string } {
  const problems: string[] = [];

  // Keys must be unique among themselves, and must not collide with tickets
  // already on the Epic. Duplicates between children are reported by the DAG
  // check below; this only checks the children against what already exists.
  const seen = new Set<string>();
  for (const t of tickets) {
    seen.add(t.key);
    if (existingKeys.has(t.key)) {
      problems.push(`"${t.key}" is already a ticket on this Epic; give it a new key.`);
    }
  }

  // A dependency must name another split ticket or an existing Epic ticket.
  for (const t of tickets) {
    for (const dep of t.dependsOn) {
      if (!seen.has(dep) && !existingKeys.has(dep)) {
        problems.push(
          `"${t.key}" depends on "${dep}", which is neither one of the split tickets nor an existing ticket.`,
        );
      }
    }
  }

  // The children themselves must form a safe DAG: no duplicates, no
  // self-dependencies, no cycles, and disjoint scopes between tickets that
  // could run at the same time. Dependencies onto existing tickets are left
  // out here, because they serialize nothing between two children.
  const dag = validateDag(
    tickets.map((t) => ({
      key: t.key,
      dependsOn: t.dependsOn.filter((d) => seen.has(d)),
      fileScope: t.fileScope,
    })),
  );
  for (const problem of dag.problems) problems.push(describeProblem(problem));

  if (problems.length === 0) return { ok: true };
  return {
    ok: false,
    correction: [
      "That split is not safe to run. Problems:",
      "",
      ...problems.map((p) => `- ${p}`),
      "",
      "Return a corrected split in the same format.",
    ].join("\n"),
  };
}
