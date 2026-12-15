import type { RelayEvent } from "./events";
import { threadReference } from "./thread-reference";
import { freezeArray } from "../../shared/freeze-array.ts";
import {
  type Background,
  backgroundLane,
  channelsOf,
  foreground,
} from "./background-lane";

const ACTIVITY_LIFETIME_MS = 8_000;
const POST_MESSAGE_QUIET_MS = 2_000;
const MAX_ACTIVITY_RECORDS = 1024;
const NO_ENTRIES: readonly TypingEntry[] = freezeArray([]);
export type TypingEntry = Readonly<{
  channelId: string;
  threadRootId?: string;
  pubkey: string;
}>;
type ParticipantActivity = {
  entry: TypingEntry;
  lastActivityAt: number;
  lastMessageAt: number;
  visibleUntil: number;
  quietUntil: number;
};

function byConversation(entries: readonly TypingEntry[]) {
  const grouped = new Map<string, TypingEntry[]>();
  for (const entry of entries) {
    const found = grouped.get(entry.channelId);
    if (found) found.push(entry);
    else grouped.set(entry.channelId, [entry]);
  }
  return grouped;
}
const sameEntries = (
  before: readonly TypingEntry[],
  after: readonly TypingEntry[],
) =>
  before.length === after.length &&
  after.every((entry, i) => entry === before[i]);

/** Groups entries by conversation, keeping the array of each unchanged
 * conversation and noting in `changed` every conversation that changed. */
function regroup(
  previous: ReadonlyMap<string, readonly TypingEntry[]>,
  entries: readonly TypingEntry[],
  changed: Set<string>,
) {
  const next = new Map<string, readonly TypingEntry[]>();
  for (const [id, found] of byConversation(entries)) {
    const before = previous.get(id);
    const kept = before && sameEntries(before, found) ? before : undefined;
    next.set(id, kept ?? freezeArray(found));
    if (!kept) changed.add(id);
  }
  for (const id of previous.keys()) if (!next.has(id)) changed.add(id);
  return next;
}

/** Typing by conversation. An unchanged conversation keeps its array, so a
 * view of one conversation ignores typing elsewhere. */
function channelViews(notify: (listener: () => void) => void) {
  let byChannel = new Map<string, readonly TypingEntry[]>();
  const owed = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();
  return {
    update(entries: readonly TypingEntry[]) {
      byChannel = regroup(byChannel, entries, owed);
    },
    get: (channelId: string) => byChannel.get(channelId) ?? NO_ENTRIES,
    subscribe(channelId: string, listener: () => void) {
      const set = listeners.get(channelId) ?? new Set();
      set.add(listener);
      listeners.set(channelId, set);
      // An emptied set stays: there is at most one per conversation.
      return () => {
        set.delete(listener);
      };
    },
    announce() {
      const changed = [...owed];
      owed.clear();
      for (const id of changed)
        for (const listener of listeners.get(id) ?? []) notify(listener);
    },
    clear: () => listeners.clear(),
  };
}

/** Session-owned activity from verified events; no event payloads or persistence. */
export function createTyping(
  viewer: string,
  canAccess: (channelId: string) => boolean,
  notify: (listener: () => void) => void,
  /** Typing in conversations not shown is folded at once but announced
   * through the background lane. */
  background: Background = foreground(),
) {
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lane = backgroundLane({ fold: refresh, announce }, background);
  const publish = lane.now;
  /** The snapshot changed since subscribers last heard. */
  let owed = false;
  const records = new Map<string, ParticipantActivity>();
  const listeners = new Set<() => void>();
  const channels = channelViews(notify);
  let snapshot: readonly TypingEntry[] = NO_ENTRIES;
  function retainUntil(record: ParticipantActivity) {
    return Math.max(
      Math.max(record.lastActivityAt, record.lastMessageAt) +
        ACTIVITY_LIFETIME_MS,
      record.quietUntil,
    );
  }
  function expireSilence(now: number) {
    for (const [key, record] of records) {
      if (retainUntil(record) <= now) records.delete(key);
    }
  }
  function refresh() {
    clearTimeout(timer);
    timer = undefined;
    const now = Date.now();
    let nextWake = Infinity;
    const next: TypingEntry[] = [];
    expireSilence(now);
    for (const record of records.values()) {
      nextWake = Math.min(nextWake, retainUntil(record));
      if (record.visibleUntil > now) {
        next.push(record.entry);
        nextWake = Math.min(nextWake, record.visibleUntil);
      }
    }
    if (!closed && nextWake < Infinity)
      timer = setTimeout(publish, nextWake - now);
    if (
      next.length === snapshot.length &&
      next.every((e, i) => e === snapshot[i])
    )
      return;
    snapshot = freezeArray(next);
    channels.update(next);
    owed = true;
  }
  function announce() {
    if (!owed) return;
    owed = false;
    for (const listener of listeners) notify(listener);
    channels.announce();
  }
  function receiveActivity(
    record: ParticipantActivity,
    at: number,
    now: number,
  ) {
    if (at <= record.lastActivityAt || at <= record.lastMessageAt) return;
    // Remember suppressed pulses too: quiet ending must not admit their replays.
    record.lastActivityAt = at;
    if (now < record.quietUntil) return;
    record.visibleUntil = at + ACTIVITY_LIFETIME_MS;
  }
  function recordCompletion(
    record: ParticipantActivity,
    at: number,
    now: number,
  ) {
    if (at <= record.lastMessageAt) return;
    record.lastMessageAt = at;
    if (at < record.lastActivityAt) return;
    record.visibleUntil = 0;
    record.quietUntil = now + POST_MESSAGE_QUIET_MS;
  }
  function receive(event: RelayEvent, now: number) {
    const typing = event.kind === 20002;
    if (event.pubkey === viewer || !/^[0-9a-f]{64}$/.test(event.pubkey)) return;
    const at = event.created_at * 1000;
    if (
      !Number.isSafeInteger(event.created_at) ||
      at > now ||
      at + ACTIVITY_LIFETIME_MS <= now
    )
      return;
    const channels = event.tags.filter(([name]) => name === "h");
    const channelId = channels[0]?.[1];
    if (
      channels.length !== 1 ||
      !channelId ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(channelId) ||
      !canAccess(channelId)
    )
      return;
    const refs = event.tags.filter(([name]) => name === "e");
    // Pulses require an unambiguous canonical scope. Content uses the same
    // threadReference semantics as folding, including non-thread references.
    if (
      typing &&
      refs.length &&
      (refs.length > 2 ||
        refs.some(
          (tag) =>
            !/^[0-9a-f]{64}$/i.test(tag[1] ?? "") ||
            !["root", "reply"].includes(tag[3] ?? ""),
        ) ||
        refs.filter((tag) => tag[3] === "reply").length !== 1 ||
        refs.filter((tag) => tag[3] === "root").length > 1)
    )
      return;
    const threadRootId = threadReference(event)?.rootId;
    const record = recordFor(channelId, threadRootId, event.pubkey);
    if (typing) {
      if (record) receiveActivity(record, at, now);
      return;
    }
    if (record) recordCompletion(record, at, now);
    // A reply in a thread also ends the author's channel-level typing: its
    // pulses and replies can be filed apart for the same turn. Other threads
    // keep theirs.
    const channel =
      threadRootId && recordFor(channelId, undefined, event.pubkey);
    if (channel) recordCompletion(channel, at, now);
  }
  function recordFor(
    channelId: string,
    threadRootId: string | undefined,
    pubkey: string,
  ) {
    const key = `${channelId}:${threadRootId ?? ""}:${pubkey}`;
    let record = records.get(key);
    if (!record) {
      if (records.size >= MAX_ACTIVITY_RECORDS) return;
      record = {
        entry: Object.freeze({
          channelId,
          ...(threadRootId ? { threadRootId } : {}),
          pubkey,
        }),
        lastActivityAt: -1,
        lastMessageAt: -1,
        visibleUntil: 0,
        quietUntil: 0,
      };
      records.set(key, record);
    }
    return record;
  }
  function accept(events: readonly RelayEvent[], live = false) {
    if (closed) return;
    const now = Date.now();
    // Keep completion evidence until old pulses can no longer be current.
    // At capacity, drop new scopes rather than evict that evidence.
    expireSilence(now);
    for (const event of events) {
      if (event.kind === 9 || event.kind === 40002 || event.kind === 40008)
        receive(event, now);
    }
    // Completion wins even when activity came first in the batch.
    if (live) {
      for (const event of events) {
        if (event.kind === 20002) receive(event, now);
      }
    }
    lane.touched(channelsOf(events));
  }
  function clear() {
    records.clear();
    publish();
  }
  return {
    capability: Object.freeze({
      snapshot: () => {
        lane.read();
        return snapshot;
      },
      subscribe(listener: () => void) {
        if (closed) return () => {};
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      /** Who is typing in one conversation, including its threads. */
      channel(channelId: string) {
        lane.read();
        return channels.get(channelId);
      },
      /** Hears only of typing changes in one conversation. */
      subscribeChannel(channelId: string, listener: () => void) {
        if (closed) return () => {};
        return channels.subscribe(channelId, listener);
      },
    }),
    accept,
    clear,
    dispose() {
      closed = true;
      clear();
      lane.stop();
      listeners.clear();
      channels.clear();
    },
  };
}
