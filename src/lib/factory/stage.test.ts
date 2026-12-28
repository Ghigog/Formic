import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentConfigFor, runTargetFor, savePreset } from "@/lib/agents/presets";
import { SHOWCASE_BRIEF } from "@/lib/agents/prompts";
import { resetAgents } from "@/lib/agents/registry";
import { localUser } from "@/lib/auth/user";
import { repository } from "@/lib/db";
import { connect, defaultFactory, type Factory } from "@/lib/domain/factory";
import { resetEnvCache } from "@/lib/secrets/env";
import { tune } from "./edit";
import { limitsFor, stageFor, workshopFor } from "./stage";

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
}));

const PROJECT = "project_default";

beforeEach(() => {
  globalThis.__formicMemoryStore = undefined;
  resetAgents();
  vi.stubEnv("AGENT_PROVIDER", "mock");
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("FORMIC_SECRET", "test");
  vi.stubEnv("FORMIC_FACTORY", "on");
  resetEnvCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetEnvCache();
});

const agent = (name: string, prompt: string) =>
  savePreset({
    name,
    provider: "anthropic",
    model: `claude-${name}`,
    prompt,
    apiKey: `sk-ant-${name}-1234`,
  });
const save = async (factory: Factory) =>
  repository().saveFactory((await localUser()).id, factory);

describe("a saved factory on a deployment with the factory off", () => {
  it("is ignored: the column's own agent and brief run", async () => {
    const worker = await agent("worker", "Keep it small.");
    const other = await agent("other", "Be thorough.");
    await repository().setColumnAgent(PROJECT, "in_progress", worker.id);
    const map = defaultFactory([{ id: PROJECT }], { [PROJECT]: { in_progress: other.id } });
    await save(tune(map, "coders", { prompt: "Write the test first." }));
    vi.stubEnv("FORMIC_FACTORY", "");

    expect(await stageFor(PROJECT, "in_progress")).toBeNull();
    expect(await agentConfigFor(PROJECT, "in_progress")).toMatchObject({ model: "claude-worker", brief: "Keep it small." });
  });
});

describe("a board with no saved factory", () => {
  it("runs the agent its own column names, on that agent's brief and the column's limits", async () => {
    const worker = await agent("worker", "Keep it small.");
    await repository().setColumnAgent(PROJECT, "in_progress", worker.id);
    await repository().setColumnOverride(PROJECT, "in_progress", {
      minutes: 30,
      tokens: null,
      attempts: null,
    });

    expect(await stageFor(PROJECT, "in_progress")).toBeNull();
    expect(await agentConfigFor(PROJECT, "in_progress")).toMatchObject({
      model: "claude-worker",
      brief: "Keep it small.",
    });
    expect(await limitsFor(PROJECT, "in_progress")).toEqual({
      minutes: 30,
      tokens: null,
      attempts: null,
    });
    expect(
      await workshopFor((await repository().projectById(PROJECT))!),
    ).toBeNull();
  });
});

describe("a board on a saved factory", () => {
  it("runs the agent whose pile the project carries to the building, not the column's own", async () => {
    const worker = await agent("worker", "Keep it small.");
    const other = await agent("other", "Be thorough.");
    await repository().setColumnAgent(PROJECT, "in_progress", worker.id);
    await save(
      defaultFactory([{ id: PROJECT }], {
        [PROJECT]: { in_progress: other.id },
      }),
    );

    expect(await agentConfigFor(PROJECT, "in_progress")).toMatchObject({
      model: "claude-other",
      brief: "Be thorough.",
      apiKey: "sk-ant-other-1234",
    });
    // Its tokens are counted to the agent that ran.
    expect(await runTargetFor(PROJECT, "coder")).toMatchObject({
      presetId: other.id,
    });
  });

  it("gives the work the building's own prompt when it has one", async () => {
    const worker = await agent("worker", "Keep it small.");
    const factory = defaultFactory([{ id: PROJECT }], {
      [PROJECT]: { in_progress: worker.id },
    });
    await save(tune(factory, "coders", { prompt: "Write the test first." }));

    expect(await agentConfigFor(PROJECT, "in_progress")).toMatchObject({
      model: "claude-worker",
      brief: "Write the test first.",
    });
  });

  it("has no agent in a building the project has no trail to, whatever the column says", async () => {
    const worker = await agent("worker", "Keep it small.");
    await repository().setColumnAgent(PROJECT, "in_review", worker.id);
    await save(
      defaultFactory([{ id: PROJECT }], {
        [PROJECT]: { in_progress: worker.id },
      }),
    );

    expect(await stageFor(PROJECT, "in_review")).toMatchObject({
      building: { id: "reviewer" },
      presetId: null,
    });
    expect(await runTargetFor(PROJECT, "reviewer")).toMatchObject({
      presetId: null,
    });
  });

  it("starts using an agent the moment a trail is laid to the building", async () => {
    const worker = await agent("worker", "Keep it small.");
    const factory = defaultFactory([{ id: PROJECT }], {
      [PROJECT]: { in_progress: worker.id },
    });
    await save(connect(factory, `pile-${worker.id}`, "reviewer", "new"));

    expect(await runTargetFor(PROJECT, "reviewer")).toMatchObject({
      presetId: worker.id,
    });
  });

  it("writes Done's showcase in Summary, on the showcase brief until the building's prompt, edited from it, replaces it", async () => {
    const pm = await agent("pm", "Be warm.");
    const factory = defaultFactory([{ id: PROJECT }], {
      [PROJECT]: { done: pm.id },
    });
    await save(factory);
    const plain = await agentConfigFor(PROJECT, "done");
    expect(plain).toMatchObject({ model: "claude-pm" });
    expect(plain?.brief).toContain(SHOWCASE_BRIEF);
    expect(plain?.brief).toContain("Be warm.");

    const edited = `${SHOWCASE_BRIEF}\nLead with the demo link.`;
    await save(tune(factory, "summary", { prompt: edited }));
    expect((await agentConfigFor(PROJECT, "done"))?.brief).toBe(edited);
  });

  it("keeps Done on the board's assistant agent when no Summary is supplied for it", async () => {
    const pm = await agent("pm", "");
    const worker = await agent("worker", "Keep it small.");
    await repository().setAssistantAgent(PROJECT, pm.id);
    await save(
      defaultFactory([{ id: PROJECT }], {
        [PROJECT]: { in_progress: worker.id },
      }),
    );

    expect(await agentConfigFor(PROJECT, "done")).toMatchObject({
      model: "claude-pm",
      brief: SHOWCASE_BRIEF,
    });
  });

  it("puts the building's limit override over the column's, axis by axis", async () => {
    const worker = await agent("worker", "Keep it small.");
    await repository().setColumnAgent(PROJECT, "in_progress", worker.id);
    await repository().setColumnOverride(PROJECT, "in_progress", {
      minutes: 30,
      tokens: 9000,
      attempts: 2,
    });
    const factory = defaultFactory([{ id: PROJECT }], {
      [PROJECT]: { in_progress: worker.id },
    });
    await save(factory);
    expect(await limitsFor(PROJECT, "in_progress")).toEqual({
      minutes: 30,
      tokens: 9000,
      attempts: 2,
    });

    await save(tune(factory, "coders", { overrideMinutes: 90 }));
    expect(await limitsFor(PROJECT, "in_progress")).toEqual({
      minutes: 90,
      tokens: 9000,
      attempts: 2,
    });
  });

  it("counts the points at work in Coders across every project that supplies it", async () => {
    const repo = repository();
    const worker = await agent("worker", "Keep it small.");
    const second = await repo.ensureProject({
      ownerId: null,
      repoFullName: "acme/second",
      baseBranch: "main",
    });
    const factory = defaultFactory([{ id: PROJECT }, { id: second.id }], {
      [PROJECT]: { in_progress: worker.id },
      [second.id]: { in_progress: worker.id },
    });
    await save(factory);
    for (const c of await repo.boardCards(PROJECT))
      if (c.kind === "ticket" && c.status === "running")
        await repo.updateTicket(c.id, { status: "review" });

    const epic = await repo.createEpic({
      projectId: second.id,
      title: "E",
      rawRequest: "r",
      position: 1,
    });
    const [sized, unsized, waiting] = await repo.createTickets(
      [5, null, 8].map((storyPoints, i) => ({
        epicId: epic.id,
        key: `S-${i}`,
        title: "t",
        description: "d",
        acceptanceCriteria: ["c"],
        fileScope: [`src/s${i}`],
        size: "M" as const,
        storyPoints,
        position: i,
        dependsOnKeys: [],
      })),
    );
    await repo.updateTicket(sized!.id, { status: "running" });
    await repo.updateTicket(unsized!.id, { status: "running" });
    await repo.updateTicket(waiting!.id, { status: "queued" });

    const workshop = await workshopFor((await repo.projectById(PROJECT))!);
    expect(workshop).toMatchObject({
      building: { id: "coders", capacity: 13 },
      used: 6,
    });
    expect([...workshop!.projectIds].sort()).toEqual(
      [PROJECT, second.id].sort(),
    );
  });
});
