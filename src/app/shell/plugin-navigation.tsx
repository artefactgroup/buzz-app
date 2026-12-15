import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { RegisteredPage } from "../../features/pages/service";
import type { PluginManager } from "../../plugins/manager";
import { AllPlugins } from "./AllPlugins";
import type { AllPluginsEntry } from "./all-plugins";
import { PageIcon } from "./PageIcon";
import {
  pinPluginsTurnedOn,
  savePluginPins,
  useSavedPluginPins,
} from "./plugin-pins";
import {
  addPinsByLabel,
  orderPages,
  listsInSidebar,
  pagePresentation,
  resolvePluginPins,
} from "./presentation";

/** The Plugins card's pins and its All plugins row, which lists every plugin
 * that is on and has a page. */
export function usePluginNavigation({
  plugins,
  pages,
  selected,
  onSelect,
  managePlugins,
  managingPlugins,
  explorePlugins,
  exploringPlugins,
}: {
  plugins: PluginManager;
  pages: readonly RegisteredPage[];
  selected: string;
  onSelect: (key: string) => void;
  managePlugins?: (() => void) | undefined;
  managingPlugins?: boolean;
  explorePlugins?: (() => void) | undefined;
  exploringPlugins?: boolean;
}) {
  const { configuration, activation } = useSyncExternalStore(
    plugins.subscribe,
    plugins.snapshot,
  );
  const catalog =
    configuration.status === "ready"
      ? configuration.catalog.plugins
      : undefined;
  const saved = useSavedPluginPins();

  const sidebarPages = useMemo(
    () => orderPages(pages.filter(listsInSidebar)),
    [pages],
  );
  const pins = useMemo(
    () =>
      resolvePluginPins(
        saved,
        catalog
          ?.filter((plugin) => plugin.source === "bundled" && plugin.enabled)
          .map((plugin) => plugin.manifest.id),
        sidebarPages,
      ),
    [catalog, saved, sidebarPages],
  );

  // Turning a plugin on pins it, wherever it was turned on. Waits for the
  // pages, so pins shown by default are known before any are saved.
  const ready = pages.length > 0;
  useEffect(() => {
    if (!catalog || !pins || !ready) return;
    pinPluginsTurnedOn(
      catalog
        .filter((plugin) => plugin.enabled)
        .map((plugin) => plugin.manifest.id)
        .sort(),
      pins,
      (pins, ids) => addPinsByLabel(pins, ids, sidebarPages),
      // Only a running plugin with a page here can show as a pin.
      (id) =>
        activation[id]?.status === "active" &&
        sidebarPages.some((page) => page.pluginId === id),
    );
  }, [catalog, activation, pins, ready, sidebarPages]);

  const entries = useMemo((): readonly AllPluginsEntry[] => {
    const pinned = new Map((pins ?? []).map((id, index) => [id, index]));
    return sidebarPages
      .map((page) => {
        const { label, icon, image } = pagePresentation(page);
        return {
          key: page.key,
          pluginId: page.pluginId,
          label,
          icon: (
            <PageIcon icon={icon} image={image} size={16} strokeWidth={2.5} />
          ),
          pinned: pinned.has(page.pluginId),
          active: page.key === selected,
        };
      })
      .sort(
        (a, b) =>
          (pinned.get(a.pluginId) ?? Number.POSITIVE_INFINITY) -
          (pinned.get(b.pluginId) ?? Number.POSITIVE_INFINITY),
      );
  }, [pins, sidebarPages, selected]);

  const pin = useCallback(
    (id: string, on: boolean) => {
      const current = pins ?? [];
      savePluginPins(
        on
          ? addPinsByLabel(current, [id], sidebarPages)
          : current.filter((pinned) => pinned !== id),
      );
    },
    [pins, sidebarPages],
  );
  const reorder = useCallback(
    (ids: readonly string[]) => {
      // The popover reorders the pins it shows; pins of plugins that are off
      // or not installed here keep their places after them.
      const shown = new Set(ids);
      savePluginPins([...ids, ...(pins ?? []).filter((id) => !shown.has(id))]);
    },
    [pins],
  );
  const allPlugins = useMemo(
    () =>
      pins || managePlugins || explorePlugins ? (
        <AllPlugins
          plugins={entries}
          onOpen={onSelect}
          onManage={managePlugins}
          managing={managingPlugins}
          onExplore={explorePlugins}
          exploring={exploringPlugins}
          onPinnedChange={pin}
          onPinnedOrderChange={reorder}
        />
      ) : undefined,
    [
      pins,
      entries,
      onSelect,
      managePlugins,
      managingPlugins,
      explorePlugins,
      exploringPlugins,
      pin,
      reorder,
    ],
  );
  return { pins, allPlugins };
}
