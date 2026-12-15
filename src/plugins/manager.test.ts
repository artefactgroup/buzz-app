import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import * as React from "react";
import {
  createPluginManager,
  pluginEnabled,
  type PluginManager,
  type BundledPlugin,
} from "./manager";
import { PagesService } from "../features/pages/service";
import type { PluginStorage } from "./storage";
import type { StorageResult } from "./types";
import { pluginInstalled } from "./installation-status";

const ready = (
  enabled = true,
  paused = false,
): Extract<StorageResult, { status: "ready" }> => ({
  status: "ready",
  externalPluginsPaused: paused,
  catalog: {
    profile: "test",
    location: "test",
    plugins: [
      {
        manifest: { id: "example", name: "Example", apiVersion: 1 },
        source: paused ? "external" : "bundled",
        enabled,
        revision: "one",
        previous: null,
        reloadable: paused,
        error: null,
      },
    ],
  },
});
const managers: PluginManager[] = [];
const roots: Context[] = [];
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.dispose()));
  await Promise.all(roots.splice(0).map((root) => root.fiber.dispose()));
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function harness(
  overrides: Partial<PluginStorage> = {},
  fail: boolean | (() => boolean) = false,
  builtIn: readonly BundledPlugin[] = [],
) {
  const installation: PluginStorage = {
    getCatalog: vi.fn(async () => ready()),
    changePlugin: vi.fn(async () => ready(false)),
    recoverSettings: vi.fn(async () => ready()),
    readModule: vi.fn(async () => ""),
    reloadPlugin: vi.fn(async () => ready(false)),
    ...overrides,
  };
  const root = new Context();
  roots.push(root);
  const plugins = createPluginManager(root, {
    storage: installation,
    builtIn,
    bundled: [
      {
        manifest: { id: "example", name: "Example", apiVersion: 1 },
        module: {
          inject: ["pages"],
          apply(ctx) {
            if (typeof fail === "function" ? fail() : fail)
              throw new Error("Activation failed");
            ctx.pages.register({
              id: "main",
              title: "Main",
              component: () => null,
            });
          },
        },
      },
    ],
  });
  const pages = new PagesService(root);
  managers.push(plugins);
  return { plugins, pages, installation, root };
}
function deferred() {
  let resolve!: (result: StorageResult) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<StorageResult>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

it("runs host contributions while optional storage is pending and in recovery", async () => {
  const pending = deferred();
  const { plugins, pages } = harness(
    { getCatalog: () => pending.promise },
    false,
    [
      {
        manifest: { id: "host.feature", name: "Host feature", apiVersion: 1 },
        module: {
          inject: ["pages"],
          apply(ctx) {
            ctx.pages.register({
              id: "main",
              title: "Host",
              component: () => null,
            });
          },
        },
      },
    ],
  );
  const hostOwned = [
    { id: "host.feature", name: "Host feature", apiVersion: 1 },
  ];
  await vi.advanceTimersByTimeAsync(0);
  expect(plugins.startup()).toBe("loading");
  expect(plugins.snapshot().hostOwned).toEqual(hostOwned);
  expect(pages.snapshot().map(({ key }) => key)).toEqual(["host.feature/main"]);
  pending.resolve({
    status: "recovery",
    reason: "Storage unavailable",
    canReset: false,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(plugins.startup()).toBe("recovery");
  expect(plugins.snapshot().hostOwned).toEqual(hostOwned);
  expect(pages.snapshot().map(({ key }) => key)).toEqual(["host.feature/main"]);
  await plugins.dispose();
  expect(pages.snapshot()).toEqual([]);
});

it("keeps startup unsettled until the catalog is read and its plugins start", async () => {
  const pending = deferred();
  const { root, pages } = harness({ getCatalog: () => pending.promise });
  await vi.advanceTimersByTimeAsync(0);
  expect(root.pluginStatus.settled?.()).toBe(false);
  pending.resolve(ready());
  await vi.advanceTimersByTimeAsync(0);
  expect(pages.snapshot()).toHaveLength(1);
  expect(root.pluginStatus.settled?.()).toBe(true);
});
it("keeps startup unsettled while a failed catalog read retries, but not in recovery the user must act on", async () => {
  const { root, pages } = harness({
    getCatalog: vi
      .fn<PluginStorage["getCatalog"]>()
      .mockRejectedValueOnce(new Error("Storage offline"))
      .mockResolvedValue({
        status: "recovery",
        reason: "Unreadable settings",
        canReset: true,
      }),
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(root.pluginStatus.settled?.()).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(pages.snapshot()).toHaveLength(0);
  expect(root.pluginStatus.settled?.()).toBe(true);
});
it("activates and observes CLI changes without any React subscribers", async () => {
  const { plugins, pages, installation } = harness();
  expect(plugins.startup()).toBe("loading");
  await vi.advanceTimersByTimeAsync(0);
  expect(plugins.startup()).toBe("ready");
  expect(pages.snapshot()).toHaveLength(1);
  const snapshot = plugins.snapshot();
  await vi.advanceTimersByTimeAsync(1000);
  expect(plugins.snapshot()).toBe(snapshot);
  vi.mocked(installation.getCatalog).mockResolvedValue(ready(false));
  await vi.advanceTimersByTimeAsync(1000);
  expect(pages.snapshot()).toHaveLength(0);
});
it("publishes the managed policy beside the catalog and follows its changes without activating anything", async () => {
  const entry = {
    id: "example.managed",
    repository: "https://example.com/plugins",
    reference: "v1",
    commit: "0".repeat(40),
    path: ".",
  };
  const managed = (state: "missing" | "outdated"): StorageResult => ({
    ...(ready() as Extract<StorageResult, { status: "ready" }>),
    managed: {
      status: "ready",
      path: "/managed-plugins.json",
      source: "Example Org",
      plugins: [{ ...entry, state }],
      problems: [],
    },
  });
  const { plugins, pages, installation } = harness({
    getCatalog: vi.fn(async () => managed("missing")),
  });
  await vi.advanceTimersByTimeAsync(0);
  const configuration = () => plugins.snapshot().configuration;
  expect(configuration()).toMatchObject({
    managed: { plugins: [{ id: "example.managed", state: "missing" }] },
  });
  expect(pages.snapshot()).toHaveLength(1);
  const settled = plugins.snapshot();
  await vi.advanceTimersByTimeAsync(1000);
  expect(plugins.snapshot()).toBe(settled);
  vi.mocked(installation.getCatalog).mockResolvedValue(managed("outdated"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(configuration()).toMatchObject({
    managed: { plugins: [{ state: "outdated" }] },
  });
  vi.mocked(installation.getCatalog).mockResolvedValue(ready());
  await vi.advanceTimersByTimeAsync(1000);
  expect(configuration()).not.toHaveProperty("managed");
  expect(installation.changePlugin).not.toHaveBeenCalled();
});
it("ignores a stale poll after a management change", async () => {
  const { plugins, pages, installation } = harness();
  await vi.advanceTimersByTimeAsync(0);
  const poll = deferred();
  vi.mocked(installation.getCatalog).mockReturnValueOnce(poll.promise);
  await vi.advanceTimersByTimeAsync(1000);
  await plugins.change("disable", "example");
  poll.resolve(ready());
  await vi.advanceTimersByTimeAsync(0);
  expect(pages.snapshot()).toHaveLength(0);
  expect(plugins.snapshot().configuration).toEqual(ready(false));
});
it("keeps the last usable configuration on refresh failure", async () => {
  const { plugins, pages, installation } = harness();
  await vi.advanceTimersByTimeAsync(0);
  vi.mocked(installation.getCatalog).mockRejectedValue(
    new Error("Storage offline"),
  );
  await vi.advanceTimersByTimeAsync(1000);
  expect(plugins.startup()).toBe("ready");
  expect(pages.snapshot()).toHaveLength(1);
  expect(plugins.snapshot().refreshError).toContain("Storage offline");
  await expect(plugins.readCurrentConfiguration()).resolves.toBeUndefined();
  vi.mocked(installation.getCatalog).mockResolvedValueOnce(ready(false));
  await expect(plugins.readCurrentConfiguration()).resolves.toEqual(
    ready(false),
  );
  expect(plugins.snapshot().configuration).toEqual(ready());
});
it("bounds startup reads, permits recovery, and ignores the late read", async () => {
  const initial = deferred();
  const { plugins } = harness({ getCatalog: () => initial.promise });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(plugins.startup()).toBe("recovery");
  await plugins.recover();
  initial.resolve(ready(false));
  await vi.advanceTimersByTimeAsync(0);
  expect(plugins.snapshot().configuration).toEqual(ready());
});
it("deletes a plugin only once what it protects has been released", async () => {
  const { plugins, installation } = harness();
  await vi.advanceTimersByTimeAsync(0);
  await expect(plugins.protects("example")).resolves.toEqual([]);
  const release = vi.fn(async (_id: string): Promise<void> => {
    throw new Error("Quit the other copy of Buzz");
  });
  const stop = plugins.protectRemoval({
    protects: async () => ["Worker"],
    release,
  });
  await expect(plugins.protects("example")).resolves.toEqual(["Worker"]);
  await expect(plugins.change("remove", "example")).resolves.toBe(false);
  expect(release).toHaveBeenCalledWith("example");
  expect(plugins.snapshot().error).toBe(
    "Plugin not deleted: Quit the other copy of Buzz",
  );
  expect(installation.changePlugin).not.toHaveBeenCalled();
  // Other changes never release.
  await plugins.change("disable", "example");
  expect(release).toHaveBeenCalledTimes(1);
  release.mockResolvedValueOnce(undefined);
  await expect(plugins.change("remove", "example")).resolves.toBe(true);
  expect(installation.changePlugin).toHaveBeenLastCalledWith(
    "remove",
    "example",
  );
  stop();
  await plugins.change("remove", "example");
  expect(release).toHaveBeenCalledTimes(2);
});

it("distinguishes a disabled installation from a confirmed uninstall", async () => {
  const enabled = { ...ready(true, true), externalPluginsPaused: false };
  const { plugins, root, installation } = harness({
    getCatalog: vi.fn(async () => enabled),
    changePlugin: vi.fn(async () => ready(false, true)),
  });
  expect(pluginInstalled(root, "example")).toBeUndefined();
  await vi.advanceTimersByTimeAsync(0);
  await plugins.change("disable", "example");
  expect(pluginInstalled(root, "example")).toBe(true);

  vi.mocked(installation.changePlugin).mockRejectedValueOnce(
    new Error("Write failed"),
  );
  expect(await plugins.change("remove", "example")).toBe(false);
  expect(pluginInstalled(root, "example")).toBe(true);

  vi.mocked(installation.changePlugin).mockResolvedValueOnce({
    ...enabled,
    catalog: { ...enabled.catalog, plugins: [] },
  });
  expect(await plugins.change("remove", "example")).toBe(true);
  expect(pluginInstalled(root, "example")).toBe(false);
});

it("holds other plugin edits until a delete's release and delete finish", async () => {
  const { plugins, installation } = harness();
  await vi.advanceTimersByTimeAsync(0);
  let released = () => {};
  plugins.protectRemoval({
    protects: async () => [],
    release: () =>
      new Promise<void>((resolve) => {
        released = resolve;
      }),
  });
  const removing = plugins.change("remove", "example");
  expect(plugins.snapshot().busy).toBe(true);
  await expect(plugins.change("disable", "example")).resolves.toBe(false);
  released();
  await expect(removing).resolves.toBe(true);
  expect(installation.changePlugin).toHaveBeenCalledExactlyOnceWith(
    "remove",
    "example",
  );
});

it("prevents overlapping edits and exposes their failure without dropping configuration", async () => {
  const change = vi.fn(async () => {
    throw new Error("Write failed");
  });
  const { plugins } = harness({ changePlugin: change });
  await vi.advanceTimersByTimeAsync(0);
  const first = plugins.change("disable", "example");
  await plugins.change("enable", "example");
  await first;
  expect(change).toHaveBeenCalledTimes(1);
  expect(plugins.snapshot().error).toContain("Write failed");
  expect(plugins.startup()).toBe("ready");
  expect(plugins.snapshot().busy).toBe(false);
  plugins.dismissError();
  expect(plugins.snapshot().error).toBeNull();
});
it.each(["resolve", "reject"] as const)(
  "does not replace a timed-out catalog read until it actually %ss",
  async (settlement) => {
    const pending = deferred();
    const getCatalog = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(ready());
    const { plugins } = harness({ getCatalog });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(plugins.startup()).toBe("recovery");
    await vi.advanceTimersByTimeAsync(33_000);
    expect(await plugins.retry()).toBe(false);
    expect(plugins.snapshot().error).toContain("still in progress");
    expect(getCatalog).toHaveBeenCalledTimes(1);
    if (settlement === "resolve") pending.resolve(ready(false));
    else pending.reject(new Error("Late native failure"));
    await vi.advanceTimersByTimeAsync(0);
    expect(plugins.startup()).toBe("recovery");
    await vi.advanceTimersByTimeAsync(1000);
    expect(getCatalog).toHaveBeenCalledTimes(2);
    expect(plugins.snapshot().configuration).toEqual(ready());
  },
);
it.each(["resolve", "reject"] as const)(
  "keeps a timed-out edit busy until it actually %ss, then refreshes",
  async (settlement) => {
    const pending = deferred();
    const changePlugin = vi.fn(() => pending.promise);
    const { plugins, installation } = harness({ changePlugin });
    await vi.advanceTimersByTimeAsync(0);
    const update = plugins.change("disable", "example");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await update).toBe(false);
    expect(plugins.snapshot().error).toContain("10 seconds");
    expect(plugins.snapshot().busy).toBe(true);
    expect(await plugins.change("enable", "example")).toBe(false);
    expect(await plugins.recover()).toBe(false);
    await vi.advanceTimersByTimeAsync(33_000);
    expect(changePlugin).toHaveBeenCalledTimes(1);
    expect(installation.recoverSettings).not.toHaveBeenCalled();
    expect(installation.getCatalog).toHaveBeenCalledTimes(1);
    if (settlement === "resolve") pending.resolve(ready(false));
    else pending.reject(new Error("Late write failure"));
    await vi.advanceTimersByTimeAsync(0);
    expect(plugins.snapshot().busy).toBe(false);
    // Neither late success nor failure may replace the displayed configuration.
    expect(plugins.snapshot().configuration).toEqual(ready());
    vi.mocked(installation.getCatalog).mockResolvedValue(ready(false));
    await vi.advanceTimersByTimeAsync(1000);
    expect(plugins.snapshot().configuration).toEqual(ready(false));
    expect(installation.getCatalog).toHaveBeenCalledTimes(2);
  },
);
it("does not publish a timed-out edit's settlement after disposal", async () => {
  const pending = deferred();
  const { plugins, installation } = harness({
    changePlugin: () => pending.promise,
  });
  await vi.advanceTimersByTimeAsync(0);
  const update = plugins.change("disable", "example");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await update).toBe(false);
  const listener = vi.fn();
  plugins.subscribe(listener);
  await plugins.dispose();
  pending.reject(new Error("Late write failure"));
  await vi.advanceTimersByTimeAsync(33_000);
  expect(listener).not.toHaveBeenCalled();
  expect(installation.getCatalog).toHaveBeenCalledTimes(1);
});
it("keeps an edit busy through configuration publication", async () => {
  const { plugins, installation } = harness();
  await vi.advanceTimersByTimeAsync(0);
  let reentered = false;
  plugins.subscribe(() => {
    if (!plugins.snapshot().busy && !reentered) {
      reentered = true;
      expect(plugins.snapshot().configuration).toEqual(ready(false));
      void plugins.change("enable", "example");
    }
  });
  expect(await plugins.change("disable", "example")).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(reentered).toBe(true);
  expect(installation.changePlugin).toHaveBeenCalledTimes(2);
});
it("keeps safe-mode configuration enabled while skipping external activation", async () => {
  const { plugins, pages } = harness({
    getCatalog: async () => ready(true, true),
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(plugins.startup()).toBe("ready");
  expect(plugins.snapshot().configuration).toEqual(ready(true, true));
  expect(pages.snapshot()).toHaveLength(0);
});
it("exposes activation failure separately from stored configuration", async () => {
  const { plugins, pages } = harness({}, true);
  await vi.advanceTimersByTimeAsync(0);
  expect(plugins.snapshot().configuration).toEqual(ready());
  expect(plugins.snapshot().activation.example?.error).toContain(
    "Activation failed",
  );
  expect(pages.snapshot()).toHaveLength(0);
});
it("stops polling and ignores pending reads on disposal", async () => {
  const pending = deferred();
  const { plugins, installation, pages } = harness({
    getCatalog: vi.fn(() => pending.promise),
  });
  const listener = vi.fn();
  plugins.subscribe(listener);
  await plugins.dispose();
  pending.resolve(ready());
  await vi.advanceTimersByTimeAsync(20_000);
  expect(listener).not.toHaveBeenCalled();
  expect(installation.getCatalog).toHaveBeenCalledTimes(1);
  expect(pages.snapshot()).toHaveLength(0);
});

it("disposing plugins leaves app-owned Cordis services alive", async () => {
  const { plugins, pages, root } = harness();
  const sharedCleanup = vi.fn();
  root.effect(() => sharedCleanup);
  await vi.advanceTimersByTimeAsync(0);
  expect(pages.snapshot()).toHaveLength(1);
  await plugins.dispose();
  expect(pages.snapshot()).toHaveLength(0);
  expect(sharedCleanup).not.toHaveBeenCalled();
  await root.fiber.dispose();
  expect(sharedCleanup).toHaveBeenCalledTimes(1);
});

it("provides the host React instance through Cordis", async () => {
  const { root } = harness();
  let received: unknown;
  const consumer = root.plugin({
    inject: ["react"],
    apply(ctx) {
      received = ctx.react;
    },
  });
  await consumer.await();
  expect(received).toBe(React);
});

it("defaults to platform storage using the bundled manifests", async () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  const root = new Context();
  roots.push(root);
  const plugins = createPluginManager(root, {
    bundled: [
      {
        manifest: { id: "example", name: "Example", apiVersion: 1 },
        module: { apply() {} },
      },
    ],
  });
  managers.push(plugins);
  await vi.advanceTimersByTimeAsync(0);
  expect(plugins.snapshot().configuration).toMatchObject({
    status: "ready",
    catalog: { plugins: [{ manifest: { id: "example" }, enabled: true }] },
  });
  expect(plugins.snapshot().activation.example?.status).toBe("active");
  await plugins.change("disable", "example");
  expect(plugins.snapshot().activation.example).toBeUndefined();
  expect(values.get("buzzodz.plugins.v1")).toContain('"example":false');
});

it.each(["resolve", "reject"] as const)(
  "retains a confirmed import past its watchdog until it %ss, rejecting overlap and stale polls",
  async (settlement) => {
    const install = deferred();
    const imports = {
      checkFolder: vi.fn(async () => ({ revision: "updated" })),
      previewFolder: vi.fn(async () => null),
      folder: vi.fn(async () => null),
      checkPath: vi.fn(async () => null),
      files: vi.fn(async () => null),
      git: vi.fn(async () => null),
      url: vi.fn(async () => null),
      checkGit: vi.fn(async () => null),
      discard: vi.fn(async () => {}),
      install: vi.fn(() => install.promise),
    };
    const { plugins, installation } = harness({ imports });
    await vi.advanceTimersByTimeAsync(0);
    expect(plugins.imports).toBe(imports);
    const poll = deferred();
    vi.mocked(installation.getCatalog).mockReturnValueOnce(poll.promise);
    await vi.advanceTimersByTimeAsync(1000);
    const first = plugins.installImport("preview", "nested/dist");
    const returned = vi.fn();
    void first.then(returned);
    expect(await plugins.installImport("other", "wrong")).toBe(false);
    expect(imports.install).toHaveBeenCalledExactlyOnceWith(
      "preview",
      "nested/dist",
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(plugins.snapshot().error).toContain("10 seconds");
    expect(plugins.snapshot().busy).toBe(true);
    expect(returned).not.toHaveBeenCalled();
    expect(await plugins.installImport("other", "wrong")).toBe(false);
    if (settlement === "resolve") install.resolve(ready(false));
    else install.reject(new Error("Late native failure"));
    expect(await first).toBe(settlement === "resolve");
    expect(plugins.snapshot().busy).toBe(false);
    expect(plugins.snapshot().error).toBe(
      settlement === "resolve" ? null : "Error: Late native failure",
    );
    poll.resolve(ready());
    await vi.advanceTimersByTimeAsync(0);
    expect(plugins.snapshot().configuration).toEqual(
      ready(settlement !== "resolve"),
    );
  },
);

it("reloads through the management boundary, rejecting overlap and stale polls", async () => {
  const reload = deferred();
  const { plugins, installation } = harness({
    reloadPlugin: vi.fn(() => reload.promise),
  });
  await vi.advanceTimersByTimeAsync(0);
  const poll = deferred();
  vi.mocked(installation.getCatalog).mockReturnValueOnce(poll.promise);
  await vi.advanceTimersByTimeAsync(1000);
  const first = plugins.reload("example");
  expect(await plugins.reload("other")).toBe(false);
  expect(installation.reloadPlugin).toHaveBeenCalledExactlyOnceWith("example");
  reload.resolve(ready(false));
  expect(await first).toBe(true);
  poll.resolve(ready());
  await vi.advanceTimersByTimeAsync(0);
  expect(plugins.snapshot().configuration).toEqual(ready(false));
});

it("retries only failed activation of the installed revision without storage writes or acquisition", async () => {
  const shouldFail = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  const { plugins, installation, pages } = harness({}, shouldFail);
  expect(plugins.retryPlugin("example")).toBe(false);
  await vi.advanceTimersByTimeAsync(0);
  const configuration = plugins.snapshot().configuration;
  expect(plugins.snapshot().activation.example?.status).toBe("failed");
  expect(plugins.retryPlugin("missing")).toBe(false);
  expect(plugins.retryPlugin("example")).toBe(true);
  expect(plugins.snapshot().activation.example?.status).toBe("starting");
  expect(plugins.retryPlugin("example")).toBe(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(plugins.snapshot().activation.example?.status).toBe("active");
  expect(plugins.snapshot().configuration).toBe(configuration);
  expect(pages.snapshot()).toHaveLength(1);
  expect(shouldFail).toHaveBeenCalledTimes(2);
  expect(installation.getCatalog).toHaveBeenCalledTimes(1);
  expect(installation.readModule).not.toHaveBeenCalled();
  expect(installation.changePlugin).not.toHaveBeenCalled();
  expect(installation.reloadPlugin).not.toHaveBeenCalled();
  expect(plugins.retryPlugin("example")).toBe(false);
  await plugins.dispose();
  expect(plugins.retryPlugin("example")).toBe(false);
});

it("rejects retry while busy, disabled, paused, or carrying an artifact error", async () => {
  const operation = deferred();
  const { plugins, installation } = harness(
    { changePlugin: vi.fn(() => operation.promise) },
    true,
  );
  await vi.advanceTimersByTimeAsync(0);
  const change = plugins.change("disable", "example");
  expect(plugins.retryPlugin("example")).toBe(false);
  operation.resolve(ready(false));
  await change;
  expect(plugins.retryPlugin("example")).toBe(false);
  vi.mocked(installation.getCatalog).mockResolvedValue(ready(true, true));
  await vi.advanceTimersByTimeAsync(1000);
  expect(plugins.retryPlugin("example")).toBe(false);
  const broken = ready();
  if (broken.status !== "ready") throw new Error("Expected ready fixture");
  for (const plugin of broken.catalog.plugins)
    plugin.error = "Artifact unavailable";
  vi.mocked(installation.getCatalog).mockResolvedValue(broken);
  await vi.advanceTimersByTimeAsync(1000);
  expect(plugins.snapshot().activation.example).toBeUndefined();
  expect(plugins.retryPlugin("example")).toBe(false);
});

it("does not load an enabled external plugin with a verification error", async () => {
  const catalog = ready();
  if (catalog.status !== "ready") throw new Error("fixture");
  const entry = catalog.catalog.plugins[0];
  if (!entry) throw new Error("fixture");
  entry.source = "external";
  entry.error = "External plugins require a signed release";
  const { plugins, installation } = harness({
    getCatalog: async () => catalog,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(installation.readModule).not.toHaveBeenCalled();
  expect(plugins.snapshot().activation.example).toBeUndefined();
  expect(plugins.retryPlugin("example")).toBe(false);
});

it("disposes an active plugin when its unchanged revision fails verification", async () => {
  const code = `export const inject = ["pages"];
export function apply(ctx) {
  ctx.pages.register({ id: "main", title: "External", component: () => null });
}`;
  const objectUrl = vi
    .spyOn(URL, "createObjectURL")
    .mockReturnValue(`data:text/javascript,${encodeURIComponent(code)}`);
  try {
    const catalog = ready();
    if (catalog.status !== "ready") throw new Error("fixture");
    const entry = catalog.catalog.plugins[0];
    if (!entry) throw new Error("fixture");
    entry.source = "external";
    const { plugins, pages, installation } = harness({
      getCatalog: vi.fn(async () => catalog),
      readModule: vi.fn(async () => code),
    });
    await vi.waitFor(() => expect(pages.snapshot()).toHaveLength(1));
    expect(plugins.snapshot().activation.example?.status).toBe("active");
    const broken = structuredClone(catalog);
    const brokenEntry = broken.catalog.plugins[0];
    if (!brokenEntry) throw new Error("fixture");
    brokenEntry.error = "Invalid plugin release event ID or signature";
    vi.mocked(installation.getCatalog).mockResolvedValue(broken);
    await vi.advanceTimersByTimeAsync(1000);
    expect(pages.snapshot()).toHaveLength(0);
    expect(plugins.snapshot().activation.example).toBeUndefined();
    expect(plugins.retryPlugin("example")).toBe(false);
    expect(installation.readModule).toHaveBeenCalledTimes(1);
  } finally {
    objectUrl.mockRestore();
  }
});

it("loads an enabled external plugin regardless of its id", async () => {
  const catalog = ready();
  if (catalog.status !== "ready") throw new Error("fixture");
  const entry = catalog.catalog.plugins[0];
  if (!entry) throw new Error("fixture");
  entry.manifest = { id: "monitor", name: "Monitor", apiVersion: 1 };
  entry.source = "external";
  const { plugins, installation } = harness({
    getCatalog: async () => catalog,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(plugins.startup()).toBe("ready");
  expect(installation.readModule).toHaveBeenCalledWith("monitor", "one");
});

it("offers agents the plugins it reads, through the context", async () => {
  const { root } = harness();
  const agent = root.pluginRequests?.forAgent({ pubkey: "a", name: "A" });
  await expect(agent?.list()).rejects.toThrow("Plugin settings are not ready");
  await vi.advanceTimersByTimeAsync(0);
  expect(await agent?.list()).toMatchObject({
    plugins: [{ id: "example", enabled: true, bundled: true }],
  });
});

it("preloads enabled lazy bundled plugins before activating in catalog order and skips disabled ones", async () => {
  const order: string[] = [];
  let resolveSlow!: (module: { apply(): void }) => void;
  const loadSlow = vi.fn(
    () =>
      new Promise<{ apply(): void }>((resolve) => {
        resolveSlow = resolve;
      }),
  );
  const loadDisabled = vi.fn(async () => ({ apply() {} }));
  const root = new Context();
  roots.push(root);
  const plugins = createPluginManager(root, {
    bundled: [
      {
        manifest: { id: "lazy.first", name: "First", apiVersion: 1 },
        load: loadSlow,
        enabledByDefault: false,
      },
      {
        manifest: { id: "eager.second", name: "Second", apiVersion: 1 },
        module: {
          apply() {
            order.push("eager.second");
          },
        },
      },
      {
        manifest: { id: "lazy.off", name: "Off", apiVersion: 1 },
        load: loadDisabled,
        enabledByDefault: false,
      },
    ],
    storage: {
      getCatalog: async () => ({
        status: "ready",
        externalPluginsPaused: false,
        catalog: {
          profile: "test",
          location: "test",
          plugins: [
            {
              manifest: { id: "lazy.first", name: "First", apiVersion: 1 },
              source: "bundled",
              enabled: true,
              revision: "bundled",
              previous: null,
              reloadable: false,
              error: null,
            },
            {
              manifest: { id: "eager.second", name: "Second", apiVersion: 1 },
              source: "bundled",
              enabled: true,
              revision: "bundled",
              previous: null,
              reloadable: false,
              error: null,
            },
            {
              manifest: { id: "lazy.off", name: "Off", apiVersion: 1 },
              source: "bundled",
              enabled: false,
              revision: "bundled",
              previous: null,
              reloadable: false,
              error: null,
            },
          ],
        },
      }),
      changePlugin: vi.fn(),
      recoverSettings: vi.fn(),
      readModule: vi.fn(async () => ""),
      reloadPlugin: vi.fn(),
    },
  });
  managers.push(plugins);
  await vi.advanceTimersByTimeAsync(0);
  // While the enabled lazy chunk is still loading, eager plugins have not
  // activated out of order and startup/bundledSettled remain pending.
  expect(loadSlow).toHaveBeenCalledTimes(1);
  expect(loadDisabled).not.toHaveBeenCalled();
  expect(order).toEqual([]);
  expect(plugins.startup()).toBe("loading");
  expect(plugins.snapshot().configuration.status).toBe("loading");
  expect(root.pluginStatus?.bundledSettled?.()).toBe(false);

  resolveSlow({
    apply() {
      order.push("lazy.first");
    },
  });
  await vi.waitFor(() =>
    expect(plugins.snapshot().activation["eager.second"]?.status).toBe(
      "active",
    ),
  );
  expect(plugins.startup()).toBe("ready");
  expect(root.pluginStatus?.bundledSettled?.()).toBe(true);
  expect(order).toEqual(["lazy.first", "eager.second"]);
  expect(loadDisabled).not.toHaveBeenCalled();
});

it("retires an in-flight lazy preload when disabled back to the committed catalog", async () => {
  let resolveLazy!: (module: { apply(): void }) => void;
  const applyLazy = vi.fn();
  const loadLazy = vi.fn(
    () =>
      new Promise<{ apply(): void }>((resolve) => {
        resolveLazy = resolve;
      }),
  );
  const catalog = (enabled: boolean): StorageResult => ({
    status: "ready",
    externalPluginsPaused: false,
    catalog: {
      profile: "test",
      location: "test",
      plugins: [
        {
          manifest: { id: "lazy.toggle", name: "Toggle", apiVersion: 1 },
          source: "bundled",
          enabled,
          revision: "bundled",
          previous: null,
          reloadable: false,
          error: null,
        },
      ],
    },
  });
  const root = new Context();
  roots.push(root);
  const plugins = createPluginManager(root, {
    bundled: [
      {
        manifest: { id: "lazy.toggle", name: "Toggle", apiVersion: 1 },
        load: loadLazy,
        enabledByDefault: false,
      },
    ],
    storage: {
      getCatalog: async () => catalog(false),
      changePlugin: vi.fn(async (action) => catalog(action === "enable")),
      recoverSettings: vi.fn(),
      readModule: vi.fn(async () => ""),
      reloadPlugin: vi.fn(),
    },
  });
  managers.push(plugins);
  await vi.advanceTimersByTimeAsync(0);
  expect(plugins.startup()).toBe("ready");
  expect(loadLazy).not.toHaveBeenCalled();

  await plugins.change("enable", "lazy.toggle");
  expect(loadLazy).toHaveBeenCalledTimes(1);
  expect(root.pluginStatus?.bundledSettled?.()).toBe(false);

  await plugins.change("disable", "lazy.toggle");
  expect(root.pluginStatus?.bundledSettled?.()).toBe(true);

  resolveLazy({ apply: applyLazy });
  await vi.advanceTimersByTimeAsync(0);
  expect(applyLazy).not.toHaveBeenCalled();
  expect(plugins.snapshot().activation["lazy.toggle"]).toBeUndefined();
});

it("counts a plugin as on only when it is installed, enabled and not paused", () => {
  expect(pluginEnabled(ready(), "example")).toBe(true);
  expect(pluginEnabled(ready(false), "example")).toBe(false);
  expect(pluginEnabled(ready(true, true), "example")).toBe(false);
  expect(pluginEnabled(ready(), "missing")).toBe(false);
  expect(pluginEnabled({ status: "loading" }, "example")).toBe(false);
});
