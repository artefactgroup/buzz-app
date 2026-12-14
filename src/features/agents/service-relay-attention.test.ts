import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { PublishRejected } from "../relay/outbox";
import { attentionD, revision, type RelayAttention } from "./attention-relay";
import type { AttentionValue } from "./attention";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { eventDto, type ReadFilter, type RelayEvent } from "../relay/events";
import { message, signed } from "../relay/testing";
import type { AgentStore } from "./state";
import { memoryStorage, sharedFiles } from "./test-fakes";
import {
  bot,
  channel,
  event,
  lobby,
  viewer,
  attested,
  cleanUp,
  resetMocks,
} from "./service-testing";
import {
  author,
  chat,
  echo,
  handleOf,
  heard,
  nowSeconds,
  ownerMessage,
  posted,
  settle,
  setup,
  turns,
} from "./service-setup";

// The service's module mocks, over the fakes `service-testing` keeps.
vi.mock("../relay/events", async (original) =>
  (await import("./service-testing")).mockedEvents(
    await original<typeof import("../relay/events")>(),
  ),
);
vi.mock("../solo/default-agent", async (original) => ({
  ...(await original<typeof import("../solo/default-agent")>()),
  clearDeletedDefaultAgent: vi.fn(async () => false),
  forgetDefaultAgent: vi.fn(),
}));
vi.mock("./community-config", async (original) =>
  (await import("./service-testing")).mockedCommunityConfig(
    await original<typeof import("./community-config")>(),
  ),
);
vi.mock("./relay-removal", async (original) =>
  (await import("./service-testing")).mockedRelayRemoval(
    await original<typeof import("./relay-removal")>(),
  ),
);
vi.mock("./agent-share", async () => ({
  unshare: (await import("./service-testing")).records.unshare,
}));
vi.mock("./owner-attestation", async (original) =>
  (await import("./service-testing")).mockedOwnerAttestation(
    await original<typeof import("./owner-attestation")>(),
  ),
);

beforeEach(resetMocks);
afterEach(cleanUp);

/** An agent whose attention is on the relay: its record says so, and the
 * community holds its attention channel, with the records `seed` puts there. */
async function relayAttentionSetup(
  options: {
    synced?: boolean;
    enabled?: boolean;
    /** Continues the device record and progress saved there, its attention
     * now on the relay. */
    storage?: AgentStore;
    history?: RelayEvent[];
    /** The record's attention here, on this device. */
    device?: Record<string, unknown>;
    /** The relay does not advertise NIP-AR sync. */
    noSync?: boolean;
    /** The relay's NIP-AR sync limit; 4,096 by default. */
    maxEvents?: number;
    /** This device has no record of the agent yet, as for a membership
     * another device made. */
    unsaved?: boolean;
    /** This copy's custody claim, answered when the test says. */
    claim?: Promise<boolean>;
    /** No plugin shows Attention. */
    hidden?: boolean;
  } = {},
) {
  const relayKey = generateSecretKey();
  const writerKey = generateSecretKey();
  const home = "5e1f2a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b";
  const heads = new Map<string, RelayEvent>();
  const views = new Set<() => void>();
  let synced = options.synced ?? true;
  let resynced = false;
  const tag = (event: Pick<RelayEvent, "tags">, name: string) =>
    event.tags.find((t) => t[0] === name)?.[1];
  const current = () =>
    [...heads.values()].filter((event) => tag(event, "op") !== "delete");
  /** NIP-AR's prev rule; throws a typed refusal on a stale revision. */
  const accept = (event: RelayEvent) => {
    const d = tag(event, "d") ?? "";
    const head = heads.get(d);
    const stale =
      tag(event, "op") === "create" ? !!head : tag(event, "prev") !== head?.id;
    if (stale) throw new Error("conflict: stale prev");
    heads.set(d, event);
    for (const listener of views) listener();
  };
  const signedBy = (key: Uint8Array) => (template: object) =>
    finalizeEvent(
      { created_at: Math.floor(Date.now() / 1000), ...template } as never,
      key,
    ) as RelayEvent;
  const asAgent = signedBy(writerKey);
  // Its owner's attention channel (NIP-AP). The agent is a member once its
  // attention is there; before that, its owner adds it only after a move.
  let members = options.device ? [viewer] : [viewer, bot];
  /** Roles other than the default `member` (the owner's is `owner`). */
  const roles: Record<string, string> = {};
  const changes: { pubkey: string; role: string }[] = [];
  let added: object | undefined;
  let status = "confirmed";
  let uncertain: false | "lost" | "applied" = false;
  attested.set(bot, viewer);
  const followers = new Set<(events: readonly RelayEvent[]) => void>();
  const ownerWrites: RelayEvent[] = [];
  const storage = options.storage ?? (memoryStorage() as AgentStore);
  const saved = await storage.get(`buzz.agent.v1:${bot}`);
  if (!options.unsaved)
    await storage.set(
      `buzz.agent.v1:${bot}`,
      JSON.stringify({
        ...(saved
          ? JSON.parse(saved)
          : {
              pubkey: bot,
              attention: options.device ?? {},
              config: { reply: "ok" },
            }),
        ...(!options.device && { attentionStorage: "relay" }),
        ...(options.enabled && { attentionEnabled: true }),
      }),
    );
  const f = await setup({
    storage,
    ...(options.hidden && { attention: false }),
    // A local agent moves by itself once startup is over: keep startup on so
    // each test moves it when it means to (or calls settleStartup).
    starting: !!(options.device || options.unsaved),
    ...(options.history && { history: options.history }),
    identities: [
      {
        pubkey: bot,
        relay: "wss://relay.example.test",
        owner: viewer,
        type: "example/echo",
        name: "Echo",
        deleted: false,
      },
    ],
    extend: ({ session, native }) => {
      const { claim } = options;
      if (claim) native.claim.mockImplementation(() => claim);
      Object.assign(session, {
        relayAuthor: getPublicKey(relayKey),
        snapshotRead: async ([filter]: readonly ReadFilter[]) => {
          // The agent's profile, which carries its owner's NIP-OA proof.
          if (filter?.kinds?.includes(0))
            return [
              {
                ...event("profile", { pubkey: bot }),
                kind: 0,
                tags: [["auth", viewer, "", "f".repeat(128)]],
              },
            ];
          const head = heads.get(filter?.["#d"]?.[0] ?? "");
          return head ? [head] : [];
        },
        memberAdministration: {
          refresh: async () => {},
          snapshot: () => ({
            status: "ready",
            authority: {
              roles: Object.fromEntries(
                members.map((key) => [
                  key,
                  key === viewer ? "owner" : (roles[key] ?? "member"),
                ]),
              ),
            },
            ...(added && { operation: { change: added, status } }),
          }),
          run: async (
            _channel: string,
            change: { pubkey: string; role: string },
          ) => {
            changes.push(change);
            added = change;
            // A change whose result the relay did not confirm, applied or not.
            status = uncertain ? "uncertain" : "confirmed";
            const lost = uncertain === "lost";
            uncertain = false;
            if (lost) return;
            members =
              change.role === "remove"
                ? members.filter((key) => key !== change.pubkey)
                : [...members, change.pubkey];
          },
        },
        configArtifactWriter: {
          kinds: [45010],
          sign: async (template: object) =>
            signedBy(generateSecretKey())(template),
          publish: async (event: RelayEvent) => {
            ownerWrites.push(event);
            try {
              accept(event);
            } catch (error) {
              // The relay's refusal text, as NIP-01 sends it.
              throw new PublishRejected(
                "conflict",
                error instanceof Error ? error.message : String(error),
              );
            }
          },
        },
        artifactSync: !options.noSync,
        artifactSyncMaxEvents: options.maxEvents ?? 4096,
        artifacts: {
          follow(
            _channels: readonly string[],
            listener: (events: readonly RelayEvent[]) => void,
          ) {
            followers.add(listener);
            return () => followers.delete(listener);
          },
          sync: () => {
            const listeners = new Set<() => void>();
            const notify = () => {
              for (const listener of listeners) listener();
            };
            views.add(notify);
            return {
              snapshot: () =>
                resynced
                  ? {
                      status: "stale",
                      events: [],
                      error: "resync: channel access changed",
                    }
                  : synced
                    ? { status: "live", events: current() }
                    : { status: "loading", events: [] },
              subscribe(listener: () => void) {
                listeners.add(listener);
                return () => listeners.delete(listener);
              },
              dispose: () => views.delete(notify),
            };
          },
        },
      });
      Object.assign(session.channels, {
        findLabeled: vi.fn(async () => [
          {
            id: home,
            name: "Attention",
            channelType: "system",
            visibility: "private",
            creator: viewer,
            labels: ["agent-attention", bot],
            members,
          },
        ]),
      });
      native.publish.mockImplementation(async (_, template) => {
        const event = asAgent(template);
        if (template.kind === 45010)
          try {
            accept(event);
          } catch (error) {
            throw new Error(
              `The community refused the agent event: ${(error as Error).message}`,
            );
          }
        return event;
      });
    },
  });
  /** Puts a record there as another writer would, which the live sync shows. */
  const seed = async (slug: string, value: AttentionValue | null) => {
    const d = await attentionD(home, slug);
    const head = heads.get(d);
    accept(
      asAgent(
        revision({
          channel: home,
          d,
          slug,
          op: value === null ? "delete" : head ? "update" : "create",
          prev: head?.id,
          value: value ?? undefined,
        }),
      ),
    );
  };
  return {
    ...f,
    home,
    heads,
    ownerWrites,
    seed,
    /** Changes the channel's roster, as its live metadata shows. */
    members(next: string[]) {
      members = next;
      for (const follower of [...followers])
        follower([{ kind: 39002, tags: [["d", home]] } as RelayEvent]);
    },
    /** Who the attention channel's roster has now. */
    roster: () => members,
    /** The `d` of each live record in the attention channel. */
    live: () => current().map((event) => tag(event, "d")),
    /** Each roster change its owner's client made, in order. */
    changes: () => changes.map(({ pubkey, role }) => ({ pubkey, role })),
    /** Gives `pubkey` this role in the channel, without telling anyone. */
    role(pubkey: string, role: string) {
      roles[pubkey] = role;
      if (!members.includes(pubkey)) members = [...members, pubkey];
    },
    /** The next roster change's result is unknown; it did not apply,
     * unless `applied`. */
    uncertain(applied = false) {
      uncertain = applied ? "applied" : "lost";
    },
    finds: () =>
      (f.session.channels.findLabeled as ReturnType<typeof vi.fn>).mock.calls
        .length,
    /** Lets the first sync reach EOSE. */
    sync() {
      synced = true;
      for (const listener of views) listener();
    },
    /** The open sync closes with an access-change resync. */
    resync() {
      resynced = true;
      for (const listener of [...views]) listener();
      resynced = false;
    },
    /** The next sync loads again, as a new session's does until EOSE. */
    unsync() {
      synced = false;
    },
    /** Changes a record without the live sync telling anyone. */
    async behind(slug: string, value: AttentionValue | null) {
      const d = await attentionD(home, slug);
      const head = heads.get(d);
      heads.set(
        d,
        asAgent(
          revision({
            channel: home,
            d,
            slug,
            op: value === null ? "delete" : head ? "update" : "create",
            prev: head?.id,
            value: value ?? undefined,
          }),
        ),
      );
    },
    agentWrites: () =>
      f.native.publish.mock.calls
        .map(([, template]) => template)
        .filter((template) => template.kind === 45010),
  };
}

type Setup = Awaited<ReturnType<typeof relayAttentionSetup>>;

it("keeps a relay agent's source completion when the relay refuses its removal", async () => {
  const root = "e".repeat(64);
  const f = await relayAttentionSetup({ enabled: true });
  f.native.query.mockResolvedValue([event(root, { tags: [["h", channel]] })]);
  await f.seed("interest/pr", { type: "interest", instructions: "Report" });
  await f.seed("watch/pr", {
    type: "source",
    provider: "example/command",
    enabled: true,
    interest_id: "pr",
    channel,
    root,
    config: { command: ["check"] },
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["watch/pr"]).toBeDefined(),
  );
  // The agent may not write there now, as a guest or in an archived channel.
  const publish = f.native.publish.getMockImplementation();
  f.native.publish.mockImplementation(async (member, template) => {
    if (template.kind === 45010)
      throw new Error(
        "The community refused the agent event: restricted: guest",
      );
    return publish?.(member, template) as never;
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let runs = 0;
  f.plugin.agents.addAttentionSource({
    id: "command",
    run: async () => {
      runs++;
    },
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.sourceRuns?.["watch/pr"]).toBeDefined(),
  );
  await vi.waitFor(() =>
    expect(warn).toHaveBeenCalledWith(
      "Attention source completion was not saved",
      expect.anything(),
    ),
  );
  warn.mockRestore();
  // Still on the relay, and completed here: the producer does not run again.
  expect(f.service.find(bot)?.attention["watch/pr"]).toBeDefined();
  await settle();
  expect(runs).toBe(1);
});

it("runs nothing from a relay agent removed from its attention channel", async () => {
  const f = await relayAttentionSetup({ enabled: true });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionEnabled).toBe(true),
  );
  f.members([viewer]);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionProblem).toBe(
      "This agent is not a member of its attention channel",
    ),
  );
  // Nothing runs, and nothing waits for a set either.
  expect(f.service.find(bot)?.attentionEnabled).toBe(false);
  expect(f.service.find(bot)?.attentionPending).toBeUndefined();
});

it("waits for a new set after a relay resync, then runs again", async () => {
  const f = await relayAttentionSetup({ enabled: true });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionEnabled).toBe(true),
  );
  f.unsync();
  f.resync();
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionPending).toBe(true),
  );
  expect(f.service.find(bot)?.attentionEnabled).toBe(false);
  f.sync();
  // Find runs again after the first resync wait: half a second to a second.
  await vi.waitFor(
    () => expect(f.service.find(bot)?.attentionEnabled).toBe(true),
    { timeout: 3_000 },
  );
  expect(f.finds()).toBe(2);
});

it("runs no watch of a relay agent before its first complete set, then mirrors the relay", async () => {
  const f = await relayAttentionSetup({ synced: false });
  await vi.waitFor(() => expect(f.finds()).toBe(1));
  await f.seed("interest/default", {
    type: "interest",
    instructions: "From the relay.",
  });
  await settle();
  expect(f.service.find(bot)?.attentionEnabled).toBe(false);
  f.sync();
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionEnabled).toBe(true),
  );
  expect(f.service.find(bot)?.attention["interest/default"]?.value).toEqual({
    type: "interest",
    instructions: "From the relay.",
  });
  // A live change from another writer applies; a removal removes it.
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Edited.",
  });
  await vi.waitFor(() =>
    expect(
      f.service.find(bot)?.attention["interest/default"]?.value,
    ).toMatchObject({ instructions: "Edited." }),
  );
  await f.seed("interest/default", null);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeUndefined(),
  );
});

it("catches a relay agent's watch up from its saved checkpoint once its first set is read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage() as AgentStore;
    const first = await setup({ storage, identities: [echo] });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { ...chat, "watch/channel": null },
    });
    await settle();
    const attention = first.service.find(bot)?.attention ?? {};
    vi.setSystemTime((start + 20) * 1000);
    first.recover();
    await settle();
    first.connect(false);
    // Moved to its community while closed; the relay has the same set.
    vi.setSystemTime((start + 60) * 1000);
    const f = await relayAttentionSetup({
      storage,
      synced: false,
      history: [...first.history, posted("while closed", start + 30)],
    });
    for (const [slug, object] of Object.entries(attention))
      await f.seed(slug, object.value);
    await vi.waitFor(() => expect(f.finds()).toBe(1));
    await settle();
    expect(f.service.find(bot)?.attentionPending).toBe(true);
    // What it hears live meanwhile waits too.
    f.emit({ events: [event("live", { created_at: start + 61 })] });
    await settle();
    expect(f.run).not.toHaveBeenCalled();
    f.sync();
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
    await settle();
    expect(heard(f.run)).toEqual(["while closed", "hello live"]);
    expect(f.service.find(bot)?.attentionPending).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("gives a relay agent an event heard while its set was read that only the new set's watch matches", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage() as AgentStore;
    const first = await setup({ storage, identities: [echo] });
    // Here, its watch hears only the owner.
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": null,
        "watch/chat": { ...chat["watch/chat"], authors: [viewer] },
      },
    });
    await settle();
    const attention = first.service.find(bot)?.attention ?? {};
    first.recover();
    await settle();
    first.connect(false);
    vi.setSystemTime((start + 60) * 1000);
    const f = await relayAttentionSetup({
      storage,
      synced: false,
      history: [...first.history],
    });
    // Another device widened it to everyone.
    for (const [slug, object] of Object.entries(attention))
      await f.seed(slug, object.value);
    await f.seed("watch/chat", chat["watch/chat"]);
    await vi.waitFor(() => expect(f.finds()).toBe(1));
    await settle();
    expect(f.service.find(bot)?.attentionPending).toBe(true);
    const widened = message(author, channel, "widened", start + 59);
    f.history.push(eventDto(widened));
    f.emit({ events: [widened], channelId: channel });
    await settle();
    expect(f.run).not.toHaveBeenCalled();
    f.sync();
    await vi.waitFor(() => expect(heard(f.run)).toEqual(["widened"]));
  } finally {
    vi.useRealTimers();
  }
});

it("gives a relay agent a live event after its connect that only the new set's watch matches", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage() as AgentStore;
    const first = await setup({ storage, identities: [echo] });
    // Here, its watch hears only the owner.
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/channel": null,
        "watch/chat": { ...chat["watch/chat"], authors: [viewer] },
      },
    });
    await settle();
    const attention = first.service.find(bot)?.attention ?? {};
    first.recover();
    await settle();
    first.connect(false);
    vi.setSystemTime((start + 60) * 1000);
    const f = await relayAttentionSetup({
      storage,
      synced: false,
      history: [...first.history],
    });
    // Another device widened it to everyone.
    for (const [slug, object] of Object.entries(attention))
      await f.seed(slug, object.value);
    await f.seed("watch/chat", chat["watch/chat"]);
    await vi.waitFor(() => expect(f.finds()).toBe(1));
    await settle();
    expect(f.service.find(bot)?.attentionPending).toBe(true);
    // After the connect: catch-up reads a live channel only up to it.
    const widened = message(author, channel, "widened", start + 61);
    f.history.push(eventDto(widened));
    f.emit({ events: [widened], channelId: channel });
    // What no watch could take does not wait with it, so does not push it
    // out.
    f.emit({
      events: Array.from({ length: 300 }, (_, index) =>
        signed(author, {
          kind: 1,
          content: `note ${index}`,
          created_at: start + 62,
          tags: [["h", channel]],
        }),
      ),
      channelId: channel,
    });
    await settle();
    expect(f.run).not.toHaveBeenCalled();
    f.sync();
    await vi.waitFor(() => expect(heard(f.run)).toEqual(["widened"]));
  } finally {
    vi.useRealTimers();
  }
});

it("catches up a relay agent's lost mentions while its watches wait for its set", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const start = nowSeconds();
    const f = await relayAttentionSetup({ synced: false });
    await f.seed("watch/chat", chat["watch/chat"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.service.find(bot)?.attentionPending).toBe(true);
    // The live subscription lost it; the set is still not read.
    f.history.push(
      ownerMessage(lobby, "lost mention", start + 20, [["p", bot]]),
    );
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    await vi.waitFor(() => expect(heard(f.run)).toEqual(["lost mention"]));
    expect(turns(f.run)).toEqual(["mention"]);
    expect(f.service.find(bot)?.attentionPending).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a failed watch read's backoff while a relay agent's set is read again", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  try {
    const f = await relayAttentionSetup();
    f.unrouted.add(lobby);
    await f.seed("interest/default", {
      type: "interest",
      instructions: "Be brief.",
    });
    await f.seed("watch/chat", { ...chat["watch/chat"], channels: [lobby] });
    await vi.advanceTimersByTimeAsync(1_000);
    // The set is read before time moves, so the watch's poll is due.
    await vi.waitFor(() => {
      const agent = f.service.find(bot);
      expect(agent?.attentionPending).toBeUndefined();
      expect(agent?.attention["watch/chat"]).toBeDefined();
    });
    const read = vi.mocked(f.session.readRemote);
    const original = read.getMockImplementation() as NonNullable<
      ReturnType<typeof read.getMockImplementation>
    >;
    const failures: number[] = [];
    read.mockImplementation(async (filters, options) => {
      if (
        filters[0]?.["#h"]?.includes(lobby) &&
        filters[0]?.kinds?.includes(9)
      ) {
        failures.push(Date.now());
        throw new Error("down");
      }
      return original(filters, options);
    });
    await vi.advanceTimersByTimeAsync(35_000);
    await vi.waitFor(() => expect(failures).toHaveLength(1));
    const failure = f.service.snapshot().watchReadFailures?.[0];
    expect(failure).toMatchObject({ consecutiveFailures: 1 });
    // A new session reads the set again before its watches run.
    f.unsync();
    f.connect(false);
    f.connect(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.service.find(bot)?.attentionPending).toBe(true);
    f.sync();
    // Reading the set also waits on real work, such as hashing.
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.attentionPending).toBeUndefined(),
    );
    expect(f.service.snapshot().watchReadFailures).toEqual([failure]);
    const deadline = failure?.retryAt as number;
    await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
    expect(failures).toHaveLength(1);
    // The retry runs on the service's next tick (TIMER_TICK_MS, 5 s).
    await vi.advanceTimersByTimeAsync(5_001);
    await vi.waitFor(() => expect(failures).toHaveLength(2));
    expect(f.service.snapshot().watchReadFailures).toMatchObject([
      { consecutiveFailures: 2 },
    ]);
  } finally {
    random.mockRestore();
    vi.useRealTimers();
  }
});

it("saves a relay agent's attention tool write on the relay first, as the agent, with prev", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Be brief.",
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined(),
  );
  const { attention } = await handleOf(f.run, f.emit);
  const shown = await attention.show("interest/default");
  const head = f.heads.get(
    await attentionD(f.home, "interest/default"),
  ) as RelayEvent;
  const written = await attention.write(
    "interest/default",
    { type: "interest", instructions: "Be briefer." },
    { expected: shown.expected_state },
  );
  expect(written.object).toMatchObject({ instructions: "Be briefer." });
  const [sent] = f.agentWrites();
  expect(sent?.tags).toEqual(
    expect.arrayContaining([
      ["op", "update"],
      ["prev", head.id],
      ["h", f.home],
    ]),
  );
  expect(
    f.service.find(bot)?.attention["interest/default"]?.value,
  ).toMatchObject({ instructions: "Be briefer." });
  // A write that would publish nothing publishes nothing.
  const again = await attention.show("interest/default");
  await attention.write(
    "interest/default",
    { type: "interest", instructions: "Be briefer." },
    { expected: again.expected_state },
  );
  expect(f.agentWrites()).toHaveLength(1);
});

it("fails a relay agent's write with conflict when the relay changed, from the fresh read or prev", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Be brief.",
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined(),
  );
  const { attention } = await handleOf(f.run, f.emit);
  const shown = await attention.show("interest/default");
  // Another writer changed it, unseen live: the writer's own read finds it.
  await f.behind("interest/default", {
    type: "interest",
    instructions: "Theirs.",
  });
  await expect(
    attention.write(
      "interest/default",
      { type: "interest", instructions: "Mine." },
      { expected: shown.expected_state },
    ),
  ).rejects.toThrow(/^conflict:/);
  expect(f.agentWrites()).toHaveLength(0);
  expect(
    f.service.find(bot)?.attention["interest/default"]?.value,
  ).toMatchObject({ instructions: "Theirs." });
  // A change between the read and the revision: the relay refuses prev.
  const fresh = await attention.show("interest/default");
  f.native.publish.mockImplementationOnce(async () => {
    throw new Error(
      "The community refused the agent event: conflict: stale prev",
    );
  });
  await expect(
    attention.write(
      "interest/default",
      { type: "interest", instructions: "Mine." },
      { expected: fresh.expected_state },
    ),
  ).rejects.toThrow(/^conflict:/);
  expect(
    f.service.find(bot)?.attention["interest/default"]?.value,
  ).toMatchObject({ instructions: "Theirs." });
});

it("checks a relay agent's write against its fresh read, not the mirror", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Be brief.",
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined(),
  );
  const { attention } = await handleOf(f.run, f.emit);
  // Another device added an Interest the live sync has not shown yet.
  await f.behind("interest/later", {
    type: "interest",
    instructions: "Later.",
  });
  expect(f.service.find(bot)?.attention["interest/later"]).toBeUndefined();
  await attention.write(
    "watch/later",
    { ...chat["watch/chat"], interest_id: "later" },
    { expected: "object-v1:absent" },
  );
  expect(f.agentWrites()).toHaveLength(1);
  expect(f.service.find(bot)?.attention["watch/later"]).toBeDefined();
});

it("checks a relay agent's no-op write against a fresh read", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Be brief.",
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined(),
  );
  const { attention } = await handleOf(f.run, f.emit);
  const shown = await attention.show("interest/default");
  await f.behind("interest/default", {
    type: "interest",
    instructions: "Theirs.",
  });
  // The old mirror would show no change and pass the old token.
  await expect(
    attention.write(
      "interest/default",
      { type: "interest", instructions: "Be brief." },
      { expected: shown.expected_state },
    ),
  ).rejects.toThrow(/^conflict:/);
  expect(f.agentWrites()).toHaveLength(0);
});

it("signs an owner's Attention edit of a relay agent as the owner, one revision per object", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Be brief.",
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined(),
  );
  await f.service.save(bot, {
    attention: {
      "interest/other": { type: "interest", instructions: "Also." },
    },
  });
  expect(
    f.ownerWrites.map((event) => event.tags.find((t) => t[0] === "op")?.[1]),
  ).toEqual(["create"]);
  expect(f.agentWrites()).toHaveLength(0);
  expect(f.service.find(bot)?.attention["interest/other"]).toBeDefined();
  const timer = {
    type: "timer" as const,
    interest_id: "other",
    prompt: "tick",
    enabled: true,
    interval_secs: 3600,
    armed_at: Math.floor(Date.now() / 1000),
    max_occurrences: 3,
    expires_at: null,
  };
  await f.service.save(bot, { attention: { "watch/t": timer } });
  // Removing an Interest with its watch: the watch goes first.
  await f.service.save(bot, {
    attention: { "interest/other": null, "watch/t": null },
  });
  const sent = f.ownerWrites.map((event) => [
    event.tags.find((t) => t[0] === "op")?.[1],
    event.tags.find((t) => t[0] === "title")?.[1],
  ]);
  expect(sent.slice(2)).toEqual([
    ["delete", undefined],
    ["delete", undefined],
  ]);
  const deleted = await Promise.all(
    ["watch/t", "interest/other"].map((slug) => attentionD(f.home, slug)),
  );
  expect(
    f.ownerWrites
      .slice(2)
      .map((event) => event.tags.find((t) => t[0] === "d")?.[1]),
  ).toEqual(deleted);
  expect(f.service.find(bot)?.attention["interest/other"]).toBeUndefined();
  expect(f.service.find(bot)?.attention["watch/t"]).toBeUndefined();
  // A live set made before those writes does not bring them back.
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Edited.",
  });
  await vi.waitFor(() =>
    expect(
      f.service.find(bot)?.attention["interest/default"]?.value,
    ).toMatchObject({ instructions: "Edited." }),
  );
  expect(f.service.find(bot)?.attention["interest/other"]).toBeUndefined();
});

it("removes a relay agent's spent timer as the agent, with prev, after its last task", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  const f = await relayAttentionSetup({ enabled: true });
  await f.seed("interest/default", { type: "interest", instructions: "Hi." });
  await f.seed("watch/once", {
    type: "timer",
    interest_id: "default",
    prompt: "tick",
    enabled: true,
    interval_secs: 60,
    armed_at: 1_000_000,
    max_occurrences: 1,
    expires_at: null,
  });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["watch/once"]).toBeDefined(),
  );
  const seeded = f.heads.get(await attentionD(f.home, "watch/once"));
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(f.run).toHaveBeenCalled());
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["watch/once"]).toBeUndefined(),
  );
  const removal = f.agentWrites().at(-1);
  expect(removal?.tags).toEqual(
    expect.arrayContaining([
      ["op", "delete"],
      ["prev", seeded?.id as string],
    ]),
  );
});

it("removes a spent timer this device created after its last task, before the live view shows it", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const f = await relayAttentionSetup({ enabled: true });
    await f.seed("interest/default", { type: "interest", instructions: "Hi." });
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.attentionEnabled).toBe(true),
    );
    // The owner's create lands before the live view shows it.
    const writer = (
      f.session as unknown as {
        configArtifactWriter: { publish(event: RelayEvent): Promise<void> };
      }
    ).configArtifactWriter;
    writer.publish = async (event: RelayEvent) => {
      f.ownerWrites.push(event);
      f.heads.set(event.tags.find((t) => t[0] === "d")?.[1] ?? "", event);
    };
    await f.service.save(bot, {
      attention: {
        "watch/once": {
          type: "timer",
          interest_id: "default",
          prompt: "tick",
          enabled: true,
          interval_secs: 30,
          armed_at: 1_000_000,
          max_occurrences: 1,
          expires_at: null,
        },
      },
    });
    const created = f.heads.get(await attentionD(f.home, "watch/once"));
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalled());
    // Its task ran from the head this device wrote, so it removes that one.
    await vi.waitFor(() =>
      expect(f.agentWrites().at(-1)?.tags).toEqual(
        expect.arrayContaining([
          ["op", "delete"],
          ["prev", created?.id as string],
        ]),
      ),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("removes a spent timer whose last task ran across the move to the community", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  const value = (v: unknown) => ({ value: v, modifiedAt: 1 });
  const f = await relayAttentionSetup({
    enabled: true,
    device: {
      "interest/default": {
        slug: "interest/default",
        ...value({ type: "interest", instructions: "Hi." }),
      },
      "watch/once": {
        slug: "watch/once",
        ...value({
          type: "timer",
          interest_id: "default",
          prompt: "tick",
          enabled: true,
          interval_secs: 60,
          armed_at: 1_000_000,
          max_occurrences: 1,
          expires_at: null,
        }),
      },
    },
  });
  // The task starts while its attention is here, and it moves meanwhile.
  f.run.mockImplementationOnce(async () => {
    await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
      migrated: true,
    });
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(f.run).toHaveBeenCalled());
  const d = await attentionD(f.home, "watch/once");
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["watch/once"]).toBeUndefined(),
  );
  expect(f.service.find(bot)?.attentionStorage).toBe("relay");
  expect(f.heads.get(d)?.tags).toEqual(
    expect.arrayContaining([["op", "delete"]]),
  );
});

it.each([
  ["removes", "after a failed write is tried again"],
  ["keeps", "saved again before the write is tried again"],
  ["leaves", "when the community refuses the agent's write"],
  ["switches over", "saved again elsewhere before the switch"],
  ["restages and switches over", "saved again elsewhere before a restage"],
] as const)(
  "%s a spent timer whose removal a move refused, %s",
  async (mode, _when) => {
    const saved = mode === "keeps";
    vi.useFakeTimers({ now: 1_000_000_000 });
    const value = (v: unknown) => ({ value: v, modifiedAt: 1 });
    const storage = memoryStorage() as AgentStore;
    const f = await relayAttentionSetup({
      storage,
      enabled: true,
      device: {
        "interest/default": {
          slug: "interest/default",
          ...value({ type: "interest", instructions: "Hi." }),
        },
        "watch/once": {
          slug: "watch/once",
          ...value({
            type: "timer",
            interest_id: "default",
            prompt: "tick",
            enabled: true,
            interval_secs: 60,
            armed_at: 1_000_000,
            max_occurrences: 1,
            expires_at: null,
          }),
        },
      },
    });
    // During its last task a move adds the agent, but Find doesn't show it
    // yet, so the timer's removal at the task's end is refused.
    const find = f.session.channels.findLabeled as ReturnType<typeof vi.fn>;
    const real = find.getMockImplementation() as (
      ...args: unknown[]
    ) => Promise<{ members: readonly string[] }[]>;
    const hidden = async (...args: unknown[]) =>
      (await real(...args)).map((channel) => ({
        ...channel,
        members: channel.members.filter((key) => key !== bot),
      }));
    f.run.mockImplementationOnce(async () => {
      find.mockImplementation(hidden);
      await expect(f.service.migrateAttention(bot)).rejects.toThrow(
        "The agent is not in its attention channel yet",
      );
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const warn = vi.spyOn(console, "warn");
    await vi.waitFor(() => expect(f.run).toHaveBeenCalled());
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(warn).toHaveBeenCalledWith(
        "Completed subscription was not removed",
        expect.anything(),
      );
    });
    expect(f.service.find(bot)?.attention["watch/once"]).toBeDefined();
    find.mockImplementation(real);
    // Its first try after the switch fails; it is tried again.
    const publish = f.native.publish.getMockImplementation();
    let failed = false;
    let online = false;
    let tries = 0;
    f.native.publish.mockImplementation(async (member, template) => {
      if (template.kind === 45010 && !online) {
        failed = true;
        tries++;
        throw new Error(
          mode === "leaves"
            ? "The community refused the agent event: restricted: guest"
            : "The community refused the agent event: offline",
        );
      }
      return publish?.(member, template) as never;
    });
    const d = await attentionD(f.home, "watch/once");
    const timer = {
      type: "timer" as const,
      interest_id: "default",
      prompt: "tick",
      enabled: true,
      interval_secs: 60,
      armed_at: 1_000_000,
      max_occurrences: 1,
      expires_at: null,
    };
    // Another writer's registration with the same value, which the switch
    // adopts: the refusal was of the one this device staged.
    if (mode !== "removes" && mode !== "keeps" && mode !== "leaves") {
      await f.seed("watch/once", timer);
      const seeded = f.heads.get(d)?.id;
      // A try that stages again writes nothing for the same value.
      if (mode === "restages and switches over") {
        find.mockImplementation(hidden);
        await expect(f.service.migrateAttention(bot)).rejects.toThrow(
          "its community holds attention this device didn't write: watch/once",
        );
        find.mockImplementation(real);
      }
      await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
        migrated: true,
      });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(tries).toBe(0);
      expect(f.heads.get(d)?.id).toBe(seeded);
      expect(
        JSON.parse((await storage.get(`buzz.agent.v1:${bot}`)) ?? "{}"),
      ).not.toHaveProperty("attentionRefused");
      return;
    }
    await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
      migrated: true,
    });
    await vi.waitFor(() => expect(failed).toBe(true));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.heads.get(d)?.tags).not.toEqual(
      expect.arrayContaining([["op", "delete"]]),
    );
    // Saved again with the same value: a new registration, kept.
    const again = f.heads.get(d);
    if (saved) await f.seed("watch/once", timer);
    online = mode !== "leaves";
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(async () =>
      expect(
        JSON.parse((await storage.get(`buzz.agent.v1:${bot}`)) ?? "{}"),
      ).not.toHaveProperty("attentionRefused"),
    );
    if (mode === "leaves") {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(tries).toBe(1);
      expect(f.heads.get(d)?.id).toBe(again?.id);
    } else if (saved) {
      expect(f.heads.get(d)?.id).not.toBe(again?.id);
      expect(f.heads.get(d)?.tags).not.toEqual(
        expect.arrayContaining([["op", "delete"]]),
      );
    } else {
      expect(f.heads.get(d)?.tags).toEqual(
        expect.arrayContaining([["op", "delete"]]),
      );
      expect(f.service.find(bot)?.attention["watch/once"]).toBeUndefined();
    }
  },
);

it("keeps a relay agent's timer that its owner saved again during its last task", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  const f = await relayAttentionSetup({ enabled: true });
  const timer = {
    type: "timer",
    interest_id: "default",
    prompt: "tick",
    enabled: true,
    interval_secs: 60,
    armed_at: 1_000_000,
    max_occurrences: 1,
    expires_at: null,
  } as const;
  await f.seed("interest/default", { type: "interest", instructions: "Hi." });
  await f.seed("watch/once", timer);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["watch/once"]).toBeDefined(),
  );
  const d = await attentionD(f.home, "watch/once");
  // The same value as a new revision, the owner's new registration, which
  // the live view has not shown (as across a reconnect) when the task runs.
  await f.behind("watch/once", timer);
  const added = f.heads.get(d);
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(f.run).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(1_000);
  // Barrier: the removal's fresh Find ran, and its change has settled.
  await vi.waitFor(() => expect(f.finds()).toBe(2));
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(0);
    expect(f.service.find(bot)?.attentionEnabled).toBe(true);
    expect(
      (f.service as unknown as { changing: Map<string, number> }).changing.has(
        bot,
      ),
    ).toBe(false);
  });
  // The finished task removes nothing it did not run from.
  expect(f.heads.get(d)?.id).toBe(added?.id);
  expect(
    f
      .agentWrites()
      .some((template) =>
        template.tags?.some(
          ([key, value]) => key === "op" && value === "delete",
        ),
      ),
  ).toBe(false);
  expect(f.service.find(bot)?.attention["watch/once"]).toBeDefined();
});

it("keeps an unreadable Interest while a skipped watch still names it", async () => {
  const f = await relayAttentionSetup();
  const interest = `interest/${(chat["watch/chat"] as { interest_id: string }).interest_id}`;
  // Unreadable, so its watch is skipped too and runs nothing.
  await f.seed(interest, { type: "interest" } as unknown as AttentionValue);
  await f.seed("watch/chat", chat["watch/chat"] as AttentionValue);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.skipped["watch/chat"]).toBeDefined(),
  );
  // Removing the Interest alone would let the watch run without it.
  await expect(
    f.service.save(bot, { attention: { [interest]: null } }),
  ).rejects.toThrow("Remove or move the watches and timers");
  expect(f.service.find(bot)?.skipped[interest]).toBeDefined();
});

it("refuses an owner write over a record it skipped", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/broken", {
    type: "interest",
  } as unknown as AttentionValue);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.skipped["interest/broken"]).toBeDefined(),
  );
  const d = await attentionD(f.home, "interest/broken");
  const unread = f.heads.get(d);
  // It can't check what it would replace: only a removal may.
  await expect(
    f.service.save(bot, {
      attention: {
        "interest/broken": { type: "interest", instructions: "Mine." },
      },
    }),
  ).rejects.toThrow(/cannot read/);
  expect(f.heads.get(d)?.id).toBe(unread?.id);
  expect(f.ownerWrites).toHaveLength(0);
});

it("refuses Remove unreadable once another writer repaired the record", async () => {
  const f = await relayAttentionSetup();
  // An unreadable record: an Interest with no instructions.
  await f.seed("interest/broken", {
    type: "interest",
  } as unknown as AttentionValue);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.skipped["interest/broken"]).toBeDefined(),
  );
  // Another member repairs it before this device's live view shows that.
  await f.behind("interest/broken", {
    type: "interest",
    instructions: "Fixed.",
  });
  const d = await attentionD(f.home, "interest/broken");
  const repaired = f.heads.get(d);
  // The owner confirmed removing the unreadable record it was shown.
  await expect(
    f.service.save(bot, { attention: { "interest/broken": null } }),
  ).rejects.toThrow();
  expect(f.heads.get(d)?.id).toBe(repaired?.id);
});

it("refuses Remove unreadable when the record was repaired while the removal waited", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/broken", {
    type: "interest",
  } as unknown as AttentionValue);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.skipped["interest/broken"]).toBeDefined(),
  );
  // An earlier owner write holds this agent's changes while the relay answers.
  const writer = (
    f.session as unknown as {
      configArtifactWriter: { publish(event: RelayEvent): Promise<void> };
    }
  ).configArtifactWriter;
  const publish = writer.publish;
  const gate = deferred<void>();
  const publishEntered = deferred<void>();
  writer.publish = async (event: RelayEvent) => {
    publishEntered.resolve();
    await gate.promise;
    await publish(event);
  };
  const saving = f.service.save(bot, {
    attention: { "interest/other": { type: "interest", instructions: "Hi." } },
  });
  try {
    await Promise.race([publishEntered.promise, saving]);
    // The owner confirms removing the unreadable record it was shown; then
    // another member repairs it, and the live view shows that, while the
    // removal waits its turn.
    const removing = f.service.save(bot, {
      attention: { "interest/broken": null },
    });
    removing.catch(() => {});
    await f.seed("interest/broken", {
      type: "interest",
      instructions: "Fixed.",
    });
    const d = await attentionD(f.home, "interest/broken");
    const repaired = f.heads.get(d);
    gate.resolve();
    await saving;
    await expect(removing).rejects.toThrow("changed in its community");
    expect(f.heads.get(d)?.id).toBe(repaired?.id);
  } finally {
    gate.resolve();
    writer.publish = publish;
    await saving.catch(() => {});
  }
});

it("saves an owner write after an unreadable record it did not touch was deleted elsewhere", async () => {
  const f = await relayAttentionSetup();
  await f.seed("interest/broken", {
    type: "interest",
  } as unknown as AttentionValue);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.skipped["interest/broken"]).toBeDefined(),
  );
  // Another member deletes it before this device's live view shows that.
  await f.behind("interest/broken", null);
  await f.service.save(bot, {
    attention: { "interest/other": { type: "interest", instructions: "Hi." } },
  });
  const d = await attentionD(f.home, "interest/other");
  expect(f.heads.get(d)).toBeDefined();
  expect(f.service.find(bot)?.skipped["interest/broken"]).toBeUndefined();
});

it("runs nothing from a relay set dropped while it waited to be applied", async () => {
  const f = await relayAttentionSetup({ enabled: true });
  await f.seed("interest/default", { type: "interest", instructions: "Hi." });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionEnabled).toBe(true),
  );
  // An owner write holds this agent's changes while the relay answers.
  const writer = (
    f.session as unknown as {
      configArtifactWriter: { publish(event: RelayEvent): Promise<void> };
    }
  ).configArtifactWriter;
  const publish = writer.publish;
  const gate = deferred<void>();
  const publishEntered = deferred<void>();
  writer.publish = async (event: RelayEvent) => {
    publishEntered.resolve();
    await gate.promise;
    await publish(event);
  };
  const saving = f.service.save(bot, {
    attention: { "watch/chat": chat["watch/chat"] },
  });
  try {
    await Promise.race([publishEntered.promise, saving]);
    // Inspect private relayAttention/changes: a dropped apply has no observable
    // effect, and a public no-op save would read fresh and copy interest/other in.
    const pending = f.service as unknown as {
      relayAttention: Map<string, { relay: RelayAttention }>;
      changes: Map<string, Promise<unknown>>;
    };
    const held = pending.changes.get(bot);
    expect(held).toBeDefined();
    // A new set waits behind it, then access may have changed.
    await f.seed("interest/other", { type: "interest", instructions: "Hey." });
    // Decoding includes async hashes. Wait for delivery of this set, which
    // queues its application behind the held owner write, before dropping it.
    const relay = pending.relayAttention.get(bot)?.relay;
    assert(relay);
    await vi.waitFor(() =>
      expect(relay.current()?.attention["interest/other"]).toBeDefined(),
    );
    const applied = pending.changes.get(bot);
    expect(applied).toBeDefined();
    expect(applied).not.toBe(held);
    f.resync();
    expect(f.service.find(bot)?.attentionEnabled).toBe(false);
    gate.resolve();
    await saving;
    // Wait for that queued set to finish, not just for the owner write.
    await applied;
    // The set it dropped stays dropped until Find and a new set verify one.
    expect(f.service.find(bot)?.attentionEnabled).toBe(false);
    expect(f.service.find(bot)?.attention["interest/other"]).toBeUndefined();
  } finally {
    gate.resolve();
    writer.publish = publish;
    await saving.catch(() => {});
  }
});

it("drops a watch this device created once the relay deleted it, with the channel idle", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const f = await relayAttentionSetup({ enabled: true });
    await f.seed("interest/default", { type: "interest", instructions: "Hi." });
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.attentionEnabled).toBe(true),
    );
    // The owner's create lands before the live view shows it.
    const writer = (
      f.session as unknown as {
        configArtifactWriter: { publish(event: RelayEvent): Promise<void> };
      }
    ).configArtifactWriter;
    writer.publish = async (event: RelayEvent) => {
      f.ownerWrites.push(event);
      f.heads.set(event.tags.find((t) => t[0] === "d")?.[1] ?? "", event);
    };
    await f.service.save(bot, {
      attention: { "watch/chat": chat["watch/chat"] },
    });
    // Another writer deletes it before this device's live view shows it.
    const d = await attentionD(f.home, "watch/chat");
    const created = f.heads.get(d) as RelayEvent;
    f.heads.set(
      d,
      finalizeEvent(
        {
          created_at: nowSeconds(),
          ...revision({
            channel: f.home,
            d,
            slug: "watch/chat",
            op: "delete",
            prev: created.id,
          }),
        } as never,
        generateSecretKey(),
      ) as RelayEvent,
    );
    // NIP-AR sync rule 3: in scope neither before nor after, so the relay
    // sends this device nothing for it.
    await vi.advanceTimersByTimeAsync(0);
    // Past the minute this device's write is kept for, with no other change.
    await vi.advanceTimersByTimeAsync(61_000);
    expect(f.service.find(bot)?.attention["watch/chat"]).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("moves an agent's attention to a community that holds none of it", async () => {
  const f = await relayAttentionSetup({
    device: {
      ...deviceHere(),
      "watch/chat": {
        slug: "watch/chat",
        value: chat["watch/chat"] as AttentionValue,
        modifiedAt: 1,
      },
    },
  });
  await expect(f.service.migrateAttention(bot)).resolves.toEqual({
    migrated: true,
    different: [],
    extra: [],
    kept: [],
    skipped: [],
  });
  // Interests before the watches that name them.
  const tag = (event: RelayEvent | undefined, name: string) =>
    event?.tags.find((t) => t[0] === name)?.[1];
  expect(f.ownerWrites.map((event) => tag(event, "d"))).toEqual([
    await attentionD(f.home, "interest/default"),
    await attentionD(f.home, "watch/chat"),
  ]);
  expect(f.ownerWrites.map((event) => tag(event, "op"))).toEqual([
    "create",
    "create",
  ]);
  const agent = f.service.find(bot);
  expect(agent?.attentionStorage).toBe("relay");
  expect(Object.keys(agent?.attention ?? {}).sort()).toEqual([
    "interest/default",
    "watch/chat",
  ]);
  // Only with the set written and read back is the agent added.
  expect(f.roster()).toEqual([viewer, bot]);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionProblem).toBeUndefined(),
  );
  // An edit on the relay shows here.
  await f.seed("interest/default", { type: "interest", instructions: "New." });
  await vi.waitFor(() =>
    expect(
      f.service.find(bot)?.attention["interest/default"]?.value,
    ).toMatchObject({ instructions: "New." }),
  );
  // A move after the one that moved it finds it moved.
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(f.ownerWrites).toHaveLength(2);
});

it("adopts the community's set once the agent is in its channel, writing nothing, and drops this device's differences", async () => {
  const there = { type: "interest", instructions: "There." } as const;
  const cases: [(f: Setup) => Promise<void>, string[], object][] = [
    // Another device moved it, then it was edited there.
    [
      (f) => f.seed("interest/default", there),
      ["interest/default"],
      { different: ["interest/default"] },
    ],
    // Left and joined again: its record here is empty, the channel is not.
    [
      async (f) => {
        await f.seed("interest/default", {
          type: "interest",
          instructions: "Here.",
        });
        await f.seed("interest/there", there);
      },
      ["interest/default", "interest/there"],
      { extra: ["interest/there"] },
    ],
    // A newer client's record stays, for its owner to fix or remove.
    [
      async (f) => {
        await f.seed("interest/default", {
          type: "interest",
          instructions: "Here.",
        });
        await f.seed("interest/bad", {
          type: "interest",
          instructions: "",
        } as AttentionValue);
      },
      ["interest/default"],
      { skipped: ["interest/bad"] },
    ],
    // Its owner removed all of it there: nothing comes back.
    [
      async (f) => {
        await f.seed("interest/default", there);
        await f.seed("interest/default", null);
      },
      [],
      { different: ["interest/default"] },
    ],
  ];
  for (const [seed, kept, found] of cases) {
    const f = await relayAttentionSetup({ device: deviceHere() });
    await seed(f);
    f.role(bot, "member");
    await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
      migrated: true,
      ...found,
    });
    expect(f.ownerWrites).toHaveLength(0);
    expect(f.changes()).toEqual([]);
    const agent = f.service.find(bot);
    expect(agent?.attentionStorage).toBe("relay");
    expect(Object.keys(agent?.attention ?? {}).sort()).toEqual(kept);
  }
  // The community's version, not this device's.
  const f = await relayAttentionSetup({ device: deviceHere() });
  await f.seed("interest/default", there);
  f.role(bot, "member");
  await f.service.migrateAttention(bot);
  expect(
    f.service.find(bot)?.attention["interest/default"]?.value,
  ).toMatchObject(there);
  expect(f.service.find(bot)?.skipped).toEqual({});
});

it("stages over nothing it didn't write, readable or not, and writes nothing then", async () => {
  const theirs = { type: "interest", instructions: "Theirs." } as const;
  const cases: [Record<string, unknown>, (f: Setup) => Promise<void>][] = [
    // Another device's move, or an owner's edit: another value,
    [deviceHere(), (f) => f.seed("interest/default", theirs)],
    // the same value,
    [
      deviceHere(),
      (f) =>
        f.seed("interest/default", { type: "interest", instructions: "Here." }),
    ],
    // a record only the community holds,
    [deviceHere(), (f) => f.seed("interest/theirs", theirs)],
    [{}, (f) => f.seed("interest/theirs", theirs)],
    // or one this app can't read.
    [
      deviceHere(),
      (f) =>
        f.seed("interest/bad", {
          type: "interest",
          instructions: "",
        } as AttentionValue),
    ],
  ];
  for (const [device, seed] of cases) {
    const f = await relayAttentionSetup({ device });
    await seed(f);
    const live = f.live();
    await expect(f.service.migrateAttention(bot)).rejects.toThrow(
      "its community holds attention this device didn't write",
    );
    expect(f.ownerWrites).toHaveLength(0);
    expect(f.live()).toEqual(live);
    expect(f.roster()).toEqual([viewer]);
    expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  }
});

it("lets a move in flight finish before Delete removes its attention, and starts none after", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  const writer = (
    f.session as unknown as {
      configArtifactWriter: { publish: (event: RelayEvent) => Promise<void> };
    }
  ).configArtifactWriter;
  const publish = writer.publish;
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  writer.publish = async (event) => {
    await held;
    return publish(event);
  };
  const moving = f.service.migrateAttention(bot).catch(() => {});
  await vi.waitFor(() =>
    expect(
      (f.service as unknown as { attentionMoving: Map<string, unknown> })
        .attentionMoving.size,
    ).toBe(1),
  );
  const removing = f.service.remove(bot);
  release();
  await moving;
  await removing;
  expect(f.live()).toHaveLength(0);
  expect(f.roster()).toEqual([viewer]);
});

it("knows the records a try that stopped partway wrote as its own, so the next try finishes", async () => {
  const f = await relayAttentionSetup({
    device: {
      ...deviceHere(),
      "interest/more": {
        slug: "interest/more",
        value: { type: "interest", instructions: "More." },
        modifiedAt: 1,
      },
    },
  });
  const writer = (
    f.session as unknown as {
      configArtifactWriter: { publish: (event: RelayEvent) => Promise<void> };
    }
  ).configArtifactWriter;
  const publish = writer.publish;
  let sent = 0;
  writer.publish = async (event) => {
    if (sent++ >= 1) throw new Error("offline");
    return publish(event);
  };
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "a write to its community didn't finish",
  );
  expect(f.live()).toHaveLength(1);
  writer.publish = publish;
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(Object.keys(f.service.find(bot)?.attention ?? {}).sort()).toEqual([
    "interest/default",
    "interest/more",
  ]);
  expect(f.roster()).toEqual([viewer, bot]);
});

it("knows a write that landed with its answer lost as its own, so the next try finishes", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  const session = f.session as unknown as {
    configArtifactWriter: { publish: (event: RelayEvent) => Promise<void> };
    snapshotRead: (filters: readonly ReadFilter[]) => Promise<RelayEvent[]>;
  };
  const writer = session.configArtifactWriter;
  const publish = writer.publish;
  const read = session.snapshotRead;
  // The write lands, but its answer and the read after it are lost.
  let lost = true;
  writer.publish = async (event) => {
    await publish(event);
    if (lost) throw new Error("connection closed");
  };
  session.snapshotRead = async (filters) => {
    if (lost && filters[0]?.["#d"]) throw new Error("offline");
    return read(filters);
  };
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "a write to its community didn't finish",
  );
  expect(f.live()).toHaveLength(1);
  lost = false;
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(f.service.find(bot)?.attentionStorage).toBe("relay");
  expect(f.roster()).toEqual([viewer, bot]);
});

it("stages its set where a record was removed before the agent could read it", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Theirs.",
  });
  await f.seed("interest/default", null);
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(
    f.service.find(bot)?.attention["interest/default"]?.value,
  ).toMatchObject({ instructions: "Here." });
  expect(f.roster()).toEqual([viewer, bot]);
});

it("holds an edit made during the move, then saves it to the community", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  let edit: Promise<unknown> | undefined;
  afterFirstWrite(f, async () => {
    edit = f.service.save(bot, {
      attention: {
        "interest/default": { type: "interest", instructions: "Edited." },
      },
    });
  });
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  // It waited for the switch, then saved to the community's set.
  await edit;
  expect(f.service.find(bot)?.attentionStorage).toBe("relay");
  const ops = f.ownerWrites.map(
    (event) => event.tags.find((t) => t[0] === "op")?.[1],
  );
  expect(ops).toEqual(["create", "update"]);
  expect(
    f.service.find(bot)?.attention["interest/default"]?.value,
  ).toMatchObject({ instructions: "Edited." });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const deviceHere = () => ({
  "interest/default": {
    slug: "interest/default",
    value: { type: "interest", instructions: "Here." },
    modifiedAt: 1,
  },
});

it("moves a local agent's attention by itself once startup is over, once per connection", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  await settle();
  // Not while startup runs.
  expect(f.ownerWrites).toHaveLength(0);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  f.settleStartup();
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionStorage).toBe("relay"),
  );
  expect(f.roster()).toEqual([viewer, bot]);
  // One it can't move stays here, and is not tried again this session.
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const o = await relayAttentionSetup({ device: deviceHere() });
  attested.set(bot, getPublicKey(generateSecretKey()));
  o.settleStartup();
  await vi.waitFor(() =>
    expect(warn).toHaveBeenCalledWith(
      `Agent ${bot} attention stays on this device`,
      expect.objectContaining({ message: "Not an agent you own" }),
    ),
  );
  const tries = warn.mock.calls.length;
  o.settleStartup();
  await settle();
  expect(warn.mock.calls).toHaveLength(tries);
  expect(o.service.find(bot)?.attentionStorage).toBeUndefined();
  // Its community reconnecting tries it again.
  attested.set(bot, viewer);
  o.recover();
  await vi.waitFor(() =>
    expect(o.service.find(bot)?.attentionStorage).toBe("relay"),
  );
  // A reconnect while a move is in flight gets a move of its own once that
  // one stops.
  const r = await relayAttentionSetup({ device: deviceHere() });
  const writer = r.session.configArtifactWriter as unknown as {
    publish(event: RelayEvent): Promise<void>;
  };
  const publish = writer.publish.bind(writer);
  let offline = true;
  let fail = () => {};
  let sent = 0;
  writer.publish = (event) => {
    sent++;
    if (!offline) return publish(event);
    if (sent > 1) return Promise.reject(new Error("offline"));
    return new Promise((_, reject) => {
      fail = () => reject(new Error("offline"));
    });
  };
  // Back online once the first move has stopped.
  warn.mockImplementation((message) => {
    if (String(message).includes("attention stays on this device"))
      offline = false;
  });
  r.settleStartup();
  await vi.waitFor(() => expect(sent).toBe(1));
  r.recover();
  fail();
  await vi.waitFor(() =>
    expect(r.service.find(bot)?.attentionStorage).toBe("relay"),
  );
});

it("moves attention once this copy's claim on the agent lands after startup", async () => {
  let held = (_: boolean) => {};
  const claim = new Promise<boolean>((resolve) => {
    held = resolve;
  });
  const f = await relayAttentionSetup({ device: deviceHere(), claim });
  f.settleStartup();
  await settle();
  expect(f.ownerWrites).toHaveLength(0);
  held(true);
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionStorage).toBe("relay"),
  );
});

it("logs why a move stopped, shows nothing, and tries again after an edit here", async () => {
  const f = await relayAttentionSetup({
    device: {
      ...deviceHere(),
      "interest/bad": {
        slug: "interest/bad",
        value: { type: "interest", instructions: "" },
        modifiedAt: 1,
      },
    },
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  f.settleStartup();
  await vi.waitFor(() =>
    expect(
      warn.mock.calls.some(([, error]) =>
        String(error).includes(
          "Fix or remove its unreadable attention first: interest/bad",
        ),
      ),
    ).toBe(true),
  );
  expect(f.service.find(bot)?.attentionProblem).toBeUndefined();
  expect(f.ownerWrites).toHaveLength(0);
  // The owner removes it: the next try moves.
  await f.service.save(bot, { attention: { "interest/bad": null } });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionStorage).toBe("relay"),
  );
  expect(f.service.find(bot)?.attentionProblem).toBeUndefined();
});

it("moves nothing while no plugin shows Attention", async () => {
  const f = await relayAttentionSetup({ device: deviceHere(), hidden: true });
  f.settleStartup();
  await settle();
  expect(f.ownerWrites).toHaveLength(0);
  expect(f.changes()).toEqual([]);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
});

it("moves nothing from a copy whose record another copy on this device saved since", async () => {
  const { disk, open } = sharedFiles();
  const f = await relayAttentionSetup({
    device: deviceHere(),
    storage: open() as AgentStore,
  });
  // Another copy moved it after this one read its records.
  const key = `buzz.agent.v1:${bot}`;
  disk.set(
    key,
    JSON.stringify({
      ...JSON.parse(disk.get(key) ?? "{}"),
      attentionStorage: "relay",
    }),
  );
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "Another Buzz on this device changed its attention; restart Buzz to move it",
  );
  expect(f.ownerWrites).toHaveLength(0);
  expect(f.changes()).toEqual([]);
});

it("leaves attention here, quietly, where the community can't store it", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  for (const options of [{ noSync: true }, { maxEvents: 499 }]) {
    const f = await relayAttentionSetup({ ...options, device: deviceHere() });
    f.settleStartup();
    await settle();
    expect(f.ownerWrites).toHaveLength(0);
    expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  }
  expect(warn).not.toHaveBeenCalled();
});

it("creates no attention channel where the relay has no artifact sync", async () => {
  const f = await relayAttentionSetup({
    noSync: true,
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
    },
  });
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "This community can't store attention",
  );
  expect(f.ownerWrites).toHaveLength(0);
  expect(
    f.native?.publish.mock.calls.some(([, event]) => event.kind === 9007),
  ).toBe(false);
});

it("refuses to move attention with unreadable objects", async () => {
  const f = await relayAttentionSetup({
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "" },
        modifiedAt: 1,
      },
    },
  });
  // Writing this device's set would replace the community's unseen.
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "Fix or remove its unreadable attention first: interest/default",
  );
  expect(f.ownerWrites).toHaveLength(0);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  expect(f.service.find(bot)?.skipped).toHaveProperty("interest/default");
});

it("moves nothing for an agent whose profile proves another owner", async () => {
  const f = await relayAttentionSetup({
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
    },
  });
  attested.set(bot, getPublicKey(generateSecretKey()));
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "Not an agent you own",
  );
  expect(f.ownerWrites).toHaveLength(0);
  expect(f.changes()).toEqual([]);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
});

it("moves nothing for an agent this device has no record of", async () => {
  const f = await relayAttentionSetup({ device: {}, unsaved: true });
  await f.seed("interest/there", { type: "interest", instructions: "There." });
  // Its default, empty set would replace the community's.
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "This agent has no attention saved on this device",
  );
  f.settleStartup();
  await settle();
  expect(f.ownerWrites).toHaveLength(0);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
});

it("finishes this device's own move that stopped part way, writing only what is missing", async () => {
  const device = {
    ...deviceHere(),
    "interest/mine": {
      slug: "interest/mine",
      value: { type: "interest", instructions: "Mine." },
      modifiedAt: 1,
    },
  };
  const storage = memoryStorage() as AgentStore;
  const f = await relayAttentionSetup({ device, storage });
  // The connection drops after the first write.
  const writer = f.session.configArtifactWriter as unknown as {
    publish(event: RelayEvent): Promise<void>;
  };
  const publish = writer.publish.bind(writer);
  let writes = 0;
  writer.publish = async (event) => {
    if (++writes >= 2) throw new Error("offline");
    await publish(event);
  };
  await expect(f.service.migrateAttention(bot)).rejects.toThrow();
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  expect(f.roster()).toEqual([viewer]);
  // An edit here since: the next try changes what this device wrote, and
  // writes the rest.
  await f.service.save(bot, {
    attention: {
      "interest/default": { type: "interest", instructions: "Edited." },
    },
  });
  writer.publish = publish;
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
    different: [],
  });
  const d = (event: RelayEvent) =>
    `${event.tags.find((t) => t[0] === "op")?.[1]} ${event.tags.find((t) => t[0] === "d")?.[1]}`;
  expect(f.ownerWrites.map(d)).toEqual([
    `create ${await attentionD(f.home, "interest/default")}`,
    `update ${await attentionD(f.home, "interest/default")}`,
    `create ${await attentionD(f.home, "interest/mine")}`,
  ]);
  expect(Object.keys(f.service.find(bot)?.attention ?? {}).sort()).toEqual([
    "interest/default",
    "interest/mine",
  ]);
  expect(
    f.service.find(bot)?.attention["interest/default"]?.value,
  ).toMatchObject({ instructions: "Edited." });
  expect(
    JSON.parse(storage.get(`buzz.agent.v1:${bot}`) ?? "{}"),
  ).not.toHaveProperty("attentionMove");
});

it("keeps attention here until the agent is in its channel", async () => {
  const storage = memoryStorage() as AgentStore;
  const f = await relayAttentionSetup({ device: deviceHere(), storage });
  f.uncertain();
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "Buzz couldn't confirm the agent joined its attention channel",
  );
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  expect(f.roster()).toEqual([viewer]);
  expect(f.ownerWrites).toHaveLength(1);
  // The set is there already: the next try writes nothing and adds it.
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(f.ownerWrites).toHaveLength(1);
  expect(f.roster()).toEqual([viewer, bot]);
  expect(f.service.find(bot)?.attentionStorage).toBe("relay");
});

it("switches when an add whose result is unknown shows in Find", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  f.uncertain(true);
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(f.roster()).toEqual([viewer, bot]);
  expect(f.service.find(bot)?.attentionStorage).toBe("relay");
});

it("runs the set it read back at the switch, with no wait for the agent's first sync", async () => {
  const f = await relayAttentionSetup({
    enabled: true,
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
      "watch/chat": {
        slug: "watch/chat",
        value: chat["watch/chat"] as AttentionValue,
        modifiedAt: 1,
      },
    },
  });
  // The move's two reads complete; the runtime's own sync after the switch
  // is still loading.
  const artifacts = f.session.artifacts as { sync(filter: unknown): unknown };
  const sync = artifacts.sync.bind(artifacts);
  let reads = 0;
  artifacts.sync = (filter) => {
    if (++reads === 3) f.unsync();
    return sync(filter);
  };
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  await vi.waitFor(() => expect(reads).toBe(3));
  const agent = f.service.find(bot);
  expect(agent?.attentionStorage).toBe("relay");
  expect(agent?.attentionProblem).toBeUndefined();
  expect(agent?.attentionPending).not.toBe(true);
  // A watched event at the switch runs at once, not after that sync.
  const switched = message(author, channel, "at the switch", nowSeconds());
  f.history.push(eventDto(switched));
  f.emit({ events: [switched], channelId: channel });
  await vi.waitFor(() => expect(heard(f.run)).toEqual(["at the switch"]));
  f.sync();
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionProblem).toBeUndefined(),
  );
});

/** After this device's first write lands, `after` runs as another writer. */
const afterFirstWrite = (
  f: Awaited<ReturnType<typeof relayAttentionSetup>>,
  after: () => Promise<void>,
) => {
  const writer = f.session.configArtifactWriter as unknown as {
    publish(event: RelayEvent): Promise<void>;
  };
  const publish = writer.publish.bind(writer);
  let done = false;
  writer.publish = async (event) => {
    await publish(event);
    if (!done) {
      done = true;
      await after();
    }
  };
};

it("switches nothing when another writer changes this device's objects during the move", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  afterFirstWrite(f, () =>
    f.seed("interest/default", { type: "interest", instructions: "Theirs." }),
  );
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "its community's copy changed during the move",
  );
  expect(f.ownerWrites).toHaveLength(1);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  expect(f.roster()).toEqual([viewer]);
});

it("refuses an edit here between a move's add and its switch, then switches to what it staged", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  // The add lands, but the roster Find reads does not show the agent.
  const find = f.session.channels.findLabeled as ReturnType<typeof vi.fn>;
  const real = find.getMockImplementation() as (
    ...args: unknown[]
  ) => Promise<{ members: readonly string[] }[]>;
  find.mockImplementation(async (...args: unknown[]) =>
    (await real(...args)).map((channel) => ({
      ...channel,
      members: channel.members.filter((key) => key !== bot),
    })),
  );
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "The agent is not in its attention channel yet",
  );
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
  expect(f.roster()).toEqual([viewer, bot]);
  find.mockImplementation(real);
  await expect(
    f.service.save(bot, { attention: { "interest/default": null } }),
  ).rejects.toThrow("Try again once the move finishes");
  expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined();
  const before = f.ownerWrites.length;
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(f.ownerWrites).toHaveLength(before);
  expect(f.service.find(bot)?.attentionStorage).toBe("relay");
  // Switched, it takes edits again, in its community.
  await f.service.save(bot, { attention: { "interest/default": null } });
  expect(f.live()).toHaveLength(0);
});

it("keeps refusing edits when a retry's add fails after an earlier add whose result is unknown", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  // The first add's answer is lost; it did not apply yet.
  f.uncertain();
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "Buzz couldn't confirm the agent joined its attention channel",
  );
  expect(f.roster()).toEqual([viewer]);
  await expect(
    f.service.save(bot, { attention: { "interest/default": null } }),
  ).rejects.toThrow("Try again once the move finishes");
  // The retry, after a restart say, can't read the roster, so it can't tell
  // whether the first add landed.
  const admin = f.session.memberAdministration as unknown as {
    snapshot: () => object;
  };
  admin.snapshot = () => ({ status: "error", error: "offline" });
  await expect(f.service.migrateAttention(bot)).rejects.toThrow("offline");
  await expect(
    f.service.save(bot, { attention: { "interest/default": null } }),
  ).rejects.toThrow("Try again once the move finishes");
  expect(f.service.find(bot)?.attention["interest/default"]).toBeDefined();
});

it("takes edits here again after an add that failed", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  const admin = f.session.memberAdministration as {
    run: (...args: unknown[]) => Promise<void>;
  };
  admin.run = async () => {
    throw new Error("refused");
  };
  await expect(f.service.migrateAttention(bot)).rejects.toThrow();
  expect(f.roster()).toEqual([viewer]);
  await f.service.save(bot, { attention: { "interest/default": null } });
  expect(f.service.find(bot)?.attention["interest/default"]).toBeUndefined();
});

it("makes here a removal that waited on a first add that failed, then moves the value saved again", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  const timer = {
    type: "timer" as const,
    interest_id: "default",
    prompt: "tick",
    enabled: true,
    interval_secs: 60,
    armed_at: 1_000_000,
    max_occurrences: 1,
    expires_at: null,
  };
  const f = await relayAttentionSetup({
    enabled: true,
    device: {
      ...deviceHere(),
      "watch/once": { slug: "watch/once", value: timer, modifiedAt: 1 },
    },
  });
  const admin = f.session.memberAdministration as {
    run: (...args: unknown[]) => Promise<void>;
  };
  const run = admin.run;
  let fail: (() => void) | undefined;
  admin.run = () =>
    new Promise((_, reject) => {
      fail = () => reject(new Error("refused"));
    });
  void f.service.migrateAttention(bot).catch(() => {});
  await vi.waitFor(() => expect(fail).toBeDefined());
  // The timer's last task ends while the add is in flight: its removal
  // waits for the move.
  f.run.mockImplementationOnce(async () => {});
  await vi.advanceTimersByTimeAsync(61_000);
  expect(f.run).toHaveBeenCalledTimes(1);
  expect(f.service.find(bot)?.attention["watch/once"]).toBeDefined();
  // The add fails: the removal is made here.
  fail?.();
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attention["watch/once"]).toBeUndefined(),
  );
  // Saved again here, the same value moves and stays.
  admin.run = run;
  await f.service.save(bot, { attention: { "watch/once": timer } });
  const deletes = () =>
    [...f.agentWrites(), ...f.ownerWrites].filter((written) =>
      written.tags?.some(([key, value]) => key === "op" && value === "delete"),
    ).length;
  const before = deletes();
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(deletes()).toBe(before);
  expect(f.service.find(bot)?.attention["watch/once"]).toBeDefined();
});

it("adopts another device's finished move over this device's stopped one, writing nothing", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  // The add lands, but the roster Find reads does not show the agent.
  const find = f.session.channels.findLabeled as ReturnType<typeof vi.fn>;
  const real = find.getMockImplementation() as (
    ...args: unknown[]
  ) => Promise<{ members: readonly string[] }[]>;
  find.mockImplementation(async (...args: unknown[]) =>
    (await real(...args)).map((channel) => ({
      ...channel,
      members: channel.members.filter((key) => key !== bot),
    })),
  );
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "The agent is not in its attention channel yet",
  );
  find.mockImplementation(real);
  // Another device finishes the move and someone edits there.
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Theirs.",
  });
  await f.seed("interest/theirs", { type: "interest", instructions: "Only." });
  const before = f.ownerWrites.length;
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(f.ownerWrites).toHaveLength(before);
  const moved = f.service.find(bot);
  expect(moved?.attentionStorage).toBe("relay");
  expect(moved?.attention["interest/default"]?.value).toMatchObject({
    instructions: "Theirs.",
  });
  expect(moved?.attention["interest/theirs"]).toBeDefined();
  expect(f.live()).toHaveLength(2);
});

it("gives a run here no claim on any record another device's move wrote, even of the same value", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  // Another device moved it first, with its own value.
  await f.seed("interest/default", {
    type: "interest",
    instructions: "Theirs.",
  });
  await f.seed("interest/same", { type: "interest", instructions: "Same." });
  f.members([viewer, bot]);
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
    different: ["interest/default"],
  });
  const moved = (
    f.service as unknown as {
      attentionMoved: Map<string, Record<string, string>>;
    }
  ).attentionMoved.get(bot);
  expect(moved).toEqual({});
});

it("a repeated move of an agent already moved leaves its channel's roster alone", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  const changes = f.changes();
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(f.changes()).toEqual(changes);
  expect(f.roster()).toContain(bot);
});

it("a first move creates the attention channel as its owner, without the agent", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  // No attention channel until this move creates one.
  const find = f.session.channels.findLabeled as ReturnType<typeof vi.fn>;
  const real = find.getMockImplementation() as (
    ...args: unknown[]
  ) => Promise<unknown[]>;
  let created: unknown;
  find.mockImplementation(async (...args: unknown[]) =>
    created ? real(...args) : [],
  );
  Object.assign(f.session, {
    channelCreation: {
      create: vi.fn(async (input: unknown) => {
        created = input;
      }),
    },
  });
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  expect(created).toEqual({
    name: "Attention",
    visibility: "private",
    labels: ["agent-attention", bot],
    system: true,
  });
  expect(f.service.find(bot)?.attentionStorage).toBe("relay");
});

it("moves no attention to a community whose sync limit can't hold a full set", async () => {
  const f = await relayAttentionSetup({
    maxEvents: 499,
    device: {
      "interest/default": {
        slug: "interest/default",
        value: { type: "interest", instructions: "Here." },
        modifiedAt: 1,
      },
    },
  });
  await expect(f.service.migrateAttention(bot)).rejects.toThrow(
    "This community can't store attention: its sync limit is under 500 records",
  );
  expect(f.ownerWrites).toHaveLength(0);
  expect(
    f.native?.publish.mock.calls.some(([, event]) => event.kind === 9007),
  ).toBe(false);
  expect(f.service.find(bot)?.attentionStorage).toBeUndefined();
});

it("shows why a relay agent's attention is not current", async () => {
  const f = await relayAttentionSetup({ synced: false });
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionProblem).toBe(
      "Loading from its community…",
    ),
  );
  f.sync();
  await vi.waitFor(() =>
    expect(f.service.find(bot)?.attentionProblem).toBeUndefined(),
  );
});

it("removes what the agent paid attention to there when it leaves, so adding it back starts over", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  await f.seed("interest/bad", {
    type: "interest",
    instructions: "",
  } as AttentionValue);
  const service = f.service as unknown as {
    bindingOf(agent: unknown): unknown;
    leaveAttention(
      binding: unknown,
      pubkey: string,
      signal: AbortSignal,
    ): Promise<void>;
  };
  const before = f.ownerWrites.length;
  await service.leaveAttention(
    service.bindingOf(f.service.find(bot)),
    bot,
    new AbortController().signal,
  );
  const ops = f.ownerWrites
    .slice(before)
    .map((event) => event.tags.find((t) => t[0] === "op")?.[1]);
  // Its readable record and the one it can't read, both removed.
  expect(ops).toEqual(["delete", "delete"]);
  expect(f.roster()).toEqual([viewer]);
});

it("takes the agent out of its channel first, so a Leave whose delete fails leaves nothing it reads", async () => {
  const f = await relayAttentionSetup({ device: deviceHere() });
  await expect(f.service.migrateAttention(bot)).resolves.toMatchObject({
    migrated: true,
  });
  await f.seed("interest/second", {
    type: "interest",
    instructions: "Second.",
  });
  const writer = f.session.configArtifactWriter as unknown as {
    publish: (event: RelayEvent, signal: AbortSignal) => Promise<unknown>;
  };
  const publish = writer.publish;
  let sent = 0;
  writer.publish = async (event, signal) => {
    sent += 1;
    if (sent === 2) throw new PublishRejected("refused", "blocked: not now");
    await publish(event, signal);
  };
  const service = f.service as unknown as {
    bindingOf(agent: unknown): unknown;
    leaveAttention(
      binding: unknown,
      pubkey: string,
      signal: AbortSignal,
    ): Promise<void>;
  };
  await expect(
    service.leaveAttention(
      service.bindingOf(f.service.find(bot)),
      bot,
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  expect(f.roster()).toEqual([viewer]);
  expect(f.live()).toHaveLength(1);
});
