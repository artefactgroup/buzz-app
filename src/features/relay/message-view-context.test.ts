import { expect, it, vi } from "vitest";
import { contentFields, eventBody } from "../agent-harness/turn-records";
import { createMessages } from "./messages";
import type { Outbox } from "./outbox";
import type { EventData } from "./events";

it("delivers a fixed view to an agent without changing text, audience or reply routing", () => {
  const send = vi.fn(
    (event: { kind: number; content: string; tags: string[][] }) => {
      return JSON.stringify(event);
    },
  );
  const messages = createMessages(
    { supports: () => true, send } as unknown as Outbox,
    "a".repeat(64),
    () => undefined,
    () => [],
    () => {},
  );
  const rootId = "f".repeat(64);
  const view = { channelId: "source", thread: { channelId: "other", rootId } };
  messages.send(
    "private-chat",
    "What is up with this thread?",
    ["b".repeat(64)],
    [],
    undefined,
    [],
    {},
    view,
  );
  view.channelId = "navigated-away";
  view.thread.rootId = "e".repeat(64);
  const event = send.mock.calls[0]?.[0];
  expect(event?.content).toBe("What is up with this thread?");
  expect(event?.tags).toEqual([
    ["h", "private-chat"],
    ["p", "b".repeat(64)],
    ["buzz:view", "channel", "source"],
    ["buzz:view", "thread", "other", rootId],
  ]);
  const prompt = JSON.parse(
    eventBody({
      ...event,
      id: "1".repeat(64),
      pubkey: "a".repeat(64),
      created_at: 1,
    } as EventData),
  );
  expect(prompt.tags).toContainEqual(["buzz:view", "thread", "other", rootId]);
  expect(
    contentFields(event?.content ?? "", event?.tags ?? []).tags,
  ).toContainEqual(["buzz:view", "channel", "source"]);
  messages.send("private-chat", "Another question");
  expect(send.mock.calls[1]?.[0].tags).toEqual([["h", "private-chat"]]);
});
