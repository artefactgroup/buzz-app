import type { Contribution } from "../../plugins/contributions";
import { relayedFromClaim } from "./relayed-from";
import { threadReference } from "./thread-reference";

/** One conversation: a whole channel, or one thread in it (its root and
 * every reply below it, subthreads included). */
export type QuietAgentConversation = Readonly<{
  channelId: string;
  rootId?: string;
}>;
/** The relay session a list is for: the signed-in viewer and the
 * community's origin, as notification targets name them. */
export type QuietAgentScope = Readonly<{
  viewer: string;
  communityOrigin: string;
}>;
/** Conversations where messages written by agents never count as unread,
 * never earn attention, never advance a channel's recency and never notify.
 * People's messages there are unaffected, and the rows draw as usual. The
 * host ignores DMs: agents' messages in a DM always count, even when a list
 * names it.
 *
 * The plugin only names conversations. The host decides who counts as an
 * agent: a sender whose profile says it is one, or the owner relaying a
 * message its verified agent wrote. Anyone else, including a sender whose
 * profile is not known, is a person. A message the host has classified as
 * quiet stays quiet after its conversation leaves every list, so removing a
 * conversation never lights old messages up as unread. Explicit Mark unread
 * still works on such a message.
 *
 * Pure input: it grants nothing and hides nothing. A throwing `conversations`
 * names nothing; a throwing `mentionsOfMe` counts as `"quiet"`. */
export type QuietAgentConversations = Readonly<{
  id: string;
  /** Asked again after `subscribe` notifies, once per relay session. */
  conversations(scope: QuietAgentScope): readonly QuietAgentConversation[];
  /** Whether an agent's mention of the viewer in these conversations still
   * counts and notifies as a mention ("count") or stays quiet like the rest
   * of its messages ("quiet", the default). When contributions overlap on a
   * conversation, "count" wins. */
  mentionsOfMe?(): "quiet" | "count";
  /** Shown to the viewer's own agent when it tries to mention the viewer
   * where that mention stays quiet, after the host's own explanation: for
   * example, the setting that makes such mentions count. Plain text, at most
   * 500 characters. */
  mentionRefusalHint?: string;
  /** Call the listener whenever the list, or `mentionsOfMe`, may have
   * changed. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}>;
/** How the host treats agents' messages in one conversation for one scope. */
export type QuietAgentMatch = Readonly<{
  mentions: "quiet" | "count";
  /** The first `mentionRefusalHint`, by contribution key, among the
   * contributions that keep mentions quiet here. */
  hint?: string;
}>;
/** One relay session's view of every active contribution. */
export type QuietAgentView = Readonly<{
  match(channelId: string, rootId?: string): QuietAgentMatch | undefined;
  /** Whether any contribution names this channel or a thread in it. */
  names(channelId: string): boolean;
  subscribe(listener: () => void): () => void;
}>;
export type QuietAgentRegistry = Readonly<{
  view(scope: QuietAgentScope): QuietAgentView;
  subscribe(listener: () => void): () => void;
}>;

const HEX64 = /^[0-9a-f]{64}$/;
const MAX_HINT = 500;
/** A match and the position, in key order, of the contribution its hint
 * came from. */
type Held = Readonly<{ match: QuietAgentMatch; hintAt: number }>;
type Entry = {
  whole?: Held;
  threads: Map<string, Held>;
};
const merge = (current: Held | undefined, next: Held): Held => {
  if (!current) return next;
  const mentions =
    current.match.mentions === "count" || next.match.mentions === "count"
      ? "count"
      : "quiet";
  const first = next.hintAt < current.hintAt ? next : current;
  // Only quiet mentions refuse, so a counted conversation needs no hint.
  const hint = mentions === "quiet" ? first.match.hint : undefined;
  return {
    match: Object.freeze(hint ? { mentions, hint } : { mentions }),
    hintAt: hint ? first.hintAt : Infinity,
  };
};

/** Reads the active contributions per scope, asking each contribution again
 * only after it, or the set of contributions, changes. */
export function createQuietAgentRegistry(source: {
  snapshot(): readonly Contribution<QuietAgentConversations>[];
  subscribe(listener: () => void): () => void;
}) {
  const listeners = new Set<() => void>();
  const indexes = new Map<string, Map<string, Entry>>();
  const watched = new Map<Contribution<QuietAgentConversations>, () => void>();
  let closed = false;
  const changed = () => {
    if (closed) return;
    indexes.clear();
    for (const listener of [...listeners]) listener();
  };
  const sync = () => {
    const current = new Set(source.snapshot());
    for (const [entry, stop] of watched)
      if (!current.has(entry)) {
        watched.delete(entry);
        try {
          stop();
        } catch {
          // A throwing unsubscribe has nothing left to stop.
        }
      }
    for (const entry of current)
      if (!watched.has(entry)) {
        let stop = () => {};
        try {
          const result = entry.subscribe(changed);
          if (typeof result === "function") stop = result;
        } catch {
          // A contribution that can't subscribe is still read on each change.
        }
        watched.set(entry, stop);
      }
    changed();
  };
  const stopSource = source.subscribe(sync);
  sync();
  function index(scope: QuietAgentScope) {
    const key = `${scope.communityOrigin}\n${scope.viewer}`;
    const cached = indexes.get(key);
    if (cached) return cached;
    const built = new Map<string, Entry>();
    const ordered = [...source.snapshot()].sort((a, b) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
    );
    for (const [position, contribution] of ordered.entries()) {
      let list: readonly QuietAgentConversation[];
      try {
        list = contribution.conversations(
          Object.freeze({ ...scope }),
        ) as readonly QuietAgentConversation[];
        if (!Array.isArray(list)) continue;
      } catch {
        continue;
      }
      let mentions: "quiet" | "count" = "quiet";
      try {
        if (contribution.mentionsOfMe?.() === "count") mentions = "count";
      } catch {
        // Quiet is the default.
      }
      const hint =
        mentions === "quiet" &&
        typeof contribution.mentionRefusalHint === "string" &&
        contribution.mentionRefusalHint.trim()
          ? contribution.mentionRefusalHint.trim().slice(0, MAX_HINT)
          : undefined;
      const match: Held = {
        match: Object.freeze(hint ? { mentions, hint } : { mentions }),
        hintAt: hint ? position : Infinity,
      };
      for (const item of list) {
        if (!item || typeof item.channelId !== "string" || !item.channelId)
          continue;
        const rootId = item.rootId;
        if (rootId !== undefined && !HEX64.test(rootId)) continue;
        const entry: Entry = built.get(item.channelId) ?? {
          threads: new Map(),
        };
        if (rootId === undefined) entry.whole = merge(entry.whole, match);
        else entry.threads.set(rootId, merge(entry.threads.get(rootId), match));
        built.set(item.channelId, entry);
      }
    }
    indexes.set(key, built);
    return built;
  }
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  return Object.freeze({
    view(scope: QuietAgentScope): QuietAgentView {
      return Object.freeze({
        match(channelId: string, rootId?: string) {
          const entry = index(scope).get(channelId);
          if (!entry) return undefined;
          const thread =
            rootId === undefined ? undefined : entry.threads.get(rootId);
          return (
            thread
              ? entry.whole
                ? merge(entry.whole, thread)
                : thread
              : entry.whole
          )?.match;
        },
        names: (channelId: string) => index(scope).has(channelId),
        subscribe,
      });
    },
    subscribe,
    dispose() {
      closed = true;
      stopSource();
      for (const stop of watched.values())
        try {
          stop();
        } catch {
          // Nothing left to stop.
        }
      watched.clear();
      indexes.clear();
      listeners.clear();
    },
  });
}

/** The view without DMs: whatever a list names, agents' messages in a DM
 * count as usual. `mayBeDm` says whether a channel is a DM or its type is
 * not known yet, so a DM is never quiet before its metadata arrives;
 * `subscribe` notifies when a channel's type becomes known. */
export function withoutDms(
  view: QuietAgentView,
  dms: Readonly<{
    mayBeDm(channelId: string): boolean;
    subscribe(listener: () => void): () => void;
  }>,
): QuietAgentView {
  return Object.freeze({
    match: (channelId: string, rootId?: string) =>
      dms.mayBeDm(channelId) ? undefined : view.match(channelId, rootId),
    names: (channelId: string) =>
      !dms.mayBeDm(channelId) && view.names(channelId),
    subscribe(listener: () => void) {
      const stops = [view.subscribe(listener), dms.subscribe(listener)];
      return () => {
        for (const stop of stops) stop();
      };
    },
  });
}

/** What the host reads of a profile to tell an agent from a person. */
export type AgentSenderProfiles = Readonly<{
  snapshot(): ReadonlyMap<
    string,
    Readonly<{ isAgent?: true; ownerPubkey?: string | undefined }>
  >;
  owner?(pubkey: string): string | undefined;
}>;
/** A message's signer and the agent its signed `relayed-from` tag claims. */
export type SentMessage = Readonly<{
  signer: string;
  relayedFrom?: string | undefined;
}>;
/** The agent a relayed message verifiably came from: the signer relayed it
 * and is that agent's attested owner. */
export function verifiedRelayedAgent(
  message: SentMessage,
  profiles: AgentSenderProfiles | undefined,
) {
  const agent = message.relayedFrom;
  return agent &&
    agent !== message.signer &&
    profiles?.owner?.(agent) === message.signer
    ? agent
    : undefined;
}
/** A relayed message whose claimed agent may still verify as the signer's:
 * its profile hasn't arrived, or it names the signer as owner and the
 * attestation hasn't verified yet. */
export function relayedAgentPending(
  message: SentMessage,
  profiles: AgentSenderProfiles | undefined,
) {
  const agent = message.relayedFrom;
  if (!profiles || !agent || agent === message.signer) return false;
  if (verifiedRelayedAgent(message, profiles)) return false;
  const profile = profiles.snapshot().get(agent);
  return (
    !profile || (!!profile.isAgent && profile.ownerPubkey === message.signer)
  );
}
/** Whether an agent wrote the message: its signer's profile says it is an
 * agent, or its owner signed it relaying a message its verified agent
 * wrote. Anyone else is a person, including a signer whose profile is not
 * known yet, so a person's message is never taken for an agent's. A
 * profile can only quiet its own messages, so a self-declared agent is
 * trusted. */
export function agentSender(
  message: SentMessage,
  profiles: AgentSenderProfiles | undefined,
) {
  return (
    !!profiles?.snapshot().get(message.signer)?.isAgent ||
    verifiedRelayedAgent(message, profiles) !== undefined
  );
}
type SentEvent = Readonly<{
  id: string;
  pubkey: string;
  kind: number;
  tags: readonly (readonly string[])[];
}>;
/** A content event as the quiet-agent checks read it. `root` resolves the
 * thread it is in from retained ancestry, so a nested reply that marks only
 * its parent still lands in its thread; without it, the root its tags name. */
export function sentEvent<Event extends SentEvent>(
  event: Event,
  root?: (event: Event) => string | undefined,
) {
  const claim = relayedFromClaim(event);
  return {
    signer: event.pubkey,
    ...(claim ? { relayedFrom: claim.agent } : {}),
    rootId: root?.(event) ?? threadReference(event)?.rootId ?? event.id,
  };
}
/** The verified agent a relayed message came from, only where a plugin made
 * agents quiet: elsewhere a relayed message stays its signer's, as before. */
export function scopedRelayedAgent(
  view: QuietAgentView | undefined,
  profiles: AgentSenderProfiles | undefined,
  message: SentMessage & Readonly<{ channelId: string; rootId: string }>,
) {
  return view?.match(message.channelId, message.rootId)
    ? verifiedRelayedAgent(message, profiles)
    : undefined;
}
/** Whether a message is an agent's in a conversation a plugin made quiet
 * for agents, apart from a mention of the viewer that its contributions
 * still count. */
export function quietAgentMessage(
  view: QuietAgentView | undefined,
  profiles: AgentSenderProfiles | undefined,
  message: SentMessage &
    Readonly<{ channelId: string; rootId: string; mentioned?: boolean }>,
) {
  const match = view?.match(message.channelId, message.rootId);
  return (
    !!match &&
    agentSender(message, profiles) &&
    !(message.mentioned && match.mentions === "count")
  );
}
