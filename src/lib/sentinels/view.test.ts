import { describe, expect, it } from "vitest";
import type { AuditRecord } from "@/lib/db/repository";
import { SENTINELS } from "./roster";
import { STALE_AFTER_MS, sentinelStates } from "./view";

const T0 = Date.parse("2026-09-27T10:00:00Z");

function audit(patch: Partial<AuditRecord>): AuditRecord {
  return {
    id: Math.random().toString(36),
    projectId: "p",
    sentinel: "secops",
    kind: "audit",
    status: "done",
    log: [],
    stars: 3,
    quote: "q",
    summary: "s",
    report: { likes: [], dislikes: [], wrong: [], missing: [] },
    rubric: null,
    error: null,
    model: "m",
    files: [],
    commitSha: null,
    runnerJob: null,
    runnerAgent: null,
    epicId: null,
    startedAt: new Date(T0),
    finishedAt: new Date(T0 + 1000),
    ...patch,
  };
}

describe("sentinelStates", () => {
  it("has every sentinel, unaudited ones empty", () => {
    const s = sentinelStates([], T0);
    expect(Object.keys(s)).toHaveLength(12);
    expect(s.secops).toMatchObject({ stars: null, running: null, error: null });
  });

  it("carries the newest audit's commit, and null for one without", () => {
    const first = audit({ commitSha: "abc1234", startedAt: new Date(T0) });
    const second = audit({ commitSha: "def5678", startedAt: new Date(T0 + 5000), finishedAt: new Date(T0 + 6000) });
    expect(sentinelStates([first, second], T0).secops!.commitSha).toBe("def5678");
    expect(sentinelStates([first], T0).secops).toMatchObject({ commitSha: "abc1234", at: new Date(T0 + 1000).toISOString() });
    expect(sentinelStates([audit({})], T0).secops!.commitSha).toBeNull();
  });

  it("exposes the epic made from the latest done audit", () => {
    const marked = audit({ id: "a1", epicId: "e1" });
    expect(sentinelStates([marked], T0).secops).toMatchObject({ auditId: "a1", epicId: "e1" });
    const newer = audit({ startedAt: new Date(T0 + 5000) });
    expect(sentinelStates([marked, newer], T0 + 9000).secops!.epicId).toBeNull();
    const running = audit({ status: "running", stars: null, startedAt: new Date(T0 + 5000) });
    expect(sentinelStates([marked, running], T0 + 6000).secops!.epicId).toBe("e1");
    const failed = audit({ status: "failed", stars: null, startedAt: new Date(T0 + 5000) });
    expect(sentinelStates([marked, failed], T0 + 6000).secops!.epicId).toBe("e1");
  });

  it("holds a sentinel while the Epic made from its report is open", () => {
    const marked = audit({ id: "a1", epicId: "e1" });
    expect(sentinelStates([marked], T0, [], { e1: "EPIC-7" }).secops!.hold).toEqual({ epicId: "e1", key: "EPIC-7" });
    expect(sentinelStates([marked], T0, [], {}).secops!.hold).toBeNull();
    expect(sentinelStates([audit({})], T0, [], { e1: "EPIC-7" }).secops!.hold).toBeNull();
  });

  it("keeps holding when a newer report has no Epic but an older one's is still open", () => {
    const marked = audit({ id: "a1", epicId: "e1" });
    const newer = audit({ id: "a2", startedAt: new Date(T0 + 5000), finishedAt: new Date(T0 + 6000) });
    const s = sentinelStates([marked, newer], T0 + 9000, [], { e1: "EPIC-7" }).secops!;
    expect(s.hold).toEqual({ epicId: "e1", key: "EPIC-7" });
    expect(s.epicId).toBeNull();
    expect(sentinelStates([marked, newer], T0 + 9000, [], {}).secops!.hold).toBeNull();
  });

  it("keeps the last report while a new run is going", () => {
    const s = sentinelStates(
      [audit({ stars: 4 }), audit({ status: "running", stars: null, log: ["Listing files"], startedAt: new Date(T0 + 5000) })],
      T0 + 6000,
    );
    expect(s.secops!.stars).toBe(4);
    expect(s.secops!.running?.log).toEqual(["Listing files"]);
  });

  it("keeps the last report when the new run fails, and says why", () => {
    const s = sentinelStates(
      [audit({ stars: 2 }), audit({ status: "failed", stars: null, error: "No key", startedAt: new Date(T0 + 5000) })],
      T0 + 6000,
    );
    expect(s.secops).toMatchObject({ stars: 2, error: "No key", running: null });
  });

  it("treats a run that never finished as failed", () => {
    const s = sentinelStates([audit({ status: "running", stars: null })], T0 + STALE_AFTER_MS + 1);
    expect(s.secops!.running).toBeNull();
    expect(s.secops!.error).toMatch(/stopped/);
  });

  it("keeps the rubric apart from the report, and says when it changed since", () => {
    const rubric = (bar: string) => ({ context: "c", rungs: [{ stars: 2, checks: [{ id: "2a", text: bar, how: "h" }] }] });
    const calibration = audit({ sentinel: "qa", kind: "calibrate", stars: null, report: null, rubric: rubric("old"), startedAt: new Date(T0 - 9000) });
    const scored = audit({ sentinel: "qa", rubric: rubric("old") });
    let s = sentinelStates([calibration, scored], T0 + 2000).qa!;
    expect(s).toMatchObject({ stars: 3, rubric: { rubric: rubric("old") }, rubricChanged: false, running: null, error: null });

    const again = audit({ sentinel: "qa", kind: "calibrate", stars: null, report: null, rubric: rubric("new"), startedAt: new Date(T0 + 5000) });
    s = sentinelStates([calibration, scored, again], T0 + 9000).qa!;
    expect(s).toMatchObject({ stars: 3, rubric: { rubric: rubric("new") }, scoredWith: rubric("old"), rubricChanged: true });

    const running = audit({ sentinel: "qa", kind: "calibrate", status: "running", stars: null, rubric: null, startedAt: new Date(T0 + 8000) });
    s = sentinelStates([calibration, scored, running], T0 + 9000).qa!;
    expect(s.running).toMatchObject({ kind: "calibrate" });
    expect(s.rubric?.rubric).toEqual(rubric("old"));
  });

  it("gives the security Sentinel no rubric, even one it calibrated before it ran Cloudflare's audit", () => {
    const rubric = { context: "c", rungs: [{ stars: 2, checks: [{ id: "2a", text: "old", how: "h" }] }] };
    const calibration = audit({ kind: "calibrate", stars: null, report: null, rubric, startedAt: new Date(T0 - 9000) });
    const scored = audit({ rubric });
    expect(sentinelStates([calibration, scored], T0 + 2000).secops).toMatchObject({ stars: 3, rubric: null, scoredWith: null, rubricChanged: false });
  });

  describe("auditStale", () => {
    const threshold = SENTINELS.find((s) => s.id === "secops")!.staleAfterPoints;
    const after = T0 + 5000;
    const shipped = (points: number, doneAt = after) => [{ doneAt, points }];

    it("is stale when Done points since the audit exceed the threshold", () => {
      const s = sentinelStates([audit({})], T0, shipped(threshold + 1)).secops!;
      expect(s).toMatchObject({ doneSince: threshold + 1, auditStale: true });
    });

    it("is not stale at the threshold", () => {
      expect(sentinelStates([audit({})], T0, shipped(threshold)).secops).toMatchObject({ auditStale: false });
    });

    it("does not count tickets that reached Done before the audit finished", () => {
      const s = sentinelStates([audit({})], T0, shipped(threshold + 10, T0 + 1000)).secops!;
      expect(s).toMatchObject({ doneSince: 0, auditStale: false });
    });

    it("is never stale without an audit", () => {
      expect(sentinelStates([], T0, shipped(1000)).secops).toMatchObject({ doneSince: 0, auditStale: false });
    });
  });

  describe("with the audits latestAudits keeps", () => {
    it("computes what the full history does", () => {
      const rubric = { checks: [] } as never;
      const at = (n: number) => new Date(T0 + n * 60_000);
      const history: AuditRecord[] = [];
      for (const sentinel of ["secops", "qa"]) {
        for (let i = 0; i < 12; i++) {
          history.push(
            audit({
              sentinel,
              startedAt: at(i),
              finishedAt: at(i + 0.5),
              stars: (i % 5) + 1,
              // An old report whose Epic is still open, then calibrate and done runs.
              epicId: i === 1 ? `epic-${sentinel}` : null,
              ...(i % 4 === 3 ? { kind: "calibrate" as const, rubric } : {}),
            }),
          );
        }
        history.push(audit({ sentinel, startedAt: at(20), status: "failed", stars: null, error: "boom" }));
      }
      const newest = (pred: (a: AuditRecord) => boolean) => (s: string) =>
        history.filter((a) => a.sentinel === s && pred(a)).at(-1);
      const kept = new Set<AuditRecord>();
      for (const s of ["secops", "qa"]) {
        for (const pick of [
          newest(() => true)(s),
          newest((a) => a.kind === "audit" && a.status === "done")(s),
          newest((a) => a.kind === "calibrate" && a.status === "done" && !!a.rubric)(s),
        ])
          if (pick) kept.add(pick);
      }
      for (const a of history.filter((x) => x.epicId)) kept.add(a);
      const slim = history.filter((a) => kept.has(a));
      expect(slim.length).toBeLessThan(history.length);

      const open = { "epic-secops": "S-1", "epic-qa": "Q-1" };
      const now = T0 + 30 * 60_000;
      const full = sentinelStates(history, now, [], open);
      expect(sentinelStates(slim, now, [], open)).toEqual(full);
      expect(full.secops).toMatchObject({ error: "boom", hold: { epicId: "epic-secops", key: "S-1" } });
    });
  });
});

describe("sentinelStates edits", () => {
  it("lists each Sentinel's applied fixes by check id, oldest first", () => {
    const c = (text: string) => ({ id: "5b", text, how: "h" });
    const fix = (sentinel: string, before: string, after: string, at: string) => ({
      sentinel,
      checkId: "5b",
      before: c(before),
      after: c(after),
      approver: "Ada",
      approvedAt: at,
    });
    const s = sentinelStates([], T0, [], {}, [
      fix("secops", "b", "c", "2026-09-02T00:00:00.000Z"),
      fix("secops", "a", "b", "2026-09-01T00:00:00.000Z"),
      fix("architect", "x", "y", "2026-09-01T00:00:00.000Z"),
    ]);
    expect(s.secops!.edits["5b"]!.map((e) => e.before.text)).toEqual(["a", "b"]);
    expect(s.secops!.edits["5b"]![0]).toMatchObject({ approver: "Ada", approvedAt: "2026-09-01T00:00:00.000Z" });
    expect(s.cartographer?.edits ?? {}).toEqual({});
  });
});
