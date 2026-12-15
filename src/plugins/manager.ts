import { createPluginStorage, type PluginStorage } from "./storage";
import * as React from "react";
import { PluginRuntime } from "./runtime";
import type { Context } from "@deepseek-ai/cordis";
import type { PluginManifest, PluginModule } from "./api";
import { createModuleLoader } from "./modules";
import { withTimeout } from "./timeout";
import { createPluginRequests } from "./requests";
import { providePluginManagement } from "./review-access";
import { bindPluginInstallation } from "./installation-status";
import type {
  StorageResult,
  ConfigurationState,
  ManagementAction,
  PluginInfo,
} from "./types";

export function canRetryPlugin(
  plugin: PluginInfo | undefined,
  activation: ReturnType<PluginRuntime["snapshot"]>[string] | undefined,
  externalPluginsPaused: boolean,
) {
  return (
    !!plugin?.enabled &&
    !plugin.error &&
    !(externalPluginsPaused && plugin.source === "external") &&
    activation?.status === "failed" &&
    activation.revision === plugin.revision
  );
}

/** Whether plugin `id` is installed and turned on. Unknown while the
 * configuration loads or needs recovery. */
export function pluginEnabled(configuration: ConfigurationState, id: string) {
  return (
    configuration.status === "ready" &&
    configuration.catalog.plugins.some(
      (plugin) =>
        plugin.manifest.id === id &&
        plugin.enabled &&
        !(configuration.externalPluginsPaused && plugin.source === "external"),
    )
  );
}

export type BundledPlugin = {
  manifest: PluginManifest;
  module?: PluginModule;
  load?: () => Promise<PluginModule>;
  enabledByDefault?: boolean;
};

/** What a plugin protects, and how to release it before the plugin goes. */
export type RemovalProtection = {
  protects(id: string): Promise<string[]>;
  release(id: string): Promise<void>;
};

// One configuration observer drives activation, whether or not Settings is mounted.
export function createPluginManager(
  ctx: Context,
  {
    bundled,
    builtIn = [],
    storage = createPluginStorage(() =>
      bundled.map(({ manifest, enabledByDefault = true }) => ({
        manifest,
        source: "bundled",
        enabled: enabledByDefault,
        revision: "bundled",
        previous: null,
        reloadable: false,
        error: null,
      })),
    ),
  }: {
    bundled: readonly BundledPlugin[];
    /** Host-owned contributions, independent of optional-plugin storage. */
    builtIn?: readonly BundledPlugin[];
    storage?: PluginStorage | undefined;
  },
) {
  ctx.provide("react", React);
  const builtInPlugins: PluginInfo[] = builtIn.map(({ manifest }) => ({
    manifest,
    source: "bundled",
    enabled: true,
    revision: "bundled",
    previous: null,
    reloadable: false,
    error: null,
  }));
  const builtInIds = new Set(builtIn.map(({ manifest }) => manifest.id));
  const hostOwned: readonly PluginManifest[] = builtIn.map(
    ({ manifest }) => manifest,
  );
  let configuration: ConfigurationState = { status: "loading" };
  const lazyBundledIds = new Set(
    [...bundled, ...builtIn]
      .filter(({ module, load }) => !module && !!load)
      .map(({ manifest }) => manifest.id),
  );
  const loadedBundled = new Set<string>();
  const loadModule = createModuleLoader(
    Object.fromEntries(
      [...bundled, ...builtIn].flatMap(({ manifest, module, load }) => {
        const source = module ?? load;
        return source ? [[manifest.id, source] as const] : [];
      }),
    ),
    storage.readModule,
  );
  let preloading = false;
  let pendingKey: string | null = null;
  let reconcileSeq = 0;
  const runtime = new PluginRuntime(
    ctx,
    loadModule,
    undefined,
    // Reading, preloading enabled lazy chunks, or retrying a read that failed:
    // recovery the user must act on is settled.
    () =>
      configuration.status === "loading" ||
      preloading ||
      (configuration.status === "recovery" && !configuration.canReset),
  );
  let busy = false;
  let catalogPending = false;
  let error: string | null = null;
  let refreshError: string | null = null;
  let closed = false;
  let changes = 0;
  let timer: ReturnType<typeof setTimeout>;
  const listeners = new Set<() => void>();
  const read = () => ({
    configuration,
    /** Manifests of the host-owned features, which have no catalog entry. */
    hostOwned,
    activation: runtime.snapshot(),
    busy,
    error,
    refreshError,
  });
  let snapshot = read();
  const unbindInstallation = bindPluginInstallation(ctx, () => snapshot);
  const publish = () => {
    if (closed) return;
    snapshot = read();
    for (const listener of listeners) listener();
  };
  const unsubscribe = runtime.subscribe(publish);

  function accept(next: StorageResult) {
    const nextKey = JSON.stringify(next);
    if (nextKey === pendingKey && !refreshError) return;
    if (nextKey === JSON.stringify(configuration) && !refreshError) {
      if (preloading) {
        ++reconcileSeq;
        pendingKey = null;
        preloading = false;
        publish();
      }
      return;
    }
    const desired = desiredPlugins(next);
    const pendingLazy = desired.filter(
      (plugin) =>
        plugin.source === "bundled" &&
        lazyBundledIds.has(plugin.manifest.id) &&
        !loadedBundled.has(plugin.manifest.id),
    );
    const seq = ++reconcileSeq;
    if (!pendingLazy.length) {
      pendingKey = null;
      preloading = false;
      configuration = next;
      refreshError = null;
      runtime.reconcile(desired);
      publish();
      return;
    }
    pendingKey = nextKey;
    preloading = true;
    // Load enabled lazy bundled chunks in parallel before committing
    // configuration and reconciling activation so contributions register in
    // catalog order and readers never see ready configuration without activations.
    void Promise.allSettled(
      pendingLazy.map((plugin) =>
        withTimeout(
          loadModule(plugin),
          "Plugin loading timed out",
          10_000,
        ).then(() => {
          loadedBundled.add(plugin.manifest.id);
        }),
      ),
    ).then(() => {
      if (closed || seq !== reconcileSeq) return;
      pendingKey = null;
      preloading = false;
      configuration = next;
      refreshError = null;
      runtime.reconcile(desiredPlugins());
      publish();
    });
  }
  function desiredPlugins(current: ConfigurationState = configuration) {
    const optional =
      current.status === "ready"
        ? current.catalog.plugins.filter(
            (plugin) =>
              plugin.enabled &&
              !plugin.error &&
              !builtInIds.has(plugin.manifest.id) &&
              !(current.externalPluginsPaused && plugin.source === "external"),
          )
        : [];
    return [...builtInPlugins, ...optional];
  }
  async function getCatalog() {
    if (catalogPending)
      throw new Error("Plugin catalog read is still in progress");
    catalogPending = true;
    try {
      return await storage.getCatalog(inUse?.());
    } finally {
      catalogPending = false;
    }
  }
  async function refresh() {
    const before = changes;
    try {
      if (busy || catalogPending) return;
      const next = await withTimeout(
        getCatalog(),
        "Plugin storage did not respond within 10 seconds",
      );
      if (!closed && before === changes) accept(next);
    } catch (reason) {
      if (!closed && before === changes) {
        if (configuration.status === "ready") {
          refreshError = String(reason);
          publish();
        } else
          accept({
            status: "recovery",
            reason: String(reason),
            canReset: false,
          });
      }
    } finally {
      if (!closed) timer = setTimeout(() => void refresh(), 1000);
    }
  }
  async function update(
    operation: () => Promise<StorageResult>,
    timeoutMs = 10_000,
    waitForSettlement = false,
  ) {
    if (busy || closed) return false;
    busy = true;
    changes++;
    error = null;
    publish();
    // Ordinary edits may end the caller's wait, never the underlying native operation.
    let settled = false;
    const pending = (async () => {
      try {
        return await operation();
      } finally {
        settled = true;
      }
    })();
    const finish = () => {
      changes++;
      busy = false;
      publish();
    };
    try {
      let next: StorageResult;
      try {
        next = await withTimeout(
          pending,
          `Plugin storage did not respond within ${timeoutMs / 1000} seconds`,
          timeoutMs,
        );
      } catch (reason) {
        if (!waitForSettlement || settled) throw reason;
        if (!closed) {
          error = String(reason);
          publish();
        }
        // Import reviews own a confirmed operation until native actually settles.
        next = await pending;
      }
      if (!closed) {
        error = null;
        accept(next);
      }
      return !closed;
    } catch (reason) {
      if (!closed) {
        error = String(reason);
        publish();
      }
      return false;
    } finally {
      if (settled) finish();
      else void pending.then(finish, finish);
    }
  }
  // Set by agents: what each plugin protects, released before it's deleted.
  let protection: RemovalProtection | undefined;
  let inUse: (() => readonly string[]) | undefined;
  const change = async (action: ManagementAction, id: string) => {
    if (action === "remove" && protection && !busy && !closed) {
      // Holds busy so no other edit starts between the release and the delete;
      // the release can take longer than update's timeout.
      busy = true;
      changes++;
      error = null;
      publish();
      try {
        await protection.release(id);
      } catch (reason) {
        error = `Plugin not deleted: ${reason instanceof Error ? reason.message : String(reason)}`;
        return false;
      } finally {
        busy = false;
        changes++;
        publish();
      }
    }
    return update(() => storage.changePlugin(action, id));
  };
  const requests = createPluginRequests({
    catalog: () =>
      configuration.status === "ready" ? configuration.catalog : undefined,
    imports: storage.imports,
    change,
    error: () => error,
    managed: () =>
      configuration.status === "ready" ? configuration.managed : undefined,
  });
  ctx.provide("pluginRequests", requests);
  runtime.reconcile(desiredPlugins());
  void refresh();
  const manager = {
    snapshot: () => snapshot,
    /** Read storage afresh without using or replacing the UI's last usable catalog. */
    async readCurrentConfiguration(): Promise<StorageResult | undefined> {
      if (busy || closed || catalogPending) return;
      const before = changes;
      const next = await withTimeout(
        getCatalog(),
        "Plugin storage did not respond within 10 seconds",
      ).catch(() => undefined);
      if (!closed && before === changes) return next;
    },
    startup: () => configuration.status,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    imports: storage.imports,
    installImport: (token: string, path: string) =>
      update(
        () => {
          if (!storage.imports)
            throw new Error("Plugin imports require the desktop app");
          return storage.imports.install(token, path);
        },
        10_000,
        true,
      ),
    change,
    /** Names what plugin `id` protects, for its delete confirmation. */
    protects: async (id: string) => (await protection?.protects(id)) ?? [],
    /** Releases what a plugin protects before each delete; a failed release
     * leaves the plugin installed. */
    protectRemoval(guard: RemovalProtection) {
      protection = guard;
      return () => {
        if (protection === guard) protection = undefined;
      };
    },
    /** Names the plugins with running work, which an update with no review leaves
     * until it ends, since replacing a plugin stops its work. */
    holdUpdates(read: () => readonly string[]) {
      inUse = read;
      return () => {
        if (inUse === read) inUse = undefined;
      };
    },
    requests,
    reload: (id: string) => update(() => storage.reloadPlugin(id), 120_000),
    retryPlugin: (id: string) => {
      if (closed || busy) return false;
      const desired = desiredPlugins();
      const plugin = desired.find((item) => item.manifest.id === id);
      const activation = runtime.snapshot()[id];
      if (!canRetryPlugin(plugin, activation, false)) return false;
      runtime.reconcile(desired, id);
      return true;
    },
    retry: () => update(getCatalog),
    // The native fetch gives up after 30 seconds.
    refreshManaged: () => update(storage.refreshManaged ?? getCatalog, 45_000),
    recover: () => update(storage.recoverSettings),
    dismissError: () => {
      error = null;
      publish();
    },
    async dispose() {
      closed = true;
      unbindInstallation();
      clearTimeout(timer);
      unsubscribe();
      listeners.clear();
      await runtime.dispose();
    },
  };
  providePluginManagement(ctx, manager);
  return manager;
}
export type PluginManager = ReturnType<typeof createPluginManager>;
