import type { ChannelSummary } from "./contracts";

const positions = new WeakMap<
  readonly ChannelSummary[],
  ReadonlyMap<string, number>
>();

/** Where each channel sits in `channels`; the first of a repeated id wins. */
export function channelPositions(channels: readonly ChannelSummary[]) {
  let index = positions.get(channels);
  if (!index) {
    const built = new Map<string, number>();
    channels.forEach((channel, at) => {
      if (!built.has(channel.id)) built.set(channel.id, at);
    });
    index = built;
    positions.set(channels, index);
  }
  return index;
}

/** Lends `from`'s index to `to`, a copy that holds the same ids in the same
 * order, so a message that changes one row does not rebuild it. */
export function sharePositions(
  from: readonly ChannelSummary[],
  to: readonly ChannelSummary[],
) {
  const index = positions.get(from);
  if (index) positions.set(to, index);
}

export function channelAt(channels: readonly ChannelSummary[], id: string) {
  const at = channelPositions(channels).get(id);
  return at === undefined ? undefined : channels[at];
}
