import { test, expect } from "./playwright-test.mjs";
import react from "@vitejs/plugin-react";
import { createServer } from "./vite-server.mjs";
import { readFile } from "node:fs/promises";
import { seedThreadPlacement } from "./thread-placement.mjs";

// The fullscreen viewer: inline media reads in a sheet (inline-media.spec).
test.beforeEach(({ context }) => seedThreadPlacement(context));

function insideHistory(el) {
  const history = el.closest('[aria-label="Channel message history"]');
  const frame = el.getBoundingClientRect();
  const viewport = history.getBoundingClientRect();
  return (
    frame.left >= viewport.left &&
    frame.right <= viewport.right &&
    frame.top >= viewport.top &&
    frame.bottom <= viewport.bottom
  );
}

/** Records the tiles of the first frame that paints a photo masonry. */
const recordFirstMasonry = (page) =>
  page.evaluate(() => {
    const frame = () => {
      const box = document.querySelector("[data-photo-masonry]");
      if (!box) return requestAnimationFrame(frame);
      window.firstMasonry = [
        ...box.querySelectorAll("[data-masonry-tile]:not([hidden])"),
      ]
        .map((tile) => JSON.stringify(tile.getBoundingClientRect()))
        .join();
    };
    requestAnimationFrame(frame);
  });

const tileRects = (tiles) =>
  tiles.evaluateAll((all) =>
    all.map((tile) => JSON.stringify(tile.getBoundingClientRect())).join(),
  );

/** How many tiles show a white band: any part their picture doesn't cover. */
const bandedTiles = (tiles) =>
  tiles.evaluateAll(
    (all) =>
      all.filter((tile) => {
        const t = tile.getBoundingClientRect();
        const img = tile.querySelector("img");
        const i = img?.getBoundingClientRect();
        return (
          !i ||
          ["left", "top", "width", "height"].some(
            (side) => Math.abs(i[side] - t[side]) > 0.5,
          ) ||
          getComputedStyle(img).objectFit !== "cover"
        );
      }).length,
  );

/** Tabs from the first link to the last and back, each scrolled into the
 * history, and the last one's focus ring drawn rather than clipped. */
async function expectKeyboardReach(
  page,
  history,
  links,
  { forward, backward },
) {
  const count = await links.count();
  await links.first().focus();
  for (let i = 1; i < count; i++) await page.keyboard.press(forward);
  await expect(links.last()).toBeFocused();
  await expect.poll(() => links.last().evaluate(insideHistory)).toBe(true);
  // A declared outline can still be clipped away. Compare actual pixels
  // while changing only its color, not focus, scrolling, or layout.
  await links.last().evaluate((el) => el.setAttribute("data-focus-probe", ""));
  const mask = [links.locator("img, canvas")];
  const focused = await history.screenshot({ mask });
  const hiddenOutline = await history.screenshot({
    mask,
    style: "[data-focus-probe] { outline-color: transparent !important; }",
  });
  expect(focused.equals(hiddenOutline)).toBe(false);
  await links.last().evaluate((el) => el.removeAttribute("data-focus-probe"));
  for (let i = count - 2; i >= 0; i--) {
    await page.keyboard.press(backward);
    await expect(links.nth(i)).toBeFocused();
    await expect.poll(() => links.nth(i).evaluate(insideHistory)).toBe(true);
  }
}

/** The two documents sit apart, after the photos' box. */
async function expectDocumentsBelow(history, photos) {
  const files = history.getByRole("link", {
    name: /Download (Design-review.pdf|Meeting-notes.md)/,
  });
  await expect(files).toHaveCount(2);
  const boxes = await files.evaluateAll((items) =>
    items.map((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, right: r.right, bottom: r.bottom };
    }),
  );
  expect(boxes[1].x > boxes[0].right || boxes[1].y > boxes[0].bottom).toBe(
    true,
  );
  expect(boxes[0].y).toBeGreaterThan(photos.y + photos.height);
}

/** Steps the open image viewer with the arrow key from item `from` to the
 * last of `count`, each sample's heading shown in turn. */
async function stepToLast(page, viewer, from, count) {
  for (let index = from + 1; index <= count; index++) {
    await page.keyboard.press("ArrowRight");
    await expect(
      viewer.getByText(`${index} / ${count}`, { exact: true }),
    ).toBeVisible();
    await expect(
      viewer.getByRole("heading", { name: `sample-${index}.svg`, exact: true }),
    ).toBeVisible();
  }
}

/** A held pointer press must not move the preview under the pointer. */
async function expectPressHoldsStill(page, link) {
  // Virtua holds the list's pointer events off for 150ms after each scroll.
  // A press must not scroll: on a slow runner the scroll event lands after
  // Playwright's hit check, and the release reaches the scroller. Being in
  // view is reported after the frame that delivers that event.
  await link.scrollIntoViewIfNeeded();
  await expect(link).toBeInViewport({ ratio: 1 });
  await link.hover();
  await expect
    .poll(() =>
      link.evaluate((el) => {
        const frame = el.getBoundingClientRect();
        return (
          getComputedStyle(el.closest("ol")).pointerEvents !== "none" &&
          el.contains(
            document.elementFromPoint(
              frame.left + frame.width / 2,
              frame.top + frame.height / 2,
            ),
          )
        );
      }),
    )
    .toBe(true);
  const beforePress = await link.boundingBox();
  await page.mouse.down();
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  expect(await link.boundingBox()).toEqual(beforePress);
  await page.mouse.up();
}

// Browser-only: real video playback, mixed tile geometry and gallery handoff.
test("a video beside photos plays in its masonry tile, and the photos open the gallery", async ({
  page,
}) => {
  const server = await createServer({
    configFile: false,
    envFile: false,
    plugins: [react()],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  try {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/relay-composer.html?attachments`,
    );
    const form = page.getByRole("form", {
      name: "Send a message to General",
      exact: true,
    });
    const clip = await readFile(
      new URL("../fixtures/message-gallery/assets/sample.mp4", import.meta.url),
    );
    await form.getByLabel("Choose attachments").setInputFiles([
      { name: "clip.mp4", mimeType: "video/mp4", buffer: clip },
      ...Array.from({ length: 4 }, (_, index) => ({
        name: `photo-${index}.svg`,
        mimeType: "image/svg+xml",
        buffer: Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="100%" height="100%" fill="#d9e7e3"/><text x="20" y="80" font-size="40">Photo ${index}</text></svg>`,
        ),
      })),
    ]);
    await expect(form.getByText(/Ready$/)).toHaveCount(5);
    await form.getByRole("textbox").fill("Mixed gallery");
    await form
      .getByRole("button", { name: "Send message", exact: true })
      .click();
    const group = page
      .getByRole("region", { name: "Channel message history", exact: true })
      .getByRole("group", { name: "5 photos and videos", exact: true });
    const tiles = group.locator("[data-masonry-tile]:not([hidden])");
    await expect(tiles).toHaveCount(5);
    const links = group.getByRole("link");
    await expect(links).toHaveCount(4);
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.composerFixture
            .pending()
            .every((item) => ["accepted", "seen"].includes(item.delivery)),
        ),
      )
      .toBe(true);
    // The video plays where it is, filling its tile, with no viewer.
    const player = tiles.first().locator("[data-video-preview]");
    await player.hover();
    await player
      .getByRole("button", { name: "Play video", exact: true })
      .click();
    await expect
      .poll(() => player.locator("video").evaluate((video) => !video.paused))
      .toBe(true);
    const tile = await tiles.first().boundingBox();
    const playing = await player.boundingBox();
    expect(Math.abs(playing.width - tile.width)).toBeLessThan(1);
    expect(Math.abs(playing.height - tile.height)).toBeLessThan(1);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await links.nth(2).click();
    const viewer = page.getByRole("dialog");
    await expect(viewer.getByText("4 / 5", { exact: true })).toBeVisible();
    await expect(
      viewer.getByRole("heading", { name: "photo-2.svg", exact: true }),
    ).toBeVisible();
    // The image stage is replaced between mixed-gallery items. Keep keyboard
    // navigation working after focus was inside the departing stage.
    await viewer.getByRole("group", { name: "Image gallery" }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(viewer.getByText("5 / 5", { exact: true })).toBeVisible();
    await page.keyboard.press("ArrowLeft");
    await expect(viewer.getByText("4 / 5", { exact: true })).toBeVisible();
    await viewer
      .getByRole("button", { name: "Next media", exact: true })
      .click();
    await expect(viewer.getByText("5 / 5", { exact: true })).toBeVisible();
    await expect(
      viewer.getByRole("heading", { name: "photo-3.svg", exact: true }),
    ).toBeVisible();
    await expect(
      viewer.getByRole("button", { name: "Next media", exact: true }),
    ).toBeDisabled();
    for (let index = 4; index >= 1; index--) {
      await viewer
        .getByRole("button", { name: "Previous media", exact: true })
        .click();
      await expect(
        viewer.getByText(`${index} / 5`, { exact: true }),
      ).toBeVisible();
    }
    await expect(viewer).toHaveAttribute("aria-label", "Video review");
    await expect(
      viewer.getByRole("heading", { name: "clip.mp4", exact: true }),
    ).toBeVisible();
    await expect
      .poll(() => viewer.locator("video").evaluate((video) => video.readyState))
      .toBeGreaterThanOrEqual(2);
    await viewer
      .getByRole("button", { name: "Close fullscreen viewer", exact: true })
      .click();
    await expect(links.nth(2)).toBeFocused();
  } finally {
    await server.close();
  }
});

// Browser-only: real masonry geometry, image decoding, focus scrolling and
// viewer wiring.
test("posted photos beside documents lay out in a masonry that keeps every one reachable", async ({
  page,
  browserName,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const server = await createServer({
    configFile: false,
    envFile: false,
    plugins: [react()],
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  try {
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/relay-composer.html?attachments&dimensions`,
    );
    const form = page.getByRole("form", {
      name: "Send a message to General",
      exact: true,
    });
    await expect(
      form.getByRole("button", { name: "Attach files", exact: true }),
    ).toBeEnabled();
    const pictures = Array.from({ length: 8 }, (_, i) => ({
      name: `sample-${i + 1}.svg`,
      mimeType: "image/svg+xml",
      buffer: Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${i % 2 ? 400 : 900}" height="600"><rect width="100%" height="100%" fill="${i % 2 ? "#d9e7e3" : "#ebdfd4"}"/><circle cx="200" cy="180" r="90" fill="#cda97c"/><path d="M0 600 L250 250 L650 600" fill="#859e89"/><text x="30" y="60" font-size="32">${i + 1}</text></svg>`,
      ),
    }));
    await form.getByLabel("Choose attachments").setInputFiles([
      {
        name: "Design-review.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.from("%PDF-1.4\nSynthetic fixture"),
      },
      {
        name: "Meeting-notes.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("# Sample notes"),
      },
      ...pictures,
    ]);
    await expect(form.getByText(/Ready$/)).toHaveCount(10);
    await recordFirstMasonry(page);
    await form.getByRole("textbox").fill("Design references and review notes");
    await form
      .getByRole("button", { name: "Send message", exact: true })
      .click();
    const history = page.getByRole("region", {
      name: "Channel message history",
      exact: true,
    });
    const images = history.getByRole("group", {
      name: "8 images",
      exact: true,
    });
    const tiles = images.locator("[data-masonry-tile]:not([hidden])");
    const links = images.getByRole("link");
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.composerFixture
            .pending()
            .every((item) => ["accepted", "seen"].includes(item.delivery)),
        ),
      )
      .toBe(true);
    await expect
      .poll(() =>
        images
          .locator("img")
          .evaluateAll((all) =>
            all.every((img) => img.complete && img.naturalWidth > 0),
          ),
      )
      .toBe(true);
    // Loading moved nothing, and every tile is all picture: no white bands.
    expect(await tileRects(tiles)).toBe(
      await page.evaluate(() => window.firstMasonry),
    );
    expect(await bandedTiles(tiles)).toBe(0);
    await expect(history.getByText("8 images", { exact: true })).toHaveCount(0);
    const viewer = page.getByRole("dialog", {
      name: "Image viewer",
      exact: true,
    });
    // macOS WebKit only tabs to links with Option held.
    const optionTab = browserName === "webkit" && process.platform === "darwin";
    const keys = optionTab
      ? { forward: "Alt+Tab", backward: "Shift+Alt+Tab" }
      : { forward: "Tab", backward: "Shift+Tab" };
    const overflows = [];
    // Narrow at enlarged text and wide at default text bound the masonry.
    for (const [width, fontSize] of [
      [390, 20],
      [1280, 16],
    ]) {
      await page.evaluate((size) => {
        document.documentElement.style.fontSize = `${size}px`;
      }, fontSize);
      await page.setViewportSize({ width, height: 950 });
      await expect(images).toBeVisible();
      // The box is the rail's large height, whatever the width, in one row
      // or two that fill it; the photos that don't fit fold into "+N" on the
      // last tile, which counts the one it covers, as the gallery does.
      const box = await images.locator("[data-photo-masonry]").boundingBox();
      expect(Math.abs(box.height - 15 * fontSize)).toBeLessThan(0.5);
      const overflow = 8 - (await tiles.count());
      overflows.push(overflow);
      await expect(links.last()).toHaveText(overflow ? `+${overflow + 1}` : "");
      await expect(links.filter({ hasText: "+" })).toHaveCount(
        overflow ? 1 : 0,
      );
      expect(await bandedTiles(tiles)).toBe(0);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await expectDocumentsBelow(history, box);
      await expectKeyboardReach(page, history, links, keys);
      await expectPressHoldsStill(page, links.first());
      await expect(viewer).toBeVisible();
      await expect(viewer).not.toHaveAttribute("data-review-opening");
      await viewer
        .getByRole("button", { name: "Close fullscreen viewer" })
        .click();
      await expect(viewer).toHaveCount(0);
    }
    // The narrow column leaves photos over, which the wide one shows.
    expect(overflows[0]).toBeGreaterThan(overflows[1]);
    await page.setViewportSize({ width: 390, height: 950 });
    await page.evaluate(() => {
      document.documentElement.style.fontSize = "20px";
    });
    const shown = 8 - overflows[0];
    await expect(tiles).toHaveCount(shown);
    await links.last().focus();
    const lastSource = await links.last().locator("img").getAttribute("src");
    await expect(links.last()).toHaveAccessibleName(
      `View all 8 images, starting at image ${shown}`,
    );
    await page.keyboard.press("Enter");
    await expect(
      viewer.getByRole("img", { name: "Attachment preview" }),
    ).toHaveAttribute("src", lastSource);
    await expect(
      viewer.getByText(`${shown} / 8`, { exact: true }),
    ).toBeVisible();
    await expect(
      viewer.getByRole("heading", { name: `sample-${shown}.svg`, exact: true }),
    ).toBeVisible();
    await stepToLast(page, viewer, shown, 8);
    await expect(
      viewer.getByRole("img", { name: "Attachment preview" }),
    ).not.toHaveAttribute("src", lastSource);
    await expect(
      viewer.getByRole("button", { name: "Next image", exact: true }),
    ).toBeDisabled();
    await viewer
      .getByRole("button", { name: "Close fullscreen viewer" })
      .click();
    await expect(links.last()).toBeFocused();

    // Pointer activation uses the new shared-image motion; keyboard skips it.
    await page.evaluate(() => {
      window.imageMotionFrames = [];
      const animate = HTMLElement.prototype.animate;
      HTMLElement.prototype.animate = function (frames, options) {
        if (this.hasAttribute("data-review-media"))
          window.imageMotionFrames.push(frames);
        return animate.call(this, frames, options);
      };
    });
    await expectPressHoldsStill(page, links.first());
    await expect(viewer).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => window.imageMotionFrames.length))
      .toBeGreaterThan(0);
    await expect(viewer).not.toHaveAttribute("data-review-opening");
    const motion = await page.evaluate(() => {
      const media = document.querySelector("[data-review-media]");
      const bounds = media.getBoundingClientRect();
      const height =
        bounds.height -
        (parseFloat(getComputedStyle(media).paddingBottom) || 0);
      const tile = document.querySelector("[data-media-preview]");
      const image = tile.querySelector("img");
      const aspect = image.naturalWidth / image.naturalHeight;
      const preview = tile.getBoundingClientRect();
      // The tile crops its picture, which starts at its full, covering size.
      const pictureWidth = Math.max(preview.width, preview.height * aspect);
      const targetWidth = Math.min(bounds.width, height * aspect);
      return {
        frames: window.imageMotionFrames,
        scale: pictureWidth / targetWidth,
      };
    });
    const start = motion.frames[0][0];
    expect(Number(start.transform.match(/scale\(([^)]+)\)/)[1])).toBeCloseTo(
      motion.scale,
      5,
    );
    expect(start.clipPath).toBeTruthy();
    await expect(viewer).not.toHaveAttribute("data-review-opening");
    await viewer
      .getByRole("button", { name: "Close fullscreen viewer" })
      .click();
    await expect(viewer).toHaveCount(0);
    await expect(links.first()).toBeFocused();
  } finally {
    await server.close();
  }
});
