import { classifyNotice } from "@/lib/domain/notice";
import { answerNote, isQuestion, mockupOffered, mockupShown, questionReason } from "@/lib/domain/question";
import { mockupMarker, parseMockupMarker } from "@/lib/domain/mockup";
import { cardProblem } from "@/lib/domain/status";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeCard, makeEpicWithChildren } from "@/test/cards";
import type {
  AgentAttachment,
  AgentContext,
  AgentOutcome,
  ArchitectAgent,
  DraftTicket,
  ExistingTicket,
  ProductAgent,
} from "@/lib/agents/ports";
import {
  MockCoderAgent,
  MockProductAgent,
  MockReviewerAgent,
  MockShowcaseAgent,
} from "@/lib/agents/mock";

const deferred = vi.hoisted(() => [] as unknown[]);

vi.mock("next/server", () => ({ after: (work: unknown) => deferred.push(work) }));
vi.mock("@/lib/events/bus", () => ({ publish: vi.fn() }));
vi.mock("@/lib/fixtures/board", () => ({ FIXTURE_CARDS: [], FIXTURE_TICKET_DETAILS: {} }));

vi.stubEnv("DATABASE_URL", "");
vi.stubEnv("POSTGRES_PRISMA_URL", "");
vi.stubEnv("POSTGRES_URL", "");

const {
  applyPrd,
  applyTickets,
  decomposeEpic,
  fromStream,
  launch,
  runArchitectDraftTicket,
  runProductAgent,
  stallDraftingTicket,
  mockupRequestFor,
  stallEpic,
} = await import("./pipeline");
const { repository } = await import("@/lib/db");
const { publish } = await import("@/lib/events/bus");
const { seedMemory } = await import("@/lib/db/memory-repository");
const { resetAgents, setAgents } = await import("./registry");

const NO_USAGE = { model: "stub", tokensIn: 0, tokensOut: 0, costCents: 0 };

/** An Architect Agent whose draftTicket does whatever the test tells it to. */
class StubArchitect implements ArchitectAgent {
  constructor(
    private readonly outcome: (
      input: { rawRequest: string },
    ) => Promise<
      AgentOutcome<{ kind: "ticket"; ticket: DraftTicket } | { kind: "reroute"; reason: string }>
    >,
  ) {}

  async decompose(): Promise<AgentOutcome<DraftTicket[]>> {
    throw new Error("not used");
  }

  async draftTicket(
    _ctx: AgentContext,
    input: { rawRequest: string },
  ): Promise<
    AgentOutcome<{ kind: "ticket"; ticket: DraftTicket } | { kind: "reroute"; reason: string }>
  > {
    return this.outcome(input);
  }
}

function useArchitect(architect: ArchitectAgent) {
  setAgents({
    product: new MockProductAgent(),
    architect,
    coder: new MockCoderAgent(),
    reviewer: new MockReviewerAgent(),
    showcase: new MockShowcaseAgent(),
  });
}

/** A Product Agent whose draftPrd does whatever the test tells it to. */
class StubProduct implements ProductAgent {
  constructor(private readonly outcome: () => ReturnType<ProductAgent["draftPrd"]>) {}

  async draftPrd(..._args: Parameters<ProductAgent["draftPrd"]>): ReturnType<ProductAgent["draftPrd"]> {
    return this.outcome();
  }
}

function useProduct(product: ProductAgent) {
  setAgents({
    product,
    architect: new (class implements ArchitectAgent {
      async decompose(): Promise<AgentOutcome<DraftTicket[]>> {
        throw new Error("not used");
      }
      async draftTicket(): Promise<never> {
        throw new Error("not used");
      }
    })(),
    coder: new MockCoderAgent(),
    reviewer: new MockReviewerAgent(),
    showcase: new MockShowcaseAgent(),
  });
}

const PROJECT = "project_default";
const PRD = {
  summary: "s",
  problem: "p",
  scope: ["x"],
  decidedAgainst: [], outOfScope: [],
  technicalContext: [],
  userStories: [],
  successCriteria: ["y"],
};

beforeEach(() => {
  deferred.length = 0;
  globalThis.__formicMemoryStore = undefined;
});

afterEach(() => {
  resetAgents();
});

describe("launch", () => {
  it("leaves work to after() inside a request", () => {
    const work = vi.fn(async () => {});
    launch(work, "work");
    expect(deferred).toHaveLength(1);
    expect(work).not.toHaveBeenCalled();
  });

  it("starts work at once from the event stream, which only ends when cut off", async () => {
    const work = vi.fn(async () => {});
    await fromStream(async () => {
      await Promise.resolve();
      launch(work, "work");
    });
    expect(deferred).toHaveLength(0);
    expect(work).toHaveBeenCalledOnce();
  });
});

describe("applyPrd", () => {
  it("leaves a backlog epic in Backlog, specified", async () => {
    const epic = makeCard({ kind: "epic", status: "draft", size: null });
    seedMemory([epic]);

    await applyPrd(PROJECT, epic.id, PRD);

    expect((await repository().cardById(epic.id))?.status).toBe("specified");
    expect(deferred).toHaveLength(0);
  });

  it("keeps an epic waiting in To Do there and starts its Architect Agent", async () => {
    const epic = makeCard({ kind: "epic", status: "waiting", size: null });
    seedMemory([epic]);

    await applyPrd(PROJECT, epic.id, PRD);

    expect((await repository().cardById(epic.id))?.status).toBe("ready");
    expect(deferred).toHaveLength(1);
  });
});

describe("applyPrd titling the Epic", () => {
  it("renames the Epic from the agent's title, trimmed", async () => {
    const epic = makeCard({ kind: "epic", status: "draft", size: null, title: "raw first words" });
    seedMemory([epic]);

    await applyPrd(PROJECT, epic.id, PRD, false, [], "  Export boards as CSV ");

    expect((await repository().cardById(epic.id))?.title).toBe("Export boards as CSV");
  });

  it("keeps the title when it is blank, or when a person saved the PRD", async () => {
    const epic = makeCard({ kind: "epic", status: "draft", size: null, title: "Keep me" });
    seedMemory([epic]);

    await applyPrd(PROJECT, epic.id, PRD, false, [], "   ");
    expect((await repository().cardById(epic.id))?.title).toBe("Keep me");
    await applyPrd(PROJECT, epic.id, PRD, true, [], "Agent title");
    expect((await repository().cardById(epic.id))?.title).toBe("Keep me");
  });

  it("renames the Epic when the draft comes with questions", async () => {
    const epic = makeCard({ kind: "epic", status: "waiting", size: null, title: "raw" });
    seedMemory([epic]);

    await applyPrd(PROJECT, epic.id, PRD, false, [{ question: "Who?", why: "Because.", proposal: "", because: "" }], "Ring the bell");

    expect((await repository().cardById(epic.id))?.title).toBe("Ring the bell");
  });
});

describe("applyPrd with the Product Agent's questions", () => {
  it("keeps the PRD as a draft and waits in Backlog on the question, starting nothing but the PM", async () => {
    const epic = makeCard({ kind: "epic", status: "waiting", size: null });
    seedMemory([epic]);

    await applyPrd(PROJECT, epic.id, PRD, false, [{ question: "Who rings it?", why: "It decides the gesture.", proposal: "", because: "" }]);

    const after = await repository().cardById(epic.id);
    expect(after).toMatchObject({ status: "blocked", stalledIn: "backlog" });
    expect(classifyNotice(after!)).toMatchObject({ severity: "question", title: "Who rings it?" });
    const said = (await repository().cardChatMessages(epic.id)).messages;
    expect(said).toHaveLength(1);
    expect(said[0]).toMatchObject({ role: "assistant" });
    expect(said[0]!.content).toContain("Who rings it?");
    expect(said[0]!.content).toContain("Why: It decides the gesture.");
    expect((await repository().epicDetail(epic.id))?.prd).toEqual(PRD);
    // The one thing it starts is the PM, woken for the question; with no PM
    // agent on the board, the question waits for the person.
    expect(deferred).toHaveLength(1);
    await (deferred[0] as () => Promise<void>)();
    expect((await repository().assistantMessages(PROJECT)).messages).toEqual([]);
  });
});

describe("applyTickets on an Epic broken down again", () => {
  const draft = (key: string, dependsOn: string[] = []) => ({
    key,
    title: key,
    description: "d",
    acceptanceCriteria: ["a"],
    fileScope: [`src/${key}`],
    size: "S" as const,
    dependsOn,
  });

  it("replaces the tickets nobody started, keeps the rest, and renames clashing keys", async () => {
    const [epic, idle, busy] = makeEpicWithChildren({ key: "EPIC-3", status: "ready" }, [
      { key: "EPIC-3-T1", status: "ready" },
      { key: "EPIC-3-T2", status: "review", prNumber: 7 },
    ]);
    seedMemory([epic!, idle!, busy!]);

    await applyTickets(PROJECT, epic!.id, [draft("T-1"), draft("T-2", ["T-1"])]);

    const tickets = await repository().ticketsForEpic(epic!.id);
    expect(tickets.map((t) => t.key).sort()).toEqual(["EPIC-3-T1", "EPIC-3-T2", "EPIC-3-T2-2"]);
    expect(tickets.some((t) => t.id === idle!.id)).toBe(false);
    expect(tickets.some((t) => t.id === busy!.id)).toBe(true);
    const renamed = (await repository().boardCards(PROJECT)).find((c) => c.key === "EPIC-3-T2-2")!;
    const first = tickets.find((t) => t.key === "EPIC-3-T1")!;
    expect(renamed.dependsOn).toEqual([first.id]);
  });

  it("stores the type the Architect gave each ticket, and a severity only for a bug", async () => {
    const [epic] = makeEpicWithChildren({ key: "EPIC-5", status: "ready" }, []);
    seedMemory([epic!]);

    await applyTickets(PROJECT, epic!.id, [
      { ...draft("T-1"), workType: "bug", bugSeverity: "high" },
      { ...draft("T-2"), workType: "spike", bugSeverity: "low" },
    ]);

    const cards = (await repository().boardCards(PROJECT)).filter((c) => c.epicId === epic!.id);
    expect(cards.find((c) => c.key === "EPIC-5-T1")).toMatchObject({ workType: "bug", bugSeverity: "high" });
    expect(cards.find((c) => c.key === "EPIC-5-T2")).toMatchObject({ workType: "spike", bugSeverity: null });
  });

  it("keys tickets under their Epic and maps dependsOn to the new keys", async () => {
    const [epic3] = makeEpicWithChildren({ key: "EPIC-3", status: "ready" }, []);
    const [epic4] = makeEpicWithChildren({ key: "EPIC-4", status: "ready" }, []);
    seedMemory([epic3!, epic4!]);

    for (const e of [epic3!, epic4!]) {
      await applyTickets(PROJECT, e.id, [draft("T-1"), draft("T-2", ["T-1"])]);
    }

    const t3 = await repository().ticketsForEpic(epic3!.id);
    const t4 = await repository().ticketsForEpic(epic4!.id);
    expect(t3.map((t) => t.key).sort()).toEqual(["EPIC-3-T1", "EPIC-3-T2"]);
    expect(t4.map((t) => t.key).sort()).toEqual(["EPIC-4-T1", "EPIC-4-T2"]);
    const cards = await repository().boardCards(PROJECT);
    const second = cards.find((c) => c.key === "EPIC-3-T2")!;
    expect(second.dependsOn).toEqual([t3.find((t) => t.key === "EPIC-3-T1")!.id]);
  });

  it("leaves a record in the Epic's chat of what it replaced and kept", async () => {
    const [epic, idle, busy] = makeEpicWithChildren({ key: "EPIC-3", status: "ready" }, [
      { key: "EPIC-3-T1", status: "ready" },
      { key: "EPIC-3-T2", status: "review", prNumber: 7 },
    ]);
    seedMemory([epic!, idle!, busy!]);

    await applyTickets(PROJECT, epic!.id, [draft("T-1"), draft("T-2", ["T-1"])]);

    const messages = (await repository().cardChatMessages(epic!.id)).messages;
    const record = messages.find((m) => m.role === "assistant");
    expect(record?.status).toBe("done");
    expect(record?.content).toContain("Replaced EPIC-3-T1 (");
    expect(record?.content).toContain("Kept EPIC-3-T2, already in flight.");
  });

  it("leaves no record on the very first decomposition", async () => {
    const [epic] = makeEpicWithChildren({ key: "EPIC-3", status: "ready" }, []);
    seedMemory([epic!]);

    await applyTickets(PROJECT, epic!.id, [draft("T-1")]);

    expect((await repository().cardChatMessages(epic!.id)).messages).toEqual([]);
  });
});

describe("applyTickets on an Epic that stalled before its breakdown landed", () => {
  const draft = {
    key: "T-1",
    title: "T-1",
    description: "d",
    acceptanceCriteria: ["a"],
    fileScope: ["src/t1"],
    size: "S" as const,
    dependsOn: [] as string[],
  };

  it("leaves the stall: ready, no reason, no problem, announced as stage 3", async () => {
    const [epic] = makeEpicWithChildren(
      { key: "EPIC-7", status: "failed", stalledIn: "todo", blockedReason: "Usage limit reached" },
      [],
    );
    seedMemory([epic!]);
    vi.mocked(publish).mockClear();

    await applyTickets(PROJECT, epic!.id, [draft]);

    const card = (await repository().cardById(epic!.id))!;
    expect(card).toMatchObject({ status: "ready", stalledIn: null, blockedReason: null, position: epic!.position });
    expect(cardProblem(card)).toBeNull();
    expect(classifyNotice(card)).toBeNull();
    expect(publish).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({ type: "card.status", cardId: epic!.id, status: "ready", stalledIn: null, stage: 3, blockedReason: null }),
    );
  });

  it("leaves an Epic that is not stalled where it was, and says nothing about its status", async () => {
    const [epic] = makeEpicWithChildren({ key: "EPIC-8", status: "ready" }, []);
    seedMemory([epic!]);
    vi.mocked(publish).mockClear();

    await applyTickets(PROJECT, epic!.id, [draft]);

    expect(await repository().cardById(epic!.id)).toMatchObject({ status: "ready", position: epic!.position });
    expect(publish).not.toHaveBeenCalledWith(PROJECT, expect.objectContaining({ type: "card.status" }));
  });
});

describe("applyTickets ordering Epics over the same files", () => {
  const draft = (fileScope: string[], extra: Partial<DraftTicket> = {}): DraftTicket => ({
    key: "T-1",
    title: "t",
    description: "d",
    acceptanceCriteria: ["a"],
    fileScope,
    storyPoints: 3,
    dependsOn: [],
    ...extra,
  });
  const chat = async (id: string) => (await repository().cardChatMessages(id)).messages.map((m) => m.content);

  it("makes the new Epic wait for an in-flight one and says which files they share", async () => {
    const [e95, t95] = makeEpicWithChildren({ key: "EPIC-95", status: "ready" }, [
      { status: "review", fileScope: ["src/app/layout.tsx"] },
    ]);
    const e96 = makeCard({ kind: "epic", key: "EPIC-96", status: "ready", size: null });
    seedMemory([e95!, t95!, e96]);

    await applyTickets(PROJECT, e96.id, [draft(["src/app/layout.tsx"])]);

    const cards = await repository().boardCards(PROJECT);
    expect(cards.find((c) => c.id === e96.id)?.waitsFor).toEqual([e95!.id]);
    expect(await chat(e96.id)).toEqual(["Waits for EPIC-95: both change src/app/layout.tsx."]);
  });

  it("makes an in-flight Epic wait for a new restructure", async () => {
    const [e96, t96] = makeEpicWithChildren({ key: "EPIC-96", status: "ready" }, [
      { status: "ready", fileScope: ["src/app"] },
    ]);
    const e95 = makeCard({ kind: "epic", key: "EPIC-95", status: "ready", size: null });
    seedMemory([e96!, t96!, e95]);

    await applyTickets(PROJECT, e95.id, [draft(["src/app"], { moveOnly: true })]);

    const cards = await repository().boardCards(PROJECT);
    expect(cards.find((c) => c.id === e96!.id)?.waitsFor).toEqual([e95.id]);
    expect(cards.find((c) => c.id === e95.id)?.waitsFor ?? []).toEqual([]);
    expect(await chat(e96!.id)).toEqual(["Waits for EPIC-95: both change src/app."]);
  });

  it("waits for nothing and says nothing when no files overlap", async () => {
    const [e1, t1] = makeEpicWithChildren({ key: "EPIC-1", status: "ready" }, [{ fileScope: ["docs"] }]);
    const e2 = makeCard({ kind: "epic", key: "EPIC-2", status: "ready", size: null });
    seedMemory([e1!, t1!, e2]);

    await applyTickets(PROJECT, e2.id, [draft(["src/lib"])]);

    expect((await repository().boardCards(PROJECT)).find((c) => c.id === e2.id)?.waitsFor ?? []).toEqual([]);
    expect(await chat(e2.id)).toEqual([]);
  });
});

describe("applyPrd on an Epic already broken down in To Do", () => {
  it("keeps it in To Do and breaks it down again", async () => {
    const epic = makeCard({ kind: "epic", status: "ready", size: null });
    seedMemory([epic]);

    await applyPrd(PROJECT, epic.id, PRD, true);

    expect((await repository().cardById(epic.id))?.status).toBe("ready");
    expect(deferred).toHaveLength(1);
  });
});

describe("runArchitectDraftTicket", () => {
  const draftedTicket: DraftTicket = {
    key: "T-1",
    title: "Add the missing button",
    description: "Add the button the raw request asked for.",
    acceptanceCriteria: ["The button appears where the request says"],
    fileScope: ["src/components/button"],
    size: "S",
    storyPoints: 2,
    dependsOn: [],
  };

  const seedDrafting = () => {
    const [epic, ticket] = makeEpicWithChildren(
      { status: "draft", standalone: true, size: null },
      [
        {
          key: "T-1",
          status: "blocked",
          stalledIn: "todo",
          blockedReason: "Drafting the ticket…",
          detached: true,
          fileScope: [],
        },
      ],
    );
    seedMemory([epic!, ticket!]);
    return { epic: epic!, ticket: ticket! };
  };

  it("fills in the drafted ticket and clears the block on success", async () => {
    const { epic, ticket } = seedDrafting();
    useArchitect(
      new StubArchitect(async () => ({
        ok: true,
        value: { kind: "ticket", ticket: draftedTicket },
        usage: NO_USAGE,
      })),
    );

    await runArchitectDraftTicket(PROJECT, epic.id, ticket.id, "raw request text", []);

    const cards = await repository().boardCards(PROJECT);
    const drafted = cards.find((c) => c.epicId === epic.id && c.kind === "ticket");
    expect(drafted).toBeDefined();
    expect(drafted?.title).toBe(draftedTicket.title);
    expect(drafted?.fileScope).toEqual(draftedTicket.fileScope);
    expect(drafted?.size).toBe(draftedTicket.size);
    expect(drafted?.storyPoints).toBe(draftedTicket.storyPoints);
    expect(drafted?.status).toBe("ready");
    expect(drafted?.blockedReason).toBeNull();
    expect(drafted?.detached).toBe(true);

    const detail = await repository().ticketDetail(drafted!.id);
    expect(detail?.description).toBe(draftedTicket.description);
    expect(detail?.acceptanceCriteria).toEqual(draftedTicket.acceptanceCriteria);
  });

  it("keeps the request's attachments and GitHub issue on the drafted ticket", async () => {
    // Made through the repository, so it has the details a seeded card lacks.
    const epic = makeCard({ kind: "epic", status: "draft", standalone: true, size: null });
    seedMemory([epic]);
    const repo = repository();
    const [ticket] = await repo.createTickets([
      { epicId: epic.id, key: "T-1", title: "Raw", description: "", acceptanceCriteria: [], fileScope: [], size: "S", position: 1, dependsOnKeys: [] },
    ]);
    await repo.updateTicket(ticket!.id, { status: "blocked", stalledIn: "todo", issueNumber: 46, sourceIssueNumber: 12 });
    await repo.createAttachment({
      projectId: PROJECT,
      requestId: "req-2",
      filename: "design.md",
      mimeType: "text/markdown",
      kind: "file",
      size: 3,
      bytes: new Uint8Array([1, 2, 3]),
    });
    await repo.claimAttachments("req-2", { ticketId: ticket!.id });
    useArchitect(
      new StubArchitect(async () => ({ ok: true, value: { kind: "ticket", ticket: draftedTicket }, usage: NO_USAGE })),
    );

    await runArchitectDraftTicket(PROJECT, epic.id, ticket!.id, "raw request text", []);

    const drafted = (await repo.boardCards(PROJECT)).find((c) => c.epicId === epic.id && c.kind === "ticket")!;
    expect(drafted.id).not.toBe(ticket!.id);
    expect(await repo.ticketDetail(drafted.id)).toMatchObject({ issueNumber: 46, sourceIssueNumber: 12 });
    expect((await repo.attachmentsFor({ ticketId: drafted.id })).map((a) => a.filename)).toEqual(["design.md"]);
  });

  it("keeps the placeholder's sequential key, not the agent's T-1 draft key", async () => {
    const [epic, ticket] = makeEpicWithChildren(
      { status: "draft", standalone: true, size: null },
      [
        {
          key: "T-7",
          status: "blocked",
          stalledIn: "todo",
          blockedReason: "Drafting the ticket…",
          detached: true,
          fileScope: [],
        },
      ],
    );
    seedMemory([epic!, ticket!]);
    useArchitect(
      new StubArchitect(async () => ({
        ok: true,
        value: { kind: "ticket", ticket: draftedTicket },
        usage: NO_USAGE,
      })),
    );

    await runArchitectDraftTicket(PROJECT, epic!.id, ticket!.id, "raw request text", []);

    const cards = await repository().boardCards(PROJECT);
    const drafted = cards.find((c) => c.epicId === epic!.id && c.kind === "ticket");
    expect(drafted?.key).toBe("T-7");
  });

  it("stalls the ticket blocked in To Do when the run fails", async () => {
    const { epic, ticket } = seedDrafting();
    useArchitect(
      new StubArchitect(async () => ({
        ok: false,
        error: "The model declined to draft this ticket.",
        blocked: true,
        usage: NO_USAGE,
      })),
    );

    await runArchitectDraftTicket(PROJECT, epic.id, ticket.id, "raw request text", []);

    const card = await repository().cardById(ticket.id);
    expect(card?.status).toBe("blocked");
    expect(card?.stalledIn).toBe("todo");
    expect(card?.blockedReason).toBe("The model declined to draft this ticket.");
  });

  it("reroutes back to Backlog for a PRD when the Architect Agent answers reroute", async () => {
    const { epic, ticket } = seedDrafting();
    useArchitect(
      new StubArchitect(async () => ({
        ok: true,
        value: { kind: "reroute", reason: "Too big for one ticket; needs a PRD." },
        usage: NO_USAGE,
      })),
    );

    await runArchitectDraftTicket(PROJECT, epic.id, ticket.id, "raw request text", []);

    const cards = await repository().boardCards(PROJECT);
    expect(cards.some((c) => c.id === ticket.id)).toBe(false);
    const rerouted = cards.find((c) => c.id === epic.id)!;
    expect(rerouted).toMatchObject({
      kind: "epic",
      status: "draft",
      rerouteFrom: "todo",
      rerouteReason: "Too big for one ticket; needs a PRD.",
      standalone: false,
    });
    expect(rerouted.blockedReason).toBeNull();
    // And the run that writes the PRD it was sent back for.
    expect(deferred).toHaveLength(1);
  });

  it("gets its PRD written from the reroute, without a second drag", async () => {
    const { epic, ticket } = seedDrafting();
    useArchitect(
      new StubArchitect(async () => ({
        ok: true,
        value: { kind: "reroute", reason: "Too big for one ticket; needs a PRD." },
        usage: NO_USAGE,
      })),
    );

    await runArchitectDraftTicket(PROJECT, epic.id, ticket.id, "raw request text", []);

    // The Product Agent's run, as after() would run it when the drag returns.
    useProduct(new StubProduct(async () => ({ ok: true, value: { kind: "prd", title: "An Epic", prd: PRD }, usage: NO_USAGE })));
    await (deferred.at(-1) as () => Promise<void>)();

    const after = await repository().cardById(epic.id);
    expect(after).toMatchObject({ status: "specified", stalledIn: null, blockedReason: null });
    expect((await repository().epicDetail(epic.id))?.prd).toMatchObject({ summary: "s" });
    expect(after?.title).toBe("An Epic");
  });
});

describe("runProductAgent, with attachments on the request", () => {
  it("reads a stored attachment back and hands it to the agent, an image as base64", async () => {
    const epic = makeCard({ kind: "epic", status: "draft", size: null });
    seedMemory([epic]);
    const repo = repository();
    await repo.createAttachment({
      projectId: PROJECT,
      requestId: "req-1",
      filename: "shot.png",
      mimeType: "image/png",
      kind: "image",
      size: 3,
      bytes: new Uint8Array([1, 2, 3]),
    });
    await repo.claimAttachments("req-1", { epicId: epic.id });

    let seen: AgentAttachment[] = [];
    useProduct({
      async draftPrd(_ctx, input) {
        seen = input.attachments;
        return { ok: true, value: { kind: "prd", title: "T", prd: PRD }, usage: NO_USAGE };
      },
    });

    await runProductAgent(PROJECT, epic.id, "A request with a screenshot");

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ filename: "shot.png", kind: "image", base64: "AQID" });
  });
});

describe("runProductAgent, given a reroute answer", () => {
  const draftedTicket: DraftTicket = {
    key: "T-1",
    title: "Add the missing button",
    description: "Add the button the raw request asked for.",
    acceptanceCriteria: ["The button appears where the request says"],
    fileScope: ["src/components/button"],
    size: "S",
    storyPoints: 2,
    dependsOn: [],
  };

  it("moves a Backlog request into To Do as the drafted ticket, not stalled", async () => {
    const epic = makeCard({ kind: "epic", status: "draft", size: null });
    seedMemory([epic]);
    useProduct(
      new StubProduct(async () => ({
        ok: true,
        value: { kind: "reroute", reason: "Small enough for one ticket.", ticket: draftedTicket },
        usage: NO_USAGE,
      })),
    );

    await runProductAgent(PROJECT, epic.id, "Add the missing button please");

    const cards = await repository().boardCards(PROJECT);
    expect(cards.some((c) => c.id === epic.id)).toBe(false);
    const drafted = cards.find((c) => c.epicId === epic.id && c.kind === "ticket")!;
    expect(drafted).toMatchObject({
      title: draftedTicket.title,
      fileScope: draftedTicket.fileScope,
      size: draftedTicket.size,
      storyPoints: draftedTicket.storyPoints,
      status: "ready",
      rerouteFrom: "backlog",
      rerouteReason: "Small enough for one ticket.",
      detached: true,
    });
    expect(drafted.blockedReason).toBeNull();

    const detail = await repository().ticketDetail(drafted.id);
    expect(detail?.description).toBe(draftedTicket.description);
    expect(detail?.acceptanceCriteria).toEqual(draftedTicket.acceptanceCriteria);
  });

  it("keys the To Do ticket from the counter, not the agent's draft key", async () => {
    const epic = makeCard({ kind: "epic", status: "draft", size: null });
    seedMemory([epic]);
    useProduct(
      new StubProduct(async () => ({
        ok: true,
        value: {
          kind: "reroute",
          reason: "Small enough for one ticket.",
          ticket: { ...draftedTicket, key: "T-99" },
        },
        usage: NO_USAGE,
      })),
    );

    await runProductAgent(PROJECT, epic.id, "Add the missing button please");

    const cards = await repository().boardCards(PROJECT);
    const drafted = cards.find((c) => c.epicId === epic.id && c.kind === "ticket")!;
    expect(drafted.key).toBe("T-1");
  });
});

describe("decomposeEpic, asked to break an Epic down again", () => {
  it("passes the person's notes and the current tickets to the Architect Agent", async () => {
    const [epic, idle] = makeEpicWithChildren({ status: "ready" }, [{ key: "T-1", status: "ready" }]);
    seedMemory([epic!, idle!]);
    await repository().setEpicPrd(epic!.id, PRD, true);
    // publish() is mocked in this file, so the note is appended directly
    // rather than through addEpicNote, which would otherwise call it.
    await repository().appendEvent(PROJECT, "epic.note", {
      type: "epic.note",
      epicId: epic!.id,
      text: "Split T-1 into two.",
    });

    let seen: { existing?: ExistingTicket[]; instructions?: string[] } = {};
    setAgents({
      product: new MockProductAgent(),
      architect: {
        async decompose(_ctx, input) {
          seen = { existing: input.existing, instructions: input.instructions };
          return { ok: true, value: [], usage: NO_USAGE };
        },
        async draftTicket(): Promise<never> {
          throw new Error("not used");
        },
      },
      coder: new MockCoderAgent(),
      reviewer: new MockReviewerAgent(),
      showcase: new MockShowcaseAgent(),
    });

    await decomposeEpic(PROJECT, epic!.id);

    expect(seen.instructions).toEqual(["Split T-1 into two."]);
    expect(seen.existing?.map((t) => t.key)).toEqual(["T-1"]);
    expect(seen.existing?.[0]?.inFlight).toBe(false);
  });

  it("asks nothing extra on a first decomposition, with no notes yet", async () => {
    const [epic] = makeEpicWithChildren({ status: "ready" }, []);
    seedMemory([epic!]);
    await repository().setEpicPrd(epic!.id, PRD, true);

    let seen: { existing?: ExistingTicket[]; instructions?: string[] } = {};
    setAgents({
      product: new MockProductAgent(),
      architect: {
        async decompose(_ctx, input) {
          seen = { existing: input.existing, instructions: input.instructions };
          return { ok: true, value: [], usage: NO_USAGE };
        },
        async draftTicket(): Promise<never> {
          throw new Error("not used");
        },
      },
      coder: new MockCoderAgent(),
      reviewer: new MockReviewerAgent(),
      showcase: new MockShowcaseAgent(),
    });

    await decomposeEpic(PROJECT, epic!.id);

    expect(seen.instructions).toEqual([]);
    expect(seen.existing).toBeUndefined();
  });
});

describe("stallDraftingTicket", () => {
  it("stores a usage limit as blocked, not failed, even when the caller says failed", async () => {
    const card = makeCard({ kind: "ticket", status: "blocked", stalledIn: "todo" });
    seedMemory([card]);

    await stallDraftingTicket("project_default", card.id, "Usage limit reached\nResets at 2:30", false);

    const stored = (await repository().cardById(card.id))!;
    expect(stored.status).toBe("blocked");
    expect(classifyNotice(stored)?.severity).toBe("paused");
  });

  it("keeps any other reason failed", async () => {
    const card = makeCard({ kind: "ticket", status: "blocked", stalledIn: "todo" });
    seedMemory([card]);

    await stallDraftingTicket("project_default", card.id, "The agent finished without an answer.", false);

    expect((await repository().cardById(card.id))!.status).toBe("failed");
  });
});

describe("a mockup an agent returns", () => {
  const MOCKUP = { fidelity: "lo-fi" as const, html: "<html><body>desktop and phone</body></html>" };
  const OFFERED = questionReason("The Product Agent", [{ question: "Where does the bell go?", why: "It sets the layout.", proposal: "", because: "", mockupOffer: true }]);

  // publish() is mocked in this file, so notes are appended directly.
  const note = (epicId: string, text: string) =>
    repository().appendEvent(PROJECT, "epic.note", { type: "epic.note", epicId, text });

  it("asks for a mockup run only after a yes to an open offer", async () => {
    const epic = await waitingOnOffer();
    await note(epic.id, answerNote(OFFERED, "top right, and a mockup of it would be nice"));
    expect(await mockupRequestFor(PROJECT, epic.id)).toBeUndefined();
    await note(epic.id, answerNote(OFFERED, "yes"));
    expect(await mockupRequestFor(PROJECT, epic.id)).toBeDefined();
  });

  async function waitingOnOffer() {
    const epic = makeCard({ kind: "epic", status: "waiting", size: null });
    seedMemory([epic]);
    await stallEpic(PROJECT, epic.id, OFFERED, { blocked: true, stalledIn: "backlog", stage: 2 });
    return epic;
  }

  it("lands as an HTML attachment, a marker in the chat, and the question asked again with the mockup shown", async () => {
    const epic = await waitingOnOffer();

    await applyPrd(PROJECT, epic.id, PRD, false, [], undefined, MOCKUP);

    const [attachment] = await repository().attachmentsFor({ epicId: epic.id });
    expect(attachment).toMatchObject({ mimeType: "text/html" });
    const said = (await repository().cardChatMessages(epic.id)).messages.map((m) => m.content);
    expect(said).toContain(mockupMarker(attachment!.id, "lo-fi"));
    const after = await repository().cardById(epic.id);
    expect(after).toMatchObject({ status: "blocked", stalledIn: "backlog" });
    expect(isQuestion(after!.blockedReason)).toBe(true);
    expect(mockupShown(after!.blockedReason)).toEqual({ attachmentId: attachment!.id, fidelity: "lo-fi" });
    expect(mockupOffered(after!.blockedReason)).toBe(false);
    expect(after!.blockedReason).toContain("Where does the bell go?");
    // The question is said again below the picture, without a second offer.
    expect(said.at(-1)).toContain("Where does the bell go?");
    expect(said.at(-1)).not.toContain("create a mockup");
  });

  it("writes no branch, no pull request and no repository file", async () => {
    const epic = await waitingOnOffer();
    const before = (await repository().boardCards(PROJECT)).length;

    await applyPrd(PROJECT, epic.id, PRD, false, [], undefined, MOCKUP);

    const cards = await repository().boardCards(PROJECT);
    expect(cards).toHaveLength(before);
    expect(cards.every((c) => !("branchName" in c) || !c.branchName)).toBe(true);
  });

  it("still waits on a question when the Epic was waiting on none", async () => {
    const epic = makeCard({ kind: "epic", status: "waiting", size: null });
    seedMemory([epic]);

    await applyPrd(PROJECT, epic.id, PRD, false, [], undefined, MOCKUP);

    const after = await repository().cardById(epic.id);
    expect(after).toMatchObject({ status: "blocked" });
    expect(isQuestion(after!.blockedReason)).toBe(true);
    expect(mockupShown(after!.blockedReason)).not.toBeNull();
  });

  it("stalls an Architect Agent's mockup the same way, in To Do", async () => {
    const [epic] = makeEpicWithChildren({ status: "ready" }, []);
    seedMemory([epic!]);
    await repository().setEpicPrd(epic!.id, PRD, true);
    useArchitect(
      new (class implements ArchitectAgent {
        async decompose(): Promise<AgentOutcome<DraftTicket[]> & { mockup?: typeof MOCKUP }> {
          return { ok: true, value: [], mockup: MOCKUP, usage: NO_USAGE };
        }
        async draftTicket(): Promise<never> {
          throw new Error("not used");
        }
      })(),
    );

    await decomposeEpic(PROJECT, epic!.id);

    const after = await repository().cardById(epic!.id);
    expect(after).toMatchObject({ status: "blocked", stalledIn: "todo" });
    expect(mockupShown(after!.blockedReason)).not.toBeNull();
    expect(await repository().attachmentsFor({ epicId: epic!.id })).toHaveLength(1);
  });

  it("creates no attachment and no mockup message when the output has none", async () => {
    const epic = makeCard({ kind: "epic", status: "waiting", size: null });
    seedMemory([epic]);

    await applyPrd(PROJECT, epic.id, PRD, false, [{ question: "Who rings it?", why: "", proposal: "", because: "" }]);

    expect(await repository().attachmentsFor({ epicId: epic.id })).toEqual([]);
    const said = (await repository().cardChatMessages(epic.id)).messages;
    expect(said.some((m) => parseMockupMarker(m.content))).toBe(false);
  });
});
