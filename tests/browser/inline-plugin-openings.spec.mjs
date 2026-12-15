import { test, expect } from "./fixture.mjs";
import { activate, clickRow, open, settle, wheel } from "./timeline.mjs";

// Browser-only, as inline-openings.spec: real history events and sheet
// layout. The fixture plugins add a third-party link panel that matches
// every link and drills into a child, and a Solo chat to link to.
test.use({
  threadPlacement: "inline",
  pluginFixtures: true,
  productionBroker: true,
  dmLabels: true,
  agentPeers: true,
  soloChannels: ["beta"],
  channelWriteKinds: [9, 9000, 9007],
  historyCounts: { alpha: 2, beta: 2 },
});

const sheets = (page) => page.locator("[data-details-sheet-surface]");
const titled = (page, name) =>
  sheets(page).and(page.getByRole("dialog", { name, exact: true }));
const side = (page) => page.locator("[data-panel-workspace]");
// The visit's target, as the browser history entry records it.
const address = (page) =>
  page.evaluate(() => history.state.buzzNavigationV1.entry.target);

async function chooseModel(page, panel) {
  const model = panel.getByRole("combobox", { name: "Model", exact: true });
  await panel.evaluate((sheet) => {
    window.inlinePanelScrolls = [];
    // The pane can scroll and snap back within one paint. Capture the scroll
    // event so the check also covers movement that has already settled.
    document.addEventListener(
      "scroll",
      (event) => {
        const scroller = event.target;
        if (
          scroller instanceof Element &&
          scroller.contains(sheet) &&
          scroller.scrollLeft
        ) {
          window.inlinePanelScrolls.push(scroller.scrollLeft);
        }
      },
      true,
    );
  });
  await model.click();
  await page
    .getByRole("option", { name: "GPT-6.3 Codex", exact: true })
    .click();
  await expect(model).toContainText("GPT-6.3 Codex");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  expect(await page.evaluate(() => window.inlinePanelScrolls)).toEqual([]);
}

test.describe("Inline thread", () => {
  test.use({ threadUnread: true });
  test("opening a Model picker over an inline thread keeps the thread in place", async ({
    page,
    app,
  }) => {
    await page.setViewportSize({ width: 1200, height: 747 });
    await open(page, app);
    const root = app.histories
      .get("primary/alpha")
      .find((row) => row.content === "Thread root 0");
    app.append(
      "primary",
      "alpha",
      "See [model settings](https://example.org/model-settings)",
      false,
      true,
      root.id,
    );
    await clickRow(
      page,
      page
        .locator(`[data-channel-timeline] [data-message-id="${root.id}"]`)
        .getByRole("button", { name: /^View thread:/ }),
    );
    await expect(
      titled(page, "Thread").getByRole("textbox", { name: "Reply to thread" }),
    ).toBeFocused();
    await activate(
      titled(page, "Thread").getByRole("link", { name: "model settings" }),
    );
    await chooseModel(page, titled(page, "Wrong panel"));
  });
});

test("a plugin's link panel opens inline and drills in with a visit of its own", async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 1200, height: 747 });
  await open(page, app);
  const target = "https://example.org/model-settings";
  app.append("primary", "alpha", `See [model settings](${target})`);
  await activate(page.getByRole("link", { name: "model settings" }));
  const panel = titled(page, "Wrong panel");
  await expect(panel).toBeVisible();
  await expect(side(page).getByRole("tab")).toHaveCount(0);
  await chooseModel(page, panel);
  await panel
    .getByRole("textbox", { name: "Panel draft" })
    .fill("Parent draft");
  const visiblePanel = await panel.elementHandle();
  try {
    await panel.getByRole("button", { name: "Open child detail" }).click();
    await expect
      .poll(async () => (await address(page)).layer?.target)
      .toBe(`${target}:detail`);
    await expect(
      panel.getByRole("textbox", { name: "Panel draft" }),
    ).toHaveValue("");
    // The destination changes without folding the sheet back into the composer.
    expect(await visiblePanel.evaluate((element) => element.isConnected)).toBe(
      true,
    );
    await expect(panel).toBeFocused();
  } finally {
    await visiblePanel.dispose();
  }
  await page.goBack();
  await expect
    .poll(async () => (await address(page)).layer?.target)
    .toBe(target);
  await expect(titled(page, "Wrong panel")).toBeVisible();
  await page.goBack();
  await expect(sheets(page)).toHaveCount(0);
  // The panel has no address, so Move to side panel returns to the visit beneath
  // it, which had no tabs. Its tab still opens, selected.
  await page.goForward();
  await titled(page, "Wrong panel")
    .getByRole("button", { name: "Move to side panel", exact: true })
    .click();
  await expect(sheets(page)).toHaveCount(0);
  await expect(
    side(page).getByRole("tab", { name: "Wrong panel", selected: true }),
  ).toBeVisible();
  await expect(
    side(page).getByRole("button", { name: "Open child detail" }),
  ).toBeVisible();
});

test("a Solo chat link goes to the chat instead of opening its tab", async ({
  page,
  app,
}) => {
  await open(page, app);
  app.append(
    "primary",
    "alpha",
    "Please review [the chat](buzz://channel/beta)",
  );
  await activate(page.getByRole("link", { name: "the chat" }));
  await expect.poll(async () => (await address(page)).channelId).toBe("beta");
  await expect(
    page.getByRole("article", { name: "Conversation", exact: true }),
  ).not.toContainText("Please review the chat");
  await expect(side(page).getByRole("tab")).toHaveCount(0);
  await page.goBack();
  await expect.poll(async () => (await address(page)).channelId).toBe("alpha");
});

test.describe("A thread a page opens", () => {
  test.use({ enabledPlugins: ["fixture.navigation"] });

  test("closing its sheet returns to the page past each visit of the sheet, and Forward leaves it closed", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const root = app.append("primary", "alpha", "Source root");
    const reply = app.append(
      "primary",
      "alpha",
      "Source reply",
      true,
      true,
      root.id,
    );
    const later = app.append(
      "primary",
      "alpha",
      "Later reply",
      true,
      true,
      root.id,
    );
    const visit = () =>
      page.evaluate(() => window.fixtureNavigation.snapshot().entry.id);
    const fixturePage = page.getByRole("button", {
      name: "Break fixture page",
      exact: true,
    });
    await page.evaluate(() =>
      window.fixtureNavigation.open({
        version: 1,
        kind: "page",
        pluginId: "fixture.navigation",
        pageId: "retry",
      }),
    );
    await expect(fixturePage).toBeVisible();
    const opener = await visit();
    const openMessage = (messageId) =>
      page.evaluate((target) => void window.fixtureNavigation.open(target), {
        version: 1,
        kind: "conversation",
        scope: {
          viewer: app.viewer,
          communityOrigin: "https://primary.example",
        },
        channelId: "alpha",
        messageId,
        threadRootId: root.id,
      });
    // A control on the page opens a message in a channel, and a second
    // opening in the same thread adds a visit of the sheet of its own.
    await openMessage(reply.id);
    const thread = titled(page, "Thread");
    await expect(thread.getByText("Source reply")).toBeVisible();
    const first = await visit();
    await openMessage(later.id);
    await expect.poll(visit).not.toBe(first);
    await expect(thread.getByText("Later reply")).toBeVisible();
    await thread.getByRole("button", { name: "Close", exact: true }).click();
    await expect(fixturePage).toBeVisible();
    await expect(sheets(page)).toHaveCount(0);
    expect(await visit()).toBe(opener);
    await page.goForward();
    await expect(fixturePage).toBeVisible();
    await expect(sheets(page)).toHaveCount(0);
  });
});

test.describe("A message a page's workspace opens", () => {
  test.use({
    threadUnread: true,
    soloChannels: [],
    historyCounts: { alpha: 40, beta: 2 },
  });
  const history = (page) =>
    page.getByRole("region", { name: "Channel message history" });
  const visit = (page) =>
    page.evaluate(() => window.fixtureNavigation.snapshot().entry.id);
  const card = (page) => page.getByRole("article", { name: "Fixture card" });
  // A card on a workspace page names a reply in another channel's thread.
  async function openReader(page, app) {
    const root = app.append("primary", "beta", "Source root");
    const reply = app.append(
      "primary",
      "beta",
      "Source reply",
      true,
      true,
      root.id,
    );
    expect(
      await page.evaluate(
        (params) =>
          window.fixtureNavigation.open({
            version: 1,
            kind: "page",
            pluginId: "fixture.session",
            pageId: "reader",
            route: { version: 1, params },
          }),
        {
          channelId: "alpha",
          trailing: "short",
          source: {
            channelId: "beta",
            messageId: reply.id,
            threadRootId: root.id,
          },
        },
      ),
    ).toEqual({ status: "opened" });
    await expect(card(page)).toBeVisible();
  }

  test("reads inline over the page, and closing it leaves the page as it was", async ({
    page,
    app,
  }) => {
    await page.setViewportSize({ width: 1200, height: 747 });
    await open(page, app);
    await openReader(page, app);
    const region = history(page);
    const entry = await visit(page);
    const thread = titled(page, "Thread");
    // A thread opened from the page's own rows reads inline, as in Channels.
    const root = app.histories
      .get("primary/alpha")
      .find((row) => row.content === "Thread root 0");
    await clickRow(
      page,
      region
        .locator(`[data-message-id="${root.id}"]`)
        .getByRole("button", { name: /^View thread:/ }),
    );
    await expect(
      thread.getByRole("textbox", { name: "Reply to thread" }),
    ).toBeFocused();
    await expect(page.getByRole("tab", { name: /Thread root/ })).toHaveCount(0);
    expect(await visit(page)).toBe(entry);
    await page.keyboard.press("Escape");
    await expect(sheets(page)).toHaveCount(0);
    // The viewer reads earlier messages, then opens the card's source.
    const gap = () =>
      region.evaluate(
        (element) =>
          element.scrollHeight - element.clientHeight - element.scrollTop,
      );
    await region.hover();
    await wheel(page, -450, region);
    await expect.poll(gap).toBeGreaterThan(200);
    await settle(page, region);
    const reading = await region.evaluate((element) => element.scrollTop);
    const openSource = card(page).getByRole("button", {
      name: "Open source message",
      exact: true,
    });
    await openSource.click();
    await expect(thread.getByText("Source reply")).toBeVisible();
    // The whole sheet shows below the page's tab bar, naming the conversation
    // the thread lives in.
    await expect(thread.getByRole("button", { name: "#Beta" })).toBeVisible();
    const tabBar = await page
      .getByRole("tab", { name: "Transcript fixture" })
      .boundingBox();
    expect((await thread.boundingBox()).y).toBeGreaterThanOrEqual(
      tabBar.y + tabBar.height,
    );
    await expect(page.getByRole("tab", { name: /Source/ })).toHaveCount(0);
    expect(await visit(page)).toBe(entry);
    await thread.getByRole("button", { name: "Close", exact: true }).click();
    await expect(sheets(page)).toHaveCount(0);
    await expect(openSource).toBeFocused();
    expect(await visit(page)).toBe(entry);
    expect(await region.evaluate((element) => element.scrollTop)).toBe(reading);
  });

  test.describe("with threads in tabs", () => {
    test.use({ threadPlacement: "side" });
    test("opens beside the page", async ({ page, app }) => {
      await open(page, app);
      await openReader(page, app);
      const entry = await visit(page);
      await card(page)
        .getByRole("button", { name: "Open source message", exact: true })
        .click();
      await expect(
        page.getByRole("tabpanel").getByText("Source reply"),
      ).toBeVisible();
      await expect(sheets(page)).toHaveCount(0);
      await expect(card(page)).toBeVisible();
      expect(await visit(page)).toBe(entry);
    });
  });
});
