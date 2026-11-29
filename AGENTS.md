# Notes for agents working on Formic

## Where production runs

Production is **one AWS Lightsail instance**, not Vercel.

- **URL:** https://52-200-209-60.sslip.io (an `sslip.io` name for the
  instance's IP; there is no custom domain).
- **Server:** Node serves the app, Caddy puts HTTPS in front, Postgres runs on
  the same machine. Set up by `deploy/server/setup.sh`; guide in
  [`docs/aws.md`](docs/aws.md).
- **Config:** `/opt/formic/shared/.env` on the server, not a hosting
  dashboard. `FORMIC_URL` is set there to the URL above.
- **Deploys:** manual, from `main`: Actions → CI → Run workflow. With the
  `DEPLOY_HOST` repository variable set, the `deploy` job builds on the CI
  runner, ships the build over SSH, and `deploy/server/deploy.sh` migrates
  and switches to it. One exception: a merge to `main` that changes
  `.github/workflows/formic-agent.yml` deploys by itself, because a server
  older than that file can't run agents (it says "Deploy Formic" on the card).
- **GitLab:** gitlab.com projects work once `GITLAB_CLIENT_ID` and
  `GITLAB_CLIENT_SECRET` are in that `.env` ([`docs/gitlab.md`](docs/gitlab.md)).
  A board on one is named `gitlab:group/project`.
- **No preview deploys.** A PR is never deployed anywhere; CI runs its tests
  against throwaway databases.

So, when reasoning about production:

- Don't assume Vercel features or variables (`VERCEL`, `VERCEL_ENV`,
  `VERCEL_URL`, preview deployments, the Vercel dashboard). They are unset in
  production. The Vercel code paths and `docs/vercel.md` are kept for anyone
  who deploys there, but they are not this deployment.
- Requests reach Next through Caddy, so `req.url` is not the public address:
  use `FORMIC_URL` (`src/lib/origin.ts`).
- Functions have no time limit here: agent runs keep going after a response.
- Anything needing a domain you control (DNS records, email sending domains)
  isn't available: `sslip.io` and `vercel.app` names can't take DNS records.
  Sign-in emails go out over SMTP through a Gmail account with an app
  password (`SMTP_*` and `FORMIC_EMAIL_FROM` in the server's `.env`), not
  Resend.

## PM chat rebuild

The PM chat is being rebuilt as a resumable Claude session per board. The
plan, decisions and required safety rules are in
[`docs/plans/pm-chat.md`](docs/plans/pm-chat.md). Read it before changing
`src/lib/assistant`, `src/lib/mcp` or the chat panel, and tick its boxes as
work lands.

## The board decides what it can

The goal: the board takes tickets through and fixes them as quickly and
reliably as possible. A step that waits on the person must be one only the
person can take.

Formic's own agents write most of this codebase, one narrow ticket at a
time. Each ticket's cautious default ("ask the person", "propose it in the
PM chat", "mark the whole key") looked reasonable alone; together they
stalled boards and buried the person in questions. These rules hold for
every change, by a person or an agent:

- **Don't ask what the board can decide.** A new path that stops a card for
  the person, or posts a PM proposal, needs a reason in its doc comment that
  no automatic step could settle it: a product decision, money, a merge, or
  something outside the repository. Taking files into scope, bringing main
  into a branch, starting a prerequisite and resuming after a limit are
  the board's to do, not the person's.
- **Every automatic stop lifts itself.** A mark, block or pause set from
  indirect evidence (log text, a guess, a default) must be cleared by the
  evidence that contradicts it, not only by a timer or a person. Example:
  an out-of-usage mark lifts the moment that account is seen working
  (`clearKeyLimited`).
- **Nothing waits on a card nobody will start.** A queued card's reason
  must name something that will happen on its own. If it waits on a card
  in To Do, the queue starts that card.
- **Widen carefully.** A change that makes one signal stop more cards
  (spreading a mark to sibling agents, a new queue condition) needs the
  matching lift and a test where the signal is wrong.
- **Test the interaction, not just the ticket.** `src/lib/board/busy-board.test.ts`
  runs overlapping tickets, a merge and a misread limit together and checks
  nothing lands on the person. A change to the queue, scope, review, limits
  or PM proposals extends it.
- **Never weaken that test to get green.** No assertion in
  `busy-board.test.ts` is removed or loosened to make a change pass. When it
  fails, either the change broke the board or the test's setup depends on
  something it should not (test order, the demo board); fix that. A comment
  there that states a number is one you worked out from the code.
