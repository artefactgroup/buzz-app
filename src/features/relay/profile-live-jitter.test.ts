import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { PROFILE_CACHE_BASE } from "./budget";
import type { LiveCallbacks } from "./live";
import { createProfileDirectory } from "./profile-directory";
import { createRelayReader } from "./reader";
import { createRelaySession } from "./session";
import { createUserStatuses } from "./user-status";
import {
  bounds,
  keypair,
  profile,
  roster,
  scriptedTransport,
  signed,
} from "./testing";

const relay = keypair(),
  viewer = keypair(),
  alice = keypair(),
  joiner = keypair();

beforeEach(() => {
  // Half of the 2 s window, so the read is due at 1000 ms.
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const joined = (channel: string, created_at = 1001) =>
  signed(relay, {
    kind: 40099,
    content: JSON.stringify({
      type: "member_joined",
      actor: alice.pubkey,
      target: joiner.pubkey,
    }),
    created_at,
    tags: [["h", channel]],
  });

async function open() {
  const scripted = scriptedTransport(viewer.pubkey, relay.pubkey, {
    statuses: true,
  });
  let live!: LiveCallbacks;
  const store = createRelaySession({
    ...scripted.transport,
    subscribe(callbacks) {
      live = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
  });
  const queries = store.session.channels;
  const receive = (events: Parameters<LiveCallbacks["receive"]>[0]) =>
    live.receive(events, { phase: "live" });
  receive([
    roster(relay, "c", [viewer.pubkey]),
    roster(relay, "d", [viewer.pubkey]),
  ]);
  const show = async (channel: string) => {
    queries.ensure(channel);
    scripted
      .next()
      .respond([
        bounds(relay, channel, "head", { has_more: false, next_cursor: null }),
      ]);
    await vi.advanceTimersByTimeAsync(0);
  };
  const reads = () =>
    scripted.pending.map((read) => ({
      kind: read.filters[0]?.kinds?.[0],
      authors: [...(read.filters[0]?.authors ?? [])].sort(),
    }));
  return { store, scripted, receive, show, reads };
}

it.each(["mounted", "retained"])(
  "a live member_joined reads the joiner's profile and status once, after the jitter, for a %s channel",
  async (kind) => {
    const { store, receive, show, reads, scripted } = await open();
    await show("c");
    // The retained channel's window outlives the view that moved on.
    if (kind === "retained") await show("d");
    expect(reads()).toEqual([]);
    receive([joined("c")]);
    // A row that mounts for the joiner meanwhile reads nothing of its own.
    store.session.statuses?.watch([joiner.pubkey]);
    await vi.advanceTimersByTimeAsync(999);
    expect(reads()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const both = [alice.pubkey, joiner.pubkey].sort();
    expect(reads()).toEqual([
      { kind: 0, authors: both },
      { kind: 30315, authors: both },
    ]);
    scripted.next().respond([]);
    scripted.next().respond([]);
    // Later events for the same people join the read that is done: none more.
    receive([joined("c", 1002)]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(reads().map((read) => read.kind)).not.toContain(0);
    store.dispose();
  },
);

it("a user-driven read of an identity waiting out the jitter starts at once, and the timer reads nothing more", async () => {
  const { store, receive, show, reads, scripted } = await open();
  await show("c");
  receive([joined("c")]);
  await vi.advanceTimersByTimeAsync(10);
  expect(reads()).toEqual([]);
  // A profile card opens for the joiner.
  const opening = store.session.profiles.ensure([joiner.pubkey], "foreground");
  await vi.advanceTimersByTimeAsync(0);
  expect(reads().map((read) => read.kind)).toEqual([0, 30315]);
  scripted.next().respond([]);
  scripted.next().respond([]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(reads()).toEqual([]);
  store.dispose();
  await opening.catch(() => {});
});

it("disposing during the jitter reads nothing and leaves no timers", async () => {
  const { store, receive, show, reads } = await open();
  await show("c");
  receive([joined("c")]);
  store.session.statuses?.watch([joiner.pubkey]);
  await vi.advanceTimersByTimeAsync(500);
  store.dispose();
  await vi.advanceTimersByTimeAsync(5000);
  expect(reads()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it("a live message from an uncached author names them after the jitter", async () => {
  const { store, receive, show, reads, scripted } = await open();
  await show("c");
  receive([
    signed(alice, {
      kind: 9,
      content: "hi",
      created_at: 1001,
      tags: [["h", "c"]],
    }),
  ]);
  await vi.advanceTimersByTimeAsync(999);
  expect(reads()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  const profileRead = scripted.pending.find(
    (read) => read.filters[0]?.kinds?.[0] === 0,
  );
  assert(profileRead);
  profileRead.respond([profile(alice, { name: "Alice" })]);
  await vi.advanceTimersByTimeAsync(0);
  expect(store.session.profiles.snapshot().get(alice.pubkey)?.name).toBe(
    "Alice",
  );
  store.dispose();
});

it.each(["another request arrives", "the budget shrinks"])(
  "reads every queued identity when %s",
  async (reason) => {
    const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
    const reader = createRelayReader(wire.transport);
    const directory = createProfileDirectory(reader.reader);
    const ids = Array.from({ length: PROFILE_CACHE_BASE + 1 }, (_, index) =>
      (index + 1).toString(16).padStart(64, "0"),
    );
    const ensure = (authors: readonly string[]) =>
      directory.queries.ensure(authors, "background", { live: true });

    try {
      const requests: Promise<void>[] = [];
      if (reason === "the budget shrinks") {
        const release = directory.queries.reserve?.(2);
        assert(release);
        release();
        await vi.advanceTimersByTimeAsync(29_500);
        requests.push(ensure(ids));
      } else {
        requests.push(ensure(ids.slice(0, -2)), ensure(ids.slice(-2)));
      }
      const sent = new Set<string>();
      const respond = async () => {
        while (wire.pending.length) {
          const read = wire.next();
          for (const id of read.filters[0]?.authors ?? []) sent.add(id);
          read.respond([]);
          await vi.advanceTimersByTimeAsync(0);
        }
      };
      await respond();
      await vi.advanceTimersByTimeAsync(1000);
      await respond();
      await Promise.all(requests);
      expect(sent).toEqual(new Set(ids));
    } finally {
      directory.dispose();
      reader.dispose();
    }
  },
);

it("reads all statuses claimed by a coalesced live wait", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey, {
    statuses: true,
  });
  const reader = createRelayReader(wire.transport);
  const statuses = createUserStatuses(reader.reader);
  const directory = createProfileDirectory(
    reader.reader,
    undefined,
    undefined,
    undefined,
    undefined,
    statuses,
  );
  const ids = Array.from({ length: 101 }, (_, index) =>
    (index + 1).toString(16).padStart(64, "0"),
  );
  const ensure = (authors: readonly string[]) =>
    directory.queries.ensure(authors, "background", {
      live: true,
      withStatuses: true,
    });
  try {
    const resolved = Promise.all([
      ensure(ids.slice(0, 90)),
      ensure(ids.slice(90)),
    ]);
    await vi.advanceTimersByTimeAsync(999);
    expect(wire.pending).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    const sent = new Set<string>();
    while (wire.pending.length) {
      const read = wire.next();
      if (read.filters[0]?.kinds?.includes(30315))
        for (const id of read.filters[0].authors ?? []) sent.add(id);
      read.respond([]);
      await vi.advanceTimersByTimeAsync(0);
    }
    await resolved;
    expect(sent).toEqual(new Set(ids));
  } finally {
    directory.dispose();
    statuses.dispose();
    reader.dispose();
  }
});

it("starts an uncached author's profile read immediately after a finite query", async () => {
  const { store, show, reads, scripted } = await open();
  try {
    await show("c");
    const event = signed(alice, {
      kind: 9,
      content: "hi",
      created_at: 1001,
      tags: [["h", "c"]],
    });
    const result = store.session.readRemote([{ ids: [event.id], limit: 1 }]);
    await vi.advanceTimersByTimeAsync(0);
    scripted.next().respond([event]);
    await result;
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toEqual([
      { kind: 0, authors: [alice.pubkey] },
      { kind: 30315, authors: [alice.pubkey] },
    ]);
  } finally {
    store.dispose();
  }
});
