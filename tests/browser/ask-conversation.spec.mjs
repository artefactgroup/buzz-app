import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";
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
