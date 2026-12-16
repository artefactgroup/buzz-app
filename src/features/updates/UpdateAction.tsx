import { useSyncExternalStore } from "react";
import { Button } from "../../shared/design-system/ui/Button";
import { DownloadIcon } from "../../shared/design-system/icons";
import type { Updates } from "./updates";

/** Top-bar restart action, shown while a downloaded update is ready or installing. */
export function UpdateAction({ updates }: { updates: Updates }) {
  const status = useSyncExternalStore(
    updates.subscribe,
    updates.snapshot,
    updates.snapshot,
  );
  const { state } = status;
  if (state !== "ready" && state !== "installing") return null;
  const action = status.isOlder
    ? `Install older version ${status.version}`
    : `Update to ${status.version}`;
  // While busy, name the step so a newer release found on click is explained.
  const busy =
    state === "installing"
      ? {
          checking: "Checking for updates",
          downloading: `Downloading ${status.version}`,
          installing: "Updating Buzz",
          restarting: "Buzz will restart when it's idle",
        }[status.step]
      : null;
  const label = busy ?? `${action}. Buzz will restart.`;
  // The spinner hides the label, so it shows only for the install itself.
  const preparing = state === "installing" && status.step !== "installing";
  return (
    <Button
      type="button"
      size="sm"
      variant="prominent"
      aria-label={label}
      title={label}
      loading={state === "installing" && !preparing}
      disabled={preparing}
      focusableWhenDisabled={preparing || undefined}
      aria-busy={preparing || undefined}
      onClick={() => void updates.installAndRelaunch(status)}
    >
      <DownloadIcon size={16} />
      {busy ? `${busy}…` : action}
    </Button>
  );
}
