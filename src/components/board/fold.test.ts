import { describe, expect, it } from "vitest";
import { columnFold } from "./fold";

const base = { tablet: true, empty: false, tapped: false, manual: false };

describe("columnFold", () => {
  it("folds an empty column automatically in the tablet band", () => {
    expect(columnFold({ ...base, empty: true })).toBe("auto");
  });
  it("leaves a column with cards open", () => {
    expect(columnFold(base)).toBeNull();
  });
  it("stays open once tapped", () => {
    expect(columnFold({ ...base, empty: true, tapped: true })).toBeNull();
  });
  it("lets a manual fold win over everything", () => {
    expect(columnFold({ ...base, manual: true })).toBe("manual");
    expect(columnFold({ ...base, manual: true, empty: true, tapped: true })).toBe("manual");
  });
  it("folds nothing outside the band", () => {
    expect(columnFold({ tablet: false, empty: true, tapped: false, manual: true })).toBeNull();
  });
});
