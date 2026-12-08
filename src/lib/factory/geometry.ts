import {
  trailKind,
  type Factory,
  type FactoryNode,
} from "@/lib/domain/factory";

/** Every node's label plate, and the building that stands on it, in map pixels. */
export const PLATE = { w: 152, h: 72 } as const;
export const ART = { w: 152, h: 104 } as const;
/** Where the garden ends and the soil begins. */
export const GROUND = 210;
const BOW = 56;
const MARGIN = 220;

export interface TrailShape {
  id: string;
  /** An SVG path, from the trail's start to its end. */
  d: string;
  length: number;
}

const s = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  vertical: boolean,
) => {
  if (vertical) {
    const m = (y1 + y2) / 2;
    return `M${x1} ${y1} C${x1} ${m} ${x2} ${m} ${x2} ${y2}`;
  }
  const m = (x1 + x2) / 2;
  return `M${x1} ${y1} C${m} ${y1} ${m} ${y2} ${x2} ${y2}`;
};

/**
 * The curve a trail takes between two plates. A trail out of a pile drops
 * from its underside onto the building; two plates in one column join top
 * to bottom, bowing round the side when a third stands between them; the
 * rest join side to side.
 */
export function trailShape(
  from: FactoryNode,
  to: FactoryNode,
  nodes: readonly FactoryNode[],
  id = "",
): TrailShape {
  const { w, h } = PLATE;
  const stacked = from.x < to.x + w && to.x < from.x + w;
  if (stacked) {
    const lo = Math.min(from.y, to.y);
    const hi = Math.max(from.y, to.y);
    const blocked = nodes.some(
      (n) =>
        n !== from &&
        n !== to &&
        n.x < from.x + w &&
        from.x < n.x + w &&
        n.y > lo &&
        n.y < hi,
    );
    if (blocked) {
      const x1 = from.x + w;
      const x2 = to.x + w;
      const y1 = from.y + h / 2;
      const y2 = to.y + h / 2;
      return {
        id,
        d: `M${x1} ${y1} C${x1 + BOW} ${y1} ${x2 + BOW} ${y2} ${x2} ${y2}`,
        length: Math.abs(y2 - y1) + 40,
      };
    }
  }
  if (stacked || from.kind === "pile") {
    const down = to.y > from.y;
    const x1 = from.x + w / 2;
    const y1 = down ? from.y + h : from.y;
    const x2 = to.x + w / 2;
    const y2 = down ? to.y : to.y + h;
    return {
      id,
      d: s(x1, y1, x2, y2, true),
      length: Math.abs(x2 - x1) + Math.abs(y2 - y1),
    };
  }
  const right = to.x > from.x;
  const x1 = right ? from.x + w : from.x;
  const y1 = from.y + h / 2;
  const x2 = right ? to.x : to.x + w;
  const y2 = to.y + h / 2;
  return {
    id,
    d: s(x1, y1, x2, y2, false),
    length: Math.abs(x2 - x1) + Math.abs(y2 - y1),
  };
}

/** Every trail that can be drawn, as a curve. A trail between things that cannot be joined is left out. */
export function trailShapes(factory: Factory): TrailShape[] {
  const nodes = new Map(factory.nodes.map((n) => [n.id, n]));
  return factory.trails.flatMap((t) => {
    const from = nodes.get(t.from);
    const to = nodes.get(t.to);
    return from && to && trailKind(from, to)
      ? [trailShape(from, to, factory.nodes, t.id)]
      : [];
  });
}

/** The map: big enough for everything on it with room to build, and never smaller than a desktop screen. */
export function mapSize(factory: Factory): { width: number; height: number } {
  const right = Math.max(0, ...factory.nodes.map((n) => n.x + PLATE.w));
  const bottom = Math.max(0, ...factory.nodes.map((n) => n.y + PLATE.h));
  return {
    width: Math.max(1440, right + MARGIN),
    height: Math.max(900, bottom + MARGIN),
  };
}
