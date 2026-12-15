import { invoke, isTauri } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import type { DeviceSetting, SettingValue } from "./device-settings";

export type HourCycle = "h12" | "h23";
export type ClockPreference = {
  hourCycle: "system" | HourCycle;
  seconds: boolean;
  messageTimestamps: "show" | "hide-solo" | "hide";
  /** Profile local times include how far ahead or behind the viewer they
   * are, and name the zone on a line of its own. */
  localTimeDetails: boolean;
};

const preferenceKey = "buzz-clock.v1";
const listeners = new Set<() => void>();
/** Read once, since every formatted time consults it. */
let current: ClockPreference | undefined;
let unsaved = false;
/** The system's 24-hour setting, which the webview's locale does not reflect. */
let system: HourCycle | undefined;

/** The saved text `current` was parsed from. */
let parsed: string | null | undefined;

function stored(): string | null {
  try {
    return localStorage.getItem(preferenceKey);
  } catch {
    return null;
  }
}

function read(raw = stored()): ClockPreference {
  parsed = raw;
  let saved: Record<string, unknown> = {};
  try {
    saved = Object(JSON.parse(raw ?? "{}"));
  } catch {}
  const { hourCycle, seconds, messageTimestamps, localTimeDetails } = saved;
  return {
    hourCycle:
      hourCycle === "h12" || hourCycle === "h23" ? hourCycle : "system",
    seconds: seconds === true,
    messageTimestamps:
      messageTimestamps === "hide-solo" || messageTimestamps === "hide"
        ? messageTimestamps
        : "show",
    localTimeDetails: localTimeDetails !== false,
  };
}

/** Device-local clock settings. */
export function clockPreference(): ClockPreference {
  // Unwatched, nothing hears another window's saves, so check for them.
  if (current && listeners.size === 0 && !unsaved) {
    const raw = stored();
    if (raw !== parsed) current = read(raw);
  }
  current ??= read();
  return current;
}

/** The hour cycle to format with; undefined follows the locale. */
export function clockHourCycle(): HourCycle | undefined {
  const { hourCycle } = clockPreference();
  return hourCycle === "system" ? system : hourCycle;
}

function notify() {
  for (const listener of listeners) listener();
}

function refreshSystem() {
  if (!isTauri()) return;
  invoke<HourCycle | null>("system_hour_cycle").then(
    (cycle) => {
      if ((cycle ?? undefined) === system) return;
      system = cycle ?? undefined;
      notify();
    },
    () => {},
  );
}

function storage(event: StorageEvent) {
  if (event.key !== preferenceKey && event.key !== null) return;
  current = undefined;
  unsaved = false;
  notify();
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) {
    // Another window may have saved while nothing here was listening.
    if (!unsaved) current = undefined;
    refreshSystem();
    window.addEventListener("focus", refreshSystem);
    document.addEventListener("visibilitychange", refreshSystem);
    window.addEventListener("storage", storage);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.removeEventListener("focus", refreshSystem);
      document.removeEventListener("visibilitychange", refreshSystem);
      window.removeEventListener("storage", storage);
    }
  };
}

function key() {
  const { hourCycle, seconds, messageTimestamps, localTimeDetails } =
    clockPreference();
  return `${hourCycle} ${system} ${seconds} ${messageTimestamps} ${localTimeDetails}`;
}
const pending = () => unsaved;

/** Re-renders the caller when a clock setting or the system's 24-hour setting
 * changes, so times from `shared/datetime` stay current; the system setting is
 * re-read when the window regains focus. */
export function useClockFormat(): void {
  useSyncExternalStore(subscribe, key, key);
}

/** The clock settings, re-rendering the caller as `useClockFormat` does. */
export function useClockPreference() {
  useClockFormat();
  return {
    ...clockPreference(),
    unsaved: useSyncExternalStore(subscribe, pending, pending),
  };
}

export function setClockPreference(change: Partial<ClockPreference>): void {
  current = { ...clockPreference(), ...change };
  try {
    const raw = JSON.stringify(current);
    localStorage.setItem(preferenceKey, raw);
    parsed = raw;
    unsaved = false;
  } catch {
    // Retain the active choice and its recovery state across settings remounts.
    unsaved = true;
  }
  notify();
}

const clockSetting = <
  K extends keyof ClockPreference,
  const Key extends string,
>(
  field: K,
  definition: Pick<DeviceSetting<Key>, "key" | "description" | "schema">,
): DeviceSetting<Key> => ({
  ...definition,
  read: () => ({
    value: clockPreference()[field] as SettingValue,
    unsaved: unsaved
      ? "This choice is active, but could not be saved on this device."
      : null,
  }),
  write: (value) =>
    setClockPreference({ [field]: value } as Partial<ClockPreference>),
  subscribe,
});

/** The clock settings as device settings. */
export const clockSettings = [
  clockSetting("hourCycle", {
    key: "clock.hour_cycle",
    description: "12- or 24-hour times; system uses the device’s format.",
    schema: { type: "string", enum: ["system", "h12", "h23"] },
  }),
  clockSetting("seconds", {
    key: "clock.seconds",
    description: "Shows seconds in times.",
    schema: { type: "boolean" },
  }),
  clockSetting("messageTimestamps", {
    key: "clock.message_timestamps",
    description:
      "Message times: show, hide in Solo chats, or hide. Hidden times stay available to screen readers.",
    schema: { type: "string", enum: ["show", "hide-solo", "hide"] },
  }),
  clockSetting("localTimeDetails", {
    key: "clock.local_time_details",
    description:
      "With someone’s local time on a profile, shows how far ahead or behind you they are and their time zone.",
    schema: { type: "boolean" },
  }),
] as const satisfies readonly DeviceSetting[];
