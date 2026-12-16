import { expect, it, vi } from "vitest";
import type { RelayEvent } from "./events";
import type { HeadPersistence } from "./persistence";
import { mergeEvents } from "./channel-roster-persistence";
import { matchesEvent } from "./projection";
import { createRelaySession } from "./session";
import {
  cachedRoster,
  keypair,
  metadata,
  scriptedTransport,
  signed,
} from "./testing";

const relay = keypair(),
  viewer = keypair(),
  authority = keypair();
const channel = "44444444-4444-4444-8444-444444444444";
const decided = metadata(relay, channel, "decided", undefined, [
  ["private"],
  ["t", "stream"],
  ["membership_authority", authority.pubkey],
]);
const list: RelayEvent = signed(authority, {
  kind: 39002,
  content: "",
  created_at: 1_700_000_100,
  tags: [
    ["d", channel],
    ["t", "stream"],
    ["P", authority.pubkey],
    ["valid_until", "1700003700"],
    ["p", authority.pubkey, "", "owner"],
    ["p", viewer.pubkey, "", "member"],
  ],
});

it("lists a channel whose authority signs its roster", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const owner = createRelaySession({
    ...wire.transport,
    membershipAuthority: true,
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(wire.pending).toHaveLength(1));
    wire.next().respond([list]);
    // The roster names no relay-known channel yet: its metadata is read next.
    await vi.waitFor(() => {
      for (const request of wire.pending.splice(0))
        request.respond(
          request.filters[0]?.["#d"]?.includes(channel) ? [decided] : [],
        );
      expect(owner.session.live.snapshot().roster.state).toBe("verified");
    });
    expect(channels.list().channels).toEqual([
      expect.objectContaining({
        id: channel,
        name: "decided",
        viewerRole: "member",
        membershipAuthority: authority.pubkey,
      }),
    ]);
  } finally {
    owner.dispose();
  }
});

it("restores a saved channel whose authority signs its roster", async () => {
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const persistence: HeadPersistence = {
    read: async () => [],
    roster: cachedRoster(relay.pubkey, [list, decided]),
    writeStartup: async () => {},
    write: async () => {},
    remove: async () => {},
    retain: async () => {},
    clear: async () => {},
    close: () => {},
  };
  const owner = createRelaySession(
    { ...wire.transport, membershipAuthority: true },
    { persistence, prepared: true },
  );
  try {
    await owner.restore();
    expect(owner.session.channels.get?.(channel)).toMatchObject({
      cached: true,
      membershipAuthority: authority.pubkey,
    });
  } finally {
    owner.dispose();
  }
});

it("checks writes and mentions against the authority's roster", async () => {
  const events = [list, decided];
  const publish = vi.fn(async () => {});
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      membershipAuthority: true,
      media: () => undefined,
      query: async (filters) =>
        filters.flatMap((filter) =>
          events
            .filter((event) => matchesEvent(event, filter))
            .slice(0, filter.limit),
        ),
      writer: {
        kinds: [9, 9007],
        sign: async (template) => signed(viewer, template),
        publish,
      },
    },
    { outboxStorage: { load: () => [], save: () => {} } },
  );
  try {
    owner.session.channels.ensureList();
    await vi.waitFor(() =>
      expect(owner.session.channels.list().status).toBe("ready"),
    );
    await expect(
      owner.session.channelWrites.refreshMembership(channel),
    ).resolves.toMatchObject({ id: channel });
    // A mention is checked against a fresh roster before it is sent.
    owner.session.outbox?.send({
      kind: 9,
      content: "hello",
      tags: [
        ["h", channel],
        ["p", authority.pubkey],
      ],
    });
    await vi.waitFor(() =>
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 9, content: "hello" }),
        expect.anything(),
      ),
    );
  } finally {
    owner.dispose();
  }
});

it("saves a newer authority roster over an older incoming one, never another signer's", () => {
  const older: RelayEvent = signed(authority, {
    kind: 39002,
    content: "",
    created_at: 1_700_000_050,
    tags: list.tags,
  });
  const forged: RelayEvent = signed(relay, {
    kind: 39002,
    content: "",
    created_at: 1_700_000_200,
    tags: list.tags,
  });
  const saved = (events: RelayEvent[]) => ({
    scope: "scope",
    channelId: channel,
    events,
  });
  expect(
    mergeEvents(
      [older, decided],
      saved([list, decided]) as never,
      relay.pubkey,
    ),
  ).toEqual([list, decided]);
  expect(
    mergeEvents(
      [list, decided],
      saved([forged, decided]) as never,
      relay.pubkey,
    ),
  ).toEqual([list, decided]);
});

it("follows a handoff that removed the viewer to the list that adds them back", async () => {
  const next = keypair(),
    added = keypair();
  const roster = (
    signer: ReturnType<typeof keypair>,
    created_at: number,
    extra: readonly string[][] = [],
    withViewer = true,
  ): RelayEvent =>
    signed(signer, {
      kind: 39002,
      content: "",
      created_at,
      tags: [
        ...list.tags.filter(
          ([name, value]) =>
            name !== "valid_until" && (withViewer || value !== viewer.pubkey),
        ),
        ...extra,
      ],
    });
  let events: RelayEvent[] = [list, decided];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: async (filters) =>
      filters.flatMap((filter) =>
        events
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().status).toBe("ready"));
    expect(channels.get?.(channel)?.membershipAuthority).toBe(authority.pubkey);
    // The authority hands off, removing the viewer, unseen; the relay
    // re-signs metadata and keeps serving the handoff, and the next
    // authority's list adds the viewer back.
    events = [
      metadata(relay, channel, "decided", 1_700_000_300, [
        ["private"],
        ["t", "stream"],
        ["membership_authority", next.pubkey],
      ]),
      roster(
        authority,
        1_700_000_200,
        [["membership_authority", next.pubkey]],
        false,
      ),
      roster(next, 1_700_000_400, [["p", added.pubkey, "", "member"]]),
    ];
    await channels.resolve?.([channel], { consistency: "strong" });
    await vi.waitFor(() =>
      expect(channels.get?.(channel)).toMatchObject({
        membershipAuthority: next.pubkey,
        members: expect.arrayContaining([added.pubkey]),
      }),
    );
  } finally {
    owner.dispose();
  }
});

it("drops a channel the current authority removed the viewer from, though a past handoff still lists them", async () => {
  const next = keypair();
  const roster = (
    signer: ReturnType<typeof keypair>,
    created_at: number,
    extra: readonly string[][] = [],
    withViewer = true,
  ): RelayEvent =>
    signed(signer, {
      kind: 39002,
      content: "",
      created_at,
      tags: [
        ...list.tags.filter(
          ([name, value]) =>
            name !== "valid_until" && (withViewer || value !== viewer.pubkey),
        ),
        ...extra,
      ],
    });
  const handedOff = metadata(relay, channel, "decided", 1_700_000_300, [
    ["private"],
    ["t", "stream"],
    ["membership_authority", next.pubkey],
  ]);
  // The relay keeps serving the handoff, which names the viewer.
  const handoff = roster(authority, 1_700_000_200, [
    ["membership_authority", next.pubkey],
  ]);
  let events: RelayEvent[] = [handedOff, handoff, roster(next, 1_700_000_400)];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: async (filters) =>
      filters.flatMap((filter) =>
        events
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() =>
      expect(channels.get?.(channel)?.membershipAuthority).toBe(next.pubkey),
    );
    events = [handedOff, handoff, roster(next, 1_700_000_500, [], false)];
    channels.refreshList?.();
    await vi.waitFor(() =>
      expect(channels.list().channels.map(({ id }) => id)).not.toContain(
        channel,
      ),
    );
  } finally {
    owner.dispose();
  }
});

it("finds a channel with many past handoffs by its current authority", async () => {
  const keys = Array.from({ length: 6 }, () => keypair());
  const current = keys.at(-1) ?? authority;
  const events: RelayEvent[] = [
    metadata(relay, channel, "decided", 1_700_000_900, [
      ["private"],
      ["t", "stream"],
      ["membership_authority", current.pubkey],
    ]),
    // Each past authority's handoff stays served, and names the viewer.
    ...keys.map((key, index) =>
      signed(key, {
        kind: 39002,
        content: "",
        created_at: 1_700_000_100 + index,
        tags: [
          ...list.tags,
          ...(keys[index + 1]
            ? [["membership_authority", keys[index + 1]?.pubkey ?? ""]]
            : []),
        ],
      }),
    ),
  ];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: async (filters) =>
      filters.flatMap((filter) =>
        events
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  try {
    await owner.session.channels.resolve?.([channel]);
    expect(owner.session.channels.get?.(channel)).toMatchObject({
      membershipAuthority: current.pubkey,
      viewerMembership: { joined: true },
    });
  } finally {
    owner.dispose();
  }
});

it("reads channels that share an authority key in one batch", async () => {
  const service = keypair(),
    next = keypair();
  const other = "66666666-6666-4666-8666-666666666666";
  const named = (id: string, key: ReturnType<typeof keypair>) =>
    metadata(relay, id, id, 1_700_000_900, [
      ["private"],
      ["t", "stream"],
      ["membership_authority", key.pubkey],
    ]);
  const lists = (
    id: string,
    key: ReturnType<typeof keypair>,
    created_at: number,
    extra: readonly string[][] = [],
  ) =>
    signed(key, {
      kind: 39002,
      content: "",
      created_at,
      tags: [
        ...list.tags.map((entry) =>
          entry[0] === "d" ? ["d", id] : [...entry],
        ),
        ...extra,
      ],
    });
  // `service` holds `channel`, and handed `other` to `next`, whose list is
  // out; the relay still serves the handoff.
  const events: RelayEvent[] = [
    named(channel, service),
    named(other, next),
    lists(channel, service, 1_700_000_100),
    lists(other, service, 1_700_000_100, [
      ["membership_authority", next.pubkey],
    ]),
    lists(other, next, 1_700_000_200),
  ];
  const owner = createRelaySession({
    viewer: viewer.pubkey,
    relayAuthor: relay.pubkey,
    membershipAuthority: true,
    media: () => undefined,
    query: async (filters) =>
      filters.flatMap((filter) =>
        events
          .filter((event) => matchesEvent(event, filter))
          .slice(0, filter.limit),
      ),
  });
  const channels = owner.session.channels;
  try {
    channels.ensureList();
    await vi.waitFor(() => expect(channels.list().status).toBe("ready"));
    await expect(
      channels.resolve?.([channel, other], { consistency: "strong" }),
    ).resolves.toBeUndefined();
    expect(channels.get?.(other)?.membershipAuthority).toBe(next.pubkey);
    expect(channels.get?.(channel)?.membershipAuthority).toBe(service.pubkey);
  } finally {
    owner.dispose();
  }
});
