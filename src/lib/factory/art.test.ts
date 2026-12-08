import { describe, expect, it } from "vitest";
import { BUILDING_TYPES } from "@/lib/domain/factory";
import { BRIGHT, DARK, artFor, type ArtKind } from "./art";

const KINDS: ArtKind[] = [...BUILDING_TYPES, "colony", "pile"];

/** Every number a shape draws at: its points, its path and its centre. */
function numbers(kind: ArtKind): number[] {
  return artFor(kind).flatMap((s) =>
    Object.entries(s.attrs)
      .filter(([k]) => ["points", "d", "cx", "cy"].includes(k))
      .flatMap(([, v]) => String(v).match(/-?\d+(\.\d+)?/g) ?? [])
      .map(Number),
  );
}

/** The highest point of a building: how tall it stands on its pad. */
function top(kind: ArtKind): number {
  const ys = artFor(kind).flatMap((s) =>
    s.tag === "polygon" || s.tag === "polyline"
      ? String(s.attrs.points)
          .split(" ")
          .map((p) => Number(p.split(",")[1]))
      : [],
  );
  return Math.min(...ys);
}

describe("the buildings", () => {
  it("are drawn for every pre-fab building, the colony and the pile", () => {
    for (const kind of KINDS) expect(artFor(kind).length).toBeGreaterThan(8);
  });

  it("use two browns and nothing else", () => {
    for (const kind of BUILDING_TYPES) {
      const colours = new Set(
        artFor(kind)
          .flatMap((s) => [s.attrs.fill, s.attrs.stroke])
          .filter((c) => c && c !== "none"),
      );
      expect([...colours].sort()).toEqual([DARK, BRIGHT].sort());
    }
  });

  it("keep the pile's nutrients white and the anthill's crater dark", () => {
    expect(
      artFor("pile").filter((s) => s.attrs.fill === "#FFFFFF"),
    ).toHaveLength(14);
    expect(
      artFor("colony").some(
        (s) => s.tag === "ellipse" && s.attrs.fill === "#1A0D08",
      ),
    ).toBe(true);
  });

  it("stand on the same pad, inside the box they are drawn in", () => {
    for (const kind of KINDS) {
      expect(artFor(kind)[0]!.attrs.points).toBe(
        artFor("product")[0]!.attrs.points,
      );
      const all = numbers(kind);
      expect(all.every(Number.isFinite)).toBe(true);
      expect(Math.max(...all)).toBeLessThanOrEqual(152);
    }
  });

  it("each have their own outline: no two reach the same height", () => {
    const tops = BUILDING_TYPES.map(top);
    expect(new Set(tops).size).toBe(tops.length);
  });

  it("are worked out once", () => {
    expect(artFor("coders")).toBe(artFor("coders"));
  });
});
