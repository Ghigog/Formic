import { expect, test, type Page } from "./fixtures";
import { card, cardIds, column, columnOf, dropzone, gotoBoard } from "./board";

/** The board on an upright tablet (768–1279px): readable columns in a snapping row. */

const widths = (page: import("@playwright/test").Page) =>
  page
    .locator('section[data-tour="column"]')
    .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width));

/*
 * The demo board holds cards in In Progress and In Review, and a user cannot
 * move an In Review card back, so the store stays as it is: the page is shown
 * a copy of the board in which those two columns are empty. `landed` is a
 * card the server is said to have accepted into In Progress.
 */
async function showEmptyProgressAndReview(page: Page, landed: { id?: string }) {
  const away = /(status\\*":\\*")(queued|running|review)/g;
  // Earlier specs may leave blocked cards parked in those columns.
  const parked = /((?:stalledIn|misplacedIn)\\*":)\\*"(?:in_progress|in_review)\\*"/g;
  await page.route(
    (url) => url.pathname === "/",
    async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, body: (await res.text()).replace(away, "$1ready").replace(parked, "$1null") });
    },
  );
  await page.route("**/api/board", async (route) => {
    const res = await route.fetch();
    const board = (await res.json()) as {
      cards: Array<{ id: string; status: string; stalledIn?: string | null; misplacedIn?: string | null }>;
    };
    for (const c of board.cards) {
      for (const k of ["stalledIn", "misplacedIn"] as const) {
        if (c[k] === "in_progress" || c[k] === "in_review") c[k] = null;
      }
      if (["queued", "running", "review"].includes(c.status)) c.status = "ready";
      if (c.id === landed.id) c.status = "running";
    }
    await route.fulfill({ response: res, json: board });
  });
}

test.describe("930px", () => {
  test.use({ viewport: { width: 930, height: 1240 } });

  test("empty columns are 56px rails, the rest are readable, headers stay on one line", async ({
    page,
  }) => {
    await showEmptyProgressAndReview(page, {});
    await gotoBoard(page);
    for (const name of ["In Progress", "In Review"] as const) {
      // The empty columns are faked by rewriting the board fetch, so the rails
      // land a tick after paint: poll rather than catch the full-width flash.
      await expect
        .poll(async () => (await column(page, name).boundingBox())!.width)
        .toBe(56);
      await expect(page.getByRole("button", { name: `Unfold ${name}` })).toBeVisible();
    }
    for (const name of ["Backlog", "To Do", "Done"] as const) {
      expect((await column(page, name).boundingBox())!.width).toBeGreaterThan(240);
    }
    const heads = page.locator('[data-tour="column-head"] h2');
    for (const h of await heads.all()) {
      const lines = await h.evaluate(
        (e) =>
          e.getBoundingClientRect().height /
          parseFloat(getComputedStyle(e).lineHeight),
      );
      expect(lines).toBeLessThan(1.5);
    }
  });

  test("a rail widens to a full well at lift, and the dropped card stays unfolded", async ({
    page,
  }) => {
    const landed: { id?: string } = {};
    await showEmptyProgressAndReview(page, landed);
    // Nothing reaches the store: the move is answered here.
    const posts: Array<Record<string, unknown>> = [];
    await page.route("**/api/transitions", async (route) => {
      posts.push(route.request().postDataJSON());
      landed.id = posts[0]!.cardId as string;
      await route.fulfill({ json: { ok: true, status: "in_progress", runId: null } });
    });
    await gotoBoard(page);
    const [first] = await cardIds(page, "To Do");
    const from = (await card(page, first!).boundingBox())!;
    const rail = column(page, "In Progress");
    expect((await rail.boundingBox())!.width).toBe(56);

    const startX = from.x + from.width / 2;
    const startY = from.y + Math.min(20, from.height / 2);
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 10, startY + 10);
    await expect(page.locator("main[data-dragging]")).toHaveCount(1);
    await expect.poll(async () => (await rail.boundingBox())!.width).toBeGreaterThanOrEqual(240);
    const well = (await dropzone(page, "In Progress").boundingBox())!;
    const endX = well.x + well.width / 2;
    const endY = well.y + 40;
    for (let i = 1; i <= 15; i++) {
      await page.mouse.move(startX + ((endX - startX) * i) / 15, startY + ((endY - startY) * i) / 15);
    }
    await page.mouse.up();

    await expect.poll(() => columnOf(page, first!)).toBe("In Progress");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ cardId: first, from: "todo", to: "in_progress" });
    await expect(page.locator("main[data-dragging]")).toHaveCount(0);
    expect((await rail.boundingBox())!.width).toBeGreaterThanOrEqual(240);
  });

  test("tapping a rail unfolds it and it stays unfolded", async ({ page }) => {
    await showEmptyProgressAndReview(page, {});
    await gotoBoard(page);
    await expect(page.getByRole("button", { name: "Unfold In Progress" })).toBeVisible();
    await page.getByRole("button", { name: "Unfold In Progress" }).click();
    await expect
      .poll(async () => (await column(page, "In Progress").boundingBox())!.width)
      .toBeGreaterThanOrEqual(240);
    await expect
      .poll(async () => (await column(page, "In Review").boundingBox())!.width)
      .toBe(56);
  });
});

test.describe("800px", () => {
  test.use({ viewport: { width: 800, height: 1000 } });

  test("scrolls sideways and snaps", async ({ page }) => {
    await gotoBoard(page);
    // A column other specs left empty folds to a rail; every other one is readable.
    for (const w of (await widths(page)).filter((w) => w !== 56)) expect(w).toBeGreaterThanOrEqual(240);
    const scroller = page.getByTestId("board-scroller");
    expect(
      await scroller.evaluate((e) => getComputedStyle(e).scrollSnapType),
    ).toContain("mandatory");
    expect(await scroller.evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(
      true,
    );
  });
});

test.describe("1440px", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("has no scroller", async ({ page }) => {
    await gotoBoard(page);
    await expect(page.getByTestId("board-scroller")).toHaveCount(0);
  });
});
