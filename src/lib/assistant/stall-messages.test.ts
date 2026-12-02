import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/events/bus", () => ({ publish: vi.fn(async () => 1) }));
vi.mock("server-only", () => ({}));
/** The PM's answer to a wake-up: it wakes when an agent can answer, unless `held` says a limit stopped it. */
const agent = vi.hoisted(() => ({ kind: "none" as string, held: null as string | null }));
const wake = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) =>
    agent.kind === "none" || agent.held ? { woke: false, say: agent.held } : { woke: true, say: null },
  ),
);
vi.mock("@/lib/pm/questions", () => ({ wakePmForStall: wake }));

import { repository } from "@/lib/db";
import type { FormicEvent } from "@/lib/domain/events";
import { reportStall, resetStallsReported } from "./stall-messages";

const PROJECT = "project_default";

async function seed() {
  const repo = repository();
  const epic = await repo.createEpic({ projectId: PROJECT, title: "Coverage", rawRequest: "Raise it", position: 1 });
  const [ticket] = await repo.createTickets([
    { epicId: epic.id, key: `${epic.key}-T1`, title: "Raise thresholds", description: "d", acceptanceCriteria: [], fileScope: [], position: 1, dependsOnKeys: [] },
  ]);
  return ticket!;
}

const stall = (cardId: string, status: string, blockedReason: string | null): FormicEvent => ({
  type: "card.status",
  cardId,
  kind: "ticket",
  status,
  stalledIn: "in_progress",
  stage: 1,
  blockedReason,
});

const messages = async () => (await repository().assistantMessages(PROJECT)).messages;

beforeEach(() => {
  (globalThis as { __formicMemoryStore?: unknown }).__formicMemoryStore = undefined;
  resetStallsReported();
  wake.mockClear();
  agent.kind = "none";
  agent.held = null;
});

describe("reportStall", () => {
  it("says nothing for a ticket being drafted, but tells the person when drafting fails", async () => {
    const t = await seed();
    const drafting = { ...stall(t.id, "blocked", "Drafting the ticket…"), stalledIn: "todo" } as FormicEvent;
    await reportStall(PROJECT, drafting);
    expect(await messages()).toHaveLength(0);

    const failed = { ...stall(t.id, "failed", "Drafting failed\nboom"), stalledIn: "todo" } as FormicEvent;
    await reportStall(PROJECT, failed);
    const all = await messages();
    expect(all).toHaveLength(1);
    expect(all[0]!.content).toContain("needs you: Failed. Drafting failed");
  });

  it("posts a question stall once, naming the card and linking it", async () => {
    const t = await seed();
    const e = stall(t.id, "blocked", "Question: Which database?");
    await reportStall(PROJECT, e);
    await reportStall(PROJECT, e);
    const all = await messages();
    expect(all).toHaveLength(1);
    expect(all[0]!.content).toContain(`${t.key} · Raise thresholds needs you: Question for you. Which database?`);
    expect(all[0]!.content).toContain("Answer in the card's chat.");
    expect(all[0]!.cards).toEqual([{ id: t.id, key: t.key, title: "Raise thresholds" }]);
  });

  it("posts what is wrong for a Stuck stall", async () => {
    const t = await seed();
    await reportStall(PROJECT, stall(t.id, "blocked", "Run stuck: no new commits for 30 minutes\nCoder: tests"));
    const [m] = await messages();
    expect(m!.content).toContain("needs you: Stuck. Run stuck: no new commits for 30 minutes");
    expect(m!.content).toContain("Coder: tests");
  });

  it("posts again when the reason changes", async () => {
    const t = await seed();
    await reportStall(PROJECT, stall(t.id, "blocked", "Question: A?"));
    await reportStall(PROJECT, stall(t.id, "blocked", "Question: B?"));
    expect(await messages()).toHaveLength(2);
  });

  it("posts nothing for a ticket waiting on another card, which carries on when that one merges", async () => {
    const t = await seed();
    await reportStall(PROJECT, stall(t.id, "blocked", "Waiting on EPIC-1-T2, then updates from main\nci / test fails and this change does not touch it."));
    await reportStall(PROJECT, stall(t.id, "blocked", "Waiting on #726, then updates from main"));
    expect(await messages()).toHaveLength(0);
  });

  it("posts nothing for a usage-limit stop", async () => {
    const t = await seed();
    await reportStall(PROJECT, stall(t.id, "blocked", "Usage limit reached\nresets at noon"));
    expect(await messages()).toHaveLength(0);
  });

  it("never wakes the PM for a stall: it is a notice for the person", async () => {
    agent.kind = "api";
    const t = await seed();
    await reportStall(PROJECT, stall(t.id, "blocked", "Run stuck: no new commits for 30 minutes\nCoder: tests"));
    await reportStall(PROJECT, stall(t.id, "failed", "Out of reviews: build still failing\nWhat failed:\nboom"));
    expect(wake).not.toHaveBeenCalled();
    const all = await messages();
    expect(all).toHaveLength(2);
    expect(all[1]!.content).toContain("Out of reviews: build still failing");
    expect(all[1]!.content).toContain("boom");
  });

  it("does not wake the PM for a usage-limit stop", async () => {
    agent.kind = "api";
    const t = await seed();
    await reportStall(PROJECT, stall(t.id, "blocked", "Usage limit reached\nresets at noon"));
    expect(wake).not.toHaveBeenCalled();
    expect(await messages()).toHaveLength(0);
  });

  it("neither wakes the PM nor posts when the person stopped the card", async () => {
    agent.kind = "api";
    const t = await seed();
    await reportStall(PROJECT, stall(t.id, "blocked", "Stopped by you. Leave a note on what to do differently, then move it back to run it again."));
    await reportStall(PROJECT, stall(t.id, "blocked", "Stopped by you."));
    expect(wake).not.toHaveBeenCalled();
    expect(await messages()).toHaveLength(0);
  });
});
