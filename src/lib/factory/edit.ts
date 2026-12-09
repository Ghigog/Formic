import {
  BUILDINGS,
  MAX_CAPACITY,
  MAX_SCOUTS,
  trailKind,
  type Building,
  type BuildingType,
  type Factory,
} from "@/lib/domain/factory";
import { ART, GROUND, PLATE } from "./geometry";

const clamp = (n: number, min: number, max: number) =>
  Math.min(max, Math.max(min, Math.round(n)));

/** The lowest a pile's plate may sit, and the highest anything in the soil may. */
export const GARDEN_FLOOR = GROUND - PLATE.h - 16;
export const SOIL_CEILING = GROUND + ART.h + 8;

/** Puts a thing somewhere else. Piles stay in the garden; everything else stays in the soil. */
export function move(
  factory: Factory,
  id: string,
  x: number,
  y: number,
): Factory {
  return {
    ...factory,
    nodes: factory.nodes.map((n) =>
      n.id !== id
        ? n
        : {
            ...n,
            x: clamp(x, 0, 20_000),
            y:
              n.kind === "pile"
                ? clamp(y, ART.h, GARDEN_FLOOR)
                : clamp(y, SOIL_CEILING, 20_000),
          },
    ),
  };
}

/** A building's id: its kind, numbered from the second of that kind on. */
export function freshBuildingId(factory: Factory, type: BuildingType): string {
  const ids = new Set(factory.nodes.map((n) => n.id));
  let n = 1;
  let id: string = type;
  while (ids.has(id)) id = `${type}-${++n}`;
  return id;
}

/** Raises a building with its usual settings, centred where the ground was tapped. Any kind, as many as wanted. */
export function build(
  factory: Factory,
  type: BuildingType,
  at: { x: number; y: number },
): Factory {
  const id = freshBuildingId(factory, type);
  const raised: Factory = {
    ...factory,
    nodes: [
      ...factory.nodes,
      {
        id,
        kind: "building",
        type,
        capacity: BUILDINGS[type].capacity,
        scouts: 1,
        prompt: null,
        overrideMinutes: null,
        overrideAttempts: null,
        x: 0,
        y: 0,
      },
    ],
  };
  return move(raised, id, at.x - PLATE.w / 2, at.y - PLATE.h / 2);
}

/** Takes a building down, and every trail that touched it. Colonies and piles are not ours to remove. */
export function demolish(factory: Factory, id: string): Factory {
  if (factory.nodes.find((n) => n.id === id)?.kind !== "building")
    return factory;
  return {
    nodes: factory.nodes.filter((n) => n.id !== id),
    trails: factory.trails.filter((t) => t.from !== id && t.to !== id),
  };
}

export function cut(factory: Factory, trailId: string): Factory {
  return { ...factory, trails: factory.trails.filter((t) => t.id !== trailId) };
}

/** Says which projects carry along a supply trail. With none left the trail goes. */
export function carriers(
  factory: Factory,
  trailId: string,
  projectIds: readonly string[],
): Factory {
  const trail = factory.trails.find((t) => t.id === trailId);
  if (!trail) return factory;
  const nodes = new Map(factory.nodes.map((n) => [n.id, n]));
  if (trailKind(nodes.get(trail.from), nodes.get(trail.to)) !== "supply")
    return factory;
  if (projectIds.length === 0) return cut(factory, trailId);
  return {
    ...factory,
    trails: factory.trails.map((t) =>
      t === trail ? { ...t, projectIds: [...new Set(projectIds)] } : t,
    ),
  };
}

export type Tuning = Partial<
  Pick<
    Building,
    "capacity" | "scouts" | "prompt" | "overrideMinutes" | "overrideAttempts"
  >
>;

/** Changes a building's settings, kept inside what the map allows. An empty prompt means the app's own. */
export function tune(factory: Factory, id: string, patch: Tuning): Factory {
  const within = (n: number | null | undefined, max: number) =>
    n == null || !Number.isFinite(n) ? null : clamp(n, 1, max);
  return {
    ...factory,
    nodes: factory.nodes.map((n) => {
      if (n.id !== id || n.kind !== "building") return n;
      const next = { ...n };
      if (patch.capacity !== undefined)
        next.capacity = within(patch.capacity, MAX_CAPACITY) ?? n.capacity;
      if (patch.scouts !== undefined)
        next.scouts = within(patch.scouts, MAX_SCOUTS) ?? n.scouts;
      if (patch.prompt !== undefined)
        next.prompt = patch.prompt?.trim()
          ? patch.prompt.slice(0, 20_000)
          : null;
      if (patch.overrideMinutes !== undefined)
        next.overrideMinutes = within(patch.overrideMinutes, 1440);
      if (patch.overrideAttempts !== undefined)
        next.overrideAttempts = within(patch.overrideAttempts, 50);
      return next;
    }),
  };
}

/** A trail id no trail on the map has yet. */
export function freshTrailId(factory: Factory): string {
  const taken = new Set(factory.trails.map((t) => t.id));
  let n = factory.trails.length + 1;
  while (taken.has(`t${n}`)) n++;
  return `t${n}`;
}
