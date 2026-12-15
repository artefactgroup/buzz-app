import { test, expect } from "./playwright-test.mjs";
import { createServer } from "./vite-server.mjs";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

test("link previews draw web cards below messages and let a plugin claim its own links", async ({
  page,
  browserName,
}) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react()],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  try {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/link-previews.html`,
    );
    const rows = page.locator("[data-link-previews]");
    const first = rows.nth(0);
    const launch = first.getByRole("link", {
      name: /Buzz ships link previews/,
    });
    await expect(launch).toBeVisible();
    await expect(first).toContainText("Example News · news.example.com");
    await expect(first.locator("img")).toBeVisible();
    // The 1200x630 image is kept at the size the card draws it, not as served.
    const thumbnail = await first.locator("img").evaluate((image) => {
      const side = image.getBoundingClientRect().width;
      return {
        expected: Math.ceil(side * devicePixelRatio),
        width: image.naturalWidth,
        height: image.naturalHeight,
      };
    });
    expect(thumbnail.width).toBe(thumbnail.expected);
    expect(thumbnail.height).toBe(thumbnail.expected);
    const heights = () =>
      page.evaluate(() => window.linkPreviewFixture.heights);
    expect(await heights()).toHaveLength(1);
    await expect(first.locator("[data-tracker-card]")).toHaveText(
      "Tracker issue 42 · In progress",
    );
    await expect(
      first.getByRole("link", { name: /tracker\.example\.com/ }),
    ).toHaveCount(0);

    const second = rows.nth(1);
    await expect(
      second.getByRole("link", { name: /Docs reached through a redirect/ }),
    ).toBeVisible();
    // A link whose page couldn't be read has no card beside one that could.
    await expect(
      second.getByRole("link", { name: /evil\.example\.com\// }),
    ).toBeHidden();
    await expect(second.getByRole("link")).toHaveCount(1);
    const asked = await page.evaluate(() => window.linkPreviewFixture.asked);
    expect(asked).not.toContain("https://quiet.example.com/");
    expect(asked).not.toContain("https://code.example.com/");
    expect(asked.some((url) => url.includes("router.local"))).toBe(false);
    expect(asked.some((url) => /github\.com|figma\.com/.test(url))).toBe(false);

    // A page can't push the real domain off its card or reverse it.
    const spoof = rows
      .nth(2)
      .getByRole("link", { name: /Sign in to continue/ });
    await expect(spoof).toBeVisible();
    const domain = spoof.locator("[dir=ltr]");
    await expect(domain).toHaveText("spoof.example.net");
    const fits = await domain.evaluate((element) => {
      const own = element.getBoundingClientRect();
      const card = element.closest("a").getBoundingClientRect();
      return (
        element.scrollWidth <= element.clientWidth &&
        own.left >= card.left &&
        own.right <= card.right
      );
    });
    expect(fits).toBe(true);
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.linkPreviewFixture.images.includes(
            "https://img.example.com/missing.png",
          ),
        ),
      )
      .toBe(true);
    await expect(spoof.locator("img")).toHaveCount(0);

    // Five cards share one row; the last starts past its edge and scrolls in.
    const third = rows.nth(3);
    const cards = third.getByRole("link");
    await expect(cards).toHaveCount(5);
    await third.scrollIntoViewIfNeeded();
    await expect(cards.last()).not.toBeInViewport();
    // Tabbing to a card brings all of it into view, not just its near edge.
    await cards.first().focus();
    const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
    for (const card of await cards.all()) {
      while (!(await card.evaluate((link) => link === document.activeElement)))
        await page.keyboard.press(tab);
      await expect(card).toBeInViewport({ ratio: 1 });
    }

    // A mouse drags the row back; the press opens and selects nothing.
    const popups = [];
    page.on("popup", (popup) => popups.push(popup));
    const status = page.getByRole("status", { name: "Opened link" });
    const opened = await status.textContent();
    const scrolled = () => third.evaluate((row) => row.scrollLeft);
    const before = await scrolled();
    const box = await cards.last().boundingBox();
    const y = box.y + box.height / 2;
    // A card's width carries the row past the midpoint to the card before.
    await page.mouse.move(box.x + 8, y);
    await page.mouse.down();
    await page.mouse.move(box.x + 8 + box.width, y, { steps: 8 });
    await page.mouse.up();
    await expect.poll(scrolled).toBeLessThan(before);
    expect(await page.evaluate(() => getSelection().toString())).toBe("");
    await expect(status).toHaveText(opened);
    expect(popups).toHaveLength(0);

    // A card that draws in ahead of the ones beside it leaves the row at its
    // start, even after a click on one of them, and once someone scrolls the
    // row it still snaps to a card.
    const late = rows.filter({
      has: page.locator('a[href="https://f.example.org/"]'),
    });
    await late.getByRole("link").first().click();
    await page.evaluate(() => dispatchEvent(new Event("fixture:draw-late")));
    await expect(late.locator("[data-late-card]")).toBeVisible();
    const frames = () =>
      page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
    await frames();
    expect(await late.evaluate((row) => row.scrollLeft)).toBe(0);
    await late.scrollIntoViewIfNeeded();
    await late.hover();
    await page.mouse.wheel(120, 0);
    await expect
      .poll(() =>
        late.evaluate((row) => {
          const start =
            row.getBoundingClientRect().left +
            Number.parseFloat(getComputedStyle(row).scrollPaddingInlineStart);
          return (
            row.scrollLeft > 0 &&
            [...row.children].some(
              (card) =>
                !card.hidden &&
                Math.abs(card.getBoundingClientRect().left - start) < 1,
            )
          );
        }),
      )
      .toBe(true);

    // On a narrow card, the site name and then the subdomains give way, but
    // the label that identifies the host and its suffix stay whole.
    for (const [row, title, host, registered] of [
      [
        4,
        /Getting started with the platform/,
        "docs.platform-engineering.developer-tools.example-company.com",
        "example-company.com",
      ],
      [
        5,
        /Rooted hostname/,
        "docs.platform-engineering.developer-tools.example-company.com",
        "example-company.com",
      ],
      [
        6,
        /Shop help under a second level/,
        "support.customer-portal.help-center.example-shop.ne.jp",
        "example-shop.ne.jp",
      ],
    ]) {
      const narrow = rows.nth(row).getByRole("link", { name: title });
      await expect(narrow).toBeVisible();
      await expect(narrow.locator("img")).toBeVisible();
      const hostname = narrow.locator(`[title="${host}"]`);
      await expect(hostname).toHaveText(host);
      const shown = await hostname.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const site = element.parentElement.getBoundingClientRect();
        const [subdomains, kept] = element.children;
        const rect = kept.getBoundingClientRect();
        return {
          subdomains: subdomains.scrollWidth > subdomains.clientWidth,
          registered: kept.textContent,
          whole: [...kept.children].every(
            (part) => part.scrollWidth <= part.clientWidth,
          ),
          inside: rect.left >= box.left && rect.right <= box.right + 0.5,
          withinSite: box.left >= site.left && box.right <= site.right + 0.5,
        };
      });
      expect(shown, host).toEqual({
        subdomains: true,
        registered,
        whole: true,
        inside: true,
        withinSite: true,
      });
    }

    // The remove control never covers the domain or site name, with or
    // without a thumbnail, and a refused removal keeps focus on it and says so.
    const covered = (card) =>
      card.evaluate((link) => {
        const box = (element) => element.getBoundingClientRect();
        const remove = box(
          link.parentElement.querySelector("button[aria-label^='Remove']"),
        );
        const card = box(link);
        return [...link.querySelectorAll("bdi")].map((text) => {
          const rect = box(text);
          return {
            text: text.textContent,
            overlaps:
              rect.right > remove.left &&
              rect.left < remove.right &&
              rect.bottom > remove.top &&
              rect.top < remove.bottom,
            height: card.height,
          };
        });
      });
    const noThumbnail = rows
      .nth(7)
      .getByRole("link", { name: /A card with no thumbnail/ });
    for (const card of [spoof, noThumbnail, first.locator("a").first()]) {
      const parts = await covered(card);
      expect(parts.length).toBeGreaterThan(0);
      expect(parts.filter((part) => part.overlaps)).toEqual([]);
    }
    const heightBefore = (await covered(noThumbnail))[0].height;
    const remove = rows.nth(7).getByRole("button", {
      name: "Remove preview of tight.example-company.com",
    });
    await remove.focus();
    await remove.press("Enter");
    await expect(
      page.getByText("Couldn’t remove the preview. The message changed."),
    ).toBeVisible();
    await expect(remove).toBeFocused();
    expect((await covered(noThumbnail))[0].height).toBe(heightBefore);

    // The host holds an opted-in card to the small slot, and clips it there;
    // a card that hasn't opted in keeps the size it draws.
    const tall = rows.nth(9);
    const shown = await tall.evaluate((row) =>
      ["rail", "free"].map((id) => {
        const card = row.querySelector(`[data-tall-card=${id}]`);
        const box = card.getBoundingClientRect();
        // 80px down: inside the 120px card, below the 58px slot.
        const hit = document.elementFromPoint(box.left + 8, box.top + 80);
        return card.contains(hit);
      }),
    );
    expect(shown).toEqual([false, true]);
    expect((await launch.boundingBox()).height).toBe(58);

    // A message's files join its link cards in one rail, ahead of them, in
    // the same slot.
    const attached = rows.nth(10);
    await expect(attached).toHaveAttribute(
      "aria-label",
      "Link previews and attachments",
    );
    const note = attached.getByRole("link", { name: /notes\.example\.org/ });
    const report = attached.getByRole("link", { name: "Open report.pdf" });
    await expect(note).toBeVisible();
    const [noteBox, reportBox] = [
      await note.boundingBox(),
      await report.boundingBox(),
    ];
    expect([noteBox.height, reportBox.height]).toEqual([58, 58]);
    expect(reportBox.y).toBe(noteBox.y);
    expect(noteBox.x).toBeGreaterThan(reportBox.x);
    // Found from the page: `report` is found through the link-preview rails.
    const reportOffset = () =>
      page
        .getByRole("link", { name: "Open report.pdf" })
        .evaluate(
          (card) =>
            card.getBoundingClientRect().top -
            card.closest("[data-message-id]").getBoundingClientRect().top,
        );
    const offsetWithCards = await reportOffset();

    await launch.click();
    await expect(page.getByRole("status", { name: "Opened link" })).toHaveText(
      "https://news.example.com/launch",
    );

    // A page Buzz can't open itself goes to the browser.
    await page
      .context()
      .route("https://a.example.org/", (route) =>
        route.fulfill({ contentType: "text/html", body: "<p>a</p>" }),
      );
    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      third.getByRole("link", { name: /a\.example\.org/ }).click(),
    ]);
    expect(popup.url()).toBe("https://a.example.org/");
    await popup.close();

    await page.getByRole("button", { name: "Disable tracker plugin" }).click();
    await expect(
      first.getByRole("link", { name: /Page at tracker\.example\.com/ }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Disable link previews" }).click();
    await expect(page.locator("[data-link-previews]")).toHaveCount(0);
    await expect(
      page
        .getByRole("group", { name: "Attachments" })
        .getByRole("link", { name: "Open report.pdf" }),
    ).toBeVisible();
    // Without its link cards, the rail keeps its place under the message.
    expect(await reportOffset()).toBe(offsetWithCards);
    const launchReads = () =>
      page.evaluate(
        () =>
          window.linkPreviewFixture.asked.filter(
            (url) => url === "https://news.example.com/launch",
          ).length,
      );
    expect(await launchReads()).toBe(1);
    await page.getByRole("button", { name: "Enable link previews" }).click();
    await expect(launch).toBeVisible();
    await expect(first.locator("img")).toBeVisible();
    expect(await heights()).toHaveLength(1);
    expect(await launchReads()).toBe(2);
    await page.getByRole("button", { name: "Enable tracker plugin" }).click();
    await page.getByRole("button", { name: "Toggle theme" }).click();
    await expect(first.locator("[data-tracker-card]")).toBeVisible();
    await expect(launch).toBeVisible();

    // Enlarged text grows the slot with it rather than being clipped.
    await page.evaluate(() => {
      document.documentElement.style.fontSize = "200%";
    });
    const clipped = async (card) =>
      card.evaluate((card) => {
        const slot = card.closest("[data-rail-slot]").getBoundingClientRect();
        const texts = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        const out = [];
        for (let text = texts.nextNode(); text; text = texts.nextNode()) {
          const range = document.createRange();
          range.selectNodeContents(text);
          const line = range.getBoundingClientRect();
          if (line.height && (line.top < slot.top || line.bottom > slot.bottom))
            out.push(text.textContent);
        }
        return out;
      });
    expect(await clipped(launch)).toEqual([]);
    expect(await clipped(report)).toEqual([]);
  } finally {
    await server.close();
  }
});

test("the viewer's own link previews end at the bubble's edge and scroll from the first card", async ({
  page,
}) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [react()],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  try {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/link-previews.html`,
    );
    // The slot insets its card for the focus ring, so measure the card.
    const edges = (id) =>
      page.locator(`[data-message-id="${id}"]`).evaluate((row) => {
        const rail = row.querySelector("[data-link-previews]");
        const cards = [...rail.querySelectorAll(":scope > [data-rail-slot]")]
          .map((slot) => slot.firstElementChild?.getBoundingClientRect())
          .filter((box) => box?.width);
        return {
          bubble: row
            .querySelector("[data-message-action-anchor]")
            .getBoundingClientRect().right,
          rail: rail.getBoundingClientRect().left,
          first: cards[0]?.left,
          last: cards.at(-1)?.right,
          scrolled: rail.scrollLeft,
          overflow: rail.scrollWidth - rail.clientWidth,
        };
      });
    await expect(
      page
        .locator('[data-message-id="own"]')
        .getByRole("link", { name: /Page at mine\.example\.org/ }),
    ).toBeVisible();
    const fits = await edges("own");
    expect(fits.overflow).toBe(0);
    expect(Math.abs(fits.bubble - fits.last)).toBeLessThan(1);

    await expect(
      page
        .locator('[data-message-id="own-wide"]')
        .getByRole("link", { name: /Page at r\.example\.org/ }),
    ).toBeAttached();
    const wide = await edges("own-wide");
    expect(wide.overflow).toBeGreaterThan(0);
    expect(wide.scrolled).toBe(0);
    expect(wide.first).toBeGreaterThanOrEqual(wide.rail);
  } finally {
    await server.close();
  }
});
