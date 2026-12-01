import { expect, test } from "./fixtures";
import { gotoBoard } from "./board";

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
    for (const w of await widths(page)) expect(w).toBeGreaterThanOrEqual(240);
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
