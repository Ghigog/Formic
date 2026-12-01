import { afterEach, describe, expect, it, vi } from "vitest";
import type { ColonyApi } from "@/components/colony/colony";

let colonyApi: ColonyApi | null = null;
vi.mock("@/components/colony/colony", async (orig) => ({
  ...(await orig<typeof import("@/components/colony/colony")>()),
  useColony: () => colonyApi,
}));
afterEach(() => {
  colonyApi = null;
});
import { DragDropContext, Droppable } from "@hello-pangea/dnd";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Column } from "./column";
import { EMPTY_VIEW } from "./view";
import { CardEnvContext, EpicGroup, ProblemNotice, type CardExtras } from "./card";
import { renderInDnd } from "@/test/render";
import { makeCard } from "@/test/cards";
import type { BoardCard } from "@/lib/domain/entities";

function renderReview(
  card: BoardCard,
  repo: { noCi?: boolean; autoMerge?: boolean } = {},
  extras: CardExtras = {},
) {
  const env = { epics: new Map(), nextFor: () => null, onAdvance: vi.fn(), ...repo };
  return renderInDnd(
    <CardEnvContext.Provider value={env}>
      <Column id="in_review" cards={[card]} extras={{ [card.id]: extras }} view={EMPTY_VIEW} onViewChange={vi.fn()} onOpen={vi.fn()} />
    </CardEnvContext.Provider>,
  );
}

describe("a card in review", () => {
  it("shows a jade Ready to merge chip once it waits in the merge stage", () => {
    renderReview(makeCard({ status: "review", stage: 7, prNumber: 4 }));
    const chip = screen.getByText("Ready to merge");
    expect(chip.querySelector("span")?.className).toContain("bg-jade");
  });

  it("shows no Ready to merge chip before the merge stage", () => {
    renderReview(makeCard({ status: "review", stage: 6, prNumber: 4 }));
    expect(screen.queryByText("Ready to merge")).toBeNull();
  });

  it("says CI is running only when a pending report says so", () => {
    renderReview(makeCard({ status: "review", stage: 6, prNumber: 4 }), {}, { ci: "pending" });
    expect(screen.getByText("CI running")).toBeTruthy();
  });

  it("does not claim CI is running when it does not know", () => {
    renderReview(makeCard({ status: "review", stage: 6, prNumber: 4 }));
    expect(screen.queryByText("CI running")).toBeNull();
    expect(screen.getByText("CI status unknown")).toBeTruthy();
  });

  it("shows Checks passed and Ready to merge at the merge stage with no CI detail", () => {
    renderReview(makeCard({ status: "review", stage: 7, prNumber: 4 }));
    expect(screen.queryByText("CI running")).toBeNull();
    expect(screen.getByText("Checks passed")).toBeTruthy();
    expect(screen.getByText("Ready to merge")).toBeTruthy();
  });

  it("shows Checks failed when a failing report arrives", () => {
    renderReview(makeCard({ status: "review", stage: 6, prNumber: 4 }), {}, { ci: "failing" });
    expect(screen.getByText("Checks failed")).toBeTruthy();
  });

  it("shows Checks passed and Waiting for review once green before the merge stage", () => {
    renderReview(makeCard({ status: "review", stage: 6, prNumber: 4 }), {}, { ci: "passing" });
    expect(screen.getByText("Checks passed")).toBeTruthy();
    expect(screen.getByText("Waiting for review")).toBeTruthy();
  });

  it("leaves Waiting for review to the reviewer's own chip while it works", () => {
    renderReview(makeCard({ status: "review", stage: 6, prNumber: 4 }), {}, { ci: "passing", reviewState: "Reviewing" });
    expect(screen.queryByText("Waiting for review")).toBeNull();
    expect(screen.getByText("Reviewing")).toBeTruthy();
  });

  it("says a person merges on GitHub when auto-merge is off", () => {
    renderReview(makeCard({ status: "review", stage: 7, prNumber: 4 }), { autoMerge: false });
    expect(screen.getByText("Waiting for you to merge on GitHub")).toBeTruthy();
  });

  it("says there is no CI and that a person merges it, with auto-merge off", () => {
    renderReview(makeCard({ status: "review", stage: 6, prNumber: 4 }), { noCi: true, autoMerge: false });
    expect(screen.queryByText("CI running")).toBeNull();
    expect(screen.getByText("No CI · please merge manually")).toBeTruthy();
  });

  it("says there is no CI and that it is merging, with auto-merge on", () => {
    renderReview(makeCard({ status: "review", stage: 6, prNumber: 4 }), { noCi: true, autoMerge: true });
    expect(screen.getByText("No CI · auto-merging…")).toBeTruthy();
  });

  it("shows why a merge failed", () => {
    renderReview(
      makeCard({
        status: "blocked",
        stalledIn: "in_review",
        stage: 6,
        prNumber: 4,
        blockedReason: "Required review missing.",
      }),
    );
    expect(screen.getByTestId("card-problem").textContent).toContain("Required review missing.");
  });
});

describe("a ticket card's head", () => {
  it("keeps the tags out of the key row and puts them in a wrapping row beneath it", () => {
    const card = makeCard({ status: "merged", stage: 8, prNumber: 4, workType: "user_story", storyPoints: 5 });
    renderReview(card);
    const keyRow = screen.getByText(card.key).parentElement!;
    expect(keyRow.querySelector("[data-type-tag]")).toBeNull();
    expect(keyRow.querySelector("[data-sp]")).toBeNull();
    const tags = screen.getByTestId("card-tags");
    expect(tags.className).toContain("flex-wrap");
    expect(tags.querySelector("[data-type-tag]")).not.toBeNull();
    expect(tags.querySelector("[data-sp]")).not.toBeNull();
    expect(keyRow.nextElementSibling).toBe(tags);
  });

  it("shows no Pull request badge in the head", () => {
    renderReview(makeCard({ status: "review", stage: 6, prNumber: 4 }));
    expect(screen.queryByTitle("Pull request")).toBeNull();
    expect(screen.queryByText("PR #4")).toBeNull();
  });
});

describe("the queen mark", () => {
  it("shows on a card with a Queen and not on one without", () => {
    renderReview(makeCard({ status: "review", stage: 6, prNumber: 4, queen: true }));
    expect(screen.getByLabelText("Queen placed")).toBeTruthy();
  });

  it("is absent without a Queen", () => {
    renderReview(makeCard({ status: "review", stage: 6, prNumber: 4 }));
    expect(screen.queryByLabelText("Queen placed")).toBeNull();
  });

  function withColony(reducedMotion: boolean) {
    const sfx = vi.fn();
    const finish: { run?: () => void } = {};
    HTMLElement.prototype.animate = vi.fn(() => {
      const a = {} as { onfinish: (() => void) | null; cancel: () => void };
      a.cancel = () => {};
      Object.defineProperty(a, "onfinish", { set: (f) => (finish.run = f ?? undefined), get: () => finish.run });
      return a;
    }) as never;
    colonyApi = { sfx, fx: { reducedMotion } } as unknown as ColonyApi;
    return { sfx, finish };
  }

  function reviewTree(card: BoardCard) {
    const env = { epics: new Map(), nextFor: () => null, onAdvance: vi.fn() };
    return (
      <DragDropContext onDragEnd={() => {}}>
        <CardEnvContext.Provider value={env}>
          <Column id="in_review" cards={[card]} extras={{}} view={EMPTY_VIEW} onViewChange={vi.fn()} onOpen={vi.fn()} />
        </CardEnvContext.Provider>
      </DragDropContext>
    );
  }

  it("grows in with a hiss, then a pop, when a Queen is placed on a mounted card", () => {
    const { sfx, finish } = withColony(false);
    const card = makeCard({ status: "review", stage: 6, prNumber: 4 });
    const { rerender } = render(reviewTree(card));
    expect(sfx).not.toHaveBeenCalled();
    rerender(reviewTree({ ...card, queen: true }));
    expect(screen.getByLabelText("Queen placed")).toBeTruthy();
    expect(sfx).toHaveBeenCalledTimes(1);
    expect(sfx).toHaveBeenCalledWith("hiss");
    expect(HTMLElement.prototype.animate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ duration: 600 }));
    finish.run?.();
    expect(sfx).toHaveBeenLastCalledWith("pop");
  });

  it("skips the scale under reduced motion but keeps the sounds", () => {
    const { sfx } = withColony(true);
    const card = makeCard({ status: "review", stage: 6, prNumber: 4 });
    const { rerender } = render(reviewTree(card));
    rerender(reviewTree({ ...card, queen: true }));
    expect(HTMLElement.prototype.animate).not.toHaveBeenCalled();
    expect(sfx.mock.calls.map((c) => c[0])).toEqual(["hiss", "pop"]);
  });

  it("shows a Queen the card loaded with at once and silently", () => {
    const { sfx } = withColony(false);
    render(reviewTree(makeCard({ status: "review", stage: 6, prNumber: 4, queen: true })));
    expect(screen.getByLabelText("Queen placed")).toBeTruthy();
    expect(sfx).not.toHaveBeenCalled();
    expect(HTMLElement.prototype.animate).not.toHaveBeenCalled();
  });
});

describe("a notice on a card", () => {
  function renderTodo(card: BoardCard) {
    const env = { epics: new Map(), nextFor: () => null, onAdvance: vi.fn() };
    return renderInDnd(
      <CardEnvContext.Provider value={env}>
        <Column id="todo" cards={[card]} extras={{}} view={EMPTY_VIEW} onViewChange={vi.fn()} onOpen={vi.fn()} />
      </CardEnvContext.Provider>,
    );
  }

  const SCOPE = "Needs files outside its scope: src/a.ts\nlong detail";

  it("shows a red warning icon and the title only for a failed ticket", () => {
    renderTodo(makeCard({ status: "failed", stalledIn: "todo", blockedReason: "Boom\nstack trace" }));
    const notice = screen.getByTestId("card-notice");
    expect(notice.dataset.severity).toBe("warning");
    expect(notice.className).toContain("text-crimson");
    expect(notice.textContent).toContain("Failed");
    expect(screen.queryByText(/stack trace/)).toBeNull();
  });

  it("shows a gray clock on a muted ground, with no red, for a run that hit the usage limit", () => {
    const { container } = renderTodo(
      makeCard({ status: "failed", stalledIn: "todo", blockedReason: "Usage limit reached\nWorks again at 3pm" }),
    );
    const notice = screen.getByTestId("card-notice");
    expect(notice.dataset.severity).toBe("paused");
    expect(notice.className).toContain("text-muted");
    expect(notice.textContent).toContain("Paused for usage limit");
    expect(screen.getAllByRole("img", { name: /Paused for usage limit/ }).length).toBeGreaterThan(0);
    expect(container.querySelector("svg circle")).not.toBeNull();
    expect(container.innerHTML).not.toContain("crimson");
    expect(container.innerHTML).toContain("bg-nested-muted");
    expect(screen.queryByText("!")).toBeNull();
  });

  it("shows a yellow alert icon and the title only for a ticket paused for authorization", () => {
    renderTodo(makeCard({ status: "blocked", stalledIn: "todo", blockedReason: SCOPE }));
    const notice = screen.getByTestId("card-notice");
    expect(notice.dataset.severity).toBe("alert");
    expect(notice.className).toContain("text-clay");
    expect(notice.textContent).toContain("Needs authorization");
    expect(screen.queryByText(/long detail/)).toBeNull();
  });

  it("shows a plum speech bubble and the question, labelled Question, for a ticket with a question", () => {
    renderTodo(
      makeCard({
        status: "blocked",
        stalledIn: "todo",
        blockedReason: "Question: Which format?\nThe Coder is waiting for your answer.",
      }),
    );
    const notice = screen.getByTestId("card-notice");
    expect(notice.dataset.severity).toBe("question");
    expect(notice.className).toContain("text-plum");
    expect(notice.textContent).toContain("Which format?");
    const badge = screen.getAllByRole("img", { name: "Question: Which format?" });
    expect(badge.length).toBeGreaterThan(0);
    expect(badge[0]!.className).toContain("text-plum");
    expect(screen.queryByText("!")).toBeNull();
    expect(screen.queryByRole("img", { name: /Needs you/ })).toBeNull();
  });

  it("shows neither for a ticket waiting on a dependency", () => {
    renderTodo(makeCard({ status: "waiting", blockedReason: "Waiting on PROT-1" }));
    expect(screen.queryByTestId("card-notice")).toBeNull();
  });
});

describe("a card leaving its column", () => {
  function renderLeaving(direction: "forward" | "back", leavingId?: string) {
    const card = makeCard({ key: "PROT-01", status: "ready" });
    const onAdvance = vi.fn();
    const env = {
      epics: new Map(),
      nextFor: () => "in_progress" as const,
      onAdvance,
      leaving: { id: leavingId ?? card.id, direction },
    };
    renderInDnd(
      <CardEnvContext.Provider value={env}>
        <Column id="todo" cards={[card]} extras={{}} view={EMPTY_VIEW} onViewChange={vi.fn()} onOpen={vi.fn()} />
      </CardEnvContext.Provider>,
    );
    return { onAdvance, arrow: screen.getByRole("button", { name: /^Move PROT-01/ }) };
  }

  it("slides right and fades going forward, left going back, on the inner wrapper", () => {
    const { arrow } = renderLeaving("forward");
    const li = arrow.closest("li")!;
    expect(li.firstElementChild).toHaveClass("translate-x-full", "opacity-0");
    expect(li).not.toHaveClass("translate-x-full");
  });

  it("slides left going back", () => {
    const { arrow } = renderLeaving("back");
    expect(arrow.closest("li")!.firstElementChild).toHaveClass("-translate-x-full");
  });

  it("ignores its arrow while leaving", () => {
    const { arrow, onAdvance } = renderLeaving("forward");
    fireEvent.click(arrow);
    expect(onAdvance).not.toHaveBeenCalled();
  });

  it("stays put when another card is the one leaving", () => {
    const { arrow, onAdvance } = renderLeaving("forward", "other");
    expect(arrow.closest("li")!.firstElementChild).not.toHaveClass("opacity-0");
    fireEvent.click(arrow);
    expect(onAdvance).toHaveBeenCalledOnce();
  });
});

describe("a queued card", () => {
  function renderQueued(card: BoardCard) {
    const env = { epics: new Map(), nextFor: () => null, onAdvance: vi.fn(), queuedBehind: () => null };
    return renderInDnd(
      <CardEnvContext.Provider value={env}>
        <Column id="in_progress" cards={[card]} extras={{}} view={EMPTY_VIEW} onViewChange={vi.fn()} onOpen={vi.fn()} />
      </CardEnvContext.Provider>,
    );
  }

  it("names what it waits on from the server, even when nothing on this board holds it", () => {
    const reason = "Waiting for HER-1 on @alice's board, which is writing the same files. It starts on its own then.";
    const { container } = renderQueued(makeCard({ status: "queued", blockedReason: reason }));
    expect(container.querySelector("[data-queue]")?.getAttribute("aria-label")).toBe(reason);
  });
});

describe("a card whose move is pending", () => {
  it("hovers lifted, tilted and marked pending", () => {
    const card = makeCard({ key: "PROT-01", status: "ready" });
    const env = { epics: new Map(), nextFor: () => null, onAdvance: vi.fn(), pending: new Set([card.id]) };
    renderInDnd(
      <CardEnvContext.Provider value={env}>
        <Column id="todo" cards={[card]} extras={{}} view={EMPTY_VIEW} onViewChange={vi.fn()} onOpen={vi.fn()} />
      </CardEnvContext.Provider>,
    );
    const el = document.querySelector("li")!.firstElementChild!;
    expect(el).toHaveAttribute("data-pending");
    expect(el).toHaveClass("scale-[1.02]", "rotate-[-1deg]");
    expect(el).toHaveClass("motion-reduce:scale-100", "motion-reduce:rotate-0");
  });
});

describe("dragging a card", () => {
  function handle(pending: boolean) {
    const card = makeCard({ key: "PROT-02", status: "ready" });
    const env = { epics: new Map(), nextFor: () => null, onAdvance: vi.fn(), pending: new Set(pending ? [card.id] : []) };
    renderInDnd(
      <CardEnvContext.Provider value={env}>
        <Column id="todo" cards={[card]} extras={{}} view={EMPTY_VIEW} onViewChange={vi.fn()} onOpen={vi.fn()} />
      </CardEnvContext.Provider>,
    );
    return document.querySelector("li")!;
  }

  it("is locked while the move is pending", () => {
    const li = handle(true);
    expect(li.getAttribute("data-rfd-drag-handle-draggable-id")).toBeNull();
    expect(li).not.toHaveClass("cursor-grab");
  });

  it("works as before when nothing is pending", () => {
    const li = handle(false);
    expect(li.getAttribute("data-rfd-drag-handle-draggable-id")).not.toBeNull();
    expect(li).toHaveClass("cursor-grab");
  });
});

describe("a card's footer arrows", () => {
  function renderTodo(mobile: boolean, returnTo: "backlog" | null = "backlog") {
    const card = makeCard({ key: "PROT-02", status: "ready" });
    const env = {
      epics: new Map(),
      nextFor: () => "in_progress" as const,
      returnFor: () => returnTo,
      mobile,
      onAdvance: vi.fn(),
    };
    renderInDnd(
      <CardEnvContext.Provider value={env}>
        <Column id="todo" cards={[card]} extras={{}} view={EMPTY_VIEW} onViewChange={vi.fn()} onOpen={vi.fn()} />
      </CardEnvContext.Provider>,
    );
    return env;
  }

  it("puts the return arrow at the bottom left and the advance arrow at the bottom right on a phone", () => {
    renderTodo(true);
    const back = screen.getByRole("button", { name: "Return PROT-02 to Backlog" });
    const next = screen.getByRole("button", { name: "Move PROT-02 to In Progress" });
    expect(back.parentElement).toBe(next.parentElement);
    expect(back.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(back.parentElement).not.toHaveClass("min-h-[18px]");
  });

  it("shows only the arrows that apply", () => {
    renderTodo(true, null);
    expect(screen.queryByRole("button", { name: /^Return/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Move/ })).toBeInTheDocument();
  });

  it("keeps the advance arrow in the head on a wide screen, with no return arrow", () => {
    renderTodo(false);
    expect(screen.queryByRole("button", { name: /^Return/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Move/ }).parentElement).toHaveClass("min-h-[18px]");
  });
});

describe("a card's scout badge", () => {
  function renderRunning(partial: Partial<BoardCard>) {
    const card = makeCard({ status: "running", stage: 3, ...partial });
    const env = { epics: new Map(), nextFor: () => null, onAdvance: vi.fn() };
    return renderInDnd(
      <CardEnvContext.Provider value={env}>
        <Column id="in_progress" cards={[card]} extras={{}} view={EMPTY_VIEW} onViewChange={vi.fn()} onOpen={vi.fn()} />
      </CardEnvContext.Provider>,
    );
  }

  it("shows the count beside an ant, not the words 'scouts out'", () => {
    renderRunning({ scouts: 1, scoutPick: null });
    const tags = screen.getByTestId("card-tags");
    expect(tags.querySelector("[data-scouts]")?.textContent).toBe("1");
    expect(tags.querySelector("canvas[data-testid='scout-ant']")).not.toBeNull();
    expect(screen.getByLabelText("1 scout out")).toBeTruthy();
    expect(tags.textContent).not.toContain("scouts out");
  });

  it("shows no ant without scouts", () => {
    renderRunning({ scouts: 0 });
    expect(screen.queryByTestId("scout-ant")).toBeNull();
  });
});

describe("a card's tokens in its column", () => {
  const renderIn = (card: BoardCard) =>
    renderInDnd(<Column id="todo" cards={[card]} extras={{}} view={EMPTY_VIEW} onViewChange={vi.fn()} onOpen={vi.fn()} />);
  const enteredAt = "2026-03-05T14:30:00Z";

  it("reads the compact total in the meta line", () => {
    renderIn(makeCard({ status: "ready", enteredAt, columnTokens: { tokensIn: 100_000, tokensOut: 20_000, unreported: false } }));
    const el = screen.getByText("120k tokens");
    expect(el.className).toContain("text-[10px]");
    expect(el.getAttribute("title")).toBeNull();
  });

  it("shows an Epic's tokens on its face", () => {
    renderIn(makeCard({ kind: "epic", size: null, columnTokens: { tokensIn: 150_000, tokensOut: 32_400, unreported: false } }));
    expect(screen.getByText("182.4k tokens")).toBeTruthy();
  });

  it("says when some work reported no tokens", () => {
    renderIn(makeCard({ status: "ready", enteredAt, columnTokens: { tokensIn: 5, tokensOut: 5, unreported: true } }));
    expect(screen.getByText("10 tokens").getAttribute("title")).toBe("Some work here reported no tokens");
  });

  it("shows nothing at zero", () => {
    renderIn(makeCard({ status: "ready", enteredAt, columnTokens: { tokensIn: 0, tokensOut: 0, unreported: true } }));
    expect(screen.queryByText(/tokens/)).toBeNull();
  });
});

describe("a card's entry time", () => {
  const enteredAt = "2026-03-05T14:30:00Z";
  const renderIn = (id: "todo" | "done", card: BoardCard) =>
    renderInDnd(<Column id={id} cards={[card]} extras={{}} view={EMPTY_VIEW} onViewChange={vi.fn()} onOpen={vi.fn()} />);
  const short = new Date(enteredAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

  it("shows the date and time, labelled as done, in Done", () => {
    renderIn("done", makeCard({ status: "merged", enteredAt }));
    expect(document.querySelector("time")?.textContent).toBe(`Done ${short}`);
  });

  it("wraps between its parts, keeping each whole", () => {
    renderIn("done", makeCard({ status: "merged", enteredAt }));
    const time = document.querySelector("time")!;
    expect(time.className).not.toContain("whitespace-nowrap");
    expect([...time.children].every((p) => p.className.includes("whitespace-nowrap"))).toBe(true);
    expect(time.children.length).toBeGreaterThan(1);
  });

  it("holds the full timestamp in the title", () => {
    renderIn("todo", makeCard({ status: "ready", enteredAt }));
    const el = document.querySelector("time")!;
    expect(el.getAttribute("title")).toBe(new Date(enteredAt).toLocaleString("en-US", { dateStyle: "full", timeStyle: "long" }));
  });

  describe("time in the column", () => {
    afterEach(() => vi.useRealTimers());
    const at = (agoMs: number) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-03-05T14:30:00Z").getTime() + agoMs);
      return new Date("2026-03-05T14:30:00Z").toISOString();
    };

    it("follows the date outside Done", async () => {
      const entered = at(125 * 60_000);
      const { container } = renderIn("todo", makeCard({ status: "ready", enteredAt: entered }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(container.querySelector("time")?.textContent).toBe(`${short} 2h 5m`);
    });

    it("reads <1m for under a minute", async () => {
      const entered = at(10_000);
      const { container } = renderIn("todo", makeCard({ status: "ready", enteredAt: entered }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(container.querySelector("time")?.textContent).toBe(`${short} <1m`);
    });

    it("is left out of Done", async () => {
      const entered = at(125 * 60_000);
      const { container } = renderIn("done", makeCard({ status: "merged", enteredAt: entered }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(container.querySelector("time")?.textContent).toBe(`Done ${short}`);
    });
  });

  it("shows nothing before it has entered", () => {
    const { container } = renderIn("todo", makeCard({ status: "ready", enteredAt: null }));
    expect(container.querySelector("time")).toBeNull();
  });
});

describe("the agent timer in the footer", () => {
  afterEach(() => vi.useRealTimers());
  const TIMER = "[title='Time the agent has been working on this']";
  const enteredAt = "2026-03-05T14:30:00Z";
  const now = new Date(enteredAt).getTime() + 14 * 60_000 + 40_000;
  const env = { epics: new Map(), nextFor: () => null, onAdvance: vi.fn() };
  async function renderCol(id: "in_progress" | "in_review" | "todo", card: BoardCard, extras: CardExtras = {}) {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const out = renderInDnd(
      <CardEnvContext.Provider value={env}>
        <Column id={id} cards={[card]} extras={{ [card.id]: extras }} view={EMPTY_VIEW} onViewChange={vi.fn()} onOpen={vi.fn()} />
      </CardEnvContext.Provider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    return out;
  }
  const since = new Date(now - 14 * 60_000 - 40_000).toISOString();

  it("replaces the in-column duration on a running card, with no second timer", async () => {
    const { container } = await renderCol(
      "in_progress",
      makeCard({ status: "running", stage: 3, enteredAt, agentRole: "coder", workingSince: since }),
    );
    expect(container.querySelectorAll(TIMER)).toHaveLength(1);
    const footer = container.querySelector("time")!;
    expect(footer.querySelector(TIMER)?.textContent).toMatch(/^14:4\d$/);
    expect(footer.textContent).not.toContain("14m");
  });

  it("shows one timer on a review card, in the footer", async () => {
    const { container } = await renderCol(
      "in_review",
      makeCard({ status: "review", enteredAt, agentRole: "reviewer", workingSince: since }),
    );
    expect(container.querySelectorAll(TIMER)).toHaveLength(1);
    expect(container.querySelector("time")!.querySelector(TIMER)).not.toBeNull();
    expect(container.querySelector("time")!.textContent).not.toContain("14m");
  });

  it("shows the timer alone when the card has no entry time", async () => {
    const { container } = await renderCol(
      "in_progress",
      makeCard({ status: "running", stage: 3, enteredAt: null, agentRole: "coder", workingSince: since }),
    );
    expect(container.querySelectorAll(TIMER)).toHaveLength(1);
  });

  it("keeps the in-column duration on a card with no agent", async () => {
    const { container } = await renderCol("todo", makeCard({ status: "ready", enteredAt }));
    expect(container.querySelector("time")?.textContent).toMatch(/14m$/);
    expect(container.querySelector(TIMER)).toBeNull();
  });
});

describe("a bug's tag on the board", () => {
  const renderIn = (id: "in_progress" | "done", card: BoardCard) =>
    renderInDnd(
      <CardEnvContext.Provider value={{ epics: new Map(), nextFor: () => null, onAdvance: vi.fn() }}>
        <Column id={id} cards={[card]} extras={{}} view={EMPTY_VIEW} onViewChange={vi.fn()} onOpen={vi.fn()} />
      </CardEnvContext.Provider>,
    );

  it("keeps Bug · Critical on a critical bug in progress", () => {
    renderIn("in_progress", makeCard({ status: "running", workType: "bug", bugSeverity: "critical" }));
    expect(screen.getByText("Bug · Critical")).toBeTruthy();
    expect(screen.queryByText("Squashed")).toBeNull();
  });

  it("says Squashed on a merged high bug", () => {
    renderIn("done", makeCard({ status: "merged", workType: "bug", bugSeverity: "high" }));
    expect(screen.getByText("Squashed")).toBeTruthy();
  });
});

describe("a child ticket row in an epic's To Do group", () => {
  function renderGroup(child: BoardCard, env: Partial<import("./card").CardEnv> = {}) {
    const onAdvance = vi.fn();
    const onOpen = vi.fn();
    const full = { epics: new Map(), nextFor: () => "in_progress" as const, onAdvance, ...env };
    renderInDnd(
      <CardEnvContext.Provider value={full}>
        <Droppable droppableId="todo">
          {(p) => (
            <ul ref={p.innerRef} {...p.droppableProps}>
          <EpicGroup
            epic={makeCard({ id: "e1", key: "EPIC-138" })}
            tickets={[child]}
            column="todo"
            index={0}
            extras={{}}
            collapsed={false}
            onToggle={vi.fn()}
            onOpen={onOpen}
          />
            </ul>
          )}
        </Droppable>
      </CardEnvContext.Provider>,
    );
    return { onAdvance, onOpen };
  }
  const child = () => makeCard({ id: "c1", key: "EPIC-138-T3", title: "A very long ticket title", storyPoints: 5 });

  it("shows the key unwrapped and the title clamped to two lines", () => {
    renderGroup(child());
    expect(screen.getByText("EPIC-138-T3").className).toContain("whitespace-nowrap");
    expect(screen.getByText("A very long ticket title").className).toContain("line-clamp-2");
    expect(screen.getByText("5 SP")).toBeTruthy();
  });

  it("fits a narrow card: the group clips sideways and the row and its chips shrink and wrap", () => {
    renderGroup(child());
    const row = document.querySelector('[data-tid="c1"]')!;
    expect(row.className).toContain("min-w-0");
    expect(row.firstElementChild!.className).toContain("flex-wrap");
    expect(row.closest(".scroll-area")!.className).toContain("overflow-x-hidden");
  });

  it("shows the advance arrow without mobile and moves the ticket without opening it", () => {
    const { onAdvance, onOpen } = renderGroup(child());
    fireEvent.click(screen.getByLabelText(/^Move EPIC-138-T3 to/));
    expect(onAdvance).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
  });
});

describe("a problem notice", () => {
  const long = makeCard({
    status: "failed",
    stalledIn: "todo",
    blockedReason: `Something broke. ${"A long detail. ".repeat(30)}`,
  });

  it("starts folded to the lead, and the header unfolds and folds the text", () => {
    render(<ProblemNotice card={long} onOpenChat={vi.fn()} />);
    const header = screen.getByRole("button", { name: /This needs you/ });
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/Something broke/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/Something broke/)).toBeTruthy();
    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/Something broke/)).toBeNull();
  });

  it("titles a question 'Question' and keeps the chat button inside", () => {
    const onOpenChat = vi.fn();
    render(<ProblemNotice card={{ ...long, blockedReason: "Question: Which one?\nThe agent is waiting." }} onOpenChat={onOpenChat} />);
    expect(screen.queryByRole("button", { name: "Answer in the chat" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Question/ }));
    fireEvent.click(screen.getByRole("button", { name: "Answer in the chat" }));
    expect(onOpenChat).toHaveBeenCalled();
  });

  it("clamps a long text to three lines and toggles the rest", () => {
    render(<ProblemNotice card={long} />);
    fireEvent.click(screen.getByRole("button", { name: /This needs you/ }));
    const text = screen.getByText(/Something broke/).closest("p")!;
    expect(text.className).toContain("line-clamp-3");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(text.className).not.toContain("line-clamp-3");
    // Opened, it scrolls inside itself, so the drawer below it stays reachable.
    expect(text.className).toContain("overflow-y-auto");
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(text.className).toContain("line-clamp-3");
  });

  it("has no toggle on a short text", () => {
    render(<ProblemNotice card={{ ...long, blockedReason: "Short." }} />);
    fireEvent.click(screen.getByRole("button", { name: /This needs you/ }));
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });
});

describe("an epic in the backlog", () => {
  it("shows its stage caption but no stage count tag or stage pips", () => {
    const card = makeCard({ kind: "epic", size: null, stage: 2 });
    const env = { epics: new Map(), nextFor: () => null, onAdvance: vi.fn() };
    renderInDnd(
      <CardEnvContext.Provider value={env}>
        <Column id="backlog" cards={[card]} extras={{ [card.id]: { stageLabel: "PRD draft" } }} view={EMPTY_VIEW} onViewChange={vi.fn()} onOpen={vi.fn()} />
      </CardEnvContext.Provider>,
    );
    expect(screen.getByText("PRD draft")).toBeTruthy();
    expect(screen.queryByText(/\d\/8/)).toBeNull();
    const shell = screen.getByText("PRD draft").parentElement!;
    expect(shell.querySelector(".oct.size-3")).toBeNull();
  });
});

describe("an Epic that waits for another Epic", () => {
  function renderWaiting(waitedOn: Partial<BoardCard>) {
    const first = makeCard({ kind: "epic", key: "EPIC-95", size: null, childCount: 2, doneCount: 1, ...waitedOn });
    const second = makeCard({ kind: "epic", key: "EPIC-96", size: null, waitsFor: [first.id] });
    const env = { epics: new Map([[first.id, first], [second.id, second]]), nextFor: () => null, onAdvance: vi.fn() };
    renderInDnd(
      <CardEnvContext.Provider value={env}>
        <Column id="backlog" cards={[second]} extras={{}} view={EMPTY_VIEW} onViewChange={vi.fn()} onOpen={vi.fn()} />
      </CardEnvContext.Provider>,
    );
  }

  it("says who it waits for, until that Epic is done", () => {
    renderWaiting({});
    expect(screen.getByText("Waits for EPIC-95")).toBeTruthy();
  });

  it("drops the line once that Epic is done", () => {
    renderWaiting({ doneCount: 2 });
    expect(screen.queryByText(/Waits for/)).toBeNull();
  });
});

describe("shared-files flag on a card", () => {
  function renderTodo(card: BoardCard, extras: CardExtras) {
    const env = { epics: new Map(), nextFor: () => null, onAdvance: vi.fn() };
    return renderInDnd(
      <CardEnvContext.Provider value={env}>
        <Column id="todo" cards={[card]} extras={{ [card.id]: extras }} view={EMPTY_VIEW} onViewChange={vi.fn()} onOpen={vi.fn()} />
      </CardEnvContext.Provider>,
    );
  }
  const clashes = [{ key: "EPIC-119-T3", paths: ["src/a"] }];

  it("shows the clay alert mark and 'Shares files with' the sibling", () => {
    renderTodo(makeCard({ status: "ready" }), { scopeClashes: clashes });
    const line = screen.getByTestId("card-clash");
    expect(line.textContent).toBe("?Shares files with EPIC-119-T3");
    expect(line.className).toContain("text-clay");
  });

  it("shows nothing without a clash", () => {
    renderTodo(makeCard({ status: "ready" }), {});
    expect(screen.queryByTestId("card-clash")).toBeNull();
  });

  it("keeps a stalled notice before the flag", () => {
    renderTodo(
      makeCard({ status: "failed", stalledIn: "todo", blockedReason: "Boom\nlog" }),
      { scopeClashes: clashes },
    );
    const notice = screen.getByTestId("card-notice");
    const clash = screen.getByTestId("card-clash");
    expect(notice.compareDocumentPosition(clash) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
