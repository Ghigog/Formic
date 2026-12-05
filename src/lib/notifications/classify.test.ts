import { describe, expect, it } from "vitest";
import type { FormicEvent } from "@/lib/domain/events";
import { classifyEvent } from "./classify";
import { questionReason } from "@/lib/domain/question";

const ctx = { cardKey: "T-5", cardTitle: "Add login", boardName: "Formic" };
const status = (s: string, kind: "ticket" | "epic" = "ticket", blockedReason: string | null = null) =>
  ({ type: "card.status", cardId: "c", kind, status: s, stalledIn: null, stage: 3, blockedReason }) as FormicEvent;

describe("classifyEvent", () => {
  it("says which ticket moved to which column", () => {
    const n = classifyEvent(status("review"), ctx);
    expect(n?.kind).toBe("ticketMoved");
    expect(n?.body).toBe("T-5 on Formic moved to In Review");
  });

  it("says an Epic completed when it reaches Done", () => {
    const n = classifyEvent(status("merged", "epic"), { ...ctx, cardKey: "E-1", cardTitle: "Login" });
    expect(n?.kind).toBe("epicCompleted");
    expect(n?.body).toContain("Login");
  });

  it("names the PM when it escalates a question", () => {
    const reason = questionReason("The PM", [{ question: "Keep the swipe?", why: "", proposal: "", because: "" }]);
    const n = classifyEvent(
      { type: "card.status", cardId: "t", kind: "ticket", status: "blocked", stalledIn: "in_review", stage: 4, blockedReason: reason },
      { cardKey: "T-5", cardTitle: "Swipe", boardName: "Formic" },
    );
    expect(n?.title).toBe("The PM has a question about T-5 on Formic");
  });

  it("tells the person an agent has a question, on an Epic too, with the question itself", () => {
    const reason = questionReason("The Product Agent", [{ question: "Silver bell first?", why: "", proposal: "", because: "" }]);
    const n = classifyEvent(status("blocked", "epic", reason), { ...ctx, cardKey: "EPIC-3" });
    expect(n).toMatchObject({ kind: "needsAttention", title: "The Product Agent has a question about EPIC-3 on Formic", body: "Silver bell first?" });
  });

  it("does not notify for an Epic still moving", () => {
    expect(classifyEvent(status("ready", "epic"), ctx)).toBeNull();
  });

  it("flags a failed or blocked ticket as needing attention, not as moved", () => {
    expect(classifyEvent(status("failed"), ctx)?.kind).toBe("needsAttention");
    expect(classifyEvent(status("blocked", "ticket", "Needs a key"), ctx)?.body).toBe("Needs a key");
  });

  it("flags an exhausted budget as needing attention", () => {
    const e = { type: "budget.exhausted", scope: "run", id: "r", detail: "Out of budget" } as FormicEvent;
    expect(classifyEvent(e, ctx)?.kind).toBe("needsAttention");
  });

  it("ignores events that are not worth a push", () => {
    expect(classifyEvent({ type: "runner.ready" }, ctx)).toBeNull();
  });
});

describe("classifyEvent: run.stuck", () => {
  it("tells the person the run was restarted and what it was last doing", () => {
    expect(
      classifyEvent(
        { type: "run.stuck", ticketId: "t1", agent: "Coder Agent", step: "Running the tests" },
        { cardKey: "T-5", cardTitle: "Export", boardName: "Acme" },
      ),
    ).toEqual({
      kind: "needsAttention",
      title: "T-5 on Acme went quiet",
      body: "No new commits for 30 minutes, so the Coder Agent was restarted. It was last: Running the tests",
      url: "/",
    });
  });
});
