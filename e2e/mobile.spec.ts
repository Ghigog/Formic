import { expect, test, type Page } from "./fixtures";
import {
  card,
  column,
  columnOf,
  gotoBoard,
  idForKey,
  moveViaApi,
} from "./board";

/**
 * The board below 768px, where drag is replaced by an explicit action.
 *
 * The narrow widths are asserted rather than assumed: a 375px phone with a
 * horizontal scrollbar is the failure this layout exists to avoid, and it is
 * invisible at any wider viewport.
 */

test.use({ hasTouch: true });

test.beforeEach(async ({ page }) => {
  await gotoBoard(page);
});

for (const width of [390, 375, 320]) {
  test(`does not scroll sideways at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });

    const { scrollWidth, clientWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));

    expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
  });
}

/** One real touch swipe across the board, by dx pixels, over CDP. */
async function swipe(page: Page, dx: number) {
  const cdp = await page.context().newCDPSession(page);
  const box = (await page.locator("main").boundingBox())!;
  const y = box.y + 40;
  const x0 = box.x + box.width / 2;
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", x: number) =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ x, y }],
    });
  await touch("touchStart", x0);
  for (const step of [0.25, 0.5, 0.75, 1])
    await touch("touchMove", x0 + dx * step);
  await touch("touchEnd", x0 + dx);
}

test("a swipe moves from Backlog to To Do", async ({ page }) => {
  await expect(column(page, "Backlog")).toBeVisible();
  await expect(
    page.getByRole("list", { name: "Columns" }).getByRole("button"),
  ).toHaveCount(5);

  await swipe(page, -150);

  await expect(column(page, "To Do")).toBeVisible();
  await expect(column(page, "Backlog")).toHaveCount(0);
});

test("there is no floating Advance button", async ({ page }) => {
  await expect(page.getByRole("button", { name: /^Advance/ })).toHaveCount(0);
});

/*
 * The card is taken from the arrow's own accessible name rather than from
 * the top of the column: the test holds the button to what it says.
 */
test("a card's arrow moves the card it names", async ({ page }) => {
  const arrow = page
    .getByRole("button", { name: /^Move \S+ to To Do$/ })
    .first();
  const label = await arrow.getAttribute("aria-label");

  const named = label?.match(/^Move (\S+) to To Do$/);
  expect(named, `unexpected arrow label: ${label}`).not.toBeNull();

  const cardId = await idForKey(page, named![1]!);
  expect(await columnOf(page, cardId)).toBe("Backlog");

  await arrow.click();

  // One column renders at a time here, so the card leaves the DOM when the
  // move commits (after its slide-out). Once it is gone from Backlog the move
  // has landed, so follow it by tapping the To Do tab: the swipe gesture is
  // covered by its own tests, and a synthetic swipe here only adds flake.
  await expect(card(page, cardId)).toHaveCount(0);
  await page.getByRole("button", { name: /^To Do\b/ }).click();
  await expect(card(page, cardId)).toBeVisible();

  // Put the board back. moveViaApi reloads onto the default Backlog tab.
  await moveViaApi(page, cardId, ["To Do", "Backlog"]);
  expect(await columnOf(page, cardId)).toBe("Backlog");
});

test("the app bar at 375px has heat and no timeline button on a Lv 1 board, and no + button", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 800 });

  await expect(
    page.getByRole("button", { name: "New backlog item" }),
  ).toHaveCount(0);
  await expect(
    page.locator('header:visible [data-colony="heat"]'),
  ).toBeAttached();

  // Timeline unlocks at Lv 10; the seeded board is Lv 1, so it is not rendered.
  await expect(
    page.getByRole("button", { name: "Open timeline" }),
  ).toHaveCount(0);
});

test("the colony bar stays pinned to the bottom of the phone screen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 700 });
  const footer = page.locator("footer[data-colony-mask]");
  const bottom = async () =>
    (await footer.boundingBox())!.y + (await footer.boundingBox())!.height;

  expect(await bottom()).toBeCloseTo(700, 0);

  await page.mouse.move(195, 300);
  await page.mouse.wheel(0, 2000);
  await page.evaluate(() => window.scrollTo(0, 2000));
  expect(await bottom()).toBeCloseTo(700, 0);
});

test("the sentinel Re-audit label stays on one line at 390px", async ({
  page,
}) => {
  // Calibrating and auditing can each be slow on a loaded runner (an audit
  // missed 15s), which leaves too little of the default 30s for the check.
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole("button", { name: /audit grade/i }).click();
  const card = page
    .getByRole("region", { name: "Sentinels" })
    .getByRole("listitem", { name: /Professor O'Chumley/ });
  // The store is shared across the run, so an earlier test may already have
  // calibrated or audited this sentinel; take it only as far as it needs.
  // isVisible() does not wait, so first let the card settle on a state it can
  // be taken from: a button to press, or already audited.
  await expect(async () => {
    const audited = /stars/.test((await card.getAttribute("aria-label")) ?? "");
    const actionable = await card
      .getByRole("button", { name: /^(Calibrate|Audit)$/ })
      .first()
      .isVisible();
    expect(audited || actionable).toBe(true);
  }).toPass({ timeout: 15_000 });
  if (await card.getByRole("button", { name: "Calibrate" }).isVisible()) {
    await card.getByRole("button", { name: "Calibrate" }).click();
    await expect(
      card.getByRole("button", { name: "Audit", exact: true }),
    ).toBeVisible({ timeout: 45_000 });
  }
  if (
    await card.getByRole("button", { name: "Audit", exact: true }).isVisible()
  ) {
    await card.getByRole("button", { name: "Audit", exact: true }).click();
  }
  await expect(card).toHaveAccessibleName(/4 of 5 stars/, { timeout: 60_000 });
  await card.click();

  const button = page
    .getByRole("dialog")
    .getByRole("button", { name: "Re-audit" })
    .first();
  const lineHeight = await button.evaluate(
    (el) => parseFloat(getComputedStyle(el).lineHeight) || 0,
  );
  const label = await button.evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    return r.getBoundingClientRect().height;
  });
  expect(lineHeight).toBeGreaterThan(0);
  expect(label).toBeLessThanOrEqual(lineHeight + 1);
});

/** The release coin is inside the viewport and not under either finger. */
async function expectHintClearOfFingers(
  page: import("@playwright/test").Page,
  points: Array<{ x: number; y: number }>,
) {
  const box = await page.getByTestId("swap-hint").boundingBox();
  const view = page.viewportSize()!;
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(view.width);
  expect(box!.y + box!.height).toBeLessThanOrEqual(view.height);
  for (const p of points) {
    const over =
      p.x >= box!.x && p.x <= box!.x + box!.width && p.y >= box!.y && p.y <= box!.y + box!.height;
    expect(over).toBe(false);
  }
}

test("a two-finger swipe digs through the earth to another board", async ({
  page,
  context,
}) => {
  for (const name of ["Swipe one", "Swipe two"]) {
    expect(
      (
        await page.request.post("/api/projects", {
          data: { noRepository: true, name },
        })
      ).ok(),
    ).toBe(true);
  }
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const shown = async () =>
    (
      (await page
        .getByRole("button", { name: /^Project: / })
        .first()
        .getAttribute("aria-label")) ?? ""
    )
      .replace(/^Project: /, "")
      .replace(/\. Choose another project.*$/, "");
  const order = (
    (await (await page.request.get("/api/projects")).json()) as {
      projects: Array<{ name: string }>;
    }
  ).projects.map((p) => p.name);
  const i = order.indexOf(await shown());
  const down = i + 1 < order.length;
  const expected = order[down ? i + 1 : i - 1]!;

  const cdp = await context.newCDPSession(page);
  const fingers = (y: number) =>
    [0, 40].map((dx, id) => ({ x: 140 + dx, y, id }));
  const [from, to] = down ? [600, 420] : [300, 480];
  // The page may not have hydrated its touch handlers yet, and a gesture
  // started before then is lost: release it and swipe again until the band shows.
  await expect(async () => {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: fingers(from),
    });
    for (let step = 1; step <= 10; step++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: fingers(from + ((to - from) * step) / 10),
      });
    }
    try {
      await expect(page.getByTestId("dig-band")).toBeVisible({ timeout: 2_000 });
    } catch (e) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchCancel",
        touchPoints: [],
      });
      throw e;
    }
  }).toPass({ timeout: 20_000 });
  await expect(page.getByTestId("dig-band")).toBeVisible();
  await expect(page.getByTestId("swap-hint")).toBeVisible();
  await expect(page.getByTestId("swap-hint-line")).toBeVisible();
  await expectHintClearOfFingers(page, fingers(to));
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });

  await expect.poll(shown, { timeout: 10_000 }).toBe(expected);
  await expect(page.getByTestId("dig-transition")).toHaveAttribute(
    "data-phase",
    "idle",
  );
});

for (const width of [360, 390]) {
  test(`the app bar at ${width}px neither clips nor overlaps, and the tour ant stays off it`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const bar = page.locator("header:visible").first();
    const items = [
      bar.getByTestId("formic-logo"),
      bar.getByRole("button", { name: /PM/ }),
      bar.locator('[data-colony="level"]'),
      bar.locator('[data-colony="score"]'),
      bar.getByRole("button", { name: /account|menu/i }),
    ];
    await expect(bar.getByRole("link", { name: "Calls" })).toHaveCount(0);
    await expect(bar.getByRole("button", { name: "Open timeline" })).toHaveCount(0);
    const boxes = [];
    for (const it of items) {
      const b = await it.first().boundingBox();
      if (!b) continue; // points hide below 360px
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.x + b.width).toBeLessThanOrEqual(width);
      boxes.push(b);
    }
    expect(boxes.length).toBeGreaterThanOrEqual(5);
    boxes.sort((a, b) => a.x - b.x);
    for (let i = 1; i < boxes.length; i++) {
      expect(boxes[i]!.x).toBeGreaterThanOrEqual(
        boxes[i - 1]!.x + boxes[i - 1]!.width - 0.5,
      );
    }
  });
}

test("the PM's unread badge pops in on the button, fits on screen, and clears when the chat opens", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  // Ask over the API with the chat rolled up: the reply lands while it is closed.
  const asked = await page.request.post("/api/assistant", { data: { text: "Anything to report?" } });
  expect(asked.ok()).toBe(true);

  // The unread count arrives over the event stream; a reply that landed before
  // the page subscribed is only seen on a fresh load, so reload and look again.
  const badge = page.getByTestId("pm-unread").first();
  await expect(async () => {
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(badge).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 30_000 });
  const box = (await badge.boundingBox())!;
  const view = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(view.width);

  await page.getByRole("button", { name: "Ask the PM" }).click();
  await expect(page.getByTestId("pm-unread")).toHaveCount(0);
});

test("at 390px a PM draft stays with its board across a swipe, with no flash of it on the next", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  for (const name of ["Draft one", "Draft two"]) {
    expect(
      (
        await page.request.post("/api/projects", {
          data: { noRepository: true, name },
        })
      ).ok(),
    ).toBe(true);
  }
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const shown = async () =>
    (
      (await page
        .getByRole("button", { name: /^Project: / })
        .first()
        .getAttribute("aria-label")) ?? ""
    )
      .replace(/^Project: /, "")
      .replace(/\. Choose another project.*$/, "");
  const original = await shown();
  const order = (
    (await (await page.request.get("/api/projects")).json()) as {
      projects: Array<{ name: string }>;
    }
  ).projects.map((p) => p.name);
  const i = order.indexOf(original);
  const down = i + 1 < order.length;
  const expected = order[down ? i + 1 : i - 1]!;

  const draft = "Unsent note for the first board";
  await page.getByRole("button", { name: "Ask the PM" }).first().click();
  const field = page.getByRole("textbox", { name: "Ask the PM" }).first();
  await field.fill(draft);
  await expect(field).toHaveValue(draft);

  // Sample the composer on every frame, tagged with the board shown beside it.
  await page.evaluate((draftText) => {
    const w = window as unknown as { __flash: number; __stop: () => void };
    w.__flash = 0;
    let on = true;
    w.__stop = () => (on = false);
    const label = () =>
      (
        document
          .querySelector<HTMLElement>('button[aria-label^="Project: "]')
          ?.getAttribute("aria-label") ?? ""
      )
        .replace(/^Project: /, "")
        .replace(/\. Choose another project.*$/, "");
    const first = label();
    const tick = () => {
      if (!on) return;
      const now = label();
      if (now && now !== first) {
        for (const t of document.querySelectorAll<HTMLTextAreaElement>(
          'textarea[aria-label="Ask the PM"]',
        )) {
          if (t.value === draftText) w.__flash++;
        }
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, draft);

  const cdp = await context.newCDPSession(page);
  const fingers = (y: number) =>
    [0, 40].map((dx, id) => ({ x: 140 + dx, y, id }));
  const [from, to] = down ? [600, 420] : [300, 480];
  await expect(async () => {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: fingers(from),
    });
    for (let step = 1; step <= 10; step++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: fingers(from + ((to - from) * step) / 10),
      });
    }
    try {
      await expect(page.getByTestId("dig-band")).toBeVisible({ timeout: 2_000 });
    } catch (e) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchCancel",
        touchPoints: [],
      });
      throw e;
    }
  }).toPass({ timeout: 20_000 });
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await expect.poll(shown, { timeout: 10_000 }).toBe(expected);
  await expect(page.getByTestId("dig-transition")).toHaveAttribute(
    "data-phase",
    "idle",
  );

  expect(
    await page.evaluate(() => {
      const w = window as unknown as { __flash: number; __stop: () => void };
      w.__stop();
      return w.__flash;
    }),
  ).toBe(0);
  const next = page.getByRole("textbox", { name: "Ask the PM" }).first();
  if (!(await next.isVisible())) {
    await page.getByRole("button", { name: "Ask the PM" }).first().click();
  }
  await expect(next).toHaveValue("");
});

/*
 * The mock Product Agent asks when the request says "ask me" (see mock.ts).
 * Its Epic waits on the answer: the drawer shows a plum Question, never the
 * red warning a failed step gets.
 */
test("an Epic with a question reads as a plum Question", async ({ page }) => {
  const title = "Ask me about sharing boards";

  await column(page, "Backlog").getByRole("button", { name: "New request" }).click();
  await page.getByLabel("New feature request").fill(title);
  await page.getByRole("button", { name: "Draft PRD" }).click();

  await column(page, "Backlog").getByText(title).click();
  const dialog = page.getByRole("dialog", { name: "Epic detail" });
  await expect(dialog).toBeVisible();

  const banner = dialog.getByRole("alert");
  await expect(banner).toHaveAttribute("data-severity", "question");
  await expect(banner).toContainText("Question");
  await expect(banner).toContainText("Who should be able to see this?");
  await expect(banner.getByRole("img", { name: /^Question/ })).toBeVisible();

  // The chip says Question with a plum dot, and nothing in the drawer is red.
  const chip = dialog.locator("span.rounded-full", { hasText: /^Question$/ });
  await expect(chip).toBeVisible();
  await expect(chip.locator("span.bg-plum")).toHaveCount(1);
  await expect(dialog.getByText("Blocked")).toHaveCount(0);
  await expect(dialog.getByRole("img", { name: /^Needs you/ })).toHaveCount(0);
  await expect(dialog.locator('[data-severity="warning"]')).toHaveCount(0);
  await expect(dialog.getByText(/failed/i)).toHaveCount(0);
});
