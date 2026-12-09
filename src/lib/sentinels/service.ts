import "server-only";

import { repository } from "@/lib/db";
import type { AuditKind, RubricFix } from "@/lib/db/repository";
import { launch } from "@/lib/agents/pipeline";
import { sentinelAgent } from "@/lib/agents/presets";
import { projectFor } from "@/lib/board/project";
import { credentialsForProject } from "@/lib/auth/credentials";
import { vcs } from "@/lib/vcs";
import { cancelJob, startCliSentinel } from "@/lib/runner/runner";
import { CANNED } from "./canned";
import { runAudit } from "./agent";
import { cannedChecks, cannedRubric, scoredReport, type Goal } from "./rubric";
import { gatherEvidence } from "./gather";
import { failRevision, isApproved, landRevision } from "./revise";

/** Bytes of repository a sentinel downloads at most. */
const SNAPSHOT_BUDGET = 80_000_000;

/** What a snapshot keeps: text a sentinel could read, and lockfiles whole. */
function snapshotWanted(path: string, size: number): boolean {
  if (/(^|\/)(package-lock\.json|npm-shrinkwrap\.json)$/.test(path)) return size <= 30_000_000;
  if (/(^|\/)(node_modules|\.git|dist|build|out|\.next|coverage|vendor)\//.test(path)) return false;
  if (/\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|eot|mp3|mp4|wav|ogg|pdf|zip|gz|tgz|wasm|bin|exe|dll|so|dylib|lockb)$/i.test(path)) return false;
  return size <= 400_000;
}
import { scoreOf } from "@/lib/colony/game";
import { isUnlocked, sentinel as findSentinel, stepsFor, usesRubric } from "./roster";
import { factsOnlyReport } from "./security";
import { columnOf } from "@/lib/domain/status";
import { SENTINEL_STOPPED, sentinelStates, type AppliedFix, type OpenEpics, type SentinelStates, type Shipped } from "./view";

/**
 * Summoning a sentinel: calibrating writes its rubric for the project, and
 * auditing scores the code against that rubric. Either run is journalled
 * before it starts and runs detached, and the page follows it by reading the
 * journal, so a run on one server instance shows up on a page served by
 * another.
 */

export async function sentinelsFor(projectId: string): Promise<SentinelStates> {
  const repo = repository();
  const [audits, shipped] = await Promise.all([repo.latestAudits(projectId), shippedTickets(projectId)]);
  const epicIds = [...new Set(audits.map((a) => a.epicId).filter((id): id is string => !!id))];
  const openEpics: OpenEpics = {};
  await Promise.all(
    epicIds.map(async (id) => {
      const card = await repo.cardById(id);
      if (card && card.kind === "epic" && !card.archived && columnOf(card) !== "done") openEpics[id] = card.key;
    }),
  );
  return sentinelStates(audits, Date.now(), shipped, openEpics, await appliedFixes(projectId));
}

/** The project's applied rubric fixes, with their approvers' names. */
async function appliedFixes(projectId: string): Promise<AppliedFix[]> {
  const repo = repository();
  const applied = (await repo.rubricFixesFor(projectId)).filter(
    (f) => f.status === "applied" && f.before && f.after && f.approvedAt,
  );
  const names = new Map<string, string>();
  await Promise.all(
    [...new Set(applied.map((f) => f.approvedBy).filter((id): id is string => !!id))].map(async (id) => {
      const user = await repo.userById(id);
      if (user) names.set(id, user.name ?? user.login);
    }),
  );
  return applied.map((f) => ({
    sentinel: f.sentinel,
    checkId: f.checkId,
    before: f.before!,
    after: f.after!,
    approver: (f.approvedBy && names.get(f.approvedBy)) || "someone",
    approvedAt: f.approvedAt!.toISOString(),
  }));
}

/** When each ticket in or past Done first got there, with its points; unestimated tickets are worth 0. */
async function shippedTickets(projectId: string): Promise<Shipped[]> {
  const repo = repository();
  const tickets = (await repo.boardCards(projectId)).filter((c) => c.kind === "ticket");
  const entered = await Promise.all(
    tickets.map(async (t) => {
      const entry = (await repo.ticketColumnEntries(t.id)).find((e) => e.column === "done");
      return entry ? { doneAt: new Date(entry.enteredAt).getTime(), points: t.storyPoints ?? 0 } : null;
    }),
  );
  return entered.filter((s) => s !== null);
}

async function baseHead(projectId: string): Promise<string | null> {
  try {
    const project = await projectFor(projectId);
    const { repoToken } = await credentialsForProject(project);
    return await vcs(project.repoFullName, repoToken).branchHead(project.baseBranch);
  } catch {
    return null;
  }
}

declare global {
  var __formicSentinelRuns: Map<string, AbortController> | undefined;
}

/** The in-process runs, by audit id, so a stop can abort the one on this instance. */
function liveRuns(): Map<string, AbortController> {
  return (globalThis.__formicSentinelRuns ??= new Map());
}

/**
 * Stops the sentinel's running audit or calibration: it ends as failed with
 * SENTINEL_STOPPED, the in-process run is aborted and a GitHub Actions run is
 * cancelled. Whatever the run reports later is ignored. False when none runs.
 */
export async function stopSentinel(projectId: string, sentinelId: string): Promise<boolean> {
  const repo = repository();
  const audit = (await repo.latestAudits(projectId))
    .filter((a) => a.sentinel === sentinelId && a.status === "running")
    .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())[0];
  if (!audit) return false;
  await repo.finishAudit(audit.id, { status: "failed", error: SENTINEL_STOPPED });
  liveRuns().get(audit.id)?.abort();
  if (audit.runnerJob) await cancelJob(projectId, audit.runnerJob);
  return true;
}

type Started = { ok: true } | { ok: false; error: string; status: number };

export async function summonSentinel(
  projectId: string,
  sentinelId: string,
  kind: Exclude<AuditKind, "revise"> = "audit",
): Promise<Started> {
  return run(projectId, sentinelId, kind);
}

/**
 * Starts the Sentinel revising the one check of an approved fix. Refused for
 * any fix the person has not approved, or one that is already being revised.
 */
export async function reviseRubricCheck(projectId: string, fixId: string): Promise<Started> {
  const repo = repository();
  const fix = await repo.rubricFix(fixId);
  if (!fix || fix.projectId !== projectId) return { ok: false, error: "No such rubric fix.", status: 404 };
  if (fix.status !== "approved" || !isApproved(fix)) {
    return { ok: false, error: "Only a fix the person approved can be applied.", status: 409 };
  }
  return run(projectId, fix.sentinel, "revise", fix);
}

/**
 * A person's own request to correct one check: the note is the instruction,
 * and sending it is their approval. Refused for a check the rubric lacks.
 */
export async function editRubricCheck(
  projectId: string,
  sentinelId: string,
  checkId: string,
  note: string,
  userId: string,
): Promise<Started> {
  const rubric = (await sentinelsFor(projectId))[sentinelId]?.rubric?.rubric;
  if (!rubric) return { ok: false, error: "That Sentinel has no rubric to edit.", status: 409 };
  if (!rubric.rungs.some((r) => r.checks.some((c) => c.id === checkId))) {
    return { ok: false, error: `There is no check ${checkId} in the rubric.`, status: 404 };
  }
  const repo = repository();
  const fix = await repo.addRubricFix({
    projectId,
    sentinel: sentinelId,
    checkId,
    problem: "Edit asked for from the rubric screen.",
    suggestion: note,
    status: "approved",
  });
  await repo.updateRubricFix(fix.id, { approvedBy: userId, approvedAt: new Date() });
  return reviseRubricCheck(projectId, fix.id);
}

async function run(
  projectId: string,
  sentinelId: string,
  kind: AuditKind,
  fix?: RubricFix,
): Promise<Started> {
  const s = findSentinel(sentinelId);
  if (!s) return { ok: false, error: "No such sentinel.", status: 404 };
  // The level the colony shows, from the same stamped merge scores.
  const { level } = scoreOf(await repository().boardCards(projectId));
  const project = await projectFor(projectId);
  if (!isUnlocked(s, level, project.unlockAllSentinels)) {
    return { ok: false, error: `${s.name} unlocks at Lv ${s.unlockLevel}.`, status: 403 };
  }
  const current = (await sentinelsFor(projectId))[s.id];
  if (current?.running) return { ok: true };
  if (kind === "audit" && current?.hold) {
    return { ok: false, error: `${current.hold.key} is still open. Finish or archive it before auditing again.`, status: 409 };
  }
  if (!usesRubric(s) && kind !== "audit") {
    return { ok: false, error: `${s.name} has no rubric: Cloudflare's security audit scores from what it confirms.`, status: 409 };
  }
  const rubric = current?.rubric?.rubric ?? null;
  if (kind === "audit" && !rubric && usesRubric(s)) {
    return { ok: false, error: `Calibrate ${s.who} first: an audit is scored against the rubric calibrating writes.`, status: 409 };
  }
  if (kind === "revise" && !rubric) {
    return { ok: false, error: `${s.who} has no rubric to revise.`, status: 409 };
  }
  const goal: Goal = !usesRubric(s)
    ? { kind: "security" }
    : kind === "calibrate"
      ? { kind }
      : kind === "revise"
        ? { kind, rubric: rubric!, checkId: fix!.checkId, note: fix!.suggestion }
        : { kind, rubric: rubric! };

  const repo = repository();
  // The code this run reads, resolved once. An audit that cannot is stamped null and still runs.
  const commitSha = await baseHead(projectId);
  const audit = await repo.startAudit(projectId, s.id, kind, "rubric" in goal ? goal.rubric : null, commitSha);
  // Before the run can land, so a fast one is not marked revising after it applied.
  if (fix) await repo.updateRubricFix(fix.id, { status: "revising", error: null });
  const controller = new AbortController();
  liveRuns().set(audit.id, controller);
  const log = (step: string) => repo.logAudit(audit.id, step);
  const fail = async (error: string, model: string | null = null) => {
    await repo.finishAudit(audit.id, { status: "failed", error, model });
    if (goal.kind === "revise") await failRevision(audit.id, error);
  };

  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(280_000)]);

  launch(async () => {
    try {
      await log("Listing files");
      const agent = await sentinelAgent(projectId);

      if (agent.kind === "none") return await fail(agent.reason);
      // The skill needs a shell and parallel sub-agents, which only Claude Code
      // brings here. Without it, GitHub's alerts alone, capped: no model reads the code.
      if (goal.kind === "security" && agent.kind !== "mock" && (agent.kind !== "cli" || agent.agent.info.cli !== "claude")) {
        const project = await projectFor(projectId);
        const { repoToken } = await credentialsForProject(project);
        await log("Gathering the facts");
        const facts = await vcs(project.repoFullName, repoToken).security(project.baseBranch);
        return await repo.finishAudit(audit.id, { status: "done", ...factsOnlyReport(facts, project.baseBranch), model: null });
      }
      if (agent.kind === "cli") {
        // The audit runs in GitHub Actions and finishes when its report comes back.
        await log(`Starting ${agent.agent.info.label} in GitHub Actions`);
        const started = await startCliSentinel({
          projectId,
          auditId: audit.id,
          sentinelId: s.id,
          goal,
          agent: agent.agent,
        });
        if (!started.ok) await fail(started.reason);
        return;
      }
      if (agent.kind === "mock") {
        // No key and no GitHub needed: a canned report at a believable pace.
        for (const step of stepsFor(s, kind).slice(1)) {
          await new Promise((r) => setTimeout(r, 700 + Math.random() * 400));
          if (signal.aborted) return;
          await log(step);
        }
        if (signal.aborted) return;
        if (goal.kind === "revise") {
          // The mock agent takes the approved note as the new wording.
          const check = { text: goal.note, how: "A mock check: always reads the same.", command: null, pass: null };
          const landed = await landRevision(audit.id, check);
          return landed.ok
            ? await repo.finishAudit(audit.id, { status: "done", summary: check.text, model: "mock" })
            : await repo.finishAudit(audit.id, { status: "failed", error: landed.reason, model: "mock" });
        }
        if (goal.kind === "calibrate") {
          const made = cannedRubric(s);
          return await repo.finishAudit(audit.id, { status: "done", rubric: made, summary: made.context, model: "mock" });
        }
        const { stars, ...canned } = CANNED[s.id]!;
        if (goal.kind === "security") return await repo.finishAudit(audit.id, { status: "done", ...canned, stars, model: "mock" });
        const scored = scoredReport(goal.rubric, canned.report, cannedChecks(goal.rubric, stars));
        return await repo.finishAudit(audit.id, { status: "done", ...canned, ...scored, model: "mock" });
      }

      const project = await projectFor(projectId);
      const { repoToken } = await credentialsForProject(project);
      if (!repoToken) {
        return await fail("Sentinels read the code through GitHub, and this project has no GitHub access.");
      }
      const client = vcs(project.repoFullName, repoToken);
      const files = await client.listFiles(project.baseBranch);
      await log("Gathering the facts");
      // The whole repository in one download, for reading and for the
      // analysis that needs every file. Without it, files come one by one.
      const snapshot = await client.snapshot(project.baseBranch, snapshotWanted, SNAPSHOT_BUDGET).catch(() => null);
      const evidence = await gatherEvidence({ client, branch: project.baseBranch, files, kinds: s.evidence, snapshot });
      const outcome = await runAudit(agent.config, {
        sentinel: s,
        goal,
        repoFullName: project.repoFullName,
        files,
        read: async (path) => {
          const bytes = snapshot?.files.get(path);
          // Not in it: too large for the snapshot, or no snapshot at all.
          return bytes ? bytes.toString("utf8") : client.readFile(path, project.baseBranch);
        },
        evidence,
        log,
        signal,
      });
      if (!outcome.ok) return await fail(outcome.error, outcome.usage.model);
      const { ok: _, usage, check, ...done } = outcome;
      if (goal.kind === "revise") {
        const landed = check ? await landRevision(audit.id, check) : { ok: false as const, reason: "The run gave no check." };
        if (!landed.ok) return await repo.finishAudit(audit.id, { status: "failed", error: landed.reason, model: usage.model });
      }
      await repo.finishAudit(audit.id, { status: "done", ...done, model: usage.model });
    } catch (e) {
      await fail(e instanceof Error ? e.message : kind === "calibrate" ? "Calibrating failed." : kind === "revise" ? "The revision failed." : "The audit failed.");
    } finally {
      liveRuns().delete(audit.id);
    }
  }, `sentinel ${s.id}`);

  return { ok: true };
}
