import type { RelaySession } from "../relay/session";

type SidePane = {
  canOpen(channelId: string): boolean;
  open(channelId: string): boolean;
};

const panes = new WeakMap<RelaySession, SidePane>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

export function subscribeAskSidePane(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function askSidePane(session: RelaySession) {
  return panes.get(session);
}

export function registerAskSidePane(session: RelaySession, pane: SidePane) {
  panes.set(session, pane);
  notify();
  return () => {
    if (panes.get(session) !== pane) return;
    panes.delete(session);
    notify();
  };
}
