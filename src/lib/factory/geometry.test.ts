import { describe, expect, it } from "vitest";
import { defaultFactory, type FactoryNode } from "@/lib/domain/factory";
import { GROUND, PLATE, mapSize, trailShape, trailShapes } from "./geometry";

const at = (
  id: string,
  x: number,
  y: number,
  kind: "pile" | "colony" | "building" = "building",
): FactoryNode =>
  kind === "pile"
    ? { id, kind, presetId: id, x, y }
    : kind === "colony"
      ? { id, kind, projectId: id, x, y }
      : {
          id,
          kind,
          type: "coders",
          capacity: 1,
          scouts: 1,
          prompt: null,
          overrideMinutes: null,
          overrideAttempts: null,
          x,
          y,
        };

describe("a trail's curve", () => {
  it("joins two buildings side to side, from the edge of one to the edge of the other", () => {
    const a = at("a", 100, 400);
    const b = at("b", 500, 500);
    expect(trailShape(a, b, [a, b]).d).toBe(
      "M252 436 C376 436 376 536 500 536",
    );
    expect(trailShape(b, a, [a, b]).d).toBe(
      "M500 536 C376 536 376 436 252 436",
    );
    expect(trailShape(a, b, [a, b]).length).toBe(348);
  });

  it("drops from the underside of a pile onto the top of the building", () => {
    const pile = at("p", 40, 122, "pile");
    const b = at("b", 700, 400);
    expect(trailShape(pile, b, [pile, b]).d).toBe(
      "M116 194 C116 297 776 297 776 400",
    );
  });

  it("joins two plates in one column top to bottom", () => {
    const a = at("a", 100, 300);
    const b = at("b", 140, 600);
    expect(trailShape(a, b, [a, b]).d).toBe(
      "M176 372 C176 486 216 486 216 600",
    );
    expect(trailShape(b, a, [a, b]).d).toBe(
      "M216 600 C216 486 176 486 176 372",
    );
  });

  it("bows round the side when something stands between them", () => {
    const a = at("a", 100, 300);
    const mid = at("mid", 100, 450);
    const b = at("b", 100, 600);
    expect(trailShape(a, b, [a, mid, b]).d).toBe(
      "M252 336 C308 336 308 636 252 636",
    );
  });
});

describe("the map", () => {
  const factory = defaultFactory([{ id: "p1" }, { id: "p2" }], {
    p1: { backlog: "opus", in_progress: "haiku" },
  });

  it("draws every trail of the default factory", () => {
    const shapes = trailShapes(factory);
    expect(shapes.map((t) => t.id)).toEqual(factory.trails.map((t) => t.id));
    expect(shapes.every((t) => t.length > 0 && t.d.startsWith("M"))).toBe(true);
  });

  it("leaves out a trail whose ends are gone", () => {
    expect(
      trailShapes({
        ...factory,
        trails: [{ id: "x", from: "product", to: "nowhere" }],
      }),
    ).toEqual([]);
  });

  it("keeps piles in the garden and everything else in the soil", () => {
    for (const n of factory.nodes) {
      if (n.kind === "pile") expect(n.y + PLATE.h).toBeLessThan(GROUND);
      else expect(n.y).toBeGreaterThan(GROUND);
    }
  });

  it("is never smaller than a desktop screen and grows with what is on it", () => {
    expect(mapSize({ nodes: [], trails: [] })).toEqual({
      width: 1440,
      height: 900,
    });
    expect(mapSize({ nodes: [at("far", 3000, 2000)], trails: [] })).toEqual({
      width: 3372,
      height: 2292,
    });
  });
});
