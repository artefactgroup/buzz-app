import { isAskWorkspace } from "../../features/solo/ask-workspace";
import type { ChannelSummary } from "../../features/relay/contracts";
import {
  SIDEBAR_PAGES_SECTION,
  workspaceSectionOrder,
  type SidebarPreferences,
} from "../../features/relay/sidebar-preferences";
import { defaultSidebarSort } from "../../features/relay/sidebar-sort";

export type SidebarRowKind = "channel" | "dm" | "solo" | "forum";

const anyRow: readonly SidebarRowKind[] = ["solo", "channel", "forum", "dm"];
const homeRows: Partial<Record<string, readonly SidebarRowKind[]>> = {
  solo: ["solo"],
  channels: ["channel", "forum"],
  dms: ["dm"],
};

export function sidebarDropRowKinds(key: string): readonly SidebarRowKind[] {
  return key === "starred" || key.startsWith("group:")
    ? anyRow
    : (homeRows[key] ?? []);
}

export function sidebarRowKind(channel: ChannelSummary): SidebarRowKind {
  const kind = channel.channelType;
  return kind === "solo" || kind === "dm" || kind === "forum"
    ? kind
    : "channel";
}

export function sidebarHome(channel: ChannelSummary) {
  const kind = sidebarRowKind(channel);
  return kind === "channel" || kind === "forum"
    ? "channels"
    : kind === "dm"
      ? "dms"
      : kind;
}

export function contributedSidebarSectionKey(key: string) {
  return `plugin:${key}`;
}

export function orderContributedSidebarSections<T extends { key: string }>(
  sections: readonly T[],
  order: readonly string[],
) {
  const position = new Map(order.map((key, index) => [key, index]));
  return sections
    .map((section, index) => ({ section, index }))
    .sort(
      (a, b) =>
        (position.get(a.section.key) ?? Number.MAX_SAFE_INTEGER) -
          (position.get(b.section.key) ?? Number.MAX_SAFE_INTEGER) ||
        a.index - b.index,
    )
    .map(({ section }) => section);
}

/**
 * Where each plugin card sits among Buzz's own sidebar sections, as a drag
 * index on the sections' own scale: a card follows the built-in section it
 * was saved after, so it stays beside that section when the synced section
 * order changes on another device. A card saved before every built-in leads;
 * one saved after every built-in, never placed, or saved by an earlier
 * version that kept plugin cards apart, follows them all. `cards` come in
 * their saved order.
 */
export function placeContributedSidebarCards(
  builtIns: readonly string[],
  cards: readonly string[],
  saved: readonly string[],
): Map<string, number> {
  const builtInIndex = new Map(builtIns.map((key, index) => [key, index]));
  const savedBuiltIns = saved.flatMap((key, index) =>
    builtInIndex.has(key) ? [index] : [],
  );
  const first = savedBuiltIns[0];
  const last = savedBuiltIns.at(-1);
  const groups = new Map<number, string[]>();
  const end: string[] = [];
  for (const card of cards) {
    const at = saved.indexOf(card);
    if (first === undefined || last === undefined || at < 0 || at > last) {
      end.push(card);
      continue;
    }
    let base = -1;
    for (let index = at; index >= first; index--) {
      const anchor = builtInIndex.get(saved[index] ?? "");
      if (anchor !== undefined) {
        base = anchor;
        break;
      }
    }
    groups.set(base, [...(groups.get(base) ?? []), card]);
  }
  const placed = new Map<string, number>();
  for (const [base, keys] of groups)
    for (const [index, key] of keys.entries())
      placed.set(key, base + (index + 1) / (keys.length + 1));
  for (const [index, key] of end.entries())
    placed.set(key, builtIns.length + index);
  return placed;
}

function builtInBefore(
  list: readonly string[],
  key: string,
  builtInKeys: ReadonlySet<string>,
) {
  let anchor: string | undefined;
  for (const item of list) {
    if (item === key) return anchor;
    if (builtInKeys.has(item)) anchor = item;
  }
  return undefined;
}

/**
 * Save a new sidebar order into the local one. Keys this sidebar doesn't
 * show now (disabled plugins, Solo regions) keep their slots; an order saved
 * before plugin cards could join the built-in sections counts as one that
 * listed every built-in section first.
 */
export function mergeSidebarOrder(
  saved: readonly string[],
  order: readonly string[],
  builtIns: readonly string[],
  moved?: string,
) {
  const builtInKeys = new Set(builtIns);
  const base = saved.some((key) => builtInKeys.has(key))
    ? saved
    : [...builtIns, ...saved];
  const active = new Set(order);
  const seen = new Set<string>();
  const anchorHidden =
    moved !== undefined &&
    active.has(moved) &&
    (builtInKeys.has(moved) ||
      builtInBefore(base, moved, builtInKeys) !==
        builtInBefore(order, moved, builtInKeys));
  if (anchorHidden) {
    const beforeMap = new Map<string, string[]>();
    const afterMap = new Map<string, string[]>();
    const tail: string[] = [];
    const hiddenSeen = new Set<string>();
    for (let index = 0; index < base.length; index++) {
      const key = base[index] ?? "";
      if (active.has(key) || hiddenSeen.has(key)) continue;
      hiddenSeen.add(key);
      let after: string | undefined;
      for (let left = index - 1; left >= 0; left--) {
        const candidate = base[left] ?? "";
        if (active.has(candidate)) {
          if (candidate !== moved) after = candidate;
          break;
        }
      }
      if (after !== undefined) {
        afterMap.set(after, [...(afterMap.get(after) ?? []), key]);
        continue;
      }
      let before: string | undefined;
      for (let right = index + 1; right < base.length; right++) {
        const candidate = base[right] ?? "";
        if (active.has(candidate) && candidate !== moved) {
          before = candidate;
          break;
        }
      }
      if (before !== undefined)
        beforeMap.set(before, [...(beforeMap.get(before) ?? []), key]);
      else tail.push(key);
    }
    const merged: string[] = [];
    for (const key of order) {
      if (seen.has(key)) continue;
      seen.add(key);
      const before = beforeMap.get(key);
      if (before) merged.push(...before);
      merged.push(key);
      const after = afterMap.get(key);
      if (after) merged.push(...after);
    }
    merged.push(...tail);
    return merged;
  }
  const merged: string[] = [];
  let next = 0;
  for (const key of base) {
    if (!active.has(key)) {
      merged.push(key);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(order[next++] ?? key);
  }
  merged.push(...order.slice(next));
  return merged;
}

function compareName(a: ChannelSummary, b: ChannelSummary) {
  return a.name.toLowerCase() < b.name.toLowerCase()
    ? -1
    : a.name.toLowerCase() > b.name.toLowerCase()
      ? 1
      : a.id.localeCompare(b.id);
}

/** The sidebar's "recent" order: newest activity first, counting at least from
 * creation so a chat just started leads before its first message lands and
 * cannot step backward when that message is acknowledged. Channels with
 * neither follow, then by name. */
export function recentAt(channel: ChannelSummary) {
  return channel.lastActivityAt !== undefined && channel.createdAt !== undefined
    ? Math.max(channel.lastActivityAt, channel.createdAt)
    : (channel.lastActivityAt ?? channel.createdAt);
}

export function compareRecent(a: ChannelSummary, b: ChannelSummary) {
  const at = recentAt(a);
  const bt = recentAt(b);
  if (at !== undefined && bt !== undefined && at !== bt) return bt - at;
  if (at !== undefined && bt === undefined) return -1;
  if (at === undefined && bt !== undefined) return 1;
  return compareName(a, b);
}

const titles: Record<string, string> = {
  pages: "Plugins",
  starred: "Favorites",
  solo: "Solo",
  channels: "Team",
  dms: "Direct messages",
};

/** A home card's title, such as Plugins for the pages card. */
export function sidebarSectionTitle(key: string) {
  return titles[key] ?? key;
}

/** Preferences only arrange the supplied authorized roster; they never add channels. */
export function sidebarSections<T extends ChannelSummary>(
  channels: readonly T[],
  preferences?: SidebarPreferences,
  hiddenDms: ReadonlySet<string> = new Set(),
  chatsOnly = false,
  draftSections: ReadonlySet<string> = new Set(),
  dormantAssignments: ReadonlySet<string> = new Set(),
  /** Include the orderable Plugins section for sidebar-placed pages. */
  pages = false,
) {
  const groups = new Map(
    preferences?.sections.map((group) => [group.id, group]),
  );
  const stars = new Set(preferences?.starred);
  const rowsBySection = new Map<string, T[]>();
  for (const channel of channels) {
    if (
      channel.archived ||
      (channel.channelType === "dm"
        ? hiddenDms.has(channel.id)
        : channel.hidden) ||
      (chatsOnly && channel.channelType !== "solo")
    )
      continue;
    const assignment = preferences?.assignments[channel.id];
    if (isAskWorkspace(assignment)) continue;
    const destination = dormantAssignments.has(channel.id)
      ? undefined
      : assignment;
    const key = stars.has(channel.id)
      ? "starred"
      : destination && groups.has(destination)
        ? `group:${destination}`
        : sidebarHome(channel);
    const rows = rowsBySection.get(key);
    if (rows) rows.push(channel);
    else rowsBySection.set(key, [channel]);
  }
  return workspaceSectionOrder(preferences).flatMap((key) => {
    if (key === SIDEBAR_PAGES_SECTION && !pages) return [];
    const group = groups.get(key.slice(6));
    if (isAskWorkspace(group?.id)) return [];
    const rows = rowsBySection.get(key) ?? [];
    // The Solo heading owns New and its keyboard shortcut, even when every
    // chat is filed in a workspace. Plugins stay reachable in Focus.
    if (
      chatsOnly &&
      key !== "solo" &&
      key !== SIDEBAR_PAGES_SECTION &&
      !rows.length &&
      !draftSections.has(key)
    )
      return [];
    const mode = preferences?.sort?.[group ? `section:${group.id}` : key];
    rows.sort(
      (mode ?? defaultSidebarSort(key)) === "recent"
        ? compareRecent
        : compareName,
    );
    return [
      {
        key,
        title: group?.name ?? sidebarSectionTitle(key),
        icon: group?.icon,
        rows,
      },
    ];
  });
}
