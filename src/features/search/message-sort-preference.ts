import { useSyncExternalStore } from "react";
import type { SearchSort } from "../../app/shell/useSearchMessages";
import type { DeviceSetting } from "../../shared/device-settings";

const preferenceKey = "buzz-search-message-sort.v1";
const changedEvent = "buzz-search-message-sort-changed";
let unsavedPreference: SearchSort | undefined;

/** Device-local order each new search starts with, where it offers a choice. */
export function messageSortPreference(): SearchSort {
  if (unsavedPreference !== undefined) return unsavedPreference;
  try {
    return localStorage.getItem(preferenceKey) === "newest"
      ? "newest"
      : "relevance";
  } catch {
    return "relevance";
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
export function useMessageSortPreference() {
  const sort = useSyncExternalStore(subscribe, messageSortPreference);
  // Saving the same active choice changes recovery state, not its order.
  const unsaved = useSyncExternalStore(
    subscribe,
    () => unsavedPreference !== undefined,
  );
  return { sort, unsaved };
}
export function setMessageSortPreference(value: SearchSort): void {
  unsavedPreference = value;
  try {
    localStorage.setItem(preferenceKey, value);
    unsavedPreference = undefined;
  } catch {
    // Retain the active choice and its recovery state across settings remounts.
  }
  window.dispatchEvent(new Event(changedEvent));
}

/** Default search message sort order as a device setting. */
export const messageSortSetting = {
  key: "search.message_sort",
  description:
    "Default order for new searches of a single conversation: most relevant or most recent.",
  schema: { type: "string", enum: ["relevance", "newest"] },
  applies: "New searches only, where the relay supports sorting.",
  read: () => ({
    value: messageSortPreference(),
    unsaved:
      unsavedPreference === undefined
        ? null
        : "This choice is active, but could not be saved on this device.",
  }),
  write: (value) => setMessageSortPreference(value as SearchSort),
  subscribe,
} as const satisfies DeviceSetting;
