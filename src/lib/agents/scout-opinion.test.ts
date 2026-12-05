import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const launched = vi.hoisted(() => [] as Array<() => Promise<void>>);

vi.mock("@/lib/agents/pipeline", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pipeline")>()),
  launch: (work: () => Promise<void>) => {
    launched.push(work);
  },
}));

import { sendOpinionScout, SCOUT_ASK } from "./scout-opinion";
import { savePreset } from "./presets";
import { resetAgents } from "./registry";
import { repository } from "@/lib/db";
import { resetEnvCache } from "@/lib/secrets/env";
import { MockVcsClient, resetVcs, setVcs } from "@/lib/vcs";

/** A scout outside In Progress: a second opinion in the card's chat, on the column's scout agent, acting on nothing. */

const PROJECT = "project_default";

function fakeProvider(replies: Array<Record<string, unknown>>) {
  const sent: Array<Record<string, unknown>> = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    const next = replies.shift();
    if (!next) throw new Error("No scripted reply left.");
    return Response.json({ choices: [{ message: next, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  });
  return sent;
}

async function agent(model: string) {
  return savePreset({ name: model, provider: "groq", model, prompt: "", apiKey: "gsk_test" });
}

async function seedTicket(status: "ready" | "running") {
  const repo = repository();
  const epic = await repo.createEpic({ projectId: PROJECT, title: "E", rawRequest: "Do a thing", position: 1 });
  const [t] = await repo.createTickets([
    { epicId: epic.id, key: "T-1", title: "Thing", description: "d", acceptanceCriteria: ["ok"], fileScope: ["src/a"], size: "S", storyPoints: 1, position: 1, dependsOnKeys: [] },
  ]);
  await repo.updateTicket(t!.id, { status });
  return t!;
}

beforeEach(() => {
  launched.length = 0;
  (globalThis as { __formicMemoryStore?: unknown }).__formicMemoryStore = undefined;
  MockVcsClient.reset();
  resetAgents();
  resetVcs();
  setVcs(new MockVcsClient("acme/widgets"));
  vi.stubEnv("AGENT_PROVIDER", "mock");
  vi.stubEnv("FORMIC_SECRET", "test");
  resetEnvCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetEnvCache();
  resetVcs();
});

describe("a second-opinion scout", () => {
  it("answers in the card's chat on the column's scout agent, with no way to act", async () => {
    const repo = repository();
    const ticket = await seedTicket("ready");
    await repo.setColumnAgent(PROJECT, "todo", (await agent("llama-own")).id);
    await repo.setScoutAgent(PROJECT, "todo", (await agent("llama-scout")).id);
    const sent = fakeProvider([
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "act", arguments: JSON.stringify({ action: { type: "move", to: "backlog" } }) } }] },
      { role: "assistant", content: "I disagree with the scope: it misses the empty state." },
    ]);

    expect(await sendOpinionScout(PROJECT, ticket.id)).toEqual({ ok: true });
    await launched[0]!();

    expect(sent[0]!.model).toBe("llama-scout");
    const tools = (sent[0]!.tools as Array<{ function: { name: string } }>).map((t) => t.function.name);
    expect(tools).not.toContain("act");
    expect(JSON.stringify(sent[0]!.messages)).toContain("You are a scout");
    const { messages } = await repo.cardChatMessages(ticket.id);
    expect(messages.map((m) => [m.role, m.content, m.scout])).toEqual([
      ["user", SCOUT_ASK, false],
      ["assistant", "I disagree with the scope: it misses the empty state.", true],
    ]);
    expect((await repo.ticketDetail(ticket.id))!.status).toBe("ready");
  });

  it("goes to the column's own agent when no scout is marked", async () => {
    const ticket = await seedTicket("ready");
    await repository().setColumnAgent(PROJECT, "todo", (await agent("llama-own")).id);
    const sent = fakeProvider([{ role: "assistant", content: "Looks right." }]);
    await sendOpinionScout(PROJECT, ticket.id);
    await launched[0]!();
    expect(sent[0]!.model).toBe("llama-own");
  });

  it("leaves In Progress to the scouts that build", async () => {
    const ticket = await seedTicket("running");
    expect(await sendOpinionScout(PROJECT, ticket.id)).toMatchObject({ ok: false });
    expect(launched).toEqual([]);
  });
});
