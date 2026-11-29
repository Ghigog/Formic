import { describe, expect, it } from "vitest";
import type { BoardCard } from "@/lib/domain/entities";
import {
  BUG_COST,
  SENTINEL_UNLOCKS,
  HEAT_MAX,
  HEAT_WINDOW_MS,
  epicTally,
  gradeOf,
  heatStacks,
  mergeScore,
  isBug,
  isSpike,
  isSquashed,
  levelOf,
  nextUnlock,
  SHAPE_UNLOCKS,
  COLOR_UNLOCKS,
  FEATURE_UNLOCKS,
  featureUnlocked,
  featuresAt,
  goldenBellsEarned,
  goldenBellsLeft,
  queensEarned,
  rankOf,
  styleUnlocked,
  MAX_UNLOCK_LEVEL,
  MAX_LEVEL,
  MAX_XP,
  XP_PER_LEVEL,
  isMaxLevel,
  scoreOf,
  unlocksAt,
} from "./game";
import { TODAY, WINDOW_DAYS, buildTimeline, isEpicComplete } from "./timeline";

function card(p: Partial<BoardCard> & Pick<BoardCard, "id">): BoardCard {
  return {
    kind: "ticket",
    key: p.id.toUpperCase(),
    title: "Some work",
    status: "ready",
    stalledIn: null,
    stage: 1,
    position: 0,
    epicId: "e1",
    size: "M",
    storyPoints: 3,
    agentRole: null,
    model: null,
    fileScope: [],
    dependsOn: [],
    prNumber: null,
    prUrl: null,
    blockedReason: null,
    costCents: 0,
    childCount: 0,
    doneCount: 0,
    ...p,
  };
}

describe("levels", () => {
  it("steps every 50 XP and names the rank", () => {
    expect(levelOf(0)).toBe(1);
    expect(levelOf(49)).toBe(1);
    expect(levelOf(50)).toBe(2);
    expect(rankOf(1)).toBe("Scout");
    expect(rankOf(3)).toBe("Scout");
    expect(rankOf(4)).toBe("Forager");
    expect(rankOf(28)).toBe("Queen");
    expect(rankOf(99)).toBe("Queen");
  });

  it("earns a Queen for every level past the first, uncapped", () => {
    expect(queensEarned(1)).toBe(0);
    expect(queensEarned(50)).toBe(49);
  });

  it("earns a golden bell at every fifth level, uncapped", () => {
    expect(goldenBellsEarned(4)).toBe(0);
    expect(goldenBellsEarned(5)).toBe(1);
    expect(goldenBellsEarned(12)).toBe(2);
    expect(goldenBellsLeft(12, 0)).toBe(2);
    expect(goldenBellsLeft(12, 1)).toBe(1);
    expect(goldenBellsLeft(12, 5)).toBe(0);
  });

  it("unlocks something at every level from 2 to 34", () => {
    for (let lv = 2; lv <= MAX_UNLOCK_LEVEL; lv++) expect(unlocksAt(lv).length).toBeGreaterThan(0);
    expect(unlocksAt(MAX_UNLOCK_LEVEL + 1)).toEqual([]);
  });

  it("names Sentinels, styles and colony rules at the level they unlock", () => {
    const at6 = SENTINEL_UNLOCKS.filter((u) => u.lv === 6).map((u) => u.label);
    expect(at6).toHaveLength(1);
    expect(unlocksAt(6)).toEqual([...at6, "7 agents at once"]);
    expect(unlocksAt(1)).toEqual(["Ant", "Umber"]);
    expect(unlocksAt(2)).toEqual(["Tester", "3 agents at once", "Sentinels"]);
    expect(unlocksAt(4)).toContain("5 agents at once");
    expect(unlocksAt(11)).toEqual(["Caterpillar"]);
    expect(unlocksAt(24)).toEqual(["Bumblebee"]);
    expect(unlocksAt(27)).toEqual(["Auto-scout"]);
    expect(unlocksAt(31)).toEqual(["Mosquito"]);
  });

  it("keeps features locked below their level and names them where they unlock", () => {
    for (const f of FEATURE_UNLOCKS) expect(featureUnlocked(f.key, 1)).toBe(false);
    expect(featureUnlocked("sentinels", 2)).toBe(true);
    expect(featureUnlocked("timeline", 9)).toBe(false);
    expect(featureUnlocked("timeline", 10)).toBe(true);
    expect(featureUnlocked("kpis", 19)).toBe(false);
    expect(featureUnlocked("kpis", 20)).toBe(true);
    expect(unlocksAt(2)).toContain("Sentinels");
    expect(unlocksAt(10)).toContain("Timeline");
    expect(unlocksAt(15)).not.toContain("Calls");
    expect(unlocksAt(20)).toContain("KPIs");
    expect(featureUnlocked("playtest", 14)).toBe(false);
    expect(featureUnlocked("playtest", 15)).toBe(true);
    expect(unlocksAt(15)).toContain("Playtest");
    expect(nextUnlock(9)?.level).toBe(10);
    expect(nextUnlock(9)?.labels).toContain("Timeline");
  });

  it("lists features in level order for reveal and replay", () => {
    expect(FEATURE_UNLOCKS.map((f) => f.key)).toEqual(["sentinels", "timeline", "playtest", "kpis"]);
    expect(featuresAt(15)).toEqual(["playtest"]);
    expect(featuresAt(16)).toEqual([]);
    expect(featuresAt(3)).toEqual([]);
  });

  it("checks a saved style against the level", () => {
    expect(styleUnlocked({ shape: "ant", color: "umber" }, 1)).toBe(true);
    expect(styleUnlocked({ shape: "mosquito", color: "umber" }, 30)).toBe(false);
    expect(styleUnlocked({ shape: "mosquito", color: "plum" }, 31)).toBe(true);
  });

  it("lists shapes and colours in ascending level order", () => {
    for (const list of [SHAPE_UNLOCKS, COLOR_UNLOCKS]) {
      const lvs = list.map((u) => u.lv);
      expect(lvs).toEqual([...lvs].sort((a, b) => a - b));
    }
  });

  it("keeps a shape a surprise in the next unlock", () => {
    expect(nextUnlock(24)).toEqual({ level: 25, labels: ["a new bug"] });
    expect(unlocksAt(25)).toEqual(["Beetle"]);
  });

  it("says what the next unlock is", () => {
    expect(nextUnlock(1)).toEqual({ level: 2, labels: ["Tester", "3 agents at once", "Sentinels"] });
    expect(nextUnlock(4)).toEqual({ level: 5, labels: ["Crimson", "6 agents at once", "a golden bell every 5 levels"] });
    expect(nextUnlock(33)).toEqual({ level: 34, labels: ["Sales"] });
    expect(nextUnlock(34)).toBeNull();
  });
});

describe("score", () => {
  it("counts a merge at what the server scored it, or 1× from before it did", () => {
    const cards = [
      card({ id: "a", status: "merged", storyPoints: 5 }),
      card({ id: "b", status: "merged", storyPoints: 3 }),
      card({ id: "c", status: "running", storyPoints: 8 }),
    ];
    expect(scoreOf(cards).earned).toBe(8);
    cards[0] = { ...cards[0]!, mergePoints: 13, mergeMultiplier: 2.5 };
    expect(scoreOf(cards).earned).toBe(16);
  });

  it("adds an epic's story points once it merges", () => {
    const cards = [
      card({ id: "e1", kind: "epic", epicId: null, status: "merged" }),
      card({ id: "a", status: "merged", storyPoints: 5 }),
      card({ id: "b", status: "merged", storyPoints: 2 }),
    ];
    expect(scoreOf(cards).earned).toBe(14);
  });

  it("tallies an epic's merges and its bonus, and nothing of another epic's", () => {
    const epic = card({ id: "e1", kind: "epic", epicId: null, status: "merged" });
    const cards = [
      epic,
      card({ id: "a", status: "merged", storyPoints: 5, mergePoints: 10, mergeMultiplier: 2 }),
      card({ id: "b", status: "merged", storyPoints: 2 }),
      card({ id: "x", epicId: "e2", status: "merged", storyPoints: 8 }),
    ];
    const tally = epicTally(epic, cards);
    expect(tally.tickets.map((t) => [t.key, t.pts, t.mult])).toEqual([
      ["A", 10, 2],
      ["B", 2, 1],
    ]);
    expect(tally.bonus).toBe(7);
    expect(tally.total).toBe(19);
  });

  it("charges for bugs in points but never in XP", () => {
    const cards = [
      card({ id: "a", status: "merged", storyPoints: 8 }),
      card({ id: "bug", kind: "epic", epicId: null, title: "Toast flickers on narrow screens", status: "draft", workType: "bug" }),
    ];
    const s = scoreOf(cards);
    expect(s.earned).toBe(8);
    expect(s.points).toBe(8 - BUG_COST);
    expect(s.bugs).toBe(1);
    expect(s.squashed).toBe(0);
  });

  it("costs bug points for a ticket typed bug whose title has no bug words", () => {
    const t = card({ id: "n", epicId: null, title: "Rename the sidebar", status: "ready", workType: "bug" });
    expect(isBug(t, new Map())).toBe(true);
    expect(scoreOf([t]).bugs).toBe(1);
    expect(scoreOf([t]).points).toBe(0);
  });

  it("squashes a bug report once it leaves the Backlog", () => {
    const bug = card({ id: "b", epicId: null, title: "Fix the broken badge", status: "ready", workType: "bug" });
    expect(isBug(bug, new Map())).toBe(true);
    expect(isSquashed(bug)).toBe(true);
    expect(scoreOf([bug]).squashed).toBe(1);
  });

  const bugEpic = card({ id: "e1", kind: "epic", title: "Fix the flickering board", epicId: null, workType: "bug" });
  const featureEpic = card({ id: "e2", kind: "epic", title: "Add dark mode", epicId: null });
  const epics = new Map([bugEpic, featureEpic].map((e) => [e.id, e]));

  it("counts a ticket of a bug Epic as a bug, and of a feature Epic as not", () => {
    expect(isBug(card({ id: "t1", title: "Add dark mode", epicId: "e1" }), epics)).toBe(true);
    expect(isBug(card({ id: "t2", title: "Fix the badge", epicId: "e2" }), epics)).toBe(false);
  });

  it("reads a ticket with no Epic by its own work type", () => {
    expect(isBug(card({ id: "t3", title: "Add dark mode", epicId: null, workType: "bug" }), epics)).toBe(true);
    expect(isBug(card({ id: "t4", title: "Add dark mode", epicId: null }), epics)).toBe(false);
  });

  it("does not read a bug from words in the title", () => {
    const text = card({ id: "w", epicId: null, title: "Fix the error page" });
    expect(isBug(text, new Map())).toBe(false);
    expect(scoreOf([text]).bugs).toBe(0);
  });

  it("docks points only for cards marked as bugs, never for spikes", () => {
    const base = { kind: "epic" as const, epicId: null, status: "draft" as const };
    const earned = card({ id: "m", status: "merged", storyPoints: 8 });
    expect(scoreOf([earned, card({ id: "p", ...base, title: "Fix the error page" })]).points).toBe(8);
    expect(scoreOf([earned, card({ id: "b", ...base, workType: "bug" })]).points).toBe(8 - BUG_COST);
    const spike = card({ id: "s", ...base, workType: "spike" });
    expect(scoreOf([earned, spike]).points).toBe(8);
    expect(isSpike(spike)).toBe(true);
    expect(isBug(spike, new Map())).toBe(false);
  });

  it("counts a standalone ticket marked as a bug", () => {
    const t = card({ id: "s1", epicId: "holder", detached: true, workType: "bug" });
    expect(isBug(t, new Map())).toBe(true);
    expect(scoreOf([t]).bugs).toBe(1);
  });

  it("squashes a bug ticket only once it is merged", () => {
    expect(isSquashed(card({ id: "t", epicId: "e1", status: "review" }))).toBe(false);
    expect(isSquashed(card({ id: "t", epicId: "e1", status: "merged" }))).toBe(true);
  });

  it("scores a bug Epic's tickets as one bug, the Epic", () => {
    const tickets = ["a", "b", "c"].map((id) => card({ id, epicId: "e1" }));
    const s = scoreOf([bugEpic, ...tickets]);
    expect(s.bugs).toBe(1);
    expect(s.points).toBe(0);
  });
});

describe("heat", () => {
  it("adds half a multiplier per recent merge, up to six", () => {
    expect(mergeScore(4, 0)).toEqual({ pts: 4, mult: 1 });
    expect(mergeScore(4, 1)).toEqual({ pts: 6, mult: 1.5 });
    expect(mergeScore(4, 10).mult).toBe(1 + 0.5 * HEAT_MAX);
    expect(mergeScore(null, 0).pts).toBe(1);
  });

  it("reads the heat off the board: recent merges, newest six, until they expire", () => {
    const at = (ms: number) => new Date(ms).toISOString();
    const cards = Array.from({ length: 8 }, (_, i) =>
      card({ id: `m${i}`, status: "merged", mergedAt: at(i * 1000) }),
    );
    expect(heatStacks(cards, 7_500)).toHaveLength(HEAT_MAX);
    expect(heatStacks(cards, 7_000 + HEAT_WINDOW_MS)).toHaveLength(0);
    expect(heatStacks(cards, 1_500 + HEAT_WINDOW_MS)).toHaveLength(6);
  });

  it("grades yield", () => {
    expect(gradeOf(5).grade).toBe("S");
    expect(gradeOf(4.5).grade).toBe("S");
    expect(gradeOf(3.5).grade).toBe("A");
    expect(gradeOf(2.5).grade).toBe("B");
    expect(gradeOf(2.49).grade).toBe("C");
  });

  it("does not give S to a back-to-back epic with minimal heat", () => {
    // 1× throughout plus the completion bonus is exactly 2.0.
    expect(gradeOf(2).grade).toBe("C");
  });

  it("spreads the measured yields across grades", () => {
    const yields = [2, 2.5, 3, 3.5, 4, 4.5, 5];
    expect(new Set(yields.map((y) => gradeOf(y).grade)).size).toBe(4);
  });
});

describe("timeline", () => {
  const at = new Date(2026, 8, 23, 12);
  const daysAgo = (n: number) => new Date(2026, 8, 23 - n, 10).toISOString();

  it("burns down merged story points and forecasts the rest", () => {
    const cards = [
      card({ id: "e1", kind: "epic", epicId: null, status: "ready" }),
      card({ id: "a", status: "merged", storyPoints: 5, startedAt: daysAgo(4), updatedAt: daysAgo(2) }),
      card({ id: "b", status: "running", storyPoints: 3, startedAt: daysAgo(1) }),
      card({ id: "c", status: "waiting", storyPoints: 2, dependsOn: ["b"] }),
    ];
    const tl = buildTimeline(cards, at);

    expect(tl.days).toHaveLength(WINDOW_DAYS);
    expect(tl.total).toBe(10);
    expect(tl.remaining).toBe(5);
    expect(tl.days[TODAY - 2]!.sp).toBe(5);
    expect(tl.forecast).toBeGreaterThan(tl.now);

    const [epic] = tl.epics;
    expect(epic).toMatchObject({ doneSp: 5, totalSp: 10, merged: false });
    // 1× on the tickets plus the bonus to come.
    expect(epic!.grade?.grade).toBe("C");
    const planned = epic!.tickets.find((t) => t.id === "c")!;
    const running = epic!.tickets.find((t) => t.id === "b")!;
    expect(planned.start).toBeGreaterThanOrEqual(running.end);
  });

  it("counts a merge streak back from today", () => {
    const cards = [
      card({ id: "a", status: "merged", updatedAt: daysAgo(0) }),
      card({ id: "b", status: "merged", updatedAt: daysAgo(1) }),
      card({ id: "c", status: "merged", updatedAt: daysAgo(3) }),
    ];
    expect(buildTimeline(cards, at).streak).toBe(2);
  });

  describe("with an offset", () => {
    const cards = [
      card({ id: "e1", kind: "epic", epicId: null, status: "ready" }),
      card({ id: "a", status: "merged", storyPoints: 5, updatedAt: daysAgo(30) }),
      card({ id: "b", status: "merged", storyPoints: 3, updatedAt: daysAgo(1) }),
      card({ id: "c", status: "review", storyPoints: 2 }),
    ];

    it("is identical to the live window at offset 0", () => {
      expect(buildTimeline(cards, at, 0)).toEqual(buildTimeline(cards, at));
    });

    it("steps the window back by whole days and keeps its length", () => {
      const live = buildTimeline(cards, at);
      const past = buildTimeline(cards, at, WINDOW_DAYS);
      expect(past.days).toHaveLength(WINDOW_DAYS);
      expect(live.start.getTime() - past.start.getTime()).toBe(WINDOW_DAYS * 86_400_000);
    });

    it("counts a ticket merged after the window as still open", () => {
      const past = buildTimeline(cards, at, WINDOW_DAYS);
      expect(past.total).toBe(10);
      expect(past.days[4]!.sp).toBe(5);
      expect(past.days.at(-1)!.remaining).toBe(5);
      expect(past.remaining).toBe(5);
    });

    it("has no present: no forecast, boost or live now", () => {
      const past = buildTimeline(cards, at, WINDOW_DAYS);
      expect(past.forecast).toBeNull();
      expect(past.boost).toBeNull();
      expect(past.now).toBe(WINDOW_DAYS);
    });
  });

  it("leaves work merged before the window out of the burndown", () => {
    const cards = [
      card({ id: "a", status: "merged", storyPoints: 8, updatedAt: daysAgo(40) }),
      card({ id: "b", status: "ready", storyPoints: 2 }),
    ];
    const tl = buildTimeline(cards, at);
    expect(tl.total).toBe(2);
    expect(tl.forecast).toBeNull();
  });
});

describe("isEpicComplete", () => {
  const epicWith = (...statuses: BoardCard["status"][]) => {
    const tl = buildTimeline(
      [
        card({ id: "e1", kind: "epic", epicId: null }),
        ...statuses.map((status, i) => card({ id: `t${i}`, status, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString() })),
      ],
      new Date(),
    );
    return tl.epics[0]!;
  };

  it("is true when every ticket is done", () => {
    expect(isEpicComplete(epicWith("merged", "merged"))).toBe(true);
  });
  it("is false with a ticket in progress, planned or in review", () => {
    expect(isEpicComplete(epicWith("merged", "running"))).toBe(false);
    expect(isEpicComplete(epicWith("merged", "ready"))).toBe(false);
    expect(isEpicComplete(epicWith("merged", "review"))).toBe(false);
  });
  it("is false for an epic without tickets", () => {
    expect(isEpicComplete({ ...epicWith("merged"), tickets: [] })).toBe(false);
  });
});

describe("the level cap", () => {
  const merged = (pts: number) => card({ id: `m${pts}`, status: "merged", mergePoints: pts });

  it("stops levelOf at Lv 99, reached at 4900 XP", () => {
    expect(MAX_XP).toBe(4900);
    expect(levelOf(4850)).toBe(98);
    expect(levelOf(4900)).toBe(MAX_LEVEL);
    expect(levelOf(100_000)).toBe(MAX_LEVEL);
    expect(isMaxLevel(98)).toBe(false);
    expect(isMaxLevel(99)).toBe(true);
  });

  it("keeps earning points past the cap while XP stops", () => {
    const s = scoreOf([merged(4900), merged(8)]);
    expect(s.level).toBe(99);
    expect(s.earned).toBe(4908);
    expect(s.xp).toBe(4900);
    expect(s.points).toBe(4908);
    expect(s.intoLevel).toBe(XP_PER_LEVEL);
  });

  it("makes Queens and golden bells unlimited only at Lv 99", () => {
    expect(queensEarned(99)).toBe(Infinity);
    expect(goldenBellsLeft(99, 500)).toBe(Infinity);
    expect(queensEarned(98)).toBe(97);
    expect(goldenBellsLeft(98, 3)).toBe(16);
  });
});
