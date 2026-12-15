import { test, expect } from "./source-fixture.mjs";
import { animationsSettled } from "./animations.mjs";
import { pauseClock } from "./clock.mjs";

// Native disabled/blur behavior requires real engines, not jsdom. The fixture
// mounts the actual forms/service; IPC is held at the native boundary only.
test("the repositories folder keeps keyboard focus through save, recovery, cancel and reset without stealing it", async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.isTauri = true;
    window.folderRequests = [];
    window.__TAURI_INTERNALS__ = {
      invoke(command, args) {
        if (command === "workspace_pick_folder")
          return Promise.resolve("~/Development");
        if (command === "credential_pairing_communities")
          return Promise.resolve();
        if (command !== "repositories_folder_validate")
          throw new Error(`Unexpected command: ${command}`);
        window.folderRequests.push(args.path);
        return new Promise((resolve, reject) => {
          window.finishFolder = ({ error, path }) =>
            error ? reject(error) : resolve(path);
        });
      },
    };
  });
  await page.goto("/tests/fixtures/community-local-settings.html");
  const folder = page.getByLabel("Repositories folder", { exact: true });
  const button = (label) =>
    page.getByRole("button", { name: label, exact: true });
  const folderForm = folder.locator("xpath=ancestor::form");
  await button("Choose folder…").focus();
  await page.keyboard.press("Enter");
  await expect(folder).toHaveValue("~/Development");
  await expect(button("Choose folder…")).toBeFocused();
  await folderForm.getByRole("button", { name: "Cancel", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(folder).toBeFocused();
  await folder.fill("/draft");
  try {
    await folder.press("Enter");
    await expect
      .poll(() => page.evaluate(() => window.folderRequests.length))
      .toBe(1);
    await expect(folder).toBeFocused();
    await expect(folder).toHaveAttribute("readonly", "");
    await page.evaluate(() =>
      window.finishFolder({ error: "Folder unavailable" }),
    );
    await expect(page.getByRole("alert")).toHaveText("Folder unavailable");
    await expect(folder).toBeFocused();
    await expect(folder).toBeEditable();

    await button("Save folder").focus();
    await page.keyboard.press("Enter");
    await expect
      .poll(() => page.evaluate(() => window.folderRequests.length))
      .toBe(2);
    await expect(button("Save folder")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await page.keyboard.press("Shift+Tab");
    await expect(
      folderForm.getByRole("button", { name: "Cancel", exact: true }),
    ).toBeFocused();
    await page.evaluate(() => window.finishFolder({ path: "/draft" }));
    await expect(folderForm.getByRole("status")).toBeVisible();
    await expect(folder).toBeFocused();
    await expect
      .poll(() => page.evaluate(() => window.folderRequests.length))
      .toBe(2);

    await button("Restore default").focus();
    await page.keyboard.press("Enter");
    await expect(folder).toHaveValue("");
    await expect(folder).toBeFocused();
    await folder.fill("/another");
    await button("Save folder").focus();
    await page.keyboard.press("Enter");
    await expect
      .poll(() => page.evaluate(() => window.folderRequests.length))
      .toBe(3);
    await button("Outside action").focus();
    await page.evaluate(() => window.finishFolder({ path: "/another" }));
    await expect(folderForm.getByRole("status")).toBeVisible();
    await expect(button("Outside action")).toBeFocused();
  } finally {
    await page.evaluate(() =>
      window.finishFolder?.({ error: "Fixture cleanup" }),
    );
  }
});

// Whether a label holds its width is the browser's to say: jsdom lays nothing
// out. Copy URL is a label with no icon, which gains one with its result.
test("Copy URL shows a copy in the button, which keeps its size and its neighbour's place", async ({
  page,
}) => {
  await page.goto("/tests/fixtures/community-local-settings.html");
  const copy = page.getByRole("button", { name: "Copy URL", exact: true });
  const edit = page.getByRole("button", {
    name: "Edit connection",
    exact: true,
  });
  await expect(copy).toBeVisible();
  await page.evaluate(() => {
    window.copiedUrls = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (value) => window.copiedUrls.push(value) },
    });
  });
  const layout = async () => [
    await copy.boundingBox(),
    await edit.boundingBox(),
  ];
  await animationsSettled(page.locator("body"), { subtree: true });
  // The button shows a copy for 1.5 seconds. Hold the clock so the result
  // stays until it has been read.
  await pauseClock(page);
  const atRest = await layout();
  await copy.click();
  await expect(copy).toHaveText("Copied");
  await expect(copy.locator(".tabler-icon-check")).toBeVisible();
  await expect(copy).toHaveAccessibleName("Copy URL");
  await expect(
    page.getByRole("status").filter({ hasText: /^Copied$/ }),
  ).toHaveCount(1);
  expect(await layout()).toEqual(atRest);
  expect(await page.evaluate(() => window.copiedUrls)).toEqual([
    await page.getByLabel("Community address", { exact: true }).inputValue(),
  ]);
  await page.clock.runFor(1500);
  await expect(copy).toHaveText("Copy URL");
  await expect(copy.locator("svg")).toHaveCount(0);
  // The clock a toast mounts on has run.
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
  expect(await layout()).toEqual(atRest);
});
