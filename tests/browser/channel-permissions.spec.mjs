import { openCanvasSource } from "./canvas-controls.mjs";
import { fileURLToPath } from "node:url";
import { test, expect } from "./fixture.mjs";
import { openPage } from "./navigation.mjs";
import { hoverMessage } from "./message-actions.mjs";

test.use({
  productionBroker: true,
  channelLifecycle: true,
  lifecycleRole: "guest",
  channelWriteKinds: [9, 9007, 40010, 40100],
  historyCounts: { alpha: 1, beta: 1 },
  // Follow taps need the complete read-state snapshot (NIP-RS startup gate).
  readState: true,
});

const readerChannelId = "11111111-1111-4111-8111-111111111111";
const permalink = (app, messageId) =>
  `${app.origin}/#buzz=${encodeURIComponent(
    JSON.stringify({
      version: 1,
      kind: "conversation",
      channelId: readerChannelId,
      messageId,
      scope: { viewer: app.viewer, communityOrigin: "https://primary.example" },
    }),
  )}`;

async function readPermalink(page, app, messageId, joined = false) {
  await page.goto(permalink(app, messageId));
  const thread = page.getByRole("region", {
    name: "Thread messages",
    exact: true,
  });
  const row = thread.locator(`[data-message-id="${messageId}"]`);
  await expect(row).toBeVisible();
  await expect(
    thread.locator(`[data-message-id="${app.exact.root.id}"]`),
  ).toBeVisible();
  await expect(
    thread.locator(`[data-message-id="${app.exact.replies[1].id}"]`),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Read-only channel" }).last(),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Join", exact: true }),
  ).toHaveCount(joined ? 0 : 2);
  await expect(page.locator('[contenteditable="true"]')).toHaveCount(0);
  // Opening the actual message menu settles the deferred message actions.
  await hoverMessage(row);
  await row
    .getByRole("button", { name: "More message actions", exact: true })
    .click();
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "React", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /^(React|Add reaction)/ }),
  ).toHaveCount(0);
  const readAction = page.getByRole("menuitem", {
    name: /^(Mark as read|Mark as unread)$/,
  });
  const followAction = page.getByRole("menuitem", {
    name: /^(Follow thread|Unfollow thread)$/,
  });
  // A preview offers no read state, and the only joined link is the viewer's
  // own reply, which can never be unread.
  await expect(readAction).toHaveCount(0);
  if (joined) {
    const wasFollowing = (await followAction.textContent()).includes(
      "Unfollow",
    );
    await followAction.click();
    await hoverMessage(row);
    await row
      .getByRole("button", { name: "More message actions", exact: true })
      .click();
    await expect(
      page.getByRole("menuitem", {
        name: wasFollowing ? "Follow thread" : "Unfollow thread",
        exact: true,
      }),
    ).toBeVisible();
  } else {
    await expect(followAction).toHaveCount(0);
  }
  await page.keyboard.press("Escape");
  // Let the message menu close before the next one opens, so only one is up.
  await expect(page.getByRole("menu")).toHaveCount(0);
  if (!joined) {
    await page
      .getByRole("button", { name: "Channel actions", exact: true })
      .click();
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(
      page.getByRole("menuitem", { name: "View pinned messages", exact: true }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
  }
}

function expectNotJoined(app) {
  expect(
    app
      .startupCache()
      .discovery.filter(
        (event) =>
          event.kind === 39002 &&
          event.tags.some(
            ([key, value]) => key === "d" && value === readerChannelId,
          ),
      ),
  ).toEqual([]);
  expect(app.report.lifecyclePublications ?? []).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ kind: 9021 })]),
  );
  expect(app.report.publications).toEqual([]);
  expect(app.report.unexpected).toEqual([]);
}

// Browser-only: cold-link resolution, surrounding thread history, deferred row
// actions, and a departed guest cross routing, discovery and publication owners.
test.describe("Guest-default permalinks", () => {
  test.use({ guestPermalinks: true, exactMessages: "nested" });

  test.describe("nonmember", () => {
    test.use({ lifecycleRole: "nonmember" });
    test("old message and nested reply links read without joining, then join explicitly", async ({
      page,
      app,
    }) => {
      expectNotJoined(app);
      await readPermalink(page, app, app.exact.root.id);
      await readPermalink(page, app, app.exact.target.id);
      expectNotJoined(app);
      const join = page
        .getByRole("button", { name: "Join", exact: true })
        .last();
      await join.focus();
      await join.press("Enter");
      await expect(
        page.getByRole("button", { name: "Join", exact: true }),
      ).toHaveCount(0);
      await expect(
        page
          .getByRole("navigation", { name: "Subscribed channels" })
          .getByRole("button", { name: /^Lifecycle channel/ }),
      ).toBeVisible();
      await readPermalink(page, app, app.exact.target.id, true);
      expect(app.report.lifecyclePublications.map(({ kind }) => kind)).toEqual([
        9021,
      ]);
    });
  });

  test("a guest leaves and reopens both links as the same read-only preview", async ({
    page,
    app,
  }) => {
    await readPermalink(page, app, app.exact.target.id, true);
    await page
      .getByRole("button", { name: "Channel actions", exact: true })
      .click();
    await page
      .getByRole("menuitem", { name: "Leave channel", exact: true })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "Leave channel: Lifecycle channel",
      exact: true,
    });
    await dialog
      .getByRole("button", { name: "Leave channel", exact: true })
      .click();
    await expect
      .poll(() => app.report.lifecyclePublications?.map((event) => event.kind))
      .toEqual([9022]);
    await expect(dialog).toHaveCount(0);
    await expect(
      page.getByRole("dialog", { name: "Leaving channel…", exact: true }),
    ).toHaveCount(0);
    await readPermalink(page, app, app.exact.root.id);
    await readPermalink(page, app, app.exact.target.id);
    expectNotJoined(app);
  });
});

// The real broker -> signed roster -> sidebar -> conversation wiring and
// keyboard menu handoff are browser boundaries; role matrices stay in Vitest.
test("a joined guest can read and leave without receiving a composer or Join prompt", async ({
  page,
  app,
  context,
}) => {
  await page.goto(app.origin);
  await openPage(page, "Messages");
  const sidebar = page.getByRole("navigation", { name: "Subscribed channels" });
  const row = sidebar.getByRole("button", {
    name: "Lifecycle channel",
    exact: true,
  });
  await row.click();
  await expect(
    page.getByRole("region", { name: "Read-only channel" }),
  ).toHaveText("Read-only access");
  await expect(
    page.getByRole("textbox", {
      name: "Message #Lifecycle channel",
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Join", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "Channel history" }),
  ).toBeVisible();
  await expect(
    page.getByText("Start the conversation below.", { exact: true }),
  ).toHaveCount(0);
  // With no composer, a details message still expands in place, and media
  // opened from it closes on Escape.
  await context.route("**/api/relay/primary/media?**", (route) =>
    route.fulfill({
      path: fileURLToPath(
        new URL("../fixtures/attachment-media/portrait.png", import.meta.url),
      ),
      contentType: "image/png",
    }),
  );
  app.append(
    "primary",
    readerChannelId,
    `Guest findings\n\n${"More of it follows here. ".repeat(30)}`,
    true,
    false,
    undefined,
    undefined,
    [
      ["audience", "details"],
      ["imeta", "url https://primary.example/media/photo.png", "m image/png"],
    ],
  );
  const findings = page
    .locator("[data-message-id]")
    .filter({ hasText: "Guest findings" });
  await findings
    .getByRole("button", { name: "Show more", exact: true })
    .click();
  await expect(
    findings.getByRole("button", { name: "Show less", exact: true }),
  ).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await findings
    .getByRole("link", { name: "Open image attachment", exact: true })
    .click();
  const closeViewer = page.getByRole("button", {
    name: "Close fullscreen viewer",
    exact: true,
  });
  await expect(closeViewer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(closeViewer).toHaveCount(0);
  await expect(findings).toBeVisible();
  await page
    .getByRole("button", { name: "Channel actions", exact: true })
    .click();
  await page
    .getByRole("menuitem", { name: "Leave channel", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("button", { name: "Cancel", exact: true }),
  ).toBeFocused();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Channel actions", exact: true }),
  ).toBeFocused();
  await page
    .getByRole("button", { name: /^Channel access for /, exact: true })
    .click();
  const members = page.getByRole("dialog", {
    name: "Channel access",
    exact: true,
  });
  await expect(members.getByRole("searchbox")).toHaveAttribute(
    "placeholder",
    "Search members",
  );
  await expect(
    members.getByRole("region", { name: "Not in this channel" }),
  ).toHaveCount(0);
  await members.getByRole("button", { name: "Done", exact: true }).click();
  // The registered channel menu and panel must retain Guest reading access.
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
  await expect(
    canvas.getByRole("article", { name: "Saved Canvas" }),
  ).toBeVisible();
  await openCanvasSource(canvas);
  await expect(editor).toBeEnabled();
  await expect(editor).toHaveJSProperty("readOnly", true);
  await expect(
    canvas.getByRole("button", { name: "Save Canvas", exact: true }),
  ).toHaveCount(0);
  await expect(
    canvas.getByText("Canvas is read-only.", { exact: true }),
  ).toBeVisible();
  expect(app.report.lifecyclePublications ?? []).toEqual([]);
  expect(app.report.unexpected).toEqual([]);
});
