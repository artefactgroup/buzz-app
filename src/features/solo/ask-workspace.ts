import type { RelaySession } from "../relay/session";

const prefix = "ask-agent:";

export function askWorkspaceId(agent: string) {
  return `${prefix}${agent}`;
}

export function isAskWorkspace(id: string | undefined) {
  return id?.startsWith(prefix) ?? false;
}

const openers = new WeakMap<RelaySession, (channelId: string) => boolean>();
const views = new WeakMap<RelaySession, { channelId: string }>();

/** A mounted compact conversation overrides the channel behind its window. */
export function registerAskView(session: RelaySession, channelId: string) {
  const view = { channelId };
  views.set(session, view);
  return () => {
    if (views.get(session) === view) views.delete(session);
  };
}

export function viewedAskChat(session: RelaySession) {
  return views.get(session)?.channelId;
}

/** The mounted Ask surface owns opening, including chats moved to a workspace. */
export function registerAskOpener(
  session: RelaySession,
  open: (channelId: string) => boolean,
) {
  openers.set(session, open);
  return () => {
    if (openers.get(session) === open) openers.delete(session);
  };
}

export function openAskChat(session: RelaySession, channelId: string) {
  return openers.get(session)?.(channelId) ?? false;
}
