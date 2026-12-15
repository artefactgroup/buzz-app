import type { RelaySession } from "../relay/session";
import type { RelayData } from "../relay/service";
import { type AgentReads, ownerReads } from "./reads";
import type { LiveCommunity } from "./runner";

/** The connection one agent's turns read, listen and publish through.
 * `viewer` is who it is signed in as: the owner, when the agent shares the
 * owner's community session as on the desktop, or the agent itself, when a
 * host connects each agent as itself. `owner` is always the agent's owner. */
export type AgentBinding = Readonly<{
  owner: string;
  viewer: string;
  origin: string;
  scope: string;
  /** The full session, which can publish and query as well as read. */
  session: RelaySession;
  relay: RelayData;
  /** The agent's reads while the session is ready. */
  reads: () => AgentReads | undefined;
  community: LiveCommunity;
  subscribeLive: RelaySession["subscribeLive"];
  subscribeRoster: (listener: () => void) => () => void;
}>;

/** A view of `community` for the agent `pubkey` of `owner`, whose memory
 * `memoryListing` lists when the session cannot read it as the viewer. */
export function agentBinding(
  community: LiveCommunity &
    Readonly<{
      origin: string;
      scope: string;
      viewer: string;
      session: RelaySession;
    }>,
  relay: RelayData,
  agent: Readonly<{ owner: string; pubkey: string }>,
  memoryListing?: AgentReads["memoryListing"],
): AgentBinding {
  return Object.freeze({
    owner: agent.owner,
    viewer: community.viewer,
    origin: community.origin,
    scope: community.scope,
    relay,
    reads: () => {
      const reads = ownerReads(relay, agent.pubkey, agent.owner);
      return reads && memoryListing
        ? Object.freeze({ ...reads, memoryListing })
        : reads;
    },
    community,
    ...liveOf(community.session),
  });
}
/** What an agent listens to on `session`: its live events and its roster. */
export function liveOf(
  session: RelaySession,
): Pick<AgentBinding, "session" | "subscribeLive" | "subscribeRoster"> {
  return {
    session,
    subscribeLive: (listener, options) =>
      session.subscribeLive(listener, options),
    subscribeRoster: (listener) =>
      session.channels.subscribeList?.(listener) ?? (() => {}),
  };
}
