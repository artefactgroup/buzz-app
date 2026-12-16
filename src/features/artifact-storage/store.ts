import { runtimePerformance } from "../developer/runtime-performance";
import type { JsonValue } from "../navigation/targets";
import { relayPartition } from "../relay/partition";
import {
  ARTIFACT_DATABASE as DB,
  ARTIFACT_STORES as STORES,
  openArtifactDatabase,
} from "./database";
import type {
  ArtifactBatch,
  ArtifactCollectionChange,
  ArtifactCollectionDefinition,
  ArtifactEntry,
  ArtifactImport,
  ArtifactIndex,
  ArtifactMatchingPageQuery,
  ArtifactPage,
  ArtifactPageQuery,
  HostArtifactCollection,
  ArtifactRefresh,
  SavedArtifact,
} from "./types";

type Row = {
  record: SavedArtifact;
  scope: string;
  collection: string;
  id: string;
};
type StoredPreference = { value: JsonValue };
type PageRow = { id: string; order: string };
type IndexKey = [
  scope: string,
  collection: string,
  index: string,
  value: string,
  order: string,
  id: string,
];
const INDEX_BATCH_SIZE = 256;

// Bound both transaction hints and queued delivery, including unusually long IDs.
const MAX_CHANGE_IDS = 512;
const MAX_CHANGE_CHARACTERS = 16_384;
// Bound one read transaction like a page.
const MAX_LOOKUP_IDS = 1000;
function changeBuffer() {
  let ids = new Set<string>();
  let characters = 0;
  let reset = false;
  return {
    add(change: ArtifactCollectionChange) {
      if (reset) return;
      if ("reset" in change) reset = true;
      else
        for (const id of change.ids) {
          if (ids.has(id)) continue;
          characters += id.length;
          if (
            ids.size === MAX_CHANGE_IDS ||
            characters > MAX_CHANGE_CHARACTERS
          ) {
            reset = true;
            break;
          }
          ids.add(id);
        }
      if (reset) ids.clear();
    },
    take(): ArtifactCollectionChange | undefined {
      const change = reset
        ? Object.freeze({ reset: true as const })
        : ids.size
          ? Object.freeze({ ids: Object.freeze([...ids]) })
          : undefined;
      ids = new Set();
      characters = 0;
      reset = false;
      return change;
    },
  };
}

function receivedChange(data: unknown): ArtifactCollectionChange | undefined {
  if (
    data &&
    typeof data === "object" &&
    "version" in data &&
    data.version === 1 &&
    "change" in data
  ) {
    const change = data.change;
    // Known metadata-only commits still notify the original subscribe API.
    if (change === null) return;
    if (
      change &&
      typeof change === "object" &&
      "ids" in change &&
      Array.isArray(change.ids) &&
      change.ids.length <= MAX_CHANGE_IDS &&
      change.ids.every((id) => typeof id === "string" && id.length > 0)
    ) {
      const buffer = changeBuffer();
      buffer.add({ ids: change.ids });
      return buffer.take();
    }
  }
  // Includes legacy null broadcasts and messages from an unknown host version.
  return { reset: true };
}

function sameStoredValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (
    left === null ||
    right === null ||
    typeof left !== "object" ||
    typeof right !== "object" ||
    Array.isArray(left) !== Array.isArray(right)
  )
    return false;
  if (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length !== right.length
  )
    return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.hasOwn(right, key) &&
        sameStoredValue(
          (left as Record<string, unknown>)[key],
          (right as Record<string, unknown>)[key],
        ),
    )
  );
}

function sameRefresh(
  left: ArtifactRefresh | undefined,
  right: ArtifactRefresh,
) {
  return left?.source === right.source && left.generation === right.generation;
}

type SavedSource = { value: string; unconfirmed?: true };
/**
 * A version change keeps relay progress but leaves its source unconfirmed.
 * The next refresh confirms it, or binds a different query and drops the
 * progress saved for the old one.
 */
function sourceBinding(saved: SavedSource | undefined, source: string) {
  if (saved?.value === source) return saved.unconfirmed ? "confirm" : "bound";
  if (!saved) return "bind";
  if (saved.unconfirmed) return "rebind";
  throw new Error("Artifact collection query changed");
}

function readResult<T, K extends keyof T>(source: T, key: K): T[K] {
  const timing = runtimePerformance.begin("idb.result");
  try {
    // The first access can decode the stored value on the main thread.
    return source[key];
  } finally {
    runtimePerformance.end(timing);
  }
}

/** Same IndexedDB transaction boundary as the relay journals. No head-cache eviction. */
export function createArtifactStore(viewer: string, relay: string) {
  if (!viewer || !relay)
    throw new Error("Artifact storage needs an identity and relay");
  const scope = relayPartition(relay, viewer);
  let closed = false;
  const collections = new Set<HostArtifactCollection>();
  let opening: Promise<IDBDatabase> | undefined;
  function database() {
    if (closed) throw new Error("Artifact storage closed");
    if (!opening) {
      const attempt = openArtifactDatabase(indexedDB).then((db) => {
        if (closed) {
          db.close();
          throw new Error("Artifact storage closed");
        }
        db.onversionchange = () => {
          db.close();
          opening = undefined;
        };
        return db;
      });
      opening = attempt;
      void attempt.catch(() => {
        if (opening === attempt) opening = undefined;
      });
    }
    return opening;
  }
  type Then = <T>(request: IDBRequest<T>, next: (value: T) => void) => void;
  async function transact<T>(
    mode: IDBTransactionMode,
    stores: string[],
    work: (tx: IDBTransaction, then: Then, done: (value: T) => void) => void,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const db = await database();
    signal?.throwIfAborted();
    if (closed) throw new Error("Artifact storage closed");
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(stores, mode, { durability: "strict" });
      let value: T;
      let failure: unknown;
      const stop = () => {
        try {
          tx.abort();
        } catch (error) {
          if (
            !(
              error instanceof DOMException &&
              error.name === "InvalidStateError"
            )
          )
            throw error;
        }
      };
      const abort = () => {
        failure = signal?.reason;
        stop();
      };
      signal?.addEventListener("abort", abort, { once: true });
      const guard = (fn: () => void) => {
        if (signal?.aborted) return;
        try {
          fn();
        } catch (error) {
          if (!signal?.aborted) failure = error;
          stop();
        }
      };
      const then: Then = (request, next) => {
        request.onsuccess = () =>
          guard(() => {
            const result = readResult(request, "result");
            const timing = runtimePerformance.begin("idb.next");
            try {
              next(result);
            } finally {
              runtimePerformance.end(timing);
            }
          });
      };
      tx.oncomplete = () => {
        signal?.removeEventListener("abort", abort);
        resolve(value);
      };
      tx.onabort = () => {
        signal?.removeEventListener("abort", abort);
        reject(
          failure ?? tx.error ?? new Error("Artifact transaction aborted"),
        );
      };
      guard(() =>
        work(tx, then, (result) => {
          value = result;
        }),
      );
    });
  }
  function thenAll<T>(
    then: Then,
    requests: readonly IDBRequest<T>[],
    next: (values: T[]) => void,
  ) {
    const last = requests.at(-1);
    if (!last) {
      next([]);
      return;
    }
    // IndexedDB runs requests in transaction order. An earlier request error
    // still aborts the transaction, even without a handler on that request.
    then(last, (value) => {
      next(
        requests.map((request) =>
          request === last ? value : readResult(request, "result"),
        ),
      );
    });
  }
  function collection(
    owner: string,
    definition: ArtifactCollectionDefinition,
  ): HostArtifactCollection {
    if (closed) throw new Error("Artifact storage closed");
    if (
      !owner ||
      !definition.name ||
      !definition.type ||
      !Number.isSafeInteger(definition.version) ||
      definition.version < 1
    )
      throw new Error("Invalid artifact collection");
    const collection = JSON.stringify([owner, definition.name]);
    const prefix = [scope, collection];
    const key = (id: string) => [...prefix, id];
    const range = (parts: IDBValidKey[]) =>
      IDBKeyRange.bound(parts, [...parts, []]);
    let disposed = false;
    const lifetime = new AbortController();
    const listeners = new Set<() => void>();
    const changeListeners = new Set<
      (change: ArtifactCollectionChange) => void
    >();
    const pending = changeBuffer();
    let scheduled = false;
    const notifyChanges = (change: ArtifactCollectionChange | undefined) => {
      if (disposed || !change || !changeListeners.size) return;
      pending.add(change);
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        const timing = runtimePerformance.begin("idb.notify");
        try {
          scheduled = false;
          const hint = pending.take();
          if (!hint || disposed) return;
          for (const listener of changeListeners)
            queueMicrotask(() => {
              if (disposed || !changeListeners.has(listener)) return;
              const timing = runtimePerformance.begin("idb.notify");
              try {
                listener(hint);
              } finally {
                runtimePerformance.end(timing);
              }
            });
        } finally {
          runtimePerformance.end(timing);
        }
      });
    };
    const channelName = `${DB}:${JSON.stringify(prefix)}`;
    const channel = new BroadcastChannel(channelName);
    const changed = () => {
      for (const listener of listeners)
        queueMicrotask(() => {
          if (disposed || !listeners.has(listener)) return;
          const timing = runtimePerformance.begin("idb.notify");
          try {
            listener();
          } finally {
            runtimePerformance.end(timing);
          }
        });
    };
    channel.onmessage = (event) => {
      const timing = runtimePerformance.begin("idb.broadcast");
      try {
        changed();
        notifyChanges(receivedChange(event.data));
      } finally {
        runtimePerformance.end(timing);
      }
    };
    const resetChanges = () => notifyChanges({ reset: true });
    channel.onmessageerror = resetChanges;
    const resume = () => {
      if (document.visibilityState === "visible") resetChanges();
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) resetChanges();
    };
    if (typeof window !== "undefined") {
      document.addEventListener("visibilitychange", resume);
      window.addEventListener("pageshow", restore);
    }
    const publish = (change?: ArtifactCollectionChange) => {
      const message = { version: 1, change: change ?? null };
      if (!disposed) {
        changed();
        notifyChanges(change);
        channel.postMessage(message);
      } else {
        const notification = new BroadcastChannel(channelName);
        notification.postMessage(message);
        notification.close();
      }
    };
    function reindex(
      tx: IDBTransaction,
      then: Then,
      row: Row,
      preference: JsonValue | undefined,
      next: () => void,
    ) {
      const entries = tx.objectStore("entries");
      then(
        entries.index("record").getAllKeys(IDBKeyRange.only(key(row.id))),
        (keys) => {
          const projected = new Map<string, ArtifactIndex>();
          for (const index of definition.project({
            record: row.record,
            ...(preference !== undefined ? { preference } : {}),
          })) {
            if (
              !index.index ||
              typeof index.value !== "string" ||
              typeof index.order !== "string"
            )
              throw new Error("Invalid artifact index entry");
            projected.set(
              JSON.stringify([
                ...prefix,
                index.index,
                index.value,
                index.order,
                row.id,
              ]),
              index,
            );
          }
          for (const old of keys)
            if (!projected.delete(JSON.stringify(old))) entries.delete(old);
          for (const index of projected.values())
            entries.put({ ...index, scope, collection, id: row.id });
          next();
        },
      );
    }
    let upgraded = false;
    const ready = transact<void>(
      "readwrite",
      STORES,
      (tx, then, done) => {
        const metadata = tx.objectStore("metadata");
        then(metadata.get(key("schema")), (schema) => {
          if (schema?.type && schema.type !== definition.type)
            throw new Error("Artifact collection type changed");
          if (schema?.version === definition.version) {
            done();
            return;
          }
          if (schema?.version > definition.version)
            throw new Error("Artifact collection requires a newer plugin");
          upgraded = !!schema;
          metadata.delete(key("refresh"));
          // Saved records do not depend on the projection, so relay progress
          // stays valid for the same query. See sourceBinding.
          then(metadata.get(key("source")), (source) => {
            if (source) metadata.put({ ...source, unconfirmed: true });
          });
          const request = tx.objectStore("records").openCursor(range(prefix));
          then(request, (cursor) => {
            if (!cursor) {
              metadata.put({
                scope,
                collection,
                key: "schema",
                version: definition.version,
                type: definition.type,
              });
              done();
              return;
            }
            then(
              tx
                .objectStore("preferences")
                .get(key(readResult(cursor, "value").id)),
              (pref: StoredPreference | undefined) =>
                reindex(
                  tx,
                  then,
                  readResult(cursor, "value"),
                  pref?.value,
                  () => cursor.continue(),
                ),
            );
          });
        });
      },
      lifetime.signal,
    ).then(() => {
      if (upgraded) publish({ reset: true });
    });
    // Keep an unopened handle's initialization rejection observable by its first operation.
    void ready.catch(() => {});
    async function run<T>(
      mode: IDBTransactionMode,
      stores: string[],
      work: Parameters<typeof transact<T>>[2],
      signal?: AbortSignal,
    ) {
      await ready;
      if (disposed) throw new Error("Artifact collection closed");
      return transact<T>(
        mode,
        stores,
        (tx, then, done) => {
          then(tx.objectStore("metadata").get(key("schema")), (schema) => {
            if (schema?.version !== definition.version)
              throw new Error("Artifact collection version changed");
            work(tx, then, done);
          });
        },
        signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal,
      );
    }
    function bindSource(
      tx: IDBTransaction,
      then: Then,
      source: string,
      next: () => void,
    ) {
      if (!source) throw new Error("Artifact source is empty");
      const metadata = tx.objectStore("metadata");
      then(metadata.get(key("source")), (saved) => {
        const binding = sourceBinding(saved, source);
        if (binding === "rebind") metadata.delete(key("checkpoint"));
        if (binding !== "bound")
          metadata.put({ scope, collection, key: "source", value: source });
        next();
      });
    }
    function checkRefresh(
      tx: IDBTransaction,
      then: Then,
      refresh: ArtifactRefresh,
      next: () => void,
    ) {
      bindSource(tx, then, refresh.source, () => {
        then(tx.objectStore("metadata").get(key("refresh")), (saved) => {
          if (!sameRefresh(saved?.value, refresh))
            throw new Error("Artifact refresh changed");
          next();
        });
      });
    }
    function readEntries(
      tx: IDBTransaction,
      then: Then,
      ids: readonly string[],
      done: (entries: (ArtifactEntry | undefined)[]) => void,
    ) {
      const records = tx.objectStore("records");
      const preferences = tx.objectStore("preferences");
      thenAll(
        then,
        ids.map((id): IDBRequest<Row | undefined> => records.get(key(id))),
        (rows) => {
          const found = ids.flatMap((id, index) => {
            const row = rows[index];
            return row ? [{ id, index, row }] : [];
          });
          thenAll(
            then,
            found.map(
              ({ id }): IDBRequest<StoredPreference | undefined> =>
                preferences.get(key(id)),
            ),
            (prefs) => {
              const entries: (ArtifactEntry | undefined)[] = rows.map(
                () => undefined,
              );
              for (const [position, { index, row }] of found.entries()) {
                const pref = prefs[position];
                entries[index] = {
                  record: row.record,
                  ...(pref ? { preference: pref.value } : {}),
                };
              }
              done(entries);
            },
          );
        },
      );
    }
    function mutate(
      tx: IDBTransaction,
      then: Then,
      id: string,
      change: (
        row: Row,
        preference: JsonValue | undefined,
      ) => { row: Row; preference?: JsonValue },
      next: () => void,
      changes: ReturnType<typeof changeBuffer>,
    ) {
      if (!id) throw new Error("Artifact identity is empty");
      then(tx.objectStore("records").get(key(id)), (saved: Row | undefined) => {
        then(
          tx.objectStore("preferences").get(key(id)),
          (pref: StoredPreference | undefined) => {
            // A preference callback can edit its input before it returns.
            const previousPreference = structuredClone(pref?.value);
            const result = change(
              saved ?? {
                record: { id, availability: { state: "unknown" } },
                scope,
                collection,
                id,
              },
              pref?.value,
            );
            const preference =
              result.preference !== undefined ? result.preference : pref?.value;
            if (
              saved &&
              sameStoredValue(saved.record, result.row.record) &&
              sameStoredValue(previousPreference, preference)
            ) {
              next();
              return;
            }
            tx.objectStore("records").put(result.row);
            changes.add({ ids: [id] });
            if (result.preference !== undefined)
              tx.objectStore("preferences").put({
                scope,
                collection,
                id,
                value: result.preference,
              });
            reindex(tx, then, result.row, preference, next);
          },
        );
      });
    }
    function series(items: readonly (() => void)[]) {
      let at = 0;
      return () => {
        items[at++]?.();
      };
    }
    // Chooses only how a page reads its preferences. Every read still
    // fetches them all in its own transaction.
    let densePreferences = false;
    function hydratePage(
      tx: IDBTransaction,
      then: Then,
      rows: PageRow[],
      limit: number,
      done: (page: ArtifactPage) => void,
    ) {
      const hasMore = rows.length > limit;
      if (hasMore) rows.pop();
      const last = rows.at(-1);
      if (!last) {
        done({ entries: [] });
        return;
      }
      const next = { id: last.id, order: last.order };
      const records = tx.objectStore("records");
      const preferences = tx.objectStore("preferences");
      // Requests in one transaction return in queue order, so every record
      // result is ready when a later preference callback runs.
      const saved = rows.map(
        (row): IDBRequest<Row | undefined> => records.get(key(row.id)),
      );
      const values = new Map<string, JsonValue>();
      const finish = () => {
        const shown = new Set<string>();
        done({
          entries: rows.map((row, at) => {
            const request = saved[at];
            const entry = request && readResult(request, "result");
            if (!entry) throw new Error("Artifact index has no record");
            if (!values.has(row.id)) return { record: entry.record };
            const value = values.get(row.id) as JsonValue;
            // An entry listed twice still gets its own copy, as from a get.
            const preference = shown.has(row.id)
              ? structuredClone(value)
              : value;
            shown.add(row.id);
            return { record: entry.record, preference };
          }),
          ...(hasMore ? { next } : {}),
        });
      };
      const ids = [...new Set(rows.map((row) => row.id))].sort((left, right) =>
        indexedDB.cmp(left, right),
      );
      const readEach = (rest: string[]) => {
        if (!rest.length) {
          finish();
          return;
        }
        let remaining = rest.length;
        for (const id of rest)
          then(
            preferences.get(key(id)),
            (pref: StoredPreference | undefined) => {
              if (pref) values.set(id, pref.value);
              if (--remaining === 0) finish();
            },
          );
      };
      if (densePreferences) {
        readEach(ids);
        return;
      }
      // Most entries have no preference. One bounded read of the preferences
      // between the page's lowest and highest ID usually finds all of them.
      const lowest = ids[0] as string;
      const highest = ids.at(-1) as string;
      // A full batch includes at least one unselected ID. Bound the values
      // we decode by the page size even when the selected IDs are far apart.
      const batch = ids.length + 1;
      then(
        preferences.getAll(IDBKeyRange.bound(key(lowest), key(highest)), batch),
        (found: (StoredPreference & { id: string })[]) => {
          for (const pref of found) values.set(pref.id, pref.value);
          const end = found.at(-1)?.id;
          if (found.length < batch || end === undefined) {
            finish();
            return;
          }
          // A full batch proves presence only up to its last ID. Decoding
          // full batches costs more than it saves, so later pages read
          // each preference.
          densePreferences = true;
          readEach(ids.filter((id) => indexedDB.cmp(id, end) > 0));
        },
      );
    }
    function readPage(
      query: ArtifactPageQuery,
      membership?: ArtifactMatchingPageQuery["membership"],
    ) {
      const limit = query.limit ?? 100;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
        return Promise.reject(
          new Error("Artifact page limit must be 1 to 1000"),
        );
      return run<ArtifactPage>("readonly", STORES, (tx, then, done) => {
        const pagePrefix = [...prefix, query.index, query.value];
        const pageRange = (after?: PageRow) =>
          IDBKeyRange.bound(
            after ? [...pagePrefix, after.order, after.id] : pagePrefix,
            [...pagePrefix, []],
            !!after,
          );
        const entries = tx.objectStore("entries");
        const firstRange = pageRange(query.after);
        const hydrate = (rows: PageRow[]) =>
          hydratePage(tx, then, rows, limit, done);
        if (!membership) {
          then(entries.getAll(firstRange, limit + 1), hydrate);
          return;
        }
        then(
          entries.getAllKeys(
            range([...prefix, membership.index, membership.value]),
          ),
          (keys) => {
            if (!keys.length) {
              hydrate([]);
              return;
            }
            const memberIds = new Set(
              (keys as IndexKey[]).map((key) => key[5]),
            );
            const matches: PageRow[] = [];
            // Fetch ordered index rows in batches. Stop at the first extra
            // match so only the requested page needs records and preferences.
            const scan = (bounds: IDBKeyRange, size: number) => {
              then(entries.getAll(bounds, size), (rows: PageRow[]) => {
                for (const row of rows) {
                  if (!memberIds.has(row.id)) continue;
                  matches.push(row);
                  if (matches.length > limit) {
                    hydrate(matches);
                    return;
                  }
                }
                if (rows.length < size) hydrate(matches);
                else scan(pageRange(rows.at(-1)), INDEX_BATCH_SIZE);
              });
            };
            // Leave room for nonmembers in the first batch.
            scan(firstRange, Math.min((limit + 1) * 2, INDEX_BATCH_SIZE));
          },
        );
      });
    }
    const handle: HostArtifactCollection = {
      scope: Object.freeze({ viewer, relay, partition: scope }),
      get: (id) =>
        run<ArtifactEntry | undefined>(
          "readonly",
          ["metadata", "records", "preferences"],
          (tx, then, done) =>
            readEntries(tx, then, [id], ([entry]) => done(entry)),
        ),
      getMany(ids) {
        if (!Array.isArray(ids) || ids.length > MAX_LOOKUP_IDS)
          return Promise.reject(
            new Error(`Artifact lookup takes at most ${MAX_LOOKUP_IDS} IDs`),
          );
        // The read starts after the collection is ready; keep the caller's IDs.
        const lookup = [...ids];
        return run<(ArtifactEntry | undefined)[]>(
          "readonly",
          ["metadata", "records", "preferences"],
          (tx, then, done) => readEntries(tx, then, lookup, done),
        );
      },
      page(query: ArtifactPageQuery) {
        return readPage(query);
      },
      pageMatching(query) {
        const membership = query.membership;
        if (
          typeof membership?.index !== "string" ||
          typeof membership.value !== "string"
        )
          return Promise.reject(
            new Error("Artifact membership index and value are required"),
          );
        return readPage(query, membership);
      },
      subscribe(listener) {
        if (disposed) throw new Error("Artifact collection closed");
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      subscribeChanges(listener) {
        if (disposed) throw new Error("Artifact collection closed");
        changeListeners.add(listener);
        return () => {
          changeListeners.delete(listener);
        };
      },
      preferences: {
        get: (id) =>
          run<JsonValue | undefined>(
            "readonly",
            ["metadata", "preferences"],
            (tx, then, done) =>
              then(
                tx.objectStore("preferences").get(key(id)),
                (pref: StoredPreference | undefined) => done(pref?.value),
              ),
          ),
        async update(id, change) {
          const changes = changeBuffer();
          await run<void>("readwrite", STORES, (tx, then, done) =>
            mutate(
              tx,
              then,
              id,
              (row, current) => ({ row, preference: change(current) }),
              () => done(),
              changes,
            ),
          );
          publish(changes.take());
        },
      },
      async importBatch(batch: ArtifactImport) {
        const changes = changeBuffer();
        await run<void>("readwrite", STORES, (tx, then, done) => {
          const jobs: (() => void)[] = [];
          const next = series(jobs);
          for (const record of batch.records ?? [])
            jobs.push(() =>
              mutate(
                tx,
                then,
                record.id,
                (row) => ({
                  row:
                    row.record.local !== undefined
                      ? row
                      : {
                          ...row,
                          record: { ...row.record, local: record.local },
                        },
                }),
                next,
                changes,
              ),
            );
          for (const pref of batch.preferences ?? [])
            jobs.push(() =>
              mutate(
                tx,
                then,
                pref.id,
                (row, current) => ({
                  row,
                  preference: current === undefined ? pref.value : current,
                }),
                next,
                changes,
              ),
            );
          jobs.push(() => {
            if (batch.marker)
              tx.objectStore("metadata").put({
                scope,
                collection,
                key: JSON.stringify(["import", batch.marker]),
                value: true,
              });
            done();
          });
          next();
        });
        publish(changes.take());
      },
      imported: (marker) =>
        run<boolean>("readonly", ["metadata"], (tx, then, done) =>
          then(
            tx
              .objectStore("metadata")
              .get(key(JSON.stringify(["import", marker]))),
            (row) => done(row?.value === true),
          ),
        ),
      refreshError: () =>
        run<string | null>("readonly", ["metadata"], (tx, then, done) =>
          then(tx.objectStore("metadata").get(key("refresh-error")), (row) =>
            done(row?.value ?? null),
          ),
        ),
      async setRefreshError(refresh, message, signal) {
        if (!message) throw new Error("Artifact refresh error is empty");
        await run<void>(
          "readwrite",
          ["metadata"],
          (tx, then, done) => {
            checkRefresh(tx, then, refresh, () => {
              tx.objectStore("metadata").put({
                scope,
                collection,
                key: "refresh-error",
                value: message,
              });
              done();
            });
          },
          signal,
        );
        publish();
      },
      knownIds(query) {
        const limit = query.limit ?? 100;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
          return Promise.reject(
            new Error("Artifact page limit must be 1 to 1000"),
          );
        return run<{ ids: string[]; next?: string }>(
          "readonly",
          ["metadata", "records"],
          (tx, then, done) => {
            const records = tx.objectStore("records");
            const parts =
              query.channelId === undefined
                ? prefix
                : [...prefix, query.channelId];
            const lower =
              query.after === undefined ? parts : [...parts, query.after];
            const request = (
              query.channelId === undefined ? records : records.index("channel")
            ).openKeyCursor(
              IDBKeyRange.bound(
                lower,
                [...parts, []],
                query.after !== undefined,
              ),
            );
            const ids: string[] = [];
            then(request, function visit(cursor) {
              if (!cursor || ids.length === limit) {
                const last = ids.at(-1);
                done({
                  ids,
                  ...(cursor && last !== undefined ? { next: last } : {}),
                });
                return;
              }
              ids.push(
                String((readResult(cursor, "primaryKey") as IDBValidKey[])[2]),
              );
              cursor.continue();
            });
          },
        );
      },
      checkpoint: () =>
        run<string | null>("readonly", ["metadata"], (tx, then, done) =>
          then(tx.objectStore("metadata").get(key("checkpoint")), (row) =>
            done(row?.value ?? null),
          ),
        ),
      beginRefresh(source) {
        if (!source)
          return Promise.reject(new Error("Artifact source is empty"));
        return run<ArtifactRefresh>(
          "readwrite",
          ["metadata"],
          (tx, then, done) => {
            bindSource(tx, then, source, () => {
              const refresh = { source, generation: crypto.randomUUID() };
              tx.objectStore("metadata").put({
                scope,
                collection,
                key: "refresh",
                value: refresh,
              });
              done(refresh);
            });
          },
        );
      },
      async completeRefresh(refresh, checkpoint, signal) {
        await run<void>(
          "readwrite",
          ["metadata"],
          (tx, then, done) => {
            checkRefresh(tx, then, refresh, () => {
              const metadata = tx.objectStore("metadata");
              then(metadata.get(key("checkpoint")), (row) => {
                if ((row?.value ?? null) !== checkpoint.expected)
                  throw new Error("Artifact checkpoint changed");
                metadata.put({
                  scope,
                  collection,
                  key: "checkpoint",
                  value: checkpoint.next,
                });
                metadata.delete(key("refresh"));
                metadata.delete(key("refresh-error"));
                done();
              });
            });
          },
          signal,
        );
        publish();
      },
      async applyBatch(batch: ArtifactBatch, signal) {
        const changes = changeBuffer();
        await run<void>(
          "readwrite",
          STORES,
          (tx, then, done) => {
            const jobs: (() => void)[] = [];
            const next = series(jobs);
            if (!batch.refresh || batch.source !== batch.refresh.source)
              throw new Error("Artifact refresh source mismatch");
            jobs.push(() => checkRefresh(tx, then, batch.refresh, next));
            for (const incoming of batch.records ?? [])
              jobs.push(() =>
                mutate(
                  tx,
                  then,
                  incoming.id,
                  (row) => {
                    if (incoming.type !== definition.type)
                      throw new Error(
                        "Artifact type does not match collection",
                      );
                    if (
                      !incoming.channelId ||
                      !incoming.revision.id ||
                      typeof incoming.revision.content !== "string"
                    )
                      throw new Error("Invalid authoritative artifact");
                    return {
                      row: {
                        scope,
                        collection,
                        id: incoming.id,
                        record: {
                          id: incoming.id,
                          channelId: incoming.channelId,
                          type: incoming.type,
                          current: incoming.revision,
                          availability: row.record.availability,
                          ...(row.record.local !== undefined
                            ? { local: row.record.local }
                            : {}),
                        },
                      },
                    };
                  },
                  next,
                  changes,
                ),
              );
            for (const availability of batch.availability ?? [])
              jobs.push(() =>
                mutate(
                  tx,
                  then,
                  availability.id,
                  (row) => {
                    if (
                      (row.record.current?.id ?? null) !==
                      availability.expectedRevision
                    )
                      throw new Error("Artifact revision changed");
                    return {
                      row: {
                        ...row,
                        record: {
                          ...row.record,
                          availability: availability.value,
                        },
                      },
                    };
                  },
                  next,
                  changes,
                ),
              );
            jobs.push(() => done());
            next();
          },
          signal,
        );
        publish(changes.take());
      },
      close() {
        lifetime.abort(new Error("Artifact collection closed"));
        disposed = true;
        listeners.clear();
        changeListeners.clear();
        pending.take();
        if (typeof window !== "undefined") {
          document.removeEventListener("visibilitychange", resume);
          window.removeEventListener("pageshow", restore);
        }
        channel.close();
        collections.delete(handle);
      },
    };
    collections.add(handle);
    return handle;
  }
  return {
    collection,
    async clear() {
      const affected = new Set<string>();
      await transact<void>("readwrite", STORES, (tx, then, done) => {
        let pending = STORES.length;
        for (const name of STORES) {
          const request = tx
            .objectStore(name)
            .openCursor(IDBKeyRange.bound([scope], [scope, []]));
          then(request, function visit(cursor) {
            if (!cursor) {
              if (--pending === 0) done();
              return;
            }
            affected.add(readResult(cursor, "value").collection);
            cursor.delete();
            cursor.continue();
          });
        }
      });
      for (const collection of affected) {
        const channel = new BroadcastChannel(
          `${DB}:${JSON.stringify([scope, collection])}`,
        );
        channel.postMessage(null);
        channel.close();
      }
    },
    close() {
      closed = true;
      for (const handle of collections) handle.close();
      void opening?.then(
        (db) => db.close(),
        () => {},
      );
    },
  };
}
export type ArtifactStore = ReturnType<typeof createArtifactStore>;

export async function purgeArtifactStorage(viewer: string, relay: string) {
  if (typeof indexedDB === "undefined") return;
  const store = createArtifactStore(viewer, relay);
  try {
    await store.clear();
  } finally {
    store.close();
  }
}
