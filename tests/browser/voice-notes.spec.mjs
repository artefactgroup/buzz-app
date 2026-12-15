import { watchPageErrors } from "./page-errors.mjs";
import { test, expect } from "./playwright-test.mjs";
import { previewFixtures } from "./vite-server.mjs";
import { animationsSettled } from "./animations.mjs";
let fixtures;
// A dev server serves this fixture as about 800 modules, and WebKit's first
// navigation outlasted the navigation timeout on a busy runner.
test.beforeAll(async () => {
  fixtures = await previewFixtures(["tests/fixtures/voice-notes.html"]);
});
test.afterAll(() => fixtures?.close());
test.beforeEach(async ({ page }) => {
  await page.route("**/api/relay/media?*", async (route) => {
    const url = new URL(route.request().url()).searchParams.get("url");
    const bytes = await page.evaluate(async (url) => {
      const source = window.voiceFixture.media(url);
      return Array.from(
        new Uint8Array(await (await fetch(source)).arrayBuffer()),
      );
    }, url);
    await route.fulfill({
      status: 200,
      contentType: "audio/wav",
      body: Buffer.from(bytes),
    });
  });
  await page.goto(`${fixtures.origin}/tests/fixtures/voice-notes.html`);
  await page.evaluate(() => {
    const mic = {
      mode: "allow",
      stopped: 0,
      started: 0,
      release: () => {},
    };
    window.voiceMic = mic;
    let captureContext;
    const microphones = new Map();
    const stopTrack = MediaStreamTrack.prototype.stop;
    MediaStreamTrack.prototype.stop = function () {
      microphones.get(this.id)?.();
      microphones.delete(this.id);
      stopTrack.call(this);
    };
    document.addEventListener(
      "click",
      (event) => {
        if (
          event.target.closest?.('[aria-label="Record voice note"]') &&
          mic.mode !== "denied"
        ) {
          captureContext = new AudioContext();
          void captureContext.resume();
        }
      },
      true,
    );
    Object.defineProperty(MediaDevices.prototype, "getUserMedia", {
      configurable: true,
      value: async () => {
        if (mic.mode === "denied")
          throw new DOMException("Denied", "NotAllowedError");
        const context = captureContext ?? new AudioContext();
        mic.context = context;
        void context.resume();
        const source = context.createOscillator();
        const gain = context.createGain();
        // "late" models a microphone that opens before it delivers audio.
        gain.gain.value = mic.mode === "late" ? 0 : 0.2;
        mic.speak = () => {
          gain.gain.value = 0.2;
        };
        const destination = context.createMediaStreamDestination();
        source.connect(gain);
        gain.connect(destination);
        source.start();
        mic.started++;
        for (const track of destination.stream.getTracks()) {
          microphones.set(track.id, () => {
            mic.stopped++;
            source.stop();
            void context.close();
          });
        }
        if (mic.mode === "delay")
          await new Promise((resolve) => {
            mic.release = resolve;
          });
        return destination.stream;
      },
    });
  });

  await expect(
    page.getByRole("button", { name: "Play voice note", exact: true }),
  ).toBeVisible();
});
test.afterEach(async ({ page }) => {
  // Media routes evaluate in the page; finish them before its fixture closes.
  await page.unrouteAll({ behavior: "wait" });
});

async function record(page, { stopWith = "keyboard" } = {}) {
  await page
    .getByRole("button", { name: "Record voice note", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Stop recording", exact: true }),
  ).toBeEnabled();
  await expect
    .poll(() => page.evaluate(() => window.voiceMic.context.currentTime))
    .toBeGreaterThan(0.6); // Real audio frames, not a timer-only fake.
  await expect(page.getByRole("textbox")).toBeVisible();
  await page.screenshot({
    path: test.info().outputPath("voice-recording.png"),
  });
  await expect(
    page.getByRole("button", { name: "Stop recording", exact: true }),
  ).toBeFocused();
  if (stopWith === "pointer")
    await page
      .getByRole("button", { name: "Stop recording", exact: true })
      .click();
  else await page.keyboard.press("Enter");
  await expect(
    page.getByRole("button", { name: "Remove voice note", exact: true }),
  ).toBeVisible();
}
test("record, preview, send and play the chat card with speed and seeking", {
  tag: "@media-recorder",
}, async ({ page }) => {
  const errors = watchPageErrors(page);
  const initialCard = page
    .getByRole("group", { name: "Voice note", exact: true })
    .first();
  await expect(initialCard.locator("audio")).toHaveJSProperty("readyState", 0);
  await expect(initialCard.getByRole("slider")).toBeDisabled();
  await record(page);
  await expect(page.getByRole("textbox")).toBeFocused();
  const composer = page.getByRole("form", {
    name: "Send a message to general",
  });
  await expect(
    composer.getByRole("button", { name: "Send message", exact: true }),
  ).toBeEnabled();
  const draftCard = composer.getByRole("group", {
    name: "Voice note",
    exact: true,
  });
  // A finished upload swaps in the sent copy, which remounts the player.
  await expect(draftCard.locator("audio")).toHaveAttribute(
    "src",
    /^\/api\/relay\/media\?/,
  );
  await page.screenshot({ path: test.info().outputPath("voice-cards.png") });
  await composer
    .getByRole("button", { name: "Play voice note", exact: true })
    .click();
  await expect(
    composer.getByRole("button", { name: "Pause voice note", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Play voice note", exact: true })
    .first()
    .click();
  await expect(
    composer.getByRole("button", { name: "Play voice note", exact: true }),
  ).toBeVisible();
  const firstCard = page
    .getByRole("group", { name: "Voice note", exact: true })
    .first();
  await firstCard
    .getByRole("button", { name: /Playback speed 1 times/ })
    .click();
  await expect(firstCard.locator("audio")).toHaveJSProperty(
    "playbackRate",
    1.5,
  );
  await expect(firstCard.getByRole("slider")).toBeEnabled();
  await firstCard.getByRole("slider").fill("1");
  await expect
    .poll(() =>
      firstCard.locator("audio").evaluate((audio) => audio.currentTime),
    )
    .toBeGreaterThanOrEqual(1);
  await composer.getByRole("textbox").fill("Listen to this");
  await composer
    .getByRole("button", { name: "Send message", exact: true })
    .click();
  await expect(page.getByText("Listen to this", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Remove voice note", exact: true }),
  ).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => window.voiceFixture.report.published))
    .toBe(1);
  await expect(
    page.getByRole("group", { name: "Voice note", exact: true }),
  ).toHaveCount(2);
  expect(errors.unexplained()).toEqual([]);
});
test("shows recording only once the microphone delivers audio", {
  tag: "@media-recorder",
}, async ({ page }) => {
  await page.evaluate(() => {
    window.voiceMic.mode = "late";
  });
  await page
    .getByRole("button", { name: "Record voice note", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => window.voiceMic.context?.currentTime ?? 0))
    .toBeGreaterThan(0.6);
  const waiting = page
    .getByRole("status")
    .filter({ hasText: "Waiting for microphone…" });
  const stop = page.getByRole("button", {
    name: "Stop recording",
    exact: true,
  });
  await expect(waiting).toBeVisible();
  await expect(stop).toBeDisabled();
  await page.evaluate(() => window.voiceMic.speak());
  await expect(stop).toBeEnabled();
  await expect(waiting).toHaveCount(0);
});
test("a silent microphone can still record after ten seconds", {
  tag: "@media-recorder",
}, async ({ page }) => {
  await page.clock.install();
  const now = await page.evaluate(() => {
    window.voiceMic.mode = "late";
    return Date.now();
  });
  await page.clock.pauseAt(now + 1000);
  await page
    .getByRole("button", { name: "Record voice note", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => window.voiceMic.context?.currentTime ?? 0))
    .toBeGreaterThan(0.6);
  const stop = page.getByRole("button", {
    name: "Stop recording",
    exact: true,
  });
  await expect(stop).toBeDisabled();
  // A hidden window can skip waveform ticks; one late tick still ends the wait.
  await page.clock.fastForward(10_100);
  await expect(stop).toBeEnabled();
});
test("permission cancellation, denial and plugin removal release microphones", {
  tag: "@media-recorder",
}, async ({ page }) => {
  await page.evaluate(() => {
    window.voiceMic.mode = "delay";
  });
  const recordButton = page.getByRole("button", {
    name: "Record voice note",
    exact: true,
  });
  await recordButton.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("status").filter({ hasText: "Waiting for microphone…" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Discard voice note", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("textbox")).toBeFocused();
  await page.evaluate(() => window.voiceMic.release());
  await expect.poll(() => page.evaluate(() => window.voiceMic.stopped)).toBe(1);
  await page.evaluate(() => {
    window.voiceMic.mode = "denied";
  });
  await page
    .getByRole("button", { name: "Record voice note", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText("Allow Buzz");
  await expect(
    page.getByRole("button", { name: "Close", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("textbox")).toBeFocused();
  await page.evaluate(() => {
    window.voiceMic.mode = "allow";
  });
  await page
    .getByRole("button", { name: "Record voice note", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Stop recording", exact: true }),
  ).toBeEnabled();
  await page
    .getByRole("button", { name: "Disable Voice Notes", exact: true })
    .focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("button", { name: "Stop recording", exact: true }),
  ).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.voiceMic.stopped)).toBe(2);
  await expect(
    page.getByRole("button", { name: "Enable Voice Notes", exact: true }),
  ).toBeFocused();
  expect(await page.evaluate(() => window.voiceFixture.report.published)).toBe(
    0,
  );
});
test("install FFmpeg and retry the recorded note", {
  tag: "@media-recorder",
}, async ({ page }) => {
  await page.evaluate(() => {
    window.voiceFixture.report.missingEncoder = true;
    let firstAttempt = true;
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      value: "MacIntel",
    });
    window.isTauri = true;
    window.__TAURI_INTERNALS__ = {
      invoke: async (command) => {
        if (command !== "install_ffmpeg") throw new Error(command);
        if (firstAttempt) {
          firstAttempt = false;
          throw "Installation interrupted.";
        }
        window.voiceFixture.report.missingEncoder = false;
      },
    };
  });
  await record(page, { stopWith: "pointer" });
  const install = page.getByRole("button", { name: /^Install for / });
  await expect(install).toBeVisible();
  await page.locator("[data-voice-draft]").screenshot({
    path: test.info().outputPath("install-ffmpeg.png"),
  });
  await install.click();
  await expect(page.getByText("Installation interrupted.")).toBeVisible();
  const retry = page.getByRole("button", { name: /^Try again for / });
  await retry.focus();
  await retry.press("Enter");
  await expect(
    page.getByRole("button", { name: "Send message", exact: true }),
  ).toBeEnabled();
  await expect(install).toHaveCount(0);
  await expect(page.locator("[data-voice-draft]")).toBeFocused();
  expect(await page.evaluate(() => window.voiceFixture.report.uploads)).toBe(2);
});
test("a photo with the FFmpeg error offers host recovery and requests HEIC support on desktop", async ({
  page,
}) => {
  await page.evaluate(() => {
    window.voiceFixture.report.missingEncoder = true;
  });
  await page.evaluate(() => {
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      value: "Linux x86_64",
    });
    window.isTauri = true;
  });
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Attach files" }).click();
  await (await chooser).setFiles({
    name: "sample.heic",
    mimeType: "image/heic",
    buffer: Buffer.from("fixture"),
  });
  const hostRetry = page.getByRole("button", {
    name: "Retry upload for sample.heic",
    exact: true,
  });
  await expect(hostRetry).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("sample.heic");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      value: "MacIntel",
    });
    window.isTauri = true;
    window.__TAURI_INTERNALS__ = {
      invoke: async (command, args) => {
        if (command !== "install_ffmpeg" || args.requireVersion8 !== true)
          throw new Error("Unexpected installer request");
        window.voiceFixture.report.missingEncoder = false;
        window.voiceFixture.report.failUpload = true;
      },
    };
  });
  await hostRetry.click();
  await page
    .getByRole("button", {
      name: "Install or update for sample.heic",
      exact: true,
    })
    .click();
  await expect(
    page.getByText("Fixture upload failed", { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Install or update" }),
  ).toHaveCount(0);
});
test("failed upload survives disabling the plugin and switching conversations", {
  tag: "@media-recorder",
}, async ({ page }) => {
  await page.evaluate(() => {
    window.voiceFixture.report.failUpload = true;
  });
  await record(page, { stopWith: "pointer" });
  await expect(
    page.getByRole("button", { name: "Retry voice note upload", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Disable Voice Notes", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Remove voice note", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Switch conversation", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Remove voice note", exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Switch conversation", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Retry voice note upload", exact: true }),
  ).toBeVisible();
  await page.evaluate(() => {
    window.voiceFixture.report.failUpload = false;
  });
  await page
    .getByRole("button", { name: "Retry voice note upload", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Send message", exact: true }),
  ).toBeEnabled();
  await page
    .getByRole("button", { name: "Enable Voice Notes", exact: true })
    .click();
  await expect(
    page.getByRole("group", { name: "Voice note", exact: true }),
  ).toHaveCount(2);
  await page
    .getByRole("button", { name: "Remove voice note", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Record voice note", exact: true }),
  ).toBeEnabled();
});

test("rejected voice messages retry through the outbox without reuploading", {
  tag: "@media-recorder",
}, async ({ page }) => {
  // Keep one clock across recording, attachment entrance, and outbox expiry.
  // Installing it during an entrance changes the animation's time origin.
  await page.clock.install();
  await record(page);
  await page.evaluate(() => {
    window.voiceFixture.report.failSend = true;
  });
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.voiceFixture.report.published))
    .toBe(1);
  await page.clock.runFor(11000);
  await expect(
    page.getByRole("button", { name: "Retry", exact: true }),
  ).toBeVisible();
  await page.evaluate(() => {
    window.voiceFixture.report.failSend = false;
  });
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Retry", exact: true }),
  ).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => window.voiceFixture.report.published))
    .toBe(2);
  expect(await page.evaluate(() => window.voiceFixture.report.uploads)).toBe(1);
  await expect(
    page.getByRole("group", { name: "Voice note", exact: true }),
  ).toHaveCount(2);
});

test("rejects a full attachment draft before opening the microphone", async ({
  page,
}) => {
  await page.locator('input[type="file"]').setInputFiles(
    Array.from({ length: 10 }, (_, index) => ({
      name: `file-${index}.txt`,
      mimeType: "text/plain",
      buffer: Buffer.from("test"),
    })),
  );
  // The attachment rows grow as the draft settles, moving the toolbar under a
  // pointer aimed at its earlier position. Click once every file is Ready.
  await expect(
    page.getByRole("status").filter({ hasText: /· Ready$/ }),
  ).toHaveCount(10);
  await page
    .getByRole("button", { name: "Record voice note", exact: true })
    .click();
  await expect(
    page.getByText("Attach at most 10 files per message."),
  ).toBeVisible();
  expect(await page.evaluate(() => window.voiceMic.started)).toBe(0);
  await expect(
    page.getByRole("status").filter({ hasText: /file-\d+\.txt:.*Ready/ }),
  ).toHaveCount(10);
  const uploaded = await page.evaluate(() =>
    window.voiceFixture
      .attachmentDraft("voice-fixture:draft:general", "general")
      .snapshot()
      .map((item) => item.uploaded),
  );
  expect(uploaded.map((item) => item.type)).toEqual(
    Array(10).fill("text/plain"),
  );
  expect(new Set(uploaded.map((item) => item.url)).size).toBe(10);
  expect(uploaded.every((item) => !item.voice)).toBe(true);
});

test("a lone sent voice note keeps its waveform at a smaller interface size", async ({
  page,
}) => {
  const card = page.locator("[data-sent] > [data-rail-slot]").filter({
    has: page.getByRole("group", { name: "Voice note", exact: true }),
  });
  await expect(card).toHaveCount(1);
  const bars = () =>
    card.evaluate((slot) => slot.querySelectorAll("[class*=bar]").length);
  const before = await bars();
  // The player picks its bar count from its width; a slot sized to its bars
  // would feed back and drop a bar per frame.
  const zoomAndSettle = (zoom) =>
    page.evaluate(async (value) => {
      document.documentElement.style.zoom = value;
      for (let frame = 0; frame < 10; frame++)
        await new Promise(requestAnimationFrame);
    }, zoom);
  await zoomAndSettle("0.8");
  expect(await bars()).toBe(before);
  await zoomAndSettle("");
  expect(await bars()).toBe(before);
});

test("a draft's link card leads its attachments, each in the small slot", async ({
  page,
}) => {
  const composer = page.getByRole("form", {
    name: "Send a message to general",
  });
  await composer.getByRole("textbox").click();
  await page.keyboard.type("see https://pages.example/1");
  const card = composer.locator("[data-rail-slot]").filter({
    hasText: "Example page",
  });
  await expect(card).toBeVisible();
  await composer.getByLabel("Choose attachments").setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("notes"),
  });
  const chip = composer.getByRole("listitem").filter({ hasText: "notes.txt" });
  await expect(chip).toContainText("Ready");
  await animationsSettled(chip);
  // The slot's inset gives the card's focus ring room; the slot is inside it.
  const cardBox = await card.evaluate((slot) => {
    const { x, y, width, height } = slot.getBoundingClientRect();
    const inset = parseFloat(getComputedStyle(slot).paddingTop);
    return {
      x: x + inset,
      y: y + inset,
      width: width - 2 * inset,
      height: height - 2 * inset,
    };
  });
  const chipBox = await chip.boundingBox();
  // One row, the link card first, as the sent message will have it, and the
  // chip the size of the card's slot.
  expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(chipBox.x);
  expect(chipBox.y).toBe(cardBox.y);
  expect(chipBox.height).toBe(cardBox.height);
  expect(chipBox.width).toBe(cardBox.width);
  await page.screenshot({ path: test.info().outputPath("draft-rail.png") });
});

test("link cards that draw after a draft's attachments leave the rail at its start", async ({
  page,
}) => {
  const composer = page.getByRole("form", {
    name: "Send a message to general",
  });
  await composer.getByLabel("Choose attachments").setInputFiles(
    [1, 2, 3].map((n) => ({
      name: `notes-${n}.txt`,
      mimeType: "text/plain",
      buffer: Buffer.from("notes"),
    })),
  );
  await expect(
    composer.getByRole("listitem").filter({ hasText: "notes-3.txt" }),
  ).toContainText("Ready");
  await composer.getByRole("textbox").click();
  await page.keyboard.type(
    "see https://pages.example/1 https://pages.example/2",
  );
  const card = composer
    .locator("[data-rail-slot]")
    .filter({ hasText: "Example page" })
    .first();
  await expect(card).toBeVisible();
  const rail = composer.getByRole("list");
  // The cards lead the row, so the row has to start at the first of them.
  await expect
    .poll(async () => {
      const [cardBox, railBox] = [
        await card.boundingBox(),
        await rail.boundingBox(),
      ];
      return cardBox.x >= railBox.x;
    })
    .toBe(true);
  expect(await rail.evaluate((row) => row.scrollWidth > row.clientWidth)).toBe(
    true,
  );
});
