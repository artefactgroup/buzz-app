import { test, expect } from "./source-fixture.mjs";
import { settleDialogMotion } from "./navigation.mjs";

// Browser-only: CSS hit testing, native selection, wheel scrolling and focus reveal.
const fixture = "/tests/fixtures/dialog-footer.html";
const scroller = (dialog) =>
  dialog.locator(".buzz-dialog-action-row").filter({ visible: true });

async function settledDialog(page, role = "dialog") {
  const dialog = page.getByRole(role);
  await expect(dialog).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await settleDialogMotion(dialog);
  return dialog;
}

async function headingGap(dialog, scale) {
  await expect
    .poll(() =>
      dialog.evaluate((popup) => {
        const header = popup.querySelector(".buzz-dialog-header");
        const body = popup.querySelector(".buzz-dialog-body");
        return (
          parseFloat(getComputedStyle(header).paddingBottom) +
          parseFloat(getComputedStyle(body).paddingTop)
        );
      }),
    )
    .toBe(12 * scale);
  await expect
    .poll(() =>
      dialog.evaluate((popup) => {
        const header = popup.querySelector(".buzz-dialog-header");
        const body = popup.querySelector(".buzz-dialog-body");
        return (
          body.firstElementChild.getBoundingClientRect().top >=
          header.getBoundingClientRect().bottom
        );
      }),
    )
    .toBe(true);
  if (await dialog.locator('[data-chrome-spacing="padded"]').count()) {
    await expect(dialog.locator(".buzz-dialog-body")).toHaveCSS(
      "padding-top",
      "0px",
    );
    await expect(dialog.locator(".buzz-dialog-header")).toHaveCSS(
      "padding-bottom",
      `${12 * scale}px`,
    );
  }
}

for (const layout of ["flow", "padded", "compact", "wide"]) {
  test(`${layout} footer passes only its gradient gutter through`, async ({
    page,
  }) => {
    for (const theme of ["light", "dark"]) {
      for (const [width, scale] of [
        [1280, 1],
        [800, 1],
        [390, 2],
      ]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(
          `${fixture}?layout=${layout}&theme=${theme}&scale=${scale}`,
        );
        const dialog = await settledDialog(page);
        const footer = dialog.locator(".buzz-dialog-actions");
        const input = dialog.getByRole("textbox", {
          name: "Field 8",
          exact: true,
        });
        await expect(
          dialog.getByRole("button", { name: "Save", exact: true }),
        ).toBeVisible();
        // Place a real body input beneath each part of the sticky footer.
        for (const region of ["gutter", "beside", "below"]) {
          const point = await input.evaluate((field, region) => {
            const popup = field.closest(".buzz-dialog");
            const footer = popup.querySelector(".buzz-dialog-actions");
            const bounds = footer.getBoundingClientRect();
            const style = getComputedStyle(footer);
            const save = [...footer.querySelectorAll("button")].find(
              (b) => b.textContent === "Save",
            );
            const button = save.getBoundingClientRect();
            const y =
              region === "gutter"
                ? bounds.top + parseFloat(style.paddingTop) / 2
                : region === "beside"
                  ? button.top + button.height / 2
                  : button.bottom + 3;
            popup.scrollTop +=
              field.getBoundingClientRect().top + field.clientHeight / 2 - y;
            return {
              x:
                bounds.left +
                (region === "beside"
                  ? 6
                  : parseFloat(getComputedStyle(popup).paddingLeft) + 8),
              y,
            };
          }, region);
          await expect
            .poll(() =>
              input.evaluate((field, p) => {
                const hit = document.elementFromPoint(p.x, p.y);
                return {
                  input: hit === field,
                  footer: !!hit?.closest(".buzz-dialog-actions"),
                };
              }, point),
            )
            .toEqual({
              input: region === "gutter",
              footer: region !== "gutter",
            });
          await page.mouse.click(point.x, point.y);
          if (region === "gutter") await expect(input).toBeFocused();
          else await expect(page.getByLabel("Saved count")).toHaveText("0");
        }
        await expect(footer.locator(".buzz-dialog-bar-material")).toHaveCSS(
          "pointer-events",
          "none",
        );
      }
    }
  });
}

for (const layout of [
  "flow",
  "padded",
  "compact",
  "wide",
  "header-only",
  "stable",
  "stable-tall",
  "flex",
  "right",
  "expanded",
  "stepped",
  "search",
  "navigation",
  "alert",
]) {
  test(`${layout} footer retains controls, text and keyboard access`, async ({
    page,
  }) => {
    for (const [width, scale, theme] of [
      [1280, 1, "light"],
      [800, 1, "dark"],
      [390, 2, "dark"],
    ]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(
        `${fixture}?layout=${layout}&content=mixed&theme=${theme}&scale=${scale}`,
      );
      const dialog = await settledDialog(
        page,
        layout === "alert" ? "alertdialog" : "dialog",
      );
      // Reuse these rendered layouts for body spacing and focus reveal too.
      // Real CSS geometry and browser focus scrolling cannot be proved in jsdom.
      const body = dialog.locator(".buzz-dialog-body");
      if (layout === "header-only") {
        await expect(body).toHaveCount(0);
      } else if (["alert", "navigation", "search"].includes(layout)) {
        const inset = (width <= 480 ? 16 : 32) * scale;
        await expect(body).toHaveCSS(
          "padding-top",
          `${layout === "navigation" ? 0 : layout === "search" ? 12 * scale : inset}px`,
        );
        if (layout === "navigation") {
          await expect(
            dialog.locator(".buzz-dialog-navigation-detail"),
          ).toHaveCSS("padding-top", `${inset}px`);
        }
      } else {
        await headingGap(dialog, scale);
      }
      const save = dialog.getByRole("button", { name: "Save", exact: true });
      await expect(save).toBeEnabled();
      await expect(
        dialog.getByRole("button", { name: "Unavailable" }),
      ).toBeDisabled();
      if (layout !== "alert") {
        const toggle = dialog.getByRole("switch", { name: "Enable plugin" });
        await toggle.click();
        await expect(toggle).toBeChecked();
        await toggle.focus();
        await page.keyboard.press("Space");
        await expect(toggle).not.toBeChecked();
        await dialog.getByRole("combobox", { name: "Footer choice" }).click();
        await page.getByRole("option", { name: "Two", exact: true }).click();
        await expect(
          dialog.getByRole("combobox", { name: "Footer choice" }),
        ).toContainText("Two");
        const text = dialog.getByText("Footer status", { exact: true });
        await text.scrollIntoViewIfNeeded();
        const box = await text.boundingBox();
        await page.mouse.move(box.x + 1, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, {
          steps: 8,
        });
        await page.mouse.up();
        expect(await page.evaluate(() => getSelection()?.toString())).toContain(
          "Footer statu",
        );
        await dialog.getByRole("link", { name: "Details" }).click();
        await expect(page).toHaveURL(/#details$/);
      }
      // Tab skips the disabled action and reaches the save control.
      await save.focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await expect(save).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByLabel("Saved count")).toHaveText("1");
      await save.click();
      await expect(page.getByLabel("Saved count")).toHaveText("2");
    }
  });
}

for (const content of ["wrapped", "portal", "leading-only"]) {
  test(`${content} footer content remains clickable`, async ({ page }) => {
    for (const layout of ["flow", "stable", "stepped"]) {
      for (const [width, scale] of [
        [1280, 1],
        [390, 2],
      ]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(
          `${fixture}?content=${content}&layout=${layout}&scale=${scale}`,
        );
        const button = page.getByRole("button", {
          name: content === "leading-only" ? "Leading action" : "Save",
          exact: true,
        });
        await button.click();
        await expect(page.getByLabel("Saved count")).toHaveText("1");
      }
    }
  });
}

for (const feature of ["forced-colors", "prefers-reduced-transparency"]) {
  test(`${feature} keeps the opaque gutter from reaching hidden content`, async ({
    page,
    context,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "WebKit does not expose these media emulations",
    );
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [
        {
          name: feature,
          value: feature === "forced-colors" ? "active" : "reduce",
        },
      ],
    });
    await page.goto(fixture);
    expect(
      await page.evaluate(
        (feature) =>
          matchMedia(
            `(${feature}: ${feature === "forced-colors" ? "active" : "reduce"})`,
          ).matches,
        feature,
      ),
    ).toBe(true);
    const footer = page.locator(".buzz-dialog-actions");
    await expect(footer).toHaveCSS("pointer-events", "auto");
    const point = await footer.evaluate((node) => {
      const box = node.getBoundingClientRect();
      return {
        x: box.left + box.width / 2,
        y: box.top + parseFloat(getComputedStyle(node).paddingTop) / 2,
      };
    });
    expect(
      await page.evaluate(
        (p) =>
          !!document
            .elementFromPoint(p.x, p.y)
            ?.closest(".buzz-dialog-actions"),
        point,
      ),
    ).toBe(true);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByLabel("Saved count")).toHaveText("1");
    if (feature !== "forced-colors") return;
    // The scrollbar inset bands paint as the dialog's own background.
    const box = await page.getByRole("dialog").boundingBox();
    const strip = (x, y) =>
      page.screenshot({ clip: { x, y, width: 20, height: 2 } });
    const fill = await strip(box.x + 4, box.y + box.height / 2);
    expect(await strip(box.x + 40, box.y + 8)).toEqual(fill);
    expect(await strip(box.x + 40, box.y + box.height - 10)).toEqual(fill);
    // A focused destination preview card still shows its focus ring.
    await page.keyboard.press("Escape");
    const card = await page.evaluateHandle(() => {
      const link = document.createElement("a");
      link.className = "buzz-preview-card";
      link.dataset.destination = "";
      link.dataset.buzzUi = "";
      link.tabIndex = 0;
      link.href = "#preview";
      link.textContent = "Preview";
      link.style.cssText = "position: fixed; top: 40px; left: 40px";
      document.body.append(link);
      return link;
    });
    const area = { x: 20, y: 20, width: 200, height: 100 };
    const resting = await page.screenshot({ clip: area });
    await card.evaluate((link) => {
      document.documentElement.dataset.keyboardNavigation = "";
      link.focus({ focusVisible: true });
    });
    expect(await page.screenshot({ clip: area })).not.toEqual(resting);
  });
}

test("a dialog at 80% interface size leaves room for the last control's focus ring", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 500 });
  await page.goto(`${fixture}?layout=navigation&scale=0.8`);
  const dialog = await settledDialog(page);
  const field = dialog.getByRole("textbox", { name: "Field 16", exact: true });
  const room = await field.evaluate((input) => {
    const pane = input.closest(".buzz-dialog-navigation-detail");
    pane.scrollTop = pane.scrollHeight;
    const end =
      pane.getBoundingClientRect().bottom -
      parseFloat(getComputedStyle(pane).borderBottomWidth);
    return end - input.getBoundingClientRect().bottom;
  });
  // The ring is 2px wide with a 2px offset.
  expect(room).toBeGreaterThanOrEqual(4);
});

test("a scrolling dialog keeps its scrollport clear of the rounded corners", async ({
  page,
}) => {
  for (const width of [1280, 480]) {
    await page.setViewportSize({ width, height: 400 });
    await page.goto(`${fixture}?layout=flow`);
    const dialog = await settledDialog(page);
    const corner = await dialog.evaluate((popup) => {
      const style = getComputedStyle(popup);
      const radius = parseFloat(style.borderTopRightRadius);
      // The scrollport starts below the block border; the curve reaches this
      // far in from the side at that depth.
      const depth = Math.min(parseFloat(style.borderTopWidth), radius);
      const curve = radius - Math.sqrt(radius ** 2 - (radius - depth) ** 2);
      return {
        scrolls: popup.scrollHeight > popup.clientHeight,
        clear: parseFloat(style.borderRightWidth) >= curve,
      };
    });
    expect(corner).toEqual({ scrolls: true, clear: true });
  }
});

test("a fitting dialog stays still and Save keeps its place at the end of a scroll", async ({
  page,
}) => {
  for (const width of [850, 480]) {
    await page.setViewportSize({ width, height: 400 });
    await page.goto(`${fixture}?layout=header-only`);
    const fitting = await settledDialog(page);
    expect(
      await fitting.evaluate(
        (popup) => popup.scrollHeight - popup.clientHeight,
      ),
    ).toBe(0);
    await page.goto(`${fixture}?layout=flow`);
    const dialog = await settledDialog(page);
    const save = dialog.getByRole("button", { name: "Save", exact: true });
    const before = await save.boundingBox();
    await dialog.evaluate((popup) => {
      popup.scrollTop = popup.scrollHeight;
    });
    await expect.poll(() => save.boundingBox()).toEqual(before);
    await page.mouse.click(
      before.x + before.width / 2,
      before.y + before.height / 2,
    );
    await expect(page.getByLabel("Saved count")).toHaveText("1");
  }
});

test("overflowing sticky footer accepts wheel input over gaps and reveals keyboard focus", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto(`${fixture}?content=overflow&scale=2`);
  const dialog = await settledDialog(page);
  const row = scroller(dialog);
  await expect
    .poll(() => row.evaluate((el) => el.scrollWidth > el.clientWidth))
    .toBe(true);
  const point = await row.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.bottom - 6 };
  });
  expect(
    await page.evaluate(
      (p) =>
        document
          .elementFromPoint(p.x, p.y)
          ?.classList.contains("buzz-dialog-action-row"),
      point,
    ),
  ).toBe(true);
  await page.mouse.move(point.x, point.y);
  await page.mouse.wheel(200, 0);
  await expect
    .poll(() => row.evaluate((el) => el.scrollLeft))
    .toBeGreaterThan(0);
  await row.evaluate((el) => {
    el.scrollLeft = 0;
  });
  const save = dialog.getByRole("button", {
    name: "Publish profile & open",
    exact: true,
  });
  await dialog.getByRole("textbox", { name: "Field 16", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(save).toBeFocused();
  await expect
    .poll(() =>
      save.evaluate((button) => {
        const box = button.getBoundingClientRect();
        const row = button
          .closest(".buzz-dialog-action-row")
          .getBoundingClientRect();
        return (
          box.right > row.left &&
          box.left < row.right &&
          box.top >= 0 &&
          box.bottom <= innerHeight
        );
      }),
    )
    .toBe(true);
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Saved count")).toHaveText("1");
});
