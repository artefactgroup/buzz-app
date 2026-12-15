import { useEffect, useSyncExternalStore, type ComponentProps } from "react";
import { useChannelLabels } from "../../bundled/channels/useChannelLabels";
import { avatarMedia } from "../../shared/avatar-source";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { channelIcon } from "../channels/channel-icon";
import { plainText } from "../markdown/plain-text";
import { useChannelList } from "../relay/react";
import type { ScheduledSend } from "../relay/scheduled-sends";
import type { RelaySession } from "../relay/session";
import { ScheduledList, type ScheduledRowIdentity } from "./ScheduleSend";

/** A message's one-line preview: parsed once, not on every render. */
const lines = new WeakMap<object, string>();
function lineOf(item: ScheduledSend) {
  const message = item.message;
  if (!message) return "";
  let line = lines.get(message);
  if (line === undefined) {
    line = plainText(message.content) || "Attachment";
    lines.set(message, line);
  }
  return line;
}

/** Scheduled messages as rows like Drafts & sent: where each goes on the
 * Scheduled page, which spans conversations, and as yours in a
 * conversation's own list. */
export function ScheduledMessages({
  session,
  showPlace = false,
  ...list
}: {
  session: RelaySession;
  /** Name each row's conversation, for a list that spans them. */
  showPlace?: boolean;
} & Omit<ComponentProps<typeof ScheduledList>, "identity" | "line">) {
  const roster = useChannelList(session.channels);
  // DMs are named by their people, as in the sidebar.
  const { joined: channels } = useChannelLabels(
    roster.channels,
    session.profiles,
    session.names,
  );
  const profiles = useSyncExternalStore(
    session.profiles.subscribe,
    session.profiles.snapshot,
    session.profiles.snapshot,
  );
  // Your own picture, and each DM's other person's, as the sidebar shows them.
  const people = [
    ...new Set(
      list.items.flatMap((item) => {
        const author = item.message?.pubkey;
        const channel = channels.find((entry) => entry.id === item.channelId);
        const other =
          showPlace && channel?.channelType === "dm"
            ? channel.participants?.find((key) => key !== author)
            : undefined;
        return [author, other].filter((key): key is string => !!key);
      }),
    ),
  ]
    .filter((key) => !profiles.has(key))
    .sort()
    .join(",");
  useEffect(() => {
    if (people) void session.profiles.ensure(people.split(",")).catch(() => {});
  }, [people, session.profiles]);
  const personAvatar = (person: string | undefined, name: string) => {
    const profile = person ? profiles.get(person) : undefined;
    return (
      <Avatar
        size="fill"
        alt=""
        fallback={profile?.name || name}
        src={avatarMedia(profile?.picture, session.media)}
        shape={profile?.isAgent ? "squircle" : "circle"}
      />
    );
  };
  const identity = (item: ScheduledSend): ScheduledRowIdentity => {
    const author = item.message?.pubkey;
    if (!showPlace)
      return { avatar: personAvatar(author, "You"), title: "You" };
    const channel = channels.find((entry) => entry.id === item.channelId);
    const thread = !!item.rootId;
    if (!channel)
      return {
        avatar: personAvatar(author, "You"),
        title: "Unavailable conversation",
        thread,
      };
    const dm = channel.channelType === "dm";
    const title = dm
      ? channel.name || "Direct message"
      : channel.private || channel.channelType === "solo"
        ? channel.name
        : `#${channel.name}`;
    const where = `${title}${thread ? ", thread" : ""}`;
    if (dm) {
      const other = (channel.participants ?? []).find((key) => key !== author);
      return {
        avatar: personAvatar(other ?? author, title),
        title,
        where,
        thread,
      };
    }
    const Icon = channelIcon(channel);
    return {
      avatar: (
        <Avatar
          size="fill"
          alt=""
          fallback={title}
          fallbackContent={<Icon size={16} />}
          shape="squircle"
        />
      ),
      title,
      where,
      thread,
    };
  };
  return <ScheduledList {...list} identity={identity} line={lineOf} />;
}
