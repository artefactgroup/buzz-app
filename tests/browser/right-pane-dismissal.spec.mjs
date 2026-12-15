import { expect } from "./fixture.mjs";
import { diskTest as test } from "./disk-profile.mjs";
import { activate, open } from "./timeline.mjs";
import { openChannelDetails } from "./channel-details.mjs";
import { hoverMessage } from "./message-actions.mjs";

test.use({
  video: "on",
  productionBroker: true,
  readState: true,
  threadUnread: true,
  pluginFixtures: true,
  historyCounts: { alpha: 20, beta: 20 },
});

async function start(page, app) {
  await open(page, app);
  for (const channel of ["beta", "alpha"]) {
    await page.locator(`button[data-channel-id="${channel}"]`).click();
    await expect(
      page.getByRole("textbox", {
        name: `Message #${channel === "alpha" ? "Alpha" : "Beta"}`,
        exact: true,
      }),
    ).toBeVisible();
  }
  const roots = app.histories
    .get("primary/alpha")
    .filter((row) => row.content.startsWith("Thread root"));
  const tabs = page.locator(
    '[data-panel-workspace] [role="tab"][data-tab-value^="thread:"]',
  );
  const openThread = async (index) => {
    // A restored channel can paint before its new presentation owns actions.
    await expect
      .poll(() =>
        page.evaluate(() => window.fixtureNavigation.snapshot().status),
      )
      .toBe("opened");
    await activate(
      page
        .locator(
          `[data-channel-timeline="alpha"] [data-message-id="${roots[index].id}"]`,
        )
        .getByRole("button", { name: /^View thread:/ }),
    );
    await expect(
      page
        .getByRole("complementary", { name: "Thread", exact: true })
        .getByText(`Thread root ${index}`, { exact: true }),
    ).toBeVisible();
  };
  const address = () =>
    page.evaluate(() => window.fixtureNavigation.snapshot());
  return { roots, tabs, openThread, address };
}

async function traverse(page, direction, testInfo) {
  if (testInfo.project.name !== "chromium") {
    await (direction === "back" ? page.goBack() : page.goForward());
    return;
  }
  // Playwright's mouse wrapper only accepts left/right/middle. CDP exposes
  // the actual auxiliary mouse buttons, which exercise browser traversal.
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: 5,
      y: 5,
      button: direction,
      buttons: direction === "back" ? 8 : 16,
      clickCount: 1,
    });
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: 5,
      y: 5,
      button: direction,
      buttons: 0,
      clickCount: 1,
    });
  } finally {
    await session.detach();
  }
}

test("GitHub visits restore through native history and reload; X skips their retired visits", async ({
  page,
  app,
}) => {
  // Keep the navigation probe but disable the fixture's intentional catch-all
  // panel so this exercises the real bundled GitHub owner.
  await page.addInitScript(() =>
    localStorage.setItem(
      "buzzodz.plugins.v1",
      JSON.stringify({ version: 2, enabled: { "fixture.notes": false } }),
    ),
  );
  const { address } = await start(page, app);
  await page.route(
    "https://api.github.com/repos/sample/project/pulls/*",
    (route) =>
      route.fulfill({
        json: {
          title: "Fixture change",
          state: "open",
          user: { login: "fixture" },
          body: "Read-only fixture content",
        },
      }),
  );
  const channelVisit = (await address()).entry.id;
  const tabs = page.locator(
    '[data-panel-workspace] [role="tab"][data-tab-value^="buzz.github/object:"]',
  );
  const panel = page.getByRole("complementary", {
    name: "GitHub",
    exact: true,
  });
  const target = "https://github.com/sample/project/pull/42";
  app.append("primary", "alpha", `Review ${target}`);
  // A pasted pull request link is named for it, with the title read.
  await activate(
    page.getByRole("link", {
      name: "project#42 · Fixture change",
      exact: true,
    }),
  );
  await expect(
    panel.getByRole("heading", { name: "Fixture change #42", exact: true }),
  ).toBeVisible();
  await page.goBack();
  await expect.poll(async () => (await address()).entry.id).toBe(channelVisit);
  await expect(panel).toBeHidden();
  await page.goForward();
  await expect(panel).toBeVisible();
  // The saved panel is usable before the live session replaces its owner.
  // Hold that handoff so it happens during the close gesture, not by chance.
  let releaseSession;
  const heldSession = new Promise((resolve) => {
    releaseSession = resolve;
  });
  await page.route("**/api/relay/primary/session", async (route) => {
    await heldSession;
    await route.continue().catch(() => {});
  });
  await page.reload();
  await expect(
    panel.getByRole("heading", { name: "Fixture change #42", exact: true }),
  ).toBeVisible();
  const close = tabs.locator("..").getByRole("button", { name: /^Close / });
  await page.exposeFunction("releaseSession", () => releaseSession());
  await close.evaluate((element) => {
    element.addEventListener(
      "pointerdown",
      () => {
        void window.releaseSession();
      },
      { once: true },
    );
  });
  try {
    // CI's failed native click spanned about 194 ms. A held press lets the
    // live handoff land between down/up; this is gesture duration, not a
    // readiness sleep or retry. All history assertions below stay intact.
    await close.click({ delay: 150 });
  } finally {
    releaseSession();
  }
  await expect.poll(async () => (await address()).entry.id).toBe(channelVisit);
  await page.goBack();
  await expect(
    page.getByRole("textbox", { name: "Message #Beta", exact: true }),
  ).toBeVisible();
  await page.goForward();
  await expect.poll(async () => (await address()).entry.id).toBe(channelVisit);
  await expect(tabs).toHaveCount(0);
});

// Browser-only: popstate + hashchange and native/mouse traversal cannot be
// established by the memory driver or a DOM-emulated tab state test.
test("passive Back/Forward preserves a thread; X removes its visit without an invisible stop", async ({
  page,
  app,
}) => {
  const { tabs, openThread, address } = await start(page, app);
  const channelVisit = (await address()).entry.id;
  await openThread(0);
  const threadVisit = (await address()).entry.id;
  await page.goBack();
  await expect.poll(async () => (await address()).entry.id).toBe(channelVisit);
  await expect(tabs).toHaveCount(1);
  await page.goForward();
  await expect.poll(async () => (await address()).entry.id).toBe(threadVisit);
  await expect(
    page.getByRole("textbox", { name: "Reply to thread", exact: true }),
  ).toBeVisible();
  await tabs
    .locator("xpath=..")
    .getByRole("button", { name: /^Close / })
    .click();
  await expect(tabs).toHaveCount(0);
  await expect.poll(async () => (await address()).entry.id).toBe(channelVisit);
  expect((await address()).canGoForward).toBe(false);
  await page.goBack();
  await expect(
    page.getByRole("textbox", { name: "Message #Beta", exact: true }),
  ).toBeVisible();
  await page.goForward();
  await expect.poll(async () => (await address()).entry.id).toBe(channelVisit);
  await expect(tabs).toHaveCount(0);
  await openThread(0); // Explicit reopening is still allowed.
  await expect(tabs).toHaveCount(1);
});

// Native history must retire the hinted visit before its reader can verify a root.
for (const close of [
  "X",
  "Close all tabs",
  "Close other tabs",
  "Keep unresolved",
]) {
  test(`${close} uses an unresolved reply tab's hinted thread identity`, async ({
    page,
    app,
  }) => {
    const { roots, tabs, openThread, address } = await start(page, app);
    const channelVisit = (await address()).entry;
    let kept = channelVisit;
    if (close === "Close other tabs") {
      await openThread(1);
      kept = (await address()).entry;
    }
    const reply = "e".repeat(64);
    let release;
    let requested = false;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    await page.route("**/api/relay/primary/query", async (route) => {
      if (
        route
          .request()
          .postDataJSON()
          .some((filter) => filter.ids?.includes(reply))
      ) {
        requested = true;
        await held;
      }
      await route.continue().catch(() => {});
    });
    const target = {
      ...channelVisit.target,
      messageId: reply,
      threadRootId: roots[0].id,
    };
    const pendingTab = page.locator(
      `[data-panel-workspace] [role="tab"][data-tab-value="thread:alpha:${roots[0].id}"]`,
    );
    try {
      await page.evaluate((target) => {
        void window.fixtureNavigation.open(target);
      }, target);
      await expect.poll(() => requested).toBe(true);
      await expect(pendingTab).toHaveAttribute("aria-selected", "true");
      if (close === "Keep unresolved") {
        await page.evaluate((target) => window.fixtureNavigation.open(target), {
          ...target,
          messageId: roots[1].id,
          threadRootId: roots[1].id,
        });
        await pendingTab.click({ button: "right" });
        await page
          .getByRole("menuitem", { name: "Close other tabs", exact: true })
          .click();
        await expect
          .poll(async () => (await address()).entry.target)
          .toEqual(target);
        await expect(pendingTab).toHaveAttribute("aria-selected", "true");
        await expect(tabs).toHaveCount(1);
      } else {
        if (close === "X") {
          await pendingTab
            .locator("..")
            .getByRole("button", { name: /^Close / })
            .click();
        } else {
          await (close === "Close other tabs"
            ? tabs.first()
            : pendingTab
          ).click({ button: "right" });
          await page
            .getByRole("menuitem", { name: close, exact: true })
            .click();
        }
        await expect.poll(async () => (await address()).entry).toEqual(kept);
        expect((await address()).canGoForward).toBe(false);
        await expect(pendingTab).toHaveCount(0);
        await page.goBack();
        await expect
          .poll(async () => (await address()).entry.target)
          .toMatchObject({
            kind: "conversation",
            channelId: close === "Close other tabs" ? "alpha" : "beta",
          });
        await page.goForward();
        await expect.poll(async () => (await address()).entry).toEqual(kept);
        await expect(pendingTab).toHaveCount(0);
      }
    } finally {
      release();
    }
  });
}

test("X on an inactive thread skips its visits through native history while preserving the selected thread", async ({
  page,
  app,
}, testInfo) => {
  const { tabs, openThread, address } = await start(page, app);
  const channelVisit = (await address()).entry.id;
  await openThread(0);
  await openThread(1);
  const selectedVisit = (await address()).entry.id;
  await tabs
    .first()
    .locator("xpath=..")
    .getByRole("button", { name: /^Close / })
    .click();
  await expect(tabs).toHaveCount(1);
  expect((await address()).entry.id).toBe(selectedVisit);
  await traverse(page, "back", testInfo);
  await expect.poll(async () => (await address()).entry.id).toBe(channelVisit);
  await traverse(page, "forward", testInfo);
  await expect.poll(async () => (await address()).entry.id).toBe(selectedVisit);
  await expect(tabs).toHaveCount(1);
  await expect(
    page
      .getByRole("complementary", { name: "Thread", exact: true })
      .getByText("Thread root 1", { exact: true }),
  ).toBeVisible();
});

test("both panes restore after a full browser restart", async ({
  app,
  disk,
}) => {
  const page = await disk.open();
  const { tabs, openThread, address } = await start(page, app);
  const replyToNew = async (title) => {
    const root = app.append("primary", "alpha", title);
    const row = page.locator(
      `[data-channel-timeline="alpha"] [data-message-id="${root.id}"]`,
    );
    await hoverMessage(row);
    await row.getByRole("button", { name: "Reply", exact: true }).click();
    return root;
  };
  const mainStrip = (page) =>
    page.getByRole("tablist", { name: "Channel tabs" });
  const mainThreads = (page) =>
    mainStrip(page).locator('[role="tab"][data-tab-value^="thread:"]');
  const conversation = (page) =>
    mainStrip(page).getByRole("tab", { name: "Alpha", exact: true });

  await openThread(0);
  await openThread(1);
  await replyToNew("Planning thread");
  await expect(tabs).toHaveText([
    "Thread root 0",
    "Thread root 1",
    "Planning thread",
  ]);
  // Save a non-chronological order and a selection other than the first tab.
  await tabs.last().press("Alt+Shift+ArrowLeft");
  const arranged = ["Thread root 0", "Planning thread", "Thread root 1"];
  await expect(tabs).toHaveText(arranged);

  await page.evaluate(() => {
    localStorage.setItem("buzz-thread-placement.v1", "main");
    window.dispatchEvent(new Event("buzz-thread-placement-changed"));
  });
  await replyToNew("Design thread");
  await expect(mainThreads(page)).toHaveText(["Design thread"]);
  await conversation(page).click();
  const reviewRoot = await replyToNew("Review thread");
  await expect(mainThreads(page)).toHaveText([
    "Design thread",
    "Review thread",
  ]);
  await expect.poll(address).toMatchObject({
    status: "opened",
    entry: { target: { threadRootId: reviewRoot.id } },
  });
  const reviewUrl = page.url();
  await mainThreads(page).last().press("Alt+Shift+ArrowLeft");
  const mainOrder = ["Review thread", "Design thread"];
  await expect(mainThreads(page)).toHaveText(mainOrder);
  await expect(tabs).toHaveText(arranged);
  await tabs.last().click();
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
  await expect(mainThreads(page).first()).toHaveAttribute(
    "aria-selected",
    "true",
  );

  // Unopened tabs can have fallback names until their roots are read. Check
  // the exact visible tab identities and order, then check the selected reader.
  const tabIds = (strip) =>
    strip.evaluateAll((tabs) => tabs.map((tab) => tab.dataset.tabValue));
  const expectedMain = await tabIds(mainThreads(page));
  const expectedSide = await tabIds(tabs);

  // Stop the browser and start a fresh process on the same disposable profile.
  const reopened = await disk.open();
  await reopened.goto(app.origin);
  const side = reopened.getByRole("tablist", { name: "Panel tabs" });
  const restored = side.getByRole("tab");
  await expect.poll(() => tabIds(restored)).toEqual(expectedSide);
  await expect(restored.last()).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => tabIds(mainThreads(reopened))).toEqual(expectedMain);
  await expect(conversation(reopened)).toHaveAttribute("aria-selected", "true");
  await expect(
    reopened
      .getByRole("complementary", { name: "Thread", exact: true })
      .getByText("Thread root 1", { exact: true }),
  ).toBeVisible();
  // A fresh start at the thread's address reuses its main tab even when
  // new openings default to inline. Open a document, not a hash jump.
  await reopened.evaluate(() => {
    localStorage.setItem("buzz-thread-placement.v1", "inline");
  });
  const routed = new URL(reviewUrl);
  routed.searchParams.set("restart", "thread");
  await reopened.goto(routed.href);
  await expect.poll(() => tabIds(mainThreads(reopened))).toEqual(expectedMain);
  await expect(mainThreads(reopened).first()).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect.poll(() => tabIds(restored)).toEqual(expectedSide);
  await expect(
    reopened
      .locator("[data-main-workspace]")
      .getByRole("textbox", { name: "Reply to thread", exact: true }),
  ).toBeVisible();
  const close = (tab) =>
    tab.locator("xpath=..").getByRole("button", { name: /^Close / });
  await close(mainThreads(reopened).first()).click();
  await expect
    .poll(() => tabIds(mainThreads(reopened)))
    .toEqual(expectedMain.slice(1));
  await close(restored.first()).click();
  await expect.poll(() => tabIds(restored)).toEqual(expectedSide.slice(1));
  const toggle = reopened.getByRole("button", { name: "Toggle tab pane" });
  await toggle.click();
  // Hide is the last change. Reopen immediately with no storage poll or wait.
  const again = await disk.open();
  await again.goto(app.origin);
  await expect
    .poll(() => tabIds(mainThreads(again)))
    .toEqual(expectedMain.slice(1));
  await expect(conversation(again)).toHaveAttribute("aria-selected", "true");
  const restoredToggle = again.getByRole("button", {
    name: "Toggle tab pane",
  });
  await expect(restoredToggle).toHaveAttribute("aria-expanded", "false");
  const againSide = again.getByRole("tablist", { name: "Panel tabs" });
  await expect(againSide).toBeHidden();
  await restoredToggle.click();
  const againTabs = againSide.getByRole("tab");
  await expect.poll(() => tabIds(againTabs)).toEqual(expectedSide.slice(1));
  await expect(againTabs.last()).toHaveAttribute("aria-selected", "true");
});

test("a cold thread closes to its own channel in place", async ({
  page,
  app,
}) => {
  const { tabs, openThread, address } = await start(page, app);
  await openThread(0);
  // Reload the existing valid thread URL without a managed predecessor.
  await page.evaluate(() => history.replaceState(null, ""));
  await page.reload();
  await expect(
    page.getByRole("textbox", { name: "Reply to thread", exact: true }),
  ).toBeVisible();
  await tabs
    .locator("xpath=..")
    .getByRole("button", { name: /^Close / })
    .click();
  await expect(tabs).toHaveCount(0);
  await expect(
    page.getByRole("textbox", { name: "Message #Alpha", exact: true }),
  ).toBeVisible();
  await expect
    .poll(async () => (await address()).entry.target)
    .toMatchObject({ kind: "conversation", channelId: "alpha" });
  expect((await address()).entry.target.messageId).toBeUndefined();
  expect((await address()).canGoBack).toBe(false);
});

test("X after a reload skips the thread's visits from before it", async ({
  page,
  app,
}) => {
  const { tabs, openThread, address } = await start(page, app);
  const alphaVisit = (await address()).entry.id;
  await openThread(0);
  const showChannel = async (channel, name) => {
    await page.locator(`button[data-channel-id="${channel}"]`).click();
    await expect(
      page.getByRole("textbox", { name: `Message #${name}`, exact: true }),
    ).toBeVisible();
    return (await address()).entry.id;
  };
  const betaVisit = await showChannel("beta", "Beta");
  const laterAlphaVisit = await showChannel("alpha", "Alpha");
  await openThread(0);
  await page.reload();
  await expect(
    page.getByRole("textbox", { name: "Reply to thread", exact: true }),
  ).toBeVisible();
  await tabs
    .locator("xpath=..")
    .getByRole("button", { name: /^Close / })
    .click();
  await expect(tabs).toHaveCount(0);
  await expect
    .poll(async () => (await address()).entry.id)
    .toBe(laterAlphaVisit);
  await page.goBack();
  await expect.poll(async () => (await address()).entry.id).toBe(betaVisit);
  // The thread's visit before the reload is retired with the one closed.
  await page.goBack();
  await expect.poll(async () => (await address()).entry.id).toBe(alphaVisit);
  await expect(tabs).toHaveCount(0);
  await page.goForward();
  await expect.poll(async () => (await address()).entry.id).toBe(betaVisit);
  await page.goForward();
  await expect
    .poll(async () => (await address()).entry.id)
    .toBe(laterAlphaVisit);
  expect((await address()).canGoForward).toBe(false);
});

test("closing the selected thread returns to its surviving neighbour and Back leaves that thread", async ({
  page,
  app,
}) => {
  const { tabs, openThread, address } = await start(page, app);
  const channelVisit = (await address()).entry.id;
  await openThread(0);
  const firstVisit = (await address()).entry.id;
  await openThread(1);
  await tabs
    .last()
    .locator("xpath=..")
    .getByRole("button", { name: /^Close / })
    .click();
  await expect(tabs).toHaveCount(1);
  await expect.poll(async () => (await address()).entry.id).toBe(firstVisit);
  await page.goBack();
  await expect.poll(async () => (await address()).entry.id).toBe(channelVisit);
  await page.goForward();
  await expect.poll(async () => (await address()).entry.id).toBe(firstVisit);
  await expect(tabs).toHaveCount(1);
});

async function openGitHub(page, app) {
  await page.route(
    "https://api.github.com/repos/sample/project/pulls/*",
    (route) =>
      route.fulfill({
        json: {
          title: "Bulk close fixture",
          state: "open",
          user: { login: "fixture" },
          body: "Read-only fixture content",
        },
      }),
  );
  const target = "https://github.com/sample/project/pull/43";
  app.append("primary", "alpha", `Review ${target}`);
  // A pasted pull request link is named for it, with the title read.
  await activate(
    page.getByRole("link", {
      name: "project#43 · Bulk close fixture",
      exact: true,
    }),
  );
  await expect(
    page.getByRole("heading", { name: "Bulk close fixture #43", exact: true }),
  ).toBeVisible();
  return page.locator(
    '[data-panel-workspace] [role="tab"][data-tab-value^="buzz.github/object:"]',
  );
}

test("Close others keeps channel details visible when its routed threads are retired", async ({
  page,
  app,
}) => {
  const { openThread, address } = await start(page, app);
  const channelVisit = (await address()).entry.id;
  await openThread(0);
  await openThread(1);
  await openChannelDetails(page);
  const settings = page.getByRole("tab", {
    name: "Channel settings",
    exact: true,
  });
  await expect(settings).toHaveAttribute("aria-selected", "true");
  await settings.click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "Close other tabs", exact: true })
    .click();
  await expect.poll(async () => (await address()).entry.id).toBe(channelVisit);
  await expect(settings).toBeVisible();
  await expect(settings).toHaveAttribute("aria-selected", "true");
  await expect(settings).toBeFocused();
  await page.goBack();
  await expect(
    page.getByRole("textbox", { name: "Message #Beta", exact: true }),
  ).toBeVisible();
  await page.goForward();
  await expect.poll(async () => (await address()).entry.id).toBe(channelVisit);
  await expect(settings).toHaveAttribute("aria-selected", "true");
  await openThread(0);
  await expect(settings).toHaveCount(0); // The keep intent cannot outlive its return.
});

// These prove native history skipping after one batch, including visits belonging
// to inactive closed tabs. Store-only tests cannot establish popstate traversal.
test("Close all retires mixed active and inactive content visits", async ({
  page,
  app,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem(
      "buzzodz.plugins.v1",
      JSON.stringify({ version: 2, enabled: { "fixture.notes": false } }),
    ),
  );
  const { tabs, openThread, address } = await start(page, app);
  const channelVisit = (await address()).entry.id;
  await openThread(0);
  await openThread(1);
  await openGitHub(page, app);
  await tabs.first().click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "Close all tabs", exact: true })
    .click();
  await expect.poll(async () => (await address()).entry.id).toBe(channelVisit);
  await expect(page.locator('[data-panel-workspace] [role="tab"]')).toHaveCount(
    0,
  );
  await page.goBack();
  await expect(
    page.getByRole("textbox", { name: "Message #Beta", exact: true }),
  ).toBeVisible();
  await page.goForward();
  await expect.poll(async () => (await address()).entry.id).toBe(channelVisit);
  await expect(page.locator('[data-panel-workspace] [role="tab"]')).toHaveCount(
    0,
  );
  expect((await address()).canGoForward).toBe(false);
});

for (const keep of ["thread", "GitHub"]) {
  test(`Close others preserves an inactive ${keep} and retires every other content visit`, async ({
    page,
    app,
  }) => {
    await page.addInitScript(() =>
      localStorage.setItem(
        "buzzodz.plugins.v1",
        JSON.stringify({ version: 2, enabled: { "fixture.notes": false } }),
      ),
    );
    const { tabs, openThread, address } = await start(page, app);
    const channelVisit = (await address()).entry.id;
    await openThread(0);
    const threadVisit = (await address()).entry.id;
    await openThread(1);
    const github = await openGitHub(page, app);
    const githubVisit = (await address()).entry.id;
    await tabs.last().click();
    const kept = keep === "thread" ? tabs.first() : github;
    const keptVisit = keep === "thread" ? threadVisit : githubVisit;
    await kept.click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Close other tabs", exact: true })
      .click();
    await expect.poll(async () => (await address()).entry.id).toBe(keptVisit);
    await expect(kept).toHaveAttribute("aria-selected", "true");
    await expect(kept).toBeFocused();
    await expect(
      page.locator('[data-panel-workspace] [role="tab"]'),
    ).toHaveCount(1);
    await page.goBack();
    await expect
      .poll(async () => (await address()).entry.id)
      .toBe(channelVisit);
    await page.goForward();
    await expect.poll(async () => (await address()).entry.id).toBe(keptVisit);
    await expect(kept).toHaveAttribute("aria-selected", "true");
    await expect(
      page.locator('[data-panel-workspace] [role="tab"]'),
    ).toHaveCount(1);
    expect((await address()).canGoForward).toBe(false);
  });
}
