import { describe, expect, it } from "vitest";
import { scrollEdges } from "./scroll-edges";

describe("scrollEdges", () => {
  it("shows no edge when everything fits", () => {
    expect(scrollEdges(0, 800, 800)).toEqual({ start: false, end: false });
  });
  it("shows only the end at the left", () => {
    expect(scrollEdges(0, 800, 1300)).toEqual({ start: false, end: true });
  });
  it("shows both edges in the middle", () => {
    expect(scrollEdges(200, 800, 1300)).toEqual({ start: true, end: true });
  });
  it("shows only the start at the right end, despite fractions", () => {
    expect(scrollEdges(499.6, 800, 1300)).toEqual({ start: true, end: false });
  });
});
