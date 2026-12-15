import { useRef, useState } from "react";
import { useMediaCorners } from "../features/messages/use-media-corners";
import videoStyles from "../features/messages/VideoPlayer.module.css";
import { ImageViewerFrame } from "../features/messages/ImageViewer";
import { CaretLeftIcon, CaretRightIcon } from "../shared/design-system/icons";
import { IconButton } from "../shared/design-system/ui/IconButton";
import styles from "./Settings.module.css";

type PluginMedia = {
  name: string;
  screenshots: readonly { url: string; caption: string }[];
};

export function MarketplaceMediaCarousel({
  listing,
}: {
  listing: PluginMedia;
}) {
  const [index, setIndex] = useState(0);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const captionCorners = useMediaCorners();
  const { name, screenshots: shots } = listing;
  const shot = shots[index];
  if (!shot) return null;
  const count = shots.length;
  const move = (offset: number) =>
    setIndex((current) => (current + offset + count) % count);
  return (
    <section
      aria-label={`${name} screenshots`}
      className={`grid min-w-0 gap-1 ${styles.publisherMediaCarousel}`}
      onKeyDown={(event) => {
        // The viewer is portalled out of Settings, but React still bubbles
        // Escape through both the plugin pane and the Settings dialog.
        if (!open || event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-label={`Enlarge screenshot: ${shot.caption}`}
        data-color-mode="dark"
        className={`relative block w-full cursor-pointer overflow-hidden p-0 ${styles.pluginMediaImage}`}
        onClick={() => setOpen(true)}
      >
        <img
          key={shot.url}
          src={shot.url}
          alt=""
          width={960}
          height={600}
          className="block w-full"
        />
        <span
          ref={captionCorners}
          className={`${videoStyles.inlineOverlay} ${styles.publisherMediaCaption}`}
          title={shot.caption}
          aria-hidden="true"
        >
          <span className="truncate">{shot.caption}</span>
        </span>
      </button>
      {count > 1 && (
        <div className="flex items-center justify-center gap-2">
          <IconButton
            size="compact"
            variant="ghost"
            aria-label="Previous screenshot"
            icon={<CaretLeftIcon size={16} />}
            onClick={() => move(-1)}
          />
          <span
            className="text-caption text-secondary"
            aria-live="polite"
            aria-atomic="true"
          >
            {index + 1} / {count}
            <span className="sr-only"> {shot.caption}</span>
          </span>
          <IconButton
            size="compact"
            variant="ghost"
            aria-label="Next screenshot"
            icon={<CaretRightIcon size={16} />}
            onClick={() => move(1)}
          />
        </div>
      )}
      {open && (
        <ImageViewerFrame
          url={shot.url}
          source={shot.url}
          name={shot.caption}
          restoreFocus={trigger}
          onClose={() => setOpen(false)}
        />
      )}
    </section>
  );
}
