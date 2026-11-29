# Many agents, many people, one repository

Formic runs several Coder Agents at once, and several people can each have a
board on the same repository. Two things go wrong when many hands push to one
repository: two of them edit the same lines (a textual collision), or a merge
goes through cleanly but breaks because each side changed something the other
relied on (semantic drift). Five mechanisms keep both out of the base branch.

## 1. Files are reserved before any code is written

Every ticket declares its file scope: the paths it may touch
(`src/lib/domain/scope.ts`). A running ticket holds a reservation on those
files, and a ticket that needs any of them waits in In Progress, marked
"Up next", until the one holding them stops.

- **Files, not directories.** The Architect Agent names the files a ticket
  changes, or a module without its extension (`src/lib/auth/session` covers
  `session.ts` and the tests beside it), and a directory only for a ticket
  that changes most of it. It sees the repository's files to do so, one line
  per directory (`fileLayout` in `src/lib/vcs/repositories.ts`). The
  narrower the reservation, the more tickets run at once; a file the agent
  turns out to need is added at run time when nothing running holds it.

- **Per repository, not per board.** Reservations are read from every board
  on the repository (`Repository.reservations`), so a ticket on Bob's board
  queues behind one running on Alice's. Moved from its chat, it says so:
  "queued behind HER-1 on @alice's board".
- **Decided once, across server instances.** Starting a ticket, starting the
  queue and widening a running ticket's scope all happen under one lease per
  repository in the database (`src/lib/board/lease.ts`, the `lease` table).
  On Vercel every request can land on its own instance; the lease is what
  stops two of them from both seeing the same files free.
- **Shared surface.** Lockfiles, `package.json`, `tsconfig.json`, the Prisma
  schema and the Next config are the files many tickets want. The Architect
  Agent's graph lets only one ticket that could run concurrently touch them
  (`src/lib/domain/dag.ts`), and the reservation does the rest at run time.
- **Enforced on the diff.** A Coder Agent's change is checked against its
  scope before it is pushed. Work that needs more asks for the files, and gets
  them only if no running ticket on the repository holds them.

A ticket in review holds no reservation: it is not editing a checkout, and
holding one would stall the board for as long as CI takes. A ticket starting
on files an open pull request changes builds on that pull request instead of
beside it (below), so the two cannot conflict.

## 2. Stacked pull requests

A ticket that depends on another used to wait for it to merge. Now it can
start as soon as the one it depends on has its pull request open
(`src/lib/domain/stack.ts`):

- It starts from that pull request's branch, and its own pull request targets
  that branch, so each layer's diff is only its own work. Its chat says what
  it is stacked on.
- It can stack on one open pull request only: a branch has one base. With two
  prerequisites still open, it waits.
- It never merges ahead of the one under it. When that one merges (through the
  queue, or by a person on GitHub), the stacked pull request is retargeted to
  the merge target, the target is brought in, and it carries on through review
  and the merge queue like any other (`src/lib/coder/stack.ts`).
- If the one under it starts over on a new branch, the stacked pull request
  can never merge as it is: the sweep stops it and says so.

**Stacking on the same files, too.** A ticket starting fresh, with nothing
else open to build on, looks at the pull requests in review: one whose diff
changes files in the ticket's scope becomes a prerequisite, and the ticket
stacks on it as above (`stackOnOverlap` in `src/lib/coder/stack.ts`).
Started beside it from the merge target, it would not see that change and
would conflict with it the moment it merged; on top, it sees it, and merges
after it. It is judged on the files the pull request really changes, not its
scope, which is often a whole directory. With several, the one sharing the
most files wins, since a branch has one base; a pull request that conflicts
with the merge target is not built on. The ticket's chat says which files.

Queens use the same rule, so a Queen moves a chain along as each layer opens
its pull request rather than as each merges. A Queen also moves again when a
ticket returns to To Do. She starts nothing while any ticket in her work is
blocked or failed: she stays on the card until a person resolves it. A ticket
waiting on two unmerged prerequisites also waits until all but one have merged.

## 3. A merge queue that fails closed

One merge in flight at a time per repository and target branch, across every
board and instance (`src/lib/review/merge-lane.ts`). Each merge:

1. brings the target branch into the pull request (GitHub's update-branch, a
   merge commit, never a rebase or force-push);
2. waits for CI on that new head;
3. merges only that exact head (`expectedHeadSha`), so nothing untested lands.

A conflict goes to the Reviewer Agent to resolve (below); red CI goes back
through review with the failing checks and their annotations; a refusal parks
the card in In Review with GitHub's reason. Nothing is forced through. An
approval survives a head that only brought the base in, so a green, approved
pull request is not reviewed twice for it.

A merge that cannot get in line within 90 seconds is left to the pull request
sweep, which comes back to approved, green pull requests on its own.

## 4. Conflicts resolved for intent, not lines

When a pull request conflicts with its base, the Reviewer Agent merges the
base into its checkout and resolves it there (`resolveConflicts` in
`src/lib/review/pipeline.ts`). It is given:

- **diff3 markers**, which carry the common ancestor between the two sides, so
  it can see what each side changed, not only how each ended up;
- **the history of each side**: the commits each made to the conflicted files
  since they diverged, often other tickets from any board on the repository,
  whose subjects and bodies say what they were for;
- **the instruction** to write what both changes would have written had they
  known about each other (a function one side renamed and the other gave a new
  check is the new name with the new check), and to check that the call
  sites, types and tests of whatever either side renamed or added still agree.

A CLI agent in GitHub Actions gets the same through git commands in its own
checkout. The resolution is held to the ticket's scope (plus the conflicted
files), checked for leftover markers, pushed as a merge, and goes through CI
before it can merge.

A conflict it cannot resolve in all of the ticket's reviews is redone, not
handed to a person: the pull request is closed with the reason, its branch
kept, and the Coder Agent builds the same change again on the current code,
briefed with where the old one is (`rebuildOnBase`). Once only. A rebuild
that conflicts as badly means the ticket and what changed under it want
different things, a product decision: the card stops and asks the person, in
its chat, which should win. A ticket other pull requests are stacked on is
not rebuilt, since their base would vanish.

## 5. Agents tell each other what changed

Reservations keep agents out of each other's files, not out of each other's
way: one renames an export another is about to call. So a Coder or Reviewer
Agent that changes something others may rely on (an export renamed or
removed, a signature or shared type, a config or script) or learns something
that cost it effort calls `share_note` (`src/lib/coder/shared-notes.ts`).

- **Per repository, like the reservations.** A note is a `repo.note` event on
  its own board, and it is read from every board on the repository.
- **At the start and between turns.** An agent starting a ticket is briefed
  with the last day's notes from the repository's other tickets; one already
  working hears new ones between its turns, with the person's own notes.
- **Information, not instructions.** The agent is told to check a note
  against the code before relying on it.
- **Strongest first, like an ant trail.** A briefing hands out the 20
  strongest notes, not the newest (`src/lib/domain/trail.ts`). A note fades
  by half each day, so an unrated one is gone in about three. An agent that
  found it useful calls `rate_note` with `helped`, which adds strength that
  fades by half each week, so a note that keeps saving agents time stays for
  weeks. One the code no longer matches is rated `outdated` and stops being
  handed out. Each ticket's latest rating of a note counts once. Notes that
  arrive mid-run are all passed on as they come.
- **Every path.** A loop run in GitHub Actions shares through its reporter and
  is briefed when it starts; a CLI agent is briefed when it starts.

## Epics over the same files

When an Epic's breakdown is applied, `src/lib/board/epic-order.ts` compares
its file scopes with those of the board's other unmerged Epics
(`src/lib/domain/epic-order.ts`). A new Epic waits for every Epic it overlaps,
and says so in its chat. A restructure, an Epic where `moveOnly` tickets are
at least half the story points, goes first: the Epics it overlaps wait for it,
unless an earlier restructure overlaps it, which it then waits for. The
Architect Agent puts pure file moves in one `moveOnly` ticket of their own.

## What is not covered

- People pushing straight to the repository outside Formic hold no
  reservations. Their changes still reach a Formic pull request only through
  the merge queue, so a collision with them is caught as a conflict or by CI,
  not before the code is written.
- An agent in GitHub Actions does not hear notes shared after it started.
- Signed in with GitHub, a repository has one board, shared by everyone
  whose access reaches it (`src/lib/board/sharing.ts`), so they see each
  other's work as cards. A board someone made for the same repository before
  boards were shared still exists and still holds reservations; its owner is
  moved onto the shared one. Each person's runs use their own keys and agents
  unless the owner turns on "Let others use my keys" (`src/lib/auth/actor.ts`).
