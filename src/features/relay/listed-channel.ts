import { useCallback, useSyncExternalStore } from "react";
import type { ChannelQueries, ChannelSummary } from "./contracts";
import { channelAt } from "./list-index";

const unlisted = () => () => {};
/** One roster fact about one channel. Previews and activity replace the list and
 * its summaries on every message, so `select` must return a primitive or a
 * reference the store retains (such as `members`); the caller then renders only
 * when that fact changes. */
export function useListedChannel<T>(
  queries: Partial<Pick<ChannelQueries, "list" | "subscribeList">> | undefined,
  channelId: string | undefined,
  select: (channel: ChannelSummary | undefined) => T,
): T {
  const snapshot = () => {
    const list = queries?.list?.();
    if (!list || channelId === undefined) return select(undefined);
    return select(channelAt(list.channels, channelId));
  };
  const subscribe = useCallback(
    (listener: () => void) =>
      queries?.subscribeList?.(listener, { traffic: false }) ?? unlisted(),
    [queries],
  );
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** `useListedChannel` that, like the store, falls back to `get` for a channel
 * the list does not hold (a preview or a starting Solo chat). `select` must
 * return stable values; for the fallback that relies on `get` keeping `members`
 * referentially stable. */
export function useHeaderChannel<T>(
  queries: Pick<ChannelQueries, "list" | "get" | "subscribeList">,
  channelId: string,
  select: (channel: ChannelSummary | undefined) => T,
): T {
  return useListedChannel(queries, channelId, (listed) =>
    select(listed ?? queries.get?.(channelId)),
  );
}
