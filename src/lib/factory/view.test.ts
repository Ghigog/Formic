import { describe, expect, it } from "vitest";
import { makeCard } from "@/test/cards";
import { loadOf } from "./view";

describe("a board's load", () => {
  it("counts cards and story points by the column each card stands in", () => {
    const load = loadOf([
      makeCard({ status: "running", storyPoints: 5 }),
      makeCard({ status: "running", storyPoints: 3 }),
      makeCard({ status: "review", storyPoints: 8 }),
      makeCard({ status: "draft", storyPoints: null }),
    ]);
    expect(load.in_progress).toEqual({ cards: 2, points: 8 });
    expect(load.in_review).toEqual({ cards: 1, points: 8 });
    expect(load.backlog).toEqual({ cards: 1, points: 0 });
    expect(load.done).toBeUndefined();
  });

  it("is empty for an empty board", () => {
    expect(loadOf([])).toEqual({});
  });
});
