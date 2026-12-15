import { hoverMessage } from "./message-actions.mjs";
import { test, expect } from "./fixture.mjs";
import { pauseClock } from "./clock.mjs";
import { edge, frames, open, settle } from "./timeline.mjs";
import { chooseDefaultSkinTone } from "./skin-tone.mjs";
import { readJournal } from "./reading.mjs";
import { openPage } from "./navigation.mjs";
import { seedThreadPlacement } from "./thread-placement.mjs";

test.use({
  productionBroker: true,
  dmLabels: true,
  readState: true,
  threadUnread: true,
  historyCounts: { alpha: 3, beta: 1 },
});

test.describe("Share thread replies in the channel", () => {
  const channel = "Weekend Trail Planning and Volunteer Coordination";
  test.use({
    channelNames: { alpha: channel },
    viewport: { width: 1140, height: 850 },
    agentMessageDeletion: true,
  });

  async function openChannel(page, app) {
    await seedThreadPlacement(page);
    await page.goto(app.origin);
    await openPage(page, "Messages");
    await page.getByRole("button", { name: new RegExp(`^${channel}`) }).click();
    await expect(
      page.getByRole("textbox", { name: `Message #${channel}` }),
    ).toBeVisible();
  }

  test("shares from the narrow composer and the menu with visible root excerpts", async ({
    page,
    app,
  }) => {
    await openChannel(page, app);
    const definition = '[unused]: https://example.org/path "route note"';
    const footnote = "[^unused]: route note for later";
    const spoiler = "Use `||` for OR. ||route note|| .";
    const cases = [
      [spoiler, "Use || for OR. ."],
      [`Trail map\n\n${footnote}`, "Trail map"],
      [footnote, undefined],
      [`Trail map\n\n${definition}`, "Trail map"],
      ["Trail <!-- staff note --> map", "Trail map"],
      [definition, undefined],
      ["<!-- staff note -->", undefined],
    ];
    const timeline = page.locator("[data-channel-timeline]");
    const channelRow = ({ id }) =>
      timeline.locator(`[data-message-id="${id}"]`);
    const thread = page.getByRole("complementary", {
      name: "Thread",
      exact: true,
    });
    const threadRow = ({ id }) => thread.locator(`[data-message-id="${id}"]`);
    const reply = thread.getByRole("textbox", { name: "Reply to thread" });
    const choice = thread.getByRole("checkbox", {
      name: "Also send to channel",
      exact: true,
    });
    const send = thread.getByRole("button", {
      name: "Send message",
      exact: true,
    });
    const openThread = async (root) => {
      const row = channelRow(root);
      await hoverMessage(row);
      await row.getByRole("button", { name: "Reply", exact: true }).click();
      await expect(threadRow(root)).toBeVisible();
    };
    const posts = () =>
      app.report.publications
        .filter(({ event }) => event.kind === 9)
        .map(({ event }) => event);

    const firstRoot = app.append("primary", "alpha", cases[0][0]);
    await openThread(firstRoot);
    const resize = page.getByRole("separator", {
      name: "Resize main and secondary panels",
    });
    await resize.press("Home");
    await expect(resize).toHaveAttribute(
      "aria-valuenow",
      await resize.getAttribute("aria-valuemin"),
    );
    await reply.fill("The trail is open");
    for (const mode of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: mode });
      await expect(page.locator("html")).toHaveAttribute(
        "data-color-mode",
        mode,
      );
      await expect(choice).not.toBeChecked();
      await send.focus();
      await page.keyboard.press("Shift+Tab");
      await expect(choice).toBeFocused();
      await page.keyboard.press("Space");
      await expect(choice).toBeChecked();
      await page.keyboard.press("Space");
      await expect(choice).not.toBeChecked();
      await choice.click({ trial: true });
      await thread
        .getByRole("button", { name: "Attach files", exact: true })
        .click({ trial: true });
    }
    const sendBroadcast = async (root) => {
      const start = posts().length;
      await choice.focus();
      await page.keyboard.press("Space");
      await page.keyboard.press("Tab");
      await expect(send).toBeFocused();
      await page.keyboard.press("Enter");
      await expect.poll(() => posts().length).toBe(start + 1);
      const shared = posts()[start];
      expect(shared.tags).toContainEqual(["broadcast", "1"]);
      expect(shared.tags).toContainEqual(["e", root.id, "", "reply"]);
      await expect(threadRow(shared)).toBeVisible();
      await expect(
        threadRow(shared).getByRole("link", { name: /^Thread/ }),
      ).toHaveCount(0);
      await expect(choice).not.toBeChecked();
      return shared;
    };
    const shareFromMenu = async (root, text, excerpt) => {
      const start = posts().length;
      await reply.fill(text);
      await reply.press("ControlOrMeta+Enter");
      await expect.poll(() => posts().length).toBe(start + 1);
      const threadOnly = posts()[start];
      expect(threadOnly.tags).not.toContainEqual(["broadcast", "1"]);
      expect(threadOnly.tags).toContainEqual(["e", root.id, "", "reply"]);
      await expect(channelRow(threadOnly)).toHaveCount(0);
      await hoverMessage(threadRow(threadOnly));
      await threadRow(threadOnly)
        .getByRole("button", { name: "More message actions", exact: true })
        .click();
      await page
        .getByRole("menuitem", { name: "Send to channel", exact: true })
        .click();
      await expect.poll(() => posts().length).toBe(start + 2);
      const copy = posts()[start + 1];
      expect(copy.tags).toContainEqual(["buzz:copy-of", threadOnly.id]);
      expect
        .soft(copy.tags)
        .toContainEqual([
          "buzz:sent-from-thread",
          root.id,
          ...(excerpt ? [excerpt] : []),
        ]);
      return copy;
    };
    const expectSource = async (event, root, excerpt) => {
      const link = channelRow(event).getByRole("link", {
        name: excerpt ? `Thread — ${excerpt}` : "Thread",
        exact: true,
      });
      await expect(channelRow(event).getByText("Sent from")).toBeVisible();
      await expect(link).toHaveAttribute(
        "href",
        `buzz://message?channel=alpha&id=${root.id}&thread=${root.id}`,
      );
      await expect(link).toBeVisible();
    };

    for (const [index, [content, excerpt]] of cases.entries()) {
      const root =
        index === 0 ? firstRoot : app.append("primary", "alpha", content);
      if (index > 0) {
        await openThread(root);
        await reply.fill("The trail is open");
      }
      const source = threadRow(root);
      if (content === spoiler) {
        await expect(source.locator("code")).toHaveText("||");
        await expect(source.getByText(/for OR\./)).toBeVisible();
        await expect(
          source.getByRole("button", { name: "Reveal spoiler" }),
        ).toBeVisible();
        await expect(
          source.getByText("route note", { exact: true }),
        ).toBeHidden();
      } else if (content.includes(footnote)) {
        if (excerpt)
          await expect(
            source.getByText("Trail map", { exact: true }),
          ).toBeVisible();
        await expect(source.getByText(/route note for later/)).toHaveCount(0);
      }
      const broadcast = await sendBroadcast(root);
      const copy = await shareFromMenu(root, "Bring a map", excerpt);
      await expectSource(broadcast, root, excerpt);
      await expectSource(copy, root, excerpt);
    }
  });

  test("links direct and nested agent broadcasts to the signed root that arrives later", async ({
    page,
    app,
  }) => {
    await openChannel(page, app);
    const created_at = Math.floor(Date.now() / 1000);
    const root = app.signPeer({
      kind: 9,
      content: "**River crossing** ||route code||",
      created_at,
      tags: [["h", "alpha"]],
    });
    const reply = app.signOwnerAgent({
      kind: 9,
      content: "The bridge is open.",
      created_at: created_at + 1,
      tags: [
        ["h", "alpha"],
        ["e", root.id, "", "reply"],
        ["broadcast", "1"],
      ],
    });
    const nested = app.signOwnerAgent({
      kind: 9,
      content: "The crossing is clear again.",
      created_at: created_at + 2,
      tags: [
        ["h", "alpha"],
        ["e", root.id, "", "root"],
        ["e", reply.id, "", "reply"],
        ["broadcast", "1"],
      ],
    });
    const history = app.histories.get("primary/alpha");
    const publish = (event) => {
      history.push(event);
      app.relay.publish("primary", event);
    };
    publish(reply);
    publish(nested);
    const channelRow = ({ id }) =>
      page.locator(`[data-channel-timeline] [data-message-id="${id}"]`);
    for (const event of [reply, nested]) {
      const row = channelRow(event);
      await expect(row).toBeVisible();
      await expect(
        row.getByRole("link", { name: "Thread", exact: true }),
      ).toBeVisible();
    }
    publish(root);
    const rootUrl = `buzz://message?channel=alpha&id=${root.id}&thread=${root.id}`;
    const sourceLink = (event) =>
      channelRow(event).getByRole("link", {
        name: "Thread — River crossing",
        exact: true,
      });
    for (const event of [reply, nested]) {
      await expect(channelRow(event).getByText("Sent from")).toBeVisible();
      await expect(sourceLink(event)).toHaveAttribute("href", rootUrl);
    }
    await sourceLink(nested).click();
    const thread = page.getByRole("complementary", {
      name: "Thread",
      exact: true,
    });
    await expect(
      thread.locator(`[data-message-id="${root.id}"]`),
    ).toBeVisible();
    await thread.getByRole("button", { name: /^View 1 reply/ }).click();
    for (const event of [reply, nested]) {
      const threadReply = thread.locator(`[data-message-id="${event.id}"]`);
      await expect(threadReply).toBeVisible();
      await expect(
        threadReply.getByRole("link", { name: /^Thread/ }),
      ).toHaveCount(0);
    }
  });
});

// Browser-only: layout clipping can blank both the preview and expanded prose
// between React states even when the height transition itself runs correctly.
test("coordination keeps its first line visible throughout expansion and collapse", async ({
  page,
  app,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await open(page, app);
  const root = app.append("primary", "alpha", "Coordination motion check");
  const original = page.locator(
    `[data-channel-timeline] [data-message-id="${root.id}"]`,
  );
  await hoverMessage(original);
  await original.getByRole("button", { name: "Reply", exact: true }).click();
  const thread = page.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  const event = app.append(
    "primary",
    "alpha",
    "Three café names:\n\n1. Corner Cup: Friendly and local.\n2. Common Grounds: A gathering place.\n3. Porchlight Café: Warm and welcoming.\n\n[Nested destination](https://example.com/context)",
    true,
    true,
    root.id,
    undefined,
    [["audience", "agents"]],
  );
  await thread.getByRole("button", { name: /^Show activity history:/ }).click();
  const row = thread.locator(`[data-message-id="${event.id}"]`);
  const toggle = row.getByRole("button", { name: /Three café names:/ });
  await expect(toggle).toBeVisible();
  await settle(page, thread.getByRole("region", { name: "Thread messages" }));
  const result = await row.evaluate(async (row) => {
    const button = row.querySelector("button[aria-expanded]");
    const preview = row.querySelector('[class*="audiencePreview"]');
    if (!preview) throw new Error("Coordination preview is missing");
    // Pane entry can move the whole row while the disclosure animates.
    const textEdge =
      preview.getBoundingClientRect().left - row.getBoundingClientRect().left;
    const failures = [];
    let animated = false;
    // A busy frame can miss the entire transition. Observe its start before
    // clicking; frame samples still check clipping and settlement below.
    const onTransitionStart = (event) => {
      if (
        event.target.matches('[class*="audiencePanel"]') &&
        event.propertyName === "height"
      )
        animated = true;
    };
    row.addEventListener("transitionstart", onTransitionStart);
    const sample = (opening) => {
      const panel = row.querySelector('[class*="audiencePanel"]');
      const preview = row.querySelector('[class*="audiencePreview"]');
      const text = panel?.querySelector("p");
      const panelBox = panel?.getBoundingClientRect();
      const textBox = text?.getBoundingClientRect();
      const previewVisible =
        !!preview && preview.getBoundingClientRect().height > 0;
      const firstLineVisible =
        !!textBox &&
        !!panelBox &&
        Math.min(textBox.bottom, panelBox.bottom) -
          Math.max(textBox.top, panelBox.top) >=
          Number.parseFloat(getComputedStyle(text).lineHeight) / 2;
      if (!previewVisible && !firstLineVisible)
        failures.push(opening ? "opening" : "closing");
      if (
        textBox &&
        Math.abs(textBox.left - row.getBoundingClientRect().left - textEdge) >
          0.5
      )
        failures.push(
          opening ? "opening shifted text" : "closing shifted text",
        );
      const running = panel
        ?.getAnimations()
        .some((animation) => animation.playState === "running");
      return { panel, running };
    };
    try {
      for (const opening of [true, false]) {
        const start = performance.now();
        button.click();
        await new Promise((resolve, reject) => {
          let settled = 0;
          const tick = () => {
            const { panel, running } = sample(opening);
            settled = (
              opening
                ? panel &&
                  !panel.hasAttribute("data-starting-style") &&
                  !running
                : !panel
            )
              ? settled + 1
              : 0;
            if (settled >= 2) resolve();
            else if (performance.now() - start > 5000)
              reject(new Error("Coordination transition did not settle"));
            else requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
      }
    } finally {
      row.removeEventListener("transitionstart", onTransitionStart);
    }
    return { failures, animated };
  });
  expect(result).toEqual({ failures: [], animated: true });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(
    row.getByText("Three café names:", { exact: true }),
  ).toBeVisible();
  await expect(row.getByTestId("inline-add-reaction")).toHaveCount(0);
  // A real nested link owns its handled keyboard gesture; the row still owns
  // the same gesture on its disclosure. Verify each portal's focus return.
  const link = row.getByRole("link", {
    name: "Nested destination",
    exact: true,
  });
  await link.focus();
  await page.keyboard.press("Shift+F10");
  await expect(
    page.getByRole("menuitem", { name: "Open in browser", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("menu", { includeHidden: true })).toHaveCount(1);
  await expect(page.getByRole("menu")).toBeFocused();
  await expect(
    page.getByRole("menuitem", { name: "Copy message", exact: true }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(link).toBeFocused();
  await toggle.focus();
  await page.keyboard.press("Shift+F10");
  await expect(
    page.getByRole("menuitem", { name: "Copy message", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("menu", { includeHidden: true })).toHaveCount(1);
  await expect(page.getByRole("menu")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(toggle).toBeFocused();
});

// Native Tab must discover deferred controls before the browser chooses focus;
// continuation rows have no avatar that could activate them on the way in.
for (const direction of ["forward", "backward"]) {
  test(`Tab enters untouched continuation actions ${direction} without an extra stop`, async ({
    page,
    app,
  }) => {
    await open(page, app);
    await page
      .getByRole("textbox", { name: "Message #Alpha", exact: true })
      .click();
    await page.mouse.move(0, 0);
    const before = app.append(
      "primary",
      "alpha",
      "[Before](https://example.com/before)",
    );
    const target = app.append("primary", "alpha", "Untouched continuation");
    const after = app.append(
      "primary",
      "alpha",
      "Following message",
      true,
      false,
    );
    const row = (event) =>
      page.locator(`[data-channel-timeline] [data-message-id="${event.id}"]`);
    await expect(row(target).locator("[data-stack-previous]")).toBeVisible();
    await expect(row(after)).toBeVisible();
    await settle(page);
    const actions = row(target).getByRole("group", {
      name: "Message actions",
      includeHidden: true,
    });
    await expect(
      actions.getByRole("button", { includeHidden: true }),
    ).toHaveCount(0);
    if (direction === "forward")
      await row(before)
        .getByRole("link", { name: "Before", exact: true })
        .focus();
    else
      await row(after)
        .getByRole("button", { name: /^View .* profile$/ })
        .first()
        .focus();
    await expect(
      actions.getByRole("button", { includeHidden: true }),
    ).toHaveCount(0);
    await page.keyboard.press(direction === "forward" ? "Tab" : "Shift+Tab");
    await expect(
      actions.getByRole("button", {
        name: direction === "forward" ? "Add reaction" : "More message actions",
        exact: true,
      }),
    ).toBeFocused();
    await expect(actions.locator("[data-message-keyboard-time]")).toBeVisible();
    await page.keyboard.press(direction === "forward" ? "Tab" : "Shift+Tab");
    await expect(
      actions.getByRole("button", {
        name: direction === "forward" ? "Reply" : "Copy link",
        exact: true,
      }),
    ).toBeFocused();
  });
}

// Browser-only contracts: actual hover/coarse-pointer layout, portal focus return,
// and opening a real thread then focusing its real editor. Clipboard failures and
// mention matrices live in colocated unit tests, not a browser scenario matrix.
test("message actions reveal, copy, restore focus and reply across responsive layouts", async ({
  page,
  app,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.addInitScript(() => {
    window.copiedMessages = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.copiedMessages.push(text);
        },
      },
    });
  });
  await chooseDefaultSkinTone(page);
  await open(page, app);
  // A peer's message: your own messages never offer Mark as unread.
  const event = app.append(
    "primary",
    "alpha",
    "Message actions browser check",
    true,
    false,
  );
  const row = page.locator(
    `[data-channel-timeline] [data-message-id="${event.id}"]`,
  );
  await expect(row).toBeVisible();
  // Automatic reading flips the menu's read action. Settle it first so the
  // menu does not change under the journey.
  await row.getByText(event.content, { exact: true }).click();
  await expect
    .poll(async () => (await readJournal(page))?.state.frontiers["alpha"] ?? 0)
    .toBeGreaterThanOrEqual(event.created_at);
  // Let that read publish before the journey holds the clock: a held clock
  // would sign it at a time the relay rejects.
  await expect
    .poll(
      async () => {
        const journal = await readJournal(page);
        return (
          !!journal &&
          !journal.pending &&
          journal.acceptedRevision >= journal.revision
        );
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  const actions = row.getByRole("group", { name: "Message actions" });
  await page.mouse.move(0, 0);
  await expect(actions).toHaveCSS("opacity", "0");
  await hoverMessage(row);
  await expect(actions).toHaveCSS("opacity", "1");
  const trigger = row.getByRole("button", { name: "More message actions" });
  await trigger.focus();
  await trigger.press("Enter");
  await expect(
    page.getByRole("menuitem", { name: "Copy message", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await page
    .getByRole("menuitem", { name: "Copy message", exact: true })
    .click();
  await expect(
    page
      .getByRole("region", { name: "App notifications" })
      .getByText("Message copied", { exact: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => window.copiedMessages)).toEqual([
    event.content,
  ]);
  await hoverMessage(row);
  await expect(actions).toHaveCSS("opacity", "1");
  // The toolbar's Copy link stays in view, so its own icon shows the copy: a
  // check for 1.5 seconds, with no toast. Hold the clock so the check stays
  // until it has been read.
  const copyLink = row.getByRole("button", { name: "Copy link", exact: true });
  // A toast on its way out is no longer exposed, so only one still showing
  // counts. The held clock cannot be relied on to finish removing the menu's.
  const notices = page
    .getByRole("region", { name: "App notifications" })
    .getByRole("dialog");
  await pauseClock(page);
  await copyLink.click();
  await expect(copyLink.locator(".tabler-icon-check")).toBeVisible();
  await expect(copyLink).toHaveAccessibleName("Copy link");
  await expect(
    row.getByRole("status").filter({ hasText: /^Copied$/ }),
  ).toHaveCount(1);
  const copiedLink = await page.evaluate(() => window.copiedMessages.at(-1));
  expect(copiedLink).toBe(
    `https://primary.example/open/message?channel=alpha&id=${event.id}`,
  );
  await page.clock.runFor(1500);
  await expect(copyLink.locator(".tabler-icon-link")).toBeVisible();
  // The clock a toast mounts on has run. The click dismissed the menu's
  // "Message copied", and the toolbar raised no toast of its own.
  await expect(notices).toHaveCount(0);
  await page.clock.resume();
  await hoverMessage(row);
  await row.getByRole("button", { name: "Reply", exact: true }).click();
  const panel = page.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  const root = panel.locator(`[data-message-id="${event.id}"]`);
  await expect(root).toBeVisible();
  // A pointer click leaves focus on the control. Once the copy's check has
  // had its 1.5 seconds, the bar follows hover again.
  await hoverMessage(row);
  await pauseClock(page);
  await copyLink.click();
  await page.mouse.move(0, 0);
  await page.clock.runFor(1500);
  await expect(actions).toHaveCSS("opacity", "0");
  await page.clock.resume();
  // Tab only exercises the keyboard path if focus is still on Copy link, so
  // it lands on the row's next control. Copy link stays focusable while it
  // copies, so focus never falls back to the body.
  await expect(copyLink).toBeFocused();
  // Keyboard focus still reveals it while the mouse is elsewhere.
  await page.keyboard.press("Tab");
  await expect(actions).toHaveCSS("opacity", "1");
  // Assistive presses arrive without navigation keydowns; focus alone reveals
  // the bar. Clicking plain text first clears the keyboard-modality flag.
  const menu = page.getByRole("menu");
  await row.getByText(event.content, { exact: true }).click();
  await page.mouse.move(0, 0);
  await trigger.focus();
  // Script focus after a pointer click stays quiet.
  await expect(actions).toHaveCSS("opacity", "0");
  await trigger.press("Enter");
  await expect(
    page.getByRole("menuitem", { name: "Copy message", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(actions).toHaveCSS("opacity", "1");
  // Keyboard dismissal restores focus even when the menu was pointer-opened.
  // Waiting for deferred initial focus keeps Escape off the trigger.
  await hoverMessage(row);
  await trigger.click();
  await expect(menu).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.mouse.move(0, 0);
  await expect(actions).toHaveCSS("opacity", "1");
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  // Keyboard opening focuses the first item; Mark unread leads a managed row.
  await expect(
    page.getByRole("menuitem", { name: "Mark as unread", exact: true }),
  ).toBeFocused();
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  // Pointer-only selection still leaves the bar free to follow hover.
  await hoverMessage(row);
  await trigger.click();
  await expect(menu).toBeFocused();
  await page
    .getByRole("menuitem", { name: "Copy message", exact: true })
    .click();
  await expect(menu).toHaveCount(0);
  await expect(trigger).not.toBeFocused();
  await page.mouse.move(0, 0);
  await expect(actions).toHaveCSS("opacity", "0");
  // Copy feedback overlays the thread; let it expire with the pointer outside
  // before exercising the message controls beneath it.
  await expect(
    page.getByRole("region", { name: "App notifications" }).getByRole("dialog"),
  ).toHaveCount(0);
  await hoverMessage(root);
  await root.getByRole("button", { name: "Add reaction", exact: true }).click();
  await page.locator('em-emoji-picker input[type="search"]').fill("thumbsup");
  await page
    .locator("em-emoji-picker")
    .getByRole("button", { name: "👍", exact: true })
    .click();
  await expect(
    root.getByRole("button", {
      name: "👍: You",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    row.getByRole("button", {
      name: "👍: You",
      exact: true,
    }),
  ).toBeVisible();
  await root.getByRole("button", { name: "👍: You", exact: true }).click();
  await expect(
    root.getByRole("button", { name: "👍: You", exact: true }),
  ).toHaveCount(0);
  await expect(
    row.getByRole("button", { name: "👍: You", exact: true }),
  ).toHaveCount(0);
  await expect
    .poll(
      () =>
        app.report.publications.filter(({ event }) => event.kind === 5).length,
    )
    .toBe(1);
  const added = app.report.publications.find(
    ({ event }) => event.kind === 7,
  ).event;
  const removed = app.report.publications.find(
    ({ event }) => event.kind === 5,
  ).event;
  expect(added.tags).toContainEqual(["e", event.id]);
  expect(removed.tags).toContainEqual(["e", added.id]);
  expect(removed.pubkey).toBe(added.pubkey);
  await hoverMessage(root);
  await root.getByRole("button", { name: "Reply", exact: true }).click();
  const replyBox = panel.getByRole("textbox", {
    name: "Reply to thread",
    exact: true,
  });
  await expect(replyBox).toBeFocused();
  await replyBox.fill("Keep this reply draft");
  await hoverMessage(row);
  await hoverMessage(row);
  await row.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(replyBox).toBeFocused();
  await expect(replyBox).toHaveText("Keep this reply draft");
  await hoverMessage(root);
  await root.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(
    panel.getByRole("textbox", { name: "Reply to thread", exact: true }),
  ).toBeFocused();
  await page
    .locator(
      '.buzz-tabs-item:has([data-tab-value^="thread:"][aria-selected="true"]) > button:not([role="tab"]), button[aria-label="Close thread"]',
    )
    .click();
  await expect(
    row.getByRole("button", { name: "Reply", exact: true }),
  ).toBeFocused();

  // A broadcast reply must open its owning thread for composition, not reveal
  // the selected reply and steal focus back from the editor.
  const broadcast = app.histories
    .get("primary/alpha")
    .find((item) => item.content === "Broadcast reply");
  if (!broadcast) throw new Error("Expected broadcast reply fixture");
  const broadcastRow = page.locator(
    `[data-channel-timeline] [data-message-id="${broadcast.id}"]`,
  );
  // Closing retains the split until its transition finishes. Establish the
  // final row geometry before placing the pointer over the next message.
  await expect(page.locator("[data-panel-dock][data-closing]")).toHaveCount(0);
  await hoverMessage(broadcastRow);
  await broadcastRow
    .getByRole("button", { name: "Reply", exact: true })
    .click();
  await expect(replyBox).toBeFocused();
  await page
    .locator(
      '.buzz-tabs-item:has([data-tab-value^="thread:"][aria-selected="true"]) > button:not([role="tab"]), button[aria-label="Close thread"]',
    )
    .click();
  await broadcastRow.getByRole("button", { name: /^View thread:/ }).click();
  await expect(
    panel.locator(`[data-message-id="${broadcast.id}"]`),
  ).toBeFocused();
  await page
    .locator(
      '.buzz-tabs-item:has([data-tab-value^="thread:"][aria-selected="true"]) > button:not([role="tab"]), button[aria-label="Close thread"]',
    )
    .click();

  // A Send to channel copy is a separate top-level event. Until it has
  // replies of its own, Reply on it continues the thread it was sent from
  // instead of starting a second thread under the copy.
  const copy = app.append(
    "primary",
    "alpha",
    "Sent to channel copy",
    true,
    true,
    undefined,
    undefined,
    [["buzz:sent-from-thread", event.id, event.content]],
  );
  const copyRow = page.locator(
    `[data-channel-timeline] [data-message-id="${copy.id}"]`,
  );
  await expect(page.locator("[data-panel-dock][data-closing]")).toHaveCount(0);
  await hoverMessage(copyRow);
  await copyRow.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(root).toBeVisible();
  await expect(replyBox).toBeFocused();
  await expect(replyBox).toHaveText("Keep this reply draft");
  await expect(panel.locator(`[data-message-id="${copy.id}"]`)).toHaveCount(0);
  await page
    .locator(
      '.buzz-tabs-item:has([data-tab-value^="thread:"][aria-selected="true"]) > button:not([role="tab"]), button[aria-label="Close thread"]',
    )
    .click();

  // A copy whose original was deleted: once its thread reads without a root,
  // Reply on the copy starts a thread under the copy, which has a composer.
  const orphan = app.append(
    "primary",
    "alpha",
    "Copy of a deleted thread",
    true,
    true,
    undefined,
    undefined,
    [["buzz:sent-from-thread", "f".repeat(64), "Deleted original"]],
  );
  const orphanRow = page.locator(
    `[data-channel-timeline] [data-message-id="${orphan.id}"]`,
  );
  await expect(page.locator("[data-panel-dock][data-closing]")).toHaveCount(0);
  await hoverMessage(orphanRow);
  await orphanRow.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(panel.getByText("Original message unavailable.")).toBeVisible();
  await expect(replyBox).toHaveCount(0);
  await hoverMessage(orphanRow);
  await orphanRow.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(panel.locator(`[data-message-id="${orphan.id}"]`)).toBeVisible();
  await expect(replyBox).toBeFocused();
  for (let tabs = 0; tabs < 2; tabs++)
    await page
      .locator(
        '.buzz-tabs-item:has([data-tab-value^="thread:"][aria-selected="true"]) > button:not([role="tab"]), button[aria-label="Close thread"]',
      )
      .click();
  await expect(panel).toHaveCount(0);

  // The same, when the deleted original is first opened from the copy's
  // Sent from link: that read, too, confirms it missing, so Reply on the copy
  // reaches the copy's own thread instead of the unavailable original.
  const linked = app.append(
    "primary",
    "alpha",
    "Copy linked to a deleted thread",
    true,
    true,
    undefined,
    undefined,
    [["buzz:sent-from-thread", "e".repeat(64), "Linked deleted original"]],
  );
  const linkedRow = page.locator(
    `[data-channel-timeline] [data-message-id="${linked.id}"]`,
  );
  await expect(page.locator("[data-panel-dock][data-closing]")).toHaveCount(0);
  await linkedRow
    .getByRole("link", { name: /Linked deleted original/ })
    .click({ button: "right" });
  await page
    .getByRole("menu")
    .getByRole("menuitem", { name: "Open link", exact: true })
    .click();
  await expect(panel.getByText("This message isn’t available.")).toBeVisible();
  await hoverMessage(linkedRow);
  await linkedRow.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(panel.locator(`[data-message-id="${linked.id}"]`)).toBeVisible();
  await expect(replyBox).toBeFocused();
  for (let tabs = 0; tabs < 2; tabs++)
    await page
      .locator(
        '.buzz-tabs-item:has([data-tab-value^="thread:"][aria-selected="true"]) > button:not([role="tab"]), button[aria-label="Close thread"]',
      )
      .click();
  await expect(panel).toHaveCount(0);
  for (const width of [900, 603, 390]) {
    await page.setViewportSize({ width, height: 850 });
    await settle(page);
    await edge(page, -1);
    await page.mouse.move(0, 0);
    await page.mouse.click(0, 0);
    await expect(actions).toHaveCSS("opacity", "0");
    await hoverMessage(row);
    await expect(actions).toHaveCSS("opacity", "1");
    // The click left keyboard navigation, so this is a pointer reveal and its
    // entry keeps its time. Only keyboard reveal, in the journey below, is
    // immediate.
    await expect(page.locator("html")).not.toHaveAttribute(
      "data-keyboard-navigation",
    );
    await expect(actions).not.toHaveCSS("animation-duration", "0s");
    await expect(
      row.getByRole("button", { name: "Copy link", exact: true }),
    ).toBeVisible();
    await trigger.click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    const bounds = await menu.boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    await page.keyboard.press("Escape");
    // Escape starts the exit; its deferred focus return must finish before the
    // next resize/pointer transition, or that old return can reopen the bar.
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
  }
  await page.screenshot({
    path: test.info().outputPath("message-actions-narrow.png"),
  });
});

// Browser-only: jsdom has neither CSS animations nor native popovers. An arrow
// key typed in the composer turns keyboard navigation on, so the bar opens
// with no entry motion. The pointer press on More then clears that flag under
// the open bar; replaying the entry there resizes the bar and moves the menu
// anchored to it.
test("a pointer press on More after keyboard input leaves the open toolbar in place", async ({
  page,
  app,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await open(page, app);
  const event = app.append("primary", "alpha", "Steady toolbar check");
  const row = page.locator(
    `[data-channel-timeline] [data-message-id="${event.id}"]`,
  );
  await expect(row).toBeVisible();
  await settle(page);
  const composer = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  await composer.click();
  await composer.press("ArrowLeft");
  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-keyboard-navigation");
  const actions = row.getByRole("group", { name: "Message actions" });
  await hoverMessage(row);
  await expect(actions).toHaveCSS("opacity", "1");
  // Keyboard reveal gives the entry no time rather than removing it. Were the
  // entry absent, nothing could restart and the check after the press would
  // pass without proving anything.
  await expect(actions).not.toHaveCSS("animation-name", "none");
  await expect(actions).toHaveCSS("animation-duration", "0s");
  // Keyboard reveal skips the entry, but the entry still spans its pointer
  // duration (at most --duration-state) from the moment the bar opened, and a
  // press inside that span resumes its last frames. A person presses later,
  // so let the span pass on the clock that times the entry. That clock counts
  // milliseconds and the token is served in seconds, so convert by unit, and
  // fail on a token that is not a time: a span of 0.15 or NaN ends the wait
  // after one frame.
  await actions.evaluate(async (bar) => {
    const token = getComputedStyle(bar)
      .getPropertyValue("--duration-state")
      .trim();
    const [, amount, unit] = /^(\d*\.?\d+)(m?s)$/.exec(token) ?? [];
    const span = Number(amount) * (unit === "s" ? 1000 : 1);
    if (!(span > 0))
      throw new Error(`--duration-state is not a positive time: "${token}"`);
    const opened = document.timeline.currentTime;
    while (document.timeline.currentTime - opened < span)
      await new Promise(requestAnimationFrame);
  });
  const before = await actions.evaluate((bar) => {
    window.messageActionAnimations = [];
    bar.addEventListener("animationstart", (event) => {
      if (event.target === bar)
        window.messageActionAnimations.push(event.animationName);
    });
    return bar.getBoundingClientRect().toJSON();
  });
  await row.getByRole("button", { name: "More message actions" }).click();
  await expect(
    page.getByRole("menuitem", { name: "Copy message", exact: true }),
  ).toBeVisible();
  // The test proves nothing unless the press really left keyboard navigation
  // and gave the open bar's entry a duration again, which a restart needs.
  await expect(root).not.toHaveAttribute("data-keyboard-navigation");
  await expect(actions).not.toHaveCSS("animation-duration", "0s");
  // The rendering update after the press is the one that reports a restart.
  await frames(page);
  expect(
    await actions.evaluate((bar) => ({
      started: window.messageActionAnimations,
      rect: bar.getBoundingClientRect().toJSON(),
    })),
  ).toEqual({ started: [], rect: before });
});

// Browser-only: an engine moves focus off a button that becomes natively
// disabled, and the floating bar closes once focus has left its row. jsdom
// does neither, and a clipboard that answers at once hides both.
test("keyboard Copy link keeps its focus, toolbar and check while a slow clipboard writes", async ({
  page,
  app,
}) => {
  await page.addInitScript(() => {
    // Each write waits until the test finishes it.
    window.clipboardWrites = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (text) =>
          new Promise((finish) => {
            window.clipboardWrites.push({ text, finish });
          }),
      },
    });
  });
  await open(page, app);
  await page
    .getByRole("textbox", { name: "Message #Alpha", exact: true })
    .click();
  await page.mouse.move(0, 0);
  const before = app.append(
    "primary",
    "alpha",
    "[Before](https://example.com/before)",
  );
  const event = app.append("primary", "alpha", "Keyboard link copy check");
  // A row after it keeps the group's avatar out of the Tab path to its toolbar.
  const after = app.append("primary", "alpha", "Following continuation");
  const row = page.locator(
    `[data-channel-timeline] [data-message-id="${event.id}"]`,
  );
  await expect(
    page.locator(`[data-channel-timeline] [data-message-id="${after.id}"]`),
  ).toBeVisible();
  await settle(page);
  const actions = row.getByRole("group", { name: "Message actions" });
  const copyLink = row.getByRole("button", { name: "Copy link", exact: true });
  await page
    .locator(`[data-channel-timeline] [data-message-id="${before.id}"]`)
    .getByRole("link", { name: "Before", exact: true })
    .focus();
  for (const name of ["Add reaction", "Reply", "Copy link"]) {
    await page.keyboard.press("Tab");
    await expect(
      actions.getByRole("button", { name, exact: true }),
    ).toBeFocused();
  }
  await expect(actions).toHaveCSS("opacity", "1");

  await page.keyboard.press("Enter");
  const writes = () =>
    page.evaluate(() => window.clipboardWrites.map((write) => write.text));
  const link = `https://primary.example/open/message?channel=alpha&id=${event.id}`;
  await expect.poll(writes).toEqual([link]);
  // The write is still out. The button refuses another press, yet keeps
  // focus, so its row keeps the toolbar.
  await expect(copyLink).toBeFocused();
  await expect(copyLink).toHaveAttribute("aria-disabled", "true");
  await expect(actions).toHaveCSS("opacity", "1");
  await page.keyboard.press("Enter");

  // Hold the clock so the check stays until it has been read.
  await pauseClock(page);
  await page.evaluate(() => window.clipboardWrites[0].finish());
  await expect(copyLink.locator(".tabler-icon-check")).toBeVisible();
  await expect(copyLink).toBeFocused();
  await expect(actions).toHaveCSS("opacity", "1");
  await expect(
    row.getByRole("status").filter({ hasText: /^Copied$/ }),
  ).toHaveCount(1);
  expect(await writes()).toEqual([link]);
  await page.clock.runFor(1500);
  await expect(copyLink.locator(".tabler-icon-link")).toBeVisible();
  await expect(copyLink).toBeFocused();
  await expect(actions).toHaveCSS("opacity", "1");
  await page.clock.resume();
});

// Browser-only: the toolbar is a top-layer popover that opens and closes with
// real hover over laid-out rows.
test("a pressed Copy link holds its toolbar open through a slow write and its check after the pointer leaves, and a refused write releases it", async ({
  page,
  app,
}) => {
  await page.addInitScript(() => {
    // Each write waits until the test finishes or refuses it.
    window.clipboardWrites = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: () =>
          new Promise((finish, refuse) => {
            window.clipboardWrites.push({ finish, refuse });
          }),
      },
    });
  });
  await open(page, app);
  const [copied, other] = ["Link copy hold check", "Another message"].map(
    (text) => {
      const event = app.append("primary", "alpha", text);
      const row = page.locator(
        `[data-channel-timeline] [data-message-id="${event.id}"]`,
      );
      return {
        row,
        actions: row.getByRole("group", { name: "Message actions" }),
      };
    },
  );
  await expect(other.row).toBeVisible();
  await settle(page);
  const composer = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  const copyLink = copied.row.getByRole("button", {
    name: "Copy link",
    exact: true,
  });
  const check = copyLink.locator(".tabler-icon-check");
  const announced = copied.row
    .getByRole("status")
    .filter({ hasText: /^Copied$/ });
  const writes = () => page.evaluate(() => window.clipboardWrites.length);
  await hoverMessage(copied.row);
  await expect(copied.actions).toHaveCSS("opacity", "1");
  // Hold the clock so the check stays until the pointer has come and gone.
  await pauseClock(page);
  await copyLink.click();
  await expect.poll(writes).toBe(1);

  // The pointer leaves while the clipboard is still writing. Another message
  // shows its own toolbar; the pressed one stays for its result.
  await hoverMessage(other.row);
  await expect(other.actions).toHaveCSS("opacity", "1");
  await expect(copied.actions).toHaveCSS("opacity", "1");
  // Off every message, as on the way to paste. The other toolbar closing
  // shows that hover has been heard; the pressed one is held all the same.
  await composer.hover();
  await expect(other.actions).toHaveCSS("opacity", "0");
  await expect(copied.actions).toHaveCSS("opacity", "1");
  await expect(announced).toHaveCount(0);

  // The write lands in a toolbar that is still open, and is announced there.
  await page.evaluate(() => window.clipboardWrites[0].finish());
  await expect(announced).toHaveCount(1);
  await expect(check).toBeVisible();
  await expect(copied.actions).toHaveCSS("opacity", "1");

  // The check reverts after its 1.5 seconds and the toolbar closes with it.
  await page.clock.runFor(1500);
  await expect(copied.actions).toHaveCSS("opacity", "0");
  await expect(check).toHaveCount(0);
  await page.clock.resume();
  // It follows hover as before.
  await hoverMessage(copied.row);
  await expect(copied.actions).toHaveCSS("opacity", "1");
  await page.mouse.move(0, 0);
  await expect(copied.actions).toHaveCSS("opacity", "0");

  // A refused write has no check to show: the toast reports it, and the
  // toolbar stops being held as soon as the refusal arrives.
  await hoverMessage(copied.row);
  await copyLink.click();
  await expect.poll(writes).toBe(2);
  await composer.hover();
  await expect(copied.actions).toHaveCSS("opacity", "1");
  await page.evaluate(() =>
    window.clipboardWrites[1].refuse(
      new DOMException("denied", "NotAllowedError"),
    ),
  );
  await expect(
    page
      .getByRole("region", { name: "App notifications" })
      .getByText(/^Couldn’t copy\./),
  ).toBeVisible();
  await expect(copied.actions).toHaveCSS("opacity", "0");
  await expect(announced).toHaveCount(0);
});

// Browser-only: clipboard -> rendered Markdown -> cross-conversation navigation
// must finish with the actual virtual row visible and focused.
test("copied Buzz links and the desktop alias reveal their destination from a conversation", async ({
  page,
  app,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.copiedMessageLink = text;
        },
      },
    });
  });
  await open(page, app);
  const event = app.append("primary", "alpha", "Shared destination");
  const row = page.locator(
    `[data-channel-timeline] [data-message-id="${event.id}"]`,
  );
  await hoverMessage(row);
  await row.getByRole("button", { name: "Copy link", exact: true }).click();
  const copiedLink = `https://primary.example/open/message?channel=alpha&id=${event.id}`;
  await expect
    .poll(() => page.evaluate(() => window.copiedMessageLink))
    .toBe(copiedLink);
  const sharedConversation = page
    .getByRole("navigation", { name: "Subscribed channels" })
    .getByRole("button", { name: "Alice Fixture", exact: true });
  await sharedConversation.click();
  const sharedChannel = await page
    .locator("[data-channel-timeline]")
    .getAttribute("data-channel-timeline");
  app.append(
    "primary",
    sharedChannel,
    `${copiedLink}\n\n[Desktop alias](buzz://channel/alpha/${event.id})`,
  );
  // The pasted HTTPS /open/ link renders with the message preview pill and hover card.
  const pastedAnchor = page.locator(
    `[data-channel-timeline] a[href="${copiedLink}"]`,
  );
  await expect(pastedAnchor).toContainText(/in #Alpha/);
  await expect(
    pastedAnchor.locator('[data-link-kind="message"]'),
  ).toBeVisible();
  await pastedAnchor.hover();
  await expect(
    page
      .getByRole("link", { name: "Message preview" })
      .getByText("Shared destination"),
  ).toBeVisible();
  for (const href of [copiedLink, `buzz://channel/alpha/${event.id}`]) {
    await sharedConversation.click();
    await page.locator(`[data-channel-timeline] a[href="${href}"]`).click();
    await expect(row).toBeVisible();
    await expect(row).toBeFocused();
  }
});

test("DM actions open the correct reply thread", async ({ page, app }) => {
  await chooseDefaultSkinTone(page);
  await open(page, app);
  await page
    .getByRole("navigation", { name: "Subscribed channels" })
    .getByRole("button", { name: "Alice Fixture", exact: true })
    .click();
  const timeline = page.locator("[data-channel-timeline]");
  const channel = await timeline.getAttribute("data-channel-timeline");
  const event = app.append("primary", channel, "DM menu check");
  const row = timeline.locator(`[data-message-id="${event.id}"]`);
  await hoverMessage(row);
  await row.getByRole("button", { name: "Add reaction", exact: true }).click();
  await page.locator('em-emoji-picker input[type="search"]').fill("thumbsup");
  await page
    .locator("em-emoji-picker")
    .getByRole("button", { name: "👍", exact: true })
    .click();
  await expect(
    row.getByRole("button", {
      name: "👍: You",
      exact: true,
    }),
  ).toBeVisible();
  await row.getByRole("button", { name: "👍: You", exact: true }).click();
  await expect(
    row.getByRole("button", { name: "👍: You", exact: true }),
  ).toHaveCount(0);
  await expect
    .poll(
      () =>
        app.report.publications.filter(({ event }) => event.kind === 5).length,
    )
    .toBe(1);
  const added = app.report.publications.find(
    ({ event }) => event.kind === 7,
  ).event;
  const removed = app.report.publications.find(
    ({ event }) => event.kind === 5,
  ).event;
  expect(added.tags).toContainEqual(["e", event.id]);
  expect(removed.tags).toContainEqual(["e", added.id]);
  expect(removed.pubkey).toBe(added.pubkey);
  await hoverMessage(row);
  await row.getByRole("button", { name: "More message actions" }).click();
  await expect(
    page.getByRole("menuitem", { name: "Copy message", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await hoverMessage(row);
  await row.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(
    page
      .getByRole("complementary", { name: "Thread", exact: true })
      .locator(`[data-message-id="${event.id}"]`),
  ).toBeVisible();
  const replyBox = page.getByRole("textbox", {
    name: "Reply to thread",
    exact: true,
  });
  await expect(replyBox).toBeFocused();
  await hoverMessage(row);
  await hoverMessage(row);
  await row.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(replyBox).toBeFocused();
});

test.describe("touch", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 850 } });
  test("opens the message menu without hover", async ({ page, app }) => {
    // This checks touch access, not live-append scrolling. Include the message
    // in initial history so open() settles its layout before the single tap.
    const event = app.append("primary", "alpha", "Touch menu check", false);
    await open(page, app);
    const row = page.locator(
      `[data-channel-timeline] [data-message-id="${event.id}"]`,
    );
    const actions = row.getByRole("group", { name: "Message actions" });
    await expect(actions).toHaveCSS("opacity", "1");
    await row.getByRole("button", { name: "More message actions" }).tap();
    await expect(
      page.getByRole("menuitem", { name: "Copy message", exact: true }),
    ).toBeVisible();
  });
});

// Native geometry and hit testing protect prose/link access while controls reveal.
test("narrow timeline continuation actions never cover prose or move adjacent rows", async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 390, height: 950 });
  await open(page, app);
  app.append("primary", "alpha", "Start a compact group");
  const event = app.append(
    "primary",
    "alpha",
    "Read [this reference](https://example.com/reference)",
  );
  const next = app.append("primary", "alpha", "Next message");
  const row = page.locator(
    `[data-channel-timeline] [data-message-id="${event.id}"]`,
  );
  const following = page.locator(
    `[data-channel-timeline] [data-message-id="${next.id}"]`,
  );
  await expect(row.locator("[data-stack-previous]")).toBeVisible();
  await expect(following).toBeVisible();
  const actions = row.getByRole("group", { name: "Message actions" });
  const link = row.getByRole("link", { name: /this reference/ });
  await page.mouse.move(0, 0);
  await expect(actions).toHaveCSS("opacity", "0");
  await settle(page);
  const expectClockHidden = async () => {
    await expect(row.locator("time")).toHaveClass(/sr-only/);
    await expect(row.locator("time")).toHaveCSS("position", "absolute");
  };
  const baseline = await following.boundingBox();
  for (const mode of ["hover", "focus"]) {
    if (mode === "hover")
      await row.locator("[data-message-action-anchor]").hover();
    else {
      await page.mouse.move(0, 0);
      await page.keyboard.press("ArrowRight");
      await row.getByRole("button", { name: "More message actions" }).focus();
    }
    await expect
      .poll(() =>
        actions.evaluate((bar) => {
          const bubble = bar
            .closest("[data-layout]")
            .querySelector("[data-message-action-anchor]")
            .getBoundingClientRect();
          return bar.getBoundingClientRect().top < bubble.top;
        }),
      )
      .toBe(true);
    await expect(actions).toHaveCSS("opacity", "1");
    const prose = await row.locator("p").first().boundingBox();
    const toolbar = await actions.boundingBox();
    expect(
      toolbar.y + toolbar.height <= prose.y ||
        toolbar.x + toolbar.width <= prose.x ||
        toolbar.y >= prose.y + prose.height ||
        toolbar.x >= prose.x + prose.width,
    ).toBe(true);
    await expect(actions).toHaveCSS("position", "fixed");
    expect((await following.boundingBox()).y).toBe(baseline.y);
    await expectClockHidden();
    await expect
      .poll(() =>
        link.evaluate((node) => {
          // Wrapped inline links have separate hit regions; the union box
          // includes empty space beside shorter lines.
          const fragments = Array.from(node.getClientRects());
          return (
            fragments.length > 0 &&
            fragments.every((rect) =>
              node.contains(
                document.elementFromPoint(rect.x + rect.width / 2, rect.y + 1),
              ),
            )
          );
        }),
      )
      .toBe(true);
  }
  // Start on ordinary prose, not the link's native drag target.
  await hoverMessage(row);
  const prose = await row
    .locator("p")
    .first()
    .evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node.firstChild);
      const { x, y, width, height } = range.getBoundingClientRect();
      return { x, y, width, height };
    });
  // Aim at one of the link's line fragments: when it wraps, its union box
  // includes prose before the first line and gaps between lines.
  const fragmentPoint = (which) =>
    link.evaluate((node, which) => {
      const fragments = Array.from(node.getClientRects());
      const rect = fragments[which === "first" ? 0 : fragments.length - 1];
      return {
        x: which === "first" ? rect.left + rect.width / 2 : rect.right - 1,
        y: rect.top + rect.height / 2,
      };
    }, which);
  const end = await fragmentPoint("last");
  await page.mouse.move(prose.x + 1, prose.y + 1);
  await expect(actions).toHaveCSS("opacity", "1");
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 10 });
  await page.mouse.up();
  await expect
    .poll(() => page.evaluate(() => getSelection()?.toString()))
    .toContain("reference");
  await page.evaluate(() => getSelection()?.removeAllRanges());
  // The first line must receive a real pointer press, not just have a clear
  // center. Prevent navigation while observing the link's native click.
  await link.evaluate((node) => {
    node.addEventListener(
      "click",
      (event) => {
        event.preventDefault();
        node.dataset.clicked = "true";
      },
      { once: true },
    );
  });
  const first = await fragmentPoint("first");
  await page.mouse.move(first.x, first.y);
  await expect
    .poll(() =>
      link.evaluate(
        (node, { x, y }) => node.contains(document.elementFromPoint(x, y)),
        first,
      ),
    )
    .toBe(true);
  await page.mouse.down();
  await page.mouse.up();
  await expect(link).toHaveAttribute("data-clicked", "true");
  // Chromium retains focus on the clicked link. Return to the composer.
  await page
    .getByRole("textbox", { name: "Message #Alpha", exact: true })
    .focus();
  await page.mouse.move(0, 0);
  await page.setViewportSize({ width: 900, height: 950 });
  await settle(page);
  await page.evaluate(() =>
    document.documentElement.style.setProperty("--buzz-text-scale", "2"),
  );
  // Let the virtual list reconcile resized rows before binding a scroll action
  // to a node that text scaling can replace. This observes layout, not a delay.
  await settle(page);
  await row.scrollIntoViewIfNeeded();
  await settle(page);
  await expectClockHidden();
});

test("historical single-day DMs and their threads expose dates without hover", async ({
  page,
  app,
}) => {
  await open(page, app);
  await page
    .getByRole("navigation", { name: "Subscribed channels" })
    .getByRole("button", { name: "Alice Fixture", exact: true })
    .click();
  const timeline = page.locator("[data-channel-timeline]");
  const channel = await timeline.getAttribute("data-channel-timeline");
  const event = app.append("primary", channel, "Historical message");
  const row = timeline.locator(`[data-message-id="${event.id}"]`);
  await expect(row).toBeVisible();
  const day = await page.evaluate((seconds) => {
    const date = new Date(seconds * 1000);
    return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
      .map((part) => String(part).padStart(2, "0"))
      .join("-");
  }, event.created_at);
  await page.mouse.move(0, 0);
  await expect(timeline.locator(`[data-day="${day}"]`)).toBeVisible();
  await expect(
    timeline.getByRole("button", { name: "Load older messages" }),
  ).toHaveCount(0);
  const reply = row.getByRole("button", { name: "Reply", exact: true });
  // Start real keyboard navigation so the untouched row prepares its controls.
  await page.keyboard.press("Tab");
  await reply.focus();
  await reply.press("Enter");
  const thread = page.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  // The original's byline names its day; the thread has no leading day divider.
  const original = thread.locator(`[data-message-id="${event.id}"]`);
  const timestamp = original.locator('time > span[aria-hidden="true"]');
  await expect(timestamp).toHaveText(/ at /);
  await expect(timestamp).toBeVisible();
  await expect(original.locator("[data-day]")).toHaveCount(0);
});

// Browser-only: live timeline/thread grouping must preserve real native focus
// and Tab's next destination while the focused avatar retires on blur.
test("live grouped appends preserve avatar focus in channel and thread", async ({
  page,
  app,
}) => {
  await open(page, app);
  const root = app.histories
    .get("primary/alpha")
    .find((event) => event.content === "Thread root 0");
  for (const mode of ["channel", "thread"]) {
    let container = page.locator("[data-channel-timeline]");
    let composer = page.getByRole("textbox", {
      name: "Message #Alpha",
      exact: true,
    });
    if (mode === "thread") {
      await page
        .locator(`[data-channel-timeline] [data-message-id="${root.id}"]`)
        .getByRole("button", { name: /^View thread:/ })
        .click();
      const panel = page.getByRole("complementary", {
        name: "Thread",
        exact: true,
      });
      container = panel;
      composer = panel.getByRole("textbox", {
        name: "Reply to thread",
        exact: true,
      });
    }
    const append = (text) =>
      app.append(
        "primary",
        "alpha",
        text,
        true,
        true,
        mode === "thread" ? root.id : undefined,
      );
    const first = append(`Focused ${mode} message`);
    const row = container.locator(`[data-message-id="${first.id}"]`);
    const avatar = row
      .getByRole("button", { name: /^View .* profile$/ })
      .first();
    await expect(avatar).toBeVisible();
    await settle(page);
    await page.keyboard.press("Tab");
    await avatar.focus();
    const preview = page.getByRole("dialog", { name: /profile preview$/ });
    await expect(preview).toBeVisible();
    const second = append(`Next ${mode} message`);
    await expect(row.locator("[data-stack-next]")).toBeVisible();
    await expect(avatar).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(
      preview.getByRole("button", { name: "View profile", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(preview).toBeHidden();
    await page.keyboard.press("Tab");
    await expect(
      row.getByRole("button", { name: "Add reaction", exact: true }),
    ).toBeFocused();
    await expect(avatar).toHaveCount(1);
    await expect(
      container
        .locator(`[data-message-id="${second.id}"]`)
        .getByRole("button", { name: /^View .* profile$/ }),
    ).toHaveCount(0);
    await composer.focus();
    append(`Another ${mode} message`);
    await expect(
      container.locator(`[data-message-id="${second.id}"] [data-stack-next]`),
    ).toBeVisible();
    await expect(composer).toBeFocused();
  }
});
