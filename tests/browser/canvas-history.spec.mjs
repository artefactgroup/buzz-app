import {
  chooseCanvasMode,
  openCanvasSource,
  openCanvasHistory,
} from "./canvas-controls.mjs";
import { verifyEvent } from "nostr-tools";
import { openPage } from "./navigation.mjs";
import { test, expect } from "./fixture.mjs";

test.use({
  channelWriteKinds: [9, 9007, 40100],
  historyCounts: { alpha: 2, beta: 1 },
});

// Browser-only contract: retained native editor selection, modal hit-testing,
// focus return, responsive layout, and the real session/outbox/signer wiring.
// Pagination/race/error matrices stay in component and capability tests.
test("Canvas restores a revision directly from the diff", async ({
  page,
  app,
}, testInfo) => {
  const old = app.sign({
    kind: 40100,
    content: "# Earlier notes",
    tags: [["h", "alpha"]],
    created_at: 1700000000,
  });
  let head = app.sign({
    kind: 40100,
    content: "# Current notes",
    tags: [["h", "alpha"]],
    created_at: 1700000001,
  });
  const events = [head, old];
  const writes = [];
  await page.route("**/api/relay/primary/query", async (route) => {
    const filters = route.request().postDataJSON();
    if (
      !filters.every(
        (f) =>
          f.kinds?.includes(40100) ||
          f.ids?.some((id) => events.some((event) => event.id === id)),
      )
    )
      return route.continue();
    return route.fulfill({
      json: filters.flatMap((f) =>
        events
          .filter(
            (event) =>
              (!f.ids || f.ids.includes(event.id)) &&
              (!f.until ||
                event.created_at < f.until ||
                (event.created_at === f.until &&
                  (!f.before_id || event.id > f.before_id))),
          )
          .sort(
            (a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id),
          )
          .slice(0, f.limit),
      ),
    });
  });
  await page.route("**/api/relay/primary/sign", async (route) =>
    route.fulfill({ json: app.sign(route.request().postDataJSON()) }),
  );
  await page.route("**/api/relay/primary/publish", async (route) => {
    const event = route.request().postDataJSON();
    expect(verifyEvent(event)).toBe(true);
    expect(event.tags).toContainEqual(["expected-revision", head.id]);
    expect(event.id).not.toBe(old.id);
    head = event;
    events.unshift(event);
    writes.push(event);
    await route.fulfill({ json: { accepted: true, event_id: event.id } });
  });
  await page.goto(app.origin);
  await openPage(page, "Messages");
  await page
    .getByRole("button", { name: "Channel actions", exact: true })
    .click();
  await page
    .getByRole("menuitem", { name: "View canvas", exact: true })
    .click();
  const dialog = page.getByRole("region", {
    name: "Channel Canvas",
    exact: true,
  });
  const view = dialog.getByRole("article", {
    name: "Saved Canvas",
    exact: true,
  });
  await expect(
    view.getByRole("heading", { name: "Current notes", exact: true }),
  ).toBeVisible();
  await expect(view).toBeFocused();
  await openCanvasSource(dialog);
  const editor = dialog.getByRole("textbox", {
    name: "Canvas Markdown",
    exact: true,
  });
  await expect(editor).toHaveValue("# Current notes");
  await editor.fill("My unsaved draft");
  await editor.evaluate((element) => element.setSelectionRange(3, 10));
  const versions = dialog.getByRole("button", {
    name: "Version history",
    exact: true,
  });
  await expect(versions).toContainText(/ago|just now/);
  await expect(versions).not.toContainText("Last edited");
  await versions.click();
  const revisionMenu = page.getByRole("menu", { name: "Version history" });
  await expect(
    revisionMenu.getByText("Last edited", { exact: true }),
  ).toBeVisible();
  await expect(revisionMenu.getByRole("menuitem")).toHaveCount(3);
  const olderVersion = revisionMenu.getByRole("menuitem").nth(1);
  const confirmation = page.getByRole("dialog", {
    name: "Restore this version?",
    exact: true,
  });
  await olderVersion.click();
  const preview = confirmation.getByRole("region", {
    name: "Changes from current version",
  });
  await expect(
    preview.getByText("Saved Canvas", { exact: true }),
  ).toBeVisible();
  await expect(
    preview.getByText("Selected version", { exact: true }),
  ).toBeVisible();
  await expect(
    preview
      .getByRole("region", { name: "Saved Canvas", exact: true })
      .getByText("# Current notes", { exact: true }),
  ).toBeVisible();
  await expect(
    preview
      .getByRole("region", { name: "Selected version", exact: true })
      .getByText("# Earlier notes", { exact: true }),
  ).toBeVisible();
  await confirmation.screenshot({
    path: testInfo.outputPath("canvas-version-diff.png"),
  });
  await confirmation
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await expect(confirmation).toHaveCount(0);
  await expect(editor).toHaveValue("My unsaved draft");
  expect(writes).toHaveLength(0);
  await openCanvasHistory(dialog);
  await expect(
    dialog.getByRole("combobox", { name: "Canvas mode" }),
  ).toHaveText("Saved versions");
  await chooseCanvasMode(dialog, "Viewing");
  await expect(view).toBeVisible();
  await openCanvasHistory(dialog);
  await dialog.getByRole("radio").last().click();
  const changes = dialog.getByRole("region", {
    name: "Changes from current version",
  });
  await expect(changes).toContainText("Removed: # Current notes");
  await expect(changes).toContainText(`Added: ${old.content}`);
  // The bounded diff is its own scroll owner, so keyboard users can enter it.
  await changes.focus();
  await expect(changes).toBeFocused();
  await dialog.getByRole("checkbox", { name: "Show full content" }).click();
  await expect(
    dialog.getByRole("textbox", { name: "Revision Markdown" }),
  ).toHaveValue(old.content);
  await expect(
    dialog.getByRole("button", { name: "Restore this version", exact: true }),
  ).toBeEnabled();
  await dialog.screenshot({ path: testInfo.outputPath("canvas-history.png") });
  const restore = dialog.getByRole("button", {
    name: "Restore this version",
    exact: true,
  });
  await restore.click();
  await expect(
    confirmation.getByRole("button", { name: "Cancel", exact: true }),
  ).toBeFocused();
  await page.mouse.click(8, 8);
  await expect(confirmation).toHaveCount(0);
  await expect(restore).toBeFocused();
  await openCanvasSource(dialog);
  await expect(editor).toHaveValue("My unsaved draft");
  expect(
    await editor.evaluate((element) => [
      element.selectionStart,
      element.selectionEnd,
    ]),
  ).toEqual([3, 10]);
  await dialog.getByRole("button", { name: "Markdown source" }).click();
  await versions.click();
  await olderVersion.click();
  // Another editor saves while the confirmation is open.
  head = app.sign({
    kind: 40100,
    content: "# Concurrent notes",
    tags: [["h", "alpha"]],
    created_at: 1700000002,
  });
  events.unshift(head);
  const confirmRestore = confirmation.getByRole("button", {
    name: "Restore",
    exact: true,
  });
  await confirmRestore.click();
  await expect(confirmation.getByRole("alert")).toContainText("Canvas changed");
  await expect(preview).toContainText("# Concurrent notes");
  expect(writes).toHaveLength(0);
  // The publish handler verifies the retry's expected-revision tag.
  await confirmRestore.click();
  await expect(confirmation).toHaveCount(0);
  await expect(
    view.getByRole("heading", { name: "Earlier notes" }),
  ).toBeVisible();
  await expect(view).toBeFocused();
  expect(writes).toHaveLength(1);
  expect(head.content).toBe(old.content);
  await expect(
    dialog.getByRole("button", { name: "Save Canvas", exact: true }),
  ).toHaveCount(0);
  await versions.click();
  await expect(revisionMenu.getByRole("menuitem")).toHaveCount(5);
  await page.keyboard.press("Escape");
  await page.evaluate(() => {
    localStorage.setItem("buzz-appearance.v1", "dark");
    document.documentElement.dataset.colorMode = "dark";
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openCanvasHistory(dialog);
  await expect(dialog.getByRole("radio")).toHaveCount(4);
  await dialog.screenshot({
    path: testInfo.outputPath("canvas-history-narrow.png"),
  });
  const bounds = await dialog.boundingBox();
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
});

// Disabling a focused native textarea drops focus in browsers, unlike jsdom.
// Exercise the real late-save retirement and held reconciliation read.
for (const outcome of ["saved", "failed after moving focus"]) {
  test(`Canvas reconciliation preserves focus: ${outcome}`, async ({
    page,
    app,
  }) => {
    let head = app.sign({
      kind: 40100,
      content: "Saved",
      tags: [["h", "alpha"]],
      created_at: 1700000000,
    });
    const publishing = Promise.withResolvers();
    const publish = Promise.withResolvers();
    const reading = Promise.withResolvers();
    const read = Promise.withResolvers();
    let reconcile = false;
    let readsAfterPublish = 0;
    await page.route("**/api/relay/primary/query", async (route) => {
      const filters = route.request().postDataJSON();
      if (filters.every((filter) => filter.ids))
        return route.fulfill({
          json: filters.flatMap((filter) =>
            filter.ids.includes(head.id) ? [head] : [],
          ),
        });
      if (!filters.every((filter) => filter.kinds?.includes(40100)))
        return route.continue();
      if (reconcile && ++readsAfterPublish > 1) {
        reading.resolve();
        await read.promise;
        if (outcome !== "saved") {
          return route.fulfill({
            // A malformed read response fails without revoking the session.
            json: { error: "Reconciliation unavailable" },
          });
        }
      }
      return route.fulfill({ json: [head] });
    });
    await page.route("**/api/relay/primary/sign", (route) =>
      route.fulfill({ json: app.sign(route.request().postDataJSON()) }),
    );
    await page.route("**/api/relay/primary/publish", async (route) => {
      const event = route.request().postDataJSON();
      expect(verifyEvent(event)).toBe(true);
      expect(event.tags).toContainEqual(["expected-revision", head.id]);
      publishing.resolve();
      await publish.promise;
      head = event;
      await route.fulfill({ json: { accepted: true, event_id: event.id } });
    });
    try {
      await page.goto(app.origin);
      await openPage(page, "Messages");
      const openCanvas = async () => {
        await page
          .getByRole("button", { name: "Channel actions", exact: true })
          .click();
        await page
          .getByRole("menuitem", { name: "View canvas", exact: true })
          .click();
      };
      await openCanvas();
      const canvas = page.getByRole("region", {
        name: "Channel Canvas",
        exact: true,
      });
      const view = canvas.getByRole("article", {
        name: "Saved Canvas",
        exact: true,
      });
      await expect(view).toHaveText("Saved");
      await expect(view).toBeFocused();

      await openCanvasSource(canvas);
      const editor = canvas.getByRole("textbox", {
        name: "Canvas Markdown",
        exact: true,
      });
      await expect(editor).toHaveValue("Saved");
      await editor.fill("Draft sent before closing");
      await canvas
        .getByRole("button", { name: "Save Canvas", exact: true })
        .click();
      await publishing.promise;
      await page
        .getByRole("button", { name: "Close Canvas tab", exact: true })
        .click();
      await expect(canvas).toHaveCount(0);
      // The closing dock hides from the accessibility tree at once, but the
      // split keeps moving the header until the dock leaves. The menu trigger
      // opens on mousedown and cancels on a mouseup outside it.
      await expect(
        page.locator(
          "[data-channel-workspace] > [data-panel-dock]:not([hidden])",
        ),
      ).toHaveCount(0);
      await openCanvas();
      await expect(view).toBeVisible();
      await openCanvasSource(canvas);
      await expect(editor).toBeEditable();
      await editor.focus();
      reconcile = true;
      publish.resolve();
      await reading.promise;
      await expect(editor).toBeFocused();
      await expect(editor).not.toBeEditable();
      await page.keyboard.type("must not change");
      await expect(editor).toHaveValue("Draft sent before closing");
      const composer = page.getByRole("textbox", {
        name: "Message #Alpha",
        exact: true,
      });
      if (outcome !== "saved") await composer.focus();
      read.resolve();
      await expect(editor).toBeEditable();
      await expect(outcome === "saved" ? editor : composer).toBeFocused();
      if (outcome !== "saved")
        await expect(canvas.getByRole("alert")).toBeVisible();
      else await expect(canvas.getByRole("alert")).toHaveCount(0);
      await expect(editor).toHaveValue("Draft sent before closing");
    } finally {
      publish.resolve();
      read.resolve();
    }
  });
}
