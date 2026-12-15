/**
 * How this build uses the relay's `/buzz/v1` activity list:
 * - `"off"`: NIP-RS alone; no `/buzz/v1` requests, no shadow comparison.
 * - `"shadow"`: reads and writes `/buzz/v1` in the background while keeping
 *   NIP-RS on screen and comparing the two.
 * - `"on"`: displays `/buzz/v1` rows and badge totals.
 *
 * A `localStorage` override (`buzz-relay-v1-unread-mode`) applies only when
 * the build mode is not `"off"`, so stable and open-source builds never opt in.
 *
 * Functions, not constants, so tests can stub the env and storage per case.
 */

export type ActivityV1Mode = "off" | "shadow" | "on";

export const ACTIVITY_MODE_OVERRIDE_KEY = "buzz-relay-v1-unread-mode";

function parseBuildMode(raw: unknown): ActivityV1Mode {
  if (raw === "shadow") return "shadow";
  if (raw === "1" || raw === "on") return "on";
  return "off";
}

function parseOverride(raw: string | null): ActivityV1Mode | undefined {
  if (raw === "off" || raw === "shadow" || raw === "on") return raw;
  return undefined;
}

/** The mode compiled into this build via `VITE_BUZZ_RELAY_V1_UNREAD`. */
export const activityV1BuildMode = (): ActivityV1Mode =>
  parseBuildMode(import.meta.env.VITE_BUZZ_RELAY_V1_UNREAD);

/** The active mode, allowing a `localStorage` override only when the build
 * mode is not `"off"`. */
export function activityV1Mode(): ActivityV1Mode {
  const build = activityV1BuildMode();
  if (build === "off") return "off";
  try {
    if (typeof localStorage === "undefined") return build;
    return (
      parseOverride(localStorage.getItem(ACTIVITY_MODE_OVERRIDE_KEY)) ?? build
    );
  } catch {
    return build;
  }
}
