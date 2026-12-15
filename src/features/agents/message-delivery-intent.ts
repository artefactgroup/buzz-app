import { OUTBOX_INPUT_MAX_BYTES } from "../relay/budget";
import { bytes } from "./catalog-envelope";
import { AGENT_KEY, type AgentKey } from "./membership";
import type { MessageDeliveryRow, QueueAgentMessage } from "./message-delivery";
import type { AgentEventTemplate } from "./native";

export type MessageRoute = Readonly<{
  channel: string;
  root: string | undefined;
  replyTo: string | undefined;
  wake: AgentKey | undefined;
}>;

const hex = /^[0-9a-f]{64}$/;
function optionalId(value: unknown, pattern: RegExp) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !pattern.test(value))
    throw new Error("Invalid message delivery intent");
  return value;
}

export function messageRoute(input: QueueAgentMessage): MessageRoute {
  const { channel } = input;
  if (typeof channel !== "string") throw new Error("Invalid message channel");
  if (!channel || channel.length > 128)
    throw new Error("Invalid message channel");
  const root = optionalId(input.root, hex);
  const replyTo = optionalId(input.replyTo, hex);
  if (replyTo) checkParent(root, replyTo);
  return { channel, root, replyTo, wake: optionalId(input.wake, AGENT_KEY) };
}

function checkParent(root: string | undefined, replyTo: string) {
  if (!root || root === replyTo)
    throw new Error("A nested reply needs a different thread root");
}

export function messageText({ text }: QueueAgentMessage) {
  if (typeof text !== "string") throw new Error("Invalid message text");
  if (!text.trim() || bytes(text) > OUTBOX_INPUT_MAX_BYTES)
    throw new Error("Invalid message text");
  return text;
}

export function messageTemplate(row: MessageDeliveryRow): AgentEventTemplate {
  const { channel, root, replyTo } = row.route;
  if (row.text === undefined) throw new Error("Queued message has no text");
  return {
    kind: 9,
    content: row.text,
    tags: [
      ["h", channel],
      ["audience", "agents"],
      // Distinct operations can have identical text and timestamps.
      ["client-id", row.digest],
      ...(root
        ? [
            ["e", root, "", "root"],
            ["e", replyTo ?? root, "", "reply"],
          ]
        : []),
    ],
  };
}
