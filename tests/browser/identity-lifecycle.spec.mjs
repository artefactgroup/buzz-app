import { test, expect } from "./source-fixture.mjs";

test.use({ video: "on" });

test("cooldown is visible before a disabled re-pair action", async ({
  page,
}, testInfo) => {
  await page.goto(
    "/tests/fixtures/identity-lifecycle.html?eligibility=cooldown",
  );
  const repair = page.getByRole("button", {
    name: "Re-pair identity",
    exact: true,
  });
  await expect(repair).toBeDisabled();
  await expect(repair).toContainText("1 minute 30 seconds");
  await page
    .getByRole("button", { name: "Check account", exact: true })
    .click();
  await expect(repair).toBeDisabled();
  for (const [width, height] of [
    [1000, 900],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await testInfo.attach(`cooldown-${width}`, {
      body: await page.screenshot({
        fullPage: true,
        animations: "disabled",
        path: testInfo.outputPath(`cooldown-${width}.png`),
      }),
      contentType: "image/png",
    });
    await page
      .getByRole("button", { name: "Switch theme", exact: true })
      .click();
  }
});

test("identity confirmations preserve keyboard focus and remain usable at narrow widths", async ({
  page,
  browserName,
}, testInfo) => {
  await page.goto("/tests/fixtures/identity-lifecycle.html?longAgentName=1");
  const unpair = page.getByRole("button", {
    name: "Unpair identity",
    exact: true,
  });
  await expect(unpair).toBeVisible();
  for (const [width, height, theme] of [
    [1000, 900, "light"],
    [390, 844, "dark"],
    [390, 844, "light"],
    [1000, 900, "dark"],
  ]) {
    await page.setViewportSize({ width, height });
    await unpair.click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).focus();
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    await expect(unpair).toBeFocused();
    await page
      .getByRole("button", { name: "Permanently retire identity", exact: true })
      .click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await testInfo.attach(`retire-${width}-${theme}`, {
      body: await page.screenshot({
        animations: "disabled",
        path: testInfo.outputPath(`retire-${width}-${theme}.png`),
      }),
      contentType: "image/png",
    });
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page
      .getByRole("button", { name: "Switch theme", exact: true })
      .click();
  }
  await unpair.click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Unpair identity", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Re-pair identity", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Cancel sign-in", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Complete simulated login", exact: true })
    .click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Cancel sign-in", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("checkbox", { name: /^Atlas/ })).toHaveCount(0);
  await page
    .getByRole("button", { name: "Publish sign-in event", exact: true })
    .click();
  const relink = page.getByRole("button", {
    name: "Relink local agents",
    exact: true,
  });
  await expect(relink).toBeDisabled();
  await testInfo.attach("local-agent-approval", {
    body: await page.screenshot({
      animations: "disabled",
      path: testInfo.outputPath("local-agent-approval.png"),
    }),
    contentType: "image/png",
  });
  const consent = page.getByRole("checkbox", { name: /^Atlas/ });
  await expect(consent).not.toBeChecked();
  await consent.focus();
  await page.keyboard.press("Space");
  await expect(consent).toBeChecked();
  await page.setViewportSize({ width: 390, height: 844 });
  if (browserName === "chromium") {
    await page.emulateMedia({ forcedColors: "active" });
    await page.keyboard.press("Space");
    await expect(consent).not.toBeChecked();
    await testInfo.attach("local-agent-unselected-high-contrast", {
      body: await page.screenshot({
        fullPage: true,
        animations: "disabled",
        path: testInfo.outputPath("local-agent-unselected-high-contrast.png"),
      }),
      contentType: "image/png",
    });
    await page.keyboard.press("Space");
    await expect(consent).toBeChecked();
    await testInfo.attach("local-agent-selection-high-contrast", {
      body: await page.screenshot({
        fullPage: true,
        animations: "disabled",
        path: testInfo.outputPath("local-agent-selection-high-contrast.png"),
      }),
      contentType: "image/png",
    });
    await page.emulateMedia({ forcedColors: "none" });
  }
  await testInfo.attach("local-agent-selection-narrow", {
    body: await page.screenshot({
      fullPage: true,
      animations: "disabled",
      path: testInfo.outputPath("local-agent-selection-narrow.png"),
    }),
    contentType: "image/png",
  });
  await relink.click();
  await expect(
    page.getByRole("checkbox", { name: /^Atlas/ }),
  ).not.toBeChecked();
  await expect(
    page.getByRole("button", { name: "Relink local agents", exact: true }),
  ).toBeDisabled();
  await page
    .getByRole("button", { name: "Permanently retire identity", exact: true })
    .click();
  await expect(page.getByRole("alertdialog")).toHaveAccessibleDescription(
    /person@example.org.*identity.example/,
  );
  await expect(
    page.getByRole("button", { name: "Cancel", exact: true }),
  ).toBeFocused();
  await page
    .getByRole("button", { name: "Permanently retire", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Complete simulated login", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Publish sign-in event", exact: true })
    .click();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Identity permanently retired" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Re-pair identity", exact: true }),
  ).toHaveCount(0);
  await testInfo.attach("retired-state-narrow", {
    body: await page.screenshot({
      fullPage: true,
      animations: "disabled",
      path: testInfo.outputPath("retired-state-narrow.png"),
    }),
    contentType: "image/png",
  });
});
