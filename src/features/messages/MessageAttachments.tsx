import {
  type ReactNode,
  type Ref,
  type SyntheticEvent,
  useLayoutEffect,
  useSyncExternalStore,
} from "react";
import {
  AttachmentCard,
  AttachmentView,
  attachmentSlot,
  slotSize,
} from "../conversation/AttachmentView";
import { useConversationPresentation } from "../conversation/ConversationPresentation";
import type {
  AttachmentRenderer,
  ConversationExtensions,
} from "../conversation/contracts";
import type { Contribution } from "../../plugins/contributions";
import type { ChannelMessage } from "../relay/contracts";
import { safeMessageUrl } from "../relay/message-content";
import type { RelaySession } from "../relay/session";
import { AttachmentDownloadContext } from "./AttachmentDownloadContext";
import { attachmentGroups } from "./attachment-groups";
import { AttachmentImage } from "./AttachmentImage";
import { isNativeMediaSource, isProxySource } from "./attachment-source";
import { AudioAttachment } from "./AudioAttachment";
import { CollapsibleMediaGroup } from "./CollapsibleMediaGroup";
import { mediaGroupKey, type MediaSeek } from "./collapsed-media";
import { FileAttachment } from "./FileAttachment";
import { MediaAttachment, type MediaPlayback } from "./MediaAttachment";
import type { RailItem } from "./PreviewRail";
import { PhotoMasonry } from "./PhotoMasonry";
import { tileRatio } from "./tile-ratio";
import styles from "./Messages.module.css";
import { briefOf, quietBriefs } from "./live-media";
import type { MediaSize } from "../relay/transport";

type Attachment = ChannelMessage["attachments"][number];
/** How a group draws its items: each in its own frame, as square tiles in a
 * grid, or as tiles in a `PhotoMasonry`. */
type Tile = "list" | "grid" | "masonry";
type ItemShape = Readonly<{ tile: Tile; overlayCount: number; label: string }>;
const none: readonly never[] = [];
const noSubscribe = () => () => {};

/** A message's attachments as its row lists them: grouped, without those a
 * message renderer claims, and which of them a plugin draws itself. */
export function useAttachmentGroups(
  row: ChannelMessage,
  extensions: ConversationExtensions | undefined,
  {
    claimed,
    gallery,
  }: {
    /** A message renderer draws it in its card. */
    claimed(attachment: Attachment): boolean;
    /** Whether the host opens a gallery. */
    gallery: boolean;
  },
) {
  // A plugin may draw an image itself, such as a shared agent's card; it
  // stands alone rather than joining the gallery around it.
  const attachmentRenderers = useSyncExternalStore(
    extensions?.attachments?.subscribe ?? noSubscribe,
    extensions?.attachments?.snapshot ?? (() => none),
    extensions?.attachments?.snapshot ?? (() => none),
  );
  const drawn = (attachment: Attachment) =>
    attachment.kind === "image" &&
    attachmentRenderers.some((renderer) => {
      try {
        return renderer.matches(attachment);
      } catch {
        return false;
      }
    });
  // Gallery-backed images and videos share a group, preserving sender order.
  return { ...attachmentGroups(row, { claimed, drawn, gallery }), drawn };
}

/** Every attachment of a message, grouped as a row groups them, for a reader
 * that opens from the message's id and has no row to ask. A message
 * renderer's claims don't count here: the reader draws the message's text and
 * never the renderer's card, so an attachment the card would draw is listed. */
export function useReaderAttachments(
  row: ChannelMessage,
  extensions: ConversationExtensions | undefined,
  gallery: boolean,
) {
  return useAttachmentGroups(row, extensions, {
    claimed: () => false,
    gallery,
  });
}

/** Files and audio clips go in the message's preview rail, ahead of its link
 * cards; images and videos stay in its attachment list, above the rail. */
export const inRail = (group: readonly Attachment[]) =>
  group[0]?.kind === "file" || group[0]?.kind === "audio";

const handoffOf = (row: ChannelMessage, reader: boolean) =>
  reader
    ? { messageId: row.id, reader: true }
    : row.audience === "details"
      ? { messageId: row.id }
      : undefined;

/** The message's file and audio cards for its preview rail, in the order it
 * lists them. The host's own cards and the renderers that set `rail` get the
 * small slot. `renderers` is `useAttachmentRenderers` of
 * `extensions.attachments`. */
export function attachmentCards({
  row,
  attachments,
  reader = false,
  extensions,
  renderers,
  media,
  onOpenLink,
  onLent,
}: {
  row: ChannelMessage;
  attachments: readonly Attachment[];
  reader?: boolean;
  extensions?: ConversationExtensions | undefined;
  renderers: readonly Contribution<AttachmentRenderer>[];
  media(url: string): string | undefined;
  onOpenLink(url: string): boolean;
  onLent?: ((lent: boolean) => void) | undefined;
}): RailItem[] {
  const handoff = handoffOf(row, reader);
  const registry = extensions?.attachments;
  return attachments.flatMap((item): RailItem[] => {
    const url = safeMessageUrl(item.url);
    if (!url) return [];
    const attachment = { ...item, url };
    const source = media(url);
    const host = (node: ReactNode): RailItem[] => [
      { key: url, kind: "attachment", slot: "small", render: () => node },
    ];
    // Only a renderer's card has a slot to choose, and a message's rails have
    // a large one, so no card here gets null.
    const viewed = (
      card: (size: ReturnType<typeof slotSize>) => ReactNode,
    ): RailItem[] => {
      const slot = attachmentSlot(renderers, attachment) ?? undefined;
      return [
        {
          key: url,
          kind: "attachment",
          slot,
          render: () => card(slotSize(slot)),
        },
      ];
    };
    const file = (
      <FileAttachment
        key={url}
        attachment={attachment}
        source={source}
        onOpenLink={onOpenLink}
      />
    );
    if (attachment.kind === "file")
      return source && registry
        ? viewed((size) => (
            <AttachmentCard
              slotted
              size={size}
              registry={registry}
              attachment={attachment}
              source={source}
              placement="message"
              message={row}
              FileCard={FileAttachment}
              fallback={file}
            />
          ))
        : host(file);
    if (!source || !(isProxySource(source) || isNativeMediaSource(source)))
      return host(file);
    const player = (
      <AudioAttachment
        key={url}
        attachment={attachment}
        source={source}
        {...(handoff ? { handoff, onLent } : {})}
      />
    );
    return registry
      ? viewed((size) => (
          <AttachmentDownloadContext value={true}>
            <AttachmentCard
              slotted
              size={size}
              registry={registry}
              attachment={attachment}
              source={source}
              placement="message"
              message={row}
              fallback={player}
            />
          </AttachmentDownloadContext>
        ))
      : host(player);
  });
}

/** A message's images and videos, as its row lists them under its text and
 * as a details message's reader lists them under the whole message: one list,
 * so the two cannot differ. Its files and audio clips go in `attachmentCards`. */
export function MessageAttachments({
  row,
  groups,
  drawn,
  reader = false,
  forwarded = false,
  session,
  extensions,
  media: attachmentMedia,
  onOpenLink,
  canOpenLink,
  cached = false,
  keepMounted,
  mode,
  scope,
  mediaSeek,
  seekGroup,
  onPlayback,
  onOpenMediaReview,
  onLent,
  list,
  onMedia,
  masonry = false,
}: {
  row: ChannelMessage;
  /** The groups to list, from `useAttachmentGroups`. */
  groups: readonly (readonly Attachment[])[];
  /** A plugin draws it itself. */
  drawn(attachment: Attachment): boolean;
  /** Listed in the reader of a details message rather than in its row. */
  reader?: boolean;
  /** Listed inside the forwarded message card. */
  forwarded?: boolean;
  session?: RelaySession | undefined;
  extensions?: ConversationExtensions | undefined;
  media(url: string, size?: MediaSize): string | undefined;
  onOpenLink(url: string): boolean;
  canOpenLink?: ((target: string) => boolean) | undefined;
  /** The channel is saved for offline reading. */
  cached?: boolean;
  /** Pins the owning row in a virtualized list; returns the release. */
  keepMounted?: (() => () => void) | undefined;
  mode?: "inline" | "thread" | undefined;
  scope?: string | undefined;
  mediaSeek?: MediaSeek | undefined;
  seekGroup?: readonly Attachment[] | undefined;
  onPlayback?: ((playback: MediaPlayback) => void) | undefined;
  onOpenMediaReview?:
    | ((
        messageId: string,
        attachment: Attachment,
        seconds: number,
        hasComments?: boolean,
        attachments?: ChannelMessage["attachments"],
      ) => void)
    | undefined;
  /** Whether a reader holds playback it took from this row. */
  onLent?: ((lent: boolean) => void) | undefined;
  /** The row's own list, which its action bar and its media tracking find. */
  list?: Ref<HTMLDivElement> | undefined;
  /** Media events from the list's players, plugin ones included. */
  onMedia?: ((event: SyntheticEvent<HTMLDivElement>) => void) | undefined;
  /** Lays a group of two or more photos, with any videos among them, out in
   * a `PhotoMasonry` when the host opens a gallery. */
  masonry?: boolean;
}) {
  // A details message's reader takes the playback of its videos and audio
  // clips over from its row, and hands it back. A gallery's tiles never play,
  // so they hand nothing.
  const handoff = handoffOf(row, reader);
  // What its players do not take over, a plugin's player in the row, stops:
  // nothing in the row plays on under a reader on screen.
  const active = useConversationPresentation();
  useLayoutEffect(() => {
    if (reader && active) quietBriefs(row.id);
  }, [reader, active, row.id]);
  if (!groups.length) return null;
  const openReview = onOpenMediaReview
    ? {
        onOpenReview: (item: Attachment, seconds: number) =>
          onOpenMediaReview(
            row.id,
            item,
            seconds,
            row.replyCount > 0 ||
              (!!row.threadRootId && row.threadRootId !== row.id),
            row.attachments,
          ),
      }
    : {};
  const imageOf = (
    attachment: Attachment,
    url: string,
    { label, tile, overlayCount }: ItemShape,
    name: string | undefined,
  ) => {
    const source = attachmentMedia(url);
    const small = attachmentMedia(url, "small");
    // Third-party URLs map to themselves: no thumbnail. JPEG drops alpha, so
    // these formats use the WebP variant.
    const alpha = /^(.+\/[0-9a-f]{64})\.(?:png|gif|webp|avif)$/.exec(url);
    const thumbnail =
      small === source
        ? undefined
        : alpha
          ? attachmentMedia(`${alpha[1]}.thumb.webp`)
          : small;
    const image = (
      <AttachmentImage
        onOpenLink={canOpenLink?.(attachment.url) ? onOpenLink : undefined}
        key={url}
        session={session}
        attachment={{ ...attachment, url }}
        source={source}
        preview={attachmentMedia(url, "medium")}
        thumbnail={thumbnail}
        cached={cached}
        compact={tile !== "list"}
        fill={tile === "masonry"}
        overlayCount={overlayCount}
        keepMounted={keepMounted}
        label={label}
        name={name}
        {...openReview}
      />
    );
    return source && extensions?.attachments && drawn(attachment) ? (
      <AttachmentView
        key={url}
        registry={extensions.attachments}
        attachment={{ ...attachment, url }}
        source={source}
        placement="message"
        message={row}
        fallback={image}
      />
    ) : (
      image
    );
  };
  const videoOf = (
    attachment: Attachment,
    url: string,
    { label, tile, overlayCount }: ItemShape,
    seek: MediaSeek | undefined,
  ) => (
    <MediaAttachment
      key={url}
      attachment={{ ...attachment, url }}
      media={attachmentMedia}
      // A masonry tile plays in place, unless it covers the photos left over.
      compact={
        !!onOpenMediaReview &&
        (tile === "grid" || (tile === "masonry" && overlayCount > 0))
      }
      fill={tile === "masonry"}
      overlayCount={overlayCount}
      label={label}
      {...(mode ? { mode } : {})}
      {...(handoff ? { handoff, onLent } : {})}
      {...(attachment.kind === "video" && seek
        ? {
            seekTo: seek.seconds,
            ...(seek.request !== undefined && { seekRequest: seek.request }),
          }
        : {})}
      {...(onPlayback ? { onPlayback } : {})}
      {...openReview}
    />
  );
  const groupOf = (group: readonly Attachment[]) => {
    const first = group[0];
    const images = first?.kind === "image" || first?.kind === "video";
    const imageOnly = group.every((item) => item.kind === "image");
    const groupLabel = `${group.length} ${imageOnly ? (group.length === 1 ? "image" : "images") : "photos and videos"}`;
    const own = images && !(first && drawn(first));
    // Opening the gallery is what shows the rest, so only a host with one
    // leaves any out.
    const gallery = images && !!onOpenMediaReview;
    // A lone photo keeps its own frame, which neither enlarges a small one
    // nor crops a panorama; videos without a photo keep their players.
    const inMasonry =
      masonry &&
      !reader &&
      own &&
      gallery &&
      group.length > 1 &&
      group.some((item) => item.kind === "image");
    const collapsed = !inMasonry && gallery && group.length > 4;
    const tile: Tile = inMasonry
      ? "masonry"
      : group.length >= 4
        ? "grid"
        : "list";
    const item = (
      attachment: Attachment,
      index: number,
      covered: boolean,
      seek: MediaSeek | undefined,
    ) => {
      const url = safeMessageUrl(attachment.url);
      if (!url) return null;
      const shape: ItemShape = {
        tile,
        overlayCount: covered ? group.length - index : 0,
        label: covered
          ? `View all ${groupLabel}, starting at ${imageOnly ? "image" : "item"} ${index + 1}`
          : attachment.kind !== "image"
            ? `Open video ${index + 1} of ${group.length}`
            : group.length > 1
              ? `Open image ${index + 1} of ${group.length}`
              : "Open image attachment",
      };
      return attachment.kind === "image"
        ? imageOf(
            attachment,
            url,
            shape,
            group.length > 1
              ? `image ${index + 1} of ${group.length}`
              : undefined,
          )
        : videoOf(attachment, url, shape, seek);
    };
    const items = (seek: MediaSeek | undefined) =>
      inMasonry ? (
        <PhotoMasonry
          ratios={group.map(tileRatio)}
          tile={(index, covered) => {
            const attachment = group[index];
            return attachment && item(attachment, index, covered, seek);
          }}
        />
      ) : (
        (collapsed ? group.slice(0, 4) : group).map((attachment, index) =>
          item(attachment, index, collapsed && index === 3, seek),
        )
      );
    if (!reader && first && own)
      return (
        <CollapsibleMediaGroup
          key={first.url}
          groupKey={mediaGroupKey(row.id, first.url)}
          scope={scope}
          label={
            group.length === 1 ? (imageOnly ? "Image" : "Video") : groupLabel
          }
          imageList={!inMasonry && (imageOnly || group.length >= 4)}
          grid={!inMasonry && group.length >= 4}
          seek={mediaSeek}
          openOnSeek={group === seekGroup}
        >
          {(allowSeek) => items(allowSeek ? mediaSeek : undefined)}
        </CollapsibleMediaGroup>
      );
    return own && (imageOnly || group.length >= 4) ? (
      <div className={styles.imageGroup} key={first?.url}>
        {/* biome-ignore lint/a11y/useSemanticElements: This labels related media links, not a fieldset of form controls. */}
        <div
          className={`${styles.imageList} ${group.length >= 4 ? styles.imageGrid : ""}`}
          data-image-grid={group.length >= 4 || undefined}
          role="group"
          aria-label={groupLabel}
        >
          {items(undefined)}
        </div>
      </div>
    ) : (
      items(undefined)
    );
  };
  return (
    <div
      className={styles.messageAttachments}
      data-message-attachments={reader ? undefined : true}
      data-forwarded-attachments={forwarded || undefined}
      {...(handoff && !reader ? { [briefOf]: row.id } : {})}
      ref={list}
      onPlay={onMedia}
      onPause={onMedia}
      onEnded={onMedia}
      onEmptied={onMedia}
      onError={onMedia}
    >
      {groups.map(groupOf)}
    </div>
  );
}
