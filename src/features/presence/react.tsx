import { type ComponentProps, useCallback, useSyncExternalStore } from "react";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import type { Presence, PresenceStatus } from "./presence";

export function usePresenceStatus(
  presence: Presence | undefined,
  pubkey: string | undefined,
  profile = false,
): PresenceStatus {
  const subscribe = useCallback(
    (listener: () => void) =>
      presence && pubkey
        ? presence.subscribe(pubkey, listener, profile)
        : () => {},
    [presence, pubkey, profile],
  );
  const snapshot = useCallback(
    (): PresenceStatus =>
      presence && pubkey ? presence.status(pubkey) : "unknown",
    [presence, pubkey],
  );
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** The avatar badge for a status; Unknown shows none. */
export const presenceBadge = (status: PresenceStatus) =>
  status === "unknown" ? undefined : status;

/** A known status as people read it. */
export const presenceLabels = {
  online: "Online",
  away: "Away",
  offline: "Offline",
} as const;

/** What a screen reader hears beside a badged avatar; Unknown says nothing. */
export const presenceDescription = (status: PresenceStatus) =>
  status === "unknown" ? undefined : `Presence: ${status}`;

/** A person's avatar badged with their live presence. Unless `spoken` is
 * false, the status is also read ahead of the name that follows it, for rows
 * named by their content. */
export function PresenceAvatar({
  presence,
  pubkey,
  profile = false,
  spoken = true,
  ...avatar
}: Omit<ComponentProps<typeof Avatar>, "statusBadge"> & {
  presence: Presence | undefined;
  pubkey: string | undefined;
  /** Subscribe with profile priority, for someone the viewer is focused on. */
  profile?: boolean;
  spoken?: boolean;
}) {
  const status = usePresenceStatus(presence, pubkey, profile);
  return (
    <>
      <Avatar {...avatar} statusBadge={presenceBadge(status)} />
      {spoken && status !== "unknown" && (
        <span className="sr-only">{`${status}, `}</span>
      )}
    </>
  );
}
