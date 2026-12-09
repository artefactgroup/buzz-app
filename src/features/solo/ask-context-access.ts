import type { ChannelSummary } from "../relay/contracts";

/** Refuse only a known private-channel denial. Missing or stale evidence is
 * unknown and keeps ordinary link behavior; this is not an access grant. */
export function askContextDenied(
  channel: ChannelSummary | undefined,
  agent: string | undefined,
): boolean {
  return !!(
    agent &&
    channel &&
    !channel.cached &&
    !channel.metadataCached &&
    !channel.metadataPending &&
    !channel.pending &&
    (channel.visibility === "private" || channel.private) &&
    channel.members &&
    !channel.members.includes(agent)
  );
}
