import { afterEach, expect, it, vi } from "vitest";
import { createAgentActivity } from "../agents/activity";
import type { LiveSnapshot } from "./live";
import { BACKGROUND_MS, backgroundClock } from "./background-lane";
import { createTyping } from "./typing";
import { keypair, unsigned } from "./testing";

// Live evidence for conversations that are not shown reaches subscribers at a
// fixed rate. These cases send the same per-agent cadence from 50 and 300
// agents and check that subscribers hear no more from the larger crowd.
const connected: LiveSnapshot = {
  status: "connected",
  routes: [{ id: "observer", status: "live", replay: "unknown" }],
};
const viewer = keypair();
const epoch = 1_800_000_000;
afterEach(() => vi.useRealTimers());
const pulse = (
  channelId: string,
  at: number,
  key: ReturnType<typeof keypair>,
) =>
  unsigned(key, {
    kind: 20002,
    content: "",
    tags: [["h", channelId]],
    created_at: at,
  });
it("tells subscribers of background agents at a fixed rate, however many agents work", () => {
  // Each agent reports a running turn every 2s in a conversation that is not
  // shown. Subscribers hear about it at most every BACKGROUND_MS, so
  // 300 agents cost them what 50 do; reads still see every frame at once.
  const run = (agents: number) => {
    vi.useFakeTimers();
    vi.setSystemTime(1800000000000);
    const observe = vi.fn();
    const activity = createAgentActivity(
      true,
      observe,
      () => true,
      undefined,
      undefined,
      undefined,
      { shown: (channel) => channel === "shown", clock: backgroundClock() },
    );
    const release = activity.queries.activate();
    activity.state(connected);
    const generation = observe.mock.lastCall?.[0] as number;
    let all = 0,
      channel = 0;
    activity.queries.subscribe(() => all++);
    activity.queries.subscribe(() => channel++, "c0");
    let serial = 0;
    const frame = (index: number, channelId: string) => {
      activity.receive(
        {
          id: (++serial).toString(16).padStart(64, "0"),
          agent: (index + 1).toString(16).padStart(64, "a"),
          createdAt: Math.floor(Date.now() / 1000),
          plaintext: JSON.stringify({
            kind: "turn_liveness",
            turnId: `turn-${index}`,
            channelId,
            sessionId: null,
            seq: serial,
            timestamp: new Date().toISOString(),
            payload: {},
          }),
        },
        generation,
      );
      return serial.toString(16).padStart(64, "0");
    };
    for (let ms = 0; ms < 10_000; ms += 10) {
      for (let index = 0; index < agents; index++)
        if (Math.floor((index * 2000) / agents / 10) * 10 === ms % 2000) {
          const id = frame(index, `c${index % 60}`);
          expect(activity.queries.snapshot().records.at(-1)?.id).toBe(id);
        }
      vi.advanceTimersByTime(10);
    }
    expect(activity.queries.snapshot("c0").turns).toHaveLength(
      Math.ceil(agents / 60),
    );
    const background = { all, channel };
    // A shown conversation hears at once.
    frame(0, "shown");
    expect(all).toBe(background.all + 1);
    release();
    activity.dispose();
    return background;
  };
  const few = run(50);
  const many = run(300);
  const ticks = 10_000 / BACKGROUND_MS;
  expect(few.all).toBeLessThanOrEqual(ticks);
  expect(many.all).toBeLessThanOrEqual(ticks);
  expect(many.channel).toBeLessThanOrEqual(ticks);
});
it("tells subscribers of background typing at a fixed rate, however many agents type", () => {
  const keys = Array.from({ length: 300 }, () => keypair());
  const run = (agents: number) => {
    vi.useFakeTimers();
    vi.setSystemTime(epoch * 1000);
    const owner = createTyping(
      viewer.pubkey,
      () => true,
      (fn) => fn(),
      { shown: (id) => id === "shown", clock: backgroundClock() },
    );
    let heard = 0;
    owner.capability.subscribe(() => heard++);
    // Every agent renews its typing every 3s in a conversation not shown.
    for (let ms = 0; ms < 9_000; ms += 10) {
      const at = Math.floor(Date.now() / 1000);
      for (const [index, key] of keys.slice(0, agents).entries())
        if (Math.floor((index * 3000) / agents / 10) * 10 === ms % 3000)
          owner.accept([pulse(`c${index % 60}`, at, key)], true);
      vi.advanceTimersByTime(10);
    }
    expect(owner.capability.snapshot()).toHaveLength(agents);
    const background = heard;
    owner.accept([pulse("shown", epoch + 9, keypair())], true);
    expect(heard).toBe(background + 1);
    owner.dispose();
    return background;
  };
  const ticks = 9_000 / BACKGROUND_MS;
  expect(run(50)).toBeLessThanOrEqual(ticks);
  expect(run(300)).toBeLessThanOrEqual(ticks);
});

it("tells a conversation's typing subscribers only of typing there", () => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch * 1000);
  const owner = createTyping(
    viewer.pubkey,
    () => true,
    (fn) => fn(),
  );
  let heard = 0;
  owner.capability.subscribeChannel("quiet", () => heard++);
  const quiet = owner.capability.channel("quiet");
  const keys = Array.from({ length: 300 }, () => keypair());
  owner.accept(
    keys.map((key, index) => pulse(`c${index % 60}`, epoch, key)),
    true,
  );
  expect(owner.capability.snapshot()).toHaveLength(300);
  expect(heard).toBe(0);
  expect(owner.capability.channel("quiet")).toBe(quiet);
  const [key = keypair()] = keys;
  owner.accept([pulse("quiet", epoch, key)], true);
  expect(heard).toBe(1);
  expect(owner.capability.channel("quiet")).toMatchObject([
    { channelId: "quiet", pubkey: key.pubkey },
  ]);
  owner.dispose();
});
