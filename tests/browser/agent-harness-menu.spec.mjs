import { test, expect } from "./source-fixture.mjs";

// Pointer entry on an unavailable choice focuses that choice, but older WebKit
// left focus on the menu root instead. jsdom cannot reproduce either focus path
// or the resulting nested dismissal, so both run in every engine.
for (const focus of ["choice", "menu root"])
  test(`harness help consumes Escape before its menu after pointer entry (${focus} focused)`, async ({
    page,
  }) => {
    await page.goto("/tests/fixtures/agent-library.html?harness=local");
    await page.getByRole("gridcell", { name: "Ada", exact: true }).click();
    const trigger = page.getByRole("button", { name: /^Change harness/ });
    await trigger.click();
    const menu = page.getByRole("menu");
    const choice = menu.getByRole("menuitemradio", {
      name: "Builderlab",
      exact: true,
    });
    await expect(choice).toHaveAttribute("aria-disabled", "true");
    await choice.hover();
    const help = page.getByRole("dialog", { name: "Harness availability" });
    await expect(help).toBeVisible();
    if (focus === "menu root") await menu.focus();
    await expect(focus === "menu root" ? menu : choice).toBeFocused();
    await expect(help).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(help).toBeHidden();
    await expect(menu).toBeVisible();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
  });
