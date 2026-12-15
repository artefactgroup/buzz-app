import { invoke, isTauri } from "@tauri-apps/api/core";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { XIcon } from "../../shared/design-system/icons";
import { Badge, type BadgeTone } from "../../shared/design-system/ui/Badge";
import { ContentCard } from "../../shared/design-system/ui/ContentCard";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { isPrimaryModifiedClick } from "../navigation/use-open-modified-external-links";
import styles from "./SmallCard.module.css";

/** The host's card for the small slot of a message's preview rail. Its
 * layout belongs to the host and may change; these props are what stays. */
export type SmallCardProps = Readonly<{
  /** Where the card leads: its `href`, so a middle-click or a copied link
   * still works. */
  url: string;
  /** Opens the card, as `LinkPreviewProps.open` does. When it returns false,
   * the browser follows `url` in a new tab. */
  open(): boolean;
  /** One line; a longer title ends in an ellipsis. */
  title: ReactNode;
  /** One line under the title, such as the site or the item's state. */
  caption?: ReactNode;
  /** The tile's picture. Until it loads, or when it fails, the tile shows
   * `icon`, so the tile never appears or goes. With neither `image` nor
   * `icon` there is no tile, and the text takes the card's full width, so
   * decide the tile by the kind of card, not by what has loaded: when an
   * `image` may come, pass `icon` from the first frame. */
  image?: string | undefined;
  /** The tile without an image, such as the service's mark; 20px. */
  icon?: ReactNode;
  /** A short state after the title, drawn as a pill, such as "Merged". */
  status?: string | undefined;
  /** The pill's colour, as `Badge` draws it: `danger` for a failure the
   * viewer should notice, such as "Couldn’t join", `success` for a finished
   * good state, `warning` for one that needs attention. Defaults to
   * `neutral`, which also suits a state in progress, such as "Running". */
  statusTone?: BadgeTone | undefined;
  /** At most one control at the card's end, such as a **Review** button.
   * It sits outside the card's link, so it may be a button. */
  action?: ReactNode;
  /** True while the card is still reading what it shows. */
  loading?: boolean | undefined;
  /** Pass `LinkPreviewProps.dismiss` as it is: when present, the card shows
   * the remove control in its top-right corner. */
  dismiss?: (() => Promise<void>) | undefined;
}>;

function Tile({
  image,
  icon,
}: {
  image?: string | undefined;
  icon: ReactNode;
}) {
  const [broken, setBroken] = useState<string>();
  return (
    <span className={styles.tile}>
      {image && broken !== image ? (
        <img
          src={image}
          alt=""
          decoding="async"
          onError={() => setBroken(image)}
        />
      ) : (
        icon
      )}
    </span>
  );
}

/** Fills its slot: an optional 40px tile, a title line and a caption line,
 * the same height from the first frame whether it is loading or loaded. */
export function SmallCard({
  url,
  open,
  title,
  caption,
  image,
  icon,
  status,
  statusTone,
  action,
  loading,
  dismiss,
}: SmallCardProps) {
  const notify = useToastNotification();
  const frame = useRef<HTMLSpanElement>(null);
  const actionBox = useRef<HTMLSpanElement>(null);
  const hasAction = !!action;
  const hasDismiss = !!dismiss;
  // The action sits over the link, so the text stops where it begins.
  // biome-ignore lint/correctness/useExhaustiveDependencies: hasAction mounts and unmounts the measured box, and hasDismiss shifts it without resizing it.
  useLayoutEffect(() => {
    const root = frame.current;
    const node = actionBox.current;
    if (!root || !node) return;
    const clear = () =>
      root.style.setProperty(
        "--small-card-action",
        `${root.getBoundingClientRect().right - node.getBoundingClientRect().left}px`,
      );
    clear();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(clear);
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasAction, hasDismiss]);
  return (
    <span
      ref={frame}
      className={styles.frame}
      data-dismissible={dismiss ? "" : undefined}
      data-small-card=""
    >
      <ContentCard
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        aria-busy={loading || undefined}
        onClick={(event) => {
          // Tauri's external-link opener skips primary-modified clicks.
          if (
            /^https?:\/\//i.test(url) &&
            isPrimaryModifiedClick(event) &&
            isTauri()
          ) {
            event.preventDefault();
            void invoke("plugin:opener|open_url", { url }).catch(() => {});
            return;
          }
          if (
            !event.metaKey &&
            !event.ctrlKey &&
            !event.shiftKey &&
            !event.altKey &&
            open()
          )
            event.preventDefault();
        }}
      >
        <span className={styles.layout} data-action={hasAction || undefined}>
          {(image !== undefined || icon !== undefined) && (
            <Tile key={image} image={image} icon={icon} />
          )}
          <span className={styles.body}>
            <span className={styles.heading}>
              <span className={styles.title}>{title}</span>
              {status && <Badge tone={statusTone ?? "neutral"}>{status}</Badge>}
            </span>
            {caption !== undefined && (
              <span className={styles.caption}>{caption}</span>
            )}
          </span>
        </span>
      </ContentCard>
      {hasAction && (
        <span ref={actionBox} className={styles.action}>
          {action}
        </span>
      )}
      {dismiss && (
        <span className={styles.dismiss}>
          <IconButton
            size="xs"
            shape="round"
            variant="glyph"
            type="button"
            aria-label={`Remove preview of ${hostOf(url)}`}
            title="Remove preview"
            icon={<XIcon size={16} />}
            onClick={() => {
              // The host refuses an overlapping removal, so the button stays
              // enabled and keeps focus for a retry.
              dismiss().catch((error: unknown) =>
                notify(
                  error instanceof Error && error.message
                    ? `Couldn’t remove the preview. ${error.message}`
                    : "Couldn’t remove the preview.",
                  "error",
                ),
              );
            }}
          />
        </span>
      )}
    </span>
  );
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/\.+$/, "").replace(/^www\./, "");
  } catch {
    return url;
  }
};
