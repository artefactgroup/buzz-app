import { chooseCanvasMode } from "./canvas-controls.mjs";
import { test, expect } from "./fixture.mjs";
import { activate, clickRow, frames, open, settle } from "./timeline.mjs";
import { openPage } from "./navigation.mjs";

// Browser-only: with the Inline setting, profiles and link panels open as
// dialogs over the view they were opened from, addressed by its visit. Only
// real history events, sheet layout around a composer and the tab workspace
// prove that. The decision itself and the address are covered by unit tests.
test.use({
  productionBroker: true,
  readState: true,
  threadUnread: true,
  historyCounts: { alpha: 20, beta: 1 },
});

const pull = "https://github.com/sample/project/pull/42";
const pullLink = (scope) =>
  scope.getByRole("link", { name: "project#42 · Fixture change", exact: true });
const pullHeading = (scope) =>
  scope.getByRole("heading", { name: "Fixture change #42", exact: true });
const routePull = (page, body = "Read-only fixture content") =>
  page.route("https://api.github.com/repos/sample/project/pulls/*", (route) =>
    route.fulfill({
      json: {
        title: "Fixture change",
        state: "open",
        user: { login: "fixture" },
        body,
      },
    }),
  );
const roots = (app) =>
  app.histories
    .get("primary/alpha")
    .filter((row) => row.content.startsWith("Thread root"));
const viewThread = (page, root) =>
  page
    .locator(`[data-channel-timeline] [data-message-id="${root.id}"]`)
    .getByRole("button", { name: /^View thread:/ });
// A thread's root, shown in its channel's timeline.
const rootRow = (page, root) =>
  page.locator(
    `[data-channel-timeline="alpha"] [data-message-id="${root.id}"]`,
  );
// The address a thread's channel link opens: its channel at the root, with
// no thread read over it.
const inChannel = (root) => ({
  channelId: "alpha",
  messageId: root.id,
  context: "channel",
});
const sheets = (page) => page.locator("[data-details-sheet-surface]");
const titled = (page, name) =>
  sheets(page).and(page.getByRole("dialog", { name, exact: true }));
const thread = (page) => titled(page, "Thread");
const profile = (page) => titled(page, "Profile");
const github = (page) => titled(page, "GitHub");
const side = (page) => page.locator("[data-panel-workspace]");
const close = (sheet) =>
  sheet.getByRole("button", { name: "Close", exact: true }).first();
const composer = (page) =>
  page.getByRole("textbox", { name: "Message #Alpha", exact: true });
const reply = (scope) =>
  scope.getByRole("textbox", { name: "Reply to thread", exact: true });
// The visit's target, as the browser history entry records it.
const address = (page) =>
  page.evaluate(() => history.state.buzzNavigationV1.entry.target);
const avatar = (scope) =>
  scope.getByRole("button", { name: /^View .+ profile$/ }).first();
// A point of the conversation left of the sheets over it, clear of them all.
const background = async (page) => {
  const pane = await page
    .getByRole("article", { name: "Conversation", exact: true })
    .boundingBox();
  const sheet = await sheets(page).first().boundingBox();
  return [(pane.x + sheet.x) / 2, pane.y + pane.height / 2];
};

test.describe("Side panel", () => {
  test.use({ threadPlacement: "side" });

  test("a profile and a pull request still open as tabs", async ({
    page,
    app,
  }) => {
    await routePull(page);
    await open(page, app);
    app.append("primary", "alpha", `Review ${pull}`);
    await activate(pullLink(page));
    await expect(
      pullHeading(page.getByRole("complementary", { name: "GitHub" })),
    ).toBeVisible();
    await expect(sheets(page)).toHaveCount(0);
    await clickRow(page, avatar(page.locator("[data-channel-timeline]")));
    await expect(
      page.getByRole("complementary", { name: "Profile", exact: true }),
    ).toBeVisible();
    await expect(sheets(page)).toHaveCount(0);
  });
});

test.describe("Inline", () => {
  test.use({ threadPlacement: "inline" });

  test("a thread from the sidebar's preview opens inline in its channel, and a link to it in another channel over that one", async ({
    page,
    app,
  }) => {
    await routePull(page);
    await open(page, app);
    const [root] = roots(app);
    const reply = app.append(
      "primary",
      "alpha",
      "Linked reply",
      true,
      false,
      root.id,
    );
    await page.locator('button[data-channel-id="beta"]').click();
    await expect(
      page.getByRole("textbox", { name: "Message #Beta", exact: true }),
    ).toBeVisible();
    // The sidebar's unread-thread preview goes to the thread's channel with
    // the thread inline, not a tab.
    await page.locator('button[data-channel-id="alpha"]').hover();
    await page
      .getByRole("dialog", { name: "Activity in Alpha" })
      .getByRole("region", { name: "Unread threads" })
      .getByRole("button", { name: /^Open unread thread/ })
      .first()
      .click();
    await expect(thread(page)).toBeVisible();
    expect(await address(page)).toMatchObject({ channelId: "alpha" });
    expect((await address(page)).inline).toMatch(/^[a-f0-9]{64}$/);
    expect(await address(page)).not.toHaveProperty("threadRootId");
    await expect(side(page).getByRole("tab")).toHaveCount(0);
    await close(thread(page)).click();
    await expect(thread(page)).toHaveCount(0);
    // A link in another channel to a reply in that thread, as the app copies
    // one, opens the thread over the channel the reader is in.
    await page.locator('button[data-channel-id="beta"]').click();
    const beta = page.getByRole("textbox", {
      name: "Message #Beta",
      exact: true,
    });
    const message = app.append(
      "primary",
      "beta",
      `See <buzz://message?channel=alpha&id=${reply.id}&thread=${root.id}>`,
    );
    const link = page
      .locator(`[data-channel-timeline] [data-message-id="${message.id}"]`)
      .getByRole("link", { name: /Alpha$/ });
    const channel = thread(page).getByRole("button", {
      name: "#Alpha",
      exact: true,
    });
    await activate(link);
    await expect(thread(page).getByText("Linked reply")).toBeVisible();
    await expect
      .poll(() => address(page))
      .toMatchObject({
        channelId: "beta",
        inline: root.id,
        inlineMessage: reply.id,
        inlineChannel: "alpha",
      });
    await expect(channel).toBeVisible();
    await expect(side(page).getByRole("tab")).toHaveCount(0);
    // Close leaves the reader where they were, on the link they followed.
    await close(thread(page)).click();
    await expect(thread(page)).toHaveCount(0);
    await expect(beta).toBeVisible();
    expect(await address(page)).toMatchObject({ channelId: "beta" });
    expect(await address(page)).not.toHaveProperty("inline");
    expect(await address(page)).not.toHaveProperty("inlineChannel");
    await expect(link).toBeFocused();
    // The thread's channel button goes there with the sheet closed: the
    // channel shows the thread's root, for the reader to open it there.
    await activate(link);
    await channel.click();
    await expect(composer(page)).toBeVisible();
    await expect(thread(page)).toHaveCount(0);
    await expect(rootRow(page, root)).toBeInViewport();
    await expect(rootRow(page, root)).toBeFocused();
    expect(await address(page)).toMatchObject(inChannel(root));
    for (const gone of ["inline", "inlineChannel", "threadRootId"])
      expect(await address(page)).not.toHaveProperty(gone);
    await expect(side(page).getByRole("tab")).toHaveCount(0);
    // Back returns to the first channel, its sheet still open.
    await page.goBack();
    await expect(channel).toBeVisible();
    await expect(thread(page).getByText("Linked reply")).toBeVisible();
    expect(await address(page)).toMatchObject({
      channelId: "beta",
      inlineChannel: "alpha",
    });
    // A pull request followed in the linked thread reads over it, and moves
    // to the side of the channel the reader is in, never the thread's.
    const tab = page.getByRole("complementary", { name: "GitHub" });
    app.append("primary", "alpha", `Review ${pull}`, true, false, root.id);
    // The restored thread ends its reveal with focus on the reply it was
    // opened at.
    const opened = thread(page).locator(`[data-message-id="${reply.id}"]`);
    await expect(opened).toBeFocused();
    await activate(pullLink(thread(page)));
    await expect(pullHeading(github(page))).toBeVisible();
    expect(await address(page)).toMatchObject({
      channelId: "beta",
      inlineChannel: "alpha",
      layer: { target: pull, channelId: "alpha", rootId: root.id },
    });
    await github(page)
      .getByRole("button", { name: "Move to side panel", exact: true })
      .click();
    await expect(pullHeading(tab)).toBeVisible();
    await expect(sheets(page)).toHaveCount(0);
    await expect(beta).toBeVisible();
    // Its address is this channel's, and names the thread it acts in.
    const moved = {
      channelId: "beta",
      detail: { target: pull, rootId: root.id, channelId: "alpha" },
    };
    expect(await address(page)).toMatchObject(moved);
    // Back is the linked thread again, the tab still beside it. The same
    // link there selects the tab, beside the reader's channel as before.
    await page.goBack();
    await expect(channel).toBeVisible();
    await expect(opened).toBeFocused();
    await activate(pullLink(thread(page)));
    await expect(pullHeading(tab)).toBeVisible();
    await expect(github(page)).toHaveCount(0);
    await expect(beta).toBeVisible();
    expect(await address(page)).toMatchObject(moved);
    // A reload restores the tab from that address, in this channel.
    await page.reload();
    await expect(pullHeading(tab)).toBeVisible();
    await expect(beta).toBeVisible();
    expect(await address(page)).toMatchObject(moved);
    // Moved to the side panel, the linked thread's tab names its channel
    // too. That button goes there as the sheet's does: the root is shown and
    // no thread is opened, over the channel or beside it. The tab stays
    // beside the channel it was opened in, as when the reader leaves that
    // channel from the sidebar. The reload ends with focus on the restored
    // tab; the link is chosen only once that focus has landed.
    await expect(side(page).getByRole("tab")).toBeFocused();
    await activate(link);
    await thread(page)
      .getByRole("button", { name: "Move to side panel", exact: true })
      .click();
    const threadTab = side(page).locator(
      `[role="tab"][data-tab-value="thread:alpha:${root.id}"]`,
    );
    const tabChannel = side(page).getByRole("button", {
      name: "#Alpha",
      exact: true,
    });
    await expect(threadTab).toHaveAttribute("aria-selected", "true");
    await expect(sheets(page)).toHaveCount(0);
    await tabChannel.click();
    await expect(composer(page)).toBeVisible();
    await expect(rootRow(page, root)).toBeInViewport();
    await expect(rootRow(page, root)).toBeFocused();
    await expect(sheets(page)).toHaveCount(0);
    expect(await address(page)).toMatchObject(inChannel(root));
    for (const gone of ["inline", "threadRootId"])
      expect(await address(page)).not.toHaveProperty(gone);
    await expect(side(page).getByRole("tab")).toHaveCount(0);
    // Back is the first channel, the tab beside it under its channel's name.
    await page.goBack();
    await expect(beta).toBeVisible();
    await expect(tabChannel).toBeVisible();
    await expect(threadTab).toHaveAttribute("aria-selected", "true");
    await expect(sheets(page)).toHaveCount(0);
    // The channel's message box takes focus, as on any return to a channel.
    // The tab is as it was left: it reveals nothing again, so it asks for no
    // focus.
    await expect(beta).toBeFocused();
  });

  test("a bare link here to a reply opens its thread inline at that reply, from a click or Open link", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const [root] = roots(app);
    const [linked] = Array.from({ length: 30 }, () =>
      app.reply(root.id, false, false),
    );
    // The link names only the reply, as a forwarded message's does. Its
    // thread opens inline, and the address names the root read from it.
    const message = app.append(
      "primary",
      "alpha",
      `See <buzz://message?channel=alpha&id=${linked.id}>`,
    );
    const link = page
      .locator(`[data-channel-timeline] [data-message-id="${message.id}"]`)
      .getByRole("link", { name: /Alpha$/ });
    await activate(link);
    await expect
      .poll(() => address(page))
      .toMatchObject({ inline: root.id, inlineMessage: linked.id });
    const row = thread(page).locator(`[data-message-id="${linked.id}"]`);
    await expect(row).toBeInViewport();
    await expect(side(page).getByRole("tab")).toHaveCount(0);
    await page.reload();
    await expect(row).toBeInViewport();
    // The reply goes with the thread that named it, so the sheet closes.
    await close(thread(page)).click();
    await expect(thread(page)).toHaveCount(0);
    expect(await address(page)).not.toHaveProperty("inline");
    expect(await address(page)).not.toHaveProperty("inlineMessage");
    // Open link from the link's menu follows the setting as a click does.
    await link.focus();
    await link.press("Shift+F10");
    await page
      .getByRole("menuitem", { name: "Open link", exact: true })
      .click();
    await expect(row).toBeInViewport();
    await expect(side(page).getByRole("tab")).toHaveCount(0);
    // Once the thread has a tab, the link selects that tab instead.
    await thread(page)
      .getByRole("button", { name: "Move to side panel", exact: true })
      .click();
    const tab = side(page).locator(
      `[role="tab"][data-tab-value="thread:alpha:${root.id}"]`,
    );
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await activate(link);
    await expect
      .poll(() => address(page))
      .toMatchObject({ messageId: linked.id, threadRootId: root.id });
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(side(page).getByRole("tab")).toHaveCount(1);
    await expect(thread(page)).toHaveCount(0);
    // The tab reveals the reply a moment after it shows; the next link is
    // chosen only once that focus has landed.
    await expect(
      side(page).locator(`[data-message-id="${linked.id}"]`),
    ).toBeFocused();
    // A link to a message that's gone says so inline, too.
    const gone = app.append(
      "primary",
      "alpha",
      `See <buzz://message?channel=alpha&id=${"f".repeat(64)}>`,
    );
    await activate(
      page
        .locator(`[data-channel-timeline] [data-message-id="${gone.id}"]`)
        .getByRole("link", { name: /Alpha$/ }),
    );
    await expect(
      thread(page).getByText("This message isn’t available."),
    ).toBeVisible();
    await expect(side(page).getByRole("tab")).toHaveCount(1);
  });

  test("a thread link in a side-pane thread opens beside it; the same link in the conversation opens inline", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const [root, other] = roots(app);
    const tab = (row) =>
      side(page).locator(
        `[role="tab"][data-tab-value="thread:alpha:${row.id}"]`,
      );
    // A thread in the side pane, with the conversation still in the main one.
    await clickRow(page, viewThread(page, root));
    await thread(page)
      .getByRole("button", { name: "Move to side panel", exact: true })
      .click();
    await expect(tab(root)).toHaveAttribute("aria-selected", "true");
    await expect(thread(page)).toHaveCount(0);
    const linked = app.append(
      "primary",
      "alpha",
      "Linked reply",
      true,
      false,
      other.id,
    );
    const link = `See <buzz://message?channel=alpha&id=${linked.id}&thread=${other.id}>`;
    const inChannel = app.append("primary", "alpha", link);
    const inThread = app.append("primary", "alpha", link, true, false, root.id);
    const linkIn = (scope, message) =>
      scope
        .locator(`[data-message-id="${message.id}"]`)
        .getByRole("link", { name: /Alpha$/ });
    // From the conversation, the link's thread still opens over the composer,
    // with a thread open beside it.
    await activate(linkIn(page.locator("[data-channel-timeline]"), inChannel));
    await expect(thread(page).getByText("Linked reply")).toBeVisible();
    await expect
      .poll(() => address(page))
      .toMatchObject({ channelId: "alpha", inline: other.id });
    await expect(side(page).getByRole("tab")).toHaveCount(1);
    await close(thread(page)).click();
    await expect(thread(page)).toHaveCount(0);
    // Each opening and closing here hands focus on a moment after it shows.
    // The next link is chosen only once that has landed, so it cannot fall
    // between focusing the link and pressing it.
    await expect(
      linkIn(page.locator("[data-channel-timeline]"), inChannel),
    ).toBeFocused();
    // From the side-pane thread, it opens as a tab beside that thread, at the
    // linked reply: the conversation takes no sheet, and the address names
    // the thread's tab.
    const revealed = side(page).locator(`[data-message-id="${linked.id}"]`);
    await activate(linkIn(side(page), inThread));
    await expect(tab(other)).toHaveAttribute("aria-selected", "true");
    await expect(revealed).toBeFocused();
    await expect(thread(page)).toHaveCount(0);
    await expect(side(page).getByRole("tab")).toHaveCount(2);
    await expect
      .poll(() => address(page))
      .toMatchObject({ channelId: "alpha", threadRootId: other.id });
    expect(await address(page)).not.toHaveProperty("inline");
    // The thread has its tab now. Its link in the conversation names the
    // visit already on screen, and leaves that tab showing.
    await activate(linkIn(page.locator("[data-channel-timeline]"), inChannel));
    await expect(revealed).toBeFocused();
    await expect(composer(page)).toBeVisible();
    await expect(tab(other)).toHaveAttribute("aria-selected", "true");
    await expect(thread(page)).toHaveCount(0);
    // And from another tab, the same link brings it back.
    await tab(root).click();
    await expect(tab(root)).toHaveAttribute("aria-selected", "true");
    await expect(reply(side(page))).toBeFocused();
    await activate(linkIn(page.locator("[data-channel-timeline]"), inChannel));
    await expect(tab(other)).toHaveAttribute("aria-selected", "true");
    await expect(thread(page)).toHaveCount(0);
    // Back and Forward switch the pane's tabs, as for any thread tab.
    await page.goBack();
    await expect(tab(root)).toHaveAttribute("aria-selected", "true");
    await expect(thread(page)).toHaveCount(0);
    await page.goForward();
    await expect(tab(other)).toHaveAttribute("aria-selected", "true");
    await expect(thread(page)).toHaveCount(0);
  });

  test("a thread link in a side-pane thread leaves the thread open over the conversation as it is", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const [root, other] = roots(app);
    const tab = (row) =>
      side(page).locator(
        `[role="tab"][data-tab-value="thread:alpha:${row.id}"]`,
      );
    await clickRow(page, viewThread(page, root));
    await thread(page)
      .getByRole("button", { name: "Move to side panel", exact: true })
      .click();
    await expect(tab(root)).toHaveAttribute("aria-selected", "true");
    // A third thread, linked from the thread in the side pane.
    const third = app.append("primary", "alpha", "Third root");
    const linked = app.append(
      "primary",
      "alpha",
      "Linked reply",
      true,
      false,
      third.id,
    );
    const inThread = app.append(
      "primary",
      "alpha",
      `See <buzz://message?channel=alpha&id=${linked.id}&thread=${third.id}>`,
      true,
      false,
      root.id,
    );
    const sideLink = side(page)
      .locator(`[data-message-id="${inThread.id}"]`)
      .getByRole("link", { name: /Alpha$/ });
    // The conversation has its own thread open over the composer. The sheet
    // takes focus to its reply box a moment after it shows; the link is
    // chosen once it has.
    await clickRow(page, viewThread(page, other));
    await expect(reply(thread(page))).toBeFocused();
    // The side link opens its tab, and the sheet stays where it was.
    await activate(sideLink);
    await expect(tab(third)).toHaveAttribute("aria-selected", "true");
    await expect(side(page).getByText("Linked reply")).toBeVisible();
    await expect(thread(page)).toBeVisible();
    await expect
      .poll(() => address(page))
      .toMatchObject({ threadRootId: third.id, inline: other.id });
    // Closing that tab is the side pane's business too.
    await tab(third).hover();
    await side(page)
      .getByRole("button", { name: /^Close .*tab/ })
      .last()
      .click();
    await expect(tab(third)).toHaveCount(0);
    await expect(thread(page)).toBeVisible();
    // The sheet still closes on its own, leaving the side pane's tab.
    await close(thread(page)).click();
    await expect(thread(page)).toHaveCount(0);
    await expect(tab(root)).toHaveAttribute("aria-selected", "true");
    // A reload keeps both where the address has them: the sheet's thread is
    // not replaced by the tab's.
    await clickRow(page, viewThread(page, other));
    await expect(reply(thread(page))).toBeFocused();
    await activate(sideLink);
    await expect(tab(third)).toHaveAttribute("aria-selected", "true");
    await expect
      .poll(() => address(page))
      .toMatchObject({ threadRootId: third.id, inline: other.id });
    await page.reload();
    await expect(tab(third)).toHaveAttribute("aria-selected", "true");
    await expect(thread(page).getByText(other.content)).toBeVisible();
    expect(await address(page)).toMatchObject({
      threadRootId: third.id,
      inline: other.id,
    });
  });

  test("an empty Pinned panel opens from channel actions", async ({
    page,
    app,
  }) => {
    await open(page, app);
    const pin = page.getByRole("button", {
      name: "Pinned messages",
      exact: true,
    });
    await expect(pin).toHaveCount(0);
    await page
      .getByRole("button", { name: "Channel actions", exact: true })
      .click();
    await page
      .getByRole("menuitem", { name: "View pinned messages", exact: true })
      .click();
    await expect(pin).toHaveAttribute("aria-expanded", "true");
    const tab = side(page).getByRole("tab", { name: "Pinned", exact: true });
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await tab.hover();
    await side(page).getByRole("button", { name: "Close Pinned tab" }).click();
    await expect(pin).toHaveCount(0);
  });

  test("a pinned reply opens from the Pinned panel without pin writes", async ({
    page,
    app,
  }) => {
    await page.route("**/api/relay/primary/session", async (route) => {
      const response = await route.fetch();
      const session = await response.json();
      await route.fulfill({
        response,
        json: {
          ...session,
          writeKinds: session.writeKinds.filter(
            (kind) => kind !== 40010 && kind !== 40011,
          ),
        },
      });
    });
    const own = app.append(
      "primary",
      "alpha",
      "Pinned launch checklist",
      false,
    );
    // The relay's pin list names a reply from the seeded history.
    const reply = () =>
      app.histories
        .get("primary/alpha")
        .find((row) => row.content === "Broadcast reply");
    await page.route("**/api/relay/primary/query", async (route) => {
      const filters = route.request().postDataJSON();
      if (!filters.every((filter) => filter.kinds?.includes(30623)))
        return route.continue();
      return route.fulfill({
        json: [
          app.signRelay({
            kind: 30623,
            content: "",
            tags: [
              ["d", "alpha"],
              ["h", "alpha"],
              ["e", reply().id],
              ["e", own.id],
            ],
            created_at: Math.floor(Date.now() / 1000),
          }),
        ],
      });
    });
    await open(page, app);
    const ownRow = page.locator(`[data-message-id="${own.id}"]`);
    await ownRow.getByText("Pinned launch checklist").hover();
    await ownRow.getByRole("button", { name: "View pinned messages" }).click();
    await expect(
      side(page).getByRole("list", { name: "Pinned messages" }),
    ).toBeVisible();
    await expect(
      side(page).getByRole("button", { name: /^Unpin message/ }),
    ).toHaveCount(0);
    // The panel sits in the side pane, so the thread opens there.
    await page
      .getByRole("list", { name: "Pinned messages" })
      .getByRole("button")
      .first()
      .click();
    await expect(
      side(page).getByRole("tab", { selected: true }),
    ).toHaveAttribute("data-tab-value", /^thread:alpha:/);
    await expect(side(page).getByText("Broadcast reply")).toBeVisible();
    await side(page)
      .getByRole("button", { name: "View pinned messages", exact: true })
      .click();
    await expect(
      side(page).getByRole("tab", { name: "Pinned", selected: true }),
    ).toBeVisible();
    await expect(sheets(page)).toHaveCount(0);
  });

  // A panel in the side column hands a link to its host, as a Huddle's
  // discussion does; a Huddle itself needs the desktop host.
  test.extend({ companionFixture: true })(
    "a thread link from a panel in the side column opens its thread as a tab",
    async ({ page, app }) => {
      await page.addInitScript(() => {
        localStorage.setItem(
          "buzzodz.plugins.v1",
          JSON.stringify({
            version: 2,
            enabled: { "fixture.side-panel": true },
          }),
        );
      });
      await open(page, app);
      const [root] = roots(app);
      const linked = app.append(
        "primary",
        "alpha",
        "Linked reply",
        true,
        false,
        root.id,
      );
      await page
        .getByRole("button", { name: "Toggle side panel fixture", exact: true })
        .click();
      const link = page
        .getByRole("region", { name: "Side fixture panel", exact: true })
        .getByRole("textbox", { name: "Link to open from the panel" });
      await link.fill(
        `buzz://message?channel=alpha&id=${linked.id}&thread=${root.id}`,
      );
      await link.press("Enter");
      await expect(
        side(page).locator(
          `[role="tab"][data-tab-value="thread:alpha:${root.id}"]`,
        ),
      ).toHaveAttribute("aria-selected", "true");
      await expect(sheets(page)).toHaveCount(0);
    },
  );

  test.describe("Activity", () => {
    test.use({
      threadUnreadMentions: true,
      historyCounts: { alpha: 2, beta: 1 },
    });

    test("a thread tab's channel button opens the channel at the thread's root, with no thread over it", async ({
      page,
      app,
    }) => {
      await open(page, app);
      const root = roots(app).find((row) => row.content === "Thread root 1");
      // The root row's thread summary says whether the thread is unread.
      const summary = page.locator(
        `[data-channel-timeline] [data-message-id="${root.id}"] [data-thread-summary]`,
      );
      await expect(summary).toHaveAttribute("aria-label", /unread/);
      await clickRow(page, viewThread(page, root));
      await expect(thread(page)).toBeVisible();
      // Read here, the thread's Activity row opens its tab at its reply.
      await expect(summary).not.toHaveAttribute("aria-label", /unread/);
      await openPage(page, "Activity");
      const inbox = page.getByRole("region", { name: "Activity", exact: true });
      await expect(inbox.getByText("Checking recent activity…")).toHaveCount(0);
      const item = inbox.locator(`[data-inbox-row="alpha:${root.id}"]`);
      await expect(item).not.toHaveAttribute("data-unread", "true");
      await item.getByRole("button", { name: /^Open / }).click();
      const channel = side(inbox).getByRole("button", {
        name: "#Alpha",
        exact: true,
      });
      await channel.click();
      // The channel shows the root the thread hangs from, and no thread.
      await expect(composer(page)).toBeVisible();
      await expect(rootRow(page, root)).toBeInViewport();
      await expect(rootRow(page, root)).toBeFocused();
      await expect(sheets(page)).toHaveCount(0);
      expect(await address(page)).toMatchObject(inChannel(root));
      for (const gone of ["inline", "threadRootId"])
        expect(await address(page)).not.toHaveProperty(gone);
      await expect(side(page).getByRole("tab")).toHaveCount(0);
      // Back is Activity, the thread's tab as it was left. Forward, and a
      // reload there, are the channel at the root again, the thread still
      // closed.
      await page.goBack();
      await expect(inbox).toBeVisible();
      await expect(channel).toBeVisible();
      await page.goForward();
      for (const reload of [false, true]) {
        if (reload) await page.reload();
        await expect(composer(page)).toBeVisible();
        await expect(rootRow(page, root)).toBeInViewport();
        await expect(sheets(page)).toHaveCount(0);
        expect(await address(page)).toMatchObject(inChannel(root));
      }
    });
  });

  test.describe("Membership", () => {
    test.use({
      membershipActivity: true,
      readState: false,
      threadUnread: false,
      historyCounts: { alpha: 1, beta: 1 },
    });

    test("a name in a membership notice opens its profile over the conversation", async ({
      page,
      app,
    }) => {
      await open(page, app);
      await page
        .locator("[data-membership-row]")
        .getByRole("button", { name: "View Pinky profile" })
        .click();
      await expect(profile(page)).toContainText("Pinky");
      expect((await address(page)).layer).toMatchObject({
        target: expect.stringMatching(/^nostr:/),
      });
      await expect(side(page).getByRole("tab")).toHaveCount(0);
    });
  });

  test("a pull request and a profile open inline and can move to the side panel", async ({
    page,
    app,
  }) => {
    const endOfDescription = "End of the pull request description";
    await routePull(
      page,
      `${"Read-only fixture content.\n\n".repeat(60)}${endOfDescription}`,
    );
    await open(page, app);
    await settle(page);
    app.append("primary", "alpha", `Review ${pull}`);
    await composer(page).fill("Still typing this");
    await activate(pullLink(page));
    await expect(pullHeading(github(page))).toBeVisible();
    await expect(side(page).getByRole("tab")).toHaveCount(0);
    // A panel takes the full height over the composer it covers.
    const [sheet, pane] = [
      await github(page).boundingBox(),
      await page
        .getByRole("article", { name: "Conversation", exact: true })
        .boundingBox(),
    ];
    expect(sheet.height).toBeGreaterThan(pane.height * 0.7);
    // The conversation's own dialog: no view root.
    expect((await address(page)).layer).toMatchObject({ target: pull });
    expect((await address(page)).layer.rootId).toBeUndefined();
    await github(page).getByText(endOfDescription).scrollIntoViewIfNeeded();
    const moveToSidePanel = github(page).getByRole("button", {
      name: "Move to side panel",
      exact: true,
    });
    await expect(moveToSidePanel).toBeInViewport();
    await expect(
      github(page).locator("header").getByText("GitHub", { exact: true }),
    ).toBeInViewport();
    // Back and Forward walk it as a dialog; reload restores it.
    await page.goBack();
    await expect(github(page)).toHaveCount(0);
    await page.goForward();
    await expect(pullHeading(github(page))).toBeVisible();
    await page.reload();
    await expect(pullHeading(github(page))).toBeVisible();
    // The reload starts from the cached session. The live one rebuilds the
    // composer and the sheet docked in it, so wait for the live composer.
    await expect(
      page.getByRole("textbox", {
        name: "Message #Alpha",
        exact: true,
        includeHidden: true,
      }),
    ).toBeEditable();
    // The layer closes and its tab opens. The draft stays.
    await moveToSidePanel.click();
    await expect(github(page)).toHaveCount(0);
    await expect(
      pullHeading(page.getByRole("complementary", { name: "GitHub" })),
    ).toBeVisible();
    await expect(composer(page)).toHaveText("Still typing this");
    expect((await address(page)).layer).toBeUndefined();
    // With its tab open, the link focuses that tab instead of a dialog.
    await activate(pullLink(page));
    await expect(github(page)).toHaveCount(0);
    await expect(side(page).getByRole("tab")).toHaveCount(1);
    // A profile from an avatar opens over the conversation; X closes it.
    await clickRow(page, avatar(page.locator("[data-channel-timeline]")));
    await expect(profile(page)).toBeVisible();
    await expect(side(page).getByRole("tab")).toHaveCount(1);
    await close(profile(page)).click();
    await expect(profile(page)).toHaveCount(0);
    await expect(composer(page)).toHaveText("Still typing this");
  });

  test("thread → profile → pull request: Back walks them, reload restores, X or a press around them closes the top", async ({
    page,
    app,
  }) => {
    await routePull(page);
    await open(page, app);
    await settle(page);
    const [root] = roots(app);
    app.append("primary", "alpha", `Review ${pull}`, true, false, root.id);
    await clickRow(page, viewThread(page, root));
    // The thread is drawn, and its reply box focused, once it has read.
    await expect(
      thread(page).getByRole("textbox", {
        name: "Reply to thread",
        exact: true,
      }),
    ).toBeFocused();
    const threadVisit = await address(page);
    // The profile reads over the thread's reply box without exposing the
    // channel and replaying the thread's opening.
    const visibleThread = await thread(page).elementHandle();
    try {
      await avatar(thread(page)).click();
      await expect(profile(page)).toBeVisible();
      expect(
        await visibleThread.evaluate((element) => element.isConnected),
      ).toBe(true);
    } finally {
      await visibleThread.dispose();
    }
    expect((await address(page)).layer).toMatchObject({ rootId: root.id });
    await expect(thread(page)).toHaveAttribute("data-tall", "true");
    // From the mounted thread, the pull request replaces the profile.
    await activate(pullLink(thread(page)));
    await expect(pullHeading(github(page))).toBeVisible();
    await expect(github(page)).toBeFocused();
    await expect(profile(page)).toHaveCount(0);
    await expect(thread(page)).toBeVisible();
    await page.reload();
    await expect(pullHeading(github(page))).toBeVisible();
    await expect(thread(page)).toBeVisible();
    await page.goBack();
    await expect(profile(page)).toBeVisible();
    await expect(github(page)).toHaveCount(0);
    await page.goBack();
    await expect(profile(page)).toHaveCount(0);
    await expect(thread(page)).toBeVisible();
    await expect(thread(page)).not.toHaveAttribute("data-tall", "true");
    expect(await address(page)).toEqual(threadVisit);
    await page.goBack();
    await expect(thread(page)).toHaveCount(0);
    await page.goForward();
    await page.goForward();
    await page.goForward();
    await expect(pullHeading(github(page))).toBeVisible();
    // The restored thread takes focus when it finishes revealing. Let it
    // settle before activating the top sheet's Close control.
    await expect(thread(page)).toHaveAttribute("data-revealed", "");
    await activate(close(github(page)));
    await expect(github(page)).toHaveCount(0);
    await expect(thread(page)).toBeVisible();
    expect((await address(page)).layer).toBeUndefined();
    // Escape closes only the top layer too.
    await avatar(thread(page)).click();
    await expect(profile(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(profile(page)).toHaveCount(0);
    await expect(thread(page)).toBeVisible();
    expect((await address(page)).layer).toBeUndefined();
    // The closing Profile leaves the accessibility tree before it unmounts.
    // The remaining dialog can restore focus on the next animation frame.
    await expect(sheets(page)).toHaveCount(1);
    await frames(page);
    // A press in the top sheet closes nothing; each press on the conversation
    // around the sheets closes the top one.
    await activate(pullLink(thread(page)));
    await pullHeading(github(page)).click();
    await expect(github(page)).toBeVisible();
    await page.mouse.click(...(await background(page)));
    await expect(github(page)).toHaveCount(0);
    await expect(thread(page)).toBeVisible();
    expect((await address(page)).layer).toBeUndefined();
    await page.mouse.click(...(await background(page)));
    await expect(thread(page)).toHaveCount(0);
    await expect(side(page).getByRole("tab")).toHaveCount(0);
  });

  test("opening a profile keeps the thread mounted in a joined hidden channel", async ({
    page,
    app,
  }) => {
    app.hideChannel("alpha");
    await page.goto(app.origin);
    await openPage(page, "Messages");
    await page.locator('button[data-channel-id="beta"]').click();
    const link = app.append(
      "primary",
      "beta",
      "[Hidden Alpha](buzz://channel/alpha)",
    );
    await activate(
      page.locator(`[data-message-id="${link.id}"]`).getByRole("link"),
    );
    await expect(composer(page)).toBeVisible();
    await expect(page.locator('button[data-channel-id="alpha"]')).toHaveCount(
      0,
    );
    const [root] = roots(app);
    await clickRow(page, viewThread(page, root));
    await expect(thread(page)).toBeVisible();
    const visibleThread = await thread(page).elementHandle();
    try {
      await clickRow(page, avatar(thread(page)));
      await expect(profile(page)).toBeVisible();
      expect(
        await visibleThread.evaluate((element) => element.isConnected),
      ).toBe(true);
    } finally {
      await visibleThread.dispose();
    }
  });
});

test.describe("Inline Canvas", () => {
  test.use({
    threadPlacement: "inline",
    channelWriteKinds: [9, 9007, 40100],
  });

  test("Canvas opens inline and keeps its draft when moved to the side pane", async ({
    page,
    app,
  }) => {
    const [root] = roots(app);
    const reply = app.append(
      "primary",
      "alpha",
      "Linked reply",
      false,
      false,
      root.id,
    );
    let canvas = app.sign({
      kind: 40100,
      content: `[The thread](buzz://message?channel=alpha&id=${reply.id}&thread=${root.id})`,
      tags: [["h", "alpha"]],
      created_at: 1700000000,
    });
    await page.route("**/api/relay/primary/query", async (route) => {
      const filters = route.request().postDataJSON();
      if (!filters.every((filter) => filter.kinds?.includes(40100)))
        return route.continue();
      return route.fulfill({
        json: filters.some((filter) => filter["#h"]?.includes("alpha"))
          ? [canvas]
          : [],
      });
    });
    await open(page, app);
    const canvasButton = page.getByRole("button", {
      name: "View canvas",
      exact: true,
    });
    await canvasButton.click();
    const sheet = titled(page, "Canvas");
    await expect(canvasButton).toHaveAttribute("aria-expanded", "true");
    await expect(sheet.getByRole("link", { name: "The thread" })).toBeVisible();
    await chooseCanvasMode(sheet, "Editing");
    const formatting = sheet.getByRole("group", {
      name: "Document formatting",
    });
    await expect(formatting).toBeVisible();
    await expect(
      sheet.getByRole("button", { name: "Save Canvas" }),
    ).toHaveCount(0);
    const formatted = sheet.getByRole("textbox", { name: "Canvas body" });
    await formatted.fill("Local draft");
    await formatted.evaluate((element) => {
      const selection = element.ownerDocument.getSelection();
      selection.selectAllChildren(element);
    });
    await sheet.getByRole("button", { name: "Bold", exact: true }).click();
    await expect(formatted.locator("strong")).toHaveText("Local draft");
    const save = formatting.getByRole("button", { name: "Save Canvas" });
    await expect(save).toBeEnabled();
    await expect(save).toHaveText("Save");
    await sheet.getByRole("button", { name: "Move to side panel" }).click();
    await expect(
      side(page).getByRole("region", { name: "Channel Canvas", exact: true }),
    ).toBeVisible();
    await expect(side(page).getByRole("tab", { name: "Canvas" })).toBeVisible();
    await expect(sheets(page)).toHaveCount(0);
    await chooseCanvasMode(side(page), "Editing");
    await expect(
      side(page)
        .getByRole("textbox", { name: "Canvas body" })
        .locator("strong"),
    ).toHaveText("Local draft");
    const longPaste = `${"text ".repeat(20_000)}end of pasted draft`;
    await side(page)
      .getByRole("textbox", { name: "Canvas body" })
      .evaluate((field, text) => {
        field.focus();
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", text);
        field.dispatchEvent(
          new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData,
          }),
        );
      }, longPaste);
    const source = side(page).getByRole("textbox", { name: "Canvas Markdown" });
    await expect
      .poll(async () => (await source.inputValue()).includes(longPaste))
      .toBe(true);
    await expect(source).toHaveValue(/Local draft/);
    await expect(source).toBeFocused();
    await expect(
      page.getByText(
        /Switched to Markdown source because this Canvas is too long/,
      ),
    ).toBeVisible();
    await chooseCanvasMode(side(page), "Viewing");
    // The Canvas sits in the side pane, so its thread link opens there.
    await side(page)
      .getByRole("region", { name: "Channel Canvas", exact: true })
      .getByRole("link")
      .click();
    await expect(
      side(page).locator(
        `[role="tab"][data-tab-value="thread:alpha:${root.id}"]`,
      ),
    ).toHaveAttribute("aria-selected", "true");
    await expect(side(page).getByText("Linked reply")).toBeVisible();
    await expect(side(page).getByRole("tab", { name: "Canvas" })).toBeVisible();
    await expect(sheets(page)).toHaveCount(0);

    await side(page).getByRole("button", { name: "Close Canvas tab" }).click();

    // A newer, empty revision removes the shortcut even when history remains.
    canvas = app.sign({
      kind: 40100,
      content: "",
      tags: [["h", "alpha"]],
      created_at: canvas.created_at + 1,
    });
    app.relay.publish("primary", canvas);
    await expect(canvasButton).toHaveCount(0);
    await page
      .getByRole("button", { name: "Channel actions", exact: true })
      .click();
    await page
      .getByRole("menuitem", { name: "View canvas", exact: true })
      .click();
    await expect(canvasButton).toHaveAttribute("aria-expanded", "true");
    await expect(sheet).toBeVisible();
    await canvasButton.focus();
    await page.keyboard.press("Enter");
    await expect(sheet).toHaveCount(0);
    await expect(canvasButton).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Channel actions", exact: true }),
    ).toBeFocused();
  });
});
