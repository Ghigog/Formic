import { describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Column, columnCount } from "./column";
import { EMPTY_VIEW, type ColumnView } from "./view";
import { CardEnvContext } from "./card";
import { renderInDnd } from "@/test/render";
import { makeCard, makeEpicWithChildren } from "@/test/cards";

const droppableProps = vi.hoisted(() => ({ disabled: [] as Array<boolean | undefined> }));
vi.mock("@hello-pangea/dnd", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@hello-pangea/dnd")>();
  return {
    ...mod,
    Droppable: (props: React.ComponentProps<typeof mod.Droppable>) => {
      droppableProps.disabled.push(props.isDropDisabled);
      return <mod.Droppable {...props} />;
    },
  };
});

const noop = vi.fn();

function column(
  id: Parameters<typeof Column>[0]["id"],
  cards = [makeCard()],
  view: ColumnView = EMPTY_VIEW,
  fold?: "auto" | "manual",
  onUnfold = noop,
) {
  const epics = new Map(cards.filter((c) => c.kind === "epic").map((c) => [c.id, c]));
  const env = { epics, nextFor: () => null, onAdvance: noop };
  return renderInDnd(
    <CardEnvContext.Provider value={env}>
      <Column id={id} cards={cards} extras={{}} view={view} onViewChange={noop} onOpen={noop} fold={fold} onUnfold={onUnfold} />
    </CardEnvContext.Provider>,
  );
}

describe("columnCount", () => {
  /*
   * The count is work items, not render nodes. An epic that has absorbed its
   * tickets into an accordion counts as those tickets — the accordion is one
   * card on screen but four things to do — while an epic whose tickets are
   * elsewhere counts as itself.
   */
  it("counts an epic's absorbed tickets, not the accordion", () => {
    const cards = makeEpicWithChildren({}, [{}, {}, {}, {}]);
    expect(columnCount(cards, "todo")).toBe(4);
  });

  it("counts a childless epic as one item", () => {
    const epic = makeCard({ kind: "epic", size: null });
    const idea = makeCard();
    expect(columnCount([epic, idea], "backlog")).toBe(2);
  });

  it("does not group where the design shows cards standing alone", () => {
    const cards = makeEpicWithChildren({}, [{}, {}]);
    expect(columnCount(cards, "in_progress")).toBe(3);
  });
});

describe("Column", () => {
  it("names itself for assistive technology", () => {
    column("in_review");
    expect(screen.getByRole("region", { name: "In Review" })).toBeInTheDocument();
  });

  it("gives every rendered card its own drag handle", () => {
    const { container } = column("backlog", [makeCard(), makeCard(), makeCard()]);
    expect(container.querySelectorAll("[data-rfd-draggable-id]")).toHaveLength(3);
  });

  it("zero-pads the header count", () => {
    column("backlog", [makeCard(), makeCard()]);
    expect(screen.getByTitle("2 cards")).toHaveTextContent("02");
  });

  it("shows only the stage name and count in the header, no subtitle", () => {
    column("backlog", [makeCard(), makeCard()]);
    expect(screen.getByRole("region", { name: "Backlog" })).toBeInTheDocument();
    expect(screen.getByTitle("2 cards")).toHaveTextContent("02");
    expect(screen.queryByText("Ideation")).toBeNull();
  });

  it("says so plainly when there is nothing here", () => {
    column("done", []);
    expect(screen.getByText("Nothing here.")).toBeInTheDocument();
  });

  it("breathes on In Progress, and nowhere else", () => {
    const { container, unmount } = column("in_progress");
    expect(container.querySelector("header .pulse-dot, .pulse-dot")).not.toBeNull();
    unmount();

    const quiet = column("todo");
    expect(quiet.container.querySelector(".pulse-dot")).toBeNull();
  });

  it("folds an epic's tickets into its accordion in To Do", () => {
    const [epic, ...kids] = makeEpicWithChildren({ title: "Agentic loop" }, [
      { title: "E2B sandbox service" },
      { title: "Coder Agent loop" },
    ]);
    const { container } = column("todo", [epic!, ...kids]);

    const groups = container.querySelectorAll("ul > li");
    expect(groups).toHaveLength(1);

    const group = within(groups[0] as HTMLElement);
    expect(group.getByText("Agentic loop")).toBeInTheDocument();
    expect(group.getByText("E2B sandbox service")).toBeInTheDocument();
    expect(group.getByText("Coder Agent loop")).toBeInTheDocument();
  });

  it("makes the epic header the Queen drop target and marks a placed Queen", () => {
    const [epic, ...kids] = makeEpicWithChildren({ queen: true }, [{}, {}]);
    const { container } = column("todo", [epic!, ...kids]);
    const header = container.querySelector(`[data-tid="${epic!.id}"]`)!;
    expect(within(header as HTMLElement).getByLabelText("Queen placed")).toBeInTheDocument();
    // The child tickets sit outside the header, with ids of their own.
    expect(header.querySelector(`[data-tid="${kids[0]!.id}"]`)).toBeNull();
  });

  it("leaves tickets standing alone where the column does not group", () => {
    const [epic, ...kids] = makeEpicWithChildren({}, [{}, {}]);
    const { container } = column("in_progress", [epic!, ...kids]);
    expect(container.querySelectorAll("ul > li")).toHaveLength(3);
  });

  /*
   * Collapsing has to renumber the drag indices, which must run 0..n-1 over
   * exactly what is rendered or @hello-pangea/dnd drops cards in the wrong
   * place. Asserting on the rendered indices is the cheapest way to catch a
   * regression that would otherwise only show up mid-drag.
   */
  it("hands out contiguous drag indices across an expanded accordion", () => {
    const [epic, ...kids] = makeEpicWithChildren({}, [{}, {}, {}]);
    const { container } = column("todo", [epic!, ...kids]);

    const ids = [...container.querySelectorAll("[data-rfd-draggable-id]")];
    expect(ids).toHaveLength(4);
  });

  it("renumbers when an accordion collapses", async () => {
    const user = userEvent.setup();
    const [epic, ...kids] = makeEpicWithChildren({}, [{}, {}, {}]);
    const { container } = column("todo", [epic!, ...kids]);

    await user.click(screen.getByRole("button", { name: "Collapse child tickets" }));

    expect(container.querySelectorAll("[data-rfd-draggable-id]")).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Expand child tickets" }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("labels a ticket of a bug Epic as a bug, and as squashed once merged", () => {
    const [epic, todo, done] = makeEpicWithChildren({ title: "Fix the flickering board", workType: "bug" }, [
      { title: "Stop the repaint", status: "ready" },
      { title: "Cache the layout", status: "merged" },
    ]);
    const { unmount } = column("todo", [epic!, todo!]);
    expect(screen.getByText("Bug")).toBeInTheDocument();
    unmount();

    column("done", [epic!, done!]);
    expect(screen.queryByText("Bug")).toBeNull();
    expect(screen.getByText("Squashed")).toBeInTheDocument();
  });

  it("labels a spike card SPIKE, and not as a bug; an ordinary card gets no SPIKE", () => {
    column("backlog", [
      makeCard({ title: "How does the merge queue handle conflicts?", workType: "spike" }),
      makeCard({ title: "Add CSV export" }),
    ]);
    expect(screen.getAllByText("Spike")).toHaveLength(1);
    expect(screen.queryByText("Bug")).toBeNull();
  });

  it("marks the bug and spike badges with their own icons", () => {
    const { container } = column("backlog", [
      makeCard({ title: "Footer link is broken", workType: "bug", epicId: "holder", detached: true }),
      makeCard({ title: "How does the merge queue work?", workType: "spike" }),
    ]);
    expect(container.querySelectorAll("[data-bugicon]")).toHaveLength(1);
    expect(container.querySelectorAll("[data-spikeicon]")).toHaveLength(1);
  });

  it("gives a ticket of a feature Epic no bug label", () => {
    const [epic, kid] = makeEpicWithChildren({ title: "Dark mode" }, [{ title: "Fix the palette" }]);
    column("todo", [epic!, kid!]);
    expect(screen.queryByText("Bug")).toBeNull();
  });

  it("renders the composer it is given, above the cards", () => {
    renderInDnd(
      <Column
        id="backlog"
        cards={[makeCard()]}
        extras={{}}
        composer={<p>composer</p>}
        onOpen={noop}
      />,
    );
    expect(screen.getByText("composer")).toBeInTheDocument();
  });

  it("drops the well and its header on mobile, where the tab bar carries them", () => {
    const { container } = renderInDnd(
      <Column id="todo" cards={[makeCard()]} extras={{}} bare onOpen={noop} />,
    );
    expect(screen.queryByRole("heading", { name: "To Do" })).toBeNull();
    expect(container.firstElementChild!.className).not.toContain("bg-column");
  });

  describe("bare with a view menu", () => {
    const preset = {
      id: "p1",
      ownerId: null,
      column: null,
      name: "Claude (work)",
      provider: "claude-code" as const,
      model: "",
      prompt: "",
      hasKey: true,
      keyHint: "1234",
      limitedUntil: null,
      limitNote: null,
    };
    const renderBare = (withAgent: boolean) =>
      renderInDnd(
        <Column
          id="todo"
          cards={[makeCard()]}
          extras={{}}
          bare
          view={EMPTY_VIEW}
          onViewChange={noop}
          onOpen={noop}
          agent={
            withAgent
              ? { presets: [preset], selected: preset, onAssign: vi.fn(), onEdit: vi.fn() }
              : undefined
          }
        />,
      );

    it("puts the options button after the agent select on one row", () => {
      renderBare(true);
      const agentButton = screen.getByRole("button", { name: /Claude \(work\)/ });
      const options = screen.getByRole("button", { name: "Column options" });
      const row = options.parentElement!.parentElement!;
      expect(row.contains(agentButton)).toBe(true);
      expect(
        agentButton.compareDocumentPosition(options) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(screen.getAllByRole("button", { name: /Claude \(work\)/ })).toHaveLength(1);
    });

    it("still renders the options button without an agent", () => {
      renderBare(false);
      expect(screen.getByRole("button", { name: "Column options" })).toBeInTheDocument();
    });
  });
});

describe("Column with an agent out of usage", () => {
  const preset = {
    id: "p1",
    ownerId: null,
    column: null,
    name: "Claude (work)",
    provider: "claude-code" as const,
    model: "",
    prompt: "",
    hasKey: true,
    keyHint: "1234",
    limitedUntil: new Date(Date.now() + 2 * 3_600_000 + 5 * 60_000).toISOString(),
    limitNote: "Claude Code hit its usage limit.",
  };

  it("counts down to when it is back, inside the agent dropdown", () => {
    renderInDnd(
      <Column
        id="in_progress"
        cards={[]}
        extras={{}}
        onOpen={noop}
        agent={{ presets: [preset], selected: preset, onAssign: vi.fn(), onEdit: vi.fn() }}
      />,
    );
    const region = screen.getByRole("region", { name: "In Progress" });
    expect(region).toHaveAttribute("data-limited", "true");
    expect(within(region).getAllByRole("button", { name: /Agent for/ })).toHaveLength(1);
    expect(within(region).getByRole("status")).toHaveTextContent("Claude (work) is out of usage");
    expect(within(region).getByLabelText(/^Available in 2:0[45]:\d\d$/)).toBeInTheDocument();
  });

  it("is open again once the time has passed", () => {
    const back = { ...preset, limitedUntil: new Date(Date.now() - 1000).toISOString() };
    renderInDnd(
      <Column
        id="in_progress"
        cards={[]}
        extras={{}}
        onOpen={noop}
        agent={{ presets: [back], selected: back, onAssign: vi.fn(), onEdit: vi.fn() }}
      />,
    );
    expect(screen.getByRole("region", { name: "In Progress" })).not.toHaveAttribute("data-limited");
  });

  describe("with a view", () => {
    const cards = [
      makeCard({ title: "Fix login", storyPoints: 2 }),
      makeCard({ title: "Add export", storyPoints: 8 }),
    ];

    it("shows only the cards a search matches, and says how many of how many", () => {
      column("todo", cards, { ...EMPTY_VIEW, query: "login" });
      expect(screen.getByText("Fix login")).toBeInTheDocument();
      expect(screen.queryByText("Add export")).toBeNull();
      expect(screen.getByTitle("1 of 2 cards")).toHaveTextContent("01");
    });

    it("orders cards by the chosen sort", () => {
      column("todo", cards, { ...EMPTY_VIEW, sort: "points" });
      const titles = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
      expect(titles).toEqual(["Add export", "Fix login"]);
    });

    it("keeps the header and menu when collapsed, and hides the cards", () => {
      const { container } = column("todo", cards, { ...EMPTY_VIEW, collapsed: true });
      expect(screen.getByRole("heading", { name: "To Do" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Column options" })).toBeInTheDocument();
      expect(screen.queryByText("Fix login")).toBeNull();
      expect(container.querySelector("[data-rfd-droppable-id]")).toBeNull();
    });

    it("takes no drops while a view is active, and keeps its droppable", () => {
      droppableProps.disabled.length = 0;
      const { container } = column("todo", cards, { ...EMPTY_VIEW, query: "login" });
      expect(container.querySelector("[data-rfd-droppable-id='todo']")).not.toBeNull();
      expect(droppableProps.disabled.at(-1)).toBe(true);
    });

    it("accepts drops with no view", () => {
      droppableProps.disabled.length = 0;
      column("todo", cards);
      expect(droppableProps.disabled.at(-1)).toBe(false);
    });
  });
});

describe("column list semantics", () => {
  it("holds only <li> children, none of them a button handle", () => {
    const cards = [makeCard(), ...makeEpicWithChildren({}, [{}, {}])];
    const { container } = column("todo", cards);
    const list = container.querySelector("[data-column-list]")!;
    expect(list.children.length).toBeGreaterThan(0);
    for (const child of Array.from(list.children)) expect(child.tagName).toBe("LI");
    for (const handle of Array.from(container.querySelectorAll("[data-rfd-drag-handle-draggable-id]"))) {
      expect(handle.getAttribute("role")).not.toBe("button");
    }
  });
});

describe("a folded rail", () => {
  it("shows the count and name, and tapping unfolds it", async () => {
    const onUnfold = vi.fn();
    const { container } = column("in_review", [], EMPTY_VIEW, "auto", onUnfold);
    const rail = screen.getByRole("button", { name: "Unfold In Review" });
    expect(within(rail).getByText("00")).toBeInTheDocument();
    expect(within(rail).getByText("In Review").className).toContain("vertical-rl");
    expect(container.querySelector('[data-rfd-droppable-id="in_review"]')).not.toBeNull();
    await userEvent.click(rail);
    expect(onUnfold).toHaveBeenCalledOnce();
  });

  it("is not a drop target when folded by hand", () => {
    const { container } = column("todo", [makeCard()], { ...EMPTY_VIEW, collapsed: true }, "manual");
    expect(container.querySelector('[data-rfd-droppable-id="todo"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Unfold To Do" })).toBeInTheDocument();
  });
});
