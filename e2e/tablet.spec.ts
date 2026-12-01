import { expect, test } from "./fixtures";
import { cardIds, column, dragCardTo, dropzone, gotoBoard, moveViaApi } from "./board";

/** The board on an upright tablet (768–1279px): readable columns in a snapping row. */

const widths = (page: import("@playwright/test").Page) =>
  page
    .locator('section[data-tour="column"]')
    .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width));

test.describe("930px", () => {
  test.use({ viewport: { width: 930, height: 1240 } });

  test("columns are readable and headers stay on one line", async ({
    page,
  }) => {
    await gotoBoard(page);
    // Empty columns are rails (below); the rest are readable.
    for (const w of await widths(page)) expect(w === 56 || w >= 240).toBe(true);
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

  test("empty columns fold to rails, and a drag onto one lands", async ({
    page,
  }) => {
    await gotoBoard(page);
    for (const name of ["In Progress", "In Review"] as const) {
      const box = await column(page, name).boundingBox();
      expect(box?.width).toBe(56);
      await expect(page.getByRole("button", { name: `Unfold ${name}` })).toBeVisible();
    }
    for (const name of ["Backlog", "To Do", "Done"] as const) {
      expect((await column(page, name).boundingBox())!.width).toBeGreaterThan(240);
    }

    const [first] = await cardIds(page, "Backlog");
    try {
      await dragCardTo(page, first!, "In Review");
      expect((await column(page, "In Review").boundingBox())!.width).toBeGreaterThan(240);
      await expect(dropzone(page, "In Review").locator(`[data-rfd-draggable-id="${first}"]`)).toBeVisible();
    } finally {
      await moveViaApi(page, first!, ["In Review", "Backlog"]);
    }
  });

  test("tapping a rail unfolds it", async ({ page }) => {
    await gotoBoard(page);
    await page.getByRole("button", { name: "Unfold In Progress" }).click();
    await expect
      .poll(async () => (await column(page, "In Progress").boundingBox())!.width)
      .toBeGreaterThan(240);
  });
});

test.describe("800px", () => {
  test.use({ viewport: { width: 800, height: 1000 } });

  test("scrolls sideways and snaps", async ({ page }) => {
    await gotoBoard(page);
    for (const w of await widths(page)) expect(w).toBeGreaterThanOrEqual(240);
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
