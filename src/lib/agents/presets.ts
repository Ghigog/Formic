import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import { repository } from "@/lib/db";
import type { AgentPreset, AgentPresetInput } from "@/lib/domain/entities";
import { formatReset } from "./limits";
import { DEFAULT_ALLOWANCE_WINDOW_DAYS } from "@/lib/domain/limit-settings";
import { OUT_OF_USAGE_PHRASE } from "@/lib/domain/notice";
import { COLUMN_LABELS, type ColumnId } from "@/lib/domain/status";
import { REVIEWER_BEFORE_QA_BRIEF, SHOWCASE_BRIEF } from "./prompts";
import { stageFor, stationFor } from "@/lib/factory/stage";
import { secretNameFor } from "@/lib/domain/providers";
import { hintFor, open, seal } from "@/lib/secrets/vault";
import {
  AnthropicArchitectAgent,
  AnthropicProductAgent,
  AnthropicShowcaseAgent,
  MODELS,
} from "./anthropic";
import { OpenAiArchitectAgent, OpenAiProductAgent, OpenAiShowcaseAgent } from "./openai-agents";
import { LoopCoderAgent, LoopReviewerAgent } from "./coder";
import type { AgentConfig, AgentOutcome, AgentRegistry } from "./ports";
import { agents, agentsOverridden } from "./registry";
import { mockAgentsEnabled } from "./mock-mode";
import { CODER_MODEL } from "./coding-loop";
import { authMode } from "@/lib/auth/session";
import { actingUserId } from "@/lib/auth/actor";
import {
  provider as providerInfo,
  type ProviderId,
  type ProviderInfo,
  keepsKey,
} from "@/lib/llm/providers";

/**
 * Presets on the way in (sealing the key) and on the way out (the agent a
 * column runs). The pipelines ask here for their agent instead of the
 * registry, so a column with a preset runs it and every other column runs
 * exactly what it did before.
 */

export async function savePreset(
  input: Omit<AgentPresetInput, "column"> & {
    id?: string;
    ownerId?: string | null;
    /** The column it's scoped to. Ignored, and the existing one kept, on an update. */
    column?: ColumnId | null;
  },
) {
  return repository().savePreset({
    id: input.id,
    ownerId: input.ownerId,
    column: input.column,
    provider: input.provider,
    name: input.name,
    model: input.model,
    prompt: input.prompt,
    secretName: input.secretName,
    // A CLI agent's credential is a repository Actions secret that the person
    // adds themselves; Formic keeps only its name. The one exception: a
    // Claude Code agent may also keep its token here, sealed like an API key,
    // so the board's PM can run in an E2B sandbox (docs/plans/pm-chat.md).
    ...(input.apiKey === undefined || !keepsKey(input.provider)
      ? {}
      : input.apiKey === null
        ? { apiKeyCipher: null, apiKeyHint: null }
        : { apiKeyCipher: seal(input.apiKey), apiKeyHint: hintFor(input.apiKey) }),
  });
}

/**
 * What runs a column on this board.
 *
 * A saved agent template carries its own provider, model, key and prompt;
 * nothing else supplies a key. A column without one does not quietly run on
 * someone's key or on a mock: its cards stop and say so. Local mode has one
 * development-only fallback, Claude on the server's ANTHROPIC_API_KEY when
 * there is one. Mocks are never a fallback — they take an explicit
 * `AGENT_PROVIDER=mock` (see ./mock-mode), which is for development and tests.
 */
type Resolution =
  | { kind: "configured"; config: AgentConfig; presetId: string | null }
  | { kind: "mock" }
  /** "No agent": a plain column. Cards are moved through it by hand and nothing runs. */
  | { kind: "plain" }
  | { kind: "limited"; reason: string };

/** The reason a preset takes no work right now, or null when it can. */
export function limitReason(preset: AgentPreset, where: string, now = Date.now()): string | null {
  if (!preset.limitedUntil) return null;
  const until = new Date(preset.limitedUntil);
  if (until.getTime() <= now) return null;
  return `${preset.name}${OUT_OF_USAGE_PHRASE}${formatReset(until)}. Wait for it, or pick an agent on another account for ${where}.`;
}

/** How long an agent whose allowance is spent stays out before the window is read again. */
const ALLOWANCE_RECHECK_MS = 3_600_000;
const ALLOWANCE_NOTE = "Token allowance spent for the window.";

/** Tokens an agent used over its rolling window: runs, and the chat answers it gave. */
export async function tokensUsedInWindow(preset: AgentPreset, now = Date.now()): Promise<number> {
  const days = preset.tokenAllowanceWindowDays ?? DEFAULT_ALLOWANCE_WINDOW_DAYS;
  const since = new Date(now - days * 86_400_000);
  const used = (await repository().agentTokensByPreset(since))[preset.id];
  return used ? used.tokensIn + used.tokensOut : 0;
}

/**
 * The start gate for an agent's token allowance. A spent allowance marks the
 * agent out of usage for a while, so the board shows the existing note; a
 * mark this gate set is lifted once usage has aged out of the window.
 * Returns the preset as it now stands.
 */
export async function gateAllowance(preset: AgentPreset, now = Date.now()): Promise<AgentPreset> {
  const own = preset.limitNote === ALLOWANCE_NOTE;
  if (preset.tokenAllowance == null) return preset;
  if ((await tokensUsedInWindow(preset, now)) >= preset.tokenAllowance) {
    if (preset.limitedUntil && Date.parse(preset.limitedUntil) > now) return preset;
    const until = new Date(now + ALLOWANCE_RECHECK_MS);
    await repository().setPresetLimit(preset.id, { until, note: ALLOWANCE_NOTE });
    return { ...preset, limitedUntil: until.toISOString(), limitNote: ALLOWANCE_NOTE };
  }
  if (!own || !preset.limitedUntil) return preset;
  await repository().setPresetLimit(preset.id, null);
  return { ...preset, limitedUntil: null, limitNote: null };
}

/** The credential a preset runs on, as a string two presets share only when they share the account. */
async function credentialOf(presetId: string): Promise<string | null> {
  const found = await repository().presetForRun(presetId);
  if (!found) return null;
  const { preset, apiKeyCipher } = found;
  const info = providerInfo(preset.provider);
  if (!info) return null;
  if (info.kind === "cli") return `secret:${secretNameFor({ presetId: preset.id, info, secretName: preset.secretName })}`;
  if (!preset.hasKey || !apiKeyCipher) return "env";
  const key = open(apiKeyCipher);
  return key ? `key:${key}` : null;
}

/**
 * Every agent of the same owner on the same account as this one, itself
 * first. Siblings share the owner and provider, and the same credential: for
 * a CLI agent the same Actions secret, for an API agent no key at all or the
 * same key. An unowned agent has none.
 */
async function sameAccount(presetId: string, only?: (other: AgentPreset) => boolean): Promise<AgentPreset[]> {
  const repo = repository();
  const found = await repo.presetForRun(presetId);
  if (!found) return [];
  const { preset } = found;
  if (!preset.ownerId) return [preset];
  const candidates = (await repo.listPresets({ ownerId: preset.ownerId, includeUnowned: false })).filter(
    (other) =>
      other.id !== preset.id &&
      other.ownerId === preset.ownerId &&
      other.provider === preset.provider &&
      other.hasKey === preset.hasKey &&
      other.keyHint === preset.keyHint &&
      (!only || only(other)),
  );
  if (candidates.length === 0) return [preset];
  const mine = await credentialOf(preset.id);
  if (!mine) return [preset];
  const same: AgentPreset[] = [preset];
  for (const other of candidates) if ((await credentialOf(other.id)) === mine) same.push(other);
  return same;
}

/**
 * An agent hit its plan's usage limit: marks it, and every agent of the same
 * owner on the same account, out of usage until `until`. A sibling already out
 * until later keeps its own time and note. Returns the ids it marked, for the
 * caller to publish `agent.limited` for each.
 */
export async function markKeyLimited(
  presetId: string,
  limit: { until: Date; note: string },
): Promise<string[]> {
  const repo = repository();
  const [preset, ...others] = await sameAccount(
    presetId,
    (other) => !(other.limitedUntil && Date.parse(other.limitedUntil) > limit.until.getTime()),
  );
  if (!preset) return [];
  const marked: string[] = [];
  for (const p of [preset, ...others]) {
    await repo.setPresetLimit(p.id, limit);
    marked.push(p.id);
  }
  return marked;
}

/** A usage-limit mark: not Formic's own token allowance, which only the window lifts. */
function usageMarked(preset: AgentPreset, now: number): boolean {
  return !!preset.limitedUntil && Date.parse(preset.limitedUntil) > now && preset.limitNote !== ALLOWANCE_NOTE;
}

/**
 * An agent just did work on its model: its account is not out of usage,
 * whatever an earlier reading of a log said. Lifts the usage-limit mark from
 * it and every agent on the same account, and returns the ids it lifted, for
 * the caller to publish `agent.limited` (until null) for each.
 *
 * This is what keeps a mark honest. For a CLI with no report of its own, a
 * limit is read off text, and text can be wrong; a model that answers is not. Without it a wrong reading held
 * every agent on the key out for hours while the same account kept working,
 * and the PM, running on it, told the person it was out of usage.
 */
export async function clearKeyLimited(presetId: string, now = Date.now()): Promise<string[]> {
  const repo = repository();
  const found = await repo.presetForRun(presetId);
  if (!found) return [];
  // Cheap when nothing is marked, which is nearly always.
  const owned = found.preset.ownerId
    ? await repo.listPresets({ ownerId: found.preset.ownerId, includeUnowned: false })
    : [];
  if (!usageMarked(found.preset, now) && !owned.some((p) => usageMarked(p, now))) return [];
  const lifted: string[] = [];
  for (const p of await sameAccount(presetId)) {
    if (!usageMarked(p, now)) continue;
    await repo.setPresetLimit(p.id, null);
    lifted.push(p.id);
  }
  return lifted;
}

function envKey(id: ProviderId): string | null {
  const name = providerInfo(id)?.envKey;
  return (name && process.env[name]) || null;
}

/**
 * A column's agent replaced for the work run inside it: a scout told to run
 * on its own template (src/lib/coder/scouts.ts). Async-local, so it reaches
 * every lookup the run makes and nothing else.
 */
const columnPreset = new AsyncLocalStorage<{ column: ColumnId; presetId: string; brief?: string | null; qa?: boolean }>();

export function withColumnPreset<T>(
  column: ColumnId,
  presetId: string | null,
  work: () => T,
  /** The brief the replacement works to instead of its own, and whether it is the factory's QA. */
  as: { brief?: string | null; qa?: boolean } = {},
): T {
  return presetId ? columnPreset.run({ column, presetId, ...as }, work) : work();
}

/**
 * Whose agents the work in hand may run (../auth/actor.ts). The owner's own
 * work, and anything off a shared board, runs the board's choices. A member's
 * runs their own, and the owner's only when the owner shares keys.
 */
async function boardAgents(projectId: string): Promise<{ member: string | null; ownerId: string | null; shared: boolean }> {
  const actorId = actingUserId();
  const project = actorId && authMode() === "accounts" ? await repository().projectById(projectId) : null;
  if (!project || !actorId || project.ownerId === actorId) return { member: null, ownerId: null, shared: false };
  return { member: actorId, ownerId: project.ownerId, shared: project.shareKeys };
}

/**
 * The saved agent for a slot (a column, or "assistant") for whoever the work
 * runs as, and whether they may run it. A member's work never runs someone
 * else's agent, and so never their key, unless the owner shares theirs.
 */
async function slotPreset(projectId: string, slot: ColumnId | "assistant", chosen?: string, column?: ColumnId) {
  const repo = repository();
  const keys = await boardAgents(projectId);
  const boards = async () =>
    slot === "assistant" ? repo.assistantAgent(projectId) : ((await repo.columnAgents(projectId))[slot] ?? null);
  if (!keys.member) {
    // Once the owner has saved a factory, its trails say which agent a
    // column runs and its building may bring its own brief.
    const stage = chosen || !column ? null : await stageFor(projectId, column);
    // Done always has its showcase: a map without a Summary supplied for this
    // board leaves it on the assistant agent.
    const fallsBack = !stage || (column === "done" && !stage.presetId);
    const presetId = chosen ?? (fallsBack ? await boards() : stage.presetId);
    const found = presetId ? await repo.presetForRun(presetId) : null;
    return found && { ...found, brief: stage?.building?.prompt ?? null };
  }
  // A choice the member may not run (the owner's scout agent, unshared)
  // gives way to their own, rather than leaving them with none.
  const candidates = [chosen, (await repo.memberAgents(projectId, keys.member))[slot], keys.shared ? await boards() : null];
  for (const presetId of candidates) {
    const found = presetId ? await repo.presetForRun(presetId) : null;
    if (!found) continue;
    const theirs = found.preset.ownerId === keys.member;
    const lent = keys.shared && found.preset.ownerId === keys.ownerId;
    if (theirs || lent) return found;
  }
  return null;
}

async function resolveColumn(projectId: string, column: ColumnId): Promise<Resolution> {
  const local = authMode() === "local";
  // Done has no agent of its own: it's the PM's column, so its work (the
  // showcase, a card's chat there) runs on the board's assistant agent.
  const slot = column === "done" ? "assistant" : column;

  const override = columnPreset.getStore();
  const found = await slotPreset(projectId, slot, override?.column === column ? override.presetId : undefined, column);
  if (found) {
    found.preset = await gateAllowance(found.preset);
    const limited = limitReason(found.preset, COLUMN_LABELS[column]);
    if (limited) return { kind: "limited", reason: limited };
    const provider = found.preset.provider;
    const replaced = override?.column === column ? override : undefined;
    const buildingBrief = (("brief" in found && found.brief) || "").trim();
    const ownBrief = (replaced?.brief || buildingBrief || found.preset.prompt).trim();
    // With a QA building after it, the Reviewer judges the diff and leaves the tests to QA.
    const beforeQa = column === "in_review" && !replaced && !ownBrief && (await stationFor(projectId, "qa")) !== null;
    return {
      kind: "configured",
      presetId: found.preset.id,
      config: {
        provider,
        model: found.preset.model,
        // An empty prompt keeps the column's built-in brief. Done writes the
        // showcase on the showcase brief: the PM agent's own chat instructions
        // add to it, while a Summary building's prompt, edited from it, replaces it.
        brief:
          column === "done"
            ? buildingBrief ||
              `${SHOWCASE_BRIEF}${ownBrief ? `\n\nThe person's instructions for you:\n${ownBrief}` : ""}`
            : ownBrief || (beforeQa ? REVIEWER_BEFORE_QA_BRIEF : undefined),
        ...(replaced?.qa ? { qa: true } : {}),
        secretName: found.preset.secretName ?? null,
        // A key sealed under a secret that has since changed cannot be
        // opened; the agent then reports it has no key, which is the fix.
        apiKey:
          (found.apiKeyCipher ? open(found.apiKeyCipher) : null) ??
          (local ? envKey(provider) : null),
      },
    };
  }

  if (!local) return { kind: "plain" };
  // Mocks are a development and test affordance, chosen explicitly. On a board
  // a person is using, a column with no agent is a plain column rather than
  // quietly running a mock. (A column with an agent chosen but no usable key
  // is `configured` above: its card stops and asks for the key when it runs.)
  if (mockAgentsEnabled()) return { kind: "mock" };
  if (envKey("anthropic")) {
    return {
      kind: "configured",
      config: { provider: "anthropic", apiKey: envKey("anthropic") },
      presetId: null,
    };
  }
  return { kind: "plain" };
}

/** Why a column takes no work right now: its agent is out of usage. */
export async function columnLimit(projectId: string, column: ColumnId): Promise<string | null> {
  if (agentsOverridden()) return null;
  const resolved = await resolveColumn(projectId, column);
  return resolved.kind === "limited" ? resolved.reason : null;
}

/**
 * Whether a column is a plain one: "No agent" is chosen for it, so a card
 * dropped there is only moved. Nothing starts and nothing is asked of it.
 */
export async function columnIsPlain(projectId: string, column: ColumnId): Promise<boolean> {
  if (agentsOverridden()) return false;
  return (await resolveColumn(projectId, column)).kind === "plain";
}

/**
 * The agent the Sentinels audit with: the one set for the board's assistant.
 * Their persona and task come from the roster, so it only supplies provider,
 * model and key; its own prompt is a chat brief and is left out. A CLI agent
 * is handed back as it is: it audits in GitHub Actions, not in the app.
 */
export async function sentinelAgent(
  projectId: string,
): Promise<
  | { kind: "configured"; config: AgentConfig }
  | { kind: "cli"; agent: CliAgent }
  | { kind: "mock" }
  | { kind: "none"; reason: string }
> {
  const agent = await assistantAgentFor(projectId);
  if (agent.kind === "limited") return { kind: "none", reason: agent.reason };
  // A CLI agent audits in a GitHub Actions job, on a checkout of the repository.
  if (agent.kind === "cli") return { kind: "cli", agent: agent.agent };
  if (agent.kind === "none") {
    // A canned report is a mock, and mocks are only for local development and
    // tests: with accounts, an assistant with no agent says so.
    if (authMode() === "local" && mockAgentsEnabled()) return { kind: "mock" };
    return { kind: "none", reason: "No agent is set for the assistant. Pick or create one above." };
  }
  return {
    kind: "configured",
    config: { provider: agent.info.id, model: agent.model ?? undefined, apiKey: agent.apiKey ?? undefined },
  };
}

/** Kept for callers that only need the configuration, and for tests. */
export async function agentConfigFor(
  projectId: string,
  column: ColumnId,
): Promise<AgentConfig | null> {
  const resolved = await resolveColumn(projectId, column);
  return resolved.kind === "configured" ? resolved.config : null;
}

const BUILD: {
  [K in keyof AgentRegistry]: {
    column: ColumnId;
    make: (config: AgentConfig, claude: boolean) => AgentRegistry[K];
  };
} = {
  product: {
    column: "backlog",
    make: (c, claude) => (claude ? new AnthropicProductAgent(c) : new OpenAiProductAgent(c)),
  },
  architect: {
    column: "todo",
    make: (c, claude) => (claude ? new AnthropicArchitectAgent(c) : new OpenAiArchitectAgent(c)),
  },
  coder: { column: "in_progress", make: (c) => new LoopCoderAgent(c) },
  reviewer: { column: "in_review", make: (c) => new LoopReviewerAgent(c) },
  showcase: {
    column: "done",
    make: (c, claude) => (claude ? new AnthropicShowcaseAgent(c) : new OpenAiShowcaseAgent(c)),
  },
};

/** An agent that refuses every call with the same reason. */
function refusing(error: string): AgentRegistry[keyof AgentRegistry] {
  const refuse = async (): Promise<AgentOutcome<never>> => ({
    ok: false,
    blocked: true,
    error,
    usage: { model: "", tokensIn: 0, tokensOut: 0, costCents: 0 },
  });
  return {
    draftPrd: refuse,
    decompose: refuse,
    summarize: refuse,
    implement: refuse,
    review: refuse,
  } as unknown as AgentRegistry[keyof AgentRegistry];
}

/** Why a column has no agent to work with: Done points at the PM's chat, every other column at its own menu. */
function noAgentReason(column: ColumnId): string {
  return column === "done"
    ? "No PM agent is set. Pick or create one in the chat."
    : `No agent is set for ${COLUMN_LABELS[column]}. Pick or create one from the column's agent menu.`;
}

/** An agent for a plain column. Every call says so. */
function plainColumn(column: ColumnId): AgentRegistry[keyof AgentRegistry] {
  return refusing(noAgentReason(column));
}

/** The agent for a role on this board. */
export async function agentFor<K extends keyof AgentRegistry>(
  projectId: string,
  role: K,
): Promise<AgentRegistry[K]> {
  if (agentsOverridden()) return agents()[role];
  const { column, make } = BUILD[role];
  const resolved = await resolveColumn(projectId, column);
  if (resolved.kind === "plain") return plainColumn(column) as AgentRegistry[K];
  if (resolved.kind === "limited") return refusing(resolved.reason) as AgentRegistry[K];
  if (resolved.kind === "mock") return agents()[role];
  const info = providerInfo(resolved.config.provider ?? "anthropic");
  if (info?.kind === "cli") {
    // Every pipeline hands CLI agents to the runner before asking here.
    return refusing(
      `${info.label} runs in GitHub Actions and cannot answer here. Pick another agent for ${COLUMN_LABELS[column]}.`,
    ) as AgentRegistry[K];
  }
  return make(resolved.config, info?.kind !== "openai");
}

const BUILT_IN_MODEL: Record<keyof AgentRegistry, string> = {
  product: MODELS.product,
  architect: MODELS.architect,
  coder: CODER_MODEL,
  reviewer: CODER_MODEL,
  showcase: MODELS.showcase,
};

/**
 * The model a run for this role will use, for the card to show while it
 * works. Null for the mock agents, and for a column with no agent.
 */
/**
 * The model a column runs, who bills for it, and which saved agent it is.
 *
 * All three are needed at the same moment: the run's spend ceiling is only real
 * money when the provider charges per token, a flat-rate plan such as ClinePass
 * serves ids that look exactly like calling DeepSeek directly, and what the
 * agent has used is counted per agent, in tokens, from the run it drives. One
 * lookup, so the three cannot come from different presets.
 */
export async function runTargetFor(
  projectId: string,
  role: keyof AgentRegistry,
): Promise<{ model: string | null; provider: ProviderId | null; presetId: string | null }> {
  if (agentsOverridden()) return { model: null, provider: null, presetId: null };
  const resolved = await resolveColumn(projectId, BUILD[role].column);
  if (resolved.kind !== "configured") return { model: null, provider: null, presetId: null };
  const info = providerInfo(resolved.config.provider ?? "anthropic");
  const model =
    info?.kind === "cli"
      ? resolved.config.model || info.label
      : resolved.config.model || BUILT_IN_MODEL[role];
  return { model, provider: resolved.config.provider ?? "anthropic", presetId: resolved.presetId };
}

export async function modelFor(
  projectId: string,
  role: keyof AgentRegistry,
): Promise<string | null> {
  return (await runTargetFor(projectId, role)).model;
}

/** A CLI agent's settings, as the runner needs them. */
export interface CliAgent {
  /** The saved agent, so a usage limit it hits can be recorded on it. */
  presetId: string | null;
  info: ProviderInfo & { kind: "cli"; cli: NonNullable<ProviderInfo["cli"]>; secretName: string };
  model: string | null;
  brief: string | null;
  /** The Actions secret its sign-in is in, or null for the name it had before names could be chosen. */
  secretName: string | null;
  /**
   * The Claude Code token kept with Formic, for the board's PM only: what
   * lets its session run in an E2B sandbox instead of the repository's CI.
   * Null when none is kept (and always for a column's agent).
   */
  sessionToken?: string | null;
}

/** The CLI agent a column runs, or null when it runs anything else. */
export async function cliAgentFor(
  projectId: string,
  column: ColumnId,
): Promise<CliAgent | null> {
  if (agentsOverridden()) return null;
  const resolved = await resolveColumn(projectId, column);
  if (resolved.kind !== "configured") return null;
  const info = providerInfo(resolved.config.provider ?? "anthropic");
  if (info?.kind !== "cli" || !info.cli || !info.secretName) return null;
  return {
    presetId: resolved.presetId,
    info: info as CliAgent["info"],
    model: resolved.config.model || null,
    brief: resolved.config.brief || null,
    secretName: resolved.config.secretName ?? null,
  };
}

/** An API-key agent's settings, as the runner needs them to run a job. */
export interface LoopAgent {
  presetId: string | null;
  info: ProviderInfo;
  /** Never null: the entry has to name the model it calls. */
  model: string;
  brief: string | null;
  /** The person's key. A job cannot ask the server for one, so null rules it out. */
  credential: string | null;
}

/**
 * The agent the loop entry can run for a column, or null when the column runs
 * something else: a CLI tool, which has its own way into a job, or nothing at
 * all. Only the presence of a key is judged here — whether this *repository*
 * can run a job is the runner's question (see `loopRunnerReady` in ./runner).
 */
export async function loopAgentFor(
  projectId: string,
  column: ColumnId,
): Promise<LoopAgent | null> {
  if (agentsOverridden()) return null;
  const resolved = await resolveColumn(projectId, column);
  if (resolved.kind !== "configured") return null;
  const info = providerInfo(resolved.config.provider ?? "anthropic");
  if (!info || info.kind === "cli") return null;
  if (!resolved.config.apiKey) return null;
  return {
    presetId: resolved.presetId,
    info,
    model: resolved.config.model || CODER_MODEL,
    brief: resolved.config.brief || null,
    credential: resolved.config.apiKey,
  };
}

/** The agent the board's assistant runs on, however it is reached. */
export type AssistantAgent =
  | { kind: "none" }
  | { kind: "limited"; reason: string }
  | { kind: "api"; info: ProviderInfo; model: string | null; apiKey: string | null; brief: string | null }
  | { kind: "cli"; agent: CliAgent };

/** The PM's agent, or `chosen` in its place (the PM chat's scout agent). */
export async function assistantAgentFor(projectId: string, chosen?: string): Promise<AssistantAgent> {
  const found = await slotPreset(projectId, "assistant", chosen);
  if (!found) return { kind: "none" };

  const info = providerInfo(found.preset.provider);
  if (!info) return { kind: "none" };
  // The PM's chat turns count toward its agent's token allowance like any run.
  found.preset = await gateAllowance(found.preset);
  const limited = limitReason(found.preset, "the assistant");
  if (limited) return { kind: "limited", reason: limited };
  const apiKey =
    (found.apiKeyCipher ? open(found.apiKeyCipher) : null) ??
    (authMode() === "local" ? envKey(info.id) : null);
  const model = found.preset.model || null;
  const brief = found.preset.prompt.trim() || null;

  if (info.kind === "cli") {
    if (!info.cli || !info.secretName) return { kind: "none" };
    return {
      kind: "cli",
      agent: {
        presetId: found.preset.id,
        info: info as CliAgent["info"],
        model,
        brief,
        secretName: found.preset.secretName ?? null,
        sessionToken: info.cli === "claude" && found.apiKeyCipher ? apiKey : null,
      },
    };
  }
  return { kind: "api", info, model, apiKey, brief };
}

/** The agent that answers a card's chat, however it is reached. */
export type ColumnChatAgent =
  | { kind: "none"; reason: string }
  | { kind: "limited"; reason: string }
  | {
      kind: "api";
      info: ProviderInfo;
      model: string | null;
      apiKey: string | null;
      brief: string | null;
      /** The saved agent answering, so its answer is counted to it. */
      presetId: string | null;
    }
  | { kind: "cli"; info: ProviderInfo; column: ColumnId; agent: CliAgent };

/**
 * The agent to chat with about a card in this column: the same agent the
 * column runs its pipeline stage on. A CLI agent answers from GitHub Actions,
 * a minute or two later, the same way it does the column's work.
 */
export async function columnChatAgentFor(projectId: string, column: ColumnId): Promise<ColumnChatAgent> {
  const unavailable: ColumnChatAgent = { kind: "none", reason: noAgentReason(column) };
  const resolved = await resolveColumn(projectId, column);
  if (resolved.kind === "plain" || resolved.kind === "mock") return unavailable;
  if (resolved.kind === "limited") return { kind: "limited", reason: resolved.reason };
  const info = providerInfo(resolved.config.provider ?? "anthropic");
  if (!info) return unavailable;
  if (info.kind === "cli") {
    const agent = await cliAgentFor(projectId, column);
    return agent ? { kind: "cli", info, column, agent } : unavailable;
  }
  return {
    kind: "api",
    info,
    model: resolved.config.model || null,
    apiKey: resolved.config.apiKey || null,
    brief: resolved.config.brief || null,
    presetId: resolved.presetId,
  };
}
