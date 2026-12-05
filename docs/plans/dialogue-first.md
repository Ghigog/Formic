# Dialogue first: the PM chat is where work starts

**Status:** agreed with the board owner 2026-12-04. Tick boxes as work lands;
this file is the memory of the plan. Builds on `pm-chat.md`; read it first.

## Why

Spec-driven work freezes yesterday's understanding: the request is written
once, the PRD before anyone explored, and every later agent is held to it.
That suits work whose shape is known (a rocket). Most product work is not:
you find out what you want by trying, asking and changing your mind.
Dialogue keeps learning; a spec decays, and needs ever more checks to stop
agents gaming it.

So the PM chat becomes the one place to ask for work. The PM is curious,
engages with the material, and turns only the settled parts into a spec.
Specs stay for what is settled and costly to get wrong.

## Decisions

1. **One place to write.** No New ticket or New PRD buttons. The chat box
   says "New ticket?" as its placeholder. The PM decides what a request
   becomes: a ticket now, a conversation, or a planned Epic. Nothing lands on
   the board until it does.
2. **The PM catches up.** Messages typed while it works wait in the chat;
   its next turn reads them all and answers once. No rule tells it how to
   treat a burst: it judges from what was written.
3. **Specs graduate.** The PM proposes turning a part that has settled into
   tickets; the person decides. The rest stays in the conversation.
4. **Memory is the spec.** A conversation's memory is its own, compressed
   when long. What lasts is the spec it produced, with a short "Decided
   against, and why" section so a rejected idea is not brought back.
5. **Questions carry an opinion.** A question has a proposal and a because,
   and may object to the person's choice. Enforced by the schema, like the
   ticket template.
6. **A changed spec holds its dependents.** When a ticket's criteria or
   scope change, tickets that depend on it and have not started wait until
   the PM rechecks them. The hold clears itself once confirmed.
7. **Scouts everywhere.** A scout is another agent sent to look: in the PM
   chat it explores an idea; in Backlog, an alternative PRD; in To Do, a
   second look at the breakdown; in In Progress, another way to build it
   (today's); in In Review, a second review.
   - Each column's agent menu marks one saved agent with the scout ant;
     scouts sent there use it. Unmarked, the ant sits on the column's own
     agent. This replaces the board-wide Scout agent in Settings.
   - No confirm: sending is one click, removing a scout is the undo.
   - With auto-scouting on, the ant turns gold, as bells and Queens do.

## Work

- [x] PM replies queued back to back are one turn (`queuedBatch` in
      `src/lib/domain/chat.ts`, `startNext` in `src/lib/assistant/turn.ts`).
- [x] Remove the New ticket / New PRD buttons; "New ticket?" placeholder; the
      PM's brief routes requests (ticket, conversation, plan).
- [x] The person's own words reach the spec: a card the PM files carries
      their messages as its origin, not the PM's paraphrase.
- [x] Question schema: `proposal`, `because`, optional `objection`.
- [x] Spec change holds dependents until the PM rechecks; extends
      `src/lib/board/busy-board.test.ts`. The hold lasts while the PM's
      recheck turn runs, at most 15 minutes, and never without a PM to wake
      (`src/lib/board/recheck.ts`, `src/lib/pm/recheck.ts`).
- [x] Scout ant in each column's agent menu; scouts in every column; gold
      with auto-scouting; Settings section removed.
- [x] "Decided against, and why" in PRDs and Epic plans.
