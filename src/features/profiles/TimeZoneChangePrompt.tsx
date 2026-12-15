import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { Communities } from "../communities/service";
import { Button } from "../../shared/design-system/ui/Button";
import {
  ToastNotice,
  useToastNotification,
} from "../../shared/design-system/ui/Toast";
import { profileTimeZone, sameTimeZone } from "./local-time";
import {
  answerTimeZone,
  forgetTimeZoneAnswer,
  deviceTimeZone,
  subscribeTimeZoneAnswer,
  timeZoneAnswer,
  updateTimeZone,
} from "./share-time-zone";
import {
  setFailedTimeZoneUpdate,
  useFailedTimeZoneUpdate,
  useTimeZonePromptPreference,
} from "./time-zone-prompt-preference";
import { zoneLabel } from "./TimeZoneField";

// Held by the one window that asks.
const promptLock = "buzz-time-zone-change-prompt";

// The platform has no time zone change event; a device moves between zones
// while the app is closed, hidden or in the background.
function subscribeDevice(listener: () => void) {
  window.addEventListener("focus", listener);
  document.addEventListener("visibilitychange", listener);
  return () => {
    window.removeEventListener("focus", listener);
    document.removeEventListener("visibilitychange", listener);
  };
}

/** Keeps the profile's shared time zone on this device's once the two differ.
 * It updates the profile without asking, and asks only when that fails or
 * when Settings is set to ask. Either answer settles that device zone for
 * this profile, so it asks again only after the device moves to another zone.
 * Nothing happens for a profile that shares no zone, or once Settings is set
 * to never. */
export function TimeZoneChangePrompt({
  communities,
  community,
  viewer,
  scope,
  saved,
  hidden,
  inspect,
  publish,
}: {
  communities: Communities;
  /** The community and viewer the profile's background writes are keyed on. */
  community: string;
  viewer: string;
  /** The community and viewer whose profile this is, as a relay partition. */
  scope: string;
  /** The profile's `tz`. */
  saved: string | undefined;
  /** Keeps the question out of sight and leaves it to another window. */
  hidden: boolean;
  inspect: Parameters<typeof updateTimeZone>[0]["inspect"];
  publish: Parameters<typeof updateTimeZone>[0]["publish"];
}) {
  const device = useSyncExternalStore(subscribeDevice, deviceTimeZone);
  const answered = useSyncExternalStore(
    useCallback(
      (listener: () => void) => subscribeTimeZoneAnswer(scope, listener),
      [scope],
    ),
    () => timeZoneAnswer(scope),
  );
  const zone = profileTimeZone(saved);
  const preference = useTimeZonePromptPreference();
  const asking =
    preference !== "never" &&
    !!zone &&
    !!device &&
    answered !== device &&
    !sameTimeZone(zone, device);
  // An answer lasts while the device stays in the zone it was given for.
  useEffect(() => {
    if (!device || !answered || answered === device) return;
    try {
      forgetTimeZoneAnswer(scope);
    } catch {
      // Still kept, it no longer matches the device, so it quiets nothing.
    }
  }, [scope, answered, device]);
  // A window out of sight leaves the question to one in use.
  const away =
    useSyncExternalStore(
      subscribeDevice,
      () => document.visibilityState === "hidden",
    ) || hidden;
  const [updating, setUpdating] = useState(false);
  // An update under way keeps the lock, so no other window starts a second.
  const wanted = asking && (!away || updating);
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!wanted) return;
    const controller = new AbortController();
    if (navigator.locks)
      navigator.locks
        .request(promptLock, { signal: controller.signal }, () => {
          if (controller.signal.aborted) return;
          setHeld(true);
          return new Promise<void>((release) =>
            controller.signal.addEventListener("abort", () => release()),
          );
        })
        // Aborted while another window was asking.
        .catch(() => {});
    else setHeld(true);
    return () => {
      controller.abort();
      setHeld(false);
    };
  }, [wanted]);
  const failed = useFailedTimeZoneUpdate(scope) === device && !!device;
  const notify = useToastNotification();
  const update = (zone: string, automatic: boolean) => {
    setUpdating(true);
    updateTimeZone({ community, viewer, communities, zone, inspect, publish })
      .then(
        (updated) => {
          setFailedTimeZoneUpdate(scope);
          answerTimeZone(scope, zone);
          if (updated)
            notify(
              automatic
                ? `Time zone updated to ${zoneLabel(zone)}`
                : "Time zone updated",
              "success",
            );
        },
        () => setFailedTimeZoneUpdate(scope, zone),
      )
      .finally(() => setUpdating(false));
  };
  // Always update: the window that would ask updates instead. A zone whose
  // update failed is left to the question.
  const automatic = preference === "always";
  useEffect(() => {
    if (automatic && asking && held && !away && !updating && !failed)
      update(device, true);
  });
  if (!asking || !held || !zone || !device || away) return null;
  if (automatic && !failed) return null;
  return (
    <ToastNotice
      key={device}
      tone={failed ? "error" : "info"}
      title={`This computer’s time zone is ${zoneLabel(device)}`}
      description={
        failed
          ? "Your profile couldn’t be updated. Try again, or choose the time zone in Settings."
          : `Your profile shows ${zoneLabel(zone)}. Update it?`
      }
    >
      <Button
        size="sm"
        loading={updating}
        onClick={() => update(device, false)}
      >
        Update
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={updating}
        onClick={() => {
          setFailedTimeZoneUpdate(scope);
          answerTimeZone(scope, device);
        }}
      >
        Not now
      </Button>
    </ToastNotice>
  );
}
