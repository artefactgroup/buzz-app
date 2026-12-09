import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";
import { hoverMessage } from "./message-actions.mjs";
import { openPage } from "./navigation.mjs";
import { readJournal } from "./reading.mjs";

const earlier = "33333333-3333-4333-8333-333333333333";
// Native identity custody is scripted; the composer, send and archive flows stay real.
test.use({
  productionBroker: true,
  // Advertise NIP-29, so the prepared Ask draft can start a chat.
  channelCreation: true,
  localAgentActivity: true,
  channelIds: ["alpha", "beta", earlier],
  channelNames: { [earlier]: "Earlier with Honey" },
  soloChannels: [earlier],
  ownSoloChannels: [earlier],
  // Overflow the transcript to exercise bringing each new question into view.
  historyCounts: { alpha: 2, beta: 0, [earlier]: 8 },
  video: "on",
});

test("an Ask chat brings follow-ups into view and disappears after archiving", async ({
  page,
  app,
}) => {
  const agent =
    "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
  app.serveMembers(earlier, [agent]);
  await page.goto(app.origin);
  await expect
    .poll(() =>
      page.evaluate(
        (key) =>
          !!window.localAgentFixture?.ready() &&
          !!window.localAgentFixture.services().agents.find(key),
        agent,
      ),
    )
    .toBe(true);
  await page.evaluate(
    async ({ channel, agent }) => {
      const session = window.localAgentFixture
        .services()
        .relay.snapshot().session;
      await session.sidebarPreferences.ensure();
      await session.sidebarPreferences.createAndAssign(channel, {
        id: `ask-agent:${agent}`,
        name: "Chats with Local tester",
      });
    },
    { channel: earlier, agent },
  );
  const ask = page.getByRole("button", { name: "Ask an agent", exact: true });
  const panel = page.getByRole("dialog", { name: "Ask an agent", exact: true });
  const recent = panel.getByRole("button", {
    name: /^Earlier with Honey/,
  });
  await ask.click();
  const draft = panel.getByRole("textbox");
  await draft.fill(
    "Keep editing this question as it wraps across several lines. ".repeat(3),
  );
  await draft.press("ArrowUp");
  await draft.press("ArrowUp");
  await draft.press("ArrowDown");
  await expect(draft).toBeFocused();
  const endOfInput = await page.evaluate(() =>
    /Mac|iPhone|iPad/.test(navigator.platform)
      ? "Meta+ArrowDown"
      : "Control+End",
  );
  await draft.press(endOfInput);
  await draft.press("ArrowDown");
  await expect(recent).toBeFocused();
  await recent.press("ArrowUp");
  await expect(draft).toBeFocused();
  await draft.fill("");
  await recent.click();
  const composer = panel.getByRole("textbox", {
    name: "Message Local tester",
    exact: true,
  });
  await expect(composer).toBeEditable();
  const transcript = panel.getByRole("region", { name: "Chat messages" });
  const send = panel.getByRole("button", { name: "Send message", exact: true });
  await expect(send).toBeVisible();
  await expect(send).toBeDisabled();
  await composer.fill("Continue this chat");
  await send.click();
  await expect
    .poll(() =>
      app.report.publications.some(({ event }) =>
        event.content.includes("Continue this chat"),
      ),
    )
    .toBe(true);
  await expect(composer).toHaveText("");
  await expect(
    transcript.getByText("Continue this chat", { exact: true }),
  ).toBeInViewport();
  // A sent question opens answer-sized space in the transcript while the
  // compact follow-up field stays below it.
  const question = transcript.locator("[data-ask-message]").filter({
    hasText: "Continue this chat",
  });
  await expect
    .poll(async () => {
      const [history, message] = await Promise.all([
        transcript.boundingBox(),
        question.boundingBox(),
      ]);
      return !!history && !!message && Math.abs(message.y - history.y) < 16;
    })
    .toBe(true);
  const response = "Here is the answer. ".repeat(120);
  app.append("primary", earlier, response, true, false);
  await expect(
    transcript.getByText(response.trim(), { exact: true }),
  ).toBeVisible();
  // Deliberately read older content; another reply must not pull us to the tail.
  await transcript.evaluate((node) => {
    node.scrollTop = 0;
  });
  app.append("primary", earlier, "One more detail", true, false);
  await expect(
    transcript.getByText("One more detail", { exact: true }),
  ).toBeAttached();
  await expect
    .poll(() => transcript.evaluate((node) => node.scrollTop))
    .toBe(0);
  await composer.fill("And what next?");
  await send.click();
  await expect(
    transcript.getByText("And what next?", { exact: true }),
  ).toBeInViewport();
  await composer.fill("Keep this draft");
  // Escape first returns from the conversation to recents, then closes Ask.
  await page.keyboard.press("Escape");
  await expect(recent).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await ask.click();
  await recent.click();
  await expect(composer).toHaveText("Keep this draft");
  await composer.fill("");
  await panel
    .getByRole("button", { name: "Chat actions", exact: true })
    .click();
  await page
    .getByRole("menuitem", { name: "Archive chat", exact: true })
    .click();
  await expect(panel).toHaveCount(0);
  await ask.click();
  await expect(recent).toHaveCount(0);
});

test.describe("docking an Ask chat", () => {
  test.use({
    soloChannels: [earlier, "beta"],
    ownSoloChannels: [earlier, "beta"],
  });

  test("the header docks in the side pane or keeps the chat in a workspace with its draft intact", async ({
    page,
    app,
  }, testInfo) => {
    const agent =
      "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    app.serveMembers(earlier, [agent]);
    app.serveMembers("beta", [agent]);
    app.setChannelMetadata(earlier, [
      ["name", "Earlier with Honey"],
      ["t", "stream"],
      ["t", "buzz.solo"],
      ["private"],
      ["P", app.viewer],
      ["ttl", "604800"],
    ]);
    if (testInfo.project.name === "webkit") {
      await page.setViewportSize({ width: 900, height: 900 });
      await page.emulateMedia({ colorScheme: "dark" });
    }
    await open(page, app);
    await expect
      .poll(() =>
        page.evaluate(
          (key) =>
            !!window.localAgentFixture?.ready() &&
            !!window.localAgentFixture.services().agents.find(key),
          agent,
        ),
      )
      .toBe(true);
    await page.evaluate(
      async ({ channel, agent }) => {
        const session = window.localAgentFixture
          .services()
          .relay.snapshot().session;
        await session.sidebarPreferences.ensure();
        await session.sidebarPreferences.createAndAssign("beta", {
          id: "saved-chats",
          name: "Saved chats",
        });
        await session.sidebarPreferences.createAndAssign(channel, {
          id: `ask-agent:${agent}`,
          name: "Chats with Local tester",
        });
      },
      { channel: earlier, agent },
    );
    const ask = page.getByRole("button", { name: "Ask an agent", exact: true });
    const panel = page.getByRole("dialog", {
      name: "Ask an agent",
      exact: true,
    });
    const side = page.locator("[data-panel-workspace]");
    const title = panel.locator("[data-tab-drag-handle]");
    const composer = panel.getByRole("textbox", {
      name: "Message Local tester",
      exact: true,
    });
    const reopen = async () => {
      await ask.click();
      await panel.getByRole("button", { name: /^Earlier with Honey/ }).click();
      await expect(title).toBeVisible();
    };
    let starts = 0;
    const begin = async () => {
      const box = await title.boundingBox();
      // The blank header space at either end is a handle too.
      await title.hover({
        position: {
          x: starts++ % 2 ? box.width - 2 : 2,
          y: box.height - 2,
        },
      });
      await page.mouse.down();
    };
    await reopen();
    await composer.fill("Keep this docking draft");
    await panel
      .getByRole("button", { name: "Chat actions", exact: true })
      .click();
    await expect(
      page.getByRole("menu", { name: "Chat actions", exact: true }),
    ).toBeVisible();
    await expect(page.locator(".buzz-tab-drag-title")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await panel
      .getByRole("button", { name: "Back to Ask", exact: true })
      .click();
    await panel.getByRole("button", { name: /^Earlier with Honey/ }).click();
    await expect(composer).toHaveText("Keep this docking draft");
    await title.click();
    await expect(panel).toHaveAttribute("aria-modal", "true");
    const main = page.locator("[data-main-workspace]");
    const bounds = await main.boundingBox();
    await begin();
    const headerBounds = await title.boundingBox();
    await page.mouse.move(
      headerBounds.x + headerBounds.width / 2,
      headerBounds.y + headerBounds.height + 80,
      { steps: 6 },
    );
    await expect(page.locator(".buzz-tab-drag-title")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("drag-over-chat.png") });
    await page.mouse.move(
      bounds.x + bounds.width - 4,
      bounds.y + bounds.height / 2,
      { steps: 8 },
    );
    await expect(page.locator(".buzz-tab-drag-edge")).toBeVisible();
    await expect(side).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(page.locator(".buzz-tab-drag-title")).toHaveCount(0);
    await expect(panel).toHaveAttribute("aria-modal", "true");
    await expect(composer).toHaveText("Keep this docking draft");
    await begin();
    await page.mouse.move(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2,
      { steps: 8 },
    );
    await expect(page.locator(".buzz-tab-drag-title")).toBeVisible();
    await page.mouse.up();
    await expect(panel).toBeVisible();
    await expect(side).toHaveCount(0);
    await begin();
    await page.mouse.move(
      bounds.x + bounds.width - 4,
      bounds.y + bounds.height / 2,
      { steps: 8 },
    );
    await expect(page.locator(".buzz-tab-drag-edge")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("edge-drag.png") });
    await page.mouse.up();
    await expect(panel).toHaveCount(0);
    await expect(
      side.getByRole("tab", { name: "Earlier with Honey", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(side.getByRole("textbox")).toHaveText(
      "Keep this docking draft",
    );
    // Return to the split layout before following a link in the main pane;
    // the narrow side overlay intentionally conceals that pane.
    if (testInfo.project.name === "webkit")
      await page.setViewportSize({ width: 1440, height: 950 });
    const link = app.append(
      "primary",
      "alpha",
      "[Open Beta](buzz://channel/beta)",
    );
    await main
      .locator(`[data-message-id="${link.id}"]`)
      .getByRole("link", { name: "Open Beta", exact: true })
      .click();
    const beta = side.getByRole("tab", { name: "Beta", exact: true });
    await expect(beta).toBeVisible();
    await reopen();
    const header = await side.locator("header").first().boundingBox();
    await begin();
    await page.mouse.move(
      header.x + header.width - 10,
      header.y + header.height / 2,
      { steps: 8 },
    );
    await expect(page.locator(".buzz-tab-drag-insertion")).toBeVisible();
    await page.mouse.up();
    await expect(panel).toHaveCount(0);
    const tabs = side.locator('[role="tab"][data-tab-value^="conversation:"]');
    await expect
      .poll(() =>
        tabs.evaluateAll((items) => items.map((item) => item.dataset.tabValue)),
      )
      .toEqual(["conversation:beta", `conversation:${earlier}`]);
    await expect(side.getByRole("textbox")).toHaveText(
      "Keep this docking draft",
    );
    // A flat Solo host has no main tab strip, but shares the same edge target.
    await page.getByRole("button", { name: "Beta", exact: true }).click();
    await expect(page.locator("[data-solo-focus-pane]")).toBeVisible();
    const solo = await page.locator("[data-solo-focus-pane]").boundingBox();
    await reopen();
    await begin();
    await page.mouse.move(solo.x + solo.width - 4, solo.y + solo.height / 2, {
      steps: 8,
    });
    await expect(page.locator(".buzz-tab-drag-edge")).toBeVisible();
    await page.mouse.up();
    await expect(panel).toHaveCount(0);
    await expect(
      side.getByRole("tab", { name: "Earlier with Honey", exact: true }),
    ).toBeVisible();
    await expect(side.getByRole("textbox")).toHaveText(
      "Keep this docking draft",
    );
    // The same header can keep the chat in a collapsed sidebar workspace.
    if (testInfo.project.name === "webkit")
      await page.setViewportSize({ width: 900, height: 900 });
    const workspace = page.locator(
      '[data-sidebar-section="group:saved-chats"]',
    );
    await workspace.locator("summary").click();
    await reopen();
    const destination = await workspace.boundingBox();
    const hoverWorkspace = async () => {
      await begin();
      await page.mouse.move(
        destination.x + destination.width / 2,
        destination.y + destination.height / 2,
        { steps: 10 },
      );
      await expect(page.locator(".buzz-tab-drag-title")).toBeVisible();
      await expect(workspace).toHaveAttribute("data-tab-drop-target", "");
    };
    await hoverWorkspace();
    await page.screenshot({ path: testInfo.outputPath("workspace-drag.png") });
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(workspace).not.toHaveAttribute("data-tab-drop-target");
    await expect(composer).toHaveText("Keep this docking draft");
    const placement = () =>
      page.evaluate(
        (id) =>
          window.localAgentFixture?.ready()
            ? window.localAgentFixture
                .services()
                .relay.snapshot()
                .session?.sidebarPreferences.snapshot().data?.assignments[id]
            : null,
        earlier,
      );
    expect(await placement()).toBe(`ask-agent:${agent}`);
    // A refused lifetime change must leave the chat and its draft in Ask.
    await page.route(
      "**/api/relay/**/channel-details-publish",
      async (route) => {
        const event = route.request().postDataJSON();
        expect(event.kind).toBe(9002);
        await route.fulfill({
          status: 200,
          json: {
            accepted: false,
            event_id: event.id,
            message: "Change refused",
          },
        });
      },
      { times: 1 },
    );
    await hoverWorkspace();
    await page.mouse.up();
    await expect(
      page.getByText("Could not move the chat. Try again."),
    ).toBeVisible();
    await expect(composer).toHaveText("Keep this docking draft");
    expect(await placement()).toBe(`ask-agent:${agent}`);
    // Filing is also available from pages that have no conversation pane.
    await panel
      .getByRole("button", { name: "Back to Ask", exact: true })
      .click();
    await page.keyboard.press("Escape");
    await openPage(page, "Agents");
    await reopen();
    await hoverWorkspace();
    await page.mouse.up();
    await expect(panel).toHaveCount(0);
    await expect.poll(placement).toBe("saved-chats");
    expect(app.report.detailsPublications).toEqual([
      expect.objectContaining({
        tags: expect.arrayContaining([
          ["h", earlier],
          ["ttl", ""],
        ]),
      }),
    ]);
    await expect(
      page.locator("[data-solo-focus-pane]").getByRole("textbox"),
    ).toHaveText("Keep this docking draft");
    await expect(workspace).not.toHaveAttribute("data-tab-drop-target");
    await page.reload();
    await expect.poll(placement).toBe("saved-chats");
    await expect(
      page.locator("[data-solo-focus-pane]").getByRole("textbox"),
    ).toHaveText("Keep this docking draft");
  });
});

test.describe("unread Ask responses", () => {
  test.use({
    readState: true,
    historyCounts: { alpha: 1, beta: 0, [earlier]: 0 },
  });

  test("completion stays quiet in Ask and its away toast returns to the compact chat", async ({
    page,
    app,
  }, testInfo) => {
    const agent =
      "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    app.serveMembers(earlier, [agent]);
    await page.addInitScript(() => {
      HTMLMediaElement.prototype.play = async () => {};
    });
    await open(page, app);
    await expect
      .poll(() =>
        page.evaluate(
          (key) =>
            !!window.localAgentFixture?.ready() &&
            !!window.localAgentFixture.services().agents.find(key),
          agent,
        ),
      )
      .toBe(true);
    await page.evaluate(
      async ({ channel, agent }) => {
        const session = window.localAgentFixture
          .services()
          .relay.snapshot().session;
        await session.sidebarPreferences.ensure();
        await session.sidebarPreferences.createAndAssign(channel, {
          id: `ask-agent:${agent}`,
          name: "Chats with Local tester",
        });
      },
      { channel: earlier, agent },
    );
    const ask = page.getByRole("button", { name: "Ask an agent", exact: true });
    const panel = page.getByRole("dialog", {
      name: "Ask an agent",
      exact: true,
    });
    await ask.click();
    await panel.getByRole("button", { name: /^Earlier with Honey/ }).click();
    const composer = panel.getByRole("textbox", {
      name: "Message Local tester",
      exact: true,
    });
    const send = async (content) => {
      await composer.fill(content);
      await panel
        .getByRole("button", { name: "Send message", exact: true })
        .click();
      await expect
        .poll(
          () =>
            app.report.publications.find(
              ({ event }) => event.kind === 9 && event.content === content,
            )?.event.id,
        )
        .toBeTruthy();
      const id = app.report.publications.find(
        ({ event }) => event.kind === 9 && event.content === content,
      ).event.id;
      await expect
        .poll(() =>
          page.evaluate(
            (id) => window.localAgentFixture.pending().includes(id),
            id,
          ),
        )
        .toBe(true);
      await expect(panel.locator("[data-conversation-activity]")).toBeVisible();
      return id;
    };
    const toast = page
      .locator('[data-sonner-toast]:not([data-removed="true"])')
      .filter({ hasText: /Local tester is done/ });
    const viewed = await send("Finish while I read this chat");
    await page.evaluate(
      (id) => window.localAgentFixture.finish(id, true),
      viewed,
    );
    await expect(panel.locator("[data-conversation-activity]")).toHaveCount(0);
    await panel.screenshot({
      path: testInfo.outputPath("viewed-completion.png"),
    });
    await expect(toast).toHaveCount(0);
    const away = await send("Finish after I return to Alpha");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await page.evaluate(
      (id) => window.localAgentFixture.finish(id, true),
      away,
    );
    await expect(toast).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("away-completion.png") });
    await toast.getByRole("button", { name: "View", exact: true }).click();
    await expect(
      panel.getByRole("region", { name: "Chat messages" }),
    ).toBeVisible();
    await expect(composer).toBeFocused();
  });

  test("recent chats and Activity share unread responses and reading", async ({
    page,
    app,
  }, testInfo) => {
    const agent =
      "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    app.serveMembers(earlier, [agent]);
    if (testInfo.project.name === "webkit") {
      await page.setViewportSize({ width: 390, height: 800 });
      await page.emulateMedia({ colorScheme: "dark" });
    }
    await page.goto(app.origin);
    await expect
      .poll(() =>
        page.evaluate(
          (key) =>
            !!window.localAgentFixture?.ready() &&
            !!window.localAgentFixture.services().agents.find(key),
          agent,
        ),
      )
      .toBe(true);
    await page.evaluate(
      async ({ channel, agent }) => {
        const session = window.localAgentFixture
          .services()
          .relay.snapshot().session;
        await session.sidebarPreferences.ensure();
        await session.sidebarPreferences.createAndAssign(channel, {
          id: `ask-agent:${agent}`,
          name: "Chats with Local tester",
        });
      },
      { channel: earlier, agent },
    );
    const ask = page.getByRole("button", { name: "Ask an agent", exact: true });
    const panel = page.getByRole("dialog", {
      name: "Ask an agent",
      exact: true,
    });
    const recent = panel.getByRole("button", { name: /^Earlier with Honey/ });
    const unread = recent.getByRole("img", { name: /unread/ });
    await ask.click();
    await expect(recent).toBeVisible();
    await expect(unread).toHaveCount(0);
    await page.keyboard.press("Escape");
    const response = app.append(
      "primary",
      earlier,
      "A response while Ask is closed",
      true,
      false,
    );
    await ask.click();
    await expect(unread).toBeAttached();
    await panel.screenshot({ path: testInfo.outputPath("recent-unread.png") });
    await page.keyboard.press("Escape");
    await openPage(page, "Activity");
    const activity = page.getByRole("region", {
      name: "Activity",
      exact: true,
    });
    const activityRows = activity
      .getByRole("list", { name: "Activity", exact: true })
      .getByRole("listitem");
    await expect(
      activityRows.filter({ hasText: response.content }),
    ).toHaveCount(1);
    await ask.click();
    await expect(unread).toBeAttached();
    await recent.click();
    await expect(
      panel.getByText(response.content, { exact: true }),
    ).toBeInViewport();
    await expect
      .poll(
        async () => (await readJournal(page))?.state.frontiers[earlier] ?? 0,
      )
      .toBeGreaterThanOrEqual(response.created_at);
    await panel
      .getByRole("button", { name: "Back to Ask", exact: true })
      .click();
    await expect(unread).toHaveCount(0);
    const next = app.append(
      "primary",
      earlier,
      "Another response after reading",
      true,
      false,
    );
    await expect(unread).toBeAttached();
    await page.keyboard.press("Escape");
    const nextRow = activityRows.filter({ hasText: next.content });
    await expect(nextRow).toHaveCount(1);
    await nextRow.getByRole("button", { name: /^Mark as read / }).click();
    await ask.click();
    await expect(recent).toBeVisible();
    await expect(unread).toHaveCount(0);
  });
});

test("Ask snapshots the visible channel and thread per message without attaching their contents", async ({
  page,
  app,
}) => {
  serveOwnedLocalAgent(app);
  await open(page, app);
  const ask = page.getByRole("button", { name: "Ask an agent", exact: true });
  const panel = page.getByRole("dialog", { name: "Ask an agent", exact: true });
  const question = "Tell me about this channel";
  const sent = (text) =>
    app.report.publications.find(
      ({ event }) => event.kind === 9 && event.content === text,
    )?.event;
  const viewTags = (event) => event.tags.filter(([key]) => key === "buzz:view");
  await ask.click();
  await panel.getByRole("textbox").fill(question);
  await panel.getByRole("textbox").press("Enter");
  await expect.poll(() => !!sent(question)).toBe(true);
  const initial = sent(question);
  expect(viewTags(initial)).toEqual([["buzz:view", "channel", "alpha"]]);
  const chatId = initial.tags.find(([key]) => key === "h")[1];
  await expect(panel.getByRole("textbox")).toBeEditable();
  await panel.getByRole("textbox").fill("And what is it for?");
  await panel
    .getByRole("button", { name: "Send message", exact: true })
    .click();
  await expect.poll(() => !!sent("And what is it for?")).toBe(true);
  expect(viewTags(sent("And what is it for?"))).toEqual([
    ["buzz:view", "channel", "alpha"],
  ]);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  const root = app.append(
    "primary",
    "alpha",
    "Thread whose contents should not be copied",
  );
  const row = page
    .getByRole("region", { name: "Channel message history", exact: true })
    .locator(`[data-message-id="${root.id}"]`);
  await hoverMessage(row);
  await row.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "Thread messages" }),
  ).toBeVisible();
  const reopen = async () => {
    await ask.click();
    // The relay-backed title is the same one presented in the recent-chat list.
    const name = app.report.soloCreations
      .find((event) =>
        event.tags.some(([key, value]) => key === "h" && value === chatId),
      )
      .tags.find(([key]) => key === "name")[1];
    await panel.getByRole("button", { name, exact: true }).click();
  };
  await reopen();
  await panel.getByRole("textbox").fill("What about this thread?");
  await panel
    .getByRole("button", { name: "Send message", exact: true })
    .click();
  await expect.poll(() => !!sent("What about this thread?")).toBe(true);
  expect(viewTags(sent("What about this thread?"))).toEqual([
    ["buzz:view", "channel", "alpha"],
    ["buzz:view", "thread", "alpha", root.id],
  ]);
  await expect(panel.getByRole("region", { name: "Chat sources" })).toHaveCount(
    0,
  );
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page
    .getByRole("button", { name: "Toggle tab pane", exact: true })
    .click();
  await reopen();
  await panel.getByRole("textbox").fill("Now just this channel");
  await panel
    .getByRole("button", { name: "Send message", exact: true })
    .click();
  await expect.poll(() => !!sent("Now just this channel")).toBe(true);
  expect(viewTags(sent("Now just this channel"))).toEqual([
    ["buzz:view", "channel", "alpha"],
  ]);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.locator('[data-channel-id="beta"]').click();
  await expect(
    page.getByRole("textbox", { name: "Message #Beta", exact: true }),
  ).toBeVisible();
  await reopen();
  await panel.getByRole("textbox").fill("And this channel instead?");
  await panel
    .getByRole("button", { name: "Send message", exact: true })
    .click();
  await expect.poll(() => !!sent("And this channel instead?")).toBe(true);
  expect(viewTags(sent("And this channel instead?"))).toEqual([
    ["buzz:view", "channel", "beta"],
  ]);
  expect(viewTags(initial)).toEqual([["buzz:view", "channel", "alpha"]]);
  for (const content of [
    question,
    "And what is it for?",
    "What about this thread?",
    "Now just this channel",
    "And this channel instead?",
  ]) {
    expect(sent(content).tags.find(([key]) => key === "h")[1]).toBe(chatId);
  }
});

test.describe("view context in inline threads", () => {
  test.use({ threadPlacement: "inline" });
  test("Ask snapshots an inline thread from another channel", async ({
    page,
    app,
  }) => {
    serveOwnedLocalAgent(app);
    await open(page, app);
    const target = app.append(
      "primary",
      "beta",
      "Other channel thread",
      true,
      false,
    );
    const href = `buzz://message?channel=beta&id=${target.id}&thread=${target.id}`;
    const source = app.append("primary", "alpha", `Open <${href}>.`);
    const row = page.locator(
      `[data-channel-timeline] [data-message-id="${source.id}"]`,
    );
    await row.getByRole("link").click();
    await expect(
      page.getByRole("region", { name: "Thread messages" }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Ask an agent", exact: true })
      .click();
    const panel = page.getByRole("dialog", {
      name: "Ask an agent",
      exact: true,
    });
    await panel.getByRole("textbox").fill("Explain this thread");
    await panel.getByRole("textbox").press("Enter");
    const sent = () =>
      app.report.publications.find(
        ({ event }) =>
          event.kind === 9 && event.content === "Explain this thread",
      )?.event;
    await expect.poll(() => !!sent()).toBe(true);
    expect(sent().tags.filter(([key]) => key === "buzz:view")).toEqual([
      ["buzz:view", "channel", "alpha"],
      ["buzz:view", "thread", "beta", target.id],
    ]);
  });
});

function serveOwnedLocalAgent(app) {
  // Matches the existing local native fixture's public test identity.
  const key = new Uint8Array(32);
  key[31] = 1;
  app.serveProfile(
    key,
    { name: "Local tester", is_agent: true },
    { ownedAgent: true },
  );
}

async function dragAgent(
  page,
  ask,
  target,
  { cancel = false, valid = true, denied = false, duringDrag, screenshot } = {},
) {
  await target.scrollIntoViewIfNeeded();
  const source = await ask.boundingBox();
  const end = await target.boundingBox();
  expect(source).toBeTruthy();
  expect(end).toBeTruthy();
  await page.mouse.move(
    source.x + source.width / 2,
    source.y + source.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, {
    steps: 12,
  });
  await expect(
    page.getByRole("status").filter({
      hasText: denied
        ? "This agent can’t access this conversation"
        : valid
          ? "Release to ask about"
          : "Drop on a message",
    }),
  ).toBeVisible();
  await duringDrag?.();
  if (screenshot) await page.screenshot({ path: screenshot });
  if (cancel) await page.keyboard.press("Escape");
  await page.mouse.up();
}

test.describe("workspace row context", () => {
  test.use({ savedSidebar: true });

  // The sidebar pointer sensor, floating row and top-bar target live in separate
  // React contexts; a DOM emulator cannot prove their hit testing.
  test("a floating workspace row prepares Ask without moving or sending", async ({
    page,
    app,
  }, testInfo) => {
    app.setChannelMetadata("alpha", [
      ["name", "Alpha"],
      ["t", "stream"],
      ["public"],
    ]);
    await open(page, app);
    const row = page.locator(
      '[data-sidebar-section="group:work"] [data-channel-id="beta"]',
    );
    const ask = page.getByRole("button", { name: "Ask an agent", exact: true });
    const panel = page.getByRole("dialog", {
      name: "Ask an agent",
      exact: true,
    });
    await expect(row).toBeVisible();
    await expect(
      page.getByRole("complementary", { name: "Sidebar", exact: true }),
    ).not.toHaveAttribute("aria-busy");
    await ask.click();
    await panel.getByRole("textbox").pressSequentially("Keep this question");
    await page.keyboard.press("Escape");
    const pull = async (source = row) => {
      await source.hover();
      const from = await source.boundingBox();
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(
        from.x + from.width / 2 + 12,
        from.y + from.height / 2,
      );
      await expect(page.locator("[data-channel-dragging]")).toHaveCount(1);
      const to = await ask.boundingBox();
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, {
        steps: 8,
      });
    };
    await pull();
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(page.locator("[data-channel-dragging]")).toHaveCount(0);
    await expect(panel).toHaveCount(0);
    await pull();
    await page.mouse.move(600, 500, { steps: 4 });
    await page.mouse.up();
    await expect(page.locator("[data-channel-dragging]")).toHaveCount(0);
    await expect(panel).toHaveCount(0);
    await pull();
    await page.screenshot({
      path: testInfo.outputPath("workspace-row-engaged.png"),
    });
    await page.mouse.up();
    const prompt = panel.getByRole("textbox");
    await expect(prompt).toContainText("Keep this question");
    await expect
      .poll(() => prompt.evaluate((node) => node.value))
      .toContain("buzz://channel/beta");
    await expect(row).toBeVisible();
    expect(app.report.sidebarPublications ?? []).toHaveLength(0);
    expect(
      app.report.publications.filter(({ event }) => event.kind === 9),
    ).toHaveLength(0);
    await page.keyboard.press("Escape");
    await row.click();
    await expect(
      page.getByRole("textbox", { name: "Message #Beta", exact: true }),
    ).toBeVisible();
    await expect(panel).toHaveCount(0);
    app.setChannelMetadata("alpha", [
      ["name", "Alpha"],
      ["t", "stream"],
      ["private"],
    ]);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const channel = window.localAgentFixture
            .services()
            .relay.snapshot()
            .session.channels.get("alpha");
          return channel?.visibility === "private" && !channel.metadataPending;
        }),
      )
      .toBe(true);
    await pull(page.locator('[data-channel-id="alpha"]'));
    await page.mouse.up();
    await expect(
      page.getByText("This agent can’t access this conversation", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(page.locator("[data-channel-dragging]")).toHaveCount(0);
    await expect(panel).toHaveCount(0);
    await expect(row).toBeVisible();
    expect(app.report.sidebarPublications ?? []).toHaveLength(0);
    expect(
      app.report.publications.filter(({ event }) => event.kind === 9),
    ).toHaveLength(0);
  });
});

test("private source denial stops a drop and follows visibility changes during a drag", async ({
  page,
  app,
}) => {
  app.setChannelMetadata("alpha", [
    ["name", "Alpha"],
    ["t", "stream"],
    ["public"],
  ]);
  await open(page, app);
  const ask = page.getByRole("button", { name: "Ask an agent", exact: true });
  const panel = page.getByRole("dialog", { name: "Ask an agent", exact: true });
  const prompt = panel.getByRole("textbox");
  await dragAgent(page, ask, page.locator('[data-channel-id="beta"]'));
  await prompt.pressSequentially("Keep my existing draft");
  await page.keyboard.press("Escape");
  const message = app.append(
    "primary",
    "alpha",
    "Private source excerpt must not enter the draft",
  );
  const target = page
    .locator(`[data-message-id="${message.id}"]`)
    .getByText("Private source excerpt must not enter the draft", {
      exact: true,
    });
  await dragAgent(page, ask, target, {
    duringDrag: async () => {
      app.setChannelMetadata("alpha", [
        ["name", "Alpha"],
        ["t", "stream"],
        ["private"],
      ]);
      await expect(
        page
          .getByRole("status")
          .filter({ hasText: "This agent can’t access this conversation" }),
      ).toBeVisible();
    },
  });
  await expect(panel).toHaveCount(0);
  await dragAgent(page, ask, target, { denied: true });
  await expect(panel).toHaveCount(0);
  await ask.click();
  await expect(prompt).toContainText("Keep my existing draft");
  const draft = await prompt.evaluate((element) => element.value);
  expect(draft).toContain("buzz://channel/beta");
  expect(draft).not.toContain(message.id);
  expect(draft).not.toContain("Private source excerpt");
  expect(
    app.report.publications.filter(({ event }) => event.kind === 9),
  ).toHaveLength(0);
});

// Pointer capture, hit testing and release/click ordering require a real browser.
test("dragging the agent onto content adds its link without sending", async ({
  page,
  app,
}, testInfo) => {
  app.serveMembers(earlier, [
    "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
  ]);
  await open(page, app);
  const ask = page.getByRole("button", { name: "Ask an agent", exact: true });
  await expect(ask).toHaveAttribute("data-ask-draggable", "");
  const panel = page.getByRole("dialog", { name: "Ask an agent", exact: true });
  const prompt = panel.getByRole("textbox");
  const expectDraft = (link) =>
    expect
      .poll(() => prompt.evaluate((element) => element.value))
      .toContain(link);
  const drag = (target, options) => dragAgent(page, ask, target, options);
  const root = app.append("primary", "alpha", "Ask about this message");
  const row = page.locator(`[data-message-id="${root.id}"]`);
  const bubble = row.getByText("Ask about this message", { exact: true });
  await expect(bubble).toBeVisible();
  await drag(
    page.getByRole("button", { name: "Channel actions", exact: true }),
    { valid: false },
  );
  await expect(panel).toHaveCount(0);
  await drag(bubble, {
    cancel: true,
    screenshot: testInfo.outputPath("message-drag.png"),
  });
  await expect(panel).toHaveCount(0);
  await drag(bubble, {
    duringDrag: async () => {
      await page
        .getByRole("button", { name: "Channel actions", exact: true })
        .hover();
      await expect(
        page.getByRole("status").filter({ hasText: "Drop on a message" }),
      ).toBeVisible();
    },
  });
  await expect(panel).toHaveCount(0);
  await drag(bubble);
  const messageLink = `buzz://message?channel=alpha&id=${root.id}`;
  await expectDraft(messageLink);
  await expect(
    panel.getByText(
      "Solo preferences or channel creation are unavailable. Your draft is saved.",
      { exact: true },
    ),
  ).toHaveCount(0);
  const messageReference = prompt
    .locator("[data-source]")
    .filter({ hasText: "Ask about this message" });
  await expect(messageReference).toBeVisible();
  await prompt.pressSequentially("Explain this");
  await expectDraft(messageLink);
  await page.screenshot({ path: testInfo.outputPath("attached-message.png") });
  await prompt.evaluate((element) => {
    const source = element.querySelector("[data-source]").dataset.source;
    element.setSelectionRange(0, source.length);
  });
  await prompt.press("Backspace");
  await expect(messageReference).toHaveCount(0);
  await expect
    .poll(() => prompt.evaluate((element) => element.value))
    .not.toContain(messageLink);
  await expect(prompt).toContainText("Explain this");
  await page.keyboard.press("Escape");
  const beta = page.locator('[data-channel-id="beta"]');
  await drag(beta);
  await expect(prompt).toContainText("Explain this");
  await expectDraft("buzz://channel/beta");
  await page.screenshot({ path: testInfo.outputPath("sidebar-drop.png") });
  await page.keyboard.press("Escape");
  // A Solo item in the left nav uses the same address as its Copy link action.
  await drag(page.locator(`[data-solo-destination-id="${earlier}"]`));
  await expectDraft(`buzz://channel/${earlier}`);
  await page.keyboard.press("Escape");
  await hoverMessage(row);
  await row.getByRole("button", { name: "Reply", exact: true }).click();
  const thread = page.getByRole("region", { name: "Thread messages" });
  await expect(thread.locator(`[data-message-id="${root.id}"]`)).toBeVisible();
  await expect(thread).toHaveAttribute("aria-busy", "false");
  const title = page.getByRole("tab", {
    name: "Ask about this message",
    exact: true,
  });
  await drag(title);
  await expectDraft(messageLink);
  await expectDraft("buzz://channel/beta");
  await expect(prompt).toContainText("Explain this");
  await page.keyboard.press("Escape");
  const url = `buzz://repo?owner=${"a".repeat(64)}&d=example`;
  const object = app.append("primary", "alpha", `[Example repository](${url})`);
  const objectLink = page
    .locator(`[data-message-id="${object.id}"]`)
    .getByRole("link", { name: "Example repository" });
  await expect(objectLink).toBeVisible();
  await drag(objectLink);
  await expectDraft(url);
  await page.keyboard.press("Escape");
  // A plain click still opens the normal prompt after a drag.
  await ask.click();
  await expect(prompt).toBeEditable();
  await page.keyboard.press("Escape");
  await page.reload();
  await ask.click();
  await expect(prompt.getByText("Beta", { exact: true })).toBeVisible();
  await expectDraft("buzz://channel/beta");
  await expect(prompt).toContainText("Explain this");
  expect(
    app.report.publications.filter(({ event }) => event.kind === 9),
  ).toHaveLength(0);
});

test.describe("inline threads", () => {
  test.use({ threadPlacement: "inline" });
  test("the agent can attach a thread from its sheet title", async ({
    page,
    app,
  }, testInfo) => {
    await page.setViewportSize({ width: 800, height: 900 });
    await open(page, app);
    await page.evaluate(() => {
      document.documentElement.classList.add("dark");
      document.documentElement.dataset.colorMode = "dark";
      document.documentElement.style.fontSize = "20px";
    });
    const root = app.append("primary", "alpha", "Explain this inline thread");
    const row = page.locator(`[data-message-id="${root.id}"]`);
    await hoverMessage(row);
    await row.getByRole("button", { name: "Reply", exact: true }).click();
    const history = page.getByRole("region", { name: "Thread messages" });
    await expect(history).toHaveAttribute("aria-busy", "false");
    const title = page.locator("[data-ask-thread]");
    const ask = page.getByRole("button", { name: "Ask an agent", exact: true });
    await dragAgent(page, ask, title, {
      screenshot: testInfo.outputPath("inline-thread-drag.png"),
    });
    const prompt = page
      .getByRole("dialog", { name: "Ask an agent", exact: true })
      .getByRole("textbox");
    await expect
      .poll(() => prompt.evaluate((element) => element.value))
      .toContain(`buzz://message?channel=alpha&id=${root.id}`);
    await expect(
      page.getByText(
        "Solo preferences or channel creation are unavailable. Your draft is saved.",
        { exact: true },
      ),
    ).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath("inline-thread-ask.png"),
    });
    expect(
      app.report.publications.filter(({ event }) => event.kind === 9),
    ).toHaveLength(0);
  });
});

test("a source chat reopens and posts an answer only after reviewing its draft", async ({
  page,
  app,
}, testInfo) => {
  await open(page, app);
  const root = app.append(
    "primary",
    "alpha",
    "A source worth discussing. " +
      "More background for the discussion. ".repeat(12),
  );
  const row = page
    .getByRole("region", { name: "Channel message history", exact: true })
    .locator(`[data-message-id="${root.id}"]`);
  const ask = page.getByRole("button", { name: "Ask an agent", exact: true });
  const panel = page.getByRole("dialog", { name: "Ask an agent", exact: true });
  await dragAgent(
    page,
    ask,
    row.getByText(/A source worth discussing\. More background/),
  );
  const prompt = panel.getByRole("textbox");
  await expect(prompt).toContainText("A source worth discussing");
  await expect(prompt).not.toContainText("More background for the discussion.");
  await prompt.pressSequentially("Explain the tradeoffs");
  await prompt.press("Enter");
  await expect.poll(() => app.report.soloCreations?.length ?? 0).toBe(1);
  const creation = app.report.soloCreations[0];
  const chatId = creation.tags.find(([key]) => key === "h")[1];
  await expect(panel.getByRole("region", { name: "Chat sources" })).toHaveCount(
    0,
  );
  // Source data is ordinary metadata; the prompt remains its only initial message.
  expect(creation.tags.find(([key]) => key === "about")[1]).toContain(root.id);
  await expect
    .poll(
      () =>
        app.report.publications.filter(
          ({ event }) =>
            event.kind === 9 &&
            event.tags.some(([key, id]) => key === "h" && id === chatId),
        ).length,
    )
    .toBe(1);
  const firstMessage = app.report.publications.find(
    ({ event }) =>
      event.kind === 9 &&
      event.tags.some(([key, id]) => key === "h" && id === chatId),
  ).event;
  expect(firstMessage.content).toContain(root.id);
  expect(firstMessage.content).toContain("…");
  expect(firstMessage.content).not.toContain(
    "More background for the discussion.",
  );
  // Wait for the real broker's new-channel subscription before a fixture reply.
  await expect
    .poll(() =>
      app.report.liveRequests.some(({ filters }) =>
        filters.some((filter) => filter["#h"]?.includes(chatId)),
      ),
    )
    .toBe(true);
  app.append(
    "primary",
    chatId,
    "Consider this answer before sharing",
    true,
    false,
  );
  const answer = panel
    .locator("[data-ask-message]")
    .filter({ hasText: "Consider this answer before sharing" });
  await expect(answer).toBeVisible();
  const sourcePosts = () =>
    app.report.publications.filter(
      ({ event }) =>
        event.kind === 9 &&
        event.tags.some(([key, id]) => key === "h" && id === "alpha"),
    );
  expect(sourcePosts()).toHaveLength(0);
  await page.screenshot({ path: testInfo.outputPath("ask-source-answer.png") });
  await panel
    .locator(`a[href="buzz://message?channel=alpha&id=${root.id}"]`)
    .first()
    .click();
  await expect(panel).toHaveCount(0);
  const shortcut = page.getByRole("menuitem", {
    name: "Open your agent chat",
    exact: true,
  });
  const showShortcut = async () => {
    await hoverMessage(row);
    await row
      .getByRole("button", { name: "More message actions", exact: true })
      .click();
    await expect(shortcut).toBeVisible();
  };
  await showShortcut();
  await shortcut.click();
  await expect(answer).toBeVisible();
  await page.reload();
  // A real source composer holds a note before we return the answer.
  await row
    .getByText(/A source worth discussing\. More background/)
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Reply", exact: true }).click();
  const reply = page.getByRole("textbox", {
    name: "Reply to thread",
    exact: true,
  });
  await reply.fill("My note before the answer");
  // The same private shortcut is also reachable through the context menu.
  await row
    .getByText(/A source worth discussing\. More background/)
    .click({ button: "right" });
  await expect(shortcut).toBeVisible();
  await shortcut.click();
  await expect(answer).toBeVisible();
  await answer.getByRole("button", { name: "Post back", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(reply).toContainText("My note before the answer");
  await expect(
    page.getByRole("button", { name: "Remove forwarded message", exact: true }),
  ).toBeVisible();
  expect(sourcePosts()).toHaveLength(0);
  await expect(
    page.getByText("Consider this answer before sharing", { exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("ask-post-back-draft.png"),
  });
  const form = reply.locator("xpath=ancestor::form");
  await form.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(() => sourcePosts().length).toBe(1);
  expect(sourcePosts()[0].event.content).toContain("My note before the answer");
  expect(sourcePosts()[0].event.tags).toContainEqual([
    "e",
    root.id,
    "",
    "reply",
  ]);
});

test("post-back lets the person choose among sources", async ({
  page,
  app,
}) => {
  const agent =
    "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
  const root = app.append(
    "primary",
    "alpha",
    "Choose where this answer belongs",
    false,
  );
  const other = app.append(
    "primary",
    "alpha",
    "A different discussion in the same channel",
    false,
  );
  app.append(
    "primary",
    earlier,
    "An answer with two possible destinations",
    false,
    false,
  );
  app.serveMembers(earlier, [agent]);
  app.setChannelMetadata(earlier, [
    ["name", "A source discussion"],
    ["t", "stream"],
    ["private"],
    ["t", "buzz.solo"],
    ["P", root.pubkey],
    [
      "about",
      `Ask about:\nbuzz://message?channel=alpha&id=${root.id}\nbuzz://message?channel=alpha&id=${other.id}\nbuzz://channel/beta\n\nPost back there only when asked.`,
    ],
  ]);
  await open(page, app);
  await page.evaluate(
    async ({ agent, channel }) => {
      const session = window.localAgentFixture
        .services()
        .relay.snapshot().session;
      await session.sidebarPreferences.ensure();
      await session.sidebarPreferences.createAndAssign(channel, {
        id: `ask-agent:${agent}`,
        name: "Chats with Local tester",
      });
    },
    { agent, channel: earlier },
  );
  await page.getByRole("button", { name: "Ask an agent", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Ask an agent", exact: true });
  await panel.getByRole("button", { name: /^A source discussion/ }).click();
  const answer = panel
    .locator("[data-ask-message]")
    .filter({ hasText: "An answer with two possible destinations" });
  const destination =
    "Message 2 in #Alpha · A different discussion in the same channel";
  await answer.getByRole("button", { name: "Post back…", exact: true }).click();
  await expect(
    page.getByRole("menuitem", { name: "#Beta", exact: true }),
  ).toBeVisible();
  await page.getByRole("menuitem", { name: destination, exact: true }).click();
  await expect(panel).toHaveCount(0);
  const composer = page.getByRole("textbox", {
    name: "Reply to thread",
    exact: true,
  });
  await expect(composer).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Remove forwarded message", exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "Thread messages" })
      .locator(`[data-message-id="${other.id}"]`),
  ).toBeVisible();
  expect(
    app.report.publications.filter(({ event }) => event.kind === 9),
  ).toHaveLength(0);
});
