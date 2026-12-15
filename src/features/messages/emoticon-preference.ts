import { useSyncExternalStore } from "react";
import type { DeviceSetting } from "../../shared/device-settings";

const preferenceKey = "buzz-message-emoticons.v1";
const changedEvent = "buzz-message-emoticons-changed";
let unsavedPreference: boolean | undefined;

/** Device-local choice to turn an emoticon typed in a message, such as :D, into
 * its emoji. On unless turned off. */
export function emoticonPreference(): boolean {
  if (unsavedPreference !== undefined) return unsavedPreference;
  try {
    return localStorage.getItem(preferenceKey) !== "off";
  } catch {
    return true;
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
export function useEmoticonPreference() {
  const enabled = useSyncExternalStore(subscribe, emoticonPreference);
  // Saving the same active choice changes recovery state, not its behavior.
  const unsaved = useSyncExternalStore(
    subscribe,
    () => unsavedPreference !== undefined,
  );
  return { enabled, unsaved };
}
export function setEmoticonPreference(enabled: boolean): void {
  unsavedPreference = enabled;
  try {
    localStorage.setItem(preferenceKey, enabled ? "on" : "off");
    unsavedPreference = undefined;
  } catch {
    // Retain the active choice and its recovery state across settings remounts.
  }
  window.dispatchEvent(new Event(changedEvent));
}

/** Converting typed emoticons to emoji in messages, as a device setting. */
export const emoticonSetting = {
  key: "conversations.convert_emoticons",
  description:
    "Turns an emoticon typed as its own word in a message, such as :D or <3, into its emoji when Space or Enter ends it.",
  schema: { type: "boolean" },
  read: () => ({
    value: emoticonPreference(),
    unsaved:
      unsavedPreference === undefined
        ? null
        : "This choice is active, but could not be saved on this device.",
  }),
  write: (value) => setEmoticonPreference(value as boolean),
  subscribe,
} as const satisfies DeviceSetting;
