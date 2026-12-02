# Audit: closed beta readiness

Written September 2026. Temporary: delete once the Sentinels' rubrics cover
these areas. Status checked against the code in November 2026.

| Id | Finding | Status |
| :-- | :-- | :-- |
| AUD-01 | Unpriced models counted as $0 | Done: price table, unpriced runs refused (`budget/limits.ts`) |
| AUD-02 | Budgets and kill switch lived in one process's memory | Done: every stop is written to the run's row (`budget/controller.ts`) |
| AUD-03 | Agent runs outlived the function time limit | Moot on AWS (no limit); Vercel path in `docs/agent-execution.md` |
| AUD-04 | `FORMIC_SECRET` optional in GitHub mode | Done |
| AUD-05 | No terms or privacy policy | Done: `docs/legal`, `/legal` |
| AUD-06 | No way to delete an account | Done: `/api/account` |
| AUD-07 | End-to-end tests not in CI | Done |
| AUD-08 | Prisma repository untested | Done: `repository-contract.test.ts` runs on Postgres in CI |
| AUD-09 | No migrations, backups or staging | Migrations and backups done. **Open:** no staging on AWS |
| AUD-10 | No error tracking | Done: `lib/observability` |
| AUD-11 | No rate limits or security headers | Done |
| AUD-12 | Sessions could not be revoked | Done: `sessionVersion` |
| AUD-13 | Fallback E2B key uncapped | Done: `sandbox/fallback-cap.ts` |
| AUD-14 | Demo data could reach production | Done: demo board only on the in-memory store |
| AUD-15 | No real end-to-end run before beta | **Open:** no record of one |
| AUD-16 | No error pages or bug reporting | Done: error pages |
| AUD-17 | `/api/health` told strangers too much | Done: public slice only |
| AUD-18 | Actions not pinned | Done: pinned by SHA |
