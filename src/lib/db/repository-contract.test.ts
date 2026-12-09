import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryRepository } from "./memory-repository";
import { PrismaRepository } from "./prisma-repository";
import { prisma } from "./client";
import { tokensByStay } from "@/lib/kpi/tokens";
import { defaultFactory } from "@/lib/domain/factory";
import { readFileSync } from "node:fs";
import type { CreateTicketInput, Repository, Rubric } from "./repository";

/**
 * One contract, both stores. The in-memory store is what the app runs on
 * with no database and what most tests use; Prisma is what production runs.
 * Every case here must hold for both, so a behavior one store has and the
 * other lacks fails here instead of in production.
 *
 * The Postgres half runs only when TEST_DATABASE_URL points at a database
 * with the schema pushed (CI does this). Each case works in its own
 * project, so nothing needs truncating between them.
 */
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

function contract(name: string, make: () => Repository) {
  describe(`repository contract: ${name}`, () => {
    let repo: Repository;
    beforeEach(() => {
      repo = make();
    });

    it("records when a person last opened a project, moving it forward, and ignores an unknown one", async () => {
      const user = await repo.upsertUser({ githubId: Math.floor(Math.random() * 2 ** 31), login: `u${randomUUID()}`, name: null, avatarUrl: null });
      const project = await repo.ensureProject({ ownerId: user.id, repoFullName: `acme/${randomUUID()}`, baseBranch: "main" });
      await repo.markOpened(user.id, project.id);
      const first = (await repo.openedAtByProject(user.id)).get(project.id)!;
      await new Promise((r) => setTimeout(r, 5));
      await repo.markOpened(user.id, project.id);
      const second = (await repo.openedAtByProject(user.id)).get(project.id)!;
      expect(second.getTime()).toBeGreaterThan(first.getTime());

      await repo.markOpened(user.id, "no-such-project");
      expect([...(await repo.openedAtByProject(user.id)).keys()]).toEqual([project.id]);
      const other = await repo.upsertUser({ githubId: Math.floor(Math.random() * 2 ** 31), login: `u${randomUUID()}`, name: null, avatarUrl: null });
      expect((await repo.openedAtByProject(other.id)).size).toBe(0);
    });

    it("keeps each person's factory whole, replaces it on save, and drops it with the person", async () => {
      const user = await repo.upsertUser({ githubId: Math.floor(Math.random() * 2 ** 31), login: `u${randomUUID()}`, name: null, avatarUrl: null });
      const other = await repo.upsertUser({ githubId: Math.floor(Math.random() * 2 ** 31), login: `u${randomUUID()}`, name: null, avatarUrl: null });
      expect(await repo.factory(user.id)).toBeNull();

      const first = defaultFactory([{ id: "p1" }], { p1: { backlog: "a1", in_progress: "a2" } });
      await repo.saveFactory(user.id, first);
      expect(await repo.factory(user.id)).toEqual(first);
      expect(await repo.factory(other.id)).toBeNull();

      const moved = { ...first, nodes: first.nodes.map((n) => (n.id === "coders" ? { ...n, x: 900, capacity: 21 } : n)) };
      await repo.saveFactory(user.id, moved);
      expect(await repo.factory(user.id)).toEqual(moved);

      await repo.deleteUser(user.id);
      expect(await repo.factory(user.id)).toBeNull();
    });

    it("keeps playtest sessions, their notes, and which are still open", async () => {
      const user = await repo.upsertUser({ githubId: Math.floor(Math.random() * 2 ** 31), login: `u${randomUUID()}`, name: null, avatarUrl: null });
      const project = await repo.ensureProject({ ownerId: user.id, repoFullName: `acme/${randomUUID()}`, baseBranch: "main" });
      const endsAt = new Date(Date.now() + 20 * 60_000);
      const first = await repo.createPlaytest({ projectId: project.id, userId: user.id, endsAt });
      expect(first).toMatchObject({ status: "starting", url: null, warned: false, answeredAt: null, endedAt: null });
      expect(first.endsAt.getTime()).toBe(endsAt.getTime());

      await repo.updatePlaytest(first.id, { status: "live", url: "https://8484-x.e2b.app", commitSha: "abc", warned: true });
      expect(await repo.playtest(first.id)).toMatchObject({ status: "live", url: "https://8484-x.e2b.app", commitSha: "abc", warned: true });
      expect((await repo.openPlaytestsFor(user.id)).map((p) => p.id)).toEqual([first.id]);
      expect((await repo.openPlaytests()).some((p) => p.id === first.id)).toBe(true);

      const requestId = `playtest-${randomUUID()}`;
      const shot = await repo.createAttachment({
        projectId: project.id,
        requestId,
        filename: "shot.png",
        mimeType: "image/png",
        kind: "image",
        size: 3,
        bytes: new Uint8Array([1, 2, 3]),
      });
      const note = await repo.addAssistantMessage({ projectId: project.id, role: "user", content: "Jump is late", playtestId: first.id });
      await repo.claimAttachments(requestId, { assistantMessageId: note.id });
      await repo.addAssistantMessage({ projectId: project.id, role: "user", content: "not in a playtest" });
      expect(note.playtestId).toBe(first.id);
      const notes = await repo.playtestMessages(first.id);
      expect(notes.map((m) => m.content)).toEqual(["Jump is late"]);
      expect(notes[0]!.attachments.map((a) => a.id)).toEqual([shot.id]);

      await repo.updatePlaytest(first.id, { status: "ended", endedAt: new Date(), endReason: "stopped" });
      expect(await repo.openPlaytestsFor(user.id)).toEqual([]);
      await new Promise((r) => setTimeout(r, 5));
      const second = await repo.createPlaytest({ projectId: project.id, userId: user.id, endsAt });
      expect((await repo.playtestsFor(project.id)).map((p) => p.id)).toEqual([second.id, first.id]);
      expect(await repo.playtest("no-such-playtest")).toBeNull();
    });

    it("remembers a board's tour per person and board, even before the first open", async () => {
      const user = await repo.upsertUser({ githubId: Math.floor(Math.random() * 2 ** 31), login: `u${randomUUID()}`, name: null, avatarUrl: null });
      const other = await repo.upsertUser({ githubId: Math.floor(Math.random() * 2 ** 31), login: `u${randomUUID()}`, name: null, avatarUrl: null });
      const a = await repo.ensureProject({ ownerId: user.id, repoFullName: `acme/${randomUUID()}`, baseBranch: "main" });
      const b = await repo.ensureProject({ ownerId: user.id, repoFullName: `acme/${randomUUID()}`, baseBranch: "main" });
      expect(await repo.boardTourSeen(user.id, a.id)).toBe(false);
      await repo.markBoardTourSeen(user.id, a.id);
      await repo.markBoardTourSeen(user.id, a.id);
      expect(await repo.boardTourSeen(user.id, a.id)).toBe(true);
      expect(await repo.boardTourSeen(user.id, b.id)).toBe(false);
      expect(await repo.boardTourSeen(other.id, a.id)).toBe(false);
      await repo.markOpened(user.id, a.id);
      expect(await repo.boardTourSeen(user.id, a.id)).toBe(true);
      await repo.markBoardTourSeen(user.id, "no-such-project");
      expect(await repo.boardTourSeen(user.id, "no-such-project")).toBe(false);
    });

    it("keeps PM read state per person and counts unread PM messages after it", async () => {
      const mk = () => repo.upsertUser({ githubId: Math.floor(Math.random() * 2 ** 31), login: `u${randomUUID()}`, name: null, avatarUrl: null });
      const [user, other] = [await mk(), await mk()];
      const p = await repo.ensureProject({ ownerId: user.id, repoFullName: `acme/${randomUUID()}`, baseBranch: "main" });
      expect(await repo.pmReadAt(user.id, p.id)).toBeNull();
      const before = new Date(Date.now() - 60_000);
      await repo.addAssistantMessage({ projectId: p.id, role: "user", content: "hi" });
      await repo.addAssistantMessage({ projectId: p.id, role: "assistant", content: "", status: "pending" });
      expect(await repo.unreadPmCount(p.id, before)).toBe(0);
      const sent = await repo.addAssistantMessage({
        projectId: p.id,
        role: "assistant",
        content: "A follow-up",
        cards: [{ id: "c1", key: "K-1", title: "T" }],
      });
      expect(sent.cards).toEqual([{ id: "c1", key: "K-1", title: "T" }]);
      expect(await repo.unreadPmCount(p.id, before)).toBe(1);
      expect(await repo.unreadPmCount(p.id, null)).toBe(1);
      await repo.markPmRead(user.id, p.id, new Date(Date.now() + 1000));
      await repo.markPmRead(other.id, p.id, before);
      const read = await repo.pmReadAt(user.id, p.id);
      expect(await repo.unreadPmCount(p.id, read)).toBe(0);
      expect((await repo.pmReadAt(other.id, p.id))?.getTime()).toBe(before.getTime());
      await repo.markPmRead(user.id, "no-such-project", new Date());
      expect(await repo.pmReadAt(user.id, "no-such-project")).toBeNull();
    });

    it("keeps each chat message's kind: the person's, the PM's, a guest's and a notice", async () => {
      const p = await repo.ensureProject({ ownerId: null, repoFullName: `acme/${randomUUID()}`, baseBranch: "main" });
      await repo.addAssistantMessage({ projectId: p.id, role: "user", content: "hi" });
      await repo.addAssistantMessage({ projectId: p.id, role: "assistant", content: "hello" });
      await repo.addAssistantMessage({ projectId: p.id, role: "assistant", content: "from review", speaker: "reviewer" });
      const notice = await repo.addAssistantMessage({ projectId: p.id, role: "assistant", content: "T-1 is done.", kind: "notice" });
      expect(notice.kind).toBe("notice");
      expect((await repo.assistantMessage(notice.id))?.kind).toBe("notice");
      const { messages } = await repo.assistantMessages(p.id);
      expect(messages.map((m) => m.kind)).toEqual(["person", "pm", "guest", "notice"]);
    });

    it("drops only queued replies that never started", async () => {
      const p = await repo.ensureProject({ ownerId: null, repoFullName: `acme/${randomUUID()}`, baseBranch: "main" });
      const queued = await repo.addAssistantMessage({ projectId: p.id, role: "assistant", content: "", status: "pending" });
      const started = await repo.addAssistantMessage({ projectId: p.id, role: "assistant", content: "", status: "pending" });
      await repo.updateAssistantMessage(started.id, { runnerJob: "job-1" });
      const answered = await repo.addAssistantMessage({ projectId: p.id, role: "assistant", content: "hello" });
      await repo.dropQueuedReplies([queued.id, started.id, answered.id]);
      expect(await repo.assistantMessage(queued.id)).toBeNull();
      expect(await repo.assistantMessage(started.id)).not.toBeNull();
      expect(await repo.assistantMessage(answered.id)).not.toBeNull();
    });

    it("adds host usage per day and totals it from a given day on", async () => {
      // A random year far in the past, so this case meets neither a real
      // deployment's days nor an earlier run's on a database that is kept.
      const year = 1000 + Math.floor(Math.random() * 900);
      const day = (n: number) => `${year}-0${n}-01`;
      const tag = Math.floor(Math.random() * 1_000);
      await repo.addPlatformUsage(day(1), { requests: 5, busyMs: 100, cpuMs: 1 }, day(1));
      await repo.addPlatformUsage(day(2), { requests: tag, busyMs: 0, cpuMs: 0 }, day(2));
      const totals = await repo.addPlatformUsage(day(2), { requests: 3, busyMs: 50, cpuMs: 2 }, day(1));
      expect(totals.today).toMatchObject({ requests: tag + 3, busyMs: 50, cpuMs: 2 });
      expect(totals.window.requests).toBeGreaterThanOrEqual(tag + 8);
      // Days before the one given are left out.
      const later = await repo.addPlatformUsage(day(1), { requests: 0, busyMs: 0, cpuMs: 0 }, day(2));
      expect(later.today.requests).toBe(5);
      expect(later.window.requests).toBeGreaterThanOrEqual(tag + 3);
    });

    const project = () =>
      repo.ensureProject({ ownerId: null, repoFullName: `contract/${randomUUID()}`, baseBranch: "main" });

    const ticket = (epicId: string, key: string, over: Partial<CreateTicketInput> = {}): CreateTicketInput => ({
      epicId,
      key,
      title: key,
      description: key,
      acceptanceCriteria: [],
      fileScope: [`src/${key}`],
      size: "S",
      position: 1,
      dependsOnKeys: [],
      ...over,
    });

    describe("a ticket's precision changes", () => {
      const specified = async (over: Partial<CreateTicketInput> = {}) => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [t] = await repo.createTickets([
          ticket(epic.id, "T1", { storyPoints: 3, acceptanceCriteria: ["a"], ...over }),
        ]);
        if (!t) throw new Error("no ticket created");
        return t;
      };
      const kinds = async (id: string) => (await repo.ticketChanges(id)).map((c) => c.kind);

      it("records one points change when story points are raised", async () => {
        const t = await specified();
        await repo.updateTicket(t.id, { storyPoints: 5 });
        expect(await kinds(t.id)).toEqual(["points"]);
      });

      it("records one edit change when the acceptance criteria are edited", async () => {
        const t = await specified();
        await repo.updateTicket(t.id, { acceptanceCriteria: ["a", "b"] });
        expect(await kinds(t.id)).toEqual(["edit"]);
      });

      it("records one points change when the runner auto-escalates a ticket", async () => {
        const t = await specified();
        await repo.markTicketAutoEscalated(t.id);
        await repo.markTicketAutoEscalated(t.id);
        expect(await kinds(t.id)).toEqual(["points"]);
      });

      it("writes nothing when it is saved with identical values", async () => {
        const t = await specified();
        await repo.updateTicket(t.id, {
          title: "T1",
          description: "T1",
          acceptanceCriteria: ["a"],
          fileScope: ["src/T1"],
          storyPoints: 3,
        });
        expect(await kinds(t.id)).toEqual([]);
      });

      it("writes nothing for a ticket that is still a draft", async () => {
        const t = await specified();
        await repo.updateTicket(t.id, { status: "draft" });
        await repo.updateTicket(t.id, { storyPoints: 8, title: "New" });
        expect(await kinds(t.id)).toEqual([]);
      });
    });

    describe("a ticket's column history", () => {
      const move = (cardId: string, status: "ready" | "waiting" | "running" | "review") =>
        repo.move({ cardId, kind: "ticket", status, stalledIn: null, position: 1 });

      const started = async (over: Partial<CreateTicketInput> = {}) => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [t] = await repo.createTickets([ticket(epic.id, "T1", over)]);
        if (!t) throw new Error("no ticket created");
        return { p, t };
      };

      it("opens one entry for the starting column when a ticket is created", async () => {
        const { t } = await started();
        const entries = await repo.ticketColumnEntries(t.id);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({ column: "todo", exitedAt: null, synthetic: false });
        expect((await repo.cardById(t.id))?.enteredAt).toBe(entries[0]?.enteredAt);
      });

      it("closes the old entry and opens the next at the same instant when the column changes", async () => {
        const { t } = await started();
        await move(t.id, "running");
        await move(t.id, "review");
        const entries = await repo.ticketColumnEntries(t.id);
        expect(entries.map((e) => e.column)).toEqual(["todo", "in_progress", "in_review"]);
        expect(entries[0]?.exitedAt).toBe(entries[1]?.enteredAt);
        expect(entries[1]?.exitedAt).toBe(entries[2]?.enteredAt);
        expect(entries[2]?.exitedAt).toBeNull();
        expect((await repo.cardById(t.id))?.enteredAt).toBe(entries[2]?.enteredAt);
      });

      it("writes nothing when the status changes within a column", async () => {
        const { t } = await started();
        await move(t.id, "waiting");
        await move(t.id, "ready");
        expect(await repo.ticketColumnEntries(t.id)).toHaveLength(1);
      });

      it("records every column an agent takes a ticket through with updateTicket", async () => {
        const { t } = await started();
        await repo.updateTicket(t.id, { status: "running" });
        await repo.updateTicket(t.id, { status: "review" });
        await repo.updateTicket(t.id, { status: "merged" });
        const entries = await repo.ticketColumnEntries(t.id);
        expect(entries.map((e) => e.column)).toEqual(["todo", "in_progress", "in_review", "done"]);
        expect(entries[0]?.exitedAt).toBe(entries[1]?.enteredAt);
        expect(entries[1]?.exitedAt).toBe(entries[2]?.enteredAt);
        expect(entries[2]?.exitedAt).toBe(entries[3]?.enteredAt);
        expect(entries.slice(0, 3).every((e) => e.exitedAt !== null)).toBe(true);
        expect(entries[3]?.exitedAt).toBeNull();
        expect((await repo.cardById(t.id))?.enteredAt).toBe(entries[3]?.enteredAt);
      });

      it("writes nothing when updateTicket changes the status within a column", async () => {
        const { t } = await started();
        await repo.updateTicket(t.id, { status: "waiting" });
        await repo.updateTicket(t.id, { status: "ready" });
        expect(await repo.ticketColumnEntries(t.id)).toHaveLength(1);
      });

      it("records a stall that changes the column", async () => {
        const { t } = await started();
        await repo.updateTicket(t.id, { status: "blocked", stalledIn: "backlog" });
        const entries = await repo.ticketColumnEntries(t.id);
        expect(entries.map((e) => e.column)).toEqual(["todo", "backlog"]);
        expect(entries[0]?.exitedAt).toBe(entries[1]?.enteredAt);
      });

      it("closes a misplaced stay when an agent's status sends the ticket back", async () => {
        const { t } = await started();
        await repo.move({
          cardId: t.id,
          kind: "ticket",
          status: "ready",
          stalledIn: null,
          position: 1,
          misplaced: { in: "in_review", reason: "placed by hand" },
        });
        await repo.updateTicket(t.id, { status: "running" });
        const entries = await repo.ticketColumnEntries(t.id);
        expect(entries.map((e) => e.column)).toEqual(["todo", "in_review", "in_progress"]);
        expect(entries[1]?.exitedAt).toBe(entries[2]?.enteredAt);
        expect(entries[2]?.exitedAt).toBeNull();
      });
    });

    describe("an Epic's column history", () => {
      const moveEpic = (cardId: string, status: "draft" | "specified" | "ready") =>
        repo.move({ cardId, kind: "epic", status, stalledIn: null, position: 1 });

      it("records Backlog, To Do, Backlog, To Do as four stays, the last open", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        expect(await repo.epicColumnEntries(epic.id)).toHaveLength(1);
        await moveEpic(epic.id, "ready");
        await moveEpic(epic.id, "draft");
        await moveEpic(epic.id, "ready");
        const entries = await repo.epicColumnEntries(epic.id);
        expect(entries.map((e) => e.column)).toEqual(["backlog", "todo", "backlog", "todo"]);
        expect(entries[0]?.exitedAt).toBe(entries[1]?.enteredAt);
        expect(entries[2]?.exitedAt).toBe(entries[3]?.enteredAt);
        expect(entries[3]?.exitedAt).toBeNull();
        expect(entries.every((e) => !e.synthetic)).toBe(true);
      });

      it("closes Backlog and opens To Do when the PRD lands and the Epic moves", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        await repo.setEpicPrd(epic.id, {}, false);
        await moveEpic(epic.id, "ready");
        const entries = await repo.epicColumnEntries(epic.id);
        expect(entries.map((e) => e.column)).toEqual(["backlog", "todo"]);
        expect(entries[0]?.exitedAt).toBe(entries[1]?.enteredAt);
        expect(entries[1]?.exitedAt).toBeNull();
      });

      it("writes nothing when a status or stall keeps the column", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        await moveEpic(epic.id, "ready");
        await repo.stallEpic(epic.id, { status: "blocked", stalledIn: "todo", stage: 3, reason: "x" });
        await repo.setEpicShowcase(epic.id, "s");
        expect((await repo.epicColumnEntries(epic.id)).map((e) => e.column)).toEqual(["backlog", "todo"]);
      });

      it("records a stall that changes the column", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        await repo.stallEpic(epic.id, { status: "blocked", stalledIn: "todo", stage: 3, reason: "x" });
        expect((await repo.epicColumnEntries(epic.id)).map((e) => e.column)).toEqual(["backlog", "todo"]);
      });
    });

    describe("the tokens a card used in its column", () => {
      const pause = () => new Promise((r) => setTimeout(r, 15));
      const tokensOf = async (projectId: string, id: string) =>
        (await repo.boardCards(projectId)).find((c) => c.id === id)?.columnTokens;
      const run = async (ticketId: string, role: "coder" | "reviewer", tokensIn: number, tokensOut: number) => {
        const id = `run-${Math.random().toString(36).slice(2)}`;
        await repo.startRun({ id, role, epicId: null, ticketId, model: null, sandboxId: null });
        await repo.finishRun(id, { status: "succeeded", error: null, tokensIn, tokensOut, costCents: 0 });
      };

      it("counts only the open stay's runs, and a run that began before a move stays behind", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [t] = await repo.createTickets([ticket(epic.id, "T1")]);
        await repo.move({ cardId: t!.id, kind: "ticket", status: "running", stalledIn: null, position: 1 });
        await pause();
        await run(t!.id, "coder", 100000, 20000);
        expect(await tokensOf(p.id, t!.id)).toEqual({ tokensIn: 100000, tokensOut: 20000, unreported: false });
        await pause();
        await repo.move({ cardId: t!.id, kind: "ticket", status: "review", stalledIn: null, position: 1 });
        await pause();
        await run(t!.id, "reviewer", 4000, 1000);
        expect(await tokensOf(p.id, t!.id)).toEqual({ tokensIn: 4000, tokensOut: 1000, unreported: false });
        const rows = tokensByStay(await repo.ticketColumnEntries(t!.id), (await repo.cardTokenWork([{ kind: "ticket", id: t!.id }])).get(t!.id) ?? []);
        expect(rows.find((r) => r.column === "in_progress")).toMatchObject({ tokensIn: 100000, tokensOut: 20000 });
      });

      it("flags an Epic whose only chat answer reported no tokens", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        await repo.addCardChatMessage({ projectId: p.id, cardKind: "epic", cardId: epic.id, role: "assistant", content: "hi", status: "done" });
        expect(await tokensOf(p.id, epic.id)).toEqual({ tokensIn: 0, tokensOut: 0, unreported: true });
      });
    });

    describe("a person moving a ticket to Done in a plain column", () => {
      const done = (cardId: string) =>
        repo.move({ cardId, kind: "ticket", status: "merged", stalledIn: null, position: 1, plain: true });

      it("scores it like a merge, once", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [t] = await repo.createTickets([ticket(epic.id, "T1", { storyPoints: 3 })]);
        if (!t) throw new Error("no ticket created");
        expect((await repo.cardById(t.id))?.mergedAt).toBeFalsy();
        await done(t.id);
        const first = await repo.cardById(t.id);
        expect(first).toMatchObject({ mergePoints: 3, mergeMultiplier: 1 });
        expect(first?.mergedAt).toBeTruthy();
        await done(t.id);
        expect((await repo.cardById(t.id))?.mergedAt).toBe(first?.mergedAt);
      });

      it("does not score it when the column has an agent", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [t] = await repo.createTickets([ticket(epic.id, "T1", { storyPoints: 3 })]);
        if (!t) throw new Error("no ticket created");
        await repo.move({ cardId: t.id, kind: "ticket", status: "merged", stalledIn: null, position: 1 });
        expect((await repo.cardById(t.id))?.mergedAt).toBeFalsy();
      });
    });

    describe("the board's log", () => {
      it("drops the oldest frames it was told to, and keeps state changes", async () => {
        const p = await project();
        for (let i = 0; i < 5; i++) await repo.appendEvent(p.id, "run.log", { i });
        await repo.appendEvent(p.id, "card.status", { i: 5 });
        for (let i = 0; i < 3; i++) await repo.appendEvent(p.id, "run.log", { i: 6 + i });

        // Eight droppable frames, and one that is not: keeping the newest two
        // of them drops six, and never the state change.
        expect(await repo.pruneEvents(p.id, 2)).toBe(6);

        const left = await repo.eventsAfter(p.id, 0, 100);
        expect(left.filter((e) => e.type === "run.log")).toHaveLength(2);
        expect(left.filter((e) => e.type === "card.status")).toHaveLength(1);
      });

      it("has nothing to do when the board is under its bound", async () => {
        const p = await project();
        await repo.appendEvent(p.id, "run.log", {});
        expect(await repo.pruneEvents(p.id, 20_000)).toBe(0);
      });
    });

    describe("token window", () => {
      it("stores the renewal day with its timezone, and the reset time", async () => {
        const user = await repo.upsertUser({ githubId: Math.floor(Math.random() * 2 ** 31), login: `u${randomUUID()}`, name: null, avatarUrl: null });
        expect([user.tokenRenewalDay, user.tokenWindowTimezone, user.tokenResetAt]).toEqual([null, null, null]);

        const renewed = await repo.updateTokenRenewal(user.id, { tokenRenewalDay: 5, tokenWindowTimezone: "Europe/Paris" });
        expect([renewed.tokenRenewalDay, renewed.tokenWindowTimezone]).toEqual([5, "Europe/Paris"]);

        const at = new Date("2026-09-12T08:00:00Z");
        const reset = await repo.stampTokenReset(user.id, at);
        expect(reset.tokenResetAt).toEqual(at);
        expect(reset.tokenRenewalDay).toBe(5);
      });
    });

    describe("a connected gitlab.com account", () => {
      it("links one account to one person, finds them by it, and forgets it and its tokens", async () => {
        const gitlabId = Math.floor(Math.random() * 1_000_000_000);
        const ana = await repo.createEmailUser({ email: `${randomUUID()}@example.com`, login: "ana" });
        const bo = await repo.createEmailUser({ email: `${randomUUID()}@example.com`, login: "bo" });

        await repo.linkGitlab(ana.id, { gitlabId, login: "ana-gl" });
        await repo.updateUser(ana.id, { gitlabTokenCipher: "sealed", gitlabRefreshCipher: "sealed-r" });
        expect((await repo.userByGitlabId(gitlabId))?.id).toBe(ana.id);
        await expect(repo.linkGitlab(bo.id, { gitlabId, login: "ana-gl" })).rejects.toThrow();

        const after = await repo.unlinkGitlab(ana.id);
        expect(after).toMatchObject({ gitlabId: null, gitlabLogin: null, gitlabTokenCipher: null, gitlabRefreshCipher: null });
        expect(await repo.userByGitlabId(gitlabId)).toBeNull();
      });
    });

    describe("projects", () => {
      it("creates a project for a repository once, whatever the casing", async () => {
        const repoName = `Contract/${randomUUID()}`;
        const a = await repo.ensureProject({ ownerId: null, repoFullName: repoName, baseBranch: "main" });
        const b = await repo.ensureProject({ ownerId: null, repoFullName: repoName.toLowerCase(), baseBranch: "main" });
        expect(b.id).toBe(a.id);
        expect(await repo.projectById(a.id)).toEqual(a);
        expect((await repo.projectsForRepo(repoName.toUpperCase())).map((p) => p.id)).toEqual([a.id]);
      });

      it("names a GitLab board after the project, not its group", async () => {
        const path = `gitlab:acme/tools/${randomUUID()}`;
        const board = await repo.ensureProject({ ownerId: null, repoFullName: path, baseBranch: "main" });
        expect(board.name).toBe(path.split("/").at(-1));
        expect(board.repoFullName).toBe(path);
      });

      it("returns null for a project that does not exist", async () => {
        expect(await repo.projectById(randomUUID())).toBeNull();
      });
    });

    describe("epics and tickets", () => {
      it("makes at most one Epic per spike and finds it again", async () => {
        const p = await project();
        // Unique per run: the database outlives the test, and the column is unique.
        const spike = `spike-${randomUUID()}`;
        const first = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1, spikeTicketId: spike });

        expect(await repo.epicForSpike(spike)).toBe(first.id);
        expect(await repo.epicForSpike("other")).toBeNull();
        await expect(
          repo.createEpic({ projectId: p.id, title: "F", rawRequest: "F", position: 2, spikeTicketId: spike }),
        ).rejects.toThrow();
        expect(await repo.epicForSpike(spike)).toBe(first.id);
      });

      it("creates an Epic with tickets, their dependencies, and the project they belong to", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "Do E", position: 1 });
        const [a, b] = await repo.createTickets([
          ticket(epic.id, "C-1"),
          ticket(epic.id, "C-2", { position: 2, dependsOnKeys: ["C-1"], storyPoints: 3 }),
        ]);

        expect(epic).toMatchObject({ kind: "epic", title: "E", epicId: null });
        expect(a).toMatchObject({ kind: "ticket", key: "C-1", epicId: epic.id });
        expect(b!.dependsOn).toEqual([a!.id]);
        expect(b!.storyPoints).toBe(3);
        expect(await repo.projectOfCard(b!.id)).toBe(p.id);
        expect(await repo.projectOfCard(epic.id)).toBe(p.id);
        expect((await repo.boardCards(p.id)).map((c) => c.id).sort()).toEqual([epic.id, a!.id, b!.id].sort());

        const detail = await repo.ticketDetail(b!.id);
        expect(detail).toMatchObject({ epicId: epic.id, projectId: p.id, key: "C-2", fileScope: ["src/C-2"] });
        expect((await repo.ticketsForEpic(epic.id)).map((t) => t.id).sort()).toEqual([a!.id, b!.id].sort());
        expect((await repo.epicDetail(epic.id))?.rawRequest).toBe("Do E");
      });

      it("stores every dependency edge of a batch whose dependent is listed first", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "Do E", position: 1 });
        const [c, a, b] = await repo.createTickets([
          ticket(epic.id, "T-3", { position: 3, dependsOnKeys: ["T-1", "T-2"] }),
          ticket(epic.id, "T-1", { position: 1 }),
          ticket(epic.id, "T-2", { position: 2 }),
        ]);

        expect([c!.key, a!.key, b!.key]).toEqual(["T-3", "T-1", "T-2"]);
        expect([c!.status, a!.status, b!.status]).toEqual(["waiting", "ready", "ready"]);
        expect([...c!.dependsOn].sort()).toEqual([a!.id, b!.id].sort());
        const stored = (await repo.boardCards(p.id)).find((card) => card.id === c!.id);
        expect([...(stored?.dependsOn ?? [])].sort()).toEqual([a!.id, b!.id].sort());
      });

      it("updates a ticket's story points", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [t] = await repo.createTickets([ticket(epic.id, "C-1", { storyPoints: 3 })]);

        await repo.updateTicket(t!.id, { storyPoints: 5 });

        expect((await repo.ticketDetail(t!.id))!.storyPoints).toBe(5);
      });

      it("keeps the work type of an Epic and a ticket", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1, workType: "bug" });
        const plain = await repo.createEpic({ projectId: p.id, title: "P", rawRequest: "P", position: 2 });
        const [t, u] = await repo.createTickets([
          ticket(epic.id, "W-1", { workType: "spike" }),
          ticket(epic.id, "W-2", { position: 2 }),
        ]);
        expect([epic.workType, plain.workType ?? null, t!.workType, u!.workType ?? null]).toEqual(["bug", null, "spike", null]);
        const cards = await repo.boardCards(p.id);
        const typeOf = (id: string) => cards.find((c) => c.id === id)?.workType ?? null;
        expect([typeOf(epic.id), typeOf(plain.id), typeOf(t!.id), typeOf(u!.id)]).toEqual(["bug", null, "spike", null]);
      });

      it("keeps a bug's severity and clears it for any other type", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1, workType: "bug", bugSeverity: "high" });
        const [bug, feature] = await repo.createTickets([
          ticket(epic.id, "S-1", { workType: "bug", bugSeverity: "high" }),
          ticket(epic.id, "S-2", { position: 2, workType: "feature", bugSeverity: "low" }),
        ]);
        expect([epic.bugSeverity, bug!.bugSeverity, feature!.bugSeverity ?? null]).toEqual(["high", "high", null]);
        const cards = await repo.boardCards(p.id);
        const sev = (id: string) => cards.find((c) => c.id === id)?.bugSeverity ?? null;
        expect([sev(epic.id), sev(bug!.id), sev(feature!.id)]).toEqual(["high", "high", null]);

        await repo.updateTicket(bug!.id, { bugSeverity: "critical" });
        await repo.updateTicket(feature!.id, { bugSeverity: "low" });
        let after = await repo.boardCards(p.id);
        expect([bug!.id, feature!.id].map((id) => after.find((c) => c.id === id)?.bugSeverity ?? null)).toEqual(["critical", null]);

        await repo.updateTicket(bug!.id, { workType: "task" });
        after = await repo.boardCards(p.id);
        expect(after.find((c) => c.id === bug!.id)?.bugSeverity ?? null).toBeNull();
      });

      it("sets and clears a ticket's work type", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [t] = await repo.createTickets([ticket(epic.id, "C-1")]);
        const typeOf = async () => (await repo.boardCards(p.id)).find((c) => c.id === t!.id)?.workType ?? null;

        await repo.updateTicket(t!.id, { workType: "spike" });
        expect(await typeOf()).toBe("spike");

        await repo.updateTicket(t!.id, { workType: null });
        expect(await typeOf()).toBeNull();
      });

      it("updates a ticket and finds it by its pull request", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [t] = await repo.createTickets([ticket(epic.id, "C-1")]);

        await repo.updateTicket(t!.id, {
          status: "review",
          prNumber: 42,
          prUrl: "https://example.test/pr/42",
          plan: [{ step: "write it", status: "done" }],
          handoff: ["rotate the key"],
          attempts: 2,
          reviewedHead: "head-1",
          sourceIssueNumber: 77,
        });

        const byPr = await repo.ticketByPrNumber(p.id, 42);
        expect(byPr).toMatchObject({
          id: t!.id,
          status: "review",
          prUrl: "https://example.test/pr/42",
          attempts: 2,
          handoff: ["rotate the key"],
          reviewedHead: "head-1",
          sourceIssueNumber: 77,
        });
        expect(byPr!.plan).toEqual([{ step: "write it", status: "done" }]);
        expect(await repo.ticketByPrNumber(p.id, 43)).toBeNull();
      });

      it("lists every issue the mirror owns, for the intake to skip", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [own, imported] = await repo.createTickets([
          ticket(epic.id, "C-1"),
          ticket(epic.id, "C-2"),
        ]);

        expect(await repo.mirroredIssueNumbers(p.id)).toEqual([]);

        await repo.setEpicIssue(epic.id, 11);
        await repo.updateTicket(own!.id, { issueNumber: 22 });
        await repo.updateTicket(imported!.id, { sourceIssueNumber: 33 });

        expect((await repo.mirroredIssueNumbers(p.id)).sort((a, b) => a - b)).toEqual([11, 22, 33]);
        // Another board's mirror is not this one's: its issues are its own.
        const other = await repo.ensureProject({ ownerId: null, repoFullName: `contract/${randomUUID()}`, baseBranch: "main" });
        expect(await repo.mirroredIssueNumbers(other.id)).toEqual([]);
      });

      it("stores an Epic's PRD, issue, runner job and showcase", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });

        await repo.setEpicPrd(epic.id, { goals: ["ship"] }, true);
        await repo.setEpicIssue(epic.id, 7);
        await repo.setEpicRunnerJob(epic.id, "job-1", null);
        await repo.setEpicShowcase(epic.id, "# Done");

        const detail = await repo.epicDetail(epic.id);
        expect(detail).toMatchObject({
          prd: { goals: ["ship"] },
          issueNumber: 7,
          runnerJob: "job-1",
          showcase: "# Done",
        });
        expect(detail!.prdUpdatedAt).toBeInstanceOf(Date);
      });

      it("renames an Epic with its PRD only when given a title", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "raw", rawRequest: "raw", position: 1 });

        await repo.setEpicPrd(epic.id, { goals: [] }, false);
        expect((await repo.cardById(epic.id))!.title).toBe("raw");
        await repo.setEpicPrd(epic.id, { goals: [] }, false, " Proper title ");
        expect((await repo.cardById(epic.id))!.title).toBe("Proper title");
        await repo.setEpicPrd(epic.id, { goals: [] }, false, "  ");
        expect((await repo.cardById(epic.id))!.title).toBe("Proper title");
      });

      it("deletes tickets, and an Epic with everything under it", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [a, b] = await repo.createTickets([
          ticket(epic.id, "C-1"),
          ticket(epic.id, "C-2", { dependsOnKeys: ["C-1"] }),
        ]);

        await repo.deleteTickets([a!.id]);
        expect(await repo.cardById(a!.id)).toBeNull();
        expect((await repo.cardById(b!.id))!.dependsOn).toEqual([]);

        await repo.deleteEpic(epic.id);
        expect(await repo.cardById(epic.id)).toBeNull();
        expect(await repo.cardById(b!.id)).toBeNull();
        expect(await repo.boardCards(p.id)).toEqual([]);
      });

      it("stalls an Epic in its column with the reason", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });

        await repo.stallEpic(epic.id, { status: "blocked", stalledIn: "backlog", stage: 2, reason: "no PRD" });

        expect(await repo.cardById(epic.id)).toMatchObject({
          status: "blocked",
          stalledIn: "backlog",
          stage: 2,
          blockedReason: "no PRD",
        });
      });
    });

    describe("board ordering and moves", () => {
      it("moves a card, and reports column positions in ascending order", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [a, b] = await repo.createTickets([
          ticket(epic.id, "C-1", { position: 30 }),
          ticket(epic.id, "C-2", { position: 10 }),
        ]);

        for (const t of [a!, b!]) {
          await repo.move({ cardId: t.id, kind: "ticket", status: "ready", stalledIn: null, position: t.position });
        }
        expect(await repo.columnPositions(p.id, "todo")).toEqual([10, 30]);

        await repo.move({ cardId: a!.id, kind: "ticket", status: "ready", stalledIn: null, position: 5, detached: true });
        expect(await repo.cardById(a!.id)).toMatchObject({ status: "ready", position: 5, detached: true });
        expect(await repo.columnPositions(p.id, "todo")).toEqual([5, 10]);
      });

      it("records and clears where a card was misplaced", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });

        await repo.move({
          cardId: epic.id,
          kind: "epic",
          status: "draft",
          stalledIn: null,
          position: 1,
          misplaced: { in: "in_review", reason: "no PR" },
        });
        expect(await repo.cardById(epic.id)).toMatchObject({ misplacedIn: "in_review", misplacedReason: "no PR" });

        await repo.move({ cardId: epic.id, kind: "epic", status: "draft", stalledIn: null, position: 1 });
        expect(await repo.cardById(epic.id)).toMatchObject({ misplacedIn: null, misplacedReason: null });
      });

      it("rebalances a column without changing its order", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const tickets = await repo.createTickets(
          [1, 1.0000001, 1.0000002].map((position, i) => ticket(epic.id, `C-${i}`, { position })),
        );
        for (const t of tickets) {
          await repo.move({ cardId: t.id, kind: "ticket", status: "ready", stalledIn: null, position: t.position });
        }

        await repo.rebalanceColumn(p.id, "todo");

        const after = await Promise.all(tickets.map((t) => repo.cardById(t.id)));
        const positions = after.map((c) => c!.position);
        expect([...positions].sort((x, y) => x - y)).toEqual(positions);
        expect(new Set(positions).size).toBe(3);
      });
    });

    describe("attachments", () => {
      it("round-trips bytes and moves a request's attachments to its card", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const requestId = randomUUID();
        const bytes = new Uint8Array([1, 2, 3, 4]);
        const a = await repo.createAttachment({
          projectId: p.id,
          requestId,
          filename: "a.bin",
          mimeType: "application/octet-stream",
          kind: "file",
          size: bytes.length,
          bytes,
        });

        const content = await repo.attachmentContent(a.id);
        expect(content?.mimeType).toBe("application/octet-stream");
        expect(Array.from(content!.bytes)).toEqual([1, 2, 3, 4]);

        await repo.claimAttachments(requestId, { epicId: epic.id });
        expect(await repo.attachmentsFor({ requestId })).toEqual([]);
        expect((await repo.attachmentsFor({ epicId: epic.id })).map((x) => x.id)).toEqual([a.id]);

        await repo.deleteAttachments([a.id]);
        expect(await repo.attachmentContent(a.id)).toBeNull();
      });

      it("moves a ticket's attachments to another ticket", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [from, to] = await repo.createTickets([ticket(epic.id, "M-1"), ticket(epic.id, "M-2")]);
        const requestId = randomUUID();
        const a = await repo.createAttachment({
          projectId: p.id,
          requestId,
          filename: "a.md",
          mimeType: "text/markdown",
          kind: "file",
          size: 1,
          bytes: new Uint8Array([1]),
        });
        await repo.claimAttachments(requestId, { ticketId: from!.id });

        await repo.moveTicketAttachments(from!.id, to!.id);
        expect(await repo.attachmentsFor({ ticketId: from!.id })).toEqual([]);
        expect((await repo.attachmentsFor({ ticketId: to!.id })).map((x) => x.id)).toEqual([a.id]);
      });
    });

    describe("events", () => {
      it("sequences a project's events and filters them by card", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [t] = await repo.createTickets([ticket(epic.id, "C-1")]);

        const first = await repo.appendEvent(p.id, "agent.said", { ticketId: t!.id, text: "hi" });
        const second = await repo.appendEvent(p.id, "agent.said", { epicId: epic.id, text: "plan" });
        await repo.appendEvent(p.id, "card.moved", { ticketId: t!.id });

        expect(second).toBeGreaterThan(first);
        expect(await repo.latestEventSeq(p.id)).toBeGreaterThan(second);
        expect((await repo.eventsAfter(p.id, first)).map((e) => e.type)).toEqual(["agent.said", "card.moved"]);
        expect((await repo.ticketEvents(p.id, t!.id, ["agent.said"])).map((e) => e.payload)).toEqual([
          { ticketId: t!.id, text: "hi" },
        ]);
        expect((await repo.epicEvents(p.id, epic.id, ["agent.said"])).map((e) => e.seq)).toEqual([second]);
      });

      it("finds a card's status before a given event", async () => {
        const p = await project();
        const status = (cardId: string, s: string) => ({ type: "card.status", cardId, kind: "ticket", status: s });
        await repo.appendEvent(p.id, "card.status", status("a", "queued"));
        await repo.appendEvent(p.id, "card.status", status("b", "review"));
        const running = await repo.appendEvent(p.id, "card.status", status("a", "running"));

        expect(await repo.cardStatusBefore(p.id, "a", running)).toEqual(status("a", "queued"));
        expect(await repo.cardStatusBefore(p.id, "a", running + 1)).toEqual(status("a", "running"));
        expect(await repo.cardStatusBefore(p.id, "c", running)).toBeNull();
      });
    });

    describe("runs", () => {
      it("sums spend across live and finished runs, and cancels only live ones", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [done, live] = [randomUUID(), randomUUID()];
        const run = (id: string) => ({ id, role: "coder" as const, epicId: epic.id, ticketId: null, model: null, sandboxId: `sbx-${id}` });

        await repo.startRun(run(done));
        await repo.recordRunSpend(done, 400);
        await repo.finishRun(done, { status: "succeeded", error: null, tokensIn: 1, tokensOut: 2, costCents: 400 });
        await repo.startRun(run(live));
        await repo.recordRunSpend(live, 250);

        expect(await repo.epicSpentCents(epic.id)).toBe(650);
        expect(await repo.cancelRuns({ epicId: epic.id }, "stop")).toEqual([{ id: live, sandboxId: `sbx-${live}` }]);
        expect(await repo.runCancelReason(live)).toBe("stop");
        expect(await repo.runCancelReason(done)).toBeNull();
      });

      it("sums an agent's tokens from its runs and its chat answers, and only its own", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const mine = `preset-${randomUUID()}`;
        const theirs = `preset-${randomUUID()}`;
        const run = (id: string, presetId: string) => ({
          id,
          role: "product" as const,
          epicId: epic.id,
          ticketId: null,
          model: null,
          presetId,
          sandboxId: null,
        });

        const [one, two, other] = [randomUUID(), randomUUID(), randomUUID()];
        await repo.startRun(run(one, mine));
        await repo.finishRun(one, { status: "succeeded", error: null, tokensIn: 1_200, tokensOut: 300, costCents: 0 });
        await repo.startRun(run(two, mine));
        await repo.finishRun(two, { status: "succeeded", error: null, tokensIn: 800, tokensOut: 200, costCents: 0 });
        // Another agent's run, which is counted to that agent and not to this one.
        await repo.startRun(run(other, theirs));
        await repo.finishRun(other, { status: "succeeded", error: null, tokensIn: 5_000, tokensOut: 5_000, costCents: 0 });

        // An answer is not a run, so its tokens are on the message instead.
        const answer = await repo.addCardChatMessage({
          projectId: p.id,
          cardKind: "epic",
          cardId: epic.id,
          role: "assistant",
          content: "because",
        });
        await repo.updateCardChatMessage(answer.id, {
          tokensIn: 400,
          tokensOut: 100,
          agentPresetId: mine,
        });

        // The totals are global across the shared database, so look only at
        // these two presets.
        const totals = await repo.agentTokensByPreset();
        expect(totals[mine]).toEqual({ tokensIn: 2_400, tokensOut: 600 });
        expect(totals[theirs]).toEqual({ tokensIn: 5_000, tokensOut: 5_000 });
        // A cutoff after the work leaves nothing in the window: what a plan
        // that resets monthly would count itself from.
        const cutoff = new Date(Date.now() + 60_000);
        const windowed = await repo.agentTokensByPreset(cutoff);
        expect(windowed).not.toHaveProperty(mine);
        expect(windowed).not.toHaveProperty(theirs);
      });
    });

    describe("presets and column agents", () => {
      it("saves a preset, assigns it to a column, and unassigns it on delete", async () => {
        const p = await project();
        const preset = await repo.savePreset({
          ownerId: null,
          provider: "anthropic",
          name: `contract-${randomUUID()}`,
          model: "claude-opus-5",
          prompt: "p",
          apiKeyCipher: "sealed",
          apiKeyHint: "…1234",
        });
        expect(preset).toMatchObject({ hasKey: true, keyHint: "…1234" });
        expect((await repo.presetForRun(preset.id))?.apiKeyCipher).toBe("sealed");

        await repo.setColumnAgent(p.id, "in_progress", preset.id);
        await repo.setAssistantAgent(p.id, preset.id);
        expect(await repo.columnAgents(p.id)).toEqual({ in_progress: preset.id });
        expect(await repo.assistantAgent(p.id)).toBe(preset.id);

        await repo.deletePreset(preset.id);
        expect(await repo.presetForRun(preset.id)).toBeNull();
        expect(await repo.columnAgents(p.id)).toEqual({});
      });

      it("keeps no credential for a CLI agent but Claude Code's PM token, and drops a key on a provider change", async () => {
        const base = { ownerId: null, model: "", prompt: "p", apiKeyCipher: "sealed", apiKeyHint: "…1234" };
        const cli = await repo.savePreset({ ...base, provider: "codex", name: `contract-${randomUUID()}` });
        expect(cli).toMatchObject({ hasKey: false, keyHint: null });
        expect((await repo.presetForRun(cli.id))?.apiKeyCipher).toBeNull();

        // Claude Code keeps its token (for the board's PM sandbox), and keeps it on an edit that leaves it alone.
        const claude = await repo.savePreset({ ...base, provider: "claude-code", name: `contract-${randomUUID()}` });
        expect(claude).toMatchObject({ hasKey: true, keyHint: "…1234" });
        const edited = await repo.savePreset({ ownerId: null, model: "", prompt: "q", id: claude.id, provider: "claude-code", name: claude.name });
        expect(edited.hasKey).toBe(true);
        expect((await repo.presetForRun(claude.id))?.apiKeyCipher).toBe("sealed");

        // Switching provider drops the key it held: an API key is never taken for a Claude Code token.
        const api = await repo.savePreset({ ...base, provider: "anthropic", model: "m", name: `contract-${randomUUID()}` });
        expect(api.hasKey).toBe(true);
        const switched = await repo.savePreset({ ownerId: null, model: "", prompt: "p", id: api.id, provider: "claude-code", name: api.name });
        expect(switched.hasKey).toBe(false);
        expect((await repo.presetForRun(api.id))?.apiKeyCipher).toBeNull();
        const toCodex = await repo.savePreset({ ...base, id: claude.id, provider: "codex", name: claude.name });
        expect(toCodex.hasKey).toBe(false);
      });

      it("keeps auto-escalation off until switched on, per project", async () => {
        const p = await project();
        expect((await repo.projectById(p.id))?.autoEscalate).toBe(false);
        await repo.setAutoEscalate(p.id, true);
        expect((await repo.projectById(p.id))?.autoEscalate).toBe(true);
        await repo.setAutoEscalate(p.id, false);
        expect((await repo.projectById(p.id))?.autoEscalate).toBe(false);
      });

      it("keeps every Sentinel locked to colony level until unlocked, per project", async () => {
        const p = await project();
        expect((await repo.projectById(p.id))?.unlockAllSentinels).toBe(false);
        await repo.setUnlockAllSentinels(p.id, true);
        expect((await repo.projectById(p.id))?.unlockAllSentinels).toBe(true);
        await repo.setUnlockAllSentinels(p.id, false);
        expect((await repo.projectById(p.id))?.unlockAllSentinels).toBe(false);
      });

      it("remembers that the unlock-all offer was dismissed, keeping the first time", async () => {
        const p = await project();
        expect((await repo.projectById(p.id))?.unlockAllOfferDismissedAt).toBeNull();
        await repo.setUnlockAllOfferDismissed(p.id);
        const first = (await repo.projectById(p.id))?.unlockAllOfferDismissedAt;
        expect(first).toBeInstanceOf(Date);
        await repo.setUnlockAllOfferDismissed(p.id);
        expect((await repo.projectById(p.id))?.unlockAllOfferDismissedAt?.getTime()).toBe(first!.getTime());
      });

      it("keeps a scout agent per column, the PM chat's included", async () => {
        const p = await project();
        const preset = await repo.savePreset({
          ownerId: null,
          provider: "anthropic",
          name: `scout-${randomUUID()}`,
          model: "claude-opus-5",
          prompt: "p",
          apiKeyCipher: null,
          apiKeyHint: null,
        });
        expect(await repo.scoutAgents(p.id)).toEqual({});
        await repo.setScoutAgent(p.id, "in_review", preset.id);
        await repo.setScoutAgent(p.id, "assistant", preset.id);
        expect(await repo.scoutAgents(p.id)).toEqual({ in_review: preset.id, assistant: preset.id });
        await repo.setScoutAgent(p.id, "in_review", null);
        expect(await repo.scoutAgents(p.id)).toEqual({ assistant: preset.id });
        await repo.deletePreset(preset.id);
      });

      it("records that a ticket was auto-escalated, once", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [t] = await repo.createTickets([ticket(epic.id, "C-1")]);
        expect((await repo.ticketDetail(t!.id))?.autoEscalatedAt).toBeNull();

        await repo.markTicketAutoEscalated(t!.id);
        const first = (await repo.ticketDetail(t!.id))?.autoEscalatedAt;
        expect(first).toEqual(expect.any(String));

        await repo.markTicketAutoEscalated(t!.id);
        expect((await repo.ticketDetail(t!.id))?.autoEscalatedAt).toBe(first);
      });

      it("keeps the colony Automatic until set, per project", async () => {
        const p = await project();
        expect(await repo.projectById(p.id)).toMatchObject({ colonyMode: "auto", colonySize: null, colonyReserve: 0, autoScout: false });
        await repo.setColony(p.id, { colonyMode: "manual", colonySize: 4, colonyReserve: 1, autoScout: true });
        expect(await repo.projectById(p.id)).toMatchObject({ colonyMode: "manual", colonySize: 4, colonyReserve: 1, autoScout: true });
        await repo.setColony(p.id, { colonyMode: "off", colonySize: null, colonyReserve: 0, autoScout: false });
        expect((await repo.projectById(p.id))?.colonySize).toBeNull();
      });

      it("makes scouts of a ticket, off the board and out of its Epic's tickets", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [t] = await repo.createTickets([ticket(epic.id, "S-1")]);
        const made = await repo.createScouts(t!.id, [
          { brief: "small", presetId: null },
          { brief: "robust", presetId: null },
        ]);
        expect(made.map((s) => [s.key, s.status, s.scoutOf, s.scoutBrief])).toEqual([
          ["S-1-s1", "ready", t!.id, "small"],
          ["S-1-s2", "ready", t!.id, "robust"],
        ]);
        expect((await repo.scoutsOf(t!.id)).map((s) => s.key)).toEqual(["S-1-s1", "S-1-s2"]);

        const cards = await repo.boardCards(p.id);
        expect(cards.filter((c) => c.kind === "ticket").map((c) => c.key)).toEqual(["S-1"]);
        expect(cards.find((c) => c.id === epic.id)?.childCount).toBe(1);
        expect((await repo.ticketsForEpic(epic.id)).map((x) => x.key)).toEqual(["S-1"]);

        await repo.updateTicket(t!.id, { scouts: 2, scoutPick: made[1]!.id, scoutWhy: "tests" });
        expect(await repo.ticketDetail(t!.id)).toMatchObject({ scouts: 2, scoutPick: made[1]!.id, scoutWhy: "tests" });
        expect(cards.length).toBeGreaterThan(0);
        expect((await repo.boardCards(p.id)).find((c) => c.id === t!.id)).toMatchObject({ scouts: 2, scoutPick: made[1]!.id });
      });

      it("keeps auto-merge off until switched on, per project", async () => {
        const p = await project();
        expect((await repo.projectById(p.id))?.autoMerge).toBe(false);
        await repo.setAutoMerge(p.id, true);
        expect((await repo.projectById(p.id))?.autoMerge).toBe(true);
        await repo.setAutoMerge(p.id, false);
        expect((await repo.projectById(p.id))?.autoMerge).toBe(false);
      });

      it("scopes a preset to the column it was made for, and keeps that column on update", async () => {
        const preset = await repo.savePreset({
          ownerId: null,
          column: "in_review",
          provider: "anthropic",
          name: `contract-${randomUUID()}`,
          model: "claude-opus-5",
          prompt: "p",
        });
        expect(preset.column).toBe("in_review");

        const updated = await repo.savePreset({
          id: preset.id,
          column: "in_progress",
          provider: "anthropic",
          name: preset.name,
          model: preset.model,
          prompt: "changed",
        });
        expect(updated.column).toBe("in_review");
      });

      it("returns a column agent's override with the board's, and drops it with the agent", async () => {
        const p = await project();
        const preset = await repo.savePreset({
          ownerId: null,
          provider: "anthropic",
          name: `contract-${randomUUID()}`,
          model: "claude-opus-5",
          prompt: "p",
        });
        expect(await repo.setColumnOverride(p.id, "in_progress", { minutes: 5, tokens: null, attempts: null })).toBe(false);

        await repo.setColumnAgent(p.id, "in_progress", preset.id);
        await repo.setColumnAgent(p.id, "in_review", preset.id);
        expect(await repo.columnOverrides(p.id)).toEqual({});
        expect(await repo.setColumnOverride(p.id, "in_progress", { minutes: 20, tokens: 90000, attempts: null })).toBe(true);
        expect(await repo.columnOverrides(p.id)).toEqual({
          in_progress: { minutes: 20, tokens: 90000, attempts: null },
        });

        await repo.setColumnAgent(p.id, "in_progress", null);
        expect(await repo.columnOverrides(p.id)).toEqual({});
      });

      it("stores a token allowance with a rolling 30 day window by default", async () => {
        const preset = await repo.savePreset({
          ownerId: null,
          provider: "anthropic",
          name: `contract-${randomUUID()}`,
          model: "claude-opus-5",
          prompt: "p",
        });
        expect(preset).toMatchObject({ tokenAllowance: null, tokenAllowanceWindowDays: 30 });
        await repo.setPresetAllowance(preset.id, { tokens: 1_000_000, windowDays: null });
        expect((await repo.presetForRun(preset.id))?.preset).toMatchObject({
          tokenAllowance: 1_000_000,
          tokenAllowanceWindowDays: 30,
        });
        await repo.setPresetAllowance(preset.id, { tokens: 500, windowDays: 7 });
        expect((await repo.presetForRun(preset.id))?.preset).toMatchObject({ tokenAllowance: 500, tokenAllowanceWindowDays: 7 });
      });

      it("leaves a preset unscoped when no column is given, so it shows in every column", async () => {
        const preset = await repo.savePreset({
          ownerId: null,
          provider: "anthropic",
          name: `contract-${randomUUID()}`,
          model: "claude-opus-5",
          prompt: "p",
        });
        expect(preset.column).toBeNull();
      });
    });

    describe("limit settings", () => {
      it("stores Off explicitly, leaves an unset axis null, and returns a stored one", async () => {
        const user = await repo.upsertUser({ githubId: Math.floor(Math.random() * 2e9), login: "c", name: null, avatarUrl: null });
        expect(user.tokenLimit ?? null).toBeNull();
        expect(user.attemptLimit ?? null).toBeNull();

        const off = await repo.updateLimits(user.id, { tokenLimit: { mode: "OFF" } });
        expect(off.tokenLimit).toEqual({ mode: "OFF" });
        expect(off.attemptLimit ?? null).toBeNull();

        const both = await repo.updateLimits(user.id, { attemptLimit: { mode: "FLAT", flat: 3 } });
        expect(both.tokenLimit).toEqual({ mode: "OFF" });
        expect((await repo.userById(user.id))?.attemptLimit).toEqual({ mode: "FLAT", flat: 3 });

        expect((await repo.updateLimits(user.id, { tokenLimit: null })).tokenLimit ?? null).toBeNull();
      });
    });

    describe("card chat", () => {
      it("keeps a card's chat in order, and lists the answers still pending", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const base = { projectId: p.id, cardKind: "epic" as const, cardId: epic.id };

        await repo.addCardChatMessage({ ...base, role: "user", content: "why?" });
        const answer = await repo.addCardChatMessage({ ...base, role: "assistant", content: "", status: "pending" });
        await repo.updateCardChatMessage(answer.id, { runnerJob: "job-9" });

        expect(((await repo.cardChatMessages(epic.id)).messages).map((m) => m.role)).toEqual(["user", "assistant"]);
        expect((await repo.pendingCardChatJobs(p.id)).map((m) => m.id)).toEqual([answer.id]);

        await repo.updateCardChatMessage(answer.id, { content: "because", status: "done" });
        expect(await repo.cardChatMessage(answer.id)).toMatchObject({ content: "because", status: "done" });
        expect(await repo.pendingCardChatJobs(p.id)).toEqual([]);

        await repo.clearCardChat(epic.id);
        expect((await repo.cardChatMessages(epic.id)).messages).toEqual([]);
      });

      it("finds the one pending card chat message and the one pending assistant message", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const chat = { projectId: p.id, cardKind: "epic" as const, cardId: epic.id };
        expect(await repo.pendingCardChatMessage(epic.id)).toBeNull();
        await repo.addCardChatMessage({ ...chat, role: "user", content: "why?" });
        const pending = await repo.addCardChatMessage({ ...chat, role: "assistant", content: "", status: "pending" });
        expect((await repo.pendingCardChatMessage(epic.id))?.id).toBe(pending.id);

        const ask = { projectId: p.id, role: "assistant" as const, content: "", status: "pending" as const };
        expect(await repo.pendingAssistantMessage(p.id)).toBeNull();
        const first = await repo.addAssistantMessage(ask);
        await repo.addAssistantMessage(ask);
        expect((await repo.pendingAssistantMessage(p.id))?.id).toBe(first.id);
        expect((await repo.pendingAssistantMessage(p.id, "assistant"))?.id).toBe(first.id);
        expect(await repo.pendingAssistantMessage(p.id, "user")).toBeNull();
      });

      it("finds the newest assistant answer that is not pending", async () => {
        const p = await project();
        expect(await repo.lastAssistantAnswer(p.id)).toBeNull();
        await repo.addAssistantMessage({ projectId: p.id, role: "assistant", content: "one" });
        const two = await repo.addAssistantMessage({ projectId: p.id, role: "assistant", content: "two" });
        await repo.addAssistantMessage({ projectId: p.id, role: "user", content: "q" });
        await repo.addAssistantMessage({ projectId: p.id, role: "assistant", content: "", status: "pending" });
        expect((await repo.lastAssistantAnswer(p.id))?.id).toBe(two.id);
      });

      it("keeps what an answer spent on the message it landed on", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const base = { projectId: p.id, cardKind: "epic" as const, cardId: epic.id };

        const answer = await repo.addCardChatMessage({ ...base, role: "assistant", content: "because" });
        // A new message has spent nothing yet: the answer writes that in when it lands.
        expect(answer).toMatchObject({ tokensIn: 0, tokensOut: 0, costCents: 0 });

        await repo.updateCardChatMessage(answer.id, { tokensIn: 1_200, tokensOut: 340, costCents: 7 });
        expect(await repo.cardChatMessage(answer.id)).toMatchObject({
          tokensIn: 1_200,
          tokensOut: 340,
          costCents: 7,
        });
      });

      it("lists an answer nothing is behind, once it is older than any function could write it", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const base = { projectId: p.id, cardKind: "epic" as const, cardId: epic.id };

        const orphan = await repo.addCardChatMessage({ ...base, role: "assistant", content: "", status: "pending" });
        const inActions = await repo.addCardChatMessage({ ...base, role: "assistant", content: "", status: "pending" });
        await repo.updateCardChatMessage(inActions.id, { runnerJob: "job-9" });

        // Past any function's lifetime: the one with no job is what is left of
        // an answer whose worker died. A CLI agent's has a job behind it.
        expect((await repo.orphanedCardChats(p.id, new Date(Date.now() + 60_000))).map((m) => m.id)).toEqual([
          orphan.id,
        ]);
        // A cutoff before it was written: it may be being written right now.
        expect(await repo.orphanedCardChats(p.id, new Date(Date.now() - 60_000))).toEqual([]);
      });

      it("lists a pending assistant answer with no job, once older than the cut-off", async () => {
        const p = await project();
        const base = { projectId: p.id, role: "assistant" as const, content: "", status: "pending" as const };
        const orphan = await repo.addAssistantMessage(base);
        const inActions = await repo.addAssistantMessage(base);
        await repo.updateAssistantMessage(inActions.id, { runnerJob: "job-9" });

        expect((await repo.orphanedAssistantAnswers(p.id, new Date(Date.now() + 60_000))).map((m) => m.id)).toEqual([
          orphan.id,
        ]);
        expect(await repo.orphanedAssistantAnswers(p.id, new Date(Date.now() - 60_000))).toEqual([]);
      });
    });

    describe("audits", () => {
      const report = { likes: [{ text: "Good", ref: "a.ts" }], dislikes: [], wrong: [], missing: [] };

      it("lists only the running audits that wait on a job", async () => {
        const p = await project();
        const withJob = await repo.startAudit(p.id, "secops");
        await repo.setAuditJob(withJob.id, "job-1", "claude");
        await repo.startAudit(p.id, "qa");
        const finished = await repo.startAudit(p.id, "perf");
        await repo.setAuditJob(finished.id, "job-2", "claude");
        await repo.finishAudit(finished.id, { status: "failed", error: "x" });
        expect((await repo.runningAuditJobs(p.id)).map((a) => a.id)).toEqual([withJob.id]);
      });

      describe("rubric fixes", () => {
        const rubricOf = (text: string): Rubric => ({
          context: "A rubric for the contract test",
          rungs: [{ stars: 5, checks: [{ id: "5b", text, how: "read it" }] }],
        });

        it("revises a calibration's rubric and leaves an audit's alone", async () => {
          const p = await project();
          const cal = await repo.startAudit(p.id, "architecture", "calibrate");
          await repo.finishAudit(cal.id, { status: "done", rubric: rubricOf("old") });
          const audit = await repo.startAudit(p.id, "architecture", "audit", rubricOf("old"));
          await repo.finishAudit(audit.id, { status: "done", stars: 3 });

          await repo.reviseCalibration(cal.id, rubricOf("new"));

          expect((await repo.auditDetail(cal.id))?.rubric).toEqual(rubricOf("new"));
          expect((await repo.auditDetail(audit.id))?.rubric).toEqual(rubricOf("old"));
        });

        it("refuses an audit record and saves nothing", async () => {
          const p = await project();
          const audit = await repo.startAudit(p.id, "architecture", "audit", rubricOf("old"));
          await repo.finishAudit(audit.id, { status: "done", stars: 3 });
          await expect(repo.reviseCalibration(audit.id, rubricOf("new"))).rejects.toThrow();
          expect((await repo.auditDetail(audit.id))?.rubric).toEqual(rubricOf("old"));
        });

        it("keeps an applied fix, newest first, through later calibrations", async () => {
          const p = await project();
          const first = await repo.addRubricFix({
            projectId: p.id,
            sentinel: "architecture",
            checkId: "5b",
            problem: "Names the wrong file",
            suggestion: "Use app/src/main/java/com/juice/overlay/OverlayService.kt",
            flaggedBy: "Claude",
          });
          expect(first.status).toBe("flagged");
          const before = { id: "5b", text: "old", how: "x" };
          const after = { id: "5b", text: "new", how: "x" };
          const approvedAt = new Date("2026-11-18T10:00:00Z");
          const appliedAt = new Date("2026-11-18T10:01:00Z");
          await repo.updateRubricFix(first.id, { status: "applied", before, after, approvedBy: "user_1", approvedAt, appliedAt });
          const second = await repo.addRubricFix({ projectId: p.id, sentinel: "secops", checkId: "1a", problem: "p", suggestion: "s" });

          for (let i = 0; i < 3; i++) {
            const c = await repo.startAudit(p.id, "architecture", "calibrate");
            await repo.finishAudit(c.id, { status: "done", rubric: rubricOf(`r${i}`) });
          }

          const all = await repo.rubricFixesFor(p.id);
          expect(all.map((f) => f.id)).toEqual([second.id, first.id]);
          expect((await repo.rubricFixesFor(p.id, "architecture")).map((f) => f.id)).toEqual([first.id]);
          expect(await repo.rubricFix(first.id)).toMatchObject({
            status: "applied",
            before,
            after,
            approvedBy: "user_1",
            approvedAt,
            appliedAt,
            flaggedBy: "Claude",
            checkId: "5b",
          });
        });
      });

      it("reads the audits the sentinels need: newest, newest done, newest calibration, Epic reports", async () => {
        const p = await project();
        const rubric = { checks: [] } as never;
        const done = await repo.startAudit(p.id, "secops");
        await repo.finishAudit(done.id, { status: "done", stars: 4, quote: "q", summary: "s", report, files: [] });
        await repo.markAuditEpic(done.id, "epic-1");
        const cal = await repo.startAudit(p.id, "secops", "calibrate", rubric);
        await repo.finishAudit(cal.id, { status: "done", quote: "q", summary: "s", files: [] });
        const failed = await repo.startAudit(p.id, "secops");
        await repo.finishAudit(failed.id, { status: "failed", error: "boom" });
        const other = await repo.startAudit(p.id, "qa");
        const ids = (await repo.latestAudits(p.id)).map((a) => a.id);
        expect(ids).toEqual(expect.arrayContaining([done.id, failed.id, other.id]));
        expect(ids.filter((id) => id === failed.id)).toHaveLength(1);
        expect((await repo.latestAudits(p.id))[0]!.startedAt.getTime()).toBeLessThanOrEqual(
          (await repo.latestAudits(p.id)).at(-1)!.startedAt.getTime(),
        );
      });

      it("journals a run, then keeps only the newest report per sentinel", async () => {
        const p = await project();
        const first = await repo.startAudit(p.id, "secops");
        await repo.logAudit(first.id, "Listing files");
        await repo.logAudit(first.id, "Reading 3 files");
        expect((await repo.auditsFor(p.id))[0]).toMatchObject({ status: "running", log: ["Listing files", "Reading 3 files"] });
        await repo.finishAudit(first.id, { status: "done", stars: 3, quote: "q", summary: "s", report, files: ["a.ts"], model: "m" });

        const second = await repo.startAudit(p.id, "secops");
        await repo.finishAudit(second.id, { status: "done", stars: 5, quote: "q2", summary: "s2", report, files: [], model: "m" });
        const audits = await repo.auditsFor(p.id);
        expect(audits.map((a) => [a.status, a.stars])).toEqual([["done", 5]]);
        expect(audits[0]!.report).toEqual(report);
      });

      it("stamps an audit with the commit it read, null when unresolved", async () => {
        const p = await project();
        const a = await repo.startAudit(p.id, "qa", "audit", null, "abc1234");
        await repo.finishAudit(a.id, { status: "done", stars: 3, quote: "q", summary: "s", report, files: [] });
        expect((await repo.auditsFor(p.id))[0]!.commitSha).toBe("abc1234");
        const b = await repo.startAudit(p.id, "qa");
        await repo.finishAudit(b.id, { status: "done", stars: 3, quote: "q", summary: "s", report, files: [] });
        expect((await repo.auditsFor(p.id))[0]!.commitSha).toBeNull();
      });

      it("marks the Epic made from an audit, and a re-run starts unmarked", async () => {
        const p = await project();
        const a = await repo.startAudit(p.id, "qa");
        await repo.finishAudit(a.id, { status: "done", stars: 3, quote: "q", summary: "s", report, files: [] });
        expect((await repo.auditsFor(p.id))[0]!.epicId).toBeNull();
        await repo.markAuditEpic(a.id, "epic-1");
        expect((await repo.auditsFor(p.id))[0]!.epicId).toBe("epic-1");
        const b = await repo.startAudit(p.id, "qa");
        await repo.finishAudit(b.id, { status: "done", stars: 4, quote: "q", summary: "s", report, files: [] });
        expect((await repo.auditsFor(p.id)).map((x) => x.epicId)).toEqual([null]);
      });

      it("ignores a finish for an audit that already ended", async () => {
        const p = await project();
        const a = await repo.startAudit(p.id, "qa");
        await repo.finishAudit(a.id, { status: "failed", error: "Stopped" });
        await repo.finishAudit(a.id, { status: "done", stars: 5, quote: "q", summary: "s", report, files: [] });
        expect((await repo.auditsFor(p.id)).map((x) => [x.status, x.stars, x.error])).toEqual([["failed", null, "Stopped"]]);
      });

      it("keeps the last report when a newer run fails", async () => {
        const p = await project();
        const done = await repo.startAudit(p.id, "qa");
        await repo.finishAudit(done.id, { status: "done", stars: 4, quote: "q", summary: "s", report, files: [] });
        for (const error of ["first", "second"]) {
          const failed = await repo.startAudit(p.id, "qa");
          await repo.finishAudit(failed.id, { status: "failed", error });
        }
        const other = await repo.startAudit(p.id, "tester");
        const audits = await repo.auditsFor(p.id);
        expect(audits.map((a) => [a.sentinel, a.status, a.stars ?? a.error])).toEqual([
          ["qa", "done", 4],
          ["qa", "failed", "second"],
          ["tester", "running", null],
        ]);
        expect(other.status).toBe("running");
      });

      it("keeps a calibration's rubric apart from the audits scored against it", async () => {
        const p = await project();
        const rubric = { context: "c", rungs: [{ stars: 2, checks: [{ id: "2a", text: "t", how: "h" }] }] };
        const cal = await repo.startAudit(p.id, "qa", "calibrate");
        await repo.finishAudit(cal.id, { status: "done", rubric, summary: "c", files: [] });
        const scored = { ...report, checks: [{ id: "2a", met: true, evidence: "e" }] };
        for (const stars of [2, 3]) {
          const a = await repo.startAudit(p.id, "qa", "audit", rubric);
          await repo.finishAudit(a.id, { status: "done", stars, quote: "q", summary: "s", report: scored, files: [] });
        }
        const audits = await repo.auditsFor(p.id);
        expect(audits.map((a) => [a.kind, a.stars])).toEqual([
          ["calibrate", null],
          ["audit", 3],
        ]);
        expect(audits.map((a) => a.rubric)).toEqual([rubric, rubric]);
        expect(audits[1]!.report).toEqual(scored);
      });
    });

    describe("golden bell", () => {
      it("starts unused and disarmed", async () => {
        const p = await project();
        expect(await repo.goldenBell(p.id)).toEqual({ used: 0, armed: false });
      });

      it("spends an armed bell: counted used and disarmed", async () => {
        const p = await project();
        await repo.setGoldenBellArmed(p.id, true);
        expect(await repo.goldenBell(p.id)).toEqual({ used: 0, armed: true });
        expect(await repo.useGoldenBell(p.id)).toBe(true);
        expect(await repo.goldenBell(p.id)).toEqual({ used: 1, armed: false });
        expect(await repo.useGoldenBell(p.id)).toBe(false);
      });

      it("lists the projects whose bell is armed", async () => {
        const p = await project();
        await repo.setGoldenBellArmed(p.id, true);
        expect(await repo.armedGoldenBells()).toContain(p.id);
        await repo.useGoldenBell(p.id);
        expect(await repo.armedGoldenBells()).not.toContain(p.id);
      });

      it("lets only one of two concurrent uses spend the bell", async () => {
        const p = await project();
        await repo.setGoldenBellArmed(p.id, true);
        const results = await Promise.all([repo.useGoldenBell(p.id), repo.useGoldenBell(p.id)]);
        expect(results.filter(Boolean)).toHaveLength(1);
        expect((await repo.goldenBell(p.id)).used).toBe(1);
      });
    });

    describe("queens", () => {
      it("keeps one Queen per card, marks it, and counts a cleared one as spent", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [t] = await repo.createTickets([ticket(epic.id, "Q-1")]);

        expect(await repo.placeQueen(p.id, t!.id, "ticket")).toMatchObject({ cardId: t!.id, kind: "ticket" });
        expect(await repo.placeQueen(p.id, t!.id, "ticket")).toBeNull();
        expect((await repo.listQueens(p.id)).map((q) => q.cardId)).toEqual([t!.id]);
        expect((await repo.boardCards(p.id)).find((c) => c.id === t!.id)!.queen).toBe(true);

        expect(await repo.clearQueen(t!.id)).toBe(true);
        expect(await repo.clearQueen(t!.id)).toBe(false);
        expect(await repo.listQueens(p.id)).toEqual([]);
        expect(await repo.queensSpent(p.id)).toBe(1);
      });

      it("drops a Queen with its card", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        await repo.placeQueen(p.id, epic.id, "epic");

        await repo.deleteEpic(epic.id);

        expect(await repo.listQueens(p.id)).toEqual([]);
      });
    });

    describe("people", () => {
      const person = () =>
        repo.upsertUser({ githubId: Math.floor(Math.random() * 2 ** 31), login: `u${randomUUID()}`, name: null, avatarUrl: null });

      it("counts a person once, however often they sign in", async () => {
        const before = await repo.countUsers();
        const profile = { githubId: Math.floor(Math.random() * 2 ** 31), login: `u${randomUUID()}`, name: null, avatarUrl: null };
        const first = await repo.upsertUser(profile);
        const again = await repo.upsertUser({ ...profile, name: "Renamed" });

        expect(again.id).toBe(first.id);
        expect(again.name).toBe("Renamed");
        expect(await repo.countUsers()).toBe(before + 1);
      });

      it("stores sealed secrets, leaves the ones not named, and clears with null", async () => {
        const user = await person();
        const expires = new Date("2026-10-01T00:00:00Z");

        await repo.updateUser(user.id, { githubTokenCipher: "gh", githubTokenExpiresAt: expires, e2bKeyCipher: "e2b", e2bKeyHint: "…1234" });
        const cleared = await repo.updateUser(user.id, { e2bKeyCipher: null, e2bKeyHint: null });

        expect(cleared).toMatchObject({ githubTokenCipher: "gh", githubTokenExpiresAt: expires, e2bKeyCipher: null, e2bKeyHint: null });
        expect(await repo.userById(user.id)).toEqual(cleared);
      });

      it("stores the run time budget columns as given", async () => {
        const user = await person();

        const flat = await repo.updateRunTimeBudget(user.id, {
          runTimeBudgetMode: "FLAT_MINUTES",
          runTimeBudgetFlatMinutes: 30,
          runTimeBudgetPerPointMinutes: null,
          runTimeBudgetPerPointRate: null,
        });
        expect(flat).toMatchObject({ runTimeBudgetMode: "FLAT_MINUTES", runTimeBudgetFlatMinutes: 30 });

        const perPoint = await repo.updateRunTimeBudget(user.id, {
          runTimeBudgetMode: "PER_POINT",
          runTimeBudgetFlatMinutes: null,
          runTimeBudgetPerPointMinutes: { "1": 5, "3": 12 },
          runTimeBudgetPerPointRate: 4,
        });
        expect(perPoint).toMatchObject({
          runTimeBudgetMode: "PER_POINT",
          runTimeBudgetFlatMinutes: null,
          runTimeBudgetPerPointMinutes: { "1": 5, "3": 12 },
          runTimeBudgetPerPointRate: 4,
        });
      });

      it("records the terms version and signs out everywhere by bumping the session version", async () => {
        const user = await person();
        const { sessionVersion } = user;
        expect(user.termsAcceptedVersion).toBeNull();

        expect((await repo.acceptTerms(user.id, "2026-09")).termsAcceptedVersion).toBe("2026-09");
        expect((await repo.bumpSessionVersion(user.id)).sessionVersion).toBe(sessionVersion + 1);
        expect((await repo.bumpSessionVersion(user.id)).sessionVersion).toBe(sessionVersion + 2);
      });

      it("adds fallback sandbox seconds within a month, and starts over in a new one", async () => {
        const user = await person();

        await repo.addFallbackSandboxSeconds(user.id, 60, "2026-09");
        expect(await repo.addFallbackSandboxSeconds(user.id, 30, "2026-09")).toMatchObject({
          fallbackSandboxSeconds: 90,
          fallbackSandboxMonth: "2026-09",
        });
        expect(await repo.addFallbackSandboxSeconds(user.id, 10, "2026-10")).toMatchObject({
          fallbackSandboxSeconds: 10,
          fallbackSandboxMonth: "2026-10",
        });
      });

      it("lists someone's projects, with the unowned ones only when asked", async () => {
        const user = await person();
        const mine = await repo.ensureProject({ ownerId: user.id, repoFullName: `contract/${randomUUID()}`, baseBranch: "main" });
        const unowned = await project();

        const own = (await repo.listProjects({ ownerId: user.id, includeUnowned: false })).map((p) => p.id);
        const all = (await repo.listProjects({ ownerId: user.id, includeUnowned: true })).map((p) => p.id);

        expect(own).toEqual([mine.id]);
        expect(all).toEqual(expect.arrayContaining([mine.id, unowned.id]));
      });

      it("gives the first person every unowned project and preset", async () => {
        const unowned = await project();
        const preset = await repo.savePreset({ ownerId: null, provider: "anthropic", name: `contract-${randomUUID()}`, model: "m", prompt: "", apiKeyCipher: null, apiKeyHint: null });
        const user = await person();

        await repo.adoptUnowned(user.id);

        expect((await repo.projectById(unowned.id))?.ownerId).toBe(user.id);
        const presets = await repo.listPresets({ ownerId: user.id, includeUnowned: false });
        expect(presets.map((p) => p.id)).toContain(preset.id);
      });

      it("removes a person with everything they own", async () => {
        const user = await person();
        const owned = await repo.ensureProject({ ownerId: user.id, repoFullName: `contract/${randomUUID()}`, baseBranch: "main" });
        const epic = await repo.createEpic({ projectId: owned.id, title: "E", rawRequest: "E", position: 1 });
        await repo.createTickets([ticket(epic.id, "D-1")]);
        const preset = await repo.savePreset({ ownerId: user.id, provider: "anthropic", name: `contract-${randomUUID()}`, model: "m", prompt: "", apiKeyCipher: null, apiKeyHint: null });
        const bystander = await project();

        await repo.deleteUser(user.id);

        expect(await repo.userById(user.id)).toBeNull();
        expect(await repo.projectById(owned.id)).toBeNull();
        expect(await repo.projectOfCard(epic.id)).toBeNull();
        expect(await repo.presetForRun(preset.id)).toBeNull();
        expect(await repo.projectById(bystander.id)).not.toBeNull();
      });

      it("has a demo board, the same one every time", async () => {
        const a = await repo.defaultProject();
        const b = await repo.defaultProject();
        expect(b.id).toBe(a.id);
        expect(a.ownerId).toBeNull();
      });
    });

    describe("card details", () => {
      it("pages the archive in board order, every ticket exactly once", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const made = await repo.createTickets(
          [1, 2, 3, 4, 5].map((n) => ticket(epic.id, `P-${n}`, { position: n })),
        );
        for (const t of made) await repo.updateTicket(t.id, { archived: true });

        const seen: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
          const page = await repo.archivedTickets(p.id, { cursor, limit: 2 });
          seen.push(...page.cards.map((c) => c.id));
          cursor = page.nextCursor ?? undefined;
          pages++;
        } while (cursor);
        expect(pages).toBe(3);
        expect(seen).toEqual(made.map((t) => t.id));
      });

      it("keeps archived tickets off the board and in the archive", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [a, b] = await repo.createTickets([ticket(epic.id, "A-1"), ticket(epic.id, "A-2", { position: 2 })]);

        await repo.updateTicket(a!.id, { archived: true });

        const archived = (await repo.archivedTickets(p.id)).cards;
        expect(archived.map((c) => c.id)).toEqual([a!.id]);
        // It keeps the column it came from, not a placeholder.
        expect(archived[0]).toMatchObject({
          status: a!.status,
          stalledIn: a!.stalledIn ?? null,
          stage: a!.stage,
          epicId: epic.id,
          size: a!.size ?? null,
        });
        const board = (await repo.boardCards(p.id)).map((c) => c.id);
        expect(board).toContain(b!.id);
        expect(board).not.toContain(a!.id);
      });

      it("lists the keys of one Epic's archived tickets", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const other = await repo.createEpic({ projectId: p.id, title: "F", rawRequest: "F", position: 2 });
        const [a, , c] = await repo.createTickets([
          ticket(epic.id, "A-1"),
          ticket(epic.id, "A-2", { position: 2 }),
          ticket(other.id, "B-1", { position: 3 }),
        ]);
        await repo.updateTicket(a!.id, { archived: true });
        await repo.updateTicket(c!.id, { archived: true });
        expect(await repo.archivedTicketKeys(epic.id)).toEqual([a!.key]);
      });

      it("archives an Epic with its tickets and restores only those", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [a, b, own] = await repo.createTickets([
          ticket(epic.id, "A-1"),
          ticket(epic.id, "A-2", { position: 2 }),
          ticket(epic.id, "A-3", { position: 3 }),
        ]);
        await repo.updateTicket(own!.id, { archived: true });

        await repo.archiveEpic(epic.id);

        expect((await repo.boardCards(p.id)).map((c) => c.id)).toEqual([]);
        expect(((await repo.archivedEpics(p.id)).cards).map((c) => c.id)).toEqual([epic.id]);
        expect(((await repo.archivedTickets(p.id)).cards).map((c) => c.id)).toEqual([own!.id]);
        expect(await repo.cardById(epic.id)).toMatchObject({ archived: true });

        await repo.restoreEpic(epic.id);

        expect((await repo.boardCards(p.id)).map((c) => c.id).sort()).toEqual([epic.id, a!.id, b!.id].sort());
        expect((await repo.archivedEpics(p.id)).cards).toEqual([]);
        expect(((await repo.archivedTickets(p.id)).cards).map((c) => c.id)).toEqual([own!.id]);
      });

      it("treats an archived ticket as if it never existed in its epic, until restored", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [a, b, c] = await repo.createTickets([
          ticket(epic.id, "G-1", { fileScope: ["src/a"] }),
          ticket(epic.id, "G-2", { position: 2 }),
          ticket(epic.id, "G-3", { position: 3 }),
        ]);
        await repo.updateTicket(b!.id, { status: "merged" });
        await repo.updateTicket(c!.id, { status: "merged" });
        await repo.updateTicket(a!.id, { archived: true });

        // Siblings (so scope-clash and epic-close checks) no longer see it.
        expect((await repo.ticketsForEpic(epic.id)).map((t) => t.id)).toEqual([b!.id, c!.id]);
        const card = (await repo.boardCards(p.id)).find((x) => x.id === epic.id);
        expect(card).toMatchObject({ childCount: 2, doneCount: 2 });

        await repo.updateTicket(a!.id, { archived: false });

        expect((await repo.ticketsForEpic(epic.id)).map((t) => t.id)).toContain(a!.id);
        const back = (await repo.boardCards(p.id)).find((x) => x.id === epic.id);
        expect(back).toMatchObject({ childCount: 3, doneCount: 2 });
      });

      it("numbers standalone tickets per project, never twice", async () => {
        const p = await project();
        const other = await project();

        const first = await repo.nextStandaloneTicketNumber(p.id);
        const second = await repo.nextStandaloneTicketNumber(p.id);

        expect(second).toBe(first + 1);
        expect(await repo.nextStandaloneTicketNumber(other.id)).toBe(1);
      });

      it("separates a ticket from its Epic, cutting its dependencies both ways and nothing else", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const holder = await repo.createEpic({ projectId: p.id, title: "H", rawRequest: "H", position: 2 });
        await repo.setStandalone(holder.id, true);
        const [a, b, c] = await repo.createTickets([
          ticket(epic.id, "S-1", { storyPoints: 3 }),
          ticket(epic.id, "S-2", { position: 2, dependsOnKeys: ["S-1"] }),
          ticket(epic.id, "S-3", { position: 3, dependsOnKeys: ["S-1", "S-2"] }),
        ]);
        await repo.addDependencies([{ ticketId: a!.id, dependsOnTicketId: c!.id }]);

        await repo.separateTicket(a!.id, { epicId: holder.id, key: "T-9" });

        const cards = await repo.boardCards(p.id);
        const moved = cards.find((x) => x.id === a!.id)!;
        expect(moved).toMatchObject({
          epicId: holder.id,
          key: "T-9",
          detached: true,
          fileScope: ["src/S-1"],
          storyPoints: 3,
          dependsOn: [],
        });
        expect(cards.find((x) => x.id === b!.id)!.dependsOn).toEqual([]);
        expect(cards.find((x) => x.id === c!.id)!.dependsOn).toEqual([b!.id]);
        expect(cards.find((x) => x.id === epic.id)).toMatchObject({ childCount: 2 });
      });

      it("adds dependencies between tickets made separately", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [a] = await repo.createTickets([ticket(epic.id, "B-1")]);
        const [b] = await repo.createTickets([ticket(epic.id, "B-2", { position: 2 })]);

        await repo.addDependencies([{ ticketId: b!.id, dependsOnTicketId: a!.id }]);

        expect((await repo.boardCards(p.id)).find((c) => c.id === b!.id)!.dependsOn).toEqual([a!.id]);
      });

      it("makes an Epic wait for another once, and forgets the wait when that Epic is deleted", async () => {
        const p = await project();
        const first = await repo.createEpic({ projectId: p.id, title: "A", rawRequest: "A", position: 1 });
        const second = await repo.createEpic({ projectId: p.id, title: "B", rawRequest: "B", position: 2 });
        const read = async () => await repo.boardCards(p.id);

        await repo.setEpicWaits(second.id, [first.id]);
        await repo.setEpicWaits(second.id, [first.id]);

        const cards = await read();
        expect(cards.find((c) => c.id === second.id)!.waitsFor).toEqual([first.id]);
        expect(cards.filter((c) => c.id !== second.id).every((c) => c.waitsFor?.length === 0)).toBe(true);

        await repo.deleteEpic(first.id);
        expect((await read()).find((c) => c.id === second.id)!.waitsFor).toEqual([]);
      });

      it("keeps a move-only ticket's commit clock and stuck note", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [t] = await repo.createTickets([ticket(epic.id, "M-1", { moveOnly: true })]);
        const at = new Date("2026-11-12T10:00:00.000Z");

        await repo.updateTicket(t!.id, { lastCommitAt: at, stuckNote: "waiting on the build" });

        expect(await repo.ticketDetail(t!.id)).toMatchObject({
          moveOnly: true,
          lastCommitAt: at.toISOString(),
          stuckNote: "waiting on the build",
        });
        expect((await repo.boardCards(p.id)).find((c) => c.id === t!.id)!.moveOnly).toBe(true);
      });

      it("hides a standalone Epic from the board, and shows it again when it is not", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const read = async () => (await repo.boardCards(p.id)).find((c) => c.id === epic.id);

        await repo.setStandalone(epic.id, true);
        expect(await read()).toBeUndefined();
        await repo.setStandalone(epic.id, false);
        expect((await read())?.standalone).toBe(false);
      });

      it("records where a card was rerouted from and why, and clears it", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [t] = await repo.createTickets([ticket(epic.id, "R-1")]);
        const read = async (id: string) => {
          const c = (await repo.boardCards(p.id)).find((x) => x.id === id)!;
          return [c.rerouteFrom, c.rerouteReason];
        };

        await repo.setReroute(t!.id, "ticket", { from: "in_progress", reason: "No agent" });
        await repo.setReroute(epic.id, "epic", { from: "backlog", reason: "No PRD" });
        expect(await read(t!.id)).toEqual(["in_progress", "No agent"]);
        expect(await read(epic.id)).toEqual(["backlog", "No PRD"]);

        await repo.setReroute(t!.id, "ticket", null);
        expect(await read(t!.id)).toEqual([null, null]);
      });

      it("says which project an attachment is in, and its request until a card claims it", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const requestId = randomUUID();
        const a = await repo.createAttachment({ projectId: p.id, requestId, filename: "a.png", mimeType: "image/png", kind: "image", size: 1, bytes: new Uint8Array([1]) });

        expect(await repo.attachmentScope(a.id)).toEqual({ projectId: p.id, requestId });
        await repo.claimAttachments(requestId, { epicId: epic.id });
        expect(await repo.attachmentScope(a.id)).toEqual({ projectId: p.id, requestId: null });
        expect(await repo.attachmentScope(randomUUID())).toBeNull();
      });
    });

    describe("run time", () => {
      it("counts run time and failed attempts, and finds runs left live", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [t] = await repo.createTickets([ticket(epic.id, "M-1")]);
        const ids: string[] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
        const [failed, blocked, succeeded, live] = ids;
        for (const id of ids) {
          await repo.startRun({ id: id!, role: "coder", epicId: epic.id, ticketId: t!.id, model: null, sandboxId: null });
        }
        const end = { error: null, tokensIn: 0, tokensOut: 0, costCents: 0 };
        await repo.finishRun(failed!, { ...end, status: "failed" });
        await repo.finishRun(blocked!, { ...end, status: "blocked" });
        await repo.finishRun(succeeded!, { ...end, status: "succeeded" });

        const stats = await repo.epicRunStats(epic.id);
        expect(stats.attempts).toBe(2);
        expect(stats.elapsedMs).toBeGreaterThanOrEqual(0);
        expect(await repo.ticketRunMs(t!.id)).toBeGreaterThanOrEqual(0);
        expect(await repo.ticketRunMs(randomUUID())).toBe(0);

        const later = (await repo.unfinishedRuns(new Date(Date.now() + 60_000))).map((r) => r.id);
        expect(later.filter((id) => ids.includes(id))).toEqual([live]);
        const earlier = (await repo.unfinishedRuns(new Date(Date.now() - 60_000))).map((r) => r.id);
        expect(earlier).not.toContain(live);
      });
    });

    describe("assistant and audit bookkeeping", () => {
      it("keeps a board's assistant conversation in order, and clears only that board's", async () => {
        const p = await project();
        const other = await project();
        const q = await repo.addAssistantMessage({ projectId: p.id, role: "user", content: "Q" });
        const a = await repo.addAssistantMessage({ projectId: p.id, role: "assistant", content: "A" });
        const kept = await repo.addAssistantMessage({ projectId: other.id, role: "user", content: "Other" });

        expect(((await repo.assistantMessages(p.id)).messages).map((m) => m.content)).toEqual(["Q", "A"]);
        expect(await repo.assistantMessage(a.id)).toMatchObject({ id: a.id, role: "assistant", content: "A", speaker: "assistant" });
        expect(await repo.assistantMessage(randomUUID())).toBeNull();

        await repo.clearAssistant(p.id);

        expect((await repo.assistantMessages(p.id)).messages).toEqual([]);
        expect(await repo.assistantMessage(q.id)).toBeNull();
        expect(((await repo.assistantMessages(other.id)).messages).map((m) => m.id)).toEqual([kept.id]);
      });

      it("carries a chat message's images, and clearing the chat deletes them", async () => {
        const p = await project();
        const requestId = randomUUID();
        const file = await repo.createAttachment({ projectId: p.id, requestId, filename: "s.png", mimeType: "image/png", kind: "image", size: 1, bytes: new Uint8Array([1]) });
        const m = await repo.addAssistantMessage({ projectId: p.id, role: "user", content: "" });
        await repo.claimAttachments(requestId, { assistantMessageId: m.id });

        expect((await repo.assistantMessages(p.id)).messages[0]!.attachments.map((x) => x.id)).toEqual([file.id]);
        expect(await repo.attachmentScope(file.id)).toEqual({ projectId: p.id, requestId: null });

        await repo.clearAssistant(p.id);
        expect(await repo.attachmentContent(file.id)).toBeNull();
      });

      it("pages the assistant conversation newest first, each page oldest first, with no gaps or repeats", async () => {
        const p = await project();
        const ids: string[] = [];
        for (let i = 0; i < 5; i++) {
          ids.push((await repo.addAssistantMessage({ projectId: p.id, role: "user", content: `M${i}` })).id);
        }

        const newest = await repo.assistantMessages(p.id, { limit: 2 });
        expect(newest.messages.map((m) => m.id)).toEqual(ids.slice(3));
        expect(newest.earlierCursor).not.toBeNull();
        const middle = await repo.assistantMessages(p.id, { before: newest.earlierCursor!, limit: 2 });
        expect(middle.messages.map((m) => m.id)).toEqual(ids.slice(1, 3));
        const oldest = await repo.assistantMessages(p.id, { before: middle.earlierCursor!, limit: 2 });
        expect(oldest.messages.map((m) => m.id)).toEqual(ids.slice(0, 1));
        expect(oldest.earlierCursor).toBeNull();
      });

      it("pages a card's chat the same way", async () => {
        const p = await project();
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const ids: string[] = [];
        for (let i = 0; i < 4; i++) {
          const m = await repo.addCardChatMessage({
            projectId: p.id,
            cardKind: "epic",
            cardId: epic.id,
            role: "user",
            content: `M${i}`,
          });
          ids.push(m.id);
        }
        const newest = await repo.cardChatMessages(epic.id, { limit: 2 });
        expect(newest.messages.map((m) => m.id)).toEqual(ids.slice(2));
        const older = await repo.cardChatMessages(epic.id, { before: newest.earlierCursor!, limit: 2 });
        expect(older.messages.map((m) => m.id)).toEqual(ids.slice(0, 2));
        expect(older.earlierCursor).toBeNull();
        // A whole chat that fits one page has nothing earlier.
        expect((await repo.cardChatMessages(epic.id)).earlierCursor).toBeNull();
      });

      it("keeps who each assistant reply is from, the assistant by default", async () => {
        const p = await project();
        const plain = await repo.addAssistantMessage({ projectId: p.id, role: "assistant", content: "A" });
        const spoken = await repo.addAssistantMessage({ projectId: p.id, role: "assistant", content: "", status: "pending", speaker: "reviewer" });
        expect(plain.speaker).toBe("assistant");
        expect((await repo.assistantMessage(spoken.id))?.speaker).toBe("reviewer");
      });

      it("records and clears the job an audit runs in", async () => {
        const p = await project();
        const audit = await repo.startAudit(p.id, "tester");

        await repo.setAuditJob(audit.id, "job-1", "claude");
        expect((await repo.auditsFor(p.id))[0]).toMatchObject({ runnerJob: "job-1", runnerAgent: "claude" });
        await repo.setAuditJob(audit.id, null, null);
        expect((await repo.auditsFor(p.id))[0]).toMatchObject({ runnerJob: null, runnerAgent: null });
      });

      it("marks a preset out of usage until a time, and clears it", async () => {
        const preset = await repo.savePreset({ ownerId: null, provider: "anthropic", name: `contract-${randomUUID()}`, model: "m", prompt: "", apiKeyCipher: null, apiKeyHint: null });
        const scope = { ownerId: randomUUID(), includeUnowned: true };
        const read = async () => (await repo.listPresets(scope)).find((x) => x.id === preset.id)!;
        const until = new Date("2026-10-08T12:00:00Z");

        await repo.setPresetLimit(preset.id, { until, note: "Out of tokens" });
        expect(await read()).toMatchObject({ limitedUntil: until.toISOString(), limitNote: "Out of tokens" });
        await repo.setPresetLimit(preset.id, null);
        expect(await read()).toMatchObject({ limitedUntil: null, limitNote: null });
      });

      it("clears a CLI agent's usage mark when it is saved, since its key changes outside Formic", async () => {
        const name = `contract-${randomUUID()}`;
        const base = { ownerId: null, provider: "claude-code" as const, name, model: "m", prompt: "", secretName: "CLAUDE_CODE_OAUTH_TOKEN" };
        const preset = await repo.savePreset(base);
        const scope = { ownerId: randomUUID(), includeUnowned: true };
        const read = async () => (await repo.listPresets(scope)).find((x) => x.id === preset.id)!;

        await repo.setPresetLimit(preset.id, { until: new Date("2099-01-01T00:00:00Z"), note: "Out of tokens" });
        await repo.savePreset({ ...base, id: preset.id });
        expect(await read()).toMatchObject({ limitedUntil: null, limitNote: null });
      });
    });

    describe("coordination across boards", () => {
      it("lists every board's running tickets on a repository, with whose board each is", async () => {
        const repoName = `contract/${randomUUID()}`;
        const alice = await repo.upsertUser({ githubId: Math.floor(Math.random() * 2 ** 31), login: `a${randomUUID()}`, name: null, avatarUrl: null });
        const bob = await repo.upsertUser({ githubId: Math.floor(Math.random() * 2 ** 31), login: `b${randomUUID()}`, name: null, avatarUrl: null });
        const hers = await repo.ensureProject({ ownerId: alice.id, repoFullName: repoName, baseBranch: "main" });
        const his = await repo.ensureProject({ ownerId: bob.id, repoFullName: repoName.toUpperCase(), baseBranch: "main" });
        const elsewhere = await project();

        const [e1, e2, e3] = await Promise.all(
          [hers, his, elsewhere].map((p) => repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 })),
        );
        const [running] = await repo.createTickets([ticket(e1!.id, "R-1", { fileScope: ["src/api"] })]);
        const [idle] = await repo.createTickets([ticket(e2!.id, "R-2")]);
        const [other] = await repo.createTickets([ticket(e3!.id, "R-3")]);
        for (const t of [running!, other!]) await repo.updateTicket(t.id, { status: "running" });

        const held = await repo.reservations(repoName);
        expect(held).toEqual([
          { ticketId: running!.id, key: "R-1", projectId: hers.id, ownerLogin: alice.login, fileScope: ["src/api"] },
        ]);
        expect(held.some((r) => r.ticketId === idle!.id)).toBe(false);
      });

      it("drops a scout's claim once its parent is no longer running", async () => {
        const repoName = `contract/${randomUUID()}`;
        const p = await repo.ensureProject({ ownerId: null, repoFullName: repoName, baseBranch: "main" });
        const epic = await repo.createEpic({ projectId: p.id, title: "E", rawRequest: "E", position: 1 });
        const [parent] = await repo.createTickets([ticket(epic.id, "S-1", { fileScope: ["src/api"] })]);
        const [scout] = await repo.createScouts(parent!.id, [{ brief: "small", presetId: null }]);
        await repo.updateTicket(parent!.id, { status: "running" });
        await repo.updateTicket(scout!.id, { status: "running" });
        expect((await repo.reservations(repoName)).map((r) => r.ticketId).sort()).toEqual([parent!.id, scout!.id].sort());

        await repo.updateTicket(parent!.id, { status: "review" });
        expect(await repo.reservations(repoName)).toEqual([]);
      });

      it("counts errors recorded inside the window and forgets older ones", async () => {
        const before = new Date(Date.now() - 1000);
        expect(await repo.recordErrorOccurrence(before)).toBe(1);
        expect(await repo.recordErrorOccurrence(before)).toBe(2);
        // A window that starts after every row forgets them all, the new one included.
        expect(await repo.recordErrorOccurrence(new Date(Date.now() + 60_000))).toBe(0);
        expect(await repo.recordErrorOccurrence(before)).toBe(1);
      });

      it("gives a lease to one holder at a time, and to the next once it lapses or is let go", async () => {
        const key = `contract:${randomUUID()}`;
        expect(await repo.acquireLease(key, "a", 60_000)).toBe(true);
        expect(await repo.acquireLease(key, "b", 60_000)).toBe(false);
        // The holder renews its own.
        expect(await repo.acquireLease(key, "a", 60_000)).toBe(true);
        // Letting go is only the holder's to do.
        await repo.releaseLease(key, "b");
        expect(await repo.acquireLease(key, "b", 60_000)).toBe(false);
        await repo.releaseLease(key, "a");
        expect(await repo.acquireLease(key, "b", 1)).toBe(true);
        await new Promise((r) => setTimeout(r, 20));
        expect(await repo.acquireLease(key, "c", 60_000)).toBe(true);
      });

      it("says who holds a lease, and nobody once it lapses", async () => {
        const key = `contract:${randomUUID()}`;
        expect(await repo.leaseHolder(key)).toBeNull();
        await repo.acquireLease(key, "a", 60_000);
        expect(await repo.leaseHolder(key)).toBe("a");
        await repo.releaseLease(key, "a");
        expect(await repo.leaseHolder(key)).toBeNull();
        await repo.acquireLease(key, "b", 1);
        await new Promise((r) => setTimeout(r, 20));
        expect(await repo.leaseHolder(key)).toBeNull();
      });

      it("never gives one lease to two holders asking at once", async () => {
        const key = `contract:${randomUUID()}`;
        const wins = await Promise.all(["a", "b", "c", "d", "e"].map((h) => repo.acquireLease(key, h, 60_000)));
        expect(wins.filter(Boolean)).toHaveLength(1);
      });
    });

    describe("email accounts and sign-in links", () => {
      const email = () => `p-${randomUUID()}@example.com`;
      const githubId = () => Math.floor(Math.random() * 2 ** 31);

      it("creates an email account with no GitHub, and finds it by address in any case", async () => {
        const address = email();
        const user = await repo.createEmailUser({ email: address.toUpperCase(), login: "p" });
        expect(user).toMatchObject({ email: address, githubId: null, login: "p" });
        expect(user.emailVerifiedAt).toBeInstanceOf(Date);
        expect((await repo.userByEmail(address.toUpperCase()))?.id).toBe(user.id);
      });

      it("refuses a second account on the same address", async () => {
        const address = email();
        await repo.createEmailUser({ email: address, login: "p" });
        await expect(repo.createEmailUser({ email: address, login: "q" })).rejects.toThrow();
      });

      it("links GitHub to an email account, refuses it for a second, and unlinks it", async () => {
        const ana = await repo.createEmailUser({ email: email(), login: "ana" });
        const bo = await repo.createEmailUser({ email: email(), login: "bo" });
        const id = githubId();
        const linked = await repo.linkGithub(ana.id, { githubId: id, login: `gh-${id}`, name: "Ana", avatarUrl: "https://a" });
        expect(linked).toMatchObject({ githubId: id, login: `gh-${id}`, name: "Ana", avatarUrl: "https://a" });
        expect((await repo.userByGithubId(id))?.id).toBe(ana.id);
        await expect(repo.linkGithub(bo.id, { githubId: id, login: "x", name: null, avatarUrl: null })).rejects.toThrow();

        await repo.updateUser(ana.id, { githubTokenCipher: "c", githubRefreshCipher: "r" });
        const unlinked = await repo.unlinkGithub(ana.id);
        expect(unlinked).toMatchObject({ githubId: null, githubTokenCipher: null, githubRefreshCipher: null, email: ana.email });
        expect(await repo.userByGithubId(id)).toBeNull();
      });

      it("folds an email account into a GitHub one: boards, agents and tokens move, the email goes with them", async () => {
        const id = githubId();
        const gh = await repo.upsertUser({ githubId: id, login: `gh-${id}`, name: null, avatarUrl: null });
        const address = email();
        const em = await repo.createEmailUser({ email: address, login: "em" });
        const board = await repo.ensureProject({ ownerId: em.id, repoFullName: null, name: "Notes", baseBranch: "main" });
        const token = await repo.createAccessToken({
          userId: em.id, name: "mcp", tokenHash: randomUUID(), lastFour: "abcd", readOnly: true, expiresAt: null,
        });

        const merged = await repo.mergeUserInto(em.id, gh.id);

        expect(merged).toMatchObject({ id: gh.id, githubId: id, email: address });
        expect(merged.emailVerifiedAt).toBeInstanceOf(Date);
        expect(await repo.userById(em.id)).toBeNull();
        expect((await repo.userByEmail(address))?.id).toBe(gh.id);
        expect((await repo.projectById(board.id))?.ownerId).toBe(gh.id);
        expect((await repo.accessTokenByHash(token.tokenHash))?.userId).toBe(gh.id);
      });

      it("keeps a PM token's board and session, and revokes a board's tokens by session", async () => {
        const id = githubId();
        const user = await repo.upsertUser({ githubId: id, login: `pm-${id}`, name: null, avatarUrl: null });
        const board = await repo.ensureProject({ ownerId: user.id, repoFullName: null, name: "PM", baseBranch: "main" });
        const make = (sessionId: string | null) =>
          repo.createAccessToken({
            userId: user.id, name: "pm", tokenHash: randomUUID(), lastFour: "abcd", readOnly: false, expiresAt: null,
            projectId: sessionId ? board.id : null, sessionId,
          });
        const a = await make("s1");
        const b = await make("s2");
        const own = await make(null);
        expect(await repo.accessTokenByHash(a.tokenHash)).toMatchObject({ projectId: board.id, sessionId: "s1" });
        expect(await repo.accessTokenByHash(own.tokenHash)).toMatchObject({ projectId: null, sessionId: null });

        expect(await repo.revokeBoardTokens(board.id, "s1")).toBe(1);
        expect((await repo.accessTokenByHash(a.tokenHash))?.revokedAt).toBeInstanceOf(Date);
        expect((await repo.accessTokenByHash(b.tokenHash))?.revokedAt).toBeNull();
        expect(await repo.revokeBoardTokens(board.id)).toBe(1);
        expect((await repo.accessTokenByHash(b.tokenHash))?.revokedAt).toBeInstanceOf(Date);
        expect((await repo.accessTokenByHash(own.tokenHash))?.revokedAt).toBeNull();
      });

      it("keeps one PM session per board, finds it by its turn's job, and drops it with the board", async () => {
        const id = githubId();
        const user = await repo.upsertUser({ githubId: id, login: `pms-${id}`, name: null, avatarUrl: null });
        const board = await repo.ensureProject({ ownerId: user.id, repoFullName: null, name: "PMS", baseBranch: "main" });
        expect(await repo.pmSession(board.id)).toBeNull();
        expect(await repo.updatePmSession(board.id, { summary: "x" })).toBe(false);

        const made = await repo.savePmSession(board.id, { sessionId: "s1", where: "actions", turnJob: `job-${id}` });
        expect(made).toMatchObject({ projectId: board.id, sessionId: "s1", where: "actions", fileCipher: null, bytes: 0, summary: "" });
        expect((await repo.pmSessionByJob(`job-${id}`))?.projectId).toBe(board.id);

        // The latest only: saving again replaces, never adds.
        await repo.savePmSession(board.id, { sessionId: "s2", where: "gitlab", fileCipher: "sealed", bytes: 12 });
        expect(await repo.pmSession(board.id)).toMatchObject({ sessionId: "s2", where: "gitlab", fileCipher: "sealed", bytes: 12, turnJob: `job-${id}` });
        expect(await repo.updatePmSession(board.id, { turnJob: null, summary: "said" })).toBe(true);
        expect(await repo.pmSessionByJob(`job-${id}`)).toBeNull();
        expect((await repo.pmSession(board.id))?.summary).toBe("said");

        await repo.deleteUser(user.id);
        expect(await repo.pmSession(board.id)).toBeNull();
      });

      it("deletes a PM session on its own", async () => {
        const id = githubId();
        const user = await repo.upsertUser({ githubId: id, login: `pmd-${id}`, name: null, avatarUrl: null });
        const board = await repo.ensureProject({ ownerId: user.id, repoFullName: null, name: "PMD", baseBranch: "main" });
        await repo.savePmSession(board.id, { sessionId: "s", where: "e2b", sandboxId: "sb" });
        await repo.deletePmSession(board.id);
        expect(await repo.pmSession(board.id)).toBeNull();
      });

      it("keeps the PM's wake-ups by board and card, in order, with the board's limits, and drops them with the board", async () => {
        const id = githubId();
        const user = await repo.upsertUser({ githubId: id, login: `pmw-${id}`, name: null, avatarUrl: null });
        const board = await repo.ensureProject({ ownerId: user.id, repoFullName: null, name: "PMW", baseBranch: "main" });
        const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
        await repo.addPmWake({ projectId: board.id, cardId: "c2", head: "", kind: "question", createdAt: at(5) });
        await repo.addPmWake({ projectId: board.id, cardId: "c1", head: "abc", kind: "stall", createdAt: at(1) });
        await repo.addPmWake({ projectId: board.id, cardId: "c1", head: "def", kind: "landed", createdAt: at(9) });

        expect((await repo.pmWakes(board.id, {})).map((w) => w.createdAt)).toEqual([at(1), at(5), at(9)]);
        expect((await repo.pmWakes(board.id, { since: at(5) })).map((w) => w.kind)).toEqual(["question", "landed"]);
        expect(await repo.pmWakes(board.id, { cardId: "c1" })).toMatchObject([
          { cardId: "c1", head: "abc", kind: "stall" },
          { cardId: "c1", head: "def", kind: "landed" },
        ]);

        expect(await repo.pmWakeLimits(board.id)).toEqual({ fixCap: null, perHour: null, perDay: null });
        await repo.setPmWakeLimits(board.id, { fixCap: 3 });
        await repo.setPmWakeLimits(board.id, { perDay: 40 });
        expect(await repo.pmWakeLimits(board.id)).toEqual({ fixCap: 3, perHour: null, perDay: 40 });

        await repo.deleteUser(user.id);
        expect(await repo.pmWakes(board.id, {})).toEqual([]);
      });

      it("spends a sign-in link once, even when two spends race", async () => {
        const tokenHash = randomUUID();
        const address = email();
        await repo.createLoginToken({ email: address, tokenHash, next: "/board", ip: null, expiresAt: new Date(Date.now() + 60_000) });
        const [a, b] = await Promise.all([repo.spendLoginToken(tokenHash, new Date()), repo.spendLoginToken(tokenHash, new Date())]);
        expect([a, b].filter(Boolean)).toEqual([{ email: address, next: "/board" }]);
        expect(await repo.spendLoginToken(tokenHash, new Date())).toBeNull();
      });

      it("will not spend an expired or unknown link", async () => {
        const tokenHash = randomUUID();
        await repo.createLoginToken({ email: email(), tokenHash, next: "/", ip: null, expiresAt: new Date(Date.now() - 1) });
        expect(await repo.spendLoginToken(tokenHash, new Date())).toBeNull();
        expect(await repo.spendLoginToken(randomUUID(), new Date())).toBeNull();
      });

      it("counts recent links by address and by IP", async () => {
        const address = email();
        const ip = `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.1`;
        const since = new Date(Date.now() - 1000);
        const expiresAt = new Date(Date.now() + 60_000);
        await repo.createLoginToken({ email: address, tokenHash: randomUUID(), next: "/", ip, expiresAt });
        await repo.createLoginToken({ email: email(), tokenHash: randomUUID(), next: "/", ip, expiresAt });
        expect(await repo.countLoginTokens({ email: address.toUpperCase() }, since)).toBe(1);
        expect(await repo.countLoginTokens({ ip }, since)).toBe(2);
        expect(await repo.countLoginTokens({ ip }, new Date(Date.now() + 60_000))).toBe(0);
      });
    });

    describe("webhook deliveries", () => {
      it("claims a delivery once", async () => {
        const key = `delivery-${randomUUID()}`;
        expect(await repo.claimDelivery(key)).toBe(true);
        expect(await repo.claimDelivery(key)).toBe(false);
      });
    });
  });
}

contract("memory", () => {
  globalThis.__formicMemoryStore = undefined;
  return new MemoryRepository();
});

// The Postgres half must actually run when a database is available: a green run
// that silently skipped it says nothing about the store production uses. The CI
// test job sets REQUIRE_TEST_DATABASE, so there a missing TEST_DATABASE_URL is a
// failure, not a skip; elsewhere it is a visible warning rather than a quiet
// `skipIf`. Not keyed on CI: a Formic agent job also runs in GitHub Actions,
// with CI set and no database, and its test runs must still pass.
if (!TEST_DATABASE_URL) {
  const note =
    "TEST_DATABASE_URL is unset: the Postgres half of the repository contract suite is skipped. Set it (CI does) to run PrismaRepository against a real database.";
  if (process.env.REQUIRE_TEST_DATABASE) throw new Error(`${note} This run requires it.`);
  console.warn(note);
}

describe.skipIf(!TEST_DATABASE_URL)("on Postgres", () => {
  beforeAll(() => {
    // The client reads DATABASE_URL, which the test setup strips so nothing
    // else here can reach a real database by accident.
    process.env.DATABASE_URL = TEST_DATABASE_URL;
  });
  afterAll(async () => {
    await globalThis.__formicPrisma?.$disconnect();
    globalThis.__formicPrisma = undefined;
    delete process.env.DATABASE_URL;
  });

  contract("postgres", () => new PrismaRepository());

  it("migration forgets stored CLI credentials and leaves API keys alone", async () => {
    const db = prisma();
    const mk = (provider: string) =>
      db.agentPreset.create({
        data: { name: `mig-${randomUUID()}`, provider, model: "m", prompt: "p", apiKeyCipher: "sealed", apiKeyHint: "1234" },
      });
    const [cli, api] = [await mk("gemini-cli"), await mk("anthropic")];
    const sql = readFileSync("prisma/migrations/20261102000000_cli_presets_keyless/migration.sql", "utf8");
    await db.$executeRawUnsafe(sql);
    expect(await db.agentPreset.findUnique({ where: { id: cli.id } })).toMatchObject({ apiKeyCipher: null, apiKeyHint: null });
    expect(await db.agentPreset.findUnique({ where: { id: api.id } })).toMatchObject({ apiKeyCipher: "sealed", apiKeyHint: "1234" });
  });
});
