import { pluginAction } from "./plugin-settings.mjs";
import {
  closeSettings,
  openPage,
  openSettings,
  selectSettingsSection,
  settlePanelMotion,
} from "./navigation.mjs";
import { test, expect } from "./fixture.mjs";
import { end, settle } from "./timeline.mjs";

test.use({ historyCounts: { alpha: 1, beta: 0 } });
test.beforeEach(async ({ page }) => {
  await page.route(
    /https:\/\/api\.github\.com\/repos\/.*\/(?:comments|reviews)\?/,
    (route) => route.fulfill({ json: [] }),
  );
});
const github = "https://github.com/block/buzz/pull/1";
const ordinary = "https://example.test/external-link";
const unsupported = "https://github.com/block/buzz/tree/main/docs";
// Presentation plugins may shorten a raw URL label; the destination remains the contract.
const link = (page, url) =>
  page.locator(`[data-channel-timeline] a[href=${JSON.stringify(url)}]`);

async function openMessages(page) {
  await openPage(page, "Messages");
  await page
    .getByRole("textbox", { name: "Message #Alpha", exact: true })
    .waitFor();
  await settle(page);
}

async function popup(page, anchor) {
  const opened = page.waitForEvent("popup");
  await anchor.click();
  const external = await opened;
  await external.waitForLoadState();
  expect(await external.evaluate(() => window.opener === null)).toBe(true);
  const url = external.url();
  await external.close();
  return url;
}

async function pasteDraft(input, text) {
  await input.focus();
  await input.evaluate((element, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData,
      }),
    );
  }, text);
}

// Runs the built app and real plugin lifecycle. This verifies normal web fallback
// and plugin precedence; native registration/permissions have a separate guard.
test("unhandled links open externally and disabling GitHub restores the fallback", async ({
  page,
  context,
  app,
}) => {
  for (const url of [github, ordinary, unsupported])
    await context.route(url, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>External destination</title>",
      }),
    );
  await page.route("https://api.github.com/repos/block/buzz/pulls/1", (route) =>
    route.fulfill({ json: { title: "A useful change", state: "open" } }),
  );
  await page.goto(app.origin);
  await openMessages(page);
  app.append("primary", "alpha", `${github} ${ordinary} ${unsupported}`);
  await expect(link(page, github)).toBeAttached();
  await end(page);
  await link(page, github).click();
  const panel = page.getByRole("complementary", {
    name: "GitHub",
    exact: true,
  });
  await expect(
    panel.getByRole("heading", { name: "A useful change #1" }),
  ).toBeVisible();
  expect(context.pages()).toHaveLength(1);
  expect(
    await popup(page, panel.getByRole("link", { name: "A useful change #1" })),
  ).toBe(github);
  expect(await popup(page, link(page, ordinary))).toBe(ordinary);
  expect(await popup(page, link(page, unsupported))).toBe(unsupported);
  await expect(panel).toBeVisible();

  await openSettings(page);
  await selectSettingsSection(page, "Manage plugins");
  await pluginAction(page, "GitHub").click();
  await closeSettings(page);
  await openMessages(page);
  await expect(panel).toHaveCount(0);
  expect(await popup(page, link(page, github))).toBe(github);
  await expect(
    page.getByRole("textbox", { name: "Message #Alpha", exact: true }),
  ).toBeVisible();

  await openSettings(page);
  await selectSettingsSection(page, "Manage plugins");
  await pluginAction(page, "GitHub").click();
  await closeSettings(page);
  await openMessages(page);
  await link(page, github).focus();
  await page.keyboard.press("Enter");
  await expect(
    panel.getByRole("heading", { name: "A useful change #1" }),
  ).toBeVisible();
  expect(context.pages()).toHaveLength(1);
});

// Real external-link fallback and responsive action geometry require a browser;
// API error-code and recovery matrices stay in the panel unit tests.
test("GitHub API errors offer prominent external opening before retry", async ({
  page,
  context,
  app,
}, testInfo) => {
  const target = github;
  const detailsUrl = "https://api.github.com/repos/block/buzz/pulls/1";
  // Permit only this injected response's engine console reports by exact URL:
  // once for the inline link's state, which then holds its public reads until
  // GitHub's reset, and once for the panel.
  app.report.githubFailures = [detailsUrl, detailsUrl];
  await context.route(github, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>External destination</title>",
    }),
  );
  let recover = false;
  await page.route(detailsUrl, (route) =>
    route.fulfill(
      recover
        ? { json: { title: "Recovered PR", state: "open" } }
        : { status: 403, json: { message: "API rate limit exceeded" } },
    ),
  );
  await page.goto(app.origin);
  await openMessages(page);
  const stateRead = page.waitForResponse(detailsUrl);
  app.append("primary", "alpha", target);
  await expect(link(page, target)).toBeAttached();
  // The inline link reads the state first; the panel's read is then the next.
  await stateRead;
  await end(page);
  await link(page, target).click();
  const panel = page.getByRole("complementary", {
    name: "GitHub",
    exact: true,
  });
  const alert = panel.getByRole("alert");
  await expect(alert).toContainText("public API limit");
  const external = alert.getByRole("link", {
    name: "Open on Github",
    exact: true,
  });
  const retry = alert.getByRole("button", { name: "Retry", exact: true });
  await expect(external).toHaveAttribute("data-variant", "prominent");
  await expect(retry).toHaveAttribute("data-variant", "subtle");
  await settlePanelMotion(page);
  const externalBox = await external.boundingBox();
  const retryBox = await retry.boundingBox();
  expect(externalBox).not.toBeNull();
  expect(retryBox).not.toBeNull();
  expect(externalBox.x + externalBox.width).toBeLessThan(retryBox.x);
  expect(externalBox.y).toBeCloseTo(retryBox.y, 0);
  for (const mode of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: mode });
    await expect(page.locator("html")).toHaveAttribute("data-color-mode", mode);
    await panel.screenshot({
      path: testInfo.outputPath(`github-error-${mode}.png`),
    });
  }
  expect(await popup(page, external)).toBe(target);
  await expect(alert).toBeVisible();
  await external.focus();
  await page.keyboard.press("Tab");
  await expect(retry).toBeFocused();

  // At 200% text the controls may wrap, but retain reading order and stay usable.
  await page.setViewportSize({ width: 700, height: 950 });
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--buzz-text-scale", "2");
  });
  await expect(external).toBeVisible();
  await expect(retry).toBeVisible();
  const alertBox = await alert.boundingBox();
  for (const action of [external, retry]) {
    const box = await action.boundingBox();
    expect(box).not.toBeNull();
    expect(box.x).toBeGreaterThanOrEqual(alertBox.x);
    expect(box.x + box.width).toBeLessThanOrEqual(alertBox.x + alertBox.width);
  }
  await panel.screenshot({
    path: testInfo.outputPath("github-error-narrow-200.png"),
  });
  recover = true;
  await retry.click();
  await expect(
    panel.getByRole("heading", { name: "Recovered PR #1" }),
  ).toBeVisible();
  await expect(alert).toHaveCount(0);
  await expect(
    panel.getByRole("link", { name: "Open on Github", exact: true }),
  ).toHaveCount(0);
});

// Browser-only: actual _blank handoff through the portaled menu, plugin precedence,
// keyboard focus return and rendered menu geometry; clipboard failure matrices stay in Vitest.
test("message link context menus open a pull request in the browser or GitHub pane", async ({
  page,
  context,
  app,
}, testInfo) => {
  const target = `${github}?view=all`;
  const comment = `${github}#issuecomment-42`;
  for (const destination of [github, ordinary]) {
    await context.route(`${destination}**`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>External destination</title>",
      }),
    );
  }
  await page.route("https://api.github.com/repos/block/buzz/pulls/1", (route) =>
    route.fulfill({ json: { title: "A useful change", state: "open" } }),
  );
  await page.addInitScript(() => {
    window.copiedLinks = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (value) => window.copiedLinks.push(value) },
    });
  });
  await page.goto(app.origin);
  await openMessages(page);
  app.append(
    "primary",
    "alpha",
    `[Review this PR](${target}) [Review comment](${comment}) ${ordinary}`,
  );
  await expect(link(page, target)).toBeAttached();
  await end(page);
  const anchor = page.getByRole("link", {
    name: "Review this PR",
    exact: true,
  });
  const panel = page.getByRole("complementary", {
    name: "GitHub",
    exact: true,
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-color-mode", "dark");
  await page.screenshot({
    path: testInfo.outputPath("link-before-menu-dark.png"),
  });
  await anchor.click({ button: "right" });
  const menu = page.getByRole("menu");
  const external = menu.getByRole("menuitem", {
    name: "Open in browser",
    exact: true,
  });
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Open in browser",
    "Copy link",
    "Open in GitHub",
  ]);
  await expect(external).toHaveAttribute("href", target);
  await expect(panel).toHaveCount(0);
  for (const mode of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: mode });
    await expect(page.locator("html")).toHaveAttribute("data-color-mode", mode);
    await menu.screenshot({
      path: testInfo.outputPath(`link-menu-${mode}.png`),
    });
    await page.screenshot({
      path: testInfo.outputPath(`link-menu-context-${mode}.png`),
    });
  }
  expect(await popup(page, external)).toBe(target);
  await expect(menu).toHaveCount(0);
  await expect(panel).toHaveCount(0);

  await anchor.focus();
  await page.keyboard.press("Shift+F10");
  await expect(menu).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(external).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(
    menu.getByRole("menuitem", { name: "Copy link", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Link copied", { exact: true })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.copiedLinks))
    .toEqual([target]);
  await expect(anchor).toBeFocused();
  await expect(panel).toHaveCount(0);

  await page.keyboard.press("Shift+F10");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(anchor).toBeFocused();
  await expect(menu).toHaveCount(0);
  await page.keyboard.press("Shift+F10");
  const openGitHub = menu.getByRole("menuitem", { name: "Open in GitHub" });
  await expect(menu).toBeFocused();
  await expect(openGitHub).toBeVisible();
  await page.keyboard.press("End");
  await expect(openGitHub).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(
    panel.getByRole("heading", { name: "A useful change #1" }),
  ).toBeVisible();
  expect(context.pages()).toHaveLength(1);

  await page.getByRole("link", { name: "Review comment", exact: true }).click({
    button: "right",
  });
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Open in browser",
    "Copy link",
  ]);
  await expect(external).toHaveAttribute("href", comment);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await link(page, ordinary).filter({ visible: true }).focus();
  await page.keyboard.press("Shift+F10");
  await expect(menu).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(external).toBeFocused();
  expect(await popup(page, external)).toBe(ordinary);
  await expect(menu).toHaveCount(0);
  await expect(panel).toBeVisible();
});

test("composer link menu opens the GitHub pane, copies the URL and opens ordinary links in the browser", async ({
  page,
  context,
  app,
}) => {
  const target = `${github}?view=all`;
  const draft = `Review [this pull request](${target}) and [the reference page](${ordinary})`;
  await context.route(ordinary, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>External destination</title>",
    }),
  );
  await page.route("https://api.github.com/repos/block/buzz/pulls/1", (route) =>
    route.fulfill({ json: { title: "A useful change", state: "open" } }),
  );
  await page.addInitScript(() => {
    window.copiedLinks = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (value) => window.copiedLinks.push(value) },
    });
  });
  await page.goto(app.origin);
  await openMessages(page);
  const input = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  await pasteDraft(input, draft);
  const pull = input.getByText("this pull request", { exact: true });
  const reference = input.getByText("the reference page", { exact: true });
  const menu = page.getByRole("menu");
  const panel = page.getByRole("complementary", {
    name: "GitHub",
    exact: true,
  });
  await pull.click();
  await expect(panel).toHaveCount(0);
  await pull.click({ button: "right" });
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Open in browser",
    "Copy link",
    "Open in GitHub",
  ]);
  const openGitHub = menu.getByRole("menuitem", {
    name: "Open in GitHub",
  });
  await expect(openGitHub).toBeVisible();
  await menu.getByRole("menuitem", { name: "Copy link" }).click();
  await expect
    .poll(() => page.evaluate(() => window.copiedLinks))
    .toEqual([target]);
  await expect(input).toBeFocused();
  await expect(input).toHaveJSProperty("value", draft);

  await input.click({ button: "right", position: { x: 8, y: 8 } });
  await expect(menu).toHaveCount(0);
  // The second press must work immediately, while the first menu is open.
  await pull.click({ button: "right" });
  await reference.click({ button: "right" });
  await expect(openGitHub).toHaveCount(0);
  expect(
    await popup(page, menu.getByRole("menuitem", { name: "Open in browser" })),
  ).toBe(ordinary);
  await expect(menu).toHaveCount(0);

  await input.focus();
  await input.evaluate((element, target) => {
    const caret = element.value.indexOf(target) + target.length + 1;
    element.setSelectionRange(caret, caret);
  }, target);
  await page.keyboard.press("Shift+F10");
  await expect(openGitHub).toBeVisible();
  await expect(menu).toBeFocused();
  await page.keyboard.press("End");
  await expect(openGitHub).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    panel.getByRole("heading", { name: "A useful change #1" }),
  ).toBeVisible();
  await expect(menu).toHaveCount(0);
  await expect(input).toHaveJSProperty("value", draft);
  expect(context.pages()).toHaveLength(1);

  await openSettings(page);
  await selectSettingsSection(page, "Manage plugins");
  await pluginAction(page, "GitHub").click();
  await closeSettings(page);
  await openMessages(page);
  await pull.click({ button: "right" });
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Open in browser",
    "Copy link",
  ]);
});

test("composer link menu preserves a formatted draft's selection and dismisses on the first outside click", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await openMessages(page);
  const input = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  await input.fill("Hello targetword tail");
  await input.evaluate((element) => element.setSelectionRange(6, 16));
  await input.press("ControlOrMeta+k");
  const dialog = page.getByRole("dialog", { name: "Add link" });
  await dialog
    .getByRole("textbox", { name: "URL", exact: true })
    .fill(ordinary);
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  const target = input.getByText("targetword", { exact: true });
  await expect(input.getByRole("link", { name: "targetword" })).toBeVisible();
  await input.evaluate((element) => {
    const end = element.value.length;
    element.setSelectionRange(end, end);
  });
  const menu = page.getByRole("menu");
  await target.click({ button: "right" });
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(input).toBeFocused();
  await page.keyboard.insertText("!");
  await expect(input).toHaveText("Hello targetword tail!");
  await expect(input.getByRole("link", { name: "targetword" })).toHaveAttribute(
    "href",
    ordinary,
  );

  await input.evaluate((element) => element.setSelectionRange(8, 8));
  await page.keyboard.press("ContextMenu");
  await expect(menu.getByRole("menuitem", { name: "Copy link" })).toBeVisible();
  await expect(menu).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await input.evaluate((element) =>
    element.setSelectionRange(0, 5, "backward"),
  );
  await target.click({ button: "right" });
  await expect(menu).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(input).toBeFocused();
  await expect(input).toHaveJSProperty("selectionStart", 0);
  await expect(input).toHaveJSProperty("selectionEnd", 5);
  await expect(input).toHaveJSProperty("selectionDirection", "backward");

  const timeline = page.locator('[data-channel-timeline="alpha"]');
  const outside = await timeline.boundingBox();
  expect(outside).not.toBeNull();
  await target.click({ button: "right" });
  await page.mouse.click(outside.x + outside.width / 2, outside.y + 10);
  await expect(menu).toHaveCount(0);
});

test.describe("thread composer links", () => {
  test.use({
    productionBroker: true,
    readState: true,
    threadUnread: true,
    historyCounts: { alpha: 4, beta: 0 },
  });
  test("a GitHub pane opened from a thread draft keeps the originating thread", async ({
    page,
    app,
  }) => {
    await page.route(
      "https://api.github.com/repos/block/buzz/pulls/1",
      (route) =>
        route.fulfill({ json: { title: "A useful change", state: "open" } }),
    );
    await page.goto(app.origin);
    await openMessages(page);
    const root = app.histories
      .get("primary/alpha")
      .find((event) => event.content === "Thread root 0");
    const row = page.locator(
      `[data-channel-timeline="alpha"] [data-message-id="${root.id}"]`,
    );
    await row.getByRole("button", { name: /^View thread:/ }).click();
    const thread = page.getByRole("complementary", {
      name: "Thread",
      exact: true,
    });
    const input = thread.getByRole("textbox", {
      name: "Reply to thread",
      exact: true,
    });
    const draft = `[Review PR](${github})`;
    await pasteDraft(input, draft);
    const draftBeforeOpening = await input.evaluate((element) => element.value);
    await input
      .getByText("Review PR", { exact: true })
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Open in GitHub", exact: true })
      .click();
    const panel = page.getByRole("complementary", {
      name: "GitHub",
      exact: true,
    });
    await expect(
      panel.getByRole("heading", { name: "A useful change #1" }),
    ).toBeVisible();
    const threadTab = page.locator('[role="tab"][data-tab-value^="thread:"]');
    await expect(threadTab).toHaveCount(1);
    await threadTab.click();
    await expect(input).toHaveJSProperty("value", draftBeforeOpening);
  });
});

test("PR Last updated remains relative in the built pane beside its checklist", async ({
  page,
  app,
}, testInfo) => {
  const now = new Date("2026-10-02T00:00:00Z");
  await page.clock.setFixedTime(now);
  const updatedAt = new Date(now.getTime() - 180_000).toISOString();
  const requests = [];
  await page.route(
    "https://api.github.com/repos/sample/project/**",
    (route) => {
      const path = new URL(route.request().url()).pathname;
      requests.push(path);
      return route.fulfill({
        json: path.endsWith("/check-runs")
          ? { total_count: 0, check_runs: [] }
          : path.endsWith("/status")
            ? { total_count: 0, statuses: [] }
            : {
                title: "A small improvement",
                state: "open",
                updated_at: updatedAt,
                head: { sha: "head-sha" },
                additions: 174,
                deletions: 28,
                changed_files: 6,
              },
      });
    },
  );
  await page.goto(app.origin);
  await openMessages(page);
  app.append("primary", "alpha", "https://github.com/sample/project/pull/6");
  // The inline link reads its state once before the panel opens.
  await expect(
    link(page, "https://github.com/sample/project/pull/6"),
  ).toHaveAccessibleDescription("Pull request, open");
  await link(page, "https://github.com/sample/project/pull/6").click();
  const panel = page.getByRole("complementary", {
    name: "GitHub",
    exact: true,
  });
  await expect(
    panel.getByRole("list", { name: "Pull request checklist" }),
  ).toBeVisible();
  await expect(panel.locator("time")).toHaveCSS("font-size", "12px");
  await expect(panel.locator("time")).toHaveText("3 minutes ago");
  await expect(panel.locator("time")).toHaveAttribute("datetime", updatedAt);
  // Without gh, the checklist reads CI on the head commit and nothing else;
  // the pull request is read for the inline link's state and for the panel.
  await expect
    .poll(() => requests.slice().sort())
    .toEqual([
      "/repos/sample/project/commits/head-sha/check-runs",
      "/repos/sample/project/commits/head-sha/status",
      "/repos/sample/project/pulls/6",
      "/repos/sample/project/pulls/6",
    ]);
  for (const mode of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: mode });
    await expect(page.locator("html")).toHaveAttribute("data-color-mode", mode);
    await panel.screenshot({
      path: testInfo.outputPath(`github-updated-${mode}.png`),
    });
  }
  await page.setViewportSize({ width: 900, height: 950 });
  await page.evaluate(() => {
    localStorage.setItem("buzz-font-scale.v1", "2");
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "buzz-font-scale.v1",
        storageArea: localStorage,
      }),
    );
  });
  await expect(panel.locator("time")).toHaveCSS("font-size", "24px");
  const facts = panel.locator("dl");
  await expect
    .poll(() => facts.evaluate((node) => node.scrollWidth <= node.clientWidth))
    .toBe(true);
  await panel.screenshot({
    path: testInfo.outputPath("github-updated-enlarged.png"),
  });
});
