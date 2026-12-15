import type { ReactNode } from "react";
import { AvatarStack } from "../../shared/design-system/ui/AvatarStack";
import { PencilSimpleIcon } from "../../shared/design-system/icons/index";
import type { Profile } from "../relay/contracts";
import styles from "./Messages.module.css";
import { avatarMedia } from "../../shared/avatar-source";
import type { MediaSize } from "../relay/transport";

/** The stack's width, counting an overflow count as one slot. */
const PARTICIPANT_SLOTS = 4;

/** Shared summary contents for channel threads and collapsed reply branches. */
export function ReplySummary({
  count,
  participants,
  profiles,
  agentPubkeys,
  resolveName,
  media,
  unreadLabel,
  unreadCount,
  workingParticipants = [],
  activity,
  hideEmptyLabel = false,
  draft = false,
  replied = count > 0,
  fitAvatars = false,
}: {
  workingParticipants?: readonly string[];
  activity?: ReactNode;
  /** Activity-only triggers already have an accessible thread action label. */
  hideEmptyLabel?: boolean;
  /** An unsent reply waits in this thread; it names an empty thread itself. */
  draft?: boolean;
  /** The thread has replies, even when an activity line hides their count. */
  replied?: boolean;
  fitAvatars?: boolean;
  count: number;
  /** Newest replier first. */
  participants: readonly string[];
  profiles?: ReadonlyMap<string, Profile> | undefined;
  agentPubkeys?: ReadonlySet<string> | undefined;
  resolveName(id: string, fallback: string): string;
  media(url: string, size?: MediaSize): string | undefined;
  unreadLabel?: string | undefined;
  unreadCount?: number;
}) {
  const newest = [...new Set(participants)].filter(
    (id) => !workingParticipants.includes(id),
  );
  // A count stands in for at least two people, never for a single avatar
  // that would fit in its place.
  const shown =
    newest.length > PARTICIPANT_SLOTS
      ? PARTICIPANT_SLOTS - 1
      : PARTICIPANT_SLOTS;
  // Later avatars overlap earlier ones, so the newest replier renders last:
  // on top, beside the count.
  const stacked = [...newest.slice(0, shown).reverse(), ...newest.slice(shown)];
  return (
    <>
      <AvatarStack
        size="small"
        fit={fitAvatars}
        max={shown}
        items={stacked.map((id) => {
          const profile = profiles?.get(id);
          return {
            id,
            name: resolveName(id, profile?.name ?? id.slice(0, 10)),
            src: avatarMedia(profile?.picture, media),
            shape: agentPubkeys?.has(id) ? "squircle" : "circle",
          };
        })}
      />
      {activity}
      {(count > 0 || !(hideEmptyLabel || draft)) && (
        <span>
          {count > 0
            ? `${count} ${count === 1 ? "reply" : "replies"}`
            : "View thread"}
        </span>
      )}
      {unreadCount ? (
        <span>({unreadCount} new)</span>
      ) : unreadLabel ? (
        <span
          className={styles.threadUnread}
          aria-hidden="true"
          title={unreadLabel}
        />
      ) : null}
      {draft && (
        <span className={styles.threadDraft} data-thread-draft="">
          {replied && <span aria-hidden="true">·</span>}
          <PencilSimpleIcon size={14} aria-hidden="true" />
          {replied ? "Draft" : "Draft reply"}
        </span>
      )}
    </>
  );
}
