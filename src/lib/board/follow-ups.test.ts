import { beforeEach, describe, expect, it } from "vitest";

import { waitingOnReason } from "@/lib/domain/notice";
import { addFollowUpTicket, answerFollowUp, fixScope, nextTicketKey, recordFollowUps, requestFix, waitingOnFixReason } from "./follow-ups";
import { repository } from "@/lib/db";
import type { FollowUp } from "@/lib/agents/follow-ups";

const PROJECT = "project_default";

async function seed() {
  const repo = repository();
  const epic = await repo.createEpic({ projectId: PROJECT, title: "Coverage", rawRequest: "Raise it", position: 1 });
  const [ticket] = await repo.createTickets([
    {
      epicId: epic.id,
      key: `${epic.key}-T1`,
      title: "Raise thresholds",
      description: "Set them to measured.",
      acceptanceCriteria: ["Thresholds are within 3 points"],
      fileScope: ["vitest.config.ts"],
      storyPoints: 2,
      position: 1,
      dependsOnKeys: [],
    },
  ]);
  await recordFollowUps(ticket!.id, [
    { title: "Raise branch coverage to 78%", why: "About 540 branches are uncovered.", points: 5, need: "nice" },
    { title: "Fix order-dependent tests", why: "They fail when shuffled.", points: null, need: "nice" },
  ]);
  return { epic, ticket: ticket! };
}

beforeEach(() => {
  (globalThis as { __formicMemoryStore?: unknown }).__formicMemoryStore = undefined;
});

describe("recordFollowUps", () => {
  it("adds to what the ticket had, without repeats", async () => {
    const { ticket } = await seed();
    await recordFollowUps(ticket.id, [{ title: "Fix order-dependent tests", why: "Again.", points: 1, need: "nice" }]);
    const followUps = (await repository().ticketDetail(ticket.id))!.followUps;
    expect(followUps.map((f) => f.title)).toEqual(["Raise branch coverage to 78%", "Fix order-dependent tests"]);
  });
});

describe("recordFollowUps triage", () => {
  const needed: FollowUp = { title: "Add the missing index", why: "Slow query.", points: 2, need: "needed" };

  it("creates a needed follow-up at once and records its key", async () => {
    const { epic, ticket } = await seed();
    await recordFollowUps(ticket.id, [needed]);
    const repo = repository();
    const added = (await repo.ticketsForEpic(epic.id)).find((t) => t.key === `${epic.key}-T2`)!;
    expect(added.title).toBe("Add the missing index");
    const rec = (await repo.ticketDetail(ticket.id))!.followUps.find((f) => f.title === needed.title)!;
    expect(rec.outcome).toEqual({ kind: "added", key: `${epic.key}-T2`, cardId: added.id });
  });

  it("makes a needed follow-up wait for the ticket it came from", async () => {
    const { ticket } = await seed();
    await recordFollowUps(ticket.id, [needed]);
    const rec = (await repository().ticketDetail(ticket.id))!.followUps.find((f) => f.title === needed.title)!;
    const cardId = rec.outcome?.kind === "added" ? rec.outcome.cardId : "";
    const card = (await repository().boardCards(PROJECT)).find((c) => c.id === cardId)!;
    expect(card.dependsOn).toEqual([ticket.id]);
  });

  it("leaves a needed follow-up waiting in To Do while its source is in review", async () => {
    const { ticket } = await seed();
    await repository().updateTicket(ticket.id, { status: "review" });
    await recordFollowUps(ticket.id, [needed]);
    const rec = (await repository().ticketDetail(ticket.id))!.followUps.find((f) => f.title === needed.title)!;
    const cardId = rec.outcome?.kind === "added" ? rec.outcome.cardId : "";
    expect((await repository().ticketDetail(cardId))!.status).toBe("waiting");
  });

  it("creates no ticket for a nice one and stores it as pending", async () => {
    const { epic, ticket } = await seed();
    expect((await repository().ticketsForEpic(epic.id)).length).toBe(1);
    const followUps = (await repository().ticketDetail(ticket.id))!.followUps;
    expect(followUps.every((f) => f.outcome?.kind === "pending")).toBe(true);
  });

  it("does not create a repeated needed follow-up twice", async () => {
    const { epic, ticket } = await seed();
    await recordFollowUps(ticket.id, [needed]);
    await recordFollowUps(ticket.id, [needed]);
    expect((await repository().ticketsForEpic(epic.id)).length).toBe(2);
  });

  it("makes a standalone ticket from a standalone one", async () => {
    const repo = repository();
    const holder = await repo.createEpic({ projectId: PROJECT, title: "Solo", rawRequest: "Solo", position: 1 });
    await repo.setStandalone(holder.id, true);
    const [t] = await repo.createTickets([
      { epicId: holder.id, key: "T-1", title: "Solo", description: "", acceptanceCriteria: [], fileScope: [], storyPoints: 1, position: 1, dependsOnKeys: [] },
    ]);
    await recordFollowUps(t!.id, [needed]);
    const rec = (await repo.ticketDetail(t!.id))!.followUps[0]!;
    expect(rec.outcome).toMatchObject({ kind: "added" });
    expect((rec.outcome as { key: string }).key).toMatch(/^T-\d+$/);
  });
});

describe("answerFollowUp", () => {
  it("adds one as a tech debt ticket on the same Epic and takes it off the list", async () => {
    const { epic, ticket } = await seed();
    const answer = await answerFollowUp(PROJECT, ticket.id, 0, true);
    expect(answer).toEqual({ ok: true, message: `Added ${epic.key}-T2.` });

    const repo = repository();
    const added = (await repo.ticketsForEpic(epic.id)).find((t) => t.key === `${epic.key}-T2`)!;
    expect(added).toMatchObject({
      title: "Raise branch coverage to 78%",
      workType: "tech_debt",
      storyPoints: 5,
      fileScope: ["vitest.config.ts"],
    });
    expect(added.description).toContain("About 540 branches are uncovered.");
    expect(added.description).toContain(`Found while working on ${ticket.key}.`);
    expect((await repo.ticketDetail(ticket.id))!.followUps.map((f) => f.title)).toEqual(["Fix order-dependent tests"]);
  });

  it("makes the added ticket depend on a source that is in review", async () => {
    const { epic, ticket } = await seed();
    await repository().updateTicket(ticket.id, { status: "review" });
    await answerFollowUp(PROJECT, ticket.id, 0, true);
    const added = (await repository().boardCards(PROJECT)).find((c) => c.key === `${epic.key}-T2`)!;
    expect(added.dependsOn).toEqual([ticket.id]);
    expect(added.status).toBe("waiting");
  });

  it("adds no dependency on a source that has merged", async () => {
    const { epic, ticket } = await seed();
    await repository().updateTicket(ticket.id, { status: "merged" });
    await answerFollowUp(PROJECT, ticket.id, 0, true);
    const added = (await repository().boardCards(PROJECT)).find((c) => c.key === `${epic.key}-T2`)!;
    expect(added.dependsOn ?? []).toEqual([]);
    expect(added.status).toBe("ready");
  });

  it("dismisses one without adding a ticket", async () => {
    const { epic, ticket } = await seed();
    expect(await answerFollowUp(PROJECT, ticket.id, 1, false)).toEqual({ ok: true, message: "Dismissed." });
    const repo = repository();
    expect(await repo.ticketsForEpic(epic.id)).toHaveLength(1);
    expect((await repo.ticketDetail(ticket.id))!.followUps).toHaveLength(1);
  });

  it("refuses one that is no longer there", async () => {
    const { ticket } = await seed();
    expect(await answerFollowUp(PROJECT, ticket.id, 5, true)).toEqual({
      ok: false,
      error: "That follow-up is no longer there.",
    });
  });
});

describe("nextTicketKey", () => {
  it("follows the Epic's highest ticket number", () => {
    expect(nextTicketKey("EPIC-9", ["EPIC-9-T1", "EPIC-9-T7", "EPIC-9-T3-2", "EPIC-10-T20"])).toBe("EPIC-9-T8");
    expect(nextTicketKey("EPIC-9", [])).toBe("EPIC-9-T1");
  });
});

describe("addFollowUpTicket", () => {
  const followUp: FollowUp = { title: "Tidy the seams", why: "They leak.", points: 3, need: "nice" };

  it("gives a standalone source a standalone ticket of its own at the end of To Do", async () => {
    const repo = repository();
    const holder = await repo.createEpic({ projectId: PROJECT, title: "Alone", rawRequest: "Alone", position: 1 });
    await repo.setStandalone(holder.id, true);
    const [source] = await repo.createTickets([
      {
        epicId: holder.id,
        key: `T-${await repo.nextStandaloneTicketNumber(PROJECT)}`,
        title: "Alone",
        description: "",
        acceptanceCriteria: [],
        fileScope: ["src/a.ts"],
        storyPoints: null,
        position: 1,
        dependsOnKeys: [],
      },
    ]);
    const detail = (await repo.ticketDetail(source!.id))!;

    const card = await addFollowUpTicket(PROJECT, detail, followUp);

    expect(card.key).toBe("T-2");
    expect((await repo.boardCards(PROJECT)).find((c) => c.id === card.id)!.dependsOn).toEqual([source!.id]);
    expect(card.epicId).not.toBe(holder.id);
    const added = (await repo.ticketDetail(card.id))!;
    expect(added).toMatchObject({ status: "waiting", workType: "tech_debt", fileScope: ["src/a.ts"], storyPoints: 3 });
    expect((await repo.cardById(card.epicId!))?.standalone).toBe(true);
    const todo = await repo.columnPositions(PROJECT, "todo");
    expect(card.position).toBeGreaterThanOrEqual(Math.max(...todo));
  });

  it("scopes the new ticket to the files the agent named, with its done-when as the criterion", async () => {
    // A test fix that took its parent's scope held the production scorer and
    // not the test, so the only in-scope change was the wrong one.
    const { ticket } = await seed();
    const card = await addFollowUpTicket(PROJECT, (await repository().ticketDetail(ticket.id))!, {
      ...followUp,
      scope: ["src/lib/board/busy-board.test.ts"],
      done: "The Lv 3 burst test passes in any order.",
    });
    const added = (await repository().ticketDetail(card.id))!;
    expect(added.fileScope).toEqual(["src/lib/board/busy-board.test.ts"]);
    expect(added.acceptanceCriteria).toEqual(["The Lv 3 burst test passes in any order."]);
  });

  it("keeps a source on a real Epic on that Epic", async () => {
    const { epic, ticket } = await seed();
    const card = await addFollowUpTicket(PROJECT, (await repository().ticketDetail(ticket.id))!, followUp);
    expect(card.key).toBe(`${epic.key}-T2`);
    expect(card.epicId).toBe(epic.id);
  });
});

describe("a fix raised from red CI", () => {
  const fix = {
    cause: "The nudge is set a moment after the count.",
    check: "OverlayServiceTest.handleCounts",
    assertion: "expect(handle.deadlineNudge).toBe(true) (OverlayServiceTest.kt:88)",
    bug: { title: "Wait for the nudge", story: "The test races the nudge.", scope: ["OverlayServiceTest.kt"] },
  };

  it("quotes the failing assertion in the bug and in the reason the ticket waits", async () => {
    const { ticket } = await seed();
    const detail = (await repository().ticketDetail(ticket.id))!;
    const card = await requestFix(PROJECT, detail, fix);
    const bug = (await repository().ticketDetail(card.id))!;
    expect(bug.description).toContain("Failing assertion: expect(handle.deadlineNudge).toBe(true) (OverlayServiceTest.kt:88)");
    const reason = waitingOnFixReason(fix, card.key);
    expect(reason.split("\n")[0]).toBe(waitingOnReason(card.key));
    expect(reason.split("\n")[1]).toContain(fix.cause);
    expect(reason.split("\n")[2]).toBe(`Failing assertion: ${fix.assertion}`);
  });

  it("raises one fix for a failure that blocks two tickets, starts it, and asks the person nothing", async () => {
    // The same red check blocks every ticket reviewed while it is red. Each
    // review asked for its own fix: T7, then T8, beside the one already open.
    const repo = repository();
    const { epic, ticket } = await seed();
    const [second] = await repo.createTickets([
      { epicId: epic.id, key: `${epic.key}-T9`, title: "Another", description: "d", acceptanceCriteria: [], fileScope: ["src/b.ts"], position: 9, dependsOnKeys: [] },
    ]);
    const asks = async () => (await repo.assistantMessages(PROJECT)).messages.filter((m) => m.content.includes(fix.check)).length;

    const first = await requestFix(PROJECT, (await repo.ticketDetail(ticket.id))!, fix);
    // A second review words the bug differently, but quotes the same failing line.
    const again = await requestFix(PROJECT, (await repo.ticketDetail(second!.id))!, { ...fix, bug: { ...fix.bug, title: "Make the nudge test wait" } });

    expect(again.id).toBe(first.id);
    expect((await repo.boardCards(PROJECT)).filter((c) => c.workType === "bug" && c.epicId === epic.id)).toHaveLength(1);
    expect((await repo.cardById(second!.id))!.dependsOn).toContain(first.id);
    expect(await asks()).toBe(0);
    expect(["queued", "running"]).toContain((await repo.cardById(first.id))!.status);
  });

  it("scopes the fix to the failing test's file as well, and says when it is done", async () => {
    const failing = { ...fix, assertion: "expected 1 to be 3 (src/lib/board/busy-board.test.ts:296)", bug: { ...fix.bug, scope: ["src/lib/db/scoring.ts"] } };
    expect(fixScope(failing)).toEqual(["src/lib/db/scoring.ts", "src/lib/board/busy-board.test.ts"]);
    // Already covered by a directory in scope: nothing added. A bare name with no path: nothing guessed.
    expect(fixScope({ ...failing, bug: { ...failing.bug, scope: ["src/lib/board/"] } })).toEqual(["src/lib/board/"]);
    expect(fixScope(fix)).toEqual(["OverlayServiceTest.kt"]);

    const { ticket } = await seed();
    const card = await requestFix(PROJECT, (await repository().ticketDetail(ticket.id))!, failing);
    const bug = (await repository().ticketDetail(card.id))!;
    expect(bug.fileScope).toContain("src/lib/board/busy-board.test.ts");
    expect(bug.acceptanceCriteria[0]).toContain(`${fix.check} passes`);
  });

  it("raises a new fix once the earlier one for the same failure has merged", async () => {
    const repo = repository();
    const { ticket } = await seed();
    const first = await requestFix(PROJECT, (await repo.ticketDetail(ticket.id))!, fix);
    await repo.updateTicket(first.id, { status: "merged" });

    const again = await requestFix(PROJECT, (await repo.ticketDetail(ticket.id))!, fix);
    expect(again.id).not.toBe(first.id);
  });
});
