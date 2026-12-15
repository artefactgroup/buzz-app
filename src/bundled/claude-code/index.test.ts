// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { SettingsCardsService } from "../../features/settings/service";
import type { AgentType } from "../../features/agents/service";
import { ClaudeRuntime } from "./runtime";
import { apply, inject } from "./index";
import { ClaudeAuth } from "./auth";
import { ClaudeSetup } from "./setup";
import type { ReactElement, FunctionComponent, ComponentProps } from "react";
import type { SettingsCard } from "../../features/settings/service";
import type { PageNavigation } from "../../features/navigation/service";
import { createNavigationController } from "../../features/navigation/controller";
import { createMemoryHistory } from "../../features/navigation/history";
import type { ClaudeConnection } from "./ClaudeSettings";
import { ClaudeDefaults } from "./defaults";
import { recommendedRun } from "../../features/agents/recommended";
import { invoke } from "@tauri-apps/api/core";
import { HostService, type Host } from "../../features/host/service";
import { bundledOwner } from "../../plugins/provenance";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: vi.fn(),
}));
/** `auth` makes `ClaudeAuth` one without `turnRecovery`, with its own
 * explanation, which misses an expired session. `signIn` makes it one that
 * signs in interactively. */
const custom = vi.hoisted(() => ({ auth: false, signIn: false }));
vi.mock("./auth", async (actual) => {
  const real = await actual<typeof import("./auth")>();
  class ClaudeAuth extends real.ClaudeAuth {
    override readonly signIn = custom.signIn ? async () => {} : undefined;
    override explainTurn(error: string, settings: string) {
      if (!custom.auth) return super.explainTurn(error, settings);
      return /not logged in/i.test(error)
        ? `Add credentials in [Settings](${settings}).`
        : error;
    }
  }
  // Hidden rather than overridden: an override would need the getter in
  // `ClaudeAuth`'s type.
  const policy = Object.getOwnPropertyDescriptor(
    real.ClaudeAuth.prototype,
    "turnRecovery",
  );
  Object.defineProperty(ClaudeAuth.prototype, "turnRecovery", {
    get(this: object): unknown {
      return custom.auth ? undefined : policy?.get?.call(this);
    },
  });
  return { ...real, ClaudeAuth };
});
const runtimeHosts = vi.hoisted(() => [] as unknown[]);
vi.mock("./runtime", async (original) => {
  const actual = await original<typeof import("./runtime")>();
  class Recorded extends actual.ClaudeRuntime {
    constructor(...args: ConstructorParameters<typeof actual.ClaudeRuntime>) {
      super(...args);
      runtimeHosts.push(args[0]);
    }
  }
  return { ...actual, ClaudeRuntime: Recorded };
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(custom, { auth: false, signIn: false });
});

it.each([true, false])(
  "contributes auth-owned settings only when supplied (settings=%s)",
  async (settings) => {
    if (!settings)
      vi.spyOn(ClaudeAuth.prototype, "Settings", "get").mockReturnValue(
        undefined,
      );
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const root = new Context();
    root.provide("pluginStatus", {
      isActive: () => true,
      subscribe: () => () => {},
    });
    root.provide("agents", {
      register: vi.fn(),
      relay: () => undefined,
    } as never);
    root.provide("host", { request: vi.fn() } as never);
    root.provide("agentProtection", { registerModels: vi.fn() } as never);
    const controller = createNavigationController(createMemoryHistory());
    const navigation = controller.navigation;
    root.provide("navigation", navigation);
    const cards = new SettingsCardsService(root);
    const scope = root.extend({
      pluginOwner: { id: "buzz.claude-code", revision: "r1" },
    });
    const fiber = scope.plugin({ apply, inject });
    try {
      await fiber.await();
      expect(cards.snapshot()).toMatchObject(
        settings
          ? [
              {
                key: "buzz.claude-code/credentials",
                title: "Claude",
                group: "Plugins",
              },
            ]
          : [],
      );
      if (settings) {
        const parent = {
          version: 1,
          kind: "settings",
          section: "buzz.claude-code/credentials",
          scope: null,
        } as const;
        const Card = cards.snapshot()[0]?.component as FunctionComponent<
          ComponentProps<SettingsCard["component"]>
        >;
        const presentation = () => {
          const { entry, attempt } = navigation.snapshot();
          controller.complete(attempt, { status: "opened" });
          const page = {
            target: entry.target,
            signal: attempt.signal,
          } as PageNavigation;
          return (
            Card({ active: () => true, navigation: page }) as ReactElement<{
              connection: ClaudeConnection;
            }>
          ).props.connection;
        };
        void navigation.open(parent);
        presentation().onOpenChange(true);
        expect(navigation.snapshot().entry.target).toEqual({
          ...parent,
          route: { version: 1, params: "connect" },
        });
        expect(presentation().open).toBe(true);
        navigation.back();
        expect(presentation().open).toBe(false);
        navigation.forward();
        expect(presentation().open).toBe(true);
        presentation().onOpenChange(false);
        expect(navigation.snapshot().entry.target).toEqual(parent);
        expect(navigation.snapshot().canGoForward).toBe(false);
      }
      await fiber.dispose();
      expect(cards.snapshot()).toEqual([]);
    } finally {
      controller.dispose();
      await root.fiber.dispose();
    }
  },
);

it("observes saved sessions with the live status of running ones", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const agent = "a".repeat(64);
  vi.spyOn(ClaudeRuntime.prototype, "conversations").mockReturnValue([
    {
      key: "room/r",
      agent,
      sessionId: "s1",
      channelId: "room",
      root: "r",
      at: 3,
    },
    { key: "dm", agent, sessionId: "s2", channelId: "dm", at: 2 },
    { key: "old", agent, sessionId: "s3", channelId: "old", at: 1 },
    {
      key: "@community",
      agent,
      sessionId: "shared",
      channelId: "old",
      community: true,
      at: 4,
    },
  ]);
  vi.spyOn(ClaudeRuntime.prototype, "sessions").mockReturnValue([
    { key: "room/r", busy: true },
    { key: "dm", busy: false },
  ]);
  let type: AgentType | undefined;
  apply({
    settingsCards: { register: vi.fn() },
    agentProtection: { registerModels: vi.fn() },
    pluginOwner: { id: "buzz.claude-code", revision: "r1" },
    host: { request: vi.fn() },
    agents: {
      register: (registered: AgentType) => {
        type = registered;
      },
      relay: () => undefined,
    },
    effect: vi.fn(),
  } as never);
  expect(type?.sessions?.list(agent)).toEqual([
    { channelId: "room", root: "r", at: 3, status: "Working" },
    { channelId: "dm", at: 2, status: "Idle" },
    // A conversation with no running process is unobserved, not idle.
    { channelId: "old", at: 1 },
    { channelId: "old", community: true, at: 4 },
  ]);
});

const CLAUDE = "buzz.claude-code/claude-code";
/** The Claude type as `apply` registers it, with these agents running. */
function signInType() {
  let type: AgentType | undefined;
  apply({
    settingsCards: { register: vi.fn() },
    agentProtection: { registerModels: vi.fn() },
    pluginOwner: { id: "buzz.claude-code", revision: "r1" },
    host: { request: vi.fn() },
    agents: {
      register: (registered: AgentType) => {
        type = registered;
      },
      relay: () => undefined,
      snapshot: () => ({
        running: [
          { key: "here", type: CLAUDE },
          { key: "keyed", type: CLAUDE },
          { key: "guarded", type: CLAUDE, protection: true },
          { key: "remote", type: CLAUDE },
        ],
      }),
      executionBinding: (key: string) =>
        key === "remote" ? { target: "t" } : undefined,
    },
    effect: vi.fn(),
  } as never);
  return type;
}

/** What `claude auth status` says of the person's own setup. */
const ownSetup = (answer: object | undefined) =>
  vi
    .spyOn(
      ClaudeAuth.prototype as unknown as {
        connection(): Promise<object | undefined>;
      },
      "connection",
    )
    .mockResolvedValue(answer);

it("says Claude can sign in again once its own setup has a new sign-in, asked as Buzz is focused again, for agents that run here", async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    ownSetup({});
    const answers: (string | undefined)[] = [undefined, undefined, "new"];
    vi.spyOn(ClaudeAuth.prototype, "login").mockImplementation(async () =>
      answers.length > 1 ? answers.shift() : answers[0],
    );
    const listener = vi.fn();
    const stop = signInType()?.credentialsRenewed?.(listener);
    // Still expired.
    globalThis.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(listener).not.toHaveBeenCalled();
    // Fixed in the Claude CLI, noticed as Buzz is focused again.
    globalThis.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(listener).toHaveBeenCalledOnce();
    const covers = listener.mock.calls[0]?.[0] as (key: string) => boolean;
    expect(covers("here")).toBe(true);
    expect(covers("remote")).toBe(false);
    // The same sign-in is not news.
    globalThis.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(listener).toHaveBeenCalledOnce();
    stop?.();
  } finally {
    vi.useRealTimers();
  }
});

it("takes Claude's first answer as the sign-in turns began with, even after a check it couldn't answer", async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    ownSetup({});
    const answers: (() => Promise<string | undefined>)[] = [
      async () => {
        throw new Error("Claude could not say");
      },
    ];
    vi.spyOn(ClaudeAuth.prototype, "login").mockImplementation(() =>
      (answers.shift() ?? (async () => "same"))(),
    );
    const listener = vi.fn();
    const stop = signInType()?.credentialsRenewed?.(listener);
    globalThis.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    globalThis.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(listener).not.toHaveBeenCalled();
    stop?.();
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["a sign-out Claude reports", true],
  ["a check Claude couldn't answer", false],
])("counts the same sign-in again as new only after %s", async (_, renewed) => {
  vi.useFakeTimers();
  try {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    ownSetup({});
    // A sign-in without an expiry reads as "" each time.
    const answers: (() => Promise<string | undefined>)[] = [
      async () => "",
      renewed
        ? async () => undefined
        : async () => {
            throw new Error("Claude could not say");
          },
    ];
    vi.spyOn(ClaudeAuth.prototype, "login").mockImplementation(() =>
      (answers.shift() ?? (async () => ""))(),
    );
    const listener = vi.fn();
    const stop = signInType()?.credentialsRenewed?.(listener);
    globalThis.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(listener).not.toHaveBeenCalled();
    globalThis.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(listener).toHaveBeenCalledTimes(renewed ? 1 : 0);
    stop?.();
  } finally {
    vi.useRealTimers();
  }
});

it("says Claude can sign in again once a key is saved, for agents that run here", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  vi.spyOn(ClaudeAuth.prototype, "login").mockResolvedValue(undefined);
  let saved = () => {};
  vi.spyOn(ClaudeAuth.prototype, "onSaved").mockImplementation((listener) => {
    saved = listener;
    return () => {};
  });
  const listener = vi.fn();
  const stop = signInType()?.credentialsRenewed?.(listener);
  saved();
  expect(listener).toHaveBeenCalledOnce();
  const covers = listener.mock.calls[0]?.[0] as (key: string) => boolean;
  expect(["here", "guarded", "remote"].filter(covers)).toEqual([
    "here",
    "guarded",
  ]);
  stop?.();
});

it("offers every local agent's turns on a sign-in Buzz sees when a build's own authentication lacks the newer sign-in hooks", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const proto = ClaudeAuth.prototype as unknown as Record<string, unknown>;
  const methods = ["login", "onSaved"] as const;
  for (const name of methods)
    Object.defineProperty(proto, name, {
      value: undefined,
      configurable: true,
    });
  try {
    let signedIn = () => {};
    const off = vi.fn();
    vi.spyOn(ClaudeSetup.prototype, "onSignedIn").mockImplementation(
      (listener) => {
        signedIn = listener;
        return off;
      },
    );
    const listener = vi.fn();
    const stop = signInType()?.credentialsRenewed?.(listener);
    expect(listener).not.toHaveBeenCalled();
    signedIn();
    expect(listener).toHaveBeenCalledOnce();
    const covers = listener.mock.calls[0]?.[0] as (key: string) => boolean;
    expect(["here", "keyed", "guarded", "remote"].filter(covers)).toEqual([
      "here",
      "keyed",
      "guarded",
    ]);
    stop?.();
    expect(off).toHaveBeenCalledOnce();
  } finally {
    for (const name of methods) delete proto[name];
  }
});

it("declares its harness to the gateway for attribution only, so the route never holds or fails a turn", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  let type: AgentType | undefined;
  apply({
    settingsCards: { register: vi.fn() },
    agentProtection: { registerModels: vi.fn() },
    pluginOwner: { id: "buzz.claude-code", revision: "r1" },
    host: { request: vi.fn() },
    agents: {
      register: (registered: AgentType) => {
        type = registered;
      },
      relay: () => undefined,
    },
    effect: vi.fn(),
  } as never);
  expect(type?.gateway).toEqual({
    harness: "claude-code",
    mode: "attribution",
  });
});

it("shares a Claude agent's model as the claude runtime and imports it back", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  let type: AgentType | undefined;
  apply({
    settingsCards: { register: vi.fn() },
    agentProtection: { registerModels: vi.fn() },
    pluginOwner: { id: "buzz.claude-code", revision: "r1" },
    host: { request: vi.fn() },
    agents: {
      register: (registered: AgentType) => {
        type = registered;
      },
      relay: () => undefined,
    },
    effect: vi.fn(),
  } as never);
  expect(type?.skillFolders).toEqual(["~/.claude/skills"]);
  const shared = type?.exportShared?.({ model: "opus", workspace: "/private" });
  expect(shared).toEqual({ runtime: "claude", model: "opus" });
  expect(type?.importShared?.(shared ?? { model: "" })).toMatchObject({
    model: "opus",
    workspace: "~/.buzz",
  });
  expect(
    type?.importShared?.({ runtime: "goose", model: "opus" }),
  ).toBeUndefined();
});

it.each([
  ["a saved key", true],
  ["no saved key", false],
])("lists review models only with a saved key (%s)", async (_, saved) => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  vi.spyOn(ClaudeAuth.prototype, "has").mockResolvedValue(saved);
  vi.spyOn(ClaudeSetup.prototype, "catalog").mockResolvedValue([
    { value: "opus", displayName: "Opus" },
    { value: "haiku" },
  ] as never);
  const registerModels = vi.fn();
  apply({
    settingsCards: { register: vi.fn() },
    agentProtection: { registerModels },
    pluginOwner: { id: "buzz.claude-code", revision: "r1" },
    host: { request: vi.fn() },
    agents: { register: vi.fn(), relay: () => undefined },
    effect: vi.fn(),
  } as never);
  await expect(registerModels.mock.calls[0]?.[0].models()).resolves.toEqual(
    saved
      ? [
          { id: "opus", label: "Opus" },
          { id: "haiku", label: "haiku" },
        ]
      : [],
  );
});

/** The runtime the plugin makes, whose `explain` words failed turns'
 * reports. */
function pluginRuntime() {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  // The runtime the plugin made, as its sessions list reads it.
  let runtime: ClaudeRuntime | undefined;
  vi.spyOn(ClaudeRuntime.prototype, "conversations").mockImplementation(
    function (this: ClaudeRuntime) {
      runtime = this;
      return [];
    },
  );
  vi.spyOn(ClaudeRuntime.prototype, "sessions").mockReturnValue([]);
  let type: AgentType | undefined;
  apply({
    settingsCards: { register: vi.fn() },
    agentProtection: { registerModels: vi.fn() },
    pluginOwner: { id: "buzz.claude-code", revision: "r1" },
    host: { request: vi.fn() },
    agents: {
      register: (registered: AgentType) => {
        type = registered;
      },
      relay: () => undefined,
    },
    effect: vi.fn(),
  } as never);
  type?.sessions?.list("a".repeat(64));
  if (!runtime) throw new Error("the plugin made no runtime");
  return runtime;
}

/** As a turn fails once a sign-in ran out, though setup still finds it. */
const EXPIRED =
  "Failed to authenticate: OAuth session expired and could not be refreshed";

it.each([true, false])(
  "links failed turns to the available auth setup (settings=%s)",
  async (keySettings) => {
    if (!keySettings)
      vi.spyOn(ClaudeAuth.prototype, "Settings", "get").mockReturnValue(
        undefined,
      );
    const runtime = pluginRuntime();
    const settings = keySettings
      ? "buzz://settings?section=buzz.claude-code%2Fcredentials"
      : "buzz://settings?section=agents&provider=buzz.claude-code%2Fclaude-code";
    const missing = await new ClaudeAuth(undefined)
      .authorize(async () => {
        throw new Error("unreachable");
      }, true)("claude")
      .then(
        () => "",
        (error: unknown) => String(error),
      );
    // Buzz refused to start Claude: there are no words of Claude's to quote.
    expect(runtime.explain(missing)).toBe(
      `Claude is missing an API key. Head to [Settings](${settings}) to add one.`,
    );
    expect(runtime.explain("Invalid API key · Fix external API key")).toBe(
      `Anthropic rejected Claude's API key. It may have been revoked or run out of credit. Head to [Settings](${settings}) to replace it.\n\nClaude said:\n> Invalid API key · Fix external API key`,
    );
    const recovery = runtime.explain(EXPIRED);
    expect(recovery).toContain(`[Settings](${settings})`);
    expect(recovery).toContain("Claude CLI");
    expect(recovery).toContain(`\n\nClaude said:\n> ${EXPIRED}`);
    expect(runtime.explain("Error: overloaded")).toBe("Error: overloaded");
    // The same failures keep their turns to offer once Claude signs in again.
    expect(runtime.signedOut(missing)).toBe(true);
    expect(runtime.signedOut(EXPIRED)).toBe(true);
    expect(runtime.signedOut("Error: overloaded")).toBe(false);
  },
);

it("explains an expired sign-in for an auth without turnRecovery that signs in interactively, though its own explanation misses it", () => {
  Object.assign(custom, { auth: true, signIn: true });
  vi.spyOn(ClaudeAuth.prototype, "Settings", "get").mockReturnValue(undefined);
  const settings =
    "buzz://settings?section=agents&provider=buzz.claude-code%2Fclaude-code";
  const report = pluginRuntime().explain(EXPIRED);
  // The shared explanation for a sign-in: no key, no CLI, and Claude quoted.
  expect(report).toContain(`[Settings](${settings}) to sign in`);
  expect(report).not.toMatch(/key|CLI/i);
  expect(report).toContain(`\n\nClaude said:\n> ${EXPIRED}`);
});

it("keeps the own explanation of an auth with neither turnRecovery nor an interactive sign-in", () => {
  custom.auth = true;
  vi.spyOn(ClaudeAuth.prototype, "Settings", "get").mockReturnValue(undefined);
  const settings =
    "buzz://settings?section=agents&provider=buzz.claude-code%2Fclaude-code";
  const runtime = pluginRuntime();
  // That auth's own words, which are this file's, then Claude quoted.
  const own = runtime.explain("Not logged in · Please run /login");
  expect(own).toContain(`Add credentials in [Settings](${settings})`);
  expect(own).toContain(
    "\n\nClaude said:\n> Not logged in · Please run /login",
  );
  expect(runtime.explain(EXPIRED)).toBe(EXPIRED);
});

it("recommends a candidate only when Claude is signed in and lists its model and level", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  let ready = true;
  // As a check of the installed Claude reports its sign-in.
  vi.spyOn(ClaudeSetup.prototype, "check").mockImplementation(
    async function (this: { state: object }) {
      this.state = {
        ...this.state,
        status: { state: ready ? "ready" : "signed-out" },
      };
    },
  );
  vi.spyOn(ClaudeSetup.prototype, "catalog").mockResolvedValue([
    // An alias resolves to the pinned model a candidate may name.
    {
      value: "opus",
      resolvedModel: "model-a",
      supportsEffort: true,
      supportedEffortLevels: ["low", "high"],
    },
    { value: "model-b" },
  ] as never);
  let type: AgentType | undefined;
  apply({
    settingsCards: { register: vi.fn() },
    agentProtection: { registerModels: vi.fn() },
    pluginOwner: { id: "buzz.claude-code", revision: "r1" },
    host: { request: vi.fn() },
    agents: {
      register: (registered: AgentType) => {
        type = registered;
      },
      relay: () => undefined,
    },
    effect: vi.fn(),
  } as never);
  const candidate = (model: string, effort = "high") => ({
    harness: "claude-code",
    model,
    effort,
    label: "Model A",
  });
  await expect(type?.recommends?.(candidate("model-a"))).resolves.toBe(true);
  await expect(type?.recommends?.(candidate("opus"))).resolves.toBe(true);
  // A model without levels takes none; one with them needs the candidate's.
  await expect(type?.recommends?.(candidate("model-b"))).resolves.toBe(true);
  await expect(type?.recommends?.(candidate("model-a", "max"))).resolves.toBe(
    false,
  );
  await expect(type?.recommends?.(candidate("model-z"))).resolves.toBe(false);
  // Signed out: a fresh setup's check says so, and nothing is listed.
  ready = false;
  const signedOut = new ClaudeSetup(vi.fn() as never);
  await expect(signedOut.offers(candidate("model-a"))).resolves.toBe(false);
  // A check that failed, or a model list that came back empty, says nothing
  // either way: the answer is unsure, so it rejects.
  vi.mocked(ClaudeSetup.prototype.check).mockImplementation(
    async function (this: { state: object }) {
      this.state = {
        ...this.state,
        status: { state: "error", message: "timed out" },
      };
    },
  );
  await expect(
    new ClaudeSetup(vi.fn() as never).offers(candidate("model-a")),
  ).rejects.toThrow("Claude couldn't say whether it is ready");
  ready = true;
  vi.mocked(ClaudeSetup.prototype.check).mockImplementation(
    async function (this: { state: object }) {
      this.state = { ...this.state, status: { state: "ready" } };
    },
  );
  vi.mocked(ClaudeSetup.prototype.catalog).mockResolvedValue([]);
  await expect(
    new ClaudeSetup(vi.fn() as never).offers(candidate("model-a")),
  ).rejects.toThrow("Claude didn't list its models");
});

it("waits for a refresh under way instead of answering from the last check", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  let finish = () => {};
  // As a refresh that finds Claude signed out, while the last check said ready.
  vi.spyOn(ClaudeSetup.prototype, "check").mockImplementation(function (this: {
    state: object;
  }) {
    return new Promise<void>((resolve) => {
      finish = () => {
        this.state = {
          ...this.state,
          status: { state: "signed-out", version: "1" },
          checking: false,
        };
        resolve();
      };
    });
  });
  vi.spyOn(ClaudeSetup.prototype, "catalog").mockResolvedValue([
    { value: "model-a" },
  ] as never);
  const setup = new ClaudeSetup(vi.fn() as never);
  Object.assign(setup, {
    state: {
      ...setup.snapshot(),
      status: { state: "ready", version: "1" },
      checking: true,
    },
  });
  let answered: boolean | undefined;
  const offered = setup
    .offers({ model: "model-a", effort: "high" })
    .then((value) => {
      answered = value;
    });
  await Promise.resolve();
  await Promise.resolve();
  expect(answered).toBeUndefined();
  finish();
  await offered;
  expect(answered).toBe(false);
});

it("runs an agent on Recommended on the candidate, else on the device default", async () => {
  vi.stubEnv(
    "VITE_BUZZ_RECOMMENDED_AGENT",
    JSON.stringify([
      { harness: "claude-code", model: "model-a", effort: "high", label: "A" },
    ]),
  );
  try {
    const data = new Map<string, string>();
    const storage = {
      keys: () => [...data.keys()],
      get: (key: string) => data.get(key) ?? null,
      read: async (key: string) => data.get(key) ?? null,
      scan: async (prefix: string) =>
        Object.fromEntries([...data].filter(([key]) => key.startsWith(prefix))),
      set: async (key: string, value: string | null) => {
        if (value === null) data.delete(key);
        else data.set(key, value);
      },
      add: async (_key: string, value: string) => value,
    };
    let offered = true;
    const run = recommendedRun("claude-code", async () => offered);
    const defaults = new ClaudeDefaults(storage, run);
    await defaults.save({ model: "model-d", effort: "low" });
    const saved = { preset: "recommended", instructions: "Be brief." };
    // Until found it inherits the device default, as a blank agent does.
    expect(defaults.resolve(saved).model).toBe("model-d");
    // The runtime, which resolved it before the finding, is told to again.
    const changed = vi.fn();
    defaults.subscribe(changed);
    await run.find();
    expect(changed).toHaveBeenCalled();
    expect(defaults.resolve(saved)).toMatchObject({
      model: "model-a",
      effort: "high",
    });
    // Off Recommended, its own settings are untouched.
    expect(defaults.resolve({ model: "own" }).model).toBe("own");
    offered = false;
    const none = recommendedRun("claude-code", async () => offered);
    await none.find();
    expect(new ClaudeDefaults(storage, none).resolve(saved).model).toBe(
      "model-d",
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

it("finds what an agent on Recommended runs on before its first run here", async () => {
  vi.stubEnv(
    "VITE_BUZZ_RECOMMENDED_AGENT",
    JSON.stringify([
      { harness: "claude-code", model: "model-a", effort: "high", label: "A" },
    ]),
  );
  try {
    const offered = vi.fn(async () => true);
    const run = recommendedRun("claude-code", offered);
    const data = new Map<string, string>();
    const defaults = new ClaudeDefaults(
      {
        keys: () => [...data.keys()],
        get: (key: string) => data.get(key) ?? null,
        read: async (key: string) => data.get(key) ?? null,
        scan: async () => ({}),
        set: async () => {},
        add: async (_key: string, value: string) => value,
      },
      run,
    );
    // Off Recommended it asks nothing.
    await defaults.follow({ model: "own" });
    expect(offered).not.toHaveBeenCalled();
    const saved = { preset: "recommended" };
    await defaults.follow(saved);
    expect(defaults.resolve(saved)).toMatchObject({
      model: "model-a",
      effort: "high",
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("lets its runtime read Claude's own config, to leave out a server of the same name", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const config = new TextEncoder().encode('{"mcpServers":{"docs":{}}}');
  const readFile = vi.fn(async () => config);
  apply({
    settingsCards: { register: vi.fn() },
    agentProtection: { registerModels: vi.fn() },
    pluginOwner: { id: "buzz.claude-code", revision: "r1" },
    host: { request: vi.fn(), readFile },
    agents: { register: vi.fn(), relay: () => undefined },
    effect: vi.fn(),
  } as never);
  const host = runtimeHosts.at(-1) as {
    readFile?: (path: string) => Promise<Uint8Array>;
  };
  await expect(host.readFile?.("~/.claude.json")).resolves.toBe(config);
  expect(readFile).toHaveBeenCalledWith("~/.claude.json", undefined);
});

it.each([
  ["/cfg", "/cfg/.claude.json", "/cfg/settings.json"],
  [null, "~/.claude.json", "~/.claude/settings.json"],
])(
  "reads Claude's own MCP config where CLAUDE_CONFIG_DIR (%s) puts it",
  async (folder, user, settings) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const config = new TextEncoder().encode('{"mcpServers":{"gh":{}}}');
    const readFile = vi.fn(async (path: string) => {
      if (path !== user) throw new Error("No such file");
      return config;
    });
    const envFolder = vi.fn(async () => folder);
    const register = vi.fn();
    apply({
      settingsCards: { register: vi.fn() },
      agentProtection: { registerModels: vi.fn() },
      pluginOwner: { id: "buzz.claude-code", revision: "r1" },
      host: { request: vi.fn(), readFile, envFolder },
      agents: { register, relay: () => undefined },
      effect: vi.fn(),
    } as never);
    const host = runtimeHosts.at(-1) as {
      readFile: (path: string) => Promise<Uint8Array>;
    };
    await expect(host.readFile("~/.claude.json")).resolves.toBe(config);
    await expect(host.readFile("~/.claude/settings.json")).rejects.toThrow();
    expect(readFile.mock.calls.map(([path]) => path)).toEqual([user, settings]);
    // Only Claude's config moves with it, not a path that starts alike.
    for (const path of [
      "~/.buzz/notes.md",
      "~/.claude-foo/x.json",
      "~/.claude.json.bak",
    ]) {
      await host.readFile(path).catch(() => {});
      expect(readFile).toHaveBeenLastCalledWith(path, undefined);
    }
    expect(envFolder).toHaveBeenCalledWith("claude", "CLAUDE_CONFIG_DIR");
  },
);

it("gives the runtime a bundled host's file writes", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const root = new Context();
  new HostService(root);
  let host!: Host;
  await root
    .extend({
      pluginOwner: bundledOwner({
        id: "buzz.claude-code",
        revision: "bundled",
      }),
    })
    .plugin({
      inject: ["host"],
      apply: (ctx: Context) => {
        host = ctx.host;
      },
    });
  apply({
    settingsCards: { register: vi.fn() },
    agentProtection: { registerModels: vi.fn() },
    pluginOwner: { id: "buzz.claude-code", revision: "bundled" },
    // Still the plugin's own host, without the processes that would start.
    host: Object.assign(Object.create(host), { spawn: undefined }),
    agents: { register: vi.fn(), relay: () => undefined },
    effect: vi.fn(),
  } as never);
  const runtime = runtimeHosts.at(-1) as {
    removeFile?: (path: string) => Promise<void>;
    writeFile?: unknown;
  };
  expect(runtime.writeFile).toBeTypeOf("function");
  vi.mocked(invoke).mockResolvedValue(undefined);
  await runtime.removeFile?.("/a");
  expect(invoke).toHaveBeenCalledWith("plugin_host_remove_file", {
    id: "buzz.claude-code",
    revision: "bundled",
    path: "/a",
  });
});
