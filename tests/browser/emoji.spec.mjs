import { test, expect } from "./playwright-test.mjs";
import { createServer } from "./vite-server.mjs";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { watchPageErrors } from "./page-errors.mjs";

test("community picker uses keyboard, proxy thumbnails, event-local history and scoped send/reply tags", async ({
  browserName,
  page,
}) => {
  let server;
  let releaseHistoric;
  const historicFailure = new Promise((resolve) => {
    releaseHistoric = resolve;
  });
  try {
    server = await createServer({
      root: fileURLToPath(new URL("../../", import.meta.url)),
      configFile: false,
      envFile: false,
      plugins: [react()],
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, strictPort: false },
    });
    const errors = watchPageErrors(page);
    let historicRequests = 0;
    await page.route("**/emoji-media/**", async (route) => {
      if (
        route.request().url().includes("original.png") &&
        route.request().resourceType() === "image" &&
        ++historicRequests === 1
      ) {
        await historicFailure;
        return route.fulfill({ status: 503, body: "temporarily unavailable" });
      }
      if (route.request().url().includes("broken.png"))
        return route.fulfill({ status: 404, body: "missing" });
      return route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22"><circle cx="11" cy="11" r="10" fill="purple"/></svg>',
      });
    });
    await server.listen();
    // The host selection, not the operating system, chooses the widget mode.
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/emoji.html`,
    );
    const draft = () =>
      page.getByRole("textbox", { name: /Message #general|Reply to thread/ });
    const picker = page.getByRole("button", {
      name: "Emoji and GIFS",
      exact: true,
    });
    await expect(
      page.getByText("Broken :missing:", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Unloadable :broken:", { exact: true }),
    ).toBeVisible();
    const sentSingleEmoji = page.locator("p[data-single-emoji]");
    await expect(
      page.getByRole("link", { name: "https://example.test/:party" }),
    ).toHaveAttribute("href", "https://example.test/:party");
    const historic = page.locator('img[src*="original.png"]');
    // A transient media failure must recover while the same message remains mounted.
    const historicMessage = page.locator("p").filter({ hasText: "Historic" });
    releaseHistoric();
    await expect(historicMessage).toContainText(":unknown:party:");
    const mountedHistoric = await historicMessage.elementHandle();
    await expect(historic).toHaveCount(1);
    await expect(historic).toHaveJSProperty("naturalWidth", 22);
    expect(historicRequests).toBe(2);
    expect(await mountedHistoric.evaluate((node) => node.isConnected)).toBe(
      true,
    );
    const originalSrc = await historic.getAttribute("src");
    expect(originalSrc).toContain("/emoji-media/a/");
    await expect(page.locator('img[src*="reaction.png"]')).toHaveCount(1);
    // Preserve real pointer selection, then observe the app's native copy event
    // payload directly. Linux WebKit does not paste a script-installed DOM range
    // from its platform clipboard, even though the handler populated the event.
    const emojiImage = sentSingleEmoji.locator("img");
    const copyBounds = await emojiImage.boundingBox();
    await page.mouse.move(
      copyBounds.x - 2,
      copyBounds.y + copyBounds.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      copyBounds.x + copyBounds.width + 2,
      copyBounds.y + copyBounds.height / 2,
      { steps: 8 },
    );
    await page.mouse.up();
    expect(
      await emojiImage.evaluate((image) => {
        const selection = window.getSelection();
        return (
          !!selection &&
          !selection.isCollapsed &&
          selection.containsNode(image, true)
        );
      }),
    ).toBe(true);
    const observeCopyPayload = () =>
      page.evaluate(() => {
        window.__emojiCopyPayload = undefined;
        document.addEventListener(
          "copy",
          (event) => {
            window.__emojiCopyPayload = {
              prevented: event.defaultPrevented,
              text: event.clipboardData?.getData("text/plain"),
              trusted: event.isTrusted,
            };
          },
          { once: true },
        );
      });
    const copyPayload = () => page.evaluate(() => window.__emojiCopyPayload);
    const copySelection = async () => {
      if (browserName === "webkit") {
        // Headless WebKit does not dispatch Copy for selected non-editable content
        // from Playwright keyboard input on Linux. Invoke its browser copy command;
        // this uses the real selection and document listener, not a synthetic event.
        expect(await page.evaluate(() => document.execCommand("copy"))).toBe(
          true,
        );
        return;
      }
      await page.keyboard.press("ControlOrMeta+c");
    };
    await emojiImage.evaluate((image) => {
      const range = document.createRange();
      range.selectNode(image);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await observeCopyPayload();
    await copySelection();
    await expect
      .poll(copyPayload)
      .toEqual({ prevented: true, text: ":party:", trusted: true });
    await historic.evaluate((image) => {
      const range = document.createRange();
      range.selectNodeContents(image.closest("p"));
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await observeCopyPayload();
    await copySelection();
    await expect.poll(copyPayload).toEqual({
      prevented: true,
      text: "Historic :unknown:party: and https://example.test/:party:",
      trusted: true,
    });
    const table = page.locator("table");
    await expect(table.locator('img[alt=":party:"]')).toHaveCount(1);
    await table.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await observeCopyPayload();
    await copySelection();
    await expect.poll(copyPayload).toEqual({
      prevented: true,
      text: "State\tOwner\tCount\tTail\n:party:\t\t12\t\n\tlead\t\tend",
      trusted: true,
    });
    await table
      .locator("tbody tr")
      .first()
      .evaluate((row) => {
        const range = document.createRange();
        range.selectNodeContents(row);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      });
    await observeCopyPayload();
    await copySelection();
    await expect.poll(copyPayload).toEqual({
      prevented: true,
      text: ":party:\t\t12\t",
      trusted: true,
    });
    const blockquote = page.locator("blockquote");
    const preformatted = blockquote.locator("xpath=following-sibling::pre[1]");
    await expect(blockquote.locator('img[alt=":party:"]')).toHaveCount(1);
    await blockquote.evaluate((element) => {
      const start = element.querySelector("p")?.firstChild;
      const end = element.nextElementSibling?.querySelector("code")?.lastChild;
      if (!start || !end) throw new Error("Missing quote/code text boundaries");
      const range = document.createRange();
      range.setStart(start, 0);
      range.setEnd(end, end.textContent?.length ?? 0);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await expect(preformatted).toContainText("code");
    await observeCopyPayload();
    await copySelection();
    await expect.poll(copyPayload).toEqual({
      prevented: true,
      text: "Quote :party:\n\ncode\n",
      trusted: true,
    });
    // Across rows, the handler must omit the same user-select: none row chrome
    // engines do: the hovered action bars and the hidden full dates. The byline
    // the range holds copies as one line, name then time.
    const brokenBody = page.getByText("Broken :missing:", { exact: true });
    await historic.hover();
    await brokenBody.hover();
    await historic.evaluate(
      (image, end) => {
        const range = document.createRange();
        range.setStartBefore(image.closest("p"));
        range.setEndAfter(end);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      },
      await brokenBody.elementHandle(),
    );
    await observeCopyPayload();
    await copySelection();
    await expect
      .poll(copyPayload)
      .toMatchObject({ prevented: true, trusted: true });
    const { text: rowsText } = await copyPayload();
    expect(rowsText).toMatch(
      /^Historic :unknown:party: and https:\/\/example\.test\/:party:\n/,
    );
    expect(rowsText).toMatch(
      /\nFixture Reader Jan 1, 1970 at 12:00 AM\nBroken :missing:$/,
    );
    // The historic row's reaction copies as its count, not the action bar's.
    expect(rowsText).toMatch(/\n:party: 1\n/);
    expect(rowsText).not.toMatch(/Thursday|👍|❤️|😂/u);
    // Independently prove this browser's real clipboard transport with the exact
    // handler payload; the editable source path intentionally uses native copy.
    await draft().fill(":party:");
    await expect(draft()).toHaveAttribute("data-emoji-images-only", "true");
    await draft().press("ControlOrMeta+a");
    await page.keyboard.press("ControlOrMeta+c");
    await draft().fill("");
    await page.keyboard.press("ControlOrMeta+v");
    await expect(draft()).toHaveJSProperty("value", ":party:");
    // One Shift+Left selects one rendered custom emoji, not its trailing colon.
    await draft().press("Shift+ArrowLeft");
    expect(
      await draft()
        .locator("img[data-copy-emoji]")
        .evaluate((image) => {
          return image.closest("[data-editor-selected]") !== null;
        }),
    ).toBe(true);
    expect(
      await draft().evaluate((element) =>
        element.value.slice(element.selectionStart, element.selectionEnd),
      ),
    ).toBe(":party:");
    await page.keyboard.press("ControlOrMeta+c");
    await draft().fill("");
    await page.keyboard.press("ControlOrMeta+v");
    await expect(draft()).toHaveJSProperty("value", ":party:");
    await draft().fill(":party::party:");
    const selectedDraftText = () =>
      draft().evaluate((element) =>
        element.value.slice(element.selectionStart, element.selectionEnd),
      );
    for (const [key, selected] of [
      ["Shift+ArrowLeft", ":party:"],
      ["Shift+ArrowLeft", ":party::party:"],
      ["Shift+ArrowRight", ":party:"],
      ["Shift+ArrowRight", ""],
    ]) {
      await draft().press(key);
      await expect.poll(selectedDraftText).toBe(selected);
    }
    await draft().evaluate((element) => element.setSelectionRange(0, 0));
    for (const [key, selected] of [
      ["Shift+ArrowRight", ":party:"],
      ["Shift+ArrowRight", ":party::party:"],
      ["Shift+ArrowLeft", ":party:"],
      ["Shift+ArrowLeft", ""],
    ]) {
      await draft().press(key);
      await expect.poll(selectedDraftText).toBe(selected);
    }
    await draft().fill(":party:hello");
    await draft().evaluate((element) => element.setSelectionRange(7, 7));
    await draft().press("Shift+ArrowLeft");
    await expect.poll(selectedDraftText).toBe(":party:");
    await draft().press("Backspace");
    await expect(draft()).toHaveJSProperty("value", "hello");
    // Visible source text and unavailable emoji retain ordinary character selection.
    for (const literal of [":unknown:", ":nosource:"]) {
      await draft().fill(literal);
      await draft().press("Shift+ArrowLeft");
      await expect.poll(selectedDraftText).toBe(":");
    }
    await page.locator("main").evaluate((main) => {
      main.style.width = "300px";
    });
    await draft().fill(Array(24).fill(":party:").join(" "));
    const largeCustom = draft();
    await expect(largeCustom.locator("img[data-copy-emoji]")).toHaveCount(24);
    expect(
      await largeCustom.evaluate(
        (group) => group.scrollWidth <= group.clientWidth,
      ),
    ).toBe(true);
    expect(
      await largeCustom
        .locator("img[data-copy-emoji]")
        .last()
        .evaluate(
          (image) =>
            image.getBoundingClientRect().top -
            image
              .closest('[role="textbox"]')
              .querySelector("img[data-copy-emoji]")
              .getBoundingClientRect().top,
        ),
    ).toBeGreaterThan(0);
    const lastCustomBounds = await largeCustom
      .locator("img[data-copy-emoji]")
      .last()
      .boundingBox();
    const inputBounds = await draft().boundingBox();
    expect(lastCustomBounds.y + lastCustomBounds.height).toBeLessThanOrEqual(
      inputBounds.y + inputBounds.height,
    );
    await page.locator("main").evaluate((main) => {
      main.style.width = "800px";
    });
    await draft().fill("");
    // Opening/reading does not load the Unicode dataset or Mart's global state.
    expect(
      await page.evaluate(() =>
        performance
          .getEntriesByType("resource")
          .some((entry) => entry.name.includes("emoji-mart")),
      ),
    ).toBe(false);
    await picker.focus();
    await picker.press("Enter");
    const search = page.getByRole("searchbox", {
      name: "Search emoji",
    });
    await expect(search).toBeFocused();
    await expect(search).toHaveAttribute("placeholder", "Search emoji");
    // The default tone lives in the footer as a hand, not in the category bar.
    const categoryNavigation = page.locator("em-emoji-picker #nav");
    await expect(categoryNavigation.locator(".skin-tone")).toHaveCount(0);
    await expect(
      page.locator("em-emoji-picker .search .skin-tone-button"),
    ).toHaveCount(0);
    const footer = page.locator("em-emoji-picker #preview");
    const skinTone = page.getByRole("button", {
      name: "Choose default skin tone",
    });
    await expect(skinTone).toHaveText("🤙");
    await expect(skinTone).toHaveAttribute("aria-expanded", "false");
    await page
      .locator('em-emoji-picker .category button[aria-label="😀"]')
      .first()
      .hover();
    await expect(footer).toHaveAttribute("data-buzz-previewing", "");
    // Crossing the space between emoji keeps the preview; leaving the grid clears it.
    const gap = await page
      .locator('em-emoji-picker .category button[aria-label="😀"]')
      .first()
      .evaluate((button) => {
        const box = button.getBoundingClientRect();
        const point = { x: box.right + 1, y: box.top + box.height / 2 };
        const hit = button.getRootNode().elementFromPoint(point.x, point.y);
        return hit?.closest("button") ? null : point;
      });
    expect(gap).not.toBeNull();
    await page.mouse.move(gap.x, gap.y, { steps: 2 });
    await expect(footer).toHaveAttribute("data-buzz-previewing", "");
    await page.getByRole("searchbox", { name: "Search emoji" }).hover();
    await expect(footer).not.toHaveAttribute("data-buzz-previewing", "");
    await skinTone.click();
    await expect(skinTone).toHaveAttribute("aria-expanded", "true");
    const toneMenu = page.locator("em-emoji-picker #root > .menu");
    await expect(toneMenu).toBeVisible();
    // Each choice is the hand in that tone.
    expect(
      await toneMenu
        .locator(".option .skin-tone")
        .evaluateAll((tones) =>
          tones.map((tone) => getComputedStyle(tone, "::before").content),
        ),
    ).toEqual(
      ["", "🏻", "🏼", "🏽", "🏾", "🏿"].map((modifier) => `"🤙${modifier}"`),
    );
    // Hit-test the settled menu, after Mart's opening transform.
    await expect(toneMenu).toHaveCSS("transform", "none");
    expect(
      await toneMenu.evaluate((menu) => {
        const bounds = menu.getBoundingClientRect();
        const top = menu
          .getRootNode()
          .elementFromPoint(
            bounds.left + bounds.width / 2,
            bounds.top + bounds.height / 2,
          );
        return !!top && menu.contains(top);
      }),
    ).toBe(true);
    // Default leads, then dark to light, and the arrow keys follow that order.
    const visualTones = await toneMenu
      .locator("input[type=radio]")
      .evaluateAll((radios) =>
        radios
          .map((radio) => ({
            tone: radio.value,
            x: radio.nextElementSibling.getBoundingClientRect().x,
          }))
          .sort((a, b) => a.x - b.x)
          .map(({ tone }) => tone),
      );
    expect(visualTones).toEqual(["1", "6", "5", "4", "3", "2"]);
    await page.keyboard.press("ArrowRight");
    await expect(toneMenu.locator('input[value="6"]')).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(toneMenu.locator('input[value="1"]')).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(toneMenu.locator('input[value="2"]')).toBeFocused();
    // Escape closes only the menu, returning to the hand.
    await page.keyboard.press("Escape");
    await expect(toneMenu).toHaveCount(0);
    await expect(skinTone).toBeFocused();
    await expect(search).toBeVisible();
    await skinTone.click();
    await toneMenu.locator(".option").nth(3).click();
    await expect(toneMenu).toHaveCount(0);
    await expect(skinTone).toBeFocused();
    await expect(skinTone).toHaveText("🤙🏽");
    await expect(
      page.locator('em-emoji-picker .category button[aria-label="👍🏽"]'),
    ).not.toHaveCount(0);
    // Restore the default tone for the rest of this flow.
    await skinTone.click();
    await toneMenu.locator(".option").first().click();
    await expect(skinTone).toHaveText("🤙");
    await search.focus();
    const surface = page.locator("em-emoji-picker #root");
    const region = page.getByRole("dialog", { name: "Emoji picker" });
    await expect(surface).toHaveAttribute("data-theme", "light");
    await expect(
      page.getByRole("button", { name: "Refresh emoji" }),
    ).toHaveCount(0);
    await search.fill("face");
    const searchResults = page.locator(
      "em-emoji-picker .scroll .category button",
    );
    await expect(searchResults.first()).toBeVisible();
    expect(await searchResults.count()).toBeGreaterThanOrEqual(6);
    const searchRowPositions = await searchResults.evaluateAll((buttons) =>
      buttons.slice(0, 6).map((button) => {
        const bounds = button.getBoundingClientRect();
        return { x: bounds.x, y: bounds.y };
      }),
    );
    expect(
      searchRowPositions.every(({ y }) => y === searchRowPositions[0].y),
    ).toBe(true);
    // A short result row starts at the left in the same columns as a full row.
    await search.fill("parrot");
    await expect(searchResults).toHaveCount(3);
    expect(
      await searchResults.evaluateAll((buttons) =>
        buttons.map((button) => button.getBoundingClientRect().x),
      ),
    ).toEqual(searchRowPositions.slice(0, 3).map(({ x }) => x));
    await search.fill("party");
    const insert = page.getByRole("button", {
      name: ":party:",
      exact: true,
    });
    await expect(insert).toBeVisible();
    const searchNode = await search.elementHandle();
    // Exercise the actual widget boundary without recreating the picker/search.
    for (const mode of ["dark", "light"]) {
      await page.evaluate((mode) => {
        document.documentElement.dataset.colorMode = mode;
      }, mode);
      await expect(surface).toHaveAttribute("data-theme", mode);
      await expect(search).toHaveValue("party");
      await expect(search).toBeFocused();
      expect(await searchNode.evaluate((node) => node.isConnected)).toBe(true);
    }
    // Exercise the shared composer's containing-block sizing in a clipped 300px pane.
    await page.locator("main").evaluate((el) => {
      el.style.width = "300px";
    });
    await expect(search).toHaveValue("party");
    await expect(page.locator("em-emoji-picker nav")).toHaveCount(0);
    // Reflow can move this standalone fixture below the viewport. CSS visibility
    // alone does not establish that elementFromPoint can reach every result.
    await region.scrollIntoViewIfNeeded();
    const pane = await page.locator("main").boundingBox();
    const popover = await page
      .getByRole("dialog", { name: "Emoji picker" })
      .boundingBox();
    expect(popover.x).toBeGreaterThanOrEqual(pane.x);
    expect(popover.x + popover.width).toBeLessThanOrEqual(pane.x + pane.width);
    expect(
      await insert.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return el.contains(
          el.getRootNode().elementFromPoint(r.right - 2, r.top + r.height / 2),
        );
      }),
    ).toBe(true);
    // Every result, including the last column, fits and is hit-testable in shadow DOM.
    const results = page.locator("em-emoji-picker .category button");
    expect(await results.count()).toBeGreaterThan(5);
    for (const button of await results.all()) {
      if (!(await button.isVisible())) continue;
      expect(
        await button.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const y = r.top + r.height / 2;
          // A row scrolled partly under the preview strip is not yet reachable.
          const viewport = el.closest(".scroll")?.getBoundingClientRect();
          if (viewport && (y < viewport.top || y > viewport.bottom))
            return true;
          return el.contains(el.getRootNode().elementFromPoint(r.right - 2, y));
        }),
      ).toBe(true);
    }
    // At an intermediate width only 7 cells fit, but the popup still has room
    // for the category bar it showed before the cells grew.
    await page.locator("main").evaluate((el) => {
      el.style.width = "386px";
    });
    // Waits for the picker to re-lay out before the next step.
    await expect(page.locator("em-emoji-picker #root")).toHaveCSS(
      "width",
      "350px",
    );
    await expect(page.locator("em-emoji-picker nav")).toBeVisible();
    await page.locator("main").evaluate((el) => {
      el.style.width = "800px";
    });
    // Waits for the picker to re-lay out before the search is cleared.
    await expect(page.locator("em-emoji-picker #root")).toHaveCSS(
      "width",
      "392px",
    );
    await search.fill("");
    const frequent = page.locator(
      'em-emoji-picker [data-id="frequent"] button',
    );
    await expect(frequent.first()).toBeVisible();
    const navigation = page.locator("em-emoji-picker nav");
    await expect(navigation).toBeVisible();
    await navigation.getByRole("button", { name: "Smileys & People" }).click();
    await expect(
      navigation.getByRole("button", { name: "Smileys & People" }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText("Pick an emoji", { exact: true })).toHaveCount(
      0,
    );
    await search.fill("party");
    await expect(insert.locator("img")).toHaveAttribute(
      "src",
      /emoji-media\/a\/.*1.png/,
    );
    const retiredPicker = await page.locator("em-emoji-picker").elementHandle();
    const retiredTheme = await retiredPicker.getAttribute("theme");
    await search.press("Escape");
    await expect(picker).toBeFocused();
    await page.evaluate(async () => {
      document.documentElement.dataset.colorMode = "dark";
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    });
    expect(await retiredPicker.evaluate((el) => el.isConnected)).toBe(false);
    // Closing owns the mode observer too; a retired widget must not update.
    expect(await retiredPicker.getAttribute("theme")).toBe(retiredTheme);
    await picker.click();
    // Newly opened widgets must start in the selected mode without a later toggle.
    await expect(surface).toHaveAttribute("data-theme", "dark");
    for (const query of [
      "party-parrot",
      "party parrot",
      "parrot",
      ":party-parrot:",
    ]) {
      await search.fill(query);
      await expect(
        page.getByRole("button", { name: ":party-parrot:", exact: true }),
      ).toBeVisible();
    }
    for (const query of [
      "party-parrot-wave",
      ":party-parrot-wave:",
      "party parrot wave",
    ]) {
      await search.fill(query);
      await expect(
        page.getByRole("button", { name: ":party-parrot-wave:", exact: true }),
      ).toBeVisible();
    }
    await search.fill("aonly");
    await search.press("Enter");
    await expect(draft()).toHaveJSProperty("value", ":aonly: ");
    await picker.click();
    await search.fill("");
    await expect(
      page.locator(
        'em-emoji-picker [data-id="frequent"] img[src*="aonly.png"]',
      ),
    ).toHaveCount(1);
    await search.fill("grinning");
    await expect(
      page.getByRole("button", { name: ":grinning:", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "😀", exact: true }).click();
    await expect(draft()).toHaveJSProperty("value", ":aonly: 😀 ");
    // An existing space is reused; typing continues after it.
    await draft().fill("before after");
    await draft().evaluate((el) => el.setSelectionRange(6, 6));
    await picker.press("Enter");
    await search.focus();
    await search.fill("grinning");
    await page.getByRole("button", { name: "😀", exact: true }).click();
    await expect(draft()).toHaveJSProperty("value", "before😀 after");
    await expect(draft()).toBeFocused();
    await expect(draft()).toHaveJSProperty(
      "selectionStart",
      "before😀 ".length,
    );
    await draft().pressSequentially("hi ");
    await expect(draft()).toHaveJSProperty("value", "before😀 hi after");
    await draft().fill("before after");
    await draft().evaluate((el) => el.setSelectionRange(7, 7));
    await picker.press("Enter");
    await search.focus();
    await search.fill("party");
    await search.press("Enter");
    await expect(draft()).toHaveJSProperty("value", "before :party: after");
    await expect(draft()).toBeFocused();
    await draft().press("Enter");
    await expect
      .poll(() =>
        page.evaluate(() => window.emojiFixture.report.publications.length),
      )
      .toBe(1);
    const first = await page.evaluate(
      () => window.emojiFixture.report.publications[0],
    );
    expect(first.community).toBe("a");
    expect(first.event.tags).toContainEqual([
      "emoji",
      "party",
      "https://a.test/media/1.png",
    ]);
    await expect(historic).toHaveAttribute("src", originalSrc);
    await picker.click();
    await search.fill("party");
    await page.evaluate(() => window.emojiFixture.replace());
    await expect(search).toHaveValue("party");
    await expect(insert.locator("img")).toHaveAttribute("src", /2.png/);
    await search.press("Escape");
    await draft().fill("A draft");
    await page.getByRole("button", { name: "Switch community" }).click();
    await expect(draft()).toHaveJSProperty("value", "");
    await expect
      .poll(() => page.evaluate(() => window.emojiFixture.status("b")))
      .toBe("ready");
    await picker.click();
    await search.fill("aonly");
    await expect(
      page.getByRole("button", { name: ":aonly:", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.locator('em-emoji-picker img[src*="emoji-media/a/"]'),
    ).toHaveCount(0);
    await search.fill("");
    await expect(
      page.locator('em-emoji-picker img[src*="aonly.png"]'),
    ).toHaveCount(0);
    await search.fill("party");
    await expect(insert.locator("img")).toHaveAttribute(
      "src",
      /emoji-media\/b\/.*1.png/,
    );
    await insert.click();
    await expect(draft()).toHaveJSProperty("value", ":party: ");
    await expect(draft()).toBeFocused();
    await draft().press("Enter");
    await expect
      .poll(() =>
        page.evaluate(() => window.emojiFixture.report.publications.length),
      )
      .toBe(2);
    await page.getByRole("button", { name: "Toggle thread" }).click();
    await picker.click();
    await search.fill("party");
    await insert.click();
    await expect(draft()).toHaveJSProperty("value", ":party: ");
    await expect(draft()).toBeFocused();
    await draft().press("Enter");
    await expect
      .poll(() =>
        page.evaluate(() => window.emojiFixture.report.publications.length),
      )
      .toBe(3);
    const replies = await page.evaluate(() =>
      window.emojiFixture.report.publications.slice(1),
    );
    for (const { community, event } of replies) {
      expect(community).toBe("b");
      expect(event.tags).toContainEqual([
        "emoji",
        "party",
        "https://b.test/media/1.png",
      ]);
    }
    expect(
      replies[1].event.tags.some((tag) => tag[0] === "e" && tag[3] === "reply"),
    ).toBe(true);
    await page.getByRole("button", { name: "Toggle thread" }).click();
    await page.getByRole("button", { name: "Switch community" }).click();
    await expect(draft()).toHaveJSProperty("value", "A draft");
    await picker.click();
    // A failed refresh keeps the loaded catalog: its error and Retry show
    // beside the custom category, and sends keep resolving its tags.
    await page.evaluate(async () => {
      window.emojiFixture.fail(true);
      await window.emojiFixture.refresh();
    });
    await expect(page.getByRole("alert")).toContainText(
      "Fixture catalog offline",
    );
    expect(await page.evaluate(() => window.emojiFixture.status("a"))).toBe(
      "ready",
    );
    await expect(
      page.locator('em-emoji-picker [data-id="buzz-custom"]'),
    ).toHaveCount(1);
    await search.fill("grinning");
    await page.getByRole("button", { name: "😀", exact: true }).click();
    await expect(draft()).toHaveJSProperty("value", "😀 A draft");
    // The shared popup retains its contents through its exit transition.
    // Finish that lifecycle before inspecting the separate composer error.
    await expect(region).toHaveCount(0);
    await draft().fill(":party:");
    await draft().press("Enter");
    await expect
      .poll(() =>
        page.evaluate(() => window.emojiFixture.report.publications.length),
      )
      .toBe(4);
    const sent = await page.evaluate(
      () => window.emojiFixture.report.publications[3],
    );
    expect(sent.community).toBe("a");
    expect(sent.event.tags).toContainEqual([
      "emoji",
      "party",
      "https://a.test/media/2.png",
    ]);
    await expect(draft()).toHaveJSProperty("value", "");
    await picker.click();
    await expect(region.getByRole("alert")).toContainText(
      "Fixture catalog offline",
    );
    const reads = await page.evaluate(
      () => window.emojiFixture.report.reads.length,
    );
    const mounted = await page.locator("em-emoji-picker").elementHandle();
    await page.evaluate(() => {
      window.emojiFixture.fail(false);
      window.emojiFixture.holdCatalog();
    });
    try {
      await page
        .getByRole("button", { name: "Retry emoji", exact: true })
        .click();
      await expect
        .poll(() =>
          page.evaluate(() => window.emojiFixture.report.reads.length),
        )
        .toBe(reads + 1);
      // The held revalidation clears the error and keeps the custom category.
      expect(await page.evaluate(() => window.emojiFixture.status("a"))).toBe(
        "ready",
      );
      await expect(region.getByRole("alert")).toHaveCount(0);
      await expect(search).toHaveAttribute("data-buzz-search-ready", "true");
      await expect(
        page.locator('em-emoji-picker [data-id="buzz-custom"]'),
      ).toHaveCount(1);
    } finally {
      await page.evaluate(() => window.emojiFixture.releaseCatalog());
    }
    // A read in flight is shared, so this waits for the released retry.
    await page.evaluate(() => window.emojiFixture.refresh());
    await expect(region.getByRole("alert")).toHaveCount(0);
    // Status-only publishes do not remount Emoji Mart.
    expect(await mounted.evaluate((element) => element.isConnected)).toBe(true);
    await expect(
      page.locator('em-emoji-picker [data-id="buzz-custom"]'),
    ).toHaveCount(1);
    await expect(search).toHaveAttribute("data-buzz-search-ready", "true");
    await search.fill("party");
    await expect(insert).toBeVisible();
    await draft().fill(":broken: readable");
    await expect(draft()).toContainText(":broken: readable");
    await draft().fill(":broken: :nosource:");
    await expect(draft()).toContainText(":broken: :nosource:");
    await expect(draft()).not.toHaveCSS("color", "rgba(0, 0, 0, 0)");
    const longDraft = `:party: ${"long text ".repeat(600)}`;
    await draft().fill(longDraft);
    await expect(draft()).toHaveJSProperty("value", longDraft);
    await expect(draft()).toContainText("long text long text");
    await expect(draft().locator("img[data-copy-emoji]")).toHaveCount(1);
    await expect
      .poll(() =>
        draft().evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        ),
      )
      .toBeGreaterThan(0);
    await draft().evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect
      .poll(() => draft().evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0);
    await draft().fill("");
    await page.evaluate(() => window.emojiFixture.remove());
    await expect(search).toHaveValue("party");
    await expect(insert).toHaveCount(0);
    await expect(
      page.locator('em-emoji-picker [data-id="buzz-custom"]'),
    ).toHaveCount(0);
    await expect(historic).toHaveAttribute("src", originalSrc);
    await search.fill("");
    await expect(
      page.locator('em-emoji-picker img[src*="emoji-media"]'),
    ).toHaveCount(0);
    await search.fill("aonly");
    await expect(
      page.getByRole("button", { name: ":aonly:", exact: true }),
    ).toHaveCount(0);
    await search.press("Escape");
    await picker.click();
    await search.fill("party");
    await expect(insert).toHaveCount(0);
    await search.press("Escape");
    await draft().fill("");
    await picker.click();
    await search.fill("grinning");
    await page.getByRole("button", { name: "😀", exact: true }).click();
    await expect(draft()).toHaveAttribute("data-single-emoji", "true");
    await draft().fill("😀 🙏 👏 😄");
    await expect(draft()).toHaveAttribute("data-single-emoji", "true");
    await draft().fill("😀 🙏 👏 hello");
    await expect(draft()).not.toHaveAttribute("data-single-emoji", "true");
    const publicationCount = await page.evaluate(
      () => window.emojiFixture.report.publications.length,
    );
    await draft().press("Enter");
    await expect
      .poll(() =>
        page.evaluate(() => window.emojiFixture.report.publications.length),
      )
      .toBe(publicationCount + 1);
    expect(
      await page.evaluate(
        () => window.emojiFixture.report.publications.at(-1).event.content,
      ),
    ).toBe("😀 🙏 👏 hello");
    // A failed passive warm-up must recover when the user requests custom emoji.
    const cold = `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/emoji.html?cold-error`;
    await page.goto(cold);
    await expect
      .poll(() => page.evaluate(() => window.emojiFixture.status("a")))
      .toBe("error");
    await draft().fill(":party");
    await expect(
      page.getByRole("option", { name: ":party:", exact: true }),
    ).toBeVisible();
    // Continued typing after a foreground failure must retain explicit recovery.
    await page.goto(cold);
    await expect
      .poll(() => page.evaluate(() => window.emojiFixture.status("a")))
      .toBe("error");
    await page.evaluate(() => window.emojiFixture.fail(true));
    await draft().fill(":par");
    const unavailable = page.getByText(
      "Community emoji unavailable; Unicode results shown.",
    );
    await expect(unavailable).toBeVisible();
    const failedReads = await page.evaluate(
      () => window.emojiFixture.report.reads.length,
    );
    await draft().press("t");
    await expect(unavailable).toBeVisible();
    await draft().press("y");
    await expect(unavailable).toBeVisible();
    expect(
      await page.evaluate(() => window.emojiFixture.report.reads.length),
    ).toBe(failedReads);
    await page.evaluate(() => window.emojiFixture.fail(false));
    await page.getByRole("option", { name: "Retry" }).click();
    await expect(
      page.getByRole("option", { name: ":party:", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Community emoji unavailable; Unicode results shown."),
    ).toHaveCount(0);
    await page.goto(cold);
    await expect
      .poll(() => page.evaluate(() => window.emojiFixture.status("a")))
      .toBe("error");
    await picker.click();
    await expect(
      page.locator('em-emoji-picker [data-id="buzz-custom"]'),
    ).toHaveCount(1);
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(errors.unexplained()).toEqual([]);
  } finally {
    releaseHistoric();
    await server?.close();
  }
});

test("emoji picker recovers from repeated catalog timeouts in place and across reopening", async ({
  page,
}) => {
  let server;
  try {
    server = await createServer({
      root: fileURLToPath(new URL("../../", import.meta.url)),
      configFile: false,
      envFile: false,
      plugins: [react()],
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, strictPort: false },
    });
    const errors = watchPageErrors(page);
    await page.route("**/emoji-media/**", (route) =>
      route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22"><circle cx="11" cy="11" r="10" fill="purple"/></svg>',
      }),
    );
    await server.listen();
    // The passive read and its foreground promotion are held, then time out;
    // the automatic retry is held until the close/reopen assertions finish.
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/emoji.html?catalog-timeouts=2&hold-catalog`,
    );
    await page.evaluate(() => {
      window.sawTimeout = false;
      new MutationObserver(() => {
        if (document.body.textContent?.includes("timed out"))
          window.sawTimeout = true;
      }).observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
      });
    });
    const picker = page.getByRole("button", {
      name: "Emoji and GIFS",
      exact: true,
    });
    const region = page.getByRole("dialog", { name: "Emoji picker" });
    const loading = region.getByRole("status").filter({
      hasText: "Loading community emoji…",
    });
    const reads = () =>
      page.evaluate(() => window.emojiFixture.report.reads.length);
    try {
      await picker.click();
      await expect.poll(reads).toBe(2);
      await expect(loading).toBeVisible();
      // Time out the held reads and hold the automatic retry.
      await page.evaluate(() => {
        window.emojiFixture.releaseCatalog();
        window.emojiFixture.holdCatalog();
      });
      await expect.poll(reads).toBe(3);
      await expect(loading).toBeVisible();
      await expect(region.getByRole("alert")).toHaveCount(0);
      // Closing and reopening mid-recovery neither shows the error nor stops recovery.
      await page.keyboard.press("Escape");
      await expect(region).toHaveCount(0);
      await picker.click();
      await expect(loading).toBeVisible();
      await expect(region.getByRole("alert")).toHaveCount(0);
    } finally {
      await page.evaluate(() => window.emojiFixture.releaseCatalog());
    }
    await expect(
      page.locator('em-emoji-picker [data-id="buzz-custom"]'),
    ).toHaveCount(1);
    await expect(loading).toHaveCount(0);
    await expect(region.getByRole("alert")).toHaveCount(0);
    expect(await reads()).toBe(3);
    expect(await page.evaluate(() => window.sawTimeout)).toBe(false);
    expect(errors.unexplained()).toEqual([]);
  } finally {
    await server?.close();
  }
});

test("the first toned pick asks for a default skin tone", async ({ page }) => {
  let server;
  try {
    server = await createServer({
      root: fileURLToPath(new URL("../../", import.meta.url)),
      configFile: false,
      envFile: false,
      plugins: [react()],
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, strictPort: false },
    });
    const errors = watchPageErrors(page);
    await server.listen();
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/emoji.html`,
    );
    const draft = page
      .getByRole("textbox", { name: /Message #general/ })
      .first();
    const picker = page
      .getByRole("button", { name: "Emoji and GIFS", exact: true })
      .first();
    const openPicker = async () => {
      await picker.click();
      await expect(
        page.getByRole("searchbox", { name: "Search emoji" }),
      ).toBeVisible();
    };
    const savedTone = () =>
      page.evaluate(() => localStorage.getItem("emoji-mart.skin"));
    const usage = () =>
      page.evaluate(() =>
        JSON.parse(localStorage.getItem("buzz.emoji-usage.v1") ?? "{}"),
      );
    const grid = (label) =>
      page
        .locator(`em-emoji-picker .category button[aria-label="${label}"]`)
        .first();
    const toneMenu = page.locator("em-emoji-picker #root > .menu");
    await draft.fill("");
    await openPicker();
    expect(await savedTone()).toBeNull();
    // Emoji without tones insert straight away.
    await grid("😀").click();
    await expect(draft).toContainText("😀");
    await draft.fill("");
    await openPicker();
    // The first toned pick opens the tone menu, showing that emoji's tones.
    await grid("👍").click();
    await expect(toneMenu).toBeVisible();
    expect(
      await toneMenu
        .locator(".option .skin-tone-4")
        .evaluate((tone) => getComputedStyle(tone, "::before").content),
    ).toBe('"👍🏽"');
    // Dismissing inserts nothing and saves nothing; the hand shows tones again.
    await expect(toneMenu.locator('input[value="1"]')).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(toneMenu).toHaveCount(0);
    await expect(draft).not.toContainText("👍");
    expect(await savedTone()).toBeNull();
    // Nor does it count as a use.
    expect(await usage()).toEqual({ grinning: 1 });
    await page
      .getByRole("button", { name: "Choose default skin tone" })
      .click();
    await expect(toneMenu.locator('input[value="1"]')).toBeFocused();
    expect(
      await toneMenu
        .locator(".option .skin-tone-4")
        .evaluate((tone) => getComputedStyle(tone, "::before").content),
    ).toBe('"🤙🏽"');
    await page.keyboard.press("Escape");
    // Choosing a tone inserts the emoji in it and makes it the default.
    await grid("👍").click();
    await toneMenu.locator(".option").nth(3).click();
    await expect(draft).toContainText("👍🏽");
    expect(await savedTone()).toBe("4");
    expect(await usage()).toEqual({ grinning: 1, "+1": 1 });
    await draft.fill("");
    await openPicker();
    await grid("👍🏽").click();
    await expect(toneMenu).toHaveCount(0);
    await expect(draft).toContainText("👍🏽");
    expect(errors.unexplained()).toEqual([]);
  } finally {
    await server?.close();
  }
});

test("a tone chosen at the first toned pick inserts even when it cannot be saved", async ({
  page,
}) => {
  let server;
  try {
    server = await createServer({
      root: fileURLToPath(new URL("../../", import.meta.url)),
      configFile: false,
      envFile: false,
      plugins: [react()],
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, strictPort: false },
    });
    const errors = watchPageErrors(page);
    await server.listen();
    // Storage reads work, but saving the tone is refused (a full quota).
    await page.addInitScript(() => {
      const storage = window.localStorage;
      const refuse = (key) => {
        if (key === "emoji-mart.skin")
          throw new DOMException("full", "QuotaExceededError");
      };
      const proxy = new Proxy(storage, {
        get(target, key) {
          if (key === "setItem")
            return (name, value) => {
              refuse(name);
              target.setItem(name, value);
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
        set(target, key, value) {
          refuse(key);
          target.setItem(key, value);
          return true;
        },
      });
      Object.defineProperty(window, "localStorage", { value: proxy });
    });
    await page.goto(
      `http://127.0.0.1:${server.httpServer.address().port}/tests/fixtures/emoji.html`,
    );
    const draft = page
      .getByRole("textbox", { name: /Message #general/ })
      .first();
    const openPicker = async () => {
      await page
        .getByRole("button", { name: "Emoji and GIFS", exact: true })
        .first()
        .click();
      await expect(
        page.getByRole("searchbox", { name: "Search emoji" }),
      ).toBeVisible();
    };
    const toneMenu = page.locator("em-emoji-picker #root > .menu");
    await draft.fill("");
    await openPicker();
    await page
      .locator('em-emoji-picker .category button[aria-label="👍"]')
      .first()
      .click();
    // Mart focuses the current tone once the menu has opened.
    await expect(toneMenu.locator('input[value="1"]')).toBeFocused();
    await toneMenu.locator('input[value="4"]').focus();
    await page.keyboard.press("Enter");
    await expect(draft).toContainText("👍🏽");
    expect(
      await page.evaluate(() => localStorage.getItem("emoji-mart.skin")),
    ).toBeNull();
    // Chosen once this session: the next toned pick inserts without asking.
    await draft.fill("");
    await openPicker();
    await page
      .locator('em-emoji-picker .category button[aria-label="👍🏽"]')
      .first()
      .click();
    await expect(toneMenu).toHaveCount(0);
    await expect(draft).toContainText("👍🏽");
    expect(errors.unexplained()).toEqual([]);
  } finally {
    await server?.close();
  }
});
