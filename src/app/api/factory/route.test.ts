import { beforeEach, describe, expect, it, vi } from "vitest";

/** Stands in for Next's request scope; see src/lib/auth/isolation.test.ts. */
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
}));

/** Levels come from merged work; the route only has to read them. */
const levels = new Map<string, number>();
vi.mock("@/lib/colony/game", async (actual) => ({
  ...(await actual<typeof import("@/lib/colony/game")>()),
  scoreOf: (cards: Array<{ projectId?: string }> & { projectId?: string }) => ({
    level: levels.get(cards.projectId ?? "") ?? 1,
  }),
}));

const startQueued = vi.fn(async (_projectId: string) => {});
vi.mock("@/lib/board/queue", () => ({ startQueued }));

const { repository } = await import("@/lib/db");
const { currentUser } = await import("@/lib/auth/user");
const { GET, PUT } = await import("./route");
const { NextRequest } = await import("next/server");
type Factory = import("@/lib/domain/factory").Factory;

const put = (body: unknown) =>
  PUT(
    new NextRequest("http://localhost/api/factory", {
      method: "PUT",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

interface View {
  progress: { ready: number; unlocked: boolean };
  saved: boolean;
  factory: Factory;
  projects: Array<{ id: string; level: number }>;
  agents: Array<{ id: string; name: string }>;
}

/** Three of the person's projects, each at the given level, the first with agents on two columns. */
async function seed(level: number) {
  const repo = repository();
  const user = (await currentUser())!;
  const projects = [];
  for (const name of ["one", "two", "three"]) {
    const p = await repo.ensureProject({
      ownerId: user.id,
      repoFullName: `acme/${name}`,
      baseBranch: "main",
    });
    levels.set(p.id, level);
    projects.push(p);
  }
  // The memory store hands back a fresh array each time; tag it with its project.
  const cards = repo.boardCards.bind(repo);
  vi.spyOn(repo, "boardCards").mockImplementation(async (id) =>
    Object.assign(await cards(id), { projectId: id }),
  );
  const agent = await repo.savePreset({
    ownerId: user.id,
    name: "opus",
    provider: "anthropic",
    model: "claude-opus-5",
    prompt: "",
  } as never);
  await repo.setColumnAgent(projects[0]!.id, "backlog", agent.id);
  await repo.setColumnAgent(projects[0]!.id, "in_progress", agent.id);
  return { repo, user, projects, agent };
}

beforeEach(() => {
  globalThis.__formicMemoryStore = undefined;
  levels.clear();
  vi.stubEnv("FORMIC_FACTORY", "on");
  vi.restoreAllMocks();
});

describe("with the factory off", () => {
  it("answers neither a read nor a save, and keeps the saved map", async () => {
    const { repo, user } = await seed(30);
    const { factory } = (await (await GET()).json()) as View;
    await repo.saveFactory(user.id, factory);
    vi.stubEnv("FORMIC_FACTORY", "");
    expect((await GET()).status).toBe(404);
    expect((await put({ nodes: [], trails: [] })).status).toBe(404);
    expect(await repo.factory(user.id)).toEqual(factory);
  });
});

describe("GET /api/factory", () => {
  it("draws today's boards as a map when none was saved, and says the factory is locked", async () => {
    const { projects, agent } = await seed(12);
    const body = (await (await GET()).json()) as View;
    expect(body.saved).toBe(false);
    expect(body.progress).toMatchObject({ ready: 0, unlocked: false });
    const mine = new Set(projects.map((p) => p.id));
    expect(
      body.projects.filter((p) => mine.has(p.id)).map((p) => p.level),
    ).toEqual([12, 12, 12]);
    expect(body.agents).toEqual([
      expect.objectContaining({ id: agent.id, name: "opus" }),
    ]);
    const colonies = body.factory.nodes.flatMap((n) =>
      n.kind === "colony" ? [n.projectId] : [],
    );
    expect(colonies).toEqual(expect.arrayContaining(projects.map((p) => p.id)));
    expect(colonies).toHaveLength(body.projects.length);
    expect(body.factory.nodes.filter((n) => n.kind === "pile")).toHaveLength(1);
    expect(
      body.factory.trails
        .filter((t) => t.projectIds?.includes(projects[0]!.id))
        .map((t) => t.to),
    ).toEqual(["product", "coders"]);
  });

  it("unlocks once three projects are at level 30", async () => {
    await seed(30);
    expect(((await (await GET()).json()) as View).progress).toMatchObject({
      ready: 3,
      unlocked: true,
    });
  });

  it("answers a saved map without what was deleted since", async () => {
    const { repo, user, agent } = await seed(30);
    const first = ((await (await GET()).json()) as View).factory;
    await repo.saveFactory(user.id, first);
    await repo.deletePreset(agent.id);
    const body = (await (await GET()).json()) as View;
    expect(body.saved).toBe(true);
    expect(body.factory.nodes.some((n) => n.kind === "pile")).toBe(false);
    expect(body.factory.trails.map((t) => `${t.from}>${t.to}`)).toEqual([
      "product>architect",
      "architect>coders",
      "coders>reviewer",
      "reviewer>summary",
    ]);
  });
});

describe("PUT /api/factory", () => {
  it("is refused while the factory is locked", async () => {
    await seed(29);
    const { factory } = (await (await GET()).json()) as View;
    const res = await put(factory);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe(
      "The factory opens when 3 projects reach Lv 30.",
    );
  });

  it("saves the map, and the next read is that map", async () => {
    const { repo, user } = await seed(30);
    const { factory } = (await (await GET()).json()) as View;
    const moved = {
      ...factory,
      nodes: factory.nodes.map((n) =>
        n.id === "coders" ? { ...n, x: 1200, capacity: 21, scouts: 2 } : n,
      ),
    };
    expect((await put(moved)).status).toBe(200);
    expect(await repo.factory(user.id)).toEqual(moved);
    const body = (await (await GET()).json()) as View;
    expect(body.saved).toBe(true);
    expect(body.factory).toEqual(moved);
  });

  it("looks again at every project's waiting tickets once the map is saved, and at none when it is refused", async () => {
    const { projects } = await seed(30);
    const { factory } = (await (await GET()).json()) as View;
    startQueued.mockClear();
    await put({ nodes: "no" });
    expect(startQueued).not.toHaveBeenCalled();
    await put(factory);
    expect(startQueued.mock.calls.map(([id]) => id)).toEqual(
      expect.arrayContaining(projects.map((p) => p.id)),
    );
  });

  it("refuses what is not a factory, and a map with a trail that makes no sense", async () => {
    const { repo, user } = await seed(30);
    expect((await put("not json")).status).toBe(400);
    expect((await put({ nodes: "x" })).status).toBe(400);
    const { factory } = (await (await GET()).json()) as View;
    const colony = factory.nodes.find((n) => n.kind === "colony")!;
    const res = await put({
      ...factory,
      trails: [
        ...factory.trails,
        { id: "bad", from: colony.id, to: "product" },
      ],
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Trail bad joins two things that cannot be joined.",
    );
    expect(await repo.factory(user.id)).toBeNull();
  });

  it("refuses a map that names someone else's project", async () => {
    const { repo, user } = await seed(30);
    const { factory } = (await (await GET()).json()) as View;
    const res = await put({
      ...factory,
      nodes: [
        ...factory.nodes,
        { id: "theirs", kind: "colony", projectId: "not-mine", x: 0, y: 0 },
      ],
    });
    expect(res.status).toBe(400);
    expect(await repo.factory(user.id)).toBeNull();
  });
});
