import { createHash } from "node:crypto";
import { test, expect } from "./fixture.mjs";
import { openPage, selectSettingsSection, sendOnlyTo } from "./navigation.mjs";

const chat = "33333333-3333-4333-8333-333333333333";
const agent =
  "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
test.use({
  productionBroker: true,
  localAgentActivity: "resumable",
  channelIds: [chat],
  channelNames: { [chat]: "Alpha" },
  soloChannels: [chat],
  ownSoloChannels: [chat],
  sessionMembers: { [chat]: [agent] },
  historyCounts: { [chat]: 1 },
});

// Real host wiring, keyboard send, queued-row geometry and native agent completion
// projection. External work and relay identities are controlled test fixtures.
test("Solo queues follow-ups, keeps typing intact, and offers Send now", async ({
  page,
  app,
}, testInfo) => {
  const { editor, first } = await startWorkingAgent(page, app);
  await editor.press("End");
  await editor.pressSequentially("Queued follow-up");
  await editor.press("Enter");
  const queue = page.getByRole("region", { name: "Queued follow-ups" });
  await expect(queue).toContainText("Queued follow-up");
  await editor.press("End");
  await editor.pressSequentially("Keep typing");
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    const button = queue.getByRole("button", { name: "Send", exact: true });
    await expect(button).toBeVisible();
    await editor.focus();
    await page.mouse.move(0, 0);
    await expect(
      queue.getByRole("button", { name: "Remove queued message" }),
    ).toHaveCSS("opacity", "1");
    await expect(
      queue.getByRole("button", { name: "Remove queued message" }),
    ).toHaveCSS("pointer-events", "auto");
    await expect(button.locator("svg")).toBeVisible();
    await page.mouse.move(0, 0);
    await queue.getByRole("button", { name: "Remove queued message" }).focus();
    await page.keyboard.press("Tab");
    await expect(
      queue.getByRole("button", { name: "Edit queued message" }),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(button).toBeFocused();
    await editor.focus();
    const box = await button.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    const queueBox = await queue.boundingBox();
    const composerBox = await editor
      .locator("xpath=ancestor::form")
      .boundingBox();
    expect(queueBox.x).toBe(composerBox.x);
    expect(queueBox.width).toBe(composerBox.width);
    const trashBox = await queue
      .getByRole("button", { name: "Remove queued message" })
      .boundingBox();
    expect(trashBox.x + trashBox.width).toBeLessThan(box.x);
    expect(trashBox.height).toBe(box.height);
    expect(trashBox.width).toBe(box.width);
    const rowBox = await queue.getByRole("listitem").boundingBox();
    const menuBox = await queue
      .getByRole("button", { name: "Edit queued message" })
      .boundingBox();
    expect(menuBox.x + menuBox.width).toBeLessThan(box.x);
    const endBox = box;
    const composerSend = page.getByRole("button", {
      name: "Send message",
      exact: true,
    });
    const composerSendBox = await composerSend.boundingBox();
    expect(composerSendBox.width).toBe(composerSendBox.height);
    const radius = await queue
      .getByRole("listitem")
      .evaluate((row) =>
        Number.parseFloat(getComputedStyle(row).borderTopRightRadius),
      );
    expect(
      Math.abs(rowBox.x + rowBox.width - radius - endBox.x - endBox.width / 2),
    ).toBeLessThan(0.5);
    expect(
      Math.abs(rowBox.y + radius - endBox.y - endBox.height / 2),
    ).toBeLessThan(0.5);
    expect(rowBox.x).toBeGreaterThan(queueBox.x);
    expect(
      Math.abs(rowBox.x + rowBox.width - queueBox.x - queueBox.width),
    ).toBeLessThan(1);
    await page.screenshot({
      path: testInfo.outputPath(`queue-${width}.png`),
    });
  }
  await page.setViewportSize({ width: 390, height: 950 });
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "20px";
  });
  await expect(
    queue.getByRole("button", { name: "Send", exact: true }),
  ).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("queue-enlarged.png") });
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "";
  });
  await page.evaluate((id) => window.localAgentFixture.finish(id, true), first);
  await expect(queue).toHaveCount(0);
  await expect(editor).toContainText("Keep typing");
  await expect
    .poll(() => page.evaluate(() => window.localAgentFixture.pending().length))
    .toBe(2);
  await editor.press("Enter");
  await expect(queue).toContainText("Keep typing");
  await editor.pressSequentially("Next keyboard send");
  await editor.press("Enter");
  await expect(queue).toContainText("Next keyboard send");
  await queue
    .getByRole("button", { name: "Send", exact: true })
    .first()
    .focus();
  await page.keyboard.press("Enter");
  await expect(
    queue.getByRole("button", { name: "Send", exact: true }),
  ).toHaveCount(1);
  await expect(
    queue.getByRole("button", { name: "Send", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(queue).toHaveCount(0);
  await expect(editor).toBeFocused();
  await editor.pressSequentially("Remove this follow-up");
  await editor.press("Enter");
  await expect(queue).toContainText("Remove this follow-up");
  await queue.getByRole("button", { name: "Remove queued message" }).focus();
  await page.keyboard.press("Enter");
  await expect(queue).toHaveCount(0);
  await expect(editor).toBeFocused();
  await expect
    .poll(
      () =>
        app.report.publications.filter(({ event }) => event.kind === 9).length,
    )
    .toBeGreaterThanOrEqual(3);
});

async function startWorkingAgent(page, app) {
  await page.goto(app.origin);
  await openPage(page, "Messages");
  await page.getByRole("button", { name: "Your profile", exact: true }).click();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  await selectSettingsSection(page, "Appearance", "Appearance");
  const preference = page.getByRole("combobox", { name: "Follow-up behavior" });
  await expect(preference).toContainText("Send immediately");
  await preference.click();
  await page.getByRole("option", { name: "Queue", exact: true }).click();
  await page
    .getByRole("button", { name: "Close Settings", exact: true })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Settings", exact: true }),
  ).toBeHidden();
  await openPage(page, "Messages");
  await page
    .getByRole("navigation", { name: "Subscribed channels" })
    .locator(`[data-solo-destination-id="${chat}"]`)
    .click();
  await expect
    .poll(() => page.evaluate(() => !!window.localAgentFixture))
    .toBe(true);
  const editor = page.getByRole("textbox", {
    name: "Message your agents",
    exact: true,
  });
  // Agents-only Solo chats address agents from the composer's pill.
  await sendOnlyTo(
    page,
    page.getByRole("button", { name: /Change agents$|^Choose agent$/ }),
    { name: "Local tester", pubkey: agent },
  );
  await editor.press("End");
  await editor.pressSequentially("First request");
  await editor.press("Enter");
  await expect
    .poll(() => page.evaluate(() => window.localAgentFixture.pending().length))
    .toBe(1);
  const first = await page.evaluate(
    () => window.localAgentFixture.pending()[0],
  );
  return { editor, first };
}

// Browser-only: native button-to-editor focus and persisted edits through the real composer.
test("queued message actions edit text without changing the current draft", async ({
  page,
  app,
}, testInfo) => {
  const { editor } = await startWorkingAgent(page, app);
  await page.keyboard.insertText("Original queued text");
  await editor.press("Enter");
  const queue = page.getByRole("region", { name: "Queued follow-ups" });
  await expect(queue).toContainText("Original queued text");
  await editor.fill("Keep my current draft");
  await queue.getByRole("button", { name: "Edit queued message" }).click();
  await page.screenshot({ path: testInfo.outputPath("queue-actions.png") });
  const edit = page.getByRole("textbox", {
    name: "Edit message",
    exact: true,
  });
  await expect(edit).toBeFocused();
  await expect(page.getByRole("textbox")).toHaveCount(1);
  await expect(
    page.getByText("Editing message", { exact: true }),
  ).toBeVisible();
  await edit.fill("");
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Enter a message");
  await edit.fill("Updated queued text");
  await page.screenshot({ path: testInfo.outputPath("queue-editor.png") });
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(edit).toHaveCount(0);
  await expect(queue).toContainText("Updated queued text");
  await expect(editor).toContainText("Keep my current draft");
  await queue.getByRole("button", { name: "Edit queued message" }).click();
  await edit.fill("Discard this edit");
  await page.getByRole("button", { name: "Cancel edit", exact: true }).click();
  await expect(queue).toContainText("Updated queued text");
  await queue.getByRole("button", { name: "Send", exact: true }).click();
  await expect(queue).toHaveCount(0);
  await expect(
    page.getByText("Updated queued text", { exact: true }),
  ).toBeVisible();
  await expect(editor).toContainText("Keep my current draft");
});

// Browser-only: pointer modality, computed visibility and native focus handoff.
test("queue focus survives preview release and pointer removal", async ({
  page,
  app,
}) => {
  const { editor, first } = await startWorkingAgent(page, app);
  const queue = page.getByRole("region", { name: "Queued follow-ups" });
  await editor.press("End");
  // Seed long content in one input event; this journey tests focus, not typing throughput.
  await page.keyboard.insertText("A long queued request ".repeat(30));
  await editor.press("Enter");
  const preview = queue.locator('[data-queue-action="preview"]');
  await expect(preview).toHaveAttribute("aria-expanded", "false");
  await preview.focus();
  await page.keyboard.press("Enter");
  await expect(preview).toHaveAttribute("aria-expanded", "true");
  await page.evaluate((id) => window.localAgentFixture.finish(id, true), first);
  await expect(queue).toHaveCount(0);
  await expect(editor).toBeFocused();
  await expect
    .poll(() => page.evaluate(() => window.localAgentFixture.pending().length))
    .toBe(2);
  await editor.press("End");
  await editor.pressSequentially("Keep this row");
  await editor.press("Enter");
  // Admission is asynchronous: settle the first submission before typing into
  // the draft it clears, then establish both rows before testing removal.
  await expect(queue).toContainText("Keep this row");
  await expect(editor).not.toContainText("Keep this row");
  await expect(editor).toHaveAttribute("contenteditable", "true");
  await editor.press("End");
  await editor.pressSequentially("Remove last row");
  await editor.press("Enter");
  await expect(queue).toContainText("Remove last row");
  await expect(queue.getByRole("listitem")).toHaveCount(2);
  const remove = queue.getByRole("button", { name: "Remove queued message" });
  await expect(remove).toHaveCount(2);
  await queue.getByRole("listitem").last().hover();
  // WebKit does not focus clicked buttons; focus explicitly to cover the same
  // pointer-modality handoff on both engines.
  await remove.last().focus();
  await remove.last().click();
  await page.mouse.move(0, 0);
  await expect(remove).toHaveCount(1);
  await expect(remove).toBeFocused();
  await expect(page.locator("html")).not.toHaveAttribute(
    "data-keyboard-navigation",
  );
  await expect(remove).toHaveCSS("opacity", "1");
  await expect(remove).toHaveCSS("pointer-events", "auto");
  await page.keyboard.press("Enter");
  await expect(queue).toHaveCount(0);
  await expect(editor).toBeFocused();
});

// Browser-only: real document reload, persisted view records/Outbox, and restored
// row controls through the production composer and relay session wiring.
test("Solo queued rows survive reload and Send or Remove stays durable", async ({
  page,
  app,
}, testInfo) => {
  const { editor } = await startWorkingAgent(page, app);
  for (const text of ["Keep across restart", "Remove after restart"]) {
    await editor.press("End");
    await page.keyboard.insertText(text);
    await editor.press("Enter");
    await expect(
      page.getByRole("region", { name: "Queued follow-ups" }),
    ).toContainText(text);
  }
  const queue = page.getByRole("region", { name: "Queued follow-ups" });
  await expect(queue.getByRole("listitem")).toHaveCount(2);
  const reopen = async (interrupted = true) => {
    // Sidebar navigation is visible in the wide layout; narrow screenshots
    // exercise the restored rows themselves, not the compact navigation menu.
    await page.setViewportSize({ width: 1440, height: 950 });
    await page.reload();
    if (interrupted) {
      const notice = page.getByRole("dialog", {
        name: "Resume interrupted agent?",
      });
      await expect(notice).toBeVisible();
      await notice
        .getByRole("button", { name: "Don’t resume", exact: true })
        .click();
      await expect(notice).toBeHidden();
    }
    await openPage(page, "Messages");
    await page
      .getByRole("navigation", { name: "Subscribed channels" })
      .locator(`[data-solo-destination-id="${chat}"]`)
      .click();
    await expect(
      page.getByRole("textbox", { name: "Message your agents", exact: true }),
    ).toBeVisible();
  };
  await reopen();
  await expect(queue.getByRole("listitem")).toHaveCount(2);
  await expect(queue).toContainText("Saved before restart. Send when ready.");
  await expect(queue.getByRole("listitem").first()).toContainText(
    "Keep across restart",
  );
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    await expect(
      queue.getByRole("button", { name: "Send", exact: true }).first(),
    ).toBeInViewport();
    await page.screenshot({
      path: testInfo.outputPath(`restored-queue-${width}.png`),
    });
  }
  await page.setViewportSize({ width: 390, height: 950 });
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "20px";
  });
  await expect(
    queue.getByRole("button", { name: "Send", exact: true }).first(),
  ).toBeInViewport();
  await page.screenshot({
    path: testInfo.outputPath("restored-queue-enlarged.png"),
  });
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "";
  });
  const sent = () =>
    app.report.publications.filter(
      ({ event }) =>
        event.kind === 9 && event.content.includes("Keep across restart"),
    );
  expect(sent()).toHaveLength(0);
  await queue
    .getByRole("listitem")
    .first()
    .getByRole("button", { name: "Send", exact: true })
    .click();
  await expect.poll(() => sent().length).toBe(1);
  await expect(queue.getByRole("listitem")).toHaveCount(1);
  await expect
    .poll(() => page.evaluate(() => window.localAgentFixture.pending().length))
    .toBe(1);
  await reopen();
  await expect(queue.getByRole("listitem")).toHaveCount(1);
  await expect(queue).toContainText("Remove after restart");
  await queue.getByRole("listitem").hover();
  await queue.getByRole("button", { name: "Remove queued message" }).click();
  await expect(queue).toHaveCount(0);
  await reopen(false);
  await expect(queue).toHaveCount(0);
  expect(sent()).toHaveLength(1);
});

// Real restart-decision wiring: persisted native identity stand-in + resumable
// runner type, durable queued rows, modal choice, and local completion signals.
test.describe("resuming saved Solo work", () => {
  for (const resume of [true, false]) {
    test(
      resume
        ? "Resume continues the interrupted turn before draining the queue in order"
        : "Don't resume preserves the queued rows without sending",
      async ({ page, app }) => {
        const { editor, first } = await startWorkingAgent(page, app);
        for (const text of [
          "First saved follow-up",
          "Second saved follow-up",
        ]) {
          await editor.press("End");
          await page.keyboard.insertText(text);
          await editor.press("Enter");
          await expect(
            page.getByRole("region", { name: "Queued follow-ups" }),
          ).toContainText(text);
        }
        const queue = page.getByRole("region", { name: "Queued follow-ups" });
        await expect(queue.getByRole("listitem")).toHaveCount(2);
        await page.reload();
        const notice = page.getByRole("dialog", {
          name: "Resume interrupted agent?",
        });
        await expect(notice).toBeVisible();
        const sent = () =>
          app.report.publications.filter(
            ({ event }) =>
              event.kind === 9 && event.content.includes("saved follow-up"),
          );
        expect(sent()).toHaveLength(0);
        await notice
          .getByRole("button", {
            name: resume ? "Resume" : "Don’t resume",
            exact: true,
          })
          .click();
        await expect(notice).toBeHidden();
        await openPage(page, "Messages");
        await page
          .getByRole("navigation", { name: "Subscribed channels" })
          .locator(`[data-solo-destination-id="${chat}"]`)
          .click();
        await expect(queue.getByRole("listitem")).toHaveCount(2);
        if (!resume) {
          await expect(queue).toContainText(
            "Saved before restart. Send when ready.",
          );
          expect(sent()).toHaveLength(0);
          expect(
            await page.evaluate(() => window.localAgentFixture.pending()),
          ).toEqual([]);
          return;
        }
        await expect
          .poll(() => page.evaluate(() => window.localAgentFixture.pending()))
          .toEqual([first]);
        expect(sent()).toHaveLength(0);
        await page.evaluate(
          (id) => window.localAgentFixture.finish(id, true),
          first,
        );
        await expect.poll(() => sent().length).toBe(1);
        await expect(queue.getByRole("listitem")).toHaveCount(1);
        expect(sent()[0].event.content).toContain("First saved follow-up");
        await expect
          .poll(() =>
            page.evaluate(() => window.localAgentFixture.pending().length),
          )
          .toBe(2);
        const next = await page.evaluate(
          () => window.localAgentFixture.pending()[1],
        );
        await page.evaluate(
          (id) => window.localAgentFixture.finish(id, true),
          next,
        );
        await expect.poll(() => sent().length).toBe(2);
        expect(sent()[1].event.content).toContain("Second saved follow-up");
        await expect(queue).toHaveCount(0);
      },
    );
  }
});

// Browser-only boundary: another same-origin document owns the real Web Lock
// and writes the handoff marker. Releasing ownership emits no storage event.
test("an open queue recovers Remove when another window releases an abandoned handoff", async ({
  page,
  context,
  app,
}) => {
  const { editor } = await startWorkingAgent(page, app);
  await editor.press("End");
  await page.keyboard.insertText("Abandoned handoff");
  await editor.press("Enter");
  const queue = page.getByRole("region", { name: "Queued follow-ups" });
  await expect(queue).toContainText("Abandoned handoff");
  const other = await context.newPage();
  await other.route("**/queue-lock-owner", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Queue lock owner</title>",
    }),
  );
  await other.goto(`${app.origin}/queue-lock-owner`);
  try {
    await other.evaluate(async () => {
      const key = Object.keys(localStorage).find((key) => {
        if (!key.startsWith("buzz-view.v1:")) return false;
        return JSON.parse(key.slice("buzz-view.v1:".length))[1].startsWith(
          "follow-up:",
        );
      });
      if (!key) throw new Error("Queued row missing");
      const [scope] = JSON.parse(key.slice("buzz-view.v1:".length));
      const saved = JSON.parse(localStorage.getItem(key));
      let started;
      const acquired = new Promise((resolve) => {
        started = resolve;
      });
      const held = new Promise((resolve) => {
        window.releaseQueueLock = resolve;
      });
      window.queueLockHeld = navigator.locks.request(
        `buzz-follow-up:${scope}:${saved.id}`,
        async () => {
          localStorage.setItem(
            key,
            JSON.stringify({ ...saved, sending: true }),
          );
          started();
          await held;
        },
      );
      await acquired;
    });
    const remove = queue.getByRole("button", { name: "Remove queued message" });
    await expect(remove).toBeDisabled();
    await expect(queue).toContainText("Sending…");
    await other.evaluate(async () => {
      window.releaseQueueLock();
      await window.queueLockHeld;
    });
    await expect(remove).toBeEnabled();
    await editor.press("End");
    await page.keyboard.insertText("Next queued message");
    await editor.press("Enter");
    await expect(queue).toContainText("Next queued message");
    const abandoned = queue
      .getByRole("listitem")
      .filter({ hasText: "Abandoned handoff" });
    const abandonedRemove = abandoned.getByRole("button", {
      name: "Remove queued message",
    });
    await expect(abandonedRemove).toBeEnabled();
    await abandoned.hover();
    await abandonedRemove.click();
    await expect(abandoned).toHaveCount(0);
    await expect(queue).toContainText("Next queued message");
    expect(
      app.report.publications.filter(
        ({ event }) =>
          event.kind === 9 && event.content.includes("Abandoned handoff"),
      ),
    ).toHaveLength(0);
  } finally {
    await other.evaluate(() => window.releaseQueueLock?.());
  }
});

// Real storage-event delivery must preserve earlier work and pause only successors.
test("external removal pauses successors while earlier queued work still drains", async ({
  page,
  context,
  app,
}) => {
  const { editor, first } = await startWorkingAgent(page, app);
  const queue = page.getByRole("region", { name: "Queued follow-ups" });
  for (const text of ["Earlier queued", "Removed middle", "Later queued"]) {
    await editor.press("End");
    await page.keyboard.insertText(text);
    await editor.press("Enter");
    await expect(queue).toContainText(text);
  }
  const other = await context.newPage();
  await other.route("**/queue-removal-owner", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Queue removal owner</title>",
    }),
  );
  await other.goto(`${app.origin}/queue-removal-owner`);
  await other.evaluate(() => {
    const key = Object.keys(localStorage).find(
      (key) =>
        key.startsWith("buzz-view.v1:") &&
        JSON.parse(key.slice("buzz-view.v1:".length))[1].startsWith(
          "follow-up:",
        ) &&
        JSON.parse(localStorage.getItem(key))?.text?.includes("Removed middle"),
    );
    if (!key) throw new Error("Middle queued row missing");
    localStorage.removeItem(key);
  });
  await expect(queue).not.toContainText("Removed middle");
  const later = queue.getByRole("listitem").filter({ hasText: "Later queued" });
  await expect(later).toContainText(
    "Paused because an earlier message was handled in another window. Send when ready.",
  );
  await page.evaluate((id) => window.localAgentFixture.finish(id, true), first);
  await expect
    .poll(() =>
      app.report.publications.some(
        ({ event }) =>
          event.kind === 9 && event.content.includes("Earlier queued"),
      ),
    )
    .toBe(true);
  await expect(queue.getByRole("listitem")).toHaveCount(1);
  await expect(later).toBeVisible();
});

// Real IndexedDB is required: a read-only cross-window receipt lookup must not
// move the observer's incremental-write baseline and later delete the receipt.
test("shared receipt inspection cannot delete another window's journal entry", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await page.waitForFunction(() => !!window.localAgentFixture);
  const ids = await page.evaluate(async () => {
    const browserOutboxStorage = window.localAgentFixture.outboxStorage;
    const scope = `receipt-inspection:${crypto.randomUUID()}`;
    const sender = browserOutboxStorage(scope);
    const observer = browserOutboxStorage(scope);
    try {
      await sender.load();
      await observer.load();
      const first = {
        event: { id: "first" },
        delivery: "sending",
        recovery: { key: "follow-up:first", value: "first" },
      };
      const second = { event: { id: "second" }, delivery: "sending" };
      await sender.save([first]);
      const inspected = await observer.load({ readOnly: true });
      if (inspected[0]?.event.id !== "first")
        throw new Error("Shared receipt was not visible");
      await observer.save([second]);
      return (await sender.load({ readOnly: true }))
        .map((item) => item.event.id)
        .sort();
    } finally {
      sender.close();
      observer.close();
    }
  });
  expect(ids).toEqual(["first", "second"]);
});

// Reaches the interrupted state: the queue marked its saved row as sending,
// then the window closed before the real Outbox IndexedDB write committed.
async function interruptedRow(page, context, app) {
  const pdf = Buffer.from("%PDF-1.4\n% interrupted follow-up\n%%EOF\n");
  const hash = createHash("sha256").update(pdf).digest("hex");
  let uploadCount = 0;
  context.on("request", (request) => {
    if (/\/api\/relay\/.*\/?upload(\?.*)?$/.test(request.url())) uploadCount++;
  });
  await context.route(/\/api\/relay\/.*\/?upload(\?.*)?$/, (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        url: `/media/${hash}.pdf`,
        type: "application/pdf",
        size: pdf.length,
        sha256: hash,
      }),
    }),
  );
  await context.addInitScript(() => {
    // Refuses the next write of a queued row on demand.
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (window.failRowWrite && key.includes("follow-up:")) {
        window.failRowWrite = false;
        throw new DOMException("Storage is full", "QuotaExceededError");
      }
      return setItem.call(this, key, value);
    };
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, ...rest) {
      const request = put.call(this, value, ...rest);
      if (
        window.holdOutboxWrite &&
        this.transaction.db.name === "buzz-outbox-v2" &&
        this.name === "events" &&
        JSON.stringify(value).includes("Interrupted row")
      ) {
        window.heldOutboxWrite = true;
        // Keep a copy, as another window's Outbox could commit it later.
        const copy = structuredClone(value);
        const open = indexedDB.open("zz-held-outbox-write", 1);
        open.onupgradeneeded = () => open.result.createObjectStore("held");
        open.onsuccess = () => {
          const tx = open.result.transaction("held", "readwrite");
          tx.objectStore("held").put({ value: copy, rest }, "write");
          tx.oncomplete = () => {
            window.heldOutboxCopied = true;
          };
        };
        // Keep the transaction busy so the write never commits.
        const spin = () => {
          this.count().onsuccess = spin;
        };
        spin();
      }
      return request;
    };
  });
  const { editor, first } = await startWorkingAgent(page, app);
  const form = editor.locator("xpath=ancestor::form");
  await form.getByLabel("Choose attachments").setInputFiles({
    name: "probe.pdf",
    mimeType: "application/pdf",
    buffer: pdf,
  });
  await expect(form.locator("[data-uploading]")).toHaveCount(0);
  await editor.press("End");
  await page.keyboard.insertText("Interrupted row");
  await editor.press("Enter");
  const sent = () =>
    app.report.publications.filter(
      ({ event }) =>
        event.kind === 9 && event.content.includes("Interrupted row"),
    );
  await expect(
    page.getByRole("region", { name: "Queued follow-ups" }),
  ).toContainText("Interrupted row");
  await page.evaluate(() => {
    window.holdOutboxWrite = true;
  });
  await page.evaluate((id) => window.localAgentFixture.finish(id, true), first);
  await expect
    .poll(() =>
      page.evaluate(
        () => !!window.heldOutboxWrite && !!window.heldOutboxCopied,
      ),
    )
    .toBe(true);
  await expect
    .poll(async () => (await savedRows(page)).map((row) => row?.sending))
    .toEqual([true]);
  await page.close({ runBeforeUnload: false });

  const reopened = await context.newPage();
  const form2 = await openChat(reopened, app);
  const composer = form2.getByRole("textbox", {
    name: "Message your agents",
    exact: true,
  });
  const queue = reopened.getByRole("region", { name: "Queued follow-ups" });
  const row = queue
    .getByRole("listitem")
    .filter({ hasText: "Interrupted row" });
  await expect(row).toContainText("Sending was interrupted.");
  await expect(row).toContainText("Attachment: probe.pdf");
  const recover = row.getByRole("button", { name: "Recover queued message" });
  await expect(recover).toBeEnabled();
  await expect(
    row.getByRole("button", { name: "Edit queued message" }),
  ).toBeDisabled();
  // Only Recover or Remove acts on it until it is recovered.
  await expect(
    row.getByRole("button", { name: "Send", exact: true }),
  ).toBeDisabled();
  return {
    reopened,
    composer,
    queue,
    row,
    recover,
    sent,
    hash,
    uploads: () => uploadCount,
  };
}

const savedRows = (target) =>
  target.evaluate(() =>
    Object.keys(localStorage)
      .filter((key) => key.includes("follow-up:"))
      .map((key) => JSON.parse(localStorage.getItem(key) ?? "null")),
  );

// Every saved composer draft, by key, to show Recover leaves them alone.
const savedDrafts = (target) =>
  target.evaluate(() =>
    Object.fromEntries(
      Object.keys(localStorage)
        .filter((key) => key.startsWith("buzz-view.v1:"))
        .map((key) => [
          JSON.parse(key.slice("buzz-view.v1:".length))[1],
          localStorage.getItem(key),
        ])
        .filter(([key]) => key.startsWith("draft:")),
    ),
  );

// Opens the Solo chat in a page of the same profile; returns its form.
async function openChat(target, app) {
  await target.goto(app.origin);
  await openPage(target, "Messages");
  const notice = target.getByRole("dialog", {
    name: "Resume interrupted agent?",
  });
  if (await notice.isVisible())
    await notice.getByRole("button", { name: "Don’t resume" }).click();
  await target
    .getByRole("navigation", { name: "Subscribed channels" })
    .locator(`[data-solo-destination-id="${chat}"]`)
    .click();
  const composer = target.getByRole("textbox", {
    name: "Message your agents",
    exact: true,
  });
  await expect(composer).toBeVisible();
  return composer.locator("xpath=ancestor::form");
}

// Real IndexedDB and page teardown: the queue marks its saved row as sending,
// then the window closes before the Outbox write commits. Nothing reached the
// Outbox or relay, so the saved row is the only copy of the text and upload.
// Recover keeps that row, so the message is never copied into a draft.
test("an interrupted Outbox write is recovered on its row, edited, and sent once with its upload", async ({
  page,
  context,
  app,
}, testInfo) => {
  const { reopened, composer, queue, row, recover, sent, hash, uploads } =
    await interruptedRow(page, context, app);
  expect(uploads()).toBe(1);
  await reopened.screenshot({ path: testInfo.outputPath("interrupted.png") });
  await composer.click();
  await reopened.keyboard.insertText("Keep my draft");
  await expect
    .poll(async () => Object.values(await savedDrafts(reopened)).join())
    .toContain("Keep my draft");
  const drafts = await savedDrafts(reopened);

  // A refused row write leaves it interrupted, with the reason on the row.
  await reopened.evaluate(() => {
    window.failRowWrite = true;
  });
  await row.hover();
  await recover.click();
  await expect(row.getByRole("alert")).toHaveText(
    "Could not save queued message delivery. Try again.",
  );
  await expect(recover).toBeEnabled();
  expect((await savedRows(reopened)).map((row) => row.sending)).toEqual([true]);

  await recover.click();
  await expect(row).toContainText("Recovered. Send when ready.");
  await expect(recover).toHaveCount(0);
  await expect(row.getByRole("alert")).toHaveCount(0);
  // Focus moves from the removed Recover button to the row's Edit.
  await expect(
    row.getByRole("button", { name: "Edit queued message" }),
  ).toBeFocused();
  const [recovered] = await savedRows(reopened);
  // Saved still marked sending, so earlier builds keep holding it.
  expect(recovered).toMatchObject({ sending: true, held: true });
  expect(recovered.attachments).toEqual([
    expect.objectContaining({ name: "probe.pdf", sha256: hash }),
  ]);
  await expect(composer).toHaveText("Keep my draft");
  expect(await savedDrafts(reopened)).toEqual(drafts);
  await reopened.screenshot({ path: testInfo.outputPath("recovered.png") });
  expect(sent()).toHaveLength(0);

  // Both windows keep it queued, held for Send, across reload and Edit.
  const peer = await context.newPage();
  await openChat(peer, app);
  const peerQueue = peer.getByRole("region", { name: "Queued follow-ups" });
  const peerRow = peerQueue
    .getByRole("listitem")
    .filter({ hasText: "Interrupted row" });
  for (const target of [row, peerRow]) {
    await expect(target).toContainText("Recovered. Send when ready.");
    await expect(target).toContainText("Attachment: probe.pdf");
  }
  await peerRow.getByRole("button", { name: "Edit queued message" }).click();
  const edit = peer.getByRole("textbox", { name: "Edit message", exact: true });
  await expect(edit).toHaveText("Interrupted row");
  await edit.fill("Interrupted row, checked");
  await peer.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(peerRow).toContainText("Interrupted row, checked");
  await expect(row).toContainText("Interrupted row, checked");
  await openChat(reopened, app);
  await openChat(peer, app);
  for (const target of [row, peerRow]) {
    await expect(target).toContainText("Interrupted row, checked");
    await expect(target).toContainText("Attachment: probe.pdf");
    await expect(target).toContainText("Recovered. Send when ready.");
  }
  await expect(composer).toHaveText("Keep my draft");
  expect(sent()).toHaveLength(0);

  await row.getByRole("button", { name: "Send", exact: true }).click();
  await expect(queue).toHaveCount(0);
  await expect(peerQueue).toHaveCount(0);
  await expect.poll(() => sent().length).toBe(1);
  const [{ event }] = sent();
  expect(event.content).toContain("Interrupted row, checked");
  const imeta = event.tags.find(([name]) => name === "imeta") ?? [];
  expect(imeta).toContain(`x ${hash}`);
  expect(imeta).toContain("filename probe.pdf");
  // The upload is reused, not sent again.
  expect(uploads()).toBe(1);
  await expect(composer).toHaveText("Keep my draft");
  await reopened.screenshot({ path: testInfo.outputPath("sent.png") });
  await expect.poll(() => sent().length).toBe(1);
});

// Recover writes only the queued row. Another page's saved draft, and this
// page's, are never written, even when this page closes while recovering.
test("Recover leaves every saved draft alone, also when its page closes mid-recovery", async ({
  page,
  context,
  app,
}) => {
  const { reopened, composer, row, recover, sent, hash } = await interruptedRow(
    page,
    context,
    app,
  );
  const other = Buffer.from("%PDF-1.4\n% the other window's draft\n%%EOF\n");
  const otherHash = createHash("sha256").update(other).digest("hex");
  const peer = await context.newPage();
  await peer.route(/\/api\/relay\/.*\/?upload(\?.*)?$/, (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        url: `/media/${otherHash}.pdf`,
        type: "application/pdf",
        size: other.length,
        sha256: otherHash,
      }),
    }),
  );
  let peerForm = await openChat(peer, app);
  await peerForm.getByLabel("Choose attachments").setInputFiles({
    name: "other-draft.pdf",
    mimeType: "application/pdf",
    buffer: other,
  });
  await expect(peerForm.locator("[data-uploading]")).toHaveCount(0);
  await expect
    .poll(async () => Object.values(await savedDrafts(reopened)).join())
    .toContain(otherHash);
  await expect(composer).toHaveText("");
  const drafts = await savedDrafts(reopened);
  await row.hover();
  await recover.click();
  await reopened.close({ runBeforeUnload: false });

  const fresh = await context.newPage();
  await openChat(fresh, app);
  expect(await savedDrafts(fresh)).toEqual(drafts);
  const [kept] = await savedRows(fresh);
  expect(kept.attachments).toEqual([
    expect.objectContaining({ name: "probe.pdf", sha256: hash }),
  ]);
  peerForm = await openChat(peer, app);
  await expect(peerForm).toContainText("other-draft.pdf");
  await expect(peerForm).not.toContainText("probe.pdf");
  expect(sent()).toHaveLength(0);
});

test("another window's Recover moves focus from this window's Recover to Edit", async ({
  page,
  context,
  app,
}) => {
  const { reopened, row, recover, sent } = await interruptedRow(
    page,
    context,
    app,
  );
  // A refused Recover here keeps its button, focused.
  await reopened.evaluate(() => {
    window.failRowWrite = true;
  });
  await row.hover();
  await recover.click();
  await expect(row.getByRole("alert")).toHaveText(
    "Could not save queued message delivery. Try again.",
  );
  await expect(recover).toBeFocused();
  const peer = await context.newPage();
  await openChat(peer, app);
  const peerRow = peer
    .getByRole("region", { name: "Queued follow-ups" })
    .getByRole("listitem")
    .filter({ hasText: "Interrupted row" });
  await peerRow.hover();
  await peerRow.getByRole("button", { name: "Recover queued message" }).click();
  await expect(row).toContainText("Recovered. Send when ready.");
  await expect(recover).toHaveCount(0);
  await expect(
    row.getByRole("button", { name: "Edit queued message" }),
  ).toBeFocused();
  await expect(reopened.getByRole("alert")).toHaveCount(0);
  expect(sent()).toHaveLength(0);
});

// The hold is saved on the row, so a reload and an agent Resume keep it.
test("a recovered row waits for its own Send through a reload and Resume", async ({
  page,
  context,
  app,
}) => {
  const { reopened, composer, queue, row, recover, sent, hash } =
    await interruptedRow(page, context, app);
  await row.hover();
  await recover.click();
  await expect(row).toContainText("Recovered. Send when ready.");
  expect(await savedRows(reopened)).toEqual([
    expect.objectContaining({ sending: true, held: true }),
  ]);
  // A separate agent turn in the same Solo.
  await composer.press("End");
  await reopened.keyboard.insertText("Another request");
  await composer.press("Enter");
  // It queues behind the held row; its own Send starts the turn.
  const another = queue
    .getByRole("listitem")
    .filter({ hasText: "Another request" });
  await another.hover();
  await another.getByRole("button", { name: "Send", exact: true }).click();
  await expect
    .poll(() =>
      reopened.evaluate(() => window.localAgentFixture.pending().length),
    )
    .toBeGreaterThan(0);
  expect(sent()).toHaveLength(0);
  const turn = await reopened.evaluate(() =>
    window.localAgentFixture.pending().at(-1),
  );
  await reopened.reload();
  const notice = reopened.getByRole("dialog", {
    name: "Resume interrupted agent?",
  });
  await expect(notice).toBeVisible();
  await notice.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(notice).toBeHidden();
  await openPage(reopened, "Messages");
  await reopened
    .getByRole("navigation", { name: "Subscribed channels" })
    .locator(`[data-solo-destination-id="${chat}"]`)
    .click();
  await expect(row).toContainText("Recovered. Send when ready.");
  await expect
    .poll(() => reopened.evaluate(() => window.localAgentFixture.pending()))
    .toContain(turn);
  await reopened.evaluate(
    (id) => window.localAgentFixture.finish(id, true),
    turn,
  );
  expect(sent()).toHaveLength(0);
  await expect(row).toContainText("Recovered. Send when ready.");
  await expect(row).toContainText("Attachment: probe.pdf");

  // A newly opened window holds it too.
  const peer = await context.newPage();
  await openChat(peer, app);
  const peerRow = peer
    .getByRole("region", { name: "Queued follow-ups" })
    .getByRole("listitem")
    .filter({ hasText: "Interrupted row" });
  await expect(peerRow).toContainText("Recovered. Send when ready.");
  // Still held after the turn ended: nothing sent it.
  await expect(row).toContainText("Recovered. Send when ready.");
  expect(sent()).toHaveLength(0);

  await row.hover();
  await row.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => sent().length).toBe(1);
  await expect(queue).toHaveCount(0);
  const [{ event }] = sent();
  const imeta = event.tags.find(([name]) => name === "imeta") ?? [];
  expect(imeta).toContain(`x ${hash}`);
  expect(imeta).toContain("filename probe.pdf");
});

// The Outbox takes the row in another window after this one marked it
// interrupted: Recover leaves it there and says where Retry is.
test("Recover that finds another window's Outbox receipt points to Retry after a reload", async ({
  page,
  context,
  app,
}) => {
  const { reopened, composer, row, recover, sent, hash, uploads } =
    await interruptedRow(page, context, app);
  // Commit the held write, as another window's Outbox would.
  await reopened.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const held = indexedDB.open("zz-held-outbox-write", 1);
        held.onsuccess = () => {
          const read = held.result
            .transaction("held")
            .objectStore("held")
            .get("write");
          read.onsuccess = () => {
            const { value, rest } = read.result;
            const outbox = indexedDB.open("buzz-outbox-v2");
            outbox.onsuccess = () => {
              const tx = outbox.result.transaction("events", "readwrite");
              tx.objectStore("events").put(value, ...rest);
              tx.oncomplete = () => resolve(undefined);
              tx.onerror = () => reject(tx.error);
            };
          };
        };
      }),
  );
  await row.hover();
  await recover.click();
  const notice = row.getByRole("alert");
  await expect(notice).toContainText(
    "already handed off for delivery in another window",
  );
  await expect(notice).toContainText("Reload to see it in the conversation");
  await expect(notice).toContainText("use Retry there");
  await expect(row).toContainText("Sending…");
  // Send stays off while the Outbox owns it, so focus leaves the row for the
  // composer.
  const send = row.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeDisabled();
  await expect(composer).toBeFocused();
  expect(sent()).toHaveLength(0);

  await openChat(reopened, app);
  // The row waits for that delivery instead of offering Recover again.
  await expect(row).toContainText("Sending…");
  await expect(
    row.getByRole("button", { name: "Recover queued message" }),
  ).toHaveCount(0);
  const retry = reopened.getByRole("button", { name: "Retry", exact: true });
  // Delivery feedback waits 10 seconds before offering Retry.
  await expect(retry).toBeVisible({ timeout: 15_000 });
  await expect(reopened.getByText("Delivery not yet confirmed")).toBeVisible();
  await retry.click();
  await expect.poll(() => sent().length).toBe(1);
  const [{ event }] = sent();
  const imeta = event.tags.find(([name]) => name === "imeta") ?? [];
  expect(imeta).toContain(`x ${hash}`);
  expect(uploads()).toBe(1);
  // Once delivered, the queued row leaves for the conversation.
  await expect(row).toHaveCount(0);
  await expect.poll(() => savedRows(reopened)).toEqual([]);
  expect(sent()).toHaveLength(1);
});
