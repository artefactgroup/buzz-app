import { Service, type Context } from "@deepseek-ai/cordis";
import { isValidElement, type ReactElement } from "react";
import type { ChannelSummary } from "../relay/contracts";
import type { UnreadSnapshot } from "../relay/unread";
import {
  createContributions,
  type Contribution,
} from "../../plugins/contributions";
import { isSidebarSortMode, type SidebarSortMode } from "../relay/sidebar-sort";
import type { SidebarSectionAction } from "./sidebar-sections-service";

export type SidebarRow = Readonly<{
  id: string;
  kind: "team" | "dm" | "solo";
  label: string;
  /** Team section key, or Solo workspace id ("" for unfiled chats). */
  sectionKey: string;
  channel: ChannelSummary;
  unread: UnreadSnapshot;
  /** The conversation the sidebar shows as open. */
  selected: boolean;
}>;
export type SidebarRowSortMode = Readonly<{
  id: string;
  label: string;
  compare: (a: SidebarRow, b: SidebarRow) => number;
}>;
export type SidebarRowSortModifier = Readonly<{
  id: string;
  label: string;
  /** Whether this modifier starts checked on cards with no saved choice yet. Defaults to false. */
  defaultEnabled?: boolean;
  /**
   * Stable ordering pass stacked on top of the card's primary sort.
   * Return 0 to keep the underlying order between two rows.
   */
  compare: (a: SidebarRow, b: SidebarRow) => number;
}>;
export type SidebarRowMenuGroup = Readonly<{
  id: string;
  label: string;
}>;
/**
 * Items sharing a group path (outermost first) form nested submenus at the
 * first item's position at each level. Host items come first, then
 * contributions by key, each in returned order. At each level, the first
 * member supplies the label; the trigger uses the first descendant icon that
 * renders and is absent if all fail. Groups are keyed by parent path, so the
 * same id under two parents makes two separate submenus. A group with a single
 * action flattens into its enclosing menu, and items with an invalid group
 * path stay flat at the top level. A throwing contribution adds nothing and a
 * failed item hides only itself. Grouping grants no control over another
 * item's action or label.
 */
export type SidebarRowMenuItem = SidebarSectionAction &
  Readonly<{ group?: readonly SidebarRowMenuGroup[] }>;
export type SidebarRowContribution = Readonly<{
  version: 1;
  id: string;
  render?: (
    row: SidebarRow,
    Default: ReactElement | null,
  ) => ReactElement | null;
  sortModes?: readonly SidebarRowSortMode[];
  /** Toggleable modifiers shown in the Sort menu beside Unreads first, stacked
   * on top of the card's primary sort order. */
  sortModifiers?: readonly SidebarRowSortModifier[];
  /** Items for a row's menu, after Mute, in the sidebar and the channel
   * header. Asked each time the menu renders. */
  menuItems?: (row: SidebarRow) => readonly SidebarRowMenuItem[];
}>;
export type RegisteredSidebarRows = Contribution<SidebarRowContribution>;
export type SidebarRows = Readonly<{
  version: 1;
  /** Present and true on hosts that apply `sortModifiers` in the Sort menu. */
  readonly sortModifiers?: true;
  /** Present and true on hosts that honor a row menu item's `group`. */
  readonly menuGroups?: true;
  snapshot: () => readonly RegisteredSidebarRows[];
  subscribe: (listener: () => void) => () => void;
  settled?: () => boolean;
  register: (contribution: SidebarRowContribution) => void;
}>;

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Read through reflect for compatibility with hosts without row contributions. */
    sidebarRows?: SidebarRows;
  }
}

const idPattern = /^[a-z0-9][a-z0-9._-]*$/;

export class SidebarRowsService extends Service implements SidebarRows {
  readonly version = 1 as const;
  readonly sortModifiers = true as const;
  readonly menuGroups = true as const;
  private readonly contributions;
  private source: readonly RegisteredSidebarRows[] = [];
  private ordered: readonly RegisteredSidebarRows[] = [];

  constructor(ctx: Context) {
    super(ctx, "sidebarRows");
    this.contributions = createContributions<SidebarRowContribution>(ctx);
  }

  snapshot = () => {
    const source = this.contributions.snapshot();
    if (source !== this.source) {
      this.source = source;
      this.ordered = Object.freeze(
        [...source].sort((a, b) =>
          a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
        ),
      );
    }
    return this.ordered;
  };
  settled = () => this.ctx.pluginStatus.settled?.() ?? true;
  subscribe = (listener: () => void) => {
    const contributions = this.contributions.subscribe(listener);
    // A failed plugin can settle without changing the contribution snapshot.
    const status = this.ctx.pluginStatus.subscribe(listener);
    return () => {
      contributions();
      status();
    };
  };

  register(value: SidebarRowContribution) {
    if (value?.version !== 1) {
      console.warn("Ignoring unsupported sidebar row contribution version");
      return;
    }
    if (
      typeof value.id !== "string" ||
      !idPattern.test(value.id) ||
      (value.render !== undefined && typeof value.render !== "function") ||
      (value.menuItems !== undefined &&
        typeof value.menuItems !== "function") ||
      (value.sortModes !== undefined &&
        (!Array.isArray(value.sortModes) ||
          new Set(value.sortModes.map((mode) => mode?.id)).size !==
            value.sortModes.length ||
          value.sortModes.some(
            (mode) =>
              !mode ||
              typeof mode.id !== "string" ||
              !idPattern.test(mode.id) ||
              typeof mode.label !== "string" ||
              !mode.label.trim() ||
              typeof mode.compare !== "function",
          ))) ||
      (value.sortModifiers !== undefined &&
        (!Array.isArray(value.sortModifiers) ||
          new Set(value.sortModifiers.map((modifier) => modifier?.id)).size !==
            value.sortModifiers.length ||
          value.sortModifiers.some(
            (modifier) =>
              !modifier ||
              typeof modifier.id !== "string" ||
              !idPattern.test(modifier.id) ||
              typeof modifier.label !== "string" ||
              !modifier.label.trim() ||
              (modifier.defaultEnabled !== undefined &&
                typeof modifier.defaultEnabled !== "boolean") ||
              typeof modifier.compare !== "function",
          )))
    )
      throw new Error("Invalid sidebar row contribution");
    for (const mode of value.sortModes ?? []) {
      if (
        !isSidebarSortMode(
          `plugin:${this.ctx.pluginOwner?.id}/${value.id}/${mode.id}`,
        )
      )
        throw new Error("Invalid sidebar row sort id");
    }
    for (const modifier of value.sortModifiers ?? []) {
      if (
        !isSidebarSortMode(
          `plugin:${this.ctx.pluginOwner?.id}/${value.id}/${modifier.id}`,
        )
      )
        throw new Error("Invalid sidebar row sort modifier id");
    }
    this.contributions.register(this.ctx, value);
  }
}

export function sidebarRow(
  channel: ChannelSummary,
  sectionKey: string,
  unread: UnreadSnapshot,
  selected: boolean,
): SidebarRow {
  return {
    id: channel.id,
    kind:
      channel.channelType === "dm"
        ? "dm"
        : channel.channelType === "solo"
          ? "solo"
          : "team",
    label: channel.name,
    sectionKey,
    channel,
    unread,
    selected,
  };
}

export function pluginRowSectionKey(
  channel: ChannelSummary,
  sectionKey: string,
) {
  if (channel.channelType !== "solo") return sectionKey;
  return sectionKey.startsWith("group:") ? sectionKey.slice(6) : "";
}

function normalizeGroupPath(
  group: SidebarRowMenuItem["group"],
): readonly SidebarRowMenuGroup[] | undefined {
  if (!Array.isArray(group) || group.length === 0) return undefined;
  const path: SidebarRowMenuGroup[] = [];
  for (const segment of group) {
    if (
      !segment ||
      typeof segment.id !== "string" ||
      !idPattern.test(segment.id) ||
      typeof segment.label !== "string" ||
      !segment.label.trim()
    )
      return undefined;
    path.push({ id: segment.id, label: segment.label });
  }
  return path;
}

/** Each contribution's valid menu items for a row; a throwing or invalid
 * contribution adds none. */
export function sidebarRowMenuItems(
  entries: readonly RegisteredSidebarRows[],
  row: SidebarRow,
) {
  return entries.flatMap((entry) => {
    try {
      const items = entry.menuItems?.(row) ?? [];
      return Array.isArray(items)
        ? items
            .filter(
              (item) =>
                typeof item?.id === "string" &&
                idPattern.test(item.id) &&
                typeof item.label === "string" &&
                !!item.label.trim() &&
                isValidElement(item.icon) &&
                typeof item.onSelect === "function",
            )
            .filter(
              (item, index, valid) =>
                valid.findIndex((other) => other.id === item.id) === index,
            )
            .map(({ group, ...item }: SidebarRowMenuItem) => ({
              ...item,
              key: `${entry.key}/${item.id}`,
              group: normalizeGroupPath(group),
            }))
        : [];
    } catch {
      return [];
    }
  });
}

export type SidebarRowMenuLayoutNode<T> =
  | Readonly<{ kind: "item"; item: T }>
  | Readonly<{
      kind: "submenu";
      pathKey: string;
      label: string;
      members: readonly T[];
      children: readonly SidebarRowMenuLayoutNode<T>[];
    }>;

type MutableRowMenuGroup<T> = {
  kind: "group";
  pathKey: string;
  label: string;
  members: T[];
  children: (MutableRowMenuGroup<T> | { kind: "leaf"; item: T })[];
  byId: Map<string, MutableRowMenuGroup<T>>;
};

export function sidebarRowMenuLayout<
  T extends { group?: readonly SidebarRowMenuGroup[] | undefined },
>(entries: readonly T[]): readonly SidebarRowMenuLayoutNode<T>[] {
  const root: MutableRowMenuGroup<T> = {
    kind: "group",
    pathKey: "",
    label: "",
    members: [],
    children: [],
    byId: new Map(),
  };
  for (const item of entries) {
    let parent = root;
    for (const segment of item.group ?? []) {
      let node = parent.byId.get(segment.id);
      if (!node) {
        node = {
          kind: "group",
          pathKey: parent.pathKey
            ? `${parent.pathKey}/${segment.id}`
            : segment.id,
          label: segment.label,
          members: [],
          children: [],
          byId: new Map(),
        };
        parent.byId.set(segment.id, node);
        parent.children.push(node);
      }
      node.members.push(item);
      parent = node;
    }
    parent.children.push({ kind: "leaf", item });
  }
  const finish = (
    node: MutableRowMenuGroup<T>,
  ): SidebarRowMenuLayoutNode<T>[] => {
    const out: SidebarRowMenuLayoutNode<T>[] = [];
    for (const child of node.children) {
      if (child.kind === "leaf") {
        out.push({ kind: "item", item: child.item });
      } else if (child.members.length < 2) {
        out.push(...finish(child));
      } else {
        out.push({
          kind: "submenu",
          pathKey: child.pathKey,
          label: child.label,
          members: child.members,
          children: finish(child),
        });
      }
    }
    return out;
  };
  return finish(root);
}

export function sidebarRowSortModes(entries: readonly RegisteredSidebarRows[]) {
  return entries.flatMap((entry) =>
    (entry.sortModes ?? []).map((mode) => ({
      ...mode,
      id: `plugin:${entry.key}/${mode.id}` as SidebarSortMode,
    })),
  );
}

export type RegisteredSidebarRowSortModifier = Readonly<{
  id: string;
  label: string;
  defaultEnabled: boolean;
  compare: (a: SidebarRow, b: SidebarRow) => number;
}>;

export function sidebarRowSortModifiers(
  entries: readonly RegisteredSidebarRows[],
): readonly RegisteredSidebarRowSortModifier[] {
  return entries.flatMap((entry) =>
    (entry.sortModifiers ?? []).map((modifier) => ({
      ...modifier,
      defaultEnabled: modifier.defaultEnabled ?? false,
      id: `plugin:${entry.key}/${modifier.id}`,
    })),
  );
}

export function sortSidebarRows<T>(
  rows: readonly T[],
  mode: SidebarRowSortMode | undefined,
  data: (row: T) => SidebarRow,
): readonly T[] {
  if (!mode) return rows;
  try {
    return [...rows].sort((a, b) => {
      const order = mode.compare(data(a), data(b));
      if (!Number.isFinite(order))
        throw new Error("Invalid sidebar row comparison");
      return order;
    });
  } catch {
    return rows;
  }
}

/**
 * Applies enabled modifiers stably on top of the card's primary sort order.
 * Modifiers are listed in display order (highest precedence first), so they are
 * applied from last to first; a throwing or non-finite modifier is skipped
 * without disturbing the remaining order.
 */
export function applySidebarRowSortModifiers<T>(
  rows: readonly T[],
  modifiers: readonly SidebarRowSortMode[],
  data: (row: T) => SidebarRow,
): readonly T[] {
  if (!modifiers.length || rows.length < 2) return rows;
  let current = rows;
  for (let index = modifiers.length - 1; index >= 0; index -= 1) {
    const modifier = modifiers[index];
    if (!modifier) continue;
    current = sortSidebarRows(current, modifier, data);
  }
  return current;
}
