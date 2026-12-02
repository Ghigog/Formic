import { expect, test } from "./fixtures";
import { gotoBoard } from "./board";

/**
 * The KPI tooltip at the edges of a chart on a 390px phone.
 *
 * The card is wider than the room beside the first or last mark, so it has to
 * be pulled back inside the figure. Only a real layout shows that.
 *
 * The KPIs open at level 20, so the test turns on "unlock everything" for the
 * board and answers /api/kpi with a fixed 14-day throughput.
 */

const DAYS = 14;

test.use({ viewport: { width: 390, height: 800 }, hasTouch: true });

test("the tooltip stays inside the figure at the first and last marks", async ({ page }) => {
  const throughput = Array.from({ length: DAYS }, (_, i) => ({
    date: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
    done: 1 + (i % 4),
  }));
  await page.route("**/api/kpi?*", (route) =>
    route.fulfill({
      json: {
        window: "30d",
        tiles: { done: 20, inFlight: 2, cycleTimeDays: 2, passRate: 0.8, unchangedAfterSpec: 0.9, costPerPointCents: null, firstTryRate: null, tokensUsed: 0, tokensPerPoint: null },
        previous: null,
        records: { bestWeek: null, longestRun: null, fastestTicket: null, heaviestTicket: null },
        timeInColumn: { backlog: null, todo: null, in_progress: null, in_review: null },
        tokensInColumn: { backlog: null, todo: null, in_progress: null, in_review: null, done: null },
        tokensPerDone: [],
        throughput,
        cycleTime: [],
        quality: [],
      },
    }),
  );

  const { active } = (await (await page.request.get("/api/projects")).json()) as { active: { id: string } };
  const patched = await page.request.patch(`/api/projects/${active.id}`, { data: { unlockAllSentinels: true } });
  expect(patched.ok()).toBe(true);

  try {
    await gotoBoard(page);
    await page.getByRole("button", { name: "Open timeline" }).click();

    const figure = page.getByRole("group", { name: "Throughput (done per day)" });
    await figure.scrollIntoViewIfNeeded();
    const marks = figure.locator("[data-tip-mark]");
    await expect(marks).toHaveCount(DAYS);

    for (const mark of [marks.first(), marks.last()]) {
      await mark.hover();
      const tip = figure.getByRole("tooltip");
      await expect(tip).toBeVisible();
      const [box, within] = await Promise.all([tip.boundingBox(), figure.boundingBox()]);
      expect(box!.x).toBeGreaterThanOrEqual(within!.x);
      expect(box!.x + box!.width).toBeLessThanOrEqual(within!.x + within!.width);
    }
  } finally {
    await page.request.patch(`/api/projects/${active.id}`, { data: { unlockAllSentinels: false } });
  }
});

test("tapping a bar lists its tickets, and choosing one opens its drawer", async ({ page }) => {
  await gotoBoard(page);
  const card = page.locator("[data-rfd-draggable-id]").first();
  const id = (await card.getAttribute("data-rfd-draggable-id"))!;
  const throughput = Array.from({ length: DAYS }, (_, i) => ({
    date: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
    done: i === 3 ? 1 : 0,
    tickets: i === 3 ? [{ id, key: "T-1", title: "Tapped ticket" }] : [],
  }));
  await page.route("**/api/kpi?*", (route) =>
    route.fulfill({
      json: {
        window: "30d",
        tiles: { done: 1, inFlight: 0, cycleTimeDays: 2, passRate: 0.8, unchangedAfterSpec: 0.9, costPerPointCents: null, firstTryRate: null, tokensUsed: 0, tokensPerPoint: null },
        previous: null,
        records: { bestWeek: null, longestRun: null, fastestTicket: null, heaviestTicket: null },
        timeInColumn: { backlog: null, todo: null, in_progress: null, in_review: null },
        tokensInColumn: { backlog: null, todo: null, in_progress: null, in_review: null, done: null },
        tokensPerDone: [],
        throughput,
        cycleTime: [],
        quality: [],
      },
    }),
  );
  const { active } = (await (await page.request.get("/api/projects")).json()) as { active: { id: string } };
  await page.request.patch(`/api/projects/${active.id}`, { data: { unlockAllSentinels: true } });
  try {
    await gotoBoard(page);
    await page.getByRole("button", { name: "Open timeline" }).click();
    const figure = page.getByRole("group", { name: "Throughput (done per day)" });
    await figure.scrollIntoViewIfNeeded();
    await figure.locator("[data-tip-mark]").nth(3).tap();
    await figure.getByRole("button", { name: /T-1/ }).tap();
    await expect(page.getByRole("dialog", { name: "Ticket detail" })).toBeVisible();
  } finally {
    await page.request.patch(`/api/projects/${active.id}`, { data: { unlockAllSentinels: false } });
  }
});
