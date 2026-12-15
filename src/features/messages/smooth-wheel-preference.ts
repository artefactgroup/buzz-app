import type { DeviceSetting } from "../../shared/device-settings";
import { devicePreference } from "./device-preference";

/** Device-local choice to glide mouse-wheel notches in channel timelines on
 * Mac WebKit. On by default: it never changes trackpad scrolling, and
 * Reduce motion turns it off. */
export const smoothWheelPreference = devicePreference(
  "buzz-smooth-mouse-wheel.v1",
  "buzz-smooth-mouse-wheel-changed",
  true,
);

/** Smooth mouse-wheel scrolling in timelines and threads, as a device setting. */
export const smoothWheelSetting = {
  key: "conversations.smooth_mouse_wheel",
  description:
    "Glides mouse-wheel notches in channel timelines and threads instead of jumping at once.",
  schema: { type: "boolean" },
  applies: "Only for mouse wheels on a Mac; Reduce motion turns it off.",
  read: () => ({
    value: smoothWheelPreference.read(),
    unsaved: smoothWheelPreference.unsaved(),
  }),
  write: (value) => {
    smoothWheelPreference.set(value as boolean);
  },
  subscribe: smoothWheelPreference.subscribe,
} as const satisfies DeviceSetting;
