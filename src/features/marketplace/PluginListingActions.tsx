import { useCopyFeedback } from "../../shared/CopyFeedback";
import { writeClipboardText } from "../../shared/clipboard";
import { CheckIcon, LinkIcon } from "../../shared/design-system/icons";

import { IconButton } from "../../shared/design-system/ui/IconButton";
import { useToastNotification } from "../../shared/design-system/ui/Toast";

export function PluginListingActions({ link }: { link: string }) {
  const notify = useToastNotification();
  const { copy, copied, pending, status } = useCopyFeedback({
    reportsRefusal: true,
  });
  const Icon = copied ? CheckIcon : LinkIcon;
  return (
    <>
      <IconButton
        aria-label="Copy link"
        title="Copy link"
        hint="familiar"
        variant="subtle"
        size="compact"
        disabled={pending || copied}
        focusableWhenDisabled
        icon={<Icon size={16} aria-hidden="true" />}
        onClick={async () => {
          if ((await copy(() => writeClipboardText(link))) === "failed")
            notify("Couldn’t copy the link. Try again.", "error");
        }}
      />
      {status}
    </>
  );
}
