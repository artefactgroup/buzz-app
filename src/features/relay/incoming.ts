import type { RelayEvent } from "./events";
/** Verified live-route message only. Not an activity feed, replay, or read
 * intent. Never the viewer's own, except one the viewer relayed for an agent
 * (`own`). */
export type IncomingMessage = Readonly<{
  channelId: string;
  messageId: string;
  createdAt: number;
  authorId: string;
  workflowOwnerId?: string | undefined;
  /** At most 4,096 source characters for a preview, not the complete message. */
  previewContent: string;
  /** Signed `audience` tag: `agents` is coordination between agents. */
  audience?: "agents";
  /** A reply's marked thread root; absent for a top-level message. */
  threadRootId?: string;
  /** The agent a signed `relayed-from` tag names as the text's writer: a
   * claim, verified only against the agent's attested owner. */
  relayedFrom?: string;
  /** The viewer signed it, relaying an agent's text. */
  own?: true;
}>;
export type IncomingListener = (messages: readonly IncomingMessage[]) => void;
/** Verified events from one delivery. `channelId` is the route's channel
 * when the wire scope was unambiguous; global routes (profiles, #p hints) omit it.
 * `replay` marks the recent history a subscription sends before it goes live,
 * as after a reconnect; it reaches only listeners that asked for it. */
export type LiveBatch = Readonly<{
  events: readonly RelayEvent[];
  channelId?: string;
  replay?: true;
}>;
export type LiveListener = (batch: LiveBatch) => void;
