import { describe, expect, it } from "vitest";
import {
  BUILDINGS,
  BUILDING_TYPES,
  connect,
  defaultFactory,
  factoryProgress,
  factorySchema,
  factoryUnlocked,
  problems,
  reconcile,
  suppliers,
  trailKind,
  type Factory,
} from "./factory";

const two = defaultFactory([{ id: "p1" }, { id: "p2" }], {
  p1: { backlog: "opus", todo: "opus", in_progress: "haiku", in_review: "haiku" },
  p2: { backlog: "opus", in_progress: "opus" },
});

describe("the factory unlocks", () => {
  it("only once three projects have reached level 30", () => {
    expect(factoryUnlocked([30, 30, 29, 99])).toBe(true);
    expect(factoryUnlocked([30, 30, 29])).toBe(false);
    expect(factoryUnlocked([])).toBe(false);
    expect(factoryProgress([31, 12])).toEqual({ ready: 1, needed: 3, level: 30, unlocked: false });
  });
});

describe("the default factory", () => {
  it("is today's board: the four buildings in column order, joined in a line", () => {
    const buildings = two.nodes.filter((n) => n.kind === "building");
    expect(buildings.map((b) => b.type)).toEqual(["product", "architect", "coders", "reviewer"]);
    expect(buildings.map((b) => BUILDINGS[b.type].column)).toEqual(["backlog", "todo", "in_progress", "in_review"]);
    const pass = two.trails.filter((t) => trailKind(node(two, t.from), node(two, t.to)) === "pass");
    expect(pass.map((t) => `${t.from}>${t.to}`)).toEqual(["product>architect", "architect>coders", "coders>reviewer"]);
  });

  it("has one colony per project and one pile per agent in use, however many columns share it", () => {
    expect(two.nodes.filter((n) => n.kind === "colony").map((n) => n.projectId)).toEqual(["p1", "p2"]);
    expect(two.nodes.filter((n) => n.kind === "pile").map((n) => n.presetId)).toEqual(["opus", "haiku"]);
  });

  it("makes each project's ants carry its column's agent to that column's building", () => {
    for (const type of BUILDING_TYPES) {
      const want = [
        { projectId: "p1", presetId: type === "product" || type === "architect" ? "opus" : "haiku" },
        ...(type === "product" || type === "coders" ? [{ projectId: "p2", presetId: "opus" }] : []),
      ];
      expect(suppliers(two, type)).toEqual(want);
    }
  });

  it("is valid, and stays valid with no projects or no agents", () => {
    expect(problems(two)).toEqual([]);
    expect(factorySchema.safeParse(two).success).toBe(true);
    const bare = defaultFactory([{ id: "p1" }], {});
    expect(problems(bare)).toEqual([]);
    expect(bare.nodes.filter((n) => n.kind === "pile")).toEqual([]);
    expect(defaultFactory([], {}).nodes).toHaveLength(4);
  });

  it("puts nothing on top of anything else", () => {
    const spots = two.nodes.map((n) => `${n.x},${n.y}`);
    expect(new Set(spots).size).toBe(spots.length);
  });
});

describe("trails", () => {
  it("run colony to pile, pile to building and building to building, and nothing else", () => {
    const colony = node(two, "colony-p1");
    const pile = node(two, "pile-opus");
    const product = node(two, "product");
    expect(trailKind(colony, pile)).toBe("fetch");
    expect(trailKind(pile, product)).toBe("supply");
    expect(trailKind(product, node(two, "architect"))).toBe("pass");
    expect(trailKind(colony, product)).toBeNull();
    expect(trailKind(pile, colony)).toBeNull();
    expect(trailKind(product, product)).toBeNull();
    expect(trailKind(product, undefined)).toBeNull();
  });

  it("are laid the right way round whichever end they are drawn from", () => {
    const next = connect(two, "pile-haiku", "colony-p2", "new");
    expect(next.trails.at(-1)).toEqual({ id: "new", from: "colony-p2", to: "pile-haiku" });
  });

  it("out of a pile carry the colony that drew them, added to those already on it", () => {
    const fetched = connect(two, "colony-p2", "pile-haiku", "f");
    const next = connect(fetched, "pile-haiku", "reviewer", "s", "p2");
    expect(next.trails.find((t) => t.from === "pile-haiku" && t.to === "reviewer")?.projectIds).toEqual(["p1", "p2"]);
    expect(suppliers(next, "reviewer")).toEqual([
      { projectId: "p1", presetId: "haiku" },
      { projectId: "p2", presetId: "haiku" },
    ]);
  });

  it("out of a pile with no colony named carry every project fetching from it", () => {
    const next = connect(two, "pile-opus", "reviewer", "s");
    expect(next.trails.at(-1)).toEqual({ id: "s", from: "pile-opus", to: "reviewer", projectIds: ["p1", "p2"] });
  });

  it("are refused when they make no sense or are already there", () => {
    expect(connect(two, "colony-p1", "product", "x")).toBe(two);
    expect(connect(two, "product", "architect", "x")).toBe(two);
    expect(connect(two, "product", "nowhere", "x")).toBe(two);
  });

  it("count a project as supplying a building only while it still fetches from that pile", () => {
    const cut: Factory = { ...two, trails: two.trails.filter((t) => !(t.from === "colony-p2" && t.to === "pile-opus")) };
    expect(suppliers(cut, "product")).toEqual([{ projectId: "p1", presetId: "opus" }]);
  });
});

describe("a stored factory", () => {
  it("names what is wrong with it", () => {
    const broken: Factory = {
      nodes: [...two.nodes, { id: "again", kind: "colony", projectId: "p1", x: 1, y: 1 }],
      trails: [...two.trails, { id: "bad", from: "colony-p1", to: "product" }, { id: "dup", from: "product", to: "architect" }],
    };
    expect(problems(broken)).toEqual([
      "A project has two colonies.",
      "Trail bad joins two things that cannot be joined.",
      "Trail dup is laid twice.",
    ]);
  });

  it("loses the colonies and piles of what was deleted, and every trail that touched them", () => {
    const next = reconcile(two, new Set(["p1"]), new Set(["opus"]));
    expect(next.nodes.map((n) => n.id)).toEqual(["product", "architect", "coders", "reviewer", "colony-p1", "pile-opus"]);
    expect(next.trails.every((t) => !/p2|haiku/.test(`${t.from}${t.to}`))).toBe(true);
    expect(next.trails.find((t) => t.from === "pile-opus" && t.to === "product")?.projectIds).toEqual(["p1"]);
    expect(problems(next)).toEqual([]);
  });

  it("is refused by the schema when a building's numbers are out of range", () => {
    const bad = { ...two, nodes: two.nodes.map((n) => (n.id === "coders" ? { ...n, capacity: 0 } : n)) };
    expect(factorySchema.safeParse(bad).success).toBe(false);
    const scouts = { ...two, nodes: two.nodes.map((n) => (n.id === "coders" ? { ...n, scouts: 5 } : n)) };
    expect(factorySchema.safeParse(scouts).success).toBe(false);
  });
});

function node(factory: Factory, id: string) {
  return factory.nodes.find((n) => n.id === id);
}
