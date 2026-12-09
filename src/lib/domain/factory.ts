import { z } from "zod";
import type { ColumnAgents } from "./entities";
import type { ColumnId } from "./status";

/**
 * The factory: one person's map of the work, across their projects.
 *
 * Three kinds of thing stand on it. A colony is a project. A pile is a saved
 * agent (its key and model). A building is a stage of work with a prompt and
 * a capacity that every project using it shares. Trails join them: a colony
 * fetches from a pile, its ants carry that model on to a building, and a
 * building passes its finished work to the next.
 */

/** A board must reach this level, on this many projects, before the factory opens. */
export const FACTORY_LEVEL = 30;
export const FACTORY_PROJECTS = 3;

export function factoryProgress(levels: readonly number[]) {
  const ready = levels.filter((lv) => lv >= FACTORY_LEVEL).length;
  return {
    ready,
    needed: FACTORY_PROJECTS,
    level: FACTORY_LEVEL,
    unlocked: ready >= FACTORY_PROJECTS,
  };
}

export function factoryUnlocked(levels: readonly number[]): boolean {
  return factoryProgress(levels).unlocked;
}

interface BuildingKind {
  label: string;
  /** The board column whose work it does. Null for a building only the factory has. */
  column: ColumnId | null;
  unit: "cards" | "points";
  capacity: number;
  /** False for a machine: it runs on no model, so no pile supplies it and it has no prompt. */
  ants: boolean;
}

/**
 * Every kind of building. Those with a column stand for it and are what a
 * new map starts with; the rest exist only in the factory.
 */
export const BUILDINGS = {
  product: {
    label: "Product",
    column: "backlog",
    unit: "cards",
    capacity: 3,
    ants: true,
  },
  architect: {
    label: "Architect",
    column: "todo",
    unit: "cards",
    capacity: 2,
    ants: true,
  },
  coders: {
    label: "Coders",
    column: "in_progress",
    unit: "points",
    capacity: 13,
    ants: true,
  },
  reviewer: {
    label: "Reviewers",
    column: "in_review",
    unit: "points",
    capacity: 13,
    ants: true,
  },
  stakeholder: {
    label: "Stakeholder",
    column: null,
    unit: "cards",
    capacity: 3,
    ants: true,
  },
  design: {
    label: "Design",
    column: null,
    unit: "cards",
    capacity: 2,
    ants: true,
  },
  qa: { label: "QA", column: null, unit: "points", capacity: 13, ants: true },
  evaluation: {
    label: "Evaluation",
    column: null,
    unit: "cards",
    capacity: 2,
    ants: true,
  },
  summary: {
    label: "Summary",
    column: "done",
    unit: "cards",
    capacity: 1,
    ants: true,
  },
  gate: {
    label: "Approve gate",
    column: null,
    unit: "cards",
    capacity: 1,
    ants: false,
  },
  ship: {
    label: "Ship",
    column: null,
    unit: "cards",
    capacity: 1,
    ants: false,
  },
  playtest: {
    label: "Playtest",
    column: null,
    unit: "cards",
    capacity: 1,
    ants: false,
  },
} as const satisfies Record<string, BuildingKind>;

export type BuildingType = keyof typeof BUILDINGS;
export const BUILDING_TYPES = Object.keys(BUILDINGS) as BuildingType[];
/** The buildings a map never saved starts with: one per board column that has an agent. */
export const STARTING_BUILDINGS = BUILDING_TYPES.filter(
  (t) => BUILDINGS[t].column !== null,
);

export const MAX_CAPACITY = 40;
export const MAX_SCOUTS = 4;

const at = {
  x: z.number().int().min(0).max(20_000),
  y: z.number().int().min(0).max(20_000),
};
const id = z.string().min(1).max(64);

const colonySchema = z.object({
  id,
  kind: z.literal("colony"),
  projectId: id,
  ...at,
});
const pileSchema = z.object({
  id,
  kind: z.literal("pile"),
  presetId: id,
  ...at,
});
const buildingSchema = z.object({
  id,
  kind: z.literal("building"),
  type: z.enum(BUILDING_TYPES as [BuildingType, ...BuildingType[]]),
  capacity: z.number().int().min(1).max(MAX_CAPACITY),
  scouts: z.number().int().min(1).max(MAX_SCOUTS),
  /** Replaces the built-in brief. Null keeps it. */
  prompt: z.string().max(20_000).nullable(),
  overrideMinutes: z.number().int().min(1).max(1440).nullable(),
  overrideAttempts: z.number().int().min(1).max(50).nullable(),
  ...at,
});
const trailSchema = z.object({
  id,
  from: id,
  to: id,
  /** On a trail out of a pile: the projects whose ants carry along it. */
  projectIds: z.array(id).max(200).optional(),
});

export const factorySchema = z.object({
  nodes: z
    .array(
      z.discriminatedUnion("kind", [colonySchema, pileSchema, buildingSchema]),
    )
    .max(500),
  trails: z.array(trailSchema).max(2000),
});

export type Factory = z.infer<typeof factorySchema>;
export type FactoryNode = Factory["nodes"][number];
export type Colony = z.infer<typeof colonySchema>;
export type Pile = z.infer<typeof pileSchema>;
export type Building = z.infer<typeof buildingSchema>;
export type Trail = z.infer<typeof trailSchema>;
export type TrailKind = "fetch" | "supply" | "pass";

/** What a trail from one node to another would be, or null when it makes no sense. */
export function trailKind(
  from: FactoryNode | undefined,
  to: FactoryNode | undefined,
): TrailKind | null {
  if (!from || !to || from.id === to.id) return null;
  if (from.kind === "colony" && to.kind === "pile") return "fetch";
  // A machine runs on no model: nothing is carried to it.
  if (from.kind === "pile" && to.kind === "building")
    return BUILDINGS[to.type].ants ? "supply" : null;
  if (from.kind === "building" && to.kind === "building") return "pass";
  return null;
}

const byId = (factory: Factory) => new Map(factory.nodes.map((n) => [n.id, n]));

/** Which pile each project's ants bring to a building: only from piles that project fetches from. */
export function suppliers(
  factory: Factory,
  buildingId: string,
): Array<{ projectId: string; presetId: string }> {
  const nodes = byId(factory);
  const fetches = new Set<string>();
  for (const t of factory.trails) {
    const from = nodes.get(t.from);
    if (from?.kind === "colony" && nodes.get(t.to)?.kind === "pile")
      fetches.add(`${from.projectId}:${t.to}`);
  }
  const found: Array<{ projectId: string; presetId: string }> = [];
  for (const t of factory.trails) {
    const pile = nodes.get(t.from);
    if (t.to !== buildingId || pile?.kind !== "pile") continue;
    for (const projectId of t.projectIds ?? []) {
      if (
        fetches.has(`${projectId}:${pile.id}`) &&
        !found.some((s) => s.projectId === projectId)
      ) {
        found.push({ projectId, presetId: pile.presetId });
      }
    }
  }
  return found;
}

/**
 * Lays a trail, the right way round whichever end it was drawn from. A trail
 * out of a pile carries the given project, or every project fetching from
 * that pile when none is named. Returns the factory unchanged when the trail
 * makes no sense.
 */
export function connect(
  factory: Factory,
  a: string,
  b: string,
  trailId: string,
  carrierProjectId?: string,
): Factory {
  const nodes = byId(factory);
  let from = nodes.get(a);
  let to = nodes.get(b);
  if (!trailKind(from, to)) [from, to] = [to, from];
  const kind = trailKind(from, to);
  if (!kind || !from || !to) return factory;
  const had = factory.trails.find((t) => t.from === from.id && t.to === to.id);
  if (kind !== "supply") {
    return had
      ? factory
      : {
          ...factory,
          trails: [
            ...factory.trails,
            { id: trailId, from: from.id, to: to.id },
          ],
        };
  }
  const fetching = factory.trails.flatMap((t) => {
    const colony = nodes.get(t.from);
    return t.to === from.id && colony?.kind === "colony"
      ? [colony.projectId]
      : [];
  });
  const who = carrierProjectId ? [carrierProjectId] : fetching;
  if (who.length === 0) return factory;
  const projectIds = [...new Set([...(had?.projectIds ?? []), ...who])];
  if (had)
    return {
      ...factory,
      trails: factory.trails.map((t) => (t === had ? { ...t, projectIds } : t)),
    };
  return {
    ...factory,
    trails: [
      ...factory.trails,
      { id: trailId, from: from.id, to: to.id, projectIds },
    ],
  };
}

/** Why a stored or posted factory cannot be kept, one line each. Empty when it can. */
export function problems(factory: Factory): string[] {
  const found: string[] = [];
  const nodes = byId(factory);
  if (nodes.size !== factory.nodes.length)
    found.push("Two things on the map share an id.");
  const seen = new Set<string>();
  for (const n of factory.nodes) {
    const key =
      n.kind === "colony"
        ? `colony:${n.projectId}`
        : n.kind === "pile"
          ? `pile:${n.presetId}`
          : null;
    if (key && seen.has(key))
      found.push(
        n.kind === "colony"
          ? "A project has two colonies."
          : "An agent has two piles.",
      );
    if (key) seen.add(key);
  }
  const trails = new Set<string>();
  for (const t of factory.trails) {
    if (!trailKind(nodes.get(t.from), nodes.get(t.to)))
      found.push(`Trail ${t.id} joins two things that cannot be joined.`);
    if (trails.has(`${t.from}>${t.to}`))
      found.push(`Trail ${t.id} is laid twice.`);
    trails.add(`${t.from}>${t.to}`);
  }
  return found;
}

/**
 * Drops what no longer exists: colonies of projects and piles of agents that
 * are gone, the trails that touched them, and the projects named on a supply
 * trail that have left the map.
 */
export function reconcile(
  factory: Factory,
  projectIds: ReadonlySet<string>,
  presetIds: ReadonlySet<string>,
): Factory {
  const nodes = factory.nodes.filter(
    (n) =>
      (n.kind !== "colony" || projectIds.has(n.projectId)) &&
      (n.kind !== "pile" || presetIds.has(n.presetId)),
  );
  const kept = new Set(nodes.map((n) => n.id));
  const onMap = new Set(
    nodes.flatMap((n) => (n.kind === "colony" ? [n.projectId] : [])),
  );
  const trails = factory.trails
    .filter((t) => kept.has(t.from) && kept.has(t.to))
    .map((t) =>
      t.projectIds
        ? { ...t, projectIds: t.projectIds.filter((p) => onMap.has(p)) }
        : t,
    );
  return { nodes, trails };
}

/** Of the buildings that pass `fits`, the first `projectId` brings an agent to, with that agent. */
function suppliedBy(
  factory: Factory,
  projectId: string,
  fits: (b: Building) => boolean,
): { buildings: Building[]; building?: Building; presetId?: string } {
  const buildings = factory.nodes.filter(
    (n): n is Building => n.kind === "building" && fits(n),
  );
  for (const building of buildings) {
    const s = suppliers(factory, building.id).find(
      (x) => x.projectId === projectId,
    );
    if (s) return { buildings, building, presetId: s.presetId };
  }
  return { buildings };
}

/**
 * The building that does a column's work for `projectId` and the agent it
 * brings there: of several, the one it has a trail to. No building when none
 * stands, no agent when the project has no trail to one. Null for a column no
 * kind of building does.
 */
export function stageOf(
  factory: Factory,
  projectId: string,
  column: ColumnId,
): { building: Building | null; presetId: string | null } | null {
  if (!BUILDING_TYPES.some((t) => BUILDINGS[t].column === column)) return null;
  const found = suppliedBy(
    factory,
    projectId,
    (b) => BUILDINGS[b.type].column === column,
  );
  return {
    building: found.building ?? found.buildings[0] ?? null,
    presetId: found.presetId ?? null,
  };
}

/** The building of a kind `projectId` carries an agent to, with that agent; null when no trail reaches one. */
export function stationOf(
  factory: Factory,
  projectId: string,
  type: BuildingType,
): { building: Building; presetId: string } | null {
  const found = suppliedBy(factory, projectId, (b) => b.type === type);
  return found.building && found.presetId
    ? { building: found.building, presetId: found.presetId }
    : null;
}

/** What a ticket takes of a building counted in points: an unsized one counts as 1. */
export function pointsOf(card: { storyPoints?: number | null }): number {
  return Math.max(1, card.storyPoints ?? 1);
}

/**
 * Whether a building with `used` taken has room for `need` more. A job
 * bigger than the whole building would never start: it may when it is empty.
 */
export function hasRoom(capacity: number, used: number, need: number): boolean {
  return used + need <= capacity || used === 0;
}

/**
 * The projects whose ants walk a trail: the colony's own on its way to a
 * pile, those carrying along a supply trail, and on a trail between
 * buildings, every project whose work the first building does.
 */
export function walkers(factory: Factory, trail: Trail): string[] {
  const nodes = byId(factory);
  const from = nodes.get(trail.from);
  const to = nodes.get(trail.to);
  const kind = trailKind(from, to);
  if (!kind || !from || !to) return [];
  if (from.kind === "colony") return [from.projectId];
  if (kind === "supply")
    return suppliers(factory, to.id)
      .filter(
        (s) =>
          trail.projectIds?.includes(s.projectId) &&
          from.kind === "pile" &&
          s.presetId === from.presetId,
      )
      .map((s) => s.projectId);
  return suppliers(factory, from.id).map((s) => s.projectId);
}

/** What sits in each column of each project's board right now. */
export type Load = Readonly<
  Record<string, Partial<Record<ColumnId, { cards: number; points: number }>>>
>;

/**
 * How full a building is: the work in its column on every project that
 * brings it a model, counted in the building's own unit. A project that
 * brings none has no work here, whatever its board holds.
 */
export function usage(
  factory: Factory,
  building: Building,
  load: Load,
): { used: number; capacity: number; unit: "cards" | "points" } {
  const { column, unit } = BUILDINGS[building.type];
  // A building with no column has no board work to count yet.
  const used = column
    ? suppliers(factory, building.id).reduce(
        (sum, s) => sum + (load[s.projectId]?.[column]?.[unit] ?? 0),
        0,
      )
    : 0;
  return { used, capacity: building.capacity, unit };
}

/** Where the default factory puts things, in map pixels. */
const GRID = { left: 40, garden: 122, soil: 352, column: 220, row: 190 };

/**
 * The factory a person starts with: today's board, drawn as a map. One colony
 * per project, one pile per saved agent their columns run, the pre-fab
 * buildings in a line, and the trails that make each project's ants carry its
 * column's agent to that column's building.
 */
export function defaultFactory(
  projects: ReadonlyArray<{ id: string }>,
  agents: Readonly<Record<string, ColumnAgents>>,
): Factory {
  const nodes: FactoryNode[] = [];
  const trails: Trail[] = [];
  const trail = (from: string, to: string, projectId?: string) => {
    const had = trails.find((t) => t.from === from && t.to === to);
    if (had) {
      if (projectId && !had.projectIds?.includes(projectId))
        had.projectIds = [...(had.projectIds ?? []), projectId];
      return;
    }
    trails.push({
      id: `t${trails.length + 1}`,
      from,
      to,
      ...(projectId ? { projectIds: [projectId] } : {}),
    });
  };

  STARTING_BUILDINGS.forEach((type, i) => {
    nodes.push({
      id: type,
      kind: "building",
      type,
      capacity: BUILDINGS[type].capacity,
      scouts: 1,
      prompt: null,
      overrideMinutes: null,
      overrideAttempts: null,
      x: GRID.left + GRID.column * (i + 1),
      y: GRID.soil,
    });
    if (i > 0) trail(STARTING_BUILDINGS[i - 1]!, type);
  });

  const piles = new Map<string, string>();
  projects.forEach((project, row) => {
    const colony = `colony-${project.id}`;
    nodes.push({
      id: colony,
      kind: "colony",
      projectId: project.id,
      x: GRID.left,
      y: GRID.soil + GRID.row * row,
    });
    for (const type of STARTING_BUILDINGS) {
      const presetId = agents[project.id]?.[BUILDINGS[type].column!];
      if (!presetId) continue;
      let pile = piles.get(presetId);
      if (!pile) {
        pile = `pile-${presetId}`;
        nodes.push({
          id: pile,
          kind: "pile",
          presetId,
          x: GRID.left + GRID.column * piles.size,
          y: GRID.garden,
        });
        piles.set(presetId, pile);
      }
      trail(colony, pile);
      trail(pile, type, project.id);
    }
  });
  return { nodes, trails };
}
