# Notes for agents working on Formic

## Production

- One AWS Lightsail instance at https://52-200-209-60.sslip.io: Node behind
  Caddy, Postgres on the same machine. Setup and guide: `docs/aws.md`.
- Config lives in `/opt/formic/shared/.env` on the server. Use `FORMIC_URL`
  for the public address (`src/lib/origin.ts`), never `req.url`.
- Deploys are manual from `main`: Actions → Deploy → Run workflow
  (`.github/workflows/deploy.yml`). Never add a push or merge trigger; the one
  exception, a merge that changes `formic-agent.yml`, is already there.
- No preview deploys, no function time limit, no custom domain (so no DNS
  records). Email goes over Gmail SMTP.
- GitLab works once `GITLAB_CLIENT_ID` and `GITLAB_CLIENT_SECRET` are in the
  `.env` (`docs/gitlab.md`). Its boards are named `gitlab:group/project`.
- Vercel code paths and `docs/vercel.md` exist for other people's deploys.
  They are not this one: don't assume `VERCEL*` variables here, and don't
  delete them either.

## How to work

- Fix the cause, not the symptom. Prefer deleting code to adding it.
- Do the simplest thing that fully solves the ticket. Read the request for
  its intent, not its literal wording.
- Only stop a card for the person when only they can decide: product
  choices, money, merges, or something outside the repository. Anything
  else the board does itself.
- An automatic stop based on a guess must clear itself when the guess is
  proven wrong. A queued card waits only on something that will happen on
  its own; if that is a card in To Do, the queue starts it.
- Changes to the queue, scope, review, limits or PM proposals extend
  `src/lib/board/busy-board.test.ts`. Never loosen that test to get green.
- PM chat work: read `docs/plans/pm-chat.md` first and tick its boxes.

## Writing

- Comments: one or two lines saying why, not what.
- Commit subject under 72 characters; body at most three short lines, or
  none. PR description: what changed and why, in a few bullets.
- Docs: short and current. Delete a doc when its work is done; git keeps it.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
