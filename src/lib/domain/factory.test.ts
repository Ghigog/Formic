import { describe, expect, it } from "vitest";
import {
  BUILDINGS,
  BUILDING_TYPES,
  STARTING_BUILDINGS,
  connect,
  defaultFactory,
  factoryProgress,
  factorySchema,
  factoryUnlocked,
  problems,
  reconcile,
  suppliers,
  trailKind,
  usage,
  stageOf,
  pointsOf,
  hasRoom,
  walkers,
  type Factory,
} from "./factory";

const two = defaultFactory([{ id: "p1" }, { id: "p2" }], {
  p1: {
    backlog: "opus",
    todo: "opus",
    in_progress: "haiku",
    in_review: "haiku",
    done: "haiku",
  },
  p2: { backlog: "opus", in_progress: "opus" },
});

describe("the factory unlocks", () => {
  it("only once three projects have reached level 30", () => {
    expect(factoryUnlocked([30, 30, 29, 99])).toBe(true);
    expect(factoryUnlocked([30, 30, 29])).toBe(false);
    expect(factoryUnlocked([])).toBe(false);
    expect(factoryProgress([31, 12])).toEqual({
      ready: 1,
      needed: 3,
      level: 30,
      unlocked: false,
    });
  });
});

describe("the default factory", () => {
  it("is today's board: a building per column in column order, joined in a line", () => {
    const buildings = two.nodes.filter((n) => n.kind === "building");
    expect(buildings.map((b) => b.type)).toEqual([
      "product",
      "architect",
      "coders",
      "reviewer",
      "summary",
    ]);
    expect(buildings.map((b) => BUILDINGS[b.type].column)).toEqual([
      "backlog",
      "todo",
      "in_progress",
      "in_review",
      "done",
    ]);
    const pass = two.trails.filter(
      (t) => trailKind(node(two, t.from), node(two, t.to)) === "pass",
    );
    expect(pass.map((t) => `${t.from}>${t.to}`)).toEqual([
      "product>architect",
      "architect>coders",
      "coders>reviewer",
      "reviewer>summary",
    ]);
  });

  it("has one colony per project and one pile per agent in use, however many columns share it", () => {
    expect(
      two.nodes.filter((n) => n.kind === "colony").map((n) => n.projectId),
    ).toEqual(["p1", "p2"]);
    expect(
      two.nodes.filter((n) => n.kind === "pile").map((n) => n.presetId),
    ).toEqual(["opus", "haiku"]);
  });

  it("makes each project's ants carry its column's agent to that column's building", () => {
    for (const type of STARTING_BUILDINGS) {
      const want = [
        {
          projectId: "p1",
          presetId:
            type === "product" || type === "architect" ? "opus" : "haiku",
        },
        ...(type === "product" || type === "coders"
          ? [{ projectId: "p2", presetId: "opus" }]
          : []),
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
    expect(defaultFactory([], {}).nodes).toHaveLength(5);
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
    expect(next.trails.at(-1)).toEqual({
      id: "new",
      from: "colony-p2",
      to: "pile-haiku",
    });
  });

  it("out of a pile carry the colony that drew them, added to those already on it", () => {
    const fetched = connect(two, "colony-p2", "pile-haiku", "f");
    const next = connect(fetched, "pile-haiku", "reviewer", "s", "p2");
    expect(
      next.trails.find((t) => t.from === "pile-haiku" && t.to === "reviewer")
        ?.projectIds,
    ).toEqual(["p1", "p2"]);
    expect(suppliers(next, "reviewer")).toEqual([
      { projectId: "p1", presetId: "haiku" },
      { projectId: "p2", presetId: "haiku" },
    ]);
  });

  it("out of a pile with no colony named carry every project fetching from it", () => {
    const next = connect(two, "pile-opus", "reviewer", "s");
    expect(next.trails.at(-1)).toEqual({
      id: "s",
      from: "pile-opus",
      to: "reviewer",
      projectIds: ["p1", "p2"],
    });
  });

  it("are refused when they make no sense or are already there", () => {
    expect(connect(two, "colony-p1", "product", "x")).toBe(two);
    expect(connect(two, "product", "architect", "x")).toBe(two);
    expect(connect(two, "product", "nowhere", "x")).toBe(two);
  });

  it("count a project as supplying a building only while it still fetches from that pile", () => {
    const cut: Factory = {
      ...two,
      trails: two.trails.filter(
        (t) => !(t.from === "colony-p2" && t.to === "pile-opus"),
      ),
    };
    expect(suppliers(cut, "product")).toEqual([
      { projectId: "p1", presetId: "opus" },
    ]);
  });
});

describe("the buildings only the factory has", () => {
  const withKind = (type: (typeof BUILDING_TYPES)[number]) => ({
    ...two,
    nodes: [
      ...two.nodes,
      {
        id: type,
        kind: "building" as const,
        type,
        capacity: 1,
        scouts: 1,
        prompt: null,
        overrideMinutes: null,
        overrideAttempts: null,
        x: 900,
        y: 600,
      },
    ],
  });

  it("are seven, beside the five a new map starts with", () => {
    expect(STARTING_BUILDINGS).toEqual([
      "product",
      "architect",
      "coders",
      "reviewer",
      "summary",
    ]);
    expect(BUILDING_TYPES.filter((t) => BUILDINGS[t].column === null)).toEqual([
      "stakeholder",
      "design",
      "qa",
      "evaluation",
      "gate",
      "ship",
      "playtest",
    ]);
    expect(
      two.nodes.filter((n) => n.kind === "building").map((n) => n.id),
    ).toEqual(STARTING_BUILDINGS);
  });

  it("take a model like any other when an agent works in them", () => {
    const qa = connect(withKind("qa"), "pile-haiku", "qa", "q");
    expect(suppliers(qa, "qa")).toEqual([
      { projectId: "p1", presetId: "haiku" },
    ]);
    expect(problems(qa)).toEqual([]);
    expect(factorySchema.safeParse(qa).success).toBe(true);
  });

  it("take none when they are machines, and still pass work along", () => {
    for (const type of ["gate", "ship", "playtest"] as const) {
      const map = withKind(type);
      const node = (id: string) => map.nodes.find((n) => n.id === id);
      expect(trailKind(node("pile-opus"), node(type))).toBeNull();
      expect(connect(map, "pile-opus", type, "x")).toBe(map);
      expect(trailKind(node("reviewer"), node(type))).toBe("pass");
    }
  });

  it("do no column's work, and count none", () => {
    const qa = connect(withKind("qa"), "pile-haiku", "qa", "q");
    expect(stageOf(qa, "p1", "in_review")).toMatchObject({
      building: { id: "reviewer" },
    });
    const building = qa.nodes.find((n) => n.id === "qa") as never;
    expect(
      usage(qa, building, { p1: { in_review: { cards: 4, points: 9 } } }),
    ).toMatchObject({ used: 0 });
  });
});

describe("the stage a column's work goes through", () => {
  it("is the building for that column and the agent the project brings it", () => {
    expect(stageOf(two, "p1", "in_progress")).toMatchObject({
      building: { id: "coders" },
      presetId: "haiku",
    });
    expect(stageOf(two, "p2", "in_progress")).toMatchObject({
      building: { id: "coders" },
      presetId: "opus",
    });
  });

  it("has no agent for a project with no trail to the building", () => {
    expect(stageOf(two, "p2", "todo")).toMatchObject({
      building: { id: "architect" },
      presetId: null,
    });
  });

  it("has no building once it is taken down", () => {
    const without = {
      nodes: two.nodes.filter((n) => n.id !== "coders"),
      trails: two.trails.filter(
        (t) => t.from !== "coders" && t.to !== "coders",
      ),
    };
    expect(stageOf(without, "p1", "in_progress")).toEqual({
      building: null,
      presetId: null,
    });
  });

  it("of two buildings for a column, is the one the project has a trail to", () => {
    const coders = two.nodes.find((n) => n.id === "coders")!;
    const second = {
      nodes: [...two.nodes, { ...coders, id: "coders-2" }],
      // p2's agent now goes to the second Coders instead.
      trails: two.trails.map((t) =>
        t.to === "coders" && t.from === "pile-opus"
          ? { ...t, to: "coders-2" }
          : t,
      ),
    };
    expect(problems(second)).toEqual([]);
    expect(stageOf(second, "p1", "in_progress")).toMatchObject({
      building: { id: "coders" },
      presetId: "haiku",
    });
    expect(stageOf(second, "p2", "in_progress")).toMatchObject({
      building: { id: "coders-2" },
      presetId: "opus",
    });
  });

  it("is Summary for Done", () => {
    expect(stageOf(two, "p1", "done")).toMatchObject({
      building: { id: "summary" },
      presetId: "haiku",
    });
  });
});

describe("room in a building", () => {
  it("counts an unsized ticket as one point", () => {
    expect(pointsOf({})).toBe(1);
    expect(pointsOf({ storyPoints: 0 })).toBe(1);
    expect(pointsOf({ storyPoints: 8 })).toBe(8);
  });

  it("is there up to the capacity, and not past it", () => {
    expect(hasRoom(13, 5, 8)).toBe(true);
    expect(hasRoom(13, 6, 8)).toBe(false);
  });

  it("lets a job bigger than the building in when it is empty", () => {
    expect(hasRoom(5, 0, 8)).toBe(true);
    expect(hasRoom(5, 1, 8)).toBe(false);
  });
});

describe("the ants on a trail", () => {
  const trail = (from: string, to: string) =>
    two.trails.find((t) => t.from === from && t.to === to)!;

  it("are the colony's own on the way to a pile", () => {
    expect(walkers(two, trail("colony-p2", "pile-opus"))).toEqual(["p2"]);
  });

  it("are the projects carrying that pile's model to that building", () => {
    expect(walkers(two, trail("pile-opus", "product"))).toEqual(["p1", "p2"]);
    expect(walkers(two, trail("pile-haiku", "coders"))).toEqual(["p1"]);
    expect(walkers(two, trail("pile-opus", "coders"))).toEqual(["p2"]);
  });

  it("between buildings are every project whose work the first one does", () => {
    expect(walkers(two, trail("product", "architect"))).toEqual(["p1", "p2"]);
    expect(walkers(two, trail("architect", "coders"))).toEqual(["p1"]);
  });

  it("are none on a trail that joins nothing", () => {
    expect(walkers(two, { id: "x", from: "product", to: "gone" })).toEqual([]);
  });
});

describe("how full a building is", () => {
  const load = {
    p1: {
      in_progress: { cards: 2, points: 8 },
      backlog: { cards: 1, points: 0 },
    },
    p2: {
      in_progress: { cards: 1, points: 5 },
      in_review: { cards: 4, points: 9 },
    },
  };
  const building = (id: string) =>
    two.nodes.find((n) => n.id === id && n.kind === "building") as Extract<
      Factory["nodes"][number],
      { kind: "building" }
    >;

  it("adds up its column across the projects that bring it a model, in its own unit", () => {
    expect(usage(two, building("coders"), load)).toEqual({
      used: 13,
      capacity: 13,
      unit: "points",
    });
    expect(usage(two, building("product"), load)).toEqual({
      used: 1,
      capacity: 3,
      unit: "cards",
    });
  });

  it("leaves out a project that brings no model there", () => {
    expect(usage(two, building("reviewer"), load)).toEqual({
      used: 0,
      capacity: 13,
      unit: "points",
    });
  });
});

describe("a stored factory", () => {
  it("names what is wrong with it", () => {
    const broken: Factory = {
      nodes: [
        ...two.nodes,
        { id: "again", kind: "colony", projectId: "p1", x: 1, y: 1 },
      ],
      trails: [
        ...two.trails,
        { id: "bad", from: "colony-p1", to: "product" },
        { id: "dup", from: "product", to: "architect" },
      ],
    };
    expect(problems(broken)).toEqual([
      "A project has two colonies.",
      "Trail bad joins two things that cannot be joined.",
      "Trail dup is laid twice.",
    ]);
  });

  it("loses the colonies and piles of what was deleted, and every trail that touched them", () => {
    const next = reconcile(two, new Set(["p1"]), new Set(["opus"]));
    expect(next.nodes.map((n) => n.id)).toEqual([
      "product",
      "architect",
      "coders",
      "reviewer",
      "summary",
      "colony-p1",
      "pile-opus",
    ]);
    expect(next.trails.every((t) => !/p2|haiku/.test(`${t.from}${t.to}`))).toBe(
      true,
    );
    expect(
      next.trails.find((t) => t.from === "pile-opus" && t.to === "product")
        ?.projectIds,
    ).toEqual(["p1"]);
    expect(problems(next)).toEqual([]);
  });

  it("is refused by the schema when a building's numbers are out of range", () => {
    const bad = {
      ...two,
      nodes: two.nodes.map((n) =>
        n.id === "coders" ? { ...n, capacity: 0 } : n,
      ),
    };
    expect(factorySchema.safeParse(bad).success).toBe(false);
    const scouts = {
      ...two,
      nodes: two.nodes.map((n) =>
        n.id === "coders" ? { ...n, scouts: 5 } : n,
      ),
    };
    expect(factorySchema.safeParse(scouts).success).toBe(false);
  });
});

function node(factory: Factory, id: string) {
  return factory.nodes.find((n) => n.id === id);
}
