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
import type { UnreadCapability, UnreadSnapshot } from "./unread";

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

/** Whether a channel row is unread from shared NIP-RS state, excluding
 * device-only per-message marks (`msg:`) which are never sent to the relay. */
function carryRowUnread(snapshot: UnreadSnapshot, dm: boolean, muted: boolean) {
  if (snapshot.manual !== "none") return true;
  const base = snapshot.row ?? snapshot;
  const markedCount = Math.max(
    snapshot.marked?.count ?? 0,
    snapshot.row?.markedCount ?? 0,
  );
  const markedAttention = snapshot.marked?.attention ?? 0;
  const observed = Math.max(0, (base.observedCount ?? 0) - markedCount);
  const attention = Math.max(0, (base.attentionCount ?? 0) - markedAttention);
  return observed > 0 && (dm || !muted || attention > 0);
}

/** The channel's timeline when evidence cannot decide it. */
function timelineVerdict(
  source: CarryoverSource,
  state: ReadState,
  channel: Listed,
  muted: ReadonlySet<string>,
) {
  if (!channelStored(state, channel.id)) return false;
  const { id, dm, snapshot } = channel;
  return carryRowUnread(snapshot, dm, muted.has(id))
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
        carryRowUnread(channel.snapshot, channel.dm, muted.has(channelId))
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

/** A channel's listed threads with shared (non-device-mark) unread replies. */
const unreadThreads = (base: UnreadCapability, channelId: string) =>
  (base.activity(channelId).items ?? []).filter(
    (item) => item.unreadCount - (item.marked ?? 0) > 0,
  );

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

/** Sends `intents`, re-sending only those whose outcome is unknown on a 200
 * response, and stopping immediately on any failed HTTP request or `Retry-After`
 * wait so the caller honours backoff and rate limits. */
async function settle(
  store: ActivityStore,
  intents: readonly ReadIntent[],
): Promise<{ done: boolean; retryAfterMs: number }> {
  let left = intents;
  for (let attempt = 0; attempt < ATTEMPTS && left.length; attempt++) {
    const { outcomes, retryAfterMs, failed } = await store.carry(left);
    left = left.filter((_, index) => outcomes[index] === "unknown");
    if (failed || retryAfterMs > 0) return { done: false, retryAfterMs };
  }
  return { done: !left.length, retryAfterMs: 0 };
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

type MoveOutcome =
  | { kind: "done" }
  | { kind: "evidence" }
  | { kind: "retry"; retryAfterMs: number };

async function move(
  source: CarryoverSource,
  store: ActivityStore,
  proceed: (ready: boolean) => boolean,
): Promise<MoveOutcome> {
  await source.base.ensure().catch(() => {});
  const muted = readyMutes(source, store);
  if (!muted) return { kind: "done" };
  if (!store.isMutesMoved) {
    const res = await settle(store, muteIntents(muted, store));
    if (!res.done) return { kind: "retry", retryAfterMs: res.retryAfterMs };
    store.settleMutes();
  }
  if (!source.confirmed()) return { kind: "done" };
  if (!proceed(evidenceReady(source, store))) return { kind: "evidence" };
  const res = await settle(store, carryIntents(source, store));
  if (!res.done) return { kind: "retry", retryAfterMs: res.retryAfterMs };
  store.settleCarryover();
  return { kind: "done" };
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

function refreshFor(moved: MoveOutcome, store: ActivityStore) {
  return moved.kind === "evidence" ? store.sync() : Promise.resolve();
}

/** Runs the one-time NIP-RS carryover once ready: mutes first (`set_state`),
 * then `carry_unread` for every NIP-RS-unread channel and listed thread,
 * retrying unknowns (honouring `Retry-After`) until every outcome is known,
 * then opening the write hold via `store.settleCarryover()`. */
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
  const backoff = (moved: Exclude<MoveOutcome, { kind: "done" }>) =>
    moved.kind === "evidence"
      ? carryBackoff(evidence.unready() - 1, random)
      : Math.max(moved.retryAfterMs, carryBackoff(failures++, random));
  async function attempt() {
    if (!due(source, store)) return;
    const moved = await move(source, store, evidence.proceed);
    if (moved.kind === "done" || closed) return;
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

/** After mutes have moved, only preference changes made after the baseline are
 * sent with `set_state`, so a mute set on another device is never undone by
 * stale preferences. An unknown outcome stays unsettled until either a resend
 * gets a known outcome or a post-write `since` read confirms the relay row. */
export function followMutes(
  store: ActivityStore,
  muted: () => ReadonlySet<string> | undefined,
  random: () => number = Math.random,
) {
  const follower = new MuteFollower(store, muted, random);
  return Object.assign(follower.follow, {
    hasUnsettled: () => follower.hasUnsettled(),
    dispose: () => follower.dispose(),
  });
}

const relayListsMoved = (store: ActivityStore) =>
  store.isMutesMoved &&
  store.isRefreshed &&
  store.snapshot().status === "ready";

class MuteFollower {
  private running = false;
  private again = false;
  private failures = 0;
  private baseline: Set<string> | undefined;
  /** Channels whose last write outcome was `"unknown"`, mapped to the
   * `sinceReadStarted` count when that unknown outcome arrived so neither a
   * stale cached row nor an overlapping pre-write read can prematurely settle
   * a reversed preference. */
  private readonly unsettled = new Map<string, number>();
  /** Last state confirmed written by an `"applied"` response, so a reversed
   * preference never settles against a stale cached row before the post-write
   * `since` read lands (e.g. when the write response omitted `rows`). */
  private readonly written = new Map<string, SetState["state"]>();
  private waiting: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(
    private readonly store: ActivityStore,
    private readonly muted: () => ReadonlySet<string> | undefined,
    private readonly random: () => number,
  ) {}

  follow = () => {
    if (this.closed || this.waiting) return;
    if (this.running) {
      this.again = true;
      return;
    }
    const changes = this.changes();
    if (changes.length) this.start(changes);
    else this.failures = 0;
  };

  hasUnsettled() {
    return this.unsettled.size > 0;
  }

  dispose() {
    this.closed = true;
    clearTimeout(this.waiting);
  }

  private settle(
    channelId: string,
    state: SetState["state"],
    written?: SetState["state"],
  ) {
    this.unsettled.delete(channelId);
    if (written) this.written.set(channelId, written);
    else this.written.delete(channelId);
    if (state === "muted") this.baseline?.add(channelId);
    else this.baseline?.delete(channelId);
  }

  private changes() {
    const muted = this.muted();
    if (!muted) return [];
    this.baseline ??= new Set(muted);
    if (!relayListsMoved(this.store)) return [];
    const rows = [...this.store.snapshot().rows.values()];
    this.dropUnlisted(muted, rows);
    return rows.flatMap((row) => this.change(row, muted));
  }

  private dropUnlisted(
    muted: ReadonlySet<string>,
    rows: readonly ActivityRow[],
  ) {
    const listed = new Set(
      rows.filter((row) => row.kind !== "thread").map((row) => row.channelId),
    );
    for (const channelId of this.baseline ?? [])
      if (!muted.has(channelId) && !listed.has(channelId))
        this.baseline?.delete(channelId);
    for (const channelId of this.written.keys())
      if (!listed.has(channelId)) this.written.delete(channelId);
  }

  private change(row: ActivityRow, muted: ReadonlySet<string>): SetState[] {
    if (row.kind === "thread") return [];
    const { channelId } = row;
    const wanted = muted.has(channelId);
    const unsettledAt = this.unsettled.get(channelId);
    const changed =
      wanted !== this.baseline?.has(channelId) || unsettledAt !== undefined;
    if (!changed) return [];
    const state = wanted ? "muted" : "default";
    // Require either a differing relay row, a post-write `since` read after an
    // unknown outcome, or a change from the last applied write before settling.
    const postWriteConfirmed =
      unsettledAt === undefined || this.store.sinceReadCompleted > unsettledAt;
    const lastWritten = this.written.get(channelId);
    if (
      wanted !== row.muted ||
      !postWriteConfirmed ||
      (lastWritten !== undefined && lastWritten !== state)
    )
      return [{ type: "set_state", target: { channelId }, state }];
    this.settle(channelId, state);
    return [];
  }

  private start(changes: readonly SetState[]) {
    this.running = true;
    void this.send(changes).finally(() => {
      this.running = false;
      if (!this.again) return;
      this.again = false;
      this.follow();
    });
  }

  private async send(changes: readonly SetState[]) {
    const result = await this.store.carry(changes).catch(() => ({
      outcomes: [] as readonly IntentOutcome[],
      retryAfterMs: 0,
      failed: true,
      sinceReadStarted: this.store.sinceReadStarted,
    }));
    if (this.closed) return;
    let lost = false;
    const readSeq = result.sinceReadStarted;
    changes.forEach(({ target, state }, index) => {
      const outcome = result.outcomes[index];
      if (outcome && outcome !== "unknown")
        this.settle(
          target.channelId,
          state,
          outcome === "applied" ? state : undefined,
        );
      else {
        lost = true;
        this.unsettled.set(target.channelId, readSeq);
      }
    });
    if (!lost) {
      this.failures = 0;
      return;
    }
    this.waiting = setTimeout(
      () => {
        this.waiting = undefined;
        this.follow();
      },
      Math.max(result.retryAfterMs, carryBackoff(this.failures++, this.random)),
    );
  }
}
