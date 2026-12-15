import type { Context } from "@deepseek-ai/cordis";
import { vi } from "vitest";
import { PluginRuntime } from "../../plugins/runtime";
import type { PluginInfo } from "../../plugins/types";

export const pluginInfo = (id: string, revision = "one"): PluginInfo => ({
  manifest: { id, name: id, apiVersion: 1 },
  enabled: true,
  source: "external",
  revision,
  previous: null,
  reloadable: true,
  error: null,
});

/**
 * Runs one plugin through the real runtime, so tests see the same activity a
 * plugin's kept handles see in the app: starting, active, stopped, reloaded.
 * Create it before the services under test, as the app does.
 */
export function pluginHarness(
  root: Context,
  inject: readonly string[],
  id = "example.vim",
) {
  const scopes = new Map<string, Context>();
  let gate: Promise<void> | undefined;
  const runtime = new PluginRuntime(root, async (plugin) => ({
    inject: [...inject],
    async apply(ctx: Context) {
      scopes.set(plugin.revision, ctx);
      await gate;
    },
  }));
  const active = (revision: string) => root.pluginStatus.isActive(id, revision);
  return {
    runtime,
    /** Starts `revision` and waits until it is active. */
    async start(revision = "one") {
      runtime.reconcile([pluginInfo(id, revision)]);
      await vi.waitFor(() => {
        if (!active(revision)) throw new Error(`${id}@${revision} not active`);
      });
      return scopes.get(revision) as Context;
    },
    /** Starts `revision`, holding its apply open until `finish` runs. */
    async starting(revision = "one") {
      let finish!: () => void;
      gate = new Promise((resolve) => {
        finish = resolve;
      });
      runtime.reconcile([pluginInfo(id, revision)]);
      await vi.waitFor(() => {
        if (!scopes.has(revision)) throw new Error("apply has not run");
      });
      return {
        ctx: scopes.get(revision) as Context,
        finish: async () => {
          finish();
          gate = undefined;
          await vi.waitFor(() => {
            if (!active(revision)) throw new Error("not active");
          });
        },
      };
    },
    async stop() {
      runtime.reconcile([]);
      await vi.waitFor(() => {
        for (const revision of scopes.keys())
          if (active(revision)) throw new Error("still active");
      });
    },
  };
}
