# The colony: reserve and scouts

Two ideas borrowed from ant colonies. A colony keeps some workers idle on
purpose, as a reserve for emergencies. It also sends scouts out before it
commits to a route, and follows whichever one found the best.

The colony cap is on by default and grows with the board's level. Scouting
is the owner's to turn on, and the level decides how far it can go.

## Colony size and reserve

Set in the Nest (the ant hill in the ambient bar), under Colony. The cap has
three modes (`colonyMode` on the project):

- **Automatic** (the default): the cap tracks the board's level,
  `min(8, level + 1)` agents at once (`autoColonySize`). One slot is kept for
  urgent work once the cap is 4 or more (`autoReserve`). A board that never set
  a cap is Automatic, existing boards included.
- **A number I set** (`manual`): the owner's own cap, 1 to 12, with a reserve
  of their choosing.
- **No cap** (`off`): only file reservations hold work back
  (`docs/concurrency.md`).

| Level | Agents at once | Kept for urgent work |
| :-- | :-- | :-- |
| 1 | 2 | 0 |
| 2 | 3 | 0 |
| 3 | 4 | 1 |
| 4 | 5 | 1 |
| 5 | 6 | 1 |
| 6 | 7 | 1 |
| 7 and up | 8 | 1 |

The reserve floor (at least 2 below Lv 7, at least 1 below Lv 17) applies
only to a number the owner set. Automatic ignores it, so a small colony is
not swallowed by its reserve.

- **Reserve** is how many of those slots routine work may not use. Urgent
  work may: a ticket marked as a bug (or on a bug Epic), or one back from
  review with its pull request open (a CI fix, a review to answer).
- A ticket the colony has no room for waits in In Progress as Up next, like
  one waiting on files, and starts when a slot frees. A ticket larger than
  the whole room starts when nothing else is running.
- A scouting ticket takes one slot per scout while they are out, and one once
  its pick is made.

The rules are in `src/lib/colony/reserve.ts`; the queue applies them in
`src/lib/board/queue.ts`.

## What levels unlock

Levels run to 34, with one unlock at each level after the first. Lv 1 starts
with the Ant and Umber; the first Sentinel, the Tester, comes at Lv 2, and the Designer, who holds the product to its design document, at Lv 4. Every
level also earns a Queen, and the rank steps up every three levels (Queen
from Lv 28).

Levels run on to Lv 99, the top (`MAX_LEVEL` in `src/lib/colony/game.ts`).
XP stops at 4,900, so the level and the XP bar stay put (the bar reads "Max
level"), but merges and epic bonuses keep adding points. At Lv 99 the colony
is free: Queens and golden bells are unlimited, shown as ∞. The Queens and
bell routes then return `unlimited: true`; using a golden bell still records
the use.

| Level | Unlock |
| :-- | :-- |
| 2 | Tester (Sentinel) |
| 3 | QA (Sentinel) |
| 4 | Designer (Sentinel) |
| 5 | Crimson, and the first golden bell |
| 6 | Architect (Sentinel) |
| 7 | Least reserve drops to 1 |
| 8 | Ladybird |
| 9 | SecOps (Sentinel) |
| 10 | 3 scouts per ticket |
| 11 | Caterpillar |
| 12 | Ochre |
| 13 | DevOps (Sentinel) |
| 14 | Spider |
| 15 | TechOps (Sentinel) |
| 16 | Moss |
| 17 | Least reserve drops to 0 |
| 18 | Performance (Sentinel) |
| 19 | Jade |
| 20 | Moth |
| 21 | Accessibility (Sentinel) |
| 22 | 4 scouts per ticket |
| 23 | Slate |
| 24 | Bumblebee |
| 25 | Beetle |
| 26 | Anthracite |
| 27 | Auto-scouting |
| 28 | Legal (Sentinel) |
| 29 | Stag beetle |
| 30 | Plum |
| 31 | Mosquito |
| 32 | Marketer (Sentinel) |
| 33 | Terracotta |
| 34 | Sales (Sentinel) |

A golden bell then comes every 5 levels after that (Lv 10, 15, and so on, with
no cap); see Bells below.

The schedule lives in `src/lib/colony/game.ts` (styles and colony rules) and
`src/lib/sentinels/roster.ts` (Sentinels). Before Lv 7 the least reserve is 2,
and a ticket may send 2 scouts before Lv 10.

A reserve below the level's floor is raised to it, and never above the
colony size less one.

The colony popover (the ant hill, bottom right) shows each of these beside
the Queens: the scouts a ticket may send and the reserve held now, with the
level that raises the next one. Each row's "i" opens a note on how it works.

## Bells

The colony has two bells.

- **The silver bell** is the ordinary one. It is always there and costs
  nothing to use.
- **The golden bell** is earned: one at Lv 5 and one more every 5 levels
  after, so Lv 12 holds two. The count is `floor(level / 5)`. Each use spends
  one; the ones still unspent are the level's earned bells less those used
  (`goldenBellsEarned` and `goldenBellsLeft` in `src/lib/colony/game.ts`).

Both bells do the same thing when they ring: every card a usage limit
stopped starts again in the column it stopped in (the drawer's redo), with
"Your token limit has been restored. Please resume your work." left on it as
a note. A card whose agent is still out of usage is skipped.

- **Ringing the silver bell** does that now. The bell says how many cards it
  told to carry on, and how many it skipped.
- **A golden bell is armed** before it rings: arming picks it up and holds it
  ready, and nothing is spent until it rings. It rings by itself **one minute
  after the limit that stopped the cards resets**, so work carries on while
  you are away. Disarm it before then to keep it. The server checks armed
  bells every minute (`startBellClock` in `src/lib/board/bell.ts`), so the
  board does not need to be open, and a restart loses nothing.

A golden bell needs the limit's reset time. When an agent's limit message
gives none, the agent is not marked out of usage, and the golden bell has
nothing to wait for: ring the silver bell instead.

## Scouts

Sent from a ticket's drawer while it is in To Do, with everything it
depends on merged (`src/lib/coder/scouts.ts`).

1. **Each scout is a copy of the ticket**, off the board, numbered after it
   (`T-1-s1`, `T-1-s2`). It gets the ticket's notes plus one approach, in
   order: the smallest change, the most robust, the cleanest, a different
   route. Scouts run on the agent the column's agent menu marks with the
   ant (the board's owner moves it); unmarked, on the column's own. With
   auto-scouting on, the ant is gold.
2. **They run like any ticket**, on any path (sandbox, loop job or CLI job),
   each on its own branch. The parent holds the file reservation for all of
   them. A scout opens no pull request: its work stops at its branch.
3. **A scout drops out** when its run fails, finds nothing to do, or needs
   files another ticket is writing. Files nobody holds are added to the
   parent's scope, as for any ticket.
4. **When every scout is back**, those with a change go to the Reviewer
   Agent (`compare` on `ReviewerAgent`, `src/lib/agents/judge.ts`). It judges
   them against the acceptance criteria first, then correctness, fit and
   maintainability, and size only breaks ties. It says why, and notes what
   the others found, which is shared with the repository's agents. With only
   one change back there is nothing to compare. A Reviewer that cannot
   compare (a CLI agent) keeps the smallest change.
5. **The pick becomes the ticket's pull request** and goes through review,
   CI and merging like any other. The ticket's chat says what each scout did.
6. **The person can swap the pick** from the drawer until it merges: the old
   pull request is closed and the new one is reviewed from the start.

If every scout comes back empty, the ticket stops with each scout's reason,
which is also kept as a note. Run again, it is worked the ordinary way.

Moving a scouting ticket out of In Progress calls its scouts back: each stops
at its next turn.

### Scouts in the other columns

Outside In Progress a scout builds nothing: it is a second opinion.

- **Backlog, To Do, In Review:** "Send a scout" in the card's drawer. The
  column's scout agent reads the card's work and says in its chat where it
  agrees, where it does not, and what it would ask the person. It acts on
  nothing (`src/lib/agents/scout-opinion.ts`).
- **The PM chat:** the PM sends a scout (`send_scout`) to explore an idea
  before anything is planned, on the chat's scout agent. Its findings land in
  the chat, and the PM reads them on its next turn (`src/lib/assistant/scout.ts`).

## Auto-scouting

At Lv 27, with a capped colony, the owner can let idle reserve slots scout on
their own. In the idle sweep, when nothing is waiting and at least two slots
are free, the reserve sends two scouts on one ticket: a spike in To Do, or a
ticket whose attempt failed. One at a time. Urgent work that needs the slots
calls them back, and the ticket returns to To Do.
