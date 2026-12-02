import type { BoardCard, BugSeverity } from "@/lib/domain/entities";
import { columnFor } from "@/lib/domain/status";
import { SENTINELS } from "@/lib/sentinels/roster";

/**
 * The colony's rules: points, levels and the heat multiplier.
 *
 * Everything is derived from the board. The server stamps each ticket with
 * what its merge scored at the moment it merged (see mergeScore), so every
 * browser agrees on the score, the heat and the level.
 */

/** XP per level. */
export const XP_PER_LEVEL = 50;
/** The top level. XP stops here; points keep coming, and Queens and golden bells are unlimited. */
export const MAX_LEVEL = 99;
/** The most XP there is: (MAX_LEVEL - 1) levels of XP_PER_LEVEL. */
export const MAX_XP = (MAX_LEVEL - 1) * XP_PER_LEVEL;

/** Whether a level is the top one. */
export function isMaxLevel(level: number): boolean {
  return level >= MAX_LEVEL;
}
/** What reporting a bug costs, in points. Never XP: levels only go up. */
export const BUG_COST = 5;
/** How long one heat stack lasts. */
export const HEAT_WINDOW_MS = 45 * 60_000;
/** Most heat stacks at once. */
export const HEAT_MAX = 6;

export const RANKS = [
  "Scout",
  "Forager",
  "Worker",
  "Nurse",
  "Soldier",
  "Architect",
  "Tunneler",
  "Queen’s Guard",
  "Matriarch",
  "Queen",
] as const;

/**
 * The level schedule runs to Lv 34, one unlock a level after the first: a bug
 * shape, a colour, a Sentinel (see roster.ts) or a colony rule (see reserve.ts).
 */
export const MAX_UNLOCK_LEVEL = 34;

export type BugShape =
  | "ant"
  | "beetle"
  | "ladybird"
  | "caterpillar"
  | "spider"
  | "moth"
  | "bumblebee"
  | "stag"
  | "mosquito";
export type BugColor =
  | "umber"
  | "crimson"
  | "ochre"
  | "moss"
  | "jade"
  | "slate"
  | "anthracite"
  | "plum"
  | "terracotta";

export const SHAPE_UNLOCKS: ReadonlyArray<{ key: BugShape; label: string; lv: number }> = [
  { key: "ant", label: "Ant", lv: 1 },
  { key: "ladybird", label: "Ladybird", lv: 8 },
  { key: "caterpillar", label: "Caterpillar", lv: 11 },
  { key: "spider", label: "Spider", lv: 14 },
  { key: "moth", label: "Moth", lv: 20 },
  { key: "bumblebee", label: "Bumblebee", lv: 24 },
  { key: "beetle", label: "Beetle", lv: 25 },
  { key: "stag", label: "Stag beetle", lv: 29 },
  { key: "mosquito", label: "Mosquito", lv: 31 },
];

export const COLOR_UNLOCKS: ReadonlyArray<{ key: BugColor; label: string; hex: string; lv: number }> = [
  { key: "umber", label: "Umber", hex: "#4A2F22", lv: 1 },
  { key: "crimson", label: "Crimson", hex: "#B3261E", lv: 5 },
  { key: "ochre", label: "Ochre", hex: "#A86A04", lv: 12 },
  { key: "moss", label: "Moss", hex: "#5B6B2E", lv: 16 },
  { key: "jade", label: "Jade", hex: "#2E6B31", lv: 19 },
  { key: "slate", label: "Slate", hex: "#4A5A66", lv: 23 },
  { key: "anthracite", label: "Anthracite", hex: "#1C1917", lv: 26 },
  { key: "plum", label: "Plum", hex: "#6A2C55", lv: 30 },
  { key: "terracotta", label: "Terracotta", hex: "#C4561A", lv: 33 },
];

/** The level that lowers the least reserve to one. */
export const RESERVE_ONE_LEVEL = 7;
/** The level that lets 3 scouts go out on one ticket. */
export const THREE_SCOUTS_LEVEL = 10;
/** The level that drops the least reserve to none. */
export const NO_RESERVE_LEVEL = 17;
/** The level that lets 4 scouts go out on one ticket. */
export const FOUR_SCOUTS_LEVEL = 22;
/** The level that lets idle reserve slots send scouts out on their own. */
export const AUTO_SCOUT_LEVEL = 27;

/** The level that earns the first golden bell; one more every this many levels. */
export const GOLDEN_BELL_LEVEL = 5;

export const COLONY_UNLOCKS: ReadonlyArray<{ key: string; label: string; lv: number }> = [
  // The automatic cap, min(8, level + 1): reserve.ts autoColonySize.
  ...[3, 4, 5, 6, 7, 8].map((n) => ({ key: `agents-${n}`, label: `${n} agents at once`, lv: n - 1 })),
  { key: "reserve-1", label: "a reserve of 1", lv: RESERVE_ONE_LEVEL },
  { key: "scouts-3", label: "3 scouts a ticket", lv: THREE_SCOUTS_LEVEL },
  { key: "reserve-0", label: "no reserve", lv: NO_RESERVE_LEVEL },
  { key: "scouts-4", label: "4 scouts a ticket", lv: FOUR_SCOUTS_LEVEL },
  { key: "auto-scout", label: "Auto-scout", lv: AUTO_SCOUT_LEVEL },
  { key: "golden-bell", label: "a golden bell every 5 levels", lv: GOLDEN_BELL_LEVEL },
];

/** Whether a bug style is open at this level. Unknown keys read as locked. */
export function styleUnlocked(style: { shape: BugShape; color: BugColor }, level: number): boolean {
  const shape = SHAPE_UNLOCKS.find((u) => u.key === style.shape);
  const color = COLOR_UNLOCKS.find((u) => u.key === style.color);
  return Boolean(shape && color && shape.lv <= level && color.lv <= level);
}

export const SENTINEL_UNLOCKS: ReadonlyArray<{ key: string; label: string; lv: number }> = SENTINELS.map((s) => ({
  key: s.id,
  label: s.name,
  lv: s.unlockLevel,
}));

/** The level that unlocks Playtest: run what Done holds in a sandbox, with the PM beside it. */
export const PLAYTEST_LEVEL = 15;

/**
 * The board features that stay hidden until the colony reaches their level, in
 * level order. General chat and the points, with heat, are always on, so they
 * are not here.
 */
export const FEATURE_UNLOCKS = [
  { key: "sentinels", label: "Sentinels", lv: 2 },
  { key: "timeline", label: "Timeline", lv: 10 },
  { key: "playtest", label: "Playtest", lv: PLAYTEST_LEVEL },
  { key: "kpis", label: "KPIs", lv: 20 },
] as const;

export type FeatureKey = (typeof FEATURE_UNLOCKS)[number]["key"];

/** Whether a board at this level has the feature. */
export function featureUnlocked(feature: FeatureKey, level: number): boolean {
  const f = FEATURE_UNLOCKS.find((u) => u.key === feature);
  return Boolean(f && f.lv <= level);
}

/** The features that arrive at exactly this level. */
export function featuresAt(level: number): FeatureKey[] {
  return FEATURE_UNLOCKS.filter((u) => u.lv === level).map((u) => u.key);
}

const ALL_UNLOCKS = [...SHAPE_UNLOCKS, ...COLOR_UNLOCKS, ...SENTINEL_UNLOCKS, ...COLONY_UNLOCKS, ...FEATURE_UNLOCKS];

export function levelOf(xp: number): number {
  return Math.min(MAX_LEVEL, Math.floor(Math.max(0, xp) / XP_PER_LEVEL) + 1);
}

/** Levels spent at each rank: a new rank every three levels, Queen from Lv 28. */
export const LEVELS_PER_RANK = 3;

export function rankOf(level: number): string {
  const i = Math.floor((Math.max(1, level) - 1) / LEVELS_PER_RANK);
  return RANKS[Math.min(i, RANKS.length - 1)]!;
}

/** Queens earned at a level: one for each level gained since Lv 1. Unlimited (Infinity) at the top level. */
export function queensEarned(level: number): number {
  if (isMaxLevel(level)) return Infinity;
  return Math.max(0, level - 1);
}

/** Golden bells earned at a level: one for every fifth level, with no cap. */
export function goldenBellsEarned(level: number): number {
  return Math.floor(Math.max(0, level) / GOLDEN_BELL_LEVEL);
}

/** Golden bells still to arm, given how many have been used. */
export function goldenBellsLeft(level: number, used: number): number {
  if (isMaxLevel(level)) return Infinity;
  return Math.max(0, goldenBellsEarned(level) - used);
}

/** What a level unlocks, by label. */
export function unlocksAt(level: number): string[] {
  return ALL_UNLOCKS.filter((u) => u.lv === level).map((u) => u.label);
}

/** The next level that unlocks anything, and what. Null once all are in. */
export function nextUnlock(level: number): { level: number; labels: string[] } | null {
  const ahead = ALL_UNLOCKS.filter((u) => u.lv > level);
  if (!ahead.length) return null;
  const lv = Math.min(...ahead.map((u) => u.lv));
  // A shape stays a surprise until its level.
  const shapes = new Set(SHAPE_UNLOCKS.map((u) => u.label));
  const labels = unlocksAt(lv).map((l) => (shapes.has(l) ? "a new bug" : l));
  return { level: lv, labels };
}

/** A ticket written for an Epic, as opposed to a raw idea or the Epic itself. */
function isEpicTicket(card: BoardCard): boolean {
  return card.kind === "ticket" && Boolean(card.epicId);
}

/** A ticket on its own (no Epic of its own to belong to) is a detached ticket of a holder Epic. */
function isOwnCard(card: BoardCard): boolean {
  return !isEpicTicket(card) || Boolean(card.detached);
}

/**
 * A card the owner marked as a bug, and that reports it itself. Tickets an
 * architect wrote for a bug epic are bugs too (see isBug) but do not report
 * another one. This is what costs points.
 */
export function isBugReport(card: BoardCard): boolean {
  return isOwnCard(card) && card.workType === "bug";
}

/**
 * A card that is a bug, and so carries the bug label: a bug report, or a
 * ticket of a bug Epic.
 */
export function isBug(card: BoardCard, epics: ReadonlyMap<string, BoardCard>): boolean {
  if (isOwnCard(card)) return card.workType === "bug";
  const epic = epics.get(card.epicId!);
  return epic ? epic.workType === "bug" : false;
}

/** A bug's severity: its own, or its Epic's when it has none. Null for anything that is not a bug. */
export function bugSeverityOf(card: BoardCard, epics: ReadonlyMap<string, BoardCard>): BugSeverity | null {
  if (!isBug(card, epics)) return null;
  return card.bugSeverity ?? (card.epicId ? (epics.get(card.epicId)?.bugSeverity ?? null) : null);
}

/** A card the owner marked as a spike. Never costs points. */
export function isSpike(card: BoardCard): boolean {
  return card.workType === "spike";
}

/**
 * A bug that is done with. A bug report is squashed once handed to the
 * agents; a bug ticket of an Epic, once it is merged.
 */
export function isSquashed(card: BoardCard): boolean {
  if (isEpicTicket(card)) return card.status === "merged";
  return columnFor(card.status, card.stalledIn) !== "backlog";
}

/** Story points a ticket is worth. Unestimated work counts as 1. */
export function pointsOf(card: BoardCard): number {
  return card.storyPoints ?? 1;
}

/** An epic's completion bonus: the story points of everything it merged. */
export function epicBonus(epic: BoardCard, cards: BoardCard[]): number {
  return cards
    .filter((c) => c.kind === "ticket" && c.epicId === epic.id)
    .reduce((n, c) => n + pointsOf(c), 0);
}

/** A merged ticket's points: as the server scored them, or 1× from before it did. */
export function mergePoints(card: BoardCard): number {
  return card.mergePoints ?? pointsOf(card);
}

export interface EpicTally {
  tickets: Array<{ id: string; key: string; title: string; pts: number; mult: number }>;
  bonus: number;
  /** Every point the epic earned: its merges and its bonus. */
  total: number;
}

/** What an epic scored, ticket by ticket, with its completion bonus on top. */
export function epicTally(epic: BoardCard, cards: BoardCard[]): EpicTally {
  const tickets = cards
    .filter((c) => c.kind === "ticket" && c.epicId === epic.id && c.status === "merged")
    .map((c) => ({ id: c.id, key: c.key, title: c.title, pts: mergePoints(c), mult: c.mergeMultiplier ?? 1 }));
  const bonus = epicBonus(epic, cards);
  return { tickets, bonus, total: tickets.reduce((n, t) => n + t.pts, 0) + bonus };
}

export interface Score {
  /** Every point ever earned, uncapped. */
  earned: number;
  /** XP: earned, stopping at MAX_XP. Drives the level. */
  xp: number;
  /** Earned less bug penalties. What the header counts. */
  points: number;
  level: number;
  rank: string;
  /** XP into the current level. */
  intoLevel: number;
  bugs: number;
  squashed: number;
}

export function scoreOf(cards: BoardCard[]): Score {
  let earned = 0;
  let bugs = 0;
  let squashed = 0;
  for (const card of cards) {
    if (card.kind === "ticket" && card.status === "merged") earned += mergePoints(card);
    if (card.kind === "epic" && card.status === "merged") earned += epicBonus(card, cards);
    if (isBugReport(card)) {
      bugs++;
      if (isSquashed(card)) squashed++;
    }
  }
  const level = levelOf(earned);
  return {
    earned,
    xp: Math.min(earned, MAX_XP),
    points: Math.max(0, earned - bugs * BUG_COST),
    level,
    rank: rankOf(level),
    intoLevel: isMaxLevel(level) ? XP_PER_LEVEL : earned % XP_PER_LEVEL,
    bugs,
    squashed,
  };
}

export function multiplierOf(stackCount: number): number {
  return 1 + 0.5 * Math.min(HEAT_MAX, stackCount);
}

/**
 * What a merge scores, given how many of the project's tickets merged in
 * the window before it. Each of those is a heat stack.
 */
export function mergeScore(storyPoints: number | null | undefined, recentMerges: number) {
  const mult = multiplierOf(recentMerges);
  return { pts: Math.round((storyPoints ?? 1) * mult), mult };
}

/**
 * The heat right now: one stack per merge in the last window, newest six,
 * each as the epoch ms it expires at, soonest first.
 */
export function heatStacks(cards: BoardCard[], now: number): number[] {
  return cards
    .map((c) => (c.mergedAt ? new Date(c.mergedAt).getTime() + HEAT_WINDOW_MS : 0))
    .filter((t) => t > now)
    .sort((a, b) => a - b)
    .slice(-HEAT_MAX);
}

/** Grade for points per story point merged (merge heat; 2.0 is the floor, 5.0 the ceiling). Colours are design tokens. */
export const GRADES: ReadonlyArray<{ min: number; grade: "S" | "A" | "B" | "C"; color: string }> = [
  { min: 4.5, grade: "S", color: "var(--clay)" },
  { min: 3.5, grade: "A", color: "var(--jade)" },
  { min: 2.5, grade: "B", color: "var(--text-muted)" },
  { min: 0, grade: "C", color: "var(--crimson)" },
];

export function gradeOf(yieldRatio: number) {
  return GRADES.find((g) => yieldRatio >= g.min) ?? GRADES[GRADES.length - 1]!;
}
