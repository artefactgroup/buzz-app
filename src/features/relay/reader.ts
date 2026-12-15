import { isSidebarPreferencesBatch } from "./sidebar-preferences";
import { isWorkflowDefinitionBatch } from "../workflows/queries";
import { verifyThreadWindows } from "./thread-window";
import { yieldToHost } from "./yield";
import { createRelayProfiler, type RelayProfiler } from "./profiling";
import type { ReadFilter, RelayEvent } from "./events";
import type { ReadTransport } from "./transport";
import { listByteSize } from "./budget";
import { ReadError } from "./errors";
import type { AgentLibrary } from "../agents/library";
import { freezeArray } from "../../shared/freeze-array.ts";

/** Foreground reads start at once. Background reads run a few at a time beside
 * them, so catch-up work trickles instead of competing with what is shown. */
export type Priority = "foreground" | "background";
export type ReadOptions = {
  signal?: AbortSignal;
  priority?: Priority;
  /** A write preflight must start after its intent, never join an older in-flight read. */
  fresh?: boolean;
  /** Replaces the reader's deadline, counted from when the read is sent, for
   * new work; a joining read keeps the deadline of the read it joins. */
  deadlineMs?: number;
  /** A read of every channel resolves the channels its events name first,
   * whatever their kinds, so a readable one the session does not know yet is
   * not dropped. It waits for discovery: before it, the read fails. */
  resolveChannels?: boolean;
};
/** Finite, verified event reads. No retained event cache or claim of live freshness. */
export type RelayReader = {
  readStateSnapshot?(options?: ReadOptions): Promise<readonly RelayEvent[]>;
  /** One page of the relay's name-only profile search (see
   * `ReadTransport.searchProfiles`), under the same deadline and cancellation
   * as `read`. Absent when the transport has no such endpoint. */
  searchProfiles?(
    query: string,
    limit: number,
    page: number,
    options?: ReadOptions,
  ): Promise<readonly RelayEvent[]>;
  read(
    filters: readonly ReadFilter[],
    options?: ReadOptions,
  ): Promise<readonly RelayEvent[]>;
};
type ReadValue = readonly RelayEvent[] | AgentLibrary;
type Consumer = {
  resolve(value: ReadValue): void;
  reject(error: unknown): void;
};
type Job = {
  id: string;
  queued: (outcome?: "ok" | "error") => void;
  fetched?: ((outcome?: "ok" | "error") => void) | undefined;
  key: string;
  filters: readonly ReadFilter[];
  priority: Priority;
  controller: AbortController;
  consumers: Set<Consumer>;
  /** Ends the wait to be sent, then the read once it is sent. */
  timer: ReturnType<typeof setTimeout>;
  deadlineMs: number;
  running: boolean;
  snapshot: boolean;
  library: boolean;
  /** Set for a name-only profile search; `filters` then hold the equivalent
   * NIP-50 filter, so invalidation treats both searches alike. */
  profiles?: { query: string; limit: number; page: number };
};
const cancelled = () => new DOMException("Relay read cancelled", "AbortError");

/** The most serialized events one read may return. */
export const RELAY_READ_BYTES = 8 * 1024 * 1024;
/** For reads whose result can approach RELAY_READ_BYTES: the native
 * transport's per-request ceiling (src-tauri/src/relay.rs). Ten seconds needs
 * about 800 KB/s for such a result, so a slow relay link would fail the read
 * on every retry rather than finish it. */
export const LARGE_READ_DEADLINE_MS = 30_000;
/** How many background reads run at once. One slow answer then holds a share
 * of the catch-up work, not all of it. */
export const BACKGROUND_READS = 4;
/** How long a read may wait to be sent. Its deadline counts from the send, so
 * a read queued behind slow ones is not failed, and retried by its caller,
 * before it could reach the relay. */
export const READ_QUEUE_MS = 30_000;
/** Room for the outbox's three active sends and another foreground check. */
const MENTION_ROSTER_RESERVE = 4;

const isDuration = (ms: number) => Number.isFinite(ms) && ms > 0;
const isCount = (count: number) => Number.isInteger(count) && count >= 1;

/** Session-owned scheduling and cancellation. Equal concurrent reads share work;
 * cancelling one consumer never cancels another. Completion releases all request state. */
export function createRelayReader(
  transport: ReadTransport | null,
  {
    timeoutMs = 10_000,
    queueMs = READ_QUEUE_MS,
    backgroundReads = BACKGROUND_READS,
    maxPending = 128,
    profiling = createRelayProfiler(),
  }: {
    timeoutMs?: number;
    queueMs?: number;
    backgroundReads?: number;
    maxPending?: number;
    profiling?: RelayProfiler;
  } = {},
) {
  if (
    ![timeoutMs, queueMs].every(isDuration) ||
    ![backgroundReads, maxPending].every(isCount)
  )
    throw new Error("Invalid relay read budget");
  let sequence = 0;
  const jobs = new Map<string, Job>();
  let closed = false;
  let recovering = false;
  // Finite reads keep their existing deadlines during navigation. beforeunload
  // is reversible, so pause admission rather than disposing the session. Fetch
  // rejection recovery (even a timer/MessageChannel) can run before pagehide.
  // Resume only when this document renders again or is shown (e.g. cancelled
  // navigation or BFCache restoration), not from a fetch-recovery task. A render
  // is not proof navigation was cancelled: some browsers render while waiting
  // for the destination. This gates finite reads, not the separate live stream.
  const page = typeof window === "undefined" ? undefined : window;
  let suspended = false;
  let frame: number | undefined;
  const cancelResume = () => {
    if (frame !== undefined) page?.cancelAnimationFrame(frame);
    frame = undefined;
  };
  const resume = () => {
    cancelResume();
    suspended = false;
    pump();
  };
  const hidden = () => {
    suspended = true;
    cancelResume();
  };
  const leaving = () => {
    hidden();
    frame = page?.requestAnimationFrame(resume);
  };
  page?.addEventListener("beforeunload", leaving);
  page?.addEventListener("pagehide", hidden);
  page?.addEventListener("pageshow", resume);
  function failed(job: Job, error: unknown) {
    if (jobs.get(job.key) !== job) return;
    // A browser can reject fetches while its document loader is stopping.
    // Settle immediately, but do not start another read in that callback stack
    // (including through consumer cancellation/retry). A microtask is too early.
    if (!recovering) {
      recovering = true;
      void yieldToHost().then(() => {
        recovering = false;
        pump();
      });
    }
    finish(job, undefined, error);
  }
  function finish(job: Job, events?: ReadValue, error?: unknown) {
    if (jobs.get(job.key) !== job) return;
    job.queued(error ? "error" : "ok");
    job.fetched?.(error ? "error" : "ok");
    jobs.delete(job.key);
    clearTimeout(job.timer);
    job.controller.abort();
    for (const consumer of job.consumers) {
      if (events) consumer.resolve(events);
      else consumer.reject(error);
    }
    job.consumers.clear();
    pump();
  }
  const timedOut = (job: Job) =>
    finish(
      job,
      undefined,
      new ReadError("unavailable", "Relay read timed out"),
    );
  function pump() {
    if (closed || suspended || recovering || !transport) return;
    while (!closed && !suspended && !recovering) {
      const background = [...jobs.values()].filter(
        (job) => job.running && job.priority === "background",
      ).length;
      const queued = [...jobs.values()].filter((job) => !job.running);
      const job =
        queued.find((job) => job.priority === "foreground") ??
        (background < backgroundReads ? queued[0] : undefined);
      if (!job) return;
      job.running = true;
      clearTimeout(job.timer);
      job.timer = setTimeout(() => timedOut(job), job.deadlineMs);
      job.queued();
      job.fetched = profiling.start("read.fetch", job.id);
      // Catch synchronous adapter failures as well as rejected promises.
      try {
        if (job.library) {
          if (!transport.readAgentLibrary)
            throw new Error("Local agent library unavailable");
          // Local display data is not a signed relay-event response.
          void transport
            .readAgentLibrary(job.controller.signal)
            .then((library) => finish(job, library))
            .catch((error) => failed(job, error));
          continue;
        }
        if (job.snapshot && !transport.readStateSnapshot)
          throw new Error("Read-state snapshots unavailable");
        if (job.profiles && !transport.searchProfiles)
          throw new Error("Profile name search unavailable");
        const query =
          job.profiles && transport.searchProfiles
            ? transport.searchProfiles(
                job.profiles.query,
                job.profiles.limit,
                job.profiles.page,
                job.controller.signal,
                job.priority,
              )
            : job.snapshot && transport.readStateSnapshot
              ? transport.readStateSnapshot(
                  job.controller.signal,
                  job.id,
                  job.priority,
                )
              : transport.query(
                  job.filters,
                  job.controller.signal,
                  job.id,
                  job.priority,
                );
        void query
          .then(async (events) => {
            if (listByteSize(events) > RELAY_READ_BYTES)
              throw new ReadError(
                "invalid-response",
                "Relay response exceeds the read budget",
              );
            await verifyThreadWindows(
              job.filters,
              events,
              transport.scope,
              transport.viewer,
              transport.relayAuthor,
            );
            finish(job, freezeArray([...events]));
          })
          .catch((error) => failed(job, error));
      } catch (error) {
        failed(job, error);
      }
    }
  }
  function read(
    filters: readonly ReadFilter[],
    options?: ReadOptions,
    snapshot?: boolean,
    profiles?: Job["profiles"],
    operation?: "mention-roster",
  ): Promise<readonly RelayEvent[]>;
  function read(
    filters: readonly ReadFilter[],
    options: ReadOptions,
    snapshot: false,
    profiles: undefined,
    operation: "agent-library",
  ): Promise<AgentLibrary>;
  function read(
    filters: readonly ReadFilter[],
    {
      signal,
      priority = "foreground",
      fresh = false,
      deadlineMs = timeoutMs,
    }: ReadOptions = {},
    snapshot = false,
    profiles?: Job["profiles"],
    operation?: "agent-library" | "mention-roster",
  ) {
    if (closed || signal?.aborted) return Promise.reject(cancelled());
    if (!transport)
      return Promise.reject(
        new ReadError("unavailable", "Relay is disconnected"),
      );
    const library = operation === "agent-library";
    let key: string;
    try {
      if (
        (!filters.length && !library) ||
        (filters.length > 4 &&
          !isWorkflowDefinitionBatch(filters) &&
          !isSidebarPreferencesBatch(filters))
      )
        throw new Error("A read needs 1–4 filters");
      // Object property and set order do not change NIP-01 filter semantics.
      key = JSON.stringify(
        filters.map((filter) => {
          if (
            !(
              filter.kinds?.length &&
              filter.kinds.every(
                (kind) => Number.isInteger(kind) && kind >= 0 && kind <= 65535,
              )
            ) &&
            !(filter.kinds === undefined && filter.ids?.length)
          )
            throw new Error("Relay reads need valid kinds or event IDs");
          if (
            !Number.isInteger(filter.limit) ||
            filter.limit < 1 ||
            filter.limit > 500
          )
            throw new Error("Relay read limit must be between 1 and 500");
          return Object.fromEntries(
            Object.entries(filter)
              .filter(([, value]) => value !== undefined)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([name, value]) => [
                name,
                Array.isArray(value) &&
                (name === "kinds" ||
                  name === "authors" ||
                  name === "ids" ||
                  name.startsWith("#"))
                  ? [...new Set(value)].sort()
                  : value,
              ]),
          );
        }),
      );
      // A UTF-16 code unit is at most 3 UTF-8 bytes, so a short key fits
      // without encoding it.
      if (
        key.length * 3 > 64 * 1024 &&
        new TextEncoder().encode(key).byteLength > 64 * 1024
      )
        throw new Error("Relay filters exceed the request budget");
    } catch (error) {
      return Promise.reject(error);
    }
    const requestFilters = JSON.parse(key);
    if (library) key = "agent-library";
    if (snapshot) {
      if (!transport.readStateSnapshot)
        return Promise.reject(
          new Error("Complete read-state snapshots unsupported"),
        );
      key = `read-state-snapshot:${key}`;
    }
    if (profiles) key = `profile-names:${JSON.stringify(profiles)}`;
    if (fresh) key = `${key}:fresh:${++sequence}`;
    let job = jobs.get(key);
    if (!job) {
      const reserve =
        operation === "mention-roster" && priority === "foreground"
          ? MENTION_ROSTER_RESERVE
          : 0;
      if (jobs.size >= maxPending + reserve)
        return Promise.reject(
          new ReadError("unavailable", "Too many pending relay reads"),
        );
      const id = `read:${++sequence}`;
      job = {
        id,
        queued: profiling.start("read.queue", id),
        key,
        filters: requestFilters,
        priority,
        controller: new AbortController(),
        consumers: new Set(),
        running: false,
        snapshot,
        library,
        ...(profiles ? { profiles } : {}),
        deadlineMs,
        timer: setTimeout(() => timedOut(owned), queueMs),
      };
      jobs.set(key, job);
    } else if (!job.running && priority === "foreground")
      job.priority = priority;
    const owned = job;
    return new Promise<ReadValue>((resolve, reject) => {
      const release = () => signal?.removeEventListener("abort", abort);
      const consumer: Consumer = {
        resolve(events) {
          release();
          resolve(events);
        },
        reject(error) {
          release();
          reject(error);
        },
      };
      const abort = () => {
        owned.consumers.delete(consumer);
        consumer.reject(cancelled());
        if (!owned.consumers.size) finish(owned, undefined, cancelled());
      };
      owned.consumers.add(consumer);
      signal?.addEventListener("abort", abort, { once: true });
      pump();
    });
  }
  const reader: RelayReader = Object.freeze({
    read,
    readStateSnapshot: (options?: ReadOptions) =>
      read(
        [{ kinds: [30078], authors: [transport?.viewer ?? ""], limit: 500 }],
        { ...options, deadlineMs: LARGE_READ_DEADLINE_MS },
        true,
      ),
    ...(transport?.searchProfiles
      ? {
          searchProfiles: (
            query: string,
            limit: number,
            page: number,
            options?: ReadOptions,
          ) =>
            read(
              [
                {
                  kinds: [0],
                  search: query,
                  search_mode: "prefix",
                  limit,
                  page,
                },
              ],
              options,
              false,
              { query, limit, page },
            ),
        }
      : {}),
  });
  return {
    reader,
    /** A send must check current access even when regular reads fill admission. */
    readMentionRoster: (
      filter: ReadFilter,
      priority: Priority,
      signal?: AbortSignal,
    ) =>
      read(
        [filter],
        { ...(signal ? { signal } : {}), priority, fresh: true },
        false,
        undefined,
        "mention-roster",
      ),
    /** The session's local inventory shares navigation admission and read lifetime. */
    readAgentLibrary: (signal: AbortSignal) =>
      read([], { signal }, false, undefined, "agent-library"),
    /** Promote existing queued work without creating a consumer or a new deadline. */
    promote(matches: (filters: readonly ReadFilter[]) => boolean) {
      for (const job of jobs.values())
        if (!job.running && matches(job.filters)) job.priority = "foreground";
      pump();
    },
    invalidate(
      matches: (filters: readonly ReadFilter[]) => boolean = () => true,
    ) {
      // Stop pumping until the whole invalidation has removed its queued work.
      const previous = closed;
      closed = true;
      for (const job of [...jobs.values()])
        if (!job.library && matches(job.filters))
          finish(job, undefined, cancelled());
      closed = previous;
      pump();
    },
    dispose() {
      closed = true;
      cancelResume();
      page?.removeEventListener("beforeunload", leaving);
      page?.removeEventListener("pagehide", hidden);
      page?.removeEventListener("pageshow", resume);
      for (const job of [...jobs.values()]) finish(job, undefined, cancelled());
    },
  };
}
