import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventData } from "../../features/relay/events";
import { turnPrompt } from "../claude-code/prompt";
import { REQUEST_TIMEOUT_MS } from "./goose";
import { type FakeSession, fakeSpawn } from "./goose-testing";
import { standalonePrompt } from "./runtime";
import { GooseHistory, marked } from "./transcript";
import { readUsage, sessionUsage } from "./usage";

const agent = "c".repeat(64);
const other = "d".repeat(64);
const third = "e".repeat(64);
const start = 1_800_000_000;
const mention = {
  id: "1".repeat(64),
  pubkey: "a".repeat(64),
  kind: 9,
  created_at: start,
  content: "@Grok fix the build",
  tags: [["h", "chan"]],
  sig: "",
} as EventData;
const ask = (pubkey = agent) =>
  turnPrompt({
    agent: pubkey,
    event: mention,
    channel: { id: "chan", name: "general" },
    scope: "thread",
    context: [],
    total: 1,
  });
const user = (text: string, created = start, userVisible = true) => ({
  role: "user",
  created,
  content: [{ type: "text", text }],
  metadata: { userVisible },
});
const reply = (
  created: number,
  usage: Record<string, unknown>,
  requestedModel = "databricks-claude-sonnet-5-5",
) => ({
  role: "assistant",
  created,
  content: [{ type: "text", text: "Done." }],
  metadata: {
    userVisible: true,
    inference: { requestedModel, resolvedModel: `system.ai.${requestedModel}` },
    usage,
  },
});
// goose's input counts the cached prompt tokens too.
const tokens = (input: number, read: number, write: number, cost?: number) => ({
  inputTokens: input + read + write,
  outputTokens: 10,
  cacheReadTokens: read,
  cacheWriteTokens: write,
  ...(cost === undefined ? {} : { cost, costSource: "estimated" }),
});

/** A moment ago, settled: as goose dates a session that just changed. */
const recently = () => new Date(Date.now() - 10_000).toISOString();

it("observes each reply's tokens and goose's price", () => {
  const session = sessionUsage("s", [
    user(ask()),
    user("<turn-context>…</turn-context>", start, false),
    { ...reply(start + 1, tokens(4, 0, 100, 0.06)), id: "r1" },
    // An unpriced reply is left to be priced from its tokens.
    reply(start + 3600, tokens(1, 50, 0)),
    // Without the cache counts, the uncached input is unknown.
    reply(start + 3601, { inputTokens: 9, outputTokens: 3 }),
  ]);
  expect(session).toEqual({
    id: "s",
    channelId: "chan",
    root: mention.id,
    title: "@Grok fix the build",
    startedAt: start * 1000,
    lastAt: (start + 3601) * 1000,
    gaps: [],
    observations: [
      {
        requestId: "r1",
        at: (start + 1) * 1000,
        model: "databricks-claude-sonnet-5-5",
        tokens: { input: 4, output: 10, cacheRead: 0, cacheWrite: 100 },
        cost: { usd: 0.06, source: "estimated" },
      },
      {
        at: (start + 3600) * 1000,
        model: "databricks-claude-sonnet-5-5",
        tokens: { input: 1, output: 10, cacheRead: 50, cacheWrite: 0 },
      },
      {
        at: (start + 3601) * 1000,
        model: "databricks-claude-sonnet-5-5",
        tokens: { output: 3 },
      },
    ],
  });
  // Not a Buzz prompt: the person's own goose session.
  expect(sessionUsage("s", [user("hi"), reply(start, tokens(1, 0, 0))])).toBe(
    undefined,
  );
});

it("counts a watch's or timer's one-off session, which has no channel", () => {
  const session = sessionUsage("s", [
    user(standalonePrompt(agent, "Timer: daily\n\nReport ops in #ops.")),
    reply(start + 1, tokens(4, 0, 100, 0.06)),
  ]);
  expect(session).toMatchObject({
    id: "s",
    startedAt: start * 1000,
    lastAt: (start + 1) * 1000,
    observations: [{ cost: { usd: 0.06 } }],
  });
  expect(session).not.toHaveProperty("channelId");
});

it("titles a session by its first prompt without Buzz's turn mark", () => {
  const session = sessionUsage("s", [
    user(marked(ask(), "11111111-1111-4111-8111-111111111111")),
    reply(start + 1, tokens(1, 0, 0)),
  ]);
  expect(session).toMatchObject({
    channelId: "chan",
    root: mention.id,
    title: "@Grok fix the build",
  });
});

it("reads the agent's sessions in the folders its conversations were given too, each once", async () => {
  const saved = (sessionId: string, cwd: string): FakeSession => ({
    sessionId,
    title: `Grok · #general · ${sessionId}`,
    cwd,
    updatedAt: "2027-01-15T08:00:00Z",
    conversation: [user(ask()), reply(start + 1, tokens(1, 2, 3, 0.5))],
  });
  const fake = fakeSpawn({
    home: "/home/test",
    history: [
      saved("home", "/home/test/.buzz"),
      saved("there", "/repos/worktree"),
      saved("elsewhere", "/repos/other"),
    ],
  });
  const sessions = await readUsage(
    new GooseHistory(fake),
    agent,
    "~/.buzz",
    Date.parse("2026-06-01T00:00:00Z"),
    new AbortController().signal,
    // One of them is the workspace itself.
    ["/repos/worktree", "/home/test/.buzz"],
  );
  expect(sessions.map((session) => session.id).sort()).toEqual([
    "home",
    "there",
  ]);
  // The workspace's shared listing, and the agent's own of its folders.
  expect(fake.processes).toHaveLength(2);
});

it("exports a workspace's sessions once while several agents with folders read it", async () => {
  const saved = (sessionId: string, cwd: string, pubkey: string) => ({
    sessionId,
    title: `Grok · #general · ${sessionId}`,
    cwd,
    updatedAt: "2026-06-15T08:00:00Z",
    conversation: [user(ask(pubkey)), reply(start + 1, tokens(1, 2, 3, 0.5))],
  });
  const goose = fakeSpawn({
    home: "/home/test",
    history: [
      saved("mine", "/home/test/.buzz", agent),
      saved("theirs", "/home/test/.buzz", other),
      saved("my-folder", "/repos/mine", agent),
      saved("their-folder", "/repos/theirs", other),
    ],
  });
  const history = new GooseHistory(goose);
  const read = (pubkey: string, folders: readonly string[]) =>
    readUsage(
      history,
      pubkey,
      "~/.buzz",
      Date.parse("2026-06-01T00:00:00Z"),
      new AbortController().signal,
      folders,
    ).then((sessions) => sessions.map((session) => session.id).sort());
  // Some of them are given the workspace itself as a folder.
  expect(
    await Promise.all([
      read(agent, ["/repos/mine", "/home/test/.buzz"]),
      read(other, ["/repos/theirs"]),
      read(third, ["~/.buzz", "/home/test/.buzz"]),
    ]),
  ).toEqual([["mine", "my-folder"], ["their-folder", "theirs"], []]);
  // The workspace's shared listing, and one of each other folder: none of
  // the workspace again.
  expect(goose.geese).toHaveLength(3);
  const exported = goose.geese.flatMap((one) =>
    one.received
      .filter((message) => message.method === "_goose/unstable/session/export")
      .map((message) => (message.params as { sessionId: string }).sessionId),
  );
  expect(exported.sort()).toEqual([
    "mine",
    "my-folder",
    "their-folder",
    "theirs",
  ]);
});

it("reads the agent's sessions in its workspace through goose, every page", async () => {
  const saved = (
    sessionId: string,
    conversation: Record<string, unknown>[],
    updatedAt = "2027-01-15T08:00:00Z",
  ): FakeSession => ({
    sessionId,
    title: `Grok · #general · ${sessionId}`,
    cwd: "/home/test/.buzz",
    updatedAt,
    conversation,
  });
  const work = reply(start + 1, tokens(1, 2, 3, 0.5));
  const history = new GooseHistory(
    fakeSpawn({
      home: "/home/test",
      page: 2,
      history: [
        // Another agent's session that mentions this one.
        saved("theirs", [user(ask(other)), user(`Ask ${agent}`), work]),
        saved("old", [user(ask()), work], "2026-01-01T00:00:00Z"),
        // A session of the user's own.
        saved("own", [user("Tidy my notes"), work]),
        saved("mine", [user(ask()), work]),
        saved("once", [user(standalonePrompt(agent, "Timer: daily")), work]),
        saved("theirs-once", [
          user(standalonePrompt(other, "Timer: daily")),
          work,
        ]),
      ],
    }),
  );
  const sessions = await readUsage(
    history,
    agent,
    "~/.buzz",
    Date.parse("2026-06-01T00:00:00Z"),
    new AbortController().signal,
  );
  expect(sessions.map((session) => session.id).sort()).toEqual([
    "mine",
    "once",
  ]);
  expect(sessions[0]?.observations[0]).toMatchObject({
    tokens: { input: 1, cacheRead: 2, cacheWrite: 3 },
    cost: { usd: 0.5 },
  });
});

it("reads a workspace's sessions once for every agent, then only what goose updated", async () => {
  const exported = (goose: ReturnType<typeof fakeSpawn>, index: number) =>
    (goose.geese[index]?.received ?? [])
      .filter((message) => message.method === "_goose/unstable/session/export")
      .map((message) => (message.params as { sessionId: string }).sessionId);
  const saved = (
    sessionId: string,
    conversation: Record<string, unknown>[],
    updatedAt = "2026-06-15T08:00:00Z",
  ): FakeSession => ({
    sessionId,
    title: `Grok · #general · ${sessionId}`,
    cwd: "/home/test/.buzz",
    updatedAt,
    conversation,
  });
  const work = reply(start + 1, tokens(1, 2, 3, 0.5));
  const history: FakeSession[] = [
    saved("mine", [user(ask()), work]),
    saved("theirs", [user(ask(other)), work]),
    // Updated just now: goose may still save to it within the second.
    saved("busy", [user(ask()), work], new Date().toISOString()),
  ];
  const goose = fakeSpawn({ home: "/home/test", history });
  const gooseHistory = new GooseHistory(goose);
  const read = (pubkey: string) =>
    readUsage(
      gooseHistory,
      pubkey,
      "~/.buzz",
      Date.parse("2026-06-01T00:00:00Z"),
      new AbortController().signal,
    ).then((sessions) => sessions.map((session) => session.id).sort());
  expect(await Promise.all([read(agent), read(other)])).toEqual([
    ["busy", "mine"],
    ["theirs"],
  ]);
  expect(goose.geese).toHaveLength(1);
  expect(exported(goose, 0).sort()).toEqual(["busy", "mine", "theirs"]);

  // goose lists them again by their new messages, since the last listing.
  history[0] = saved(
    "mine",
    [user(ask()), work, reply(start + 2, tokens(1, 0, 0))],
    recently(),
  );
  history.push(saved("new", [user(ask()), work], recently()));
  // One goose deleted since stays counted, as a deleted transcript does.
  history.splice(1, 1);
  expect(await Promise.all([read(agent), read(other)])).toEqual([
    ["busy", "mine", "new"],
    ["theirs"],
  ]);
  expect(goose.geese).toHaveLength(2);
  expect(exported(goose, 1).sort()).toEqual(["busy", "mine", "new"]);
  const [mine] = (
    await readUsage(
      gooseHistory,
      agent,
      "~/.buzz",
      Date.parse("2026-06-01T00:00:00Z"),
      new AbortController().signal,
    )
  ).filter((session) => session.id === "mine");
  expect(mine?.observations).toHaveLength(2);
});

it("lists only back to the period, exports four at a time, and keeps settled sessions for the next start", async () => {
  const saved = (sessionId: string, lastMessageAt: string): FakeSession => ({
    sessionId,
    title: `Grok · #general · ${sessionId}`,
    cwd: "/home/test/.buzz",
    updatedAt: "2026-06-15T08:00:00Z",
    lastMessageAt,
    conversation: [user(ask()), reply(start + 1, tokens(1, 2, 3, 0.5))],
  });
  const history = [
    ...Array.from({ length: 8 }, (_, index) =>
      saved(`s${index}`, `2026-06-1${index}T08:00:00Z`),
    ),
    saved("old", "2026-05-01T08:00:00Z"),
    saved("older", "2026-04-01T08:00:00Z"),
  ];
  const entries = new Map<string, { stamp: string; value: unknown }>();
  const usage = {
    load: async <T>(_harness: string, prefix: string) =>
      new Map(
        [...entries]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, entry]) => [key, entry as { stamp: string; value: T }]),
      ),
    save: (_harness: string, key: string, stamp: string, value: unknown) => {
      entries.set(key, { stamp, value });
    },
  };
  const since = Date.parse("2026-06-01T00:00:00Z");
  const read = (goose: ReturnType<typeof fakeSpawn>) =>
    readUsage(
      new GooseHistory(goose),
      agent,
      "~/.buzz",
      since,
      new AbortController().signal,
      [],
      usage,
    );
  const requests = (goose: ReturnType<typeof fakeSpawn>, method: string) =>
    (goose.geese[0]?.received ?? []).filter(
      (message) => message.method === method,
    );
  const first = fakeSpawn({ home: "/home/test", history, page: 3 });
  expect(await read(first)).toHaveLength(8);
  // The third page ends before the period; the fourth is never asked for.
  expect(requests(first, "session/list")).toHaveLength(3);
  expect(requests(first, "_goose/unstable/session/export")).toHaveLength(8);
  expect(entries.size).toBe(8);
  // A new app start lists the whole period again, but exports nothing goose
  // has not updated.
  const second = fakeSpawn({ home: "/home/test", history, page: 3 });
  expect(await read(second)).toHaveLength(8);
  expect(requests(second, "session/list")).toHaveLength(3);
  expect(requests(second, "_goose/unstable/session/export")).toHaveLength(0);
});

describe("listing again", () => {
  const hours = (count: number) =>
    new Date(Date.now() - count * 3_600_000).toISOString();
  const saved = (
    sessionId: string,
    lastMessageAt: string,
    updatedAt = lastMessageAt,
    pubkey = agent,
  ): FakeSession => ({
    sessionId,
    title: `Grok · #general · ${sessionId}`,
    cwd: "/home/test/.buzz",
    updatedAt,
    lastMessageAt,
    conversation: [user(ask(pubkey)), reply(start + 1, tokens(1, 2, 3, 0.5))],
  });
  const old = ["2026-06-03", "2026-06-02", "2026-06-01"].map((day) =>
    saved(`old-${day}`, `${day}T12:00:00Z`),
  );
  const since = Date.parse("2026-05-01T00:00:00Z");
  const cacheOf = () => {
    const entries = new Map<string, { stamp: string; value: unknown }>();
    return {
      entries,
      load: async <T>(_harness: string, prefix: string) =>
        new Map(
          [...entries]
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, entry]) => [key, entry as { stamp: string; value: T }]),
        ),
      save: (_harness: string, key: string, stamp: string, value: unknown) => {
        entries.set(key, { stamp, value });
      },
    };
  };
  const read = (
    history: GooseHistory,
    usage?: ReturnType<typeof cacheOf>,
    from = since,
    pubkey = agent,
  ) =>
    readUsage(
      history,
      pubkey,
      "~/.buzz",
      from,
      new AbortController().signal,
      [],
      usage,
    ).then((sessions) => sessions.map((session) => session.id).sort());
  const sent = (
    goose: ReturnType<typeof fakeSpawn>,
    index: number,
    method: string,
  ) =>
    (goose.geese[index]?.received ?? [])
      .filter((message) => message.method === method)
      .map((message) => (message.params as { sessionId?: string }).sessionId);

  it("lists only back to the last message of a session goose may still be saving to", async () => {
    const goose = fakeSpawn({
      home: "/home/test",
      page: 1,
      history: [
        // Saved to just now, with a reply begun two hours ago.
        saved("busy", hours(2), new Date().toISOString()),
        saved("done", hours(3)),
        ...old,
      ],
    });
    const history = new GooseHistory(goose);
    expect(await read(history)).toEqual([
      "busy",
      "done",
      ...old.map(({ sessionId }) => sessionId).sort(),
    ]);
    expect(sent(goose, 0, "session/list")).toHaveLength(5);
    await read(history);
    // Back past busy's last message, then no further.
    expect(sent(goose, 1, "session/list")).toHaveLength(2);
    expect(sent(goose, 1, "_goose/unstable/session/export")).toEqual(["busy"]);
  });

  it("lists from the last listing's end when a shorter period starts after it", async () => {
    const history = [
      // Saved to just now, with a reply begun three days ago.
      saved("busy", hours(72), new Date().toISOString()),
      ...old,
    ];
    const goose = new GooseHistory(
      fakeSpawn({ home: "/home/test", page: 1, history }),
    );
    await read(goose);
    // Last messaged two days ago, after the listing's end.
    history.push(saved("late", hours(48)));
    await read(goose, undefined, Date.now() - 24 * 3_600_000);
    expect(await read(goose)).toContain("late");
  });

  it("lists the whole period again in a folder its conversations were given since", async () => {
    const goose = fakeSpawn({
      home: "/home/test",
      history: [
        { ...saved("here", "2026-06-02T12:00:00Z"), cwd: "/repos/here" },
        { ...saved("there", "2026-06-02T12:00:00Z"), cwd: "/repos/there" },
      ],
    });
    const history = new GooseHistory(goose);
    const read = (folders: string[]) =>
      readUsage(
        history,
        agent,
        "~/.buzz",
        since,
        new AbortController().signal,
        folders,
      ).then((sessions) => sessions.map((session) => session.id).sort());
    expect(await read(["/repos/here"])).toEqual(["here"]);
    expect(await read(["/repos/here", "/repos/there"])).toEqual([
      "here",
      "there",
    ]);
  });

  it("lists the whole period again a day after it last did", async () => {
    const history = [saved("new", hours(1)), ...old];
    const goose = fakeSpawn({ home: "/home/test", page: 1, history });
    const gooseHistory = new GooseHistory(goose);
    await read(gooseHistory);
    // Saved to just now, with only old messages, as a forked session is.
    history.push(saved("forked", hours(5), hours(0.01)));
    expect(await read(gooseHistory)).not.toContain("forked");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * 3_600_000 });
    try {
      expect(await read(gooseHistory)).toContain("forked");
      expect(sent(goose, 2, "session/list")).toHaveLength(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a whole listing that ends after a shorter read listed", async () => {
    const history = [saved("new", hours(1)), ...old];
    const goose = fakeSpawn({ home: "/home/test", page: 1, history });
    const gooseHistory = new GooseHistory(goose);
    const june = Date.parse("2026-06-02T00:00:00Z");
    await read(gooseHistory, undefined, june);
    // Each read waits after listing, until released.
    const listed = gooseHistory.workspace.bind(gooseHistory);
    const waiting = new Map<number, () => void>();
    let hold = true;
    gooseHistory.workspace = async (...args) => {
      const found = await listed(...args);
      if (hold)
        await new Promise<void>((resolve) => waiting.set(args[1], resolve));
      return found;
    };
    // A shorter read under way, then the whole period, as the Usage page
    // reads it, which starts its own read; the shorter one ends first.
    const shorter = read(gooseHistory, undefined, june);
    await vi.waitFor(() => expect(waiting.size).toBe(1));
    const whole = read(gooseHistory);
    await vi.waitFor(() => expect(waiting.has(since)).toBe(true));
    for (const [from, release] of waiting) if (from !== since) release();
    await shorter;
    waiting.get(since)?.();
    expect(await whole).toHaveLength(4);
    hold = false;
    await read(gooseHistory);
    expect(sent(goose, 3, "session/list")).toHaveLength(1);
  });
});

it("keeps each community's sessions in its own cache, under a key no child workspace shares", async () => {
  const cacheOf = () => {
    const entries = new Map<string, { stamp: string; value: unknown }>();
    return {
      entries,
      load: async <T>(_harness: string, prefix: string) =>
        new Map(
          [...entries]
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, entry]) => [key, entry as { stamp: string; value: T }]),
        ),
      save: (_harness: string, key: string, stamp: string, value: unknown) => {
        entries.set(key, { stamp, value });
      },
    };
  };
  const saved = (sessionId: string, pubkey: string): FakeSession => ({
    sessionId,
    title: `Grok · #general · ${sessionId}`,
    cwd: "/home/test/.buzz",
    updatedAt: "2026-06-15T08:00:00Z",
    conversation: [user(ask(pubkey)), reply(start + 1, tokens(1, 2, 3, 0.5))],
  });
  const goose = fakeSpawn({
    home: "/home/test",
    history: [saved("mine", agent), saved("theirs", other)],
  });
  const history = new GooseHistory(goose);
  const since = Date.parse("2026-06-01T00:00:00Z");
  const ours = cacheOf();
  const theirs = cacheOf();
  // A child workspace's session, saved before, is not the parent's.
  ours.entries.set(`${JSON.stringify("~/.buzz/sub")}/child`, {
    stamp: String(Date.parse("2026-06-15T08:00:00Z")),
    value: { owner: agent, session: { id: "child", lastAt: since + 1 } },
  });
  const read = (pubkey: string, usage?: ReturnType<typeof cacheOf>) =>
    readUsage(
      history,
      pubkey,
      "~/.buzz",
      since,
      new AbortController().signal,
      [],
      usage,
    );
  // A read without a cache first does not stop a later one restoring.
  await read(agent);
  const load = vi.spyOn(ours, "load");
  await Promise.all([read(agent, ours), read(other, theirs)]);
  expect(load).toHaveBeenCalledWith("goose", `${JSON.stringify("~/.buzz")}/`);
  expect((await read(agent, ours)).map((session) => session.id)).toEqual([
    "mine",
  ]);
  expect([...theirs.entries.keys()]).toEqual([
    `${JSON.stringify("~/.buzz")}/theirs`,
  ]);
});

it("restores once for agents read together after a restart, exporting and saving nothing again", async () => {
  const saved = (sessionId: string, pubkey: string): FakeSession => ({
    sessionId,
    title: `Grok · #general · ${sessionId}`,
    cwd: "/home/test/.buzz",
    updatedAt: "2026-06-15T08:00:00Z",
    conversation: [user(ask(pubkey)), reply(start + 1, tokens(1, 2, 3, 0.5))],
  });
  const history = [saved("mine", agent), saved("theirs", other)];
  const entries = new Map<string, { stamp: string; value: unknown }>();
  const usage = {
    // As IndexedDB answers: later.
    load: async <T>(_harness: string, prefix: string) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Map(
        [...entries]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, entry]) => [key, entry as { stamp: string; value: T }]),
      );
    },
    save: vi.fn(
      (_harness: string, key: string, stamp: string, value: unknown) => {
        entries.set(key, { stamp, value });
      },
    ),
  };
  const since = Date.parse("2026-06-01T00:00:00Z");
  const run = (goose: ReturnType<typeof fakeSpawn>) => {
    const gooseHistory = new GooseHistory(goose);
    const read = (pubkey: string) =>
      readUsage(
        gooseHistory,
        pubkey,
        "~/.buzz",
        since,
        new AbortController().signal,
        [],
        usage,
      );
    return Promise.all([read(agent), read(other)]);
  };
  await run(fakeSpawn({ home: "/home/test", history }));
  usage.save.mockClear();
  const restarted = fakeSpawn({ home: "/home/test", history });
  const [mine, theirs] = await run(restarted);
  expect(
    (restarted.geese[0]?.received ?? []).filter(
      (message) => message.method === "_goose/unstable/session/export",
    ),
  ).toHaveLength(0);
  expect(usage.save).not.toHaveBeenCalled();
  expect(mine.map((session) => session.id)).toEqual(["mine"]);
  expect(theirs.map((session) => session.id)).toEqual(["theirs"]);
});

it("keeps another agent's session as a marker without its usage, read again once its agent joins", async () => {
  const saved = (sessionId: string, pubkey: string): FakeSession => ({
    sessionId,
    title: `Grok · #general · ${sessionId}`,
    cwd: "/home/test/.buzz",
    updatedAt: "2026-06-15T08:00:00Z",
    conversation: [user(ask(pubkey)), reply(start + 1, tokens(1, 2, 3, 0.5))],
  });
  const history = [saved("mine", agent), saved("theirs", other)];
  const entries = new Map<string, { stamp: string; value: unknown }>();
  const usage = {
    load: async <T>(_harness: string, prefix: string) =>
      new Map(
        [...entries]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, entry]) => [key, entry as { stamp: string; value: T }]),
      ),
    save: (_harness: string, key: string, stamp: string, value: unknown) => {
      entries.set(key, { stamp, value });
    },
  };
  const since = Date.parse("2026-06-01T00:00:00Z");
  const exports = (goose: ReturnType<typeof fakeSpawn>) =>
    (goose.geese[0]?.received ?? []).filter(
      (message) => message.method === "_goose/unstable/session/export",
    ).length;
  const run = async (pubkey: string) => {
    const goose = fakeSpawn({ home: "/home/test", history });
    const sessions = await readUsage(
      new GooseHistory(goose),
      pubkey,
      "~/.buzz",
      since,
      new AbortController().signal,
      [],
      usage,
    );
    return { goose, ids: sessions.map((session) => session.id) };
  };
  await run(agent);
  expect(entries.get(`${JSON.stringify("~/.buzz")}/theirs`)?.value).toEqual({
    owner: other,
    marker: true,
  });
  // After a restart, the unchanged marker is not exported again.
  expect(exports((await run(agent)).goose)).toBe(0);
  // Its agent joining this community reads it.
  const joined = await run(other);
  expect(joined.ids).toEqual(["theirs"]);
  expect(exports(joined.goose)).toBe(1);
});

describe("markers of another community's agents", () => {
  const saved = (sessionId: string, pubkey: string): FakeSession => ({
    sessionId,
    title: `Grok · #general · ${sessionId}`,
    cwd: "/home/test/.buzz",
    updatedAt: "2026-06-15T08:00:00Z",
    conversation: [user(ask(pubkey)), reply(start + 1, tokens(1, 2, 3, 0.5))],
  });
  const cacheOf = () => {
    const entries = new Map<string, { stamp: string; value: unknown }>();
    return {
      entries,
      load: async <T>(_harness: string, prefix: string) =>
        new Map(
          [...entries]
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, entry]) => [key, entry as { stamp: string; value: T }]),
        ),
      save: (_harness: string, key: string, stamp: string, value: unknown) => {
        entries.set(key, { stamp, value });
      },
    };
  };
  const since = Date.parse("2026-06-01T00:00:00Z");
  const read = (
    history: GooseHistory,
    pubkey: string,
    usage: ReturnType<typeof cacheOf>,
  ) =>
    readUsage(
      history,
      pubkey,
      "~/.buzz",
      since,
      new AbortController().signal,
      [],
      usage,
    ).then((sessions) => sessions.map((session) => session.id));
  const history = [saved("mine", agent), saved("theirs", other)];

  it("reads an agent's marked session when it joins a read already under way", async () => {
    const usage = cacheOf();
    await read(
      new GooseHistory(fakeSpawn({ home: "/home/test", history })),
      agent,
      usage,
    );
    const restarted = new GooseHistory(
      fakeSpawn({ home: "/home/test", history }),
    );
    // The first read has passed theirs over, and holds before it ends.
    const listed = restarted.workspace.bind(restarted);
    let release = () => {};
    let held = false;
    restarted.workspace = async (...args) => {
      const found = await listed(...args);
      if (!held) {
        held = true;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return found;
    };
    const mine = read(restarted, agent, usage);
    await vi.waitFor(() => expect(held).toBe(true));
    const theirs = read(restarted, other, usage);
    await Promise.resolve();
    release();
    expect(await theirs).toEqual(["theirs"]);
    expect(await mine).toEqual(["mine"]);
  });

  it("saves nothing into a community's cache cleared since it read", async () => {
    const ours = cacheOf();
    const theirs = cacheOf();
    const sessions = [...history];
    const goose = new GooseHistory(
      fakeSpawn({ home: "/home/test", history: sessions }),
    );
    await read(goose, agent, ours);
    // As Clear cache or leaving the community empties it.
    ours.entries.clear();
    sessions.push({ ...saved("new", other), updatedAt: recently() });
    expect(await read(goose, other, theirs)).toEqual(["theirs", "new"]);
    expect(ours.entries.size).toBe(0);
  });

  it("saves nothing read before a purge into the cache made after it", async () => {
    const goose = new GooseHistory(fakeSpawn({ home: "/home/test", history }));
    await read(goose, agent, cacheOf());
    // As Usage reopened after Clear cache, its sessions still in memory.
    const cleared = { ...cacheOf(), purged: true };
    expect(await read(goose, agent, cleared)).toEqual(["mine"]);
    expect(cleared.entries.size).toBe(0);
  });

  it("restores a community's full session over another's marker", async () => {
    const ours = cacheOf();
    const theirs = cacheOf();
    const first = new GooseHistory(fakeSpawn({ home: "/home/test", history }));
    await read(first, agent, ours);
    await read(first, other, theirs);
    // Goose has since deleted their session.
    const restarted = new GooseHistory(
      fakeSpawn({ home: "/home/test", history: [saved("mine", agent)] }),
    );
    await read(restarted, agent, ours);
    expect(await read(restarted, other, theirs)).toEqual(["theirs"]);
  });

  it("exports a session again when another's marker is newer than the full one", async () => {
    const ours = cacheOf();
    const theirs = cacheOf();
    const sessions = [...history];
    await read(
      new GooseHistory(fakeSpawn({ home: "/home/test", history: sessions })),
      other,
      theirs,
    );
    // Their session grew after their community saved it, before ours did.
    sessions[1] = {
      ...saved("theirs", other),
      updatedAt: "2026-06-16T08:00:00Z",
      conversation: [
        user(ask(other)),
        reply(start + 1, tokens(1, 2, 3, 0.5)),
        reply(start + 2, tokens(4, 5, 6, 0.5)),
      ],
    };
    await read(
      new GooseHistory(fakeSpawn({ home: "/home/test", history: sessions })),
      agent,
      ours,
    );
    const restarted = new GooseHistory(
      fakeSpawn({ home: "/home/test", history: sessions }),
    );
    await read(restarted, agent, ours);
    const [session] = await readUsage(
      restarted,
      other,
      "~/.buzz",
      since,
      new AbortController().signal,
      [],
      theirs,
    );
    expect(session?.observations).toHaveLength(2);
  });
});

it("stops goose when a read is cancelled while an export is pending", async () => {
  const export_ = "_goose/unstable/session/export";
  const goose = fakeSpawn({
    home: "/home/test",
    history: [
      {
        sessionId: "mine",
        title: "Grok · #general · mine",
        cwd: "/home/test/.buzz",
        updatedAt: "2027-01-15T08:00:00Z",
        conversation: [user(ask()), reply(start + 1, tokens(1, 2, 3, 0.5))],
      },
    ],
    silent: [export_],
  });
  const controller = new AbortController();
  const reading = readUsage(
    new GooseHistory(goose),
    agent,
    "~/.buzz",
    Date.parse("2026-06-01T00:00:00Z"),
    controller.signal,
  );
  await vi.waitFor(() =>
    expect(
      goose.geese[0]?.received.some((message) => message.method === export_),
    ).toBe(true),
  );
  controller.abort(new Error("left the page"));
  await expect(reading).rejects.toThrow("left the page");
  expect(goose.geese[0]?.killed).toBe(true);
});

it("reads anew when a read starts as every earlier one is cancelled", async () => {
  const history = new GooseHistory(
    fakeSpawn({
      home: "/home/test",
      history: [
        {
          sessionId: "mine",
          title: "Grok · #general · mine",
          cwd: "/home/test/.buzz",
          updatedAt: "2026-06-15T08:00:00Z",
          conversation: [user(ask()), reply(start + 1, tokens(1, 2, 3, 0.5))],
        },
      ],
    }),
  );
  const read = (signal: AbortSignal) =>
    readUsage(
      history,
      agent,
      "~/.buzz",
      Date.parse("2026-06-01T00:00:00Z"),
      signal,
    );
  // As a page that mounts twice cancels its first reads and reads again.
  const first = new AbortController();
  const cancelled = read(first.signal);
  first.abort(new Error("left the page"));
  const again = read(new AbortController().signal);
  await expect(cancelled).rejects.toThrow("left the page");
  expect((await again).map((session) => session.id)).toEqual(["mine"]);
});

afterEach(() => {
  vi.useRealTimers();
});

it.each(["session/list", "_goose/unstable/session/export"])(
  "stops a goose that does not answer %s, and fails the read",
  async (method) => {
    vi.useFakeTimers();
    const goose = fakeSpawn({
      home: "/home/test",
      history: [
        {
          sessionId: "mine",
          title: "Grok · #general · mine",
          cwd: "/home/test/.buzz",
          updatedAt: "2027-01-15T08:00:00Z",
          conversation: [user(ask()), reply(start + 1, tokens(1, 2, 3, 0.5))],
        },
      ],
      silent: [method],
    });
    const reading = readUsage(
      new GooseHistory(goose),
      agent,
      "~/.buzz",
      Date.parse("2026-06-01T00:00:00Z"),
      new AbortController().signal,
    );
    const failed = expect(reading).rejects.toThrow(
      `goose did not answer ${method} in 60s`,
    );
    await vi.waitFor(() =>
      expect(
        goose.geese[0]?.received.some((message) => message.method === method),
      ).toBe(true),
    );
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    await failed;
    expect(goose.geese[0]?.killed).toBe(true);
  },
);

it("counts a community lifetime first opened by an unaddressed wake", () => {
  const session = sessionUsage("wake", [
    user(
      `<context>\nScope: standalone\nSession scope: community\nAgent: ${agent}\n</context>\ncheck`,
    ),
    reply(start + 1, tokens(3, 0, 0)),
  ]);
  expect(session?.observations).toHaveLength(1);
  expect(session?.channelId).toBeUndefined();
});
