import type { ChannelMessage } from "../relay/contracts";
import {
  subscribeView,
  viewScopePurgeToken,
  viewRevision,
  writeView,
} from "../../shared/view-state";

const viewKey = "collapsed-media";
const limit = 500;
type GroupSelection = {
  keys: string[];
  members: Set<string>;
};
const selection = (keys: string[]): GroupSelection => ({
  keys,
  members: new Set(keys),
});
const empty = selection([]);
const savedGroups = new Map<
  string,
  { revision: string; value: GroupSelection }
>();
type PageGroups = {
  value: GroupSelection;
  purgeToken: string | null | undefined;
  savedRevision: string | null | undefined;
};
const pageGroups = new Map<string | undefined, PageGroups>();
const pageChanges = new EventTarget();
const pageEvent = (scope: string | undefined) => JSON.stringify([scope]);

// A blocked storage read cannot establish that a saved value changed.
function changedSince(
  before: string | null | undefined,
  now: string | null | undefined,
) {
  return before !== undefined && now !== undefined && before !== now;
}

function groups(scope: string | undefined): GroupSelection {
  const revision =
    scope === undefined ? undefined : viewRevision(scope, viewKey);
  const unsaved = pageGroups.get(scope);
  if (unsaved) {
    if (
      scope === undefined ||
      (!changedSince(unsaved.purgeToken, viewScopePurgeToken(scope)) &&
        !changedSince(unsaved.savedRevision, revision))
    )
      return unsaved.value;
    pageGroups.delete(scope);
  }
  if (scope === undefined || revision === undefined) return empty;
  if (revision === null) {
    savedGroups.delete(scope);
    return empty;
  }
  const cached = savedGroups.get(scope);
  if (cached?.revision === revision) return cached.value;
  let value = empty;
  try {
    const saved: unknown = JSON.parse(revision);
    if (Array.isArray(saved)) {
      value = selection(
        saved.filter((key): key is string => typeof key === "string"),
      );
    }
  } catch {
    // A malformed list has no saved groups.
  }
  savedGroups.set(scope, { revision, value });
  return value;
}

export function mediaCollapsed(scope: string | undefined, key: string) {
  return groups(scope).members.has(key);
}

export function setMediaCollapsed(
  scope: string | undefined,
  key: string,
  collapsed: boolean,
) {
  const saved = groups(scope);
  if (saved.members.has(key) === collapsed) return;
  const next = collapsed
    ? [...saved.keys.slice(1 - limit), key]
    : saved.keys.filter((group) => group !== key);
  // A successful write notifies synchronously. Its readers must see the saved list.
  pageGroups.delete(scope);
  if (scope !== undefined && writeView(scope, viewKey, next)) return;
  pageGroups.set(scope, {
    value: selection(next),
    purgeToken: scope === undefined ? undefined : viewScopePurgeToken(scope),
    savedRevision:
      scope === undefined ? undefined : viewRevision(scope, viewKey),
  });
  pageChanges.dispatchEvent(new Event(pageEvent(scope)));
}

export function subscribeCollapsedMedia(
  scope: string | undefined,
  listener: () => void,
) {
  const stop =
    scope === undefined
      ? undefined
      : subscribeView(
          scope,
          (key, removed) => {
            if (
              key === viewKey ||
              removed?.some((entry) => entry.key === viewKey)
            )
              pageGroups.delete(scope);
            else if (removed) return;
            // A notification with no details can also be an empty draft clear.
            // groups() checks the scope purge token before using the fallback.
            listener();
          },
          viewKey,
        );
  pageChanges.addEventListener(pageEvent(scope), listener);
  return () => {
    stop?.();
    pageChanges.removeEventListener(pageEvent(scope), listener);
  };
}

export function mediaGroupKey(messageId: string, url: string) {
  return JSON.stringify([messageId, url]);
}

// Each request records which groups the reader has hidden since selecting the timecode.
export function createMediaSeek(
  scope: string | undefined,
  row: ChannelMessage,
  seconds: number,
  request: number | undefined,
  keepHidden = false,
) {
  const keys = row.attachments.map(({ url }) => mediaGroupKey(row.id, url));
  const hidden = keepHidden ? groups(scope).members : empty.members;
  const retiredGroups = new Set(keys.filter((key) => hidden.has(key)));
  return {
    seconds,
    request,
    retiredGroups,
    // Another view can hide the same group while this row is unmounted.
    observeHides() {
      let previous = groups(scope).members;
      return subscribeCollapsedMedia(scope, () => {
        const current = groups(scope).members;
        for (const key of keys) {
          if (current.has(key) && !previous.has(key)) retiredGroups.add(key);
        }
        previous = current;
      });
    },
  };
}
export type MediaSeek = ReturnType<typeof createMediaSeek>;
