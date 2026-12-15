import { assignConversationFolder } from "../../features/agents/conversation-folders";
import type { SectionChoices } from "../../features/agent-harness/sections/choices";
// ACP agents' turns, end to end against a fake plain-ACP harness.
import { describe, expect, it, vi } from "vitest";
import { modelCache, picks } from "./models";
import type { AddedTool } from "../../buzz-mcp/session-tools";
import { actualTurnNotes } from "../../features/agents/mention-context";
import type { Delivery } from "../../features/agents/service";
import type { Host } from "../../features/host/service";
import type { RelayData } from "../../features/relay/service";
import { flush } from "../goose/goose-testing";
import { fakeHarness } from "./acp-testing";
import { approve, type Config, DEFAULT_CONFIG } from "./config";
import manifest from "./manifest.json";
import { AcpRuntime } from "./runtime";
import { pubkeyOf } from "../../features/agents/membership";
import { type AgentReads, ownerReads } from "../../features/agents/reads";
import { localOwed, localSessions } from "./sessions";
import { localStore, type AgentStore } from "../../features/agents/store";
import type { RelayEvent } from "../../features/relay/events";
import { mcpFailureNote, mcpFailures } from "../../features/agents/mcp-servers";

vi.mock("../../features/agents/mcp-servers", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../features/agents/mcp-servers")
  >()),
  // The value of `docs`'s TOKEN, in slot 00…a1.
  mcpValues: async () => ({ BUZZMCP_00000000000000A1_544F4B454E: "t0ken" }),
  // Saving the agent's values bumps it.
  mcpGeneration: () => mcpGeneration.value,
}));
const mcpGeneration = vi.hoisted(() => ({ value: 0 }));

const appClient = vi.hoisted(() => vi.fn());
vi.mock("../../buzz-mcp/app-client", async (actual) => {
  const real = await actual<typeof import("../../buzz-mcp/app-client")>();
  return {
    ...real,
    appClient: appClient.mockImplementation(real.appClient),
  };
});

const self = "c".repeat(64);
const alice = "a".repeat(64);
const mallory = "b".repeat(64);
const channel = "chan-1";
const INSTRUCTIONS = "Always answer in haiku.";

/** A host that grants only what the manifest declares, as the native host
 * does, so the runtime can't rely on an undeclared grant. */
function declared(fake: ReturnType<typeof fakeHarness>): Host {
  const { processes, files } = manifest.host as {
    processes: { id: string }[];
    files?: boolean;
  };
  const refuse = async () => {
    throw new Error("Files are not declared");
  };
  return {
    spawn: (id: string, ...rest: unknown[]) => {
      if (!processes.some((process) => process.id === id))
        throw new Error(`Process ${id} is not declared`);
      return (fake.spawn as (...args: unknown[]) => unknown)(id, ...rest);
    },
    serveMcp: fake.serve,
    resolveDirectory: files ? async (path: string) => path : refuse,
    readFile: files ? async () => new Uint8Array() : refuse,
  } as unknown as Host;
}

const FAILED = "⚠️ I couldn't finish that. Details are in my activity.";

const message = (id: string, content: string, pubkey = alice): RelayEvent =>
  ({
    id: id.repeat(64).slice(0, 64),
    pubkey,
    kind: 9,
    created_at: 100 + Number(id),
    content,
    tags: [
      ["h", channel],
      ["p", self],
    ],
    sig: "",
  }) as RelayEvent;

const confirmed = (value: Partial<Config> = {}) =>
  approve({
    ...DEFAULT_CONFIG,
    preset: "opencode",
    command: "opencode",
    args: ["acp"],
    instructions: INSTRUCTIONS,
    ...value,
  });

/** A runtime for one of Alice's agents in `channel`, on a fake harness. */
function setup(
  options: Parameters<typeof fakeHarness>[0] = {},
  {
    core = async () => null,
    added = () => [],
    read = async (_filters: { ids?: string[] }[]) => [] as RelayEvent[],
    solo = false,
    dm = false,
    listing = false,
    canvas,
    storage = memoryStorage(),
    agentStore = localStore(storage),
    workflowAuthority = "workflow-authority",
    gone = [],
    viewer = alice,
    ownListing,
  }: {
    /** Who the community session is signed in as. */
    viewer?: string;
    /** The memory of the agent connected as itself, through its own reads. */
    ownListing?: AgentReads["memoryListing"];
    /** Folders that no longer exist. */
    gone?: readonly string[];
    /** Agent storage, which desktop keeps apart from `storage`. */
    agentStore?: AgentStore;
    /** The community's relay workflow key. */
    workflowAuthority?: string;
    /** Where saved conversations and models are kept. */
    storage?: Storage;
    solo?: boolean;
    dm?: boolean;
    /** Its channel list is still loading, until `listed()`. */
    listing?: boolean;
    /** The channel's Canvas. */
    canvas?: string;
    core?: () => Promise<string | null | undefined>;
    added?: () => readonly AddedTool[];
    read?: (filters: { ids?: string[] }[]) => Promise<RelayEvent[]>;
  } = {},
) {
  const fake = fakeHarness(options);
  const host = declared(fake);
  const resolve = host.resolveDirectory;
  // Each folder asked for, and whether it may be created.
  const resolved: { path: string; create: boolean | undefined }[] = [];
  host.resolveDirectory = async (path, options) => {
    resolved.push({ path, create: options?.create });
    if (gone.includes(path)) throw new Error(`Could not find ${path}`);
    return resolve?.(path, options) ?? path;
  };
  let loading = listing;
  const listeners = new Set<() => void>();
  const session = {
    read: vi.fn(read),
    channels: {
      subscribeList: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      list: () => ({
        ...(loading ? { status: "loading" } : {}),
        channels: loading
          ? []
          : [
              {
                id: channel,
                name: "general",
                channelType: solo ? "solo" : dm ? "dm" : "stream",
                members: [],
              },
            ],
      }),
    },
    relayAuthor: "relay-author",
    workflowAuthority,
    channelWrites: { startingCanvas: () => undefined },
    canvas: {
      available: canvas !== undefined,
      read: vi.fn(async () =>
        canvas === undefined
          ? null
          : {
              pubkey: alice,
              kind: 40100,
              created_at: 1,
              tags: [],
              content: canvas,
            },
      ),
    },
    names: { resolve: (pubkey: string) => (pubkey === alice ? "Alice" : "") },
    profiles: { ensure: vi.fn(async () => {}), snapshot: () => new Map() },
    agentMemories: { read: vi.fn(async () => ({ entries: [] })) },
    mePlacement: {
      snapshot: () => ({ status: "ready" }),
      refresh: vi.fn(async () => {}),
      has: () => false,
    },
  };
  const relay = {
    snapshot: () => ({
      status: "ready",
      session,
      viewer,
      origin: "https://acp.example",
      scope: `https://acp.example:${viewer}`,
    }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as RelayData;
  const listed = () => {
    loading = false;
    for (const listener of [...listeners]) listener();
  };
  // Another community of the same identity: its own session, with its own memory.
  const awaySession = {
    ...session,
    agentMemories: { read: vi.fn(async () => ({ entries: [] })) },
  };
  const awayRelay = {
    snapshot: () => ({
      status: "ready",
      session: awaySession,
      viewer: alice,
      origin: "https://away.example",
      scope: `https://away.example:${alice}`,
    }),
    subscribe: () => () => {},
  } as unknown as RelayData;
  const cache = modelCache(storage);
  const runtime = new AcpRuntime(
    host,
    (key) => (key === self ? relay : awayRelay),
    core,
    added,
    cache,
    storage,
    agentStore,
    (key) => {
      const reads = ownListing && ownerReads(relay, pubkeyOf(key));
      return reads && { ...reads, memoryListing: ownListing };
    },
  );
  const published: { content: string; tags: string[][] }[] = [];
  const agent = {
    key: self,
    pubkey: self,
    name: "Opal",
    owner: alice,
    relay: "wss://acp.example",
    type: "buzz.acp/acp",
    publish: vi.fn(async (template: (typeof published)[number]) => {
      published.push(template);
      return { ...message("9", template.content), ...template };
    }),
    query: vi.fn(async () => [] as RelayEvent[]),
  };
  const workingUntil = vi.fn((_done: Promise<unknown>) => undefined);
  const deliver = (
    event: RelayEvent,
    config: Config,
    signal = new AbortController().signal,
    extra: Partial<Delivery> = {},
  ) => {
    const ignored = vi.fn();
    const run = runtime.run({
      trigger: { type: "mention", event },
      channelId: channel,
      agent,
      config,
      signal,
      workingUntil,
      ignored,
      ...extra,
    } as unknown as Delivery);
    return { run, ignored };
  };
  const sync = (config: Config) =>
    runtime.sync([
      { ...agent, config } as unknown as Parameters<
        AcpRuntime["sync"]
      >[0][number],
    ]);
  return {
    fake,
    runtime,
    session,
    resolved,
    awaySession,
    listed,
    deliver,
    sync,
    published,
    workingUntil,
    cache,
    storage,
    agent,
  };
}

/** A `Storage` that lives only as long as the test. */
function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (i) => [...items.keys()][i] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, value),
  };
}

/** Resolves once a turn has settled and its report step has finished. */
async function reported(
  runtime: { subscribe(listener: () => void): () => void },
  workingUntil: { mock: { calls: unknown[][] } },
) {
  await vi.waitFor(() => expect(workingUntil.mock.calls).toHaveLength(1));
  await workingUntil.mock.calls[0]?.[0];
  // Subscribed before the report step's continuation runs; that step ends by
  // notifying, after any post it makes.
  await new Promise<void>((resolve) => {
    const stop = runtime.subscribe(() => {
      stop();
      resolve();
    });
  });
}

describe("AcpRuntime", () => {
  it("runs an owner's mention in the confirmed harness, with Buzz tools over HTTP MCP", async () => {
    const config = await confirmed();
    const { fake, deliver, sync } = setup();
    sync(config);
    await deliver(message("1", "@Opal hello"), config).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    const [harness] = fake.harnesses;
    expect(harness?.options.args).toEqual(["opencode", "acp"]);
    const [opened] = harness?.opened ?? [];
    expect(opened?.mcpServers).toEqual([
      expect.objectContaining({ type: "http", name: "buzz" }),
    ]);
    // No extension `_meta`, and no standard prompt it didn't advertise.
    expect(opened).not.toHaveProperty("_meta");
    expect(opened).not.toHaveProperty("systemPrompt");
    const sessionId = harness?.turns[0]?.sessionId ?? "";
    const listed = await harness?.mcp(sessionId, "tools/list");
    const result = listed?.result as { tools?: { name: string }[] } | undefined;
    expect(result?.tools?.map((tool) => tool.name)).toContain("send");
    // Buzz tools act with the relay session's authorities, as Goose's do.
    expect(appClient).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        relayAuthor: "relay-author",
        signingAuthority: "workflow-authority",
      }),
    );
  });

  it("runs a turn on a session signed in as the agent itself", async () => {
    const config = await confirmed();
    const { fake, deliver, sync } = setup({}, { viewer: self });
    sync(config);
    await deliver(message("1", "@Opal hello"), config).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
  });

  it("reads an agent's memory through its own reads when it is signed in as itself", async () => {
    const config = await confirmed();
    const ownListing = vi.fn(async () => ({ entries: [], partial: false }));
    const { fake, deliver, sync, session } = setup(
      { hold: true },
      { viewer: self, ownListing },
    );
    sync(config);
    await deliver(message("1", "@Opal hello"), config).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    const [harness] = fake.harnesses;
    await harness?.mcp(harness.turns[0]?.sessionId ?? "", "tools/call", {
      name: "mem_get",
      arguments: { slug: "notes" },
    });
    expect(ownListing).toHaveBeenCalled();
    expect(session.agentMemories.read).not.toHaveBeenCalled();
  });

  it("keeps each community membership's handle for its own sessions' tools", async () => {
    const config = await confirmed();
    // Both turns run through the tool calls: a call after its turn is refused.
    const { fake, deliver, sync, session, awaySession } = setup({ hold: true });
    sync(config);
    await deliver(message("1", "@Opal hello"), config).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    const [home] = fake.harnesses;
    const homeSession = home?.turns[0]?.sessionId ?? "";
    // The same identity, delivered to in another community it belongs to.
    const away = {
      key: `${self}@away.example`,
      pubkey: self,
      owner: alice,
      relay: "wss://away.example",
    };
    await deliver(message("2", "@Opal over here"), config, undefined, {
      agent: away,
    } as Partial<Delivery>).run;
    await home?.mcp(homeSession, "tools/call", {
      name: "mem_get",
      arguments: { slug: "notes" },
    });
    // The read goes to the home community, never the other one.
    expect(session.agentMemories.read).toHaveBeenCalledTimes(1);
    expect(awaySession.agentMemories.read).not.toHaveBeenCalled();
    expect(appClient).toHaveBeenLastCalledWith(
      expect.objectContaining({ key: self }),
      expect.anything(),
    );
    expect(appClient).not.toHaveBeenLastCalledWith(away, expect.anything());
    // And the other membership's session reads only its own community.
    await vi.waitFor(() => expect(fake.harnesses[1]?.turns).toHaveLength(1));
    const awayHarness = fake.harnesses[1];
    await awayHarness?.mcp(
      awayHarness.turns[0]?.sessionId ?? "",
      "tools/call",
      {
        name: "mem_get",
        arguments: { slug: "notes" },
      },
    );
    expect(awaySession.agentMemories.read).toHaveBeenCalledTimes(1);
    expect(session.agentMemories.read).toHaveBeenCalledTimes(1);
    // Each prompt's context names the membership it was delivered to.
    const named = (text = "") => /^Agent: (.*)$/m.exec(text)?.[1];
    expect(named(home?.turns[0]?.text)).toBe(self);
    expect(named(awayHarness?.turns[0]?.text)).toBe(away.key);
    home?.turns[0]?.finish();
    awayHarness?.turns[0]?.finish();
  });

  it("refuses a Buzz tool call that arrives after its turn ended", async () => {
    const config = await confirmed();
    const { fake, runtime, deliver, sync, session, workingUntil } = setup();
    sync(config);
    await deliver(message("1", "@Opal hello"), config).run;
    await reported(runtime, workingUntil);
    const [harness] = fake.harnesses;
    const late = await harness?.mcp(
      harness.turns[0]?.sessionId ?? "",
      "tools/call",
      { name: "mem_get", arguments: { slug: "notes" } },
    );
    expect(JSON.stringify(late)).toMatch(/error/i);
    expect(session.agentMemories.read).not.toHaveBeenCalled();
  });

  it("refuses a read's result once Stop overtakes it", async () => {
    const config = await confirmed();
    const { fake, deliver, sync, session } = setup({ hold: true });
    let answer!: (memories: { entries: [] }) => void;
    session.agentMemories.read.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve)),
    );
    sync(config);
    const interruptible = vi.fn<NonNullable<Delivery["interruptible"]>>();
    await deliver(message("1", "@Opal hi"), config, undefined, {
      interruptible,
    }).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    const [harness] = fake.harnesses;
    const call = harness?.mcp(harness.turns[0]?.sessionId ?? "", "tools/call", {
      name: "mem_get",
      arguments: { slug: "notes" },
    });
    await vi.waitFor(() =>
      expect(session.agentMemories.read).toHaveBeenCalledTimes(1),
    );
    await interruptible.mock.calls[0]?.[0]();
    answer({ entries: [] });
    expect(JSON.stringify(await call)).toMatch(/turn has ended/i);
    harness?.turns[0]?.finish("cancelled");
  });

  it("hands a Solo chat's Canvas to each turn, and a shared channel's to none", async () => {
    const config = await confirmed();
    for (const solo of [true, false]) {
      const { fake, deliver, sync } = setup(
        {},
        { solo, canvas: "Use tokens." },
      );
      sync(config);
      await deliver(message("1", "@Opal hello"), config).run;
      await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
      const text = fake.harnesses[0]?.turns[0]?.text ?? "";
      if (solo) {
        expect(text).toContain("<workspace-canvas>");
        expect(text).toContain("Use tokens.");
      } else expect(text).not.toContain("Use tokens.");
    }
  });

  it("leads only a new session's first prompt with the instructions", async () => {
    const config = await confirmed();
    const { fake, deliver, sync } = setup();
    sync(config);
    const first = message("1", "@Opal one");
    await deliver(first, config).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    await flush(50);
    const reply = message("2", "@Opal two");
    reply.tags.push(["e", first.id, "", "reply"]);
    await deliver(reply, config).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(2));
    const [one, two] = fake.harnesses[0]?.turns ?? [];
    expect(one?.text).toContain(INSTRUCTIONS);
    expect(one?.text).toContain("@Opal one");
    expect(two?.sessionId).toBe(one?.sessionId);
    expect(two?.text).toContain("@Opal two");
    expect(two?.text).not.toContain(INSTRUCTIONS);
  });

  it("tells each session what it is: a thread, a whole conversation or a standalone run", async () => {
    const capabilities = {
      mcpCapabilities: { http: true },
      sessionCapabilities: { systemPrompt: {} },
    };
    const promptOf = (opened: Record<string, unknown> | undefined) =>
      (opened?.systemPrompt as { content: { text: string }[] } | undefined)
        ?.content[0]?.text ?? "";
    const config = await confirmed();
    // A thread in a channel.
    const thread = setup({ capabilities });
    thread.sync(config);
    await thread.deliver(message("1", "@Opal hello"), config).run;
    await vi.waitFor(() =>
      expect(thread.fake.harnesses[0]?.opened).toHaveLength(1),
    );
    expect(promptOf(thread.fake.harnesses[0]?.opened[0])).toContain(
      "This session is one thread",
    );
    // A Solo chat, one whole conversation.
    const solo = setup({ capabilities }, { solo: true });
    solo.sync(config);
    await solo.deliver(message("1", "@Opal hello"), config).run;
    await vi.waitFor(() =>
      expect(solo.fake.harnesses[0]?.opened).toHaveLength(1),
    );
    expect(promptOf(solo.fake.harnesses[0]?.opened[0])).toContain(
      "This session is one whole conversation",
    );
    // A thread in a DM, which is one whole conversation too.
    const dm = setup({ capabilities }, { dm: true });
    dm.sync(config);
    const reply = message("2", "@Opal hello");
    reply.tags.push(["e", "1".repeat(64), "", "root"]);
    await dm.deliver(reply, config).run;
    await vi.waitFor(() =>
      expect(dm.fake.harnesses[0]?.opened).toHaveLength(1),
    );
    expect(promptOf(dm.fake.harnesses[0]?.opened[0])).toContain(
      "This session is one whole conversation",
    );
    // A timer's run, which joins none.
    const timer = setup({ capabilities });
    timer.sync(config);
    const done = timer.runtime.runOnce({
      delivery: {
        agent: {
          key: self,
          pubkey: self,
          name: "Opal",
          owner: alice,
          relay: "wss://acp.example",
        },
        config,
      } as unknown as Delivery,
      key: "timer",
      signal: new AbortController().signal,
      prompt: async () => "wake",
    });
    await vi.waitFor(() =>
      expect(timer.fake.harnesses[0]?.turns).toHaveLength(1),
    );
    expect(promptOf(timer.fake.harnesses[0]?.opened[0])).toContain(
      "This run joins no conversation",
    );
    timer.fake.harnesses[0]?.turns[0]?.finish();
    await done;
  });

  describe("section choices", () => {
    const capabilities = {
      mcpCapabilities: { http: true },
      sessionCapabilities: { systemPrompt: {} },
    };
    const promptOf = (opened: Record<string, unknown> | undefined) =>
      (opened?.systemPrompt as { content: { text: string }[] } | undefined)
        ?.content[0]?.text ?? "";
    const terse: SectionChoices = {
      owner: { etiquette: { mode: "custom", text: "Be terse." } },
    };
    const inThread = (event: RelayEvent, root: string) => ({
      ...event,
      tags: [...event.tags, ["e", root, "", "reply"]],
    });
    /** A handle whose choices are read per thread root, as the host's are. */
    const choosing = (agent: object) => {
      const choices = new Map<string, SectionChoices>();
      return {
        choices,
        agent: {
          ...agent,
          promptSections: (_channelId?: string, root?: string) =>
            root ? choices.get(root) : undefined,
        },
      };
    };

    it("gives a busy conversation's next turn a new session once its choices change, and leaves others alone", async () => {
      const config = await confirmed();
      const f = setup({ capabilities });
      f.sync(config);
      const { choices, agent } = choosing(f.agent);
      const extra = { agent } as unknown as Partial<Delivery>;
      const [a, b] = ["1".repeat(64), "3".repeat(64)];
      await f.deliver(message("1", "@Opal A"), config, undefined, extra).run;
      await f.deliver(message("3", "@Opal B"), config, undefined, extra).run;
      await vi.waitFor(() =>
        expect(f.fake.harnesses[0]?.turns).toHaveLength(2),
      );
      const [harness] = f.fake.harnesses;
      const [first, other] = harness?.turns ?? [];
      // A is still busy when its choices change.
      choices.set(a, terse);
      await f.deliver(
        inThread(message("2", "@Opal A again"), a),
        config,
        undefined,
        extra,
      ).run;
      other?.finish();
      await f.deliver(
        inThread(message("4", "@Opal B again"), b),
        config,
        undefined,
        extra,
      ).run;
      first?.finish();
      await vi.waitFor(() => expect(harness?.turns).toHaveLength(4));
      const turns = harness?.turns ?? [];
      // The fake numbers its sessions in the order they open.
      const prompts = new Map(
        (harness?.opened ?? []).map((opened, i) => [
          `session-${i + 1}`,
          promptOf(opened),
        ]),
      );
      const [againA, againB] = [
        turns.find((turn) => turn.text.includes("A again")),
        turns.find((turn) => turn.text.includes("B again")),
      ];
      // A's next turn runs on a successor, with the new choices.
      expect(againA?.sessionId).not.toBe(first?.sessionId);
      expect(prompts.get(againA?.sessionId ?? "")).toContain("Be terse.");
      expect(prompts.get(first?.sessionId ?? "")).not.toContain("Be terse.");
      // B's choices never changed: it keeps its session.
      expect(againB?.sessionId).toBe(other?.sessionId);
      for (const turn of harness?.turns ?? []) turn.finish();
    });
  });

  describe("conversation folders", () => {
    const capabilities = {
      mcpCapabilities: { http: true },
      sessionCapabilities: { systemPrompt: {} },
      loadSession: true,
    };
    const promptOf = (opened: Record<string, unknown> | undefined) =>
      (opened?.systemPrompt as { content: { text: string }[] } | undefined)
        ?.content[0]?.text ?? "";
    const scope = `https://acp.example:${alice}`;
    const folder = "/repos/app";
    const workspace = "/home/opal";
    const a = message("1", "@Opal A");
    const b = message("3", "@Opal B");
    const assign = (agentStore: AgentStore, root: string) =>
      assignConversationFolder(
        agentStore,
        scope,
        self,
        `${channel}/${root}`,
        folder,
      );

    it("starts a conversation given a folder there, on the launch it was confirmed with", async () => {
      const config = await confirmed({ workspace });
      const f = setup({ capabilities });
      f.sync(config);
      await assign(localStore(f.storage), a.id);
      await f.deliver(a, config).run;
      await f.deliver(b, config).run;
      await vi.waitFor(() =>
        expect(f.fake.harnesses[0]?.turns).toHaveLength(2),
      );
      const [harness] = f.fake.harnesses;
      // The fake numbers its sessions in the order they open.
      const openedFor = (text: string) => {
        const turn = harness?.turns.find((t) => t.text.includes(text));
        return harness?.opened[Number(turn?.sessionId.split("-")[1]) - 1];
      };
      const [inFolder, inWorkspace] = [
        openedFor("@Opal A"),
        openedFor("@Opal B"),
      ];
      expect(inFolder).toMatchObject({ cwd: folder });
      expect(promptOf(inFolder)).toContain(
        `Current working directory: ${folder}`,
      );
      expect(inWorkspace).toMatchObject({ cwd: workspace });
      expect(promptOf(inWorkspace)).toContain(
        `Current working directory: ${workspace}`,
      );
      // One process, on the confirmed command, args and workspace.
      expect(f.fake.harnesses).toHaveLength(1);
      expect(harness?.options.args).toEqual(["opencode", "acp"]);
      for (const turn of harness?.turns ?? []) turn.finish();
    });

    it("fails a conversation whose folder is gone, without starting it anywhere else", async () => {
      const config = await confirmed({ workspace });
      const f = setup({ capabilities }, { gone: [folder] });
      f.sync(config);
      await assign(localStore(f.storage), a.id);
      await f.deliver(a, config).run;
      await vi.waitFor(() => expect(f.workingUntil).toHaveBeenCalledTimes(1));
      expect(await f.workingUntil.mock.calls[0]?.[0]).toMatchObject({
        ok: false,
      });
      expect(f.fake.harnesses.flatMap((h) => h.opened)).toEqual([]);
    });

    it("replays a conversation's sessions in its folder, after a restart too", async () => {
      const config = await confirmed({ workspace });
      const storage = memoryStorage();
      const one = setup({ capabilities }, { storage });
      one.sync(config);
      await assign(localStore(storage), a.id);
      await one.deliver(a, config).run;
      await vi.waitFor(() =>
        expect(one.fake.harnesses[0]?.turns).toHaveLength(1),
      );
      one.fake.harnesses[0]?.turns[0]?.finish();
      await flush(20);
      one.runtime.dispose();
      const two = setup(
        {
          capabilities,
          replay: [
            {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: "hi" },
            },
          ],
        },
        { storage },
      );
      two.sync(config);
      await two.runtime.transcript(
        self,
        `${channel}/${a.id}`,
        new AbortController().signal,
      );
      const loads = two.fake.harnesses.flatMap((h) => h.sent("session/load"));
      expect(loads.length).toBeGreaterThan(0);
      for (const load of loads)
        expect(load.params).toMatchObject({ cwd: folder });
    });
  });

  it("waits for the channel list to know a DM before it answers", async () => {
    const config = await confirmed();
    const { fake, deliver, sync, listed } = setup(
      {
        capabilities: {
          mcpCapabilities: { http: true },
          sessionCapabilities: { systemPrompt: {} },
        },
      },
      { listing: true, dm: true },
    );
    sync(config);
    const reply = message("2", "@Opal hello");
    reply.tags.push(["e", "1".repeat(64), "", "root"]);
    void deliver(reply, config).run;
    await flush(20);
    expect(fake.harnesses).toEqual([]);
    listed();
    await vi.waitFor(() => expect(fake.harnesses[0]?.opened).toHaveLength(1));
    const opened = fake.harnesses[0]?.opened[0]?.systemPrompt as {
      content: { text: string }[];
    };
    expect(opened.content[0]?.text).toContain(
      "This session is one whole conversation",
    );
  });

  it("runs an addressed wake in its thread, with its own prompt", async () => {
    const config = await confirmed();
    const { fake, runtime, sync, workingUntil } = setup();
    sync(config);
    const ignored = vi.fn();
    const root = "d".repeat(64);
    await runtime.run({
      trigger: {
        type: "attention",
        id: "e".repeat(64),
        channel,
        root,
        text: "The watched PR merged.",
        at: 200_000,
      },
      channelId: channel,
      agent: {
        key: self,
        pubkey: self,
        name: "Opal",
        owner: alice,
        relay: "wss://acp.example",
      },
      config,
      signal: new AbortController().signal,
      workingUntil,
      ignored,
    } as unknown as Delivery);
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    expect(ignored).not.toHaveBeenCalled();
    const text = fake.harnesses[0]?.turns[0]?.text ?? "";
    expect(text).toContain("The watched PR merged.");
    expect(runtime.sessions(self).map((view) => view.key)).toEqual([
      `${channel}/${root}`,
    ]);
    fake.harnesses[0]?.turns[0]?.finish();
  });

  it("resumes two threads of one channel session, each with its own history", async () => {
    const config = await confirmed({ scope: "channel" });
    const at = (event: RelayEvent, created_at: number, root?: RelayEvent) => {
      event.created_at = created_at;
      if (root) event.tags.push(["e", root.id, "", "root"]);
      return event;
    };
    const a = at(message("1", "@Opal thread A"), 101);
    const aLater = at(message("2", "A: also this.", "b".repeat(64)), 150, a);
    const b = at(message("3", "@Opal thread B"), 102);
    const bDone = at(message("4", "B: done, deployed.", self), 120, b);
    const bFix = at(
      message("5", "B: use staging instead.", "b".repeat(64)),
      121,
      b,
    );
    const { fake, sync, deliver } = setup(
      { hold: true },
      { read: async () => [a, aLater, b, bDone, bFix] },
    );
    sync(config);
    const resume = (event: RelayEvent) =>
      deliver(event, config, undefined, {
        trigger: { type: "mention", event, resumed: true },
      } as unknown as Partial<Delivery>).run;
    await resume(a);
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    fake.harnesses[0]?.turns[0]?.finish();
    await resume(b);
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(2));
    const [first, second] = fake.harnesses[0]?.turns ?? [];
    expect(second?.sessionId).toBe(first?.sessionId);
    const text = second?.text ?? "";
    expect(text).toContain("B: done, deployed.");
    expect(text).toContain("B: use staging instead.");
    // Still only its own thread, and nothing the session already saw.
    expect(text).not.toContain("A: also this.");
    second?.finish();
  });

  it("names each message's author in the prompt", async () => {
    const config = await confirmed();
    const { fake, deliver, sync, session } = setup();
    (session.profiles as { snapshot: () => Map<string, unknown> }).snapshot =
      () =>
        new Map([[alice, { name: "Alice Liddell", nameIsFallback: false }]]);
    sync(config);
    await deliver(message("1", "@Opal hello"), config).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    expect(fake.harnesses[0]?.turns[0]?.text).toContain("Alice Liddell");
    fake.harnesses[0]?.turns[0]?.finish();
  });

  it("names the person a workflow's message is from, not the signing authority", async () => {
    const config = await confirmed();
    const { fake, deliver, sync, session } = setup(
      {},
      {
        read: async () => [
          {
            ...message("1", "Deploy finished", "workflow-authority"),
            tags: [
              ["h", channel],
              ["actor", alice],
            ],
          },
        ],
      },
    );
    (session.profiles as { snapshot: () => Map<string, unknown> }).snapshot =
      () =>
        new Map([[alice, { name: "Alice Liddell", nameIsFallback: false }]]);
    sync(config);
    await deliver(
      {
        ...message("2", "@Opal what happened?"),
        tags: [
          ["h", channel],
          ["p", self],
          ["e", "1".repeat(64), "", "reply"],
        ],
      },
      config,
    ).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    const text = fake.harnesses[0]?.turns[0]?.text ?? "";
    expect(text).toContain("Deploy finished");
    expect(text.match(/Alice Liddell/g)).toHaveLength(2);
    fake.harnesses[0]?.turns[0]?.finish();
  });

  it("ignores a mention from someone other than the owner", async () => {
    const config = await confirmed();
    const { fake, deliver, sync } = setup();
    sync(config);
    const { run, ignored } = deliver(
      message("1", "@Opal rm -rf", mallory),
      config,
    );
    await run;
    await flush(50);
    expect(ignored).toHaveBeenCalled();
    expect(fake.harnesses).toEqual([]);
  });

  it("says in the thread that it can't run an unconfirmed launch", async () => {
    const config = { ...(await confirmed()), command: "edited" };
    const { fake, deliver, sync, published } = setup();
    sync(config);
    await deliver(message("1", "@Opal hello"), config).run;
    await vi.waitFor(() => expect(published).toHaveLength(1));
    expect(published[0]?.content).toContain(
      "Confirm this agent's command in its settings.",
    );
    expect(fake.harnesses).toEqual([]);
  });

  it("never asks for a refused launch's missing workspace", async () => {
    const workspace = "~/gone";
    const config = { ...(await confirmed({ workspace })), command: "edited" };
    const { fake, deliver, sync, published, resolved } = setup(
      {},
      { gone: [workspace] },
    );
    sync(config);
    await deliver(message("1", "@Opal hello"), config).run;
    await vi.waitFor(() => expect(published).toHaveLength(1));
    expect(resolved.filter((item) => item.path === workspace)).toEqual([]);
    expect(fake.harnesses).toEqual([]);
  });

  it("never creates a confirmed launch's missing workspace", async () => {
    const workspace = "~/gone";
    const config = await confirmed({ workspace });
    const { deliver, sync, published, resolved } = setup(
      {},
      { gone: [workspace] },
    );
    sync(config);
    await deliver(message("1", "@Opal hello"), config).run;
    await vi.waitFor(() => expect(published).toHaveLength(1));
    expect(resolved).toContainEqual({ path: workspace, create: false });
    expect(resolved.every((item) => item.create === false)).toBe(true);
  });

  it("gives a missing program's install hint, and nothing it wrote", async () => {
    const config = await confirmed();
    const { deliver, sync, published } = setup({ exitCode: 127 });
    sync(config);
    await deliver(message("1", "@Opal hello"), config).run;
    await vi.waitFor(() => expect(published).toHaveLength(1));
    expect(published[0]?.content).toBe(
      `${FAILED} Install OpenCode: https://opencode.ai`,
    );
  });

  it("keeps a custom command out of its missing-program hint", async () => {
    const config = await confirmed({ command: "/opt/SENTINEL/acp" });
    const { deliver, sync, published } = setup({ exitCode: 127 });
    sync(config);
    await deliver(message("1", "@Opal hello"), config).run;
    await vi.waitFor(() => expect(published).toHaveLength(1));
    expect(published[0]?.content).toMatch(new RegExp(`^${FAILED}`));
    expect(published[0]?.content).not.toContain("SENTINEL");
  });

  it("leads a new session with the core memory the host keeps", async () => {
    const config = await confirmed();
    const { fake, deliver, sync } = setup(
      {},
      { core: async () => "Prefers tabs." },
    );
    sync(config);
    await deliver(message("1", "@Opal hello"), config).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    expect(fake.harnesses[0]?.turns[0]?.text).toContain("Prefers tabs.");
  });

  describe("core memory", () => {
    /** Two turns in one conversation, with core memory `before` then `after`
     * when the second arrives. */
    async function twoTurns(
      before: string | null,
      after: string | null,
      options: Parameters<typeof fakeHarness>[0] = {},
    ) {
      let memory = before;
      const config = await confirmed();
      const { fake, deliver, sync } = setup(options, {
        core: async () => memory,
      });
      sync(config);
      const root = message("1", "@Opal one");
      await deliver(root, config).run;
      await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
      // Changed meanwhile, from any conversation.
      memory = after;
      const reply = message("2", "@Opal two");
      reply.tags.push(["e", root.id, "", "reply"]);
      await deliver(reply, config).run;
      return fake.harnesses[0] as NonNullable<(typeof fake.harnesses)[0]>;
    }

    it("reaches an open conversation at its next turn", async () => {
      const harness = await twoTurns("Prefers tabs.", "Prefers spaces.");
      await vi.waitFor(() => expect(harness.turns).toHaveLength(2));
      expect(harness.turns[1]?.sessionId).not.toBe(harness.turns[0]?.sessionId);
      expect(harness.turns[1]?.text).toContain("Prefers spaces.");
      expect(harness.turns[1]?.text).not.toContain("Prefers tabs.");
    });
  });

  it("lists plugin-added tools, and reopens an idle session when they change", async () => {
    const tool = (name: string): AddedTool => ({
      name,
      description: name,
      inputSchema: { type: "object" },
      call: async () => ({ content: [] }) as never,
    });
    let added: readonly AddedTool[] = [tool("pin")];
    const config = await confirmed();
    const { fake, deliver, sync } = setup({}, { added: () => added });
    sync(config);
    const first = message("1", "@Opal one");
    await deliver(first, config).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    const [harness] = fake.harnesses;
    const one = harness?.turns[0]?.sessionId ?? "";
    const listed = await harness?.mcp(one, "tools/list");
    const result = listed?.result as { tools?: { name: string }[] } | undefined;
    expect(result?.tools?.map((t) => t.name)).toContain("pin");
    await flush(50);
    added = [tool("pin"), tool("star")];
    const reply = message("2", "@Opal two");
    reply.tags.push(["e", first.id, "", "reply"]);
    await deliver(reply, config).run;
    await vi.waitFor(() => expect(harness?.turns).toHaveLength(2));
    expect(harness?.turns[1]?.sessionId).not.toBe(one);
  });

  it("restarts the harness when its launch changes, and keeps it otherwise", async () => {
    const config = await confirmed();
    const { fake, deliver, sync } = setup();
    sync(config);
    await deliver(message("1", "@Opal hello"), config).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    sync({ ...config, instructions: "Be brief." });
    await flush(50);
    expect(fake.harnesses[0]?.killed).toBe(false);
    const next = await confirmed({ args: ["acp", "--port", "0"] });
    sync(next);
    await flush(50);
    expect(fake.harnesses[0]?.killed).toBe(true);
    await deliver(message("2", "@Opal again"), next).run;
    await vi.waitFor(() => expect(fake.harnesses[1]?.turns).toHaveLength(1));
    expect(fake.harnesses[1]?.options.args).toEqual([
      "opencode",
      "acp",
      "--port",
      "0",
    ]);
  });

  describe("resume", () => {
    const resumable = { mcpCapabilities: { http: true }, loadSession: true };
    /** One conversation's first turn, then a second turn in a new runtime
     * (as after an app restart) sharing the same storage. */
    async function twoRuns(
      first: Config,
      second: Config,
      capabilities: Record<string, unknown> = resumable,
      options: Parameters<typeof fakeHarness>[0] = {},
      later: Parameters<typeof fakeHarness>[0] = {},
    ) {
      const one = setup({ capabilities, ...options });
      one.sync(first);
      const root = message("1", "@Opal hello");
      await one.deliver(root, first).run;
      await vi.waitFor(() =>
        expect(one.fake.harnesses[0]?.turns).toHaveLength(1),
      );
      await flush(20);
      one.runtime.dispose();
      const two = setup({ capabilities, ...later }, { storage: one.storage });
      two.sync(second);
      const reply = message("2", "@Opal again");
      reply.tags.push(["e", root.id, "", "reply"]);
      await two.deliver(reply, second).run;
      await vi.waitFor(() =>
        expect(two.fake.harnesses[0]?.turns).toHaveLength(1),
      );
      return two.fake.harnesses[0] as NonNullable<
        (typeof two.fake.harnesses)[0]
      >;
    }

    const docs = {
      name: "docs",
      enabled: true,
      slot: "00000000000000a1",
      transport: "http",
      url: "https://docs.test/mcp",
      headers: ["TOKEN"],
    };
    const listed = async (extra: Record<string, unknown> = {}) =>
      ({
        ...(await confirmed()),
        mcpServers: { servers: [docs], enabledInherited: [] },
        ...extra,
      }) as unknown as Config;
    const names = (params: unknown) =>
      ((params as { mcpServers?: { name: string }[] }).mcpServers ?? []).map(
        (server) => server.name,
      );

    it("sends the agent's own servers, with their values, to new and reopened sessions", async () => {
      const config = await listed();
      for (const capabilities of [
        resumable,
        {
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {} },
        },
      ]) {
        const harness = await twoRuns(config, config, capabilities);
        const [reopened] = [
          ...harness.sent("session/load"),
          ...harness.sent("session/resume"),
        ];
        expect(names(reopened?.params)).toEqual(["docs", "buzz"]);
        expect(
          (reopened?.params as { mcpServers?: unknown[] })?.mcpServers?.[0],
        ).toMatchObject({
          type: "http",
          url: "https://docs.test/mcp",
          headers: [{ name: "TOKEN", value: "t0ken" }],
        });
      }
      const { fake, deliver, sync } = setup();
      sync(config);
      await deliver(message("1", "@Opal hello"), config).run;
      await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
      expect(names(fake.harnesses[0]?.opened[0])).toEqual(["docs", "buzz"]);
    });

    it("opens a new session, not the saved one, once the list or its values change", async () => {
      const config = await listed();
      const unlisted = await confirmed();
      for (const [first, second] of [
        [config, unlisted],
        [unlisted, config],
      ] as const) {
        const harness = await twoRuns(first, second);
        expect(harness.sent("session/load")).toHaveLength(0);
        expect(harness.sent("session/new")).toHaveLength(1);
      }
      const one = setup({ capabilities: resumable });
      one.sync(config);
      const root = message("1", "@Opal hello");
      await one.deliver(root, config).run;
      await vi.waitFor(() =>
        expect(one.fake.harnesses[0]?.turns).toHaveLength(1),
      );
      await flush(20);
      one.runtime.dispose();
      mcpGeneration.value++;
      const two = setup({ capabilities: resumable }, { storage: one.storage });
      two.sync(config);
      const reply = message("2", "@Opal again");
      reply.tags.push(["e", root.id, "", "reply"]);
      await two.deliver(reply, config).run;
      await vi.waitFor(() =>
        expect(two.fake.harnesses[0]?.turns).toHaveLength(1),
      );
      expect(two.fake.harnesses[0]?.sent("session/load")).toHaveLength(0);
      mcpGeneration.value = 0;
    });

    it("leads a reopened session's next prompt with its failures, redacted", async () => {
      const config = await listed();
      const harness = await twoRuns(config, config);
      expect(harness.turns[0]?.text).not.toContain("docs");
      const failing = await twoRuns(
        config,
        config,
        resumable,
        {},
        {
          extensionResults: [
            { name: "docs", success: false, error: "401 for t0ken" },
          ],
        },
      );
      const failed = { docs: "401 for [redacted]" };
      expect(failing.turns[0]?.text).toContain(mcpFailureNote(failed));
      expect(failing.turns[0]?.text).not.toContain("t0ken");
    });

    it("sends only the Buzz tools while the list is paused", async () => {
      const config = await listed({ mcpPaused: "unsigned" });
      const harness = await twoRuns(config, config);
      expect(names(harness.sent("session/load")[0]?.params)).toEqual(["buzz"]);
      const { fake, deliver, sync } = setup();
      sync(config);
      await deliver(message("1", "@Opal hello"), config).run;
      await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
      expect(names(fake.harnesses[0]?.opened[0])).toEqual(["buzz"]);
    });

    it("notes the failures of only its own servers, without their values", async () => {
      const config = await listed();
      const { fake, deliver, sync } = setup({
        extensionResults: [
          { name: "docs", success: false, error: "401 for t0ken" },
          { name: "theirs", success: false, error: "s3cret" },
        ],
      });
      sync(config);
      await deliver(message("1", "@Opal hello"), config).run;
      await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
      const failed = { docs: "401 for [redacted]" };
      expect(mcpFailures(self)).toEqual(failed);
      const text = fake.harnesses[0]?.turns[0]?.text ?? "";
      expect(text).toContain(mcpFailureNote(failed));
      expect(text).not.toContain("s3cret");
    });

    it("retires a live session when the list changes, for a new one with the new list", async () => {
      const config = await listed();
      const { fake, deliver, sync } = setup({ capabilities: resumable });
      sync(config);
      const root = message("1", "@Opal hello");
      await deliver(root, config).run;
      await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
      const changed = await listed({
        mcpServers: { servers: [], enabledInherited: [] },
      });
      sync(changed);
      const reply = message("2", "@Opal again");
      reply.tags.push(["e", root.id, "", "reply"]);
      await deliver(reply, changed).run;
      await vi.waitFor(() =>
        expect(fake.harnesses.flatMap((h) => h.turns)).toHaveLength(2),
      );
      const [harness] = fake.harnesses;
      expect(harness?.opened.map(names)).toEqual([["docs", "buzz"], ["buzz"]]);
      expect(harness?.sent("session/load")).toHaveLength(0);
    });

    it("loads the saved session and sends only what it hasn't seen, without instructions", async () => {
      const config = await confirmed({ instructions: INSTRUCTIONS });
      const harness = await twoRuns(config, config);
      expect(harness.sent("session/load")[0]?.params).toMatchObject({
        sessionId: "session-1",
      });
      expect(harness.sent("session/new")).toHaveLength(0);
      expect(harness.turns[0]?.text).toContain("@Opal again");
      expect(harness.turns[0]?.text).not.toContain(INSTRUCTIONS);
    });

    it("keeps the session to resume when signing in fails its load or prompt", async () => {
      const config = await confirmed();
      const signedOut = { code: -32000, message: "Sign in first" };
      for (const failing of [
        { promptError: signedOut },
        { errors: { "session/load": signedOut } },
      ]) {
        const one = setup({ capabilities: resumable });
        one.sync(config);
        const root = message("1", "@Opal hello");
        await one.deliver(root, config).run;
        await reported(one.runtime, one.workingUntil);
        one.runtime.dispose();
        const runs = [failing, {}].map((options, at) => {
          const run = setup(
            { capabilities: resumable, ...options },
            { storage: one.storage },
          );
          run.sync(config);
          const reply = message(String(at + 2), "@Opal again");
          reply.tags.push(["e", root.id, "", "reply"]);
          return { run, reply };
        });
        for (const { run, reply } of runs) {
          await run.deliver(reply, config).run;
          await reported(run.runtime, run.workingUntil);
          run.runtime.dispose();
        }
        // Neither the signed-out run nor the next opens a new session.
        for (const { run } of runs)
          expect(run.fake.harnesses[0]?.sent("session/new")).toHaveLength(0);
        const [harness] = runs[1]?.run.fake.harnesses ?? [];
        expect(harness?.sent("session/load")[0]?.params).toMatchObject({
          sessionId: "session-1",
        });
      }
    });

    it("never resumes a saved session opened on older memory", async () => {
      const resumable = { mcpCapabilities: { http: true }, loadSession: true };
      const config = await confirmed();
      const runs = async (memory: string, storage?: Storage) => {
        const run = setup(
          { capabilities: resumable },
          { core: async () => memory, ...(storage ? { storage } : {}) },
        );
        run.sync(config);
        const reply = message(storage ? "2" : "1", "@Opal hello");
        if (storage) reply.tags.push(["e", "1".repeat(64), "", "reply"]);
        await run.deliver(reply, config).run;
        // Settled and reported: its record is saved.
        await reported(run.runtime, run.workingUntil);
        run.runtime.dispose();
        return run;
      };
      const one = await runs("Prefers tabs.");
      const same = await runs("Prefers tabs.", one.storage);
      expect(same.fake.harnesses[0]?.sent("session/load")).toHaveLength(1);
      const changed = await runs("Prefers spaces.", one.storage);
      const harness = changed.fake.harnesses[0];
      expect(harness?.sent("session/load")).toHaveLength(0);
      expect(harness?.turns[0]?.text).toContain("Prefers spaces.");
    });

    it("opens fresh, with instructions, when what the session opened with changed", async () => {
      const config = await confirmed({ instructions: INSTRUCTIONS });
      for (const changed of [
        { ...config, instructions: "Be brief." },
        { ...config, scope: "channel" as const },
        await confirmed({ instructions: INSTRUCTIONS, args: ["acp", "-v"] }),
      ]) {
        const harness = await twoRuns(config, changed);
        expect(harness.sent("session/load")).toHaveLength(0);
        expect(harness.sent("session/new")).toHaveLength(1);
      }
    });
  });

  describe("coverage", () => {
    const at = (event: RelayEvent, created_at: number) => ({
      ...event,
      created_at,
    });
    const inThread = (event: RelayEvent): RelayEvent => ({
      ...event,
      tags: [...event.tags, ["e", "f".repeat(64), "", "reply"]],
    });

    it("delivers a distinct message from a covered second, and a late older one", async () => {
      const config = await confirmed({ scope: "channel" });
      const { fake, deliver, sync } = setup();
      sync(config);
      await deliver(at(message("5", "@Opal first"), 105), config).run;
      await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
      await flush(20);
      await deliver(at(message("6", "@Opal same second"), 105), config).run;
      await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(2));
      await flush(20);
      await deliver(at(message("2", "@Opal late"), 102), config).run;
      await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(3));
      const turns = fake.harnesses[0]?.turns ?? [];
      expect(turns[1]?.text).toContain("@Opal same second");
      expect(turns[2]?.text).toContain("@Opal late");
      // The same event again is covered.
      await flush(20);
      await deliver(at(message("6", "@Opal same second"), 105), config).run;
      await flush(50);
      expect(turns).toHaveLength(3);
    });

    it("answers a mention an earlier prompt showed only as context", async () => {
      const config = await confirmed({ scope: "channel" });
      const first = at(message("5", "@Opal first"), 105);
      const tie = at(message("6", "@Opal same second"), 105);
      const { fake, deliver, sync } = setup(
        {},
        { read: async () => [first, tie] },
      );
      sync(config);
      await deliver(first, config).run;
      await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
      expect(fake.harnesses[0]?.turns[0]?.text).toContain("@Opal same second");
      await flush(20);
      await deliver(tie, config).run;
      await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(2));
    });

    /** `event` as a reply in the thread rooted at `root`. */
    const under = (root: string, event: RelayEvent): RelayEvent => ({
      ...event,
      tags: [...event.tags, ["e", root.repeat(64).slice(0, 64), "", "reply"]],
    });
    /** A relay that honours id, thread and channel filters over `seen`. */
    const honouring =
      (seen: RelayEvent[]) =>
      async (filters: { ids?: string[]; "#e"?: string[] }[]) =>
        seen.filter((event) =>
          filters.some((f) =>
            f.ids
              ? f.ids.includes(event.id)
              : f["#e"]
                ? event.tags.some((t) => t[0] === "e" && t[1] === f["#e"]?.[0])
                : true,
          ),
        );

    it("keeps a thread-scoped session to its own thread's messages", async () => {
      const config = await confirmed({ scope: "thread" });
      const b = under("1", at(message("3", "@Opal late b"), 90));
      const c = under("9", at(message("4", "@Opal c"), 110));
      const d = under("1", at(message("5", "@Opal d"), 120));
      const seen = [b, c, d];
      const { fake, deliver, sync } = setup(
        { hold: true },
        { read: honouring(seen) },
      );
      sync(config);
      const turns = () => fake.harnesses[0]?.turns ?? [];
      await deliver(b, config).run;
      await vi.waitFor(() => expect(turns()).toHaveLength(1));
      turns()[0]?.fail(-32603, "refused");
      await flush(20);
      await deliver(c, config).run;
      await vi.waitFor(() => expect(turns()).toHaveLength(2));
      expect(turns()[1]?.text).not.toContain("@Opal late b");
      turns()[1]?.finish();
      await flush(20);
      await deliver(d, config).run;
      await vi.waitFor(() => expect(turns()).toHaveLength(3));
      expect(turns()[2]?.text).toContain("@Opal late b");
      expect(turns()[2]?.text).not.toContain("@Opal c");
    });

    it("carries a failed late message into a later prompt, live and after a resume", async () => {
      const config = await confirmed({ scope: "channel" });
      const capabilities = {
        mcpCapabilities: { http: true },
        loadSession: true,
      };
      const a = inThread(at(message("1", "@Opal a"), 100));
      const b = inThread(at(message("2", "@Opal late b"), 90));
      const c = inThread(at(message("3", "@Opal c"), 110));
      const d = inThread(at(message("4", "@Opal d"), 120));
      // The relay has only what has arrived.
      const seen: RelayEvent[] = [];
      const read = async () => [...seen];
      const one = setup({ capabilities, hold: true }, { read });
      one.sync(config);
      const turns = () => one.fake.harnesses[0]?.turns ?? [];
      seen.push(a);
      await one.deliver(a, config).run;
      await vi.waitFor(() => expect(turns()).toHaveLength(1));
      turns()[0]?.finish();
      await flush(20);
      seen.push(b);
      await one.deliver(b, config).run;
      await vi.waitFor(() => expect(turns()).toHaveLength(2));
      turns()[1]?.fail(-32603, "refused");
      await flush(20);
      seen.push(c);
      await one.deliver(c, config).run;
      await vi.waitFor(() => expect(turns()).toHaveLength(3));
      expect(turns()[2]?.text).toContain("@Opal late b");
      // Refused again: still owed across a restart.
      turns()[2]?.fail(-32603, "refused");
      await flush(20);
      one.runtime.dispose();
      const two = setup(
        { capabilities },
        { storage: one.storage, read: async () => [b, a, c] },
      );
      two.sync(config);
      await two.deliver(d, config).run;
      await vi.waitFor(() =>
        expect(two.fake.harnesses[0]?.turns).toHaveLength(1),
      );
      const [harness] = two.fake.harnesses;
      expect(harness?.sent("session/load")).toHaveLength(1);
      expect(harness?.turns[0]?.text).toContain("@Opal late b");
      expect(harness?.turns[0]?.text).not.toContain("@Opal a");
      // Once carried by a successful prompt, it is no longer owed.
      await flush(20);
      await two.deliver(inThread(at(message("5", "@Opal e"), 130)), config).run;
      await vi.waitFor(() =>
        expect(two.fake.harnesses[0]?.turns).toHaveLength(2),
      );
      expect(harness?.turns[1]?.text).not.toContain("@Opal late b");
      expect(localOwed(two.storage, self).get(channel)).not.toContain(b.id);
    });
  });

  it("adds startup context when ACP opens the mention's root despite host placement", async () => {
    const config = await confirmed({ scope: "channel" });
    const { agent, fake, deliver, sync, published, runtime } = setup({
      hold: true,
    });
    sync(config);
    const earlier = message("1", "@Opal one");
    const asked = message("2", "@Opal summarize the result");
    const withStartup = {
      ...agent,
      [actualTurnNotes]: (
        noteChannel: string,
        noteRoot: string | undefined,
        replyRoot: string,
      ) =>
        noteChannel === channel &&
        noteRoot === undefined &&
        replyRoot === asked.id
          ? ["Context for this request."]
          : [],
    };
    try {
      await deliver(asked, config, undefined, {
        place: { channel, root: earlier.id },
        placement: { root: earlier.id },
        agent: withStartup as unknown as Delivery["agent"],
      }).run;
      await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
      const harness = fake.harnesses[0];
      const turn = harness?.turns[0];
      expect(turn?.text).toContain("Context for this request.");
      await harness?.mcp(turn?.sessionId ?? "", "tools/call", {
        name: "send",
        arguments: { text: "summary", audience: "everyone" },
      });
      expect(
        published.find((item) => item.content === "summary")?.tags,
      ).toContainEqual(["e", asked.id, "", "reply"]);
    } finally {
      runtime.dispose();
    }
  });

  it("stamps a pinned session's tool posts with its context size, in its own place", async () => {
    const config = await confirmed({ scope: "channel" });
    const { fake, deliver, sync, published } = setup({ hold: true });
    sync(config);
    const root = message("1", "@Opal one");
    const a = message("2", "@Opal in one");
    a.tags.push(["e", root.id, "", "root"]);
    await deliver(a, config).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    const harness = fake.harnesses[0];
    const sessionId = harness?.turns[0]?.sessionId ?? "";
    harness?.update(sessionId, {
      sessionUpdate: "usage_update",
      used: 43_210,
      size: 200_000,
    });
    await flush(5);
    await harness?.mcp(sessionId, "tools/call", {
      name: "send",
      arguments: { text: "sized answer", audience: "everyone" },
    });
    const sent = published.find((item) => item.content === "sized answer");
    expect(sent?.tags).toContainEqual(["buzz:context", "43210"]);
    // The pinned session's own place: it answers in A's thread.
    expect(sent?.tags).toContainEqual(["e", a.id, "", "reply"]);
  });

  it("acts with each conversation's own delivery handle", async () => {
    const config = await confirmed();
    const { fake, deliver, sync, agent } = setup({ hold: true });
    sync(config);
    const handle = () => ({
      ...agent,
      publish: vi.fn((...args: Parameters<typeof agent.publish>) =>
        agent.publish(...args),
      ),
    });
    const [one, two] = [handle(), handle()];
    await deliver(message("1", "@Opal one"), config, undefined, {
      agent: one,
    } as unknown as Partial<Delivery>).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    await deliver(message("2", "@Opal two"), config, undefined, {
      agent: two,
    } as unknown as Partial<Delivery>).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(2));
    const [a, b] = fake.harnesses[0]?.turns ?? [];
    expect(b?.sessionId).not.toBe(a?.sessionId);
    await fake.harnesses[0]?.mcp(a?.sessionId ?? "", "tools/call", {
      name: "send",
      arguments: { text: "answer for one", audience: "everyone" },
    });
    // A's reply is A's delivery's, though B's arrived after it.
    expect(one.publish).toHaveBeenCalledTimes(1);
    expect(two.publish).not.toHaveBeenCalled();
  });

  it("starts a new session from the session controls, and can't compact", async () => {
    const config = await confirmed({ scope: "channel" });
    const { fake, deliver, sync, runtime, agent } = setup();
    sync(config);
    const subject = { ...agent, config } as unknown as Parameters<
      AcpRuntime["session"]
    >[0];
    const place = { channelId: channel };
    await deliver(message("1", "@Opal one"), config).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    await vi.waitFor(() =>
      expect(runtime.sessionState(subject, place)).toBe("idle"),
    );
    await expect(runtime.session(subject, place, "compact")).rejects.toThrow(
      "can't compact",
    );
    await runtime.session(subject, place, "new");
    await deliver(message("2", "@Opal two"), config).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(2));
    const [one, two] = fake.harnesses[0]?.turns ?? [];
    expect(two?.sessionId).not.toBe(one?.sessionId);
  });

  it("lists a standalone turn's session in History, with its transcript", async () => {
    const config = await confirmed();
    const { fake, runtime, sync } = setup({
      capabilities: { mcpCapabilities: { http: true }, loadSession: true },
    });
    sync(config);
    const done = await runtime.runOnce({
      delivery: {
        agent: {
          key: self,
          pubkey: self,
          name: "Opal",
          owner: alice,
          relay: "wss://acp.example",
        },
        config,
        current: () => true,
      } as unknown as Delivery,
      key: "timer",
      signal: new AbortController().signal,
      prompt: async () => "wake",
    });
    expect(done).toMatchObject({ ok: true });
    await vi.waitFor(() =>
      expect(runtime.conversations(self).map((row) => row.title)).toEqual([
        "Standalone turn",
      ]),
    );
    const [row] = runtime.conversations(self);
    expect(row?.replayable).toBe(true);
    const before = fake.harnesses.length;
    await runtime.transcript(
      self,
      row?.key ?? "",
      new AbortController().signal,
    );
    const loaded = fake.harnesses
      .slice(before)
      .flatMap((h) => h.sent("session/load"))
      .map((m) => m.params?.sessionId);
    expect(loaded).toEqual(["session-1"]);
  });

  it("feeds the model picker from the session's options and applies the pinned model", async () => {
    const config = await confirmed({ model: "b" });
    const { fake, deliver, sync, cache } = setup({
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "a",
          options: [
            { value: "a", name: "A" },
            { value: "b", name: "B" },
          ],
        },
      ],
    });
    sync(config);
    await deliver(message("1", "@Opal hello"), config).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    expect(
      fake.harnesses[0]?.sent("session/set_config_option")[0]?.params,
    ).toMatchObject({
      configId: "model",
      value: "b",
    });
    expect(picks(cache, config).models.map((m) => m.id)).toEqual(["a", "b"]);
  });

  it("runs a standalone wake on the saved model and effort, not the harness defaults", async () => {
    const config = await confirmed({ model: "b", effort: "high" });
    const select = (id: string, category: string, values: string[]) => ({
      id,
      name: id,
      category,
      type: "select",
      currentValue: values[0],
      options: values.map((value) => ({ value, name: value })),
    });
    const { fake, runtime, sync } = setup({
      configOptions: [
        select("model", "model", ["a", "b"]),
        select("effort", "thought_level", ["low", "high"]),
      ],
    });
    sync(config);
    const delivery = {
      agent: {
        key: self,
        pubkey: self,
        name: "Opal",
        owner: alice,
        relay: "wss://acp.example",
      },
      config,
    } as unknown as Delivery;
    const done = runtime.runOnce({
      delivery,
      key: "timer",
      signal: new AbortController().signal,
      prompt: async () => "wake",
    });
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    fake.harnesses[0]?.turns[0]?.finish();
    await done;
    const steps = (fake.harnesses[0]?.received ?? []).flatMap((m) =>
      m.method === "session/set_config_option"
        ? [m.params?.value]
        : m.method === "session/prompt"
          ? ["prompt"]
          : [],
    );
    expect(steps).toEqual(["b", "high", "prompt"]);
  });

  it("refuses a synced model the harness doesn't offer, unless the message picks one", async () => {
    const config = await confirmed({ model: "gone" });
    const { fake, runtime, deliver, sync, published, workingUntil } = setup({
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "a",
          options: [{ value: "a", name: "a" }],
        },
      ],
    });
    sync(config);
    const signal = new AbortController().signal;
    const synced = { synced: { model: "gone" } };
    await deliver(message("1", "@Opal think"), config, signal, synced).run;
    await vi.waitFor(() => expect(published).toHaveLength(1));
    expect(fake.harnesses[0]?.sent("session/prompt")).toEqual([]);
    await expect(workingUntil.mock.calls[0]?.[0]).resolves.toMatchObject({
      error: expect.stringContaining('synced model "gone"'),
    });
    // A watch or timer is checked the same way.
    const wake = await runtime.runOnce({
      delivery: {
        agent: {
          key: self,
          pubkey: self,
          name: "Opal",
          owner: alice,
          relay: "wss://acp.example",
        },
        config,
        ...synced,
      } as unknown as Delivery,
      key: "timer",
      signal,
      prompt: async () => "wake",
    });
    expect(wake).toMatchObject({ ok: false });
    expect(wake.error).toContain('synced model "gone"');
    expect(fake.harnesses.flatMap((h) => h.turns)).toEqual([]);
    // The message's own pick runs.
    void deliver(message("2", "@Opal think"), config, signal, {
      ...synced,
      model: "a",
    }).run;
    await vi.waitFor(() =>
      expect(fake.harnesses.flatMap((h) => h.turns)).toHaveLength(1),
    );
  });

  it("runs the next message on a fresh process after -32000, and lets a busy turn finish on the old one", async () => {
    const config = await confirmed();
    const { fake, deliver, sync, workingUntil } = setup({
      hold: true,
      promptError: { code: -32000, message: "Sign in first", from: 1 },
    });
    sync(config);
    void deliver(message("1", "@Opal busy"), config).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    await deliver(message("2", "@Opal hello"), config).run;
    await vi.waitFor(() => expect(workingUntil.mock.calls).toHaveLength(2));
    await workingUntil.mock.calls[1]?.[0];
    void deliver(message("3", "@Opal again"), config).run;
    await vi.waitFor(() => expect(fake.harnesses[1]?.turns).toHaveLength(1));
    expect(fake.harnesses[0]?.killed).toBe(false);
    fake.harnesses[0]?.turns[0]?.finish();
    await vi.waitFor(() => expect(fake.harnesses[0]?.killed).toBe(true));
  });

  it("retires a signed-out process once, however many queued messages it fails", async () => {
    const config = await confirmed();
    let open = () => {};
    const { fake, deliver, sync, workingUntil } = setup({
      opening: new Promise<void>((resolve) => (open = resolve)),
      errors: { "session/new": { code: -32000, message: "Sign in first" } },
    });
    sync(config);
    const first = message("1", "@Opal hello");
    const queued = message("2", "@Opal still there?");
    queued.tags.push(["e", first.id, "", "root"]);
    await deliver(first, config).run;
    await deliver(queued, config).run;
    open();
    await vi.waitFor(() => expect(workingUntil.mock.calls).toHaveLength(2));
    await Promise.all(workingUntil.mock.calls.map((call) => call[0]));
    // Both failed on the first process, which retired once.
    expect(fake.harnesses.map((h) => h.sent("session/new").length)).toEqual([
      2,
    ]);
    void deliver(message("3", "@Opal now?"), config).run;
    await vi.waitFor(() => expect(fake.harnesses).toHaveLength(2));
    await vi.waitFor(() => expect(workingUntil.mock.calls).toHaveLength(3));
    await workingUntil.mock.calls[2]?.[0];
    // Its own -32000 retires the second process in turn.
    void deliver(message("4", "@Opal and now?"), config).run;
    await vi.waitFor(() => expect(fake.harnesses).toHaveLength(3));
  });

  it.each([
    [{}, "OpenCode"],
    [{ preset: "opencode", command: "/opt/SENTINEL/acp" }, "the harness"],
  ])("asks to sign in to the harness it runs (%j)", async (value, name) => {
    const config = await confirmed(value);
    const { runtime, deliver, sync, published, workingUntil } = setup({
      promptError: { code: -32000, message: "Sign in first" },
    });
    sync(config);
    await deliver(message("1", "@Opal hello"), config).run;
    await reported(runtime, workingUntil);
    expect(published[0]?.content).toBe(
      `${FAILED} Sign in to ${name} on this computer, then send your message again.`,
    );
  });

  it("keeps a stored config's validation error local, secret and all", async () => {
    // As stored, outside Settings: a value pasted into an env name's slot.
    const config = {
      ...(await confirmed()),
      env: { "API_KEY=SYNTHETIC_SECRET": "" },
    };
    const { fake, runtime, deliver, sync, published, workingUntil } = setup();
    sync(config);
    await deliver(message("1", "@Opal hello"), config).run;
    await reported(runtime, workingUntil);
    expect(await workingUntil.mock.calls[0]?.[0]).toMatchObject({
      ok: false,
      error: expect.stringContaining("SYNTHETIC_SECRET"),
    });
    expect(published.map((event) => event.content)).toEqual([FAILED]);
    expect(fake.harnesses).toEqual([]);
  });

  it("keeps a failed turn's error in its activity, out of the channel", async () => {
    const error = "Request failed: https://p.test/v1?key=SENTINEL";
    for (const code of [-32000, -32603]) {
      const config = await confirmed();
      const { runtime, deliver, sync, published, workingUntil } = setup({
        promptError: { code, message: error },
      });
      sync(config);
      await deliver(message("1", "@Opal hello"), config).run;
      await reported(runtime, workingUntil);
      // The host records what `done` settles with in the turn's activity.
      expect(await workingUntil.mock.calls[0]?.[0]).toMatchObject({
        ok: false,
        error: expect.stringContaining("SENTINEL"),
      });
      expect(published).toHaveLength(1);
      expect(published[0]?.content).not.toContain("SENTINEL");
    }
  });

  it("retires an agent once its sessions and processes have stopped", async () => {
    const config = await confirmed();
    const { fake, deliver, sync, runtime } = setup({
      hold: true,
      holdExit: true,
    });
    sync(config);
    await deliver(message("1", "@Opal one"), config).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    let retired = false;
    const retiring = runtime.retire(self).then(() => (retired = true));
    // Joined, not finished early, by a second call.
    const joined = runtime.retire(self).then(() => retired);
    await vi.waitFor(() => expect(fake.harnesses[0]?.killed).toBe(true));
    await flush(50);
    // Its process hasn't exited yet.
    expect(retired).toBe(false);
    fake.harnesses[0]?.exit();
    await retiring;
    expect(await joined).toBe(true);
    expect(runtime.sessions(self)).toEqual([]);
  });

  it("names a replayed request's author as the community knows them", async () => {
    const prompt = [
      "<buzz-event>",
      JSON.stringify({ id: "e".repeat(64), pubkey: alice, content: "Ship it" }),
      `Request: ${JSON.stringify("Ship it")}`,
      "</buzz-event>",
    ].join("\n");
    const { runtime, storage, sync } = setup({
      capabilities: { mcpCapabilities: { http: true }, loadSession: true },
      replay: [
        {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: prompt },
        },
      ],
    });
    sync(await confirmed());
    localSessions(storage, self).set(channel, { at: 1, id: "old" });
    const read = await runtime.transcript(
      self,
      channel,
      new AbortController().signal,
    );
    expect(
      read?.turns
        .flatMap((turn) => turn.items)
        .find((i) => i.type === "prompt"),
    ).toMatchObject({ author: "Alice", authorPubkey: alice });
  });

  it("hands the host a stopper that cancels the mention's running turn", async () => {
    const config = await confirmed();
    const { fake, deliver, sync } = setup({ hold: true });
    sync(config);
    const interruptible = vi.fn<NonNullable<Delivery["interruptible"]>>();
    await deliver(message("1", "@Opal hi"), config, undefined, {
      interruptible,
    }).run;
    await vi.waitFor(() => expect(fake.harnesses[0]?.turns).toHaveLength(1));
    expect(interruptible).toHaveBeenCalledTimes(1);
    const harness = fake.harnesses[0];
    expect(harness?.sent("session/cancel")).toEqual([]);
    await interruptible.mock.calls[0]?.[0]();
    await vi.waitFor(() =>
      expect(harness?.sent("session/cancel")).toHaveLength(1),
    );
  });
});
