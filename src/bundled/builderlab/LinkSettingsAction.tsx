import { useCallback, useSyncExternalStore } from "react";
import { Button } from "../../shared/design-system/ui/Button";
import type { LinkOutcomes } from "./link-outcomes";
import type { BuilderlabSession } from "./session";

/**
 * A link refusal needs account guidance, not another attempt with this key.
 * Offered only while Settings explains that refusal: one from another
 * sign-in server has nothing to show there.
 */
export function LinkSettingsAction({
  error,
  outcomes,
  session,
  close,
  openSettings,
}: {
  error: unknown;
  /** Closes a host that would cover Settings. */
  close?: (() => void) | undefined;
  outcomes: LinkOutcomes;
  /** The sign-in Builderlab settings manages. */
  session: BuilderlabSession;
  openSettings(): void;
}) {
  const explained = useSyncExternalStore(
    useCallback(
      (listener: () => void) => outcomes.subscribe(session, listener),
      [outcomes, session],
    ),
    () => outcomes.explains(session, error),
  );
  if (!explained) return null;
  return (
    <Button
      variant="link"
      size="text"
      onClick={() => {
        close?.();
        openSettings();
      }}
    >
      Open Builderlab settings
    </Button>
  );
}
