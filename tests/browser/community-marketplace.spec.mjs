import { openExplorePlugins } from "./navigation.mjs";
import { searchBrowsePlugins } from "./plugin-settings.mjs";
import { expect, test } from "./fixture.mjs";
import { open } from "./timeline.mjs";
import { openPage } from "./navigation.mjs";

test.use({
  productionBroker: true,
  historyCounts: { alpha: 2 },
  enabledPlugins: ["buzz.community-marketplace"],
});

// The web host can't make plugin network requests, so the page shows the index
// built into this version and says so.
test("Community Marketplace opens from the page list, browses the built-in index and hands installs to the desktop app", async ({
  page,
  app,
}) => {
  await open(page, app);
  await openPage(page, "Community Marketplace");
  await expect(
    page.getByRole("heading", { name: "Community Marketplace", level: 1 }),
  ).toBeVisible();
  const card = page.getByText("Counter playground", { exact: true });
  await expect(card).toBeVisible();
  await expect(
    page.getByText("Showing the index built into this version"),
  ).toBeVisible();
  await page.getByRole("searchbox").fill("shortcut");
  await expect(card).toHaveCount(0);
  await expect(
    page.getByText("Shortcut counter", { exact: true }),
  ).toBeVisible();
  // Installs are handed off to the desktop app, not offered here.
  await expect(page.getByRole("button", { name: "Add to Buzz" })).toHaveCount(
    0,
  );
  await page.getByRole("searchbox").fill("");
  await page
    .getByRole("button", { name: "Details for Counter playground" })
    .click();
  await expect(
    page.getByRole("link", { name: "Open in the Buzz desktop app" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Add to Buzz" })).toHaveCount(
    0,
  );
});

test("the Add your plugin dialog keeps its actions in view in a short window", async ({
  page,
  app,
}) => {
  await open(page, app);
  await openPage(page, "Community Marketplace");
  await page.setViewportSize({ width: 900, height: 400 });
  await page.getByRole("button", { name: "Add your plugin" }).click();
  const dialog = page.getByRole("dialog", { name: "Add your plugin" });
  await expect(dialog).toBeVisible();
  await dialog.locator(".bm-dialog-body").evaluate((body) => {
    const long = document.createElement("p");
    long.textContent = "A long description. ".repeat(400);
    body.append(long);
  });
  const close = dialog
    .getByRole("button", { name: "Close", exact: true })
    .last();
  await expect(close).toBeInViewport({ ratio: 1 });
  const box = await dialog.boundingBox();
  expect(box.y + box.height).toBeLessThanOrEqual(400);
  const scroller = await dialog.evaluate(
    (popup) =>
      [popup, ...popup.querySelectorAll("*")].find(
        (element) =>
          element.scrollHeight > element.clientHeight + 1 &&
          /auto|scroll/.test(getComputedStyle(element).overflowY),
      )?.className,
  );
  expect(scroller).toBeTruthy();
  await expect(dialog.locator(".buzz-dialog-actions")).toBeInViewport({
    ratio: 1,
  });
});

test("Explore shows bundled plugins without embedding the Community catalog", async ({
  page,
  app,
}) => {
  await open(page, app);
  await openExplorePlugins(page);
  await expect(
    page.getByRole("button", { name: "View Community Marketplace details" }),
  ).toBeVisible();
  await searchBrowsePlugins(page, "Shortcut counter");
  await expect(
    page.getByText("No plugins match", { exact: true }),
  ).toBeVisible();
});
