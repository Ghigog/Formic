import { describe, expect, it } from "vitest";
import {
  defaultFactory,
  factorySchema,
  problems,
  suppliers,
} from "@/lib/domain/factory";
import {
  GARDEN_FLOOR,
  SOIL_CEILING,
  build,
  buildable,
  carriers,
  cut,
  demolish,
  freshTrailId,
  move,
  tune,
} from "./edit";
import { PLATE } from "./geometry";

const factory = defaultFactory([{ id: "p1" }, { id: "p2" }], {
  p1: {
    backlog: "opus",
    todo: "opus",
    in_progress: "haiku",
    in_review: "opus",
  },
  p2: { backlog: "opus", in_progress: "opus" },
});
const node = (f: typeof factory, id: string) =>
  f.nodes.find((n) => n.id === id)!;
const valid = (f: typeof factory) =>
  factorySchema.safeParse(f).success && problems(f).length === 0;

describe("moving things", () => {
  it("puts a building where it was dropped, on whole pixels", () => {
    const moved = move(factory, "coders", 900.4, 640.6);
    expect(node(moved, "coders")).toMatchObject({ x: 900, y: 641 });
    expect(node(moved, "product")).toEqual(node(factory, "product"));
    expect(valid(moved)).toBe(true);
  });

  it("keeps buildings and colonies under the ground and on the map", () => {
    expect(node(move(factory, "coders", -50, 0), "coders")).toMatchObject({
      x: 0,
      y: SOIL_CEILING,
    });
    expect(node(move(factory, "colony-p1", 10, 100), "colony-p1").y).toBe(
      SOIL_CEILING,
    );
  });

  it("keeps a pile in the garden", () => {
    expect(
      node(move(factory, "pile-opus", 300, 900), "pile-opus"),
    ).toMatchObject({ x: 300, y: GARDEN_FLOOR });
    expect(
      node(move(factory, "pile-opus", 300, -40), "pile-opus").y,
    ).toBeGreaterThan(0);
  });
});

describe("building and demolishing", () => {
  it("offers the buildings not yet standing, and never a second of one that is", () => {
    expect(buildable(factory)).toEqual([
      "stakeholder",
      "design",
      "qa",
      "evaluation",
      "summary",
      "gate",
      "ship",
      "playtest",
    ]);
    expect(build(factory, "coders", { x: 900, y: 500 })).toBe(factory);
    const withQa = build(factory, "qa", { x: 900, y: 500 });
    expect(node(withQa, "qa")).toMatchObject({
      kind: "building",
      type: "qa",
      capacity: 13,
      prompt: null,
    });
    expect(buildable(withQa)).not.toContain("qa");
    expect(valid(withQa)).toBe(true);
  });

  it("takes a building down with every trail that touched it", () => {
    const without = demolish(factory, "coders");
    expect(without.nodes.some((n) => n.id === "coders")).toBe(false);
    expect(
      without.trails.some((t) => t.from === "coders" || t.to === "coders"),
    ).toBe(false);
    expect(without.trails.length).toBe(factory.trails.length - 4);
    expect(valid(without)).toBe(true);
    expect(buildable(without)[0]).toBe("coders");
  });

  it("never takes down a colony or a pile", () => {
    expect(demolish(factory, "colony-p1")).toBe(factory);
    expect(demolish(factory, "pile-opus")).toBe(factory);
  });

  it("raises a building with its usual settings where the ground was tapped, joined to nothing", () => {
    const rebuilt = build(demolish(factory, "coders"), "coders", {
      x: 900,
      y: 500,
    });
    const coders = node(rebuilt, "coders");
    expect(coders).toMatchObject({
      kind: "building",
      capacity: 13,
      scouts: 1,
      prompt: null,
      x: 900 - PLATE.w / 2,
      y: 500 - PLATE.h / 2,
    });
    expect(suppliers(rebuilt, "coders")).toEqual([]);
    expect(valid(rebuilt)).toBe(true);
  });

  it("keeps a building in the soil when the tap was near the grass", () => {
    const high = build(demolish(factory, "coders"), "coders", { x: 900, y: 0 });
    expect(node(high, "coders").y).toBe(SOIL_CEILING);
  });
});

describe("trails", () => {
  const supply = factory.trails.find(
    (t) => t.from === "pile-opus" && t.to === "product",
  )!;

  it("cuts one trail and leaves the rest", () => {
    const less = cut(factory, supply.id);
    expect(less.trails).toHaveLength(factory.trails.length - 1);
    expect(suppliers(less, "product")).toEqual([]);
  });

  it("says which projects carry along a supply trail", () => {
    expect(
      suppliers(carriers(factory, supply.id, ["p2"]), "product").map(
        (s) => s.projectId,
      ),
    ).toEqual(["p2"]);
  });

  it("removes a supply trail nobody carries along", () => {
    expect(
      carriers(factory, supply.id, []).trails.some((t) => t.id === supply.id),
    ).toBe(false);
  });

  it("leaves other kinds of trail alone", () => {
    const pass = factory.trails.find((t) => t.from === "product")!;
    expect(carriers(factory, pass.id, ["p1"])).toBe(factory);
  });

  it("names a new trail something no trail is called", () => {
    const id = freshTrailId(cut(factory, "t1"));
    expect(
      factory.trails.filter((t) => t.id !== "t1").some((t) => t.id === id),
    ).toBe(false);
  });
});

describe("a building's settings", () => {
  it("changes only what was asked, on that building", () => {
    const tuned = tune(factory, "coders", { capacity: 21, scouts: 2 });
    expect(node(tuned, "coders")).toMatchObject({
      capacity: 21,
      scouts: 2,
      prompt: null,
    });
    expect(node(tuned, "reviewer")).toEqual(node(factory, "reviewer"));
  });

  it("keeps capacity and scouts inside the map's limits", () => {
    expect(
      node(tune(factory, "coders", { capacity: 900, scouts: 0 }), "coders"),
    ).toMatchObject({ capacity: 40, scouts: 1 });
    expect(
      node(tune(factory, "coders", { capacity: Number.NaN }), "coders"),
    ).toMatchObject({ capacity: 13 });
  });

  it("treats an empty prompt as the app's own brief", () => {
    const own = tune(factory, "product", { prompt: "Write short PRDs." });
    expect(node(own, "product")).toMatchObject({ prompt: "Write short PRDs." });
    expect(
      node(tune(own, "product", { prompt: "   " }), "product"),
    ).toMatchObject({ prompt: null });
  });

  it("sets and clears a limit override", () => {
    const set = tune(factory, "coders", {
      overrideMinutes: 90,
      overrideAttempts: 400,
    });
    expect(node(set, "coders")).toMatchObject({
      overrideMinutes: 90,
      overrideAttempts: 50,
    });
    expect(
      node(tune(set, "coders", { overrideMinutes: null }), "coders"),
    ).toMatchObject({ overrideMinutes: null, overrideAttempts: 50 });
    expect(valid(set)).toBe(true);
  });

  it("does nothing to a colony", () => {
    expect(tune(factory, "colony-p1", { capacity: 5 }).nodes).toEqual(
      factory.nodes,
    );
  });
});
