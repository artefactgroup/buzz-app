import { afterEach, expect, it, vi } from "vitest";
import { profileFromEvent } from "../communities/api";
import {
  backgroundProfileWrites,
  beginProfileSave,
  endProfileSave,
} from "../communities/profile-saves";
import type { Communities, PersonalProfile } from "../communities/service";
import { RefusalError } from "../relay/errors";
import { newer, type EventData } from "../relay/events";
import { keypair, profile } from "../relay/testing";
import {
  resetSharedTimeZones,
  reconcileProfile,
  updateTimeZone,
  withDeviceTimeZone,
} from "./share-time-zone";

const viewer = keypair();
const community = "https://community.example.org";
const zone = "Asia/Kolkata";

afterEach(resetSharedTimeZones);

// The hosts' signing time and the relay's choice between two kind:0s, so a
// write that ties with the one it replaces loses as it would live.
const signedAfter = (after?: number) => {
  const now = Math.floor(Date.now() / 1000);
  return after === undefined ? now : Math.max(now, after + 1);
};
const relayKeeps = <T extends EventData>(head: T, next: T) =>
  newer(head, next) as T;

function share(
  events: Promise<ReturnType<typeof profile>[]>,
  options: {
    zone?: string | undefined;
    signal?: AbortSignal;
    communities?: Communities;
    /** The strong read's events; the background read's by default. */
    strong?: () => Promise<EventData[]>;
  } = {},
) {
  // The relay's head after a write: what the writer would sign.
  let landed: EventData | undefined;
  const publish = vi.fn(
    async (
      written: PersonalProfile,
      existing: Record<string, unknown>,
      handle?: string,
      after?: number,
    ) => {
      landed = profile(
        viewer,
        {
          ...existing,
          name: handle ?? written.name,
          display_name: written.name,
        },
        signedAfter(after),
      );
    },
  );
  const { strong = () => events, ...rest } = options;
  const inspect = vi.fn(async () =>
    profileFromEvent(
      [...(await strong()), ...(landed ? [landed] : [])].reduce<
        EventData | undefined
      >(newer, undefined),
    ),
  );
  return {
    publish,
    inspect,
    shared: reconcileProfile({
      community,
      viewer: viewer.pubkey,
      communities: {} as Communities,
      read: events,
      inspect,
      publish,
      zone,
      ...rest,
    }),
  };
}

it("adds the device zone to an existing profile that never had one, keeping its fields", async () => {
  const { publish, shared } = share(
    Promise.resolve([
      profile(viewer, { name: "Old", website: "https://example.org" }, 1),
      profile(
        viewer,
        {
          name: "Mic",
          display_name: "Mic",
          picture: "https://example.org/mic.png",
          website: "https://example.org",
        },
        2,
      ),
    ]),
  );
  expect(await shared).toBe(true);
  expect(publish).toHaveBeenCalledWith(
    { name: "Mic", picture: "https://example.org/mic.png", about: "" },
    {
      name: "Mic",
      display_name: "Mic",
      picture: "https://example.org/mic.png",
      website: "https://example.org",
      tz: zone,
    },
    "Mic",
    2,
    false,
  );
  // Once per launch: a later fresh read in the same community publishes nothing.
  const again = share(Promise.resolve([profile(viewer, { name: "Mic" }, 3)]));
  expect(await again.shared).toBe(false);
  expect(again.publish).not.toHaveBeenCalled();
});

it("shares the device zone on a profile with its own clean handle, keeping it", async () => {
  const { publish, shared } = share(
    Promise.resolve([profile(viewer, { name: "mic", display_name: "Mic" }, 2)]),
  );
  expect(await shared).toBe(true);
  expect(publish).toHaveBeenCalledWith(
    { name: "Mic", picture: "", about: "" },
    { name: "mic", display_name: "Mic", tz: zone },
    "mic",
    2,
    false,
  );
});

it.each([
  ["an opt-out", { name: "Mic", tz: "" }],
  ["a shared zone", { name: "Mic", tz: "Europe/Paris" }],
  ["a zone this engine rejects", { name: "Mic", tz: "Mars/Olympus" }],
  ["a handle the writer would rewrite", { name: " mic", display_name: "Mic" }],
])("leaves %s alone", async (_case, content) => {
  const { publish, shared } = share(
    Promise.resolve([profile(viewer, content)]),
  );
  expect(await shared).toBe(false);
  expect(publish).not.toHaveBeenCalled();
});

it("publishes the strong read, not a lagging background read", async () => {
  // The background read still holds the profile from before another device
  // added a description; publishing it would revert that edit.
  const { publish, inspect, shared } = share(
    Promise.resolve([profile(viewer, { name: "Mic" }, 1)]),
    {
      strong: async () => [
        profile(
          viewer,
          { name: "Mic", about: "New bio", website: "https://example.org" },
          2,
        ),
      ],
    },
  );
  expect(await shared).toBe(true);
  // Once before the write and once to confirm it landed.
  expect(inspect).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenCalledWith(
    { name: "Mic", picture: "", about: "New bio" },
    {
      name: "Mic",
      about: "New bio",
      website: "https://example.org",
      tz: zone,
    },
    "Mic",
    2,
    false,
  );
});

it.each([
  ["has a zone by now", { name: "Mic", tz: "Europe/Paris" }],
  ["has opted out by now", { name: "Mic", tz: "" }],
  ["the writer would now rewrite", { name: " mic", display_name: "Mic" }],
])(
  "rechecks the strong read and leaves a profile that %s alone",
  async (_case, content) => {
    const { publish, shared } = share(
      Promise.resolve([profile(viewer, { name: "Mic" }, 1)]),
      { strong: async () => [profile(viewer, content, 2)] },
    );
    expect(await shared).toBe(false);
    expect(publish).not.toHaveBeenCalled();
  },
);

it("reads strongly only when the background read would share", async () => {
  const { inspect, shared } = share(
    Promise.resolve([profile(viewer, { name: "Mic", tz: "" })]),
  );
  expect(await shared).toBe(false);
  expect(inspect).not.toHaveBeenCalled();
});

it("publishes nothing after a failed strong read and tries again on the next read", async () => {
  const failed = share(Promise.resolve([profile(viewer, { name: "Mic" })]), {
    strong: () => Promise.reject(new Error("offline")),
  });
  expect(await failed.shared).toBe(false);
  expect(failed.publish).not.toHaveBeenCalled();
  const next = share(Promise.resolve([profile(viewer, { name: "Mic" })]));
  expect(await next.shared).toBe(true);
});

it("stands aside for a profile save that is running or started after it began", async () => {
  const communities = {} as Communities;
  // A save running when the share begins.
  beginProfileSave(communities);
  const running = share(Promise.resolve([profile(viewer, { name: "Mic" })]), {
    communities,
  });
  expect(await running.shared).toBe(false);
  expect(running.publish).not.toHaveBeenCalled();
  endProfileSave(communities);
  resetSharedTimeZones();
  // A save that starts and finishes while the strong read is in flight.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const events = [profile(viewer, { name: "Mic" })];
  const started = share(Promise.resolve(events), {
    communities,
    strong: async () => {
      await held;
      return events;
    },
  });
  await vi.waitFor(() => expect(started.inspect).toHaveBeenCalled());
  beginProfileSave(communities);
  endProfileSave(communities);
  release();
  expect(await started.shared).toBe(false);
  expect(started.publish).not.toHaveBeenCalled();
});

it("retries after a run abandoned during its strong read", async () => {
  // The trigger restarts while the first run's strong read is in flight.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const events = [profile(viewer, { name: "Mic" })];
  const controller = new AbortController();
  const first = share(Promise.resolve(events), {
    signal: controller.signal,
    strong: async () => {
      await held;
      return events;
    },
  });
  await vi.waitFor(() => expect(first.inspect).toHaveBeenCalled());
  controller.abort();
  const second = share(Promise.resolve(events));
  release();
  expect(await first.shared).toBe(false);
  expect(await second.shared).toBe(true);
  expect(first.publish).not.toHaveBeenCalled();
  expect(second.publish).toHaveBeenCalledOnce();
});

it("lets a save wait for a write it has handed to the writer", async () => {
  const communities = {} as Communities;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const { publish, shared } = share(
    Promise.resolve([profile(viewer, { name: "Mic" })]),
    { communities },
  );
  const write = publish.getMockImplementation();
  publish.mockImplementation(async (...args) => {
    await held;
    return write?.(...args);
  });
  await vi.waitFor(() => expect(publish).toHaveBeenCalled());
  let settled = false;
  void backgroundProfileWrites(communities)?.then(() => (settled = true));
  await new Promise((resolve) => setTimeout(resolve));
  expect(settled).toBe(false);
  release();
  expect(await shared).toBe(true);
  await vi.waitFor(() => expect(settled).toBe(true));
});

it("leaves the zone unsettled when an accepted write did not land", async () => {
  // An accepted duplicate can be a write that lost to a newer head.
  const lost = share(Promise.resolve([profile(viewer, { name: "Mic" })]));
  lost.publish.mockImplementation(async () => {});
  expect(await lost.shared).toBe(false);
  const next = share(Promise.resolve([profile(viewer, { name: "Mic" })]));
  expect(await next.shared).toBe(true);
});

it("never creates a profile", async () => {
  const other = keypair();
  const { publish, shared } = share(
    Promise.resolve([profile(other, { name: "Someone else" })]),
  );
  expect(await shared).toBe(false);
  expect(publish).not.toHaveBeenCalled();
});

it("publishes nothing after a failed read and tries again on the next one", async () => {
  const failed = share(Promise.reject(new Error("offline")));
  expect(await failed.shared).toBe(false);
  expect(failed.publish).not.toHaveBeenCalled();
  const next = share(Promise.resolve([profile(viewer, { name: "Mic" })]));
  expect(await next.shared).toBe(true);
});

it("publishes nothing when the read was abandoned or the device zone is unusable", async () => {
  const controller = new AbortController();
  controller.abort();
  const aborted = share(Promise.resolve([profile(viewer, { name: "Mic" })]), {
    signal: controller.signal,
  });
  expect(await aborted.shared).toBe(false);
  const unzoned = share(Promise.resolve([profile(viewer, { name: "Mic" })]), {
    zone: undefined,
  });
  expect(await unzoned.shared).toBe(false);
  expect(unzoned.publish).not.toHaveBeenCalled();
});

it("adds the device zone to a first or untouched profile but keeps an opt-out", () => {
  expect(withDeviceTimeZone({}, zone)).toEqual({ tz: zone });
  expect(withDeviceTimeZone({ tz: "" }, zone)).toEqual({ tz: "" });
  expect(withDeviceTimeZone({ name: "Mic" }, undefined)).toEqual({
    name: "Mic",
  });
});

it("remembers on this device that a community was settled, across launches", async () => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  try {
    // An opted-out profile settles the community on this device.
    const first = share(
      Promise.resolve([profile(viewer, { name: "Mic", tz: "" })]),
    );
    expect(await first.shared).toBe(false);
    // Next launch: another app has rewritten the profile without `tz`.
    vi.resetModules();
    const next = await import("./share-time-zone");
    const publish = vi.fn(async () => {});
    const events = [profile(viewer, { name: "Mic" })];
    expect(
      await next.reconcileProfile({
        community,
        viewer: viewer.pubkey,
        communities: {} as Communities,
        read: Promise.resolve(events),
        inspect: async () => profileFromEvent(events[0]),
        publish,
        zone,
      }),
    ).toBe(false);
    expect(publish).not.toHaveBeenCalled();
  } finally {
    resetSharedTimeZones();
    vi.unstubAllGlobals();
  }
});

it("publishes nothing after a failed publication and tries again on the next read", async () => {
  const events = [profile(viewer, { name: "Mic" })];
  const failed = share(Promise.resolve(events));
  failed.publish.mockRejectedValueOnce(new Error("offline"));
  expect(await failed.shared).toBe(false);
  const next = share(Promise.resolve(events));
  expect(await next.shared).toBe(true);
  expect(next.publish).toHaveBeenCalledOnce();
});

function update(
  content: Record<string, unknown>,
  options: { communities?: Communities; to?: string } = {},
) {
  // The hosts' profile writer: `name` is the handle, if any, else the
  // display name.
  const publish = vi.fn(
    async (
      written: PersonalProfile,
      existing: Record<string, unknown>,
      handle?: string,
    ) => {
      const name = written.name.trim();
      content = {
        ...existing,
        ...written,
        name: handle?.trim() ?? name,
        display_name: name,
      };
    },
  );
  return {
    publish,
    content: () => content,
    updated: updateTimeZone({
      community,
      viewer: viewer.pubkey,
      communities: options.communities ?? ({} as Communities),
      zone: options.to ?? zone,
      inspect: async () => profileFromEvent(profile(viewer, content)),
      publish,
    }),
  };
}

it("replaces a saved zone with the requested one, keeping the profile's fields", async () => {
  const { content, updated } = update({
    name: "Mic",
    website: "https://example.org",
    tz: "Pacific/Honolulu",
  });
  expect(await updated).toBe(true);
  expect(content()).toEqual({
    name: "Mic",
    display_name: "Mic",
    picture: "",
    about: "",
    website: "https://example.org",
    tz: zone,
  });
});

it.each([
  ["has no zone", { name: "Mic" }],
  ["opted out", { name: "Mic", tz: "" }],
  ["shares the zone under its old name", { name: "Mic", tz: "Asia/Calcutta" }],
])("leaves a profile that %s as it is", async (_case, content) => {
  const { publish, updated } = update(content);
  expect(await updated).toBe(false);
  expect(publish).not.toHaveBeenCalled();
});

it.each([
  [
    "the writer would rewrite an untrimmed handle",
    { name: " mic", display_name: "Mic", tz: "Pacific/Honolulu" },
    {},
  ],
  ["the profile has no name", { tz: "Pacific/Honolulu" }, {}],
  ["the zone is not one", { name: "Mic", tz: "Pacific/Honolulu" }, { to: "" }],
])("publishes nothing and fails when %s", async (_case, content, options) => {
  const { publish, updated } = update(content, options);
  await expect(updated).rejects.toThrow();
  expect(publish).not.toHaveBeenCalled();
});

it("keeps a distinct handle through a zone update", async () => {
  const { content, updated } = update({
    name: "krivers",
    display_name: "Kai Rivers",
    tz: "Pacific/Honolulu",
  });
  expect(await updated).toBe(true);
  expect(content()).toMatchObject({
    name: "krivers",
    display_name: "Kai Rivers",
    tz: zone,
  });
});

it("publishes nothing and fails while a profile save is running", async () => {
  const communities = {} as Communities;
  beginProfileSave(communities);
  const { publish, updated } = update(
    { name: "Mic", tz: "Pacific/Honolulu" },
    { communities },
  );
  await expect(updated).rejects.toThrow();
  expect(publish).not.toHaveBeenCalled();
  endProfileSave(communities);
});

const verified = {
  displayName: "Rowan",
  fullName: "Rowan Vale",
  username: "rvale",
};

function reconcile(
  content: Record<string, unknown>,
  options: { names?: typeof verified; zone?: string } = {},
) {
  // The hosts' profile writer: `name` is the handle, if any, else the
  // display name.
  let event = profile(viewer, content, 1);
  const publish = vi.fn(
    async (
      written: PersonalProfile,
      existing: Record<string, unknown>,
      handle?: string,
      after?: number,
      _protect?: boolean,
    ) => {
      const name = written.name.trim();
      event = relayKeeps(
        event,
        profile(
          viewer,
          {
            ...existing,
            ...written,
            name: handle?.trim() ?? name,
            display_name: name,
          },
          signedAfter(after),
        ),
      );
    },
  );
  const run = () =>
    reconcileProfile({
      community,
      viewer: viewer.pubkey,
      communities: {} as Communities,
      read: Promise.resolve([event]),
      inspect: async () => profileFromEvent(event),
      publish,
      zone: "zone" in options ? options.zone : zone,
      verified: () => options.names,
    });
  return { publish, run, content: () => JSON.parse(event.content) };
}

it("syncs a stale name to the verified name and shares the zone in one write", async () => {
  const { publish, run, content } = reconcile(
    {
      name: "Rowan V",
      display_name: "Rowan V",
      website: "https://example.org",
    },
    { names: verified },
  );
  expect(await run()).toBe(true);
  expect(publish).toHaveBeenCalledOnce();
  expect(content()).toMatchObject({
    name: "rvale",
    display_name: "Rowan Vale",
    website: "https://example.org",
    tz: zone,
  });
  // In step now: the next trigger publishes nothing.
  expect(await run()).toBe(false);
  expect(publish).toHaveBeenCalledOnce();
});

it("leaves a profile carrying the username and the verified name alone", async () => {
  const { publish, run } = reconcile(
    { name: "rvale", display_name: " Rowan Vale ", tz: "" },
    { names: verified },
  );
  expect(await run()).toBe(false);
  expect(publish).not.toHaveBeenCalled();
});

it.each([
  ["a stale display name", { name: "rvale", display_name: "Rowan V", tz: "" }],
  [
    "the full name in both fields",
    { name: "Rowan Vale", display_name: "Rowan Vale", tz: "" },
  ],
  [
    "the username in both fields",
    { name: "rvale", display_name: "rvale", tz: "" },
  ],
  ["an empty name", { name: "", tz: "" }],
  ["no names", { tz: "" }],
])("syncs %s, keeping the zone opt-out", async (_case, content) => {
  const { run, content: saved } = reconcile(content, { names: verified });
  expect(await run()).toBe(true);
  expect(saved()).toMatchObject({
    name: "rvale",
    display_name: "Rowan Vale",
    tz: "",
  });
});

it("renames no one without a checked verified profile", async () => {
  const { publish, run } = reconcile({ name: "Rowan V", tz: "" });
  expect(await run()).toBe(false);
  expect(publish).not.toHaveBeenCalled();
});

it("keeps the zone unsettled for a profile the writer cannot keep until its name syncs", async () => {
  const stale = { name: " mic", display_name: "Mic" };
  const first = reconcile(stale);
  expect(await first.run()).toBe(false);
  // Verification arrives: the name sync can now share the zone too.
  const synced = reconcile(stale, { names: verified });
  expect(await synced.run()).toBe(true);
  expect(synced.content()).toMatchObject({
    name: "rvale",
    display_name: "Rowan Vale",
    tz: zone,
  });
});

it("settles an opt-out on a profile the writer cannot keep", async () => {
  expect(
    await reconcile({ name: " mic", display_name: "Mic", tz: "" }).run(),
  ).toBe(false);
  // Another app strips `tz` and aligns the names: the opt-out still holds.
  const later = reconcile({ name: "Mic" });
  expect(await later.run()).toBe(false);
  expect(later.publish).not.toHaveBeenCalled();
});

it("does not retry a refused name sync for the same profile this session", async () => {
  const { publish, run } = reconcile(
    { name: "Rowan V", tz: "" },
    { names: verified },
  );
  publish.mockRejectedValueOnce(new RefusalError("refused"));
  expect(await run()).toBe(false);
  expect(await run()).toBe(false);
  expect(publish).toHaveBeenCalledOnce();
});

it("renames kind:0 at most once per community this session", async () => {
  const { publish, run } = reconcile(
    { name: "Rowan V", tz: "" },
    { names: verified },
  );
  expect(await run()).toBe(true);
  // The relay's verified name changes again: no second rename.
  const renamed = { ...verified, fullName: "Rowan Other" };
  const again = reconcile(
    { name: "rvale", display_name: "Rowan Vale", tz: "" },
    { names: renamed },
  );
  expect(await again.run()).toBe(false);
  expect(again.publish).not.toHaveBeenCalled();
  expect(publish).toHaveBeenCalledOnce();
});

it("leaves a name sync unsettled when the accepted write did not land", async () => {
  const { publish, run, content } = reconcile(
    { name: "Rowan V", tz: "" },
    { names: verified },
  );
  // Accepted, but the follow-up read still shows the old head.
  publish.mockImplementationOnce(async () => {});
  expect(await run()).toBe(false);
  expect(await run()).toBe(true);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(content()).toMatchObject({
    name: "rvale",
    display_name: "Rowan Vale",
  });
});

it("tries a name sync again after it failed in transit", async () => {
  const { publish, run, content } = reconcile(
    { name: "Rowan V", tz: "" },
    { names: verified },
  );
  publish.mockRejectedValueOnce(new Error("Community request failed (503)"));
  expect(await run()).toBe(false);
  expect(await run()).toBe(true);
  expect(content()).toMatchObject({
    name: "rvale",
    display_name: "Rowan Vale",
  });
});

it("upgrades a kind:0 that holds the handle in both fields to the full name", async () => {
  const { publish, run, content } = reconcile(
    { name: "rvale", display_name: "rvale", tz: "Pacific/Honolulu" },
    { names: verified },
  );
  expect(await run()).toBe(true);
  expect(await run()).toBe(false);
  expect(publish).toHaveBeenCalledOnce();
  expect(content()).toMatchObject({
    name: "rvale",
    display_name: "Rowan Vale",
  });
});

it("hands the writer the head's signing time, so its write can't tie and lose", async () => {
  const { publish, run, content } = reconcile(
    { name: "Rowan V", tz: "Pacific/Honolulu" },
    { names: verified },
  );
  expect(await run()).toBe(true);
  const [, , , after, protect] = publish.mock.calls[0] ?? [];
  expect(after).toBe(1);
  // A synced name stays in this community: NIP-70 protected.
  expect(protect).toBe(true);
  expect(content()).toMatchObject({ name: "rvale" });
});

it("shares the zone without touching the names after a refused sync", async () => {
  const { publish, run, content } = reconcile(
    { name: "rvale", display_name: "Rowan V" },
    { names: verified },
  );
  publish.mockRejectedValueOnce(new RefusalError("refused"));
  expect(await run()).toBe(false);
  expect(await run()).toBe(true);
  expect(publish).toHaveBeenLastCalledWith(
    expect.objectContaining({ name: "Rowan V" }),
    expect.objectContaining({ tz: zone }),
    "rvale",
    1,
    false,
  );
  expect(content()).toMatchObject({ name: "rvale", display_name: "Rowan V" });
});

it("writes nothing after a refused sync on a profile only the sync would keep", async () => {
  const { publish, run } = reconcile(
    { name: " rvale", display_name: "Rowan V" },
    { names: verified },
  );
  publish.mockRejectedValueOnce(new RefusalError("refused"));
  expect(await run()).toBe(false);
  // Without the sync the writer would rewrite `name`, so the zone waits too.
  expect(await run()).toBe(false);
  expect(publish).toHaveBeenCalledOnce();
});

it("never interleaves a name sync with a time zone update", async () => {
  // Both read the same stale profile; run unchained, the second publish
  // would revert the first.
  let event = profile(viewer, { name: "Rowan V", tz: "Pacific/Honolulu" }, 1);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const publish = vi.fn(
    async (
      written: PersonalProfile,
      existing: Record<string, unknown>,
      handle?: string,
      after?: number,
      _protect?: boolean,
    ) => {
      await held;
      const name = written.name.trim();
      event = relayKeeps(
        event,
        profile(
          viewer,
          {
            ...existing,
            ...written,
            name: handle?.trim() ?? name,
            display_name: name,
          },
          signedAfter(after),
        ),
      );
    },
  );
  const inspect = async () => profileFromEvent(event);
  const synced = reconcileProfile({
    community,
    viewer: viewer.pubkey,
    communities: {} as Communities,
    read: Promise.resolve([event]),
    inspect,
    publish,
    zone,
    verified: () => verified,
  });
  const updated = updateTimeZone({
    community,
    viewer: viewer.pubkey,
    communities: {} as Communities,
    zone,
    inspect,
    publish,
  });
  await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
  release();
  expect(await synced).toBe(true);
  expect(await updated).toBe(true);
  expect(JSON.parse(event.content)).toMatchObject({
    name: "rvale",
    display_name: "Rowan Vale",
    tz: zone,
  });
});
