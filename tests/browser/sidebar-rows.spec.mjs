import { test as appTest } from "./fixture.mjs";
import { expect } from "./playwright-test.mjs";
import {
  openPage,
  openSettings,
  closeSettings,
  selectSettingsSection,
  settleShellToggle,
  openSortMenu,
  closeMenus,
} from "./navigation.mjs";
import { setPluginEnabled } from "./plugin-settings.mjs";
import { animationsSettled } from "./animations.mjs";

appTest.use({
  pluginFixtures: true,
  productionBroker: true,
  channelIds: ["alpha", "beta", "gamma"],
  channelNames: { alpha: "Alpha", beta: "Beta", gamma: "Gamma" },
  historyCounts: { alpha: 1, beta: 0, gamma: 0 },
});

// Real menu hit targets and encrypted preference readback survive a full reload.
appTest(
  "plugins decorate live rows and persist a custom section sort",
  async ({ page, app }, testInfo) => {
    await page.goto(app.origin);
    await openPage(page, "Messages");
    const section = page.locator('[data-sidebar-section="channels"]');
    const rows = section.locator("[data-channel-id]");
    const expectOrder = (ids) =>
      expect
        .poll(() =>
          rows.evaluateAll((elements) =>
            elements.map((element) => element.getAttribute("data-channel-id")),
          ),
        )
        .toEqual(ids);
    await expectOrder(["alpha", "beta", "gamma"]);
    await page.screenshot({
      path: testInfo.outputPath("sidebar-rows-before.png"),
    });
    await openSettings(page);
    await selectSettingsSection(page, "Manage plugins");
    await setPluginEnabled(page, "Host row fixture", true);
    await closeSettings(page);
    await expect(
      section.locator('[data-plugin-row="decorated"] [data-channel-id="beta"]'),
    ).toBeVisible();
    const options = await openSortMenu(page, "Team");
    await expect(
      options.getByRole("menuitemradio", { name: "Reverse name" }),
    ).toBeVisible();
    await expect(
      options.getByRole("menuitemcheckbox", { name: "Beta first" }),
    ).toBeVisible();
    await animationsSettled(options, { subtree: true });
    await page.screenshot({
      path: testInfo.outputPath("sidebar-rows-sort-menu.png"),
    });
    const saved = page.waitForResponse("**/sidebar-sort");
    await options.getByRole("menuitemradio", { name: "Reverse name" }).click();
    const response = await saved;
    expect(response.ok()).toBe(true);
    await response.finished();
    await expectOrder(["gamma", "beta", "alpha"]);
    const betaFirst = options.getByRole("menuitemcheckbox", {
      name: "Beta first",
    });
    await betaFirst.click();
    await expect(betaFirst).toHaveAttribute("aria-checked", "true");
    await expectOrder(["beta", "gamma", "alpha"]);
    await animationsSettled(options, { subtree: true });
    await page.screenshot({
      path: testInfo.outputPath("sidebar-rows-sort-menu-stacked.png"),
    });
    await closeMenus(page);
    await page.reload();
    await expectOrder(["beta", "gamma", "alpha"]);
    for (const [width, mode, fontSize] of [
      [1440, "light", "16px"],
      [1440, "dark", "20px"],
      [390, "light", "20px"],
      [390, "dark", "16px"],
    ]) {
      await page.setViewportSize({ width, height: 850 });
      await page.evaluate(
        ({ mode, fontSize }) => {
          document.documentElement.setAttribute("data-color-mode", mode);
          document.documentElement.style.fontSize = fontSize;
        },
        { mode, fontSize },
      );
      await settleShellToggle(page);
      const toggle = page.locator("[data-shell-sidebar-toggle]");
      if ((await toggle.getAttribute("aria-label"))?.startsWith("Show"))
        await toggle.click();
      const beta = section.locator('[data-channel-id="beta"]');
      await expect(beta).toBeVisible();
      await beta.focus();
      await expect(beta).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(beta).toHaveAttribute("aria-current", "page");
      if (width <= 650)
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
      if ((await toggle.getAttribute("aria-label"))?.startsWith("Show"))
        await toggle.click();
      await expect(beta).toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath(`sidebar-rows-after-${width}-${mode}.png`),
      });
    }
    await openSettings(page);
    await selectSettingsSection(page, "Manage plugins");
    await setPluginEnabled(page, "Host row fixture", false);
    await closeSettings(page);
    await expectOrder(["alpha", "beta", "gamma"]);
    await expect(section.locator("[data-plugin-row]")).toHaveCount(0);
  },
);

appTest.describe("ordinary Solo rows", () => {
  appTest.use({ soloChannels: ["beta"], ownSoloChannels: ["beta"] });

  // Browser seam: the installed contribution wraps the actual shell row, with
  // its menu hit target and keyboard focus, rather than a substitute component.
  appTest(
    "decorates the complete Solo entry without replacing its host interactions",
    async ({ page, app }, info) => {
      await page.goto(app.origin);
      await openPage(page, "Messages");
      const row = page.locator('[data-solo-destination-id="beta"]');
      await expect(row).toBeVisible();
      await openSettings(page);
      await selectSettingsSection(page, "Manage plugins");
      await setPluginEnabled(page, "Host row fixture", true);
      await closeSettings(page);
      const decorated = page
        .locator('[data-plugin-row="decorated"]')
        .filter({ has: row });
      await expect(decorated).toBeVisible();
      const actions = page.getByRole("menu", {
        name: "Actions for Beta",
        exact: true,
      });
      await row.focus();
      await page.keyboard.press("Enter");
      await expect(row).toHaveAttribute("aria-current", "page");
      await row.press("Shift+F10");
      await expect(
        page.getByRole("menuitem", { name: "Rename", exact: true }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(row).toBeFocused();
      await row.click({ button: "right" });
      await actions
        .getByRole("menuitem", { name: "Rename", exact: true })
        .click();
      await expect(
        page.getByRole("textbox", { name: "Chat name", exact: true }),
      ).toHaveValue("Beta");
      await page.keyboard.press("Escape");
      await expect(row).toBeFocused();
      for (const [width, mode, fontSize] of [
        [1440, "light", "16px"],
        [390, "dark", "20px"],
      ]) {
        await page.setViewportSize({ width, height: 850 });
        await page.evaluate(
          ({ mode, fontSize }) => {
            document.documentElement.setAttribute("data-color-mode", mode);
            document.documentElement.style.fontSize = fontSize;
          },
          { mode, fontSize },
        );
        await settleShellToggle(page);
        const toggle = page.locator("[data-shell-sidebar-toggle]");
        if ((await toggle.getAttribute("aria-label"))?.startsWith("Show"))
          await toggle.click();
        await expect(row).toBeVisible();
        await row.click({ button: "right" });
        await expect(actions).toBeVisible();
        await page.screenshot({
          path: info.outputPath(`solo-plugin-row-${width}-${mode}.png`),
        });
        await page.keyboard.press("Escape");
        await expect(row).toBeFocused();
      }
      await openSettings(page);
      await selectSettingsSection(page, "Manage plugins");
      await setPluginEnabled(page, "Host row fixture", false);
      await closeSettings(page);
      await expect(decorated).toHaveCount(0);
      await expect(row).toBeAttached();
    },
  );
});

// Browser seam: Base UI nested submenu focus handoff across ArrowRight,
// ArrowLeft and Enter in real Chromium and WebKit.
appTest(
  "nested row menu submenus preserve keyboard focus and cascade direction in row and header menus",
  async ({ page, app }) => {
    await page.goto(app.origin);
    await openPage(page, "Messages");
    const section = page.locator('[data-sidebar-section="channels"]');
    await openSettings(page);
    await selectSettingsSection(page, "Manage plugins");
    await setPluginEnabled(page, "Host row fixture", true);
    await closeSettings(page);
    const decorated = section.locator('[data-plugin-row="decorated"]');
    const beta = decorated.locator('[data-channel-id="beta"]');
    await expect(beta).toBeVisible();
    await beta.click();
    await expect(beta).toHaveAttribute("aria-current", "page");

    const openNestedAndCheck = async (
      origin,
      actionName,
      expectedValue,
      expectedSide,
    ) => {
      const exportPopup = page.getByRole("menu", {
        name: "Export for Beta",
        exact: true,
      });
      const formatsPopup = page.getByRole("menu", {
        name: "Formats for Beta",
        exact: true,
      });
      const exportTrigger = page.getByRole("menuitem", {
        name: "Export",
        exact: true,
      });
      const rootMenu = page.getByRole("menu").filter({ has: exportTrigger });
      await expect(exportTrigger).toBeVisible();
      await exportTrigger.focus();
      await expect(exportTrigger).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await expect(exportPopup).toBeVisible();
      const formatsTrigger = exportPopup.getByRole("menuitem", {
        name: "Formats",
        exact: true,
      });
      await expect(formatsTrigger).toBeFocused();
      await expect(
        exportPopup.getByRole("menuitem", { name: "Summary", exact: true }),
      ).toBeVisible();
      await page.keyboard.press("ArrowRight");
      await expect(formatsPopup).toBeVisible();
      const textItem = formatsPopup.getByRole("menuitem", {
        name: "Text file",
        exact: true,
      });
      await expect(textItem).toBeFocused();
      await expect(exportPopup).toHaveAttribute("data-side", expectedSide);
      await expect(formatsPopup).toHaveAttribute("data-side", expectedSide);
      await animationsSettled(exportPopup);
      await animationsSettled(formatsPopup);
      const [
        rootBox,
        exportTriggerBox,
        exportBox,
        formatsTriggerBox,
        formatsBox,
      ] = await Promise.all([
        rootMenu.boundingBox(),
        exportTrigger.boundingBox(),
        exportPopup.boundingBox(),
        formatsTrigger.boundingBox(),
        formatsPopup.boundingBox(),
      ]);
      expect(rootBox).not.toBeNull();
      expect(exportTriggerBox).not.toBeNull();
      expect(exportBox).not.toBeNull();
      expect(formatsTriggerBox).not.toBeNull();
      expect(formatsBox).not.toBeNull();
      if (expectedSide === "left") {
        expect(exportBox.x + exportBox.width).toBeLessThanOrEqual(
          exportTriggerBox.x,
        );
        expect(formatsBox.x + formatsBox.width).toBeLessThanOrEqual(
          formatsTriggerBox.x,
        );
        expect(formatsBox.x + formatsBox.width).toBeLessThanOrEqual(rootBox.x);
      } else {
        expect(exportBox.x).toBeGreaterThanOrEqual(
          exportTriggerBox.x + exportTriggerBox.width,
        );
        expect(formatsBox.x).toBeGreaterThanOrEqual(
          formatsTriggerBox.x + formatsTriggerBox.width,
        );
        expect(formatsBox.x).toBeGreaterThanOrEqual(rootBox.x + rootBox.width);
      }
      await page.keyboard.press("ArrowLeft");
      await expect(formatsPopup).toHaveCount(0);
      await expect(formatsTrigger).toBeFocused();
      await page.keyboard.press("ArrowLeft");
      await expect(exportPopup).toHaveCount(0);
      await expect(exportTrigger).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await expect(exportPopup).toBeVisible();
      await expect(formatsTrigger).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await expect(formatsPopup).toBeVisible();
      await expect(textItem).toBeFocused();
      const target = formatsPopup.getByRole("menuitem", {
        name: actionName,
        exact: true,
      });
      await target.focus();
      await expect(target).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("menu")).toHaveCount(0);
      await expect(decorated).toHaveAttribute(
        "data-plugin-row-exported",
        expectedValue,
      );
      await expect(origin).toBeFocused();
    };

    await beta.focus();
    await beta.press("Shift+F10");
    await openNestedAndCheck(beta, "Calendar events", "beta:calendar", "right");

    const headerActions = page.getByRole("button", {
      name: "Channel actions",
      exact: true,
    });
    await headerActions.click();
    await openNestedAndCheck(headerActions, "Text file", "beta:text", "left");
  },
);
