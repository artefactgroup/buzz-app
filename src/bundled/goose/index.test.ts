// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeRecommendation } from "../../features/agents/recommended";
import type { AgentType } from "../../features/agents/service";
import { GooseRuntime } from "./runtime";
import { GooseSetup } from "./setup";
import { GooseHistory } from "./transcript";
import { GooseVoiceSettings } from "./voice-settings";
import { apply } from "./index";
import { fakeSpawn } from "./goose-testing";
import type { Spawn } from "./goose";

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true }));
afterEach(() => {
  setRuntimeRecommendation(undefined);
  vi.restoreAllMocks();
});

it("observes saved conversations with the status of open sessions", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  vi.spyOn(GooseRuntime.prototype, "conversations").mockReturnValue([
    { key: "room/r", at: 3, sessions: [] },
    { key: "dm", at: 2, sessions: [] },
    { key: "old", at: 1, sessions: [] },
  ]);
  vi.spyOn(GooseRuntime.prototype, "sessions").mockReturnValue([
    { key: "room/r", busy: true, sessionId: "s1", at: 3 },
    { key: "dm", busy: false, sessionId: "s2", at: 2 },
    // Open, though saving it failed.
    { key: "new", busy: true, sessionId: "s3", at: 4 },
    // A one-off turn joins no conversation.
    { key: "timer/x #1", busy: true },
  ]);
  let type: AgentType | undefined;
  apply({
    pluginOwner: { id: "buzz.goose", revision: "r1" },
    host: { request: vi.fn() },
    agentProtection: { registerModels: vi.fn() },
    agents: {
      register: (registered: AgentType) => {
        type = registered;
      },
      relay: () => undefined,
    },
    effect: vi.fn(),
  } as never);
  // A reload stops its turns, so the owner is asked to resume them.
  expect(type?.resumes).toBe(true);
  // Huddles invite it only while this device's voice switch is on.
  const enabled = vi.spyOn(GooseVoiceSettings.prototype, "enabled", "get");
  enabled.mockReturnValue(false);
  expect(type?.voiceReady?.()).toBe(false);
  enabled.mockReturnValue(true);
  expect(type?.voiceReady?.()).toBe(true);
  expect(type?.skillFolders).toEqual(["~/.agents/skills"]);
  expect(
    type?.importShared?.({
      runtime: "goose",
      provider: "databricks_v2",
      model: "shared-model",
    }),
  ).toMatchObject({ provider: "databricks_v2", model: "shared-model" });
  expect(
    type?.importShared?.({ runtime: "buzz-agent", model: "shared-model" }),
  ).toBeUndefined();
  expect(
    type?.exportShared?.({ provider: "databricks_v2", model: "shared-model" }),
  ).toEqual({
    runtime: "goose",
    provider: "databricks_v2",
    model: "shared-model",
  });
  expect(type?.sessions?.list("a".repeat(64))).toEqual([
    { channelId: "new", at: 4, status: "Working" },
    { channelId: "room", root: "r", at: 3, status: "Working" },
    { channelId: "dm", at: 2, status: "Idle" },
    // A conversation whose session closed is unobserved, not idle.
    { channelId: "old", at: 1 },
  ]);
});

it.each(["room", ""])(
  "preserves shared session inventory scope with source %s",
  (channelId) => {
    vi.spyOn(GooseRuntime.prototype, "conversations").mockReturnValue([
      { key: "@community", at: 1, sessions: [] },
    ]);
    vi.spyOn(GooseRuntime.prototype, "sessions").mockReturnValue([]);
    vi.spyOn(GooseRuntime.prototype, "source").mockReturnValue({
      channelId,
      community: true,
    });
    let type: AgentType | undefined;
    apply({
      pluginOwner: { id: "buzz.goose", revision: "r1" },
      host: { request: vi.fn() },
      agentProtection: { registerModels: vi.fn() },
      agents: {
        register: (registered: AgentType) => {
          type = registered;
        },
        relay: () => undefined,
      },
      effect: vi.fn(),
    } as never);
    expect(type?.sessions?.list("a".repeat(64))).toEqual([
      { channelId, community: true, at: 1 },
    ]);
  },
);

it("lists the models of the providers that answer when another's list fails", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  vi.spyOn(GooseSetup.prototype, "providers").mockResolvedValue({
    providers: [
      { id: "openai", name: "OpenAI", configured: true },
      { id: "broken", name: "Broken", configured: true },
      { id: "unset", name: "Unset", configured: false },
    ],
  } as unknown as Awaited<ReturnType<GooseSetup["providers"]>>);
  vi.spyOn(GooseSetup.prototype, "models").mockImplementation(async (id) => {
    if (id === "broken") throw new Error("provider is down");
    return [{ id: "gpt-5", label: "GPT-5" }] as Awaited<
      ReturnType<GooseSetup["models"]>
    >;
  });
  const registerModels = vi.fn();
  apply({
    pluginOwner: { id: "buzz.goose", revision: "r1" },
    host: { request: vi.fn() },
    agentProtection: { registerModels },
    agents: { register: vi.fn(), relay: () => undefined },
    effect: vi.fn(),
  } as never);
  const [registered] = registerModels.mock.calls[0] as [
    { models(): Promise<unknown> },
  ];
  await expect(registered.models()).resolves.toEqual([
    { provider: "openai", id: "gpt-5", label: "OpenAI · GPT-5" },
  ]);
});

it("discovers review models without the device's environment variables", async () => {
  const fake = fakeSpawn({
    providers: [
      {
        providerId: "openai",
        providerName: "OpenAI",
        configured: true,
        visibleInSetup: true,
      },
    ],
    supported: ["gpt-5"],
  });
  const started: Parameters<Spawn>[1][] = [];
  const spawn: Spawn = async (id, options) => {
    if (id === "goose") started.push(options);
    return fake.spawn(id, options);
  };
  const registerModels = vi.fn();
  apply({
    pluginOwner: { id: "buzz.goose", revision: "r1" },
    host: { request: vi.fn(), spawn, resolveDirectory: fake.resolveDirectory },
    agentProtection: { registerModels },
    agents: {
      register: vi.fn(),
      relay: () => undefined,
      subscribe: () => () => {},
      snapshot: () => ({ status: "loading" }),
    },
    effect: vi.fn(),
  } as never);
  const [registered] = registerModels.mock.calls[0] as [
    { models(): Promise<unknown> },
  ];
  started.length = 0;
  await expect(registered.models()).resolves.toEqual([
    { provider: "openai", id: "gpt-5", label: "OpenAI · gpt-5" },
  ]);
  // The provider list and its live model list, each in its own goose.
  expect(started.length).toBeGreaterThanOrEqual(2);
  for (const options of started) expect(options).not.toHaveProperty("secrets");
});

it("lists no review models for the providers Goose reviews refuse", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  vi.spyOn(GooseSetup.prototype, "providers").mockResolvedValue({
    providers: ["openai", "github_copilot", "codex", "cursor-agent"].map(
      (id) => ({ id, name: id, configured: true }),
    ),
  } as unknown as Awaited<ReturnType<GooseSetup["providers"]>>);
  vi.spyOn(GooseSetup.prototype, "models").mockResolvedValue([
    { id: "model", label: "Model" },
  ] as Awaited<ReturnType<GooseSetup["models"]>>);
  const registerModels = vi.fn();
  apply({
    pluginOwner: { id: "buzz.goose", revision: "r1" },
    host: { request: vi.fn() },
    agentProtection: { registerModels },
    agents: { register: vi.fn(), relay: () => undefined },
    effect: vi.fn(),
  } as never);
  const [registered] = registerModels.mock.calls[0] as [
    { models(): Promise<unknown> },
  ];
  await expect(registered.models()).resolves.toEqual([
    { provider: "openai", id: "model", label: "openai · Model" },
  ]);
});

it("finds a conversation's history in goose when the app no longer lists its session", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  // The app's cache of conversations forgot it, past its limit.
  vi.spyOn(GooseRuntime.prototype, "conversations").mockReturnValue([]);
  vi.spyOn(GooseRuntime.prototype, "sessions").mockReturnValue([]);
  const started = vi
    .spyOn(GooseHistory.prototype, "started")
    .mockResolvedValue(true);
  const key = "a".repeat(64);
  let type: AgentType | undefined;
  apply({
    pluginOwner: { id: "buzz.goose", revision: "r1" },
    host: { request: vi.fn() },
    agentProtection: { registerModels: vi.fn() },
    agents: {
      register: (registered: AgentType) => {
        type = registered;
      },
      relay: () => undefined,
    },
    effect: vi.fn(),
  } as never);
  expect(type?.sessions?.list(key)).toEqual([]);
  // From the agent's saved config, with no snapshot of running agents.
  const agent = { key, config: { workspace: "~/w" } } as never;
  await expect(type?.sessions?.history?.(agent, "room/root")).resolves.toBe(
    true,
  );
  expect(started).toHaveBeenCalledWith(
    "~/w",
    key,
    "room/root",
    expect.any(AbortSignal),
  );
  started.mockResolvedValue(false);
  await expect(type?.sessions?.history?.(agent, "room/root")).resolves.toBe(
    false,
  );
  // Only goose itself being unreadable rejects.
  started.mockRejectedValue(new Error("goose is unavailable"));
  await expect(type?.sessions?.history?.(agent, "room/root")).rejects.toThrow(
    "goose is unavailable",
  );
});

it("links a failed turn's refused key to Goose's own Agent setup, quoting goose", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  // The runtime the plugin made, as its sessions list reads it.
  let runtime: GooseRuntime | undefined;
  vi.spyOn(GooseRuntime.prototype, "conversations").mockImplementation(
    function (this: GooseRuntime) {
      runtime = this;
      return [];
    },
  );
  vi.spyOn(GooseRuntime.prototype, "sessions").mockReturnValue([]);
  let type: AgentType | undefined;
  apply({
    pluginOwner: { id: "buzz.goose", revision: "r1" },
    host: { request: vi.fn() },
    agentProtection: { registerModels: vi.fn() },
    agents: {
      register: (registered: AgentType) => {
        type = registered;
      },
      relay: () => undefined,
    },
    effect: vi.fn(),
  } as never);
  type?.sessions?.list("a".repeat(64));
  expect(runtime?.explain("Authentication required")).toBe(
    "Goose's provider rejected its API key or sign-in. Head to [Settings](buzz://settings?section=agents&provider=buzz.goose%2Fgoose) to check its provider.\n\ngoose said:\n> Authentication required",
  );
});

it("recommends a candidate only on a set-up provider whose live list has its model", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  vi.spyOn(GooseSetup.prototype, "providers").mockResolvedValue({
    providers: [
      { id: "provider-a", name: "A", configured: true },
      { id: "broken", name: "Broken", configured: true },
      { id: "unset", name: "Unset", configured: false },
    ],
  } as unknown as Awaited<ReturnType<GooseSetup["providers"]>>);
  const models = vi
    .spyOn(GooseSetup.prototype, "models")
    .mockImplementation(async (id) => {
      if (id === "broken") throw new Error("discovery failed");
      return [{ id: "model-a", label: "model-a" }] as Awaited<
        ReturnType<GooseSetup["models"]>
      >;
    });
  vi.spyOn(GooseSetup.prototype, "efforts").mockResolvedValue({
    current: "low",
    levels: ["low", "high"],
  });
  let type: AgentType | undefined;
  apply({
    pluginOwner: { id: "buzz.goose", revision: "r1" },
    host: { request: vi.fn() },
    agentProtection: { registerModels: vi.fn() },
    agents: {
      register: (registered: AgentType) => {
        type = registered;
      },
      relay: () => undefined,
    },
    effect: vi.fn(),
  } as never);
  const candidate = (provider: string, model: string, effort = "high") => ({
    harness: "goose",
    provider,
    model,
    effort,
    label: "Model A",
  });
  await expect(
    type?.recommends?.(candidate("provider-a", "model-a")),
  ).resolves.toBe(true);
  // The model is offered, but not on the candidate's thinking level, which
  // goose would refuse each turn.
  await expect(
    type?.recommends?.(candidate("provider-a", "model-a", "max")),
  ).resolves.toBe(false);
  // The provider is ready but doesn't offer the model.
  await expect(
    type?.recommends?.(candidate("provider-a", "model-z")),
  ).resolves.toBe(false);
  // Discovery fails; the pick treats a rejection as not ready.
  await expect(
    type?.recommends?.(candidate("broken", "model-a")),
  ).rejects.toThrow("discovery failed");
  // A provider not set up is never asked for its models.
  models.mockClear();
  await expect(type?.recommends?.(candidate("unset", "model-a"))).resolves.toBe(
    false,
  );
  expect(models).not.toHaveBeenCalled();
});

it("lists the recommended provider and model for a Recommended agent instead of Goose's shared default", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  setRuntimeRecommendation({
    candidates: [
      {
        harness: "goose",
        provider: "databricks",
        model: "databricks-recommended",
        effort: "high",
        label: "Recommended",
      },
    ],
  });
  vi.spyOn(GooseSetup.prototype, "providers").mockResolvedValue({
    defaults: { provider: "openai", model: "gpt-5" },
    providers: [
      { id: "openai", name: "OpenAI", configured: true, defaultModel: "gpt-5" },
      {
        id: "databricks",
        name: "Databricks",
        configured: true,
        defaultModel: "databricks-default",
      },
    ],
  } as unknown as Awaited<ReturnType<GooseSetup["providers"]>>);
  vi.spyOn(GooseSetup.prototype, "models").mockImplementation(async (id) =>
    id === "databricks"
      ? [
          { id: "databricks-recommended", label: "Recommended" },
          { id: "databricks-other", label: "Other" },
        ]
      : [{ id: "gpt-5", label: "GPT-5" }],
  );
  vi.spyOn(GooseSetup.prototype, "efforts").mockResolvedValue({
    current: "low",
    levels: ["low", "high"],
  });
  vi.spyOn(GooseSetup.prototype, "levels").mockImplementation((_p, ids) =>
    ids.map(() => Promise.resolve({ current: "low", levels: ["low", "high"] })),
  );
  let type: AgentType | undefined;
  apply({
    pluginOwner: { id: "buzz.goose", revision: "r1" },
    host: { request: vi.fn() },
    agentProtection: { registerModels: vi.fn() },
    agents: {
      register: (registered: AgentType) => {
        type = registered;
      },
      relay: () => undefined,
    },
    effect: vi.fn(),
  } as never);
  const listed = await type?.models?.({
    key: `${"a".repeat(64)}:wss://relay.test`,
    config: { preset: "recommended" },
  } as never);
  expect(listed).toMatchObject({
    current: "databricks-recommended",
    models: [{ id: "databricks-recommended" }, { id: "databricks-other" }],
  });
});
