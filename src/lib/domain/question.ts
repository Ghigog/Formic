import { z } from "zod";

/**
 * A question an agent asks the person, and waits on. A card with one is
 * stalled like any other, and its reason says it is a question, so the board
 * gives it its own notice (neither a failure nor an alert) and the card's chat
 * takes the person's next message as the answer and picks the work back up.
 * See docs/plans/craft-and-direction.md.
 *
 * No server imports: the board renders questions and the agents ask them.
 */

/** The most an agent may ask at once. More reads as an interrogation, not an interview. */
export const MAX_QUESTIONS = 3;

export const agentQuestionSchema = z.object({
  question: z.string().min(1).describe("The question, in plain words the person can answer in a sentence."),
  why: z.string().describe("Why the answer changes what gets built, in one short line."),
  proposal: z.string().min(1).describe("What you would do, as one answer the person can accept with a yes. Never ask without one."),
  because: z.string().min(1).describe("Why you would do that, in one short line."),
  objection: z
    .string()
    .optional()
    .describe("Only when the person asked for something you think is a mistake: what is wrong with it, plainly. They decide."),
  mockupOffer: z
    .boolean()
    .optional()
    .describe("Only for a visual question where a picture would change the answer. Default false."),
});
export type AgentQuestion = z.infer<typeof agentQuestionSchema>;

/** The Product Agent's questions, beside its PRD. Capped in code, not the schema. */
export const productQuestions = z
  .array(agentQuestionSchema)
  .describe(
    `Questions for the person, at most ${MAX_QUESTIONS}. Empty unless an answer would change what gets built and you cannot tell what they would want. With any here, the PRD is your draft and the Epic waits for their answer.`,
  );

/** The first line of a question's reason. The rest of the reason is the detail. */
const QUESTION_LINE = "Question: ";

/** The reason line of a question whose mockup is on offer, and the start of every mockup line. */
const MOCKUP_OFFERED = "   Mockup: offered";
const MOCKUP_LINE = /^\s*Mockup:/;
const MOCKUP_SHOWN = /^\s*Mockup: shown (\S+) (lo-fi|hi-fi)\s*$/m;

/** The sentence that ends an offered question in the chat. */
export const MOCKUP_OFFER_SENTENCE = "If you want, I can create a mockup for you.";

/** Whether the reason carries an open mockup offer. */
export function mockupOffered(reason: string | null | undefined): boolean {
  return !!reason && /^\s*Mockup: offered\s*$/m.test(reason);
}

/** The line an answer note carries when the person took up the mockup on offer. */
export const MOCKUP_ACCEPTED_LINE = "They accepted your offer of a mockup.";

const ACCEPTS = /^\s*(?:yes|yeah|yep|yup|y|sure|ok|okay|please|go ahead|do it|sounds good|of course|absolutely|definitely)\b/i;
const ASKS_FOR_MOCKUP = /\b(?:create|make|build|show|draw|do|see)\b.*\b(?:mock-?up|picture|visual)\b|^\s*(?:a\s+)?mock-?up\b/i;

/** Whether a reply takes up an offered mockup: a plain yes, or a request for one. */
export function acceptsMockupOffer(reply: string): boolean {
  return ACCEPTS.test(reply) || (ASKS_FOR_MOCKUP.test(reply) && !/\b(?:no|don'?t|not|without)\b/i.test(reply));
}

/** Whether an answer note records that the person took up a mockup offer. */
export function mockupAccepted(note: string | null | undefined): boolean {
  return !!note && note.split("\n").some((l) => l.trim() === MOCKUP_ACCEPTED_LINE);
}

/** The mockup already shown for the reason's question, or null. */
export function mockupShown(reason: string | null | undefined): { attachmentId: string; fidelity: "lo-fi" | "hi-fi" } | null {
  const m = reason ? MOCKUP_SHOWN.exec(reason) : null;
  return m ? { attachmentId: m[1]!, fidelity: m[2] as "lo-fi" | "hi-fi" } : null;
}

/** The reason with its mockup offer replaced by the mockup shown for it: the offer is taken up, so it is never made again. */
export function markMockupShown(reason: string, attachmentId: string, fidelity: "lo-fi" | "hi-fi"): string {
  const kept = reason.split("\n").filter((l) => !MOCKUP_LINE.test(l));
  while (kept.length > 0 && !kept[kept.length - 1]!.trim()) kept.pop();
  return [...kept, `   Mockup: shown ${attachmentId} ${fidelity}`].join("\n");
}

/** The stalled card's reason for one agent's questions. */
export function questionReason(asker: string, questions: readonly AgentQuestion[]): string {
  const asked = questions.slice(0, MAX_QUESTIONS).filter((q) => q.question.trim());
  if (asked.length === 0) throw new Error("A question needs a question.");
  const [first] = asked;
  return [
    `${QUESTION_LINE}${first!.question.trim()}`,
    `${asker} is waiting for your answer. Reply in this card's chat and the work carries on with it.`,
    "",
    ...asked.map((q, i) =>
      [
        `${asked.length > 1 ? `${i + 1}. ` : ""}${q.question.trim()}`,
        ...labelled("Why", q.why),
        ...labelled("Proposal", q.proposal),
        ...labelled("Because", q.because),
        ...labelled("Objection", q.objection),
        ...(q.mockupOffer ? [MOCKUP_OFFERED] : []),
      ].join("\n"),
    ),
  ].join("\n");
}

function labelled(label: string, text: string | undefined): string[] {
  return text?.trim() ? [`   ${label}: ${text.trim()}`] : [];
}

const SUMMARY_HEADER = /^\s*#*\s*questions? for you\s*:?\s*$/i;
const SUMMARY_ITEM = /^\s*(?:[-*]|\d+[.)])\s+(.+?)\s*$/;

/**
 * The questions a CLI agent's summary asks, from its "Question for you:"
 * section: one "- question" per line, then "Why:", "Proposal:", "Because:"
 * and "Objection:" on the same line.
 */
export function questionsFromSummary(text: string): AgentQuestion[] {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => SUMMARY_HEADER.test(l));
  if (start < 0) return [];
  const found: AgentQuestion[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) {
      if (found.length) break;
      continue;
    }
    const item = SUMMARY_ITEM.exec(line);
    if (!item) break;
    found.push(summaryQuestion(item[1]!));
  }
  return found.slice(0, MAX_QUESTIONS);
}

/** "question Why: … Proposal: … Because: … Objection: …", each label optional, in any order. */
function summaryQuestion(line: string): AgentQuestion {
  const [question, ...rest] = line.split(/\s+(?=(?:Why|Proposal|Because|Objection):\s)/i);
  const part = (label: string) =>
    rest.find((r) => r.toLowerCase().startsWith(`${label}:`))?.slice(label.length + 1).trim() ?? "";
  const objection = part("objection");
  return {
    question: question!.trim(),
    why: part("why"),
    proposal: part("proposal"),
    because: part("because"),
    ...(objection && { objection }),
  };
}

/** Whether a stalled card's reason is a question waiting for the person. */
export function isQuestion(reason: string | null | undefined): boolean {
  return !!reason?.startsWith(QUESTION_LINE);
}

/** Who is waiting on a question reason's answer, such as "The PM"; null when it does not say. */
export function askerOf(reason: string): string | null {
  return /^(.+?) is waiting for your answer/.exec(reason.split("\n")[1] ?? "")?.[1]?.trim() || null;
}

/** A question reason's first question, as the board shows it. */
export function firstQuestion(reason: string): string {
  return reason.split("\n")[0]!.slice(QUESTION_LINE.length).trim();
}

/** The questions a reason asks, as written, for briefing the agent with the answer. */
export function askedIn(reason: string): string {
  const lines = reason.split("\n");
  const list = lines
    .slice(3)
    .filter((l) => !MOCKUP_LINE.test(l))
    .join("\n")
    .trim();
  return list || lines[0]!.slice(QUESTION_LINE.length).trim();
}

/** How the PM's own answer to an agent's question starts, so it is never taken for the person's words. */
export const PM_ANSWER_PREFIX = "From the PM: ";

/** The note an answer becomes, so the agent that asked reads both together. */
export function answerNote(reason: string, answer: string): string {
  const text = answer.trim();
  if (text.startsWith(PM_ANSWER_PREFIX)) {
    return `You asked the person:\n${askedIn(reason)}\n\nThe PM answered for them, from what they already asked for: ${text.slice(PM_ANSWER_PREFIX.length).trim()}`;
  }
  const accepted = mockupOffered(reason) && acceptsMockupOffer(text) ? `\n\n${MOCKUP_ACCEPTED_LINE}` : "";
  return `You asked the person:\n${askedIn(reason)}\n\nThey answered: ${text}${accepted}`;
}

/** What an asking agent says in the card's chat: the questions in full, so they are read there and not in the warning. */
export function questionMessage(reason: string): string {
  const asker = askerOf(reason);
  return `${asker ? `**${asker}** has a question for you:` : "A question for you:"}\n\n${askedIn(reason)}${mockupOffered(reason) ? `\n\n${MOCKUP_OFFER_SENTENCE}` : ""}`;
}

/** What the warning says of a question: that one is waiting and who asks, never the question itself (that is in the chat). */
export function questionNotice(reason: string): string {
  const asker = askerOf(reason);
  return asker ? `Question for you from ${asker}.` : "Question for you.";
}
