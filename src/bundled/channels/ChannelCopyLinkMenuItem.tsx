import { buzzOpenUrl } from "../../features/navigation/buzz-links";
import { LinkIcon } from "../../shared/design-system/icons";
import { MenuIcon, MenuItem } from "../../shared/design-system/ui/Menu";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { writeClipboardText } from "../../shared/clipboard";

/** Copies the community's HTTPS `/open/channel` link when its origin is known,
 * falling back to the `buzz://channel` form otherwise. */
export function ChannelCopyLinkMenuItem({
  channelId,
  communityOrigin,
}: {
  channelId: string;
  communityOrigin?: string | undefined;
}) {
  const notify = useToastNotification();
  const buzz = `buzz://channel/${encodeURIComponent(channelId)}`;
  const link = buzzOpenUrl(buzz, communityOrigin) ?? buzz;
  return (
    <MenuItem
      onClick={() =>
        writeClipboardText(link).then(
          () => notify("Link copied.", "success"),
          () => notify("Couldn’t copy the link.", "error"),
        )
      }
    >
      <MenuIcon>
        <LinkIcon size={14} />
      </MenuIcon>
      Copy link
    </MenuItem>
  );
}
