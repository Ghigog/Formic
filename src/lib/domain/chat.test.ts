import { describe, expect, it } from "vitest";

import { inTheirWords, kindOf, noticeEvent, queuedBatch, threadOrder, wordsInTurn } from "./chat";

type M = { id: string; role: "user" | "assistant"; speaker?: string; kind?: string; createdAt?: string };

const at = (s: number) => new Date(Date.UTC(2026, 10, 21, 12, 0, s)).toISOString();
const person = (id: string, s = 0): M => ({ id, role: "user", createdAt: at(s) });
const pm = (id: string, s = 0): M => ({ id, role: "assistant", speaker: "assistant", createdAt: at(s) });
const guest = (id: string, s = 0): M => ({ id, role: "assistant", speaker: "reviewer", createdAt: at(s) });
const notice = (id: string, s = 0): M => ({ id, role: "assistant", kind: "notice", createdAt: at(s) });
const ids = (ms: M[]) => threadOrder(ms).map((m) => m.id);

describe("kindOf", () => {
  it("keeps a stored kind and works out one for an older message", () => {
    expect(kindOf({ role: "assistant", kind: "notice" })).toBe("notice");
    expect(kindOf({ role: "user" })).toBe("person");
    expect(kindOf({ role: "assistant", speaker: "assistant" })).toBe("pm");
    expect(kindOf({ role: "assistant", speaker: "sentinel:qa" })).toBe("guest");
    expect(kindOf({ role: "assistant", kind: "nonsense" })).toBe("pm");
  });
});

describe("noticeEvent", () => {
  it("frames a notice as the board's event", () => {
    expect(noticeEvent(" EPIC-122-T3 added \n")).toBe("[Board: EPIC-122-T3 added]");
  });
});

describe("threadOrder", () => {
  it("keeps the written order when nothing splits a question from its answer", () => {
    expect(ids([notice("n0"), person("q"), pm("r"), notice("n1")])).toEqual(["n0", "q", "r", "n1"]);
  });

  it("moves a notice that landed between a question and its reply above the question", () => {
    expect(ids([person("q"), notice("n"), pm("r", 1)])).toEqual(["n", "q", "r"]);
  });

  it("keeps every queued reply under its question, with notices between them moved up", () => {
    expect(ids([person("q"), pm("r1"), notice("n"), guest("r2", 2)])).toEqual(["n", "q", "r1", "r2"]);
  });

  it("leaves a notice after the last reply where it is", () => {
    expect(ids([person("q1"), pm("r1"), notice("n"), person("q2", 5), pm("r2", 5)])).toEqual(["q1", "r1", "n", "q2", "r2"]);
  });

  it("leaves a reply Formic started later on its own after the notice that woke it", () => {
    expect(ids([person("q"), pm("r"), notice("n", 120), pm("woken", 121)])).toEqual(["q", "r", "n", "woken"]);
  });

  it("keeps notices with no question before them in place", () => {
    expect(ids([notice("n1"), notice("n2"), pm("r")])).toEqual(["n1", "n2", "r"]);
  });
});

describe("queuedBatch", () => {
  type Q = M & { status: "done" | "pending" | "failed" };
  const done = (m: M): Q => ({ ...m, status: "done" });
  const waiting = (m: M): Q => ({ ...m, status: "pending" });

  it("answers a burst of messages with the last reply queued for it", () => {
    const batch = queuedBatch([
      done(person("p1")), done(pm("r1")),
      done(person("p2")), waiting(pm("r2")),
      done(person("p3")), done(notice("n1")), waiting(pm("r3")),
      done(person("p4")), waiting(pm("r4")),
    ]);
    expect(batch).toEqual({ answer: "r4", drop: ["r2", "r3"] });
  });

  it("keeps a guest's turn and two replies to one message in order", () => {
    expect(queuedBatch([done(person("p1")), waiting(pm("r1")), waiting(guest("g1")), done(person("p2")), waiting(pm("r2"))]))
      .toEqual({ answer: "r1", drop: [] });
    expect(queuedBatch([done(person("p1")), waiting(pm("r1")), waiting(pm("r2"))])).toEqual({ answer: "r1", drop: [] });
  });

  it("has nothing to batch when no PM reply is first in the queue", () => {
    expect(queuedBatch([done(person("p1")), done(pm("r1"))])).toBeNull();
    expect(queuedBatch([done(person("p1")), waiting(guest("g1")), waiting(pm("r1"))])).toBeNull();
  });
});

describe("the person's words reach the spec", () => {
  type W = M & { status: "done" | "pending" | "failed"; content: string };
  const said = (m: M, content: string, status: W["status"] = "done"): W => ({ ...m, content, status });

  it("reads what the person wrote since the PM last answered", () => {
    const words = wordsInTurn([
      said(person("p1"), "old idea"), said(pm("r1"), "noted"),
      said(person("p2"), "export as CSV"), said(notice("n1"), "a card moved"), said(person("p3"), "  and keep the dates  "),
      said(pm("r2"), "", "pending"),
    ]);
    expect(words).toEqual(["export as CSV", "and keep the dates"]);
    expect(wordsInTurn([said(person("p1"), "hi"), said(pm("r1"), "hello")])).toEqual([]);
  });

  it("quotes them beneath the PM's request unless it already holds them", () => {
    expect(inTheirWords("Add CSV export", ["export as CSV", "and keep\nthe dates"])).toBe(
      "Add CSV export\n\nIn the person's words:\n> export as CSV\n>\n> and keep\n> the dates",
    );
    expect(inTheirWords("export as CSV", ["export as CSV"])).toBe("export as CSV");
  });
});
