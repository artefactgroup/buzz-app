import { test, expect } from "./fixture.mjs";

// Schedule-send flow: disabled until a draft exists, suggestions,
// the scheduled line above the composer, toast Edit recovery, and the
// conversation's scheduled list opening over the composer from that line.
test.use({ productionBroker: true, scheduledSends: true });

test("scheduling a draft shows the inline bar and recovers via toast Edit", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await page.getByRole("button", { name: "Alpha", exact: true }).click();

  const composer = page.getByRole("textbox", { name: /^Message/ });
  const trigger = page.getByRole("button", { name: "Schedule send" });
  await expect(trigger).toBeDisabled();
  await expect(page.locator("[data-scheduled-bar]")).toBeHidden();

  await composer.click();
  await page.keyboard.type("Remember to cut the beta release before noon");
  await expect(trigger).toBeEnabled();

  await trigger.click();
  await page.getByRole("menuitem", { name: /^Tomorrow/ }).click();

  const bar = page.locator("[data-scheduled-bar]");
  await expect(bar).toBeVisible();
  // This time tomorrow.
  await expect(bar).toContainText(/1 scheduled · Sends tomorrow at \d/);
  await expect(trigger).toBeDisabled();

  const editToastButton = page
    .locator("[data-sonner-toast]")
    .getByRole("button", { name: "Edit" });
  await expect(editToastButton).toBeVisible();
  await editToastButton.click();

  await expect(page.getByText(/^Editing message scheduled for /)).toBeVisible();
  await expect(composer).toBeFocused();
  await expect(composer).toContainText(
    "Remember to cut the beta release before noon",
  );
  await expect(bar).toBeHidden();

  await page.keyboard.type(" and ping the release channel");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Scheduled message updated")).toBeVisible();
  await expect(bar).toBeVisible();

  await bar.getByRole("button").click();
  const dialog = page.getByRole("dialog", { name: "Scheduled messages" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(
    "Remember to cut the beta release before noon and ping the release channel",
  );
});

test("toast Edit returns to the scheduled message's conversation after switching channels", async ({
  page,
  app,
}) => {
  await page.goto(app.origin);
  await page.getByRole("button", { name: "Alpha", exact: true }).click();

  const composer = page.getByRole("textbox", { name: /^Message/ });
  await composer.click();
  await page.keyboard.type("Follow up tomorrow morning");
  await page.getByRole("button", { name: "Schedule send" }).click();
  await page.getByRole("menuitem", { name: /^Tomorrow/ }).click();

  await page.getByRole("button", { name: "Beta", exact: true }).click();
  await expect(page.getByRole("textbox", { name: /Beta/ })).toBeVisible();

  await page
    .locator("[data-sonner-toast]")
    .getByRole("button", { name: "Edit" })
    .click();

  await expect(page.getByText(/^Editing message scheduled for /)).toBeVisible();
  await expect(page.getByRole("textbox", { name: /Alpha/ })).toContainText(
    "Follow up tomorrow morning",
  );
});

test.describe("with one that didn't send", () => {
  test.use({ scheduledSends: 2, scheduledFailed: 1 });

  test("dismissing it from the conversation's list clears it, and Undo brings it back", async ({
    page,
    app,
  }) => {
    await page.goto(app.origin);
    await page.getByRole("button", { name: "Alpha", exact: true }).click();
    const bar = page.locator("[data-scheduled-bar]");
    await expect(bar).toContainText("1 not sent · 1 scheduled · Review");

    await bar.getByRole("button").click();
    const dialog = page.getByRole("dialog", { name: "Scheduled messages" });
    const failed = dialog
      .getByRole("listitem")
      .filter({ hasText: "Scheduled fixture message 1" });
    await expect(failed).toContainText("The conversation was archived.");
    await failed.getByRole("button", { name: "Message actions" }).click();
    await page.getByRole("menuitem", { name: "Dismiss" }).click();

    await expect(page.getByText("Message dismissed")).toBeVisible();
    await expect(failed).toBeHidden();
    await expect(dialog).toContainText("Bold");
    await expect(bar).toHaveText(/^1 scheduled/);
    // Only this device forgets it: nothing goes to the relay.
    expect(app.report.scheduledPublications ?? []).toHaveLength(0);

    await page
      .locator("[data-sonner-toast]")
      .getByRole("button", { name: "Undo" })
      .click();
    await expect(bar).toContainText("1 not sent · 1 scheduled · Review");
  });
});
