import { expect } from "@playwright/test";
import { openPage } from "./navigation.mjs";
const rowSelector = "[data-message-id]";
const history = (page) =>
  page.getByRole("region", { name: "Channel message history" });
const composer = (page, name) =>
  page.getByRole("textbox", { name: `Message #${name}`, exact: true });

export async function settle(page, scroller = history(page)) {
  // Wait for geometry to stop moving, rather than assuming a fixed animation delay.
  // Each read follows two rendering updates: a DOM write lands before the
  // frame whose ResizeObserver measures it, and Linux WebKit can go longer
  // than the stable window without rendering, so unpaced reads can mistake an
  // unmeasured estimate for settled geometry. Playwright's clock fakes
  // requestAnimationFrame, so a paused clock would stop rAF pacing; a new
  // ResizeObserver's first notification comes from the real rendering update.
  let previous;
  let stable = 0;
  await expect
    .poll(
      async () => {
        const value = await scroller.evaluate(async (element) => {
          const rendered = () =>
            new Promise((resolve) => {
              const observer = new ResizeObserver(() => {
                observer.disconnect();
                // Leave the delivery loop before observing again; a same-depth
                // observation added inside it is skipped and reported as a loop error.
                const channel = new MessageChannel();
                channel.port1.onmessage = () => {
                  channel.port1.close();
                  resolve();
                };
                channel.port2.postMessage(null);
              });
              observer.observe(document.documentElement);
            });
          await rendered();
          await rendered();
          return JSON.stringify([
            element.scrollTop,
            element.scrollHeight,
            element.clientHeight,
            ...Array.from(element.querySelectorAll("[data-message-id]")).map(
              (row) => [row.dataset.messageId, row.getBoundingClientRect().y],
            ),
          ]);
        });
        stable = value === previous ? stable + 1 : 0;
        previous = value;
        return stable;
      },
      { intervals: [50], message: "timeline geometry settles" },
    )
    .toBeGreaterThanOrEqual(3);
}
// Use for gestures that must move before capturing a reading baseline. Geometry
// can pause mid-gesture in Linux WebKit; only scrollend closes native input.
// `input` is the event the gesture raises on the scroller before it moves, so a
// scrollend left over from earlier movement cannot stand in for this one.
async function gesture(page, scroller, input, act) {
  const completion = await scroller.evaluateHandle((element, input) => {
    const state = { started: false, done: false };
    const started = () => {
      state.started = true;
    };
    const ended = (event) => {
      if (event.target === element && state.started) state.done = true;
    };
    element.addEventListener(input, started, { once: true, passive: true });
    element.addEventListener("scrollend", ended);
    return {
      state,
      dispose() {
        element.removeEventListener(input, started);
        element.removeEventListener("scrollend", ended);
      },
    };
  }, input);
  let pendingRead;
  try {
    await act();
    await expect
      .poll(
        () => (pendingRead = completion.evaluate(({ state }) => state.done)),
        {
          message: `timeline ${input} gesture completes`,
        },
      )
      .toBe(true);
    await settle(page, scroller);
  } finally {
    // expect.poll does not cancel a DOM read when its deadline expires.
    await pendingRead;
    await completion.evaluate((observer) => observer.dispose());
    await completion.dispose();
  }
}
export async function wheel(page, deltaY, scroller = history(page)) {
  await gesture(page, scroller, "wheel", () => page.mouse.wheel(0, deltaY));
}
// Keyboard scrolling (PageUp, PageDown, arrows, Home, End, Space) animates like
// a wheel and ends the same way. Focus must be on or inside the scroller so its
// keydown marks the gesture's start.
export async function keyScroll(page, key, scroller = history(page)) {
  await gesture(page, scroller, "keydown", () => page.keyboard.press(key));
}

// With `scrollBy`, scroll by that many px and read at the resulting scroll
// event, before rows measure: the timeline's held reader re-reads its row then.
export async function anchor(page, held, scrollBy = 0) {
  return history(page).evaluate(
    (element, [held, scrollBy]) => {
      const read = () => {
        const bounds = element.getBoundingClientRect();
        const rows = Array.from(element.querySelectorAll("[data-message-id]"));
        const inView = (row) => {
          const rect = row.getBoundingClientRect();
          return rect.bottom > bounds.top && rect.top < bounds.bottom;
        };
        // A held reader keeps its row while any part of it is in view, as the
        // timeline does across a drag. Otherwise prefer a whole paragraph, but
        // tall messages can leave only clipped rows. Track the first
        // intersecting row in that case, as the reader does. The same-ID/Y
        // assertion below still detects displacement after a resize.
        const row =
          rows.find((row) => row.dataset.messageId === held && inView(row)) ??
          rows.find((row) => {
            const rect = row.querySelector("p").getBoundingClientRect();
            return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
          }) ??
          rows.find(inView);
        if (!row) throw new Error("No visible message anchor");
        return {
          id: row.dataset.messageId,
          y: row.querySelector("p").getBoundingClientRect().top - bounds.top,
        };
      };
      if (!scrollBy) return read();
      const scrolled = new Promise((resolve) =>
        element.addEventListener("scroll", resolve, { once: true }),
      );
      element.scrollTop += scrollBy;
      return scrolled.then(read);
    },
    [held, scrollBy],
  );
}
export async function expectAnchor(page, expected) {
  await expect
    .poll(
      async () =>
        history(page).evaluate((element, expected) => {
          const row = element.querySelector(
            `[data-message-id="${expected.id}"]`,
          );
          return row
            ? Math.abs(
                row.querySelector("p").getBoundingClientRect().top -
                  element.getBoundingClientRect().top -
                  expected.y,
              )
            : Infinity;
        }, expected),
      { message: `same visible message ${expected.id} at same viewport Y` },
    )
    .toBeLessThan(4);
}
export async function edge(page, direction, scroller = history(page)) {
  const distance = () =>
    scroller.evaluate(
      (element, direction) =>
        direction < 0
          ? element.scrollTop
          : element.scrollHeight - element.scrollTop - element.clientHeight,
      direction,
    );
  await scroller.hover();
  // Send real gestures for the actual distance, not an arbitrary 100,000px
  // overshoot. At the boundary, retain input so production can initiate paging.
  let remaining = await distance();
  if (remaining < 4)
    await page.mouse.wheel(0, direction * Math.max(1, remaining));
  // A gesture can end short of the edge: Linux WebKit moves one about 1.5k px
  // at most. Each further gesture must make real progress, so an immobile
  // timeline still fails.
  // A page landing beyond the edge adds height, not lost progress.
  const height = () => scroller.evaluate((element) => element.scrollHeight);
  let gestures = 0;
  for (let gesture = 0; remaining >= 4 && gesture < 40; gesture++) {
    const before = remaining;
    const grown = await height();
    await wheel(page, direction * remaining, scroller);
    gestures++;
    remaining = await distance();
    if (remaining >= 4)
      expect(
        remaining - Math.max(0, (await height()) - grown),
        "edge gesture moves toward the edge",
      ).toBeLessThan(before);
  }
  await expect
    .poll(distance, { message: "wheel reaches timeline edge" })
    .toBeLessThan(4);
  if (!gestures) await settle(page, scroller);
  expect(await distance(), "timeline stays at the requested edge").toBeLessThan(
    4,
  );
}
/** Scroll up to the next older read, then on to the top. Gestures stop once
 * the app's reach starts that read. A fast wheel reaches up to a whole page
 * ahead, tens of thousands of px, and Linux WebKit covers about 1,000px a
 * gesture, so a held read that waited out that trip would pass the app's 10s
 * read deadline and fail. Going on to the top is therefore only for a reader
 * who starts with little history above them, as `open` with `hold` leaves
 * them. With `top` false, a read the app's read-ahead starts, before the call
 * or during a gesture, is the next read where the reader is. */
export async function toOlder(
  page,
  app,
  { top = true } = {},
  scroller = history(page),
) {
  await scroller.hover();
  for (let gesture = 0; !app.pending.length && gesture < 40; gesture++) {
    const offset = await scroller.evaluate((element) => element.scrollTop);
    if (offset < 4) break;
    await wheel(page, -offset, scroller);
  }
  if (top && app.pending.length)
    expect(
      await scroller.evaluate(
        (element) =>
          element.scrollTop - Math.max(3000, element.clientHeight * 4),
      ),
      "a held read does not wait out a long scroll to the top",
    ).toBeLessThan(0);
  if (top || !app.pending.length) await edge(page, -1, scroller);
  await expect.poll(() => app.pending.length).toBe(1);
}
export async function end(page) {
  await edge(page, 1);
}
// `cold` stays on the Messages the app opens to instead of navigating, for journeys that need conversations
// unread by the app: search previews the results it highlights on the way.
export async function open(page, app, { cold = false, hold = false } = {}) {
  await page.goto(app.origin);
  if (!cold) await openPage(page, "Messages");
  await composer(page, "Alpha").waitFor();
  await expect(history(page).locator(rowSelector).first()).toBeVisible();
  await settle(page);
  return readAhead(page, app, { hold });
}
/** Opening reads older history ahead of a reader at the bottom. Release it
 * until the reader has the prefetch distance or the channel's first message
 * above them, or a read fails, so a journey's baseline starts after it.
 * `hold` leaves the first read pending for a journey that lands it itself.
 * Returns the reads it released. */
export async function readAhead(page, app, { hold = false } = {}) {
  const channel = await history(page).evaluate(
    (element) =>
      element.closest("[data-channel-timeline]").dataset.channelTimeline,
  );
  const rows = app.histories
    .get(`primary/${channel}`)
    .filter((event) => event.kind === 9);
  const first = Math.min(...rows.map((event) => event.created_at));
  const start = rows
    .filter((event) => event.created_at === first)
    .map((event) => event.id);
  const done = () =>
    history(page).evaluate(
      (element, start) =>
        element.scrollTop >= Math.max(3000, element.clientHeight * 6) ||
        start.every((id) =>
          element.querySelector(`[data-message-id="${id}"]`),
        ) ||
        !!element.querySelector('[role="alert"]'),
      start,
    );
  const released = [];
  // At most the visit's five fill pages.
  for (let read = 0; read < 5; read++) {
    if (hold) {
      await expect
        .poll(async () => app.pending.length > 0 || (await done()), {
          message: "opening reads ahead or has history above the reader",
        })
        .toBe(true);
      return released;
    }
    // A read-ahead starts once the opening is idle, within 500ms; none starts
    // when the loaded history is all there is.
    await expect
      .poll(async () => app.pending.length > 0 || (await done()), {
        timeout: 2000,
      })
      .toBe(true)
      .catch(() => {});
    // The app's own reach can take one page more than `done` (Linux WebKit
    // did): give that read its start window too, so none is left held.
    if (!app.pending.length)
      await expect
        .poll(() => app.pending.length, { timeout: 1000 })
        .toBeGreaterThan(0)
        .catch(() => {});
    const pending = app.pending.shift();
    if (!pending) return released;
    pending.release();
    released.push(pending);
    await settle(page);
  }
  return released;
}
export async function upper(page) {
  await end(page);
  const distance = () =>
    history(page).evaluate(
      (element) =>
        element.scrollHeight - element.scrollTop - element.clientHeight,
    );
  await history(page).hover();
  expect(
    await history(page).evaluate((element) => element.scrollTop),
    "history has room for an above-bottom reading position",
  ).toBeGreaterThan(400);
  // This establishes a reading position, not a wheel-delta measurement. A wheel
  // request does not guarantee exact displacement (Linux WebKit stopped short).
  // Each bounded gesture must make real progress; never assign scrollTop or
  // repeat an assertion until an immobile timeline happens to pass.
  for (let gesture = 0; gesture < 4; gesture++) {
    const before = await distance();
    if (before > 400) break;
    await wheel(page, -(650 - before));
    expect(
      await distance(),
      "reading gesture moves away from bottom",
    ).toBeGreaterThan(before);
  }
  expect(await distance(), "reading position is above bottom").toBeGreaterThan(
    400,
  );
  return anchor(page);
}
// Virtua expires an imperative scroll 150ms after its last size update and
// restores the list's pointer events 150ms after the last scroll event. Wait
// for that observable state plus settled geometry before raw pointer input
// (page.mouse.move has no hit-target retry) or a click Playwright would
// otherwise retry through alternate scroll alignments. A fake clock is not a
// substitute: it also reorders requestAnimationFrame against the rendering
// update.
export async function virtuaIdle(page, scroller = history(page)) {
  await expect(scroller.locator("ol")).toHaveCSS("pointer-events", "auto");
  await settle(page, scroller);
}
// Wait `count` rendering updates. An imperative scroll moves the DOM before
// its scroll event, which reaches Virtua in the next rendering update (the one
// after, if issued from a frame callback); until then its pointer events and
// range are still at rest.
export async function frames(page, count = 2) {
  await page.evaluate(
    (count) =>
      new Promise((resolve) => {
        const next = (left) =>
          left ? requestAnimationFrame(() => next(left - 1)) : resolve();
        next(count);
      }),
    count,
  );
}
// Hover a row's element with one raw pointer move. Locator.hover retries by
// scrolling the timeline, and each scroll restarts Virtua's pointer-event
// hold; a hover rest (Base UI's PreviewCard) starts only on a move over the
// element, so arrive once its centre hit-tests again. Geometry quiescence has
// no terminal signal: a later re-measure can still scroll between this check
// and the move, or after the move. The preview assertion must still catch it.
export async function hoverRow(page, locator, scroller = history(page)) {
  await expect(scroller.locator("ol")).toHaveCSS("pointer-events", "auto");
  await expect(locator).toBeInViewport();
  await expect
    .poll(
      () =>
        locator.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return element.contains(
            document.elementFromPoint(
              box.x + box.width / 2,
              box.y + box.height / 2,
            ),
          );
        }),
      { message: "timeline hover target hit-tests at its centre" },
    )
    .toBe(true);
  const box = await locator.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
}
// Click a control inside a timeline row once the timeline is at rest. Opening
// a panel resizes the timeline, and its rows rewrap and move through scroll
// events. Each scroll event restarts Virtua's pointer-event hold. On Linux
// WebKit CI, a click sent during that movement reached the scroller, and the
// control never saw it. A scroll event reaches Virtua in a later rendering
// update, so wait for those updates, and check pointer events again after the
// geometry settles. Then the control must be fully visible: locator.click()
// scrolls a control into view, and that would hide a reading position the app
// moved during the wait.
export async function clickRow(page, locator, scroller = history(page)) {
  await virtuaIdle(page, scroller);
  await frames(page);
  await virtuaIdle(page, scroller);
  await expect(scroller.locator("ol")).toHaveCSS("pointer-events", "auto");
  await expect(locator).toBeInViewport({ ratio: 1 });
  await locator.click();
}
/** The pages of one thread as the app receives them, in order: each
 * request's filter, the ids of the events the relay answers it with and the
 * paging state in that answer. `ids` and `state` are set once the answer has
 * arrived. Call it before the thread opens. */
export function threadReads(page, rootId) {
  const reads = [];
  page.on("response", async (response) => {
    if (!response.url().endsWith("/api/relay/primary/query")) return;
    const filter = response
      .request()
      .postDataJSON()
      ?.find?.(
        (filter) => filter.thread_window && filter["#e"]?.[0] === rootId,
      );
    if (!filter) return;
    const read = { filter };
    reads.push(read);
    // A page that closes mid-read leaves the read without an answer.
    const events = await response.json().catch(() => undefined);
    if (!Array.isArray(events)) return;
    const state = events.find((event) => event.kind === 39007);
    if (state) read.state = JSON.parse(state.content);
    read.ids = events.map((event) => event.id);
  });
  return reads;
}
// Scroll down by `scrollTop`, less than a scrollport at a time, until `row` is
// in view. That is not reader input, so the app loads no older page for it,
// and the row need not be mounted before it comes into view.
export async function scrollDownTo(scroller, row) {
  const shown = async () => {
    const port = await scroller.boundingBox();
    const box = (await row.count()) ? await row.boundingBox() : null;
    return !!box && box.y + box.height > port.y && box.y < port.y + port.height;
  };
  for (let step = 0; step < 20 && !(await shown()); step++) {
    await scroller.evaluate((element) => {
      element.scrollTop += element.clientHeight * 0.8;
    });
    await settle(scroller.page(), scroller);
  }
  await expect(row).toBeInViewport();
}
/** Read `scroller` from its top to its bottom, a scrollport at a time, and
 * require the rows that come into view to be exactly `expected`: message ids
 * in display order, each next to its neighbours, none twice and none missing.
 * A row counts once it is visible with height inside the scrollport, so the
 * proof is of what a reader scrolling through would see, however many rows
 * are mounted.
 * `rows` selects them; narrow it when the scroller holds rows outside the
 * sequence. Assigning `scrollTop` is not reader input, so the app loads no
 * older page for it; a caller that needs one must ask with a gesture first. */
export async function walkRows(scroller, expected, rows = rowSelector) {
  // Move, let two rendering updates deliver the scroll and what it renders,
  // then read the rows in the scrollport from top to bottom.
  const look = (move) =>
    scroller.evaluate(
      async (element, [rows, move]) => {
        const rendered = () =>
          new Promise((resolve) => {
            const observer = new ResizeObserver(() => {
              observer.disconnect();
              const channel = new MessageChannel();
              channel.port1.onmessage = () => {
                channel.port1.close();
                resolve();
              };
              channel.port2.postMessage(null);
            });
            observer.observe(document.documentElement);
          });
        if (move === "top") element.scrollTop = 0;
        else if (move) element.scrollTop += move;
        await rendered();
        await rendered();
        const top = element.getBoundingClientRect().top + element.clientTop;
        const shown = [];
        for (const row of element.querySelectorAll(rows)) {
          const rect = row.getBoundingClientRect();
          if (
            rect.height > 0 &&
            rect.bottom > top &&
            rect.top < top + element.clientHeight &&
            row.checkVisibility({
              visibilityProperty: true,
              opacityProperty: true,
            })
          )
            shown.push({
              id: row.dataset.messageId,
              top: rect.top - top,
              bottom: rect.bottom - top,
            });
        }
        return {
          top: element.scrollTop,
          height: element.clientHeight,
          below:
            element.scrollHeight - element.clientHeight - element.scrollTop,
          shown: shown.toSorted((a, b) => a.top - b.top),
        };
      },
      [rows, move],
    );
  // Expected rows before `next` have been in view; `from` is where the last
  // step started.
  let next = 0;
  let from = -1;
  let view;
  // What is wrong with the current view, if anything. A view may hold no row
  // only before the first expected one and after the last, where a scroller
  // can show something else.
  const through = () =>
    view.shown.length
      ? expected.indexOf(view.shown[0].id) + view.shown.length
      : next;
  const fault = () => {
    const ids = view.shown.map((row) => row.id);
    const first = expected.indexOf(ids[0]);
    if (from < 0 ? view.top >= 1 : view.top <= from)
      return `scrollTop ${view.top} did not ${from < 0 ? "reach the top" : `advance from ${from}`}`;
    if (!ids.length && next > 0 && next < expected.length)
      return `no row in view at ${view.top}`;
    if (
      ids.length &&
      (first < 0 || ids.some((id, index) => id !== expected[first + index]))
    )
      return `rows in view at ${view.top} are not a run of the expected ones: ${ids.map((id) => expected.indexOf(id))}`;
    if (first > next)
      return `expected row ${next} was passed without coming into view`;
    if (view.below < 1 && through() < expected.length)
      return `the history ends after ${through()} of ${expected.length} expected rows`;
    return "";
  };
  let move = "top";
  for (let steps = 0; ; steps++) {
    await expect
      .poll(
        async () => {
          view = await look(move);
          move = 0;
          return fault();
        },
        { message: "a reader scrolling down passes every expected row once" },
      )
      .toBe("");
    next = Math.max(next, through());
    if (view.below < 1) break;
    expect(
      steps,
      "the walk reaches the bottom in a bounded number of steps",
    ).toBeLessThan(
      16 + 8 * Math.ceil((view.top + view.height + view.below) / view.height),
    );
    // Step 80% of the scrollport, but never past the lowest row in view: it
    // stays in view, so rows that render late shorten the next step instead
    // of being skipped. Below a row that only peeks in at the top there is
    // something other than a row; step over it.
    const seen = Math.max(0, ...view.shown.map((row) => row.bottom));
    const share = seen ? Math.max(0.2, seen / view.height - 0.01) : 0.8;
    from = view.top;
    move = Math.floor(view.height * Math.min(0.8, share));
  }
}
export { activate } from "./navigation.mjs";
