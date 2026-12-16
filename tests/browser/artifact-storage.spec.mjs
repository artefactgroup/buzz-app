import { test as base, expect } from "./source-fixture.mjs";

const test = base.extend({
  storageUrl: async ({ browserName, sourceOrigin }, use) => {
    if (!["chromium", "webkit"].includes(browserName))
      throw new Error("Unsupported test engine");
    await use(`${sourceOrigin}/tests/fixtures/artifact-storage.html`);
  },
});
async function open(page, url) {
  await page.goto(url);
  await page.waitForFunction(() => !!window.artifactTest);
}

test("separates result access from storage callback work in snapshots", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const evidence = await page.evaluate(async () => {
    const { runtimePerformance } = await import(
      "/src/features/developer/runtime-performance.ts"
    );
    const { purgeArtifactStorage } = await import(
      "/src/features/artifact-storage/store.ts"
    );
    let clock = 0;
    const writer = window.artifactTest.open("viewer", "relay", "test", {
      project({ record }) {
        clock += 5;
        return [{ index: "all", value: "", order: record.id }];
      },
    });
    await writer.importBatch({
      records: [{ id: "task", local: { title: "saved" } }],
    });
    const reader = window.artifactTest.open();
    await reader.get("task");
    for (const viewer of ["purge-off-viewer", "purge-on-viewer"]) {
      const disposable = window.artifactTest.open(viewer);
      await disposable.importBatch({ records: [{ id: "old", local: {} }] });
    }

    const getters = [
      [IDBRequest.prototype, "result"],
      [IDBCursor.prototype, "primaryKey"],
      [IDBCursorWithValue.prototype, "value"],
    ].map(([prototype, key]) => ({
      prototype,
      key,
      descriptor: Object.getOwnPropertyDescriptor(prototype, key),
    }));
    const now = performance.now;
    let clockReads = 0;
    let reads = { result: 0, primaryKey: 0, value: 0 };
    performance.now = () => {
      clockReads++;
      return clock;
    };
    for (const { prototype, key, descriptor } of getters) {
      Object.defineProperty(prototype, key, {
        ...descriptor,
        get() {
          const value = descriptor.get.call(this);
          // Database opens are outside artifact request timing.
          if (!(this instanceof IDBOpenDBRequest)) {
            reads[key]++;
            clock++;
          }
          return value;
        },
      });
    }
    const lifetime = new AbortController();
    try {
      async function readAndNotify(pinned) {
        const changed = new Promise((resolve) => {
          const stop = reader.subscribeChanges((change) => {
            clock += 3;
            stop();
            resolve(change);
          });
        });
        await writer.preferences.update("task", () => ({ pinned }));
        const stored = await reader.page({ index: "all", value: "" });
        const known = await reader.knownIds({});
        return { stored, known, change: await changed };
      }

      await readAndNotify(false);
      await purgeArtifactStorage("purge-off-viewer", "relay");
      const off = { clockReads, reads };
      const subscribe = () => () => {};
      const started = await runtimePerformance.capture(1000, subscribe, [], {
        hold: { ms: 60000, lifetime: lifetime.signal },
      });
      reads = { result: 0, primaryKey: 0, value: 0 };
      const { stored, known, change } = await readAndNotify(true);
      await purgeArtifactStorage("purge-on-viewer", "relay");
      const report = await runtimePerformance.capture(1000, subscribe, [], {
        holdId: started.nextHold.id,
      });
      return { off, reads, stored, known, change, report };
    } finally {
      lifetime.abort();
      performance.now = now;
      for (const { prototype, key, descriptor } of getters)
        Object.defineProperty(prototype, key, descriptor);
    }
  });
  expect(evidence.off.reads.result).toBeGreaterThan(0);
  expect(evidence.off.reads.primaryKey).toBeGreaterThan(0);
  expect(evidence.off.reads.value).toBeGreaterThan(0);
  expect(evidence.off.clockReads).toBe(0);
  expect(evidence.stored.entries[0].preference).toEqual({ pinned: true });
  expect(evidence.known.ids).toEqual(["task"]);
  expect(evidence.change).toEqual({ ids: ["task"] });
  expect(evidence.report.missing).not.toContain("storage.result");
  expect(evidence.report.missing).not.toContain("storage.callback");
  expect(evidence.report.missing).toEqual(
    expect.arrayContaining([
      "storage.relayCache",
      "storage.artifactTransactionLifecycle",
      "storage.artifactPublication",
    ]),
  );
  expect(evidence.reads.primaryKey).toBeGreaterThan(0);
  expect(evidence.reads.value).toBeGreaterThan(0);
  const resultReads =
    evidence.reads.result + evidence.reads.primaryKey + evidence.reads.value;
  expect(evidence.report.timeLedger).toMatchObject({
    valid: true,
    groups: {
      "idb.result": {
        count: resultReads,
        selfMs: resultReads,
      },
      "idb.next": { selfMs: 5 },
      "idb.broadcast": { count: 1 },
      "idb.notify": { selfMs: 3 },
    },
  });
});

// Real IndexedDB completion, restart and BroadcastChannel cannot be proved in a DOM emulator.
test("commits across windows and survives offline restart with isolated scopes", async ({
  page,
  context,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const other = await context.newPage();
  await open(other, storageUrl);
  await other.evaluate(async () => {
    window.collection = window.artifactTest.open();
    await window.collection.get("task");
    window.change = new Promise((resolve) => {
      window.collection.subscribe(async () =>
        resolve(await window.collection.get("task")),
      );
    });
  });
  await page.evaluate(async () => {
    const collection = window.artifactTest.open();
    await collection.importBatch({
      records: [{ id: "task", local: { title: "saved" } }],
      preferences: [{ id: "task", value: { pinned: false } }],
      marker: "done",
    });
  });
  expect((await other.evaluate(() => window.change)).preference).toEqual({
    pinned: false,
  });
  await other.evaluate(() => {
    window.errorChange = new Promise((resolve) => {
      const stop = window.collection.subscribe(async () => {
        const error = await window.collection.refreshError();
        if (error) {
          stop();
          resolve(error);
        }
      });
    });
  });
  await page.evaluate(async () => {
    const c = window.artifactTest.open();
    const refresh = await c.beginRefresh("all");
    await c.setRefreshError(refresh, "Refresh unavailable");
  });
  expect(await other.evaluate(() => window.errorChange)).toBe(
    "Refresh unavailable",
  );
  await page.reload();
  await page.waitForFunction(() => !!window.artifactTest);
  await context.setOffline(true);
  const result = await page.evaluate(async () => {
    const collection = window.artifactTest.open();
    return {
      row: await collection.get("task"),
      marker: await collection.imported("done"),
      refreshError: await collection.refreshError(),
      identities: await window.artifactTest.open("other").get("task"),
      relays: await window.artifactTest.open("viewer", "other").get("task"),
      plugins: await window.artifactTest
        .open("viewer", "relay", "other")
        .get("task"),
      collections: await window.artifactTest
        .open("viewer", "relay", "test", { name: "other" })
        .get("task"),
    };
  });
  expect(result.row.record.local).toEqual({ title: "saved" });
  expect(result.marker).toBe(true);
  expect(result.refreshError).toBe("Refresh unavailable");
  for (const field of ["identities", "relays", "plugins", "collections"])
    expect(result[field]).toBeUndefined();
});

test("notifies another window when a committed writer closes", async ({
  page,
  context,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const other = await context.newPage();
  await open(other, storageUrl);
  await other.evaluate(async () => {
    const c = window.artifactTest.open();
    await c.get("saved");
    window.committedValue = null;
    c.subscribe(async () => {
      window.committedValue = (await c.get("saved"))?.record.local;
    });
  });
  const closed = await page.evaluate(async () => {
    const c = window.artifactTest.open();
    await c.get("saved");
    const transaction = IDBDatabase.prototype.transaction;
    let closed = false;
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = transaction.apply(this, args);
      IDBDatabase.prototype.transaction = transaction;
      tx.addEventListener(
        "complete",
        () => {
          c.close();
          closed = true;
        },
        { once: true },
      );
      return tx;
    };
    try {
      await c.importBatch({
        records: [{ id: "saved", local: { title: "saved" } }],
      });
      return closed;
    } finally {
      IDBDatabase.prototype.transaction = transaction;
    }
  });
  expect(closed).toBe(true);
  await expect
    .poll(() => other.evaluate(() => window.committedValue))
    .toEqual({ title: "saved" });
});

test("continues indexed pages and raw ID pages through their final cursors", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const c = window.artifactTest.open("viewer", "relay", "test", {
      project: ({ record }) => [
        { index: "all", value: "", order: record.local.order },
      ],
    });
    await c.importBatch({
      records: [
        { id: "d", local: { order: "first" } },
        { id: "c", local: { order: "same" } },
        { id: "a", local: { order: "same" } },
        { id: "b", local: { order: "same" } },
      ],
      preferences: [
        { id: "d", value: false },
        { id: "a", value: null },
        { id: "c", value: { pinned: true } },
      ],
    });
    const first = await c.page({ index: "all", value: "", limit: 2 });
    const last = await c.page({
      index: "all",
      value: "",
      limit: 2,
      after: first.next,
    });
    const empty = await c.page({
      index: "all",
      value: "",
      after: { order: "same", id: "c" },
    });
    const ids = await c.knownIds({ limit: 2 });
    const lastIds = await c.knownIds({ limit: 2, after: ids.next });
    const emptyIds = await c.knownIds({ after: "d" });
    return {
      first: {
        rows: first.entries.map(({ record, preference }) => [
          record.id,
          preference,
        ]),
        next: first.next,
      },
      last: {
        rows: last.entries.map(({ record, preference }) => [
          record.id,
          preference,
        ]),
        next: last.next,
      },
      empty,
      ids,
      lastIds,
      emptyIds,
    };
  });
  expect(result).toEqual({
    first: {
      rows: [
        ["d", false],
        ["a", null],
      ],
      next: { order: "same", id: "a" },
    },
    last: {
      rows: [
        ["b", undefined],
        ["c", { pinned: true }],
      ],
      next: undefined,
    },
    empty: { entries: [] },
    ids: { ids: ["a", "b"], next: "b" },
    lastIds: { ids: ["c", "d"] },
    emptyIds: { ids: [] },
  });
});

test("pages matching IDs in either index order within the collection scope", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const definition = {
      project({ record, preference }) {
        const { created, activity, keys } = record.local;
        const pin = preference === true ? "0" : "1";
        return [
          ...Object.entries({ created, activity }).flatMap(([index, time]) =>
            time === undefined
              ? []
              : [{ index, value: "", order: `${pin}:${time}` }],
          ),
          ...keys.map((value, n) => ({
            index: "search",
            value,
            order: `${n}`,
          })),
        ];
      },
    };
    const { open } = window.artifactTest;
    const c = open("viewer", "relay", "test", definition);
    await c.importBatch({
      records: [
        {
          id: "non-member",
          local: { created: "00", activity: "00", keys: [] },
        },
        {
          id: "a",
          local: { created: "01", activity: "01", keys: ["ta", "ta"] },
        },
        { id: "b", local: { created: "01", activity: "99", keys: ["ta"] } },
        {
          id: "c",
          local: { created: "99", activity: "01", keys: ["ta", "few"] },
        },
        {
          id: "pinned",
          local: { created: "99", activity: "99", keys: ["ta"] },
        },
        { id: "member-without-order", local: { keys: ["ta", "unplaced"] } },
        ...Array.from({ length: 260 }, (_, i) => ({
          id: `filler-${i}`,
          local: { created: "50", activity: "50", keys: [] },
        })),
      ],
      preferences: [{ id: "pinned", value: true }],
    });
    for (const other of [
      open("other", "relay", "test", definition),
      open("viewer", "other", "test", definition),
      open("viewer", "relay", "other", definition),
      open("viewer", "relay", "test", { ...definition, name: "other" }),
    ]) {
      await other.importBatch({
        records: [
          { id: "non-member", local: { keys: ["ta"] } },
          {
            id: "member-without-order",
            local: { created: "00", activity: "00", keys: [] },
          },
        ],
      });
    }
    const pages = {};
    for (const index of ["created", "activity"]) {
      const query = {
        index,
        value: "",
        limit: 2,
        membership: { index: "search", value: "ta" },
      };
      const first = await c.pageMatching(query);
      const next = await c.pageMatching({ ...query, after: first.next });
      pages[index] = {
        first: first.entries.map(({ record, preference }) => [
          record.id,
          preference,
        ]),
        cursor: first.next,
        last: next.entries.map(({ record }) => record.id),
        end: next.next,
      };
    }
    const sparse = {
      index: "created",
      value: "",
      limit: 1,
      membership: { index: "search", value: "few" },
    };
    const invalidMembership = await Promise.allSettled(
      [undefined, null, { index: "search" }].map((membership) =>
        c.pageMatching({ ...sparse, membership }),
      ),
    );
    return {
      pages,
      invalidMembership: invalidMembership.map(({ status }) => status),
      sparse: (await c.pageMatching(sparse)).entries.map(
        ({ record }) => record.id,
      ),
      empty: await c.pageMatching({
        ...sparse,
        after: { order: "1:99", id: "c" },
      }),
      noMembership: await c.pageMatching({
        ...sparse,
        membership: { index: "search", value: "f" },
      }),
      noOrdering: await c.pageMatching({
        ...sparse,
        membership: { index: "search", value: "unplaced" },
      }),
    };
  });
  expect(result).toEqual({
    pages: {
      created: {
        first: [
          ["pinned", true],
          ["a", undefined],
        ],
        cursor: { order: "1:01", id: "a" },
        last: ["b", "c"],
        end: undefined,
      },
      activity: {
        first: [
          ["pinned", true],
          ["a", undefined],
        ],
        cursor: { order: "1:01", id: "a" },
        last: ["c", "b"],
        end: undefined,
      },
    },
    sparse: ["c"],
    invalidMembership: ["rejected", "rejected", "rejected"],
    empty: { entries: [] },
    noMembership: { entries: [] },
    noOrdering: { entries: [] },
  });
});

test("rejects an indexed page with a missing record when that record is due", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const c = window.artifactTest.open();
    await c.importBatch({
      records: [
        { id: "a", local: {} },
        { id: "b", local: {} },
      ],
      preferences: [{ id: "a", value: { pinned: true } }],
    });
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("buzz-artifacts-v1");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction("records", "readwrite");
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        tx.objectStore("records").delete([
          c.scope.partition,
          JSON.stringify(["test", "tasks"]),
          "b",
        ]);
      });
    } finally {
      db.close();
    }
    const query = { index: "archive", value: "false", limit: 1 };
    const pages = [];
    for (const read of [
      (query) => c.page(query),
      (query) =>
        c.pageMatching({
          ...query,
          membership: { index: "archive", value: "false" },
        }),
    ]) {
      const first = await read(query);
      const failed = await read({ ...query, after: first.next }).then(
        () => "unexpected",
        (error) => error.message,
      );
      pages.push({ first, failed });
    }
    const excluded = await c.pageMatching({
      ...query,
      membership: { index: "pin", value: "true" },
    });
    return { pages, excluded };
  });
  for (const { first, failed } of result.pages) {
    expect(first.entries.map(({ record }) => record.id)).toEqual(["a"]);
    expect(first.next).toEqual({ order: "a", id: "a" });
    expect(failed).toBe("Artifact index has no record");
  }
  expect(result.excluded).toEqual({ entries: result.pages[0].first.entries });
});

// A change hint can arrive late or never, so no read may depend on one.
test("reads committed pages from another window before its change hints arrive", async ({
  page,
  context,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const other = await context.newPage();
  await open(other, storageUrl);
  await page.evaluate(async () => {
    const Channel = BroadcastChannel;
    const held = [];
    let holding = true;
    window.BroadcastChannel = class extends Channel {
      set onmessage(listener) {
        super.onmessage = (event) => {
          if (holding) held.push(() => listener(event));
          else listener(event);
        };
      }
    };
    window.heldHints = () => held.length;
    window.releaseHints = () => {
      holding = false;
      for (const deliver of held.splice(0)) deliver();
    };
    const c = window.artifactTest.open();
    const ids = Array.from(
      { length: 50 },
      (_, n) => `task-${String(n).padStart(2, "0")}`,
    );
    await c.importBatch({
      records: ids.map((id) => ({ id, local: {} })),
      preferences: ids
        .filter((_, n) => n % 2 === 0)
        .map((id) => ({ id, value: { pinned: true } })),
    });
    window.hints = [];
    c.subscribeChanges((change) => window.hints.push(change));
    window.query = { index: "archive", value: "false", limit: 20 };
    window.matching = {
      ...window.query,
      membership: { index: "pin", value: "true" },
    };
    await c.page(window.query);
    await c.page(window.query);
    window.collection = c;
  });
  await other.evaluate(async () => {
    const c = window.artifactTest.open();
    await c.preferences.update("task-02", (value) => ({
      ...value,
      note: "other window",
    }));
    await c.preferences.update("task-03", () => ({ pinned: true }));
    await c.preferences.update("task-05", () => ({ archived: true }));
    const refresh = await c.beginRefresh("all");
    await c.applyBatch({
      source: "all",
      refresh,
      availability: [
        {
          id: "task-04",
          expectedRevision: null,
          value: { state: "available" },
        },
      ],
    });
  });
  // All four commits have reached this window and wait undelivered.
  await page.waitForFunction(() => window.heldHints() === 4);
  const before = await page.evaluate(async () => {
    const c = window.collection;
    const fresh = window.artifactTest.open();
    const result = {
      repeated: await c.page(window.query),
      matching: await c.pageMatching(window.matching),
      freshRepeated: await fresh.page(window.query),
      freshMatching: await fresh.pageMatching(window.matching),
      hints: window.hints.length,
    };
    fresh.close();
    return result;
  });
  expect(before.hints).toBe(0);
  expect
    .soft(before.repeated, "repeated page reads committed changes")
    .toEqual(before.freshRepeated);
  expect
    .soft(before.matching, "first matching page reads committed preferences")
    .toEqual(before.freshMatching);
  const ids = (page) => page.entries.map(({ record }) => record.id);
  const entry = (page, id) =>
    page.entries.find(({ record }) => record.id === id);
  expect(ids(before.freshRepeated)).not.toContain("task-05");
  expect(before.freshRepeated.next).toEqual({
    order: "task-20",
    id: "task-20",
  });
  expect(entry(before.freshRepeated, "task-02").preference).toEqual({
    pinned: true,
    note: "other window",
  });
  expect(entry(before.freshRepeated, "task-04").record.availability).toEqual({
    state: "available",
  });
  expect(ids(before.freshMatching).slice(0, 3)).toEqual([
    "task-00",
    "task-02",
    "task-03",
  ]);
  expect(entry(before.freshMatching, "task-03").preference).toEqual({
    pinned: true,
  });
  await other.evaluate(async () => {
    const { purgeArtifactStorage } = await import(
      "/src/features/artifact-storage/store.ts"
    );
    await purgeArtifactStorage("viewer", "relay");
  });
  await page.waitForFunction(() => window.heldHints() === 5);
  const purged = await page.evaluate(async () => {
    const c = window.collection;
    const rejection = (read) =>
      read.then(
        () => null,
        (error) => error.message,
      );
    const [page, matching] = await Promise.all([
      rejection(c.page(window.query)),
      rejection(c.pageMatching(window.matching)),
    ]);
    return { page, matching, hints: window.hints.length };
  });
  expect(purged.hints).toBe(0);
  expect
    .soft(purged.page, "old page rejects after purge")
    .toBe("Artifact collection version changed");
  expect
    .soft(purged.matching, "old matching page rejects after purge")
    .toBe("Artifact collection version changed");
  await page.evaluate(() => window.releaseHints());
  await page.waitForFunction(() => window.hints.length > 0);
});

// Page reads cost one request per record; sparse preferences come in one.
test("reads each page's preferences in one bounded request", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const c = window.artifactTest.open();
    const name = (n) => `task-${String(n).padStart(3, "0")}`;
    const ids = Array.from({ length: 50 }, (_, n) => name(n));
    await c.importBatch({
      records: ids.map((id) => ({ id, local: {} })),
      preferences: ids
        .filter((_, n) => n % 2 === 0)
        .map((id) => ({ id, value: { pinned: true } })),
    });
    // Two selected entries span 255 preferences. The read must stay cheap
    // on the first page and when the same page is read again.
    const spread = window.artifactTest.open("viewer", "relay", "test", {
      name: "spread",
      project: ({ record }) =>
        record.id === name(0) || record.id === name(254)
          ? [{ index: "spread", value: "", order: record.id }]
          : [],
    });
    const many = Array.from({ length: 255 }, (_, n) => name(n));
    await spread.importBatch({
      records: many.map((id) => ({ id, local: {} })),
      preferences: many.map((id) => ({ id, value: { seen: id } })),
    });
    const counts = { requests: 0, transactions: 0, batchedPreferences: 0 };
    const methods = ["get", "getAll", "getAllKeys", "openCursor", "count"];
    const originals = methods.map((method) => IDBObjectStore.prototype[method]);
    for (const [n, method] of methods.entries())
      IDBObjectStore.prototype[method] = function (...args) {
        counts.requests++;
        const request = originals[n].apply(this, args);
        if (method === "getAll" && this.name === "preferences") {
          request.addEventListener("success", () => {
            counts.batchedPreferences += request.result.length;
          });
        }
        return request;
      };
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args) {
      counts.transactions++;
      return transaction.apply(this, args);
    };
    const measure = async (read) => {
      counts.requests = 0;
      counts.transactions = 0;
      counts.batchedPreferences = 0;
      const page = await read();
      return {
        ...counts,
        rows: page.entries.map(({ record, preference }) => [
          record.id,
          preference ?? null,
        ]),
      };
    };
    const query = { index: "archive", value: "false", limit: 20 };
    const spreadQuery = { index: "spread", value: "", limit: 2 };
    try {
      return {
        page: await measure(() => c.page(query)),
        repeated: await measure(() => c.page(query)),
        matching: await measure(() =>
          c.pageMatching({
            ...query,
            membership: { index: "pin", value: "true" },
          }),
        ),
        spread: await measure(() => spread.page(spreadQuery)),
        spreadRepeated: await measure(() => spread.page(spreadQuery)),
      };
    } finally {
      for (const [n, method] of methods.entries())
        IDBObjectStore.prototype[method] = originals[n];
      IDBDatabase.prototype.transaction = transaction;
    }
  });
  const name = (n) => `task-${String(n).padStart(3, "0")}`;
  const rows = (numbers) =>
    numbers.map((n) => [name(n), n % 2 ? null : { pinned: true }]);
  const range = (count, step = 1) =>
    Array.from({ length: count }, (_, n) => n * step);
  // Schema, index rows, one request per record and one for preferences.
  expect(result.page).toEqual({
    transactions: 1,
    requests: 2 + 20 + 1,
    batchedPreferences: 10,
    rows: rows(range(20)),
  });
  expect(result.repeated).toEqual(result.page);
  // Membership keys and one index batch select the first 20 pinned entries.
  expect(result.matching).toEqual({
    transactions: 1,
    requests: 3 + 20 + 1,
    batchedPreferences: 20,
    rows: rows(range(20, 2)),
  });
  // The batch ends at task-002. The last entry reads its own preference.
  expect(result.spread).toEqual({
    transactions: 1,
    requests: 2 + 2 + 1 + 1,
    batchedPreferences: 3,
    rows: [name(0), name(254)].map((id) => [id, { seen: id }]),
  });
  // After a full batch, each entry reads its own preference.
  expect(result.spreadRepeated).toEqual({
    ...result.spread,
    batchedPreferences: 0,
  });
});

test("rolls back received batches and migration failures without publishing changes", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const c = window.artifactTest.open();
    const notices = [];
    c.subscribe(() => notices.push("change"));
    const records = [
      {
        id: "good",
        channelId: "channel",
        type: "test.task",
        revision: { id: "a", content: "{}" },
      },
      {
        id: "bad",
        channelId: "",
        type: "test.task",
        revision: { id: "bad", content: "{}" },
      },
    ];
    const failure = await c
      .applyBatch({
        source: "all",
        refresh: await c.beginRefresh("all"),
        records,
      })
      .then(
        () => "unexpected",
        (error) => error.message,
      );
    const after = await c.get("good");
    const checkpoint = await c.checkpoint();
    const failedImport = window.artifactTest.open("viewer", "relay", "test", {
      name: "failed-import",
      project: () => {
        throw new Error("import projection failed");
      },
    });
    const importFailure = await failedImport
      .importBatch({
        records: [{ id: "one", local: {} }],
        preferences: [{ id: "one", value: false }],
        marker: "done",
      })
      .then(
        () => "unexpected",
        (error) => error.message,
      );
    const original = window.artifactTest.open("viewer", "relay", "test", {
      name: "migration",
    });
    await original.importBatch({
      records: [{ id: "one", local: { title: "saved" } }],
      preferences: [{ id: "one", value: false }],
      marker: "done",
    });
    const refresh = await original.beginRefresh("all");
    await original.completeRefresh(refresh, { expected: null, next: "saved" });
    const failing = window.artifactTest.open("viewer", "relay", "test", {
      name: "migration",
      version: 2,
      project: () => {
        throw new Error("projection failed");
      },
    });
    const migration = await failing.get("one").then(
      () => "unexpected",
      (error) => error.message,
    );
    return {
      failure,
      after,
      checkpoint,
      notices,
      migration,
      importFailure,
      failedImport: {
        row: await failedImport.get("one"),
        marker: await failedImport.imported("done"),
        preference: await failedImport.preferences.get("one"),
      },
      imported: await original.imported("done"),
      pref: await original.preferences.get("one"),
      saved: (await original.get("one")).record.local,
      progress: await original.checkpoint(),
      indexed: (
        await original.page({ index: "archive", value: "false" })
      ).entries.map((entry) => entry.record.id),
    };
  });
  expect(result).toEqual({
    failure: "Invalid authoritative artifact",
    after: undefined,
    checkpoint: null,
    notices: [],
    migration: "projection failed",
    importFailure: "import projection failed",
    failedImport: { row: undefined, marker: false, preference: undefined },
    imported: true,
    pref: false,
    saved: { title: "saved" },
    progress: "saved",
    indexed: ["one"],
  });
});

test("atomically indexes preference changes and preserves newer values during migration retries", async ({
  page,
  context,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const other = await context.newPage();
  await open(other, storageUrl);
  await page.evaluate(async () => {
    window.collection = window.artifactTest.open();
    await window.collection.importBatch({
      records: [{ id: "task", local: { archived: false } }],
      preferences: [{ id: "task", value: { pinned: true } }],
    });
  });
  await other.evaluate(async () => {
    const c = window.artifactTest.open();
    await c.preferences.update("task", () => ({
      archived: true,
      pinned: false,
    }));
  });
  const result = await page.evaluate(async () => {
    const c = window.collection;
    await c.importBatch({
      records: [{ id: "task", local: { lost: true } }],
      preferences: [{ id: "task", value: { pinned: true } }],
      marker: "done",
    });
    const arrivalOrders = [];
    for (const order of ["sync-first", "import-first"]) {
      const ordered = window.artifactTest.open("viewer", "relay", "test", {
        name: order,
      });
      const seed = () =>
        ordered.importBatch({
          records: [{ id: "task", local: { title: "saved device snapshot" } }],
          preferences: [{ id: "task", value: false }],
          marker: "done",
        });
      const sync = async () =>
        ordered.applyBatch({
          source: "all",
          refresh: await ordered.beginRefresh("all"),
          records: [
            {
              id: "task",
              channelId: "channel",
              type: "test.task",
              revision: { id: "shared", content: "{}" },
            },
          ],
        });
      if (order === "sync-first") {
        await sync();
        await seed();
      } else {
        await seed();
        await sync();
      }
      await ordered.importBatch({
        records: [{ id: "task", local: { title: "discarded retry" } }],
        preferences: [{ id: "task", value: true }],
        marker: "retry",
      });
      const entry = await ordered.get("task");
      arrivalOrders.push({
        local: entry.record.local,
        current: entry.record.current,
        preference: entry.preference,
        imported: await ordered.imported("done"),
        retried: await ordered.imported("retry"),
      });
    }
    return {
      arrivalOrders,
      archived: await c.page({ index: "archive", value: "true" }),
      active: await c.page({ index: "archive", value: "false" }),
      row: await c.get("task"),
    };
  });
  expect(result.active.entries).toHaveLength(0);
  expect(result.archived.entries).toHaveLength(1);
  expect(result.row.preference).toEqual({ archived: true, pinned: false });
  expect(result.row.record.local).toEqual({ archived: false });
  expect(result.arrivalOrders).toEqual([
    {
      local: { title: "saved device snapshot" },
      current: { id: "shared", content: "{}" },
      preference: false,
      imported: true,
      retried: true,
    },
    {
      local: { title: "saved device snapshot" },
      current: { id: "shared", content: "{}" },
      preference: false,
      imported: true,
      retried: true,
    },
  ]);
});

test("reuses unchanged stored state and indexes after repeat delivery", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    let projections = 0;
    const c = window.artifactTest.open("viewer", "relay", "test", {
      project: ({ record, preference }) => {
        projections++;
        return [
          {
            index: "state",
            value: JSON.stringify([
              record.local,
              preference,
              record.availability,
            ]),
            order: record.id,
          },
        ];
      },
    });
    const record = {
      id: "task",
      channelId: "channel",
      type: "test.task",
      revision: { id: "A", content: "{}" },
    };
    const refresh = await c.beginRefresh("all");
    const batch = {
      source: "all",
      refresh,
      records: [record],
      availability: [
        {
          id: "task",
          expectedRevision: "A",
          value: { state: "available" },
        },
      ],
    };
    await c.applyBatch(batch);
    await c.importBatch({
      records: [
        { id: "task", local: { title: "device", labels: ["one", "two"] } },
      ],
      preferences: [{ id: "task", value: { pinned: false, rank: 0 } }],
    });
    const before = await c.get("task");
    projections = 0;
    const writes = [];
    const put = IDBObjectStore.prototype.put;
    const remove = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.put = function (...args) {
      if (["records", "preferences", "entries"].includes(this.name))
        writes.push(this.name);
      return put.apply(this, args);
    };
    IDBObjectStore.prototype.delete = function (...args) {
      if (this.name === "entries") writes.push(this.name);
      return remove.apply(this, args);
    };
    try {
      await c.applyBatch(structuredClone(batch));
      await c.preferences.update("task", () => ({ rank: 0, pinned: false }));
      await c.importBatch({
        records: [{ id: "task", local: { title: "discarded retry" } }],
        preferences: [{ id: "task", value: true }],
        marker: "retry",
      });
      return {
        writes,
        projections,
        before,
        after: await c.get("task"),
        indexed: await c.page({
          index: "state",
          value: JSON.stringify([
            { title: "device", labels: ["one", "two"] },
            { pinned: false, rank: 0 },
            { state: "available" },
          ]),
        }),
        imported: await c.imported("retry"),
      };
    } finally {
      IDBObjectStore.prototype.put = put;
      IDBObjectStore.prototype.delete = remove;
    }
  });
  expect(result.writes).toEqual([]);
  expect(result.projections).toBe(0);
  expect(result.after).toEqual(result.before);
  expect(result.indexed.entries).toEqual([result.before]);
  expect(result.imported).toBe(true);
});

test("saves changing preferences without rewriting unchanged search indexes", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const c = window.artifactTest.open("viewer", "relay", "test", {
      project: ({ record, preference }) => {
        const indexes = Array.from({ length: 400 }, (_, i) => ({
          index: "search",
          value: `term-${i}`,
          order: record.id,
        }));
        return preference?.reverse ? indexes.reverse() : indexes;
      },
    });
    await c.importBatch({ records: [{ id: "task", local: {} }] });
    const writes = [];
    const put = IDBObjectStore.prototype.put;
    const remove = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === "entries") writes.push("put");
      return put.apply(this, args);
    };
    IDBObjectStore.prototype.delete = function (...args) {
      if (this.name === "entries") writes.push("delete");
      return remove.apply(this, args);
    };
    try {
      const notices = [];
      c.subscribe(() => notices.push("saved"));
      for (let activity = 0; activity < 10; activity++)
        await c.preferences.update("task", () => ({
          activity,
          reverse: activity % 2 === 1,
        }));
      return {
        writes,
        notices: notices.length,
        saved: await c.preferences.get("task"),
        indexed: await c.page({ index: "search", value: "term-200" }),
      };
    } finally {
      IDBObjectStore.prototype.put = put;
      IDBObjectStore.prototype.delete = remove;
    }
  });
  expect(result.writes).toEqual([]);
  expect(result.notices).toBe(10);
  expect(result.saved).toEqual({ activity: 9, reverse: true });
  expect(result.indexed.entries).toHaveLength(1);
  expect(result.indexed.entries[0].preference).toEqual(result.saved);
});

test("changes only affected index keys and rolls back an invalid projection", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const stable = { index: "all", value: "", order: "same" };
    const c = window.artifactTest.open("viewer", "relay", "test", {
      project: ({ preference }) => preference.indexes,
    });
    await c.importBatch({
      preferences: [
        {
          id: "task",
          value: {
            indexes: [stable, { index: "old", value: "old", order: "a" }],
          },
        },
      ],
    });
    const writes = [];
    const put = IDBObjectStore.prototype.put;
    const remove = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.put = function (value, ...args) {
      if (this.name === "entries") writes.push(["put", value.index]);
      return put.call(this, value, ...args);
    };
    IDBObjectStore.prototype.delete = function (key, ...args) {
      if (this.name === "entries") writes.push(["delete", key[2]]);
      return remove.call(this, key, ...args);
    };
    try {
      await c.preferences.update("task", () => ({
        indexes: [{ index: "next", value: "new", order: "z" }, stable, stable],
      }));
      const changed = {
        writes: [...writes],
        old: await c.page({ index: "old", value: "old" }),
        next: await c.page({ index: "next", value: "new" }),
        stable: await c.page({ index: "all", value: "" }),
      };
      const failure = await c.preferences
        .update("task", () => ({
          indexes: [{ index: "invalid", value: "", order: 5 }],
        }))
        .then(
          () => "unexpected",
          (error) => error.message,
        );
      const afterFailure = await c.page({ index: "next", value: "new" });
      writes.length = 0;
      await c.preferences.update("task", () => ({ indexes: [] }));
      return {
        changed,
        failure,
        afterFailure,
        removed: {
          writes,
          next: await c.page({ index: "next", value: "new" }),
          stable: await c.page({ index: "all", value: "" }),
        },
      };
    } finally {
      IDBObjectStore.prototype.put = put;
      IDBObjectStore.prototype.delete = remove;
    }
  });
  expect(result.changed.writes).toEqual([
    ["delete", "old"],
    ["put", "next"],
  ]);
  expect(result.changed.old.entries).toEqual([]);
  expect(result.changed.next.entries).toHaveLength(1);
  expect(result.changed.stable.entries).toEqual(result.changed.next.entries);
  expect(result.failure).toBe("Invalid artifact index entry");
  expect(result.afterFailure).toEqual(result.changed.next);
  expect(result.removed.writes).toEqual([
    ["delete", "all"],
    ["delete", "next"],
  ]);
  expect(result.removed.next.entries).toEqual([]);
  expect(result.removed.stable.entries).toEqual([]);
});

test("commits changed local data, preferences, revisions and availability", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const c = window.artifactTest.open("viewer", "relay", "test", {
      project: ({ record, preference }) => [
        {
          index: "state",
          value: JSON.stringify([
            record.local,
            preference,
            record.channelId,
            record.current,
            record.availability,
          ]),
          order: record.id,
        },
      ],
    });
    const refresh = await c.beginRefresh("all");
    const record = {
      id: "task",
      channelId: "channel",
      type: "test.task",
      revision: { id: "A", content: "{}" },
    };
    const states = [];
    async function capture() {
      const entry = await c.get("task");
      const r = entry.record;
      const page = await c.page({
        index: "state",
        value: JSON.stringify([
          r.local,
          entry.preference,
          r.channelId,
          r.current,
          r.availability,
        ]),
      });
      states.push({ entry, indexed: page.entries });
    }
    await c.applyBatch({ source: "all", refresh, records: [record] });
    await c.importBatch({
      records: [{ id: "task", local: { title: "device" } }],
    });
    await capture();
    await c.preferences.update("task", () => ({ pinned: false }));
    await c.preferences.update("task", (current) => {
      current.pinned = true;
      return current;
    });
    await capture();
    for (const revision of [
      { id: "A", content: '{"title":"updated"}' },
      {
        id: "A",
        content: '{"title":"updated"}',
        event: { tags: [["x", "one"]] },
      },
      {
        id: "A",
        content: '{"title":"updated"}',
        event: { tags: [["x", "two"]] },
      },
    ]) {
      await c.applyBatch({
        source: "all",
        refresh,
        records: [{ ...record, revision }],
      });
      await capture();
    }
    await c.applyBatch({
      source: "all",
      refresh,
      records: [{ ...record, channelId: "moved" }],
    });
    await capture();
    for (const value of [
      { state: "unavailable", reason: "access" },
      { state: "unavailable", reason: "removed" },
      { state: "available" },
    ]) {
      await c.applyBatch({
        source: "all",
        refresh,
        availability: [{ id: "task", expectedRevision: "A", value }],
      });
      await capture();
    }
    return states;
  });
  for (const { entry, indexed } of result) expect(indexed).toEqual([entry]);
  expect(result[0].entry.record.local).toEqual({ title: "device" });
  expect(result[1].entry.preference).toEqual({ pinned: true });
  expect(result.slice(2, 5).map(({ entry }) => entry.record.current)).toEqual([
    { id: "A", content: '{"title":"updated"}' },
    {
      id: "A",
      content: '{"title":"updated"}',
      event: { tags: [["x", "one"]] },
    },
    {
      id: "A",
      content: '{"title":"updated"}',
      event: { tags: [["x", "two"]] },
    },
  ]);
  expect(result[5].entry.record.channelId).toBe("moved");
  expect(result.slice(6).map(({ entry }) => entry.record.availability)).toEqual(
    [
      { state: "unavailable", reason: "access" },
      { state: "unavailable", reason: "removed" },
      { state: "available" },
    ],
  );
});

test("commits delta progress without inferring absence and preserves device data", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const c = window.artifactTest.open();
    const record = (id) => ({
      id,
      channelId: "channel",
      type: "test.task",
      revision: { id, content: "{}" },
    });
    const seed = await c.beginRefresh("all");
    await c.applyBatch({
      source: "all",
      refresh: seed,
      records: [record("missing"), record("seen")],
      availability: ["missing", "seen"].map((id) => ({
        id,
        expectedRevision: id,
        value: { state: "available" },
      })),
    });
    await c.completeRefresh(seed, { expected: null, next: "seed" });
    await c.preferences.update("missing", () => ({ pinned: false }));
    await c.importBatch({
      records: [{ id: "device-only", local: { title: "saved" } }],
    });
    const partial = await c.beginRefresh("all");
    await c.applyBatch({
      source: "all",
      refresh: partial,
    });
    await c.setRefreshError(partial, "Refresh limit reached");
    const before = await c.get("missing");
    const error = await c.refreshError();
    const refresh = await c.beginRefresh("all");
    const retainedError = await c.refreshError();
    const stale = await c
      .completeRefresh(partial, { expected: "seed", next: "wrong" })
      .then(
        () => "unexpected",
        (e) => e.message,
      );
    const wrongQuery = await c.beginRefresh("other").then(
      () => "unexpected",
      (e) => e.message,
    );
    await c.applyBatch({
      source: "all",
      refresh,
    });
    await c.completeRefresh(refresh, { expected: "seed", next: "complete" });
    const lateError = await c.setRefreshError(partial, "old error").then(
      () => "unexpected",
      (e) => e.message,
    );
    return {
      before,
      error,
      retainedError,
      stale,
      wrongQuery,
      lateError,
      missing: await c.get("missing"),
      seen: await c.get("seen"),
      local: await c.get("device-only"),
      checkpoint: await c.checkpoint(),
      clearedError: await c.refreshError(),
    };
  });
  expect(result.before.record.availability.state).toBe("available");
  expect(result.error).toBe("Refresh limit reached");
  expect(result.retainedError).toBe(result.error);
  expect(result.stale).toBe("Artifact refresh changed");
  expect(result.wrongQuery).toBe("Artifact collection query changed");
  expect(result.lateError).toBe("Artifact refresh changed");
  expect(result.missing.record.availability.state).toBe("available");
  expect(result.missing.record.current.content).toBe("{}");
  expect(result.missing.preference).toEqual({ pinned: false });
  expect(result.seen.record.availability.state).toBe("available");
  expect(result.local.record.local).toEqual({ title: "saved" });
  expect(result.checkpoint).toBe("complete");
  expect(result.clearedError).toBeNull();
});

test("applies explicit removals after missed revisions and rejects a failed page", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const c = window.artifactTest.open();
    const record = (id, revision) => ({
      id,
      channelId: "channel",
      type: "test.task",
      revision: { id: revision, content: "{}" },
    });
    const initial = await c.beginRefresh("all");
    await c.applyBatch({
      source: "all",
      refresh: initial,
      records: [record("task", "local-A")],
      availability: [
        {
          id: "task",
          expectedRevision: "local-A",
          value: { state: "available" },
        },
      ],
    });
    await c.completeRefresh(initial, { expected: null, next: "initial" });
    await c.preferences.update("task", () => false);
    const refresh = await c.beginRefresh("all");
    const failure = await c
      .applyBatch({
        source: "all",
        refresh,
        records: [record("new", "new-rev")],
        availability: [
          {
            id: "task",
            expectedRevision: "relay-B-not-saved",
            value: { state: "unavailable" },
          },
        ],
      })
      .then(
        () => "unexpected",
        (e) => e.message,
      );
    const progressAfterFailure = await c.checkpoint();
    const newAfterFailure = await c.get("new");
    const before = await c.get("task");
    await c.applyBatch({
      source: "all",
      refresh,
      availability: [
        {
          id: "task",
          expectedRevision: before.record.current.id,
          value: { state: "unavailable" },
        },
      ],
    });
    const mismatch = await c
      .completeRefresh(refresh, { expected: "wrong", next: "bad" })
      .then(
        () => "unexpected",
        (e) => e.message,
      );
    await c.completeRefresh(refresh, { expected: "initial", next: "removed" });
    const removed = await c.get("task");
    const restored = await c.beginRefresh("all");
    await c.applyBatch({
      source: "all",
      refresh: restored,
      records: [record("task", "relay-C")],
      availability: [
        {
          id: "task",
          expectedRevision: "relay-C",
          value: { state: "available" },
        },
      ],
    });
    await c.completeRefresh(restored, {
      expected: "removed",
      next: "restored",
    });
    return {
      failure,
      progressAfterFailure,
      newAfterFailure,
      mismatch,
      removed,
      restored: await c.get("task"),
    };
  });
  expect(result.failure).toBe("Artifact revision changed");
  expect(result.progressAfterFailure).toBe("initial");
  expect(result.newAfterFailure).toBeUndefined();
  expect(result.mismatch).toBe("Artifact checkpoint changed");
  expect(result.removed.record.current.id).toBe("local-A");
  expect(result.removed.record.availability.state).toBe("unavailable");
  expect(result.removed.preference).toBe(false);
  expect(result.restored.record.current.id).toBe("relay-C");
  expect(result.restored.record.availability.state).toBe("available");
  expect(result.restored.preference).toBe(false);
});

test("accepts authoritative heads without ancestry and rejects retired captures", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const c = window.artifactTest.open();
    const record = (id, channelId) => ({
      id: "task",
      channelId,
      type: "test.task",
      revision: { id, content: "{}" },
    });
    const old = await c.beginRefresh("all");
    await c.applyBatch({
      source: "all",
      refresh: old,
      records: [record("A", "old-home")],
    });
    const newer = await c.beginRefresh("all");
    await c.applyBatch({
      source: "all",
      refresh: newer,
      records: [record("C", "new-home")],
      availability: [
        { id: "task", expectedRevision: "C", value: { state: "available" } },
      ],
    });
    const stale = await c
      .applyBatch({
        source: "all",
        refresh: old,
        records: [record("C", "new-home")],
      })
      .then(
        () => "unexpected",
        (e) => e.message,
      );
    const revision = await c
      .applyBatch({
        source: "all",
        refresh: newer,
        availability: [
          { id: "task", expectedRevision: "A", value: { state: "available" } },
        ],
      })
      .then(
        () => "unexpected",
        (e) => e.message,
      );
    const mismatch = await c
      .applyBatch({ source: "other", refresh: newer })
      .then(
        () => "unexpected",
        (e) => e.message,
      );
    const raw = await c
      .applyBatch({ source: "all", records: [record("raw-live", "bad-home")] })
      .then(
        () => "unexpected",
        (e) => e.message,
      );
    await c.completeRefresh(newer, { expected: null, next: "done" });
    return {
      stale,
      revision,
      mismatch,
      raw,
      row: await c.get("task"),
    };
  });
  expect(result.stale).toBe("Artifact refresh changed");
  expect(result.revision).toBe("Artifact revision changed");
  expect(result.mismatch).toBe("Artifact refresh source mismatch");
  expect(result.raw).toBe("Artifact refresh source mismatch");
  expect(result.row.record.current.id).toBe("C");
  expect(result.row.record.channelId).toBe("new-home");
  expect(result.row.record.availability.state).toBe("available");
  expect(result.row.record).not.toHaveProperty("unresolved");
  expect(result.row.record).not.toHaveProperty("conflicts");
});

test("aborts page and progress commits when the owner closes", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const c = window.artifactTest.open();
    const refresh = await c.beginRefresh("all");
    await c.applyBatch({
      source: "all",
      refresh,
      records: [
        {
          id: "task",
          channelId: "channel",
          type: "test.task",
          revision: { id: "A", content: "{}" },
        },
      ],
      availability: [
        { id: "task", expectedRevision: "A", value: { state: "available" } },
      ],
    });
    const pre = new AbortController();
    pre.abort(new Error("owner closed"));
    const before = await c
      .completeRefresh(refresh, { expected: null, next: "bad" }, pre.signal)
      .then(
        () => "unexpected",
        (e) => e.message,
      );
    const put = IDBObjectStore.prototype.put;
    let controller;
    let abortCheckpoint = false;
    let abortRecord = false;
    let closeCheckpoint = false;
    IDBObjectStore.prototype.put = function (value, ...args) {
      const request = put.call(this, value, ...args);
      if (
        (this.name === "metadata" &&
          value.key === "checkpoint" &&
          abortCheckpoint) ||
        (this.name === "records" && abortRecord)
      )
        controller.abort(new Error("owner retired"));
      if (
        this.name === "metadata" &&
        value.key === "checkpoint" &&
        closeCheckpoint
      )
        c.close();
      return request;
    };
    try {
      controller = new AbortController();
      abortCheckpoint = true;
      const during = await c
        .completeRefresh(
          refresh,
          { expected: null, next: "bad" },
          controller.signal,
        )
        .then(
          () => "unexpected",
          (e) => e.message,
        );
      abortCheckpoint = false;
      abortRecord = true;
      controller = new AbortController();
      const batch = await c
        .applyBatch(
          {
            source: "all",
            refresh,
            records: [
              {
                id: "task",
                channelId: "new-home",
                type: "test.task",
                revision: { id: "B", content: "{}" },
              },
            ],
          },
          controller.signal,
        )
        .then(
          () => "unexpected",
          (e) => e.message,
        );
      abortRecord = false;
      const row = await c.get("task");
      const checkpoint = await c.checkpoint();
      closeCheckpoint = true;
      const closed = await c
        .completeRefresh(refresh, { expected: null, next: "closed" })
        .then(
          () => "unexpected",
          (e) => e.message,
        );
      return { before, during, batch, closed, row, checkpoint };
    } finally {
      IDBObjectStore.prototype.put = put;
    }
  });
  expect(result.before).toBe("owner closed");
  expect(result.during).toBe("owner retired");
  expect(result.batch).toBe("owner retired");
  expect(result.closed).toBe("Artifact collection closed");
  expect(result.row.record.current.id).toBe("A");
  expect(result.row.record.availability.state).toBe("available");
  expect(result.checkpoint).toBeNull();
});

test("upgrades across windows and rejects stale writes and refresh completion", async ({
  page,
  context,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const other = await context.newPage();
  await open(other, storageUrl);
  const refresh = await other.evaluate(async () => {
    window.collection = window.artifactTest.open();
    await window.collection.importBatch({
      records: [{ id: "task", local: {} }],
      preferences: [{ id: "task", value: true }],
    });
    return window.collection.beginRefresh("all");
  });
  const result = await page.evaluate(async () => {
    const newer = window.artifactTest.open("viewer", "relay", "test", {
      version: 2,
      project: ({ preference }) => [
        { index: "value", value: JSON.stringify(preference), order: "" },
      ],
    });
    window.collection = newer;
    await newer.preferences.update("task", () => null);
    const page = await newer.page({ index: "value", value: "null" });
    const older = window.artifactTest.open();
    const downgrade = await older.get("task").then(
      () => "unexpected",
      (e) => e.message,
    );
    const incompatible = window.artifactTest.open("viewer", "relay", "test", {
      version: 2,
      type: "other.task",
    });
    const type = await incompatible.get("task").then(
      () => "unexpected",
      (e) => e.message,
    );
    return { page, downgrade, type };
  });
  const stale = await other.evaluate(async (refresh) => {
    const error = (e) => e.message;
    return Promise.all([
      window.collection.preferences
        .update("task", () => false)
        .then(() => "unexpected", error),
      window.collection
        .completeRefresh(refresh, { expected: null, next: "stale" })
        .then(() => "unexpected", error),
    ]);
  }, refresh);
  expect(result.page.entries[0].preference).toBeNull();
  expect(stale).toEqual([
    "Artifact collection version changed",
    "Artifact collection version changed",
  ]);
  expect(result.downgrade).toBe("Artifact collection requires a newer plugin");
  expect(result.type).toBe("Artifact collection type changed");
  expect(
    await page.evaluate(async () => {
      const c = window.collection;
      return {
        preference: await c.preferences.get("task"),
        checkpoint: await c.checkpoint(),
      };
    }),
  ).toEqual({ preference: null, checkpoint: null });
});

test("continues relay sync after a projection upgrade and starts over for a new query", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const reads = [];
    const upsert = (id) => ({
      type: "upsert",
      artifactId: id,
      event: {
        id: `revision-${id}`,
        pubkey: "a".repeat(64),
        created_at: 1,
        sig: "",
        kind: 45010,
        content: "{}",
        tags: [
          ["ar", "1"],
          ["d", id],
          ["h", "channel"],
          ["type", "test.task"],
          ["op", "create"],
        ],
      },
    });
    const reader = (changes, checkpoint) => ({
      async delta(_query, position) {
        reads.push({ delta: position });
        return {
          startedAt: "2026-12-01T00:00:00.000001Z",
          overlapSeconds: 120,
          changes,
          nextCursor: null,
          checkpoint,
        };
      },
      async current(_query, artifactIds) {
        reads.push({ current: artifactIds });
        return { startedAt: "2026-12-01T00:00:00.000002Z", changes: [] };
      },
    });
    const sync = (collection, checkpoint) =>
      window.artifactTest
        .reconcile(
          reader([upsert("task")], checkpoint),
          collection,
          "test.task",
          new AbortController().signal,
        )
        .then(
          () => "synced",
          (e) => e.message,
        );
    const byChannel = {
      version: 2,
      project: ({ record }) => [
        { index: "channel", value: record.channelId ?? "", order: record.id },
      ],
    };
    const open = (owner, overrides) =>
      window.artifactTest.open("viewer", "relay", owner, overrides);

    await sync(open("kept"), "first");
    reads.length = 0;
    const upgraded = open("kept", byChannel);
    await sync(upgraded, "second");
    const kept = reads.splice(0);
    const page = await upgraded.page({ index: "channel", value: "channel" });

    const moved = open("moved");
    const old = await moved.beginRefresh("old query");
    await moved.completeRefresh(old, {
      expected: null,
      next: JSON.stringify({ protocol: "incremental-v1", checkpoint: "old" }),
    });
    const strict = await sync(moved, "unused");
    reads.length = 0;
    const rebound = open("moved", byChannel);
    await sync(rebound, "rebound");
    return {
      kept,
      keptCheckpoint: await upgraded.checkpoint(),
      page: page.entries.map((entry) => entry.record.id),
      strict,
      rebound: reads,
      reboundCheckpoint: await rebound.checkpoint(),
      confirmed: await rebound.beginRefresh("old query").then(
        () => "unexpected",
        (e) => e.message,
      ),
    };
  });
  const progress = (checkpoint) =>
    JSON.stringify({ protocol: "incremental-v1", checkpoint });
  expect(result).toEqual({
    kept: [{ delta: { checkpoint: "first" } }],
    keptCheckpoint: progress("second"),
    page: ["task"],
    strict: "Artifact collection query changed",
    rebound: [{ delta: {} }, { current: ["task"] }],
    reboundCheckpoint: progress("rebound"),
    confirmed: "Artifact collection query changed",
  });
});

test("purges one identity and relay across collections", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const { createArtifactStore, purgeArtifactStorage } = await import(
      "/src/features/artifact-storage/store.ts"
    );
    const definition = {
      name: "one",
      type: "test.task",
      version: 1,
      project: () => [],
    };
    const first = createArtifactStore("viewer", "relay");
    const other = createArtifactStore("other", "relay");
    for (const c of [
      first.collection("test", definition),
      first.collection("test", { ...definition, name: "two" }),
      other.collection("test", definition),
    ]) {
      await c.importBatch({
        records: [{ id: "task", local: {} }],
        preferences: [{ id: "task", value: false }],
        marker: "done",
      });
    }
    first.close();
    other.close();
    const observer = createArtifactStore("viewer", "relay");
    const observed = observer.collection("test", definition);
    await observed.get("task");
    const notification = new Promise((resolve) => observed.subscribe(resolve));
    await purgeArtifactStorage("viewer", "relay");
    await notification;
    observer.close();
    const reopened = createArtifactStore("viewer", "relay");
    const a = reopened.collection("test", definition);
    const b = reopened.collection("test", { ...definition, name: "two" });
    const retained = createArtifactStore("other", "relay");
    const values = {
      one: await a.get("task"),
      two: await b.get("task"),
      pref: await a.preferences.get("task"),
      marker: await a.imported("done"),
      other: await retained.collection("test", definition).get("task"),
    };
    reopened.close();
    retained.close();
    return values;
  });
  expect(result.one).toBeUndefined();
  expect(result.two).toBeUndefined();
  expect(result.pref).toBeUndefined();
  expect(result.marker).toBe(false);
  expect(result.other.preference).toBe(false);
});

test("upgrades saved device data and removes the obsolete membership store", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    await new Promise((resolve, reject) => {
      const request = indexedDB.open("buzz-artifacts-v1", 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        for (const name of [
          "records",
          "preferences",
          "entries",
          "metadata",
          "members",
        ]) {
          const store = db.createObjectStore(name, {
            keyPath:
              name === "entries"
                ? ["scope", "collection", "index", "value", "order", "id"]
                : name === "members"
                  ? ["scope", "collection", "source", "id"]
                  : name === "metadata"
                    ? ["scope", "collection", "key"]
                    : ["scope", "collection", "id"],
          });
          if (name === "entries" || name === "members")
            store.createIndex("record", ["scope", "collection", "id"]);
        }
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction(["records", "preferences"], "readwrite");
        const prefix = {
          scope: "relay:viewer",
          collection: JSON.stringify(["test", "tasks"]),
          id: "task",
        };
        tx.objectStore("records").put({
          ...prefix,
          record: {
            id: "task",
            local: { title: "saved" },
            current: { id: "A", content: "{}" },
            channelId: "channel",
            type: "test.task",
            availability: { state: "unknown" },
          },
        });
        tx.objectStore("preferences").put({
          ...prefix,
          value: { pinned: false },
        });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onabort = () => reject(tx.error);
      };
    });
    const c = window.artifactTest.open();
    const saved = await c.get("task");
    const page = await c.page({ index: "pin", value: "false" });
    const schema = await new Promise((resolve, reject) => {
      const request = indexedDB.open("buzz-artifacts-v1");
      request.onsuccess = () => {
        const db = request.result;
        resolve({
          version: db.version,
          members: db.objectStoreNames.contains("members"),
        });
        db.close();
      };
      request.onerror = () => reject(request.error);
    });
    return {
      saved,
      rows: page.entries.length,
      schema,
      channel: await c.knownIds({ channelId: "channel" }),
    };
  });
  expect(result.saved.record.local).toEqual({ title: "saved" });
  expect(result.saved.preference).toEqual({ pinned: false });
  expect(result.rows).toBe(1);
  expect(result.channel.ids).toEqual(["task"]);
  expect(result.schema).toEqual({ version: 3, members: false });
});

test("pages raw known IDs by channel without plugin index assumptions", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const c = window.artifactTest.open("viewer", "relay", "test", {
      project: () => [],
    });
    const record = (id, channelId, revision = id) => ({
      id,
      channelId,
      type: "test.task",
      revision: { id: revision, content: "{}" },
    });
    const refresh = await c.beginRefresh("all");
    await c.applyBatch({
      source: "all",
      refresh,
      records: [record("a", "one"), record("b", "one"), record("c", "two")],
    });
    await c.importBatch({ records: [{ id: "local", local: {} }] });
    const first = await c.knownIds({ channelId: "one", limit: 1 });
    const second = await c.knownIds({
      channelId: "one",
      limit: 1,
      after: first.next,
    });
    await c.applyBatch({
      source: "all",
      refresh,
      records: [record("a", "two", "moved")],
    });
    return {
      first,
      second,
      all: await c.knownIds({}),
      one: await c.knownIds({ channelId: "one" }),
      two: await c.knownIds({ channelId: "two" }),
      projected: await c.page({ index: "none", value: "" }),
    };
  });
  expect(result.first).toEqual({ ids: ["a"], next: "a" });
  expect(result.second).toEqual({ ids: ["b"] });
  expect(result.all.ids).toEqual(["a", "b", "c", "local"]);
  expect(result.one.ids).toEqual(["b"]);
  expect(result.two.ids).toEqual(["a", "c"]);
  expect(result.projected.entries).toEqual([]);
});

test("retries database opening with a new handle after a transient failure", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const { createArtifactStore } = await import(
      "/src/features/artifact-storage/store.ts"
    );
    const store = createArtifactStore("viewer", "relay");
    const definition = {
      name: "retry",
      type: "test.task",
      version: 1,
      project: () => [],
    };
    const original = IDBFactory.prototype.open;
    let attempts = 0;
    IDBFactory.prototype.open = function (...args) {
      if (++attempts === 1)
        throw new DOMException("Temporary open failure", "UnknownError");
      return original.apply(this, args);
    };
    try {
      const failed = store.collection("test", definition);
      const error = await failed.get("task").then(
        () => "unexpected",
        (e) => e.message,
      );
      failed.close();
      const retried = store.collection("test", definition);
      await retried.importBatch({ records: [{ id: "task", local: {} }] });
      return { error, attempts, saved: !!(await retried.get("task")) };
    } finally {
      IDBFactory.prototype.open = original;
      store.close();
    }
  });
  expect(result).toEqual({
    error: "Temporary open failure",
    attempts: 2,
    saved: true,
  });
});

test("direct reads do not wait for an index-only transaction", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const c = window.artifactTest.open();
    await c.importBatch({
      records: [{ id: "task", local: { title: "saved" } }],
    });
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("buzz-artifacts-v1", 3);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tx = db.transaction("entries", "readwrite");
    let held = true;
    const release = () => {
      held = false;
      tx.abort();
    };
    const timeout = setTimeout(release, 5000);
    const keepActive = () => {
      if (held) tx.objectStore("entries").count().onsuccess = keepActive;
    };
    keepActive();
    try {
      const row = await c.get("task");
      await c.preferences.get("task");
      const ids = await c.knownIds({ limit: 10 });
      const error = await c.refreshError();
      const checkpoint = await c.checkpoint();
      return { held, row, ids, error, checkpoint };
    } finally {
      clearTimeout(timeout);
      if (held) release();
      db.close();
    }
  });
  expect(result.held).toBe(true);
  expect(result.row.record.local).toEqual({ title: "saved" });
  expect(result.ids.ids).toEqual(["task"]);
  expect(result.error).toBeNull();
  expect(result.checkpoint).toBeNull();
});

test("reads many IDs in one transaction with the results of single reads", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const c = window.artifactTest.open();
    await c.importBatch({
      records: [
        { id: "a", local: { title: "A" } },
        { id: "b", local: { title: "B" } },
      ],
      preferences: [{ id: "b", value: { pinned: true } }],
    });
    await window.artifactTest
      .open("other")
      .importBatch({ records: [{ id: "elsewhere", local: {} }] });
    const ids = ["b", "missing", "a", "b", "elsewhere"];
    let transactions = 0;
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args) {
      transactions++;
      return transaction.apply(this, args);
    };
    let callbacks = 0;
    const success = Object.getOwnPropertyDescriptor(
      IDBRequest.prototype,
      "onsuccess",
    );
    Object.defineProperty(IDBRequest.prototype, "onsuccess", {
      ...success,
      set(handler) {
        success.set.call(
          this,
          typeof handler === "function"
            ? function (event) {
                callbacks++;
                return handler.call(this, event);
              }
            : handler,
        );
      },
    });
    let entries;
    try {
      entries = await c.getMany(ids);
    } finally {
      IDBDatabase.prototype.transaction = transaction;
      Object.defineProperty(IDBRequest.prototype, "onsuccess", success);
    }
    const reject = (promise) =>
      promise.then(
        () => null,
        (error) => error.name,
      );
    return {
      transactions,
      callbacks,
      entries,
      singles: await Promise.all(ids.map((id) => c.get(id))),
      empty: await c.getMany([]),
      invalid: await reject(c.getMany(["a", {}])),
      oversized: await reject(
        c.getMany(Array.from({ length: 1001 }, (_, i) => `task-${i}`)),
      ),
    };
  });
  expect(result.transactions).toBe(1);
  expect(result.entries).toEqual(result.singles);
  expect(result.entries.map((entry) => entry?.record.id)).toEqual([
    "b",
    undefined,
    "a",
    "b",
    undefined,
  ]);
  expect(result.entries[0].preference).toEqual({ pinned: true });
  expect(result.empty).toEqual([]);
  expect(result.invalid).toBe("DataError");
  expect(result.oversized).toBe("Error");
  // One success callback each for the schema, records, and preferences.
  expect(result.callbacks).toBe(3);
});

// Real transaction completion and BroadcastChannel ordering own this contract.
test("emits only changed IDs after commit and keeps metadata notifications", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const c = window.artifactTest.open();
    await c.get("a");
    const changes = [];
    const committedReads = [];
    let legacy = 0;
    c.subscribe(() => legacy++);
    const stop = c.subscribeChanges((hint) => {
      changes.push(hint);
      if (hint.ids) for (const id of hint.ids) committedReads.push(c.get(id));
    });
    await c.importBatch({
      records: [
        { id: "a", local: {} },
        { id: "b", local: {} },
      ],
      preferences: [{ id: "a", value: { pinned: false } }],
    });
    await c.importBatch({
      records: [{ id: "a", local: { ignored: true } }],
      preferences: [{ id: "a", value: { pinned: true } }],
      marker: "done",
    });
    await c.preferences.update("a", (current) => current);
    await c.preferences.update("a", (current) => {
      current.pinned = true;
      return current;
    });
    const refresh = await c.beginRefresh("all");
    const batch = {
      source: "all",
      refresh,
      records: [
        {
          id: "a",
          channelId: "home",
          type: "test.task",
          revision: { id: "A", content: "{}" },
        },
      ],
      availability: [
        { id: "a", expectedRevision: "A", value: { state: "available" } },
      ],
    };
    await c.applyBatch(batch);
    await c.applyBatch(batch);
    await c.applyBatch({ source: "all", refresh });
    await c.setRefreshError(refresh, "offline");
    await c.completeRefresh(refresh, { expected: null, next: "one" });
    const next = await c.beginRefresh("all");
    await c.applyBatch({
      source: "all",
      refresh: next,
      availability: [
        { id: "a", expectedRevision: "A", value: { state: "unavailable" } },
      ],
    });
    const rollback = await c
      .applyBatch({
        source: "all",
        refresh: next,
        records: [
          {
            id: "aborted",
            channelId: "home",
            type: "test.task",
            revision: { id: "B", content: "{}" },
          },
        ],
        availability: [
          { id: "a", expectedRevision: "stale", value: { state: "deleted" } },
        ],
      })
      .then(
        () => "unexpected",
        (error) => error.message,
      );
    const rolledBack = await c.get("aborted");
    const current = await c.get("a");
    const rows = await Promise.all(committedReads);
    stop();
    await c.preferences.update("a", () => false);
    return {
      changes,
      legacy,
      rollback,
      rolledBack,
      current,
      rowsPresent: rows.every(Boolean),
    };
  });
  expect(result.changes).toEqual([
    { ids: ["a", "b"] },
    { ids: ["a"] },
    { ids: ["a"] },
    { ids: ["a"] },
  ]);
  expect(result.legacy).toBe(11);
  expect(result.rollback).toBe("Artifact revision changed");
  expect(result.rolledBack).toBeUndefined();
  expect(result.current.record.availability.state).toBe("unavailable");
  expect(result.rowsPresent).toBe(true);
});

test("delivers hints to same-collection handles and windows with isolated scopes", async ({
  page,
  context,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const other = await context.newPage();
  await open(other, storageUrl);
  await other.evaluate(async () => {
    window.collection = window.artifactTest.open();
    await window.collection.get("a");
    window.hints = [];
    window.collection.subscribeChanges((hint) => window.hints.push(hint));
    window.change = new Promise((resolve) => {
      window.collection.subscribeChanges(async (hint) => {
        if (hint.ids?.includes("barrier"))
          resolve(await window.collection.get("a"));
      });
    });
  });
  const local = await page.evaluate(async () => {
    const { createArtifactStore } = await import(
      "/src/features/artifact-storage/store.ts"
    );
    const store = createArtifactStore("viewer", "relay");
    const definition = {
      name: "tasks",
      type: "test.task",
      version: 1,
      project: () => [],
    };
    const c = store.collection("test", definition);
    const peer = store.collection("test", definition);
    const scopes = [
      window.artifactTest.open("other"),
      window.artifactTest.open("viewer", "other"),
      window.artifactTest.open("viewer", "relay", "other"),
      store.collection("test", { ...definition, name: "other" }),
    ];
    const leaks = [];
    await Promise.all(scopes.map((scope) => scope.get("a")));
    const barriers = scopes.map((scope) => {
      scope.subscribeChanges((hint) => leaks.push(hint));
      // Each scope's legacy callback is a delivery barrier on that channel.
      return new Promise((resolve) => scope.subscribe(resolve));
    });
    const settled = Promise.all(barriers);
    await Promise.all(scopes.map((scope) => scope.get("a")));
    const hints = [];
    const delivered = new Promise((resolve) =>
      peer.subscribeChanges((hint) => {
        hints.push(hint);
        if (hint.ids?.includes("barrier")) resolve();
      }),
    );
    await peer.get("a");
    await c.importBatch({ records: [{ id: "a", local: { saved: true } }] });
    await c.importBatch({ records: [{ id: "barrier", local: {} }] });
    await delivered;
    // Send metadata-only commits after the target writes to establish completion
    // on every isolated scope without creating any changed-entry hints there.
    for (const scope of scopes) await scope.importBatch({ marker: "barrier" });
    await settled;
    store.close();
    return { hints, leaks };
  });
  expect((await other.evaluate(() => window.change)).record.local).toEqual({
    saved: true,
  });
  expect(await other.evaluate(() => window.hints)).toEqual([
    { ids: ["a"] },
    { ids: ["barrier"] },
  ]);
  expect(local).toEqual({
    hints: [{ ids: ["a"] }, { ids: ["barrier"] }],
    leaks: [],
  });
});

test("resets for legacy delivery, lifecycle gaps, upgrades and removals", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const { purgeArtifactStorage } = await import(
      "/src/features/artifact-storage/store.ts"
    );
    const c = window.artifactTest.open();
    await c.importBatch({ records: [{ id: "a", local: {} }] });
    const hints = [];
    let next;
    c.subscribeChanges((hint) => {
      hints.push(hint);
      next?.();
    });
    const notification = () =>
      new Promise((resolve) => {
        next = resolve;
      });
    const channel = new BroadcastChannel(
      `buzz-artifacts-v1:${JSON.stringify([c.scope.partition, JSON.stringify(["test", "tasks"])])}`,
    );
    for (const data of [
      null,
      { version: 42 },
      { version: 1, change: { ids: [1] } },
    ]) {
      const received = notification();
      channel.postMessage(data);
      await received;
    }
    let received = notification();
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    );
    await received;
    received = notification();
    const upgraded = window.artifactTest.open("viewer", "relay", "test", {
      version: 2,
    });
    await upgraded.get("a");
    await received;
    const stale = await c.get("a").then(
      () => "unexpected",
      (error) => error.message,
    );
    c.close();
    received = new Promise((resolve) => upgraded.subscribeChanges(resolve));
    await purgeArtifactStorage("viewer", "relay");
    const removal = await received;
    upgraded.close();
    const reopened = window.artifactTest.open("viewer", "relay", "test", {
      version: 2,
    });
    const removed = await reopened.get("a");
    channel.close();
    return { hints, stale, removal, removed };
  });
  expect(result.hints).toEqual(
    Array.from({ length: 5 }, () => ({ reset: true })),
  );
  expect(result.stale).toBe("Artifact collection version changed");
  expect(result.removal).toEqual({ reset: true });
  expect(result.removed).toBeUndefined();
});

test("bounds a 5000-record hint and updates one entry without rescanning", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const c = window.artifactTest.open();
    await c.get("task-0");
    const hints = [];
    c.subscribeChanges((hint) => hints.push(hint));
    const seeded = new Promise((resolve) => {
      const stop = c.subscribeChanges(() => {
        stop();
        resolve();
      });
    });
    await c.importBatch({
      records: Array.from({ length: 5000 }, (_, i) => ({
        id: `task-${i}`,
        local: {},
      })),
    });
    await seeded;
    const initial = hints.splice(0);
    let gets = 0;
    let cursors = 0;
    const get = IDBObjectStore.prototype.get;
    const cursor = IDBObjectStore.prototype.openCursor;
    IDBObjectStore.prototype.get = function (...args) {
      gets++;
      return get.apply(this, args);
    };
    IDBObjectStore.prototype.openCursor = function (...args) {
      cursors++;
      return cursor.apply(this, args);
    };
    const started = performance.now();
    try {
      const read = new Promise((resolve) =>
        c.subscribeChanges(async (hint) => {
          resolve(await Promise.all(hint.ids.map((id) => c.get(id))));
        }),
      );
      await c.preferences.update("task-2500", () => ({ pinned: true }));
      const rows = await read;
      return {
        initial,
        hints,
        gets,
        cursors,
        elapsedMs: performance.now() - started,
        rows: rows.length,
        preference: rows[0].preference,
      };
    } finally {
      IDBObjectStore.prototype.get = get;
      IDBObjectStore.prototype.openCursor = cursor;
    }
  });
  expect(result.initial).toEqual([{ reset: true }]);
  expect(result.hints).toEqual([{ ids: ["task-2500"] }]);
  expect(result.rows).toBe(1);
  expect(result.preference).toEqual({ pinned: true });
  expect(result.gets).toBe(6);
  expect(result.cursors).toBe(0);
  console.log(
    JSON.stringify({
      engine: test.info().project.name,
      updateMs: result.elapsedMs,
      gets: result.gets,
      cursors: result.cursors,
    }),
  );
});

test("buffers commits during a paged bootstrap and retires closed listeners", async ({
  page,
  storageUrl,
}) => {
  await open(page, storageUrl);
  const result = await page.evaluate(async () => {
    const c = window.artifactTest.open();
    await c.importBatch({
      records: [
        { id: "a", local: {} },
        { id: "c", local: {} },
      ],
    });
    const pending = new Set();
    const hints = [];
    const stop = c.subscribeChanges((hint) => {
      hints.push(hint);
      for (const id of hint.ids) pending.add(id);
    });
    const first = await c.page({ index: "archive", value: "false", limit: 1 });
    // The first page is held here while writes move behind its cursor.
    await c.preferences.update("a", () => ({ pinned: true }));
    const received = new Promise((resolve) => {
      const unsubscribe = c.subscribeChanges((hint) => {
        if (hint.ids?.includes("0")) {
          unsubscribe();
          resolve();
        }
      });
    });
    await c.importBatch({ records: [{ id: "0", local: {} }] });
    await received;
    const second = await c.page({
      index: "archive",
      value: "false",
      after: first.next,
    });
    const index = new Map(
      [...first.entries, ...second.entries].map((entry) => [
        entry.record.id,
        entry,
      ]),
    );
    for (const id of pending) index.set(id, await c.get(id));
    stop();
    const beforeClose = hints.length;
    let closedCalls = 0;
    c.subscribeChanges(() => closedCalls++);
    // Close inside the legacy callback, before the changed-entry callback runs.
    c.subscribe(() => c.close());
    await c.preferences.update("a", () => false);
    const rejected = await c.get("a").then(
      () => "unexpected",
      (error) => error.message,
    );
    return {
      ids: [...index.keys()].sort(),
      preference: index.get("a").preference,
      beforeClose,
      closedCalls,
      afterClose: hints.length,
      rejected,
    };
  });
  expect(result.ids).toEqual(["0", "a", "c"]);
  expect(result.preference).toEqual({ pinned: true });
  expect(result.afterClose).toBe(result.beforeClose);
  expect(result.closedCalls).toBe(0);
  expect(result.rejected).toBe("Artifact collection closed");
});
