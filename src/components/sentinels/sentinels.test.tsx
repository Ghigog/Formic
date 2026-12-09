import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ColonyProvider, useColony } from "@/components/colony/colony";
import { ColonyFx } from "@/components/colony/fx";
import { SoundEngine } from "@/components/colony/sound";
import { resetViewport, setViewportMatches } from "@/test/viewport";
import { SENTINELS } from "@/lib/sentinels/roster";
import { SENTINEL_STOPPED, type SentinelStates } from "@/lib/sentinels/view";
import { LAND_MS, SLIDE_MS, SLIDE_STAGGER_MS, SentinelsPage } from "./sentinels";
import { SentinelsProvider } from "./store";

const RUBRIC = {
  context: "A board.",
  rungs: [2, 3, 4, 5].map((stars) => ({ stars, checks: [{ id: `${stars}a`, text: `Bar ${stars}.`, how: "Read it." }] })),
};

const states = (reported: string[]): SentinelStates =>
  Object.fromEntries(
    SENTINELS.map((x) => [
      x.id,
      {
        id: x.id,
        auditId: null,
        epicId: null,
        stars: reported.includes(x.id) ? 4 : null,
        quote: null,
        summary: null,
        report: null,
        scoredWith: reported.includes(x.id) ? RUBRIC : null,
        at: reported.includes(x.id) ? new Date().toISOString() : null,
        model: null,
        files: [],
        commitSha: null,
        rubric: reported.includes(x.id) ? { rubric: RUBRIC, at: null, model: null } : null,
        edits: {},
        rubricChanged: false,
        hold: null,
        doneSince: 0,
        auditStale: false,
        running: null,
        error: null,
      },
    ]),
  );

function Open() {
  const c = useColony();
  return <button onClick={() => c?.setSentinelsOpen(true)}>open sentinels</button>;
}

async function open(level = 34, sync = false) {
  render(
    <ColonyProvider storageKey="colony-test-sentinels" cards={[]} extras={{}}>
      <SentinelsProvider initial={states([SENTINELS[0]!.id, SENTINELS[3]!.id])} level={level}>
        <Open />
        <SentinelsPage repoName="repo" onOpenEpic={() => {}} />
      </SentinelsProvider>
    </ColonyProvider>,
  );
  if (sync) act(() => screen.getByText("open sentinels").click());
  else await userEvent.click(screen.getByText("open sentinels"));
}

// jsdom has no Web Animations API; every test gets a fresh stub and none leaks.
const animate = vi.fn();
beforeEach(() => {
  animate.mockReset();
  HTMLElement.prototype.animate = animate as unknown as HTMLElement["animate"];
  SVGElement.prototype.animate = animate as unknown as SVGElement["animate"];
});
afterEach(() => {
  delete (HTMLElement.prototype as { animate?: unknown }).animate;
  delete (SVGElement.prototype as { animate?: unknown }).animate;
});

describe("SentinelsPage", () => {
  it("shows no KPIs; they live in the Timeline", async () => {
    await open();
    expect(screen.queryByRole("region", { name: "KPIs" })).toBeNull();
    expect(screen.queryByText("Board KPIs")).toBeNull();
  });
});

describe("SentinelsPage motion and sound", () => {
  let play: ReturnType<typeof vi.spyOn>;
  let reduced: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    play = vi.spyOn(SoundEngine.prototype, "play").mockImplementation(() => {});
    reduced = vi.spyOn(ColonyFx.prototype, "reducedMotion", "get").mockReturnValue(false);
  });
  afterEach(() => vi.restoreAllMocks());

  const animated = () => animate.mock.contexts.map((el) => (el as HTMLElement).dataset.card);

  it("slides up only the cards that have reported", async () => {
    await open();
    expect(animated().sort()).toEqual([SENTINELS[0]!.id, SENTINELS[3]!.id].sort());
    expect(play).not.toHaveBeenCalledWith("sentinelsOpen", expect.anything());
  });

  it("plays each reported sentinel's voice and toc the moment its card lands", async () => {
    vi.useFakeTimers();
    try {
      await open(34, true);
      const sounds = () =>
        play.mock.calls.filter(([n]: unknown[]) => n === "sentinelLand" || n === "sentinelVoice");
      const keyframes = animate.mock.calls[0]![0] as { transform: string; offset?: number }[];
      expect(keyframes.find((k) => k.transform === "none")?.offset).toBeCloseTo(LAND_MS / SLIDE_MS);
      act(() => {
        vi.advanceTimersByTime(LAND_MS - 20);
      });
      expect(sounds()).toHaveLength(0);
      act(() => {
        vi.advanceTimersByTime(20);
      });
      expect(sounds()).toEqual([
        ["sentinelVoice", 0],
        ["sentinelLand", 0],
      ]);
      act(() => {
        vi.advanceTimersByTime(SLIDE_STAGGER_MS);
      });
      expect(sounds().slice(2)).toEqual([
        ["sentinelVoice", 3],
        ["sentinelLand", 1],
      ]);
      expect(play.mock.calls.some(([n]: unknown[]) => n === "sentinelsOpen")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("animates nothing under reduced motion", async () => {
    reduced.mockReturnValue(true);
    await open();
    expect(animate).not.toHaveBeenCalled();
    await userEvent.hover(screen.getAllByRole("listitem")[0]!);
    expect(animate).not.toHaveBeenCalled();
  });

  it("plays a hovered sentinel's voice, once for rapid hovers", async () => {
    await open();
    animate.mockClear();
    play.mockClear();
    const cards = screen.getAllByRole("listitem");
    await userEvent.hover(cards[2]!);
    await userEvent.hover(cards[3]!);
    expect(play.mock.calls.filter(([n]: unknown[]) => n === "sentinelVoice")).toEqual([["sentinelVoice", 2]]);
    expect(animate).toHaveBeenCalled();
  });
});

describe("SentinelsPage report and rail cues", () => {
  let play: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    play = vi.spyOn(SoundEngine.prototype, "play").mockImplementation(() => {});
    vi.spyOn(ColonyFx.prototype, "reducedMotion", "get").mockReturnValue(false);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
  });
  const count = (n: string) => play.mock.calls.filter(([x]: unknown[]) => x === n);

  it("plops once per new centred card, rising along the roster", async () => {
    HTMLElement.prototype.scrollTo = vi.fn() as unknown as HTMLElement["scrollTo"];
    await open();
    play.mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Next sentinel" }));
    expect(count("plop")).toEqual([["plop", 1 / (SENTINELS.length - 1)]]);
  });

  /** A run in progress that the next poll reports as landed with `stars`. */
  async function land(stars: number) {
    const x = SENTINELS[0]!;
    const running = states([]);
    running[x.id] = { ...running[x.id]!, running: { kind: "audit", log: [], startedAt: new Date().toISOString() } };
    const landed = states([]);
    landed[x.id] = { ...landed[x.id]!, stars, at: new Date().toISOString() };
    // Opening the page fetches once and still finds the run going; the next poll finds it landed.
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce({ ok: true, json: async () => ({ sentinels: running }) })
        .mockResolvedValue({ ok: true, json: async () => ({ sentinels: landed }) }),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(
        <ColonyProvider storageKey="colony-test-sentinels-land" cards={[]} extras={{}}>
          <SentinelsProvider initial={running} level={34}>
            <Open />
            <SentinelsPage repoName="repo" onOpenEpic={() => {}} />
          </SentinelsProvider>
        </ColonyProvider>,
      );
      await userEvent.click(screen.getByText("open sentinels"));
      play.mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      const early = { ring: count("ring").length, chord: count("chord").length };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      return { early, chord: count("chord").length, ring: count("ring").length };
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  }

  it("rings once when a report lands, and plays the chord after five stars", async () => {
    const r = await land(5);
    expect(r.ring).toBe(1);
    expect(r.chord).toBe(1);
    expect(count("blip")).toHaveLength(5);
  });

  it("rings with no chord for fewer than five stars", async () => {
    const r = await land(4);
    expect(r.ring).toBe(1);
    expect(r.chord).toBe(0);
  });
});

describe("SentinelsPage scroll lock", () => {
  it("locks background scroll while open and releases it on close", async () => {
    await open();
    expect(document.body.style.overflow).toBe("hidden");
    expect(screen.getByRole("region", { name: "Sentinels" })).toHaveClass("overscroll-none");
  });

  it("restores the previous overflow on unmount", async () => {
    document.body.style.overflow = "scroll";
    await open();
    expect(document.body.style.overflow).toBe("hidden");
    cleanup();
    expect(document.body.style.overflow).toBe("scroll");
    document.body.style.overflow = "";
  });
});

describe("SentinelsPage locked sentinels", () => {
  const card = (id: string) => document.querySelector(`[data-card="${id}"]`) as HTMLElement;
  const first = SENTINELS[0]!;
  const locked = SENTINELS.find((x) => x.unlockLevel > first.unlockLevel)!;

  it("shows a locked sentinel's unlock level and no run button", async () => {
    await open(first.unlockLevel);
    expect(within(card(locked.id)).getByText(`Unlocks at Lv ${locked.unlockLevel}`)).toBeTruthy();
    expect(within(card(locked.id)).queryByRole("button")).toBeNull();
    expect(within(card(first.id)).getByRole("button", { name: /calibrate|audit/i })).toBeTruthy();
  });

  it("offers a summon button once the colony reaches the unlock level", async () => {
    await open(locked.unlockLevel);
    expect(within(card(locked.id)).queryByText(/Unlocks at Lv/)).toBeNull();
    expect(within(card(locked.id)).getByRole("button", { name: "Calibrate" })).toBeTruthy();
  });
});

describe("Report: create epic", () => {
  const x = SENTINELS[0]!;
  const report = { likes: [], dislikes: [], wrong: [{ text: "Bug", ref: "a.ts" }], missing: [] };

  async function openWith(stars: number, running = false, epicId: string | null = null) {
    const base = states([]);
    base[x.id] = {
      ...base[x.id]!,
      stars,
      epicId,
      summary: "Summary",
      report,
      at: new Date().toISOString(),
      running: running ? { kind: "audit", log: [], startedAt: new Date().toISOString() } : null,
    };
    render(
      <ColonyProvider storageKey="colony-test-sentinels-epic" cards={[]} extras={{}}>
        <SentinelsProvider initial={base} level={13}>
          <Open />
          <SentinelsPage repoName="repo" onOpenEpic={() => {}} />
        </SentinelsProvider>
      </ColonyProvider>,
    );
    await userEvent.click(screen.getByText("open sentinels"));
    await userEvent.click(document.querySelector(`[data-card="${x.id}"]`)!);
    return screen.getByRole("button", { name: epicId ? "Epic created" : "Create epic from this report" });
  }

  afterEach(() => vi.unstubAllGlobals());

  it("posts once and shows the epic is in Backlog", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ card: {} }) });
    vi.stubGlobal("fetch", fetchMock);
    const button = await openWith(3);
    await userEvent.click(button);
    expect(fetchMock).toHaveBeenCalledWith(`/api/sentinels/${x.id}/epic`, { method: "POST" });
    expect(await screen.findByText("Epic added to Backlog.")).toBeTruthy();
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it("reads Epic created and is disabled once the report has an epic", async () => {
    const button = await openWith(3, false, "epic-1");
    expect(button.textContent).toBe("Epic created");
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it("is disabled at 5 stars", async () => {
    const button = await openWith(5);
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(button.getAttribute("title")).toBeTruthy();
  });

  it("is disabled while an audit runs", async () => {
    const button = await openWith(3, true);
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("SentinelsPage carousel and report modal", () => {
  const scrollTo = vi.fn();
  const list = () => screen.getByRole("list", { name: "Sentinels" });
  const centred = () => screen.getAllByRole("listitem").findIndex((el) => el.getAttribute("aria-current") === "true");
  const card = (i: number) => screen.getAllByRole("listitem")[i]!;

  beforeEach(() => {
    scrollTo.mockReset();
    HTMLElement.prototype.scrollTo = scrollTo as unknown as HTMLElement["scrollTo"];
    vi.spyOn(SoundEngine.prototype, "play").mockImplementation(() => {});
    vi.spyOn(ColonyFx.prototype, "reducedMotion", "get").mockReturnValue(true);
  });
  afterEach(() => vi.restoreAllMocks());

  it("keeps only the badge, progress and summon-all above the carousel", async () => {
    await open();
    expect(screen.getByRole("button", { name: "Summon all 12" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Sentinels" })).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "Audit report" })).toBeNull();
    expect(screen.queryByText(/Twelve agents/)).toBeNull();
  });

  it("steps by one with the buttons and arrow keys, stopping at the ends", async () => {
    await open();
    expect(centred()).toBe(0);
    expect((screen.getByRole("button", { name: "Previous sentinel" }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Next sentinel" }));
    expect(centred()).toBe(1);
    await userEvent.keyboard("{ArrowRight}");
    expect(centred()).toBe(2);
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}");
    expect(centred()).toBe(0);
    expect(scrollTo).toHaveBeenCalledTimes(4);
    for (let i = 0; i < SENTINELS.length + 2; i++) await userEvent.keyboard("{ArrowRight}");
    expect(centred()).toBe(SENTINELS.length - 1);
  });

  it("moves one step per wheel gesture and prevents the page scroll", async () => {
    await open();
    vi.useFakeTimers();
    try {
      const wheel = (deltaY: number) => {
        const e = new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true });
        act(() => void list().dispatchEvent(e));
        return e;
      };
      expect(wheel(40).defaultPrevented).toBe(true);
      wheel(60);
      wheel(30);
      expect(centred()).toBe(1);
      act(() => void vi.advanceTimersByTime(300));
      wheel(-40);
      expect(centred()).toBe(0);
      act(() => void vi.advanceTimersByTime(300));
      wheel(-40);
      expect(centred()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the wheel to the browser from md up", async () => {
    setViewportMatches(true);
    try {
      await open();
      const e = new WheelEvent("wheel", { deltaY: 40, bubbles: true, cancelable: true });
      act(() => void list().dispatchEvent(e));
      expect(e.defaultPrevented).toBe(false);
      expect(centred()).toBe(0);
    } finally {
      resetViewport();
    }
  });

  it("opens the report on the centred card and returns focus on close", async () => {
    await open();
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.click(card(0));
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(within(dialog).getByRole("complementary", { name: "Audit report" })).toBeTruthy();
    expect(dialog.contains(document.activeElement)).toBe(true);
    const tabbable = Array.from(dialog.querySelectorAll<HTMLElement>("button, a[href], [tabindex='0']"));
    tabbable[tabbable.length - 1]!.focus();
    await userEvent.tab();
    expect(document.activeElement).toBe(tabbable[0]);
    await userEvent.tab({ shift: true });
    expect(document.activeElement).toBe(tabbable[tabbable.length - 1]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(card(0));
    card(0).focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("a non-centred card scrolls to centre instead of opening", async () => {
    await open();
    await userEvent.click(card(2));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(centred()).toBe(2);
  });

  it("judges the centred card by where the rail is, not by the last scroll event", async () => {
    await open();
    // A phone rail of 264px cards, 12px apart, scrolled to the second card
    // before its scroll event has arrived.
    const rail = list();
    Object.defineProperty(rail, "clientWidth", { configurable: true, value: 358 });
    Object.defineProperty(rail, "scrollLeft", { configurable: true, value: 276 });
    screen.getAllByRole("listitem").forEach((el, i) => {
      Object.defineProperty(el, "offsetLeft", { configurable: true, value: 47 + i * 276 });
      Object.defineProperty(el, "offsetWidth", { configurable: true, value: 264 });
    });
    expect(centred()).toBe(0);
    await userEvent.click(card(0));
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.click(card(1));
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("opens any card from md up, where the rail scrolls freely", async () => {
    setViewportMatches(true);
    try {
      await open();
      await userEvent.click(card(2));
      expect(within(screen.getByRole("dialog")).getByRole("complementary", { name: "Audit report" })).toBeTruthy();
    } finally {
      resetViewport();
    }
  });

  it("Escape closes the modal first, then the page", async () => {
    await open();
    await userEvent.click(card(0));
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(card(0));
    expect(screen.getByRole("region", { name: "Sentinels" })).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("region", { name: "Sentinels" })).toBeNull();
  });

  const post = (kind: string) => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind }),
  });

  it("Calibrate runs a calibration without opening the modal", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);
    await open();
    await userEvent.click(within(card(1)).getByRole("button", { name: "Calibrate" }));
    expect(fetchMock).toHaveBeenCalledWith(`/api/sentinels/${SENTINELS[1]!.id}`, post("calibrate"));
    expect(screen.queryByRole("dialog")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("audits SecOps straight away: Cloudflare's audit has no rubric to calibrate", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);
    await open();
    const i = SENTINELS.findIndex((x) => x.id === "secops");
    await userEvent.click(within(card(i)).getByRole("button", { name: "Audit" }));
    expect(fetchMock).toHaveBeenCalledWith("/api/sentinels/secops", post("audit"));
    vi.unstubAllGlobals();
  });

  it("Enter on the Re-audit button audits again and does not open the modal", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);
    await open();
    within(card(0)).getByRole("button", { name: "Re-audit" }).focus();
    await userEvent.keyboard("{Enter}");
    expect(fetchMock).toHaveBeenCalledWith(`/api/sentinels/${SENTINELS[0]!.id}`, post("audit"));
    expect(screen.queryByRole("dialog")).toBeNull();
    vi.unstubAllGlobals();
  });
});

describe("SentinelsPage summary layout", () => {
  it("keeps the grade on the right of the stats on one row", async () => {
    await open();
    const grade = screen.getByTitle(/^Grade = average/);
    const stats = screen.getByText(/avg$/);
    expect(stats.compareDocumentPosition(grade) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const section = grade.closest("section")!;
    expect(section.className).not.toMatch(/flex-col/);
    expect(grade.parentElement!.className).not.toMatch(/flex-(col|wrap)/);
  });
});

describe("Stopping a Sentinel", () => {
  const x = SENTINELS[0]!;
  afterEach(() => vi.unstubAllGlobals());

  async function openRunning() {
    const running = states([x.id]);
    running[x.id] = { ...running[x.id]!, running: { kind: "audit", log: ["Reading"], startedAt: new Date().toISOString() } };
    const stopped = states([x.id]);
    stopped[x.id] = { ...stopped[x.id]!, error: SENTINEL_STOPPED };
    let finish!: () => void;
    const answer = new Promise<void>((r) => (finish = r));
    const fetchMock = vi.fn(async () => {
      await answer;
      return { ok: true, json: async () => ({ sentinels: stopped }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <ColonyProvider storageKey="colony-test-sentinels-stop" cards={[]} extras={{}}>
        <SentinelsProvider initial={running} level={34}>
          <Open />
          <SentinelsPage repoName="repo" onOpenEpic={() => {}} />
        </SentinelsProvider>
      </ColonyProvider>,
    );
    await userEvent.click(screen.getByText("open sentinels"));
    return { fetchMock, finish };
  }

  it("stops from the card without opening the report, then reads Stopped", async () => {
    const { fetchMock, finish } = await openRunning();
    const card = document.querySelector<HTMLElement>(`[data-card="${x.id}"]`)!;
    await userEvent.click(within(card).getByRole("button", { name: "Stop" }));
    expect(fetchMock).toHaveBeenCalledWith(`/api/sentinels/${x.id}/stop`, { method: "POST" });
    expect(screen.queryByRole("dialog")).toBeNull();
    const busy = within(card).getByRole("button", { name: "Stopping…" }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    await act(async () => finish());
    expect(await within(card).findByText("Stopped")).toBeTruthy();
    expect(within(card).queryByText("Last run failed")).toBeNull();
  });

  it("stops from the report header in place of Running…", async () => {
    const { fetchMock, finish } = await openRunning();
    const card = document.querySelector<HTMLElement>(`[data-card="${x.id}"]`)!;
    await userEvent.click(card);
    const report = screen.getByRole("complementary", { name: "Audit report" });
    expect(within(report).queryByText("Running…")).toBeNull();
    await userEvent.click(within(report).getByRole("button", { name: "Stop" }));
    expect(fetchMock).toHaveBeenCalledWith(`/api/sentinels/${x.id}/stop`, { method: "POST" });
    await act(async () => finish());
    expect(await within(report).findByText(/Stopped by you/)).toBeTruthy();
  });
});

describe("Rubric checks: edited chip, earlier wordings and Edit", () => {
  const x = SENTINELS[0]!;
  const before = { id: "5a", text: "Reads app/Old.kt.", how: "Read it." };
  const edited = (): SentinelStates => {
    const all = states([x.id]);
    const rubric = { ...RUBRIC, rungs: RUBRIC.rungs.map((r) => (r.stars === 5 ? { ...r, checks: [{ ...before, text: "Reads app/New.kt." }] } : r)) };
    all[x.id] = {
      ...all[x.id]!,
      rubric: { rubric, at: null, model: null },
      rubricChanged: true,
      report: { likes: [], dislikes: [], wrong: [], missing: [] },
      edits: {
        "5a": [
          {
            before,
            after: { ...before, text: "Reads app/New.kt." },
            approver: "Ada",
            approvedAt: new Date(Date.now() - 3_600_000).toISOString(),
          },
        ],
      },
    };
    return all;
  };

  async function openWith(initial: SentinelStates) {
    render(
      <ColonyProvider storageKey="colony-test-sentinels" cards={[]} extras={{}}>
        <SentinelsProvider initial={initial} level={34}>
          <Open />
          <SentinelsPage repoName="repo" onOpenEpic={() => {}} />
        </SentinelsProvider>
      </ColonyProvider>,
    );
    await userEvent.click(screen.getByText("open sentinels"));
    await userEvent.click(document.querySelector<HTMLElement>(`[data-card="${x.id}"]`)!);
  }

  it("shows an edited chip with when and by whom, and the earlier-rubric note", async () => {
    await openWith(edited());
    expect(screen.getByRole("button", { name: /edited .* by Ada/ })).toBeTruthy();
    expect(screen.getByText(/scored against an earlier rubric/)).toBeTruthy();
    expect(screen.queryByText("Reads app/Old.kt.", { exact: false })).toBeNull();
  });

  it("reveals the earlier wordings when the chip is tapped", async () => {
    await openWith(edited());
    await userEvent.click(screen.getByRole("button", { name: /edited .* by Ada/ }));
    expect(screen.getByText("5a: Reads app/Old.kt.")).toBeTruthy();
  });

  it("sends a note for one check and shows the Sentinel running", async () => {
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    const initial = states([x.id]);
    initial[x.id]!.report = { likes: [], dislikes: [], wrong: [], missing: [] };
    await openWith(initial);
    await userEvent.click(screen.getByRole("button", { name: "Edit check 3a" }));
    await userEvent.type(screen.getByRole("textbox", { name: /check 3a/ }), "Name the real file");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/sentinels/${x.id}/checks`,
      expect.objectContaining({ method: "POST", body: JSON.stringify({ checkId: "3a", note: "Name the real file" }) }),
    );
    expect(await screen.findByText(/revising a check/)).toBeTruthy();
    vi.unstubAllGlobals();
  });
});
