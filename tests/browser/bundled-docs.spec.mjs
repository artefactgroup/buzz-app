import { test, expect } from "./source-fixture.mjs";
import { watchPageErrors } from "./page-errors.mjs";

async function pageAction(page, article, name) {
  await article.getByRole("button", { name: "Doc actions" }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

async function expectDocumentAtBottom(article) {
  const contents = article.getByRole("region", { name: "Doc contents" });
  await expect(
    article.getByRole("group", { name: "Document formatting" }),
  ).toBeVisible();
  await expect
    .poll(() =>
      contents.evaluate((region) =>
        Math.abs(
          region.getBoundingClientRect().bottom -
            region.closest("article").getBoundingClientRect().bottom,
        ),
      ),
    )
    .toBeLessThanOrEqual(1);
}

const recordedTest = test.extend({ video: "on" });
// The nearest ancestor in an open Doc's breadcrumb returns to where it opened.
const backCrumb = (page) =>
  page
    .getByRole("navigation", { name: "Breadcrumb" })
    .getByRole("button")
    .last();
recordedTest(
  "can show a doc’s external images temporarily, then allow them in all Docs",
  async ({ page, browserName }) => {
    const source = "https://images.example.test";
    const requested = [];
    await page.route(`${source}/**`, async (route) => {
      requested.push(new URL(route.request().url()).pathname);
      await route.fulfill({
        contentType: "image/png",
        body: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAAJElEQVR4nGPwSO6hKWIYtWDUglELRi0YtWDUglELRi0YGhYAAHGmpS7Q5ELtAAAAAElFTkSuQmCC",
          "base64",
        ),
      });
    });
    const narrow = browserName === "webkit";
    if (narrow) await page.setViewportSize({ width: 420, height: 760 });
    await page.goto("/tests/fixtures/bundled-docs.html");
    await page.locator("html").evaluate(
      (root, mode) => {
        root.dataset.colorMode = mode;
      },
      narrow ? "dark" : "light",
    );
    const settings = page
      .getByRole("navigation", { name: "Fixture navigation" })
      .getByRole("button", { name: "Docs settings" });
    const settingsDialog = page.getByRole("dialog", {
      name: "Settings",
      exact: true,
    });
    const closeSettings = settingsDialog.getByRole("button", {
      name: "Close Settings",
    });
    await settings.click();
    const preference = settingsDialog.getByRole("switch", {
      name: "Load external images automatically",
    });
    await expect(preference).not.toBeChecked();
    await closeSettings.click();
    await page.evaluate(async (origin) => {
      const fixture = window.docsFixture;
      await fixture.agentEdit(
        fixture.plan,
        `![Plan diagram](${origin}/plan.png)\n\n![Timeline](${origin}/timeline.png)`,
      );
      await fixture.agentEdit(
        fixture.research,
        `![Research diagram](${origin}/research.png)`,
      );
    }, source);

    await page.getByRole("link", { name: "Connected docs plan" }).click();
    const plan = page.getByRole("article", { name: "Connected docs plan" });
    const diagram = plan.getByRole("img", { name: "Plan diagram" });
    const timeline = plan.getByRole("img", { name: "Timeline" });
    const show = plan.getByRole("button", { name: "Show images", exact: true });
    const alwaysAllow = plan.getByRole("button", {
      name: "Always show images",
    });
    await expect(show).toBeVisible();
    await expect(alwaysAllow).toHaveCount(0);
    await expect(
      plan.getByText("images.example.test", { exact: true }),
    ).toHaveCount(2);
    expect(requested).toEqual([]);
    const temporary = ["plan.png", "timeline.png"].map((file) =>
      page.waitForResponse(`${source}/${file}`),
    );
    await show.press("Enter");
    await Promise.all(temporary);
    await expect(diagram).toBeVisible();
    await expect(timeline).toBeVisible();
    await expect(alwaysAllow).toBeFocused();
    expect(requested.toSorted()).toEqual(["/plan.png", "/timeline.png"]);
    await settings.click();
    await expect(preference).not.toBeChecked();
    await closeSettings.click();

    const mode = plan.getByRole("combobox", { name: "Doc mode" });
    await mode.click();
    await page.getByRole("option", { name: "Viewing", exact: true }).click();
    await expect(diagram).toBeVisible();

    await backCrumb(page).click();
    await page.getByRole("link", { name: "Connected docs plan" }).click();
    await expect(show).toBeVisible();
    await expect(diagram).toHaveCount(0);
    await expect(timeline).toHaveCount(0);
    await pageAction(page, plan, "Revision history");
    const currentRevision = page.getByRole("menuitem", {
      name: /Connected docs plan.*Current/,
    });
    await currentRevision.press("Enter");
    const revision = page.getByRole("dialog", { name: "Revision preview" });
    const showRevisionImages = revision.getByRole("button", {
      name: "Show images",
      exact: true,
    });
    const allow = revision.getByRole("button", {
      name: "Always show images",
    });
    const toast = page.getByRole("dialog", {
      name: "Docs will now always show external images.",
    });
    await showRevisionImages.dblclick();
    await expect(revision.getByRole("img", { name: "Timeline" })).toBeVisible();
    await expect(allow).toBeVisible();
    await expect(toast).toHaveCount(0);
    await allow.click();
    await expect(toast).toBeVisible();
    const openSettings = toast.getByRole("button", {
      name: "Open settings",
    });
    await page.keyboard.press("F6");
    const tab =
      browserName === "webkit" && process.platform === "darwin"
        ? "Alt+Tab"
        : "Tab";
    await page.keyboard.press(tab);
    await page.keyboard.press(tab);
    await expect(openSettings).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(preference).toBeChecked();
    await closeSettings.click();
    await revision.getByRole("button", { name: "Close", exact: true }).click();
    await expect(diagram).toBeVisible();
    await expect(timeline).toBeVisible();
    await expect(allow).toHaveCount(0);

    await backCrumb(page).click();
    const researchLoaded = page.waitForResponse(`${source}/research.png`);
    await page.getByRole("link", { name: "Storage research" }).click();
    await researchLoaded;
    const research = page.getByRole("article", { name: "Storage research" });
    await expect(
      research.getByRole("img", { name: "Research diagram" }),
    ).toBeVisible();

    await page.reload();
    await settings.click();
    await expect(preference).toBeChecked();
    await closeSettings.click();
    // Reload recreates the fixture's relay, including new Doc addresses.
    await backCrumb(page).click();
    await page.evaluate(async (origin) => {
      const fixture = window.docsFixture;
      await fixture.agentEdit(
        fixture.research,
        `![Research diagram](${origin}/research.png)`,
      );
    }, source);
    await page.getByRole("link", { name: "Storage research" }).click();
    await expect(
      research.getByRole("img", { name: "Research diagram" }),
    ).toBeVisible();
    await settings.click();
    await preference.click();
    await expect(preference).not.toBeChecked();
    await closeSettings.click();
    await expect(
      research.getByRole("button", { name: "Show images", exact: true }),
    ).toBeVisible();
    await expect(
      research.getByRole("img", { name: "Research diagram" }),
    ).toHaveCount(0);

    await page.reload();
    await settings.click();
    await expect(preference).not.toBeChecked();
  },
);

recordedTest(
  "creates and revisits a doc after a long search paste",
  async ({ page }) => {
    const errors = watchPageErrors(page);
    await page.goto("/tests/fixtures/bundled-docs.html");
    const field = page.getByRole("searchbox", { name: "Search docs" });
    await field.focus();
    await page.keyboard.insertText("x".repeat(513));
    await expect(
      page.getByText("No matching docs.", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "New doc" }).click();
    const title = page.getByRole("textbox", { name: "Title" });
    await expect(title).toBeFocused();
    await title.fill("Long search draft");
    const saved = page.getByRole("article", { name: "Long search draft" });
    await expect(saved.getByRole("status")).toHaveText(/^Saved /);
    await page.evaluate(() =>
      window.dispatchEvent(new Event("buzz:history-back")),
    );
    await expect(field).toHaveValue("x".repeat(512));
    await page.evaluate(() =>
      window.dispatchEvent(new Event("buzz:history-forward")),
    );
    await expect(saved).toBeVisible();
    expect(errors.unexplained()).toEqual([]);
  },
);

test("continues editing through creation and a background save", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/bundled-docs.html");
  await page.getByRole("button", { name: "New doc" }).click();
  const title = page.getByRole("textbox", { name: "Title" });
  await expect(title).toBeFocused();
  await page.evaluate(() => window.docsFixture.holdSaveReceipt());
  await title.fill("Draft plan");
  const draft = page.getByRole("article", { name: "New doc" });
  await pageAction(page, draft, "Markdown source");
  await draft
    .getByRole("textbox", { name: "Markdown", exact: true })
    .fill("![Draft image](https://images.example.test/draft.png)");
  await pageAction(page, draft, "Formatted text");
  await draft.getByRole("button", { name: "Show images", exact: true }).click();
  await title.focus();
  await expect(draft.getByRole("status")).toHaveText("Saving…");
  await page.evaluate(() => window.docsFixture.releaseSaveReceipt());
  const created = page.getByRole("article", { name: "Draft plan" });
  await expect(created.getByRole("status")).toHaveText(/^Saved /);
  await expect(
    created.getByRole("button", { name: "Always show images" }),
  ).toBeVisible();
  await expect(title).toBeFocused();
  await expect(title).toHaveValue("Draft plan");
  const tasks = "- [ ] Ship ~~v1~~ v2\n- [x] Test ~~old **version**~~";
  const source = `Draft written with a save in flight.\n\n${tasks}`;
  await page.evaluate(() => window.docsFixture.holdSaveReceipt());
  try {
    await title.fill("Updated plan");
    await expect(created.getByRole("status")).toHaveText("Saving…");
    await expect(title).toBeFocused();
    await expect(
      created.getByRole("combobox", { name: "Doc mode" }),
    ).toBeEnabled();
    await pageAction(page, created, "Markdown source");
    await created
      .getByRole("textbox", { name: "Markdown", exact: true })
      .fill(source);
  } finally {
    await page.evaluate(() => window.docsFixture.releaseSaveReceipt());
  }
  const updated = page.getByRole("article", { name: "Updated plan" });
  await expect(updated.getByRole("status")).toHaveText(/^Saved /);
  await expect(
    updated.getByRole("textbox", { name: "Markdown", exact: true }),
  ).toHaveValue(source);
  await pageAction(page, updated, "Formatted text");
  const ship = updated.getByRole("checkbox", { name: "Ship v1 v2" });
  const done = updated.getByRole("checkbox", { name: "Test old version" });
  await expect(ship).not.toBeChecked();
  await expect(done).toBeChecked();
  await expect(ship.locator("..").locator("s")).toHaveText("v1");
  await expect(done.locator("..").locator("strong")).toHaveText("version");
  await ship.click();
  await expect(ship).toBeChecked();
  await done.press("Space");
  await expect(done).not.toBeChecked();
  await updated
    .getByRole("textbox", { name: "Doc body" })
    .evaluate((editor) => {
      editor.focus();
      editor.setSelectionRange(editor.value.length, editor.value.length);
    });
  await done.press("Enter");
  await done.press("Tab");
  await expect(done).not.toBeFocused();
  await pageAction(page, updated, "Markdown source");
  await expect(
    updated.getByRole("textbox", { name: "Markdown", exact: true }),
  ).toHaveValue(
    "Draft written with a save in flight.\n\n- [x] Ship ~~v1~~ v2\n- [ ] Test ~~old~~ **~~version~~**",
  );
  await expect(updated.getByRole("status")).toHaveText(/^Saved /);
  await backCrumb(page).click();
  await page.getByRole("link", { name: "Updated plan", exact: true }).click();
  await pageAction(page, updated, "Formatted text");
  await expect(ship).toBeChecked();
  await expect(done).not.toBeChecked();
});

test("edits and saves a near-limit doc in formatted text", async ({ page }) => {
  const paragraph =
    "The survey crew records shoreline changes and access notes at each station. Bring the staff gauge and keep the transect markers in view.";
  const overview = `## Survey overview\n\n${`${paragraph}\n\n`.repeat(1_890)}`;
  const fieldNotes = "\n\n## Field notes";
  const saveLimit = 256 * 1024;
  const padding = "x".repeat(
    saveLimit - 12 - overview.length - fieldNotes.length,
  );
  const markdown = overview + padding + fieldNotes;
  await page.clock.install();
  await page.goto("/tests/fixtures/bundled-docs.html");
  const docLink = page.getByRole("link", {
    name: "Connected docs plan",
    exact: true,
  });
  await expect(docLink).toBeVisible();
  const saved = await page.evaluate(
    (markdown) =>
      window.docsFixture.agentEdit(window.docsFixture.plan, markdown),
    markdown,
  );
  await docLink.click();
  const article = page.getByRole("article", { name: "Connected docs plan" });
  const editor = article.getByRole("textbox", { name: "Doc body" });
  const firstHeading = editor.getByRole("heading", { name: "Survey overview" });
  await expect(firstHeading).toBeVisible();
  await expect(
    editor.getByRole("heading", { name: "Field notes" }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Near size limit" }).click();
  await expect(page.getByRole("meter", { name: "Doc size" })).toBeVisible();
  await page.keyboard.press("Escape");

  await pageAction(page, article, "Markdown source");
  const source = article.getByRole("textbox", { name: "Markdown" });
  const oversizedText = "x".repeat(saveLimit - markdown.length + 1);
  await source.focus();
  await source.evaluate((input) => {
    input.setSelectionRange(input.value.length, input.value.length);
  });
  await page.keyboard.insertText(oversizedText);
  await expect(source).toHaveValue(markdown + oversizedText);
  await expect(article.getByRole("status")).toHaveText("Save paused");
  await page.getByRole("button", { name: "Save paused" }).click();
  await expect(page.getByText(/exceeds the 256 KiB save limit/)).toBeVisible();
  await page.keyboard.press("Escape");
  // Leave the draft oversized for at least one autosave interval.
  await page.clock.runFor(1500);
  expect(
    await page.evaluate(
      () => window.docsFixture.head(window.docsFixture.plan.id).revision,
    ),
  ).toBe(saved.revision);
  await source.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(source).toHaveValue(markdown);
  await pageAction(page, article, "Formatted text");

  await firstHeading.click();
  await firstHeading.evaluate((heading) => {
    const range = document.createRange();
    range.selectNodeContents(heading);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.keyboard.insertText(oversizedText);
  await expect(article.getByRole("status")).toHaveText("Save paused");
  await expect(editor.getByRole("heading").first()).toHaveText(
    `Survey overview${oversizedText}`,
  );
  await page.keyboard.press("ControlOrMeta+z");
  await expect(firstHeading).toHaveText("Survey overview");

  await page.keyboard.insertText(" updated");
  await expect(
    editor.getByRole("heading", { name: "Survey overview updated" }),
  ).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () => window.docsFixture.head(window.docsFixture.plan.id).revision,
      ),
    )
    .not.toBe(saved.revision);
  await expect(article.getByRole("status")).toHaveText(/^Saved /);
  await article.getByRole("combobox", { name: "Doc mode" }).click();
  await page.getByRole("option", { name: "Viewing", exact: true }).click();
  const reader = article.getByRole("region", { name: "Doc contents" });
  await expect(
    reader.getByRole("heading", { name: "Survey overview updated" }),
  ).toBeVisible();
  await expect(
    reader.getByRole("heading", { name: "Field notes" }),
  ).toBeVisible();
});

test("opens a Trash-only list, searches by retained title, and returns via the breadcrumb", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/bundled-docs.html");
  const title = "Connected docs plan";
  const activeLink = page.getByRole("link", { name: title, exact: true });
  const trashFolder = page.getByRole("button", { name: "Trash", exact: true });
  await expect(activeLink).toBeVisible();
  const sharedFolder = page.getByRole("button", { name: "Shared" });
  await page
    .getByRole("searchbox", { name: "Search docs", exact: true })
    .fill("shar");
  await expect(trashFolder).toHaveCount(0);
  await sharedFolder.click();
  const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb" });
  await expect(
    breadcrumb.getByRole("heading", { name: "Shared", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("searchbox", { name: "Search shared docs" }),
  ).toBeFocused();
  await expect(activeLink).toHaveCount(0);
  await breadcrumb.getByRole("button", { name: "Docs", exact: true }).click();
  await expect(activeLink).toBeVisible();
  const indexSearch = page.getByRole("searchbox", {
    name: "Search docs",
    exact: true,
  });
  await indexSearch.fill("Connected docs");
  await page.getByRole("heading", { name: "Docs", exact: true }).click();
  await expect(indexSearch).not.toBeFocused();
  await activeLink.click();
  await expect(page.getByRole("article", { name: title })).toBeVisible();
  await page.goBack();
  await expect(indexSearch).toHaveValue("Connected docs");
  await activeLink.click();
  await pageAction(
    page,
    page.getByRole("article", { name: title }),
    "Move to Trash",
  );
  const confirm = page.getByRole("dialog", { name: "Move this doc to Trash?" });
  await confirm.getByRole("button", { name: "Move to Trash" }).click();
  const deleted = page.getByRole("article", { name: `${title} (in Trash)` });
  await expect(deleted).toBeVisible();
  await backCrumb(page).click();
  const docs = page.getByRole("list", { name: "Docs" });
  await expect(activeLink).toHaveCount(0);
  await indexSearch.fill("Connected docs");
  await expect(
    page.getByText("No matching docs.", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("list", { name: "Trash", exact: true }),
  ).toHaveCount(0);
  await indexSearch.fill("");
  await trashFolder.press("Enter");
  await expect(
    breadcrumb.getByRole("heading", { name: "Trash", exact: true }),
  ).toBeVisible();
  const search = page.getByRole("searchbox", { name: "Search Trash" });
  const trash = page.getByRole("list", { name: "Trash" });
  const trashedLink = trash.getByRole("link", { name: `${title} (in Trash)` });
  await expect(search).toBeFocused();
  await expect(trashedLink).toBeVisible();
  await expect(trash.getByRole("link")).toHaveCount(1);
  await page.goBack();
  await expect(indexSearch).toHaveValue("Connected docs");
  await page.goForward();
  await expect(trashedLink).toBeVisible();
  await search.fill("Storage research");
  await expect(
    page.getByText("No matching docs in Trash.", { exact: true }),
  ).toBeVisible();
  await search.fill("Connected docs");
  await expect(trashedLink).toBeVisible();
  await search.fill("");
  await trashedLink.click();
  await deleted.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(
    page.getByRole("article", { name: title, exact: true }),
  ).toBeVisible();
  await backCrumb(page).click();
  await expect(page.getByText("Trash is empty")).toBeVisible();
  await breadcrumb.getByRole("button", { name: "Docs", exact: true }).click();
  await expect(
    docs.getByRole("link", { name: title, exact: true }),
  ).toBeVisible();
});

// Browser boundary: plugin composition, native rich editing, mounted live delivery,
// retained view state and responsive layout. Policy permutations live in Vitest.
test("edits and preserves drafts using host UI, then adopts an agent revision without rewriting it", async ({
  browserName,
  context,
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.goto("/tests/fixtures/bundled-docs.html");
  await expect(
    page.getByRole("link", { name: "Agent outline", exact: true }),
  ).toBeVisible();
  await page.evaluate(() => {
    const f = window.docsFixture;
    return f.agentEdit(f.agentDoc, "Fresh unopened collection body");
  });
  const search = page.getByRole("searchbox", { name: "Search docs" });
  await search.fill("Fresh unopened collection body");
  await expect(
    page.getByRole("link", { name: "Agent outline", exact: true }),
  ).toBeVisible();
  await search.fill("");
  const shared = page.getByRole("link", {
    name: "Shared research",
    exact: true,
  });
  await page.getByRole("button", { name: "Shared", exact: true }).click();
  await shared.click();
  const sharedDoc = page.getByRole("article", {
    name: "Shared research",
    exact: true,
  });
  const sharedMode = sharedDoc.getByRole("combobox", { name: "Doc mode" });
  const modeHint = page.getByRole("tooltip").filter({
    hasText: "You have read-only access.",
  });
  await expect(sharedMode).toBeDisabled();
  await expect(sharedMode).toHaveText("Viewing");
  await sharedMode.hover();
  await expect(modeHint).toBeVisible();
  await sharedDoc
    .getByRole("heading", { name: "Shared research" })
    .first()
    .hover();
  await expect(modeHint).toBeHidden();
  await backCrumb(page).focus();
  await page.keyboard.press("Tab");
  await expect(
    sharedDoc.getByRole("group", { name: "Doc mode" }),
  ).toBeFocused();
  await expect(modeHint).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(sharedMode).toHaveAttribute("aria-expanded", "false");
  await page.goBack();
  await expect(shared).toBeVisible();
  await page.goForward();
  await expect(sharedDoc).toBeVisible();
  await page
    .getByRole("navigation", { name: "Breadcrumb" })
    .getByRole("button", { name: "Docs", exact: true })
    .click();
  await expect(search).toBeFocused();
  await page
    .getByRole("link", { name: "Connected docs plan", exact: true })
    .click();
  const article = page.getByRole("article", {
    name: "Connected docs plan",
    exact: true,
  });
  if (browserName === "chromium") {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  }
  await article.getByRole("button", { name: "Share doc" }).click();
  const share = page.getByRole("dialog", { name: "Share access" });
  await share.getByRole("button", { name: "Copy link" }).click();
  await expect(
    share.getByRole("button", { name: "Link copied" }),
  ).toBeVisible();
  await page.goBack();
  await expect(share).toBeHidden();
  await expect(article).toBeVisible();
  await page.goForward();
  await expect(share).toBeVisible();
  await page.keyboard.press("ControlOrMeta+BracketLeft");
  await expect(share).toBeHidden();
  await expect(article).toBeVisible();
  await page.keyboard.press("ControlOrMeta+BracketRight");
  await expect(share).toBeVisible();
  // The desktop host forwards mouse history input through these events.
  await page.evaluate(() =>
    window.dispatchEvent(new Event("buzz:history-back")),
  );
  await expect(share).toBeHidden();
  await expect(article).toBeVisible();
  await page.evaluate(() =>
    window.dispatchEvent(new Event("buzz:history-forward")),
  );
  await expect(share).toBeVisible();
  await share.getByRole("button", { name: "Close", exact: true }).click();
  await expect(share).toBeHidden();
  await page.goBack();
  await expect(search).toBeVisible();
  await expect(share).toBeHidden();
  await page.goForward();
  await expect(article).toBeVisible();
  await expect(share).toBeHidden();
  const body = article.getByRole("textbox", { name: "Doc body", exact: true });
  await body.fill("");
  await body.pressSequentially("[[");
  await expect(body).toHaveText("[[");
  await article.getByRole("button", { name: "Link", exact: true }).click();
  const linkDialog = page.getByRole("dialog", { name: "Add link" });
  await expect(linkDialog.getByRole("textbox", { name: "URL" })).toBeVisible();
  await page.evaluate(() =>
    window.dispatchEvent(new Event("buzz:history-back")),
  );
  await expect(linkDialog).toBeHidden();
  await page.evaluate(() =>
    window.dispatchEvent(new Event("buzz:history-forward")),
  );
  await expect(linkDialog.getByRole("textbox", { name: "URL" })).toBeVisible();
  await expect(
    linkDialog.getByRole("combobox", { name: "Link destination" }),
  ).toHaveCount(0);
  await linkDialog.getByRole("textbox", { name: "Text" }).fill("Example");
  await linkDialog
    .getByRole("textbox", { name: "URL" })
    .fill("https://example.org/");
  await linkDialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(body.getByRole("link", { name: "Example" })).toHaveAttribute(
    "href",
    "https://example.org/",
  );
  await body.fill("A draft retained while browsing.");
  await backCrumb(page).click();
  await page
    .getByRole("link", { name: "Connected docs plan", exact: true })
    .click();
  await expect(body).toHaveText("A draft retained while browsing.");
  await expect(article.getByRole("status")).toHaveText(/^Saved /);
  await expect(
    article.getByRole("button", { name: "Save", exact: true }),
  ).toHaveCount(0);
  const remote = "# Agent update\n\n- retain spacing\n- no echo\n";
  const saved = await page.evaluate(
    (markdown) =>
      window.docsFixture.agentEdit(window.docsFixture.plan, markdown),
    remote,
  );
  await expect(body).toContainText("Agent update");
  await expect(
    body.getByRole("heading", { level: 1, name: "Agent update" }),
  ).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () => window.docsFixture.head(window.docsFixture.plan.id).revision,
      ),
    )
    .toBe(saved.revision);
  expect(saved.message).toBe(`[Connected docs plan](<${saved.link}>)`);
  await pageAction(page, article, "Revision history");
  const currentRevision = page.getByRole("menuitem", {
    name: /Connected docs plan.*Carl.*Current/,
  });
  await expect(currentRevision).toBeVisible();
  const olderRevision = page
    .getByRole("menuitem", { name: /Connected docs plan.*You/ })
    .last();
  await olderRevision.focus();
  await olderRevision.press("Enter");
  const preview = page.getByRole("dialog", { name: "Revision preview" });
  const revision = preview.getByRole("region", { name: "Selected revision" });
  await expect(revision).toContainText("You ·");
  await page.keyboard.press("ControlOrMeta+BracketLeft");
  await expect(preview).toBeHidden();
  await page.keyboard.press("ControlOrMeta+BracketRight");
  await expect(preview).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  await expect(
    article.getByRole("button", { name: "Doc actions" }),
  ).toBeFocused();
  await page.goBack();
  await expect(search).toBeVisible();
  await expect(preview).toBeHidden();
  await page.goForward();
  await expect(article).toBeVisible();
  await expect(preview).toBeHidden();
  await pageAction(page, article, "Markdown source");
  await expect(
    article.getByRole("textbox", { name: "Markdown", exact: true }),
  ).toHaveValue(remote);
  const sourceDraft = `${remote}\nUnsaved source edit.`;
  await article
    .getByRole("textbox", { name: "Markdown", exact: true })
    .fill(sourceDraft);
  await pageAction(page, article, "Formatted text");
  await expect(body).toContainText("Unsaved source edit.");
  await body.evaluate((input) => {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  });
  await page.keyboard.type(" Rich edit.");
  await pageAction(page, article, "Markdown source");
  await expect(
    article.getByRole("textbox", { name: "Markdown", exact: true }),
  ).toHaveValue(`${remote}\nUnsaved source edit. Rich edit.`.trimEnd());
  await pageAction(page, article, "Formatted text");
  await expect
    .poll(() =>
      page.evaluate(
        () => window.docsFixture.head(window.docsFixture.plan.id).markdown,
      ),
    )
    .toBe(
      `${remote}
Unsaved source edit. Rich edit.`.trimEnd(),
    );
  for (const width of [1440, 480]) {
    await page.setViewportSize({ width, height: 950 });
    await page.evaluate(() => {
      document.documentElement.style.fontSize = "20px";
    });
    await expect(
      article.getByRole("button", { name: "Share doc", exact: true }),
    ).toBeInViewport({ ratio: 1 });
    await expectDocumentAtBottom(article);
    await expect(
      body.getByRole("heading", { level: 1, name: "Agent update" }),
    ).toBeVisible();
    const title = article.getByRole("textbox", { name: "Title" });
    const savedTitle = await title.inputValue();
    const shortHeight = (await title.boundingBox()).height;
    await title.fill(
      "A long title about sharing documents in a conversation ".repeat(4) +
        "Revision".repeat(18),
    );
    expect((await title.boundingBox()).height).toBeGreaterThan(shortHeight);
    expect(
      await title.evaluate(
        (field) =>
          field.scrollHeight <= field.clientHeight + 1 &&
          field.scrollWidth <= field.clientWidth + 1,
      ),
    ).toBe(true);
    await title.fill(savedTitle);
    expect((await title.boundingBox()).height).toBe(shortHeight);
    await expect(article.getByRole("status")).toHaveText(/^Saved /);
    await pageAction(page, article, "Revision history");
    await expect(
      page.getByRole("menuitem", {
        name: /Connected docs plan.*You.*Current/,
      }),
    ).toBeInViewport({ ratio: 1 });
    const bounds = await page
      .getByRole("menu", { name: "Revision history" })
      .boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      )
      .toBe(true);
  }
  // Resolving a conflict over an open dialog must not stack another visit.
  await pageAction(page, article, "Revision history");
  await page
    .getByRole("menuitem", { name: /Connected docs plan.*You/ })
    .last()
    .click();
  await page.evaluate(() =>
    window.docsFixture.agentEdit(window.docsFixture.plan, "Unseen edit", false),
  );
  await preview.getByRole("button", { name: "Restore this version" }).click();
  await page
    .getByRole("dialog", { name: "This doc has a newer revision" })
    .getByRole("button", { name: "Use latest version" })
    .click();
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  await page.goBack();
  await expect(preview).toBeHidden();
  expect(errors.unexplained()).toEqual([]);
});

// Browser boundary: the real conversation link dispatcher must retain the
// composer and use the existing addressable panel Back/Forward/Close owner.
test("focuses the start of the document without changing its scroll position", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/bundled-docs.html");
  const link = page.getByRole("link", {
    name: "Connected docs plan",
    exact: true,
  });
  await expect(link).toBeVisible();
  await page.evaluate(() => {
    const fixture = window.docsFixture;
    const markdown = Array.from(
      { length: 28 },
      (_, i) => `${i < 2 ? "- " : ""}Paragraph ${i + 1} of the working plan.`,
    ).join("\n\n");
    return fixture.agentEdit(fixture.plan, markdown);
  });
  await link.click();
  const article = page.getByRole("article", { name: "Connected docs plan" });
  const contents = article.getByRole("region", { name: "Doc contents" });
  const mode = article.getByRole("combobox", { name: "Doc mode" });
  const toolbar = article.getByRole("group", { name: "Document formatting" });
  const body = article.getByRole("textbox", { name: "Doc body" });
  await expect(toolbar).toBeVisible();
  await expect(body).toContainText("Paragraph 28");
  await expect(body).toBeFocused();
  await expect(body).toHaveJSProperty("selectionStart", 0);
  await expect(body).toHaveJSProperty("selectionEnd", 0);
  await expect(contents).toHaveJSProperty("scrollTop", 0);
  const firstLine = contents
    .getByText("Paragraph 1 of the working plan.", { exact: true })
    .filter({ visible: true });
  const firstLineGap = async () => {
    const line = await firstLine.boundingBox();
    const control = await mode.boundingBox();
    return line.y - control.y - control.height;
  };
  const editingGap = await firstLineGap();
  await body.evaluate((field) => field.setSelectionRange(12, 12));
  await mode.click();
  await page.getByRole("option", { name: "Viewing", exact: true }).click();
  await expect(mode).toHaveText("Viewing");
  await expect(toolbar).toHaveCount(0);
  expect(await firstLineGap()).toBeCloseTo(editingGap, 0);

  await backCrumb(page).click();
  await expect(link).toBeVisible();
  await page.goBack();
  await expect(mode).toHaveText("Viewing");
  await contents.evaluate((region) => {
    region.scrollTop = 64;
  });
  await mode.click();
  await page.getByRole("option", { name: "Editing", exact: true }).click();
  await expect(toolbar).toBeVisible();
  await expect(mode).toHaveText("Editing");
  await expect(body).toBeFocused();
  await expect(body).toHaveJSProperty("selectionStart", 0);
  await expect(body).toHaveJSProperty("selectionEnd", 0);
  await expect(contents).toHaveJSProperty("scrollTop", 64);

  await mode.click();
  await page.getByRole("option", { name: "Viewing", exact: true }).click();
  await expect(mode).toHaveText("Viewing");
  await expect(contents).toHaveJSProperty("scrollTop", 64);
});

test("opens a previously shared Doc beside the conversation and preserves history and live edits", async ({
  page,
}) => {
  const errors = watchPageErrors(page);
  await page.goto("/tests/fixtures/bundled-docs.html?old-link");
  await page.getByRole("button", { name: "Conversation", exact: true }).click();
  const reference = page.getByRole("link", {
    name: "Connected docs plan",
    exact: true,
  });
  await expect(reference).toHaveAttribute("href", /id=com\.squareup\.docs&/);
  await reference.focus();
  await reference.press("Enter");
  const article = page.getByRole("article", {
    name: "Connected docs plan",
    exact: true,
  });
  await expect(article).toBeVisible();
  await expectDocumentAtBottom(article);
  await expect(page.getByRole("textbox", { name: /message/i })).toBeVisible();
  const remote = "Updated through the agent tool beside the conversation.";
  await page.evaluate(
    (markdown) =>
      window.docsFixture.agentEdit(window.docsFixture.plan, markdown),
    remote,
  );
  await expect(
    article.getByRole("textbox", { name: "Doc body", exact: true }),
  ).toHaveText(remote);
  await page.goBack();
  await expect(article).toBeHidden();
  await page.goForward();
  await expect(article).toBeVisible();
  const tab = page.getByRole("tab", {
    name: "Connected docs plan",
    exact: true,
  });
  await tab.click({ button: "middle" });
  await expect(article).toBeHidden();
  await page.goBack();
  await page.goForward();
  await expect(article).toBeHidden();
  await reference.click();
  await expect(article).toBeVisible();
  await tab.click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "Open in Docs", exact: true })
    .click();
  const docs = page.getByRole("region", { name: "Doc details" });
  await expect(
    docs.getByRole("article", { name: "Connected docs plan" }),
  ).toBeVisible();
  await page.goBack();
  await expect(tab).toBeVisible();
  await pageAction(page, article, "Open in Docs");
  await expect(
    docs.getByRole("article", { name: "Connected docs plan" }),
  ).toBeVisible();
  expect(errors.unexplained()).toEqual([]);
});

test.describe("Inline docs", () => {
  test.use({ threadPlacement: "inline" });

  test("the inline header keeps the Docs label visible while the editable title scrolls", async ({
    page,
  }) => {
    await page.goto("/tests/fixtures/bundled-docs.html");
    await page.evaluate(() => {
      const fixture = window.docsFixture;
      return fixture.agentEdit(
        fixture.plan,
        `# Project notes\n\n${"Notes from the shared plan.\n\n".repeat(40)}`,
      );
    });
    await page
      .getByRole("button", { name: "Conversation", exact: true })
      .click();
    const reference = page.getByRole("link", {
      name: "Connected docs plan",
      exact: true,
    });
    await reference.press("Enter");
    const sheet = page.getByRole("dialog", {
      name: "Docs",
      exact: true,
    });
    const header = sheet.locator("header");
    const headerTitle = header.getByRole("heading", {
      name: "Docs",
      exact: true,
    });
    const title = sheet.getByRole("textbox", { name: "Title", exact: true });
    await expect(headerTitle).toBeInViewport();
    const contents = sheet.getByRole("region", { name: "Doc contents" });
    await expect(
      contents.getByRole("heading", { name: "Project notes" }),
    ).toBeVisible();
    await contents.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect(title).not.toBeInViewport();
    await expect(headerTitle).toBeInViewport();
    await contents.evaluate((element) => {
      element.scrollTop = 0;
    });
    const share = contents.getByRole("button", {
      name: "Share doc",
      exact: true,
    });
    await expect(share).toBeInViewport();
    await expect(
      sheet.getByRole("button", { name: "Share doc", exact: true }),
    ).toHaveCount(1);
    await share.click();
    const sharing = page.getByRole("dialog", { name: "Share access" });
    await expect(sharing).toBeVisible();
    await sharing.getByRole("button", { name: "Close", exact: true }).click();
    await expect(sharing).toBeHidden();
    await expect(title).toHaveValue("Connected docs plan");
    await title.fill("Revised docs plan");
    const article = sheet.getByRole("article", {
      name: "Revised docs plan",
    });
    await expect(article.getByRole("status")).toHaveText(/^Saved /);
    await expect(headerTitle).toBeInViewport();
    await sheet
      .getByRole("button", { name: "Move to side panel", exact: true })
      .click();
    await expect(sheet).toHaveCount(0);
    await expect(
      page.getByRole("tab", { name: "Revised docs plan", exact: true }),
    ).toBeVisible();
  });
});

recordedTest(
  "compact search temporarily replaces the Docs actions",
  async ({ page }) => {
    // The field must take focus even while the toolbar is transitioning.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.setViewportSize({ width: 390, height: 680 });
    await page.goto("/tests/fixtures/bundled-docs.html");
    const trigger = page.getByRole("button", {
      name: "Search docs",
      exact: true,
    });
    const field = page.getByRole("searchbox", {
      name: "Search docs",
      exact: true,
    });
    const views = page.getByRole("tablist", { name: "Docs view" });
    const create = page.getByRole("button", { name: "New doc" });
    const heading = page.getByRole("heading", { name: "Docs", exact: true });

    await page.getByRole("link", { name: "Connected docs plan" }).click();
    await expect(
      page.getByRole("article", { name: "Connected docs plan" }),
    ).toBeVisible();
    await backCrumb(page).click();
    await expect(trigger).toBeFocused();

    await trigger.click();
    await expect(field).toBeFocused();
    await expect(views).toBeHidden();
    await expect(create).toBeHidden();
    await field.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(views).toBeVisible();
    await expect(create).toBeVisible();

    await page.setViewportSize({ width: 940, height: 680 });
    await expect(field).toBeFocused();
    await page.setViewportSize({ width: 390, height: 680 });
    await expect(create).toBeHidden();
    await field.press("Escape");
    await expect(trigger).toBeFocused();
    await trigger.press("Enter");
    await expect(field).toBeFocused();
    await heading.click();
    await expect(trigger).toBeVisible();
    await trigger.click();
    await field.fill("Connected");
    const outside = page.getByRole("button", { name: "Docs browser" });
    await outside.focus();
    await expect(field).toBeVisible();
    await expect(create).toBeHidden();

    await page.setViewportSize({ width: 940, height: 680 });
    await expect(field).toHaveValue("Connected");
    await expect(create).toBeVisible();
    await expect(outside).toBeFocused();
    await expect(views).toBeVisible();
    for (const action of [
      create,
      views.getByRole("tab", { name: "Grid view" }),
    ]) {
      await action.focus();
      await page.setViewportSize({ width: 390, height: 680 });
      await expect(create).toBeHidden();
      await expect(field).toBeFocused();
      if (action === create) {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.setViewportSize({ width: 940, height: 680 });
      }
    }
    await page.getByRole("button", { name: "Clear search docs" }).click();
    await expect(field).toBeFocused();
    await page.getByRole("button", { name: "Shared", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Search shared docs" }),
    ).toBeFocused();
    await expect(views).toBeVisible();
  },
);
