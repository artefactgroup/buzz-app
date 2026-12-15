import { useCallback, useSyncExternalStore } from "react";
import { readView, subscribeView, writeView } from "../../shared/view-state";

export type ThreadTitlePresentation = "rows" | "gutter";
const key = (channelId: string) => `thread-titles:${channelId}`;

/** A viewer's device-local channel presentation, using the same identity and
 * community partition as their other view preferences. Older clients ignore it. */
export function useThreadTitlePresentation(scope: string, channelId: string) {
  const subscribe = useCallback(
    (listener: () => void) => subscribeView(scope, listener, key(channelId)),
    [scope, channelId],
  );
  const read = useCallback(
    () =>
      readView<unknown>(scope, key(channelId), "rows") === "gutter"
        ? ("gutter" as const)
        : ("rows" as const),
    [scope, channelId],
  );
  return useSyncExternalStore(subscribe, read, () => "rows" as const);
}

export function setThreadTitlePresentation(
  scope: string,
  channelId: string,
  value: ThreadTitlePresentation,
) {
  return writeView(scope, key(channelId), value);
}
