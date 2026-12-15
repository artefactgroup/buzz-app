import { test, expect } from "./playwright-test.mjs";
import { createServer } from "./vite-server.mjs";
import { clickRow, hoverRow, virtuaIdle, wheel } from "./timeline.mjs";

test.use({ video: "on" });

async function hoverNeighborToolbar(page, history) {
  const neighbor = history.locator(`[data-message-id="${"4".repeat(64)}"]`);
  await hoverRow(
    page,
    neighbor.locator("[data-message-action-anchor]"),
    history,
  );
  const toolbar = neighbor.getByRole("group", {
    name: "Message actions",
    includeHidden: true,
  });
  await expect
    .poll(() => toolbar.evaluate((bar) => bar.matches(":popover-open")))
    .toBe(true);
  // Every control retains its own hit surface beside the seam mark.
  for (const button of await toolbar.getByRole("button").all()) {
    await hoverRow(page, button, history);
    if (!(await button.isDisabled())) await button.click({ trial: true });
  }
  await toolbar.getByRole("button", { name: "More message actions" }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await hoverRow(
    page,
    neighbor.locator("[data-message-action-anchor]"),
    history,
  );
  // Enter the mark directly while the neighboring toolbar is open.
  // The preview and subsequent click must still reach the mark.
}

for (const density of ["default", "compact"]) {
  test(`gutter marks preview, expand and reveal title messages in ${density} density`, async ({
    browserName,
    page,
  }, testInfo) => {
    const server = await createServer({
      configFile: false,
      envFile: false,
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, strictPort: false },
    });
    await server.listen();
    try {
      if (density === "compact") await page.clock.install();
      await page.setViewportSize({ width: 860, height: 700 });
      await page.goto(
        `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/activity-groups.html?thread-title&gutter`,
      );
      await page
        .getByRole("button", {
          name: density === "compact" ? "Compact" : "Bubbles",
          exact: true,
        })
        .click();
      const history = page.getByRole("region", {
        name: "Channel message history",
      });
      await expect(
        history.getByRole("button", { name: /^Thread by/ }),
      ).toHaveCount(3);
      await page.screenshot({
        path: testInfo.outputPath(`gutter-${density}-before.png`),
      });
      await page.getByRole("button", { name: "Channel actions" }).click();
      await expect(
        page.getByRole("menuitemradio", { name: "Compact rows" }),
      ).toHaveAttribute("aria-checked", "true");
      await page.getByRole("menuitemradio", { name: "Gutter marks" }).click();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      const marks = history.locator("[data-gutter-side]");
      await expect(marks).toHaveCount(density === "compact" ? 1 : 2);
      await expect(
        history.getByRole("button", { name: /^Thread by/ }),
      ).toHaveCount(0);
      for (const width of [860, 420]) {
        await page.mouse.move(0, 0);
        await page.setViewportSize({ width, height: 700 });
        await virtuaIdle(page, history);
        await page.screenshot({
          path: testInfo.outputPath(`gutter-${density}-${width}-closed.png`),
        });
        const mark = marks.first();
        if (width === 420) await hoverNeighborToolbar(page, history);
        await hoverRow(page, mark, history);
        const previewRows = page.getByRole("button", { name: /^Open thread:/ });
        const previewRow =
          density === "compact"
            ? page.getByRole("button", {
                name: /^Open thread: Second thread title by /,
              })
            : previewRows.first();
        await expect(previewRow).toBeVisible();
        await expect(previewRows).toHaveCount(density === "compact" ? 3 : 1);
        // Crossing from the mark into the card must keep the row actionable.
        await previewRow.hover();
        await page.screenshot({
          path: testInfo.outputPath(`gutter-${density}-${width}-preview.png`),
        });
        if (width === 860) {
          await previewRow.click();
          await expect(mark).toBeFocused();
          await expect(page.locator("output")).toHaveText(
            `Opened thread ${density === "compact" ? "2".repeat(64) : "activity-3"}`,
          );
          await page.mouse.move(0, 0);
          // The fixture's output moves history. Finish that reflow before
          // starting a fresh hover rest on the mark at its new position.
          await virtuaIdle(page, history);
          await hoverRow(page, mark, history);
          await expect(previewRow).toBeVisible();
        }
        await page.keyboard.press("Escape");
        await expect(previewRows).toHaveCount(0);
        await mark.click();
        await expect(previewRows).toHaveCount(0);
        await expect(
          history.getByRole("button", { name: /^Thread by/ }),
        ).toHaveCount(3);
        await expect(mark).toHaveAttribute("aria-expanded", "true");
        const tray = history.getByRole("region", { name: "3 updates" });
        await expect(tray).toBeVisible();
        await page.screenshot({
          path: testInfo.outputPath(`gutter-${density}-${width}-tray.png`),
        });
        if (width === 860) {
          const titleRow = history.getByRole("button", {
            name: /^Thread by .*: Second thread title/,
          });
          await hoverRow(page, titleRow, history);
          await titleRow
            .locator("xpath=..")
            .getByRole("button", { name: "More message actions" })
            .click();
          await expect(page.getByRole("menu")).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(page.getByRole("menu")).toHaveCount(0);
          await expect(tray).toBeVisible();
        }
        await mark.click();
        await expect(
          history.getByRole("button", { name: /^Thread by/ }),
        ).toHaveCount(0);
        await expect(mark).toHaveAttribute("aria-expanded", "false");
        await expect(mark).toBeFocused();
        await expect(mark).toBeInViewport({ ratio: 1 });
        // Let the hover rest expire with the pointer still on the mark.
        if (density === "compact") await page.clock.runFor(300);
        await expect(
          page.getByRole("button", { name: /^Open thread/ }),
        ).toHaveCount(0);
        await page.screenshot({
          path: testInfo.outputPath(`gutter-${density}-${width}.png`),
        });
        if (density === "compact" && width === 420) {
          await page.mouse.move(0, 0);
          await hoverRow(page, mark, history);
          await expect(previewRows).toHaveCount(3);
          await mark.click();
          // Leave the cursor over the mark while closing the tray by keyboard.
          await mark.press("Escape");
          await expect(mark).toHaveAttribute("aria-expanded", "false");
          await page.clock.runFor(300);
          await expect(previewRows).toHaveCount(0);
        }
      }
      if (density === "default") {
        await marks.first().click({ modifiers: ["Meta"] });
        await expect(page.getByText("Opened thread activity-3")).toBeVisible();
      }
      await page.getByRole("button", { name: "Surround with history" }).click();
      await history.evaluate((element) => {
        element.scrollTop = 0;
      });
      await expect(marks).toHaveCount(0);
      await page.getByRole("button", { name: "Visit first update" }).click();
      const second = history.getByRole("button", {
        name: /^Thread by .*: Second thread title/,
      });
      await expect(second).toBeVisible();
      // Close after the jump has settled too: a retained jump can otherwise
      // mask a seam shift by scrolling when the tray shrinks.
      await virtuaIdle(page, history);
      await second.press("Escape");
      await expect(second).toHaveCount(0);
      await virtuaIdle(page, history);
      await expect(marks.first()).toBeFocused();
      await expect(marks.first()).toBeInViewport({ ratio: 1 });
      await expect(
        page.getByRole("button", { name: /^Open thread/ }),
      ).toHaveCount(0);
      await page.mouse.move(0, 0);
      await page.keyboard.press("Enter");
      const firstTitle = history.getByRole("button", {
        name: /^Thread by .*: Thread title fixture\./,
      });
      const tab =
        browserName === "webkit" && process.platform === "darwin"
          ? "Alt+Tab"
          : "Tab";
      if (density === "default") await page.keyboard.press(tab);
      await page.keyboard.press(tab);
      await expect(firstTitle).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(
        page.getByText(`Opened thread ${"1".repeat(64)}`),
      ).toBeVisible();
    } finally {
      await server.close();
    }
  });
}

test("a toolbar clears the nearest mark when a day divider splits title runs", async ({
  page,
}) => {
  const server = await createServer({
    configFile: false,
    envFile: false,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  try {
    await page.setViewportSize({ width: 420, height: 700 });
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/activity-groups.html?thread-title&gutter&split-days`,
    );
    await page.getByRole("button", { name: "Compact", exact: true }).click();
    await page.getByRole("button", { name: "Channel actions" }).click();
    await page.getByRole("menuitemradio", { name: "Gutter marks" }).click();
    await page.keyboard.press("Escape");
    const history = page.getByRole("region", {
      name: "Channel message history",
    });
    const marks = history.locator("[data-gutter-side]");
    await expect(marks).toHaveCount(2);
    await virtuaIdle(page, history);
    await hoverNeighborToolbar(page, history);
    await hoverRow(page, marks.last(), history);
    await expect(
      page.getByRole("button", { name: /^Open thread:/ }),
    ).toBeVisible();
    await marks.last().click();
    await expect(
      history.getByRole("button", { name: /^Thread by .*: Third title/ }),
    ).toBeVisible();
  } finally {
    await server.close();
  }
});

for (const density of ["default", "compact"]) {
  for (const [divider, label] of [
    ["day", "a day divider"],
    ["unread", "the New messages divider"],
  ]) {
    test(`an upper gutter mark above ${label} responds across its center and badge in ${density} density`, async ({
      page,
    }, testInfo) => {
      const server = await createServer({
        configFile: false,
        envFile: false,
        logLevel: "error",
        server: { host: "127.0.0.1", port: 0, strictPort: false },
      });
      await server.listen();
      try {
        await page.setViewportSize({ width: 860, height: 700 });
        await page.goto(
          `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/activity-groups.html?thread-title&gutter&divider-marks=${divider}`,
        );
        await page
          .getByRole("button", {
            name: density === "compact" ? "Compact" : "Bubbles",
            exact: true,
          })
          .click();
        await page.getByRole("button", { name: "Channel actions" }).click();
        await page.getByRole("menuitemradio", { name: "Gutter marks" }).click();
        await page.keyboard.press("Escape");
        const history = page.getByRole("region", {
          name: "Channel message history",
        });
        const marks = history.locator("[data-gutter-side]");
        await expect(marks).toHaveCount(2);
        await virtuaIdle(page, history);

        const upper = marks.first();
        const lower = marks.last();
        const preview = page.getByRole("button", {
          name: /^Open thread: Upper left-side title above divider/,
        });
        const upperRow = history.getByRole("button", {
          name: /^Thread by .*: Upper left-side title above divider/,
        });
        const lowerRow = history.getByRole("button", {
          name: /^Thread by .*: Lower left-side title below divider/,
        });

        const markBox = await upper.boundingBox();
        const badgeBox = await upper.locator("svg").boundingBox();
        expect(markBox).not.toBeNull();
        expect(badgeBox).not.toBeNull();

        const targets = [
          {
            name: "center",
            x: markBox.x + markBox.width / 2,
            y: markBox.y + markBox.height / 2,
          },
          {
            name: "badge",
            x: badgeBox.x + badgeBox.width / 2,
            y: badgeBox.y + badgeBox.height / 2,
          },
        ];

        for (const target of targets) {
          await page.mouse.move(0, 0);
          await expect(preview).toHaveCount(0);
          await page.mouse.move(target.x, target.y);
          await expect(preview).toBeVisible();
          if (target.name === "badge") {
            await page.screenshot({
              path: testInfo.outputPath(
                `divider-${divider}-${density}-badge-hover.png`,
              ),
            });
          }
          await page.mouse.click(target.x, target.y);
          await expect(upper).toHaveAttribute("aria-expanded", "true");
          await expect(upperRow).toBeVisible();
          await page.mouse.click(target.x, target.y);
          await expect(upper).toHaveAttribute("aria-expanded", "false");
          await expect(upperRow).toHaveCount(0);
        }

        // Expanding the divider-led lower mark must not cover the upper mark.
        await lower.click();
        await expect(lowerRow).toBeVisible();
        await virtuaIdle(page, history);
        const badgeAfterLowerExpand = await upper.locator("svg").boundingBox();
        expect(badgeAfterLowerExpand).not.toBeNull();
        await page.mouse.click(
          badgeAfterLowerExpand.x + badgeAfterLowerExpand.width / 2,
          badgeAfterLowerExpand.y + badgeAfterLowerExpand.height / 2,
        );
        await expect(upper).toHaveAttribute("aria-expanded", "true");
        await expect(upperRow).toBeVisible();

        // Adjacent reply summary above the upper mark remains clickable.
        await history
          .getByRole("button", { name: /^View thread: 42 replies/ })
          .click();
        await expect(page.locator("output")).toHaveText(
          `Opened thread ${"5".repeat(64)}`,
        );
      } finally {
        await server.close();
      }
    });
  }
}

test("a single mark whose plugin mark has a destination expands on click and Enter", async ({
  page,
}) => {
  const server = await createServer({
    configFile: false,
    envFile: false,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  try {
    await page.setViewportSize({ width: 860, height: 700 });
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/activity-groups.html?thread-title&gutter&review-mark`,
    );
    await page.getByRole("button", { name: "Bubbles", exact: true }).click();
    await page.getByRole("button", { name: "Channel actions" }).click();
    await page.getByRole("menuitemradio", { name: "Gutter marks" }).click();
    await page.keyboard.press("Escape");
    const history = page.getByRole("region", {
      name: "Channel message history",
    });
    const mark = history.getByRole("button", { name: /Review: Third title$/ });
    // The title line is named for its mark's kind.
    const titleRow = history.getByRole("button", {
      name: /^Review by .*: Third title/,
    });
    await virtuaIdle(page, history);
    await expect(mark).toHaveAttribute("aria-expanded", "false");
    await mark.click();
    await expect(mark).toHaveAttribute("aria-expanded", "true");
    await expect(titleRow).toBeVisible();
    await mark.click();
    await expect(mark).toHaveAttribute("aria-expanded", "false");
    await mark.press("Enter");
    await expect(mark).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator("output")).toHaveCount(0);
    // A hover row still opens the destination.
    await mark.press("Escape");
    await expect(mark).toHaveAttribute("aria-expanded", "false");
    await page.mouse.move(0, 0);
    await hoverRow(page, mark, history);
    await page
      .getByRole("button", { name: /^Review: Third title by / })
      .click();
    await expect(page.locator("output")).toHaveText(/^Opened thread review /);
  } finally {
    await server.close();
  }
});

test("closing the tray with Escape leaves incoming messages free to follow the bottom", async ({
  page,
}) => {
  const server = await createServer({
    configFile: false,
    envFile: false,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  try {
    await page.setViewportSize({ width: 420, height: 700 });
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/activity-groups.html?thread-title&gutter&tail-history`,
    );
    await page.getByRole("button", { name: "Compact", exact: true }).click();
    await page.getByRole("button", { name: "Channel actions" }).click();
    await page.getByRole("menuitemradio", { name: "Gutter marks" }).click();
    await page.keyboard.press("Escape");
    const history = page.getByRole("region", {
      name: "Channel message history",
    });
    const mark = history.locator("[data-gutter-side]");
    await clickRow(page, mark, history);
    await history
      .getByRole("button", { name: /^Thread by .*: Second thread title/ })
      .press("Escape");
    await virtuaIdle(page, history);
    await expect(mark).toBeFocused();
    await expect(mark).toBeInViewport({ ratio: 1 });
    // Deliver fixture data without reader input: a real click would end even
    // a stale handoff and hide a later render taking the viewport back.
    await page
      .getByRole("button", { name: "Receive messages" })
      .evaluate((button) => button.click());
    await virtuaIdle(page, history);
    await expect(
      history.getByText("Incoming message 79", { exact: true }),
    ).toBeInViewport();
    await expect(mark).not.toBeInViewport();
  } finally {
    await server.close();
  }
});

// The line splits the titles in two runs: one ends at it, one starts below.
// The relayed line's pill sits right below a run, under a thread summary.
const neighbors = [
  {
    name: "the New messages line",
    query: "new-messages=activity-3",
    obstacle: "[data-new-messages-boundary]",
    marks: 2,
  },
  {
    name: "a relayed line below",
    query: "relayed-neighbor",
    obstacle: `[data-message-id="${"4".repeat(64)}"]`,
    marks: 1,
  },
];
for (const density of ["default", "compact"]) {
  for (const { name, query, obstacle, marks } of neighbors) {
    test(`gutter marks stay clear of ${name} in ${density} density`, async ({
      page,
    }) => {
      const server = await createServer({
        configFile: false,
        envFile: false,
        logLevel: "error",
        server: { host: "127.0.0.1", port: 0, strictPort: false },
      });
      await server.listen();
      try {
        await page.setViewportSize({ width: 860, height: 700 });
        await page.goto(
          `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/activity-groups.html?thread-title&gutter&${query}`,
        );
        await page
          .getByRole("button", {
            name: density === "compact" ? "Compact" : "Bubbles",
            exact: true,
          })
          .click();
        await page.getByRole("button", { name: "Channel actions" }).click();
        await page.getByRole("menuitemradio", { name: "Gutter marks" }).click();
        await page.keyboard.press("Escape");
        const history = page.getByRole("region", {
          name: "Channel message history",
        });
        await expect(history.locator(obstacle)).toBeVisible();
        await expect(history.locator("[data-gutter-side]")).toHaveCount(marks);
        for (const width of [860, 420]) {
          await page.setViewportSize({ width, height: 700 });
          await virtuaIdle(page, history);
          // A mark's box includes the count chip and badge past its pill.
          await expect
            .poll(() =>
              history.evaluate((element, selector) => {
                const content = element
                  .querySelector(selector)
                  .getBoundingClientRect();
                return [
                  ...element.querySelectorAll("[data-gutter-side]"),
                ].filter((mark) => {
                  const boxes = [mark, ...mark.querySelectorAll("*")].map(
                    (part) => part.getBoundingClientRect(),
                  );
                  return (
                    Math.min(...boxes.map((box) => box.top)) < content.bottom &&
                    Math.max(...boxes.map((box) => box.bottom)) > content.top
                  );
                }).length;
              }, obstacle),
            )
            .toBe(0);
        }
      } finally {
        await server.close();
      }
    });
  }
}

for (const density of ["default", "compact"]) {
  test(`a tray opened at the end of the chat stays in view only when the reader followed the end, in ${density} density`, async ({
    page,
  }) => {
    const server = await createServer({
      configFile: false,
      envFile: false,
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, strictPort: false },
    });
    await server.listen();
    try {
      await page.setViewportSize({ width: 860, height: 700 });
      await page.goto(
        `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/activity-groups.html?thread-title&gutter&end-mark`,
      );
      await page
        .getByRole("button", {
          name: density === "compact" ? "Compact" : "Bubbles",
          exact: true,
        })
        .click();
      await page.getByRole("button", { name: "Channel actions" }).click();
      await page.getByRole("menuitemradio", { name: "Gutter marks" }).click();
      await page.keyboard.press("Escape");
      const history = page.getByRole("region", {
        name: "Channel message history",
      });
      const mark = history.locator("[data-gutter-side]").last();
      const tray = history.getByRole("region", { name: /updates?$/ });
      // Following the end: the tray opens fully in view, and closing it
      // leaves the reader at the end with the mark in view.
      await clickRow(page, mark, history);
      await expect(mark).toHaveAttribute("aria-expanded", "true");
      await virtuaIdle(page, history);
      await expect(tray).toBeInViewport({ ratio: 1 });
      await expect(
        history.getByRole("button", { name: /^Thread by .*: Third title/ }),
      ).toBeInViewport({ ratio: 1 });
      await mark.click();
      await expect(tray).toHaveCount(0);
      await virtuaIdle(page, history);
      await expect(mark).toBeInViewport({ ratio: 1 });
      // Scrolled up: opening the tray leaves the reading position alone.
      // The mark is then below the fold, so press it without scrolling.
      await page.mouse.move(400, 300);
      await wheel(page, -300, history);
      await virtuaIdle(page, history);
      await expect(mark).not.toBeInViewport();
      const top = () => history.evaluate((element) => element.scrollTop);
      const before = await top();
      await mark.evaluate((button) => button.click());
      await expect(tray).toHaveCount(1);
      await virtuaIdle(page, history);
      expect(await top()).toBe(before);
      await expect(tray).not.toBeInViewport();
    } finally {
      await server.close();
    }
  });
}

// Without a sheet, the tray overflows the view by less than the near-bottom
// reach. With a Show more sheet's extra room, the timeline's own placement
// lands in that room.
for (const { height, room, close } of [
  { height: 300, room: 0, close: false },
  { height: 300, room: 0, close: true },
  { height: 520, room: 200, close: false },
]) {
  test(`a tray taller than the view opens at the end of the chat with its marks in view, with ${room}px of sheet room${close ? ", until Escape closes it" : ""}`, async ({
    page,
  }) => {
    const server = await createServer({
      configFile: false,
      envFile: false,
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, strictPort: false },
    });
    await server.listen();
    try {
      await page.setViewportSize({ width: 860, height });
      await page.goto(
        `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/activity-groups.html?thread-title&gutter&end-mark`,
      );
      await page.getByRole("button", { name: "Bubbles", exact: true }).click();
      await page.getByRole("button", { name: "Channel actions" }).click();
      await page.getByRole("menuitemradio", { name: "Gutter marks" }).click();
      await page.keyboard.press("Escape");
      const history = page.getByRole("region", {
        name: "Channel message history",
      });
      const mark = history.locator("[data-gutter-side]").last();
      if (room) {
        // The room a Show more sheet adds below the history; a reader at the
        // physical end follows the latest messages above it.
        await virtuaIdle(page, history);
        await history.evaluate(
          (element, room) =>
            element.style.setProperty("--details-sheet-overlap", `${room}px`),
          room,
        );
        await page.mouse.move(400, 200);
        await wheel(page, 2000, history);
        await virtuaIdle(page, history);
      }
      await clickRow(page, mark, history);
      await expect(mark).toHaveAttribute("aria-expanded", "true");
      await virtuaIdle(page, history);
      await expect(mark).toBeInViewport({ ratio: 1 });
      await expect(
        history.getByRole("button", {
          name: /^Thread by .*: Thread title fixture/,
        }),
      ).toBeInViewport();
      const append = page.getByRole("button", { name: "Append update" });
      if (close) {
        // Closing it from the keyboard, back at the end, follows again.
        await mark.evaluate((element) =>
          element.focus({ preventScroll: true }),
        );
        await page.keyboard.press("Escape");
        await expect(mark).toHaveAttribute("aria-expanded", "false");
      } else {
        // A message arriving before any reader input leaves the start in view.
        await append.evaluate((button) => button.click());
        await virtuaIdle(page, history);
        await expect(mark).toBeInViewport({ ratio: 1 });
        // Scrolling down to the end follows the latest message again.
        await page.mouse.move(400, 200);
        await wheel(page, 2000, history);
      }
      await virtuaIdle(page, history);
      await append.evaluate((button) => button.click());
      await virtuaIdle(page, history);
      await expect
        .poll(() =>
          history.evaluate(
            (element) =>
              element.scrollHeight - element.clientHeight - element.scrollTop,
          ),
        )
        .toBeLessThanOrEqual(1);
    } finally {
      await server.close();
    }
  });
}
