import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { FactoryMap } from "./factory-map";
import { PROJECT_COLOURS } from "@/lib/factory/colours";
import { FactoryBody, FactorySheet } from "./factory-sheet";
import { defaultFactory, factoryProgress } from "@/lib/domain/factory";
import type { FactoryView } from "@/lib/factory/view";

const projects = [
  { id: "p1", name: "Shop", level: 31 },
  { id: "p2", name: "Blog", level: 30 },
  { id: "p3", name: "Docs", level: 44 },
];
const agents: FactoryView["agents"] = [
  { id: "opus", name: "Planner", provider: "anthropic", model: "claude-opus" },
];

function view(over: Partial<FactoryView> = {}): FactoryView {
  return {
    progress: factoryProgress(projects.map((p) => p.level)),
    saved: false,
    factory: defaultFactory(
      projects,
      Object.fromEntries(projects.map((p) => [p.id, { backlog: "opus" }])),
    ),
    projects,
    agents,
    load: {
      p1: { backlog: { cards: 2, points: 5 } },
      p2: { backlog: { cards: 2, points: 3 } },
    },
    ...over,
  };
}

describe("FactoryMap", () => {
  it("shows every colony, pile and building by name", () => {
    render(<FactoryMap view={view()} />);
    for (const p of projects)
      expect(
        screen.getByRole("group", { name: `Colony: ${p.name}` }),
      ).toBeInTheDocument();
    expect(
      screen.getByRole("group", { name: "Nutrients: Planner" }),
    ).toHaveTextContent("claude-opus");
    expect(screen.getByRole("group", { name: /^Product/ })).toBeInTheDocument();
  });

  it("says how full a building is across the projects that supply it", () => {
    render(<FactoryMap view={view()} />);
    expect(
      screen.getByRole("group", { name: "Product, 4 of 3 cards" }),
    ).toHaveTextContent("4 / 3 cards");
  });

  it("marks only the building that holds more than it has room for", () => {
    render(<FactoryMap view={view()} />);
    expect(screen.getByRole("group", { name: /^Product/ })).toHaveAttribute(
      "data-over",
      "true",
    );
    expect(screen.getByRole("group", { name: /^Coders/ })).not.toHaveAttribute(
      "data-over",
    );
  });

  it("draws every trail and walks each project's ants along its own", () => {
    const v = view();
    const { container } = render(<FactoryMap view={v} />);
    expect(container.querySelectorAll("[data-trail]")).toHaveLength(
      v.factory.trails.length,
    );
    const fetch = v.factory.trails.find((t) => t.from === "colony-p2")!;
    const ants = container.querySelectorAll(`[data-ant="${fetch.id}"]`);
    expect(ants).toHaveLength(1);
    expect(ants[0]!.querySelector("ellipse")!.closest("g")).toHaveAttribute(
      "fill",
      PROJECT_COLOURS[1],
    );
  });

  it("gives an ant a white ball only on the way from a pile", () => {
    const v = view();
    const { container } = render(<FactoryMap view={v} />);
    const supply = v.factory.trails.find((t) => t.from === "pile-opus")!;
    const fetch = v.factory.trails.find((t) => t.to === "pile-opus")!;
    expect(
      container.querySelector(`[data-ant="${supply.id}"] [data-nutrient]`),
    ).not.toBeNull();
    expect(
      container.querySelector(`[data-ant="${fetch.id}"] [data-nutrient]`),
    ).toBeNull();
  });

  it("moves when the ground is dragged, and never past its top-left corner", () => {
    render(<FactoryMap view={view()} />);
    const world = screen.getByTestId("factory-world");
    Object.defineProperty(world.parentElement!, "clientWidth", { value: 400 });
    Object.defineProperty(world.parentElement!, "clientHeight", { value: 300 });
    fireEvent.pointerDown(world, { clientX: 200, clientY: 200 });
    fireEvent.pointerMove(world, { clientX: 120, clientY: 150 });
    expect(world.style.transform).toBe("translate(-80px, -50px)");
    fireEvent.pointerMove(world, { clientX: 900, clientY: 900 });
    expect(world.style.transform).toBe("translate(0px, 0px)");
    fireEvent.pointerUp(world);
    fireEvent.pointerMove(world, { clientX: 0, clientY: 0 });
    expect(world.style.transform).toBe("translate(0px, 0px)");
  });

  it("slides with two fingers on a trackpad, but leaves pinch zoom alone", () => {
    render(<FactoryMap view={view()} />);
    const world = screen.getByTestId("factory-world");
    Object.defineProperty(world.parentElement!, "clientWidth", { value: 400 });
    Object.defineProperty(world.parentElement!, "clientHeight", { value: 300 });
    fireEvent.wheel(world, { deltaX: 30, deltaY: 20 });
    expect(world.style.transform).toBe("translate(-30px, -20px)");
    fireEvent.wheel(world, { deltaX: 30, deltaY: 20, ctrlKey: true });
    expect(world.style.transform).toBe("translate(-30px, -20px)");
    fireEvent.wheel(world, { deltaX: -900, deltaY: -900 });
    expect(world.style.transform).toBe("translate(0px, 0px)");
  });

  it("slides while D or S is held, but not while typing", async () => {
    render(
      <>
        <input aria-label="note" />
        <FactoryMap view={view()} />
      </>,
    );
    const world = screen.getByTestId("factory-world");
    Object.defineProperty(world.parentElement!, "clientWidth", { value: 400 });
    Object.defineProperty(world.parentElement!, "clientHeight", { value: 300 });
    fireEvent.keyDown(screen.getByLabelText("note"), { key: "d" });
    await new Promise((r) => setTimeout(r, 50));
    expect(world.style.transform).toBe("translate(0px, 0px)");
    fireEvent.keyDown(window, { key: "d" });
    fireEvent.keyDown(window, { key: "S" });
    await new Promise((r) => setTimeout(r, 50));
    fireEvent.keyUp(window, { key: "d" });
    fireEvent.keyUp(window, { key: "S" });
    const [x, y] = world.style.transform.match(/-?[\d.]+/g)!.map(Number);
    expect(x).toBeLessThan(0);
    expect(y).toBeLessThan(0);
  });
});

describe("FactorySheet", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("spins while the factory loads, then slides it in", async () => {
    let answer!: (r: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((r) => (answer = r))),
    );
    render(<FactorySheet />);
    expect(
      screen.getByRole("status", { name: "Opening the factory" }),
    ).toBeInTheDocument();
    answer(Response.json(view()));
    const sheet = await screen.findByRole("region", { name: "Factory" });
    expect(sheet).toHaveClass("factory-sheet");
    expect(screen.getByTestId("factory-world")).toBeInTheDocument();
  });

  it("says why when it could not load", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 500 })),
    );
    render(<FactorySheet />);
    expect(
      await screen.findByText(/Couldn't open the factory/),
    ).toBeInTheDocument();
  });
});

describe("FactoryBody", () => {
  it("says how far there is to go while it is locked, and draws no map", () => {
    const locked = projects.map((p, i) => ({ ...p, level: i === 0 ? 30 : 12 }));
    render(
      <FactoryBody
        view={view({
          projects: locked,
          progress: factoryProgress(locked.map((p) => p.level)),
        })}
      />,
    );
    expect(
      screen.getByText(
        /opens when 3 of your projects reach Lv 30\. 1 of 3 are there/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Blog · Lv 12")).toBeInTheDocument();
    expect(screen.queryByTestId("factory-world")).toBeNull();
  });
});
