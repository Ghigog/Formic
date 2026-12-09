import { describe, expect, it } from "vitest";
import { finishedSecurity, securityStars, type SecurityReport } from "./security";

type Finding = SecurityReport["findings"][number];
const f = (verdict: Finding["verdict"], severity: Finding["severity"]): Finding => ({ verdict, severity, title: "t", ref: null, detail: "d" });
const run = (findings: Finding[], complete = true, profile: SecurityReport["profile"] = "standard") => ({ findings, complete, profile });

describe("securityStars", () => {
  it("is 5 only for a complete run with nothing confirmed or open", () => {
    expect(securityStars(run([]))).toBe(5);
    expect(securityStars(run([], false))).toBe(4);
    expect(securityStars(run([], true, "quick"))).toBe(4);
    expect(securityStars(run([f("needs_validation", null)]))).toBe(4);
  });

  it("takes the worst confirmed severity", () => {
    expect(securityStars(run([f("confirmed", "informational")]))).toBe(4);
    expect(securityStars(run([f("confirmed", "low"), f("confirmed", "medium")]))).toBe(3);
    expect(securityStars(run([f("confirmed", "high")]))).toBe(2);
    expect(securityStars(run([f("confirmed", "medium"), f("confirmed", "critical")]))).toBe(1);
  });
});

describe("finishedSecurity", () => {
  const report = (findings: Finding[], extra: Partial<SecurityReport> = {}) => ({
    quote: " q ",
    summary: " s ",
    profile: "standard",
    complete: true,
    coverage: "Everything.",
    findings,
    hardening: [],
    likes: [],
    ...extra,
  });

  it("ignores a severity on a lead that is not confirmed", () => {
    const done = finishedSecurity(report([f("needs_validation", "critical")]));
    expect(done).toMatchObject({ ok: true, value: { stars: 4, quote: "q", summary: "s" } });
  });

  it("refuses a confirmed finding with no severity", () => {
    expect(finishedSecurity(report([f("confirmed", null)]))).toEqual({ ok: false, problem: "A confirmed finding has no severity." });
  });

  it("lists confirmed findings worst first, and says when the audit was partial", () => {
    const done = finishedSecurity(report([f("confirmed", "low"), f("confirmed", "critical")], { complete: false, coverage: "Only the API." }));
    if (!done.ok) throw new Error(done.problem);
    expect(done.value.report.wrong.map((p) => p.text)).toEqual(["Critical: t. d", "Low: t. d"]);
    expect(done.value.report.missing.at(-1)!.text).toBe("Partial audit (standard, incomplete): Only the API.");
  });

  it("refuses a report of the wrong shape", () => {
    expect(finishedSecurity({ checks: [] })).toMatchObject({ ok: false });
  });
});
