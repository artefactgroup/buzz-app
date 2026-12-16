/**
 * The one-time move from NIP-RS to the relay's read state, per
 * `docs/buzz-v1-activity.md` "Moving over from NIP-RS" in block/buzz: mutes
 * first (one `set_state` each), then one `carry_unread` for every channel and
 * listed thread NIP-RS shows as unread. Every other intent waits in the store
 * until both have a known outcome for every scope.
 */

import type {
  ActivityRow,
  ActivityTarget,
  IntentOutcome,
  ReadIntent,
} from "./activity-api";
import type { ActivityState, ActivityStore } from "./activity-store";
import type { ReadSyncSnapshot } from "./read-state";
import {
  effectiveFrontier,
  overrideActive,
  ownValue,
  type ReadState,
} from "./read-state-model";
import {
  rowUnread,
  type UnreadCapability,
  type UnreadSnapshot,
} from "./unread";

/** Each request is retried this many times before the move waits for the
 * next trigger to try again. */
const ATTEMPTS = 3;

export type CarryoverSource = Readonly<{
  /** The NIP-RS capability itself, never the relay overlay. */
  base: UnreadCapability;
  /** NIP-RS read positions and channel unread overrides as loaded. */
  readState(): ReadState;
  /** Channels the viewer is a member of and the sidebar lists. */
  channels(): readonly Readonly<{ id: string; dm: boolean }>[];
  /** A complete roster read has committed, so `channels` is membership the
   * repair reads, not a saved copy it cannot. */
  confirmed(): boolean;
  /** Channels muted in synced sidebar preferences; undefined until known. */
  muted(): ReadonlySet<string> | undefined;
  /** The viewer's pubkey: their own newest message is read. */
  viewer: string;
}>;

/** NIP-RS has fetched and decrypted its state, or confirmed it has none: a
 * fetch has enumerated it (`completeness`). A failed or timed-out fetch is
 * not "none", and neither is `pending` from a local mark made before any
 * fetch landed: keep holding until a fetch succeeds. */
export function nipRsSettled(sync: ReadSyncSnapshot) {
  return sync.capability === "unsupported" || sync.completeness !== "unknown";
}

/** The relay's row for this conversation, if it lists one. */
const conversationRow = (rows: ActivityState["rows"], id: string) =>
  ["channel", "dm", "solo"]
    .map((name) => rows.get(`${name}:${id}`))
    .find((row) => row !== undefined);

/** Whether NIP-RS stores any read position or unread override at all. With
 * none, nothing can be carried, whatever the evidence shows. */
const storesAny = (state: ReadState) =>
  Object.keys(state.frontiers).length > 0 ||
  Object.keys(state.overrides).length > 0;

type Listed = Readonly<{
  id: string;
  dm: boolean;
  row: ActivityRow;
  /** The threads the relay lists in this channel. */
  threads: readonly ActivityRow[];
  snapshot: UnreadSnapshot;
}>;

/** The channels the relay lists, each with its row, listed threads and
 * NIP-RS's evidence. */
function listedEvidence(source: CarryoverSource, store: ActivityStore) {
  const rows = store.snapshot().rows;
  const threads = new Map<string, ActivityRow[]>();
  for (const row of rows.values())
    if (row.kind === "thread")
      threads.set(row.channelId, [...(threads.get(row.channelId) ?? []), row]);
  return source.channels().flatMap(({ id, dm }): Listed[] => {
    const row = conversationRow(rows, id);
    if (!row) return [];
    const snapshot = source.base.snapshot({ kind: "channel", channelId: id });
    return [{ id, dm, row, threads: threads.get(id) ?? [], snapshot }];
  });
}

/** What the evidence shows for this channel is all there is to know: it is
 * not stale, a repair sampled it or sampled others and found nothing here,
 * and its last repair batch did not fill its limit past its read position
 * (`cutOff`). */
const evidenceDecides = (
  source: CarryoverSource,
  { id, snapshot }: Listed,
  sampled: boolean,
) =>
  snapshot.freshness !== "stale" &&
  !source.base.cutOff?.(id) &&
  (snapshot.sampled || (sampled && snapshot.coverage === "unknown"));

/** The newest of the read positions that are known, if any. */
const newest = (...times: (number | undefined)[]) => {
  const known = times.filter((time) => time !== undefined);
  return known.length ? Math.max(...known) : undefined;
};

/** Whether a row's preview, its newest message, is unread under NIP-RS: it is
 * someone else's and newer than every read position `readThrough` finds for
 * it. Undefined for a row with no preview. */
function previewUnread(
  source: CarryoverSource,
  { preview }: ActivityRow,
  readThrough: (messageId: string) => number | undefined,
) {
  if (!preview) return undefined;
  if (preview.pubkey === source.viewer) return false;
  const through = readThrough(preview.id);
  return through === undefined || preview.createdAt > through;
}

/** The relay row decides a channel the evidence cannot. */
function timelineUnread(
  source: CarryoverSource,
  state: ReadState,
  { id, row }: Listed,
  muted: ReadonlySet<string>,
) {
  const frontier = ownValue(state.frontiers, id);
  if (overrideActive(ownValue(state.overrides, id), frontier)) return true;
  if (muted.has(id)) return false;
  return previewUnread(source, row, (messageId) =>
    newest(
      effectiveFrontier(state, `msg:${messageId}`, id),
      ownValue(state.frontiers, `activity:${id}`),
    ),
  );
}

/** A listed thread's newest reply against NIP-RS. */
const threadUnread = (
  source: CarryoverSource,
  state: ReadState,
  row: ActivityRow,
) =>
  previewUnread(source, row, (messageId) =>
    newest(
      effectiveFrontier(state, `msg:${messageId}`, row.channelId, row.id),
      ownValue(state.frontiers, `thread-activity:${row.id}`),
    ),
  );

/** The channel's timeline when evidence cannot decide it. */
function timelineVerdict(
  source: CarryoverSource,
  state: ReadState,
  channel: Listed,
  muted: ReadonlySet<string>,
) {
  if (!channelStored(state, channel.id)) return false;
  const { id, dm, snapshot } = channel;
  return rowUnread(snapshot, dm, muted.has(id))
    ? true
    : timelineUnread(source, state, channel, muted);
}

/** The listed threads NIP-RS holds state for and shows no unread reply in,
 * when evidence cannot decide them. */
function threadVerdicts(
  source: CarryoverSource,
  state: ReadState,
  { id, threads }: Listed,
) {
  const unread = new Set(
    unreadThreads(source.base, id).map((item) => item.rootId),
  );
  return threads
    .filter((row) => !unread.has(row.id) && threadStored(state, id, row.id))
    .map((row) => ({ row, unread: threadUnread(source, state, row) }));
}

/** Every channel the relay lists can be decided: none is stale, and a
 * repair has sampled each since evidence was last emptied (or a cut-off
 * channel can be decided by its relay previews). */
export function evidenceReady(source: CarryoverSource, store: ActivityStore) {
  const state = source.readState();
  if (!storesAny(state)) return true;
  const channels = listedEvidence(source, store);
  if (channels.some(({ snapshot }) => snapshot.freshness === "stale"))
    return false;
  const sampled = channels.some(({ snapshot }) => snapshot.sampled);
  const muted = source.muted() ?? new Set<string>();
  return channels.every(
    (channel) =>
      evidenceDecides(source, channel, sampled) ||
      (!!source.base.cutOff?.(channel.id) &&
        timelineVerdict(source, state, channel, muted) !== undefined &&
        threadVerdicts(source, state, channel).every(
          ({ unread }) => unread !== undefined,
        )),
  );
}

/** Whether NIP-RS stores anything for this channel. */
function channelStored(state: ReadState, channelId: string) {
  const frontier = ownValue(state.frontiers, channelId);
  return (
    frontier !== undefined ||
    overrideActive(ownValue(state.overrides, channelId), frontier)
  );
}

/** The `carry_unread` intents for what NIP-RS shows as unread now: listed
 * channels, and listed threads, that have stored state. */
export function carryIntents(
  source: CarryoverSource,
  store: ActivityStore,
): ReadIntent[] {
  const state = source.readState();
  const muted = source.muted() ?? new Set<string>();
  const channels = listedEvidence(source, store);
  const sampled = channels.some(({ snapshot }) => snapshot.sampled);
  return channels.flatMap((channel) => {
    const { id: channelId } = channel;
    const decided = evidenceDecides(source, channel, sampled);
    const timeline = decided
      ? channelStored(state, channelId) &&
        rowUnread(channel.snapshot, channel.dm, muted.has(channelId))
      : timelineVerdict(source, state, channel, muted) !== false;
    const rowThreads = decided
      ? []
      : threadVerdicts(source, state, channel)
          .filter(({ unread }) => unread !== false)
          .map(({ row }) => row.id);
    return [
      ...(timeline ? [carryUnread({ channelId })] : []),
      ...[
        ...unreadThreads(source.base, channelId)
          .map(({ rootId }) => rootId)
          .filter((rootId) => threadStored(state, channelId, rootId)),
        ...rowThreads,
      ].map((rootId) => carryUnread({ channelId, rootId })),
    ];
  });
}

const carryUnread = (target: ActivityTarget): ReadIntent => ({
  type: "carry_unread",
  target,
});

/** A channel's listed threads with unread replies. */
const unreadThreads = (base: UnreadCapability, channelId: string) =>
  (base.activity(channelId).items ?? []).filter((item) => item.unreadCount > 0);

const threadStored = (state: ReadState, channelId: string, rootId: string) =>
  effectiveFrontier(state, `thread:${rootId}`, channelId) !== undefined;

type SetState = Extract<ReadIntent, { type: "set_state" }>;

/** `set_state` muted for each conversation the relay lists, other than a
 * thread, that sidebar preferences mute and its row does not. Never default:
 * a mute the relay holds that preferences lack was set elsewhere and the move
 * must not undo it. */
export function muteIntents(
  muted: ReadonlySet<string>,
  store: ActivityStore,
): SetState[] {
  return [...store.snapshot().rows.values()]
    .filter((row) => row.kind !== "thread" && muted.has(row.channelId))
    .filter((row) => !row.muted)
    .map((row) => ({
      type: "set_state",
      target: { channelId: row.channelId },
      state: "muted",
    }));
}

/** Sends `intents`, re-sending only those whose outcome is unknown, until
 * every outcome is known or the attempts run out. True when all are known. */
async function settle(store: ActivityStore, intents: readonly ReadIntent[]) {
  let left = intents;
  for (let attempt = 0; attempt < ATTEMPTS && left.length; attempt++) {
    const outcomes: readonly IntentOutcome[] = await store.carry(left);
    left = left.filter((_, index) => outcomes[index] === "unknown");
  }
  return !left.length;
}

/** The sidebar mutes, once the move can run: a read of the relay list has
 * succeeded this session, NIP-RS has settled and the mutes are known. */
function readyMutes(source: CarryoverSource, store: ActivityStore) {
  const { status } = store.snapshot();
  if (status !== "ready" || !store.isRefreshed) return;
  if (!nipRsSettled(source.base.sync())) return;
  store.setNipRsSettled(true);
  return source.muted();
}

const CARRY_BACKOFF_MS = 2_000;
const CARRY_BACKOFF_MAX_MS = 5 * 60_000;
const CARRY_EVIDENCE_ATTEMPTS = 10;

async function move(
  source: CarryoverSource,
  store: ActivityStore,
  proceed: (ready: boolean) => boolean,
) {
  await source.base.ensure().catch(() => {});
  const muted = readyMutes(source, store);
  if (!muted) return true;
  if (!store.isMutesMoved) {
    if (!(await settle(store, muteIntents(muted, store)))) return false;
    store.settleMutes();
  }
  if (!source.confirmed()) return true;
  if (!proceed(evidenceReady(source, store))) return "evidence";
  if (!(await settle(store, carryIntents(source, store)))) return false;
  store.settleCarryover();
  return true;
}

export function carryBackoff(failures: number, random: () => number) {
  return (
    Math.min(CARRY_BACKOFF_MAX_MS, CARRY_BACKOFF_MS * 2 ** failures) *
    (0.5 + random() / 2)
  );
}

const due = (source: CarryoverSource, store: ActivityStore) =>
  !store.isCarried && !!readyMutes(source, store);

function evidenceWait() {
  let unready = 0;
  return {
    proceed(ready: boolean) {
      unready = ready ? 0 : unready + 1;
      return ready || unready >= CARRY_EVIDENCE_ATTEMPTS;
    },
    unready: () => unready,
  };
}

function refreshFor(moved: false | "evidence", store: ActivityStore) {
  return moved === "evidence" ? store.sync() : Promise.resolve();
}

/** Runs the one-time NIP-RS carryover once ready: mutes first (`set_state`),
 * then `carry_unread` for every NIP-RS-unread channel and listed thread,
 * retrying unknowns until every outcome is known, then opening the write
 * hold via `store.settleCarryover()`. */
export function createCarryover(
  source: CarryoverSource,
  store: ActivityStore,
  random: () => number = Math.random,
) {
  let running: Promise<void> | undefined;
  let failures = 0;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const evidence = evidenceWait();
  const backoff = (moved: false | "evidence") =>
    moved === "evidence"
      ? carryBackoff(evidence.unready() - 1, random)
      : carryBackoff(failures++, random);
  async function attempt() {
    if (!due(source, store)) return;
    const moved = await move(source, store, evidence.proceed);
    if (moved === true || closed) return;
    waiting = setTimeout(() => {
      const retry = () => {
        waiting = undefined;
        void carryover.run();
      };
      void refreshFor(moved, store).then(retry, retry);
    }, backoff(moved));
  }
  const carryover = {
    run() {
      if (closed || waiting) return Promise.resolve();
      running ??= attempt().finally(() => {
        running = undefined;
      });
      return running;
    },
    dispose() {
      closed = true;
      clearTimeout(waiting);
    },
  };
  return carryover;
}
