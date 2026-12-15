import { afterEach, expect, it, vi } from "vitest";
import type { RelayEvent } from "../relay/events";
import {
  type AgentController,
  type ControllerDecision,
  type ControllerInput,
  Controllers,
  decide,
} from "./controller";
import { bundledOwner } from "../../plugins/provenance";
import { setup } from "./service-setup";
import { CONTROLLER_PREFIX, recordKey } from "./store";
import { bot, channel, event, viewer } from "./service-testing";

afterEach(() => vi.useRealTimers());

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

function controller(
  answer: (
    input: ControllerInput,
  ) => ControllerDecision | Promise<ControllerDecision>,
) {
  const route = vi.fn(answer);
  return {
    route,
    controller: {
      id: "test.controller",
      title: "Test",
      route,
    } as AgentController,
  };
}

async function agentWith(answer: Parameters<typeof controller>[0]) {
  const harness = await setup();
  const { route, controller: added } = controller(answer);
  harness.service.controllers.add(added);
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, added.id);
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
  const { route, controller: added } = controller(() => ({ type: "drop" }));
  harness.service.controllers.add(added);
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
  const harness = await agentWith(({ acted }) => {
    asked += 1;
    if (asked === 1)
      return new Promise<ControllerDecision>((resolve) => (first = resolve));
    acted?.("send");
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
  expect(notes.join("\n")).toMatch(/calling send/);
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
