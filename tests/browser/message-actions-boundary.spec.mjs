import { test, expect } from "./source-fixture.mjs";
import { hoverMessage } from "./message-actions.mjs";
import { settle, wheel, keyScroll } from "./timeline.mjs";
import { watchPageErrors } from "./page-errors.mjs";
import { writeFile } from "node:fs/promises";

test.use({ video: "on", viewport: { width: 620, height: 720 } });

const actionsFor = (row) =>
  row.getByRole("group", { name: "Message actions", includeHidden: true });
const shown = (bar) =>
  expect
    .poll(() => bar.evaluate((node) => node.matches(":popover-open")))
    .toBe(true);

async function hitTargets(header) {
  const targets = header.locator('button, [aria-label="Listed count"]');
  return targets.evaluateAll((nodes) =>
    nodes.map((node) => {
      const rect = node.getBoundingClientRect();
      return {
        name: node.getAttribute("aria-label") ?? node.textContent,
        blocked: [0.1, 0.5, 0.9].flatMap((x) =>
          [0.1, 0.5, 0.9].flatMap((y) => {
            const hit = document.elementFromPoint(
              rect.left + x * rect.width,
              rect.top + y * rect.height,
            );
            return node.contains(hit)
              ? []
              : [{ x, y, hit: hit?.outerHTML.slice(0, 240) }];
          }),
        ),
      };
    }),
  );
}

async function place(page, scroller, row, header) {
  await page.mouse.move(600, 680);
  await row.evaluate(
    (node, headerBottom) => {
      const scroller = node.closest("main");
      const bubble = node.querySelector("[data-message-action-anchor]");
      scroller.scrollTop +=
        bubble.getBoundingClientRect().top - headerBottom - 40;
    },
    (await header.boundingBox()).y + (await header.boundingBox()).height,
  );
  await settle(page, scroller);
  await hoverMessage(row);
  await shown(actionsFor(row));
}

const measure = (row) =>
  row.evaluate((node) => ({
    scrollTop: node.closest("main").scrollTop,
    rowTop: node.getBoundingClientRect().top,
    pointer: window.fixturePointer,
  }));

// Real sticky layout, native popover hit testing and wheel scroll chaining do
// not exist in jsdom. Two densities share the same public MessageRow caller.
for (const density of ["default", "compact"]) {
  test(`${density} message actions leave a pinned heading clickable after a stationary wheel`, async ({
    page,
  }, testInfo) => {
    const errors = watchPageErrors(page);
    await page.goto("/tests/fixtures/message-action-boundary.html");
    await page.locator("html").evaluate((node, density) => {
      node.dataset.messageDensity = density;
    }, density);
    await page.evaluate(() => {
      document.addEventListener("pointermove", (event) => {
        window.fixturePointer = { x: event.clientX, y: event.clientY };
      });
    });
    const scroller = page.getByRole("main", { name: "Grouped reader" });
    const header = page.getByTestId("group-heading-0");
    const row = page.locator('[data-message-id="example-8"]');
    const bar = actionsFor(row);
    const legs = [];
    for (const input of ["programmatic", "wheel"]) {
      await place(page, scroller, row, header);
      const before = await measure(row);
      if (input === "wheel") await wheel(page, 65, scroller);
      else {
        await scroller.evaluate((node) => {
          node.scrollTop += 65;
        });
        await settle(page, scroller);
      }
      const after = await measure(row);
      const targets = await hitTargets(header);
      legs.push({
        input,
        before,
        after,
        targets,
        heading: await header.boundingBox(),
        actions: await bar.boundingBox(),
      });
      await page.screenshot({ path: testInfo.outputPath(`${input}.png`) });
    }
    const report = testInfo.outputPath("stationary-scroll.json");
    await writeFile(report, JSON.stringify(legs, null, 2));
    await testInfo.attach("stationary-scroll.json", {
      path: report,
      contentType: "application/json",
    });
    for (const { before, after } of legs) {
      expect(after.scrollTop - before.scrollTop).toBe(65);
      expect(before.rowTop - after.rowTop).toBeCloseTo(65, 1);
      expect(after.pointer).toEqual(before.pointer);
    }
    expect(legs[0].after.scrollTop).toBe(legs[1].after.scrollTop);
    expect(legs[0].after.rowTop).toBeCloseTo(legs[1].after.rowTop, 1);
    expect(
      legs.map(({ targets }) => targets.map(({ blocked }) => blocked.length)),
    ).toEqual([
      [0, 0, 0],
      [0, 0, 0],
    ]);
    await shown(bar);
    await bar.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(page.getByRole("status", { name: "Replies" })).toHaveText("1");
    await hoverMessage(row);
    const menu = bar.getByRole("button", { name: "More message actions" });
    await menu.focus();
    await menu.press("Enter");
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeFocused();
    await menu.hover();
    const beforeWheel = await scroller.evaluate((node) => node.scrollTop);
    await wheel(page, 25, scroller);
    expect(await scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(
      beforeWheel,
    );
    await scroller.focus();
    const beforeKey = await scroller.evaluate((node) => node.scrollTop);
    await keyScroll(page, "PageDown", scroller);
    expect(await scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(
      beforeKey,
    );
    expect(errors.unexplained()).toEqual([]);
  });
}

test("an open bar follows its replaced and resized header, then yields when the next group pushes it away", async ({
  page,
}, testInfo) => {
  const errors = watchPageErrors(page);
  await page.goto("/tests/fixtures/message-action-boundary.html");
  const scroller = page.getByRole("main", { name: "Grouped reader" });
  const header = page.getByTestId("group-heading-0");
  const row = page.locator('[data-message-id="example-8"]');
  const bar = actionsFor(row);
  await place(page, scroller, row, header);
  await wheel(page, 65, scroller);
  const menu = bar.getByRole("button", { name: "More message actions" });
  await menu.focus();
  for (const name of ["Resize heading", "Replace heading", "Resize heading"]) {
    // Change the caller's layout without moving the pointer off the message.
    await page
      .getByRole("button", { name, exact: true })
      .evaluate((node) => node.click());
    await settle(page, scroller);
    await shown(bar);
    await expect(menu).toBeFocused();
    expect(
      (await hitTargets(header)).map(({ blocked }) => blocked.length),
    ).toEqual([0, 0, 0]);
    await expect
      .poll(async () => {
        const [bounds, actions] = await Promise.all([
          header.boundingBox(),
          bar.boundingBox(),
        ]);
        return actions.y >= bounds.y + bounds.height;
      })
      .toBe(true);
  }
  await page.screenshot({ path: testInfo.outputPath("replaced-header.png") });
  const last = page.locator('[data-message-id="example-23"]');
  await place(page, scroller, last, header);
  const lastBar = actionsFor(last);
  await lastBar.getByRole("button", { name: "More message actions" }).focus();
  const next = page.getByTestId("group-heading-1");
  const [lastBounds, headingBounds] = await Promise.all([
    last.boundingBox(),
    header.boundingBox(),
  ]);
  // Leave only a few pixels of the outgoing message below heading 0 and verify
  // the toolbar does not spill onto the approaching group heading controls.
  const sliceDelta = Math.ceil(
    lastBounds.y +
      lastBounds.height -
      (headingBounds.y + headingBounds.height) -
      8,
  );
  if (sliceDelta > 0) {
    await wheel(page, sliceDelta, scroller);
    expect(
      (await hitTargets(next)).map(({ blocked }) => blocked.length),
    ).toEqual([0, 0, 0]);
  }
  const [nextBounds, currentHeadingBounds] = await Promise.all([
    next.boundingBox(),
    header.boundingBox(),
  ]);
  await wheel(
    page,
    Math.ceil(
      nextBounds.y - currentHeadingBounds.y - currentHeadingBounds.height + 20,
    ),
    scroller,
  );
  await expect
    .poll(() =>
      actionsFor(last).evaluate((node) => node.matches(":popover-open")),
    )
    .toBe(false);
  expect((await hitTargets(next)).map(({ blocked }) => blocked.length)).toEqual(
    [0, 0, 0],
  );
  expect(errors.unexplained()).toEqual([]);
});

async function wheelDocument(page, deltaY) {
  const completion = await page.evaluateHandle(() => {
    const state = { started: false, done: false };
    const started = () => {
      state.started = true;
    };
    const ended = (event) => {
      if (event.target === document && state.started) state.done = true;
    };
    document.addEventListener("wheel", started, { once: true, passive: true });
    document.addEventListener("scrollend", ended);
    return {
      state,
      dispose() {
        document.removeEventListener("wheel", started);
        document.removeEventListener("scrollend", ended);
      },
    };
  });
  let pendingRead;
  try {
    await page.mouse.wheel(0, deltaY);
    await expect
      .poll(
        () =>
          (pendingRead = completion.evaluate(({ state }) => ({
            started: state.started,
            done: state.done,
          }))),
        { message: "document wheel gesture completes" },
      )
      .toEqual({ started: true, done: true });
    await settle(page, page.locator("html"));
  } finally {
    await pendingRead;
    await completion.evaluate((observer) => observer.dispose());
    await completion.dispose();
  }
}

test("horizontal clipping wrappers preserve wheel travel over floating actions", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.goto("/tests/fixtures/message-action-boundary.html");
  await page.getByRole("button", { name: "Clip wrapper", exact: true }).click();
  const scroller = page.getByRole("main", { name: "Grouped reader" });
  const header = page.getByTestId("group-heading-0");
  const row = page.locator('[data-message-id="example-8"]');
  const bar = actionsFor(row);

  // Inner scroll container with an overflow-x: hidden auto-height wrapper.
  await place(page, scroller, row, header);
  await hoverMessage(row);
  await bar.getByRole("button", { name: "More message actions" }).hover();
  const innerBefore = await scroller.evaluate((node) => node.scrollTop);
  await wheel(page, 50, scroller);
  const innerOverBar =
    (await scroller.evaluate((node) => node.scrollTop)) - innerBefore;
  await hoverMessage(row);
  const innerBodyBefore = await scroller.evaluate((node) => node.scrollTop);
  await wheel(page, 50, scroller);
  const innerOverBody =
    (await scroller.evaluate((node) => node.scrollTop)) - innerBodyBefore;
  expect(innerOverBar).toBeGreaterThan(0);
  expect(Math.abs(innerOverBar - innerOverBody)).toBeLessThanOrEqual(2);

  // Document scroll container with the same overflow-x: hidden wrapper.
  await page
    .getByRole("button", { name: "Document scroll", exact: true })
    .click();
  await page.locator("html").evaluate((node) => {
    // globals.css locks :root with overscroll-behavior: none to stop app
    // rubber-banding, which causes Linux WebKit to drop native document wheel
    // scrolling over ordinary root/content targets.
    node.style.overscrollBehavior = "auto";
  });
  await row.scrollIntoViewIfNeeded();
  await settle(page, page.locator("html"));
  await hoverMessage(row);
  await shown(bar);
  await bar.getByRole("button", { name: "More message actions" }).hover();
  const docBefore = await page.evaluate(() => window.scrollY);
  await wheelDocument(page, 50);
  const docOverBar = (await page.evaluate(() => window.scrollY)) - docBefore;
  // Move off the floating toolbar and clipping wrapper to measure the native
  // document wheel baseline without hover scrolling the row into view.
  await page.mouse.move(580, 400);
  const docBodyBefore = await page.evaluate(() => window.scrollY);
  await wheelDocument(page, 50);
  const docOverBody =
    (await page.evaluate(() => window.scrollY)) - docBodyBefore;
  expect(docOverBar).toBeGreaterThan(0);
  expect(docOverBody).toBeGreaterThan(0);
  expect(Math.abs(docOverBar - docOverBody)).toBeLessThanOrEqual(2);
  expect(errors.unexplained()).toEqual([]);
});

test("omitted, missing and detached boundaries keep native actions usable", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.goto("/tests/fixtures/message-action-boundary.html");
  const scroller = page.getByRole("main", { name: "Grouped reader" });
  const header = page.getByTestId("group-heading-0");
  const row = page.locator('[data-message-id="example-8"]');
  const bar = actionsFor(row);
  for (const [index, name] of [
    "Omit boundary",
    "Missing boundary",
    "Detached boundary",
  ].entries()) {
    await page.getByRole("button", { name, exact: true }).click();
    await place(page, scroller, row, header);
    await bar.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(page.getByRole("status", { name: "Replies" })).toHaveText(
      String(index + 1),
    );
    // The unmarked page's wheel path works independently of a header boundary.
    await hoverMessage(row);
    await bar.getByRole("button", { name: "More message actions" }).hover();
    const before = await scroller.evaluate((node) => node.scrollTop);
    await wheel(page, 10, scroller);
    expect(await scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(
      before,
    );
  }
  expect(errors.unexplained()).toEqual([]);
});
