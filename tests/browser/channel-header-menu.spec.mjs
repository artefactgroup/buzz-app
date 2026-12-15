import { openCanvasSource } from "./canvas-controls.mjs";
import { checkDurationConsumer } from "./duration-layout.mjs";
import { test, expect } from "./fixture.mjs";
import { openPage } from "./navigation.mjs";
import { openChannelDetails } from "./channel-details.mjs";

const channelId = "11111111-1111-4111-8111-111111111111";
const channelName = "channel-management-and-collaboration-with-a-long-name";

test.use({
  productionBroker: true,
  developmentReact: true,
  channelLifecycle: true,
  channelNames: { [channelId]: channelName },
  historyCounts: { alpha: 2, beta: 1 },
});

// The production header, portal, management pane and persistent sidebar dialog
// share real browser focus/geometry. Permission permutations stay in Vitest.
test("header actions use the full-size menu and retain pane/dialog focus owners", async ({
  page,
  app,
  browserName,
  context,
}, testInfo) => {
  await page.addInitScript(() =>
    localStorage.setItem("buzz-appearance.v1", "dark"),
  );
  await page.goto(app.origin);
  await openPage(page, "Messages");
  await page
    .locator('button[data-channel-id="11111111-1111-4111-8111-111111111111"]')
    .click();
  // The header identity fills the title slot: a long name truncates only when
  // the header runs out of room, not at the tab strip's 12rem cap.
  const heading = page.getByRole("button", {
    name: `Manage members of ${channelName}`,
    exact: true,
  });
  await expect(heading).toBeVisible();
  await expect
    .poll(
      () =>
        heading
          .getByText(channelName, { exact: true })
          .evaluate((label) => label.scrollWidth <= label.clientWidth),
      "the header title shows the whole channel name",
    )
    .toBe(true);
  const trigger = page.getByRole("button", {
    name: "Channel actions",
    exact: true,
  });
  const menu = page.getByRole("menu", { name: "Channel actions", exact: true });
  const settings = page.getByRole("complementary", {
    name: "Channel settings",
    exact: true,
  });
  await trigger.focus();
  await trigger.press("ArrowDown");
  await expect(menu.getByRole("menuitem").first()).toHaveText(
    "View channel details",
  );
  await expect(
    menu.getByRole("menuitem", { name: "View channel details", exact: true }),
  ).toBeFocused();
  await expect(
    menu.getByRole("menuitem", { name: "Delete channel", exact: true }),
  ).toBeVisible();
  await expect(
    menu.getByRole("menuitem", { name: "Leave channel", exact: true }),
  ).toHaveCount(0);
  await expect(
    menu.getByRole("menuitem", { name: /Edit details|Review pending changes/ }),
  ).toHaveCount(0);
  expect(app.report.lifecyclePublications ?? []).toHaveLength(0);
  await menu.screenshot({
    path: testInfo.outputPath("channel-header-menu.png"),
  });
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(menu).toBeVisible();
  // Click the real outside-dismiss layer, not a covered underlying control.
  await page.mouse.click(4, 4);
  await expect(menu).toHaveCount(0);
  await trigger.click();
  for (const label of [
    "View channel details",
    "View canvas",

    "Archive channel",
    "Delete channel",
  ]) {
    const item = menu.getByRole("menuitem", { name: label, exact: true });
    await expect(item).toBeEnabled();
    const box = await item.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, {
      steps: 5,
    });
    if (browserName === "webkit") {
      // Playwright WebKit reports zero movementX/Y even when client coordinates
      // change. Base UI intentionally ignores those events (stationary scrolling).
      // Supply the missing delta to exercise the real handler, not a CSS/focus shim.
      await item.dispatchEvent("mousemove", { movementX: 1, movementY: 1 });
    }
    await expect(item).toHaveAttribute("data-highlighted", "");
    await expect(menu.locator("[data-highlighted]")).toHaveCount(1);
  }
  await page.keyboard.press("Escape");
  await openChannelDetails(page);
  await expect(settings).toBeVisible();
  await expect(
    settings.getByRole("button", { name: "Canvas", exact: true }),
  ).toHaveCount(0);
  await openChannelDetails(page);
  await expect(settings).toBeVisible();
  await expect(
    page
      .locator("[data-panel-workspace]")
      .getByRole("tab", { name: "Channel settings", exact: true }),
  ).toBeFocused();
  await expect(settings.getByText("Channel type", { exact: true })).toHaveCount(
    0,
  );
  await expect(
    settings.getByRole("button", { name: "Edit details", exact: true }),
  ).toHaveCount(0);
  const descriptionEdit = settings.getByRole("button", {
    name: "Edit description",
    exact: true,
  });
  await descriptionEdit.click();
  const descriptionDialog = page.getByRole("dialog", {
    name: "Edit channel details",
    exact: true,
  });
  await expect(descriptionDialog).toBeVisible();
  await expect(
    descriptionDialog.getByRole("textbox", {
      name: "Description",
      exact: true,
    }),
  ).toBeFocused();
  await descriptionDialog
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await expect(descriptionDialog).toHaveCount(0);
  await expect(descriptionEdit).toBeFocused();
  await expect(settings).toBeVisible();

  for (const label of ["View members", "Edit duration"]) {
    const action = settings.getByRole("button", { name: label, exact: true });
    await action.scrollIntoViewIfNeeded();
    await expect(action.getByText("Edit", { exact: true })).toHaveCount(0);
    await page.keyboard.press("Tab");
    await action.focus();
    await expect(action).toBeFocused();
    await action.click();
    const dialog = page.getByRole("dialog", {
      name:
        label === "View members" ? "Manage members" : "Edit channel details",
      exact: true,
    });
    await expect(dialog).toBeVisible();
    await expect(
      label === "View members"
        ? dialog.getByRole("searchbox")
        : dialog.getByRole("radio", { name: "Ongoing", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(action).toBeFocused();
    await expect(settings).toBeVisible();
  }
  const title = settings.getByRole("button", {
    name: "Edit channel name",
    exact: true,
  });
  await title.focus();
  await title.press("Enter");
  const nameEditor = page.getByRole("dialog", {
    name: "Edit channel details",
    exact: true,
  });
  await expect(
    nameEditor.getByRole("textbox", { name: "Name", exact: true }),
  ).toBeFocused();
  await nameEditor
    .getByRole("radio", { name: "Temporary", exact: true })
    .click();
  await checkDurationConsumer(page, nameEditor, "edit-duration", testInfo, {
    nextControl: nameEditor.getByRole("button", {
      name: "Cancel",
      exact: true,
    }),
  });
  await nameEditor.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(title).toBeFocused();
  if (browserName === "chromium") {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  }
  const copy = settings.getByRole("button", {
    name: "Copy channel id",
    exact: true,
  });
  const copyStatus = settings.getByRole("status");
  await copy.scrollIntoViewIfNeeded();
  await expect(copyStatus).toHaveCount(1);
  await expect(copyStatus).toHaveText("");
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await copy.click();
  await expect(copyStatus).toHaveText("Copied");
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  if (browserName === "chromium") {
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      channelId,
    );
  }
  await expect(copy).toBeFocused();
  await settings.screenshot({
    path: testInfo.outputPath("channel-details-actions.png"),
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(title).toBeVisible();
  await settings.screenshot({
    path: testInfo.outputPath("channel-details-title-narrow.png"),
  });
  await page.setViewportSize({ width: 320, height: 844 });
  await page.evaluate(() => {
    const clipboard = navigator.clipboard;
    globalThis.__savedClipboardWrite = clipboard?.writeText?.bind(clipboard);
    if (clipboard) {
      Object.defineProperty(clipboard, "writeText", {
        configurable: true,
        value: () =>
          Promise.reject(new DOMException("denied", "NotAllowedError")),
      });
    } else {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: () =>
            Promise.reject(new DOMException("denied", "NotAllowedError")),
        },
      });
    }
  });
  try {
    await copy.scrollIntoViewIfNeeded();
    await copy.click();
    await expect(settings.getByRole("alert")).toContainText(
      "Couldn’t copy channel ID.",
    );
    const fallback = settings.locator("code", { hasText: channelId });
    await fallback.scrollIntoViewIfNeeded();
    await expect(fallback).toBeVisible();
    await expect(fallback).toHaveText(channelId);
    const fallbackMetrics = await fallback.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      const selected = selection?.toString() ?? "";
      selection?.removeAllRanges();
      return {
        insideButton: !!element.closest("button"),
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        selected,
      };
    });
    expect(fallbackMetrics.insideButton).toBe(false);
    expect(fallbackMetrics.scrollWidth).toBeLessThanOrEqual(
      fallbackMetrics.clientWidth,
    );
    expect(fallbackMetrics.selected).toBe(channelId);
    await settings.screenshot({
      path: testInfo.outputPath("channel-details-copy-fallback-narrow.png"),
    });
  } finally {
    await page.evaluate(() => {
      if (navigator.clipboard && globalThis.__savedClipboardWrite) {
        Object.defineProperty(navigator.clipboard, "writeText", {
          configurable: true,
          value: globalThis.__savedClipboardWrite,
        });
      }
      delete globalThis.__savedClipboardWrite;
    });
  }
  await copy.click();
  await expect(copyStatus).toHaveText("Copied");
  await expect(settings.getByRole("alert")).toHaveCount(0);
  await expect(settings.locator("code", { hasText: channelId })).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 950 });
  await page
    .getByRole("button", { name: "Close Channel settings tab", exact: true })
    .click();
  await expect(trigger).toBeFocused();
  // The split moves the trigger until the closing dock leaves; a mouseup
  // outside the moved trigger cancels the menu it opened on mousedown.
  await expect(
    page.locator("[data-channel-workspace] > [data-panel-dock]:not([hidden])"),
  ).toHaveCount(0);
  await trigger.click();
  await menu
    .getByRole("menuitem", { name: "View canvas", exact: true })
    .click();
  const canvas = page.getByRole("region", {
    name: "Channel Canvas",
    exact: true,
  });
  await expect(canvas).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Close Canvas tab", exact: true }),
  ).toBeEnabled();
  await expect(
    canvas.getByRole("article", { name: "Saved Canvas" }),
  ).toBeVisible();
  await openCanvasSource(canvas);
  await expect(
    canvas.getByRole("textbox", { name: "Canvas Markdown", exact: true }),
  ).toBeEnabled();
  await expect(menu).toHaveCount(0);
  await page
    .getByRole("button", { name: "Close Canvas tab", exact: true })
    .click();
  await expect(canvas).toHaveCount(0);
  await expect(trigger).toBeFocused();
  // The split moves the trigger until the closing dock leaves; a mouseup
  // outside the moved trigger cancels the menu it opened on mousedown.
  await expect(
    page.locator("[data-channel-workspace] > [data-panel-dock]:not([hidden])"),
  ).toHaveCount(0);
  for (const label of ["Archive channel", "Delete channel"]) {
    await trigger.click();
    await menu.getByRole("menuitem", { name: label, exact: true }).click();
    const dialog = page.getByRole("dialog", {
      name:
        label === "Delete channel"
          ? `Delete ${channelName}?`
          : `${label}: ${channelName}`,
      exact: true,
    });
    await expect(dialog).toBeVisible();
    await expect(menu).toHaveCount(0);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(trigger).toBeFocused();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await trigger.click();
  await expect(
    menu.getByRole("menuitem", { name: "Delete channel", exact: true }),
  ).toBeVisible();
  await expect(menu).toBeInViewport({ ratio: 1 });
  await menu.screenshot({
    path: testInfo.outputPath("channel-header-menu-narrow.png"),
  });
  await page.keyboard.press("Escape");
  expect(app.report.lifecyclePublications ?? []).toHaveLength(0);
  expect(app.report.unexpected).toEqual([]);
});

// Browser seam: sidebar-owned actions render under the header portal, move rows
// without stealing header focus, and hand modal/session focus to the existing owners.
test.describe("sidebar actions in the header", () => {
  test.use({ channelLifecycle: false, savedSidebar: true, readState: true });
  test("shares move, mute and read actions without transferring focus to the sidebar", async ({
    page,
    app,
  }) => {
    await page.goto(app.origin);
    await openPage(page, "Messages");
    await page.locator('button[data-channel-id="beta"]').click();
    const trigger = page.getByRole("button", {
      name: "Channel actions",
      exact: true,
    });
    const menu = page.getByRole("menu", {
      name: "Channel actions",
      exact: true,
    });
    const openMove = async () => {
      await trigger.click();
      const move = menu.getByRole("menuitem", {
        name: "Move to…",
        exact: true,
      });
      await move.focus();
      await page.keyboard.press("ArrowRight");
      return page.getByRole("menu", {
        name: "Move Beta to workspace",
        exact: true,
      });
    };
    let move = await openMove();
    await expect(
      move.getByRole("menuitemradio", { name: "Work", exact: true }),
    ).toBeChecked();
    await move
      .getByRole("menuitem", { name: "Create new…", exact: true })
      .click();
    const create = page.getByRole("dialog", {
      name: "Move to new workspace",
      exact: true,
    });
    await expect(create.getByRole("textbox", { name: "Name" })).toBeFocused();
    await expect(menu).toHaveCount(0);
    await create.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(trigger).toBeFocused();
    move = await openMove();
    const saved = page.waitForResponse("**/sidebar-star");
    await move
      .getByRole("menuitemradio", { name: "Favorites", exact: true })
      .click();
    await saved;
    await expect(menu).toHaveCount(0);
    await expect(
      page.locator(
        '[data-sidebar-section="starred"] button[data-channel-id="beta"]',
      ),
    ).toBeVisible();
    await expect(trigger).toBeFocused();
    await trigger.click();
    const muted = page.waitForResponse("**/sidebar-mute");
    await menu.getByRole("menuitem", { name: "Mute", exact: true }).click();
    await muted;
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(
      menu.getByRole("menuitem", { name: "Unmute", exact: true }),
    ).toBeVisible();
    await menu
      .getByRole("menuitem", { name: /^Mark as (read|unread)$/ })
      .click();
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(menu).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    expect(app.report.unexpected).toEqual([]);
  });
});

// Browser history changes the page while native/portaled dialogs make the
// background inert. DOM-only navigation cannot prove this app ownership seam.
test.describe("dialog origin retirement", () => {
  test.use({ savedSidebar: true });
  async function start(page, app) {
    await page.goto(app.origin);
    await openPage(page, "Messages");
    await page.getByRole("button", { name: "Beta", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Manage members of Beta", exact: true }),
    ).toBeVisible();
    await page.locator(`button[data-channel-id="${channelId}"]`).click();
    await expect(
      page.getByRole("button", {
        name: `Manage members of ${channelName}`,
        exact: true,
      }),
    ).toBeVisible();
  }
  async function back(page) {
    await page.goBack();
    // Sidebar-origin dialogs keep the workspace inert on Back; inspect its retained identity.
    await expect(
      page
        .getByRole("article", {
          name: "Conversation",
          exact: true,
          includeHidden: true,
        })
        .getByRole("button", {
          name: "Manage members of Beta",
          exact: true,
          includeHidden: true,
        }),
    ).toBeVisible();
  }
  test("Canvas stays with its channel until closed", async ({ page, app }) => {
    await start(page, app);
    await page
      .getByRole("button", { name: "Channel actions", exact: true })
      .click();
    await page
      .getByRole("menuitem", { name: "View canvas", exact: true })
      .click();
    const canvas = page.getByRole("region", {
      name: "Channel Canvas",
      exact: true,
    });
    const editor = canvas.getByRole("textbox", {
      name: "Canvas Markdown",
      exact: true,
    });
    const view = canvas.getByRole("article", { name: "Saved Canvas" });

    await expect(view).toBeVisible();
    await openCanvasSource(canvas);
    await expect(editor).toBeEnabled();
    await editor.fill("Draft belongs to the original channel");
    const canvasReads = () =>
      app.report.queries.filter(({ filter }) => filter.kinds?.includes(40100));
    const before = canvasReads();
    expect(before.length).toBeGreaterThan(0);
    await back(page);
    await expect(canvas).toHaveCount(0);
    // The next channel's header may look up whether its Canvas shortcut exists.
    // Closing the editor itself must not issue any additional Canvas reads.
    expect(
      canvasReads()
        .slice(before.length)
        .filter(
          ({ filter }) => filter.limit !== 1 || filter["#h"]?.[0] !== "beta",
        ),
    ).toEqual([]);
    await page.goForward();
    await expect(
      page.getByRole("button", {
        name: `Manage members of ${channelName}`,
        exact: true,
      }),
    ).toBeVisible();
    // Returning shows the open Canvas; Edit still holds the channel's draft.
    await expect(canvas).toBeVisible();
    await openCanvasSource(canvas);
    await expect(editor).toHaveValue("Draft belongs to the original channel");
    // Choosing channels from the sidebar keeps the tab the same way.
    await page.locator('button[data-channel-id="beta"]').click();
    await expect(
      page.getByRole("button", { name: "Manage members of Beta", exact: true }),
    ).toBeVisible();
    await expect(canvas).toHaveCount(0);
    await page.locator(`button[data-channel-id="${channelId}"]`).click();
    await expect(canvas).toBeVisible();
    await openCanvasSource(canvas);
    await expect(editor).toHaveValue("Draft belongs to the original channel");
    await page
      .getByRole("button", { name: "Close Canvas tab", exact: true })
      .click();
    await expect(canvas).toHaveCount(0);
    // Close is the end: returning to the channel does not reopen it.
    await page.locator('button[data-channel-id="beta"]').click();
    await expect(
      page.getByRole("button", { name: "Manage members of Beta", exact: true }),
    ).toBeVisible();
    await page.locator(`button[data-channel-id="${channelId}"]`).click();
    await expect(
      page.getByRole("button", {
        name: `Manage members of ${channelName}`,
        exact: true,
      }),
    ).toBeVisible();
    await expect(canvas).toHaveCount(0);
    expect(app.report.lifecyclePublications ?? []).toHaveLength(0);
  });
  for (const entrance of ["header", "sidebar"]) {
    for (const action of ["create", "delete"]) {
      test(`${entrance} ${action} keeps only sidebar-origin dialogs on browser Back`, async ({
        page,
        app,
      }) => {
        await start(page, app);
        if (entrance === "header")
          await page
            .getByRole("button", { name: "Channel actions", exact: true })
            .click();
        else
          await page
            .locator(`button[data-channel-id="${channelId}"]`)
            .click({ button: "right" });
        if (action === "create") {
          await page
            .getByRole("menuitem", { name: "Move to…", exact: true })
            .focus();
          await page.keyboard.press("ArrowRight");
          await page
            .getByRole("menuitem", { name: "Create new…", exact: true })
            .click();
        } else
          await page
            .getByRole("menuitem", { name: "Delete channel", exact: true })
            .click();
        const dialog = page.getByRole("dialog", {
          name: action === "create" ? "Move to new workspace" : /^Delete .+\?$/,
        });
        await expect(dialog).toBeVisible();
        await back(page);
        if (entrance === "header") {
          await expect(dialog).toHaveCount(0);
          await page.goForward();
          await expect(
            page.getByRole("button", {
              name: `Manage members of ${channelName}`,
              exact: true,
            }),
          ).toBeVisible();
          await expect(dialog).toHaveCount(0);
        } else {
          await expect(dialog).toBeVisible();
          await dialog
            .getByRole("button", { name: "Cancel", exact: true })
            .click();
        }
        expect(app.report.lifecyclePublications ?? []).toHaveLength(0);
        expect(app.report.unexpected).toEqual([]);
      });
    }
  }
});
