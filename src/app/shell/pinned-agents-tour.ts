export const pinnedAgentsTourKey = "buzz.channels/pinned-agents-tour-1";

// The avatar's help action replays the same overlay, including an automatic
// copy already open. Scope keeps another community's tour out of the way.
const listeners = new Set<(scope: string) => void>();
export function replayPinnedAgentsTour(scope: string) {
  for (const listener of listeners) listener(scope);
}
export function onPinnedAgentsTourReplay(listener: (scope: string) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
