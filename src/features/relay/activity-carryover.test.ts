import { afterEach, expect, it, vi } from "vitest";
import type { ReadIntent } from "./activity-api";
import {
  carryIntents,
  createCarryover,
  evidenceReady,
  muteIntents,
  nipRsSettled,
  type CarryoverSource,
} from "./activity-carryover";
import {
  applied,
  CHANNEL,
  conversationRow,
  DM,
  firstPage,
  hex,
  ME,
  memoryStorage,
  OTHER,
  ROOT,
  scriptedRelay,
  threadRow,
  totals,
} from "./activity-relay-fixture";
import {
  forgetActivityList,
  purgeActivityStorage,
  browserActivityStorage,
} from "./activity-storage";
import { type ActivityStore, createActivityStore } from "./activity-store";
import type { ReadSyncSnapshot } from "./read-state";
import { EMPTY_READ_STATE, type ReadState } from "./read-state-model";
import type {
  ThreadActivitySnapshot,
  UnreadCapability,
  UnreadSnapshot,
} from "./unread";

const stores: ActivityStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function makeStore(
  rows: unknown[] = [conversationRow(CHANNEL, { unread: false })],
  storage = memoryStorage(),
) {
  const relay = scriptedRelay();
  relay.read(firstPage(rows));
  const store = createActivityStore({ host: relay.host, storage });
  stores.push(store);
  return { relay, storage, store };
}

function makeSnapshot(
  channelId: string,
  overrides: Partial<UnreadSnapshot> = {},
): UnreadSnapshot {
  return {
    target: { kind: "channel", channelId },
    observedCount: 0,
    attentionCount: 0,
    coverage: "observed",
    freshness: "observed",
    manual: "none",
    sampled: true,
    ...overrides,
  };
}

function makeSource(
  overrides: {
    snapshots?: Record<string, UnreadSnapshot>;
    threads?: Record<
      string,
      readonly {
        rootId: string;
        unreadCount: number;
        marked?: number;
        markedReplies?: number;
      }[]
    >;
    manualThreads?: Record<string, ReadonlySet<string>>;
    pendingLookups?: ReadonlySet<string>;
    cutOff?: ReadonlySet<string>;
    readState?: ReadState;
    sync?: ReadSyncSnapshot;
    channels?: readonly { id: string; dm: boolean }[];
    confirmed?: boolean;
    muted?: ReadonlySet<string> | undefined;
  } = {},
): CarryoverSource {
  const sync: ReadSyncSnapshot = overrides.sync ?? {
    capability: "frontier-sync",
    status: "reconciled",
    completeness: "snapshot",
  };
  const base = {
    snapshot: (target: { channelId: string }) =>
      overrides.snapshots?.[target.channelId] ?? makeSnapshot(target.channelId),
    activity: (channelId: string): ThreadActivitySnapshot => ({
      channelId,
      coverage: "observed",
      freshness: "observed",
      items: (overrides.threads?.[channelId] ?? []).map((item) => ({
        channelId,
        rootId: item.rootId,
        latestMessageId: item.rootId,
        authorId: OTHER,
        createdAt: 100,
        preview: "",
        unreadCount: item.unreadCount,
        ...(item.marked !== undefined ? { marked: item.marked } : {}),
        ...(item.markedReplies !== undefined
          ? { markedReplies: item.markedReplies }
          : {}),
      })),
    }),
    cutOff: (channelId: string) => overrides.cutOff?.has(channelId) ?? false,
    manualThreads: (channelId: string) =>
      overrides.manualThreads?.[channelId] ?? new Set<string>(),
    pendingLookups: (channelId: string) =>
      overrides.pendingLookups?.has(channelId) ?? false,
    sync: () => sync,
    subscribeSync: () => () => {},
    ensure: async () => {},
  } as unknown as UnreadCapability;
  return {
    base,
    readState: () => overrides.readState ?? EMPTY_READ_STATE,
    channels: () => overrides.channels ?? [{ id: CHANNEL, dm: false }],
    confirmed: () => overrides.confirmed ?? true,
    muted: () => ("muted" in overrides ? overrides.muted : new Set<string>()),
    viewer: ME,
  };
}

it("nipRsSettled returns true for unsupported or known completeness and false for unknown", () => {
  expect(
    nipRsSettled({
      capability: "unsupported",
      status: "local",
      completeness: "unknown",
    }),
  ).toBe(true);
  expect(
    nipRsSettled({
      capability: "frontier-sync",
      status: "reconciled",
      completeness: "snapshot",
    }),
  ).toBe(true);
  expect(
    nipRsSettled({
      capability: "frontier-sync",
      status: "pending",
      completeness: "unknown",
    }),
  ).toBe(false);
});

it("muteIntents emits set_state muted only for listed unmuted rows, never unmuting relay-muted rows", async () => {
  const { store } = makeStore([
    conversationRow(CHANNEL, { unread: false, muted: false }),
    conversationRow(DM, { kind: "dm", unread: false, muted: true }),
    threadRow(ROOT, CHANNEL, { unread: false }),
  ]);
  await store.sync();
  expect(muteIntents(new Set([CHANNEL]), store)).toEqual([
    { type: "set_state", target: { channelId: CHANNEL }, state: "muted" },
  ]);
});

it("carryIntents carries NIP-RS-unread channels and listed threads with stored state and uses preview fallback for cutOff channels", async () => {
  const { store } = makeStore([
    conversationRow(CHANNEL, {
      unread: false,
      preview: hex("a"),
      author: OTHER,
      createdAt: 200,
    }),
    conversationRow(DM, {
      kind: "dm",
      unread: false,
      preview: hex("b"),
      author: OTHER,
      createdAt: 300,
    }),
    threadRow(ROOT, CHANNEL, { unread: false }),
  ]);
  await store.sync();
  const source = makeSource({
    channels: [
      { id: CHANNEL, dm: false },
      { id: DM, dm: true },
    ],
    snapshots: {
      [CHANNEL]: makeSnapshot(CHANNEL, { observedCount: 2 }),
      [DM]: makeSnapshot(DM, { observedCount: 0 }),
    },
    threads: {
      [CHANNEL]: [{ rootId: ROOT, unreadCount: 1 }],
    },
    cutOff: new Set([DM]),
    readState: {
      frontiers: {
        [CHANNEL]: 100,
        [DM]: 150, // older than DM preview createdAt=300
        [`thread:${ROOT}`]: 50,
      },
      overrides: {},
    },
  });
  expect(evidenceReady(source, store)).toBe(true);
  expect(carryIntents(source, store)).toEqual([
    { type: "carry_unread", target: { channelId: CHANNEL } },
    { type: "carry_unread", target: { channelId: CHANNEL, rootId: ROOT } },
    { type: "carry_unread", target: { channelId: DM } },
  ]);
});

it("carryover sends mutes first, then carry_unread in <=100 batches, retries unknowns, persists carried, and flushes held marks strictly after carry_unread", async () => {
  vi.useFakeTimers();
  const channelIds = Array.from({ length: 105 }, (_, i) => `ch-${i}`);
  const rows = [
    conversationRow(DM, { kind: "dm", unread: false, muted: false }),
    ...channelIds.map((id) => conversationRow(id, { unread: false })),
  ];
  const storage = memoryStorage();
  const { relay, store } = makeStore(rows, storage);
  await store.sync();

  // Hold a normal mark before carryover settles: it must NEVER go ahead of carry_unread.
  await store.send([
    {
      type: "mark_through",
      target: { channelId: "ch-0" },
      messageId: hex("a"),
    },
  ]);
  expect(store.heldCount).toBe(1);
  expect(relay.writes()).toEqual([]);

  const snapshots = Object.fromEntries(
    channelIds.map((id) => [id, makeSnapshot(id, { observedCount: 1 })]),
  );
  const frontiers = Object.fromEntries(channelIds.map((id) => [id, 50]));
  const source = makeSource({
    channels: [
      { id: DM, dm: true },
      ...channelIds.map((id) => ({ id, dm: false })),
    ],
    snapshots,
    readState: { frontiers, overrides: {} },
    muted: new Set([DM]),
  });

  // 1. Mute move: applied.
  relay.write(applied(1));
  relay.read({ rows: [], totals: null, marker: "100.6" });
  // 2. carry_unread batch 1 (100): 99 applied + 1 unknown; batch 2 (5): applied.
  relay.write({
    outcomes: [...Array.from({ length: 99 }, () => "applied"), "unknown"],
    rows: [],
  });
  relay.write(applied(5));
  relay.read({ rows: [], totals: null, marker: "100.7" });
  // 3. Retry of the 1 unknown carry_unread: applied.
  relay.write(applied(1));
  relay.read({ rows: [], totals: null, marker: "100.8" });
  // 4. Held mark_through flushes AFTER carryover opens the hold.
  relay.write(applied(1));
  relay.read({ rows: [], totals: null, marker: "100.9" });

  const carryover = createCarryover(source, store, () => 0);
  await carryover.run();
  await store.whenFlushed();

  expect(store.isMutesMoved).toBe(true);
  expect(store.isCarried).toBe(true);
  expect(store.heldCount).toBe(0);
  expect(storage.flagValue).toEqual({
    v: 1,
    carried: true,
    mutesMoved: true,
  });

  // Verify exact wire order: set_state -> carry_unread(100) -> carry_unread(5) -> carry_unread(1 retry) -> mark_through(1).
  const written = relay.writes().map((req) => {
    const intents = (req.body as { intents: { type: string }[] }).intents;
    return {
      count: intents.length,
      types: [...new Set(intents.map((i) => i.type))],
    };
  });
  expect(written).toEqual([
    { count: 1, types: ["set_state"] },
    { count: 100, types: ["carry_unread"] },
    { count: 5, types: ["carry_unread"] },
    { count: 1, types: ["carry_unread"] },
    { count: 1, types: ["mark_through"] },
  ]);

  // Restart with persisted flags: carryover does not rerun and writes are open once NIP-RS settles.
  const again = scriptedRelay();
  again.read(firstPage(rows));
  const restarted = createActivityStore({
    host: again.host,
    storage,
    nipRsSettled: true,
  });
  stores.push(restarted);
  expect(restarted.isCarried).toBe(true);
  expect(restarted.isMutesMoved).toBe(true);
  expect(restarted.writesOpen).toBe(true);

  carryover.dispose();
});

it("retries failed flags save on the next persist so carryover does not rerun after quota recovery", async () => {
  let allowFlagSave = false;
  const storage = memoryStorage();
  const realSave = storage.flags.save;
  storage.flags.save = (value: unknown) =>
    allowFlagSave ? realSave(value) : false;

  const { relay, store } = makeStore(
    [conversationRow(CHANNEL, { unread: false })],
    storage,
  );
  await store.sync();
  const source = makeSource({ readState: EMPTY_READ_STATE });
  const carryover = createCarryover(source, store, () => 0);
  await carryover.run();
  expect(store.isCarried).toBe(true);
  expect(storage.flagValue).toBeUndefined();

  // Quota recovers: next sync persists flags too.
  allowFlagSave = true;
  relay.read({ rows: [], totals: totals(), marker: "100.6" });
  await store.sync();
  expect(storage.flagValue).toEqual({
    v: 1,
    carried: true,
    mutesMoved: true,
  });
  carryover.dispose();
});

it("store.carry refuses non-carryover intents", async () => {
  const { store } = makeStore();
  await store.sync();
  await expect(
    store.carry([
      {
        type: "mark_through",
        target: { channelId: CHANNEL },
        messageId: hex("a"),
      } as ReadIntent,
    ]),
  ).rejects.toThrow("Only carryover and mute intents skip the hold");
});

it("forgetActivityList keeps carryover flags while purgeActivityStorage removes both list and flags", () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  });
  const storage = browserActivityStorage("part-1");
  storage.save({ v: 1, marker: "1.0", rows: [], totals: totals() });
  storage.flags?.save({ v: 1, carried: true, mutesMoved: true });

  forgetActivityList("part-1");
  expect(storage.load()).toBeNull();
  expect(storage.flags?.load()).toEqual({
    v: 1,
    carried: true,
    mutesMoved: true,
  });

  purgeActivityStorage("part-1");
  expect(storage.flags?.load()).toBeNull();
  expect(values.size).toBe(0);
});

it("honours 429 Retry-After on carryover writes without back-to-back retries", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const { relay, store } = makeStore([
    conversationRow(CHANNEL, { unread: false }),
  ]);
  await store.sync();
  const source = makeSource({
    snapshots: { [CHANNEL]: makeSnapshot(CHANNEL, { observedCount: 1 }) },
    readState: { frontiers: { [CHANNEL]: 50 }, overrides: {} },
  });

  // First carry_unread POST gets 429 with Retry-After: 120.
  relay.write({}, { status: 429, headers: { "retry-after": "120" } });
  const carryover = createCarryover(source, store, () => 0);
  await carryover.run();
  // Stopped after ONE failed POST, not three back-to-back.
  expect(relay.writes()).toHaveLength(1);
  expect(store.isCarried).toBe(false);

  // Inside the 120 s Retry-After window, no further POSTs are sent.
  await vi.advanceTimersByTimeAsync(119_000);
  expect(relay.writes()).toHaveLength(1);

  // At 120 s, retries once and succeeds.
  relay.write(applied(1));
  relay.read({ rows: [], totals: null, marker: "100.6" });
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.waitFor(() => expect(store.isCarried).toBe(true));
  expect(relay.writes()).toHaveLength(2);
  carryover.dispose();
});

it("carryIntents excludes device-only message marks on both channels and threads", async () => {
  const markedOnlyThread = hex("7");
  const mixedThread = hex("8");
  const { store } = makeStore([
    conversationRow(CHANNEL, { unread: false }),
    conversationRow(DM, { kind: "dm", unread: false }),
    threadRow(markedOnlyThread, CHANNEL, { unread: false }),
    threadRow(mixedThread, CHANNEL, { unread: false }),
  ]);
  await store.sync();

  const source = makeSource({
    channels: [
      { id: CHANNEL, dm: false },
      { id: DM, dm: true },
    ],
    snapshots: {
      // CHANNEL has only a device-local message mark: must NOT emit carry_unread.
      [CHANNEL]: makeSnapshot(CHANNEL, {
        observedCount: 1,
        attentionCount: 0,
        marked: { count: 1, attention: 0 },
        row: {
          observedCount: 1,
          attentionCount: 0,
          threadCount: 0,
          markedCount: 1,
        },
      }),
      // DM has 1 device mark plus 1 genuine unread message: MUST emit carry_unread.
      [DM]: makeSnapshot(DM, {
        observedCount: 2,
        attentionCount: 2,
        marked: { count: 1, attention: 1 },
        row: {
          observedCount: 2,
          attentionCount: 2,
          threadCount: 0,
          markedCount: 0,
        },
      }),
    },
    threads: {
      [CHANNEL]: [
        { rootId: markedOnlyThread, unreadCount: 1, marked: 1 },
        { rootId: mixedThread, unreadCount: 2, marked: 1 },
      ],
    },
    readState: {
      frontiers: {
        [CHANNEL]: 50,
        [DM]: 50,
        [`thread:${markedOnlyThread}`]: 50,
        [`thread:${mixedThread}`]: 50,
      },
      overrides: {},
    },
  });

  expect(carryIntents(source, store)).toEqual([
    {
      type: "carry_unread",
      target: { channelId: CHANNEL, rootId: mixedThread },
    },
    { type: "carry_unread", target: { channelId: DM } },
  ]);
});

it("carries unlisted channels and retained threads independently of parent row, skips read empty channels, and never replays applied batches on 429", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const emptyCh = "33333333-3333-3333-3333-333333333333";
  const evictedCh = "44444444-4444-4444-4444-444444444444";
  const orphanThread = hex("9");
  const { relay, store } = makeStore([
    // Empty read channel (preview: null) must NOT be carried as unread even when cutOff.
    { ...conversationRow(emptyCh, { unread: false }), preview: null },
    // Retained thread whose parent channel (evictedCh) is absent from the cached relay rows.
    threadRow(orphanThread, evictedCh, { unread: false }),
  ]);
  await store.sync();

  const source = makeSource({
    channels: [
      { id: emptyCh, dm: false },
      { id: evictedCh, dm: false },
    ],
    snapshots: {
      [emptyCh]: {
        target: { kind: "channel", channelId: emptyCh },
        observedCount: 0,
        attentionCount: 0,
        coverage: "observed",
        freshness: "observed",
        manual: "none",
      },
      [evictedCh]: makeSnapshot(evictedCh, { observedCount: 2 }),
    },
    cutOff: new Set([emptyCh]),
    threads: {
      [evictedCh]: [{ rootId: orphanThread, unreadCount: 1 }],
    },
    muted: new Set([evictedCh]),
    readState: {
      frontiers: {
        [emptyCh]: 50,
        [evictedCh]: 50,
        [`thread:${orphanThread}`]: 50,
      },
      overrides: {},
    },
  });

  // Unlisted channel in muted preferences still emits set_state muted.
  expect(muteIntents(new Set([evictedCh]), store)).toEqual([
    { type: "set_state", target: { channelId: evictedCh }, state: "muted" },
  ]);
  // Read empty channel is skipped; unlisted channel's unread + orphan thread are both carried.
  expect(carryIntents(source, store)).toEqual([
    {
      type: "carry_unread",
      target: { channelId: evictedCh, rootId: orphanThread },
    },
  ]);

  // 101 mute intents: batch 1 (100) applies, batch 2 (1) hits 429; retry sends ONLY the 1 remaining intent.
  const manyMuted = new Set(
    Array.from({ length: 101 }, (_, i) => `ch-muted-${i}`),
  );
  const batchSource = makeSource({
    channels: [],
    muted: manyMuted,
    readState: EMPTY_READ_STATE,
  });
  relay.write(applied(100));
  relay.write({}, { status: 429, headers: { "retry-after": "30" } });
  const carryover = createCarryover(batchSource, store, () => 0);
  await carryover.run();
  expect(relay.writes()).toHaveLength(2);
  expect(store.isMutesMoved).toBe(false);

  relay.write(applied(1));
  relay.read({ rows: [], totals: null, marker: "100.6" });
  await vi.advanceTimersByTimeAsync(30_000);
  await vi.waitFor(() => expect(store.isCarried).toBe(true));
  expect(relay.writes()).toHaveLength(3);
  expect(
    (relay.writes()[2]?.body as { intents: unknown[] } | undefined)?.intents,
  ).toHaveLength(1);
  carryover.dispose();
});

it("carries threads with a marked root + unread reply, carries manual whole-thread marks, and waits for pendingLookups", async () => {
  const rootMarkedThread = hex("b");
  const manualUndoThread = hex("c");
  const { store } = makeStore([
    conversationRow(CHANNEL, { unread: false }),
    threadRow(rootMarkedThread, CHANNEL, { unread: false }),
    threadRow(manualUndoThread, CHANNEL, { unread: false }),
  ]);
  await store.sync();

  // 1. Thread with a marked root (marked: 1, markedReplies: 0) and 1 real unread reply MUST carry;
  //    manual whole-thread Undo mark (zero unread replies) MUST carry.
  const source = makeSource({
    snapshots: { [CHANNEL]: makeSnapshot(CHANNEL, { observedCount: 0 }) },
    threads: {
      [CHANNEL]: [
        {
          rootId: rootMarkedThread,
          unreadCount: 1,
          marked: 1,
          markedReplies: 0,
        },
      ],
    },
    manualThreads: { [CHANNEL]: new Set([manualUndoThread]) },
    readState: {
      frontiers: {
        [CHANNEL]: 50,
        [`thread:${rootMarkedThread}`]: 50,
      },
      overrides: {},
    },
  });
  expect(carryIntents(source, store)).toEqual([
    {
      type: "carry_unread",
      target: { channelId: CHANNEL, rootId: rootMarkedThread },
    },
    {
      type: "carry_unread",
      target: { channelId: CHANNEL, rootId: manualUndoThread },
    },
  ]);

  // 2. evidenceReady returns false while a channel still has pending thread parent lookups.
  const waitingSource = makeSource({
    snapshots: { [CHANNEL]: makeSnapshot(CHANNEL, { observedCount: 0 }) },
    pendingLookups: new Set([CHANNEL]),
    readState: { frontiers: { [CHANNEL]: 50 }, overrides: {} },
  });
  expect(evidenceReady(waitingSource, store)).toBe(false);
});
