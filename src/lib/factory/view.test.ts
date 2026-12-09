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
      makeCard({ status: "queued", storyPoints: 13 }),
      makeCard({ status: "running", storyPoints: null }),
      makeCard({ status: "merged", storyPoints: 2 }),
    ]);
    // A queued ticket is not in the building yet, nor a merged one still in
    // it; an unsized one counts as a point.
    expect(load.in_progress).toEqual({ cards: 3, points: 9 });
    expect(load.in_review).toEqual({ cards: 1, points: 8 });
    expect(load.backlog).toEqual({ cards: 1, points: 1 });
    expect(load.done).toBeUndefined();
  });

  it("is empty for an empty board", () => {
    expect(loadOf([])).toEqual({});
  });
});
