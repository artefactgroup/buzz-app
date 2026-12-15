import { afterEach, expect, it, vi } from "vitest";
import { BACKGROUND_MS } from "./background-lane";
import type { LiveCallbacks } from "./live";
import { createRelaySession } from "./session";
import {
  type Key,
  keypair,
  roster,
  scriptedTransport,
  unsigned,
} from "./testing";

// Messages in conversations that are not shown reach the session's
// subscribers at a fixed rate. These cases send the same per-agent cadence
// from 50 and 300 agents and check that subscribers hear no more from the
// larger crowd, while reads, shown conversations and access changes stay
// immediate.
afterEach(() => vi.useRealTimers());

const CHANNELS = 60;
const epoch = 1_800_000_000;

function background() {
  const viewer = keypair(),
    relay = keypair();
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  let live!: LiveCallbacks;
  const owner = createRelaySession(
    {
      ...wire.transport,
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    { outboxStorage: { load: () => [], save() {} }, backgroundLane: true },
  );
  live.state({ status: "connected", routes: [] });
  const channels = [
    ...Array.from({ length: CHANNELS }, (_, index) => `c${index}`),
    "shown",
  ];
  live.receive(channels.map((id) => roster(relay, id, [viewer.pubkey])));
  const stopWindow = owner.session.channels.subscribeWindow("shown", () => {});
  const heard = { list: 0, inbox: 0 };
  /** When any subscriber woke. One wake can reach a subscriber through more
   * than one of the session's projections. */
  const woke = new Set<number>();
  owner.session.channels.subscribeList(() => {
    heard.list++;
    woke.add(Date.now());
  });
  owner.session.unread.subscribeInbox(() => {
    heard.inbox++;
    woke.add(Date.now());
  });
  let serial = 0;
  const say = (
    key: Key,
    channelId: string,
    at = Math.floor(Date.now() / 1000),
  ) => {
    // The fixed-rate case sends 1,750 messages; signing them would take
    // most of its time.
    const event = unsigned(key, {
      kind: 9,
      content: `message ${++serial}`,
      created_at: at,
      tags: [["h", channelId]],
    });
    live.receive([event], { phase: "live", channelId });
    return event;
  };
  const preview = (id: string) =>
    owner.session.channels.list().channels.find((channel) => channel.id === id)
      ?.preview;
  return {
    owner,
    live,
    viewer,
    relay,
    heard,
    woke,
    say,
    preview,
    dispose() {
      stopWindow();
      owner.dispose();
    },
  };
}

/** Messages per conversation in their latest second. Messages in one second
 * order by id, so any of them can lead the preview. */
function sameSecond() {
  const latest = new Map<string, { at: number; contents: string[] }>();
  return {
    add(channelId: string, event: { created_at: number; content: string }) {
      const second = latest.get(channelId);
      if (second?.at === event.created_at) second.contents.push(event.content);
      else
        latest.set(channelId, {
          at: event.created_at,
          contents: [event.content],
        });
    },
    of: (channelId: string) => latest.get(channelId)?.contents ?? [],
  };
}

it("tells session subscribers of background messages at a fixed rate, however many agents post", () => {
  const keys = Array.from({ length: 300 }, () => keypair());
  const run = (agents: number) => {
    vi.useFakeTimers();
    vi.setSystemTime(epoch * 1000);
    const h = background();
    try {
      h.woke.clear();
      const latest = sameSecond();
      // Each agent posts every 2s in a conversation that is not shown.
      for (let ms = 0; ms < 10_000; ms += 10) {
        for (const [index, key] of keys.slice(0, agents).entries())
          if (Math.floor((index * 2000) / agents / 10) * 10 === ms % 2000) {
            const channelId = `c${index % CHANNELS}`;
            const event = h.say(key, channelId);
            latest.add(channelId, event);
            // Reads see each message at once.
            expect(latest.of(channelId)).toContain(h.preview(channelId));
          }
        vi.advanceTimersByTime(10);
      }
      const wakes = h.woke.size;
      // A shown conversation hears at once.
      const before = h.heard.list;
      const [key = keypair()] = keys;
      h.say(key, "shown");
      expect(h.heard.list).toBeGreaterThan(before);
      return wakes;
    } finally {
      h.dispose();
    }
  };
  const ticks = 10_000 / BACKGROUND_MS;
  for (const agents of [50, 300]) {
    expect(run(agents)).toBeLessThanOrEqual(ticks);
  }
});

it("tells subscribers at once of access changes and the viewer's own messages in background conversations", () => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch * 1000);
  const h = background();
  try {
    h.say(keypair(), "c1");
    const owed = h.heard.list;
    h.live.receive([roster(h.relay, "added", [h.viewer.pubkey], epoch)]);
    expect(h.heard.list).toBeGreaterThan(owed);
    expect(
      h.owner.session.channels
        .list()
        .channels.some((channel) => channel.id === "added"),
    ).toBe(true);
    const before = h.heard.list;
    h.say(h.viewer, "c3");
    expect(h.heard.list).toBeGreaterThan(before);
    expect(h.preview("c3")).toBeDefined();
  } finally {
    h.dispose();
  }
});

it("tells background subscribers within one tick, while open threads, notifications, live listeners and revocations stay immediate", () => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch * 1000);
  const h = background();
  const incoming: string[] = [];
  const live: string[] = [];
  h.owner.session.subscribeIncoming((messages) => {
    for (const message of messages) incoming.push(message.messageId);
  });
  h.owner.session.subscribeLive((batch) => {
    for (const event of batch.events) live.push(event.id);
  });
  try {
    // A background message waits at most one tick, and steady traffic does
    // not push that tick back.
    const before = h.heard.list;
    const first = h.say(keypair(), "c1");
    expect(incoming).toEqual([first.id]);
    expect(live).toEqual([first.id]);
    vi.advanceTimersByTime(BACKGROUND_MS - 10);
    h.say(keypair(), "c2");
    expect(h.heard.list).toBe(before);
    vi.advanceTimersByTime(10);
    expect(h.heard.list).toBeGreaterThan(before);

    // An open thread shows its conversation until it closes. Each message
    // here is a second newer, so it leads the preview.
    const root = h.say(keypair(), "c5");
    vi.advanceTimersByTime(1000);
    const thread = h.owner.session.thread("c5", root.id);
    const opened = h.heard.list;
    h.say(keypair(), "c5");
    expect(h.heard.list).toBeGreaterThan(opened);
    thread.dispose();
    vi.advanceTimersByTime(1000);
    const closed = h.heard.list;
    h.say(keypair(), "c5");
    expect(h.heard.list).toBe(closed);
    vi.advanceTimersByTime(BACKGROUND_MS);
    expect(h.heard.list).toBeGreaterThan(closed);

    // A revocation tells what background batches still owe, at once, and the
    // next tick owes nothing more.
    h.say(keypair(), "c6");
    const owed = h.heard.list;
    h.live.receive([roster(h.relay, "c7", [], epoch + 60)]);
    expect(h.heard.list).toBeGreaterThan(owed);
    expect(
      h.owner.session.channels
        .list()
        .channels.some((channel) => channel.id === "c7"),
    ).toBe(false);
    const settled = h.heard.list;
    vi.advanceTimersByTime(BACKGROUND_MS);
    expect(h.heard.list).toBe(settled);
  } finally {
    h.dispose();
  }
});

it("tells plugin views and held conversations at once, and keeps announcing past a failing subscriber", () => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch * 1000);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const h = background();
  try {
    // A plugin view of a background conversation hears its events at once.
    const view = h.owner.session.observe([
      { kinds: [9], "#h": ["c1"], limit: 20 },
    ]);
    let viewed = 0;
    const stopView = view.subscribe(() => viewed++);
    h.say(keypair(), "c1");
    expect(viewed).toBeGreaterThan(0);
    stopView();
    view.dispose();
    vi.advanceTimersByTime(BACKGROUND_MS);

    // A held conversation, and every conversation under a hold without one,
    // is told at once until the hold ends.
    const releaseOne = h.owner.session.foreground("c2");
    let before = h.heard.list;
    h.say(keypair(), "c2");
    expect(h.heard.list).toBeGreaterThan(before);
    releaseOne();
    before = h.heard.list;
    h.say(keypair(), "c2", epoch + 1);
    expect(h.heard.list).toBe(before);
    vi.advanceTimersByTime(BACKGROUND_MS);
    const releaseAll = h.owner.session.foreground();
    before = h.heard.list;
    h.say(keypair(), "c3");
    expect(h.heard.list).toBeGreaterThan(before);
    releaseAll();

    // A subscriber that throws on a tick does not cost the others theirs.
    const stopThrowing = h.owner.session.channels.subscribeList(() => {
      throw new Error("subscriber failed");
    });
    let later = 0;
    const stopLater = h.owner.session.channels.subscribeList(() => later++);
    h.say(keypair(), "c4");
    vi.advanceTimersByTime(BACKGROUND_MS);
    expect(later).toBeGreaterThan(0);
    expect(error).toHaveBeenCalled();
    stopThrowing();
    stopLater();
  } finally {
    h.dispose();
    error.mockRestore();
  }
});
