import type { Context } from "@deepseek-ai/cordis";
import type { ConfigurationState } from "./types";

type InstallationSnapshot = Readonly<{
  configuration: ConfigurationState;
  hostOwned: readonly { id: string }[];
  busy: boolean;
  refreshError: string | null;
}>;
type ReadInstallation = () => InstallationSnapshot;
const installations = new WeakMap<Context, ReadInstallation>();

/** Host-only catalog evidence. Startup or a failed catalog read stays unknown. */
export function pluginInstalled(ctx: Context, id: string) {
  const snapshot = installations.get(ctx.root)?.();
  if (!snapshot) return;
  if (snapshot.hostOwned.some((plugin) => plugin.id === id)) return true;
  if (snapshot.busy || snapshot.refreshError) return;
  const { configuration } = snapshot;
  if (configuration.status === "ready")
    return configuration.catalog.plugins.some(
      ({ manifest }) => manifest.id === id,
    );
}

export function bindPluginInstallation(ctx: Context, read: ReadInstallation) {
  const root = ctx.root;
  installations.set(root, read);
  return () => {
    if (installations.get(root) === read) installations.delete(root);
  };
}
