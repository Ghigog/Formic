import { describe, expect, it } from "vitest";
import { MAX_MOCKUP_HTML, mockupMarker, mockupSchema, parseMockupMarker } from "./mockup";

describe("a mockup", () => {
  it("round-trips through its chat marker", () => {
    expect(parseMockupMarker(mockupMarker("att_9", "lo-fi"))).toEqual({ attachmentId: "att_9", fidelity: "lo-fi" });
    expect(parseMockupMarker(mockupMarker("att_9", "hi-fi"))?.fidelity).toBe("hi-fi");
  });

  it("is null for any other message", () => {
    for (const m of ["", "hello", "[mockup:att_9 medium]", "see [mockup:a lo-fi] here", null]) expect(parseMockupMarker(m)).toBeNull();
  });

  it("caps its size and needs a known fidelity", () => {
    expect(mockupSchema.safeParse({ fidelity: "lo-fi", html: "<p>x</p>" }).success).toBe(true);
    expect(mockupSchema.safeParse({ fidelity: "lo-fi", html: "x".repeat(MAX_MOCKUP_HTML + 1) }).success).toBe(false);
    expect(mockupSchema.safeParse({ fidelity: "mid", html: "x" }).success).toBe(false);
  });
});
