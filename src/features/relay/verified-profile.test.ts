import { assert, expect, it, vi } from "vitest";
import { eventDto } from "./events";
import { keypair, signed } from "./testing";
import { createVerifiedProfileDirectory } from "./verified-profile-directory";
import { PROFILE_CACHE_BASE, PROFILE_CACHE_MAX } from "./budget";
import {
  VERIFIED_PROFILE_BATCH,
  VERIFIED_PROFILE_MAX_SYNCS,
  verifiedProfile,
  verifiedProfileAuthority,
  verifiedProfileDiscovery,
  type VerifiedProfileAuthority,
  type VerifiedProfileSink,
} from "./verified-profile";

const tick = () => new Promise((resolve) => setTimeout(resolve));
const relay = keypair();
const alice = keypair();
const bob = keypair();
const authority = { pubkey: relay.pubkey, multipleIssuers: true };
function projection(
  at = 10,
  subject = alice.pubkey,
  extra: string[][] = [],
  name = "Alice",
  username = "alice",
) {
  return eventDto(
    signed(relay, {
      kind: 30382,
      content: "",
      created_at: at,
      tags: [
        ["d", subject],
        ["p", subject],
        ["active", "true"],
        ["display_name", name],
        ["username", username],
        ["issuer_label", "Example"],
        ["verified_at", String(at)],
        ...extra,
      ],
    }),
  );
}
function retract(at: number, subject = alice.pubkey) {
  return eventDto(
    signed(relay, {
      kind: 30382,
      content: "",
      created_at: at,
      tags: [
        ["d", subject],
        ["p", subject],
        ["active", "false"],
      ],
    }),
  );
}

it("requires explicit discovery and a cryptographically verified relay event", () => {
  const event = projection();
  expect(verifiedProfile(event, authority, true)?.status).toBe("checked");
  expect(verifiedProfile(event, authority, false)?.status).toBe("cached");
  expect(verifiedProfile({ ...event }, authority, true)).toBeUndefined();
  expect(
    verifiedProfile(event, { ...authority, pubkey: bob.pubkey }, true),
  ).toBeUndefined();
  expect(
    verifiedProfileAuthority({
      pubkey: relay.pubkey,
      federated_identity: {
        public_profile: { kind: 30382, multiple_issuers: false },
      },
    }),
  ).toBeUndefined();
  expect(
    verifiedProfileAuthority({
      self: relay.pubkey,
      federated_identity: {
        public_profile: { kind: 30382, multiple_issuers: false },
      },
    }),
  ).toEqual({ pubkey: relay.pubkey, multipleIssuers: false });
  expect(
    verifiedProfileAuthority({
      self: relay.pubkey,
      federated_identity: {
        public_profile: {
          kind: 30382,
          multiple_issuers: false,
          searchable: true,
        },
      },
    }),
  ).toEqual({ pubkey: relay.pubkey, multipleIssuers: false, searchable: true });
  expect(
    verifiedProfile(
      signed(alice, {
        kind: 0,
        content: JSON.stringify({
          display_name: "Alice ✓",
          nip05: "alice@example.com",
        }),
        tags: [],
      }),
      authority,
      true,
    ),
  ).toBeUndefined();
});

it.each([
  [["display_name", "Other"]],
  [["expiration", "999"]],
  [["email", "private"]],
  [["p", bob.pubkey]],
  [["d", alice.pubkey]],
])("rejects duplicate/extra tags %j", (extra) => {
  expect(
    verifiedProfile(projection(10, alice.pubkey, [extra]), authority, true),
  ).toBeUndefined();
});

it.each([
  " Alice",
  "Alice\u00a0",
  "E\u0301",
  "A\u200d",
  "A\ue000",
  "A\u0378",
  "A\u2028",
])("rejects malformed name %j", (name) => {
  const event = projection();
  const modified = eventDto(
    signed(relay, {
      ...event,
      tags: event.tags.map((tag) =>
        tag[0] === "display_name" ? ["display_name", name] : tag,
      ),
    }),
  );
  expect(verifiedProfile(modified, authority, true)).toBeUndefined();
});

it("accepts a Relay-signed optional full name and validates it with the same name rules", () => {
  expect(
    verifiedProfile(
      projection(10, alice.pubkey, [["full_name", "Alice Example"]]),
      authority,
      true,
    )?.fullName,
  ).toBe("Alice Example");
  expect(
    verifiedProfile(projection(), authority, true)?.fullName,
  ).toBeUndefined();
  for (const name of ["", " Alice", "A\nB", "A\u200dB", "a".repeat(65)]) {
    expect(
      verifiedProfile(
        projection(10, alice.pubkey, [["full_name", name]]),
        authority,
        true,
      ),
    ).toBeUndefined();
  }
  expect(
    verifiedProfile(
      projection(10, alice.pubkey, [
        ["full_name", "Alice"],
        ["full_name", "Other"],
      ]),
      authority,
      true,
    ),
  ).toBeUndefined();
});

function harness(
  refresh?: (signal: AbortSignal) => Promise<VerifiedProfileAuthority | null>,
  initial: VerifiedProfileAuthority | undefined = authority,
  observed?: (subject: string) => boolean,
  kept?: (subject: string) => boolean,
) {
  const subscriptions: {
    /** Known subjects first, then fresh ones. */
    subjects: readonly string[];
    /** The known subjects' cursor. */
    since: number | undefined;
    /** Subjects asked for in full. */
    fresh: readonly string[];
    sink: VerifiedProfileSink;
    stopped: boolean;
  }[] = [];
  const changed = vi.fn();
  // What a stopped live sync reports as its resume point.
  const wire: { live?: Readonly<{ since: number }> } = {};
  const directory = createVerifiedProfileDirectory(
    initial,
    (filters, sink) => {
      expect(filters.length).toBeGreaterThan(0);
      expect(filters.length).toBeLessThanOrEqual(2);
      for (const filter of filters) {
        expect(filter.limit).toBe(filter["#d"].length);
        expect(filter).not.toHaveProperty("#p"); // malformed p must still invalidate the address
      }
      const known = filters.find((filter) => filter.since !== undefined);
      const fresh = filters.find((filter) => filter.since === undefined);
      // Known subjects come first, as one cursor.
      if (known && fresh) expect(filters[0]).toBe(known);
      const item = {
        subjects: filters.flatMap((filter) => filter["#d"]),
        since: known?.since,
        fresh: fresh?.["#d"] ?? [],
        sink,
        stopped: false,
      };
      subscriptions.push(item);
      return () => {
        item.stopped = true;
        return wire.live;
      };
    },
    changed,
    refresh,
    observed,
    kept,
  );
  return { directory, subscriptions, changed, wire };
}

it("batches and deduplicates subjects, retains retractions, and fences retired callbacks", async () => {
  const h = harness();
  try {
    h.directory.ensure([alice.pubkey]);
    h.directory.ensure([alice.pubkey, bob.pubkey]);
    await Promise.resolve();
    expect(h.subscriptions).toHaveLength(1);
    const first = h.subscriptions[0];
    assert(first);
    expect(first.subjects).toHaveLength(2);
    first.sink.event(projection());
    expect(h.directory.snapshot().get(alice.pubkey)?.status).toBe("cached");
    first.sink.eose();
    expect(h.directory.snapshot().get(alice.pubkey)?.status).toBe("checked");
    h.directory.connected(false);
    expect(h.directory.snapshot().get(alice.pubkey)?.status).toBe("cached");
    h.directory.connected(true);
    await Promise.resolve();
    const second = h.subscriptions[1];
    assert(second);
    second.sink.event(retract(20));
    second.sink.eose();
    expect(h.directory.snapshot().has(alice.pubkey)).toBe(false);
    first.sink.event(projection(30));
    second.sink.event(projection(10));
    expect(h.directory.snapshot().has(alice.pubkey)).toBe(false);
    second.sink.event(projection(21));
    expect(h.directory.snapshot().get(alice.pubkey)?.verifiedAt).toBe(21);
  } finally {
    h.directory.dispose();
  }
});

it("notifies once per replay, then once per live change", async () => {
  const h = harness();
  try {
    h.directory.ensure([alice.pubkey, bob.pubkey]);
    await Promise.resolve();
    const sink = h.subscriptions[0]?.sink;
    assert(sink);
    h.changed.mockClear();
    sink.event(projection(10));
    sink.event(projection(10, bob.pubkey));
    expect(h.changed).not.toHaveBeenCalled();
    expect(h.directory.snapshot().size).toBe(2);
    sink.eose();
    expect(h.changed).toHaveBeenCalledTimes(1);
    sink.event(projection(10)); // Unchanged head.
    expect(h.changed).toHaveBeenCalledTimes(1);
    sink.event(projection(11));
    expect(h.changed).toHaveBeenCalledTimes(2);
  } finally {
    h.directory.dispose();
  }
});

it.each(["empty", "checked", "pending", "revoked"] as const)(
  "publishes only evidence revisions after a refused %s sync",
  async (state) => {
    const { createProfileDirectory } = await import("./profile-directory");
    let sink: VerifiedProfileSink | undefined;
    const directory = createProfileDirectory(
      { read: async () => [] },
      undefined,
      undefined,
      {
        authority,
        subscribe(_filter, next) {
          sink = next;
          return () => {};
        },
      },
    );
    try {
      await directory.ensure([alice.pubkey]);
      assert(sink);
      if (state !== "empty")
        sink.event(state === "revoked" ? retract(11) : projection(11));
      if (state === "checked") {
        sink.eose();
        await tick();
      }
      const before = directory.queries.verifiedRevision?.() ?? 0;
      const changed = vi.fn();
      directory.queries.subscribe(changed);
      sink.closed("error: relay refused verification");
      await tick();
      if (state === "pending" || state === "revoked") {
        expect(directory.queries.verifiedRevision?.()).toBeGreaterThan(before);
        expect(directory.queries.verifiedSince?.(alice.pubkey, before)).toBe(
          true,
        );
      } else expect(directory.queries.verifiedRevision?.()).toBe(before);
      if (state === "empty") expect(changed).not.toHaveBeenCalled();
      else expect(changed).toHaveBeenCalledTimes(1);
      if (state === "checked" || state === "pending")
        expect(
          directory.queries.snapshot().get(alice.pubkey)?.verified?.status,
        ).toBe("cached");
      if (state === "revoked") {
        expect(directory.queries.verifiedHeld?.(alice.pubkey)).toBe(true);
        expect(
          directory.queries.snapshot().get(alice.pubkey)?.verified,
        ).toBeUndefined();
      }
    } finally {
      directory.dispose();
    }
  },
);

it("a newer malformed projection invalidates an older valid name", async () => {
  const h = harness();
  try {
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    const sink = h.subscriptions[0]?.sink;
    assert(sink);
    sink.event(projection());
    sink.eose();
    expect(h.directory.snapshot().has(alice.pubkey)).toBe(true);
    sink.event(projection(11, alice.pubkey, [["expiration", "12"]]));
    expect(h.directory.snapshot().has(alice.pubkey)).toBe(false);
  } finally {
    h.directory.dispose();
  }
});

it("an incomplete lookup leaves omitted cached subjects unreconciled", async () => {
  const h = harness();
  try {
    h.directory.ensure([alice.pubkey, bob.pubkey]);
    await Promise.resolve();
    const first = h.subscriptions[0]?.sink;
    assert(first);
    first.event(projection());
    first.eose();
    h.directory.connected(false);
    h.directory.connected(true);
    await Promise.resolve();
    const next = h.subscriptions[1]?.sink;
    assert(next);
    next.event(projection(10, bob.pubkey));
    next.event(projection(11, bob.pubkey));
    next.eose();
    expect(h.directory.snapshot().get(alice.pubkey)?.status).toBe("cached");
  } finally {
    h.directory.dispose();
  }
});

it("does not re-send a batch an outage ended", async () => {
  const h = harness();
  try {
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    const first = h.subscriptions[0];
    assert(first);
    first.sink.event(projection());
    first.sink.eose();
    // An outage ends the sync, with the socket's resume point, then reports
    // the connection down in the same task.
    first.sink.closed("disconnected: live connection lost", { since: 500 });
    h.directory.connected(false);
    await Promise.resolve();
    expect(h.subscriptions).toHaveLength(1);
    expect(h.directory.snapshot().get(alice.pubkey)?.status).toBe("cached");
    h.directory.connected(true);
    await Promise.resolve();
    const active = h.subscriptions.filter((item) => !item.stopped);
    expect(active).toHaveLength(1);
    // Recovery re-reads every head.
    expect(active[0]?.since).toBeUndefined();
  } finally {
    h.directory.dispose();
  }
});

it.each([
  ["Alice", "Alice"],
  ["Alice", "Alice "],
  ["Alice", "\u00a0Alice\u3000"],
  ["Alice", "Al\u200bice"],
  ["Alice", "Alice \u200b"],
  ["Alice", "\u200b Alice"],
  ["Alice", "Al\u00adice"],
  ["Alice", "Al\u034fice"],
  ["Alice", "Alice\u200d"],
  ["Alice", "Alice\ufe0f"],
  ["Alice", "Alice\u{e0061}"],
  ["Alice", "Alice\u3164"],
  ["Alice\u034f", "Alice"],
  ["Alice \ufe0f", "Alice"],
  ["Alice 😀", "Alice 😀\ufe0f"],
  ["Alice 😀\ufe0f", "Alice 😀"],
])("qualifies %j against %j", async (verifiedName, claimedName) => {
  const { createProfileDirectory } = await import("./profile-directory");
  let sink: VerifiedProfileSink | undefined;
  const directory = createProfileDirectory(
    { read: async () => [] },
    undefined,
    undefined,
    {
      authority: { ...authority, multipleIssuers: false },
      subscribe(_filter, next) {
        sink = next;
        return () => {};
      },
    },
  );
  try {
    directory.accept([
      eventDto(
        signed(alice, {
          kind: 0,
          tags: [],
          content: JSON.stringify({
            name: "Self name",
            about: "About Alice",
            picture: "https://example.test/alice.png",
          }),
        }),
      ),
      eventDto(
        signed(bob, {
          kind: 0,
          tags: [],
          content: JSON.stringify({ name: claimedName }),
        }),
      ),
    ]);
    await directory.ensure([alice.pubkey, bob.pubkey]);
    assert(sink);
    sink.event(projection(10, alice.pubkey, [], verifiedName));
    sink.eose();
    await tick(); // Verified changes publish on the next macrotask.
    const profile = directory.queries.snapshot().get(alice.pubkey);
    expect(profile?.name).toBe(verifiedName);
    expect(profile?.about).toBe("About Alice");
    expect(profile?.picture).toBe("https://example.test/alice.png");
    expect(profile?.verified?.status).toBe("checked");
    expect(directory.queries.snapshot().get(bob.pubkey)?.name).toContain(
      bob.pubkey.slice(0, 10),
    );
    expect(directory.queries.snapshot().get(bob.pubkey)?.name).toBe(
      `${claimedName.trim()} (${bob.pubkey.slice(0, 10)})`,
    );
    expect(
      JSON.parse(directory.queries.event?.(bob.pubkey)?.content ?? "{}"),
    ).toEqual({
      name: claimedName,
    });
    sink.event(retract(20));
    await tick(); // Verified changes publish on the next macrotask.
    expect(directory.queries.snapshot().get(alice.pubkey)?.name).toBe(
      "Self name",
    );
    expect(
      directory.queries.snapshot().get(alice.pubkey)?.verified,
    ).toBeUndefined();
    expect(directory.queries.snapshot().get(bob.pubkey)?.name).toBe(
      claimedName.trim(),
    );
  } finally {
    directory.dispose();
  }
});

it("qualifies verified namesakes and shared usernames, but not a unique verified name", async () => {
  const { createProfileDirectory } = await import("./profile-directory");
  const carol = keypair();
  const dave = keypair();
  const verifiedAs = (subject: string, displayName: string, username: string) =>
    eventDto(
      signed(relay, {
        kind: 30382,
        content: "",
        created_at: 10,
        tags: [
          ["d", subject],
          ["p", subject],
          ["active", "true"],
          ["display_name", displayName],
          ["username", username],
          ["issuer_label", "Example"],
          ["verified_at", "10"],
        ],
      }),
    );
  let sink: VerifiedProfileSink | undefined;
  const directory = createProfileDirectory(
    { read: async () => [] },
    undefined,
    undefined,
    {
      authority: { ...authority, multipleIssuers: false },
      subscribe(_filter, next) {
        sink = next;
        return () => {};
      },
    },
  );
  try {
    const people = [alice, bob, carol, dave];
    directory.accept(
      people.map((key) =>
        eventDto(signed(key, { kind: 0, tags: [], content: "{}" })),
      ),
    );
    await directory.ensure(people.map((key) => key.pubkey));
    assert(sink);
    sink.event(verifiedAs(alice.pubkey, "Sam", "sam1"));
    sink.event(verifiedAs(bob.pubkey, "Sam", "sam2"));
    sink.event(verifiedAs(carol.pubkey, "Carol", "shared"));
    sink.event(verifiedAs(dave.pubkey, "Dave", "shared"));
    sink.eose();
    await tick(); // Verified changes publish on the next macrotask.
    const name = (key: { pubkey: string }) =>
      directory.queries.snapshot().get(key.pubkey)?.name;
    expect(name(alice)).toBe(`Sam (${alice.pubkey.slice(0, 10)})`);
    expect(name(bob)).toBe(`Sam (${bob.pubkey.slice(0, 10)})`);
    expect(name(carol)).toBe(`Carol (${carol.pubkey.slice(0, 10)})`);
    expect(name(dave)).toBe(`Dave (${dave.pubkey.slice(0, 10)})`);
    sink.event(retract(20, bob.pubkey));
    sink.event(retract(20, dave.pubkey));
    await tick(); // Verified changes publish on the next macrotask.
    expect(name(alice)).toBe("Sam");
    expect(name(carol)).toBe("Carol");
  } finally {
    directory.dispose();
  }
});

it("does not count an archived identity as a namesake of an active one", async () => {
  const { createProfileDirectory } = await import("./profile-directory");
  const carol = keypair();
  const verifiedAs = (subject: string, displayName: string, username: string) =>
    eventDto(
      signed(relay, {
        kind: 30382,
        content: "",
        created_at: 10,
        tags: [
          ["d", subject],
          ["p", subject],
          ["active", "true"],
          ["display_name", displayName],
          ["username", username],
          ["issuer_label", "Example"],
          ["verified_at", "10"],
        ],
      }),
    );
  let archived: readonly string[] = [];
  let status: "idle" | "ready" = "idle";
  const listeners = new Set<() => void>();
  const setArchived = (ids: readonly string[]) => {
    status = "ready";
    archived = ids;
    for (const listener of listeners) listener();
  };
  const ensure = vi.fn(async () => {
    await tick(); // A real archive read answers asynchronously.
    setArchived([bob.pubkey, carol.pubkey]);
  });
  const archives = {
    snapshot: () => ({ status, archived }),
    ensure,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  let sink: VerifiedProfileSink | undefined;
  const directory = createProfileDirectory(
    { read: async () => [] },
    undefined,
    undefined,
    {
      authority: { ...authority, multipleIssuers: false },
      subscribe(_filter, next) {
        sink = next;
        return () => {};
      },
    },
    archives,
  );
  try {
    const people = [alice, bob, carol];
    directory.accept(
      people.map((key) =>
        eventDto(signed(key, { kind: 0, tags: [], content: "{}" })),
      ),
    );
    await directory.ensure(people.map((key) => key.pubkey));
    assert(sink);
    sink.event(verifiedAs(alice.pubkey, "Sam", "sam"));
    sink.event(verifiedAs(bob.pubkey, "Sam", "sam"));
    sink.event(verifiedAs(carol.pubkey, "Sam", "sam"));
    sink.eose();
    await tick(); // Verified changes publish on the next macrotask.
    const name = (key: { pubkey: string }) =>
      directory.queries.snapshot().get(key.pubkey)?.name;
    const suffixed = (key: { pubkey: string }) =>
      `Sam (${key.pubkey.slice(0, 10)})`;
    // The collision reads archives, and their arrival refolds the labels.
    expect(ensure).toHaveBeenCalledOnce();
    await tick();
    expect(name(alice)).toBe("Sam");
    expect(name(bob)).toBe(suffixed(bob));
    expect(name(carol)).toBe(suffixed(carol));
    setArchived([carol.pubkey]);
    expect(name(alice)).toBe(suffixed(alice));
    expect(name(bob)).toBe(suffixed(bob));
    expect(name(carol)).toBe(suffixed(carol));
  } finally {
    directory.dispose();
  }
});

it("keeps a self-declared name suffixed beside an archived verified namesake", async () => {
  const { createProfileDirectory } = await import("./profile-directory");
  let sink: VerifiedProfileSink | undefined;
  const directory = createProfileDirectory(
    { read: async () => [] },
    undefined,
    undefined,
    {
      authority: { ...authority, multipleIssuers: false },
      subscribe(_filter, next) {
        sink = next;
        return () => {};
      },
    },
    {
      snapshot: () => ({ status: "ready", archived: [alice.pubkey] }),
      subscribe: () => () => {},
      ensure: async () => {},
    },
  );
  try {
    directory.accept([
      eventDto(signed(alice, { kind: 0, tags: [], content: "{}" })),
      eventDto(signed(bob, { kind: 0, tags: [], content: '{"name":"Sam"}' })),
    ]);
    await directory.ensure([alice.pubkey, bob.pubkey]);
    assert(sink);
    sink.event(projection(10, alice.pubkey, [], "Sam"));
    sink.eose();
    await tick(); // Verified changes publish on the next macrotask.
    expect(directory.queries.snapshot().get(bob.pubkey)?.name).toBe(
      `Sam (${bob.pubkey.slice(0, 10)})`,
    );
  } finally {
    directory.dispose();
  }
});

it("reads no archives for a directory without verified namesakes", async () => {
  const { createProfileDirectory } = await import("./profile-directory");
  const ensure = vi.fn(async () => {});
  let sink: VerifiedProfileSink | undefined;
  const directory = createProfileDirectory(
    { read: async () => [] },
    undefined,
    undefined,
    {
      authority: { ...authority, multipleIssuers: false },
      subscribe(_filter, next) {
        sink = next;
        return () => {};
      },
    },
    {
      snapshot: () => ({ status: "idle", archived: [] }),
      subscribe: () => () => {},
      ensure,
    },
  );
  try {
    directory.accept(
      [alice, bob].map((key) =>
        eventDto(signed(key, { kind: 0, tags: [], content: "{}" })),
      ),
    );
    await directory.ensure([alice.pubkey, bob.pubkey]);
    assert(sink);
    sink.event(projection());
    sink.eose();
    await tick(); // Verified changes publish on the next macrotask.
    expect(
      directory.queries.snapshot().get(alice.pubkey)?.verified,
    ).toBeTruthy();
    expect(ensure).not.toHaveBeenCalled();
  } finally {
    directory.dispose();
  }
});

it("coalesces a burst of verified changes into one directory notification", async () => {
  const { createProfileDirectory } = await import("./profile-directory");
  let sink: VerifiedProfileSink | undefined;
  const directory = createProfileDirectory(
    { read: async () => [] },
    undefined,
    undefined,
    {
      authority,
      subscribe(_filter, next) {
        sink = next;
        return () => {};
      },
    },
  );
  try {
    await directory.ensure([alice.pubkey, bob.pubkey]);
    assert(sink);
    const changed = vi.fn();
    directory.queries.subscribe(changed);
    sink.event(projection(10));
    sink.event(projection(10, bob.pubkey));
    sink.eose();
    sink.event(projection(11)); // A live change in the same burst.
    expect(changed).not.toHaveBeenCalled();
    await tick();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(
      directory.queries.snapshot().get(alice.pubkey)?.verified,
    ).toMatchObject({
      verifiedAt: 11,
    });
  } finally {
    directory.dispose();
  }
});

it("invalidates a signed newer duplicate-d event at its NIP-01 address", async () => {
  const h = harness();
  try {
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    const sink = h.subscriptions[0]?.sink;
    assert(sink);
    sink.event(projection());
    sink.eose();
    expect(h.directory.snapshot().has(alice.pubkey)).toBe(true);
    sink.event(projection(11, alice.pubkey, [["d", bob.pubkey]]));
    expect(h.directory.snapshot().has(alice.pubkey)).toBe(false);
  } finally {
    h.directory.dispose();
  }
});

it("distinguishes explicit discovery omission from malformed capability", () => {
  expect(verifiedProfileDiscovery({ self: relay.pubkey })).toBeNull();
  expect(verifiedProfileDiscovery({ federated_identity: {} })).toBeNull();
  for (const federated_identity of [
    null,
    [],
    "bad",
    { public_profile: null },
    { public_profile: { kind: 30382 } },
  ]) {
    expect(() =>
      verifiedProfileDiscovery({ self: relay.pubkey, federated_identity }),
    ).toThrow();
  }
});

it("hides cached marks on successful disable, retains history, and reconciles after reenable", async () => {
  vi.useFakeTimers();
  const refresh = vi
    .fn<(_signal: AbortSignal) => Promise<VerifiedProfileAuthority | null>>()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(authority);
  const h = harness(refresh);
  try {
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    const first = h.subscriptions[0]?.sink;
    assert(first);
    first.event(projection());
    first.eose();
    expect(h.directory.snapshot().get(alice.pubkey)?.status).toBe("checked");
    const withdrawn = h.directory.authority();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(h.directory.authority()).toBeUndefined();
    expect(h.directory.snapshot().size).toBe(0);
    expect(h.subscriptions[0]?.stopped).toBe(true);
    first.event(projection(30)); // retired subscriptions cannot edit history
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    // The same key, re-enabled, is a new authority: nothing checked under the
    // withdrawn one counts as checked by it.
    expect(h.directory.authority()).toEqual(withdrawn);
    expect(h.directory.authority()).not.toBe(withdrawn);
    expect(h.directory.snapshot().get(alice.pubkey)).toMatchObject({
      verifiedAt: 10,
      status: "cached",
    });
    const next = h.subscriptions[1]?.sink;
    assert(next);
    next.event(projection());
    next.eose();
    expect(h.directory.snapshot().get(alice.pubkey)?.status).toBe("checked");
  } finally {
    h.directory.dispose();
    vi.useRealTimers();
  }
});

it("preserves the last successful discovery on failed or malformed refresh, with cache disclosure", async () => {
  vi.useFakeTimers();
  const refresh = vi
    .fn<(_signal: AbortSignal) => Promise<VerifiedProfileAuthority | null>>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementationOnce(async () =>
      verifiedProfileDiscovery({ federated_identity: { public_profile: {} } }),
    );
  const h = harness(refresh);
  try {
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    const sink = h.subscriptions[0]?.sink;
    assert(sink);
    sink.event(projection());
    sink.eose();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(h.directory.snapshot().get(alice.pubkey)?.status).toBe("cached");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(h.directory.snapshot().get(alice.pubkey)?.issuerLabel).toBe(
      "Example",
    );
    expect(h.directory.snapshot().get(alice.pubkey)?.status).toBe("cached");
  } finally {
    h.directory.dispose();
    vi.useRealTimers();
  }
});

it("fences stale discovery after reconnect and clears history on relay-key rotation", async () => {
  let resolveOld!: (value: VerifiedProfileAuthority | null) => void;
  let oldSignal: AbortSignal | undefined;
  const refresh = vi
    .fn<(_signal: AbortSignal) => Promise<VerifiedProfileAuthority | null>>()
    .mockImplementationOnce((signal) => {
      oldSignal = signal;
      return new Promise((resolve) => {
        resolveOld = resolve;
      });
    })
    .mockResolvedValueOnce({ pubkey: bob.pubkey, multipleIssuers: false });
  const h = harness(refresh);
  try {
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    const first = h.subscriptions[0]?.sink;
    assert(first);
    first.event(projection());
    first.eose();
    h.directory.connected(false);
    h.directory.connected(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    h.directory.connected(false);
    h.directory.connected(true);
    await Promise.resolve();
    expect(oldSignal?.aborted).toBe(true);
    expect(h.directory.snapshot().size).toBe(0);
    resolveOld(authority);
    await Promise.resolve();
    expect(h.directory.snapshot().size).toBe(0);
    first.event(projection(50));
    expect(h.directory.snapshot().size).toBe(0);
  } finally {
    h.directory.dispose();
  }
});

it("wires session profile demand, live updates, disconnection, and refreshed discovery", async () => {
  const { createRelaySession } = await import("./session");
  const { scriptedTransport } = await import("./testing");
  const wire = scriptedTransport(alice.pubkey, relay.pubkey);
  let live: import("./live").LiveCallbacks | undefined;
  let sink: VerifiedProfileSink | undefined;
  let requests = 0;
  const refresh = vi.fn(async () => null);
  const owner = createRelaySession({
    ...wire.transport,
    query: async () => [],
    verifiedProfiles: { ...authority, multipleIssuers: false },
    readVerifiedProfileAuthority: refresh,
    subscribe(callbacks) {
      live = callbacks;
      return {
        update() {},
        retry() {},
        dispose() {},
        syncVerifiedProfiles(_filter, next) {
          requests++;
          sink = next;
          return () => {};
        },
      };
    },
  });
  try {
    assert(live);
    live.state({ status: "connected", routes: [] });
    // An over-budget request is rejected before it reaches verification.
    await expect(
      owner.session.profiles.ensure(
        Array.from({ length: 1025 }, (_, index) =>
          index.toString(16).padStart(64, "0"),
        ),
      ),
    ).rejects.toThrow("budget");
    await Promise.resolve();
    expect(requests).toBe(0);
    await owner.session.profiles.ensure([alice.pubkey, bob.pubkey]);
    expect(owner.session.profiles.verifiedChecked?.().size).toBe(0);
    assert(sink);
    const before = owner.session.profiles.snapshot();
    sink.eose();
    await tick();
    expect(owner.session.profiles.snapshot()).toBe(before);
    expect(owner.session.profiles.verifiedChecked?.()).toEqual(
      new Set([alice.pubkey, bob.pubkey]),
    );
    sink.event(projection());
    await tick(); // Verified changes publish on the next macrotask.
    expect(owner.session.profiles.snapshot().get(alice.pubkey)?.name).toBe(
      "Alice",
    );
    expect(
      owner.session.profiles.snapshot().get(alice.pubkey)?.verified?.status,
    ).toBe("checked");
    live.state({ status: "connecting", routes: [] });
    await tick(); // Verified changes publish on the next macrotask.
    expect(
      owner.session.profiles.snapshot().get(alice.pubkey)?.verified?.status,
    ).toBe("cached");
    expect(owner.session.profiles.verifiedChecked?.().size).toBe(0);
    live.state({ status: "connected", routes: [] });
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(1);
    await tick();
    expect(
      owner.session.profiles.snapshot().get(alice.pubkey)?.verified,
    ).toBeUndefined();
  } finally {
    owner.dispose();
  }
});

it("keeps a verified name and its live check when channel access ends", async () => {
  const { createRelaySession } = await import("./session");
  const { roster, scriptedTransport } = await import("./testing");
  const wire = scriptedTransport(alice.pubkey, relay.pubkey);
  let live: import("./live").LiveCallbacks | undefined;
  let sink: VerifiedProfileSink | undefined;
  let subscribed = 0;
  let stopped = 0;
  const owner = createRelaySession({
    ...wire.transport,
    verifiedProfiles: { ...authority, multipleIssuers: false },
    subscribe(callbacks) {
      live = callbacks;
      return {
        update() {},
        retry() {},
        dispose() {},
        syncVerifiedProfiles(_filter, next) {
          subscribed++;
          sink = next;
          return () => {
            stopped++;
          };
        },
      };
    },
  });
  const isProfileRead = (filters: readonly { kinds?: readonly number[] }[]) =>
    filters.every(
      (filter) => filter.kinds?.length === 1 && filter.kinds[0] === 0,
    );
  const denyPending = () => {
    for (const entry of wire.pending.splice(0))
      if (isProfileRead(entry.filters)) entry.respond([]);
      else entry.fail(new Error("Relay read failed (403)"));
  };
  const verified = () =>
    owner.session.profiles.snapshot().get(alice.pubkey)?.verified;
  try {
    assert(live);
    live.state({ status: "connected", routes: [] });
    const ensured = owner.session.profiles.ensure([alice.pubkey]);
    await vi.waitFor(() =>
      expect(wire.pending.some((entry) => isProfileRead(entry.filters))).toBe(
        true,
      ),
    );
    denyPending();
    await ensured;
    assert(sink);
    sink.event(projection());
    sink.eose();
    await tick(); // Verified changes publish on the next macrotask.
    expect(verified()).toMatchObject({
      displayName: "Alice",
      status: "checked",
    });
    // A denied channel, then a denied channel list: profiles do not depend on
    // channels, so neither removes the verified name or stops its check.
    live.receive(["a", "b"].map((id) => roster(relay, id, [alice.pubkey], 10)));
    owner.session.channels.ensure("a");
    await vi.waitFor(() => {
      denyPending();
      expect(owner.session.channels.window("a").status).toBe("error");
    });
    owner.session.channels.refreshList?.();
    await vi.waitFor(() => {
      denyPending();
      expect(owner.session.channels.list().status).toBe("error");
    });
    expect(verified()).toMatchObject({
      displayName: "Alice",
      status: "checked",
    });
    expect([subscribed, stopped]).toEqual([1, 0]);
  } finally {
    owner.dispose();
  }
});

it("keeps batch membership and checked status stable when subjects are added or evicted", async () => {
  const h = harness();
  const active = () => h.subscriptions.filter((item) => !item.stopped);
  try {
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    const first = h.subscriptions[0];
    assert(first);
    first.sink.event(projection());
    first.sink.eose();
    h.directory.ensure([bob.pubkey]);
    await Promise.resolve();
    // The open batch is reissued with the new subject; its replacement covers alice.
    expect(active().map((item) => item.subjects)).toEqual([
      [alice.pubkey, bob.pubkey],
    ]);
    expect(h.directory.snapshot().get(alice.pubkey)?.status).toBe("checked");
    // A full replacement response that omits alice cannot reconfirm her.
    const replacement = active()[0];
    assert(replacement);
    replacement.sink.event(projection(10, bob.pubkey));
    replacement.sink.event(projection(11, bob.pubkey));
    replacement.sink.eose();
    expect(h.directory.snapshot().get(alice.pubkey)?.status).toBe("cached");
    expect(h.directory.snapshot().get(bob.pubkey)?.status).toBe("checked");
    h.directory.ensure(
      Array.from({ length: 1022 }, (_, index) =>
        (index + 1).toString(16).padStart(64, "0"),
      ),
    );
    await Promise.resolve();
    const full = active();
    expect(full.map((item) => item.subjects.length)).toEqual(
      Array(8).fill(128),
    );
    const issued = h.subscriptions.length;
    // Evicting alice and adding one key reissues only alice's batch.
    h.directory.ensure(["f".repeat(64)]);
    await Promise.resolve();
    const stopped = full.filter((item) => item.stopped);
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.subjects).toContain(alice.pubkey);
    expect(h.subscriptions).toHaveLength(issued + 1);
    expect(h.subscriptions.at(-1)?.subjects).not.toContain(alice.pubkey);
    expect(h.subscriptions.at(-1)?.subjects).toContain("f".repeat(64));
    // A re-wanted evicted subject needs a fresh REQ, not its retired slot.
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    expect(h.subscriptions.at(-1)?.subjects).toContain(alice.pubkey);
  } finally {
    h.directory.dispose();
  }
});

it("notifies when ensure evicts a subject, not when it only adds one", async () => {
  const h = harness();
  const keys = Array.from({ length: 1025 }, (_, index) =>
    index.toString(16).padStart(64, "0"),
  );
  try {
    h.directory.ensure(keys.slice(0, 1024));
    await Promise.resolve();
    expect(h.changed).not.toHaveBeenCalled();
    // Re-ensuring the first key makes the second the least recent.
    h.directory.ensure([keys[0] as string]);
    h.directory.ensure([keys[1024] as string]);
    await Promise.resolve();
    expect(h.changed).toHaveBeenCalledTimes(1);
    const wanted = h.subscriptions
      .filter((item) => !item.stopped)
      .flatMap((item) => item.subjects);
    expect(wanted).toHaveLength(1024);
    expect(wanted).toContain(keys[0]);
    expect(wanted).not.toContain(keys[1]);
  } finally {
    h.directory.dispose();
  }
});

it("evicts unprotected, then protected, then observed subjects, and saves protected heads first", async () => {
  const keys = Array.from({ length: 1025 }, (_, index) =>
    index.toString(16).padStart(64, "0"),
  );
  const observed = new Set(keys.slice(0, 513));
  const kept = new Set([alice.pubkey, ...keys.slice(513)]);
  const h = harness(
    undefined,
    authority,
    (subject) => observed.has(subject),
    (subject) => kept.has(subject),
  );
  const live = (subject: string) =>
    h.subscriptions.find(
      (item) => !item.stopped && item.subjects.includes(subject),
    );
  try {
    h.directory.ensure([alice.pubkey, bob.pubkey]);
    await Promise.resolve();
    const first = h.subscriptions[0];
    assert(first);
    const aliceHead = projection();
    first.sink.event(aliceHead);
    first.sink.event(projection(10, bob.pubkey, [], "Bob", "bob"));
    first.sink.eose();
    // The mirror cut keeps protected Alice over Bob, though he was ensured later.
    expect(h.directory.heads(1)).toEqual([aliceHead]);
    h.directory.ensure(keys.slice(0, 513));
    h.directory.ensure(keys.slice(513));
    await Promise.resolve();
    // Three over: Bob, then the oldest protected subjects no view shows.
    expect(h.directory.holds(bob.pubkey)).toBe(false);
    expect(h.directory.holds(alice.pubkey)).toBe(false);
    expect(live(keys[513] as string)).toBeUndefined();
    const oldest = live(keys[0] as string);
    assert(oldest);
    oldest.sink.event(projection(10, keys[0], [], "Zed", "zed"));
    expect(h.directory.holds(keys[0] as string)).toBe(true);
  } finally {
    h.directory.dispose();
  }
});

it("gives a full page of new subjects its own batch, leaving partial batches live", async () => {
  const keys = Array.from({ length: 1023 + 3 * 128 }, (_, index) =>
    index.toString(16).padStart(64, "0"),
  );
  const h = harness(
    undefined,
    authority,
    undefined,
    (subject) => subject === alice.pubkey,
  );
  try {
    h.directory.ensure([alice.pubkey, ...keys.slice(0, 1023)]);
    await Promise.resolve();
    // Alice's batch resumes after a planned renewal and sees keys[0] before
    // the first wave evicts it.
    const moved = keys[0] as string;
    const original = h.subscriptions[0];
    assert(original);
    original.sink.eose();
    original.sink.closed("disconnected: live connection lost", { since: 5 });
    await Promise.resolve();
    const stale = h.subscriptions.at(-1);
    assert(stale);
    expect(stale.since).toBe(5);
    stale.sink.event(projection(10, moved, [], "Old", "old"));
    for (let start = 1023; start < keys.length; start += 128) {
      const issued = h.subscriptions.length;
      const page = keys.slice(start, start + 128);
      h.directory.ensure(page);
      await Promise.resolve();
      expect(
        h.subscriptions.slice(issued).map((item) => item.subjects),
      ).toEqual([page]);
    }
    expect(
      h.subscriptions.filter(
        (item) => !item.stopped && item.subjects.includes(alice.pubkey),
      ),
    ).toEqual([stale]);
    // The first wave evicted keys[0] from Alice's batch, which stays live.
    // Back in a full page, keys[0] gets a fresh batch.
    expect(stale.subjects).toContain(moved);
    h.directory.ensure([
      moved,
      ...Array.from({ length: 127 }, (_, index) =>
        (keys.length + index).toString(16).padStart(64, "0"),
      ),
    ]);
    await Promise.resolve();
    const fresh = h.subscriptions.at(-1);
    assert(fresh);
    expect(fresh.subjects).toContain(moved);
    // The old resume answers first: what it saw before the eviction checks
    // nothing, so keys[0] waits for its new page.
    stale.sink.eose();
    expect(h.directory.checked().has(moved)).toBe(false);
    fresh.sink.event(projection(10, moved, [], "Zed", "zed"));
    fresh.sink.eose();
    // The old batch's late event and failure leave keys[0] alone.
    stale.sink.event(projection(11, moved, [], "Late", "late"));
    stale.sink.closed("error: closed");
    expect(h.directory.snapshot().get(moved)).toMatchObject({
      displayName: "Zed",
      status: "checked",
    });
  } finally {
    h.directory.dispose();
  }
});

it("keeps live syncs within twice the base pages, and within the pool after a large shrink", async () => {
  const keys = Array.from({ length: 10_240 + 16 * 128 }, (_, index) =>
    index.toString(16).padStart(64, "0"),
  );
  // One protected subject per batch keeps every old batch live as waves
  // evict the rest.
  const kept = new Set(keys.filter((_, index) => index % 128 === 0));
  const run = async (size: number, cap: number) => {
    const h = harness(undefined, authority, undefined, (subject) =>
      kept.has(subject),
    );
    const live = () => h.subscriptions.filter((item) => !item.stopped).length;
    try {
      h.directory.resize(size);
      h.directory.ensure(keys.slice(0, size));
      await Promise.resolve();
      h.directory.resize(PROFILE_CACHE_BASE);
      await Promise.resolve();
      for (let start = size; start < size + 12 * 128; start += 128) {
        h.directory.ensure(keys.slice(start, start + 128));
        await Promise.resolve();
        expect(live()).toBeLessThanOrEqual(cap);
      }
    } finally {
      h.directory.dispose();
    }
  };
  await run(
    PROFILE_CACHE_BASE,
    (2 * PROFILE_CACHE_BASE) / VERIFIED_PROFILE_BATCH,
  );
  await run(10_240, VERIFIED_PROFILE_MAX_SYNCS);
});

it.each([
  ["username", "Bob"],
  ["full-name", "Bob Example"],
] as const)(
  "keeps a subscribed or DM partner's verified name (%s) through unrelated reads without freezing revocation",
  keepsVerifiedNames,
);
async function keepsVerifiedNames(
  preference: "username" | "full-name",
  label: string,
) {
  const { createProfileDirectory } = await import("./profile-directory");
  const { setNamePreference } = await import("../profiles/name-preference");
  setNamePreference(preference);
  const { selectProfiles } = await import("./profile-selection");
  const { profile } = await import("./testing");
  const subscriptions: {
    subjects: readonly string[];
    sink: VerifiedProfileSink;
    stopped: boolean;
  }[] = [];
  const directory = createProfileDirectory(
    { read: async () => [] },
    undefined,
    undefined,
    {
      authority,
      subscribe(filters, sink) {
        const entry = {
          subjects: filters.flatMap((filter) => filter["#d"]),
          sink,
          stopped: false,
        };
        subscriptions.push(entry);
        return () => {
          entry.stopped = true;
          return undefined;
        };
      },
    },
  );
  const selection = selectProfiles(directory.queries, [alice.pubkey]);
  const stop = selection.subscribe(() => {});
  try {
    // Bob is a DM partner: the sidebar names him without observing him.
    directory.protect([bob.pubkey]);
    directory.accept([
      profile(alice, {
        name: "Public Alice",
        picture: "https://example.org/alice.png",
      }),
      profile(bob, { name: "Public Bob" }),
    ]);
    await directory.ensure([alice.pubkey, bob.pubkey]);
    const first = subscriptions[0];
    assert(first);
    first.sink.event(projection());
    first.sink.event(
      projection(10, bob.pubkey, [["full_name", "Bob Example"]], "Bob", "bob"),
    );
    first.sink.eose();
    await tick();
    const shown = selection.snapshot().get(alice.pubkey);
    expect(shown?.verified?.displayName).toBe("Alice");
    expect(directory.queries.snapshot().get(bob.pubkey)?.name).toBe(label);
    await directory.ensure(
      Array.from({ length: 1024 }, (_, i) => i.toString(16).padStart(64, "0")),
      "background",
    );
    await tick();
    expect(selection.snapshot().get(alice.pubkey)).toBe(shown);
    expect(directory.queries.snapshot().get(bob.pubkey)?.name).toBe(label);
    expect(directory.queries.verifiedHeld?.(alice.pubkey)).toBe(true);
    const active = subscriptions.find(
      (entry) =>
        !entry.stopped &&
        entry.subjects.includes(alice.pubkey) &&
        entry.subjects.includes(bob.pubkey),
    );
    assert(active);
    active.sink.event(retract(11));
    active.sink.event(
      projection(10, bob.pubkey, [["full_name", "Bob Example"]], "Bob", "bob"),
    );
    active.sink.eose();
    await tick();
    expect(selection.snapshot().get(alice.pubkey)).toMatchObject({
      name: "Public Alice",
      picture: "https://example.org/alice.png",
    });
    expect(selection.snapshot().get(alice.pubkey)?.verified).toBeUndefined();
    expect(directory.queries.snapshot().get(bob.pubkey)?.name).toBe(label);
    active.sink.event(retract(11, bob.pubkey));
    await tick();
    expect(directory.queries.snapshot().get(bob.pubkey)?.name).toBe(
      "Public Bob",
    );
  } finally {
    stop();
    directory.dispose();
    setNamePreference("username");
  }
}

it("keeps kind-0 enrichment retryable after a verified-only profile loads", async () => {
  const { createProfileDirectory } = await import("./profile-directory");
  let sink: VerifiedProfileSink | undefined;
  let fail = true;
  const read = vi.fn(async () => {
    if (fail) throw new Error("profile read rejected");
    return [
      eventDto(
        signed(alice, {
          kind: 0,
          tags: [],
          content: JSON.stringify({ name: "Self name", about: "About Alice" }),
        }),
      ),
    ];
  });
  const directory = createProfileDirectory({ read }, undefined, undefined, {
    authority,
    subscribe(_filter, next) {
      sink = next;
      return () => {};
    },
  });
  try {
    await expect(directory.ensure([alice.pubkey])).rejects.toThrow(
      "profile read rejected",
    );
    assert(sink);
    sink.event(projection());
    sink.eose();
    await tick();
    expect(directory.queries.snapshot().get(alice.pubkey)?.name).toBe("Alice");
    fail = false;
    await directory.ensure([alice.pubkey]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(directory.queries.snapshot().get(alice.pubkey)).toMatchObject({
      name: "Alice",
      about: "About Alice",
    });
  } finally {
    directory.dispose();
  }
});

it("reuses an unchanged head's projection across snapshots", async () => {
  const h = harness();
  try {
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    const sink = h.subscriptions[0]?.sink;
    assert(sink);
    sink.event(projection());
    sink.eose();
    const checked = h.directory.snapshot().get(alice.pubkey);
    expect(checked?.status).toBe("checked");
    expect(h.directory.snapshot().get(alice.pubkey)).toBe(checked);
    h.directory.connected(false);
    const cached = h.directory.snapshot().get(alice.pubkey);
    expect(cached?.status).toBe("cached");
    expect(h.directory.snapshot().get(alice.pubkey)).toBe(cached);
  } finally {
    h.directory.dispose();
  }
});

it("keeps an unchanged head's projection through an equal discovery refresh", async () => {
  vi.useFakeTimers();
  const refresh = vi.fn(async () => ({ ...authority }));
  const h = harness(refresh);
  try {
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    const sink = h.subscriptions[0]?.sink;
    assert(sink);
    sink.event(projection());
    sink.eose();
    const checked = h.directory.snapshot().get(alice.pubkey);
    expect(checked?.status).toBe("checked");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(h.directory.snapshot().get(alice.pubkey)).toBe(checked);
  } finally {
    h.directory.dispose();
    vi.useRealTimers();
  }
});

it("re-sends a batch a replaced socket ended and keeps its check quiet while connected", async () => {
  const h = harness();
  const active = () => h.subscriptions.filter((item) => !item.stopped);
  try {
    h.directory.ensure([alice.pubkey, bob.pubkey]);
    await Promise.resolve();
    const first = h.subscriptions[0];
    assert(first);
    first.sink.event(projection());
    first.sink.event(projection(10, bob.pubkey));
    first.sink.eose();
    const shown = h.directory.snapshot();
    h.changed.mockClear();
    // A planned renewal replaces the socket; the connection stays up.
    first.sink.closed("disconnected: live connection lost");
    await Promise.resolve();
    expect(h.changed).not.toHaveBeenCalled();
    expect(h.directory.snapshot()).toEqual(shown);
    expect(h.directory.snapshot().get(alice.pubkey)?.status).toBe("checked");
    const replacement = active()[0];
    assert(replacement && replacement !== first);
    expect(replacement.subjects).toEqual([alice.pubkey, bob.pubkey]);
    // A replay that confirms what is shown does not notify.
    replacement.sink.event(projection());
    replacement.sink.event(projection(10, bob.pubkey));
    replacement.sink.eose();
    expect(h.changed).not.toHaveBeenCalled();
    expect(h.directory.snapshot().get(bob.pubkey)?.status).toBe("checked");
    // A replay that differs notifies once.
    replacement.sink.closed("disconnected: live connection lost");
    await Promise.resolve();
    const third = active()[0];
    assert(third);
    h.directory.takeAccepted();
    expect(h.directory.hasUnpublishedHeads()).toBe(false);
    third.sink.event(projection(12));
    expect(h.directory.hasUnpublishedHeads()).toBe(true);
    h.directory.takeAccepted();
    expect(h.directory.hasUnpublishedHeads()).toBe(true);
    third.sink.eose();
    expect(h.changed).toHaveBeenCalledTimes(1);
    expect(h.directory.hasUnpublishedHeads()).toBe(true);
    expect(h.directory.takeAccepted()).toEqual([bob.pubkey]);
    expect(h.directory.hasUnpublishedHeads()).toBe(false);
    expect(h.directory.snapshot().get(alice.pubkey)?.verifiedAt).toBe(12);
    expect(h.directory.snapshot().has(bob.pubkey)).toBe(false);
    // Any other end still fails the batch without a retry.
    h.changed.mockClear();
    third.sink.closed("error: relay refused");
    expect(h.changed).toHaveBeenCalledTimes(1);
    expect(active()).toHaveLength(0);
    expect(h.directory.snapshot().get(alice.pubkey)?.status).toBe("cached");
  } finally {
    h.directory.dispose();
  }
});

it.each(["removed alias", "unchanged profile"] as const)(
  "publishes replay readiness to alias consumers after a %s",
  async (outcome) => {
    const { createProfileDirectory } = await import("./profile-directory");
    let sink: VerifiedProfileSink | undefined;
    const directory = createProfileDirectory(
      { read: async () => [] },
      undefined,
      undefined,
      {
        authority,
        subscribe(_filter, next) {
          sink = next;
          return () => {};
        },
      },
    );
    const { queries } = directory;
    const removed = outcome === "removed alias";
    try {
      await directory.ensure([alice.pubkey]);
      assert(sink);
      const original = sink;
      original.event(removed ? projection() : retract(10));
      original.eose();
      await tick();
      expect(queries.verifiedEvidence?.()?.checked.has(alice.pubkey)).toBe(
        true,
      );
      expect(queries.snapshot().get(alice.pubkey)?.verified?.username).toBe(
        removed ? "alice" : undefined,
      );
      original.closed("disconnected: live connection lost");
      await Promise.resolve();
      assert(sink && sink !== original);
      if (!removed) {
        sink.event(retract(11));
        directory.accept([
          eventDto(
            signed(bob, {
              kind: 0,
              tags: [],
              content: JSON.stringify({ name: "Bob" }),
            }),
          ),
        ]);
      }
      const before = queries.snapshot();
      const readiness: boolean[] = [];
      queries.subscribe(() => readiness.push(!!queries.verifiedEvidence?.()));
      sink.eose();
      expect(queries.verifiedEvidence?.()).toBeUndefined();
      await tick();
      expect(readiness).toEqual([true]);
      expect(queries.verifiedEvidence?.()?.checked.has(alice.pubkey)).toBe(
        true,
      );
      expect(queries.snapshot().get(alice.pubkey)?.verified).toBeUndefined();
      if (!removed) expect(queries.snapshot()).toBe(before);
    } finally {
      directory.dispose();
    }
  },
);

it("publishes a pre-EOSE change after a second renewal", async () => {
  const h = harness();
  const active = () => h.subscriptions.filter((item) => !item.stopped);
  try {
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    const first = h.subscriptions[0];
    assert(first);
    first.sink.event(projection());
    first.sink.eose();
    first.sink.closed("disconnected: live connection lost");
    await Promise.resolve();
    const second = active()[0];
    assert(second);
    second.sink.event(projection(12));
    h.changed.mockClear();
    second.sink.closed("disconnected: live connection lost");
    await Promise.resolve();
    const third = active()[0];
    assert(third && third !== second);
    third.sink.event(projection(12));
    third.sink.eose();
    expect(h.changed).toHaveBeenCalledTimes(1);
    expect(h.directory.snapshot().get(alice.pubkey)?.verifiedAt).toBe(12);
  } finally {
    h.directory.dispose();
  }
});

it("publishes a pre-EOSE change after an open batch is rebuilt", async () => {
  const h = harness();
  const active = () => h.subscriptions.filter((item) => !item.stopped);
  try {
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    const first = active()[0];
    assert(first);
    first.sink.event(projection());
    first.sink.eose();
    first.sink.closed("disconnected: live connection lost");
    await Promise.resolve();
    const renewed = active()[0];
    assert(renewed);
    renewed.sink.event(projection(12));
    h.changed.mockClear();
    h.directory.ensure([bob.pubkey]);
    await Promise.resolve();
    const rebuilt = active()[0];
    assert(rebuilt && rebuilt !== renewed);
    // An incomplete replay that flips no checked status.
    rebuilt.sink.event(projection(12));
    rebuilt.sink.event(projection(12));
    rebuilt.sink.eose();
    expect(h.changed).toHaveBeenCalledTimes(1);
    expect(h.directory.snapshot().get(alice.pubkey)?.verifiedAt).toBe(12);
  } finally {
    h.directory.dispose();
  }
});

it("grows with the profile limit and evicts the least recently ensured when it shrinks", async () => {
  const h = harness();
  try {
    h.directory.resize(1025);
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    h.subscriptions[0]?.sink.event(projection());
    h.directory.ensure(
      Array.from({ length: 1024 }, (_, i) => i.toString(16).padStart(64, "0")),
    );
    expect(h.directory.snapshot().has(alice.pubkey)).toBe(true);
    h.changed.mockClear();
    h.directory.resize(1024);
    expect(h.directory.snapshot().has(alice.pubkey)).toBe(false);
    expect(h.changed).toHaveBeenCalledTimes(1);
  } finally {
    h.directory.dispose();
  }
});

it("shrinks a full head cache by request order, not by arrival order", async () => {
  const h = harness();
  const carol = keypair();
  try {
    // The directory follows any limit; three heads stand for a full cache.
    h.directory.resize(3);
    const subjects = [alice.pubkey, bob.pubkey, carol.pubkey];
    h.directory.ensure(subjects);
    await Promise.resolve();
    const [batch] = h.subscriptions;
    assert(batch);
    for (const subject of subjects) batch.sink.event(projection(10, subject));
    batch.sink.eose();
    expect(h.directory.snapshot().size).toBe(3);
    // The first head to arrive is now the most recently requested.
    h.directory.ensure([alice.pubkey]);
    h.changed.mockClear();
    h.directory.resize(2);
    const snapshot = h.directory.snapshot();
    expect([...snapshot.keys()].sort()).toEqual(
      [alice.pubkey, carol.pubkey].sort(),
    );
    expect(h.changed).toHaveBeenCalledTimes(1);
  } finally {
    h.directory.dispose();
  }
});

it("stops the syncs a shrink emptied without another ensure", async () => {
  const h = harness();
  try {
    h.directory.resize(VERIFIED_PROFILE_BATCH + 1);
    const old = Array.from({ length: VERIFIED_PROFILE_BATCH }, (_, i) =>
      (i + 1).toString(16).padStart(64, "0"),
    );
    h.directory.ensure(old);
    await Promise.resolve();
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    const [full, recent] = h.subscriptions;
    assert(full && recent);
    // Shrinking to one keeps the most recently requested subject only.
    h.directory.resize(1);
    await Promise.resolve();
    expect(full.stopped).toBe(true);
    expect(recent.stopped).toBe(false);
  } finally {
    h.directory.dispose();
  }
});

it("notifies profile subscribers when discovery withdraws the authority, even with no verified profile shown", async () => {
  vi.useFakeTimers();
  const { createRelaySession } = await import("./session");
  const { scriptedTransport } = await import("./testing");
  const wire = scriptedTransport(alice.pubkey, relay.pubkey);
  const owner = createRelaySession({
    ...wire.transport,
    query: async () => [],
    verifiedProfiles: authority,
    readVerifiedProfileAuthority: async () => null,
    subscribe(callbacks) {
      callbacks.state({ status: "connected", routes: [] });
      return {
        update() {},
        retry() {},
        dispose() {},
        syncVerifiedProfiles: () => () => {},
      };
    },
  });
  const profiles = owner.session.profiles;
  try {
    // Demand arms the discovery refresh; nobody here has a verified profile.
    void profiles.ensure([alice.pubkey]);
    await vi.advanceTimersByTimeAsync(0);
    const before = profiles.snapshot();
    expect(profiles.verifiedAuthority?.()).toMatchObject(authority);
    const notified = vi.fn();
    const stop = profiles.subscribe(notified);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    // The directory coalesces its publish to the next macrotask.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(profiles.verifiedAuthority?.()).toBeUndefined();
    expect(profiles.snapshot()).toBe(before);
    expect(notified).toHaveBeenCalled();
    stop();
  } finally {
    owner.dispose();
    vi.useRealTimers();
  }
});

it("resumes a renewed batch from its cursor and reads an omitted subject as unchanged", async () => {
  const h = harness();
  const active = () => h.subscriptions.filter((item) => !item.stopped);
  try {
    h.directory.ensure([alice.pubkey, bob.pubkey]);
    await Promise.resolve();
    const first = active()[0];
    assert(first);
    expect(first.since).toBeUndefined();
    first.sink.event(projection());
    first.sink.event(projection(10, bob.pubkey));
    first.sink.eose();
    const shown = h.directory.snapshot();
    h.changed.mockClear();
    first.sink.closed("disconnected: live connection lost", { since: 500 });
    await Promise.resolve();
    const resumed = active()[0];
    assert(resumed && resumed !== first);
    expect(resumed.subjects).toEqual([alice.pubkey, bob.pubkey]);
    expect(resumed.since).toBe(500);
    // Nothing changed since the cursor: an empty resume keeps every name.
    resumed.sink.eose();
    expect(h.changed).not.toHaveBeenCalled();
    expect(h.directory.snapshot()).toEqual(shown);
    expect(h.directory.snapshot().get(bob.pubkey)?.status).toBe("checked");
    // A changed head arrives; the omitted subject keeps its head and check.
    resumed.sink.closed("disconnected: live connection lost", { since: 800 });
    await Promise.resolve();
    const next = active()[0];
    assert(next && next !== resumed);
    expect(next.since).toBe(800);
    next.sink.event(projection(12));
    next.sink.eose();
    expect(h.changed).toHaveBeenCalledTimes(1);
    expect(h.directory.snapshot().get(alice.pubkey)?.verifiedAt).toBe(12);
    expect(h.directory.snapshot().get(bob.pubkey)).toEqual(
      shown.get(bob.pubkey),
    );
    // A retraction is a newer head, so a resume still delivers it.
    next.sink.event(retract(13, bob.pubkey));
    expect(h.directory.snapshot().has(bob.pubkey)).toBe(false);
  } finally {
    h.directory.dispose();
  }
});

it("keeps a resume's start point until a resumed batch reaches EOSE", async () => {
  const h = harness();
  const active = () => h.subscriptions.filter((item) => !item.stopped);
  try {
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    const first = active()[0];
    assert(first);
    first.sink.event(projection());
    first.sink.eose();
    first.sink.closed("disconnected: live connection lost", { since: 500 });
    await Promise.resolve();
    const resumed = active()[0];
    assert(resumed);
    // The next socket ends before this resume completes: no new cursor.
    resumed.sink.closed("disconnected: live connection lost");
    await Promise.resolve();
    const again = active()[0];
    assert(again && again !== resumed);
    expect(again.since).toBe(500);
  } finally {
    h.directory.dispose();
  }
});

it("asks a rebuilt batch only for changes to the subjects its live predecessor answered", async () => {
  const h = harness();
  const active = () => h.subscriptions.filter((item) => !item.stopped);
  const carol = keypair().pubkey;
  try {
    h.directory.ensure([alice.pubkey, bob.pubkey]);
    await Promise.resolve();
    const first = active()[0];
    assert(first);
    // Two events for Alice fill the limit, so Bob's absence proves nothing.
    first.sink.event(projection(10));
    first.sink.event(projection(11));
    first.sink.eose();
    expect(h.directory.snapshot().get(alice.pubkey)?.status).toBe("checked");
    h.wire.live = { since: 700 };
    h.directory.ensure([carol]);
    await Promise.resolve();
    const rebuilt = active()[0];
    assert(rebuilt && rebuilt !== first);
    // Alice was answered: only a change since the cursor. Bob was not, and
    // Carol is new: both get a full answer.
    expect(rebuilt.subjects).toEqual([alice.pubkey, bob.pubkey, carol]);
    expect(rebuilt.since).toBe(700);
    expect(rebuilt.fresh).toEqual([bob.pubkey, carol]);
    h.changed.mockClear();
    rebuilt.sink.eose();
    // An omitted known subject keeps its head and status.
    expect(h.directory.snapshot().get(alice.pubkey)?.status).toBe("checked");
    expect(h.directory.checked()).toEqual(
      new Set([alice.pubkey, bob.pubkey, carol]),
    );
  } finally {
    h.directory.dispose();
  }
});

it("re-requests in full only the new subjects as people arrive, at any size", async () => {
  const key = (n: number) => n.toString(16).padStart(64, "0");
  // Single arrivals, and the group arrivals reviewers found costly at the
  // session's 80-sync capacity.
  for (const [limit, size, arrivals] of [
    [1024, 1, 300],
    [4096, 100, 60],
    [PROFILE_CACHE_MAX, 120, 100],
    [PROFILE_CACHE_MAX, 127, 100],
  ] as const) {
    const h = harness();
    const active = () => h.subscriptions.filter((item) => !item.stopped);
    h.wire.live = { since: 700 };
    try {
      h.directory.resize(limit);
      let next = 1;
      for (let arrival = 0; arrival < arrivals; arrival++) {
        const before = h.subscriptions.length;
        h.directory.ensure(Array.from({ length: size }, () => key(next++)));
        await Promise.resolve();
        const issued = h.subscriptions.slice(before);
        for (const item of issued) item.sink.eose();
        expect(issued.reduce((sum, item) => sum + item.fresh.length, 0)).toBe(
          size,
        );
        expect(issued.length).toBeLessThanOrEqual(2);
        expect(active().length).toBeLessThanOrEqual(VERIFIED_PROFILE_MAX_SYNCS);
      }
    } finally {
      h.directory.dispose();
    }
  }
});

it("adds a burst at the session's capacity without replacing the answered batches", async () => {
  const key = (n: number) => n.toString(16).padStart(64, "0");
  const h = harness();
  const active = () => h.subscriptions.filter((item) => !item.stopped);
  h.wire.live = { since: 700 };
  try {
    h.directory.resize(PROFILE_CACHE_MAX);
    for (let group = 0; group < 80; group++) {
      h.directory.ensure(
        Array.from({ length: 127 }, (_, n) => key(group * 1000 + n + 1)),
      );
      await Promise.resolve();
      for (const item of active()) item.sink.eose();
    }
    const live = new Set(active());
    const before = h.subscriptions.length;
    const burst = Array.from({ length: 80 }, (_, n) => key(1_000_000 + n));
    h.directory.ensure(burst);
    await Promise.resolve();
    const issued = h.subscriptions.slice(before);
    // Only the batches the burst lands in are replaced, and only the burst
    // gets a full answer.
    expect(issued.length).toBeLessThanOrEqual(2);
    expect(issued.flatMap((item) => item.fresh).sort()).toEqual(
      [...burst].sort(),
    );
    expect([...live].filter((item) => item.stopped).length).toBe(issued.length);
    expect(active().length).toBeLessThanOrEqual(VERIFIED_PROFILE_MAX_SYNCS);
    const covered = new Set(active().flatMap((item) => item.subjects));
    expect(burst.filter((subject) => !covered.has(subject))).toEqual([]);
  } finally {
    h.directory.dispose();
  }
});

it("replays in full a batch that had not reached EOSE, and keeps a resume's cursor when rebuilt", async () => {
  const h = harness();
  const active = () => h.subscriptions.filter((item) => !item.stopped);
  try {
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    const first = active()[0];
    assert(first);
    // Not live yet: a cursor from the socket cannot cover this batch.
    first.sink.closed("disconnected: live connection lost", { since: 500 });
    await Promise.resolve();
    const full = active()[0];
    assert(full && full !== first);
    expect(full.since).toBeUndefined();
    full.sink.event(projection());
    full.sink.eose();
    full.sink.closed("disconnected: live connection lost", { since: 600 });
    await Promise.resolve();
    expect(active()[0]?.since).toBe(600);
    // A new subject rebuilds the open batch before the resume answered: Alice
    // keeps the resume's cursor and only Bob needs a full answer.
    h.directory.ensure([bob.pubkey]);
    await Promise.resolve();
    const rebuilt = active()[0];
    assert(rebuilt);
    expect(rebuilt.subjects).toEqual([alice.pubkey, bob.pubkey]);
    expect(rebuilt.since).toBe(600);
    expect(rebuilt.fresh).toEqual([bob.pubkey]);
  } finally {
    h.directory.dispose();
  }
});

it("restores saved heads as cached until a sync answers, never over a sync's answer", async () => {
  const h = harness();
  try {
    h.directory.ensure([bob.pubkey]);
    await Promise.resolve();
    const first = h.subscriptions[0];
    assert(first);
    first.sink.eose(); // Bob has no head.
    const carol = keypair();
    const {
      id: _id,
      sig: _sig,
      pubkey: _pubkey,
      ...template
    } = projection(10, carol.pubkey);
    const foreign = eventDto(signed(keypair(), template));
    // Right id and bytes, but no proof: a record must be checked to restore.
    const unchecked = JSON.parse(JSON.stringify(projection(10, carol.pubkey)));
    h.changed.mockClear();
    const saved = projection(10);
    h.directory.restore([
      saved,
      projection(10, bob.pubkey, [], "Bob"),
      foreign,
      unchecked,
    ]);
    expect(h.changed).toHaveBeenCalledTimes(1);
    expect([...h.directory.snapshot()]).toEqual([
      [alice.pubkey, expect.objectContaining({ status: "cached" })],
    ]);
    expect(h.directory.heads(10)).toEqual([saved]);
    await Promise.resolve();
    const second = h.subscriptions[1];
    assert(second);
    // Alice joins the open batch, so a sync rechecks her.
    expect(second.subjects).toEqual([bob.pubkey, alice.pubkey]);
    second.sink.eose(); // The relay no longer holds Alice's head.
    expect(h.directory.snapshot().size).toBe(0);
    h.directory.restore([saved]);
    expect(h.directory.snapshot().size).toBe(0);
  } finally {
    h.directory.dispose();
  }
});

it("keeps a sync's removal over a restored head after a disconnect", async () => {
  const h = harness();
  try {
    h.directory.ensure([alice.pubkey]);
    await Promise.resolve();
    const sink = h.subscriptions[0]?.sink;
    assert(sink);
    sink.eose(); // The relay no longer holds Alice's head.
    h.directory.connected(false);
    // The disk copy is read after the disconnect cleared checked status.
    h.directory.restore([projection(10)]);
    expect(h.directory.snapshot().size).toBe(0);
    expect(h.directory.heads(10)).toEqual([]);
  } finally {
    h.directory.dispose();
  }
});

it("restores nothing while discovery has no authority", async () => {
  const subscribe = vi.fn(() => () => undefined);
  const changed = vi.fn();
  const directory = createVerifiedProfileDirectory(
    undefined,
    subscribe,
    changed,
  );
  try {
    directory.restore([projection(10)]);
    await Promise.resolve();
    expect(directory.snapshot().size).toBe(0);
    expect(subscribe).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  } finally {
    directory.dispose();
  }
});

it.each(["entry", "byte"] as const)(
  "restores only into spare %s budget, even for an observed subject",
  async (budget) => {
    const [carol, dave] = [keypair(), keypair()];
    const h = harness(
      undefined,
      authority,
      (id) => id === carol.pubkey || id === dave.pubkey,
    );
    try {
      h.directory.resize(3);
      h.directory.ensure([alice.pubkey, bob.pubkey]);
      await Promise.resolve();
      const sink = h.subscriptions[0]?.sink;
      assert(sink);
      sink.event(projection(10));
      sink.event(projection(10, bob.pubkey, [], "Bob"));
      sink.eose();
      // Under entry pressure, the new subjects compete for the last slot.
      // Under byte pressure, there is a free slot but Carol would evict a live head.
      h.directory.restore(
        budget === "entry"
          ? [
              projection(10, carol.pubkey, [], "Carol"),
              projection(10, dave.pubkey, [], "Dave"),
            ]
          : [
              projection(
                10,
                carol.pubkey,
                [["extra", "x".repeat(5000)]],
                "Carol",
              ),
            ],
      );
      const shown = h.directory.snapshot();
      expect(shown.get(alice.pubkey)?.status).toBe("checked");
      expect(shown.get(bob.pubkey)?.status).toBe("checked");
      expect(shown.size).toBe(budget === "entry" ? 3 : 2);
    } finally {
      h.directory.dispose();
    }
  },
);

async function archivedNamesakes(archiveRead: () => Promise<unknown[]>) {
  const { createProfileDirectory } = await import("./profile-directory");
  const { createIdentityArchives } = await import("./identity-archives");
  const read = vi.fn(archiveRead);
  const archives = createIdentityArchives({ read } as never, relay.pubkey);
  let sink: VerifiedProfileSink | undefined;
  const directory = createProfileDirectory(
    { read: async () => [] },
    undefined,
    undefined,
    {
      authority: { ...authority, multipleIssuers: false },
      subscribe(_filter, next) {
        sink = next;
        return () => {};
      },
    },
    archives.queries,
  );
  const verifyAsSam = async () => {
    const people = [alice, bob];
    directory.accept(
      people.map((key) =>
        eventDto(signed(key, { kind: 0, tags: [], content: "{}" })),
      ),
    );
    await directory.ensure(people.map((key) => key.pubkey));
    assert(sink);
    for (const key of people)
      sink.event(
        eventDto(
          signed(relay, {
            kind: 30382,
            content: "",
            created_at: 10,
            tags: [
              ["d", key.pubkey],
              ["p", key.pubkey],
              ["active", "true"],
              ["display_name", "Sam"],
              ["username", "sam"],
              ["issuer_label", "Example"],
              ["verified_at", "10"],
            ],
          }),
        ),
      );
    sink.eose();
    await tick(); // Verified changes publish on the next macrotask.
  };
  return { archives, directory, read, verifyAsSam };
}
const bobArchived = () =>
  signed(relay, {
    kind: 13535,
    created_at: 1,
    content: "",
    tags: [["-"], ["p", bob.pubkey]],
  });

it("skips the archive read while offline and runs it once on reconnect", async () => {
  const h = await archivedNamesakes(async () => [bobArchived()]);
  try {
    await h.verifyAsSam();
    await vi.waitFor(() =>
      expect(h.archives.queries.snapshot().status).toBe("ready"),
    );
    expect(h.read).toHaveBeenCalledOnce();
    // The session's disconnect order: the directory, then the archives.
    h.directory.connected(false);
    h.archives.stale();
    await tick(); // The queued verified flush lands offline.
    expect(h.read).toHaveBeenCalledOnce();
    expect(h.archives.queries.snapshot().status).toBe("idle");
    h.directory.connected(true);
    await tick();
    expect(h.read).toHaveBeenCalledTimes(2);
    await h.archives.queries.ensure(); // A picker opens.
    expect(h.read).toHaveBeenCalledTimes(2);
  } finally {
    h.directory.dispose();
    h.archives.dispose();
  }
});

it("starts the archive read after publishing, so a reentrant clear stands", async () => {
  const h = await archivedNamesakes(async () => [bobArchived()]);
  let cleared = false;
  const afterClear: number[] = [];
  const stopArchives = h.archives.queries.subscribe(() => {
    if (cleared || h.archives.queries.snapshot().status !== "loading") return;
    cleared = true;
    h.directory.clear();
  });
  const stopDirectory = h.directory.queries.subscribe(() => {
    if (cleared) afterClear.push(h.directory.queries.snapshot().size);
  });
  try {
    await h.verifyAsSam();
    expect(cleared).toBe(true);
    // No publish after the clear may restore the profiles it dropped.
    expect(afterClear).not.toHaveLength(0);
    expect(afterClear.every((size) => size === 0)).toBe(true);
  } finally {
    stopArchives();
    stopDirectory();
    h.directory.dispose();
    h.archives.dispose();
  }
});

it("reads archives once when reconnecting before the queued flush lands", async () => {
  const h = await archivedNamesakes(async () => [bobArchived()]);
  try {
    await h.verifyAsSam();
    await vi.waitFor(() =>
      expect(h.archives.queries.snapshot().status).toBe("ready"),
    );
    h.directory.connected(false);
    h.archives.stale();
    h.directory.connected(true);
    await tick(); // The queued verified flush lands online.
    expect(h.read).toHaveBeenCalledTimes(2);
    await h.archives.queries.ensure(); // A picker opens.
    expect(h.read).toHaveBeenCalledTimes(2);
  } finally {
    h.directory.dispose();
    h.archives.dispose();
  }
});
