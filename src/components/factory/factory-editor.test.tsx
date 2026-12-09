import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { FactoryEditor } from "./factory-editor";
import { CODER_BRIEF } from "@/lib/agents/prompts";
import {
  defaultFactory,
  factoryProgress,
  suppliers,
  type Factory,
} from "@/lib/domain/factory";
import type { FactoryView } from "@/lib/factory/view";

const projects = [
  { id: "p1", name: "Shop", level: 31 },
  { id: "p2", name: "Blog", level: 30 },
  { id: "p3", name: "Docs", level: 44 },
];
const view: FactoryView = {
  progress: factoryProgress([31, 30, 44]),
  saved: false,
  factory: defaultFactory(projects, {
    p1: { backlog: "opus", in_progress: "haiku" },
    p2: { backlog: "opus", in_progress: "haiku" },
    p3: { backlog: "opus" },
  }),
  projects,
  agents: [
    {
      id: "opus",
      name: "Planner",
      provider: "anthropic",
      model: "claude-opus",
    },
    {
      id: "haiku",
      name: "Worker",
      provider: "anthropic",
      model: "claude-haiku",
    },
  ],
  load: {},
};

let saves: Factory[];
let reply: () => Response;

beforeEach(() => {
  vi.useFakeTimers();
  saves = [];
  reply = () => Response.json({ ok: true });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      saves.push(JSON.parse(String(init.body)) as Factory);
      return reply();
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Lets the pause before a save pass, and the save finish. */
const settle = () => act(() => vi.advanceTimersByTimeAsync(700));
const last = () => saves[saves.length - 1]!;
const open = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name: `Open ${name}` }));
const panel = (name: string) =>
  within(screen.getByRole("complementary", { name }));
const world = () => screen.getByTestId("factory-world");
const plate = (id: string) => world().querySelector(`[data-node="${id}"]`)!;
const tap = (x: number, y: number) => {
  fireEvent.pointerDown(world(), { clientX: x, clientY: y });
  fireEvent.pointerUp(world(), { clientX: x, clientY: y });
};
/** Double taps the soil and picks a building from the menu that opens there. */
const buildAt = (name: string, x = 1300, y = 800) => {
  tap(x, y);
  tap(x, y);
  fireEvent.click(screen.getByRole("menuitem", { name }));
};

describe("FactoryEditor", () => {
  it("saves nothing until something changes", async () => {
    render(<FactoryEditor view={view} />);
    open("Coders");
    await settle();
    expect(saves).toEqual([]);
  });

  it("moves a dragged building, lets go of it, saves once, and does not open it", async () => {
    render(<FactoryEditor view={view} />);
    const coders = view.factory.nodes.find((n) => n.id === "coders")!;
    fireEvent.pointerDown(plate("coders"), {
      clientX: coders.x + 10,
      clientY: coders.y + 10,
    });
    fireEvent.pointerMove(world(), {
      clientX: coders.x + 60,
      clientY: coders.y + 110,
    });
    fireEvent.pointerMove(world(), {
      clientX: coders.x + 110,
      clientY: coders.y + 210,
    });
    fireEvent.pointerUp(plate("coders"));
    fireEvent.click(screen.getByRole("button", { name: "Open Coders" }));
    fireEvent.pointerMove(world(), { clientX: 0, clientY: 0 });
    await settle();
    expect(saves).toHaveLength(1);
    expect(last().nodes.find((n) => n.id === "coders")).toMatchObject({
      x: coders.x + 100,
      y: coders.y + 200,
    });
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Saved");
  });

  it("opens a plate that was pressed without moving", () => {
    render(<FactoryEditor view={view} />);
    fireEvent.pointerDown(plate("coders"), { clientX: 5, clientY: 5 });
    fireEvent.pointerUp(plate("coders"));
    expect(
      screen.getByRole("complementary", { name: "Coders" }),
    ).toBeInTheDocument();
  });

  it("lays a trail when a plate's white dot is dragged onto another", async () => {
    render(<FactoryEditor view={view} />);
    fireEvent.pointerDown(
      world().querySelector('[data-handle="pile-haiku"]')!,
      { clientX: 0, clientY: 0 },
    );
    fireEvent.pointerMove(world(), { clientX: 300, clientY: 300 });
    const haiku = view.factory.nodes.find((n) => n.id === "pile-haiku")!;
    // Drawn from the white dot on the plate's right edge, not its middle.
    expect(world().querySelector("[data-linking]")!.getAttribute("d")).toMatch(
      new RegExp(`^M${haiku.x + 152} ${haiku.y + 36} `),
    );
    fireEvent.pointerUp(plate("reviewer"));
    await settle();
    expect(world().querySelector("[data-linking]")).toBeNull();
    expect(suppliers(last(), "reviewer").map((s) => s.projectId)).toEqual([
      "p1",
      "p2",
    ]);
  });

  it("changes a building's capacity, scouts, prompt and limit override", async () => {
    render(<FactoryEditor view={view} />);
    open("Coders");
    const coders = panel("Coders");
    fireEvent.change(coders.getByLabelText("Capacity (points)"), {
      target: { value: "21" },
    });
    fireEvent.change(coders.getByLabelText("Scouts"), {
      target: { value: "2" },
    });
    fireEvent.blur(coders.getByLabelText("Prompt"), {
      target: { value: "Small commits." },
    });
    fireEvent.change(coders.getByLabelText("Minutes"), {
      target: { value: "90" },
    });
    await settle();
    expect(last().nodes.find((n) => n.id === "coders")).toMatchObject({
      capacity: 21,
      scouts: 2,
      prompt: "Small commits.",
      overrideMinutes: 90,
      overrideAttempts: null,
    });
    expect(
      screen.getByRole("group", { name: "Coders, 0 of 21 pts" }),
    ).toBeInTheDocument();
  });

  it("lets one project stop carrying to a building, and removes a trail", async () => {
    render(<FactoryEditor view={view} />);
    open("Coders");
    fireEvent.click(panel("Coders").getByLabelText("Blog carries"));
    await settle();
    expect(suppliers(last(), "coders").map((s) => s.projectId)).toEqual(["p1"]);
    fireEvent.click(
      panel("Coders").getByRole("button", { name: "Remove trail from worker" }),
    );
    await settle();
    expect(suppliers(last(), "coders")).toEqual([]);
  });

  it("lays a trail from the panel, only to things this one can join", async () => {
    render(<FactoryEditor view={view} />);
    open("Docs");
    const choice = panel("Docs").getByLabelText("Lay a trail to");
    expect(within(choice).queryByRole("option", { name: "Coders" })).toBeNull();
    expect(
      within(choice).queryByRole("option", { name: "Planner" }),
    ).toBeNull();
    fireEvent.change(choice, { target: { value: "pile-haiku" } });
    fireEvent.click(panel("Docs").getByRole("button", { name: "Lay" }));
    await settle();
    expect(
      last().trails.some(
        (t) => t.from === "colony-p3" && t.to === "pile-haiku",
      ),
    ).toBe(true);
  });

  it("takes a building down and builds it again", async () => {
    render(<FactoryEditor view={view} />);
    open("Reviewers");
    fireEvent.click(
      panel("Reviewers").getByRole("button", { name: "Take down Reviewers" }),
    );
    await settle();
    expect(last().nodes.some((n) => n.id === "reviewer")).toBe(false);
    expect(screen.queryByRole("complementary")).toBeNull();
    buildAt("Reviewers");
    await settle();
    expect(last().nodes.some((n) => n.id === "reviewer")).toBe(true);
    expect(
      screen.getByRole("complementary", { name: "Reviewers" }),
    ).toBeInTheDocument();
  });

  it("builds a factory-only building with Formic's brief on offer, which runs, so it does not say otherwise", async () => {
    render(<FactoryEditor view={view} />);
    buildAt("QA");
    await settle();
    expect(last().nodes.find((n) => n.id === "qa")).toMatchObject({
      type: "qa",
      prompt: null,
    });
    expect(
      screen.getByRole("group", { name: "QA, factory only" }),
    ).toBeInTheDocument();
    const qa = panel("QA");
    // QA does run; a building that does not yet says so.
    expect(qa.queryByText(/no board work runs through it yet/)).toBeNull();
    expect((qa.getByLabelText("Prompt") as HTMLTextAreaElement).value).toMatch(
      /^You are the QA Agent\./,
    );
    expect(qa.queryByLabelText("Minutes")).toBeNull();
    expect(
      within(qa.getByLabelText("Lay a trail to")).getByRole("option", {
        name: "Worker",
      }),
    ).toBeInTheDocument();
  });

  it("gives a machine no prompt, no capacity and no pile to be fed from", async () => {
    render(<FactoryEditor view={view} />);
    buildAt("Ship");
    await settle();
    expect(
      screen.getByRole("group", { name: "Ship, no ants needed" }),
    ).toBeInTheDocument();
    const ship = panel("Ship");
    expect(
      ship.getByText(/It is code, so it has no prompt/),
    ).toBeInTheDocument();
    expect(ship.queryByLabelText("Prompt")).toBeNull();
    expect(ship.queryByLabelText(/Capacity/)).toBeNull();
    const choice = ship.getByLabelText("Lay a trail to");
    expect(within(choice).queryByRole("option", { name: "Worker" })).toBeNull();
    expect(
      within(choice).getByRole("option", { name: "Reviewers" }),
    ).toBeInTheDocument();
  });

  it("builds where the soil was double tapped, and not on one tap or on the grass", async () => {
    render(<FactoryEditor view={view} />);
    tap(1300, 800);
    expect(screen.queryByRole("menu")).toBeNull();
    tap(1300, 100);
    tap(1300, 100);
    expect(screen.queryByRole("menu")).toBeNull();
    buildAt("QA", 1000, 700);
    await settle();
    expect(last().nodes.find((n) => n.id === "qa")).toMatchObject({
      x: 1000 - 76,
      y: 700 - 36,
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("builds a second Coders beside the first", async () => {
    render(<FactoryEditor view={view} />);
    buildAt("Coders");
    await settle();
    expect(
      last().nodes.filter((n) => n.kind === "building" && n.type === "coders"),
    ).toHaveLength(2);
    expect(
      screen.getByRole("complementary", { name: "Coders" }),
    ).toBeInTheDocument();
  });

  it("filters the build menu as you type, and Enter builds the top one", async () => {
    render(<FactoryEditor view={view} />);
    tap(1300, 800);
    tap(1300, 800);
    const find = screen.getByLabelText("Find a building");
    expect(find).toHaveFocus();
    fireEvent.change(find, { target: { value: "rev" } });
    expect(screen.getAllByRole("menuitem").map((b) => b.textContent)).toEqual([
      "Reviewers",
    ]);
    fireEvent.keyDown(find, { key: "Enter" });
    await settle();
    expect(last().nodes.some((n) => n.id === "reviewer-2")).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes the build menu on Escape", () => {
    render(<FactoryEditor view={view} />);
    tap(1300, 800);
    tap(1300, 800);
    fireEvent.keyDown(screen.getByLabelText("Find a building"), {
      key: "Escape",
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("shows each building's default brief to edit, and keeps it the default when left as is", async () => {
    render(<FactoryEditor view={view} />);
    open("Coders");
    const prompt = panel("Coders").getByLabelText(
      "Prompt",
    ) as HTMLTextAreaElement;
    expect(prompt.value).toBe(CODER_BRIEF);
    fireEvent.blur(prompt, { target: { value: `${CODER_BRIEF}\n` } });
    fireEvent.change(panel("Coders").getByLabelText("Scouts"), {
      target: { value: "2" },
    });
    await settle();
    expect(last().nodes.find((n) => n.id === "coders")).toMatchObject({
      scouts: 2,
      prompt: null,
    });
  });

  it("offers no way to take down a colony or a pile", () => {
    render(<FactoryEditor view={view} />);
    open("Shop");
    expect(
      panel("Shop").queryByRole("button", { name: /Take down/ }),
    ).toBeNull();
  });

  it("says why when the map could not be saved", async () => {
    reply = () =>
      Response.json(
        { error: "The factory opens when 3 projects reach Lv 30." },
        { status: 403 },
      );
    render(<FactoryEditor view={view} />);
    open("Coders");
    fireEvent.change(panel("Coders").getByLabelText("Scouts"), {
      target: { value: "3" },
    });
    await settle();
    expect(screen.getByRole("status")).toHaveTextContent(
      "The factory opens when 3 projects reach Lv 30.",
    );
  });
});
