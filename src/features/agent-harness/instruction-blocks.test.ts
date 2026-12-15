// @vitest-environment jsdom
import type { Context } from "@deepseek-ai/cordis";
import { expect, it, vi } from "vitest";
import { setup } from "../agents/service-setup";
import { bot, channel, event, viewer } from "../agents/service-testing";
import type { AgentsService, Delivery } from "../agents/service";
import { workspaceCanvas } from "../solo/workspace";
import { issuedOwner } from "../../plugins/provenance";
import {
  attachedCount,
  instructionBlocks,
  readInstructionBlocks,
} from "./instruction-blocks";

/** The agents service as a plugin granted `host.agentInstructionReads`
 * calls it: only such a plugin reads instruction sources. */
const granted = (f: Readonly<{ ctx: Context }>, id = "example.reader") =>
  f.ctx.extend({
    pluginOwner: issuedOwner(
      Object.freeze({ id, revision: "one", agentInstructionReads: true }),
    ),
  }).agents as unknown as AgentsService;

// What the composer shows must be what the agent's turn carries: the blocks
// are compared with the prompt the harness kit builds for the same turn.
// Harnesses built on `section()` carry these sections as they are; Codex
// frames the same agent and team text its own way.
it("lists the sections the agent's next turn carries", async () => {
  const canvas = workspaceCanvas({
    canvas: "## Notes\n\nKeep copy short and plain.",
    folders: ["~/Projects/example-site"],
  });
  const f = await setup({
    extend: ({ session }) => {
      // A Solo chat its owner is creating reads the Canvas it starts with.
      Object.assign(session.channelWrites, {
        startingCanvas: (id: string) => (id === channel ? canvas : undefined),
      });
      Object.assign(session, {
        profiles: { ensure: async () => {}, snapshot: () => new Map() },
        names: { resolve: () => undefined },
      });
    },
  });
  f.memories.set(bot, "I am Honey. The pricing page refresh ships Friday.");
  const list = f.session.channels.list();
  vi.spyOn(f.session.channels, "list").mockReturnValue({
    ...list,
    channels: list.channels.map((row) =>
      row.id === channel ? { ...row, channelType: "solo" } : row,
    ),
  });
  await f.ctx
    .extend({
      pluginOwner: Object.freeze({ id: "example.tasks", revision: "one" }),
    })
    .plugin({
      inject: ["agents"],
      apply: (plugin: Context) => {
        plugin.agents.addInstructions({
          id: "report",
          text: "Say who acts next when you finish a step.",
        });
        plugin.agents.addInstructions({
          id: "other",
          text: "Only for Juniper.",
          when: (agent) => agent.name === "Juniper",
        });
      },
    });
  const agent = await f.service.create({
    type: "example/echo",
    name: "Honey",
    config: { reply: "Answer in plain words." },
  });
  await f.service.saveTeam({
    name: "Example Tasks",
    instructions: "Review each other's pull requests.",
    members: [bot],
  });
  await f.plugin.agents.setConversationInstructions(
    agent.key,
    { channelId: channel },
    "This chat tracks the pricing page refresh.",
  );

  // The prompt a plugin harness builds with the kit for a mention there.
  let prompt = "";
  f.run.mockImplementationOnce(async (delivery: Delivery) => {
    const { harness } = f.service;
    const conversation = await harness.conversation(delivery, "thread");
    if (!conversation) throw new Error("not admitted");
    const instructions =
      f.type.carry?.(delivery.config as never).instructions ?? "";
    const system = await harness.systemPrompt(delivery, {
      scope: "thread",
      cwd: "/work",
      instructions,
      conversation,
    });
    const turn = await harness.turnPrompt(delivery, conversation);
    prompt = `${system}\n\n${turn.text}`;
  });
  f.emit({
    events: [
      event("1", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
    channelId: channel,
  });
  await vi.waitFor(() => expect(prompt).not.toBe(""));

  const reader = granted(f);
  const sources = reader.instructionSources(bot, { channelId: channel });
  if (!sources || sources === "remote")
    throw new Error("no sources for a local agent");
  const read = await readInstructionBlocks(sources);
  expect(read.blocks.map((block) => block.kind)).toEqual([
    "canvas",
    "agent",
    "team",
    "memory",
    "plugin",
    "conversation",
  ]);
  for (const block of read.blocks) expect(prompt).toContain(block.section);
  // Every standing instruction the turn carries is one of the blocks.
  for (const tag of [
    "workspace-canvas",
    "agent-instructions",
    "team",
    "core-memory",
    "plugin-instructions",
    "owner-instructions",
  ])
    expect(prompt.match(new RegExp(`^<${tag}[ >]`, "gm"))?.length).toBe(
      read.blocks.filter((block) => block.section.startsWith(`<${tag}`)).length,
    );
  expect(read.blocks).toContainEqual(
    expect.objectContaining({ kind: "canvas", writer: "owner" }),
  );
  expect(read.blocks).toContainEqual(
    expect.objectContaining({ kind: "conversation", plugin: "example" }),
  );
  expect(read.blocks).toContainEqual(
    expect.objectContaining({ kind: "plugin", plugin: "example.tasks" }),
  );
  expect(attachedCount(read)).toBe(6);
  // The base instructions the reveal shows are the turn's own.
  expect(prompt).toContain(`<base>\n${read.composeBase()}\n</base>`);

  // An agent that does not run here has no blocks to list.
  expect(
    reader.instructionSources("e".repeat(64), { channelId: channel }),
  ).toBeUndefined();

  // A plugin reads the same blocks only with the manifest grant: they hold
  // the agent's memory, the Canvas and other plugins' instructions.
  await expect(
    f.plugin.agents.instructionBlocks?.(bot, { channelId: channel }),
  ).rejects.toThrow("host.agentInstructionReads");
  expect(() => f.plugin.agents.subscribeInstructions?.(() => {})).toThrow(
    "host.agentInstructionReads",
  );
  // The internal reader is on the same shared service, so it refuses too.
  const shared = f.plugin.agents as unknown as AgentsService;
  expect(
    shared.instructionSources(bot, { channelId: channel }),
  ).toBeUndefined();
  expect(reader.instructionReads).toBe(true);
  const blocks = await reader.instructionBlocks(bot, { channelId: channel });
  if (blocks?.place !== "here") throw new Error("no blocks for the plugin");
  expect(blocks.blocks.map((block) => block.section)).toEqual(
    read.blocks.map((block) => block.section),
  );
  expect(blocks.blocks).toContainEqual(
    expect.objectContaining({
      kind: "plugin",
      plugin: { id: "example.tasks", name: "example.tasks" },
    }),
  );
  expect(blocks.memory).toBe(read.memory);
  expect(blocks.base.text).toBe(read.composeBase());
  // A handle kept after its plugin stops reads nothing and hears nothing.
  let kept: AgentsService | undefined;
  const fiber = f.ctx
    .extend({
      pluginOwner: issuedOwner(
        Object.freeze({
          id: "example.stopped",
          revision: "one",
          agentInstructionReads: true,
        }),
      ),
    })
    .plugin({
      inject: ["agents"],
      apply: (plugin: Context) => {
        kept = plugin.agents as unknown as AgentsService;
      },
    });
  await fiber.await();
  const heard = vi.fn();
  const live = vi.fn();
  const failed = vi.spyOn(console, "error").mockImplementation(() => {});
  kept?.subscribeInstructions(heard);
  // A listener that throws neither fails the save nor silences the others.
  reader.subscribeInstructions(() => {
    throw new Error("listener broke");
  });
  reader.subscribeInstructions(live);
  await fiber.dispose();
  await expect(
    kept?.instructionBlocks(bot, { channelId: channel }),
  ).rejects.toThrow("host.agentInstructionReads");
  await f.service.saveTeam({
    name: "Example Reviews",
    instructions: "Pair on releases.",
    members: [bot],
  });
  await vi.waitFor(() => expect(live).toHaveBeenCalled());
  expect(heard).not.toHaveBeenCalled();
  expect(failed).toHaveBeenCalled();
  failed.mockRestore();
  // The grant counts only on an owner the plugin runtime issued, and a scope
  // that drops its owner is not taken for host code.
  for (const pluginOwner of [
    Object.freeze({
      id: "example.claims",
      revision: "one",
      agentInstructionReads: true,
    }),
    undefined,
  ])
    await expect(
      f.ctx
        .extend({ pluginOwner })
        .agents.instructionBlocks?.(bot, { channelId: channel }),
    ).rejects.toThrow("host.agentInstructionReads");
});

// The base and the conversation instructions follow the session the turn
// runs in: an assigned folder's base, and a community agent's thread.
it("follows a conversation's folder and a community agent's thread", async () => {
  const root = "e".repeat(64);
  const thread = { channelId: channel, root };
  const f = await setup({ conversationFolders: true });
  const agent = await f.service.create({ type: "example/echo", name: "Honey" });
  await vi.waitFor(() => expect(f.native.claim).toHaveBeenCalled());
  f.ctx.provide("host", {
    resolveDirectory: async (path: string) => path.replace(/^~/, "/home/me"),
  });
  await f.plugin.agents.assignConversationFolder(agent.key, thread, "~/site");
  const sources = granted(f).instructionSources(bot, thread);
  if (!sources || sources === "remote") throw new Error("no sources");
  // As harnesses do, the conversation starts in its folder and the base
  // names the agent's workspace. Runtimes pass the workspace resolved; the
  // reader shows the settings spelling, which is allowed to differ, so this
  // passes that spelling to compare the rest of the text.
  const delivery = { agent: { ...agent, promptSections: undefined } };
  const system = await f.service.harness.systemPrompt(delivery as never, {
    scope: "thread",
    cwd: "/home/me/site",
    workspace: "~/echo",
    instructions: "",
    conversation: { channel, root, key: `${channel}/${root}` } as never,
  });
  const read = await readInstructionBlocks(sources);
  expect(read.composeBase()).toContain("~/echo");
  expect(system).toContain(`<base>\n${read.composeBase()}\n</base>`);

  // A community session keeps conversation instructions per thread.
  const g = await setup({
    sessionControls: {
      state: () => "idle",
      run: async () => {},
      scope: () => "community",
    } as never,
  });
  const member = await g.service.create({
    type: "example/echo",
    name: "Juniper",
  });
  await g.plugin.agents.setConversationInstructions(
    member.key,
    thread,
    "This thread tracks the example.org launch.",
  );
  const inThread = granted(g).instructionSources(bot, thread);
  const topLevel = granted(g).instructionSources(bot, {
    channelId: channel,
  });
  if (!inThread || inThread === "remote" || !topLevel || topLevel === "remote")
    throw new Error("no sources");
  expect(instructionBlocks(inThread).blocks).toContainEqual(
    expect.objectContaining({
      kind: "conversation",
      text: "This thread tracks the example.org launch.",
    }),
  );
  expect(
    instructionBlocks(topLevel).blocks.some((b) => b.kind === "conversation"),
  ).toBe(false);
});
