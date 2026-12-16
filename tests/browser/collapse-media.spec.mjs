import { fileURLToPath } from "node:url";
import { test, expect } from "./fixture.mjs";
import { hoverMessage } from "./message-actions.mjs";
import { open, settle, wheel } from "./timeline.mjs";

const mediaOrigin = "https://primary.example/media/";
const clipUrl = `${mediaOrigin}sample.mp4`;
const longClipUrl = `${mediaOrigin}sample-long.mp4`;
const mediaPreview = "[data-media-preview]";
const box = (element) =>
  element.evaluate((node) => node.getBoundingClientRect().toJSON());
const opacity = (element) =>
  element.evaluate((node) => Number(getComputedStyle(node).opacity));

function imageTag(name, width = 320, height = 180) {
  return [
    "imeta",
    `url ${mediaOrigin}${name}-${width}x${height}.svg`,
    "m image/svg+xml",
    `dim ${width}x${height}`,
  ];
}

const videoTag = ["imeta", `url ${clipUrl}`, "m video/mp4", "dim 320x180"];

async function openMediaFixture(page, app) {
  await page.route("**/api/relay/primary/media?**", (route) => {
    const url = new URL(route.request().url()).searchParams.get("url");
    if (url.endsWith(".svg")) {
      const [, width, height] = url.match(/-(\d+)x(\d+)\.svg$/);
      const color = url.includes("/white-") ? "white" : "black";
      return route.fulfill({
        contentType: "image/svg+xml",
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${color}"/></svg>`,
      });
    }
    const gif = url.endsWith(".gif");
    return route.fulfill({
      path: fileURLToPath(
        new URL(
          gif
            ? "../fixtures/attachment-media/animated.gif"
            : url === longClipUrl
              ? "../fixtures/message-gallery/assets/sample-long.mp4"
              : "../fixtures/message-gallery/assets/sample.mp4",
          import.meta.url,
        ),
      ),
      contentType: gif ? "image/gif" : "video/mp4",
    });
  });
  await open(page, app);
  const history = page.getByRole("region", { name: "Channel message history" });
  const row = (event, surface = history) =>
    surface.locator(`[data-message-id="${event.id}"]`);
  const append = (caption, tags, own = true, root) =>
    app.append("primary", "alpha", caption, true, own, root, undefined, tags);
  return { history, row, append };
}

function forwardClip(append, own) {
  const snapshot = {
    id: "f".repeat(64),
    channelId: "original",
    authorId: "a".repeat(64),
    authorName: "Original Author",
    createdAt: 1700000000,
    content: "The original clip",
    attachmentUrls: [clipUrl],
  };
  const quote = `Forwarded message from ${snapshot.authorName} · ${new Date(snapshot.createdAt * 1000).toISOString()}\n\n> ${snapshot.content}`;
  return append(
    quote,
    [["buzz:forward", "1", JSON.stringify(snapshot)], videoTag],
    own,
  );
}

const button = (row, name) => row.getByRole("button", { name, exact: true });
const rowBody = (row) => row.locator("[data-layout]").first();

function expectInset(control, media) {
  expect(control.left).toBeGreaterThan(media.left);
  expect(control.top).toBeGreaterThan(media.top);
  expect(control.right).toBeLessThanOrEqual(media.right);
  expect(control.bottom).toBeLessThanOrEqual(media.bottom);
}

function overlaps(a, b) {
  return (
    a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
  );
}

test("a GIF stays collapsed after reload and collapsing a playing clip stops it", async ({
  page,
  app,
}) => {
  const { row, append } = await openMediaFixture(page, app);
  const imageRow = row(
    append("![Animated](https://primary.example/media/animated.gif)"),
  );
  const image = imageRow.getByRole("link", { name: "Open image attachment" });
  const showImage = button(imageRow, "Image");
  await expect(image).toBeVisible();
  await image.scrollIntoViewIfNeeded();
  const gifBox = await box(image);
  await page.mouse.move(gifBox.left + gifBox.width / 2, gifBox.bottom - 2);
  await button(imageRow, "Hide image").click();
  await expect(showImage).toHaveAttribute("aria-expanded", "false");
  await page.reload();
  await expect(showImage).toHaveAttribute("aria-expanded", "false");
  await expect(image).toHaveCount(0);
  await showImage.click();
  await expect(image).toBeVisible();
  await expect(
    page.getByRole("dialog", { name: /image (attachment|viewer)/i }),
  ).toHaveCount(0);

  // The clip must still be playing through the hit-target checks on slow runners.
  const videoRow = row(
    append("Video clip", [
      ["imeta", `url ${longClipUrl}`, "m video/mp4", "dim 320x180"],
    ]),
  );
  const video = videoRow.locator("video");
  await button(videoRow, "Play video").click();
  await expect(video).toHaveJSProperty("paused", false);
  const player = await video.elementHandle();
  await hoverMessage(videoRow);
  const hide = button(videoRow, "Hide video");
  const expand = button(videoRow, "Open video fullscreen");
  expect(overlaps(await box(hide), await box(expand))).toBe(false);
  expect(
    overlaps(await box(hide), await box(button(videoRow, "Pause video"))),
  ).toBe(false);
  await hide.click();
  await expect(video).toHaveCount(0);
  await expect
    .poll(() => player.evaluate((element) => element.paused))
    .toBe(true);
  await button(videoRow, "Video").click();
  await expect(video).toHaveJSProperty("paused", true);
  await expect(
    page.getByRole("dialog", { name: /video attachment/i }),
  ).toHaveCount(0);
});

for (const own of [true, false]) {
  test(`anchors the disclosure to a forwarded video's start edge (own=${own})`, async ({
    page,
    app,
  }, info) => {
    const { row, append } = await openMediaFixture(page, app);
    const target = row(forwardClip(append, own));
    const card = target.getByRole("group", {
      name: /Forwarded message from Original Author/,
    });
    const hide = button(card, "Hide video");
    const show = button(card, "Video");
    const preview = card.locator("[data-video-preview]");
    await expect(preview).toBeVisible();
    await hoverMessage(target);
    const shown = {
      card: await box(card),
      media: await box(preview),
      control: await box(hide),
    };
    expectInset(shown.control, shown.media);
    await hide.click();
    await expect(preview).toHaveCount(0);
    await expect(show).toHaveAttribute("aria-expanded", "false");
    const hidden = { card: await box(card), control: await box(show) };
    await info.attach("forwarded geometry", {
      body: JSON.stringify({ shown, hidden }),
      contentType: "application/json",
    });
    expect(
      Math.abs(
        hidden.control.left -
          hidden.card.left -
          (shown.media.left - shown.card.left),
      ),
    ).toBeLessThan(2);
    await show.click();
    await expect(preview).toBeVisible();
  });
}

test("a hidden overlay stays tabbable and keeps focus through both toggle keys", async ({
  page,
  app,
}) => {
  const { row, append, history } = await openMediaFixture(page, app);
  const target = row(append("A white still", [imageTag("white")], false));
  const preview = target.locator(mediaPreview);
  const moveAway = () =>
    page.getByRole("textbox", { name: "Message #Alpha" }).hover();
  await expect(preview).toBeVisible();
  await settle(page, history);
  await moveAway();
  const hide = button(target, "Hide image");
  const show = button(target, "Image");
  const control = await hide.elementHandle();
  await expect.poll(() => opacity(hide)).toBe(0);
  await expect(hide).toHaveAccessibleName("Hide image");
  await expect(hide).toHaveAttribute("aria-expanded", "true");
  const controlled = await hide.getAttribute("aria-controls");
  expect(controlled).toBeTruthy();
  const before = { row: await box(rowBody(target)), media: await box(preview) };
  await hoverMessage(target);
  await expect.poll(() => opacity(hide)).toBe(1);
  expectInset(await box(hide), before.media);
  expect(await box(rowBody(target))).toEqual(before.row);
  expect(await box(preview)).toEqual(before.media);
  const shownArrow = await box(hide.locator("svg"));
  await moveAway();
  await expect.poll(() => opacity(hide)).toBe(0);
  // The overlay is immediately before its media link in the tab order.
  await preview.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(hide).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(hide).not.toBeFocused();
  await page.keyboard.press("Tab");
  await expect(hide).toBeFocused();
  await expect.poll(() => opacity(hide)).toBe(1);
  await expect(hide).toHaveText("Hide image");
  await expect(hide).not.toHaveAttribute("title");
  await page.keyboard.press("Enter");
  await expect(show).toBeFocused();
  await expect(show).toHaveAccessibleName("Image");
  await expect(show).toHaveAttribute("aria-controls", controlled);
  await expect(preview).toHaveCount(0);
  const hiddenArrow = await box(show.locator("svg"));
  expect([hiddenArrow.width, hiddenArrow.height]).toEqual([
    shownArrow.width,
    shownArrow.height,
  ]);
  await page.keyboard.press("Enter");
  await expect(hide).toBeFocused();
  expect(
    await control.evaluate((node) => node === document.activeElement),
  ).toBe(true);
  await page.keyboard.press("Space");
  await expect(show).toBeFocused();
  await page.keyboard.press("Space");
  await expect(hide).toBeFocused();
  await expect(preview).toBeVisible();
});

test("reveals one control per group in the channel and in a thread reply", async ({
  page,
  app,
}) => {
  const { row, append } = await openMediaFixture(page, app);
  const target = row(
    append(
      "Three stills",
      ["white", "black", "third"].map((name) => imageTag(name)),
    ),
  );
  const hide = button(target, "Hide 3 images");
  await expect(target.locator(mediaPreview)).toHaveCount(3);
  await hoverMessage(target);
  await expect(hide).toHaveCount(1);
  await expect.poll(() => opacity(hide)).toBe(1);
  await hide.click();
  await expect(target.locator(mediaPreview)).toHaveCount(0);
  await button(target, "3 images").click();
  await expect(target.locator(mediaPreview)).toHaveCount(3);

  const root = append("A thread with media", []);
  const reply = append(
    "A mixed media reply",
    [imageTag("white"), videoTag],
    false,
    root.id,
  );
  await hoverMessage(row(root));
  await button(row(root), "Reply").click();
  const thread = page.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  const replyRow = row(reply, thread);
  await expect(replyRow.locator(mediaPreview)).toHaveCount(2);
  await hoverMessage(replyRow);
  const hideReply = button(replyRow, "Hide 2 photos and videos");
  await expect.poll(() => opacity(hideReply)).toBe(1);
  await hideReply.click();
  await expect(replyRow.locator(mediaPreview)).toHaveCount(0);
  await button(replyRow, "2 photos and videos").click();
  await expect(replyRow.locator(mediaPreview)).toHaveCount(2);
});

async function clickPreviewCenter(page, preview, hide, mouseButton = "left") {
  const { width, height } = await box(preview);
  // A raw mouse move accepts a center hidden behind the composer. Let locator
  // actionability scroll and hit-test that exact point before checking Hide.
  await preview.hover({ position: { x: width / 2, y: height / 2 } });
  await expect.poll(() => opacity(hide)).toBe(1);
  const media = await box(preview);
  await page.mouse.click(
    media.left + media.width / 2,
    media.top + media.height / 2,
    { button: mouseButton },
  );
}

for (const [width, scale] of [
  [1280, 1],
  [480, 0.8],
  [480, 2],
]) {
  test(`keeps 48×32 preview centers clickable at ${width}px and ${scale * 100}% interface size`, async ({
    page,
    app,
  }, info) => {
    await page.setViewportSize({ width, height: 800 });
    await page.addInitScript(
      (scale) => localStorage.setItem("buzz-font-scale.v1", String(scale)),
      scale,
    );
    const { row, append, history } = await openMediaFixture(page, app);
    const viewer = page.getByRole("dialog", { name: "Image viewer" });
    const report = [];
    for (const own of [false, true]) {
      const target = row(
        append(
          own ? "A small sent still" : "A small received still",
          [imageTag("small", 48, 32)],
          own,
        ),
      );
      const preview = target.locator(mediaPreview);
      await expect(preview).toHaveAttribute("data-image-ready", "true");
      await preview.scrollIntoViewIfNeeded();
      await settle(page, history);
      const before = {
        row: await box(rowBody(target)),
        media: await box(preview),
      };
      const hide = button(target, "Hide image");
      await hoverMessage(target);
      await expect.poll(() => opacity(hide)).toBe(1);
      await clickPreviewCenter(page, preview, hide);
      await expect(viewer).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(viewer).toHaveCount(0);
      await hoverMessage(target);
      const toolbar = target.locator("[data-message-actions]:popover-open");
      await expect(toolbar).toBeVisible();
      const control = await box(hide);
      const icon = await box(hide.locator("svg"));
      const media = await box(preview);
      const actions = await box(toolbar);
      report.push({ own, width, scale, media, control, icon, actions });
      expect(media).toEqual(before.media);
      expect(await box(rowBody(target))).toEqual(before.row);
      expect(overlaps(control, actions)).toBe(false);
      expect(icon.right).toBeLessThanOrEqual(control.right);
      expect(icon.left).toBeGreaterThanOrEqual(control.left);
      expect(own ? control.right : media.right).toBeLessThanOrEqual(
        own ? media.left : control.left,
      );
      expect(control.top).toBeCloseTo(media.top, 0);

      await clickPreviewCenter(page, preview, hide, "right");
      await expect(
        page.getByRole("menuitem", { name: "Open image" }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      // A pointer traveling from the preview must also be able to reach the
      // button on its side while the row is hovered.
      await hoverMessage(target);
      await page.mouse.move(
        media.left + media.width / 2,
        media.top + media.height / 2,
      );
      await page.mouse.move(
        control.left + control.width / 2,
        control.top + control.height / 2,
        { steps: Math.ceil(media.width + control.width) },
      );
      await expect.poll(() => opacity(hide)).toBe(1);
      await hide.click();
      const show = button(target, "Image");
      await expect(show).toHaveAttribute("aria-expanded", "false");
      const hiddenIcon = await box(show.locator("svg"));
      expect([hiddenIcon.width, hiddenIcon.height]).toEqual([
        icon.width,
        icon.height,
      ]);
      await show.click();
      await expect(preview).toBeVisible();
    }
    await info.attach("small preview geometry", {
      body: JSON.stringify(report),
      contentType: "application/json",
    });
  });
}

test("keeps corner placement on wide short and narrow tall previews, including RTL", async ({
  page,
  app,
}, info) => {
  const { row, append, history } = await openMediaFixture(page, app);
  await page.locator("html").evaluate((html) => {
    html.dir = "rtl";
  });
  const viewer = page.getByRole("dialog", { name: "Image viewer" });
  const report = [];
  for (const [name, width, height, own] of [
    ["wide", 320, 32, false],
    ["tall", 48, 180, true],
    ["small", 48, 32, false],
    ["small", 48, 32, true],
  ]) {
    const target = row(
      append(`A ${name} still`, [imageTag(name, width, height)], own),
    );
    const preview = target.locator(mediaPreview);
    const hide = button(target, "Hide image");
    await expect(preview).toHaveAttribute("data-image-ready", "true");
    await preview.scrollIntoViewIfNeeded();
    await hoverMessage(target);
    // Hovering the caption can scroll the preview back behind the composer.
    await preview.scrollIntoViewIfNeeded();
    await settle(page, history);
    await clickPreviewCenter(page, preview, hide);
    await expect(viewer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
    await hoverMessage(target);
    const media = await box(preview);
    const control = await box(hide);
    report.push({ name, own, media, control });
    if (name === "small") {
      expect(own ? media.right : control.right).toBeLessThanOrEqual(
        own ? control.left : media.left,
      );
      expect(control.top).toBeCloseTo(media.top, 0);
    } else {
      expect(media.right - control.right).toBeGreaterThan(0);
      expect(control.left).toBeGreaterThanOrEqual(media.left);
      expect(control.top).toBeGreaterThan(media.top);
      expect(control.bottom).toBeLessThanOrEqual(media.bottom);
    }
  }
  await info.attach("RTL geometry", {
    body: JSON.stringify(report),
    contentType: "application/json",
  });
});

test("keeps both centers in a small mixed gallery clickable", async ({
  page,
  app,
}, info) => {
  const { row, append } = await openMediaFixture(page, app);
  const target = row(
    append("A small image with a clip", [imageTag("small", 48, 32), videoTag]),
  );
  const previews = target.locator(mediaPreview);
  const image = previews.first();
  const clip = previews.last();
  const hide = button(target, "Hide 2 photos and videos");
  await expect(previews).toHaveCount(2);
  await expect(image).toHaveAttribute("data-image-ready", "true");
  await hoverMessage(target);
  await clickPreviewCenter(page, image, hide);
  const viewer = page.getByRole("dialog", { name: "Image viewer" });
  await expect(viewer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  const play = button(target, "Play video");
  await play.scrollIntoViewIfNeeded();
  await hoverMessage(target);
  const control = await box(hide);
  const media = await box(clip);
  expect(overlaps(control, await box(play))).toBe(false);
  expect(
    overlaps(control, await box(clip.locator("[data-video-controls]"))),
  ).toBe(false);
  await clickPreviewCenter(page, clip, hide);
  await expect(clip.locator("video")).toHaveJSProperty("paused", false);
  await button(target, "Pause video").click();
  await expect(clip.locator("video")).toHaveJSProperty("paused", true);
  await info.attach("mixed gallery geometry", {
    body: JSON.stringify({ image: await box(image), clip: media, control }),
    contentType: "application/json",
  });
});

function forwardGallery(row, append, content, imagesOnly = false) {
  const tags = [
    ...["first", "second", "third"].map((name) => imageTag(name, 48, 32)),
    imagesOnly ? imageTag("fourth", 48, 32) : videoTag,
  ];
  const snapshot = {
    id: "d".repeat(64),
    channelId: "original",
    authorId: "e".repeat(64),
    authorName: "Original Author",
    createdAt: 1700000000,
    content,
    attachmentUrls: tags.map((tag) => tag[1].slice(4)),
  };
  const quote = `Forwarded message from ${snapshot.authorName} · ${new Date(snapshot.createdAt * 1000).toISOString()}\n\n> ${content}`;
  const target = row(
    append(quote, [["buzz:forward", "1", JSON.stringify(snapshot)], ...tags]),
  );
  const card = target.getByRole("group", {
    name: /Forwarded message from Original Author/,
  });
  return { target, card };
}

const center = (rect) => ({
  x: (rect.left + rect.right) / 2,
  y: (rect.top + rect.bottom) / 2,
});

async function pointerClick(page, locator, point) {
  const target = await locator.evaluateHandle((element) => {
    let clicked = false;
    element.addEventListener(
      "click",
      (event) => {
        clicked = event.isTrusted;
      },
      { once: true },
    );
    return {
      hit: (x, y) => element.contains(document.elementFromPoint(x, y)),
      clicked: () => clicked,
    };
  });
  try {
    const hit = await target.evaluate(
      (probe, { x, y }) => probe.hit(x, y),
      point,
    );
    await page.mouse.click(point.x, point.y);
    expect(hit, `pointer hit at ${point.x}, ${point.y}`).toBe(true);
    expect(await target.evaluate((probe) => probe.clicked())).toBe(true);
  } finally {
    await target.dispose();
  }
}

async function alignForPointer(page, history, control) {
  await control.evaluate((node) => {
    const history = node.closest("[data-message-scroller]");
    const clip = history.getBoundingClientRect();
    const target = node.getBoundingClientRect();
    history.scrollTop +=
      (target.top + target.bottom - clip.top - clip.bottom) / 2;
  });
  await settle(page, history);
}

const longCaption =
  "Open the photo album from the late afternoon on the river bank";
const imageCaption =
  "See the full photo album from the evening walk around the lake";

async function openCrowdedForward(page, app, imagesOnly = false) {
  await page.setViewportSize({ width: 480, height: 800 });
  await page.addInitScript(() =>
    localStorage.setItem("buzz-font-scale.v1", "2"),
  );
  const { history, row, append } = await openMediaFixture(page, app);
  const { card, target } = forwardGallery(
    row,
    append,
    `[${imagesOnly ? imageCaption : longCaption}](https://example.org/gallery)`,
    imagesOnly,
  );
  const previews = card.locator(mediaPreview);
  await expect(previews).toHaveCount(4);
  await expect(previews.first()).toHaveAttribute("data-image-ready", "true");
  return { history, card, target, previews };
}

async function scrollFromLatest(page, history, offset) {
  await history.evaluate((element, offset) => {
    element.scrollTop = element.scrollHeight - element.clientHeight - offset;
  }, offset);
  await settle(page, history);
}

async function galleryGeometry(control) {
  return control.evaluate(
    (element) =>
      new Promise((resolve) =>
        requestAnimationFrame(() => {
          const rect = (node) => node.getBoundingClientRect().toJSON();
          const group = element.closest("[data-forwarded-attachments]");
          const card = group.parentElement;
          const scroller = card.closest("[data-message-scroller]");
          const caption = card.querySelector(":scope > button[aria-expanded]");
          const captionRect = caption && rect(caption);
          const tiles = [...group.querySelectorAll("[data-media-preview]")].map(
            rect,
          );
          const label = element.querySelector("[data-disclosure-label]");
          const text = document.createRange();
          text.selectNodeContents(label);
          const caret = rect(element.querySelector("svg"));
          const lines = [...text.getClientRects()].map((line) => line.toJSON());
          resolve({
            message: rect(card.closest("[data-message-id]")),
            card: rect(card),
            history: rect(scroller),
            scroll: scroller.scrollTop,
            fromLatest:
              scroller.scrollHeight -
              scroller.clientHeight -
              scroller.scrollTop,
            attachments: rect(group),
            tiles,
            control: rect(element),
            caret,
            label: rect(label),
            fontSize: getComputedStyle(label).fontSize,
            lines,
            captionControl: captionRect,
            captionGap: tiles[0]
              ? tiles[0].top - rect(group.previousElementSibling).bottom
              : null,
            captionReceivesInput:
              captionRect &&
              caption.contains(
                document.elementFromPoint(
                  (captionRect.left + captionRect.right) / 2,
                  (captionRect.top + captionRect.bottom) / 2,
                ),
              ),
            rowReserved: element.closest("[data-disclosure-row]") !== null,
            partsReceiveInput: [caret, ...lines].every(
              ({ left, right, top, bottom }) =>
                [left + 1, right - 1].every((x) =>
                  element.contains(
                    document.elementFromPoint(x, (top + bottom) / 2),
                  ),
                ),
            ),
          });
        }),
      ),
  );
}

function expectInside(inner, outer) {
  // Scroll offsets round to pixels while the contents can have subpixel edges.
  expect(inner.left).toBeGreaterThanOrEqual(outer.left - 1);
  expect(inner.right).toBeLessThanOrEqual(outer.right + 1);
  expect(inner.top).toBeGreaterThanOrEqual(outer.top - 1);
  expect(inner.bottom).toBeLessThanOrEqual(outer.bottom + 1);
}

async function openGalleryThread(page, app, count) {
  await page.setViewportSize({ width: 580, height: 800 });
  await page.addInitScript(() =>
    localStorage.setItem("buzz-font-scale.v1", "2"),
  );
  const { row, append } = await openMediaFixture(page, app);
  const root = append("Gallery thread", []);
  const history = page.getByRole("region", { name: "Thread messages" });
  const galleries = Array.from(
    { length: count },
    (_, index) =>
      forwardGallery(
        (event) => row(event, history),
        (content, tags) => append(content, tags, false, root.id),
        `[Open the photo album](https://example.org/album) ${index}`,
      ).card,
  );
  await hoverMessage(row(root));
  await button(row(root), "Reply").click();
  await expect(history.locator("[data-image-grid]")).toHaveCount(count);
  await expect(history).toHaveAttribute("aria-busy", "false");
  await settle(page, history);
  return { history, galleries };
}

async function wheelToGallery(page, history, image) {
  const clip = await box(history);
  const grid = await box(
    image.locator("xpath=ancestor::*[@data-image-grid][1]"),
  );
  let tile = await box(image);
  expect(tile.top).toBeGreaterThan(clip.bottom);
  await page.mouse.move(center(clip).x, clip.top + clip.height * 0.4);
  const destination = clip.top + clip.height / 2 + (tile.top - grid.top);
  const webkit = page.context().browser()?.browserType().name() === "webkit";
  // Use a direct wheel first. If WebKit caps it, approach only while the tile
  // is still offscreen, then use the first landing as-is.
  for (let gesture = 0; tile.top >= clip.bottom && gesture < 24; gesture++) {
    if (gesture === 1) await page.mouse.move(clip.left + 4, center(clip).y);
    const remaining = Math.round(tile.top - destination);
    const delta = gesture > 0 && webkit && remaining > 1000 ? 800 : remaining;
    await wheel(page, delta, history);
    tile = await box(image);
  }
  expectInside(tile, clip);
  return center(tile);
}

test("opens a previously offscreen thread image on the first click after a wheel jump", async ({
  page,
  app,
}, info) => {
  const { history, galleries } = await openGalleryThread(page, app, 24);
  const card = galleries[12];
  const previews = card.locator(mediaPreview);
  const point = await wheelToGallery(page, history, previews.first());
  await page.mouse.move(point.x, point.y);
  await page.mouse.click(point.x, point.y);

  const viewer = page.getByRole("dialog", { name: "Image viewer" });
  await expect(viewer).toBeVisible();
  await expect(viewer).not.toHaveAttribute("data-review-pending");
  await expect(viewer).not.toHaveAttribute("data-review-opening");
  const close = button(viewer, "Close fullscreen viewer");
  await pointerClick(page, close, center(await box(close)));
  await expect(viewer).toHaveCount(0);
  await expect(previews).toHaveCount(4);

  const hide = button(card, "Hide 4 photos and videos");
  const first = center(await box(previews.first()));
  await page.mouse.move(first.x, first.y);
  await expect.poll(() => opacity(hide)).toBe(1);
  const geometry = await galleryGeometry(hide);
  expect(geometry.partsReceiveInput).toBe(true);
  expectInside(geometry.control, geometry.history);
  await info.attach("thread gallery after closing the viewer", {
    body: JSON.stringify({ point, geometry }),
    contentType: "application/json",
  });
  await pointerClick(page, hide, center(geometry.control));
  await expect(previews).toHaveCount(0);
});

test.describe("a forwarded gallery at the latest message", () => {
  test.use({ historyCounts: { alpha: 40, beta: 1 } });

  // DIAGNOSTIC: does an instant scroll write during an animated wheel cut the
  // wheel short? Writes -43 px at the wheel's Nth scroll event, as Virtua's
  // correction would, and reports how far the wheel itself travelled.
  for (const at of [1, 2, 3]) {
    test(`DIAG probe: correction at wheel scroll event ${at}`, async ({
      page,
      app,
    }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      const { history } = await openMediaFixture(page, app);
      await settle(page, history);
      const box = await history.boundingBox();
      await page.mouse.move(box.x + 40, box.y + box.height / 2);
      const handle = await history.evaluateHandle((scroller, at) => {
        const log = [];
        let seen = 0;
        const start = scroller.scrollTop;
        scroller.addEventListener("scroll", () => {
          seen++;
          log.push(scroller.scrollTop);
          if (seen === at) scroller.scrollBy({ top: -43, behavior: "instant" });
        });
        return { log, start };
      }, at);
      await page.mouse.wheel(0, -560);
      await expect
        .poll(() => handle.evaluate(({ log }) => log.length))
        .toBeGreaterThan(0);
      await settle(page, history);
      const result = await handle.evaluate(
        ({ log, start }, at) => ({
          at,
          start,
          log,
          travelled: start - log.at(-1) - 43,
        }),
        at,
      );
      console.log(`DIAG probe ${JSON.stringify(result)}`);
    });
  }

  test("keeps tile spacing through two wheel round trips", async ({
    page,
    app,
  }, info) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const { history, row, append } = await openMediaFixture(page, app);
    const { card } = forwardGallery(row, append, "Photo album", true);
    const previews = card.locator(mediaPreview);
    const hide = button(card, "Hide 4 images");
    const show = button(card, "4 images");
    await expect(previews).toHaveCount(4);
    await expect(previews.first()).toHaveAttribute("data-image-ready", "true");
    await settle(page, history);

    const initial = await galleryGeometry(hide);
    const point = {
      x: (initial.history.left + initial.card.left) / 2,
      y: center(initial.history).y,
    };
    expect(
      await history.evaluate((node, { x, y }) => {
        const hit = document.elementFromPoint(x, y);
        return (
          node.contains(hit) && !hit.closest("[data-forwarded-attachments]")
        );
      }, point),
    ).toBe(true);
    await page.mouse.move(point.x, point.y);
    await expect.poll(() => opacity(hide)).toBe(0);
    expect(Math.abs(initial.fromLatest)).toBeLessThanOrEqual(1);
    expectInset(initial.control, initial.tiles[0]);

    const trips = [];
    for (const trip of [1, 2]) {
      const start = await galleryGeometry(hide);
      // DIAGNOSTIC: frame-by-frame record of the wheel away.
      const recorder = await history.evaluateHandle((scroller) => {
        const log = [];
        const t0 = performance.now();
        const read = (kind, extra) =>
          log.push({
            kind,
            t: Math.round(performance.now() - t0),
            top: scroller.scrollTop,
            height: scroller.scrollHeight,
            ...extra,
          });
        const onScroll = () => read("scroll");
        const onCorrection = (event) => read("correction", event.detail);
        const onEnd = () => read("scrollend");
        scroller.addEventListener("scroll", onScroll);
        scroller.addEventListener("scrollend", onEnd);
        scroller.addEventListener("virtua-scroll-correction", onCorrection);
        let frame = requestAnimationFrame(function tick() {
          read("frame");
          frame = requestAnimationFrame(tick);
        });
        return {
          stop() {
            cancelAnimationFrame(frame);
            scroller.removeEventListener("scroll", onScroll);
            scroller.removeEventListener("scrollend", onEnd);
            scroller.removeEventListener(
              "virtua-scroll-correction",
              onCorrection,
            );
            return log;
          },
        };
      });
      await wheel(page, -560, history);
      const away = await galleryGeometry(hide);
      console.log(
        `DIAG trip ${trip} ${JSON.stringify({ start: [start.scroll, start.fromLatest], away: [away.scroll, away.fromLatest], log: await recorder.evaluate((r) => r.stop()) })}`,
      );
      expect(
        Math.abs(away.fromLatest - start.fromLatest - 560),
      ).toBeLessThanOrEqual(1);
      expect(away.tiles[0].top).toBeGreaterThan(away.history.bottom);

      await wheel(page, 640, history);
      const returned = await galleryGeometry(hide);
      expect(returned.scroll).toBeGreaterThan(away.scroll);
      expect(Math.abs(returned.fromLatest)).toBeLessThanOrEqual(1);
      await expect.poll(() => opacity(hide)).toBe(0);
      trips.push({ away, returned });
    }

    const tile = center(trips.at(-1).returned.tiles[0]);
    await page.mouse.move(tile.x, tile.y);
    await expect.poll(() => opacity(hide)).toBe(1);
    const hovered = await galleryGeometry(hide);

    const hidePoint = center(hovered.control);
    await pointerClick(page, hide, hidePoint);
    await expect(previews).toHaveCount(0);
    await expect(show).toHaveAttribute("aria-expanded", "false");
    await settle(page, history);
    const showPoint = center(await box(show));
    await pointerClick(page, show, showPoint);
    await expect(previews).toHaveCount(4);
    await expect(hide).toHaveAttribute("aria-expanded", "true");
    await settle(page, history);
    const restored = await galleryGeometry(hide);
    await info.attach("wheel geometry and pointer clicks", {
      body: JSON.stringify({
        initial,
        trips,
        hovered,
        hidePoint,
        showPoint,
        restored,
      }),
      contentType: "application/json",
    });

    const tilePositions = ({ card, tiles }) =>
      tiles.map(({ left, top, width, height }) => ({
        left: left - card.left,
        top: top - card.top,
        width,
        height,
      }));
    for (const { away, returned } of trips) {
      for (const geometry of [away, returned]) {
        expect.soft(geometry.card.height).toBe(initial.card.height);
        expect.soft(geometry.captionGap).toBe(initial.captionGap);
        expect.soft(tilePositions(geometry)).toEqual(tilePositions(initial));
      }
      expectInset(returned.control, returned.tiles[0]);
    }
    expect(hovered.tiles).toEqual(trips.at(-1).returned.tiles);
    expectInset(hovered.control, hovered.tiles[0]);
  });
});

test.describe("a forwarded gallery before later messages", () => {
  test.use({ historyCounts: { alpha: 40, beta: 1 } });

  test("restores the first-tile overlay through two partial wheel round trips", async ({
    page,
    app,
  }, info) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const { history, row, append } = await openMediaFixture(page, app);
    const { card } = forwardGallery(row, append, "Photo album", true);
    const previews = card.locator(mediaPreview);
    const gallery = card.locator("[data-image-grid]");
    const hide = button(card, "Hide 4 images");
    const show = button(card, "4 images");
    await expect(previews).toHaveCount(4);
    await expect(previews.first()).toHaveAttribute("data-image-ready", "true");
    await settle(page, history);
    const latest = await galleryGeometry(hide);
    const point = {
      x: (latest.history.left + latest.card.left) / 2,
      y: center(latest.history).y,
    };
    await page.mouse.move(point.x, point.y);
    // Keep the reader on the gallery as the later messages arrive.
    await wheel(page, -100, history);
    for (let index = 1; index <= 8; index++) {
      const content = `Later message ${index}`;
      const later = row(
        append(`${content}\n\nA follow-up in this channel.`, [], false),
      );
      await expect(later).toContainText(content);
    }
    await settle(page, history);
    const beforeAlign = await galleryGeometry(hide);
    await wheel(
      page,
      Math.round(beforeAlign.tiles[0].top - beforeAlign.history.top - 150),
      history,
    );
    const initial = await galleryGeometry(hide);
    await info.attach("partial wheel fixture position", {
      body: JSON.stringify({ latest, beforeAlign, initial }),
      contentType: "application/json",
    });
    expect(
      await card.evaluate((element, { x, y }) => {
        const hit = document.elementFromPoint(x, y);
        return (
          element.closest("[data-message-scroller]").contains(hit) &&
          !element.contains(hit)
        );
      }, point),
    ).toBe(true);
    await page.mouse.move(point.x, point.y);
    await expect.poll(() => opacity(hide)).toBe(0);
    expectInset(initial.control, initial.tiles[0]);
    expect(
      Math.abs(initial.tiles[0].top - initial.history.top - 150),
    ).toBeLessThanOrEqual(1);
    for (const tile of initial.tiles) expectInside(tile, initial.history);

    const activity = await gallery.evaluateHandle((element) => {
      const group = element.parentElement;
      const overlay = element.previousElementSibling;
      const card = group.closest("[data-forwarded-attachments]").parentElement;
      const scroller = card.closest("[data-message-scroller]");
      const writes = [];
      const observer = new MutationObserver((records) => {
        for (const { target, attributeName, oldValue } of records) {
          writes.push({
            time: performance.now(),
            attribute: attributeName,
            oldValue,
            value: target.getAttribute(attributeName),
          });
        }
      });
      observer.observe(group, {
        attributeFilter: ["data-disclosure-row"],
        attributeOldValue: true,
      });
      observer.observe(overlay, {
        attributeFilter: ["style"],
        attributeOldValue: true,
      });
      return {
        takeWrites: () => writes.splice(0),
        disconnect: () => observer.disconnect(),
        async frames() {
          const read = (node) => node.getBoundingClientRect().toJSON();
          const frames = [];
          for (let frame = 0; frame < 8; frame++) {
            await new Promise((resolve) => requestAnimationFrame(resolve));
            frames.push({
              scroll: scroller.scrollTop,
              card: read(card),
              gallery: read(element),
              control: read(overlay),
            });
          }
          return frames;
        },
      };
    });
    const sample = async () => {
      const writes = await activity.evaluate((probe) => probe.takeWrites());
      const frames = await activity.evaluate((probe) => probe.frames());
      const idleWrites = await activity.evaluate((probe) => probe.takeWrites());
      return { writes, frames, idleWrites };
    };
    const expectMovement = (before, after, delta) => {
      const movement = after.scroll - before.scroll;
      // The regression changes scroll height during the gesture. The timeline
      // can compensate for that change as it keeps the reader's row anchored.
      const heightChange = Math.abs(after.card.height - before.card.height);
      expect(Math.sign(movement)).toBe(Math.sign(delta));
      expect(Math.abs(movement - delta)).toBeLessThanOrEqual(heightChange + 1);
    };
    const trips = [];
    for (const _trip of [1, 2]) {
      const start = await galleryGeometry(hide);
      await wheel(page, 220, history);
      const turn = await galleryGeometry(hide);
      const intersection = await gallery.evaluate(
        (element) =>
          new Promise((resolve) => {
            const observer = new IntersectionObserver(([entry]) => {
              observer.disconnect();
              resolve({
                ratio: entry.intersectionRatio,
                gallery: entry.boundingClientRect.toJSON(),
                visible: entry.intersectionRect.toJSON(),
              });
            });
            observer.observe(element);
          }),
      );
      expectMovement(start, turn, 220);
      expect(intersection.ratio).toBeGreaterThan(0);
      expect(intersection.ratio).toBeLessThan(1);
      const atTurn = await sample();

      await wheel(page, -220, history);
      const returned = await galleryGeometry(hide);
      expectMovement(turn, returned, -220);
      await expect.poll(() => opacity(hide)).toBe(0);
      const atReturn = await sample();
      trips.push({ start, turn, intersection, returned, atTurn, atReturn });
    }

    const returned = trips.at(-1).returned;
    const tile = center(returned.tiles[0]);
    await page.mouse.move(tile.x, tile.y);
    await expect.poll(() => opacity(hide)).toBe(1);
    await settle(page, history);
    const hovered = await galleryGeometry(hide);
    const atHover = await sample();
    await activity.evaluate((probe) => probe.disconnect());
    await activity.dispose();
    const hidePoint = center(hovered.control);
    await pointerClick(page, hide, hidePoint);
    await expect(previews).toHaveCount(0);
    await expect(show).toHaveAttribute("aria-expanded", "false");
    await settle(page, history);
    const showPoint = center(await box(show));
    await pointerClick(page, show, showPoint);
    await expect(previews).toHaveCount(4);
    await expect(hide).toHaveAttribute("aria-expanded", "true");
    await settle(page, history);
    const restored = await galleryGeometry(hide);
    await info.attach("partial wheel geometry and pointer clicks", {
      body: JSON.stringify({
        initial,
        trips,
        hovered,
        atHover,
        hidePoint,
        showPoint,
        restored,
      }),
      contentType: "application/json",
    });

    const relativeToCard = ({ card, tiles, control }) =>
      [...tiles, control].map(({ left, top, width, height }) => ({
        left: left - card.left,
        top: top - card.top,
        width,
        height,
      }));
    for (const geometry of [
      ...trips.map(({ returned }) => returned),
      hovered,
      restored,
    ]) {
      expect.soft(geometry.card.height).toBe(initial.card.height);
      expect.soft(geometry.captionGap).toBe(initial.captionGap);
      expect.soft(relativeToCard(geometry)).toEqual(relativeToCard(initial));
      expect
        .soft(Math.abs(geometry.card.top - initial.card.top))
        .toBeLessThanOrEqual(1);
      expectInset(geometry.control, geometry.tiles[0]);
    }
    for (const { turn } of trips) {
      expect(turn.card.height).toBe(initial.card.height);
      expect(turn.captionGap).toBe(initial.captionGap);
    }
    expect(hovered.tiles).toEqual(returned.tiles);
    expect(hovered.control).toEqual(returned.control);
    for (const { frames } of [
      ...trips.flatMap(({ atTurn, atReturn }) => [atTurn, atReturn]),
      atHover,
    ]) {
      expect(frames).toEqual(frames.map(() => frames[0]));
    }
  });
});

test("keeps Hide reachable after scrolling a forwarded gallery with a short caption", async ({
  page,
  app,
}, info) => {
  await page.setViewportSize({ width: 580, height: 800 });
  await page.addInitScript(() =>
    localStorage.setItem("buzz-font-scale.v1", "2"),
  );
  const { history, row, append } = await openMediaFixture(page, app);
  const { card } = forwardGallery(
    row,
    append,
    "[Open the photo album](https://example.org/gallery)",
    true,
  );
  const previews = card.locator(mediaPreview);
  const hide = button(card, "Hide 4 images");
  const show = button(card, "4 images");
  for (const content of ["A later message", "One more message"]) {
    await expect(row(append(content, [], false))).toContainText(content);
  }
  await expect(previews).toHaveCount(4);
  await previews.first().evaluate((tile) => {
    const scroller = tile.closest("[data-message-scroller]");
    const pane = scroller.getBoundingClientRect();
    // Start with the first tile halfway down the pane and all four in view.
    scroller.scrollTop +=
      tile.getBoundingClientRect().top - (pane.top + pane.bottom) / 2;
  });
  await settle(page, history);
  await expect(previews.first()).toHaveAttribute("data-image-ready", "true");
  const initialScroll = await history.evaluate((node) => node.scrollTop);
  let initialControl;
  for (const offset of [0, 60, 110, 161]) {
    await page.mouse.move(10, 65);
    await history.evaluate((node, scroll) => {
      node.scrollTop = scroll;
    }, initialScroll + offset);
    await settle(page, history);
    await expect.poll(() => opacity(hide)).toBe(0);
    const before = await galleryGeometry(hide);
    const point = center(before.tiles[0]);
    await page.mouse.move(point.x, point.y);
    await expect.poll(() => opacity(hide)).toBe(1);
    const after = await galleryGeometry(hide);
    initialControl ??= after.control;
    await info.attach(`scroll ${offset} geometry`, {
      body: JSON.stringify({ before, after }),
      contentType: "application/json",
    });
    expect(after.scroll).toBe(initialScroll + offset);
    expect(after.tiles).toEqual(before.tiles);
    expect(after.control).toEqual(before.control);
    for (const tile of after.tiles) expectInside(tile, after.history);
    if (offset === 161) {
      // The row travels with the gallery when it reaches the edge of history.
      expect(
        Math.abs(after.control.top - initialControl.top + offset),
      ).toBeLessThan(1);
      continue;
    }
    expectInside(after.control, after.history);
    expectInside(after.caret, after.control);
    for (const line of after.lines) expectInside(line, after.control);
    expect(after.partsReceiveInput).toBe(true);
    if (offset === 110) {
      const hidePoint = center(after.control);
      await pointerClick(page, hide, hidePoint);
      await expect(previews).toHaveCount(0);
      await expect(show).toHaveAttribute("aria-expanded", "false");
      await settle(page, history);
      const folded = await galleryGeometry(show);
      const showPoint = center(folded.control);
      await pointerClick(page, show, showPoint);
      await expect(previews).toHaveCount(4);
      await info.attach("scroll 110 clicks", {
        body: JSON.stringify({
          hidePoint,
          folded,
          showPoint,
          restored: await previews.count(),
        }),
        contentType: "application/json",
      });
    }
  }
});

for (const imagesOnly of [true, false]) {
  test(`keeps a crowded forward reachable at 200% with ${imagesOnly ? "four images" : "a sidebar and video"}`, async ({
    page,
    app,
  }, info) => {
    const { history, card, previews } = await openCrowdedForward(
      page,
      app,
      imagesOnly,
    );
    const expand = button(card, "Show full message");
    const less = button(card, "Show less");
    await alignForPointer(page, history, expand);
    await pointerClick(page, expand, center(await box(expand)));
    await expect(less).toHaveAttribute("aria-expanded", "true");

    const label = imagesOnly ? "4 images" : "4 photos and videos";
    const hide = button(card, `Hide ${label}`);
    const show = button(card, label);
    const gallery = card.locator("[data-image-grid]");
    const beta = button(page.locator(".shell-sidebar"), "Beta");
    if (imagesOnly) {
      // Widen an already laid-out gallery through the point where the control
      // first fits across the card. The expanded caption still blocks it.
      for (const width of [500, 520, 540, 560]) {
        await page.setViewportSize({ width, height: 800 });
        await alignForPointer(page, history, gallery);
        const first = center(await box(previews.first()));
        await page.mouse.move(first.x, first.y);
        await expect.poll(() => opacity(hide)).toBe(1);
      }
    }
    for (const width of imagesOnly ? [580] : [649, 650, 651, 660, 680]) {
      await page.setViewportSize({ width, height: 800 });
      const sidebar = width > 650;
      if (sidebar) await expect(beta).toBeVisible();
      else await expect(beta).toBeHidden();
      await alignForPointer(page, history, gallery);
      await page.mouse.move(10, 65);
      await expect.poll(() => opacity(hide)).toBe(0);
      // Keep both controls in view. A resize can leave the image-only
      // caption above the history edge even when the gallery is visible.
      const topControl = imagesOnly ? less : hide;
      const offset =
        (await box(topControl)).top - (await box(history)).top - 12;
      if (offset < 0) {
        await history.evaluate((node, offset) => {
          node.scrollTop += offset;
        }, offset);
        await settle(page, history);
      }
      const before = await galleryGeometry(hide);
      const first = center(before.tiles[0]);
      await page.mouse.move(first.x, first.y);
      await expect.poll(() => opacity(hide)).toBe(1);
      const after = await galleryGeometry(hide);
      await info.attach(`${width} geometry`, {
        body: JSON.stringify({ sidebar, before, after }),
        contentType: "application/json",
      });
      expect(after.tiles).toEqual(before.tiles);
      expect(after.scroll).toBe(before.scroll);
      if (width === 580 || width === 680)
        expect(after.control).toEqual(before.control);
      for (const tile of after.tiles) expectInside(tile, after.history);
      expectInside(after.control, after.history);
      expectInside(after.control, after.message);
      expectInside(after.caret, after.control);
      expect(after.caret.width).toBeGreaterThan(0);
      for (const line of after.lines) expectInside(line, after.control);
      expect(after.partsReceiveInput).toBe(true);
      expect(after.control.bottom).toBeLessThanOrEqual(after.tiles[0].top);
      expect(overlaps(after.control, after.captionControl)).toBe(false);

      let hideGeometry = after;
      if (imagesOnly) {
        // Exercise both controls in the same layout where the caption button
        // used to be covered. The keyboard only restores the expanded fixture.
        expect(after.captionReceivesInput).toBe(true);
        const lessPoint = center(after.captionControl);
        await pointerClick(page, less, lessPoint);
        await expect(expand).toHaveAttribute("aria-expanded", "false");
        await expect(previews).toHaveCount(4);
        await expand.focus();
        await page.keyboard.press("Enter");
        await expect(less).toHaveAttribute("aria-expanded", "true");
        await page.mouse.move(10, 65);
        await settle(page, history);
        await history.evaluate((node, scroll) => {
          node.scrollTop = scroll;
        }, after.scroll);
        await settle(page, history);
        const first = center(await box(previews.first()));
        await page.mouse.move(first.x, first.y);
        await expect.poll(() => opacity(hide)).toBe(1);
        hideGeometry = await galleryGeometry(hide);
        await info.attach("580 caption click and restored layout", {
          body: JSON.stringify({ lessPoint, hideGeometry }),
          contentType: "application/json",
        });
        expect(hideGeometry.scroll).toBe(after.scroll);
        expect(hideGeometry.tiles).toEqual(after.tiles);
        expect(
          overlaps(hideGeometry.control, hideGeometry.captionControl),
        ).toBe(false);
        expect(hideGeometry.partsReceiveInput).toBe(true);
      }

      const hidePoint = center(hideGeometry.control);
      await pointerClick(page, hide, hidePoint);
      await expect(previews).toHaveCount(0);
      await expect(show).toHaveAttribute("aria-expanded", "false");
      await alignForPointer(page, history, show);
      const folded = await galleryGeometry(show);
      expectInside(folded.control, folded.history);
      expectInside(folded.caret, folded.control);
      expect(folded.partsReceiveInput).toBe(true);
      const showPoint = center(folded.control);
      await pointerClick(page, show, showPoint);
      await expect(hide).toHaveAttribute("aria-expanded", "true");
      await expect(previews).toHaveCount(4);
      await info.attach(`${width} clicks`, {
        body: JSON.stringify({
          hidePoint,
          folded,
          showPoint,
          restored: await previews.count(),
        }),
        contentType: "application/json",
      });
    }

    const link = card.getByRole("link", {
      name: imagesOnly ? imageCaption : longCaption,
    });
    await page.mouse.move(10, 65);
    await settle(page, history);
    await alignForPointer(page, history, link);
    const fragments = await link.evaluate((node) => {
      const text = document.createRange();
      text.selectNodeContents(node);
      return [...text.getClientRects()].map((rect) => rect.toJSON());
    });
    expect(fragments.length).toBeGreaterThan(1);
    await link.evaluate((node) =>
      node.addEventListener("click", (event) => event.preventDefault(), {
        once: true,
      }),
    );
    const clipBounds = await box(history);
    const fragment = fragments.find(
      ({ top, bottom, width }) =>
        width > 0 &&
        top > clipBounds.top + 16 &&
        bottom < clipBounds.bottom - 60,
    );
    expect(fragment).toBeDefined();
    const linkPoint = center(fragment);
    await pointerClick(page, link, linkPoint);
    await expect(previews).toHaveCount(4);

    if (!imagesOnly) {
      await alignForPointer(page, history, gallery);
      const clip = previews.last();
      await pointerClick(page, clip, center(await box(clip)));
      const review = page.getByRole("dialog", { name: "Video review" });
      await expect(review).toBeVisible();
      await expect
        .poll(() =>
          review.locator("video").evaluate((video) => video.currentTime),
        )
        .toBeGreaterThan(0);
      await page.keyboard.press("Escape");
      await expect(review).toHaveCount(0);

      const actions = button(page, "Channel actions");
      await pointerClick(page, actions, center(await box(actions)));
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menu).toBeHidden();

      await pointerClick(page, beta, center(await box(beta)));
      await expect(
        page.getByRole("textbox", { name: "Message #Beta", exact: true }),
      ).toBeVisible();
    }
  });
}

for (const adjacent of ["expand control", "wrapped caption link"]) {
  test(`keeps the forwarded gallery and its ${adjacent} clickable at narrow width`, async ({
    page,
    app,
  }, info) => {
    await page.setViewportSize({ width: 480, height: 1100 });
    await page.addInitScript(() =>
      localStorage.setItem("buzz-font-scale.v1", "2"),
    );
    const { history, row, append } = await openMediaFixture(page, app);
    const { target, card } = forwardGallery(
      row,
      append,
      adjacent === "expand control"
        ? "The still frames show changes in the light over the water. In the first image a cloud passes over the lake. A second image catches the last light, and the clip follows the water as the sky grows dark."
        : "[Open the photo album](https://example.org/gallery)",
    );
    const previews = card.locator(mediaPreview);
    const hide = button(card, "Hide 4 photos and videos");
    const viewer = page.getByRole("dialog", { name: "Image viewer" });
    await expect(previews).toHaveCount(4);
    await expect(previews.first()).toHaveAttribute("data-image-ready", "true");

    const link = adjacent === "wrapped caption link";
    const nearby = link
      ? card.getByRole("link", {
          name: "Open the photo album",
        })
      : button(card, "Show full message");
    await alignForPointer(page, history, nearby);
    const fragments = await nearby.evaluate((node) =>
      Array.from(node.getClientRects(), (rect) => rect.toJSON()),
    );
    if (link) {
      expect(fragments.length).toBeGreaterThan(1);
      await nearby.evaluate((node) =>
        node.addEventListener(
          "click",
          (event) => {
            event.preventDefault();
            event.stopPropagation();
            node.dataset.clicked = "true";
          },
          { capture: true, once: true },
        ),
      );
    }
    const { left, top, width, height } = fragments.at(-1);
    const point = { x: left + width / 2, y: top + height / 2 };
    await page.mouse.move(point.x, point.y);
    await expect.poll(() => opacity(hide)).toBe(1);
    const hit = await nearby.evaluate((target, { x, y }) => {
      const hit = document.elementFromPoint(x, y);
      const control = hit?.closest("button, a");
      return {
        belongsToTarget: target.contains(hit),
        label: control?.textContent,
      };
    }, point);
    const cardBounds = await box(card);
    const disclosureBounds = await box(hide);
    await info.attach("adjacent click geometry", {
      body: JSON.stringify({
        adjacent,
        fragments,
        point,
        hit,
        card: cardBounds,
        control: disclosureBounds,
        previews: await previews.evaluateAll((nodes) =>
          nodes.map((node) => node.getBoundingClientRect().toJSON()),
        ),
      }),
      contentType: "application/json",
    });
    await page.mouse.click(point.x, point.y);
    await expect(previews).toHaveCount(4);
    for (const preview of await previews.all())
      await expect(preview).toBeVisible();
    if (link) await expect(nearby).toHaveAttribute("data-clicked", "true");
    else {
      const collapse = button(card, "Show less");
      await expect(collapse).toHaveAttribute("aria-expanded", "true");
      await alignForPointer(page, history, collapse);
      const point = center(await box(collapse));
      await page.mouse.move(point.x, point.y);
      await expect.poll(() => opacity(hide)).toBe(1);
      await pointerClick(page, collapse, point);
      await expect(nearby).toHaveAttribute("aria-expanded", "false");
      await expect(previews).toHaveCount(4);
    }

    expect(hit.belongsToTarget).toBe(true);
    expect(
      fragments.some((fragment) => overlaps(disclosureBounds, fragment)),
    ).toBe(false);
    expect(disclosureBounds.left).toBeGreaterThanOrEqual(cardBounds.left);
    expect(disclosureBounds.right).toBeLessThanOrEqual(cardBounds.right);
    expect(disclosureBounds.top).toBeGreaterThanOrEqual(cardBounds.top);
    expect(disclosureBounds.bottom).toBeLessThanOrEqual(cardBounds.bottom);

    for (const preview of [previews.first(), previews.nth(1)]) {
      await alignForPointer(page, history, preview);
      await clickPreviewCenter(page, preview, hide);
      await expect(viewer).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(viewer).toHaveCount(0);
    }
    await alignForPointer(page, history, previews.first());
    const tile = center(await box(previews.first()));
    await page.mouse.move(tile.x, tile.y);
    await expect.poll(() => opacity(hide)).toBe(1);
    const control = await box(hide);
    const media = await box(previews.first());
    const toolbar = target.locator("[data-message-actions]:popover-open");
    const actions = (await toolbar.count()) ? await box(toolbar) : null;
    await info.attach("above gallery geometry", {
      body: JSON.stringify({ card: await box(card), media, control, actions }),
      contentType: "application/json",
    });
    expect(control.bottom).toBeLessThanOrEqual(media.top);
    if (actions) expect(overlaps(control, actions)).toBe(false);
    await hide.click();
    await expect(previews).toHaveCount(0);
    await button(card, "4 photos and videos").click();
    await expect(previews).toHaveCount(4);
  });
}

for (const expanded of [false, true]) {
  test(`keeps the forwarded gallery disclosure reachable with its ${expanded ? "expanded" : "folded"} caption`, async ({
    page,
    app,
  }, info) => {
    const { history, card, previews } = await openCrowdedForward(page, app);
    const expand = button(card, "Show full message");
    const less = button(card, "Show less");
    const hide = button(card, "Hide 4 photos and videos");
    const show = button(card, "4 photos and videos");
    if (expanded) {
      await alignForPointer(page, history, expand);
      await pointerClick(page, expand, center(await box(expand)));
      await expect(less).toHaveAttribute("aria-expanded", "true");
    }
    const geometry = () =>
      history.evaluate(
        (element, selector) => ({
          scroll: element.scrollTop,
          clip: element.getBoundingClientRect().toJSON(),
          gallery: [...element.querySelectorAll(selector)].map((tile) =>
            tile.getBoundingClientRect().toJSON(),
          ),
        }),
        mediaPreview,
      );
    for (const offset of [93, 86]) {
      if (offset === 93) await page.mouse.move(10, 65);
      await scrollFromLatest(page, history, offset);
      await expect.poll(() => opacity(hide)).toBe(offset === 93 ? 0 : 1);
      const before = await geometry();
      const tile = center(await box(previews.first()));
      await page.mouse.move(tile.x, tile.y);
      await expect.poll(() => opacity(hide)).toBe(1);
      const after = await geometry();
      const disclosure = await box(hide);
      const point = center(disclosure);
      const words = await hide.evaluate((node) => {
        const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        let text = walker.nextNode();
        while (text && !text.textContent.trim()) text = walker.nextNode();
        return [...text.textContent.matchAll(/\S+/g)].map(
          ({ 0: word, index }) => {
            const range = document.createRange();
            range.setStart(text, index);
            range.setEnd(text, index + word.length);
            return [...range.getClientRects()].every((r) =>
              node.contains(
                document.elementFromPoint(r.right - 1, (r.top + r.bottom) / 2),
              ),
            );
          },
        );
      });
      await info.attach(`gallery at ${offset} from latest`, {
        body: JSON.stringify({ before, after, tile, disclosure, point, words }),
        contentType: "application/json",
      });
      expect(after).toEqual(before);
      expect(disclosure.top).toBeGreaterThanOrEqual(after.clip.top);
      expect(disclosure.bottom).toBeLessThanOrEqual(
        (await box(previews.first())).top,
      );
      expect(words.every(Boolean)).toBe(true);
      if (offset === 86) {
        await pointerClick(page, hide, point);
        await expect(previews).toHaveCount(0);
        await alignForPointer(page, history, show);
        await pointerClick(page, show, center(await box(show)));
        await expect(previews).toHaveCount(4);
      }
    }
    if (!expanded) {
      await alignForPointer(page, history, expand);
      await pointerClick(page, expand, center(await box(expand)));
    }
    const link = card.getByRole("link", { name: longCaption });
    await alignForPointer(page, history, less);
    const last = await link.evaluate((element) =>
      [...element.getClientRects()].at(-1).toJSON(),
    );
    await link.evaluate((element) =>
      element.addEventListener("click", (event) => event.preventDefault(), {
        once: true,
      }),
    );
    await pointerClick(page, link, center(last));
    await expect(previews).toHaveCount(4);
    await alignForPointer(page, history, less);
    await pointerClick(page, less, center(await box(less)));
    await expect(expand).toHaveAttribute("aria-expanded", "false");
    await expect(previews).toHaveCount(4);

    await scrollFromLatest(page, history, 93);
    const tile = center(await box(previews.first()));
    await page.mouse.move(tile.x, tile.y);
    await page.mouse.click(tile.x, tile.y, { button: "right" });
    await expect(
      page.getByRole("menuitem", { name: "Copy image", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await page.mouse.click(tile.x, tile.y);
    await expect(
      page.getByRole("button", { name: "Close fullscreen viewer" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");

    await scrollFromLatest(page, history, 79);
    const videoTile = previews.last();
    const videoPoint = center(await box(videoTile));
    await page.mouse.move(videoPoint.x, videoPoint.y);
    await expect.poll(() => opacity(hide)).toBe(1);
    await pointerClick(page, videoTile, videoPoint);
    const review = page.getByRole("dialog", { name: "Video review" });
    await expect(review).toBeVisible();
    await expect
      .poll(() =>
        review.locator("video").evaluate((video) => video.currentTime),
      )
      .toBeGreaterThan(0);
    await page.keyboard.press("Escape");
    await expect(review).toHaveCount(0);

    await page.mouse.move(10, 65);
    await expand.focus();
    await page.keyboard.press("Tab");
    await expect(hide).toBeFocused();
    await expect.poll(() => opacity(hide)).toBe(1);
    await page.keyboard.press("Enter");
    await expect(show).toBeFocused();
    await expect(previews).toHaveCount(0);
    await page.keyboard.press("Enter");
    await expect(hide).toBeFocused();
    await expect(previews).toHaveCount(4);
  });
}

test.describe("without hover", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 480, height: 800 },
  });

  test("keeps the crowded forwarded disclosure visible and tappable", async ({
    page,
    app,
  }) => {
    const { history, card, previews } = await openCrowdedForward(page, app);
    const hide = button(card, "Hide 4 photos and videos");
    await scrollFromLatest(page, history, 93);
    await expect.poll(() => opacity(hide)).toBe(1);
    const point = center(await box(hide));
    await page.touchscreen.tap(point.x, point.y);
    await expect(previews).toHaveCount(0);
    const show = button(card, "4 photos and videos");
    await alignForPointer(page, history, show);
    const restored = center(await box(show));
    await page.touchscreen.tap(restored.x, restored.y);
    await expect(previews).toHaveCount(4);
  });

  test("always shows an actionable label on both light and dark media", async ({
    page,
    app,
  }) => {
    const { row, append } = await openMediaFixture(page, app);
    expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(
      true,
    );
    for (const name of ["white", "black"]) {
      const target = row(append(`The ${name} still`, [imageTag(name)], false));
      const preview = target.locator(mediaPreview);
      await expect(preview).toHaveAttribute("data-image-ready", "true");
      const hide = button(target, "Hide image");
      await expect.poll(() => opacity(hide)).toBe(1);
      expectInset(await box(hide), await box(preview));
      await hide.tap();
      await expect(button(target, "Image")).toHaveAttribute(
        "aria-expanded",
        "false",
      );
    }
  });
});
