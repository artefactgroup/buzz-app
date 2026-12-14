import type { Context } from "@deepseek-ai/cordis";
// Contribution services observe readiness without access to plugin management.
declare module "@deepseek-ai/cordis" {
  interface Context {
    pluginStatus: {
      isActive(id: string, revision: string): boolean;
      subscribe(listener: () => void): () => void;
      /** Whether startup is over: the plugin settings are read, or need the
       * user, and no plugin is still starting. Without it, startup is over. */
      settled?(): boolean;
      /** Like `settled`, for bundled plugins only: the plugin settings are
       * read, or need the user, and no bundled plugin is still starting. */
      bundledSettled?(): boolean;
      /** The base prompt sections plugin `id` declared, while the plugin is
       * active. Only the IDs: a plugin's `pluginOwner` stays in its scope. */
      promptSections?(id: string): readonly string[] | undefined;
      /** Plugin `id`'s name, as its manifest gives it, while it is on. */
      name?(id: string): string | undefined;
      /** Whether plugin `id` is on: it is starting, is active, or failed to
       * start. A plugin that is on can become active without the user. */
      on?(id: string): boolean;
      /** The plugins that are on, with where each came from and its status.
       * Only IDs: no paths, revisions or error text. */
      list?(): readonly {
        id: string;
        source: "bundled" | "external";
        status: "starting" | "active" | "failed";
      }[];
    };
  }
}

/**
 * Whether a read from `ctx` may see live state: host code (no plugin owner),
 * or a plugin context that is not disposed, including one still starting. A
 * handle kept after its plugin stopped or reloaded stays dead, even when the
 * plugin comes back at the same revision. Without a plugin runtime, plugin
 * callers are refused.
 */
export function pluginCallerLive(ctx: Context): boolean {
  if (!ctx.pluginOwner) return true;
  return ctx.fiber.uid !== null && !!ctx.reflect.get("pluginStatus");
}

/**
 * Whether a service call from `ctx` may act: host code (no plugin owner), or a
 * live plugin context whose revision is active now. A plugin still starting
 * is not active yet.
 */
export function pluginCallerActive(ctx: Context): boolean {
  const owner = ctx.pluginOwner;
  if (!owner) return true;
  if (ctx.fiber.uid === null) return false;
  const status = ctx.reflect.get("pluginStatus");
  return !!status?.isActive(owner.id, owner.revision);
}
