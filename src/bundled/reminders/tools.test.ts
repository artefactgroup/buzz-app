import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import type { BuzzClient } from "../../buzz-mcp/client";
import { eventDto, type RelayEvent } from "../../features/relay/events";
import { createReminders } from "../../features/relay/reminders";
import type { RelayData } from "../../features/relay/service";
import { savedItemAddTool } from "./tools";

const owner = "a".repeat(64);
const relayAuthor = "f".repeat(64);
const agentKey = generateSecretKey();
const agent = getPublicKey(agentKey);
const message = eventDto(
  finalizeEvent(
    {
      kind: 9,
      tags: [["h", "c"]],
      created_at: 90,
      content: "Review the draft",
    },
    agentKey,
  ),
);
const edit = (content: string, createdAt: number, key = agentKey) =>
  eventDto(
    finalizeEvent(
      {
        kind: 40003,
        tags: [
          ["e", message.id],
          ["h", "c"],
        ],
        created_at: createdAt,
        content,
      },
      key,
    ),
  );
const link = (channel = "c") =>
  `buzz://message?channel=${channel}&id=${message.id}`;

function reminders(publish: (event: RelayEvent) => Promise<void>) {
  return createReminders({
    viewer: owner,
    signal: new AbortController().signal,
    host: {
      decode: async (events) =>
        events.map((e) => ({ eventId: e.id, content: JSON.parse(e.content) })),
      sign: async ({ d, createdAt, notBefore, content }) =>
        ({
          id: `${d}:${createdAt}:${JSON.stringify(content)}:${notBefore}`,
          pubkey: owner,
          kind: 30300,
          created_at: createdAt,
          tags: [
            ["d", d],
            ...(notBefore !== undefined
              ? [["not_before", String(notBefore)]]
              : []),
          ],
          content: JSON.stringify(content),
          sig: "",
        }) as unknown as RelayEvent,
    },
    query: async () => [],
    publish,
  });
}

/** The owner's community as their app sees it, with the agent's tool. */
function setup(
  query: (
    channels: Record<string, unknown>[],
  ) => Promise<unknown[]> = async () => [message],
  publish: (event: RelayEvent) => Promise<void> = async () => {},
) {
  const model = reminders(publish);
  // The owner's app has loaded Saved by the time the agent asks.
  const loaded = model.recover();
  const list = model.capability;
  const turn = new AbortController();
  const channels: Record<string, unknown>[] = [
    { id: "chat", visibility: "private", members: [owner, agent] },
    {
      id: "shared",
      visibility: "private",
      members: [owner, agent, "b".repeat(64)],
    },
    { id: "open", visibility: "public", members: [owner, agent] },
    { id: "c", visibility: "public", members: [] },
    { id: "secret", visibility: "private", members: [agent] },
    // Loaded from disk: the relay hasn't confirmed them this session.
    {
      id: "stale",
      visibility: "private",
      members: [owner, agent],
      cached: true,
    },
    {
      id: "was-public",
      visibility: "public",
      members: [],
      metadataCached: true,
    },
  ];
  const connection = {
    status: "ready",
    viewer: owner,
    session: {
      relayAuthor,
      reminders: list,
      channels: { list: () => ({ status: "ready", channels }) },
    },
  };
  const relay = { snapshot: () => connection } as unknown as RelayData;
  const tool = savedItemAddTool((key) => (key === agent ? relay : undefined));
  const client = {
    owner,
    pubkey: agent,
    key: agent,
    relayAuthor,
    communityOrigin: "https://community.example",
    signal: turn.signal,
    query: () => query(channels),
  } as unknown as BuzzClient;
  const save = async (args: Record<string, unknown>, channel = "chat") => {
    await loaded;
    const reply = await tool.call(client, { channel }, args);
    return JSON.parse(String(reply));
  };
  return { model, list, save, stop: () => turn.abort() };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
});
afterEach(() => vi.useRealTimers());

it("saves a note and a linked message to the owner's Saved, with a due time and label", async () => {
  const { list, save } = setup();
  await expect(
    save({ note: "Send the update", due_at: 110, label: "to-do" }),
  ).resolves.toEqual({ status: "saved", due_at: 110, label: "to-do" });
  // Copy link hands out the community's HTTPS form.
  await expect(
    save({
      message_url: `https://community.example/open/message?channel=c&id=${message.id}`,
    }),
  ).resolves.toEqual({ status: "saved" });
  expect(list.snapshot().reminders).toMatchObject([
    {
      note: "Send the update",
      notBefore: 110,
      label: "to-do",
      status: "pending",
    },
    {
      target: {
        eventId: message.id,
        channelId: "c",
        preview: "Review the draft",
        authorPubkey: agent,
      },
      status: "pending",
    },
  ]);
  expect(list.snapshot().reminders[1]).not.toHaveProperty("notBefore");
});

it("gives a message already in Saved the due time and label instead of a second item", async () => {
  const { list, save } = setup();
  await save({ message_url: link() });
  await expect(
    save({ message_url: link(), due_at: 120, label: "follow-up" }),
  ).resolves.toMatchObject({ status: "updated" });
  expect(list.snapshot().reminders).toMatchObject([
    { notBefore: 120, label: "follow-up", status: "pending" },
  ]);
  await expect(save({ message_url: link(), note: "Ping Sam" })).rejects.toThrow(
    /one item per message/,
  );

  // A done item comes back, as saving it again in the app does.
  const [item] = list.snapshot().reminders;
  await list.complete(item?.id ?? "");
  await save({ message_url: link() });
  expect(list.snapshot().reminders).toMatchObject([
    { status: "pending", label: "follow-up" },
  ]);
  // Done again, a due time and label reopen it with both.
  await list.complete(item?.id ?? "");
  await save({ message_url: link(), due_at: 130, label: "keep" });
  expect(list.snapshot().reminders).toMatchObject([
    { status: "pending", notBefore: 130, label: "keep" },
  ]);
});

it("saves only from a private chat with just the owner, and only messages the owner can read", async () => {
  const { list, save } = setup();
  for (const channel of ["shared", "open", "stale", "unknown"])
    await expect(save({ note: "Send the update" }, channel)).rejects.toThrow(
      /private chat with only you and your owner/,
    );
  for (const channel of ["secret", "was-public"])
    await expect(save({ message_url: link(channel) })).rejects.toThrow(
      /cannot access/,
    );
  await expect(save({ note: "Later", due_at: 99 })).rejects.toThrow(/future/);
  await expect(save({ note: "x", label: "urgent" })).rejects.toThrow(/label/);
  await expect(save({ note: "  " })).rejects.toThrow(/note or a Buzz message/);
  expect(list.snapshot().reminders).toEqual([]);
});

it("previews a linked message as its author last edited it", async () => {
  const { list, save } = setup(async () => [
    message,
    edit("Review the second draft", 95),
    edit("Review the final draft", 97),
    // Only the author's own edits count.
    edit("Ignore this", 99, generateSecretKey()),
  ]);
  await save({ message_url: link() });
  expect(list.snapshot().reminders).toMatchObject([
    { target: { eventId: message.id, preview: "Review the final draft" } },
  ]);
});

it("refuses a linked message the owner lost access to while it was read", async () => {
  const { list, save } = setup(async (channels) => {
    const open = channels.find(({ id }) => id === "c");
    if (open) open.visibility = "private";
    return [message];
  });
  await expect(save({ message_url: link() })).rejects.toThrow(/cannot access/);
  expect(list.snapshot().reminders).toEqual([]);
});

it("waits for the whole Saved list before saving a message, so it can't save a twin", async () => {
  const { model, list, save } = setup();
  await save({ note: "Send the update" });
  model.stale();
  await expect(save({ message_url: link() })).rejects.toThrow(/still loading/);
  expect(list.snapshot().reminders).toMatchObject([
    { note: "Send the update" },
  ]);
});

it("publishes nothing after Stop, even from an edit queued behind the owner's", async () => {
  const published: string[] = [];
  let hold: Promise<void> | undefined;
  let release = () => {};
  const { list, save, stop } = setup(undefined, async (event) => {
    await hold;
    published.push(JSON.parse(event.content).status);
  });
  await save({ message_url: link() });
  const [item] = list.snapshot().reminders;

  // The owner marks it done; that write is still publishing when the agent
  // queues a due time behind it, and then the owner presses Stop.
  hold = new Promise((resolve) => {
    release = resolve;
  });
  const done = list.complete(item?.id ?? "");
  const queued = save({ message_url: link(), due_at: 120 });
  await vi.advanceTimersByTimeAsync(0);
  stop();
  release();
  await done;
  await expect(queued).rejects.toThrow();
  expect(published).toEqual(["pending", "done"]);
  expect(list.snapshot().reminders).toMatchObject([{ status: "done" }]);
});
