import type { RelayData } from "../relay/service";

/** Whether a native agent's mention continues a Solo chat: one
 * channel-scoped conversation that posts at channel top level. The channel's
 * Solo label decides, as it does for every member and remote agent. A channel
 * not yet known fails rather than guess the routing. Callers freeze
 * the answer for the turn it admits. The session is signed in as `owner`, or
 * as the agent `pubkey` itself when given. */
export async function soloChat(
  relay: () => RelayData | undefined,
  owner: string,
  channelId: string,
  signal: AbortSignal,
  pubkey?: string,
) {
  const snapshot = relay()?.snapshot();
  if (
    snapshot?.status !== "ready" ||
    (snapshot.viewer !== owner && (!pubkey || snapshot.viewer !== pubkey))
  )
    return false;
  signal.throwIfAborted();
  const { channels } = snapshot.session;
  const list = channels.list();
  const channel =
    channels.get?.(channelId) ??
    list.channels.find(({ id }) => id === channelId);
  if (!channel && list.status !== "ready")
    throw new Error(
      `Couldn't read this community's channels to tell where to answer (${list.error ?? "not loaded"}). Try again.`,
    );
  return channel?.channelType === "solo";
}

/** Whether the agent's turn in `channelId` posts flat, as in a Solo chat, for
 * a community that knows the channel's kind now: one reconnecting, or still
 * listing its channels, leaves it undefined for the harness, which waits for
 * it. The session is signed in as the agent's owner or the agent itself. */
export function flatChannel(
  relay: RelayData | undefined,
  agent: Readonly<{ owner: string; pubkey: string }>,
  channelId: string,
) {
  const snapshot = relay?.snapshot();
  if (
    snapshot?.status !== "ready" ||
    snapshot.cached ||
    (snapshot.viewer !== agent.owner && snapshot.viewer !== agent.pubkey)
  )
    return undefined;
  const { channels } = snapshot.session;
  const kind = (
    channels.get?.(channelId) ??
    channels.list().channels.find(({ id }) => id === channelId)
  )?.channelType;
  return kind ? kind === "solo" : undefined;
}
