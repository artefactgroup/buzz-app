import { useIdentityNames } from "../../features/identity-names/react";
import type { IdentityNameView } from "../../features/identity-names/service";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { ProfileQueries } from "../../features/relay/profile-directory";
import { selectProfiles } from "../../features/relay/profile-selection";
import { useProfileGeneration } from "../../features/relay/react";
import {
  dmNamedParticipants,
  dmUnnamedAgents,
  sortParticipantNames,
} from "../../features/identity-names/participant-order";

/** What a channel list shows. Not access: an archived or hidden channel is
 * still joined. */
const listed = (channel: ChannelSummary) =>
  !channel.archived && (!channel.hidden || channel.channelType === "dm");

/** Share bounded profiles, not per-row fetches; pickers may widen the name scope.
 * `channels` are the rows a channel list shows; `joined` is every row given,
 * the archived and hidden ones too, for resolving a tab's conversation. */
export function useChannelLabels(
  roster: readonly ChannelSummary[],
  queries: ProfileQueries,
  names?: IdentityNameView,
  nameCandidates?: readonly string[],
) {
  const resolveName = useIdentityNames(names);
  const channels = useMemo(() => roster.filter(listed), [roster]);
  const key = useMemo(
    () =>
      [...new Set(channels.flatMap((channel) => channel.participants ?? []))]
        .sort()
        .slice(0, 1024)
        .join(":"),
    [channels],
  );
  const ids = useMemo(() => (key ? key.split(":") : []), [key]);
  // This inventory includes offscreen rows and must not pin the whole base.
  // The directory already protects a bounded set of DM partners.
  const selection = useMemo(
    () => selectProfiles(queries, ids, { retain: false }),
    [queries, ids],
  );
  const profiles = useSyncExternalStore(
    selection.subscribe,
    selection.snapshot,
    selection.snapshot,
  );
  // Enrich once per participant or channel-list change and after a purge.
  // Don't refill offscreen labels on each eviction: another view may need
  // that cache room. Background enrichment also skips known absences.
  const membership = useMemo(
    () =>
      roster
        .map((channel) => channel.id)
        .sort()
        .join(":"),
    [roster],
  );
  const generation = useProfileGeneration(queries);
  useEffect(() => {
    if (!membership) return;
    void generation;
    const loaded = queries.snapshot();
    const missing = ids.filter((id) => !loaded.has(id));
    if (missing.length)
      void queries.ensure(missing, "background").catch(() => {});
  }, [queries, ids, membership, generation]);
  const labelled = useRef(
    new WeakMap<
      ChannelSummary,
      {
        name: string;
        channel: ChannelSummary;
        profiles: typeof profiles;
        resolveName: typeof resolveName;
        nameCandidates: typeof nameCandidates;
      }
    >(),
  );
  const joined = useMemo(
    () =>
      roster.map((channel) => {
        if (channel.channelType !== "dm" || !channel.participants)
          return channel;
        // Roster changes keep unchanged channels; their names need no lookup.
        const previous = labelled.current.get(channel);
        if (
          previous?.profiles === profiles &&
          previous.resolveName === resolveName &&
          previous.nameCandidates === nameCandidates
        )
          return previous.channel;
        const name = channel.participants.length
          ? sortParticipantNames(
              dmNamedParticipants(channel.participants, profiles).map((id) =>
                resolveName(
                  id,
                  profiles.get(id)?.name ?? id.slice(0, 10),
                  nameCandidates ?? channel.participants,
                ),
              ),
            ).join(", ")
          : "Notes to self";
        const result =
          previous?.name === name ? previous.channel : { ...channel, name };
        labelled.current.set(channel, {
          name,
          channel: result,
          profiles,
          resolveName,
          nameCandidates,
        });
        return result;
      }),
    [roster, profiles, resolveName, nameCandidates],
  );
  const labelledChannels = useMemo(() => joined.filter(listed), [joined]);
  // The agents each DM's name leaves out, keyed by channel, for its row.
  const dmAgents = useMemo(() => {
    const labels = new Map<string, string>();
    for (const channel of roster) {
      if (channel.channelType !== "dm" || !channel.participants) continue;
      const agents = dmUnnamedAgents(channel.participants, profiles);
      if (!agents.length) continue;
      labels.set(
        channel.id,
        sortParticipantNames(
          agents.map((id) =>
            resolveName(
              id,
              profiles.get(id)?.name ?? id.slice(0, 10),
              nameCandidates ?? channel.participants,
            ),
          ),
        ).join(", "),
      );
    }
    return labels;
  }, [roster, profiles, resolveName, nameCandidates]);
  return { channels: labelledChannels, joined, profiles, dmAgents };
}
