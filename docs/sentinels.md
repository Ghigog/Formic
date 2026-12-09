# What the Sentinels see

A Sentinel run through an API key reads the code, but it can't run anything.
To make up for that, each audit is handed facts that reading alone wouldn't
show. Facts come from three places:

- **GitHub's API:** CI results, security alerts and the dependency list.
- **The whole repository, worked out in code:** the import map, untested
  files, and accessibility and style pattern checks. The repository is downloaded once
  as a tarball, and every file is checked before any model reads it.
- **The CI artifacts of the base branch's latest finished run:** coverage,
  bundle size, axe scans and screenshots.

Every fact arrives as plain text in the scoring prompt, except screenshots,
which arrive as images. Facts add no extra model calls. If a fact isn't
available (no Actions access, nothing uploaded), the Sentinel is told that,
and it says so in its report instead of guessing why.

A CLI Sentinel runs in GitHub Actions with a shell, so it can find all of
this itself and isn't handed any of it, except SecOps (below).

## How the stars are set

A Sentinel's stars come from a rubric, not from its impression of the code.
SecOps is the exception: see below.
This follows the usual practice for LLM-as-a-judge and agent-as-a-judge
evaluations: a fixed list of written requirements, one pass/fail verdict per
requirement backed by evidence, and the score worked out from those verdicts
in code.

- **Calibrate** reads the project the same way an audit does, then writes the
  Sentinel's rubric for it: four rungs, for 2 to 5 stars, each with 2 to 4
  pass/fail checks naming the files, commands or thresholds that verify them.
  It doesn't rate anything. The rubric is saved on the Sentinel's profile,
  where you can read it and recalibrate if it's off.
- **Audit** scores the code against the saved rubric. For each check it gives
  the evidence first (what it read or ran), then met or not met. A check it
  couldn't verify counts as not met. The stars are one plus every rung whose
  checks all pass, stopping at the first rung that doesn't. Whatever else it
  finds goes in the report but doesn't move the stars.
- **Command checks.** When one shell command settles a check (a grep that
  must print nothing, a test run that must exit 0), calibration saves it on
  the check with its pass rule. An auditor that can run commands (a CLI
  agent) runs exactly that command and reports its exit code and output, and
  the result decides the check, not the auditor's reading of it. An API
  auditor can't run commands, so it judges those checks from the code as
  before. Rubrics written before this have no commands: recalibrate to get
  them.

Each audit keeps a copy of the rubric it was scored against. After you
recalibrate, the profile says the stars came from an earlier rubric until
the next audit. An Epic made from a report lists the unmet checks first,
lowest star first, since those are what earn the next star.

## SecOps runs Cloudflare's security audit

SecOps has no rubric. It runs Cloudflare's
[security-audit skill](https://github.com/cloudflare/security-audit-skill),
pinned by commit in `src/lib/sentinels/security.ts`, with Claude Code in
GitHub Actions: it needs a shell and parallel sub-agents. With any other
assistant agent, no model reads the code: the report is GitHub's security
alerts alone, at most 3 stars, and says the full audit did not run. Isolated hunters work from a coverage
ledger, a fresh verifier tries to disprove each candidate, and only confirmed
findings carry a severity. The runner has network and the agent's credential,
so it is not the sandbox the skill asks for: SecOps reads code and does not
run it, and leads that need running stay "not confirmed yet".

Formic hands it the GitHub facts the job's token can't read: security
alerts, branch protection, settings and the dependency list. They are leads,
not findings.

The stars come from the findings, in code: a confirmed critical is 1, high 2,
medium 3, and low, informational, an open lead or a partial run (quick
profile or incomplete) 4. A complete run with none of those is 5.

## Who gets what

| Sentinel | Facts |
| :-- | :-- |
| Tester | CI results, untested files, coverage |
| QA, DevOps, TechOps | CI results |
| Architect | Import map |
| SecOps | Dependencies, security alerts, in its prompt (above) |
| Performance | Dependencies, bundle size |
| Accessibility | Pattern checks and token contrast, axe scans, screenshots |
| Designer | Style pattern checks, screenshots; it may also read SVGs, which the others skip as noise |
| Legal | Dependencies |
| Marketer | Screenshots |
| Sales | Nothing extra |

The `evidence` field of each entry in `src/lib/sentinels/roster.ts` sets
this.

What each fact holds:

- **CI results:** the checks on the base branch head, the annotations of any
  failed checks, and the last 50 runs per workflow: pass/fail counts, median
  duration, and which workflows look flaky. A workflow looks flaky if it gave
  two outcomes on one commit or passed only after a re-run.
- **Dependencies:** `package.json` joined to the npm lockfile: resolved
  versions, deprecated packages, and a licence count. Shipped packages
  outside the common permissive licences are listed by name.
- **Security alerts:** open Dependabot, secret-scanning and code-scanning
  alerts, plus branch protection and repository settings. A secret-scanning
  alert carries the secret itself, so only its type is passed on.
- **Import map:** imports between folders, import cycles, the most-imported
  files and the largest files.
- **Untested files:** source files that no test is named after and no test
  imports, largest first.
- **Pattern checks:** markup patterns such as an image with no alt, or a
  click handler on a `div` with no key handler. Also the contrast of colour
  pairs used on the same element, in every theme.
- **Style pattern checks:** habits that Chrome's
  [Modern Web Guidance](https://github.com/GoogleChrome/modern-web-guidance)
  calls outdated, such as px font sizes, a global reduced-motion kill switch
  or transitions on layout properties, with where. Also whether the styles
  declare `color-scheme`, a dark theme and forced-colors handling, and how
  often hover, press and focus are styled.

All of these come from the code alone, so the Sentinel is told to confirm a
finding in the file before reporting it.

## Reading more than the first files

An audit makes three calls:

1. Pick up to 40 files.
2. Read them, then ask for up to 15 more files or line ranges. This call is
   given only paths and outlines, not the code again.
3. Score.

A file longer than its share is cut on a line break. The Sentinel is shown
the line numbers of the declarations it missed, so it can ask for the ones
it needs.

## The artifacts your CI can upload

Formic looks through the newest finished runs on the base branch (up to 10)
for artifacts whose names match `sentinel`, `coverage`, `bundle`, `axe`,
`a11y`, `screenshot`, `playwright` or `lighthouse`. It reads these files from
them:

| File | Format | Read by |
| :-- | :-- | :-- |
| `coverage-summary.json` | Istanbul `json-summary`: Vitest, Jest and nyc all write it | Tester |
| `bundle*.json` | `{ totalBytes, gzipBytes, chunks: [{ file, bytes, gzip }] }`; `scripts/bundle-stats.mjs` writes it for a Next.js build | Performance |
| any other `.json` with a `violations` array | axe-core results, one page or an array of pages | Accessibility |
| `.png`, `.jpg`, `.webp` up to 1.5 MB | Screenshots, up to 10 per audit | Accessibility, Designer, Marketer |

Screenshots go to Claude only. A Sentinel on an OpenAI-compatible provider
is told they weren't sent.

Formic's own CI is the example to copy (`.github/workflows/ci.yml`):

- The `test` job runs with `--coverage` and, on pushes to main, uploads
  `sentinel-evidence-coverage`.
- The `build` job runs `scripts/bundle-stats.mjs` after the build. Its e2e
  run includes `e2e/evidence.spec.ts`, which photographs the main pages in
  both themes and scans each one with axe. On pushes to main, the job
  uploads `e2e/.evidence` as `sentinel-evidence`. Each scan is written to
  `e2e/.evidence/axe/<page>-<theme>.json` as `{ url, violations, passed }`,
  and the passed rule ids to `e2e/.evidence/axe-passes/`, outside the
  artifact reader's axe glob. The spec records first, then gates: an axe
  violation of any impact, contrast included, fails the test.

## Token permissions

A fine-grained token needs these read permissions:

- **Contents:** the tarball and the files.
- **Actions:** runs and artifacts.
- **Dependabot alerts**, **Secret scanning alerts** and **Code scanning
  alerts:** the security section.

Where a permission is missing, that part of the brief says it couldn't be
read.
