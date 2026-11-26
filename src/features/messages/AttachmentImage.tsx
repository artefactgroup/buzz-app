import { useConversationPresentation } from "../conversation/ConversationPresentation";
import { prepareReviewEntrance } from "./use-review-entrance";
import { useMediaCorners } from "./use-media-corners";
import { MediaViewer } from "./MediaAttachment";
import { MediaContextMenu } from "./MediaContextMenu";
import { focusRetry, ImageLoadError } from "./ImageLoadError";
import {
  imageFailed,
  imageLoaded,
  retryImage,
  useImageLoad,
} from "./image-load";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { Attachment } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import { imageDimensions, rememberImageDimensions } from "./image-dimensions";
import { validatedBlurhash } from "../relay/blurhash";
import { BLURHASH_SIZE, paintBlurhash } from "./blurhash";
import {
  decodedImageCapture,
  hasDecodedImage,
  retainDecodedImage,
  takeDecodedImage,
} from "../relay/media";
import styles from "./Messages.module.css";

export function AttachmentImage({
  attachment,
  session,
  source,
  preview,
  thumbnail,
  cached = false,
  compact = false,
  fill = false,
  overlayCount = 0,
  onOpenReview,
  onOpenLink,
  keepMounted,
  label = "Open image attachment",
  name,
}: {
  label?: string;
  /** Names the image in its recovery when neighbors share a label, e.g. "image 2 of 4". */
  name?: string | undefined;
  attachment: Attachment;
  session?: RelaySession | undefined;
  source: string | undefined;
  /** The copy sized for the timeline; menus, links and viewers keep `source`. */
  preview?: string | undefined;
  thumbnail?: string | undefined;
  cached?: boolean;
  /** Square thumbnail geometry for a condensed image group. */
  compact?: boolean;
  /** With `compact`, fills its box's height too, cropped to the box's shape:
   * a masonry tile sets the shape. */
  fill?: boolean;
  /** Includes the covered image, matching the gallery's remaining count. */
  overlayCount?: number;
  onOpenReview?: (attachment: Attachment, seconds: number) => void;
  onOpenLink?: ((url: string) => boolean) | undefined;
  /** Pins the owning row in a virtualized list; returns the release. */
  keepMounted?: (() => () => void) | undefined;
}) {
  const active = useConversationPresentation();
  const corners = useMediaCorners();
  const [viewerOpen, setViewerOpen] = useState(false);
  if (!active && viewerOpen) setViewerOpen(false);
  // The viewer portal and its opener live in this row; eviction closes it.
  useEffect(() => {
    const release = viewerOpen ? keepMounted?.() : undefined;
    // The modal boundary restores focus on the next frame; releasing after it
    // lets the restored preview keep the row mounted instead.
    return release && (() => void requestAnimationFrame(release));
  }, [viewerOpen, keepMounted]);
  const [decoded, setDecoded] = useState<{
    source: string | undefined;
    session: RelaySession | undefined;
    dimensions?: NonNullable<Attachment["dimensions"]>;
  }>({ source, session });
  if (decoded.source !== source || decoded.session !== session)
    setDecoded({ source, session });
  const onDecoded = useCallback(
    (dimensions: NonNullable<Attachment["dimensions"]>) => {
      if (source) {
        rememberImageDimensions(session, source, dimensions);
        setDecoded({ source, session, dimensions });
      }
    },
    [source, session],
  );
  // A timeline copy that fails to load falls back to the original.
  const [failedPreview, setFailedPreview] = useState<string>();
  const pixels = preview && preview !== failedPreview ? preview : source;
  const previewFailed = useCallback(() => setFailedPreview(preview), [preview]);
  const decodedDimensions =
    decoded.source === source && decoded.session === session
      ? decoded.dimensions
      : undefined;
  const load = useImageLoad(source);
  // Pixels this view already shows outlast another view's failed request. The
  // "+N" tile stays the gallery link.
  const failed = !!load && !overlayCount && !decodedDimensions;
  // Focus follows the frame's control across a failure and its recovery: the
  // link while the image opens, Retry while it failed. React detaches a ref
  // before this commit edits or removes its element, so each records focus
  // while it still holds it; the frame's ref re-attaches when `failed` flips.
  const handoff = useRef(false);
  const keepFocus = useCallback(
    (element: HTMLElement) => () => {
      if (element.contains(document.activeElement)) handoff.current = true;
    },
    [],
  );
  const frame = useCallback(
    (element: HTMLAnchorElement) => {
      const release = corners(element);
      const forget = keepFocus(element);
      // React leaves the click trap it set for `onClick` (Safari's
      // trapClickOnNonInteractiveElement) after the prop goes, and Chromium
      // exposes an anchor with a click listener as a link even without href.
      if (failed) element.onclick = null;
      if (handoff.current) {
        handoff.current = false;
        const focused = document.activeElement;
        if (focused === document.body || focused === element) {
          if (failed) focusRetry(element);
          else element.focus({ preventScroll: true });
        }
      }
      return () => {
        forget();
        release?.();
      };
    },
    [corners, keepFocus, failed],
  );
  const knownDimensions = decodedDimensions ?? imageDimensions(session, source);
  const dimensions = knownDimensions ?? attachment.dimensions;
  const width = dimensions
    ? Math.min(
        360,
        dimensions.width,
        (320 * dimensions.width) / dimensions.height,
      )
    : 0;
  const height = dimensions
    ? (width * dimensions.height) / dimensions.width
    : 0;
  const previewWidth = knownDimensions ? Math.max(1, width) : width;
  const previewHeight = knownDimensions ? Math.max(1, height) : height;
  const style = compact
    ? // Percentage padding reserves square tracks in WebKit too, including when
      // this grid is measured inside the virtualized, right-aligned message row.
      fill
      ? { width: "100%", height: "100%", aspectRatio: "auto" }
      : { width: "100%", height: 0, paddingBottom: "100%", aspectRatio: "auto" }
    : dimensions &&
        Number.isFinite(previewWidth) &&
        Number.isFinite(previewHeight) &&
        previewWidth >= 1 &&
        previewHeight >= 1
      ? {
          width: previewWidth,
          aspectRatio: knownDimensions
            ? `${previewWidth} / ${previewHeight}`
            : `${dimensions.width} / ${dimensions.height}`,
        }
      : undefined;
  const viewImage = () => {
    if (onOpenReview) onOpenReview(attachment, 0);
    else if (!onOpenLink?.(attachment.url)) setViewerOpen(true);
  };
  if (!source && !overlayCount)
    return cached ? (
      <span
        ref={corners}
        className={`${styles.attachmentImage} ${styles.mediaPlaceholder}`}
        style={style}
        aria-hidden="true"
      />
    ) : (
      <span
        ref={corners}
        className={`${styles.attachmentImage} ${styles.mediaPlaceholder} ${styles.attachmentImageUnavailable}`}
        style={style}
        role="status"
      >
        <span>Image unavailable</span>
      </span>
    );
  return (
    <>
      <MediaContextMenu
        kind="image"
        url={attachment.url}
        source={source}
        name={attachment.name}
        onView={viewImage}
      >
        {/* A failure keeps this frame, its preview and its request in place.
            Without href or a click listener it is no link, so its Retry is not
            nested in one. */}
        <a
          ref={frame}
          className={styles.attachmentImage}
          style={style}
          role={failed ? "none" : undefined}
          href={failed ? undefined : (source ?? attachment.url)}
          target="_blank"
          rel="noreferrer"
          aria-label={failed ? undefined : label}
          data-media-preview=""
          data-image-ready={decodedDimensions ? true : undefined}
          data-image-failed={failed ? "" : undefined}
          onClick={
            failed
              ? undefined
              : (event) => {
                  // Every activation stays in-app, modifiers included: the desktop
                  // opener treats an unprevented Ctrl/Shift or `_blank` click as browser
                  // intent, and no browser tab holds the app's credentials.
                  event.preventDefault();
                  prepareReviewEntrance(event);
                  viewImage();
                }
          }
        >
          {/* Retargeting retires both the DOM pixels and all pending callbacks before
              the new source can paint. Session switches also remount the workspace. */}
          <span className={styles.attachmentImagePixels}>
            {source && (
              <ImagePixels
                key={JSON.stringify([pixels, attachment.blurhash])}
                session={session}
                source={pixels ?? source}
                originalSource={source}
                onFailed={pixels === source ? undefined : previewFailed}
                thumbnail={thumbnail}
                blurhash={attachment.blurhash}
                paused={failed && load === "failed"}
                onDecoded={onDecoded}
              />
            )}
            {overlayCount > 0 && (
              <span className={styles.imageOverflow} aria-hidden="true">
                +{overlayCount}
              </span>
            )}
          </span>
          <svg
            className={styles.imageOutline}
            data-image-outline=""
            aria-hidden="true"
          >
            <path />
          </svg>
          {failed && source && (
            <ImageLoadError
              ref={keepFocus}
              name={name}
              retrying={load === "retrying"}
              onRetry={() => retryImage(source)}
            />
          )}
        </a>
      </MediaContextMenu>
      {active &&
        viewerOpen &&
        createPortal(
          <MediaViewer
            title="Image attachment"
            close={() => setViewerOpen(false)}
          >
            <MediaContextMenu
              kind="image"
              url={attachment.url}
              source={source}
              name={attachment.name}
            >
              <img
                className={styles.mediaViewerImage}
                src={source}
                alt="Attachment preview"
              />
            </MediaContextMenu>
          </MediaViewer>,
          document.body,
        )}
    </>
  );
}

function ImagePixels({
  session,
  source,
  originalSource,
  thumbnail,
  blurhash,
  paused,
  onDecoded,
  onFailed,
}: {
  session: RelaySession | undefined;
  source: string;
  originalSource: string;
  thumbnail: string | undefined;
  blurhash: string | undefined;
  /** Keeps the preview without requesting a failed original until Retry. */
  paused: boolean;
  onDecoded: (dimensions: NonNullable<Attachment["dimensions"]>) => void;
  onFailed?: (() => void) | undefined;
}) {
  const image = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const host = useRef<HTMLSpanElement>(null);
  // Only peeks: the layout effect claims the element before paint, and a
  // concurrent mount of the same source falls back to its own original.
  const [retained, setRetained] = useState(
    () => !!session && hasDecodedImage(session, source),
  );
  const [ready, setReady] = useState(false);
  const [thumbnailLoaded, setThumbnailLoaded] = useState(false);
  const hash = validatedBlurhash(blurhash);
  useLayoutEffect(() => {
    if (!retained) return;
    const capture = decodedImageCapture();
    const original = session && takeDecodedImage(session, source);
    if (!original) {
      setRetained(false);
      return;
    }
    host.current?.append(original);
    onDecoded({ width: original.naturalWidth, height: original.naturalHeight });
    return () => {
      original.remove();
      retainDecodedImage(session, source, original, capture);
    };
  }, [retained, session, source, onDecoded]);
  useEffect(() => {
    const original = image.current;
    if (retained || !original) return;
    const capture = decodedImageCapture();
    let active = true;
    let decoded = false;
    let painted = false;
    let decoding = false;
    let observer: IntersectionObserver | undefined;
    const loaded = async () => {
      if (!active || decoding || decoded || !original.naturalWidth) return;
      decoding = true;
      try {
        await original.decode();
        if (!active) return;
        decoded = true;
        observer?.disconnect();
        setReady(true);
        if (original.naturalWidth > 0 && original.naturalHeight > 0)
          onDecoded({
            width: original.naturalWidth,
            height: original.naturalHeight,
          });
      } catch {
        // A failed timeline copy tries the original before sharing failure.
        if (active) {
          if (onFailed) onFailed();
          else imageFailed(originalSource);
        }
      } finally {
        decoding = false;
      }
    };
    original.addEventListener("load", loaded);
    if (original.complete) void loaded();
    const preview = canvas.current;
    if (hash && preview && typeof IntersectionObserver !== "undefined") {
      // Original requests keep native loading="lazy". Only preview CPU work is
      // visibility-gated, including nonvirtualized thread rows. No new scheduler.
      observer = new IntersectionObserver((entries) => {
        if (
          !active ||
          decoded ||
          painted ||
          !entries.some((entry) => entry.isIntersecting)
        )
          return;
        observer?.disconnect();
        painted = true;
        paintBlurhash(preview, hash);
      });
      observer.observe(preview);
    }
    // Without IntersectionObserver, retain the old placeholder rather than
    // eagerly decode every mounted thread attachment.
    return () => {
      active = false;
      original.removeEventListener("load", loaded);
      observer?.disconnect();
      // Only a deleted row detaches its original; a rerun keeps it mounted.
      // Unparent it so the pool retains the element, not the deleted row, and
      // show it: the row can unmount before its ready state commits.
      if (session && decoded && !original.isConnected) {
        original.remove();
        original.style.visibility = "visible";
        retainDecodedImage(session, source, original, capture);
      }
    };
  }, [retained, session, source, originalSource, hash, onDecoded, onFailed]);
  if (retained) return <span ref={host} />;
  return (
    <>
      {hash && !ready && (
        <canvas
          ref={canvas}
          width={BLURHASH_SIZE}
          height={BLURHASH_SIZE}
          tabIndex={-1}
          aria-hidden="true"
        />
      )}
      <img
        ref={image}
        src={paused ? undefined : source}
        alt=""
        loading="lazy"
        style={{ visibility: ready ? "visible" : "hidden" }}
        onLoad={() => imageLoaded(originalSource)}
        onError={() => {
          if (onFailed) onFailed();
          else imageFailed(originalSource);
        }}
      />
      {/* After the original, so preview queries still find the original first.
          A blurhash already covers the wait, so the thumbnail would only add
          a request. */}
      {thumbnail && !hash && !ready && (
        <img
          src={thumbnail}
          alt=""
          loading="lazy"
          data-thumbnail=""
          style={{ visibility: thumbnailLoaded ? "visible" : "hidden" }}
          onLoad={() => setThumbnailLoaded(true)}
        />
      )}
    </>
  );
}
