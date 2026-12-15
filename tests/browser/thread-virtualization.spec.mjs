import { fileURLToPath } from "node:url";
import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { expect, test } from "./fixture.mjs";
import { hoverMessage } from "./message-actions.mjs";
import { openPage } from "./navigation.mjs";
import {
  populateThread,
  THREAD_CHANNEL,
  threadHistory,
} from "./perf/thread-corpus.mjs";
import { settle, virtuaIdle, wheel } from "./timeline.mjs";

const MAX_BOUNDED_TOP_LEVEL = 60;
const SELECT_ALL = process.platform === "darwin" ? "Meta+a" : "Control+a";

test.use({
  productionBroker: true,
  readState: true,
  inboxThreadWindow: true,
  channelIds: ["alpha", THREAD_CHANNEL],
  channelNames: { [THREAD_CHANNEL]: "Long thread" },
  historyCounts: { alpha: 1, [THREAD_CHANNEL]: 0 },
});

function expectNoThreadErrors(app) {
  expect(
    app.report.errors.filter((message) => /ResizeObserver loop/i.test(message)),
    "no ResizeObserver loop page errors",
  ).toEqual([]);
  expect(
    app.report.consoleErrors.filter((message) =>
      /ResizeObserver loop/i.test(message),
    ),
    "no ResizeObserver loop console errors",
  ).toEqual([]);
  expect(app.report.consoleErrors, "no console errors").toEqual([]);
}

function topLevelReplyIds(replies) {
  return replies
    .filter(
      (event) =>
        !event.tags.some(
          ([key, , , marker]) => key === "e" && marker === "root",
        ),
    )
    .map((event) => event.id);
}

async function openLongThread(
  page,
  app,
  { replies = 200, mutateReplies } = {},
) {
  const root = populateThread(app, { replies });
  const extra = mutateReplies?.(app.inboxWindow);
  await page.goto(app.origin);
  await openPage(page, "Messages");
  await page.locator(`button[data-channel-id="${THREAD_CHANNEL}"]`).click();
  const channelTimeline = page.locator(
    `section[data-channel-timeline="${THREAD_CHANNEL}"]`,
  );
  const rootRow = channelTimeline.locator(`[data-message-id="${root.id}"]`);
  await expect(rootRow).toBeVisible();
  await virtuaIdle(page, channelTimeline);
  await hoverMessage(rootRow);
  const replyButton = page
    .locator('[role="group"][aria-label="Message actions"]:popover-open')
    .getByRole("button", { name: "Reply", exact: true });
  await expect(replyButton).toBeVisible();
  await replyButton.click();

  const scroller = page.getByRole("region", {
    name: "Thread messages",
    exact: true,
  });
  await expect(scroller).not.toHaveAttribute("data-positioning");
  await expect
    .poll(() => threadHistory(app, root).complete, {
      message: "relay served every page of the thread",
    })
    .toBe(true);
  await expect(
    scroller.locator(`[data-message-id="${app.inboxWindow.replies[0].id}"]`),
  ).toBeInViewport();
  await settle(page, scroller);
  return {
    root,
    scroller,
    topLevelIds: topLevelReplyIds(app.inboxWindow.replies),
    extra,
  };
}

async function readMountedState(scroller, topLevelIds) {
  return scroller.evaluate((element, expectedIds) => {
    const list = element.querySelector("ol");
    const owners = list
      ? Array.from(list.querySelectorAll(":scope > li[data-owner]")).map(
          (node) => node.dataset.owner,
        )
      : [];
    const indices = owners.map((id) => expectedIds.indexOf(id));
    const ascending =
      indices.every((index) => index >= 0) &&
      indices.every(
        (index, position) => position === 0 || index > indices[position - 1],
      );
    const port = element.getBoundingClientRect();
    const visibleRows = Array.from(
      element.querySelectorAll("ol [data-message-id]"),
    ).filter((row) => {
      const rect = row.getBoundingClientRect();
      return (
        rect.height > 0 && rect.bottom > port.top && rect.top < port.bottom
      );
    }).length;
    return {
      attrMounted: Number(element.dataset.mountedTopLevel),
      domMounted: owners.length,
      totalTopLevel: Number(list?.dataset.totalTopLevel ?? 0),
      listHeight: list?.getBoundingClientRect().height ?? 0,
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      remaining:
        element.scrollHeight - element.clientHeight - element.scrollTop,
      scrollMode: element.dataset.scrollMode,
      ascending,
      visibleRows,
    };
  }, topLevelIds);
}

async function jumpToBottom(page, scroller, latestId) {
  const jump = scroller.locator("[data-jump-to-latest]");
  if (await jump.isVisible()) {
    await jump.click();
  } else {
    await scroller.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
  }
  await expect(
    scroller.locator(`[data-message-id="${latestId}"]`),
  ).toBeInViewport();
  await expect
    .poll(() =>
      scroller.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    )
    .toBeLessThan(4);
  await expect(scroller).toHaveAttribute("data-scroll-mode", "following");
  await settle(page, scroller);
}

test("bounded DOM on a 200-reply thread, gapless scrolling, and instant vs smooth Jump to latest", async ({
  page,
  app,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const { scroller, topLevelIds } = await openLongThread(page, app, {
    replies: 200,
  });
  const latestId = app.inboxWindow.replies.at(-1).id;

  const initial = await readMountedState(scroller, topLevelIds);
  expect(initial.totalTopLevel).toBe(topLevelIds.length);
  expect(initial.attrMounted).toBe(initial.domMounted);
  expect(initial.domMounted).toBeGreaterThan(0);
  expect(initial.domMounted).toBeLessThanOrEqual(MAX_BOUNDED_TOP_LEVEL);
  expect(initial.ascending).toBe(true);
  expect(initial.listHeight).toBeGreaterThan(5000);
  expect(initial.visibleRows).toBeGreaterThan(0);

  // Scroll through top, mid, bottom, and back up via scroll positions and real wheel input.
  await scroller.hover();
  await wheel(page, 600, scroller);
  const afterWheel = await readMountedState(scroller, topLevelIds);
  expect(afterWheel.attrMounted).toBe(afterWheel.domMounted);
  expect(afterWheel.domMounted).toBeGreaterThan(0);
  expect(afterWheel.domMounted).toBeLessThanOrEqual(MAX_BOUNDED_TOP_LEVEL);
  expect(afterWheel.ascending).toBe(true);
  expect(afterWheel.visibleRows).toBeGreaterThan(0);

  const fractions = [0.25, 0.5, 0.75, 0.4, 0.1];
  for (const fraction of fractions) {
    await scroller.evaluate((el, ratio) => {
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * ratio);
    }, fraction);
    await settle(page, scroller);
    const state = await readMountedState(scroller, topLevelIds);
    expect(state.attrMounted).toBe(state.domMounted);
    expect(state.domMounted).toBeGreaterThan(0);
    expect(state.domMounted).toBeLessThanOrEqual(MAX_BOUNDED_TOP_LEVEL);
    expect(state.ascending).toBe(true);
    expect(state.visibleRows).toBeGreaterThan(0);
  }

  // Far Jump to latest (> 2 viewports away): instant directly into following.
  await scroller.evaluate((el) => {
    el.scrollTop = 0;
  });
  await settle(page, scroller);
  const beforeFar = await readMountedState(scroller, topLevelIds);
  expect(beforeFar.remaining).toBeGreaterThan(2 * beforeFar.clientHeight);

  const farObserver = await scroller.evaluateHandle((el) => {
    const modes = [];
    const observer = new MutationObserver(() => {
      modes.push(el.dataset.scrollMode);
    });
    observer.observe(el, {
      attributes: true,
      attributeFilter: ["data-scroll-mode"],
    });
    return {
      modes,
      disconnect: () => observer.disconnect(),
    };
  });
  await scroller.locator("[data-jump-to-latest]").click();
  await expect(
    scroller.locator(`[data-message-id="${latestId}"]`),
  ).toBeInViewport();
  await expect
    .poll(() =>
      scroller.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    )
    .toBeLessThan(4);
  await settle(page, scroller);
  const farModes = await farObserver.evaluate((obs) => {
    obs.disconnect();
    return obs.modes;
  });
  await farObserver.dispose();
  expect(farModes).not.toContain("jumping");
  expect(await scroller.getAttribute("data-scroll-mode")).toBe("following");

  // Near Jump to latest (<= 1.5 viewports away): smooth jump through "jumping".
  await scroller.hover();
  const nearTargetDistance = await scroller.evaluate((el) =>
    Math.round(el.clientHeight * 1.0),
  );
  await scroller.evaluate((el, dist) => {
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - dist);
  }, nearTargetDistance);
  await settle(page, scroller);
  const beforeNear = await readMountedState(scroller, topLevelIds);
  expect(beforeNear.remaining).toBeGreaterThanOrEqual(80);
  expect(beforeNear.remaining).toBeLessThanOrEqual(
    beforeNear.clientHeight * 1.5,
  );
  await expect(scroller.locator("[data-jump-to-latest]")).toBeVisible();

  const nearObserver = await scroller.evaluateHandle((el) => {
    const modes = [];
    const observer = new MutationObserver(() => {
      modes.push(el.dataset.scrollMode);
    });
    observer.observe(el, {
      attributes: true,
      attributeFilter: ["data-scroll-mode"],
    });
    return {
      modes,
      disconnect: () => observer.disconnect(),
    };
  });
  await scroller.locator("[data-jump-to-latest]").click();
  await expect
    .poll(() =>
      scroller.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    )
    .toBeLessThan(4);
  await expect(scroller).toHaveAttribute("data-scroll-mode", "following");
  await expect(
    scroller.locator(`[data-message-id="${latestId}"]`),
  ).toBeInViewport();
  await settle(page, scroller);
  const nearModes = await nearObserver.evaluate((obs) => {
    obs.disconnect();
    return obs.modes;
  });
  await nearObserver.dispose();
  expect(nearModes).toContain("jumping");
  expect(nearModes.at(-1)).toBe("following");

  expectNoThreadErrors(app);
});

test("offscreen focus hold keeps focused row mounted and empty-composer ArrowUp guard skips edit until Meta+ArrowUp", async ({
  page,
  app,
}) => {
  const { scroller, extra: ownReply } = await openLongThread(page, app, {
    replies: 199,
    mutateReplies: ({ root }) => app.reply(root.id, true, false),
  });
  await jumpToBottom(page, scroller, ownReply.id);

  const thread = page.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  const composer = thread.getByRole("textbox", { name: "Reply to thread" });
  await composer.click();
  await expect(composer).toBeFocused();

  // At the bottom, plain ArrowUp selects/focuses the newest reply row.
  await page.keyboard.press("ArrowUp");
  const ownRow = scroller.locator(`[data-message-id="${ownReply.id}"]`);
  await expect
    .poll(() => ownRow.evaluate((row) => row.contains(document.activeElement)))
    .toBe(true);

  // Scroll far up (> 3000px away, well past overscan): focused row stays mounted & active.
  await scroller.evaluate((el) => {
    el.scrollTop = 0;
  });
  await settle(page, scroller);
  const distanceFromBottom = await scroller.evaluate(
    (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
  );
  expect(distanceFromBottom).toBeGreaterThan(3000);
  await expect(ownRow).toHaveCount(1);
  expect(
    await ownRow.evaluate((row) => row.contains(document.activeElement)),
  ).toBe(true);

  // Focusing the composer releases the focus hold and unmounts the offscreen row.
  await composer.click();
  await expect(composer).toBeFocused();
  await settle(page, scroller);
  await expect(ownRow).toHaveCount(0);

  // Still scrolled far up with newest reply unmounted: plain ArrowUp must NOT enter Edit message.
  expect(await scroller.evaluate((el) => el.scrollTop)).toBeLessThan(200);
  await page.keyboard.press("ArrowUp");
  await settle(page, scroller);
  await expect(
    thread.getByRole("textbox", { name: "Edit message", exact: true }),
  ).toHaveCount(0);
  await expect(composer).toBeFocused();

  // Meta+ArrowUp explicitly opens Edit message for the viewer's own reply.
  await page.keyboard.press("Meta+ArrowUp");
  const editBox = thread.getByRole("textbox", {
    name: "Edit message",
    exact: true,
  });
  await expect(editBox).toBeVisible();
  await expect(editBox).toContainText("My reply");

  expectNoThreadErrors(app);
});

test("offscreen playing inline video holds its row mounted until paused", async ({
  page,
  app,
  browserName,
}) => {
  await page.route("**/api/relay/primary/media?**", (route) =>
    route.fulfill({
      path: fileURLToPath(
        new URL(
          "../fixtures/message-gallery/assets/sample.mp4",
          import.meta.url,
        ),
      ),
      contentType: "video/mp4",
    }),
  );

  const { scroller, extra: videoReply } = await openLongThread(page, app, {
    replies: 159,
    mutateReplies: ({ root, replies, channelId }) => {
      const videoAuthor = generateSecretKey();
      app.serveProfile(videoAuthor, { name: "Video Poster" });
      const event = finalizeEvent(
        {
          kind: 9,
          created_at: replies.at(-1).created_at + 30,
          content: "Inline thread video reply",
          tags: [
            ["h", channelId],
            ["e", root.id, "", "reply"],
            [
              "imeta",
              "url https://primary.example/media/sample.mp4",
              "m video/mp4",
            ],
          ],
        },
        videoAuthor,
      );
      replies.push(event);
      return event;
    },
  });

  await jumpToBottom(page, scroller, videoReply.id);
  const videoRow = scroller.locator(`[data-message-id="${videoReply.id}"]`);
  const video = videoRow.locator("video");
  await expect(video).toBeVisible();
  await expect
    .poll(() => video.evaluate((el) => el.readyState))
    .toBeGreaterThanOrEqual(1);

  // Start looping muted playback so the 2s fixture clip never stops on its own,
  // and mark the live <video> node so we can prove it is never remounted.
  await video.evaluate(async (el) => {
    el.dataset.playingInstance = "active";
    el.muted = true;
    el.loop = true;
    await el.play();
  });
  await expect
    .poll(() =>
      video.evaluate((el) => ({ paused: el.paused, time: el.currentTime })),
    )
    .toEqual(
      expect.objectContaining({
        paused: false,
      }),
    );
  await expect
    .poll(() => video.evaluate((el) => el.currentTime))
    .toBeGreaterThan(0);

  // Scroll far up (> 3000px away from the video row, past overscan).
  await scroller.evaluate((el) => {
    el.scrollTop = 0;
  });
  await settle(page, scroller);
  const remaining = await scroller.evaluate(
    (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
  );
  expect(remaining).toBeGreaterThan(3000);

  // Video row stays mounted with the exact same unpaused <video> element across
  // offscreen scroll frames; Linux WebKitGTK suspends muted offscreen video
  // clock ticks while keeping playback active, so assert live time advancement
  // on Chromium where offscreen muted decoding stays clocked.
  await expect(videoRow).toHaveCount(1);
  const timeAfterScroll = await video.evaluate((el) => ({
    sameNode: el.dataset.playingInstance === "active",
    paused: el.paused,
    currentTime: el.currentTime,
  }));
  expect(timeAfterScroll.sameNode).toBe(true);
  expect(timeAfterScroll.paused).toBe(false);
  expect(timeAfterScroll.currentTime).toBeGreaterThan(0);

  await scroller.evaluate((el) => {
    el.scrollTop = 300;
  });
  await settle(page, scroller);
  await expect(videoRow).toHaveCount(1);
  expect(
    await video.evaluate((el) => ({
      sameNode: el.dataset.playingInstance === "active",
      paused: el.paused,
    })),
  ).toEqual({ sameNode: true, paused: false });

  if (browserName !== "webkit") {
    await expect
      .poll(() =>
        video.evaluate(
          (el, before) => !el.paused && el.currentTime !== before,
          timeAfterScroll.currentTime,
        ),
      )
      .toBe(true);
  }

  // Pausing releases the media pin and unmounts the offscreen row.
  await video.evaluate((el) => {
    el.pause();
  });
  await expect(videoRow).toHaveCount(0);

  expectNoThreadErrors(app);
});

test("grow-only cross-row text selection preserves traversed rows and Cmd+A stays bounded", async ({
  page,
  app,
}) => {
  const START_INDEX = 2;
  const SPAN_COUNT = 25;
  const END_INDEX = START_INDEX + SPAN_COUNT;
  const START_MARKER = "Selection anchor start marker alpha.";
  const END_MARKER = "Selection focus end marker omega.";

  const { scroller, topLevelIds } = await openLongThread(page, app, {
    replies: 160,
    mutateReplies: ({ root, replies, channelId }) => {
      const topIndices = replies
        .map((event, index) => ({ event, index }))
        .filter(
          ({ event }) =>
            !event.tags.some(
              ([key, , , marker]) => key === "e" && marker === "root",
            ),
        )
        .map(({ index }) => index);
      const replaceTop = (topPos, content) => {
        const listIdx = topIndices[topPos];
        const prev = replies[listIdx];
        const author = generateSecretKey();
        app.serveProfile(author, { name: `Marker Author ${topPos}` });
        replies[listIdx] = finalizeEvent(
          {
            kind: 9,
            created_at: prev.created_at,
            content,
            tags: [
              ["h", channelId],
              ["e", root.id, "", "reply"],
            ],
          },
          author,
        );
      };
      replaceTop(START_INDEX, START_MARKER);
      replaceTop(END_INDEX, END_MARKER);
    },
  });

  const startId = topLevelIds[START_INDEX];
  const endId = topLevelIds[END_INDEX];
  const expectedSpan = topLevelIds.slice(START_INDEX, END_INDEX + 1);

  // Anchor a non-collapsed text selection inside startId.
  const startRow = scroller.locator(`[data-message-id="${startId}"]`);
  await expect(startRow).toBeVisible();
  await startRow.evaluate((row) => {
    const paragraph = row.querySelector("[data-message-action-anchor] p");
    const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
    const text = walker.nextNode();
    const selection = window.getSelection();
    selection.setBaseAndExtent(text, 0, text, Math.min(12, text.length));
  });

  // Scroll downward in steps, extending selection onto newly visible rows until endId is reached.
  for (let step = 0; step < 60; step++) {
    const reached = await scroller.evaluate((el, targetId) => {
      const endNode = el.querySelector(
        `[data-message-id="${targetId}"] [data-message-action-anchor] p`,
      );
      const selection = window.getSelection();
      if (endNode) {
        const walker = document.createTreeWalker(endNode, NodeFilter.SHOW_TEXT);
        let lastText = null;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          lastText = node;
        }
        if (lastText) {
          selection.extend(lastText, lastText.length);
          return true;
        }
      }
      const port = el.getBoundingClientRect();
      const visible = Array.from(
        el.querySelectorAll(
          "ol > li[data-owner] [data-message-action-anchor] p",
        ),
      ).filter((p) => {
        const rect = p.getBoundingClientRect();
        return (
          rect.height > 0 && rect.bottom > port.top && rect.top < port.bottom
        );
      });
      const lowest = visible.at(-1);
      if (lowest) {
        const walker = document.createTreeWalker(lowest, NodeFilter.SHOW_TEXT);
        let lastText = null;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          lastText = node;
        }
        if (lastText) selection.extend(lastText, lastText.length);
      }
      el.scrollTop += Math.round(el.clientHeight * 0.45);
      return false;
    }, endId);
    await settle(page, scroller);
    if (reached) break;
  }

  // Ensure startRow has scrolled far past overscan while remaining mounted.
  const spanState = await scroller.evaluate(
    (el, [spanIds, firstId]) => {
      const mounted = new Set(
        Array.from(el.querySelectorAll("ol > li[data-owner]")).map(
          (node) => node.dataset.owner,
        ),
      );
      const firstNode = el.querySelector(`ol > li[data-owner="${firstId}"]`);
      const port = el.getBoundingClientRect();
      const aboveViewportPx = firstNode
        ? port.top - firstNode.getBoundingClientRect().bottom
        : 0;
      return {
        allMounted: spanIds.every((id) => mounted.has(id)),
        mountedCount: mounted.size,
        aboveViewportPx,
        selectedText: window.getSelection()?.toString() ?? "",
      };
    },
    [expectedSpan, startId],
  );
  expect(spanState.allMounted, "every traversed row remains mounted").toBe(
    true,
  );
  expect(
    spanState.aboveViewportPx,
    "start row scrolled past overscan while held",
  ).toBeGreaterThan(1500);
  expect(spanState.selectedText).toContain(START_MARKER);
  expect(spanState.selectedText).toContain(END_MARKER);

  // Clearing the selection releases the grow-only hold and restores bounded DOM.
  await page.evaluate(() => {
    window.getSelection()?.removeAllRanges();
  });
  await settle(page, scroller);
  await expect(startRow).toHaveCount(0);
  const afterClear = await readMountedState(scroller, topLevelIds);
  expect(afterClear.attrMounted).toBe(afterClear.domMounted);
  expect(afterClear.domMounted).toBeLessThanOrEqual(MAX_BOUNDED_TOP_LEVEL);

  // Cmd+A / Ctrl+A and pane-spanning selection must never mount the full thread.
  await scroller.focus();
  await page.keyboard.press(SELECT_ALL);
  await settle(page, scroller);
  const afterSelectAll = await readMountedState(scroller, topLevelIds);
  expect(afterSelectAll.totalTopLevel).toBeGreaterThan(100);
  expect(afterSelectAll.domMounted).toBeLessThanOrEqual(MAX_BOUNDED_TOP_LEVEL);

  await scroller.evaluate((el) => {
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.selectAllChildren(el);
  });
  await settle(page, scroller);
  const afterPaneSelect = await readMountedState(scroller, topLevelIds);
  expect(afterPaneSelect.domMounted).toBeLessThanOrEqual(MAX_BOUNDED_TOP_LEVEL);

  await page.evaluate(() => {
    window.getSelection()?.removeAllRanges();
  });
  expectNoThreadErrors(app);
});

test("channel parity: live arrivals keep following with open menus and picker, retaining focused menu rows offscreen", async ({
  page,
  app,
}) => {
  const { root, scroller } = await openLongThread(page, app, { replies: 60 });
  let latestId = app.inboxWindow.replies.at(-1).id;
  let nextTimestamp = app.inboxWindow.replies.at(-1).created_at + 1;
  await jumpToBottom(page, scroller, latestId);

  const thread = page.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  const composer = thread.getByRole("textbox", { name: "Reply to thread" });
  // Context menus mark background regions aria-hidden while open, so inspect
  // the scroller DOM directly while verifying open-menu behavior.
  const scrollerDom = page.locator('section[aria-label="Thread messages"]');

  const deliverBurst = async (label, count = 30) => {
    let newest;
    for (let i = 0; i < count; i++) {
      newest = app.append(
        "primary",
        THREAD_CHANNEL,
        `Burst ${label} ${i}\n\nParagraph two for height.\n\nParagraph three for height.`,
        true,
        false,
        root.id,
        undefined,
        [],
        nextTimestamp++,
      );
    }
    const newestRow = scrollerDom.locator(`[data-message-id="${newest.id}"]`);
    await expect(newestRow, `${label}: newest burst reply mounted`).toHaveCount(
      1,
    );
    await expect
      .poll(
        () =>
          scrollerDom.evaluate(
            (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
          ),
        { message: `${label}: stays pinned to bottom while following` },
      )
      .toBeLessThan(4);
    await settle(page, scrollerDom);
    await expect(
      scrollerDom,
      `${label}: remains in following mode`,
    ).toHaveAttribute("data-scroll-mode", "following");
    await expect(
      scrollerDom,
      `${label}: does not show jump pill while following`,
    ).not.toHaveAttribute("data-jump-visible");
    latestId = newest.id;
    return newest;
  };

  // Case A: overflow menu (⋯) keeps its row mounted offscreen via focus while
  // live arrivals scroll the thread normally.
  {
    const targetId = latestId;
    const targetRow = scrollerDom.locator(`[data-message-id="${targetId}"]`);
    await hoverMessage(targetRow);
    await page
      .locator('[role="group"][aria-label="Message actions"]:popover-open')
      .getByRole("button", { name: "More message actions", exact: true })
      .click();
    await expect(page.getByRole("menu")).toBeVisible();

    await deliverBurst("overflow");

    await expect(
      targetRow,
      "overflow menu: originating row stays mounted offscreen",
    ).toHaveCount(1);
    const offscreenDistance = await scrollerDom.evaluate((pane, id) => {
      const row = pane.querySelector(`[data-message-id="${id}"]`);
      return row
        ? pane.getBoundingClientRect().top - row.getBoundingClientRect().bottom
        : 0;
    }, targetId);
    expect(
      offscreenDistance,
      "overflow menu: row scrolled well past overscan above viewport",
    ).toBeGreaterThan(1500);
    await expect(page.getByRole("menu")).toHaveCount(1);

    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await composer.click();
    await expect(composer).toBeFocused();
    await expect(
      targetRow,
      "overflow menu: offscreen row unmounts once focus leaves",
    ).toHaveCount(0);
  }

  // Case B: right-click context menu keeps its row mounted offscreen via focus
  // and stays open while live arrivals scroll the thread normally.
  {
    const targetId = latestId;
    const targetRow = scrollerDom.locator(`[data-message-id="${targetId}"]`);
    await targetRow
      .locator("[data-message-action-anchor] p")
      .first()
      .click({ button: "right" });
    await expect(page.getByRole("menu")).toBeVisible();

    await deliverBurst("context");

    await expect(
      targetRow,
      "context menu: originating row stays mounted offscreen",
    ).toHaveCount(1);
    const offscreenDistance = await scrollerDom.evaluate((pane, id) => {
      const row = pane.querySelector(`[data-message-id="${id}"]`);
      return row
        ? pane.getBoundingClientRect().top - row.getBoundingClientRect().bottom
        : 0;
    }, targetId);
    expect(
      offscreenDistance,
      "context menu: row scrolled well past overscan above viewport",
    ).toBeGreaterThan(1500);
    await expect(page.getByRole("menu")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await composer.click();
    await expect(composer).toBeFocused();
    await expect(
      targetRow,
      "context menu: offscreen row unmounts once focus leaves",
    ).toHaveCount(0);
  }

  // Case C: reaction picker has no extra mount hold; live arrivals scroll
  // normally and the picker closes cleanly when its row unmounts past overscan.
  {
    const targetId = latestId;
    const targetRow = scrollerDom.locator(`[data-message-id="${targetId}"]`);
    await hoverMessage(targetRow);
    await page
      .locator('[role="group"][aria-label="Message actions"]:popover-open')
      .getByRole("button", { name: "Add reaction", exact: true })
      .click();
    const picker = page.locator('em-emoji-picker input[type="search"]');
    await expect(picker).toBeVisible();

    await deliverBurst("picker");

    await expect(
      targetRow,
      "reaction picker: row unmounts once scrolled past overscan",
    ).toHaveCount(0);
    await expect(
      picker,
      "reaction picker: closes cleanly when row unmounts",
    ).toHaveCount(0);
  }

  expectNoThreadErrors(app);
});
