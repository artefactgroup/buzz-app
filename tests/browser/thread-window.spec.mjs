import { test, expect } from "./playwright-test.mjs";
import { createServer } from "./vite-server.mjs";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { watchPageErrors } from "./page-errors.mjs";
import { scrollDownTo, settle, walkRows } from "./timeline.mjs";

// Opens the fixture's thread again at the height that leaves its newest
// replies overflowing their reader by `overflow` px, in a window that holds it.
async function reopen(page, overflow) {
  const { top, height } = await page
    .getByRole("region", { name: "Thread messages" })
    .evaluate((el) => {
      const thread = el.closest("aside").getBoundingClientRect();
      return {
        top: thread.top + window.scrollY,
        height: thread.height - el.clientHeight + el.scrollHeight,
      };
    });
  await page.setViewportSize({
    width: page.viewportSize().width,
    height: Math.ceil(top + height - overflow),
  });
  await page.goto(`${page.url()}&threadHeight=${height - overflow}`);
}
// Scroll events and resize observations of the last change have run.
const settled = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
const reply = (history, n) =>
  history.getByText(`First root reply ${n}`, { exact: true });
// The thread window pages the fixture relay was asked for.
const asked = (page) =>
  page.evaluate(() => window.messagesFixture.report.filters.length);
// The thread has opened on its first window: the latest reply shows, and
// that one page is all it read.
async function opened(page, history) {
  await expect(reply(history, 302)).toBeInViewport();
  await expect.poll(() => asked(page)).toBe(1);
}

test("reconnect repair failure keeps retry reachable at the newest replies", async ({
  page,
}) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react()],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  try {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/messages.html?threadWindow=1`,
    );
    const history = page.getByRole("region", { name: "Thread messages" });
    await opened(page, history);
    await expect
      .poll(() =>
        history.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBeLessThan(2);
    // The scroll range, and where the first reply in view sits.
    const layout = (id) =>
      history.evaluate((el, id) => {
        const port = el.getBoundingClientRect();
        const row = [...el.querySelectorAll("ol [data-message-id]")].find(
          (row) => {
            const bounds = row.getBoundingClientRect();
            return id
              ? row.dataset.messageId === id
              : bounds.height > 0 &&
                  bounds.bottom > port.top &&
                  bounds.top < port.bottom;
          },
        );
        return {
          height: el.scrollHeight,
          id: row.dataset.messageId,
          top: row.getBoundingClientRect().top,
        };
      }, id);
    const beforeRepair = await layout();
    await page.evaluate(() => window.messagesFixture.holdReconnectRepair());
    // Observe the real pending read, not text that the product deliberately omits.
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.reconnectRepairPending()),
      )
      .toBe(true);
    await expect(history.getByText("Loading thread…")).toHaveCount(0);
    expect(await layout(beforeRepair.id)).toEqual(beforeRepair);
    await expect(history.getByText("Loading older replies…")).toHaveCount(0);
    await page.evaluate(() => window.messagesFixture.releaseReconnectRepair());
    const error = history.getByRole("alert");
    const retry = history.getByRole("button", { name: "Retry thread" });
    await expect(error).toContainText("Retained range repair failed");
    await expect(retry).toBeInViewport();
    // The failed repair took nothing away and read no page: the ten replies
    // are still there to read, down to the notice.
    await walkRows(
      history,
      await page.evaluate(() =>
        window.messagesFixture
          .replyIds(window.messagesFixture.report.rootId)
          .slice(-10),
      ),
      "ol [data-message-id]",
    );
    expect(await asked(page)).toBe(1);
    await expect(retry).toBeInViewport();
    await retry.click();
    await expect(error).toHaveCount(0);
    // The click can scroll to the button and legitimately demand an older page;
    // recovery must retain the newest reply regardless of that extra request.
    await expect(
      history.getByText("First root reply 302", { exact: true }),
    ).toBeVisible();
    await expect(retry).toHaveCount(0);
  } finally {
    await page
      .evaluate(() => window.messagesFixture.releaseReconnectRepair())
      .catch(() => {});
    await server.close();
  }
});

test("stream-drop cancellation shows only a reconnecting indicator and recovers on reconnect without user action", async ({
  page,
}) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react()],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  try {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/messages.html?threadWindow=1`,
    );
    const history = page.getByRole("region", { name: "Thread messages" });
    const replies = history.locator("ol [data-message-id]");
    await expect(replies).toHaveCount(10);
    await page.evaluate(() => window.messagesFixture.holdReconnectRepair());
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.reconnectRepairPending()),
      )
      .toBe(true);
    // Dropping the stream cancels the in-flight repair with AbortError.
    await page.evaluate(() => window.messagesFixture.dropStream());
    const status = history.getByRole("status");
    await expect(status).toContainText(
      "Reconnecting. Thread refreshes when the connection is back.",
    );
    await expect(
      history.getByRole("button", { name: "Refresh thread" }),
    ).toBeInViewport();
    await expect(history.getByRole("alert")).toHaveCount(0);
    await expect(replies).toHaveCount(10);

    // Reconnecting recovers automatically with no user click.
    await page.evaluate(() => window.messagesFixture.reconnectStream());
    await expect(
      history.getByRole("button", { name: "Refresh thread" }),
    ).toHaveCount(0);
    await expect(history.getByRole("alert")).toHaveCount(0);
    await expect(replies).toHaveCount(10);
  } finally {
    await page
      .evaluate(() => window.messagesFixture.releaseReconnectRepair())
      .catch(() => {});
    await server.close();
  }
});

test("older-page retry repeats the failed continuation at the scrollback cue", async ({
  page,
}) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react()],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  try {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/messages.html?threadWindow=1`,
    );
    const history = page.getByRole("region", { name: "Thread messages" });
    await opened(page, history);
    await history.hover();
    await page.evaluate(() => document.fonts.ready);
    await settled(page);
    await page.mouse.wheel(0, -4000);
    // The relay answers the older page, and the thread comes to rest with it.
    await expect
      .poll(() => page.evaluate(() => window.messagesFixture.report.answered))
      .toBe(2);
    await settle(page, history);
    await page.evaluate(() => {
      window.messagesFixture.failOlderPages(2);
      window.messagesFixture.holdOlderPage();
    });
    // Re-establish the scrollback boundary after the first page settles. One
    // wheel step alone can stop mid-history in WebKit's hosted viewport.
    await history.evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await history.hover();
    await page.mouse.wheel(0, -300);
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.filters.length),
      )
      .toBe(3);
    // The full-image root can fill the viewport. Read the reply cue before
    // releasing the request so recovery is measured from that position.
    await scrollDownTo(history, reply(history, 243));
    await page.evaluate(() => window.messagesFixture.releaseOlderPage());
    const error = history.getByRole("alert");
    const retry = history.getByRole("button", { name: "Retry older replies" });
    await expect(error).toContainText("Older page failed");
    await expect(retry).toBeInViewport();
    await retry.click();
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.filters.length),
      )
      .toBe(4);
    await expect(error).toContainText("Older page failed");
    await expect(retry).toBeInViewport();
    await retry.click();
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.filters.length),
      )
      .toBe(5);
    await expect(reply(history, 242)).toBeInViewport();
    await expect(retry).toHaveCount(0);
    const filters = await page.evaluate(
      () => window.messagesFixture.report.filters,
    );
    expect(filters).toHaveLength(5);
    expect(filters[2].until).toBeDefined();
    for (const filter of filters.slice(3)) {
      expect(filter.until).toBe(filters[2].until);
      expect(filter.before_id).toBe(filters[2].before_id);
    }
  } finally {
    await page
      .evaluate(() => window.messagesFixture.releaseOlderPage())
      .catch(() => {});
    await server.close();
  }
});

// Browser boundary: actual layout/scroll anchoring and user demand over the real
// StrictMode session and ThreadPanel. Protocol permutations stay in owner tests.
test("older-page loading adds no row or layout shift while the request is held, and a page that leaves its reader at the latest reply keeps them following", async ({
  page,
}) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react()],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  try {
    const url = `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/messages.html?threadWindow=1`;
    const viewport = page.viewportSize();
    await page.goto(url);
    const history = page.getByRole("region", { name: "Thread messages" });
    await opened(page, history);
    // The newest replies fit their reader, so the opening reads the next page
    // without a gesture and still shows the latest reply.
    await reopen(page, 0);
    await expect(reply(history, 292)).toBeInViewport();
    await expect
      .poll(() =>
        history.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBeLessThan(2);
    const opening = await page.evaluate(
      () => window.messagesFixture.report.filters,
    );
    expect(opening).toHaveLength(2);
    expect(opening[1].until).toBeDefined();
    // Settle at the top before the held request so native scrolling cannot
    // masquerade as a layout shift caused by a loading row.
    await history.evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await expect.poll(() => history.evaluate((el) => el.scrollTop)).toBe(0);
    await page.evaluate(() => document.fonts.ready);
    const oldest = reply(history, 243);
    await expect(oldest).toBeInViewport();
    const layout = async () => ({
      height: await history.evaluate((el) => el.scrollHeight),
      top: await oldest.evaluate((el) => el.getBoundingClientRect().top),
    });
    const before = await layout();
    await page.evaluate(() => window.messagesFixture.holdOlderPage());
    await history.hover();
    await page.mouse.wheel(0, -300);
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.filters.length),
      )
      .toBe(3);
    const cue = history.getByText("Loading older replies…", { exact: true });
    await expect(cue).toHaveCount(0);
    await expect(history.getByText("Loading thread…")).toHaveCount(0);
    expect(await layout()).toEqual(before);
    await page.evaluate(() => window.messagesFixture.releaseOlderPage());
    await expect(reply(history, 242)).toBeInViewport();
    await expect(cue).toHaveCount(0);
    // A reader who asked for a page and scrolls back to the latest reply
    // before it lands follows a live reply, and still follows after it lands.
    // At the first viewport the newest replies overflow it, so it opens on
    // them alone.
    await page.setViewportSize(viewport);
    await page.goto(url);
    await opened(page, history);
    await reopen(page, 40);
    await expect(reply(history, 292)).toBeInViewport();
    const gap = () =>
      history.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      );
    await expect.poll(gap).toBeLessThan(2);
    await page.evaluate(() => window.messagesFixture.holdOlderPage());
    await history.evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await history.hover();
    await page.mouse.wheel(0, -300);
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.filters.length),
      )
      .toBe(3);
    await expect.poll(() => history.evaluate((el) => el.scrollTop)).toBe(0);
    await history.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      el.dispatchEvent(new Event("scroll"));
    });
    await expect.poll(gap).toBeLessThan(1);
    await settled(page);
    await page.evaluate(() => window.messagesFixture.live());
    await expect(
      history.getByText("Live reply", { exact: true }),
    ).toBeInViewport();
    await expect.poll(gap).toBeLessThan(2);
    // The page lands above a reader at the end, who sees only their scroll
    // range grow. Measure it from a thread at rest with the live reply.
    await settle(page, history);
    const range = await history.evaluate((el) => el.scrollHeight);
    await page.evaluate(() => window.messagesFixture.releaseOlderPage());
    await expect
      .poll(() => history.evaluate((el) => el.scrollHeight))
      .toBeGreaterThan(range);
    await settle(page, history);
    expect(await gap()).toBeLessThan(2);
    await expect(
      history.getByText("Live reply", { exact: true }),
    ).toBeInViewport();
    // The page is there to read: scrolling down from the top passes the 110
    // replies of the three pages and the live one, and asks for no fourth.
    const loaded = await page.evaluate(() =>
      window.messagesFixture
        .replyIds(window.messagesFixture.report.rootId)
        .slice(-111),
    );
    await walkRows(history, loaded, "ol [data-message-id]");
    expect(await asked(page)).toBe(3);
  } finally {
    await page
      .evaluate(() => window.messagesFixture.releaseOlderPage())
      .catch(() => {});
    await server.close();
  }
});

test("newest window positions immediately; scrollback holds the visible reply in place and live following", async ({
  page,
}) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react()],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  const errors = watchPageErrors(page);
  try {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/messages.html?threadWindow=1`,
    );
    const panel = page.getByRole("complementary", {
      name: "Thread",
      exact: true,
    });
    const history = panel.getByRole("region", { name: "Thread messages" });
    await opened(page, history);
    // The newest replies overflow their reader by less than a screen, so the
    // opening reads the next page too, still at the latest reply.
    await reopen(page, 40);
    await expect(reply(history, 292)).toBeInViewport();
    // Loading belongs to history; the composer retains its live region idle.
    await expect(history.getByRole("status")).toHaveCount(0);
    await expect(
      panel.getByText("First root reply 302", { exact: true }),
    ).toBeInViewport();
    const gap = () =>
      history.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      );
    await expect.poll(gap).toBeLessThan(2);
    const initial = await page.evaluate(
      () => window.messagesFixture.report.filters,
    );
    expect(initial).toHaveLength(2);
    expect(initial[0].thread_window).toBe(true);
    expect(initial[1].until).toBeDefined();
    // Past that one page, a user gesture, not mounting or live reflow, asks
    // for older history.
    await settled(page);
    expect(
      await page.evaluate(() => window.messagesFixture.report.filters.length),
    ).toBe(2);
    await page.evaluate(() => window.messagesFixture.holdOlderPage());
    await history.evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await history.hover();
    await page.mouse.wheel(0, -300);
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.filters.length),
      )
      .toBe(3);
    // The wheel may still move the viewport after dispatch. Measure only after
    // it rests at the top with the continuation pending, then release it to
    // isolate prepend geometry.
    await expect.poll(() => history.evaluate((el) => el.scrollTop)).toBe(0);
    await settled(page);
    const continuation = await page.evaluate(
      () => window.messagesFixture.report.filters[2],
    );
    expect(continuation.thread_window).toBe(true);
    expect(continuation.until).toBeDefined();
    expect(continuation.before_id).toBeDefined();
    await expect(history.getByText("Loading older replies…")).toHaveCount(0);
    // Newly prepended content leaves the reply being read where it is. The
    // oldest loaded reply loses its byline to the page.
    const readingId = await history.evaluate((el) => {
      const viewport = el.getBoundingClientRect();
      const visible = [...el.querySelectorAll("ol [data-message-id]")].filter(
        (row) => {
          const bounds = row.getBoundingClientRect();
          return (
            bounds.height > 0 &&
            bounds.top >= viewport.top &&
            bounds.bottom <= viewport.bottom
          );
        },
      );
      const reading = visible[Math.floor(visible.length / 2)];
      if (!reading) throw new Error("No complete reply in the viewport");
      return reading.dataset.messageId;
    });
    const readingReply = history.locator(`ol [data-message-id="${readingId}"]`);
    const readingTop = () =>
      readingReply.evaluate((row) => row.getBoundingClientRect().top);
    const top = await readingTop();
    await page.evaluate(() => window.messagesFixture.releaseOlderPage());
    const landed = reply(history, 242);
    await expect(landed).toBeInViewport();
    await expect(history.getByText("Loading older replies…")).toHaveCount(0);
    await settled(page);
    expect(Math.abs((await readingTop()) - top)).toBeLessThan(1);
    // The page was prepended, not substituted for the reply being read.
    expect((await landed.boundingBox()).y).toBeLessThan(await readingTop());
    await page.evaluate(() => window.messagesFixture.live());
    const latest = history.getByRole("button", { name: "1 new message" });
    await expect(latest).toBeInViewport();
    await expect(readingReply).toBeInViewport();
    // Demand each remaining older page. No automatic full-history waterfall.
    // Each page's newest reply lands just above the reply the reader was on.
    for (const [pages, newest] of [
      [4, 192],
      [5, 142],
      [6, 92],
      [7, 43],
    ]) {
      await history.evaluate((el) => {
        el.scrollTop = 0;
        el.dispatchEvent(new Event("scroll"));
      });
      await history.hover();
      await page.mouse.wheel(0, -300);
      await expect(reply(history, newest)).toBeInViewport();
      await expect(reply(history, newest + 1)).toBeInViewport();
      expect(
        await page.evaluate(() => window.messagesFixture.report.filters.length),
      ).toBe(pages);
    }
    // Every page is loaded. Scrolling down from the top passes all 305
    // replies, once each and in order, and ends on the live one.
    const all = await page.evaluate(() =>
      window.messagesFixture.replyIds(window.messagesFixture.report.rootId),
    );
    expect(all).toHaveLength(305);
    await walkRows(history, all, "ol [data-message-id]");
    expect(errors.unexplained()).toEqual([]);
  } finally {
    await page
      .evaluate(() => window.messagesFixture.releaseOlderPage())
      .catch(() => {});
    await server.close();
  }
});

test("older-page retry reparents a visible reply under its late parent", async ({
  page,
}) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react()],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  try {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/messages.html?threadWindow=1&nestedWindow=1&failOlderPages=2`,
    );
    const history = page.getByRole("region", { name: "Thread messages" });
    const child = history.getByText("Nested window child", { exact: true });
    const note = history.getByText(
      "Earlier reply unavailable in loaded history.",
    );
    await expect(reply(history, 302)).toBeInViewport();
    // No gesture: the thread reads the page that holds the child's parent.
    // Nobody asked for that read, so its failure shows only on the reply.
    await expect(note).toBeVisible();
    await expect(history.getByRole("alert")).toHaveCount(0);
    // The page the reader scrolls for fails as theirs.
    await history.evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    await history.hover();
    await page.mouse.wheel(0, -300);
    const retry = history.getByRole("button", { name: "Retry older replies" });
    await expect(history.getByRole("alert")).toContainText("Older page failed");
    await scrollDownTo(history, child);
    await page.evaluate(() => window.messagesFixture.holdOlderPage());
    await retry.click();
    await expect
      .poll(() =>
        page.evaluate(() => window.messagesFixture.report.filters.length),
      )
      .toBe(4);
    await expect(child).toBeInViewport();
    await page.evaluate(() => window.messagesFixture.releaseOlderPage());
    const parent = history.getByText("First root reply 292", { exact: true });
    await expect(parent).toBeVisible();
    await expect(child).toBeInViewport();
    await expect(note).toHaveCount(0);
    // The missing parent must reparent this child without losing it from the
    // reader's viewport; the exact Y coordinate is not the user contract.
    expect(
      await parent.evaluate((el) =>
        el.closest("li")?.textContent.includes("Nested window child"),
      ),
    ).toBe(true);
  } finally {
    await page
      .evaluate(() => window.messagesFixture.releaseOlderPage())
      .catch(() => {});
    await server.close();
  }
});

for (const reading of [false, true, "exact"])
  test(`a thread shows its first page while it reads the page that holds a loaded reply's parent, then nests the reply ${reading === "exact" ? "where a link to it opened it" : reading ? "where it is read" : "behind the newest reply"}`, async ({
    page,
  }) => {
    const server = await createServer({
      root: fileURLToPath(new URL("../../", import.meta.url)),
      configFile: false,
      envFile: false,
      plugins: [react()],
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, strictPort: false },
    });
    await server.listen();
    try {
      // Short enough that the opened reply is not also the latest reading.
      if (reading === "exact")
        await page.setViewportSize({ width: 1280, height: 560 });
      await page.goto(
        `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/messages.html?threadWindow=1&nestedWindow=1&holdOlderPage=1${reading === "exact" ? "&exactChild=1" : ""}`,
      );
      const history = page.getByRole("region", { name: "Thread messages" });
      const child = history.getByText("Nested window child", { exact: true });
      const newest = history.getByText("First root reply 302", { exact: true });
      // Whoever reads the child keeps it where it is; otherwise the newest
      // reply stays put.
      const held = reading ? child : newest;
      const top = () => held.evaluate((el) => el.getBoundingClientRect().top);
      // With no gesture the thread reads the page that holds the child's parent
      // behind its first window. That read is held: the first page is positioned
      // and readable, and nothing calls the parent unavailable.
      await expect
        .poll(() =>
          page.evaluate(() => window.messagesFixture.report.filters.length),
        )
        .toBe(2);
      await expect(history).not.toHaveAttribute("data-positioning");
      await expect(reading === "exact" ? child : newest).toBeInViewport({
        ratio: 1,
      });
      await expect(child).toBeVisible();
      await expect(
        history.getByText("Earlier reply unavailable in loaded history."),
      ).toHaveCount(0);
      if (reading === true) {
        // The reader leaves the newest reply for the child.
        await history.evaluate((el) => {
          el.scrollTop -= 240;
        });
      }
      if (reading) {
        await expect(history).toHaveAttribute("data-jump-visible");
        await expect(child).toBeInViewport({ ratio: 1 });
      }
      const before = await top();
      await page.evaluate(() => window.messagesFixture.releaseOlderPage());
      const parent = history.getByText("First root reply 292", { exact: true });
      // The page lands with no gesture. The child moves into its parent's
      // branch and stays shown, and the reader stays where they were.
      await expect(parent).toBeVisible();
      await expect
        .poll(async () => Math.abs((await top()) - before))
        .toBeLessThan(2);
      await expect(child).toBeVisible();
      expect(
        await parent.evaluate((el) =>
          el.closest("li")?.textContent.includes("Nested window child"),
        ),
      ).toBe(true);
      await expect(
        history.getByText("Earlier reply unavailable in loaded history."),
      ).toHaveCount(0);
    } finally {
      await page
        .evaluate(() => window.messagesFixture.releaseOlderPage())
        .catch(() => {});
      await server.close();
    }
  });
