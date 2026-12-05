import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Page helpers for the board.
 *
 * Two things here are worth knowing before writing a test with them.
 *
 * The drag is a real mouse drag in small steps. @hello-pangea/dnd starts a
 * drag on a 5px threshold and then tracks the pointer, so a single
 * `mouse.move` from source to target is ignored — the library never sees the
 * intermediate positions it uses to decide what the card is over.
 *
 * The board runs on one in-memory store shared by the whole run, so a test
 * that moves a card has changed the board for every test after it. Move it
 * back, or use `withCardReturned`.
 */

export const COLUMNS = [
  "Backlog",
  "To Do",
  "In Progress",
  "In Review",
  "Done",
] as const;

export type ColumnName = (typeof COLUMNS)[number];

/** Maps a column's visible name to the droppable id the board uses. */
const DROPPABLE_ID: Record<ColumnName, string> = {
  Backlog: "backlog",
  "To Do": "todo",
  "In Progress": "in_progress",
  "In Review": "in_review",
  Done: "done",
};

export function column(page: Page, name: ColumnName): Locator {
  return page.getByRole("region", { name, exact: true });
}

export function dropzone(page: Page, name: ColumnName): Locator {
  return page.locator(`ul[data-rfd-droppable-id="${DROPPABLE_ID[name]}"]`);
}

export function card(page: Page, cardId: string): Locator {
  return page.locator(`[data-rfd-draggable-id="${cardId}"]`);
}

/**
 * The column a card is currently rendered in, by its visible name.
 *
 * Throws if the card is not on screen — which below 768px is every card
 * outside the active tab, because the board renders one column at a time.
 * On mobile, switch to the tab first or assert through the API.
 */
export async function columnOf(page: Page, cardId: string): Promise<ColumnName> {
  const name = await card(page, cardId)
    .locator("xpath=ancestor::section[@aria-label]")
    .first()
    .getAttribute("aria-label");

  const match = COLUMNS.find((c) => c === name);
  if (!match) throw new Error(`Card ${cardId} is not in a known column (${name}).`);
  return match;
}

/** Look up a card's id by the key shown on it, e.g. "PROT-05". */
export async function idForKey(page: Page, key: string): Promise<string> {
  const board = await page.request.get("/api/board");
  const { cards } = (await board.json()) as Array<never> &
    { cards: Array<{ id: string; key: string }> };
  const card = cards.find((c) => c.key === key);
  if (!card) throw new Error(`No card on the board has the key ${key}.`);
  return card.id;
}

/** Every card id rendered in a column, in order. */
export async function cardIds(page: Page, name: ColumnName): Promise<string[]> {
  return dropzone(page, name)
    .locator("[data-rfd-draggable-id]")
    .evaluateAll((els) =>
      els.map((el) => el.getAttribute("data-rfd-draggable-id") ?? ""),
    );
}

/**
 * Puts aside the "Getting Formic ready" dialog whenever it opens. The run
 * shares one board, and the first test to give a column an agent starts the
 * runner setup, so every test after it would otherwise meet that dialog over
 * whatever it clicks, sooner or later depending on how fast the page loads.
 * The dialog has its own component tests.
 */
export async function dismissSetup(page: Page): Promise<void> {
  await page.addLocatorHandler(page.getByRole("dialog", { name: "Getting Formic ready" }), async (dialog) => {
    await dialog.getByRole("button", { name: "Not now" }).click();
  });
}

export async function gotoBoard(page: Page): Promise<void> {
  await dismissSetup(page);
  // Not `networkidle`: the board holds an SSE connection to /api/events open
  // for the life of the page, so the network is never idle.
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(column(page, "Backlog")).toBeVisible();
}

/** Files a Backlog request as the PM would; there is no button for it on the board. */
export async function fileBacklogRequest(page: Page, rawRequest: string): Promise<void> {
  const res = await page.request.post("/api/epics", { data: { rawRequest } });
  expect(res.status()).toBe(201);
}

/**
 * Drag a card into a column. Resolves once the board has re-rendered with the
 * card in its new home and the drop's own animation has settled, or throws
 * if it did not move.
 */
export async function dragCardTo(
  page: Page,
  cardId: string,
  to: ColumnName,
  /** Lower it when the move is expected to be refused, so the wait is short. */
  timeout = 10_000,
): Promise<void> {
  const source = card(page, cardId);
  const target = dropzone(page, to);

  const from = await source.boundingBox();
  const into = await target.boundingBox();
  if (!from || !into) throw new Error(`Cannot drag ${cardId}: nothing to measure.`);

  await dragTo(page, from, into.x + into.width / 2, into.y + 40);
  await expect.poll(() => columnOf(page, cardId), { timeout }).toBe(to);
  await waitForDragSettle(source);
}

/**
 * Move a card to another column with the keyboard alone: focus it, Space to
 * lift, ArrowRight once per column to cross, Space to drop. Only moves right,
 * the way the library's keyboard sensor moves along a row. Resolves once the
 * card is rendered in the new column and the drop animation has settled.
 */
export async function keyboardMoveCard(
  page: Page,
  cardId: string,
  to: ColumnName,
  timeout = 10_000,
): Promise<void> {
  const source = card(page, cardId);
  const steps = COLUMNS.indexOf(to) - COLUMNS.indexOf(await columnOf(page, cardId));
  if (steps < 1) throw new Error(`Cannot move ${cardId} right to ${to}.`);

  await source.focus();
  await expect(source).toBeFocused();
  await page.keyboard.press("Space");
  for (let i = 0; i < steps; i++) {
    await page.keyboard.press("ArrowRight");
    // Each step animates; the library ignores keys while it is moving.
    await page.waitForTimeout(300);
  }
  await page.keyboard.press("Space");
  await expect.poll(() => columnOf(page, cardId), { timeout }).toBe(to);
  await waitForDragSettle(source);
}

/**
 * Drag a card to the empty space at the bottom of a column: below every
 * card, and outside any epic's accordion.
 */
export async function dragCardToBottom(
  page: Page,
  cardId: string,
  to: ColumnName,
): Promise<void> {
  const source = card(page, cardId);
  const from = await source.boundingBox();
  const zone = dropzone(page, to);
  const into = await zone.boundingBox();
  const last = await zone.locator("> li").last().boundingBox();
  if (!from || !into) throw new Error(`Cannot drag ${cardId}: nothing to measure.`);
  // Under the last card, but high enough that the dragged card, which hangs
  // below the pointer, stays inside the column: from the bottom of a tall one
  // it reaches the "Drop to archive" strip that appears mid-drag.
  const y = Math.min(
    last ? last.y + last.height + 24 : into.y + 40,
    into.y + into.height - from.height - 12,
  );
  await dragTo(page, from, into.x + into.width / 2, y);
  await waitForDragSettle(source);
}

/**
 * @hello-pangea/dnd keeps animating a dropped card back into its resting
 * slot for a beat after the column it lands in has already changed — the
 * signal `columnOf` reads. Starting a second drag before that animation
 * settles picks the card up mid-flight, at coordinates that go stale before
 * the pointer gets there, and the drag is lost with no request ever sent.
 * Waiting for its box to stop moving is what a person's next drag waits on
 * without noticing; this makes the wait explicit instead of racing it.
 */
async function waitForDragSettle(locator: Locator, timeout = 2_000): Promise<void> {
  const page = locator.page();
  const start = Date.now();
  let last = await locator.boundingBox();
  while (Date.now() - start < timeout) {
    await page.waitForTimeout(50);
    const next = await locator.boundingBox();
    if (
      last &&
      next &&
      last.x === next.x &&
      last.y === next.y &&
      last.width === next.width &&
      last.height === next.height
    ) {
      return;
    }
    last = next;
  }
}

export async function dragTo(
  page: Page,
  from: { x: number; y: number; width: number; height: number },
  endX: number,
  endY: number,
): Promise<void> {
  const startX = from.x + from.width / 2;
  const startY = from.y + Math.min(20, from.height / 2);

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  // Small steps: the library needs to see the pointer cross the drag
  // threshold and then move over the destination.
  for (let i = 1; i <= 15; i++) {
    await page.mouse.move(
      startX + ((endX - startX) * i) / 15,
      startY + ((endY - startY) * i) / 15,
    );
  }
  await page.mouse.up();
}

/**
 * Move a card through the API rather than the UI, one column at a time.
 *
 * For putting the board back where a test found it when the UI cannot: the
 * mobile advance action only moves forward, so a test that used it has no
 * gesture to undo it with. `canUserMove` still applies, so this cannot park a
 * card somewhere a user could not have.
 */
export async function moveViaApi(
  page: Page,
  cardId: string,
  path: readonly ColumnName[],
): Promise<void> {
  const board = await page.request.get("/api/board");
  const { cards } = (await board.json()) as {
    cards: Array<{ id: string; kind: string }>;
  };
  const kind = cards.find((c) => c.id === cardId)?.kind ?? "ticket";

  for (let i = 1; i < path.length; i++) {
    // The page moves a card before the server has stored it, so on a slower
    // store a restore can arrive first and be refused as stale: retry those.
    let response;
    for (let attempt = 0; attempt < 20; attempt++) {
      response = await page.request.post("/api/transitions", {
        data: {
          cardId,
          kind,
          from: DROPPABLE_ID[path[i - 1]!],
          to: DROPPABLE_ID[path[i]!],
          position: 0,
          actor: "user",
        },
      });
      if (response.status() !== 409) break;
      await page.waitForTimeout(250);
    }
    if (!response!.ok()) {
      throw new Error(
        `Could not move ${cardId} ${path[i - 1]} to ${path[i]} (${response!.status()}): ${await response!.text()}`,
      );
    }
  }
  await page.reload({ waitUntil: "domcontentloaded" });
}

/**
 * Run a test body that moves a card, then put the card back. Use it for any
 * mutation, so the next test starts from the board it expects.
 */
export async function withCardReturned(
  page: Page,
  cardId: string,
  body: () => Promise<void>,
): Promise<void> {
  const home = await columnOf(page, cardId);
  try {
    await body();
  } finally {
    const now = await columnOf(page, cardId);
    // Through the API, not by dragging it back: a restore that depends on
    // layout can fail for the same reason the test it is cleaning up after
    // did, and then every later test inherits the mess.
    if (now !== home) await moveViaApi(page, cardId, [now, home]);
  }
}
