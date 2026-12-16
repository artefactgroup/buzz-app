import { afterEach, expect, it, vi } from "vitest";
import { followMutes } from "./activity-carryover";
import {
  applied,
  CHANNEL,
  conversationRow,
  DM,
  firstPage,
  memoryStorage,
  scriptedRelay,
  totals,
} from "./activity-relay-fixture";
import { type ActivityStore, createActivityStore } from "./activity-store";

const stores: ActivityStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  vi.useRealTimers();
});

async function setupFollower(
  rows: unknown[] = [
    conversationRow(CHANNEL, { unread: false, muted: false }),
    conversationRow(DM, { kind: "dm", unread: false, muted: true }),
  ],
  initialMuted: string[] = [],
) {
  const relay = scriptedRelay();
  relay.read(firstPage(rows));
  const storage = memoryStorage(undefined, {
    v: 1,
    carried: true,
    mutesMoved: true,
  });
  const store = createActivityStore({
    host: relay.host,
    storage,
    nipRsSettled: true,
  });
  stores.push(store);
  await store.sync();
  let muted = new Set(initialMuted);
  const follow = followMutes(
    store,
    () => muted,
    () => 0,
  );
  follow(); // establish baseline
  return {
    relay,
    store,
    follow,
    setMuted(next: string[]) {
      muted = new Set(next);
      follow();
    },
  };
}

it("leaves a relay-muted channel untouched on startup when preferences never changed it", async () => {
  const h = await setupFollower();
  expect(h.relay.writes()).toEqual([]);
  h.follow.dispose();
});

it("sends set_state muted then default once each on mute and unmute without looping", async () => {
  vi.useFakeTimers();
  const h = await setupFollower();
  h.relay.write(
    applied(1, [conversationRow(CHANNEL, { unread: false, muted: true })]),
  );
  h.relay.read({ rows: [], totals: null, marker: "100.6" });
  h.setMuted([CHANNEL]);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));
  expect(h.relay.writes()[0]?.body).toEqual({
    intents: [
      { type: "set_state", target: { channel_id: CHANNEL }, state: "muted" },
    ],
  });

  h.relay.write(
    applied(1, [conversationRow(CHANNEL, { unread: false, muted: false })]),
  );
  h.relay.read({ rows: [], totals: null, marker: "100.7" });
  h.setMuted([]);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(2));
  expect(h.relay.writes()[1]?.body).toEqual({
    intents: [
      { type: "set_state", target: { channel_id: CHANNEL }, state: "default" },
    ],
  });

  // Advancing timers must not resend set_state default.
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.relay.writes()).toHaveLength(2);
  h.follow.dispose();
});

it("resends set_state default when an unmute reverses an unknown mute before the post-write since read lands", async () => {
  vi.useFakeTimers();
  const h = await setupFollower();

  // Hold the post-write since GET so the row stays unmuted (stale) during backoff.
  const realRequest = h.relay.host.request;
  let releaseSince: (() => void) | undefined;
  h.relay.host.request = async (path, body, signal) => {
    if (body === undefined && path.includes("since=")) {
      await new Promise<void>((resolve) => {
        releaseSince = resolve;
      });
    }
    return realRequest(path, body, signal);
  };

  // First mute write comes back unknown (relay actually applied it, client doesn't know).
  h.relay.write({ outcomes: ["unknown"], rows: [] });
  h.relay.read({
    rows: [conversationRow(CHANNEL, { unread: false, muted: true })],
    totals: totals(),
    marker: "100.6",
  });
  h.setMuted([CHANNEL]);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));

  // User immediately unmutes while the post-write since read is still held!
  h.relay.write(
    applied(1, [conversationRow(CHANNEL, { unread: false, muted: false })]),
  );
  h.setMuted([]);

  // Backoff timer fires while the row is STILL stale (unmuted) -> must resend set_state default, NOT settle against stale row!
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(2));
  expect(h.relay.writes()[1]?.body).toEqual({
    intents: [
      { type: "set_state", target: { channel_id: CHANNEL }, state: "default" },
    ],
  });

  releaseSince?.();
  h.follow.dispose();
});

it("sends set_state default when an unmute reverses an applied mute with no echoed row before the post-write since read lands", async () => {
  const h = await setupFollower();

  // Hold the post-write since GET so the cached row stays muted: false after the applied mute.
  const realRequest = h.relay.host.request;
  const releaseSince: (() => void)[] = [];
  h.relay.host.request = async (path, body, signal) => {
    if (body === undefined && path.includes("since=")) {
      await new Promise<void>((resolve) => {
        releaseSince.push(resolve);
      });
    }
    return realRequest(path, body, signal);
  };

  // First mute write succeeds with applied but omits echoed rows.
  h.relay.write({ outcomes: ["applied"], rows: [] });
  h.relay.read({
    rows: [conversationRow(CHANNEL, { unread: false, muted: true })],
    totals: totals(),
    marker: "100.6",
  });
  h.setMuted([CHANNEL]);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));
  await vi.waitFor(() => expect(releaseSince).toHaveLength(1));
  // Cached row is still stale (muted: false).
  expect(h.store.snapshot().rows.get(`channel:${CHANNEL}`)?.muted).toBe(false);

  // User unmutes before the post-write since read returns: must still send set_state default.
  h.relay.write(
    applied(1, [conversationRow(CHANNEL, { unread: false, muted: false })]),
  );
  h.relay.read({
    rows: [conversationRow(CHANNEL, { unread: false, muted: false })],
    totals: totals(),
    marker: "100.7",
  });
  h.setMuted([]);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(2));
  expect(h.relay.writes()[1]?.body).toEqual({
    intents: [
      { type: "set_state", target: { channel_id: CHANNEL }, state: "default" },
    ],
  });

  for (const release of releaseSince) release();
  h.follow.dispose();
});

it("does not settle an unknown mute against an overlapping pre-write since read that finishes after the write", async () => {
  vi.useFakeTimers();
  const h = await setupFollower();

  const realRequest = h.relay.host.request;
  let holdSince = true;
  const releaseSince: (() => void)[] = [];
  h.relay.host.request = async (path, body, signal) => {
    if (holdSince && body === undefined && path.includes("since=")) {
      await new Promise<void>((resolve) => {
        releaseSince.push(resolve);
      });
    }
    return realRequest(path, body, signal);
  };

  // Start a pre-write since read (R1) BEFORE the mute write.
  h.relay.read({
    rows: [conversationRow(CHANNEL, { unread: false, muted: false })],
    totals: totals(),
    marker: "100.6",
  });
  const preWriteSync = h.store.sync();
  await vi.waitFor(() => expect(releaseSince).toHaveLength(1));

  // Mute write returns unknown (relay actually applied it).
  h.relay.write({ outcomes: ["unknown"], rows: [] });
  h.setMuted([CHANNEL]);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));

  // Pre-write since read R1 completes now with stale muted: false, while post-write R2 is held!
  h.relay.read({
    rows: [conversationRow(CHANNEL, { unread: false, muted: true })],
    totals: totals(),
    marker: "100.7",
  });
  releaseSince[0]?.();
  await vi.waitFor(() => expect(h.store.sinceReadCompleted).toBe(1));
  await vi.waitFor(() => expect(releaseSince).toHaveLength(2));

  // User unmutes while R2 is still in flight; backoff fires and must NOT settle against R1's stale row!
  h.relay.write(
    applied(1, [conversationRow(CHANNEL, { unread: false, muted: false })]),
  );
  h.setMuted([]);
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(2));
  expect(h.relay.writes()[1]?.body).toEqual({
    intents: [
      { type: "set_state", target: { channel_id: CHANNEL }, state: "default" },
    ],
  });

  holdSince = false;
  h.relay.read({ rows: [], totals: null, marker: "100.8" });
  for (const release of releaseSince.slice(1)) release();
  await preWriteSync;
  h.follow.dispose();
});

it("sends set_state for unlisted channels, reconciles seeded initial-move mutes on immediate unmute, and retries after HTTP failure", async () => {
  vi.useFakeTimers();
  const h = await setupFollower();

  // 1. Muting an unlisted channel (not yet in cached relay rows) still sends set_state muted.
  const newlyJoined = "55555555-5555-5555-5555-555555555555";
  h.relay.write(applied(1));
  h.relay.read({ rows: [], totals: null, marker: "100.6" });
  h.setMuted([newlyJoined]);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(1));
  expect(h.relay.writes()[0]?.body).toEqual({
    intents: [
      {
        type: "set_state",
        target: { channel_id: newlyJoined },
        state: "muted",
      },
    ],
  });

  // 2. Initial migration applied mute on CHANNEL (without echoing rows) + immediate unmute must send default.
  h.follow.seedApplied([
    { type: "set_state", target: { channelId: CHANNEL }, state: "muted" },
  ]);
  h.relay.write(applied(1));
  h.relay.read({ rows: [], totals: null, marker: "100.7" });
  h.setMuted([newlyJoined]);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(2));
  expect(h.relay.writes()[1]?.body).toEqual({
    intents: [
      { type: "set_state", target: { channel_id: CHANNEL }, state: "default" },
    ],
  });

  // 3. HTTP 500 failure on mute + immediate unmute retries with set_state default (never silently settled).
  h.relay.write({}, { status: 500 });
  h.setMuted([newlyJoined, CHANNEL]);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(3));
  h.relay.write(applied(1));
  h.relay.read({ rows: [], totals: null, marker: "100.8" });
  h.setMuted([newlyJoined]);
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.waitFor(() => expect(h.relay.writes()).toHaveLength(4));
  expect(h.relay.writes()[3]?.body).toEqual({
    intents: [
      { type: "set_state", target: { channel_id: CHANNEL }, state: "default" },
    ],
  });
  h.follow.dispose();
});

it("honours 429 Retry-After on mute follower writes", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const h = await setupFollower();

  h.relay.write({}, { status: 429, headers: { "retry-after": "60" } });
  h.setMuted([CHANNEL]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.relay.writes()).toHaveLength(1);

  // Nothing sent before the 60 s Retry-After elapses.
  await vi.advanceTimersByTimeAsync(59_000);
  expect(h.relay.writes()).toHaveLength(1);

  // At 60 s, retries and applies.
  h.relay.write(
    applied(1, [conversationRow(CHANNEL, { unread: false, muted: true })]),
  );
  h.relay.read({ rows: [], totals: null, marker: "100.6" });
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.relay.writes()).toHaveLength(2);
  h.follow.dispose();
});
