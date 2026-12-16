/**
 * One community's `/buzz/v1` activity list for one viewer: the rows, the
 * marker, the last totals the relay sent, and the writes that change them.
 * It follows `docs/buzz-v1-activity.md` "What a client does" in block/buzz:
 * a first page fills the list, a `since` read keeps it current, and the list
 * and marker survive restarts so a start is a `since` read.
 */

import { freezeArray } from "../../shared/freeze-array";
import {
  ACTIVITY_MAX_INTENTS,
  ACTIVITY_PAGE_LIMIT,
  activityQuery,
  activityRowWire,
  intentWire,
  parseActivityPage,
  parseIntentResponse,
  type ActivityApiHost,
  type ActivityPage,
  type ActivityRow,
  type ActivityTotals,
  type IntentOutcome,
  type ReadIntent,
} from "./activity-api";
import type { ActivityFlagStorage, ActivityStorage } from "./activity-storage";

/** `empty`: never loaded. `stale`: the last read failed; the rows shown are
 * the last good ones. */
export type ActivityStatus = "empty" | "loading" | "ready" | "stale";

export type ActivityState = Readonly<{
  status: ActivityStatus;
  rows: ReadonlyMap<string, ActivityRow>;
  totals: ActivityTotals | null;
}>;

/** The most rows the list holds in memory and in `localStorage` (~2 MB max).
 * Past this cap, read and unmuted rows are evicted oldest first. */
export const LIST_MAX_ROWS = 5_000;
/** The first-page fill stops at the row cap; `since` keeps what it holds current. */
const FILL_PAGES = LIST_MAX_ROWS / ACTIVITY_PAGE_LIMIT;
const SETTLE_SAMPLES_MAX = 200;
const SETTLE_PENDING_MAX = 500;

export type CarryResult = Readonly<{
  outcomes: readonly IntentOutcome[];
  retryAfterMs: number;
  failed: boolean;
  /** `sinceReadStarted` observed right when the write settled, before any
   * post-write `sync()` begins, so callers can require a read started *after*
   * the write to confirm an `"unknown"` outcome. */
  sinceReadStarted: number;
}>;

export type ActivityHealthSnapshot = Readonly<{
  writes: Readonly<{
    applied: number;
    blocked: number;
    invalid: number;
    unknown: number;
    held: number;
    dropped: number;
  }>;
  reads: Readonly<{
    since: number;
    fill: number;
    reset: number;
    failures: number;
    retryAfter: number;
  }>;
  settleSamples: readonly number[];
}>;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 5 * 60_000;
/** The longest `Retry-After` honoured, so a huge one can't overflow a timer
 * into an immediate retry. */
const RETRY_AFTER_MAX_MS = 60 * 60_000;
/** Maximum intents held in memory while carryover or NIP-RS settle gates are
 * closed; past this cap, the oldest held intents are dropped. */
export const MAX_HELD_INTENTS = 1_000;
const CONVERSATIONS = new Set(["channel", "dm", "solo"]);

export const activityRowKey = (row: Pick<ActivityRow, "kind" | "id">) =>
  `${row.kind}:${row.id}`;

class ActivityReadError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number,
  ) {
    super(`Relay read state failed (${status})`);
  }
}

/** `Retry-After` in seconds or as an HTTP date; 0 when absent or unreadable. */
function retryAfter(response: Response, now: number) {
  const value = response.headers.get("retry-after");
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

/** The saved list, parsed again as a relay page, or undefined when it is
 * missing or unreadable (the next start reads page one). */
function loadSaved(storage: ActivityStorage): ActivityPage | undefined {
  try {
    const raw = storage.load() as Record<string, unknown> | undefined;
    if (raw?.v !== 1 || typeof raw.marker !== "string") return;
    return parseActivityPage(
      {
        rows: raw.rows,
        totals: raw.totals,
        marker: raw.marker,
      },
      LIST_MAX_ROWS,
    );
  } catch {
    return;
  }
}

function loadFlags(storage?: ActivityFlagStorage) {
  try {
    const raw = storage?.load() as Record<string, unknown> | null | undefined;
    if (raw?.v !== 1) return { carried: false, mutesMoved: false };
    return {
      carried: raw.carried === true,
      mutesMoved: raw.mutesMoved === true,
    };
  } catch {
    return { carried: false, mutesMoved: false };
  }
}

export type ActivityStoreOptions = Readonly<{
  host: ActivityApiHost;
  storage: ActivityStorage;
  now?: () => number;
  random?: () => number;
  /** Initial carryover gate (default `false`: writes held until opened). */
  carried?: boolean;
  /** Initial NIP-RS settled gate (default `false`: writes held until opened). */
  nipRsSettled?: boolean;
}>;

/** A live message as the contract's client rule reads it. */
export type LiveActivityMessage = Readonly<{
  channelId: string;
  id: string;
  pubkey: string;
  createdAt: number;
  rootId?: string | undefined;
  broadcast: boolean;
  agents: boolean;
  own: boolean;
}>;

type HeldIntent = Readonly<{
  intent: ReadIntent;
  at: number | undefined;
  previewId: string | null | undefined;
}>;

/** The row an intent leaves until the relay answers. */
function optimistic(intent: ReadIntent, row: ActivityRow): ActivityRow {
  switch (intent.type) {
    case "mark_through":
      return { ...row, unread: false };
    case "mark_unread":
      // A muted row is never unread; the flag shows once it is unmuted.
      return { ...row, unread: !row.muted };
    default:
      return row;
  }
}

/** The rows and totals in memory, and every local change to them. Totals
 * move with a row's unread between relay reads; the next read's totals
 * replace the estimate. */
class ActivityList {
  rows: Map<string, ActivityRow>;
  totals: ActivityTotals | null;
  marker: string | null;

  constructor(page?: ActivityPage) {
    this.rows = new Map(page?.rows.map((row) => [activityRowKey(row), row]));
    this.totals = page?.totals ?? null;
    this.marker = page?.marker ?? null;
  }

  put(next: ActivityRow, estimate: boolean) {
    const key = activityRowKey(next);
    if (estimate) this.adjust(this.rows.get(key), next);
    this.rows.set(key, next);
  }

  private adjust(previous: ActivityRow | undefined, next: ActivityRow) {
    const current = this.totals;
    if (!current || previous?.unread === next.unread) return;
    const row = next.unread ? next : previous;
    if (!row) return;
    const count = current[row.kind] + (next.unread ? 1 : -1);
    this.totals = Object.freeze({ ...current, [row.kind]: Math.max(0, count) });
  }

  /** Drops removed rows and any threads belonging to removed conversations in
   * one pass. */
  private drop(removed: ActivityPage["removed"]) {
    if (!removed.length) return;
    const keys = new Set(removed.map(activityRowKey));
    const left = new Set(
      removed
        .filter((entry) => CONVERSATIONS.has(entry.kind))
        .map((entry) => entry.id),
    );
    for (const [key, row] of this.rows) {
      const leftWith = row.kind === "thread" && left.has(row.channelId);
      if (leftWith || keys.has(key)) this.rows.delete(key);
    }
  }

  /** Keeps the list within `LIST_MAX_ROWS`: read and unmuted rows go first,
   * oldest first. Totals stay the relay's. */
  trim() {
    const over = this.rows.size - LIST_MAX_ROWS;
    if (over <= 0) return;
    const kept = (row: ActivityRow) => Number(row.unread || row.muted);
    const order = [...this.rows].sort(
      ([, a], [, b]) => kept(a) - kept(b) || a.at - b.at,
    );
    for (const [key] of order.slice(0, over)) this.rows.delete(key);
  }

  apply(page: ActivityPage) {
    for (const row of page.rows) this.put(row, false);
    this.drop(page.removed);
    this.trim();
    if (page.totals) this.totals = page.totals;
    if (page.marker) this.marker = page.marker;
  }

  conversationKey(channelId: string) {
    return [...CONVERSATIONS]
      .map((kind) => `${kind}:${channelId}`)
      .find((key) => this.rows.has(key));
  }

  private targetKey(intent: ReadIntent) {
    return intent.target.rootId
      ? `thread:${intent.target.rootId}`
      : this.conversationKey(intent.target.channelId);
  }

  /** Applies `intent` to its row, if listed; returns the row it had. */
  intend(intent: ReadIntent) {
    const key = this.targetKey(intent);
    const row = key ? this.rows.get(key) : undefined;
    if (!row) return;
    this.put(optimistic(intent, row), true);
    return row;
  }

  /** The confirmed row targeted by `intent`, if currently listed. */
  rowFor(intent: ReadIntent) {
    const key = this.targetKey(intent);
    return key ? this.rows.get(key) : undefined;
  }

  /** Whether a held intent still applies to the confirmed row for
   * `entry.intent`. Non-`mark_through` intents (such as `mark_unread`) stay
   * active once their row is listed, even if queued before the first read.
   * A `mark_through` stays active when the row's preview is the marked
   * message itself, or still matches the preview captured when queued
   * (falling back to `at` when the row had no preview, since live `observe`
   * writes client `at` while the relay writes its arrival `at`). */
  matches(entry: HeldIntent) {
    const row = this.rowFor(entry.intent);
    if (!row) return false;
    if (entry.intent.type !== "mark_through") return true;
    const previewId = row.preview?.id ?? null;
    if (previewId === entry.intent.messageId) return true;
    if (entry.at === undefined) return previewId === null;
    if (entry.previewId !== null) return previewId === entry.previewId;
    return previewId === null && row.at === entry.at;
  }

  /** A shallow copy with still-applicable held intents overlaid for
   * `snapshot()` without mutating the confirmed list that `persist()` saves. */
  withHeld(entries: readonly HeldIntent[]) {
    if (!entries.length) return this;
    const view = new ActivityList();
    view.rows = new Map(this.rows);
    view.totals = this.totals;
    view.marker = this.marker;
    for (const entry of entries) {
      if (this.matches(entry)) view.intend(entry.intent);
    }
    return view;
  }

  /** Your own post moves your read position to it; anyone else's makes an
   * unmuted row unread. True when a listed row changed. */
  observe(message: LiveActivityMessage, at: number) {
    const thread =
      !!message.rootId && this.touch(`thread:${message.rootId}`, message, at);
    const timeline = !message.rootId || message.broadcast;
    const conversation =
      timeline &&
      !message.agents &&
      this.touch(this.conversationKey(message.channelId), message, at);
    return thread || conversation;
  }

  private touch(
    key: string | undefined,
    message: LiveActivityMessage,
    at: number,
  ) {
    const row = key ? this.rows.get(key) : undefined;
    if (!row) return false;
    const { id, pubkey, createdAt } = message;
    const unread = !message.own && (row.unread || !row.muted);
    this.put({ ...row, at, preview: { id, pubkey, createdAt }, unread }, true);
    return true;
  }

  wire() {
    return [...this.rows.values()].map(activityRowWire);
  }
}

/** When a failed read may run again: exponential backoff with jitter, or
 * the relay's `Retry-After` when that is longer. */
function retryDelay(error: unknown, failures: number, random: () => number) {
  const backoff = Math.min(
    BACKOFF_MAX_MS,
    BACKOFF_BASE_MS * 2 ** (failures - 1),
  );
  const asked = error instanceof ActivityReadError ? error.retryAfterMs : 0;
  const capped = Math.min(RETRY_AFTER_MAX_MS, asked);
  return Math.max(capped, backoff * (0.5 + random() / 2));
}

export class ActivityStore {
  private readonly host: ActivityApiHost;
  private readonly storage: ActivityStorage;
  private readonly now: () => number;
  private readonly random: () => number;
  private list: ActivityList;
  private status: ActivityStatus;
  private failures = 0;
  private retryAt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private reading: Promise<void> | undefined;
  private again = false;
  private closed = false;
  /** Monotonic sequence numbers for `since` reads that started and completed
   * without a reset, used by shadow persistence checks. */
  private sinceStarted = 0;
  private sinceCompleted = 0;
  /** Bumped by `clear`, so a read or write begun before it is dropped. */
  private epoch = 0;
  private refreshed = false;
  private carried: boolean;
  private mutesMoved: boolean;
  private flagsOwed = false;
  private nipRsSettled: boolean;
  private held: HeldIntent[] = [];
  private heldDropped = 0;
  private heldFailures = 0;
  private heldRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private flushingHeld = false;
  private readonly inFlight = new Set<ReadIntent>();
  private readonly writeOutcomes = {
    applied: 0,
    blocked: 0,
    invalid: 0,
    unknown: 0,
  };
  private readonly readCounts = {
    since: 0,
    fill: 0,
    reset: 0,
    failures: 0,
    retryAfter: 0,
  };
  private readonly settleStarted = new Map<string, number[]>();
  private readonly settleSamples: number[] = [];
  /** Monotonic counter incremented whenever health metrics (write outcomes,
   * read counts, held queue, or settle samples) change, so subscribers can
   * detect health updates in O(1) without calling `snapshot()`. */
  private healthSeq = 0;
  private writing: Promise<unknown> = Promise.resolve();
  private state: ActivityState | undefined;
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<() => void>();

  constructor({
    host,
    storage,
    now,
    random,
    carried,
    nipRsSettled = false,
  }: ActivityStoreOptions) {
    this.host = host;
    this.storage = storage;
    this.now = now ?? Date.now;
    this.random = random ?? Math.random;
    const flags = loadFlags(storage.flags);
    this.carried = carried ?? flags.carried;
    this.mutesMoved = flags.mutesMoved;
    this.nipRsSettled = nipRsSettled;
    const saved = loadSaved(storage);
    this.list = new ActivityList(saved);
    this.status = saved ? "ready" : "empty";
  }

  get relayStatus(): ActivityStatus {
    return this.status;
  }

  get isRefreshed() {
    return this.refreshed;
  }
  get isCarried() {
    return this.carried;
  }

  get isMutesMoved() {
    return this.mutesMoved;
  }

  get isNipRsSettled() {
    return this.nipRsSettled;
  }

  get writesOpen() {
    return this.carried && this.nipRsSettled;
  }

  get heldCount() {
    return this.held.length;
  }

  get droppedHeldCount() {
    return this.heldDropped;
  }

  get hasAnyPendingWrite() {
    return this.held.length > 0 || this.inFlight.size > 0;
  }

  /** Precomputed set of target keys with held or in-flight writes (`channelId`
   * for channel-wide writes, `channelId/rootId` for thread writes) so shadow
   * comparison can check pending writes in O(1) per mismatch. */
  pendingWriteKeys(): ReadonlySet<string> {
    const keys = new Set<string>();
    const add = (intent: ReadIntent) => {
      keys.add(
        intent.target.rootId === undefined
          ? intent.target.channelId
          : `${intent.target.channelId}/${intent.target.rootId}`,
      );
    };
    for (const entry of this.held) add(entry.intent);
    for (const intent of this.inFlight) add(intent);
    return keys;
  }

  /** Whether any held or in-flight write currently targets this scope. */
  hasPendingWrite(channelId: string, rootId?: string): boolean {
    const keys = this.pendingWriteKeys();
    return (
      keys.has(channelId) ||
      (rootId !== undefined && keys.has(`${channelId}/${rootId}`))
    );
  }

  get healthVersion(): number {
    return this.healthSeq;
  }

  /** Point-in-time snapshot of write outcomes, read counts, and settle latencies. */
  healthSnapshot(): ActivityHealthSnapshot {
    return Object.freeze({
      writes: Object.freeze({
        ...this.writeOutcomes,
        held: this.held.length,
        dropped: this.heldDropped,
      }),
      reads: Object.freeze({ ...this.readCounts }),
      settleSamples: freezeArray([...this.settleSamples]),
    });
  }

  private recordSettleStart(intents: readonly ReadIntent[]) {
    const t = this.now();
    for (const intent of intents) {
      if (intent.type !== "mark_through") continue;
      const key = `${intent.target.channelId}/${intent.target.rootId ?? ""}`;
      let queue = this.settleStarted.get(key);
      if (!queue) {
        if (this.settleStarted.size >= SETTLE_PENDING_MAX) {
          const oldest = this.settleStarted.keys().next().value;
          if (oldest !== undefined) this.settleStarted.delete(oldest);
        }
        queue = [];
        this.settleStarted.set(key, queue);
      }
      queue.push(t);
      if (queue.length > 10) queue.shift();
    }
  }

  private recordSettleDone(rows: Iterable<ActivityRow>) {
    if (!this.settleStarted.size) return;
    const t = this.now();
    for (const row of rows) {
      if (row.unread) continue;
      const key =
        row.kind === "thread"
          ? `${row.channelId}/${row.id}`
          : `${row.channelId}/`;
      const queue = this.settleStarted.get(key);
      const started = queue?.shift();
      if (started === undefined) continue;
      if (!queue?.length) this.settleStarted.delete(key);
      this.settleSamples.push(Math.max(0, t - started));
      if (this.settleSamples.length > SETTLE_SAMPLES_MAX)
        this.settleSamples.shift();
      this.healthSeq++;
    }
  }

  get sinceReadStarted() {
    return this.sinceStarted;
  }

  get sinceReadCompleted() {
    return this.sinceCompleted;
  }

  /** Opens or closes the carryover write gate; flushes held intents once both
   * gates are open. */
  setCarried(value = true) {
    if (this.closed || this.carried === value) return;
    this.carried = value;
    if (this.writesOpen) this.flushHeld();
    this.emit();
  }

  /** Marks one-time NIP-RS carryover done, persists the flag, and opens the
   * write hold once NIP-RS has settled. */
  settleCarryover() {
    if (this.closed || this.carried) return;
    this.carried = true;
    this.persistFlags();
    if (this.writesOpen) this.flushHeld();
    this.emit();
  }

  /** Marks one-time mute move done and persists the flag. */
  settleMutes() {
    if (this.closed || this.mutesMoved) return;
    this.mutesMoved = true;
    this.persistFlags();
    this.emit();
  }
  /** Opens or closes the NIP-RS settled write gate; flushes held intents once
   * both gates are open. */
  setNipRsSettled(value = true) {
    if (this.closed || this.nipRsSettled === value) return;
    this.nipRsSettled = value;
    if (this.writesOpen) this.flushHeld();
    this.emit();
  }

  /** A copy per change, so a consumer can compare snapshots by identity.
   * Held intents are overlaid here only, never written into `this.list`. */
  snapshot = (): ActivityState => {
    if (!this.state) {
      const view = this.held.length ? this.list.withHeld(this.held) : undefined;
      this.state = Object.freeze({
        status: this.status,
        rows: view ? view.rows : new Map(this.list.rows),
        totals: (view ?? this.list).totals,
      });
    }
    return this.state;
  };

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private emit() {
    this.state = undefined;
    if (this.closed) return;
    for (const listener of [...this.listeners]) listener();
  }

  private persistFlags() {
    if (this.closed || !this.storage.flags) return;
    const saved = loadFlags(this.storage.flags);
    this.flagsOwed = !this.storage.flags.save({
      v: 1,
      carried: this.carried || saved.carried,
      mutesMoved: this.mutesMoved || saved.mutesMoved,
    });
  }

  private persist() {
    if (this.closed) return;
    if (this.flagsOwed) this.persistFlags();
    if (this.list.marker === null) return;
    this.storage.save({
      v: 1,
      marker: this.list.marker,
      rows: this.list.wire(),
      totals: this.list.totals,
    });
  }

  private async request(path: string, body?: unknown) {
    const response = await this.host.request(path, body, this.lifetime.signal);
    if (!response.ok)
      throw new ActivityReadError(
        response.status,
        retryAfter(response, this.now()),
      );
    return response.json() as Promise<unknown>;
  }

  private async readPage(read: Parameters<typeof activityQuery>[0]) {
    return parseActivityPage(await this.request(activityQuery(read)));
  }

  /** Page one and its followers into a fresh list. */
  private async fill() {
    const first = await this.readPage({});
    const list = new ActivityList(first);
    let page = first;
    for (let pages = 1; page.next && pages < FILL_PAGES; pages++) {
      page = await this.readPage({ before: page.next });
      list.apply({ ...page, totals: null, marker: null });
    }
    return list;
  }

  /** The list after one read: `list` with a `since` page applied, or a
   * fresh one from page one. */
  private async readOnce(list: ActivityList) {
    if (list.marker !== null) {
      const seq = ++this.sinceStarted;
      const page = await this.readPage({ since: list.marker });
      if (!page.reset) {
        list.apply(page);
        return {
          list,
          sinceSeq: seq,
          kind: "since" as const,
          resets: 0,
          changedRows: page.rows,
        };
      }
      return {
        list: await this.fill(),
        sinceSeq: undefined,
        kind: "fill" as const,
        resets: 1,
        changedRows: undefined,
      };
    }
    return {
      list: await this.fill(),
      sinceSeq: undefined,
      kind: "fill" as const,
      resets: 0,
      changedRows: undefined,
    };
  }

  private failed(error: unknown) {
    this.failures++;
    this.readCounts.failures++;
    if (error instanceof ActivityReadError && error.retryAfterMs > 0)
      this.readCounts.retryAfter++;
    this.healthSeq++;
    const wait = retryDelay(error, this.failures, this.random);
    this.retryAt = this.now() + wait;
    const known = this.list.rows.size || this.list.marker !== null;
    this.status = known ? "stale" : "empty";
    clearTimeout(this.retryTimer);
    // Timers can fire a little early against the clock: this read is due.
    this.retryTimer = setTimeout(() => {
      this.retryAt = 0;
      void this.sync();
    }, wait);
  }

  private async readAndApply() {
    const epoch = this.epoch;
    try {
      const {
        list: next,
        sinceSeq,
        kind,
        resets,
        changedRows,
      } = await this.readOnce(this.list);
      // Cleared or closed meanwhile: this read was for what came before.
      if (this.closed || epoch !== this.epoch) return;
      this.list = next;
      this.readCounts.reset += resets;
      this.readCounts[kind]++;
      this.healthSeq++;
      if (sinceSeq !== undefined) this.sinceCompleted = sinceSeq;
      this.recordSettleDone(changedRows ?? this.list.rows.values());
      this.refreshed = true;
      this.failures = 0;
      this.retryAt = 0;
      this.status = "ready";
      this.persist();
    } catch (error) {
      if (this.closed || epoch !== this.epoch) return;
      this.failed(error);
      this.again = false;
    }
  }

  private async run() {
    do {
      this.again = false;
      if (this.status === "empty") this.status = "loading";
      this.emit();
      await this.readAndApply();
      this.emit();
    } while (this.again && !this.closed);
  }

  /** Reads `since` (or page one with no marker). Concurrent calls share one
   * read, plus one more after it when asked meanwhile. Waits out a backoff. */
  sync = (): Promise<void> => {
    if (this.closed || this.now() < this.retryAt) return Promise.resolve();
    if (this.reading) {
      this.again = true;
      return this.reading;
    }
    this.reading = this.run().finally(() => {
      this.reading = undefined;
    });
    return this.reading;
  };

  /** The relay's outcomes, every one unknown when the request failed, plus
   * any capped `Retry-After` wait from an HTTP 429/503 error. */
  private async write(intents: readonly ReadIntent[]) {
    for (const intent of intents) this.inFlight.add(intent);
    try {
      const body = { intents: intents.map(intentWire) };
      const parsed = parseIntentResponse(
        await this.request("/me/read-state", body),
        intents.length,
      );
      for (const outcome of parsed.outcomes) this.writeOutcomes[outcome]++;
      this.healthSeq++;
      return {
        ...parsed,
        retryAfterMs: 0,
        failed: false,
        error: undefined as unknown,
      };
    } catch (error) {
      this.writeOutcomes.unknown += intents.length;
      this.healthSeq++;
      const asked = error instanceof ActivityReadError ? error.retryAfterMs : 0;
      return {
        outcomes: intents.map(() => "unknown" as const),
        rows: [],
        retryAfterMs: Math.min(RETRY_AFTER_MAX_MS, asked),
        failed: true,
        error,
      };
    } finally {
      for (const intent of intents) this.inFlight.delete(intent);
    }
  }

  /** Sends one batch and settles it: a mark the relay did not apply gives its
   * row back, and the rows the relay answers with replace the estimates. */
  private async post(
    batch: readonly ReadIntent[],
    before: readonly (ActivityRow | undefined)[],
  ) {
    const epoch = this.epoch;
    const { outcomes, rows } = await this.write(batch);
    if (this.closed || epoch !== this.epoch) return;
    for (let at = batch.length - 1; at >= 0; at--) {
      const row = before[at];
      if (row && outcomes[at] !== "applied") this.list.put(row, true);
    }
    for (const row of rows) this.list.put(row, true);
    this.recordSettleDone(rows);
    this.list.trim();
    this.persist();
    this.emit();
  }

  /** Resolves once every dispatched write currently in flight has settled. */
  whenFlushed = (): Promise<void> => this.writing.then(() => {});

  private enqueueWrite(epoch: number, intents: readonly ReadIntent[]) {
    const job = async () => {
      for (let at = 0; at < intents.length; at += ACTIVITY_MAX_INTENTS) {
        if (this.closed || epoch !== this.epoch) return;
        const batch = intents.slice(at, at + ACTIVITY_MAX_INTENTS);
        // Capture `before` right before each batch so an earlier batch or live
        // update is never overwritten by a stale pre-flush row snapshot.
        const before = batch.map((intent) => this.list.intend(intent));
        this.emit();
        this.recordSettleStart(batch);
        await this.post(batch, before);
      }
    };
    const result = this.writing.then(job);
    this.writing = result.catch(() => {});
    return result;
  }

  private flushHeld() {
    if (
      this.closed ||
      !this.writesOpen ||
      !this.held.length ||
      this.flushingHeld
    )
      return;
    clearTimeout(this.heldRetryTimer);
    this.heldRetryTimer = undefined;
    this.flushingHeld = true;
    const epoch = this.epoch;
    const job = async () => {
      try {
        while (
          !this.closed &&
          epoch === this.epoch &&
          this.writesOpen &&
          this.held.length
        ) {
          const batch = this.held.slice(0, ACTIVITY_MAX_INTENTS);
          const intents = batch.map((entry) => entry.intent);
          this.recordSettleStart(intents);
          const { outcomes, rows, error } = await this.write(intents);
          if (this.closed || epoch !== this.epoch) return;
          const retry: HeldIntent[] = [];
          for (let at = 0; at < batch.length; at++) {
            const entry = batch[at] as HeldIntent;
            const outcome = outcomes[at];
            if (outcome === "unknown") {
              retry.push(entry);
            } else if (outcome === "applied" && this.list.matches(entry)) {
              this.list.intend(entry.intent);
            }
          }
          this.held.splice(0, batch.length, ...retry);
          for (const row of rows) this.list.put(row, true);
          this.list.trim();
          this.recordSettleDone(rows);
          this.persist();
          this.emit();
          if (retry.length) {
            const delay = retryDelay(error, ++this.heldFailures, this.random);
            this.heldRetryTimer = setTimeout(() => {
              this.heldRetryTimer = undefined;
              this.flushHeld();
            }, delay);
            return;
          }
          this.heldFailures = 0;
        }
        if (!this.closed && epoch === this.epoch && !this.held.length)
          void this.sync();
      } finally {
        this.flushingHeld = false;
      }
    };
    const result = this.writing.then(job);
    this.writing = result.catch(() => {});
  }

  /** Sends marks one request at a time, in the order asked: their rows change
   * at once, and a mark the relay did not apply is undone. Until both
   * `carried` and `nipRsSettled` are true (or while earlier held marks are
   * still draining), intents wait in an ordered bounded queue (cap
   * `MAX_HELD_INTENTS`, dropping oldest) and only overlay `snapshot()`, never
   * mutating the persisted list; `send` returns right after queueing. A `since`
   * read afterwards brings the totals the write changed. A mark asked for
   * before a `clear` sends nothing after it. */
  send = async (intents: readonly ReadIntent[]) => {
    if (this.closed || !intents.length) return;
    const epoch = this.epoch;
    if (!this.writesOpen || this.held.length > 0) {
      for (const intent of intents) {
        const current = this.list.rowFor(intent);
        this.held.push({
          intent,
          at: current?.at,
          previewId: current ? (current.preview?.id ?? null) : undefined,
        });
      }
      if (this.held.length > MAX_HELD_INTENTS) {
        const drop = this.held.length - MAX_HELD_INTENTS;
        this.held.splice(0, drop);
        this.heldDropped += drop;
      }
      this.healthSeq++;
      this.emit();
      if (this.writesOpen) this.flushHeld();
      return;
    }
    if (intents.length <= ACTIVITY_MAX_INTENTS) {
      const before = intents.map((intent) => this.list.intend(intent));
      this.emit();
      const job = async () => {
        if (this.closed || epoch !== this.epoch) return;
        this.recordSettleStart(intents);
        await this.post(intents, before);
      };
      const result = this.writing.then(job);
      this.writing = result.catch(() => {});
      await result;
    } else {
      await this.enqueueWrite(epoch, intents);
    }
    if (!this.closed && epoch === this.epoch) void this.sync();
  };

  /** `carry_unread` and `set_state` only: never held by the carryover gate,
   * and returns each intent's outcome plus any `Retry-After` wait so callers
   * stop immediately on rate-limit/error responses and back off cleanly. */
  carry = async (intents: readonly ReadIntent[]): Promise<CarryResult> => {
    if (this.closed || !intents.length)
      return {
        outcomes: [],
        retryAfterMs: 0,
        failed: false,
        sinceReadStarted: this.sinceStarted,
      };
    const early = (intent: ReadIntent) =>
      intent.type === "carry_unread" || intent.type === "set_state";
    if (!intents.every(early))
      throw new Error("Only carryover and mute intents skip the hold");
    const epoch = this.epoch;
    const job = async (): Promise<CarryResult> => {
      const collected: IntentOutcome[] = [];
      for (let at = 0; at < intents.length; at += ACTIVITY_MAX_INTENTS) {
        if (this.closed || epoch !== this.epoch) {
          collected.push(...intents.slice(at).map(() => "unknown" as const));
          return {
            outcomes: collected,
            retryAfterMs: 0,
            failed: true,
            sinceReadStarted: this.sinceStarted,
          };
        }
        const batch = intents.slice(at, at + ACTIVITY_MAX_INTENTS);
        const { outcomes, rows, retryAfterMs, failed } =
          await this.write(batch);
        if (this.closed || epoch !== this.epoch) {
          collected.push(...intents.slice(at).map(() => "unknown" as const));
          return {
            outcomes: collected,
            retryAfterMs,
            failed: true,
            sinceReadStarted: this.sinceStarted,
          };
        }
        for (const row of rows) this.list.put(row, true);
        this.list.trim();
        this.persist();
        this.emit();
        collected.push(...outcomes);
        if (failed || retryAfterMs > 0) {
          const remaining = intents.length - (at + batch.length);
          for (let i = 0; i < remaining; i++) collected.push("unknown");
          return {
            outcomes: collected,
            retryAfterMs,
            failed: true,
            sinceReadStarted: this.sinceStarted,
          };
        }
      }
      return {
        outcomes: collected,
        retryAfterMs: 0,
        failed: false,
        sinceReadStarted: this.sinceStarted,
      };
    };
    const result = this.writing.then(job);
    this.writing = result.catch(() => {});
    const settled = await result;
    if (!this.closed && epoch === this.epoch && !settled.failed)
      void this.sync();
    return settled;
  };

  /** Applies a live message to its rows (the contract's rule), until the
   * next `since` read corrects them. */
  observe(message: LiveActivityMessage) {
    if (this.closed) return;
    if (this.list.observe(message, Math.floor(this.now() / 1000))) this.emit();
  }

  /** Access changed: forget the list and any held marks. Reads and writes in
   * flight are dropped when they land, and the next read starts from page one. */
  clear() {
    this.epoch++;
    this.refreshed = false;
    if (this.held.length) this.healthSeq++;
    this.held = [];
    this.heldFailures = 0;
    clearTimeout(this.heldRetryTimer);
    this.heldRetryTimer = undefined;
    this.settleStarted.clear();
    this.list = new ActivityList();
    this.status = "empty";
    this.storage.clear();
    this.failures = 0;
    this.retryAt = 0;
    clearTimeout(this.retryTimer);
    this.emit();
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.held = [];
    clearTimeout(this.heldRetryTimer);
    this.heldRetryTimer = undefined;
    this.settleStarted.clear();
    clearTimeout(this.retryTimer);
    this.lifetime.abort();
    this.listeners.clear();
  }
}

export const createActivityStore = (options: ActivityStoreOptions) =>
  new ActivityStore(options);
