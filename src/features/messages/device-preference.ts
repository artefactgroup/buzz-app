import { useSyncExternalStore } from "react";

const unsavedError =
  "This choice is active, but could not be saved on this device. Try again.";

/** A device-local boolean choice with an independent unsaved fallback.
 * Missing, unreadable or unknown values read as `fallback`. */
export function devicePreference(
  preferenceKey: string,
  changedEvent: string,
  fallback = false,
) {
  let unsavedPreference: boolean | undefined;

  function read(): boolean {
    if (unsavedPreference !== undefined) return unsavedPreference;
    try {
      const saved = localStorage.getItem(preferenceKey);
      return saved === "on" || (fallback && saved !== "off");
    } catch {
      return fallback;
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
  function usePreference() {
    return useSyncExternalStore(subscribe, read);
  }
  const unsaved = () => (unsavedPreference === undefined ? null : unsavedError);
  /** The save failure for the active unsaved choice, until it is saved. */
  function useSaveError() {
    return useSyncExternalStore(subscribe, unsaved);
  }
  function set(enabled: boolean): string | null {
    let error: string | null = null;
    unsavedPreference = enabled;
    try {
      localStorage.setItem(preferenceKey, enabled ? "on" : "off");
      unsavedPreference = undefined;
    } catch {
      error = unsavedError;
    }
    window.dispatchEvent(new Event(changedEvent));
    return error;
  }

  return { read, unsaved, subscribe, usePreference, useSaveError, set };
}
