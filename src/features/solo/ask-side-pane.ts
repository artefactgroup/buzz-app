import type { RelaySession } from "../relay/session";
import type { PointerEvent } from "react";
import type { TabDragSource } from "../panels/useTabDrag";

type SidePane = {
  canOpen(channelId: string): boolean;
  open(channelId: string): boolean;
  beginDrag?(
    channelId: string,
    event: PointerEvent<HTMLElement>,
    dragging: (active: boolean) => void,
    dropped: () => void,
    dropTarget?: TabDragSource["dropTarget"],
  ): (() => void) | undefined;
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
