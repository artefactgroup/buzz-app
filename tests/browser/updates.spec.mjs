import { readFile } from "node:fs/promises";
import { expect } from "./fixture.mjs";
import { diskTest as test } from "./disk-profile.mjs";
import { activate, open } from "./timeline.mjs";
import {
  closeSettings,
  openSettings,
  selectSettingsSection,
} from "./navigation.mjs";

test.use({ historyCounts: { alpha: 0, beta: 0 } });

const button = (page, name) => page.getByRole("button", { name, exact: true });
const READY = "Update to 1.2.3. Buzz will restart.";

// Native IPC is the boundary fixture; the updater plugin client, the
// updates owner, Settings, the top-bar action and the toast are production
// code. Plugin commands are denied unless the main-window capability grants
// them, as Tauri's ACL does.
async function nativeUpdater(
  page,
  {
    checkResults,
    installErrors = [],
    restartErrors = [],
    onRestart,
    holdChecks = false,
    channels = null,
  },
) {
  const capability = JSON.parse(
    await readFile(
      new URL("../../src-tauri/capabilities/default.json", import.meta.url),
      "utf8",
    ),
  );
  const granted = capability.permissions.map((permission) =>
    typeof permission === "string" ? permission : permission.identifier,
  );
  if (onRestart) await page.exposeFunction("fixtureUpdateRestart", onRestart);
  await page.addInitScript(
    ({
      granted,
      checkResults,
      installErrors,
      restartErrors,
      holdChecks,
      channels,
    }) => {
      window.isTauri = true;
      window.updaterCalls = [];
      window.checkResults = checkResults;
      const plugins = ["channels", "github", "bestie", "repos"].map((name) => ({
        manifest: { id: `buzz.${name}`, name, apiVersion: 1 },
        source: "bundled",
        enabled: true,
        revision: "bundled",
        previous: null,
        reloadable: false,
        error: null,
      }));
      let nextCallback = 0;
      let nextResource = 100;
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => ++nextCallback,
        unregisterCallback() {},
        invoke: async (command, args) => {
          if (command === "plugin:app|version") return "1.0.0";
          if (command === "get_build_identity")
            return { revision: "b".repeat(64), state: "clean" };
          if (command === "update_channels") return channels;
          if (command === "deep_link_take") return [];
          if (command === "deep_link_watch") return;
          if (command === "plugin_catalog")
            return {
              status: "ready",
              externalPluginsPaused: false,
              catalog: {
                profile: "fixture",
                location: "isolated IPC",
                plugins: structuredClone(plugins),
              },
            };
          if (command === "plugin_module") return "export function apply() {}";
          // Agent storage starts empty; the app saves agent state there.
          if (command === "app_agent_state_load") return {};
          if (command === "app_agent_state_set") return;
          if (command === "credential_pairing_communities") return;
          const plugin = /^plugin:(updater|resources)\|(\w+)$/.exec(command);
          if (
            !plugin &&
            command !== "update_restart" &&
            command !== "update_channel_check"
          )
            throw new Error(`Unexpected command ${command}`);
          window.updaterCalls.push({ command, args });
          const [, name, action] = plugin ?? [];
          const permission = plugin
            ? `${name === "resources" ? "core:" : ""}${name}:allow-${action.replaceAll("_", "-")}`
            : command === "update_channel_check"
              ? "allow-update-channel-check"
              : "allow-update-restart";
          if (!granted.includes(permission))
            throw new Error(
              `${command} not allowed. Permissions: ${permission}`,
            );
          if (
            command === "plugin:updater|check" ||
            command === "update_channel_check"
          ) {
            if (
              holdChecks &&
              window.updaterCalls.filter((call) => call.command === command)
                .length > 1
            )
              await new Promise((resolve) => {
                window.finishCheck = resolve;
              });
            const result = window.checkResults.shift();
            if (typeof result === "string") throw new Error(result);
            if (result?.blocked) return result;
            return result
              ? {
                  rid: ++nextResource,
                  version: "1.2.3",
                  currentVersion: "1.0.0",
                  ...(typeof result === "object" ? result : {}),
                }
              : null;
          }
          if (command === "plugin:updater|download")
            return new Promise((resolve) => {
              window.finishDownload = () => resolve(++nextResource);
            });
          if (command === "update_restart") {
            if (restartErrors.length) throw new Error(restartErrors.shift());
            if (window.fixtureUpdateRestart) {
              await window.fixtureUpdateRestart(
                window.updaterCalls.map(({ command }) => command),
              );
              // The harness closes the process without resuming this renderer.
              return new Promise(() => {});
            }
          }
          if (command === "plugin:updater|install" && installErrors.length)
            throw new Error(installErrors.shift());
        },
      };
    },
    {
      granted,
      checkResults,
      installErrors,
      restartErrors,
      holdChecks,
      channels,
    },
  );
}

async function openUpdates(page, app) {
  await page.goto(app.origin);
  await openSettings(page);
  await selectSettingsSection(page, "Software updates");
  return page
    .getByRole("region", { name: "Software updates", exact: true })
    .getByRole("status");
}

const commands = (page) =>
  page.evaluate(() => window.updaterCalls.map((call) => call.command));

// Covers real Settings/Select, updater IPC and the top-bar action together.
// Storage failures and stale-result permutations stay in owner tests.
test("the channel picker retires the old update action and restores its saved choice", async ({
  page,
  app,
}, info) => {
  await nativeUpdater(page, {
    checkResults: [null, true],
    channels: {
      default: "beta",
      channels: [
        { id: "stable", label: "Stable" },
        { id: "beta", label: "Beta" },
      ],
    },
  });
  const status = await openUpdates(page, app);
  const picker = page.getByRole("combobox", {
    name: "Update channel",
    exact: true,
  });
  await expect(picker).toContainText("Beta");
  await picker.click();
  await page.getByRole("option", { name: "Stable", exact: true }).click();
  await expect(status).toHaveText("Check for the current release on Stable.");
  await button(page, "Check for updates").click();
  await expect(status).toHaveText("Downloading update…");
  await expect(picker).toBeDisabled();
  await page.evaluate(() => window.finishDownload());
  await expect(status).toHaveText(
    "Version 1.2.3 is ready to install. Buzz will restart.",
  );
  await page.screenshot({ path: info.outputPath("newer-stable-release.png") });
  await picker.focus();
  await picker.press("ArrowDown");
  await page.getByRole("option", { name: "Beta", exact: true }).click();
  await expect(status).toHaveText("Check for the current release on Beta.");
  await picker.click();
  await page.getByRole("option", { name: "Stable", exact: true }).click();
  await closeSettings(page);
  await expect(button(page, READY)).toHaveCount(0);
  await page.reload();
  await openSettings(page);
  await selectSettingsSection(page, "Software updates");
  await expect(
    page.getByRole("combobox", { name: "Update channel", exact: true }),
  ).toContainText("Stable");
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.updaterCalls
          .filter((c) => c.command === "update_channel_check")
          .map((c) => c.args.channel),
      ),
    )
    .toEqual(["stable"]);
});

test("a manual check on Stable waits for a compatible older release before offering installation", async ({
  page,
  app,
}, info) => {
  await nativeUpdater(page, {
    checkResults: [
      null,
      { version: "0.8.0", blocked: true },
      { version: "0.9.0", isOlder: true },
    ],
    channels: {
      default: "beta",
      channels: [
        { id: "stable", label: "Stable" },
        { id: "beta", label: "Beta" },
      ],
    },
  });
  const status = await openUpdates(page, app);
  await page.getByRole("combobox", { name: "Update channel" }).click();
  await page.getByRole("option", { name: "Stable", exact: true }).click();
  await button(page, "Check for updates").click();
  await expect(status).toContainText(
    "version 0.8.0 will keep your Attention history",
  );
  await expect(button(page, "Install older version")).toHaveCount(0);
  await page
    .getByRole("region", { name: "Software updates", exact: true })
    .screenshot({
      path: info.outputPath("older-stable-withheld.png"),
    });
  await button(page, "Check again").click();
  await expect(status).toHaveText("Downloading update…");
  await page.evaluate(() => window.finishDownload());
  await expect(status).toHaveText(
    "Version 0.9.0 is older than your installed version. Buzz will restart.",
  );
  await expect(button(page, "Install older version")).toBeEnabled();
  await page.screenshot({ path: info.outputPath("older-stable-release.png") });
  expect(await commands(page)).toEqual([
    "update_channel_check",
    "update_channel_check",
    "update_channel_check",
    "plugin:updater|download",
  ]);
  await closeSettings(page);
  const action = button(
    page,
    "Install older version 0.9.0. Buzz will restart.",
  );
  for (const width of [760, 480]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(action).toBeInViewport({ ratio: 1 });
    await expect(action).toHaveText("Install older version 0.9.0");
  }
  await action.screenshot({
    path: info.outputPath("older-stable-top-bar.png"),
  });
  await action.click();
  await expect.poll(() => commands(page)).toContain("update_restart");
  expect(
    (await commands(page)).filter(
      (command) => command === "update_channel_check",
    ),
  ).toHaveLength(3);
});

test("update checks recover from failure, download, and restart from the top bar", async ({
  page,
  app,
}, info) => {
  // The startup background check finds nothing; manual checks consume the rest.
  await nativeUpdater(page, {
    checkResults: [null, null, "network down", true],
    holdChecks: true,
  });
  const status = await openUpdates(page, app);
  const notices = page.getByRole("region", { name: "App notifications" });

  await expect(status).toHaveText("Check if a new version is available.");
  const action = button(page, "Check for updates");
  const settings = page.getByRole("region", {
    name: "Software updates",
    exact: true,
  });
  const card = settings.locator(".buzz-empty-state");
  const disclosure = settings.getByRole("button", { name: "Build details" });
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await expect(settings.getByText(/^Native image source:/)).toHaveCount(0);
  // Browser geometry verifies the card and action fit the centered settings column.
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await action.scrollIntoViewIfNeeded();
    await expect(action).toBeInViewport({ ratio: 1 });
    await expect
      .poll(() =>
        card.evaluate((root) => {
          const bounds = root.getBoundingClientRect();
          return (
            root.scrollWidth <= root.clientWidth &&
            [...root.querySelectorAll("*")].every((node) => {
              const box = node.getBoundingClientRect();
              return box.left >= bounds.left && box.right <= bounds.right;
            })
          );
        }),
      )
      .toBe(true);
    await page.screenshot({
      path: info.outputPath(`update-card-${width}.png`),
    });
    await action.focus();
    await page.keyboard.press("Tab");
    await expect(disclosure).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(disclosure).toHaveAttribute("aria-expanded", "true");
    const identity = settings.getByText(
      `Native image source: ${"b".repeat(64)} · clean`,
    );
    await expect(identity).toBeVisible();
    await expect
      .poll(async () => {
        const bounds = await settings.boundingBox();
        return identity.evaluate((node, bounds) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return (
            bounds &&
            [...range.getClientRects()].every(
              (box) =>
                box.left >= bounds.x && box.right <= bounds.x + bounds.width,
            )
          );
        }, bounds);
      })
      .toBe(true);
    await expect(action).toBeInViewport({ ratio: 1 });
    await page.screenshot({
      path: info.outputPath(`update-build-details-${width}.png`),
    });
    await disclosure.click();
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await expect(disclosure).toBeFocused();
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await action.focus();
  // Native focus must survive the held IPC check and every result row.
  for (const [label, result] of [
    ["Check for updates", "You're on the latest version."],
    ["Check again", "Update failed: network down"],
    ["Retry", "Downloading update…"],
  ]) {
    await button(page, label).press("Enter");
    await expect(status).toHaveText("Checking for updates…");
    await expect(button(page, "Check for updates")).toBeFocused();
    await expect
      .poll(() => page.evaluate(() => typeof window.finishCheck))
      .toBe("function");
    await page.evaluate(() => {
      window.finishCheck();
      delete window.finishCheck;
    });
    await expect(status).toHaveText(result);
    await expect(card.getByRole("button")).toBeFocused();
  }
  await expect(status).toHaveText("Downloading update…");
  await expect(button(page, READY)).toHaveCount(0);

  await page.evaluate(() => window.finishDownload());
  await expect(status).toHaveText(
    "Version 1.2.3 is ready to install. Buzz will restart.",
  );
  await closeSettings(page);
  await expect(button(page, READY)).toHaveText("Update to 1.2.3");
  await expect(notices.getByRole("dialog")).toHaveCount(0);
  await button(page, READY).click();
  // Installing first checks for a newer release; none is found.
  await expect
    .poll(() => page.evaluate(() => typeof window.finishCheck))
    .toBe("function");
  await page.evaluate(() => window.finishCheck());
  await expect
    .poll(() => commands(page))
    .toEqual([
      "plugin:updater|check",
      "plugin:updater|check",
      "plugin:updater|check",
      "plugin:updater|check",
      "plugin:updater|download",
      "plugin:updater|check",
      "plugin:updater|install",
      "update_restart",
    ]);
  const install = await page.evaluate(() =>
    window.updaterCalls.find((c) => c.command === "plugin:updater|install"),
  );
  expect(install.args).toEqual({ updateRid: 101, bytesRid: 102 });
});

test("retry after a failed install releases native update resources before checking again", async ({
  page,
  app,
}) => {
  await nativeUpdater(page, {
    checkResults: [true, null, true],
    installErrors: ["read-only location"],
    restartErrors: ["shutdown refused"],
  });
  const status = await openUpdates(page, app);
  await expect(status).toHaveText("Downloading update…");
  await page.evaluate(() => window.finishDownload());
  await closeSettings(page);
  await button(page, READY).click();
  const notices = page.getByRole("region", { name: "App notifications" });
  await expect(
    notices.getByText("Update failed", { exact: true }),
  ).toBeVisible();
  await expect(notices.getByText("read-only location")).toBeVisible();
  await notices.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(notices.getByText("Downloading update...")).toBeVisible();
  const calls = await page.evaluate(() => window.updaterCalls);
  expect(calls.slice(4).map(({ command, args }) => [command, args])).toEqual([
    ["plugin:resources|close", { rid: 102 }],
    ["plugin:resources|close", { rid: 101 }],
    [
      "plugin:updater|check",
      { headers: [["cache-control", "no-cache"]], timeout: 30_000 },
    ],
    [
      "plugin:updater|download",
      expect.objectContaining({ rid: 103, timeout: 1_800_000 }),
    ],
  ]);
  await expect(button(page, READY)).toHaveCount(0);
  await page.evaluate(() => window.finishDownload());
  // A successful retry hands the ready update back to the top bar.
  await expect(notices.getByRole("dialog")).toHaveCount(0);
  await button(page, READY).click();
  await expect(notices.getByText("shutdown refused")).toBeVisible();
  await notices.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(
    notices.getByText("You're on the latest version."),
  ).toBeVisible();
});

test("the top-bar update action fits narrow windows and confirms a replacement from the keyboard", async ({
  page,
  app,
}, info) => {
  await nativeUpdater(page, { checkResults: [true, { version: "1.2.4" }] });
  const status = await openUpdates(page, app);
  await page.evaluate(() => window.finishDownload());
  await expect(status).toHaveText(
    "Version 1.2.3 is ready to install. Buzz will restart.",
  );
  await closeSettings(page);
  const action = button(page, READY);
  for (const width of [1200, 760, 480]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(action).toBeInViewport({ ratio: 1 });
    await expect(action).toHaveText("Update to 1.2.3");
  }
  await action.screenshot({
    path: info.outputPath("newer-update-top-bar.png"),
  });
  await expect(
    page.getByRole("region", { name: "App notifications" }).getByRole("dialog"),
  ).toHaveCount(0);

  await action.focus();
  await page.keyboard.press("Enter");
  await expect
    .poll(
      async () =>
        (await commands(page)).filter(
          (command) => command === "plugin:updater|download",
        ).length,
    )
    .toBe(2);
  // The busy pill names the newer release it is fetching before offering it.
  const downloading = button(page, "Downloading 1.2.4");
  await expect(downloading).toBeFocused();
  await expect(downloading).toHaveText("Downloading 1.2.4…");
  await downloading.screenshot({
    path: info.outputPath("newer-update-downloading.png"),
  });
  await page.evaluate(() => window.finishDownload());
  const replacement = button(page, "Update to 1.2.4. Buzz will restart.");
  await expect(replacement).toBeFocused();
  await expect(replacement).toHaveText("Update to 1.2.4");
  expect(await commands(page)).not.toContain("plugin:updater|install");
  await page.keyboard.press("Enter");
  await expect
    .poll(() => commands(page))
    .toEqual([
      "plugin:updater|check",
      "plugin:updater|download",
      "plugin:updater|check",
      "plugin:updater|download",
      "plugin:resources|close",
      "plugin:resources|close",
      "plugin:updater|check",
      "plugin:updater|install",
      "update_restart",
    ]);
});

test.describe("with a disposable disk profile", () => {
  test.use({
    productionBroker: true,
    readState: true,
    threadUnread: true,
    historyCounts: { alpha: 8, beta: 1 },
    savedCommunities: ["primary"],
  });

  test("the last tab close survives the mocked update restart", async ({
    app,
    disk,
  }) => {
    const page = await disk.open();
    const restart = Promise.withResolvers();
    await nativeUpdater(page, {
      checkResults: [true],
      onRestart: restart.resolve,
    });
    await open(page, app);
    const tabs = (page) =>
      page.getByRole("tablist", { name: "Panel tabs" }).getByRole("tab");
    const viewer = (page) =>
      page.getByRole("complementary", { name: "Thread", exact: true });
    for (const root of app.histories
      .get("primary/alpha")
      .filter((row) => row.content.startsWith("Thread root"))) {
      await activate(
        page
          .locator(
            `[data-channel-timeline="alpha"] [data-message-id="${root.id}"]`,
          )
          .getByRole("button", { name: /^View thread:/ }),
      );
      await expect(
        viewer(page).getByText(root.content, { exact: true }),
      ).toBeVisible();
    }
    await expect(tabs(page)).toHaveText(["Thread root 0", "Thread root 1"]);
    await expect(tabs(page).last()).toHaveAttribute("aria-selected", "true");
    await expect
      .poll(() => page.evaluate(() => typeof window.finishDownload))
      .toBe("function");
    await page.evaluate(() => window.finishDownload());
    const update = button(page, READY);
    await expect(update).toBeEnabled();

    // Close a different tab after the update is ready. Don't inspect or copy
    // view storage, or wait for persistence before accepting the update.
    await tabs(page)
      .first()
      .locator("xpath=..")
      .getByRole("button", { name: /^Close / })
      .click();
    const [calls] = await Promise.all([restart.promise, update.click()]);
    expect(calls.slice(-2)).toEqual([
      "plugin:updater|install",
      "update_restart",
    ]);

    // The restart IPC, not a reload or manual close, hands off to the fixture.
    // Opening closes the prior browser process and reuses only its disk profile.
    const reopened = await disk.open();
    await nativeUpdater(reopened, { checkResults: [null] });
    await reopened.goto(app.origin);
    await expect(tabs(reopened)).toHaveText(["Thread root 1"]);
    await expect(tabs(reopened).first()).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(
      viewer(reopened).getByText("Thread root 1", { exact: true }),
    ).toBeVisible();
  });
});
