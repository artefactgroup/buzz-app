import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { ChannelMessage } from "../relay/contracts";
import type { RelaySession } from "../relay/session";

type Replacement = Readonly<{
  session: RelaySession;
  channelId: string;
  threadRootId: string | undefined;
  pubkey: string;
  requestId?: string | undefined;
  /** A live bubble presents the request without claiming its recorded history. */
  liveBubble?: true | undefined;
  /** This mounted row is the agent's live working indicator, not only its
   * step details: the conversation must not show a second one. */
  presence?: boolean | undefined;
  /** The message whose row is that indicator. A conversation that names its
   * latest message skips its own cue only for an indicator on that message: a
   * row above newer messages can be mounted far out of view. */
  messageId?: string | undefined;
}>;
type Conversation = Readonly<{
  session: object;
  channelId: string;
  threadRootId: string | undefined;
}>;
/** A request whose row leaves an agent's running work to the row of
 * `anchorId`, a later message of that agent's in the same conversation. */
type Handoff = Conversation & {
  agent: string;
  anchorId: string;
  request: ChannelMessage;
};
/** For a request, the message each agent's running work shows under. */
type WorkPlaces = ReadonlyMap<string, ReadonlyMap<string, string>>;
const sameConversation = (a: Conversation, b: Conversation) =>
  a.session === b.session &&
  a.channelId === b.channelId &&
  a.threadRootId === b.threadRootId;
function createPresentation() {
  const entries = new Map<symbol, Replacement>();
  const latest = new Map<symbol, Conversation & { messageId: string }>();
  const endCues = new Map<symbol, Conversation & { agents: string }>();
  const places = new Map<symbol, Conversation & { places: WorkPlaces }>();
  const anchors = new Map<symbol, Conversation & { messageId: string }>();
  let handoffs: readonly Handoff[] = [];
  const listeners = new Set<() => void>();
  let snapshot: readonly Replacement[] = [];
  const publish = () => {
    snapshot = [...entries.values()];
    for (const listener of listeners) listener();
  };
  return {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** One publish per batch: every mounted row re-reads on each publish. */
    register(...values: Replacement[]) {
      const tokens = values.map((value) => {
        const token = Symbol();
        entries.set(token, value);
        return token;
      });
      publish();
      return () => {
        let removed = false;
        for (const token of tokens) removed = entries.delete(token) || removed;
        if (removed) publish();
      };
    },
    latestMessage: ({ session, channelId, threadRootId }: Conversation) =>
      [...latest.values()].find((entry) =>
        sameConversation(entry, { session, channelId, threadRootId }),
      )?.messageId,
    nameLatestMessage(value: Conversation & { messageId: string }) {
      const token = Symbol();
      latest.set(token, value);
      publish();
      return () => {
        if (latest.delete(token)) publish();
      };
    },
    /** The agents a conversation's end cue shows, as a `:`-joined key. */
    endCue: ({ session, channelId, threadRootId }: Conversation) =>
      [...endCues.values()].find((entry) =>
        sameConversation(entry, { session, channelId, threadRootId }),
      )?.agents ?? "",
    showEndCue(value: Conversation & { agents: string }) {
      const token = Symbol();
      endCues.set(token, value);
      publish();
      return () => {
        if (endCues.delete(token)) publish();
      };
    },
    /** Where the conversation's host shows the work a request started. */
    workPlace: (conversation: Conversation, requestId: string) =>
      [...places.values()]
        .find((entry) => sameConversation(entry, conversation))
        ?.places.get(requestId),
    placeWork(value: Conversation & { places: WorkPlaces }) {
      const token = Symbol();
      places.set(token, value);
      publish();
      return () => {
        if (places.delete(token)) publish();
      };
    },
    /** The messages with a mounted anchor row in a conversation, as a
     * `:`-joined key. */
    anchored: (conversation: Conversation) =>
      [
        ...new Set(
          [...anchors.values()]
            .filter((entry) => sameConversation(entry, conversation))
            .map((entry) => entry.messageId),
        ),
      ]
        .sort()
        .join(":"),
    anchor(value: Conversation & { messageId: string }) {
      const token = Symbol();
      anchors.set(token, value);
      publish();
      return () => {
        if (anchors.delete(token)) publish();
      };
    },
    /** Replaced, never changed in place: a reader keeps it as its snapshot. */
    handoffs: () => handoffs,
    handOff(...values: Handoff[]) {
      handoffs = [...handoffs, ...values];
      publish();
      return () => {
        handoffs = handoffs.filter((entry) => !values.includes(entry));
        publish();
      };
    },
  };
}
const Presentation = createContext<
  | {
      store: ReturnType<typeof createPresentation>;
      active: boolean;
    }
  | undefined
>(undefined);
const empty: readonly Replacement[] = [];
const noopSubscribe = () => () => {};

/** Mounted conversation presentation only; no data, timers, or plugin identity checks. */
export function TypingPresentation({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  const [store] = useState(createPresentation);
  const value = useMemo(() => ({ store, active }), [store, active]);
  return (
    <Presentation.Provider value={value}>{children}</Presentation.Provider>
  );
}
export function useTypingReplacement(
  value: Replacement | undefined,
  enabled: boolean,
) {
  useReplacement(useContext(Presentation), value, enabled);
}
const ActivityPresentation = createContext<
  ReturnType<typeof createPresentation> | undefined
>(undefined);
export function ActivityIndicatorPresentation({
  children,
}: {
  children: ReactNode;
}) {
  const [store] = useState(createPresentation);
  return (
    <ActivityPresentation.Provider value={store}>
      {children}
    </ActivityPresentation.Provider>
  );
}
export function useActivityTypingReplacement(
  value: Replacement | undefined,
  enabled: boolean,
  participants?: readonly string[],
) {
  const store = useContext(ActivityPresentation);
  useReplacement(
    store ? { store, active: true } : undefined,
    value,
    enabled,
    participants,
  );
}
function useReplacement(
  context:
    | { store: ReturnType<typeof createPresentation>; active: boolean }
    | undefined,
  value: Replacement | undefined,
  enabled: boolean,
  participants?: readonly string[],
) {
  const store = context?.store;
  const active = context?.active;
  const {
    session,
    channelId,
    threadRootId,
    pubkey,
    requestId,
    presence,
    liveBubble,
    messageId,
  } = value ?? {};
  const participantKeys = (participants ?? (pubkey ? [pubkey] : [])).join(":");
  useLayoutEffect(() => {
    if (!active || !enabled || !session || !channelId || !participantKeys)
      return;
    return store?.register(
      ...participantKeys.split(":").map((pubkey) => ({
        session,
        channelId,
        threadRootId,
        pubkey,
        requestId,
        presence,
        liveBubble,
        messageId,
      })),
    );
  }, [
    store,
    active,
    enabled,
    session,
    channelId,
    threadRootId,
    participantKeys,
    requestId,
    presence,
    liveBubble,
    messageId,
  ]);
}
/** A timeline names its conversation's latest message, so the conversation's
 * other surfaces apply the same rule to a live bubble as its own cue does. */
export function useLatestMessageName(
  session: object,
  channelId: string,
  threadRootId: string | undefined,
  messageId: string | undefined,
) {
  const store = useContext(ActivityPresentation);
  useLayoutEffect(() => {
    if (!store || !messageId) return;
    return store.nameLatestMessage({
      session,
      channelId,
      threadRootId,
      messageId,
    });
  }, [store, session, channelId, threadRootId, messageId]);
}
/** The latest message a mounted timeline names for this conversation. Off,
 * it reads nothing and never re-renders on the store. */
export function useNamedLatestMessage(
  session: object,
  channelId: string,
  threadRootId: string | undefined,
  enabled = true,
) {
  const context = useContext(ActivityPresentation);
  const store = enabled ? context : undefined;
  const get = () => store?.latestMessage({ session, channelId, threadRootId });
  return useSyncExternalStore(store?.subscribe ?? noopSubscribe, get, get);
}
/** A timeline's cue at the end of its conversation names the agents it shows
 * working, so a request's live bubble can leave an agent that has replied
 * since to the cue below that reply. */
export function useEndCue(
  session: object,
  channelId: string,
  threadRootId: string | undefined,
  agents: readonly string[],
) {
  const store = useContext(ActivityPresentation);
  const key = agents.join(":");
  useLayoutEffect(() => {
    if (!store || !key) return;
    return store.showEndCue({ session, channelId, threadRootId, agents: key });
  }, [store, session, channelId, threadRootId, key]);
}
/** Agents the cue at the end of this conversation shows working. Off, it
 * reads nothing and never re-renders on the store. */
export function useEndCueAgents(
  session: object,
  channelId: string,
  threadRootId: string | undefined,
  enabled = true,
) {
  const context = useContext(ActivityPresentation);
  const store = enabled ? context : undefined;
  const getKey = () =>
    store?.endCue({ session, channelId, threadRootId }) ?? "";
  const key = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    getKey,
    emptyKey,
  );
  return useMemo(() => keySet(key), [key]);
}
const noHandoffs: readonly Handoff[] = [];
const noRequests: readonly ChannelMessage[] = [];
/** A host that shows an agent's running work under that agent's messages says
 * where: for each request, the message each agent's work shows under. */
export function useWorkPlaces(
  session: object,
  channelId: string,
  threadRootId: string | undefined,
  places: WorkPlaces,
) {
  const store = useContext(ActivityPresentation);
  useLayoutEffect(() => {
    if (!store || !places.size) return;
    return store.placeWork({ session, channelId, threadRootId, places });
  }, [store, session, channelId, threadRootId, places]);
}
/** The message each agent's running work on `requestId` shows under, as the
 * conversation's host places it. Off, it reads nothing and never re-renders
 * on the store. */
export function useWorkPlace(
  session: object,
  channelId: string,
  threadRootId: string | undefined,
  requestId: string | undefined,
  enabled = true,
) {
  const context = useContext(ActivityPresentation);
  const store = enabled ? context : undefined;
  const get = () =>
    requestId
      ? store?.workPlace({ session, channelId, threadRootId }, requestId)
      : undefined;
  return useSyncExternalStore(store?.subscribe ?? noopSubscribe, get, get);
}
/** A mounted row that shows its author's running work under it. Returns the
 * requests whose rows have handed that work to it. Without a message, it is
 * no anchor. */
export function useWorkAnchor(
  session: object,
  channelId: string,
  threadRootId: string | undefined,
  messageId: string | undefined,
) {
  const context = useContext(ActivityPresentation);
  const store = messageId ? context : undefined;
  useLayoutEffect(() => {
    if (!store || !messageId) return;
    return store.anchor({ session, channelId, threadRootId, messageId });
  }, [store, session, channelId, threadRootId, messageId]);
  const getHandoffs = () => store?.handoffs() ?? noHandoffs;
  const handoffs = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    getHandoffs,
    getHandoffs,
  );
  return useMemo(() => {
    const requests = new Map(
      handoffs
        .filter(
          (entry) =>
            entry.anchorId === messageId &&
            sameConversation(entry, { session, channelId, threadRootId }),
        )
        .map((entry) => [entry.request.id, entry.request]),
    );
    return requests.size ? [...requests.values()] : noRequests;
  }, [handoffs, session, channelId, threadRootId, messageId]);
}
/** Messages whose anchor row is mounted in this conversation. Off, it reads
 * nothing and never re-renders on the store. */
export function useMountedAnchors(
  session: object,
  channelId: string,
  threadRootId: string | undefined,
  enabled = true,
) {
  const context = useContext(ActivityPresentation);
  const store = enabled ? context : undefined;
  const getKey = () =>
    store?.anchored({ session, channelId, threadRootId }) ?? "";
  const key = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    getKey,
    emptyKey,
  );
  return useMemo(() => keySet(key), [key]);
}
/** A request's row hands each agent's running work to the row of
 * `anchorId`. */
export function useWorkHandoff(
  session: object,
  channelId: string,
  threadRootId: string | undefined,
  request: ChannelMessage | undefined,
  work: readonly { agent: string; anchorId: string }[],
) {
  const store = useContext(ActivityPresentation);
  const key = work.map(({ agent, anchorId }) => `${agent}:${anchorId}`).join();
  useLayoutEffect(() => {
    if (!store || !request || !key) return;
    return store.handOff(
      ...key.split(",").map((pair) => {
        const [agent = "", anchorId = ""] = pair.split(":");
        return { session, channelId, threadRootId, agent, anchorId, request };
      }),
    );
  }, [store, session, channelId, threadRootId, request, key]);
}
/** Agents whose step details a mounted row shows in this conversation. With
 * `latestMessageId`, a live bubble on any other message does not count. */
export function useReplacedTypers(
  session: object | undefined,
  channelId: string,
  threadRootId: string | undefined,
  latestMessageId?: string,
) {
  return useScopedReplacements(
    session,
    channelId,
    threadRootId,
    false,
    latestMessageId,
  );
}
/** Agents whose live working indicator a mounted row shows in this
 * conversation. With `latestMessageId`, an indicator on any other message
 * does not count. */
export function usePresentedAgents(
  session: object | undefined,
  channelId: string,
  threadRootId: string | undefined,
  latestMessageId?: string,
) {
  return useScopedReplacements(
    session,
    channelId,
    threadRootId,
    true,
    latestMessageId,
  );
}
function useScopedReplacements(
  session: object | undefined,
  channelId: string,
  threadRootId: string | undefined,
  presenceOnly: boolean,
  latestMessageId?: string,
) {
  const context = useContext(Presentation);
  const activityStore = useContext(ActivityPresentation);
  const store = context?.store;
  const active = context?.active;
  // Select this conversation's keys: unrelated registrations must not
  // re-render every mounted row.
  const subscribe = useCallback(
    (listener: () => void) => {
      const stops = [
        store?.subscribe(listener),
        activityStore?.subscribe(listener),
      ];
      return () => {
        for (const stop of stops) stop?.();
      };
    },
    [store, activityStore],
  );
  const getKey = () =>
    keysOf(
      [
        ...(active ? (store?.snapshot() ?? empty) : empty),
        ...(activityStore?.snapshot() ?? empty),
      ],
      (entry) =>
        !entry.requestId &&
        (!presenceOnly || !!entry.presence) &&
        (!latestMessageId ||
          !entry.messageId ||
          entry.messageId === latestMessageId) &&
        entry.session === session &&
        entry.channelId === channelId &&
        entry.threadRootId === threadRootId,
    );
  const key = useSyncExternalStore(subscribe, getKey, emptyKey);
  return useMemo(() => keySet(key), [key]);
}
const emptyKey = () => "";
const keysOf = (
  entries: readonly Replacement[],
  matches: (entry: Replacement) => boolean,
) =>
  [...new Set(entries.filter(matches).map((entry) => entry.pubkey))].join(":");
const keySet = (key: string): ReadonlySet<string> =>
  new Set(key ? key.split(":") : []);

/** Requests whose live work a mounted row presents in this channel, as
 * `agent\nrequestId` keys: the conversation's cue skips only covered work.
 * A live bubble in this conversation covers its request only while its message
 * is latest. Recorded history and bubbles in other threads keep their own
 * presentation rules; this timeline does not name those threads' latest rows. */
export function usePresentedRequests(
  session: object | undefined,
  channelId: string,
  threadRootId?: string,
  latestMessageId?: string,
) {
  const store = useContext(ActivityPresentation);
  const getKey = () =>
    [
      ...new Set(
        (store?.snapshot() ?? empty)
          .filter(
            (entry) =>
              !!entry.presence &&
              !!entry.requestId &&
              (!entry.liveBubble ||
                entry.threadRootId !== threadRootId ||
                !latestMessageId ||
                !entry.messageId ||
                entry.messageId === latestMessageId) &&
              entry.session === session &&
              entry.channelId === channelId,
          )
          .map((entry) => `${entry.pubkey}\n${entry.requestId}`),
      ),
    ].join("\t");
  const key = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    getKey,
    emptyKey,
  );
  return useMemo(
    (): ReadonlySet<string> => new Set(key ? key.split("\t") : []),
    [key],
  );
}

/** Recorded history owns request controls only while that history is mounted. */
export function useRecordedActivityAgents(
  session: object,
  channelId: string,
  requestId: string | undefined,
) {
  const store = useContext(ActivityPresentation);
  const getKey = () =>
    keysOf(
      store?.snapshot() ?? empty,
      (entry) =>
        entry.session === session &&
        entry.channelId === channelId &&
        !entry.liveBubble &&
        !!requestId &&
        entry.requestId === requestId,
    );
  const key = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    getKey,
    emptyKey,
  );
  return useMemo(() => keySet(key), [key]);
}
