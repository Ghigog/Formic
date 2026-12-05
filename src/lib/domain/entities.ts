import { z } from "zod";
import { COLUMNS, TICKET_STATUSES } from "./status";
import { LIFECYCLE_STAGES } from "./stages";
import { PROVIDER_IDS, provider as providerInfo, type ProviderId } from "@/lib/domain/providers";

/**
 * The shapes every layer agrees on: API routes, agents, the database mapper
 * and the board. Zod rather than bare types because the same definitions
 * validate LLM output in PROT-03/04 and request bodies in PROT-02.
 */

export const AGENT_ROLES = [
  "product",
  "architect",
  "coder",
  "reviewer",
  "pm",
] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export const AGENT_ROLE_LABELS: Record<AgentRole, string> = {
  product: "Product",
  architect: "Architect",
  coder: "Coder",
  reviewer: "Reviewer",
  pm: "PM",
};

export const AGENT_RUN_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "blocked",
  "cancelled",
] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];

export const CARD_KINDS = ["epic", "ticket"] as const;
export type CardKind = (typeof CARD_KINDS)[number];

/** @deprecated Tickets are estimated in story points only (STORY_POINTS). */
export const TICKET_SIZES = ["S", "M", "L", "XL"] as const;
export type TicketSize = (typeof TICKET_SIZES)[number];

/** What the owner chose a card to be, besides plain work. */
export const WORK_TYPES = ["user_story", "task", "feature", "bug", "spike", "tech_debt"] as const;
export type WorkType = (typeof WORK_TYPES)[number];

export const BUG_SEVERITIES = ["low", "medium", "high", "critical"] as const;
export type BugSeverity = (typeof BUG_SEVERITIES)[number];

/** Only a bug has a severity; any other type, or none, clears it. */
export function severityFor(workType: WorkType | null | undefined, severity: BugSeverity | null | undefined): BugSeverity | null {
  return workType === "bug" ? (severity ?? null) : null;
}

export const ATTACHMENT_KINDS = ["image", "file"] as const;
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

/**
 * What the client and drawers see of a stored file: never the raw bytes,
 * which stay behind attachmentContent so a board payload never carries them.
 */
export interface AttachmentSummary {
  id: string;
  filename: string;
  mimeType: string;
  kind: AttachmentKind;
  size: number;
  url: string;
}

/** Story points: the Fibonacci scale from 1 to 13. */
export const STORY_POINTS = [1, 2, 3, 5, 8, 13] as const;
export type StoryPoints = (typeof STORY_POINTS)[number];

/** One step of the plan an agent works a ticket through. */
export interface PlanStep {
  step: string;
  status: "pending" | "in_progress" | "done";
  /** Who made the step. A step stored before roles existed is the coder's. */
  role?: "coder" | "reviewer";
}

export const planStepSchema = z.object({
  step: z.string().trim().min(1).max(300),
  status: z.enum(["pending", "in_progress", "done"]),
  role: z.enum(["coder", "reviewer"]).optional(),
});

/** A directory prefix. Validated further by normalizeScopePath. */
export const filePathSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((s) => !s.includes(".."), "File scope may not contain '..'");

export const fileScopeSchema = z
  .array(filePathSchema)
  .min(1, "Every ticket must declare at least one file scope entry.")
  .max(12, "A ticket with more than 12 scope entries is too broad to isolate.");

export const projectSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  repoFullName: z
    .string()
    .regex(/^[\w.-]+\/[\w.-]+$/, "Expected owner/repo")
    .nullable()
    .default(null),
  baseBranch: z.string().min(1).default("main"),
  createdAt: z.coerce.date(),
});
export type Project = z.infer<typeof projectSchema>;

export const prdSchema = z.object({
  summary: z.string().min(1),
  problem: z.string().min(1),
  scope: z.array(z.string().min(1)).min(1),
  outOfScope: z.array(z.string().min(1)).default([]),
  technicalContext: z.array(z.string().min(1)).default([]),
  userStories: z.array(z.string().min(1)).default([]),
  successCriteria: z.array(z.string().min(1)).min(1),
  /** Ideas turned down, each with why, so a later agent does not bring one back. */
  decidedAgainst: z.array(z.string().min(1)).default([]),
});
export type Prd = z.infer<typeof prdSchema>;

export const epicSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string().min(1),
  rawRequest: z.string().min(1),
  prd: prdSchema.nullable(),
  prdEditedByHuman: z.boolean().default(false),
  status: z.enum(TICKET_STATUSES),
  stalledIn: z.enum(COLUMNS).nullable().default(null),
  stage: z.number().int().min(1).max(8),
  position: z.number(),
  showcase: z.string().nullable().default(null),
  /** A holder for a ticket with no Epic of its own. See BoardCard.standalone. */
  standalone: z.boolean().default(false),
  workType: z.enum(WORK_TYPES).nullable().default(null),
  bugSeverity: z.enum(BUG_SEVERITIES).nullable().default(null),
  rerouteFrom: z.enum(COLUMNS).nullable().default(null),
  rerouteReason: z.string().nullable().default(null),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});
export type Epic = z.infer<typeof epicSchema>;

export const ticketSchema = z.object({
  id: z.string(),
  epicId: z.string(),
  /** Stable human-facing key, e.g. "FOR-014". Rendered in mono on the card. */
  key: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  acceptanceCriteria: z.array(z.string().min(1)).default([]),
  fileScope: fileScopeSchema,
  /** @deprecated Use storyPoints. */
  size: z.enum(TICKET_SIZES).default("M"),
  status: z.enum(TICKET_STATUSES),
  stalledIn: z.enum(COLUMNS).nullable().default(null),
  stage: z.number().int().min(1).max(8),
  position: z.number(),
  workType: z.enum(WORK_TYPES).nullable().default(null),
  bugSeverity: z.enum(BUG_SEVERITIES).nullable().default(null),
  branchName: z.string().nullable().default(null),
  prNumber: z.number().int().nullable().default(null),
  prUrl: z.string().nullable().default(null),
  blockedReason: z.string().nullable().default(null),
  rerouteFrom: z.enum(COLUMNS).nullable().default(null),
  rerouteReason: z.string().nullable().default(null),
  attempts: z.number().int().min(0).default(0),
  costCents: z.number().min(0).default(0),
  tokensIn: z.number().int().min(0).default(0),
  tokensOut: z.number().int().min(0).default(0),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});
export type Ticket = z.infer<typeof ticketSchema>;

export const ticketDependencySchema = z.object({
  ticketId: z.string(),
  dependsOnTicketId: z.string(),
});
export type TicketDependency = z.infer<typeof ticketDependencySchema>;

export const agentRunSchema = z.object({
  id: z.string(),
  role: z.enum(AGENT_ROLES),
  epicId: z.string().nullable(),
  ticketId: z.string().nullable(),
  status: z.enum(AGENT_RUN_STATUSES),
  model: z.string().nullable(),
  tokensIn: z.number().int().min(0).default(0),
  tokensOut: z.number().int().min(0).default(0),
  costCents: z.number().min(0).default(0),
  sandboxId: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  startedAt: z.coerce.date().nullable(),
  finishedAt: z.coerce.date().nullable(),
});
export type AgentRun = z.infer<typeof agentRunSchema>;

/** What the board renders. Epics and tickets share a card surface. */
export interface BoardCard {
  id: string;
  kind: CardKind;
  key: string;
  title: string;
  status: (typeof TICKET_STATUSES)[number];
  stalledIn: (typeof COLUMNS)[number] | null;
  stage: number;
  position: number;
  epicId: string | null;
  /** A ticket the user pulled out of its epic's group. Renders on its own. */
  detached?: boolean;
  /**
   * Epics only: a holder for a ticket with no Epic of its own. Never its own
   * card on the board — boardCards() excludes it, and its one child ticket
   * renders alone, marked detached, exactly as today.
   */
  standalone?: boolean;
  /** The kind of work, as the owner chose. Null for untyped. */
  workType?: WorkType | null;
  /** How bad a bug is. Null unless workType is bug. */
  bugSeverity?: BugSeverity | null;
  /** The column a request was rerouted from, and why. Null outside a reroute. */
  rerouteFrom?: (typeof COLUMNS)[number] | null;
  rerouteReason?: string | null;
  /** @deprecated Use storyPoints; no longer shown or asked of agents. */
  size: TicketSize | null;
  /** Tickets only: the estimate, 1 to 13. Null when none was given. */
  storyPoints?: number | null;
  /**
   * Tickets only: work for a person, not an agent, and why. No agent starts
   * it; the person does it and closes it from its chat.
   */
  needsHuman?: string | null;
  /** Cleared from active view without being deleted: a ticket, or an Epic with its tickets. */
  archived?: boolean;
  agentRole: AgentRole | null;
  model: string | null;
  fileScope: string[];
  dependsOn: string[];
  /** Epics only: the ids of the Epics it waits for. [] otherwise. */
  waitsFor?: string[];
  /** Tickets only: the id of the prerequisite whose merge it is queued for; null otherwise. */
  waitsForMerge?: string | null;
  /** Tickets only: it only moves or renames files. */
  moveOnly?: boolean;
  prNumber: number | null;
  prUrl: string | null;
  blockedReason: string | null;
  /**
   * Where a person put it when that was not somewhere it can be. It shows
   * there, with `misplacedReason` saying what is wrong and how to fix it,
   * while its status stays what is really true of it. Null when it is where
   * its status says.
   */
  misplacedIn?: (typeof COLUMNS)[number] | null;
  misplacedReason?: string | null;
  costCents: number;
  /** Whether a person has placed a Queen on it. */
  queen?: boolean;
  childCount: number;
  doneCount: number;
  /** ISO time the card was made. Drives the timeline. */
  createdAt?: string;
  /** ISO time its first agent run started, or null before any has. */
  startedAt?: string | null;
  /** ISO time it last changed. */
  updatedAt?: string;
  /** Tickets: ISO time it entered the column it is in. */
  enteredAt?: string | null;
  /**
   * What the card has used in the column it is in now: its open stay's runs
   * and chat answers (see kpi/tokens.ts). `unreported` is true when some of
   * that work finished without reporting tokens. Null when it has no stay.
   */
  columnTokens?: { tokensIn: number; tokensOut: number; unreported: boolean } | null;
  /**
   * ISO time the agent working on it now started, or null when none is.
   * Drives the timer on a card while it is being worked on, and only then.
   */
  workingSince?: string | null;
  /** Tickets: when it merged, and what the merge scored. Null before then. */
  mergedAt?: string | null;
  mergePoints?: number | null;
  mergeMultiplier?: number | null;
  /**
   * Tickets: how many scouts it sent out (0: none), and the one picked once
   * they are back (docs/colony.md). Scouts themselves are never board cards.
   */
  scouts?: number;
  scoutPick?: string | null;
}

export const STAGE_COUNT = LIFECYCLE_STAGES.length;

/** The agent each column runs, and so the one a preset on it replaces. */
export const COLUMN_AGENT_ROLE: Record<(typeof COLUMNS)[number], AgentRole> = {
  backlog: "product",
  todo: "architect",
  in_progress: "coder",
  in_review: "reviewer",
  done: "pm",
};

/** A saved agent as the board sees it. The key itself never leaves the server. */
export interface AgentPreset {
  id: string;
  ownerId: string | null;
  /** The column it was made for, set once on create. Null shows everywhere. */
  column: (typeof COLUMNS)[number] | null;
  name: string;
  provider: ProviderId;
  model: string;
  prompt: string;
  /** False means runs use the server's ANTHROPIC_API_KEY. */
  hasKey: boolean;
  keyHint: string | null;
  /** A CLI agent's Actions secret, or null for the name it had before names could be chosen. */
  secretName?: string | null;
  /**
   * ISO time this agent's plan is out of usage until, or null. A column
   * running it takes no work until then.
   */
  limitedUntil: string | null;
  /** What the agent said when it ran out. */
  limitNote: string | null;
  /** Tokens this agent may use per window, or null for no allowance. */
  tokenAllowance?: number | null;
  /** The rolling window the allowance is measured over, in days; absent means 30. */
  tokenAllowanceWindowDays?: number;
  /** Tokens used inside that window, set only with an allowance (agentView). */
  allowanceUsed?: number;
}

export const agentPresetInputSchema = z
  .object({
    name: z.string().trim().min(1, "Give the agent a name.").max(60),
    /**
     * The column it's scoped to. Honoured on create, and on an update only
     * for a preset that still has none (made before columns were scoped).
     */
    column: z.enum(COLUMNS).nullable().default(null),
    provider: z.enum(PROVIDER_IDS).default("anthropic"),
    /** Empty for a CLI agent means its own default model. */
    model: z.string().trim().max(200).default(""),
    /** May be empty only for the board's assistant, which needs no brief. */
    prompt: z.string().trim().max(20_000),
    /** A new key; null clears the saved one; omitted keeps it. A Codex sign-in is a JSON file, hence the length. */
    apiKey: z.string().trim().min(1).max(20_000).nullable().optional(),
    /** A CLI agent's Actions secret. Omitted keeps it; it must start with the CLI's own prefix. */
    secretName: z
      .string()
      .trim()
      .max(100)
      .regex(/^[A-Z0-9_]+$/, "A secret name is capital letters, digits and underscores.")
      .nullable()
      .optional(),
  })
  .refine(
    (p) => {
      if (!p.secretName) return true;
      const prefix = providerInfo(p.provider)?.secretName;
      return !!prefix && p.secretName.startsWith(prefix);
    },
    { message: "Start the secret's name with the one shown, so only this agent's secrets can be named.", path: ["secretName"] },
  )
  .refine((p) => p.model !== "" || providerInfo(p.provider)?.kind === "cli", {
    message: "Pick a model.",
    path: ["model"],
  });
export type AgentPresetInput = z.infer<typeof agentPresetInputSchema>;

/** Which preset runs each column on one board. Unset columns run built-ins. */
export type ColumnAgents = Partial<Record<(typeof COLUMNS)[number], string>>;

/** Where a scout can be sent from: a column, or the PM chat. */
export const SCOUT_SLOTS = [...COLUMNS, "assistant"] as const;
export type ScoutSlot = (typeof SCOUT_SLOTS)[number];

/** The saved agent each slot's scouts run on. A slot not named uses its own agent. */
export type ScoutAgents = Partial<Record<ScoutSlot, string>>;

/** Scout agents as stored: anything but a slot naming an agent id is dropped. */
export function scoutAgentsOf(stored: unknown): ScoutAgents {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
  const out: ScoutAgents = {};
  for (const slot of SCOUT_SLOTS) {
    const id = (stored as Record<string, unknown>)[slot];
    if (typeof id === "string" && id) out[slot] = id;
  }
  return out;
}

/** A column agent's own limits; a null axis falls back to the person's setting. */
export interface ColumnOverride {
  minutes: number | null;
  tokens: number | null;
  attempts: number | null;
}

/** The overrides set on a board, by column. Columns with none are absent. */
export type ColumnOverrides = Partial<Record<(typeof COLUMNS)[number], ColumnOverride>>;
