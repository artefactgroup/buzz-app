import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PluginInstallRequests } from "../plugins/installer";
import type { PluginManager } from "../plugins/manager";
import type { Catalog, ManagedPlugins } from "../plugins/types";
import {
  pluginUpdateCheck,
  type PluginUpdateChecks,
} from "../plugins/update-checks";
import { ArrowsClockwiseIcon } from "../shared/design-system/icons";
import { IconButton } from "../shared/design-system/ui/IconButton";

export function useInstalledPluginUpdates({
  plugins,
  catalog,
  managed,
  requests,
  active,
  busy,
  updateSnapshot,
  view,
}: {
  plugins: PluginManager;
  catalog: Catalog | undefined;
  managed: ManagedPlugins | undefined;
  requests: PluginInstallRequests | undefined;
  active: boolean;
  busy: boolean;
  updateSnapshot: ReturnType<PluginUpdateChecks["snapshot"]>;
  view: string | undefined;
}) {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<"complete" | "partial" | "error">();
  const session = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    if (!view) return;
    const controller = new AbortController();
    setResult(undefined);
    setChecking(false);
    session.current = controller;
    return () => {
      controller.abort();
    };
  }, [view]);

  async function check() {
    const signal = session.current?.signal;
    if (!requests || !signal || checking) return;
    setChecking(true);
    setResult(undefined);
    try {
      const native = await requests.updates.refresh();
      const partial =
        native.errors.length > 0 ||
        !["fresh", "disabled"].includes(native.status);
      if (!signal.aborted) setResult(partial ? "partial" : "complete");
    } catch {
      if (!signal.aborted) setResult("error");
    } finally {
      if (!signal.aborted) setChecking(false);
    }
  }

  const checks = result
    ? catalog?.plugins.map((plugin) =>
        pluginUpdateCheck(updateSnapshot, plugin),
      )
    : undefined;
  function statusText() {
    if (checking) return null;
    if (result === "error") return "Couldn’t check for updates. Try again.";
    if (!result) return null;
    if (
      result === "partial" ||
      managed?.status === "unavailable" ||
      checks?.some((check) => check?.error)
    )
      return "Some plugins couldn’t be checked. Try again.";
    if (checks?.some((check) => check?.checking))
      return "Checking saved sources…";
    return null;
  }
  const message = statusText();
  const checked = result === "complete" && !message;
  useEffect(() => {
    if (!checked) return;
    const timeout = window.setTimeout(() => setResult(undefined), 1500);
    return () => window.clearTimeout(timeout);
  }, [checked]);
  const showControls = active && requests && plugins.imports;
  return {
    checking,
    checked,
    checkButton: showControls && (
      <IconButton
        icon={<ArrowsClockwiseIcon size={16} aria-hidden="true" />}
        aria-label="Check for plugin updates"
        title="Check for plugin updates"
        hint="familiar"
        loading={checking}
        disabled={busy}
        onClick={check}
      />
    ),
    status: active && (
      <div role="status" className="text-caption text-secondary empty:hidden">
        {message}
      </div>
    ),
  };
}
