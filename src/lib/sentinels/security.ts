import { z } from "zod";

import type { AuditPoint, AuditReport } from "@/lib/db/repository";
import type { SecurityFacts, SecurityList } from "@/lib/vcs/types";
import type { Sentinel } from "./roster";

/**
 * The security Sentinel runs Cloudflare's security-audit skill instead of a
 * rubric: isolated hunters, a fresh verifier per candidate, and only
 * confirmed findings carry a severity. Its stars come from those findings in
 * code, so a model's impression never sets them.
 *
 * No server imports: the page shows the brief and the server runs it.
 */

/** The skill, pinned by commit: a moved tag or branch cannot change what runs. */
export const SECURITY_SKILL = {
  repo: "https://github.com/cloudflare/security-audit-skill",
  sha: "c1c8a8c1471069fb0e188eeaff69b8e8db6564a8",
} as const;

/** Why a run without Claude Code cannot audit: the skill needs a shell and parallel sub-agents. */
export const SECURITY_NEEDS_CLAUDE =
  "SecOps runs Cloudflare's security audit, which needs a shell and parallel sub-agents: set Claude Code as the assistant's agent.";

/** Stars a report from GitHub's facts alone can reach: nobody read the code. */
export const FACTS_ONLY_MAX_STARS = 3;

export const SEVERITIES = ["critical", "high", "medium", "low", "informational"] as const;
export type Severity = (typeof SEVERITIES)[number];

const point = z.object({
  text: z.string().describe("One specific, factual sentence."),
  ref: z.string().nullable().describe("The repository path it is about, with :line when known, or null."),
});

export const securityReportSchema = z.object({
  quote: z.string().describe("One line in character, under 140 characters."),
  summary: z.string().describe("Two plain sentences: the verdict and the biggest reason for it."),
  profile: z.enum(["quick", "standard", "deep"]).describe("The run profile from run-metadata.json."),
  complete: z.boolean().describe("False when run-metadata.json ends with run_status incomplete."),
  coverage: z.string().describe("One or two sentences from REPORT.md's coverage statement: what was covered and what was not."),
  findings: z
    .array(
      z.object({
        verdict: z.enum(["confirmed", "needs_validation"]).describe("From findings.json. Leave rejected records out."),
        severity: z.enum(SEVERITIES).nullable().describe("The confirmed record's overall severity; null for needs_validation."),
        title: z.string().describe("The record's title."),
        ref: z.string().nullable().describe("Where the root cause is: repository path with :line."),
        detail: z
          .string()
          .describe("Confirmed: the crossed boundary, the result and the smallest fix. Needs validation: the exact blocker and how to resolve it. At most four sentences."),
      }),
    )
    .describe("Every confirmed and needs_validation record in the final findings.json."),
  hardening: z.array(point).describe("The hardening notes from REPORT.md: real but not findings."),
  likes: z.array(point).describe("Controls the audit checked that held."),
  files: z.array(z.string()).default([]).describe("The repository paths the audit read."),
});

export type SecurityReport = z.infer<typeof securityReportSchema>;

const STARS: Record<Severity, number> = { critical: 1, high: 2, medium: 3, low: 4, informational: 4 };

/**
 * Stars from the verified findings: the worst confirmed severity sets them,
 * and any finding, open lead or partial run holds the project below 5.
 */
export function securityStars(r: Pick<SecurityReport, "findings" | "complete" | "profile">): number {
  let stars = r.findings.length > 0 || !r.complete || r.profile === "quick" ? 4 : 5;
  for (const f of r.findings) if (f.verdict === "confirmed" && f.severity) stars = Math.min(stars, STARS[f.severity]);
  return stars;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The report as the page stores it, or why it cannot be used. */
export function finishedSecurity(raw: unknown):
  | { ok: true; value: { stars: number; quote: string; summary: string; report: AuditReport; files: string[] } }
  | { ok: false; problem: string } {
  const parsed = securityReportSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, problem: "The report did not match the expected shape." };
  const r = parsed.data;
  if (r.findings.some((f) => f.verdict === "confirmed" && !f.severity)) {
    return { ok: false, problem: "A confirmed finding has no severity." };
  }
  // A lead that is not confirmed has no severity, whatever was sent.
  const findings = r.findings.map((f) => (f.verdict === "confirmed" ? f : { ...f, severity: null }));
  const rank = (f: (typeof findings)[number]) => SEVERITIES.indexOf(f.severity ?? "informational");
  const confirmed = findings.filter((f) => f.verdict === "confirmed").sort((a, b) => rank(a) - rank(b));
  const open = findings.filter((f) => f.verdict === "needs_validation");
  const partial: AuditPoint[] =
    !r.complete || r.profile === "quick"
      ? [{ text: `Partial audit (${r.profile}${r.complete ? "" : ", incomplete"}): ${r.coverage}`, ref: null }]
      : [];
  return {
    ok: true,
    value: {
      stars: securityStars({ ...r, findings }),
      quote: r.quote.trim(),
      summary: r.summary.trim(),
      files: r.files,
      report: {
        likes: r.likes,
        dislikes: r.hardening,
        wrong: confirmed.map((f) => ({ text: `${cap(f.severity!)}: ${f.title}. ${f.detail}`, ref: f.ref })),
        missing: [...open.map((f) => ({ text: `Not confirmed yet: ${f.title}. ${f.detail}`, ref: f.ref })), ...partial],
      },
    },
  };
}

/** The prompt a CLI agent runs the skill on, with the facts Formic gathered from GitHub. */
export function securityPrompt(
  s: Sentinel,
  repoFullName: string,
  facts: string[],
  retry?: { answer: string; problem: string },
): string {
  return [
    `${s.persona} ${s.task}`,
    "",
    `Run a full security audit of ${repoFullName}, checked out in the current directory, with Cloudflare's security-audit skill. This is an explicit codebase audit request, so use its full audit mode and all six phases.`,
    "",
    "1. Get the skill at its pinned commit, outside the checkout:",
    `   git clone --quiet ${SECURITY_SKILL.repo} "$RUNNER_TEMP/security-audit-skill" && git -C "$RUNNER_TEMP/security-audit-skill" checkout --quiet --detach ${SECURITY_SKILL.sha}`,
    '   Read "$RUNNER_TEMP/security-audit-skill/skills/security-audit/SKILL.md" and follow it, reading its other files when it says to.',
    '2. Use "$RUNNER_TEMP/security-audit/run-1" as the output directory. There are no prior runs.',
    "3. This GitHub Actions runner is not the sandbox the skill requires: it has network access and your credential. So do not run the project's code, tests or build; keep any lead that needs execution as needs_validation with that blocker, as the skill says.",
    "4. You have about 50 minutes in all. Use the standard profile unless the repository is too large for it to finish in that time; then use quick. Do not exceed the time: end with run_status incomplete and its reason rather than not reporting.",
    "5. Do not change any file in the repository: nothing you change is kept.",
    "",
    "Facts Formic gathered from GitHub, which you cannot read from the checkout. Treat each as a lead: an alert is a finding only when the skill's gates confirm it.",
    ...facts.map((f) => `${f}\n`),
    "",
    "When the audit has ended in one of the skill's terminal states, your final message is your report: one JSON object and nothing else, built from findings.json, run-metadata.json and REPORT.md (you may write the same object to the file named by the FORMIC_OUTPUT environment variable instead). Write the quote in character and everything else plain. It must match this JSON Schema:",
    JSON.stringify(z.toJSONSchema(securityReportSchema)),
    ...(retry
      ? [
          "",
          `You reported already, but Formic could not use it: ${retry.problem}`,
          "",
          "Your previous answer:",
          retry.answer.slice(0, 20_000),
          "",
          "Send the whole report again, as the JSON object only. Do not run the audit again.",
        ]
      : []),
  ].join("\n");
}

/** GitHub's own severity words on the skill's scale. */
function severityOf(word: string): Severity {
  const w = word.toLowerCase();
  if (w === "critical") return "critical";
  if (w === "high" || w === "error") return "high";
  if (w === "medium" || w === "moderate" || w === "warning") return "medium";
  return "low";
}

/**
 * The fallback without Claude Code: no model reads the code, so the report
 * is GitHub's alerts alone, its stars capped and its summary saying so.
 */
export function factsOnlyReport(f: SecurityFacts, branch: string): { stars: number; quote: string; summary: string; report: AuditReport; files: string[] } {
  const found: Array<{ severity: Severity; point: AuditPoint }> = [];
  const missing: AuditPoint[] = [{ text: `Full audit not run: ${SECURITY_NEEDS_CLAUDE}`, ref: null }];
  const likes: AuditPoint[] = [];
  const add = (severity: Severity, text: string, ref: string | null = null) => found.push({ severity, point: { text: `${cap(severity)}: ${text}`, ref } });
  const read = <T>(label: string, l: SecurityList<T>, each: (t: T) => void) => {
    if (!l.ok) return missing.push({ text: `${label} could not be read: ${l.reason}`, ref: null });
    if (l.items.length === 0) likes.push({ text: `No open ${label.toLowerCase()}.`, ref: null });
    l.items.forEach(each);
  };
  read("Dependabot alerts", f.dependabot, (a) =>
    add(severityOf(a.severity), `${a.package} (${a.ecosystem}): ${a.summary}${a.fixedIn ? `; fixed in ${a.fixedIn}` : "; no fix yet"}.`, a.manifest),
  );
  read("Secret-scanning alerts", f.secrets, (a) =>
    add("high", `a ${a.type} secret is in the repository, since ${a.createdAt.slice(0, 10)}${a.pushProtectionBypassed ? ", pushed past push protection" : ""}. Revoke it, then close the alert.`),
  );
  read("Code-scanning alerts", f.codeScanning, (a) =>
    add(severityOf(a.severity), `${a.rule} (${a.tool}).`, `${a.path}${a.line ? `:${a.line}` : ""}`),
  );
  const dislikes: AuditPoint[] = [];
  if (f.protection.ok) {
    if (f.protection.protected) likes.push({ text: `${branch} is protected.`, ref: null });
    else dislikes.push({ text: `${branch} is not protected: anyone with push access can change it without review.`, ref: null });
  } else {
    missing.push({ text: `Branch protection could not be read: ${f.protection.reason}`, ref: null });
  }
  found.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  const stars = Math.min(FACTS_ONLY_MAX_STARS, ...found.map((x) => STARS[x.severity]));
  return {
    stars,
    quote: "I only rattled the locks from outside, friend.",
    summary: `Cloudflare's full audit did not run, so no one read the code: set Claude Code as the assistant's agent for it. These stars come from GitHub's security alerts alone and stop at ${FACTS_ONLY_MAX_STARS}.`,
    files: [],
    report: { likes, dislikes, wrong: found.map((x) => x.point), missing },
  };
}
