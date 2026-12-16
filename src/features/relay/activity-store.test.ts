import { afterEach, expect, test, vi } from "vitest";
import { LIST_MAX_ROWS, MAX_HELD_INTENTS } from "./activity-store";
import {
  browserActivityStorage,
  forgetActivityList,
  purgeActivityStorage,
} from "./activity-storage";
import { relayPartition } from "./partition";
import { purgeRelayCache, purgeRelayPartition } from "./partition-purge";
import {
  applied,
  CHANNEL,
  conversationRow,
  createTestStore,
  disposeStores,
  DM,
  firstPage,
  hex,
  holdWrites,
  loaded,
  memoryStorage,
  OTHER,
  ME,
  ROOT,
  scriptedRelay,
  threadRow,
  totals,
} from "./activity-relay-fixture";

afterEach(() => {
  disposeStores();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("a first page fills the list, and a restart reads since its saved marker", async () => {
  const { relay, storage, store } = loaded();
  await store.sync();
  expect(relay.reads().map((request) => request.path)).toEqual([
    "/me/activity?limit=500",
  ]);
  expect(store.snapshot().status).toBe("ready");
  expect(store.snapshot().rows.size).toBe(2);

  const again = scriptedRelay();
  again.read({ rows: [], totals: null, marker: "101.0" });
  const restarted = createTestStore({ host: again.host, storage });
  // Cold start shows the saved rows before any read.
  expect(restarted.snapshot().status).toBe("ready");
  expect(restarted.snapshot().totals).toEqual(
    totals({ channel: 1, thread: 1 }),
  );
  await restarted.sync();
  expect(again.reads().map((request) => request.path)).toEqual([
    "/me/activity?since=100.5",
  ]);
  // Null totals keep the last ones.
  expect(restarted.snapshot().totals).toEqual(
    totals({ channel: 1, thread: 1 }),
  );
});

test("the first-page fill follows next and keeps the first page's marker and totals", async () => {
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL)], { next: "cursor1" }));
  relay.read({
    rows: [conversationRow(DM, { kind: "dm" })],
    next: null,
    marker: "200.0",
  });
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
  });
  await store.sync();
  expect(relay.reads().map((request) => request.path)).toEqual([
    "/me/activity?limit=500",
    "/me/activity?limit=500&before=cursor1",
  ]);
  expect(store.snapshot().rows.size).toBe(2);
  expect(store.snapshot().totals?.channel).toBe(1);
});

test("reset discards the list and reads page one again", async () => {
  const { relay, store } = loaded();
  await store.sync();
  relay.read({ rows: [], reset: true, marker: null });
  relay.read(
    firstPage([conversationRow(DM, { kind: "dm" })], { marker: "300.0" }),
  );
  await store.sync();
  expect([...store.snapshot().rows.keys()]).toEqual([`dm:${DM}`]);
});

test("a removed conversation drops its threads with it", async () => {
  const { relay, store } = loaded();
  await store.sync();
  relay.read({
    rows: [],
    removed: [{ kind: "channel", id: CHANNEL }],
    totals: totals(),
    marker: "101.0",
  });
  await store.sync();
  expect(store.snapshot().rows.size).toBe(0);
  expect(store.snapshot().totals).toEqual(totals());
});

test("a failed read keeps the last rows, marks them stale and waits out Retry-After", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const { relay, store } = loaded();
  await store.sync();
  relay.read({}, { status: 429, headers: { "retry-after": "30" } });
  await store.sync();
  expect(store.snapshot().status).toBe("stale");
  expect(store.snapshot().rows.size).toBe(2);
  // Inside the window nothing is read.
  await store.sync();
  expect(relay.reads()).toHaveLength(2);
  relay.read({ rows: [], marker: "102.0" });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(relay.reads()).toHaveLength(3);
  expect(store.snapshot().status).toBe("ready");
});

test("a retry timer that fires before the clock reaches its time still reads", async () => {
  vi.useFakeTimers();
  const relay = scriptedRelay();
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    // The clock never moves, so the retry always lands "early".
    now: () => 0,
    random: () => 1,
  });
  await store.sync();
  expect(store.snapshot().status).toBe("empty");
  relay.read(firstPage([conversationRow(CHANNEL)]));
  await vi.advanceTimersByTimeAsync(1000);
  expect(store.snapshot().status).toBe("ready");
});

test("a malformed page fails the read rather than moving the marker", async () => {
  const { relay, store, storage } = loaded();
  await store.sync();
  relay.read({ rows: [{ kind: "channel", id: CHANNEL }], marker: "999.0" });
  await store.sync();
  expect(store.snapshot().status).toBe("stale");
  expect((storage.value as { marker: string }).marker).toBe("100.5");
});

test("a huge Retry-After waits at most an hour", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const { relay, store } = loaded();
  await store.sync();
  relay.read({}, { status: 429, headers: { "retry-after": "3000000" } });
  await store.sync();
  await vi.advanceTimersByTimeAsync(1000);
  expect(relay.reads()).toHaveLength(2);
  relay.read({ rows: [], marker: "102.0" });
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(relay.reads()).toHaveLength(3);
});

const row = (
  store: { snapshot(): { rows: ReadonlyMap<string, unknown> } },
  key: string,
) =>
  store.snapshot().rows.get(key) as
    | { unread: boolean; muted: boolean }
    | undefined;

const through = (channelId: string, messageId = hex("a")) =>
  ({ type: "mark_through", target: { channelId }, messageId }) as const;

test("a mark shows at once, and the row the relay answers with stands", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)]);
  await store.sync();
  const held = holdWrites(relay);
  relay.write(applied(1, [conversationRow(CHANNEL, { unread: false })]));
  const sending = store.send([through(CHANNEL)]);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().totals?.channel).toBe(0);
  await vi.waitFor(() => expect(held.waiting()).toBe(true));
  held.release();
  await sending;
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
});

/** A store whose first read listed `rows`, with marks still held. */
async function holding(rows = [conversationRow(CHANNEL)]) {
  const relay = scriptedRelay();
  const storage = memoryStorage();
  relay.read(firstPage(rows));
  const store = createTestStore({
    host: relay.host,
    storage,
    nipRsSettled: true,
  });
  await store.sync();
  return { relay, storage, store };
}

/** Each request's intent types, in the order sent. */
const intentTypes = (relay: ReturnType<typeof scriptedRelay>) =>
  relay
    .writes()
    .map((request) =>
      (request.body as { intents: { type: string }[] }).intents.map(
        (intent) => intent.type,
      ),
    );

test("marks wait until the carryover settles, then go out in the order asked", async () => {
  const { relay, store } = await holding();
  relay.write(applied(2));
  await store.send([through(CHANNEL)]);
  // Shown at once, but nothing reaches the relay: its first mark would close
  // the account's carryover.
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().totals?.channel).toBe(0);
  await store.send([{ type: "mark_unread", target: { channelId: CHANNEL } }]);
  expect(relay.writes()).toEqual([]);
  store.settleCarryover();
  await vi.waitFor(() =>
    expect(intentTypes(relay)).toEqual([["mark_through", "mark_unread"]]),
  );
});

test("a held mark stays shown over a read, and only the relay's row is saved", async () => {
  const { relay, storage, store } = await holding();
  const saved = () =>
    (storage.value as { rows: { id: string; unread: boolean }[] }).rows.find(
      (entry) => entry.id === CHANNEL,
    )?.unread;
  await store.send([through(CHANNEL)]);
  // A read that leaves the row alone saves the relay's copy: a quit now
  // leaves nothing on disk the relay does not hold.
  relay.read({ rows: [], marker: "101.0" });
  await store.sync();
  expect(saved()).toBe(true);
  // A read that lists the row unread does not undo the mark.
  relay.read({ rows: [conversationRow(CHANNEL)], marker: "102.0" });
  await store.sync();
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  expect(saved()).toBe(true);
});

test("a held mark does not hide a newer message, live or from a read", async () => {
  const { relay, store } = await holding([
    conversationRow(CHANNEL),
    conversationRow(DM, { kind: "dm" }),
  ]);
  await store.send([through(CHANNEL), through(DM)]);
  store.observe({ ...message, id: hex("e") });
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  relay.read({
    rows: [conversationRow(DM, { kind: "dm", preview: hex("f") })],
    marker: "101.0",
  });
  await store.sync();
  expect(row(store, `dm:${DM}`)?.unread).toBe(true);
});

test("clear drops held marks, so the carryover sends none of them", async () => {
  const { relay, store } = await holding();
  await store.send([through(CHANNEL)]);
  store.clear();
  store.settleCarryover();
  relay.write(applied(1));
  await store.send([through(DM)]);
  expect(relay.writes().map((request) => request.body)).toEqual([
    {
      intents: [
        {
          type: "mark_through",
          target: { channel_id: DM },
          message_id: hex("a"),
        },
      ],
    },
  ]);
});

test("marks go out one request at a time, in the order asked", async () => {
  const { relay, store } = loaded([
    conversationRow(CHANNEL),
    conversationRow(DM, { kind: "dm" }),
  ]);
  await store.sync();
  const held = holdWrites(relay);
  relay.write(applied(1));
  relay.write(applied(1));
  const first = store.send([through(CHANNEL)]);
  const second = store.send([
    { type: "mark_unread", target: { channelId: CHANNEL } },
  ]);
  await vi.waitFor(() => expect(held.waiting()).toBe(true));
  // Only the first has been sent: the second waits for its answer.
  held.release();
  await vi.waitFor(() => expect(relay.writes()).toHaveLength(1));
  await vi.waitFor(() => expect(held.waiting()).toBe(true));
  expect(relay.writes()).toHaveLength(1);
  held.release();
  await Promise.all([first, second]);
  expect(
    relay
      .writes()
      .map(
        (request) =>
          (request.body as { intents: { type: string }[] }).intents[0]?.type,
      ),
  ).toEqual(["mark_through", "mark_unread"]);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
});

test.each([
  ["blocked", { outcomes: ["blocked"] }],
  ["invalid", { outcomes: ["invalid"] }],
  ["unknown", { outcomes: ["unknown"] }],
  ["a failed request", undefined],
])(
  "a mark the relay did not apply (%s) puts its row and totals back",
  async (_, answer) => {
    const { relay, store } = loaded([conversationRow(CHANNEL)]);
    await store.sync();
    if (answer) relay.write(answer);
    await store.send([through(CHANNEL)]);
    expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
    expect(store.snapshot().totals?.channel).toBe(1);
  },
);

test("a write is followed by a since read for the totals it changed", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)]);
  await store.sync();
  relay.write(applied(1));
  relay.read({ rows: [], totals: totals({ thread: 1 }), marker: "101.0" });
  await store.send([through(CHANNEL)]);
  await vi.waitFor(() => expect(relay.reads()).toHaveLength(2));
  expect(relay.reads()[1]?.path).toBe("/me/activity?since=100.5");
});

test("more than 100 intents go in requests of 100", async () => {
  const { relay, store } = loaded();
  await store.sync();
  const intents = Array.from({ length: 150 }, () => through(CHANNEL));
  relay.write(applied(100));
  relay.write(applied(50));
  await store.send(intents);
  expect(
    relay
      .writes()
      .map(
        (request) => (request.body as { intents: unknown[] }).intents.length,
      ),
  ).toEqual([100, 50]);
});

test("a mark asked for before clear sends nothing after it", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)]);
  await store.sync();
  const held = holdWrites(relay);
  relay.write(applied(1));
  const first = store.send([through(CHANNEL)]);
  const second = store.send([through(DM)]);
  await vi.waitFor(() => expect(held.waiting()).toBe(true));
  store.clear();
  held.release();
  await Promise.all([first, second]);
  expect(relay.writes()).toHaveLength(1);
  expect(store.snapshot().rows.size).toBe(0);
});

test("a mark for a row the list does not have is still sent", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)]);
  await store.sync();
  relay.write(applied(1));
  await store.send([through(DM)]);
  expect(relay.writes()).toHaveLength(1);
});

const message = {
  channelId: CHANNEL,
  id: hex("c"),
  pubkey: OTHER,
  createdAt: 1796742900,
  broadcast: false,
  agents: false,
  own: false,
};

test("a live message follows the contract's rule for each row", async () => {
  const { store } = loaded([
    conversationRow(CHANNEL, { unread: false }),
    threadRow(ROOT, CHANNEL, { unread: false }),
  ]);
  await store.sync();
  // An agents-only reply moves its thread, never its conversation.
  store.observe({ ...message, rootId: ROOT, agents: true });
  expect(row(store, `thread:${ROOT}`)?.unread).toBe(true);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  // A top-level message makes the conversation unread; your own reads it.
  store.observe(message);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  store.observe({ ...message, id: hex("e"), pubkey: ME, own: true });
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
});

test("a live message never makes a muted row unread, though it moves its preview", async () => {
  const { store } = loaded([
    conversationRow(CHANNEL, { unread: false, muted: true }),
  ]);
  await store.sync();
  store.observe(message);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  const preview = (
    store.snapshot().rows.get(`channel:${CHANNEL}`) as {
      preview: { id: string };
    }
  ).preview;
  expect(preview.id).toBe(hex("c"));
});

test("a broadcast reply makes its conversation unread, as well as its thread", async () => {
  const { store } = loaded([
    conversationRow(CHANNEL, { unread: false }),
    threadRow(ROOT, CHANNEL, { unread: false }),
  ]);
  await store.sync();
  store.observe({ ...message, rootId: ROOT, broadcast: true });
  expect(row(store, `thread:${ROOT}`)?.unread).toBe(true);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
});

test("a plain reply leaves its conversation alone", async () => {
  const { store } = loaded([
    conversationRow(CHANNEL, { unread: false }),
    threadRow(ROOT, CHANNEL, { unread: false }),
  ]);
  await store.sync();
  store.observe({ ...message, rootId: ROOT });
  expect(row(store, `thread:${ROOT}`)?.unread).toBe(true);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
});

test("an agents-only top-level message leaves its conversation alone", async () => {
  const { store } = loaded([conversationRow(CHANNEL, { unread: false })]);
  await store.sync();
  store.observe({ ...message, agents: true });
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
});

test("clear forgets the list, drops a read in flight, and the next read is page one", async () => {
  const { relay, store, storage } = loaded();
  await store.sync();
  // A `since` read from before the access change is still on its way.
  relay.read({ rows: [conversationRow(DM, { kind: "dm" })], marker: "101.0" });
  const inFlight = store.sync();
  store.clear();
  expect(store.snapshot().rows.size).toBe(0);
  expect(storage.value).toBeUndefined();
  await inFlight;
  expect(store.snapshot().rows.size).toBe(0);
  expect(storage.value).toBeUndefined();
  relay.read(firstPage([conversationRow(OTHER)], { marker: "200.0" }));
  await store.sync();
  expect(relay.reads().map((request) => request.path)).toEqual([
    "/me/activity?limit=500",
    "/me/activity?since=100.5",
    "/me/activity?limit=500",
  ]);
  expect([...store.snapshot().rows.values()].map((r) => r.channelId)).toEqual([
    OTHER,
  ]);
  expect(storage.value).toMatchObject({ marker: "200.0" });
});

test("a corrupt saved list starts empty and reads page one", async () => {
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL)]));
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage({
      v: 1,
      marker: "1.0",
      rows: [{ kind: "channel" }],
    }),
  });
  expect(store.snapshot().status).toBe("empty");
  await store.sync();
  expect(relay.reads().map((request) => request.path)).toEqual([
    "/me/activity?limit=500",
  ]);
});

const stubStorage = (values: Map<string, string>) =>
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  });

test("Clear cache and a partition erase forget the saved list", async () => {
  const values = new Map<string, string>();
  stubStorage(values);
  const origin = "wss://relay.example";
  const storage = browserActivityStorage(relayPartition(origin, ME));
  const save = () =>
    storage.save({
      v: 1,
      marker: "100.5",
      rows: [conversationRow(CHANNEL)],
      totals: totals({ channel: 1 }),
    });
  const only = (name: string) => (store: string, work: () => Promise<void>) =>
    store === name ? work() : Promise.resolve();
  save();
  expect(storage.load()).not.toBe(null);
  await purgeRelayCache(origin, ME, only("relay activity list"));
  expect(storage.load()).toBe(null);
  expect(values.size).toBe(0);
  // Signing out purges the cache stores too, this one among them.
  save();
  await purgeRelayPartition(origin, ME, only("relay activity list"));
  expect(values.size).toBe(0);
});

test("a full or blocked storage keeps the list in memory only", async () => {
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("full");
    },
    removeItem: () => {
      throw new Error("blocked");
    },
  });
  const storage = browserActivityStorage("partition");
  expect(storage.load()).toBeUndefined();
  expect(() => storage.save({ v: 1 })).not.toThrow();
  expect(() => storage.clear()).not.toThrow();
});

test("writes are held with optimistic rows until both carried and nipRsSettled open, then flush in order <=100 per request", async () => {
  const relay = scriptedRelay();
  relay.read(
    firstPage([conversationRow(CHANNEL), conversationRow(DM, { kind: "dm" })]),
  );
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
  });
  await store.sync();
  expect(store.writesOpen).toBe(false);

  // Queue 150 intents across two calls while held; send returns immediately without parking waiters.
  const firstBatch = Array.from({ length: 80 }, (_, index) =>
    through(CHANNEL, hex(index % 2 === 0 ? "a" : "b")),
  );
  const secondBatch = [
    ...Array.from({ length: 69 }, () => through(DM, hex("c"))),
    { type: "mark_unread" as const, target: { channelId: CHANNEL } },
  ];
  await store.send(firstBatch);
  await store.send(secondBatch);

  // Optimistic row state shows immediately while held.
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  expect(row(store, `dm:${DM}`)?.unread).toBe(false);
  expect(store.heldCount).toBe(150);
  expect(relay.writes()).toEqual([]);

  // Opening only one gate still holds.
  store.setNipRsSettled(true);
  await Promise.resolve();
  expect(relay.writes()).toEqual([]);
  expect(store.heldCount).toBe(150);

  // Opening the second gate flushes in order, <=100 per request.
  relay.write(applied(100));
  relay.write(applied(50));
  relay.read({ rows: [], totals: null, marker: "101.0" });
  store.setCarried(true);
  await store.whenFlushed();

  expect(store.heldCount).toBe(0);
  expect(
    relay
      .writes()
      .map(
        (request) => (request.body as { intents: unknown[] }).intents.length,
      ),
  ).toEqual([100, 50]);
  const lastIntent = (
    relay.writes()[1]?.body as { intents: { type: string }[] } | undefined
  )?.intents.at(-1);
  expect(lastIntent?.type).toBe("mark_unread");
  store.dispose();
});

test("held marks never overwrite persisted relay state across a since read and restart", async () => {
  const { relay, storage, store } = loaded([conversationRow(CHANNEL)], {
    carried: false,
    nipRsSettled: false,
  });
  await store.sync();
  await store.send([through(CHANNEL)]);
  // Optimistic overlay shows read in memory while held.
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().totals?.channel).toBe(0);

  // An empty since read with null totals persists only the confirmed list.
  relay.read({ rows: [], totals: null, marker: "100.6" });
  await store.sync();
  expect(relay.writes()).toEqual([]);

  // Restarting from storage still sees the channel unread with total 1.
  const restarted = createTestStore({
    host: scriptedRelay().host,
    storage,
    carried: true,
    nipRsSettled: true,
  });
  expect(row(restarted, `channel:${CHANNEL}`)?.unread).toBe(true);
  expect(restarted.snapshot().totals?.channel).toBe(1);
  expect(restarted.heldCount).toBe(0);
});

test("clear drops held intents without sending them", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)], {
    carried: false,
    nipRsSettled: false,
  });
  await store.sync();
  await store.send([through(CHANNEL)]);
  expect(store.heldCount).toBe(1);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);

  store.clear();
  expect(store.heldCount).toBe(0);

  store.setNipRsSettled(true);
  store.setCarried(true);
  await store.whenFlushed();
  expect(relay.writes()).toEqual([]);
  store.dispose();
});

test("held queue caps at 1,000 intents, dropping the oldest and their optimistic overlay", async () => {
  const { relay, store } = loaded(
    [conversationRow(CHANNEL), conversationRow(DM, { kind: "dm" })],
    {
      carried: false,
      nipRsSettled: false,
    },
  );
  await store.sync();
  // First mark DM read, then queue 1,050 marks on CHANNEL so the DM mark is evicted.
  await store.send([through(DM)]);
  expect(row(store, `dm:${DM}`)?.unread).toBe(false);

  const total = MAX_HELD_INTENTS + 49;
  for (let index = 0; index < total; index++) {
    await store.send([through(CHANNEL, index.toString(16).padStart(64, "0"))]);
  }
  expect(store.heldCount).toBe(MAX_HELD_INTENTS);
  expect(store.droppedHeldCount).toBe(50);
  // Evicted DM mark no longer overrides the confirmed unread DM row.
  expect(row(store, `dm:${DM}`)?.unread).toBe(true);

  for (let batch = 0; batch < MAX_HELD_INTENTS / 100; batch++)
    relay.write(applied(100));
  relay.read({ rows: [], totals: null, marker: "101.0" });
  store.setNipRsSettled(true);
  store.setCarried(true);
  await store.whenFlushed();

  const sentIds = relay
    .writes()
    .flatMap((request) =>
      (request.body as { intents: { message_id: string }[] }).intents.map(
        (intent) => intent.message_id,
      ),
    );
  expect(sentIds).toHaveLength(MAX_HELD_INTENTS);
  // First 49 CHANNEL intents (+ 1 DM intent = 50 total) were dropped; remaining 1,000 arrived in order.
  expect(sentIds[0]).toBe((49).toString(16).padStart(64, "0"));
  expect(sentIds.at(-1)).toBe((total - 1).toString(16).padStart(64, "0"));
  store.dispose();
});

test("a newer live message overrides a held mark_through in snapshot and during flush", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)], {
    carried: false,
    nipRsSettled: false,
  });
  await store.sync();
  await store.send([through(CHANNEL, hex("a"))]);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().totals?.channel).toBe(0);

  // A newer live message arrives while the mark is still held: row must show unread again.
  store.observe(message);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  expect(store.snapshot().totals?.channel).toBe(1);

  // When gates open, the stale held mark still sends to the relay, but must not flip the newer row back to read mid-flush.
  const held = holdWrites(relay);
  relay.write(applied(1));
  relay.read({ rows: [], totals: null, marker: "101.0" });
  store.setNipRsSettled(true);
  store.setCarried(true);
  await vi.waitFor(() => expect(held.waiting()).toBe(true));
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  held.release();
  await store.whenFlushed();
  expect(relay.writes()).toHaveLength(1);
});

test("a since read returning a newer unread preview overrides a held mark_through", async () => {
  const { relay, store } = loaded([conversationRow(CHANNEL)], {
    carried: false,
    nipRsSettled: false,
  });
  await store.sync();
  await store.send([through(CHANNEL, hex("a"))]);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);

  relay.read({
    rows: [conversationRow(CHANNEL, { unread: true, preview: hex("b") })],
    totals: totals({ channel: 1 }),
    marker: "101.0",
  });
  await store.sync();
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  expect(store.snapshot().totals?.channel).toBe(1);
});

test("a since read redelivering the same preview id with a different relay at keeps a held mark_through active", async () => {
  const relay = scriptedRelay();
  relay.read(
    firstPage([conversationRow(CHANNEL, { unread: false })], {
      totals: totals(),
    }),
  );
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
  });
  await store.sync();
  // Live message arrives (sets client clock `at` and preview hex("c")).
  store.observe(message);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  expect(store.snapshot().totals?.channel).toBe(1);
  // Viewer reads it while writes are held.
  await store.send([through(CHANNEL, hex("c"))]);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().totals?.channel).toBe(0);

  // Next since read returns the same preview hex("c") unread with the relay's different `at`.
  relay.read({
    rows: [
      {
        ...conversationRow(CHANNEL, { unread: true, preview: hex("c") }),
        at: 1796742901,
      },
    ],
    totals: totals({ channel: 1 }),
    marker: "101.0",
  });
  await store.sync();
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);
  expect(store.snapshot().totals?.channel).toBe(0);
});
test("held marks queued before the first read still apply once their rows load", async () => {
  const relay = scriptedRelay();
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
  });
  // Queue a manual mark_unread, a matching mark_through, and a stale mark_through before any row is loaded.
  const third = "33333333-3333-3333-3333-333333333333";
  await store.send([
    { type: "mark_unread", target: { channelId: CHANNEL } },
    through(DM, hex("a")),
    through(third, hex("a")),
  ]);
  expect(store.heldCount).toBe(3);

  relay.read(
    firstPage([
      conversationRow(CHANNEL, { unread: false }),
      conversationRow(DM, { kind: "dm", unread: true, preview: hex("a") }),
      conversationRow(third, { unread: true, preview: hex("b") }),
    ]),
  );
  await store.sync();

  // mark_unread stays overlaid even though the relay returned unread: false.
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(true);
  // mark_through at hex("a") applies because the loaded row's preview matches.
  expect(row(store, `dm:${DM}`)?.unread).toBe(false);
  // mark_through at hex("a") does not hide a newer loaded preview hex("b").
  expect(row(store, `channel:${third}`)?.unread).toBe(true);

  // A loaded row with preview: null that was marked read through M stays read
  // when a subsequent since read delivers M as its first preview, while a later N lights it.
  const noPreview = "44444444-4444-4444-4444-444444444444";
  relay.read({
    rows: [{ ...conversationRow(noPreview, { unread: false }), preview: null }],
    totals: totals({ channel: 2 }),
    marker: "100.6",
  });
  await store.sync();
  await store.send([through(noPreview, hex("d"))]);
  relay.read({
    rows: [conversationRow(noPreview, { unread: true, preview: hex("d") })],
    totals: totals({ channel: 3 }),
    marker: "100.7",
  });
  await store.sync();
  expect(row(store, `channel:${noPreview}`)?.unread).toBe(false);

  relay.read({
    rows: [conversationRow(noPreview, { unread: true, preview: hex("e") })],
    totals: totals({ channel: 3 }),
    marker: "100.8",
  });
  await store.sync();
  expect(row(store, `channel:${noPreview}`)?.unread).toBe(true);
});
test("a failed held-mark flush keeps only unknown and unsent batches for backoff retry without restoring stale rows", async () => {
  vi.useFakeTimers();
  const relay = scriptedRelay();
  relay.read(
    firstPage([
      conversationRow(CHANNEL, { unread: true, preview: hex("a") }),
      conversationRow(DM, { kind: "dm", unread: true, preview: hex("b") }),
    ]),
  );
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    random: () => 0,
  });
  await store.sync();

  // Queue 101 held marks: batch 1 (100) marks CHANNEL read; batch 2 (1) marks DM read.
  const first100 = Array.from({ length: 100 }, () =>
    through(CHANNEL, hex("a")),
  );
  await store.send([...first100, through(DM, hex("b"))]);
  expect(store.heldCount).toBe(101);

  // Batch 1 succeeds and echoes CHANNEL read; batch 2 fails with 500.
  relay.write(
    applied(100, [
      conversationRow(CHANNEL, { unread: false, preview: hex("a") }),
    ]),
  );
  relay.write({}, { status: 500 });
  store.setNipRsSettled(true);
  store.setCarried(true);
  await store.whenFlushed();

  // Only the 1 failed intent remains held; batch 1 is not replayed and CHANNEL stays read.
  expect(store.heldCount).toBe(1);
  expect(relay.writes()).toHaveLength(2);
  expect(row(store, `channel:${CHANNEL}`)?.unread).toBe(false);

  // Backoff retry sends only the 1 remaining DM intent and succeeds.
  relay.write(
    applied(1, [
      conversationRow(DM, { kind: "dm", unread: false, preview: hex("b") }),
    ]),
  );
  relay.read({ rows: [], totals: null, marker: "101.0" });
  await vi.advanceTimersByTimeAsync(2_000);
  await store.whenFlushed();

  expect(store.heldCount).toBe(0);
  expect(relay.writes()).toHaveLength(3);
  expect(
    (relay.writes()[2]?.body as { intents: unknown[] } | undefined)?.intents,
  ).toHaveLength(1);
  expect(row(store, `dm:${DM}`)?.unread).toBe(false);
  store.dispose();
});

test("trims list to LIST_MAX_ROWS evicting oldest read unmuted rows on reads and echoed writes", async () => {
  const relay = scriptedRelay();
  // Fill 5,000 read rows across 10 pages of 500, plus 1 unread row on page 10.
  for (let page = 0; page < 10; page++) {
    const rows = Array.from({ length: 500 }, (_, i) => {
      const idx = page * 500 + i;
      return {
        ...conversationRow(`ch-${idx}`, {
          unread: idx === 0, // oldest row is unread and must be kept
          muted: idx === 1, // second oldest is muted and must be kept
        }),
        at: 1000 + idx,
      };
    });
    relay.read(
      page === 0
        ? firstPage(rows, { next: "p1", totals: totals({ channel: 1 }) })
        : { rows, next: page < 9 ? `p${page + 1}` : null, marker: "100.5" },
    );
  }
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    carried: true,
    nipRsSettled: true,
  });
  await store.sync();
  expect(store.snapshot().rows.size).toBe(LIST_MAX_ROWS);

  // A since read adding 5 new rows trims back to LIST_MAX_ROWS, evicting oldest read unmuted rows (ch-2..ch-6).
  const extraReadRows = Array.from({ length: 5 }, (_, i) => ({
    ...conversationRow(`new-read-${i}`, { unread: false }),
    at: 9000 + i,
  }));
  relay.read({ rows: extraReadRows, totals: null, marker: "101.0" });
  await store.sync();
  expect(store.snapshot().rows.size).toBe(LIST_MAX_ROWS);
  expect(store.snapshot().rows.has("channel:ch-0")).toBe(true);
  expect(store.snapshot().rows.has("channel:ch-1")).toBe(true);
  expect(store.snapshot().rows.has("channel:ch-2")).toBe(false);

  // An echoed write returning 3 more rows also trims to LIST_MAX_ROWS.
  const echoedRows = Array.from({ length: 3 }, (_, i) => ({
    ...conversationRow(`echo-${i}`, { unread: false }),
    at: 9500 + i,
  }));
  relay.write(applied(1, echoedRows));
  relay.read({ rows: [], totals: null, marker: "102.0" });
  await store.send([through("ch-0")]);
  expect(store.snapshot().rows.size).toBe(LIST_MAX_ROWS);
});

test("forgetActivityList and purgeActivityStorage propagate removeItem errors", () => {
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {
      throw new Error("storage blocked");
    },
  });
  expect(() => forgetActivityList("partition")).toThrow("storage blocked");
  expect(() => purgeActivityStorage("partition")).toThrow("storage blocked");
});

test("healthSnapshot tracks write outcomes, read counts, Retry-After, and settle_ms latency", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: true })]));
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    carried: true,
    nipRsSettled: true,
  });
  await store.sync(); // fill = 1

  // Failed read with Retry-After -> failures = 1, retryAfter = 1.
  relay.read({}, { status: 429, headers: { "retry-after": "5" } });
  await store.sync();
  // Retry timer fires after 5 s and receives a reset on since -> reset = 1, fill = 2.
  relay.read({ rows: [], reset: true, marker: null });
  relay.read(firstPage([conversationRow(CHANNEL, { unread: true })]));
  await vi.advanceTimersByTimeAsync(5_000);

  // Write outcomes: 1 applied + 1 blocked + 1 invalid + 1 unknown (failed), plus settle_ms from read mark to echoed read row.
  const originalRequest = relay.host.request;
  const held = holdWrites(relay);
  relay.write({
    outcomes: ["applied", "blocked", "invalid"],
    rows: [conversationRow(CHANNEL, { unread: false })],
  });
  relay.read({ rows: [], totals: null, marker: "101.0" });
  const sending = store.send([
    through(CHANNEL, hex("a")),
    through(DM, hex("b")),
    through("bad", hex("c")),
  ]);
  await vi.advanceTimersByTimeAsync(0);
  expect(held.waiting()).toBe(true);
  vi.advanceTimersByTime(250);
  held.release();
  await sending;

  // One failed write (no scripted answer -> 500 -> unknown = 1).
  relay.host.request = originalRequest;
  await store.send([through(DM, hex("d"))]);

  const health = store.healthSnapshot();
  expect(health.writes).toEqual({
    applied: 1,
    blocked: 1,
    invalid: 1,
    unknown: 1,
    held: 0,
    dropped: 0,
  });
  expect(health.reads).toMatchObject({
    fill: 2,
    reset: 1,
    failures: 1,
    retryAfter: 1,
  });
  expect(health.settleSamples).toEqual([250]);
});

test("settle_ms ignores mark_read and uses the latest mark_through start time", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  const relay = scriptedRelay();
  relay.read(firstPage([conversationRow(CHANNEL, { unread: true })]));
  const store = createTestStore({
    host: relay.host,
    storage: memoryStorage(),
    carried: true,
    nipRsSettled: true,
  });
  await store.sync();

  // Dwell mark_read does not mark the row read and must not start the settle timer.
  relay.write(applied(1, [conversationRow(CHANNEL, { unread: true })]));
  relay.read({ rows: [], totals: null, marker: "100.6" });
  await store.send([
    { type: "mark_read", target: { channelId: CHANNEL }, messageId: hex("a") },
  ]);

  // 10 minutes later, a real mark_through settles in 180 ms.
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  const held = holdWrites(relay);
  relay.write(applied(1, [conversationRow(CHANNEL, { unread: false })]));
  relay.read({ rows: [], totals: null, marker: "100.7" });
  const sending = store.send([through(CHANNEL, hex("b"))]);
  await vi.advanceTimersByTimeAsync(0);
  expect(held.waiting()).toBe(true);
  vi.advanceTimersByTime(180);
  held.release();
  await sending;

  expect(store.healthSnapshot().settleSamples).toEqual([180]);
});
