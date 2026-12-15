// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import "../../tests/sonner-dom";
import type { ReactNode } from "react";
import { Context as CordisContext } from "@deepseek-ai/cordis";
import {
  sharedPluginUpdateChecks,
  pluginUpdateAvailable,
} from "../plugins/update-checks";
import {
  PluginUpdateAction,
  PluginUpdateFailure,
  PluginUpdateNoticeMenu,
  PluginUpdates,
  PluginUpdatesMenu,
} from "./PluginUpdates";
import {
  recordUpdateNotice,
  setUpdateNoticeInterval,
} from "../plugins/update-notice-preference";
import { PluginMenu } from "./PluginMenu";
import { ToastProvider } from "../shared/design-system/ui/Toast";
import {
  MenuRoot,
  MenuTrigger,
  MenuPopup,
} from "../shared/design-system/ui/Menu";
import { createPluginManager, type PluginManager } from "../plugins/manager";
import type {
  ImportPreview,
  PluginInfo,
  StorageResult,
} from "../plugins/types";
import type { AppServices } from "./services";
import { createPluginInstallRequests } from "../plugins/installer";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  // The notice interval and the last notice time are saved per device.
  localStorage.clear();
});

function fixture() {
  const source = {
    repository: "https://example.com/plugins.git",
    reference: "main",
    path: ".",
  };
  const plugin: PluginInfo = {
    manifest: {
      id: "example.notes",
      name: "Notes",
      apiVersion: 1,
      updates: { defaultEnabled: true },
    },
    source: "external",
    enabled: true,
    revision: "old",
    previous: "older",
    reloadable: true,
    error: null,
    updateSource: source,
  };
  const candidate = {
    path: ".",
    manifest: plugin.manifest,
    revision: "new",
    publisher: null as string | null,
  };
  const freshCandidate = { ...candidate };
  const discovered: ImportPreview = {
    token: "metadata",
    source: source.repository,
    commit: "a".repeat(40),
    candidates: [candidate],
    warnings: [],
  };
  const fresh: ImportPreview = {
    ...discovered,
    token: "immutable-preview",
    candidates: [freshCandidate],
  };
  let snapshot: ReturnType<PluginManager["snapshot"]> = {
    configuration: {
      status: "ready" as const,
      externalPluginsPaused: false,
      catalog: { profile: "test", location: "test", plugins: [plugin] },
    },
    hostOwned: [],
    busy: false,
    activation: {},
    error: null,
    refreshError: null,
  };
  const listeners = new Set<() => void>();
  const imports = {
    checkGit: vi.fn(async () => discovered),
    git: vi.fn(async () => fresh),
    discard: vi.fn(async () => {}),
  };
  const installImport = vi.fn(async () => true);
  const manager = {
    imports,
    installImport,
    change: vi.fn(),
    retryPlugin: vi.fn(),
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as PluginManager;
  const navigation = {
    open: vi.fn(async () => ({ status: "opened" as const })),
  };
  const installRequests = createPluginInstallRequests();
  const relay = { snapshot: () => ({ session: {} }) } as AppServices["relay"];
  const profileTrigger: { current: HTMLButtonElement | null } = {
    current: null,
  };
  const tree = (plugins = manager) => (
    <ToastProvider>
      <PluginUpdates
        plugins={plugins}
        navigation={navigation}
        relay={relay}
        installRequests={installRequests}
      >
        <PluginUpdateAction />
        <button type="button">View Notes details</button>
        <PluginUpdateFailure
          pluginId="example.notes"
          returnFocus={() =>
            screen.getByRole("button", { name: "View Notes details" })
          }
        />
        <MenuRoot>
          <MenuTrigger
            ref={(node) => {
              profileTrigger.current = node;
            }}
          >
            Profile
          </MenuTrigger>
          <MenuPopup>
            <PluginUpdatesMenu
              recommendations={0}
              onManage={vi.fn()}
              returnFocus={() => profileTrigger.current}
            />
          </MenuPopup>
        </MenuRoot>
      </PluginUpdates>
    </ToastProvider>
  );
  const mount = (plugins = manager) => render(tree(plugins));
  return {
    source,
    candidate,
    freshCandidate,
    plugin,
    discovered,
    fresh,
    imports,
    installImport,
    navigation,
    installRequests,
    manager,
    tree,
    state: () => snapshot,
    emit(next: Partial<ReturnType<PluginManager["snapshot"]>>) {
      snapshot = { ...snapshot, ...next };
      for (const listener of listeners) listener();
    },
    mount,
  };
}

function managedFixture() {
  const f = fixture();
  f.plugin.enabled = false;
  const root = new CordisContext();
  const initial = f.state().configuration;
  if (initial.status !== "ready") throw new Error("Expected ready catalog");
  let configuration: StorageResult = initial;
  const imports = {
    ...f.imports,
    checkFolder: vi.fn(async () => ({ revision: "new" })),
    previewFolder: vi.fn(async (): Promise<ImportPreview | null> => null),
    folder: vi.fn(async () => null),
    checkPath: vi.fn(async () => null),
    files: vi.fn(async () => null),
    url: vi.fn(async () => null),
    install: vi.fn(async () => configuration),
  };
  const storage = {
    imports,
    getCatalog: vi.fn(async () => configuration),
    changePlugin: vi.fn(async () => configuration),
    recoverSettings: vi.fn(async () => configuration),
    reloadPlugin: vi.fn(async () => configuration),
    readModule: vi.fn(async () => ""),
  };
  const manager = createPluginManager(root, { bundled: [], storage });
  return {
    ...f,
    imports,
    manager,
    storage,
    mount: () => f.mount(manager),
    installed() {
      configuration = {
        ...initial,
        catalog: {
          ...initial.catalog,
          plugins: [{ ...f.plugin, revision: "new" }],
        },
      };
      return configuration;
    },
    async dispose() {
      await manager.dispose();
      await root.fiber.dispose();
    },
  };
}

it("leaves an update queued during an unrelated manager edit, then opens a usable review", async () => {
  const f = managedFixture();
  let finish!: (result: StorageResult) => void;
  f.storage.changePlugin.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const view = f.mount();
  let mutation: Promise<boolean> | undefined;
  try {
    // A disabled plugin has nothing to reload.
    await screen.findByRole("button", {
      name: "Update Notes. You confirm before it installs.",
    });
    const capability = f.installRequests.updates;
    const token = capability?.getSnapshot().candidates[0]?.token;
    if (!capability || !token) throw new Error("Expected a retained candidate");
    let queue: ReturnType<typeof capability.queueUpdates>;
    await act(async () => {
      mutation = f.manager.change("disable", "unrelated");
      queue = capability.queueUpdates([token]);
    });
    const accepted = queue;
    if (!accepted) throw new Error("Expected an admitted queue");
    expect(f.manager.snapshot().busy).toBe(true);
    expect(capability.getQueue(accepted.id)?.status).toBe("queued");
    expect(f.imports.git).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /^Update$/ })).toBeNull();
    await act(async () => {
      const configuration = f.manager.snapshot().configuration;
      if (configuration.status !== "ready")
        throw new Error("Expected ready catalog");
      finish(configuration);
      await mutation;
    });
    const review = await screen.findByRole("dialog", { name: "Update Notes" });
    expect(
      await within(review).findByRole("button", { name: "Update" }),
    ).toBeEnabled();
    expect(capability.getQueue(accepted.id)?.status).toBe("reviewing");
    expect(f.imports.install).not.toHaveBeenCalled();
  } finally {
    finish?.(f.state().configuration as StorageResult);
    await mutation;
    view.unmount();
    await f.dispose();
  }
});

it("reviews and installs a queued folder update from its saved folder", async () => {
  const f = managedFixture();
  f.plugin.updateSource = { root: "/plugins/notes", path: "." };
  f.imports.checkFolder.mockImplementation(async () => f.candidate);
  f.imports.previewFolder.mockImplementation(async () => ({
    token: "folder-preview",
    source: "/plugins/notes",
    commit: null,
    candidates: [f.candidate],
    warnings: [],
  }));
  const view = f.mount();
  try {
    await screen.findByRole("button", {
      name: "Update Notes. You confirm before it installs.",
    });
    const capability = f.installRequests.updates;
    const token = capability?.getSnapshot().candidates[0]?.token;
    if (!capability || !token) throw new Error("Expected a folder candidate");
    act(() => {
      capability.queueUpdates([token]);
    });
    const review = await screen.findByRole("dialog", { name: "Update Notes" });
    const update = await within(review).findByRole("button", {
      name: "Update",
    });
    expect(f.imports.previewFolder).toHaveBeenCalledExactlyOnceWith(
      f.plugin.manifest.id,
    );
    expect(f.imports.install).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(update);
    });
    expect(f.imports.install).toHaveBeenCalledWith("folder-preview", ".");
    expect(f.imports.checkGit).not.toHaveBeenCalled();
    expect(f.imports.git).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    await f.dispose();
  }
});

it("closes a queued folder review while its folder is still loading", async () => {
  const f = managedFixture();
  f.plugin.updateSource = { root: "/plugins/notes", path: "." };
  f.imports.checkFolder.mockImplementation(async () => f.candidate);
  f.imports.previewFolder.mockImplementation(() => new Promise(() => {}));
  const view = f.mount();
  try {
    await screen.findByRole("button", {
      name: "Update Notes. You confirm before it installs.",
    });
    const capability = f.installRequests.updates;
    const token = capability?.getSnapshot().candidates[0]?.token;
    if (!capability || !token) throw new Error("Expected a folder candidate");
    let queue: ReturnType<typeof capability.queueUpdates>;
    act(() => {
      queue = capability.queueUpdates([token]);
    });
    const accepted = queue;
    if (!accepted) throw new Error("Expected an admitted queue");
    await waitFor(() => expect(f.imports.previewFolder).toHaveBeenCalled());
    const review = await screen.findByRole("dialog");
    fireEvent.click(within(review).getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(capability.getQueue(accepted.id)?.status).toBe("cancelled"),
    );
    expect(f.imports.install).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    await f.dispose();
  }
});

it("keeps a folder row clear until Check again's folder read finishes", async () => {
  const f = managedFixture();
  f.plugin.updateSource = { root: "/plugins/notes", path: "." };
  f.candidate.revision = f.plugin.revision;
  let finish!: () => void;
  f.imports.checkFolder
    .mockRejectedValueOnce(new Error("Folder unavailable"))
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(f.candidate);
        }),
    );
  const view = f.mount();
  try {
    fireEvent.click(await screen.findByRole("button", { name: "Check again" }));
    await waitFor(() => expect(f.imports.checkFolder).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.queryByText("Couldn’t check for updates.")).toBeNull();
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    await act(async () => finish());
    await waitFor(() =>
      expect(document.querySelector('[aria-busy="true"]')).toBeNull(),
    );
    expect(screen.queryByText("Couldn’t check for updates.")).toBeNull();
  } finally {
    view.unmount();
    await f.dispose();
  }
});

it("keeps a confirmed native install reviewing after its watchdog and cancellation until late success", async () => {
  const f = managedFixture();
  let finish!: (result: StorageResult) => void;
  f.imports.install.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const view = f.mount();
  try {
    // A disabled plugin has nothing to reload.
    await screen.findByRole("button", {
      name: "Update Notes. You confirm before it installs.",
    });
    const capability = f.installRequests.updates;
    if (!capability) throw new Error("Expected a queue capability");
    const token = capability.getSnapshot().candidates[0]?.token;
    if (!token) throw new Error("Expected a retained candidate");
    let queue: ReturnType<typeof capability.queueUpdates>;
    act(() => {
      queue = capability.queueUpdates([token]);
    });
    const accepted = queue;
    if (!accepted) throw new Error("Expected an admitted queue");
    const active = await screen.findByRole("dialog", { name: "Update Notes" });
    const update = await within(active).findByRole("button", {
      name: "Update",
    });
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(update);
    });
    expect(f.imports.install).toHaveBeenCalledOnce();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(f.manager.snapshot().busy).toBe(true);
    act(() => {
      expect(capability.cancelQueue(accepted.id)).toBe(true);
    });
    expect(capability.getQueue(accepted.id)?.items[0]?.status).toBe(
      "reviewing",
    );
    await act(async () => {
      finish(f.installed());
    });
    expect(capability.getQueue(accepted.id)).toMatchObject({
      status: "completed",
      items: [{ status: "installed" }],
    });
    expect(f.manager.snapshot().busy).toBe(false);
    expect(f.manager.snapshot().error).toBeNull();
  } finally {
    await act(async () => {
      finish?.(f.installed());
    });
    view.unmount();
    await f.dispose();
    vi.useRealTimers();
  }
});

it("checks one hour after configuration becomes ready", async () => {
  vi.useFakeTimers();
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");
  const f = fixture();
  const ready = f.state().configuration;
  f.candidate.revision = f.plugin.revision;
  f.emit({ configuration: { status: "loading" } });
  const view = f.mount();
  try {
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    await act(async () => f.emit({ configuration: ready }));
    expect(f.imports.checkGit).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(3_599_999));
    expect(f.imports.checkGit).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(f.imports.checkGit).toHaveBeenCalledTimes(2);
  } finally {
    view.unmount();
    visibility.mockRestore();
  }
});

it("stops scheduling during configuration recovery after pending discovery", async () => {
  vi.useFakeTimers();
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");
  const f = fixture();
  const ready = f.state().configuration;
  f.candidate.revision = f.plugin.revision;
  let finish!: (preview: ImportPreview) => void;
  f.imports.checkGit.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const snapshot = vi.spyOn(f.manager, "snapshot");
  const view = f.mount();
  try {
    await act(async () => {});
    expect(f.imports.checkGit).toHaveBeenCalledTimes(1);
    await act(async () => f.emit({ configuration: { status: "loading" } }));
    await act(() => vi.advanceTimersByTimeAsync(3_600_000));
    await act(async () => finish(f.discovered));
    const reads = snapshot.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(snapshot).toHaveBeenCalledTimes(reads);
    await act(async () => f.emit({ configuration: ready }));
    expect(f.imports.checkGit).toHaveBeenCalledTimes(2);
  } finally {
    finish(f.discovered);
    view.unmount();
    visibility.mockRestore();
    snapshot.mockRestore();
  }
});

/** Advances the clock, then lets a newly admitted toast mount. */
async function after(ms: number) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
  await act(() => vi.advanceTimersByTimeAsync(1_000));
}

it("keeps a shown update in the top bar through configuration recovery", async () => {
  vi.useFakeTimers();
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");
  const f = fixture();
  const ready = f.state().configuration;
  const notices = () =>
    screen.queryAllByRole("button", { name: /^Update Notes\./ });
  const view = f.mount();
  try {
    await after(0);
    expect(notices()).toHaveLength(1);
    await act(async () => f.emit({ configuration: { status: "loading" } }));
    expect(notices()).toHaveLength(0);
    await act(async () => f.emit({ configuration: ready }));
    await after(0);
    expect(notices()).toHaveLength(1);
  } finally {
    view.unmount();
    visibility.mockRestore();
  }
});

it("shows a new update in the top bar at most every 2 hours by default, then offers only the latest release", async () => {
  vi.useFakeTimers();
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");
  const f = fixture();
  const release = (revision: string) =>
    f.imports.checkGit.mockResolvedValue({
      ...f.discovered,
      candidates: [{ ...f.candidate, revision }],
    });
  const notices = () =>
    screen.queryAllByRole("button", { name: /^Update Notes\./ });
  const view = f.mount();
  try {
    await after(0);
    expect(notices()).toHaveLength(1);
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss Notes update" }),
    );
    expect(notices()).toHaveLength(0);

    release("newer");
    await after(3_600_000);
    expect(f.imports.checkGit).toHaveBeenCalledTimes(2);
    expect(notices()).toHaveLength(0);
    // The menu still offers the waiting update.
    fireEvent.click(screen.getByRole("button", { name: "Profile" }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    fireEvent.click(screen.getByRole("menuitem", { name: /Plugins/ }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(
      screen.getByRole("menuitem", { name: "Update Notes" }),
    ).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });

    release("newest");
    await after(3_600_000);
    expect(f.imports.checkGit).toHaveBeenCalledTimes(3);
    expect(notices()).toHaveLength(1);
    expect(f.installRequests.updates?.getSnapshot().candidates).toMatchObject([
      { id: "example.notes", candidateRevision: "newest" },
    ]);
  } finally {
    view.unmount();
    visibility.mockRestore();
  }
});

it("saves the update notice interval chosen in Manage plugins", async () => {
  const user = userEvent.setup();
  const open = () =>
    user.click(screen.getByRole("button", { name: "Top bar update notices" }));
  const view = render(<PluginUpdateNoticeMenu />);
  await open();
  expect(
    await screen.findByRole("menuitemradio", { checked: true }),
  ).toHaveAccessibleName("Every 2 hours");
  await user.click(screen.getByRole("menuitemradio", { name: "Every hour" }));
  view.unmount();
  render(<PluginUpdateNoticeMenu />);
  await open();
  expect(
    await screen.findByRole("menuitemradio", { checked: true }),
  ).toHaveAccessibleName("Every hour");
});

it("keeps a release waiting after a reload until the saved interval ends, and a shown one through restarts", async () => {
  vi.useFakeTimers();
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");
  setUpdateNoticeInterval("1h");
  recordUpdateNotice(Date.now() - 30 * 60_000);
  const notices = () =>
    screen.queryAllByRole("button", { name: /^Update Notes\./ });
  let f = fixture();
  let view = f.mount();
  const restart = async () => {
    view.unmount();
    f = fixture();
    view = f.mount();
    await after(0);
  };
  const dismiss = () =>
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss Notes update" }),
    );
  try {
    await after(0);
    expect(notices()).toHaveLength(0);
    await after(30 * 60_000 - 4_000);
    expect(notices()).toHaveLength(0);
    await after(3_000);
    expect(notices()).toHaveLength(1);

    // A restart inside the interval keeps the shown update, and × hides it
    // only until the next restart.
    await restart();
    expect(notices()).toHaveLength(1);
    dismiss();
    expect(notices()).toHaveLength(0);
    await restart();
    expect(notices()).toHaveLength(1);

    // After × in this session, a newer release waits for the interval.
    dismiss();
    setUpdateNoticeInterval("4h");
    f.imports.checkGit.mockResolvedValue({
      ...f.discovered,
      candidates: [{ ...f.candidate, revision: "newer" }],
    });
    await after(3_600_000);
    expect(f.imports.checkGit).toHaveBeenCalledTimes(2);
    expect(notices()).toHaveLength(0);
  } finally {
    view.unmount();
    visibility.mockRestore();
  }
});

it("offers every plugin one check finds in the top bar, even when their results arrive apart", async () => {
  vi.useFakeTimers();
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");
  const f = fixture();
  const repository = "https://example.com/tasks.git";
  const tasks: PluginInfo = {
    ...f.plugin,
    manifest: { ...f.plugin.manifest, id: "example.tasks", name: "Tasks" },
    updateSource: { ...f.source, repository },
  };
  const configuration = f.state().configuration;
  if (configuration.status !== "ready") throw new Error("Expected a catalog");
  configuration.catalog.plugins.push(tasks);
  let finishTasks: (() => void) | undefined;
  f.imports.checkGit.mockResolvedValueOnce(f.discovered).mockImplementationOnce(
    () =>
      new Promise<ImportPreview>((resolve) => {
        finishTasks = () =>
          resolve({
            ...f.discovered,
            source: repository,
            candidates: [{ ...f.candidate, manifest: tasks.manifest }],
          });
      }),
  );
  const view = f.mount();
  try {
    await after(0);
    if (!finishTasks) throw new Error("Expected the second plugin's check");
    await act(async () => finishTasks?.());
    await after(0);
    expect(
      screen.getByRole("button", { name: "Update 2 plugins" }),
    ).toBeInTheDocument();
  } finally {
    view.unmount();
    visibility.mockRestore();
  }
});

it.each([
  "another release is installed",
  "update checks are turned off and on",
  "the release is withdrawn",
] as const)(
  "holds a later release for the interval after a notice ends because %s",
  async (change) => {
    vi.useFakeTimers();
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    setUpdateNoticeInterval("4h");
    const f = fixture();
    const release = (revision: string) =>
      f.imports.checkGit.mockResolvedValue({
        ...f.discovered,
        candidates: [{ ...f.candidate, revision }],
      });
    const notices = () =>
      screen.queryAllByRole("button", { name: /^Update Notes\./ });
    const view = f.mount();
    try {
      await after(0);
      expect(notices()).toHaveLength(1);
      if (change === "another release is installed") {
        await act(async () => {
          f.plugin.revision = "installed elsewhere";
          f.emit({});
        });
      } else if (change === "update checks are turned off and on") {
        await act(async () => {
          f.plugin.updateChecks = false;
          f.emit({});
        });
        await after(0);
        await act(async () => {
          f.plugin.updateChecks = true;
          f.emit({});
        });
      } else {
        release(f.plugin.revision);
        await after(3_600_000);
      }
      await after(0);
      expect(notices()).toHaveLength(0);

      release("newer");
      await after(3_600_000);
      expect(f.installRequests.updates?.getSnapshot().candidates).toMatchObject(
        [{ candidateRevision: "newer" }],
      );
      expect(notices()).toHaveLength(0);
    } finally {
      view.unmount();
      visibility.mockRestore();
    }
  },
);

it.each([true, false])(
  "lets the user override the plugin's default check policy (%s)",
  async (defaultEnabled) => {
    const f = fixture();
    f.plugin.manifest = { ...f.plugin.manifest, updates: { defaultEnabled } };
    render(<PluginMenu plugin={f.plugin} plugins={f.manager} busy={false} />);
    fireEvent.click(
      screen.getByRole("button", { name: "More plugin actions" }),
    );
    const choice = await screen.findByRole("menuitemcheckbox", {
      name: "Check for updates automatically",
    });
    expect(choice).toHaveAttribute("aria-checked", String(defaultEnabled));
    fireEvent.click(choice);
    expect(f.manager.change).toHaveBeenCalledWith(
      defaultEnabled ? "disable-update-checks" : "enable-update-checks",
      f.plugin.manifest.id,
    );
  },
);

it.each(["checks disabled", "signature repaired"] as const)(
  "retires a pending preview when the installed plugin changes: %s",
  async (change) => {
    const f = fixture();
    const repair = change === "signature repaired";
    if (repair) {
      f.plugin.hasSignature = false;
      f.candidate.revision = f.plugin.revision;
      f.candidate.publisher = "a".repeat(64);
      f.freshCandidate.publisher = f.candidate.publisher;
      f.freshCandidate.revision = "newer";
    }
    let finish!: (preview: ImportPreview) => void;
    f.imports.git.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    f.mount();
    fireEvent.click(
      await screen.findByRole("button", {
        name: repair
          ? "Review permissions to update Notes"
          : "Update Notes. Notes reloads after you confirm.",
      }),
    );
    await waitFor(() => expect(f.imports.git).toHaveBeenCalled());
    try {
      act(() => {
        if (repair) {
          f.plugin.publisher = f.candidate.publisher;
          f.plugin.hasSignature = true;
        } else f.plugin.updateChecks = false;
        f.emit({});
      });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    } finally {
      await act(async () => {
        finish(f.fresh);
      });
    }
    await waitFor(() =>
      expect(f.imports.discard).toHaveBeenCalledWith("immutable-preview"),
    );
    expect(
      screen.queryByRole("button", {
        name: /^(Review permissions to update Notes|Update Notes\. Notes reloads after you confirm\.)$/,
      }),
    ).toBeNull();
    expect(f.installImport).not.toHaveBeenCalled();
  },
);

it("offers folder updates found by one check together when they arrive apart", async () => {
  const f = fixture();
  const configuration = f.state().configuration;
  if (configuration.status !== "ready") throw new Error("Expected catalog");
  const notes: PluginInfo = {
    ...f.plugin,
    updateSource: { root: "/plugins/notes", path: "." },
  };
  const other: PluginInfo = {
    ...f.plugin,
    manifest: { ...f.plugin.manifest, id: "example.other", name: "Other" },
    updateSource: { root: "/plugins/other", path: "." },
  };
  const reads = new Map<string, () => void>();
  const checkFolder = vi.fn(
    (id: string) =>
      new Promise<typeof f.candidate>((resolve) => {
        const plugin = id === other.manifest.id ? other : notes;
        reads.set(id, () =>
          resolve({ ...f.candidate, manifest: plugin.manifest }),
        );
      }),
  );
  Object.assign(f.imports, { checkFolder });
  f.emit({
    configuration: {
      ...configuration,
      catalog: { ...configuration.catalog, plugins: [notes, other] },
    },
  });
  f.mount();
  await waitFor(() => expect(reads.size).toBe(2));
  await act(async () => {
    reads.get(notes.manifest.id)?.();
  });
  expect(screen.queryByRole("button", { name: /^Update Notes\b/ })).toBeNull();
  await act(async () => {
    reads.get(other.manifest.id)?.();
  });
  expect(
    await screen.findByRole("button", { name: "Update 2 plugins" }),
  ).toBeInTheDocument();
});

it("offers several plugin updates from one top-bar menu", async () => {
  const user = userEvent.setup();
  const f = fixture();
  const configuration = f.state().configuration;
  if (configuration.status !== "ready") throw new Error("Expected catalog");
  const otherSource = {
    repository: "https://example.com/other.git",
    reference: "main",
    path: "other",
  };
  const other: PluginInfo = {
    ...f.plugin,
    manifest: { ...f.plugin.manifest, id: "example.other", name: "Other" },
    updateSource: otherSource,
  };
  f.imports.checkGit.mockImplementation(async (...args: unknown[]) =>
    args[0] === otherSource.repository
      ? {
          ...f.discovered,
          token: "other-metadata",
          source: otherSource.repository,
          candidates: [
            {
              path: otherSource.path,
              manifest: other.manifest,
              revision: "new",
              publisher: null,
            },
          ],
        }
      : f.discovered,
  );
  f.emit({
    configuration: {
      ...configuration,
      catalog: { ...configuration.catalog, plugins: [f.plugin, other] },
    },
  });
  f.mount();
  const action = await screen.findByRole("button", {
    name: "Update 2 plugins",
  });
  expect(
    screen.queryByRole("button", {
      name: "Update Notes. Notes reloads after you confirm.",
    }),
  ).toBeNull();

  await user.click(action);
  const menu = await screen.findByRole("menu");
  expect(
    within(menu)
      .getAllByRole("menuitem")
      .map((item) => item.textContent),
  ).toEqual(["Update Notes", "Update Other", "Manage plugins"]);
  await user.click(
    within(menu).getByRole("menuitem", { name: "Manage plugins" }),
  );
  expect(f.navigation.open).toHaveBeenCalledExactlyOnceWith({
    version: 1,
    kind: "settings",
    section: "plugins",
  });

  await user.click(action);
  await user.click(
    await screen.findByRole("menuitem", { name: "Update Notes" }),
  );
  const review = await screen.findByRole("dialog", { name: "Update Notes" });
  expect(f.installImport).not.toHaveBeenCalled();
  await user.click(within(review).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(action).toHaveFocus());

  // Dismissing hides every offered update and keeps focus in the top bar.
  await user.click(
    screen.getByRole("button", { name: "Dismiss plugin updates" }),
  );
  expect(screen.queryByRole("button", { name: "Update 2 plugins" })).toBeNull();
  expect(
    screen.getByRole("button", { name: "View Notes details" }),
  ).toHaveFocus();
  expect(screen.queryByRole("button", { name: /^Update Notes\b/ })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Profile" }));
  await user.click(await screen.findByRole("menuitem", { name: /Plugins/ }));
  expect(
    await screen.findByRole("menuitem", { name: "Update Other" }),
  ).toBeVisible();
});

it("requires explicit update confirmation before showing installation progress", async () => {
  const f = fixture();
  f.freshCandidate.revision = "newer";
  f.candidate.revision = "newer";
  let finish!: (success: boolean) => void;
  f.installImport.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  f.mount();
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Update Notes. Notes reloads after you confirm.",
    }),
  );
  const review = await screen.findByRole("dialog", { name: "Update Notes" });
  const confirm = within(review).getByRole("button", { name: "Update" });
  expect(f.installImport).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(f.installImport).toHaveBeenCalledExactlyOnceWith(
      "immutable-preview",
      ".",
    ),
  );
  try {
    const dialog = screen.getByRole("dialog", { name: "Update Notes" });
    expect(within(dialog).getByRole("status")).toHaveTextContent(
      "Updating plugin",
    );
    expect(
      within(dialog).getByRole("button", { name: "Update" }),
    ).toBeDisabled();
    expect(
      within(dialog).getByRole("region", { name: "Computer access" }),
    ).toBeVisible();
    expect(screen.queryByRole("region", { name: "Plugin updates" })).toBeNull();
  } finally {
    await act(async () => {
      finish(true);
    });
  }
  await waitFor(() => expect(screen.queryByText("Updating plugin")).toBeNull());
  expect(f.imports.git).toHaveBeenCalledOnce();
  expect(f.manager.change).not.toHaveBeenCalled();
});

it("routes a caller's fresh update queue through the existing confirmation dialog", async () => {
  const f = fixture();
  f.freshCandidate.revision = "newer";
  f.candidate.revision = "newer";
  let finish!: (success: boolean) => void;
  f.installImport.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  f.mount();
  await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  const capability = f.installRequests.updatesFor("example.market");
  const token = capability?.getSnapshot().candidates[0]?.token;
  if (!capability || !token) throw new Error("Expected a fresh update token");

  let queue: ReturnType<typeof capability.queueUpdates>;
  act(() => {
    queue = capability.queueUpdates([token]);
  });
  if (!queue) throw new Error("Expected the host to accept a fresh queue");
  const queueId = queue.id;
  const review = await screen.findByRole("dialog", { name: "Update Notes" });
  expect(
    await within(review).findByText("Opened from example.market."),
  ).toBeVisible();
  expect(f.installImport).not.toHaveBeenCalled();
  fireEvent.click(within(review).getByRole("button", { name: "Update" }));

  await waitFor(() =>
    expect(f.installImport).toHaveBeenCalledExactlyOnceWith(
      "immutable-preview",
      ".",
    ),
  );
  expect(capability.getQueue(queueId)?.items[0]?.status).toBe("reviewing");
  await act(async () => finish(true));
  await waitFor(() =>
    expect(capability.getQueue(queueId)?.items[0]?.status).toBe("installed"),
  );
  expect(capability.getQueue(queueId)?.status).toBe("completed");
});

it("does not install when a queued review is cancelled before its confirmation handler runs", async () => {
  const f = fixture();
  f.freshCandidate.revision = "newer";
  f.candidate.revision = "newer";
  f.mount();
  await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  const capability = f.installRequests.updates;
  const token = capability?.getSnapshot().candidates[0]?.token;
  if (!capability || !token) throw new Error("Expected a fresh update token");
  let queue: ReturnType<typeof capability.queueUpdates>;
  act(() => {
    queue = capability.queueUpdates([token]);
  });
  const accepted = queue;
  if (!accepted) throw new Error("Expected the host to accept a fresh queue");

  const review = await screen.findByRole("dialog", { name: "Update Notes" });
  const confirm = within(review).getByRole("button", { name: "Update" });
  act(() => {
    expect(capability.cancelQueue(accepted.id)).toBe(true);
    fireEvent.click(confirm);
  });

  expect(f.installImport).not.toHaveBeenCalled();
  expect(capability.getQueue(accepted.id)).toMatchObject({
    status: "cancelled",
    items: [{ status: "cancelled" }],
  });
  expect(screen.queryByRole("dialog", { name: "Update Notes" })).toBeNull();
});

it("retains an accepted update review when the Marketplace consumer unmounts", async () => {
  const f = fixture();
  const relay = { snapshot: () => ({ session: {} }) } as AppServices["relay"];
  const host = (children: ReactNode) => (
    <PluginUpdates
      plugins={f.manager}
      navigation={f.navigation}
      relay={relay}
      installRequests={f.installRequests}
    >
      {children}
    </PluginUpdates>
  );
  const view = render(host(<div>Marketplace</div>));
  await waitFor(() =>
    expect(f.installRequests.updates?.getSnapshot().status).toBe("fresh"),
  );
  const capability = f.installRequests.updates;
  const token = capability?.getSnapshot().candidates[0]?.token;
  if (!capability || !token) throw new Error("Expected a fresh update token");
  let queue: ReturnType<typeof capability.queueUpdates>;
  act(() => {
    queue = capability.queueUpdates([token]);
  });
  if (!queue) throw new Error("Expected the host to accept a fresh queue");
  const queueId = queue.id;

  await screen.findByRole("dialog", { name: "Update Notes" });
  view.rerender(host(null));

  expect(capability.getQueue(queueId)?.items[0]?.status).toBe("reviewing");
  const review = screen.getByRole("dialog", { name: "Update Notes" });
  fireEvent.click(within(review).getByRole("button", { name: "Update" }));
  await waitFor(() => expect(f.installImport).toHaveBeenCalledOnce());
  await waitFor(() =>
    expect(capability.getQueue(queueId)?.items[0]?.status).toBe("installed"),
  );
});

it.each([
  [
    "personal Git package path",
    "https://github.com/example-org/personal-plugins.git",
    "plugins/notes",
  ],
  [
    "ordinary Git host package path",
    "https://example.org/example-org/plugins.git",
    "extensions/notes",
  ],
])(
  "opens a fresh review from one click on a stale update (%s)",
  async (_, repository, path) => {
    const f = fixture();
    f.source.repository = repository;
    f.source.path = path;
    f.discovered.source = repository;
    f.candidate.path = path;
    f.fresh.source = repository;
    f.freshCandidate.path = path;
    f.mount();
    const update = await screen.findByRole("button", {
      name: "Update Notes. Notes reloads after you confirm.",
    });
    await waitFor(() =>
      expect(f.installRequests.updates?.getSnapshot().status).toBe("fresh"),
    );

    f.plugin.revision = "changed before review";
    fireEvent.click(update);

    await waitFor(() => expect(f.imports.checkGit).toHaveBeenCalledTimes(2));
    expect(f.imports.checkGit).toHaveBeenLastCalledWith(
      repository,
      "main",
      undefined,
      { commit: undefined, path },
    );
    const confirm = await screen.findByRole("button", {
      name: /^Update$/,
    });
    const review = confirm.closest<HTMLElement>('[role="dialog"]');
    if (!review) throw new Error("Expected the update review dialog");
    expect(review).toHaveAccessibleName("Update Notes");
    expect(confirm).toBeEnabled();
    expect(f.installImport).not.toHaveBeenCalled();
  },
);

it.each([
  [
    "personal Git package path",
    "https://github.com/example-org/personal-plugins.git",
    "plugins/notes",
  ],
  [
    "ordinary Git host package path",
    "https://example.org/example-org/plugins.git",
    "extensions/notes",
  ],
])(
  "preserves one update click while an update check is already running (%s)",
  async (_, repository, path) => {
    const f = fixture();
    f.source.repository = repository;
    f.source.path = path;
    f.discovered.source = repository;
    f.candidate.path = path;
    f.fresh.source = repository;
    f.freshCandidate.path = path;
    f.mount();
    const update = await screen.findByRole("button", {
      name: "Update Notes. Notes reloads after you confirm.",
    });
    await waitFor(() =>
      expect(f.installRequests.updates?.getSnapshot().status).toBe("fresh"),
    );
    const capability = f.installRequests.updates;
    const staleToken = capability?.getSnapshot().candidates[0]?.token;
    if (!capability || !staleToken)
      throw new Error("Expected a fresh update token");
    f.plugin.revision = "changed while refresh runs";

    let releaseCheck!: () => void;
    f.imports.checkGit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseCheck = () => resolve(f.discovered);
        }),
    );
    const refresh = capability.refresh();
    try {
      await waitFor(() => {
        expect(f.imports.checkGit).toHaveBeenCalledTimes(2);
        expect(releaseCheck).toBeTypeOf("function");
      });
      expect(f.imports.checkGit).toHaveBeenLastCalledWith(
        repository,
        "main",
        undefined,
        { commit: undefined, path },
      );

      fireEvent.click(update);
      expect(f.installImport).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        releaseCheck();
        await refresh;
      });
    }

    expect(f.imports.checkGit).toHaveBeenCalledTimes(2);
    expect(capability.getSnapshot()).toMatchObject({
      status: "fresh",
      candidates: [
        {
          id: "example.notes",
          installedRevision: "changed while refresh runs",
          candidateRevision: "new",
        },
      ],
    });
    expect(capability.getSnapshot().candidates[0]?.token).not.toBe(staleToken);
    const confirm = await screen.findByRole("button", {
      name: /^Update$/,
    });
    const review = confirm.closest<HTMLElement>('[role="dialog"]');
    if (!review) throw new Error("Expected the update review dialog");
    expect(review).toHaveAccessibleName("Update Notes");
    expect(confirm).toBeEnabled();
    expect(f.plugin.enabled).toBe(true);
    expect(f.plugin.updateChecks).toBeUndefined();
    expect(f.plugin.updateSource).toBe(f.source);
    expect(f.manager.change).not.toHaveBeenCalled();
    expect(f.navigation.open).not.toHaveBeenCalled();
    expect(f.installImport).not.toHaveBeenCalled();
  },
);

it("keeps one top-bar click queued while another review owns the lease, then returns focus to it", async () => {
  const user = userEvent.setup();
  const f = fixture();
  const releaseReview = f.installRequests.tryHoldReview();
  if (!releaseReview) throw new Error("Expected to hold the review lease");
  f.mount();
  const update = await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });

  try {
    update.focus();
    await user.keyboard("{Enter}");
    expect(
      await screen.findByRole("button", { name: "Preparing Notes update" }),
    ).toHaveAttribute("aria-disabled", "true");
    expect(update).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("button", { name: /^Update$/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Profile" }));
    await user.click(await screen.findByRole("menuitem", { name: /Plugins/ }));
    const menuUpdate = await screen.findByRole("menuitem", {
      name: "Update Notes",
    });
    expect(menuUpdate).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.getByRole("menuitem", { name: "Manage plugins" }),
    ).not.toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}{Escape}");
    expect(screen.getByRole("button", { name: "Profile" })).toHaveFocus();
    expect(f.installImport).not.toHaveBeenCalled();
  } finally {
    act(() => releaseReview());
  }

  expect(await screen.findByRole("button", { name: /^Update$/ })).toBeVisible();
  expect(screen.getAllByRole("dialog", { name: "Update Notes" })).toHaveLength(
    1,
  );
  expect(f.imports.git).toHaveBeenCalledOnce();
  expect(f.installImport).not.toHaveBeenCalled();
  const review = screen.getByRole("dialog", { name: "Update Notes" });
  await user.click(within(review).getByRole("button", { name: "Close" }));
  // Like a Profile-menu request, the review returns to the control that asked.
  await waitFor(() => expect(update).toHaveFocus());
});

it.each(["queued", "refreshing"])(
  "opens plugin settings if a %s notification loses its update store",
  async (phase) => {
    const f = fixture();
    const replacement = fixture();
    const releaseReview = f.installRequests.tryHoldReview();
    if (!releaseReview) throw new Error("Expected to hold the review lease");
    const view = f.mount();
    const update = await screen.findByRole("button", {
      name: "Update Notes. Notes reloads after you confirm.",
    });
    const capability = f.installRequests.updates;
    if (!capability) throw new Error("Expected an update capability");
    let releaseCheck: (() => void) | undefined;
    let refresh: ReturnType<typeof capability.refresh> | undefined;
    if (phase === "refreshing") {
      f.imports.checkGit.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseCheck = () => resolve(f.discovered);
          }),
      );
      refresh = capability.refresh();
      await waitFor(() => expect(releaseCheck).toBeTypeOf("function"));
    }

    try {
      fireEvent.click(update);
      await screen.findByRole("button", { name: "Preparing Notes update" });
      view.rerender(f.tree(replacement.manager));

      await waitFor(() =>
        expect(f.navigation.open).toHaveBeenCalledExactlyOnceWith({
          version: 1,
          kind: "settings",
          section: "plugins",
          pluginId: "example.notes",
        }),
      );
      expect(
        await screen.findByRole("button", {
          name: "Update Notes. Notes reloads after you confirm.",
        }),
      ).toBeEnabled();
      expect(screen.queryByRole("button", { name: /^Update$/ })).toBeNull();
    } finally {
      await act(async () => {
        releaseReview();
        releaseCheck?.();
        await refresh;
      });
    }
    expect(f.navigation.open).toHaveBeenCalledOnce();
    expect(f.imports.git).not.toHaveBeenCalled();
    expect(replacement.imports.git).not.toHaveBeenCalled();
    expect(f.installImport).not.toHaveBeenCalled();
    expect(replacement.installImport).not.toHaveBeenCalled();
  },
);

it("does not navigate when a pending notification refresh finishes after unmount", async () => {
  const f = fixture();
  const view = f.mount();
  const update = await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  const capability = f.installRequests.updates;
  if (!capability) throw new Error("Expected an update capability");
  let releaseCheck!: () => void;
  f.imports.checkGit.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        releaseCheck = () => resolve(f.discovered);
      }),
  );
  const refresh = capability.refresh();
  try {
    await waitFor(() => expect(releaseCheck).toBeTypeOf("function"));
    fireEvent.click(update);
    await screen.findByRole("button", { name: "Preparing Notes update" });
    view.unmount();
  } finally {
    await act(async () => {
      releaseCheck();
      await refresh;
    });
  }
  expect(f.navigation.open).not.toHaveBeenCalled();
  expect(f.imports.git).not.toHaveBeenCalled();
  expect(f.installImport).not.toHaveBeenCalled();
});

it("keeps a menu-started update cancellable after dismissal and returns focus to Profile", async () => {
  const user = userEvent.setup();
  const f = fixture();
  const releaseReview = f.installRequests.tryHoldReview();
  if (!releaseReview) throw new Error("Expected to hold the review lease");
  f.mount();
  await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  await user.click(
    screen.getByRole("button", { name: "Dismiss Notes update" }),
  );
  const profile = screen.getByRole("button", { name: "Profile" });

  try {
    profile.focus();
    await user.keyboard("{ArrowDown}");
    const plugins = await screen.findByRole("menuitem", { name: /Plugins/ });
    plugins.focus();
    await user.keyboard("{ArrowRight}");
    const update = await screen.findByRole("menuitem", {
      name: "Update Notes",
    });
    update.focus();
    await user.keyboard("{Enter}");

    expect(
      await screen.findByRole("button", { name: "Preparing Notes update" }),
    ).toHaveAttribute("aria-disabled", "true");
    // The preparing update returns to the top bar, where it can be dismissed.
    expect(
      screen.getByRole("button", { name: "Dismiss Notes update" }),
    ).toBeInTheDocument();
    expect(f.imports.git).not.toHaveBeenCalled();
    expect(f.installImport).not.toHaveBeenCalled();
  } finally {
    act(() => releaseReview());
  }

  const review = await screen.findByRole("dialog", { name: "Update Notes" });
  expect(
    within(review).getByRole("button", { name: /^Update$/ }),
  ).toBeEnabled();
  expect(screen.getAllByRole("dialog", { name: "Update Notes" })).toHaveLength(
    1,
  );
  expect(f.imports.git).toHaveBeenCalledOnce();
  await user.click(within(review).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(profile).toHaveFocus());
  expect(f.installImport).not.toHaveBeenCalled();
});

it("cancels a queued top-bar update when dismissed and keeps it in Plugins", async () => {
  const user = userEvent.setup();
  const f = fixture();
  const releaseReview = f.installRequests.tryHoldReview();
  if (!releaseReview) throw new Error("Expected to hold the review lease");
  const registerUpdates = vi.spyOn(f.installRequests, "registerUpdates");
  f.mount();
  const update = await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  const capability = registerUpdates.mock.calls[0]?.[0]?.capability;
  if (!capability) throw new Error("Expected an update capability");
  const queueUpdates = vi.spyOn(capability, "queueUpdates");

  try {
    fireEvent.click(update);
    await screen.findByRole("button", { name: "Preparing Notes update" });
    const queued = queueUpdates.mock.results[0]?.value;
    if (!queued)
      throw new Error("Expected the host to accept the notification queue");
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss Notes update" }),
    );
    await waitFor(() =>
      expect(capability.getQueue(queued.id)?.status).toBe("cancelled"),
    );
  } finally {
    act(() => releaseReview());
  }

  expect(screen.queryByRole("dialog", { name: "Update Notes" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Update Notes\b/ })).toBeNull();
  expect(f.navigation.open).not.toHaveBeenCalled();
  expect(f.installImport).not.toHaveBeenCalled();
  screen.getByRole("button", { name: "Profile" }).focus();
  await user.keyboard("{ArrowDown}");
  const plugins = await screen.findByRole("menuitem", { name: /Plugins/ });
  plugins.focus();
  await user.keyboard("{ArrowRight}");
  const menuUpdate = await screen.findByRole("menuitem", {
    name: "Update Notes",
  });
  expect(menuUpdate).not.toHaveAttribute("aria-disabled", "true");
  menuUpdate.focus();
  await user.keyboard("{Enter}");
  expect(
    await screen.findByRole("dialog", { name: "Update Notes" }),
  ).toBeVisible();
  expect(f.imports.git).toHaveBeenCalledOnce();
  expect(f.installImport).not.toHaveBeenCalled();
});

it("opens plugin settings when the update queue has reached its capacity", async () => {
  const f = fixture();
  f.mount();
  const update = await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  const capability = f.installRequests.updates;
  const token = capability?.getSnapshot().candidates[0]?.token;
  if (!capability || !token) throw new Error("Expected a fresh update token");
  const releaseReview = f.installRequests.tryHoldReview();
  if (!releaseReview) throw new Error("Expected to hold the review lease");
  const queues: { id: string }[] = [];

  try {
    act(() => {
      for (let index = 0; index < 50; index++) {
        const queue = capability.queueUpdates([token]);
        if (!queue)
          throw new Error("Expected the host to accept a queued update");
        queues.push(queue);
      }
    });
    expect(capability.getSnapshot().status).toBe("fresh");
    expect(capability.getSnapshot().candidates[0]?.token).toBe(token);

    fireEvent.click(update);

    await waitFor(() =>
      expect(f.navigation.open).toHaveBeenCalledWith({
        version: 1,
        kind: "settings",
        section: "plugins",
        pluginId: "example.notes",
      }),
    );
    await waitFor(() => expect(update).toBeEnabled());
    expect(screen.queryByRole("button", { name: /^Update$/ })).toBeNull();
    expect(f.installImport).not.toHaveBeenCalled();
  } finally {
    act(() => {
      for (const queue of queues) capability.cancelQueue(queue.id);
      releaseReview();
    });
  }
});

it("opens plugin settings if a queued notification update becomes stale", async () => {
  const f = fixture();
  const releaseReview = f.installRequests.tryHoldReview();
  if (!releaseReview) throw new Error("Expected to hold the review lease");
  f.mount();
  const update = await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });

  try {
    fireEvent.click(update);
    await screen.findByRole("button", { name: "Preparing Notes update" });
    f.plugin.revision = "changed while queued";
  } finally {
    act(() => releaseReview());
  }

  await waitFor(() =>
    expect(f.navigation.open).toHaveBeenCalledWith({
      version: 1,
      kind: "settings",
      section: "plugins",
      pluginId: "example.notes",
    }),
  );
  expect(f.installImport).not.toHaveBeenCalled();
});

it("does not open a review after dismissing a pending top-bar click", async () => {
  const f = fixture();
  f.mount();
  const update = await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  const capability = f.installRequests.updates;
  if (!capability) throw new Error("Expected an update capability");

  let releaseCheck!: () => void;
  f.imports.checkGit.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        releaseCheck = () => resolve(f.discovered);
      }),
  );
  const refresh = capability.refresh();
  await waitFor(() => expect(f.imports.checkGit).toHaveBeenCalledTimes(2));
  fireEvent.click(update);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss Notes update" }));

  await act(async () => {
    releaseCheck();
    await refresh;
  });

  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Update Notes" })).toBeNull(),
  );
  expect(f.navigation.open).not.toHaveBeenCalled();
  expect(f.installImport).not.toHaveBeenCalled();
});

it.each(["error", "up to date"] as const)(
  "keeps a pending top-bar update dismissible when its candidate disappears (%s) before a later check finishes",
  async (outcome) => {
    const f = fixture();
    const configuration = f.state().configuration;
    if (configuration.status !== "ready") throw new Error("Expected catalog");
    const otherSource = {
      repository: "https://example.com/other.git",
      reference: "main",
      path: "other",
    };
    const other: PluginInfo = {
      ...f.plugin,
      manifest: { ...f.plugin.manifest, id: "example.other", name: "Other" },
      updateSource: otherSource,
    };
    const otherDiscovered: ImportPreview = {
      token: "other-metadata",
      source: otherSource.repository,
      commit: "b".repeat(40),
      candidates: [
        {
          path: otherSource.path,
          manifest: other.manifest,
          revision: other.revision,
          publisher: null,
        },
      ],
      warnings: [],
    };
    f.emit({
      configuration: {
        ...configuration,
        catalog: { ...configuration.catalog, plugins: [f.plugin, other] },
      },
    });
    f.imports.checkGit
      .mockResolvedValueOnce(f.discovered)
      .mockResolvedValueOnce(otherDiscovered);
    f.mount();
    const update = await screen.findByRole("button", {
      name: "Update Notes. Notes reloads after you confirm.",
    });
    const capability = f.installRequests.updates;
    if (!capability) throw new Error("Expected an update capability");

    let releaseNotes!: () => void;
    let releaseOther!: () => void;
    f.imports.checkGit
      .mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            releaseNotes = () =>
              outcome === "error"
                ? reject(new Error("Notes repository failed"))
                : resolve({
                    ...f.discovered,
                    candidates: [
                      { ...f.candidate, revision: f.plugin.revision },
                    ],
                  });
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseOther = () => resolve(otherDiscovered);
          }),
      );

    const refresh = capability.refresh();
    try {
      await waitFor(() => expect(releaseNotes).toBeTypeOf("function"));
      fireEvent.click(update);
      expect(
        await screen.findByRole("button", { name: "Preparing Notes update" }),
      ).toHaveAttribute("aria-disabled", "true");

      await act(async () => {
        releaseNotes();
      });
      await waitFor(() => expect(releaseOther).toBeTypeOf("function"));
      await waitFor(() =>
        expect(capability.getSnapshot().candidates).toEqual([]),
      );
      expect(
        screen.getByRole("button", { name: "Preparing Notes update" }),
      ).toBeVisible();
      fireEvent.click(
        screen.getByRole("button", { name: "Dismiss Notes update" }),
      );
    } finally {
      await act(async () => {
        releaseOther?.();
        await refresh;
      });
    }

    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Update Notes" })).toBeNull(),
    );
    expect(f.navigation.open).not.toHaveBeenCalled();
    expect(f.installImport).not.toHaveBeenCalled();
  },
);

it("keeps Profile focus tied to its own request when another queued review runs first", async () => {
  const user = userEvent.setup();
  const f = fixture();
  const configuration = f.state().configuration;
  if (configuration.status !== "ready") throw new Error("Expected catalog");
  const otherSource = {
    repository: "https://example.com/other.git",
    reference: "main",
    path: "other",
  };
  const other: PluginInfo = {
    ...f.plugin,
    manifest: { ...f.plugin.manifest, id: "example.other", name: "Other" },
    updateSource: otherSource,
  };
  const otherCandidate = {
    path: otherSource.path,
    manifest: other.manifest,
    revision: "new-other",
    publisher: null as string | null,
  };
  const otherDiscovered: ImportPreview = {
    token: "other-metadata",
    source: otherSource.repository,
    commit: "b".repeat(40),
    candidates: [otherCandidate],
    warnings: [],
  };
  const otherFresh: ImportPreview = {
    ...otherDiscovered,
    token: "other-immutable-preview",
    candidates: [{ ...otherCandidate }],
  };
  f.emit({
    configuration: {
      ...configuration,
      catalog: { ...configuration.catalog, plugins: [f.plugin, other] },
    },
  });
  f.imports.checkGit
    .mockResolvedValueOnce(f.discovered)
    .mockResolvedValueOnce(otherDiscovered);
  f.imports.git
    .mockResolvedValueOnce(otherFresh)
    .mockResolvedValueOnce(f.fresh);
  const releaseReview = f.installRequests.tryHoldReview();
  if (!releaseReview) throw new Error("Expected to hold the review lease");
  f.mount();
  await waitFor(() =>
    expect(f.installRequests.updates?.getSnapshot().candidates).toHaveLength(2),
  );
  const market = f.installRequests.updatesFor("example.market");
  const otherToken = market
    ?.getSnapshot()
    .candidates.find((c) => c.id === "example.other")?.token;
  if (!market || !otherToken)
    throw new Error("Expected a fresh token for Other");

  const profile = screen.getByRole("button", { name: "Profile" });
  const details = screen.getByRole("button", { name: "View Notes details" });
  try {
    act(() => {
      if (!market.queueUpdates([otherToken]))
        throw new Error("Expected Other review to queue");
    });

    profile.focus();
    await user.keyboard("{ArrowDown}");
    const plugins = await screen.findByRole("menuitem", { name: /Plugins/ });
    plugins.focus();
    await user.keyboard("{ArrowRight}");
    const menuUpdate = await screen.findByRole("menuitem", {
      name: "Update Notes",
    });
    menuUpdate.focus();
    await user.keyboard("{Enter}");
    expect(
      await screen.findByRole("button", { name: "Preparing Notes update" }),
    ).toHaveAttribute("aria-disabled", "true");

    details.focus();
    expect(details).toHaveFocus();
  } finally {
    act(() => releaseReview());
  }

  const otherDialog = await screen.findByRole("dialog", {
    name: "Update Other",
  });
  await user.click(within(otherDialog).getByRole("button", { name: "Close" }));
  const notesDialog = await screen.findByRole("dialog", {
    name: "Update Notes",
  });
  await user.click(within(notesDialog).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(profile).toHaveFocus());
  expect(f.installImport).not.toHaveBeenCalled();
});

it("reviews a newer candidate discovered during a stale notice refresh without auto-installing", async () => {
  const f = fixture();
  f.mount();
  const update = await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  await waitFor(() =>
    expect(f.installRequests.updates?.getSnapshot().status).toBe("fresh"),
  );

  f.plugin.revision = "changed before review";
  const newerManifest = { ...f.plugin.manifest, host: { files: true } };
  const newerCandidate = {
    ...f.candidate,
    manifest: newerManifest,
    revision: "v2-during-refresh",
  };
  f.imports.checkGit.mockResolvedValueOnce({
    ...f.discovered,
    candidates: [newerCandidate],
  });
  f.imports.git.mockResolvedValueOnce({
    ...f.fresh,
    candidates: [{ ...newerCandidate }],
  });

  fireEvent.click(update);

  const confirm = await screen.findByRole("button", { name: /^Update$/ });
  const review = confirm.closest<HTMLElement>('[role="dialog"]');
  if (!review) throw new Error("Expected the update review dialog");
  expect(review).toHaveAccessibleName("Update Notes");
  expect(
    await within(review).findByText("Read your files (added)"),
  ).toBeVisible();
  expect(confirm).toBeEnabled();
  expect(f.installImport).not.toHaveBeenCalled();
  expect(f.navigation.open).not.toHaveBeenCalled();
});

it("opens actionable plugin settings when a clicked update disappears", async () => {
  const f = fixture();
  f.mount();
  const update = await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  await waitFor(() =>
    expect(f.installRequests.updates?.getSnapshot().status).toBe("fresh"),
  );

  f.plugin.revision = "changed before review";
  f.imports.checkGit.mockImplementationOnce(async () => ({
    ...f.discovered,
    candidates: [],
  }));
  fireEvent.click(update);

  await waitFor(() =>
    expect(f.navigation.open).toHaveBeenCalledWith({
      version: 1,
      kind: "settings",
      section: "plugins",
      pluginId: "example.notes",
    }),
  );
  expect(f.installImport).not.toHaveBeenCalled();
});

it.each([
  "disabled checks",
  "enabled state",
  "source",
  "explicit check choice",
])(
  "opens plugin settings if %s change during a stale notice refresh",
  async (drift) => {
    const f = fixture();
    f.mount();
    const update = await screen.findByRole("button", {
      name: "Update Notes. Notes reloads after you confirm.",
    });
    await waitFor(() =>
      expect(f.installRequests.updates?.getSnapshot().status).toBe("fresh"),
    );

    let finish!: (preview: ImportPreview) => void;
    f.imports.checkGit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    f.plugin.revision = "changed before review";
    fireEvent.click(update);
    await waitFor(() => expect(f.imports.checkGit).toHaveBeenCalledTimes(2));

    try {
      if (drift === "disabled checks") f.plugin.updateChecks = false;
      if (drift === "enabled state") f.plugin.enabled = false;
      if (drift === "source")
        f.plugin.updateSource = { ...f.source, reference: "release" };
      if (drift === "explicit check choice") f.plugin.updateChecks = true;
    } finally {
      await act(async () => finish(f.discovered));
    }

    await waitFor(() =>
      expect(f.navigation.open).toHaveBeenCalledExactlyOnceWith({
        version: 1,
        kind: "settings",
        section: "plugins",
        pluginId: "example.notes",
      }),
    );
    await waitFor(() =>
      expect(f.installRequests.updates?.getSnapshot().status).toBe(
        drift === "disabled checks" ? "disabled" : "fresh",
      ),
    );
    if (drift !== "disabled checks")
      expect(
        await screen.findByRole("button", {
          name:
            drift === "enabled state"
              ? "Update Notes. You confirm before it installs."
              : "Update Notes. Notes reloads after you confirm.",
        }),
      ).toBeEnabled();
    expect(screen.queryByRole("button", { name: /^Update$/ })).toBeNull();
    expect(f.imports.git).not.toHaveBeenCalled();
    expect(f.installImport).not.toHaveBeenCalled();
  },
);

it("opens a known update when an unrelated plugin check fails", async () => {
  const f = fixture();
  const configuration = f.state().configuration;
  if (configuration.status !== "ready") throw new Error("Expected catalog");
  const other: PluginInfo = {
    ...f.plugin,
    manifest: { ...f.plugin.manifest, id: "example.other", name: "Other" },
    updateSource: {
      ...f.source,
      repository: "https://example.com/other.git",
      path: "other",
    },
  };
  f.emit({
    configuration: {
      ...configuration,
      catalog: { ...configuration.catalog, plugins: [f.plugin, other] },
    },
  });
  f.imports.checkGit
    .mockResolvedValueOnce(f.discovered)
    .mockRejectedValueOnce(new Error("Other repository is unavailable."));
  f.mount();

  const capability = f.installRequests.updates;
  await waitFor(() => expect(capability?.getSnapshot().status).toBe("error"));
  const snapshot = capability?.getSnapshot();
  const token = snapshot?.candidates.find(
    (candidate) => candidate.id === f.plugin.manifest.id,
  )?.token;
  expect(snapshot?.errors).toEqual([
    { id: other.manifest.id, message: "Other repository is unavailable." },
  ]);
  if (!token) throw new Error("Expected the unaffected update token");

  fireEvent.click(
    screen.getByRole("button", {
      name: "Update Notes. Notes reloads after you confirm.",
    }),
  );

  expect(
    await screen.findByRole("dialog", { name: "Update Notes" }),
  ).toBeVisible();
  expect(f.installImport).not.toHaveBeenCalled();
});

it("refuses a queued update when the installed revision changes after review opens", async () => {
  const f = fixture();
  f.freshCandidate.revision = "newer";
  f.candidate.revision = "newer";
  f.mount();
  await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  const capability = f.installRequests.updates;
  const token = capability?.getSnapshot().candidates[0]?.token;
  if (!capability || !token) throw new Error("Expected a fresh update token");

  let queue: ReturnType<typeof capability.queueUpdates>;
  act(() => {
    queue = capability.queueUpdates([token]);
  });
  if (!queue) throw new Error("Expected the host to accept a fresh queue");
  const queueId = queue.id;
  const review = await screen.findByRole("dialog", { name: "Update Notes" });
  f.plugin.revision = "changed while the review was open";
  fireEvent.click(within(review).getByRole("button", { name: "Update" }));

  expect(
    await within(review).findByText(
      "The update candidate changed after it was checked. Check for updates again before reviewing it.",
    ),
  ).toBeVisible();
  expect(capability.getQueue(queueId)?.items[0]?.status).toBe("reviewing");
  expect(f.installImport).not.toHaveBeenCalled();
  fireEvent.click(within(review).getByRole("button", { name: "Close" }));
  await waitFor(() =>
    expect(capability.getQueue(queueId)?.items[0]?.status).toBe("failed"),
  );
});

it("keeps a stale queued review mounted to show its confirmation refusal", async () => {
  const f = fixture();
  f.mount();
  await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  const capability = f.installRequests.updates;
  const token = capability?.getSnapshot().candidates[0]?.token;
  if (!capability || !token) throw new Error("Expected a fresh update token");

  let queue: ReturnType<typeof capability.queueUpdates>;
  act(() => {
    queue = capability.queueUpdates([token]);
  });
  const accepted = queue;
  if (!accepted) throw new Error("Expected an accepted fresh queue");
  const review = await screen.findByRole("dialog", { name: "Update Notes" });

  f.imports.checkGit.mockResolvedValueOnce({
    ...f.discovered,
    candidates: [{ ...f.candidate, revision: "newer" }],
  });
  await act(async () => {
    await capability.refresh();
  });

  expect(screen.getByRole("dialog", { name: "Update Notes" })).toBeVisible();
  fireEvent.click(within(review).getByRole("button", { name: "Update" }));

  expect(await within(review).findByRole("alert")).toHaveTextContent(
    "The update candidate changed after it was checked. Check for updates again before reviewing it.",
  );
  expect(capability.getQueue(accepted.id)?.items[0]?.status).toBe("reviewing");
  expect(f.installImport).not.toHaveBeenCalled();
  fireEvent.click(within(review).getByRole("button", { name: "Close" }));
  await waitFor(() =>
    expect(capability.getQueue(accepted.id)?.items[0]?.status).toBe("failed"),
  );
});

it("waits for another plugin review to release the shared review slot", async () => {
  const f = fixture();
  f.mount();
  await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  const capability = f.installRequests.updates;
  const token = capability?.getSnapshot().candidates[0]?.token;
  if (!capability || !token) throw new Error("Expected a fresh update token");

  const releaseReview = f.installRequests.holdReview();
  let queue: ReturnType<typeof capability.queueUpdates>;
  try {
    act(() => {
      queue = capability.queueUpdates([token]);
    });
    const accepted = queue;
    if (!accepted) throw new Error("Expected an accepted fresh queue");
    expect(capability.getQueue(accepted.id)?.items[0]?.status).toBe("queued");
    expect(screen.queryByRole("button", { name: /^Update$/ })).toBeNull();
  } finally {
    act(() => releaseReview());
  }
  const accepted = queue;
  if (!accepted) throw new Error("Expected an accepted fresh queue");
  const dialog = await screen.findByRole("dialog", { name: "Update Notes" });
  expect(capability.getQueue(accepted.id)?.items[0]?.status).toBe("reviewing");
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  await waitFor(() =>
    expect(capability.getQueue(accepted.id)?.items[0]?.status).toBe(
      "cancelled",
    ),
  );
});

it("ends a queued review when another plugin review opens before confirmation", async () => {
  const f = fixture();
  f.mount();
  await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  const capability = f.installRequests.updates;
  const token = capability?.getSnapshot().candidates[0]?.token;
  if (!capability || !token) throw new Error("Expected a fresh update token");

  let queue: ReturnType<typeof capability.queueUpdates>;
  act(() => {
    queue = capability.queueUpdates([token]);
  });
  const accepted = queue;
  if (!accepted) throw new Error("Expected an accepted fresh queue");
  await screen.findByRole("dialog", { name: "Update Notes" });

  let releaseReview: (() => void) | undefined;
  try {
    act(() => {
      releaseReview = f.installRequests.holdReview();
    });

    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Update Notes" })).toBeNull(),
    );
    expect(capability.getQueue(accepted.id)).toMatchObject({
      status: "failed",
      items: [
        {
          status: "failed",
          error:
            "Another plugin review opened. Close it before confirming this update.",
        },
      ],
    });
    expect(f.installImport).not.toHaveBeenCalled();
  } finally {
    act(() => releaseReview?.());
  }
});

it("keeps an update queued while a claimed install request acquires and releases its review hold", async () => {
  const f = fixture();
  f.mount();
  await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  const capability = f.installRequests.updates;
  const token = capability?.getSnapshot().candidates[0]?.token;
  if (!capability || !token) throw new Error("Expected a fresh update token");

  const request = f.installRequests.request(f.source, {
    id: "example.market",
    name: "Market",
  });
  const requestId = f.installRequests.snapshot()?.id;
  if (requestId === undefined) throw new Error("Expected an install request");
  expect(f.installRequests.claim(requestId)).toBe(true);

  let releaseReview: (() => void) | undefined;
  let accepted: ReturnType<typeof capability.queueUpdates>;
  try {
    act(() => {
      accepted = capability.queueUpdates([token]);
    });
    if (!accepted) throw new Error("Expected an accepted fresh queue");
    expect(capability.getQueue(accepted.id)?.items[0]?.status).toBe("queued");
    expect(screen.queryByRole("button", { name: /^Update$/ })).toBeNull();

    act(() => {
      releaseReview = f.installRequests.holdReview();
      f.installRequests.settle(requestId, "cancelled");
    });
    expect(capability.getQueue(accepted.id)?.items[0]?.status).toBe("queued");
    expect(screen.queryByRole("button", { name: /^Update$/ })).toBeNull();
  } finally {
    act(() => {
      if (f.installRequests.snapshot()?.id === requestId)
        f.installRequests.settle(requestId, "cancelled");
      releaseReview?.();
    });
  }

  await expect(request).resolves.toBe("cancelled");
  if (!accepted) throw new Error("Expected an accepted fresh queue");
  const acceptedQueue = accepted;
  const confirm = await screen.findByRole("button", {
    name: /^Update$/,
  });
  const dialog = confirm.closest<HTMLElement>('[role="dialog"]');
  if (!dialog) throw new Error("Expected the update confirmation dialog");
  expect(capability.getQueue(acceptedQueue.id)?.items[0]?.status).toBe(
    "reviewing",
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  await waitFor(() =>
    expect(capability.getQueue(acceptedQueue.id)?.items[0]?.status).toBe(
      "cancelled",
    ),
  );
});

it.each(["drift", "missing"] as const)(
  "keeps a %s refusal visible, then refreshes the candidate before another review",
  async (kind) => {
    const f = fixture();
    if (kind === "drift") f.freshCandidate.revision = "newer";
    else f.fresh.candidates = [];
    f.mount();
    await screen.findByRole("button", {
      name: "Update Notes. Notes reloads after you confirm.",
    });
    const capability = f.installRequests.updates;
    const token = capability?.getSnapshot().candidates[0]?.token;
    if (!capability || !token) throw new Error("Expected a fresh update token");
    let queue: ReturnType<typeof capability.queueUpdates>;
    act(() => {
      queue = capability.queueUpdates([token]);
    });
    const accepted = queue;
    if (!accepted) throw new Error("Expected an accepted fresh queue");
    const failure =
      kind === "drift"
        ? "The update candidate changed after it was checked. Check for updates again before reviewing it."
        : "The saved folder or repository no longer contains this plugin at its installed path.";
    const review = await screen.findByRole("dialog");
    const refusal = await within(review).findByText(failure, { exact: false });
    expect(refusal).toBeVisible();
    expect(capability.getQueue(accepted.id)?.items[0]?.status).toBe(
      "reviewing",
    );
    expect(f.installImport).not.toHaveBeenCalled();

    f.candidate.revision = "newer";
    f.freshCandidate.revision = "newer";
    f.fresh.candidates = [f.freshCandidate];
    fireEvent.click(within(review).getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(capability.getQueue(accepted.id)?.items[0]?.status).toBe("failed");
      expect(capability.getSnapshot().status).toBe("fresh");
      expect(capability.getSnapshot().candidates[0]?.candidateRevision).toBe(
        "newer",
      );
      expect(capability.getSnapshot().candidates[0]?.token).not.toBe(token);
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Update Notes. Notes reloads after you confirm.",
      }),
    );
    const nextReview = await screen.findByRole("dialog", {
      name: "Update Notes",
    });
    expect(
      await within(nextReview).findByRole("button", { name: "Update" }),
    ).toBeEnabled();
    expect(f.installImport).not.toHaveBeenCalled();
  },
);

it("keeps a queued update retryable after its fresh preview cannot be loaded", async () => {
  const f = fixture();
  f.imports.git.mockRejectedValueOnce(new Error("SSH authentication failed"));
  f.mount();
  await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  const capability = f.installRequests.updates;
  const token = capability?.getSnapshot().candidates[0]?.token;
  if (!capability || !token) throw new Error("Expected a fresh update token");

  let queue: ReturnType<typeof capability.queueUpdates>;
  act(() => {
    queue = capability.queueUpdates([token]);
  });
  const accepted = queue;
  if (!accepted) throw new Error("Expected an accepted fresh queue");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "SSH authentication failed",
  );
  expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  expect(capability.getQueue(accepted.id)?.items[0]?.status).toBe("reviewing");
  expect(f.installImport).not.toHaveBeenCalled();

  f.imports.git.mockResolvedValueOnce(f.fresh);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  const review = await screen.findByRole("dialog", { name: "Update Notes" });
  expect(within(review).getByRole("button", { name: "Update" })).toBeEnabled();
  expect(capability.getQueue(accepted.id)?.items[0]?.status).toBe("reviewing");
  expect(f.installImport).not.toHaveBeenCalled();
  fireEvent.click(within(review).getByRole("button", { name: "Update" }));
  await waitFor(() => expect(f.installImport).toHaveBeenCalledOnce());
  await waitFor(() =>
    expect(capability.getQueue(accepted.id)?.items[0]?.status).toBe(
      "installed",
    ),
  );
});

it("ends a queued review when the host invalidates its action before confirmation", async () => {
  const f = fixture();
  f.mount();
  await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  const capability = f.installRequests.updates;
  const token = capability?.getSnapshot().candidates[0]?.token;
  if (!capability || !token) throw new Error("Expected a fresh update token");

  let queue: ReturnType<typeof capability.queueUpdates>;
  act(() => {
    queue = capability.queueUpdates([token]);
  });
  const accepted = queue;
  if (!accepted) throw new Error("Expected an accepted fresh queue");
  await screen.findByRole("dialog", { name: "Update Notes" });

  f.plugin.revision = "changed before confirmation";
  f.emit({ configuration: f.state().configuration });

  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Update Notes" })).toBeNull(),
  );
  expect(capability.getQueue(accepted.id)).toMatchObject({
    status: "failed",
    items: [
      {
        status: "failed",
        error: "The installed plugin changed after this update was checked.",
      },
    ],
  });
  expect(f.installImport).not.toHaveBeenCalled();
});

it.each(["discovered", "fresh", "publisher"] as const)(
  "requires confirmation when %s data requires review",
  async (kind) => {
    const f = fixture();
    if (kind === "discovered")
      f.candidate.manifest = {
        ...f.plugin.manifest,
        host: { files: true },
      };
    if (kind === "publisher") {
      f.candidate.publisher = "b".repeat(64);
      f.freshCandidate.publisher = "b".repeat(64);
    } else
      f.freshCandidate.manifest = {
        ...f.plugin.manifest,
        host: { files: true },
      };
    f.mount();
    fireEvent.click(
      await screen.findByRole("button", {
        name:
          kind === "fresh"
            ? "Update Notes. Notes reloads after you confirm."
            : "Review permissions to update Notes",
      }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Update Notes" });
    const confirm = await within(dialog).findByRole("button", {
      name: "Update",
    });
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(f.installImport).not.toHaveBeenCalled();
    if (kind === "publisher")
      expect(
        within(dialog).getByText(/Previous publisher: Unsigned/),
      ).toBeVisible();
    else
      expect(within(dialog).getByText("Read your files (added)")).toBeVisible();
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(f.installImport).toHaveBeenCalledExactlyOnceWith(
        "immutable-preview",
        ".",
      ),
    );
  },
);

it("keeps dismissed updates in the Plugins menu and cancellation leaves the plugin running", async () => {
  const f = fixture();
  f.freshCandidate.manifest = {
    ...f.plugin.manifest,
    host: { files: true },
  };
  f.mount();
  await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  fireEvent.click(screen.getByRole("button", { name: "Dismiss Notes update" }));
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: /^Update Notes\b/ }),
    ).toBeNull(),
  );
  fireEvent.click(screen.getByRole("button", { name: "Profile" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /Plugins/ }));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Update Notes" }),
  );
  const dialog = await screen.findByRole("dialog", { name: "Update Notes" });
  await waitFor(() =>
    expect(
      within(dialog).getByRole("button", { name: "Update" }),
    ).toBeEnabled(),
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(f.installImport).not.toHaveBeenCalled();
  expect(f.manager.change).not.toHaveBeenCalled();
});

it("can cancel while a fresh preview loads, then discards the late preview", async () => {
  const f = fixture();
  let resolve!: (preview: ImportPreview) => void;
  f.imports.git.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  f.mount();
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Update Notes. Notes reloads after you confirm.",
    }),
  );
  await waitFor(() => expect(f.imports.git).toHaveBeenCalledOnce());
  try {
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  } finally {
    await act(async () => {
      resolve(f.fresh);
    });
  }
  await waitFor(() =>
    expect(f.imports.discard).toHaveBeenCalledWith("immutable-preview"),
  );
  expect(f.installImport).not.toHaveBeenCalled();
  expect(f.manager.change).not.toHaveBeenCalled();
});

it("shows an install failure in the review and permits a retry", async () => {
  const f = fixture();
  f.installImport.mockResolvedValueOnce(false);
  f.mount();
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Update Notes. Notes reloads after you confirm.",
    }),
  );
  const review = await screen.findByRole("dialog", { name: "Update Notes" });
  fireEvent.click(within(review).getByRole("button", { name: "Update" }));
  const error = await screen.findByRole("alert");
  expect(error).toHaveTextContent("Plugin installation wasn’t confirmed");
  const dialog = screen.getByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Back" }));
  fireEvent.click(
    await within(dialog).findByRole("button", { name: "Update" }),
  );
  await waitFor(() => expect(f.installImport).toHaveBeenCalledTimes(2));
});

it("offers activation retry and the existing rollback confirmation outside Settings", async () => {
  const f = fixture();
  f.mount();
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Update Notes. Notes reloads after you confirm.",
    }),
  );
  const review = await screen.findByRole("dialog", { name: "Update Notes" });
  fireEvent.click(within(review).getByRole("button", { name: "Update" }));
  await waitFor(() => expect(f.installImport).toHaveBeenCalledOnce());
  await act(async () => {
    f.emit({
      activation: {
        "example.notes": {
          revision: "old",
          status: "failed",
          error: "Activation failed",
        },
      },
    });
  });
  fireEvent.click(
    await screen.findByRole("button", { name: "Retry activation" }),
  );
  expect(f.manager.retryPlugin).toHaveBeenCalledWith("example.notes");
  fireEvent.click(
    screen.getByRole("button", { name: "Plugin recovery actions" }),
  );
  fireEvent.click(await screen.findByRole("menuitem", { name: "Roll back" }));
  const dialog = await screen.findByRole("alertdialog", {
    name: "Roll back Notes?",
  });
  expect(f.manager.change).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(f.manager.change).not.toHaveBeenCalled();
});

it.each([true, false])(
  "preserves the managed pin and refuses a mismatched preview (matches: %s)",
  async (matches) => {
    const f = fixture();
    const configuration = f.state().configuration;
    if (configuration.status !== "ready") throw new Error("Expected catalog");
    f.emit({
      configuration: {
        ...configuration,
        managed: {
          status: "ready",
          path: "policy",
          source: "Example",
          problems: [],
          plugins: [
            {
              id: f.plugin.manifest.id,
              ...f.source,
              commit: "a".repeat(40),
              state: "outdated",
            },
          ],
        },
      },
    });
    if (!matches) f.fresh.commit = "b".repeat(40);
    f.mount();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Update Notes. Notes reloads after you confirm.",
      }),
    );
    await waitFor(() =>
      expect(f.imports.git).toHaveBeenCalledWith(
        f.source.repository,
        "main",
        undefined,
        { commit: "a".repeat(40) },
      ),
    );
    if (matches) {
      const dialog = await screen.findByRole("dialog", {
        name: "Update Notes",
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "Update" }));
      await waitFor(() => expect(f.installImport).toHaveBeenCalledOnce());
    } else {
      expect(
        await screen.findByText(/not at the commit that was requested/),
      ).toBeVisible();
      expect(f.installImport).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    }
  },
);

it("retires a pending preview when the saved source changes", async () => {
  const f = fixture();
  let resolve!: (preview: ImportPreview) => void;
  f.imports.git.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  f.mount();
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Update Notes. Notes reloads after you confirm.",
    }),
  );
  await waitFor(() => expect(f.imports.git).toHaveBeenCalledOnce());
  try {
    const configuration = f.state().configuration;
    if (configuration.status !== "ready") throw new Error("Expected catalog");
    act(() =>
      f.emit({
        configuration: {
          ...configuration,
          catalog: {
            ...configuration.catalog,
            plugins: [
              {
                ...f.plugin,
                updateSource: { ...f.source, reference: "other" },
              },
            ],
          },
        },
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  } finally {
    await act(async () => {
      resolve(f.fresh);
    });
  }
  expect(f.installImport).not.toHaveBeenCalled();
  expect(f.imports.discard).toHaveBeenCalledWith("immutable-preview");
});

it("requires review when a fresh update removes a process artifact constraint", async () => {
  const f = fixture();
  const process = { id: "worker", program: "worker", args: [] };
  f.plugin.manifest = {
    ...f.plugin.manifest,
    host: {
      processes: [
        {
          ...process,
          artifact: { path: "bin/worker", sha256: "a".repeat(64) },
        },
      ],
    },
  };
  f.candidate.manifest = f.plugin.manifest;
  f.freshCandidate.manifest = {
    ...f.plugin.manifest,
    host: { processes: [process] },
  };
  f.mount();
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Update Notes. Notes reloads after you confirm.",
    }),
  );
  const dialog = await screen.findByRole("dialog", { name: "Update Notes" });
  const confirm = await within(dialog).findByRole("button", { name: "Update" });
  await waitFor(() => expect(confirm).toBeEnabled());
  expect(f.installImport).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: /Start worker/ }));
  await waitFor(() =>
    expect(within(dialog).getByText("bin/worker")).toBeVisible(),
  );
  fireEvent.click(confirm);
  await waitFor(() => expect(f.installImport).toHaveBeenCalledOnce());
});

it.each(["unchanged", "failed"])(
  "shares a notification review's fresh %s result with Manage plugins",
  async (outcome) => {
    const f = fixture();
    f.freshCandidate.revision = f.plugin.revision;
    if (outcome === "failed")
      f.imports.git.mockRejectedValueOnce(new Error("source unavailable"));
    f.mount();
    await screen.findByRole("button", {
      name: "Update Notes. Notes reloads after you confirm.",
    });
    const checks = sharedPluginUpdateChecks(f.manager.imports);
    expect(pluginUpdateAvailable(checks.snapshot(), f.plugin)).toBe(true);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Update Notes. Notes reloads after you confirm.",
      }),
    );
    await waitFor(() =>
      expect(pluginUpdateAvailable(checks.snapshot(), f.plugin)).toBe(false),
    );
    expect(f.installImport).not.toHaveBeenCalled();
  },
);

const OFFLINE =
  "Git could not read this repository: fatal: unable to access 'https://example.com/plugins.git/': Could not resolve host: example.com";
const noticeTitle = (name: string) => `Couldn’t check ${name} for updates`;

it("keeps a background check’s failure on its plugin’s row, with Git’s text behind Details", async () => {
  const f = fixture();
  f.imports.checkGit.mockRejectedValue(OFFLINE);
  f.mount();
  const status = await screen.findByText("Couldn’t check for updates.");
  await waitFor(() => expect(f.imports.checkGit).toHaveBeenCalledOnce());
  // Nothing interrupts: no notice, and the Plugins menu has no entry for it.
  expect(screen.queryByText(noticeTitle("Notes"))).toBeNull();
  expect(screen.queryByText(/Cannot check/)).toBeNull();
  const row = status.parentElement?.parentElement;
  if (!row) throw new Error("Expected the row status");
  const details = row.querySelector("details");
  expect(details).not.toHaveAttribute("open");
  fireEvent.click(within(row).getByText("Details"));
  expect(details).toHaveAttribute("open");
  expect(details).toHaveTextContent(OFFLINE);
  fireEvent.click(screen.getByRole("button", { name: "Profile" }));
  expect(
    await screen.findByRole("menuitem", { name: "Plugins" }),
  ).not.toHaveAttribute("aria-haspopup");
});

function holdCheck(f: ReturnType<typeof fixture>) {
  let settle!: {
    finish(preview: ImportPreview): void;
    fail(error: string): void;
  };
  f.imports.checkGit.mockImplementationOnce(
    () =>
      new Promise((resolve, reject) => {
        settle = { finish: resolve, fail: reject };
      }),
  );
  return () => settle;
}

it("refuses confirmation during discovery without turning a dismissed review into a failure", async () => {
  const f = fixture();
  f.mount();
  await screen.findByRole("button", {
    name: "Update Notes. Notes reloads after you confirm.",
  });
  const capability = f.installRequests.updates;
  const token = capability?.getSnapshot().candidates[0]?.token;
  if (!capability || !token) throw new Error("Expected a retained candidate");
  let queue: ReturnType<typeof capability.queueUpdates>;
  act(() => {
    queue = capability.queueUpdates([token]);
  });
  const accepted = queue;
  if (!accepted) throw new Error("Expected an admitted queue");
  const review = await screen.findByRole("dialog", { name: "Update Notes" });
  const confirm = await within(review).findByRole("button", { name: "Update" });
  const held = holdCheck(f);
  let refresh: ReturnType<typeof capability.refresh> | undefined;
  await act(async () => {
    refresh = capability.refresh();
  });
  try {
    await waitFor(() => expect(f.imports.checkGit).toHaveBeenCalledTimes(2));
    fireEvent.click(confirm);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Checking for updates. Try again when the check finishes.",
    );
    expect(f.installImport).not.toHaveBeenCalled();
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }),
    );
    await waitFor(() =>
      expect(capability.getQueue(accepted.id)?.status).toBe("cancelled"),
    );
  } finally {
    await act(async () => {
      held().finish(f.discovered);
      await refresh;
    });
  }
});

it("clears the row while Check again runs, and returns a failure to the row without a notice", async () => {
  const f = fixture();
  f.imports.checkGit.mockRejectedValueOnce(OFFLINE);
  const held = holdCheck(f);
  f.mount();
  const again = await screen.findByRole("button", { name: "Check again" });
  again.focus();
  fireEvent.click(again);
  // The failure leaves at once; the row reads as it does during any check.
  expect(screen.queryByText("Couldn’t check for updates.")).toBeNull();
  expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
  expect(
    screen.getByRole("button", { name: "View Notes details" }),
  ).toHaveFocus();
  await waitFor(() => expect(f.imports.checkGit).toHaveBeenCalledTimes(2));
  expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
  await act(async () => held().fail(OFFLINE));
  const status = await screen.findByRole("alert");
  expect(status).toHaveTextContent("Couldn’t check for updates.");
  expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
  expect(screen.getByText("Details").closest("details")).toHaveTextContent(
    OFFLINE,
  );
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  expect(screen.queryByText(noticeTitle("Notes"))).toBeNull();
  expect(screen.queryByText(/Check your connection/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(f.installImport).not.toHaveBeenCalled();
});

it("keeps the row clear and focus on the plugin when Check again succeeds", async () => {
  const f = fixture();
  f.candidate.revision = f.plugin.revision;
  f.imports.checkGit.mockRejectedValueOnce(OFFLINE);
  const held = holdCheck(f);
  f.mount();
  fireEvent.click(await screen.findByRole("button", { name: "Check again" }));
  await waitFor(() => expect(f.imports.checkGit).toHaveBeenCalledTimes(2));
  await act(async () => held().finish(f.discovered));
  await waitFor(() =>
    expect(document.querySelector('[aria-busy="true"]')).toBeNull(),
  );
  expect(screen.queryByText("Couldn’t check for updates.")).toBeNull();
  expect(
    screen.getByRole("button", { name: "View Notes details" }),
  ).toHaveFocus();
  expect(screen.queryByText(noticeTitle("Notes"))).toBeNull();
});

it("doesn’t announce the hourly check’s failure after Check again succeeded", async () => {
  vi.useFakeTimers();
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");
  const f = fixture();
  f.candidate.revision = f.plugin.revision;
  f.imports.checkGit.mockRejectedValueOnce(OFFLINE);
  const held = holdCheck(f);
  const view = f.mount();
  try {
    await act(() => vi.advanceTimersByTimeAsync(0));
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(f.imports.checkGit).toHaveBeenCalledTimes(2);
    await act(async () => held().finish(f.discovered));
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    expect(screen.queryByText("Couldn’t check for updates.")).toBeNull();
    f.imports.checkGit.mockRejectedValueOnce(OFFLINE);
    await act(() => vi.advanceTimersByTimeAsync(3_600_000));
    expect(f.imports.checkGit).toHaveBeenCalledTimes(3);
    expect(screen.getByText("Couldn’t check for updates.")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    view.unmount();
    visibility.mockRestore();
  }
});

it.each([
  [
    "Git could not read this repository: remote: Repository not found.\nfatal: repository 'https://example.com/plugins.git/' not found",
    "Git couldn’t find this plugin’s repository. It may have moved, been removed, or need access you don’t have.",
  ],
  [
    "Git could not read this repository: fatal: could not read Username for 'https://example.com': terminal prompts disabled",
    "Git needs a sign-in for this repository that Buzz couldn’t provide.",
  ],
])(
  "adds a hint for a Git cause Buzz recognizes and keeps Check again, since access can return (%#)",
  async (error, cause) => {
    const f = fixture();
    f.candidate.revision = f.plugin.revision;
    f.imports.checkGit.mockRejectedValueOnce(OFFLINE);
    f.imports.checkGit.mockRejectedValueOnce(error);
    f.mount();
    fireEvent.click(await screen.findByRole("button", { name: "Check again" }));
    expect(
      await screen.findByText(`Couldn’t check for updates. ${cause}`),
    ).toBeVisible();
    expect(screen.getAllByText(cause, { exact: false })).toHaveLength(1);
    expect(screen.queryByText(noticeTitle("Notes"))).toBeNull();
    fireEvent.click(screen.getByText("Details"));
    expect(screen.getByText("Details").closest("details")).toHaveTextContent(
      error.replace(/\s+/g, " "),
    );
    // Access restored, Check again clears the hint.
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(f.imports.checkGit).toHaveBeenCalledTimes(3));
    await waitFor(() =>
      expect(screen.queryByText(/Couldn’t check for updates/)).toBeNull(),
    );
  },
);

it("keeps Check again and the generic sentence when an authorized HTTPS check is refused, as for an expired token", async () => {
  const f = fixture();
  const refused =
    "Git could not read this repository: remote: Invalid username or token.\nfatal: Authentication failed for 'https://example.com/plugins.git/'";
  f.imports.checkGit.mockRejectedValueOnce(OFFLINE);
  f.imports.checkGit.mockRejectedValue(refused);
  f.mount();
  fireEvent.click(await screen.findByRole("button", { name: "Check again" }));
  await waitFor(() => expect(f.imports.checkGit).toHaveBeenCalledTimes(2));
  expect(
    await screen.findByRole("button", { name: "Check again" }),
  ).toBeVisible();
  expect(screen.getByText("Couldn’t check for updates.")).toBeVisible();
  expect(screen.getByText("Details").closest("details")).toHaveTextContent(
    "Authentication failed",
  );
  expect(screen.queryByText(noticeTitle("Notes"))).toBeNull();
  expect(screen.queryByText(/Git needs a sign-in/)).toBeNull();
});

it("opens an offline explicit-check notification on its first click without another discovery", async () => {
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  try {
    const f = fixture();
    f.mount();
    await act(async () => {
      await sharedPluginUpdateChecks(f.manager.imports).check(f.plugin);
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Update Notes. Notes reloads after you confirm.",
      }),
    );
    const review = await screen.findByRole("dialog", { name: "Update Notes" });
    expect(
      await within(review).findByRole("button", { name: "Update" }),
    ).toBeEnabled();
    expect(f.imports.checkGit).toHaveBeenCalledOnce();
    expect(f.imports.git).toHaveBeenCalledOnce();
    expect(f.installImport).not.toHaveBeenCalled();
  } finally {
    online.mockRestore();
  }
});

it("doesn’t check in the background while offline, and checks when the connection returns", async () => {
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  try {
    const f = fixture();
    f.mount();
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(f.imports.checkGit).not.toHaveBeenCalled();
    expect(screen.queryByText("Couldn’t check for updates.")).toBeNull();
    online.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(f.imports.checkGit).toHaveBeenCalledOnce();
    expect(
      await screen.findByRole("button", {
        name: "Update Notes. Notes reloads after you confirm.",
      }),
    ).toBeVisible();
  } finally {
    online.mockRestore();
  }
});

it("checks once when the connection returns to a launch that was offline and Git still fails", async () => {
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  try {
    const f = fixture();
    f.imports.checkGit.mockRejectedValue(OFFLINE);
    f.mount();
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(f.imports.checkGit).not.toHaveBeenCalled();
    online.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(
      await screen.findByText("Couldn’t check for updates."),
    ).toBeVisible();
    // The connection's return started this check, so its failure doesn't
    // force another; the row waits for the next trigger.
    expect(f.imports.checkGit).toHaveBeenCalledOnce();
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(f.imports.checkGit).toHaveBeenCalledTimes(2));
  } finally {
    online.mockRestore();
  }
});

it("checks again when the connection returns after it dropped during a check", async () => {
  const f = fixture();
  f.candidate.revision = f.plugin.revision;
  f.imports.checkGit.mockRejectedValueOnce(OFFLINE);
  f.mount();
  expect(await screen.findByText("Couldn’t check for updates.")).toBeVisible();
  // Within the hour, other triggers stay throttled.
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(f.imports.checkGit).toHaveBeenCalledOnce();
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  await waitFor(() => expect(f.imports.checkGit).toHaveBeenCalledTimes(2));
  await waitFor(() =>
    expect(screen.queryByText("Couldn’t check for updates.")).toBeNull(),
  );
  expect(screen.queryByText(noticeTitle("Notes"))).toBeNull();
  // With nothing failed, the connection's return is throttled too.
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  expect(f.imports.checkGit).toHaveBeenCalledTimes(2);
});

it("checks again when the connection returns before the check it dropped has failed", async () => {
  const f = fixture();
  f.candidate.revision = f.plugin.revision;
  const held = holdCheck(f);
  f.mount();
  await waitFor(() => expect(f.imports.checkGit).toHaveBeenCalledOnce());
  // Nothing has failed yet, so the connection's return has nothing to force.
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  expect(f.imports.checkGit).toHaveBeenCalledOnce();
  await act(async () => held().fail(OFFLINE));
  await waitFor(() => expect(f.imports.checkGit).toHaveBeenCalledTimes(2));
  await waitFor(() =>
    expect(screen.queryByText("Couldn’t check for updates.")).toBeNull(),
  );
  // The intent was spent on that check.
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(f.imports.checkGit).toHaveBeenCalledTimes(2);
});

it.each([true, false])(
  "retries a hidden reconnect only when visible and online (still connected=%s)",
  async (stillConnected) => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    try {
      const f = fixture();
      f.candidate.revision = f.plugin.revision;
      f.imports.checkGit.mockRejectedValueOnce(OFFLINE);
      f.mount();
      expect(
        await screen.findByText("Couldn’t check for updates."),
      ).toBeVisible();
      visibility.mockReturnValue("hidden");
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      expect(f.imports.checkGit).toHaveBeenCalledOnce();
      online.mockReturnValue(stillConnected);
      visibility.mockReturnValue("visible");
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      if (!stillConnected) {
        expect(f.imports.checkGit).toHaveBeenCalledOnce();
        expect(screen.getByText("Couldn’t check for updates.")).toBeVisible();
        online.mockReturnValue(true);
        await act(async () => {
          window.dispatchEvent(new Event("online"));
        });
      }
      await waitFor(() => expect(f.imports.checkGit).toHaveBeenCalledTimes(2));
      await waitFor(() =>
        expect(screen.queryByText("Couldn’t check for updates.")).toBeNull(),
      );
    } finally {
      visibility.mockRestore();
      online.mockRestore();
    }
  },
);

it("discovers saved-folder updates on its hourly cadence while offline without reading Git", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(0);
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  try {
    const f = fixture();
    const configuration = f.state().configuration;
    if (configuration.status !== "ready") throw new Error("Expected catalog");
    const folder = {
      ...f.plugin,
      manifest: { ...f.plugin.manifest, id: "example.folder" },
      updateSource: { root: "/plugins/folder", path: "." },
    };
    const checkFolder = vi.fn(async () => ({ revision: "folder-new" }));
    Object.assign(f.imports, { checkFolder });
    f.emit({
      configuration: {
        ...configuration,
        catalog: { ...configuration.catalog, plugins: [f.plugin, folder] },
      },
    });
    f.mount();
    await waitFor(() =>
      expect(
        pluginUpdateAvailable(
          sharedPluginUpdateChecks(f.manager.imports).snapshot(),
          folder,
        ),
      ).toBe(true),
    );
    expect(checkFolder).toHaveBeenCalledExactlyOnceWith(folder.manifest.id);
    expect(f.imports.checkGit).not.toHaveBeenCalled();
    vi.setSystemTime(3_600_000);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(checkFolder).toHaveBeenCalledTimes(2);
    expect(f.imports.checkGit).not.toHaveBeenCalled();
    online.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(f.imports.checkGit).toHaveBeenCalledOnce();
    expect(checkFolder).toHaveBeenCalledTimes(2);
  } finally {
    online.mockRestore();
  }
});

it("lets an explicit Check again try Git even when the browser reports offline", async () => {
  const f = fixture();
  f.imports.checkGit.mockRejectedValueOnce(OFFLINE);
  f.mount();
  const again = await screen.findByRole("button", { name: "Check again" });
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  try {
    fireEvent.click(again);
    await waitFor(() => expect(f.imports.checkGit).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByText("Couldn’t check for updates.")).toBeNull(),
    );
  } finally {
    online.mockRestore();
  }
});

it("keeps the folder cadence running while background Git is pending", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const configuration = f.state().configuration;
  if (configuration.status !== "ready") throw new Error("Expected catalog");
  const folder = {
    ...f.plugin,
    manifest: { ...f.plugin.manifest, id: "example.folder" },
    updateSource: { root: "/plugins/folder", path: "." },
  };
  const checkFolder = vi.fn(async () => ({ revision: "folder-new" }));
  Object.assign(f.imports, { checkFolder });
  f.emit({
    configuration: {
      ...configuration,
      catalog: { ...configuration.catalog, plugins: [f.plugin, folder] },
    },
  });
  let release!: () => void;
  f.imports.checkGit.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve(f.discovered);
      }),
  );
  f.mount();
  try {
    await act(async () => {});
    expect(f.imports.checkGit).toHaveBeenCalledOnce();
    expect(checkFolder).toHaveBeenCalledOnce();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_600_000);
    });
    expect(checkFolder).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_600_000);
    });
    expect(checkFolder).toHaveBeenCalledTimes(3);
    expect(f.imports.checkGit).toHaveBeenCalledOnce();
  } finally {
    await act(async () => release());
  }
});

it("notes once what the policy installed or updated automatically", async () => {
  const f = fixture();
  const configuration = f.state().configuration;
  if (configuration.status !== "ready") throw new Error("Expected catalog");
  const managed = (
    automatic: {
      id: string;
      name: string;
      revision: string;
      action: "installed" | "updated";
    }[],
  ) =>
    f.emit({
      configuration: {
        ...configuration,
        managed: {
          status: "ready",
          path: "policy",
          source: "Example Org",
          problems: [],
          plugins: [],
          automatic,
        },
      },
    });
  managed([
    { id: "example.tasks", name: "Tasks", revision: "r1", action: "installed" },
  ]);
  f.mount();
  expect(await screen.findByText("Example Org installed Tasks")).toBeVisible();
  fireEvent.click(
    screen.getByRole("button", { name: "Dismiss automatic plugin changes" }),
  );
  await waitFor(() =>
    expect(screen.queryByText("Example Org installed Tasks")).toBeNull(),
  );
  act(() =>
    managed([
      {
        id: "example.tasks",
        name: "Tasks",
        revision: "r1",
        action: "installed",
      },
      { id: "example.notes", name: "Notes", revision: "r2", action: "updated" },
    ]),
  );
  expect(await screen.findByText("Example Org updated Notes")).toBeVisible();
  fireEvent.click(
    screen.getByRole("button", { name: "Dismiss automatic plugin changes" }),
  );
  act(() =>
    managed([
      { id: "example.a", name: "A", revision: "r1", action: "installed" },
      { id: "example.b", name: "B", revision: "r1", action: "updated" },
    ]),
  );
  expect(
    await screen.findByText("Example Org installed or updated 2 plugins"),
  ).toBeVisible();
  expect(screen.getByText("A, B")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Manage plugins" }));
  expect(f.navigation.open).toHaveBeenCalledWith({
    version: 1,
    kind: "settings",
    section: "plugins",
  });
});
