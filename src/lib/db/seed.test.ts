import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FIXTURE_CARDS, FIXTURE_TICKET_DETAILS } from "@/lib/fixtures/board";
import { prisma } from "./client";
import { MemoryRepository, resetMemoryStore, seedMemory } from "./memory-repository";
import { columnOf } from "@/lib/domain/status";
import { PrismaRepository } from "./prisma-repository";
import { demoSeedAllowed, seedDemoBoard } from "./seed";

function githubMode() {
  vi.stubEnv("GITHUB_APP_CLIENT_ID", "Iv1.x");
  vi.stubEnv("GITHUB_APP_CLIENT_SECRET", "secret");
}

describe("demoSeedAllowed", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("allows seeding in local mode outside production", () => {
    expect(demoSeedAllowed()).toBe(true);
  });

  it("refuses in production", () => {
    vi.stubEnv("VERCEL_ENV", "production");
    expect(demoSeedAllowed()).toBe(false);
  });

  it("refuses in GitHub mode", () => {
    githubMode();
    expect(demoSeedAllowed()).toBe(false);
  });

  it("allows production and GitHub mode when FORMIC_SEED_DEMO=1", () => {
    vi.stubEnv("VERCEL_ENV", "production");
    githubMode();
    vi.stubEnv("FORMIC_SEED_DEMO", "1");
    expect(demoSeedAllowed()).toBe(true);
  });
});

// Runs only against a database with the schema pushed, like the repository
// contract suite (CI sets TEST_DATABASE_URL).
describe.skipIf(!process.env.TEST_DATABASE_URL)("seedDemoBoard on Postgres", () => {
  beforeAll(() => {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  });
  afterAll(async () => {
    await globalThis.__formicPrisma?.$disconnect();
    globalThis.__formicPrisma = undefined;
    delete process.env.DATABASE_URL;
  });

  it("shows the same board as the in-memory store seeded with the fixture", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await seedDemoBoard(prisma());

    resetMemoryStore();
    seedMemory(FIXTURE_CARDS, FIXTURE_TICKET_DETAILS);
    const shape = async (repo: PrismaRepository | MemoryRepository, projectId: string) => {
      const cards = await repo.boardCards(projectId);
      const key = new Map(cards.map((c) => [c.id, c.key]));
      return cards
        .map((c) => ({
          key: c.key,
          kind: c.kind,
          column: columnOf(c),
          // A standalone ticket's holder Epic is never a card: it shows alone.
          epic: (c.epicId && key.get(c.epicId)) ?? null,
          dependsOn: c.dependsOn.map((d) => key.get(d)).sort(),
        }))
        .sort((a, b) => a.key.localeCompare(b.key));
    };
    const memory = new MemoryRepository();
    const expected = await shape(memory, (await memory.defaultProject()).id);
    expect(await shape(new PrismaRepository(), "project_seed")).toEqual(expected);

    // A new Epic gets a number no seeded Epic has.
    const created = await new PrismaRepository().createEpic({
      projectId: "project_seed",
      title: "New",
      rawRequest: "New",
      position: 9000,
    });
    expect(expected.map((c) => c.key)).not.toContain(created.key);
  });
});
