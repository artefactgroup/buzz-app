import { useCallback, useSyncExternalStore } from "react";
import type { TypingEntry } from "./typing";
import { freezeArray } from "../../shared/freeze-array.ts";

/** The session's typing capability; test doubles may omit the
 * per-conversation view. */
export type ChannelTypingSource = {
  snapshot(): readonly TypingEntry[];
  subscribe(listener: () => void): () => void;
  channel?(channelId: string): readonly TypingEntry[];
  subscribeChannel?(channelId: string, listener: () => void): () => void;
};

const scoped = new WeakMap<
  readonly TypingEntry[],
  Map<string, readonly TypingEntry[]>
>();
/** One conversation's entries from a source without a per-conversation view. */
function scope(entries: readonly TypingEntry[], channelId: string) {
  const byChannel =
    scoped.get(entries) ?? new Map<string, readonly TypingEntry[]>();
  scoped.set(entries, byChannel);
  let found = byChannel.get(channelId);
  if (!found) {
    found = freezeArray(
      entries.filter((entry) => entry.channelId === channelId),
    );
    byChannel.set(channelId, found);
  }
  return found;
}

const noEntries: readonly TypingEntry[] = freezeArray([]);
const noSubscribe = () => () => {};

/** Reads one conversation's typing, including its threads. */
export function channelTyping(
  typing: ChannelTypingSource | undefined,
  channelId: string,
) {
  if (!typing) return noEntries;
  return typing.channel
    ? typing.channel(channelId)
    : scope(typing.snapshot(), channelId);
}

/** Subscribes to typing in one conversation only. */
export function useChannelTypingSubscription(
  typing: ChannelTypingSource | undefined,
  channelId: string,
) {
  return useCallback(
    (listener: () => void) => {
      if (!typing) return noSubscribe();
      return typing.subscribeChannel
        ? typing.subscribeChannel(channelId, listener)
        : typing.subscribe(listener);
    },
    [typing, channelId],
  );
}

/** Who is typing in one conversation. Typing elsewhere leaves the caller alone. */
export function useChannelTyping(
  typing: ChannelTypingSource,
  channelId: string,
) {
  const subscribe = useChannelTypingSubscription(typing, channelId);
  const read = () => channelTyping(typing, channelId);
  return useSyncExternalStore(subscribe, read, read);
}
