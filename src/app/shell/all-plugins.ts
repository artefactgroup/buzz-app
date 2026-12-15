import type { ReactNode } from "react";

/** One launchable page. All pages belonging to a plugin share its pin. */
export type AllPluginsEntry = {
  key: string;
  pluginId: string;
  label: string;
  /** Rendered by the host from the plugin's page. */
  icon: ReactNode;
  /** Pinned entries arrive in the person's order. */
  pinned: boolean;
  /** Its page is the one currently open. */
  active: boolean;
};

export type AllPluginsProps = {
  plugins: readonly AllPluginsEntry[];
  onOpen: (pageKey: string) => void;
  onManage?: (() => void) | undefined;
  onExplore?: (() => void) | undefined;
  exploring?: boolean | undefined;
  managing?: boolean | undefined;
  onPinnedChange: (pluginId: string, pinned: boolean) => void;
  /** The complete pinned order after a move. */
  onPinnedOrderChange: (pluginIds: readonly string[]) => void;
};
