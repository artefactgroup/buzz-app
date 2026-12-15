import type { ReactNode } from "react";
import { useReadyImage } from "../../shared/design-system/useReadyImage";
import { useSharpImage } from "../../shared/design-system/useSharpImage";
import type { CustomEmoji as Emoji } from "../../features/relay/emoji";
import type { MediaSize } from "../../features/relay/transport";
import styles from "./Emoji.module.css";

/** Event URLs never bypass the captured community's media policy. Without
 * usable artwork it shows `fallback`, by default its `:shortcode:` text. */
export function CustomEmoji({
  emoji,
  media,
  fallback = `:${emoji.shortcode}:`,
}: {
  emoji: Emoji;
  media(url: string, size?: MediaSize): string | undefined;
  fallback?: ReactNode;
}) {
  const src = media(emoji.url, "emoji");
  const literal = `:${emoji.shortcode}:`;
  return src ? (
    <EmojiImage key={src} src={src} literal={literal} fallback={fallback} />
  ) : (
    fallback
  );
}

function EmojiImage({
  src,
  literal,
  fallback,
}: {
  src: string;
  literal: string;
  fallback: ReactNode;
}) {
  const ready = useReadyImage(src);
  const { status, failing } = ready;
  const image = useSharpImage(ready);
  // A source that failed keeps its text until a retry loads; the hidden retry
  // loads eagerly and copies nothing, so the text is copied once.
  const placeholder = failing && status !== "loaded";
  if (status === "failed") return fallback;
  return (
    <>
      {placeholder && fallback}
      <img
        {...image}
        className={styles.customEmoji}
        data-copy-emoji={placeholder ? undefined : literal}
        draggable={false}
        alt={placeholder ? "" : literal}
        title={placeholder ? undefined : literal}
        width={22}
        height={22}
        loading={placeholder ? "eager" : image.loading}
        hidden={placeholder}
      />
    </>
  );
}
