import { useSyncExternalStore } from "react";
import type { DeviceSetting } from "../../shared/device-settings";

export type DetailsDisplay = "collapsed" | "open";
const preferenceKey = "buzz-latest-details-display.v1";
const changedEvent = "buzz-latest-details-display-changed";
let unsavedPreference: DetailsDisplay | undefined;

/** Device-local display of the latest details message from one of the
 * viewer's agents in a conversation: open in full, the default, or its brief
 * with Show more like the rest. */
export function detailsDisplayPreference(): DetailsDisplay {
  if (unsavedPreference !== undefined) return unsavedPreference;
  try {
    return localStorage.getItem(preferenceKey) === "collapsed"
      ? "collapsed"
      : "open";
  } catch {
    return "open";
  }
}
function subscribe(listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key !== preferenceKey && event.key !== null) return;
    unsavedPreference = undefined;
    listener();
  };
  window.addEventListener(changedEvent, listener);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(changedEvent, listener);
    window.removeEventListener("storage", storage);
  };
}
export function useDetailsDisplayPreference() {
  const display = useSyncExternalStore(subscribe, detailsDisplayPreference);
  // Saving the same active choice changes recovery state, not its behavior.
  const unsaved = useSyncExternalStore(
    subscribe,
    () => unsavedPreference !== undefined,
  );
  return { display, unsaved };
}
export function setDetailsDisplayPreference(value: DetailsDisplay): void {
  unsavedPreference = value;
  try {
    localStorage.setItem(preferenceKey, value);
    unsavedPreference = undefined;
  } catch {
    // Retain the active choice and its recovery state across settings remounts.
  }
  window.dispatchEvent(new Event(changedEvent));
}

/** How your agent's latest details message shows, as a device setting. */
export const detailsDisplaySetting = {
  key: "conversations.latest_agent_message",
  description:
    "Open your agent's latest longer message in a channel or thread in full, or show it collapsed to its opening summary with Show more like earlier ones.",
  schema: { type: "string", enum: ["collapsed", "open"] },
  read: () => ({
    value: detailsDisplayPreference(),
    unsaved:
      unsavedPreference === undefined
        ? null
        : "This choice is active, but could not be saved on this device.",
  }),
  write: (value) => setDetailsDisplayPreference(value as DetailsDisplay),
  subscribe,
} as const satisfies DeviceSetting;
