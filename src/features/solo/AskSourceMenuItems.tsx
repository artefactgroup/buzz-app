import { useSyncExternalStore } from "react";
import type { ChannelMessage } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import {
  MenuIcon,
  MenuItem,
  MenuSubmenu,
  MenuSubmenuPopup,
  MenuSubmenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { ChatCircleIcon } from "../../shared/design-system/icons";
import { useAfterMessageMenuClose } from "../messages/MessageActionBar";
import { askSources } from "./ask-sources";
import { openAskChat } from "./ask-workspace";
import { ownSolo } from "./labels";

const noSubscribe = () => () => {};
const noChats = () => "[]";

/** A private shortcut derived from the viewer's own chats, never a source write. */
export function AskSourceMenuItems({
  session,
  message,
  onOpenLink,
}: {
  session: RelaySession;
  message: ChannelMessage;
  onOpenLink(url: string): void;
}) {
  const afterClose = useAfterMessageMenuClose();
  // The host owns inventory loading. Subscribe only to this message's shortcuts;
  // unrelated activity and a read-only host without inventory change nothing.
  const saved = useSyncExternalStore(
    session.channels.subscribeList ?? noSubscribe,
    () =>
      JSON.stringify(
        (session.channels.list?.().channels ?? [])
          .filter(
            (chat) =>
              ownSolo(chat, session.viewer) &&
              chat.private &&
              !chat.cached &&
              chat.viewerMembership?.joined !== false &&
              askSources(chat.description).some(
                (source) =>
                  source.channelId === message.channelId &&
                  source.messageId === message.id,
              ),
          )
          .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
          .map(({ id, name }) => ({ id, name })),
      ),
    noChats,
  );
  const chats = JSON.parse(saved) as readonly { id: string; name: string }[];
  if (!chats.length) return null;
  const open = (id: string) => {
    const navigate = () => {
      if (!openAskChat(session, id))
        onOpenLink(`buzz://channel/${encodeURIComponent(id)}`);
    };
    if (afterClose) afterClose(navigate);
    else navigate();
  };
  const icon = (
    <MenuIcon>
      <ChatCircleIcon />
    </MenuIcon>
  );
  const first = chats[0];
  return chats.length === 1 && first ? (
    <MenuItem onClick={() => open(first.id)}>
      {icon}
      Open your agent chat
    </MenuItem>
  ) : (
    <MenuSubmenu>
      <MenuSubmenuTrigger>
        {icon}
        Open your agent chat
      </MenuSubmenuTrigger>
      <MenuSubmenuPopup>
        {chats.map((chat) => (
          <MenuItem key={chat.id} onClick={() => open(chat.id)}>
            {chat.name}
          </MenuItem>
        ))}
      </MenuSubmenuPopup>
    </MenuSubmenu>
  );
}
