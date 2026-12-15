import { afterEach, expect, it, vi } from "vitest";
import type { RelayEvent } from "../relay/events";
import {
  type ControllerDecision,
  type ControllerInput,
  type ControllerTools,
  Controllers,
  decide,
} from "./controller";
import { bundledOwner, issuedOwner } from "../../plugins/provenance";
import { setup } from "./service-setup";
import { CONTROLLER_PREFIX, recordKey } from "./store";
import { bot, channel, event, viewer } from "./service-testing";

afterEach(() => vi.useRealTimers());

/** The agents service as an installed plugin's scope sees it. */
const scopes = new WeakMap<object, ReturnType<typeof setupScope>>();
const setupScope = (harness: Awaited<ReturnType<typeof setup>>) =>
  harness.ctx.extend({
    pluginOwner: issuedOwner({ id: "example.v3", revision: "one" }),
  }).agents as typeof harness.service;
const installed = (harness: Awaited<ReturnType<typeof setup>>) => {
  const scope = scopes.get(harness) ?? setupScope(harness);
  scopes.set(harness, scope);
  return scope;
};
/** The agents service as the Attention tab, a bundled plugin, sees it. */
const chooser = (harness: Awaited<ReturnType<typeof setup>>) =>
  harness.ctx.extend({
    pluginOwner: bundledOwner({ id: "buzz.watching", revision: "bundled" }),
  }).agents;

/** A message the echo type's default watch matches. */
const deploy = (id: string, patch: Partial<RelayEvent> = {}) =>
  event(id, {
    content: "deploy",
    ...patch,
    tags: [["h", channel], ["t", "deploy"], ...(patch.tags ?? [])],
  });

type Answer = (
  input: ControllerInput & { tools: ControllerTools },
) => ControllerDecision | Promise<ControllerDecision>;

/** Registers a controller as a plugin does; gives its stored id. */
function register(harness: Awaited<ReturnType<typeof setup>>, answer: Answer) {
  const route = vi.fn(answer);
  installed(harness).registerController({ id: "test", title: "Test", route });
  const id = harness.service.controllers()[0]?.id;
  if (!id) throw new Error("The controller did not register");
  return { route, id };
}

async function agentWith(answer: Answer) {
  const harness = await setup();
  const { route, id } = register(harness, answer);
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, id);
  return { ...harness, route };
}

it("drops a watch's wake its controller drops, and starts no turn", async () => {
  const { emit, run, route } = await agentWith(() => ({ type: "drop" }));
  emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  expect(route.mock.calls[0]?.[0].trigger).toMatchObject({
    type: "watch",
    slug: "watch/channel",
  });
  expect(route.mock.calls[0]?.[0].agent.relay).toMatch(/^wss?:\/\//);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(run).not.toHaveBeenCalled();
});

it("starts the turn a controller asks for, with its note", async () => {
  const { emit, run } = await agentWith(() => ({
    type: "turn",
    note: "routed",
  }));
  emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect(run.mock.calls[0]?.[0].trigger).toMatchObject({
    type: "watch",
    slug: "watch/channel",
  });
});

it("goes on as before when the controller says default or fails", async () => {
  const { emit, run, route } = await agentWith(() => {
    throw new Error("broken");
  });
  emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect(route).toHaveBeenCalledTimes(1);
});

it("handles a wake without a turn when the controller handled it", async () => {
  const { emit, run, route } = await agentWith(() => ({
    type: "handled",
    summary: "done",
  }));
  emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(run).not.toHaveBeenCalled();
});

it("routes the owner's mention through the controller", async () => {
  const { emit, run, route } = await agentWith(({ trigger }) =>
    trigger.type === "mention" ? { type: "turn" } : { type: "drop" },
  );
  emit({
    events: [
      event("m", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect(route.mock.calls[0]?.[0].trigger.type).toBe("mention");
  expect(run.mock.calls[0]?.[0].trigger.type).toBe("mention");
});

it("asks no controller for an agent that chose none, or one not registered", async () => {
  const harness = await setup();
  const { route } = register(harness, () => ({ type: "drop" }));
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, "not.registered");
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(route).not.toHaveBeenCalled();
  expect(harness.service.find(bot)?.controller).toBe("not.registered");
  await chooser(harness).setController?.(bot, null);
  expect(harness.service.find(bot)).not.toHaveProperty("controller");
});

it("asks no controller while Attention is off, and keeps the choice", async () => {
  const harness = await agentWith(() => ({ type: "drop" }));
  await harness.watching?.dispose();
  harness.emit({
    events: [
      event("m", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(harness.route).not.toHaveBeenCalled();
  expect(harness.service.find(bot)?.controller).toBeDefined();
});

it("lets only Buzz itself choose an agent's controller", async () => {
  const harness = await setup();
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await expect(
    harness.plugin.agents.setController?.(bot, "test.controller"),
  ).rejects.toThrow(/Only Buzz itself/);
  // Nor a scope with no owner at all.
  await expect(
    harness.service.setController(bot, "test.controller"),
  ).rejects.toThrow(/Only Buzz itself/);
  expect(harness.service.find(bot)).not.toHaveProperty("controller");
});

it("keeps the choice outside the agent's record, which older builds rewrite", async () => {
  const harness = await setup();
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, "test.controller");
  expect(harness.storage.get(recordKey(bot))).not.toContain("test.controller");
  expect(harness.storage.get(`${CONTROLLER_PREFIX}${bot}`)).toBe(
    "test.controller",
  );
  expect(harness.service.find(bot)?.controller).toBe("test.controller");
});

it("keeps only an answer's own fields, so it can't pass for the host's turn", async () => {
  const input = {
    agent: { key: bot, name: "Echo", pubkey: bot, relay: "wss://example.com" },
    trigger: { type: "mention", event: event("m") } as const,
  };
  const posing = {
    id: "posing",
    title: "Posing",
    route: () =>
      ({ type: "turn", note: "hi", fallback: true }) as ControllerDecision,
  };
  await expect(
    decide(posing, input, new AbortController().signal),
  ).resolves.toEqual({ type: "turn", note: "hi" });
});

it("ignores an answer held behind an earlier wake once the owner chooses again", async () => {
  let first!: (decision: ControllerDecision) => void;
  let asked = 0;
  const harness = await agentWith(() => {
    asked += 1;
    return asked === 1
      ? new Promise<ControllerDecision>((resolve) => (first = resolve))
      : { type: "drop" };
  });
  harness.emit({ events: [deploy("w1")] });
  await vi.waitFor(() => expect(first).toBeDefined());
  harness.emit({ events: [deploy("w2")] });
  await vi.waitFor(() => expect(asked).toBe(2));
  // The second wake's drop waits behind the first; the owner chooses the
  // same controller again meanwhile.
  const id = harness.service.find(bot)?.controller ?? "";
  await chooser(harness).setController?.(bot, id);
  first({ type: "drop" });
  // Neither answer applies: both wakes go on as built in.
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(2));
});

it("keeps the host's turn for a stale answer from a controller that acted", async () => {
  let first!: (decision: ControllerDecision) => void;
  let asked = 0;
  const harness = await agentWith(async ({ tools }) => {
    asked += 1;
    if (asked === 1)
      return new Promise<ControllerDecision>((resolve) => (first = resolve));
    // Not known to only read, so it counts as acting.
    await tools.callTool("no_such_tool");
    return { type: "handled" };
  });
  harness.emit({ events: [deploy("w1")] });
  await vi.waitFor(() => expect(first).toBeDefined());
  harness.emit({ events: [deploy("w2")] });
  await vi.waitFor(() => expect(asked).toBe(2));
  const id = harness.service.find(bot)?.controller ?? "";
  await chooser(harness).setController?.(bot, id);
  first({ type: "drop" });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(2));
  const notes = harness.run.mock.calls
    .map(([delivery]) => delivery.agent.notes?.(channel) ?? [])
    .flat();
  expect(notes.join("\n")).toMatch(/calling no_such_tool/);
});

it("keeps what a controller called with its answer, for when it goes stale", async () => {
  const input = {
    agent: { key: bot, name: "Echo", pubkey: bot, relay: "wss://example.com" },
    trigger: { type: "mention", event: event("m") } as const,
  };
  const acting = {
    id: "acting",
    title: "Acting",
    route: ({ acted }: ControllerInput) => {
      acted?.("send");
      return { type: "handled" } as const;
    },
  };
  const decided = await decide(acting, input, new AbortController().signal);
  expect(decided).toMatchObject({
    type: "handled",
    ifStale: { type: "turn", fallback: true },
  });
});

it("treats a slow or invalid answer as default", async () => {
  const input = {
    agent: { key: bot, name: "Echo", pubkey: bot, relay: "wss://example.com" },
    trigger: { type: "mention", event: event("m") } as const,
  };
  const never = {
    id: "slow",
    title: "Slow",
    route: () => new Promise<never>(() => {}),
  };
  await expect(
    decide(never, input, new AbortController().signal, 10),
  ).resolves.toEqual({
    type: "default",
  });
  const odd = {
    id: "odd",
    title: "Odd",
    route: () => ({ type: "launch" }) as never,
  };
  await expect(
    decide(odd, input, new AbortController().signal),
  ).resolves.toEqual({
    type: "default",
  });
});

it("refuses a second controller with the same id, and forgets one removed", () => {
  const controllers = new Controllers();
  const one = {
    id: "a",
    title: "A",
    route: () => ({ type: "default" }) as const,
  };
  const remove = controllers.add(one);
  expect(() => controllers.add({ ...one })).toThrow(/already registered/);
  remove();
  expect(controllers.get("a")).toBeUndefined();
});

it("registers a plugin's controller under a qualified id, once", async () => {
  const harness = await setup();
  const { id } = register(harness, () => ({ type: "default" }));
  expect(id).toMatch(/\/test$/);
  expect(harness.service.controllers()).toEqual([{ id, title: "Test" }]);
  expect(harness.service.snapshot().controllers).toEqual([
    { id, title: "Test" },
  ]);
  expect(() =>
    installed(harness).registerController({
      id: "test",
      title: "Again",
      route: () => ({ type: "default" }),
    }),
  ).toThrow(/already registered/);
  expect(() =>
    installed(harness).registerController({
      id: "Bad Id",
      title: "Bad",
      route: () => ({ type: "default" }),
    }),
  ).toThrow(/needs an id/);
  // A scope the runtime didn't issue can't name a controller.
  expect(() =>
    harness.service.registerController({
      id: "rogue",
      title: "Rogue",
      route: () => ({ type: "default" }),
    }),
  ).toThrow(/Only an installed plugin/);
});

it("lets a controller call Buzz tools as the agent while it decides", async () => {
  const seen: unknown[] = [];
  const { emit, run, route } = await agentWith(async ({ tools }) => {
    seen.push(await tools.callTool("mem_get"));
    seen.push(await tools.callTool("no_such_tool"));
    seen.push(
      await tools.callTool("settings_list").then(
        () => "called",
        (error: Error) => error.message,
      ),
    );
    return { type: "handled" };
  });
  emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(seen).toHaveLength(3));
  expect(seen[0]).toEqual({ text: "No memory.", isError: false });
  expect(seen[1]).toEqual({ text: "No tool no_such_tool", isError: true });
  expect(seen[2]).toMatch(/cannot call settings_list/);
  expect(route).toHaveBeenCalledTimes(1);
  expect(run).not.toHaveBeenCalled();
});

it("refuses a controller's tool call once its decision ended or it was unchosen", async () => {
  let kept: ControllerTools | undefined;
  let answer!: (decision: ControllerDecision) => void;
  const harness = await agentWith(({ tools }) => {
    kept = tools;
    return new Promise<ControllerDecision>((resolve) => (answer = resolve));
  });
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(kept).toBeDefined());
  // While it decides, it is the agent's controller.
  await expect(kept?.callTool("mem_get")).resolves.toMatchObject({
    isError: false,
  });
  // Unchosen mid-decision: no more calls as the agent.
  await chooser(harness).setController?.(bot, null);
  await expect(kept?.callTool("mem_get")).rejects.toThrow(/no longer decides/);
  answer({ type: "handled" });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  await expect(kept?.callTool("mem_get")).rejects.toThrow(/no longer decides/);
});

it("refuses tool calls after a controller answered, even while still chosen", async () => {
  let kept: ControllerTools | undefined;
  const { emit, route } = await agentWith(({ tools }) => {
    kept = tools;
    return { type: "handled" };
  });
  emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await expect(kept?.callTool("mem_get")).rejects.toThrow(/no longer decides/);
});

it("keeps mentions moving while the controller holds watch wakes", async () => {
  const hung: (() => void)[] = [];
  const { emit, run } = await agentWith(({ trigger }) =>
    trigger.type === "mention"
      ? { type: "turn" }
      : new Promise<ControllerDecision>((resolve) =>
          hung.push(() => resolve({ type: "drop" })),
        ),
  );
  emit({ events: Array.from({ length: 12 }, (_, i) => deploy(`w${i}`)) });
  await vi.waitFor(() => expect(hung.length).toBeGreaterThan(0));
  emit({
    events: [
      event("m", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  // Not behind the held watch decisions, and not out of their room.
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect(run.mock.calls[0]?.[0].trigger.type).toBe("mention");
  for (const resolve of hung) resolve();
});

it("lists a wake its controller holds, and never runs it once cancelled", async () => {
  let answer!: (decision: ControllerDecision) => void;
  const { emit, run } = await agentWith(({ trigger }) =>
    trigger.type === "mention"
      ? { type: "turn" }
      : new Promise<ControllerDecision>((resolve) => (answer = resolve)),
  );
  emit({
    events: [
      event("hi", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const attention = run.mock.calls[0]?.[0].agent.attention;
  if (!attention) throw new Error("No attention handle");
  emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(answer).toBeDefined());
  const held = attention.wakes().wakes.find((wake) => wake.state === "held");
  expect(held?.reason).toBe("The agent's controller is deciding it.");
  attention.cancelWake(held?.id ?? "");
  expect(
    attention.wakes().wakes.find((wake) => wake.state === "held"),
  ).toBeUndefined();
  answer({ type: "turn" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(run).toHaveBeenCalledTimes(1);
});

it("revokes a held wake's tools once it is cancelled", async () => {
  let kept: ControllerTools | undefined;
  let signal: AbortSignal | undefined;
  const { emit, run } = await agentWith((input) => {
    if (input.trigger.type === "mention") return { type: "turn" };
    kept = input.tools;
    signal = input.signal;
    return new Promise<ControllerDecision>(() => {});
  });
  emit({
    events: [
      event("hi", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const attention = run.mock.calls[0]?.[0].agent.attention;
  if (!attention) throw new Error("No attention handle");
  emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(kept).toBeDefined());
  const held = attention.wakes().wakes.find((wake) => wake.state === "held");
  attention.cancelWake(held?.id ?? "");
  expect(signal?.aborted).toBe(true);
  await expect(kept?.callTool("mem_get")).rejects.toThrow(/no longer decides/);
});

it("revokes a decision's tools when the owner chooses again, even the same controller", async () => {
  let kept: ControllerTools | undefined;
  const harness = await agentWith(({ tools }) => {
    kept = tools;
    return new Promise<ControllerDecision>(() => {});
  });
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(kept).toBeDefined());
  const id = harness.service.find(bot)?.controller ?? "";
  await chooser(harness).setController?.(bot, null);
  await chooser(harness).setController?.(bot, id);
  await expect(kept?.callTool("mem_get")).rejects.toThrow(/no longer decides/);
});

it("ignores the answer of a controller the agent left while it decided", async () => {
  let answer!: (decision: ControllerDecision) => void;
  const harness = await agentWith(
    () => new Promise<ControllerDecision>((resolve) => (answer = resolve)),
  );
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(answer).toBeDefined());
  await chooser(harness).setController?.(bot, null);
  answer({ type: "drop" });
  // Built-in delivery: the watch has no classifier, so it wakes the agent.
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
});

it("turns a wake whose controller acted and then failed, saying what it did", async () => {
  const input = {
    agent: { key: bot, name: "Echo", pubkey: bot, relay: "wss://example.com" },
    trigger: { type: "mention", event: event("m") } as const,
  };
  const acting = {
    id: "acting",
    title: "Acting",
    route: ({ acted }: ControllerInput) => {
      acted?.("send");
      return new Promise<never>(() => {});
    },
  };
  const decided = await decide(acting, input, new AbortController().signal, 10);
  expect(decided).toMatchObject({ type: "turn" });
  expect(decided.type === "turn" && decided.note).toMatch(/calling send/);
});

it.each(["handled", "default"] as const)(
  "completes a routed source's run once its controller answers: %s",
  async (type) => {
    const root = "e".repeat(64);
    const harness = await setup();
    harness.native.query.mockResolvedValue([
      event(root, { tags: [["h", channel]] }),
    ]);
    const { route, id } = register(harness, ({ trigger }) =>
      trigger.type === "source" ? { type } : { type: "default" },
    );
    harness.plugin.agents.addAttentionSource({
      id: "command",
      run: async ({ emit }) => {
        emit("build failed");
      },
    });
    await harness.service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() =>
      expect(harness.native.claim).toHaveBeenCalledWith(bot, 0),
    );
    await chooser(harness).setController?.(bot, id);
    await harness.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "interest/pr": { type: "interest", instructions: "Report CI" },
        "watch/pr": {
          type: "source",
          provider: "example/command",
          enabled: true,
          interest_id: "pr",
          channel,
          root,
          config: { command: ["check"] },
        },
      },
    });
    await vi.waitFor(() =>
      expect(
        route.mock.calls.some(([input]) => input.trigger.type === "source"),
      ).toBe(true),
    );
    // A completed source is removed once its output is handled or delivered.
    await vi.waitFor(() =>
      expect(harness.service.find(bot)?.attention["watch/pr"]).toBeUndefined(),
    );
    const delivered = harness.run.mock.calls.some(
      ([input]) =>
        input.trigger.type === "attention" &&
        input.trigger.text.includes("build failed"),
    );
    expect(delivered).toBe(type === "default");
  },
);
