import { finalizeEvent, generateSecretKey } from "nostr-tools";
import { test, expect, repeats } from "./runner.mjs";
import { populateThread, THREAD_CHANNEL } from "./thread-corpus.mjs";

// Opening a search hit to a reply in another channel. The result names the
// reply and its thread root, and the thread opens in the default inline sheet.
// Every relay read takes a modeled round trip, so the measure is how many reads
// the opening waits on in sequence.
const ROUND_TRIP_MS = 200;
const REPLIES = 60;
const historySelector = '[aria-label="Thread messages"]';
for (const [name, cold] of [
  // Startup warmed the channel's head.
  ["thread-hinted-warm", false],
  // The channel's head is still being read when the hit is opened.
  ["thread-hinted-cold", true],
])
  test.describe(name, () => {
    test.use({
      productionBroker: true,
      readState: true,
      threadPlacement: "inline",
      inboxThreadWindow: true,
      relayLatencyMs: ROUND_TRIP_MS,
      channelIds: ["alpha", THREAD_CHANNEL],
      historyCounts: { alpha: 40, [THREAD_CHANNEL]: 0 },
    });
    for (let i = 1; i <= repeats; i++)
      test(`${name} sample ${i}`, async ({ page, app, perf }) => {
        const root = populateThread(app, { replies: REPLIES });
        const list = app.inboxWindow.replies;
        const token = `hinted-${name}-${i}`;
        const target = finalizeEvent(
          {
            kind: 9,
            created_at: list.at(-2).created_at + 1,
            content: `Search finds ${token} in the thread.`,
            tags: [
              ["h", THREAD_CHANNEL],
              ["e", root.id, "", "reply"],
            ],
          },
          generateSecretKey(),
        );
        list.splice(-1, 0, target);
        app.targetEvents.push(target);
        const history = app.histories.get(`primary/${THREAD_CHANNEL}`);
        for (let n = 0; n < 30; n++)
          history.push(
            finalizeEvent(
              {
                kind: 9,
                created_at: list.at(-1).created_at + 10 + n,
                content: `Channel message ${n}`,
                tags: [["h", THREAD_CHANNEL]],
              },
              generateSecretKey(),
            ),
          );
        // When the click lands and when each read leaves, in page time.
        await page.addInitScript(() => {
          window.perfMarks = [];
          const fetch = window.fetch;
          window.fetch = function (...args) {
            const [input, init] = args;
            const url = typeof input === "string" ? input : input?.url;
            if (url?.includes("/query") && typeof init?.body === "string")
              window.perfMarks.push([performance.now(), init.body]);
            return fetch.apply(this, args);
          };
          document.addEventListener(
            "click",
            () => window.perfMarks.push([performance.now(), "click"]),
            true,
          );
        });
        // The desktop app reads over IPC. A page's HTTP/1.1 reads share six
        // sockets with its live streams, which would queue reads the app sends
        // together; reads fetched from Node take no page socket. A cold
        // channel's head reads wait for the click.
        const held = [];
        let holding = cold;
        await page.route("**/api/relay/*/query", async (route) => {
          const body = route.request().postData() ?? "";
          if (
            holding &&
            body.includes(THREAD_CHANNEL) &&
            body.includes('"top_level":true')
          )
            await new Promise((resolve) => held.push(resolve));
          return route.fulfill({ response: await route.fetch() });
        });
        await perf.setup("alpha");
        await page
          .getByRole("button", { name: "Search Buzz", exact: true })
          .click();
        await page.getByRole("combobox", { name: "Search Buzz" }).fill(token);
        const result = page.getByRole("option", { name: new RegExp(token) });
        await expect(result).toBeVisible();
        // Start from a quiet relay, so background reads stay out of the
        // measured window.
        let seen = -1;
        await expect
          .poll(
            () => {
              const quiet = app.report.queries.length === seen;
              seen = app.report.queries.length;
              return quiet;
            },
            { intervals: [500], timeout: 15_000 },
          )
          .toBe(true);
        const sample = await perf.measure("alpha", {
          act: () => {
            holding = false;
            for (const release of held.splice(0)) release();
            return result.click();
          },
          selector: historySelector,
          ids: [target.id],
          timeoutMs: 30_000,
          work: { replies: REPLIES, roundTripMs: ROUND_TRIP_MS, cold },
        });
        // Reply visible is measured from the click; reads from the page's click.
        sample.metrics.replyVisibleMs = sample.recording.firstRowsMs;
        Object.assign(
          sample.metrics,
          await page.evaluate(
            ({ targetId, rootId }) => {
              const marks = window.perfMarks;
              const click = marks.findLast(([, body]) => body === "click")[0];
              const sent = (needle) =>
                marks.find(
                  ([t, body]) => t >= click && body.includes(needle),
                )?.[0] - click;
              return {
                targetSentMs: sent(`"ids":["${targetId}"]`),
                rootSentMs: sent(`"ids":["${rootId}"]`),
              };
            },
            { targetId: target.id, rootId: root.id },
          ),
        );
        await expect(
          page
            .locator(historySelector)
            .locator(`[data-message-id="${target.id}"]`),
        ).toBeVisible();
        await perf.save(sample);
      });
  });
