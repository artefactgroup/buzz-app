import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  CaretDownIcon,
  CaretRightIcon,
} from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import {
  type MediaSeek,
  mediaCollapsed,
  setMediaCollapsed,
  subscribeCollapsedMedia,
} from "./collapsed-media";
import styles from "./Messages.module.css";
import { placeMediaDisclosure } from "./place-media-disclosure";

export function CollapsibleMediaGroup({
  scope,
  groupKey,
  label,
  imageList,
  grid,
  seek,
  openOnSeek,
  children,
}: {
  scope: string | undefined;
  groupKey: string;
  label: string;
  imageList: boolean;
  grid: boolean;
  seek: MediaSeek | undefined;
  openOnSeek: boolean;
  children: (allowSeek: boolean) => ReactNode;
}) {
  const id = useId();
  const group = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const disclosure = useRef<HTMLDivElement>(null);
  const subscribe = useCallback(
    (notify: () => void) => subscribeCollapsedMedia(scope, notify),
    [scope],
  );
  const collapsed = useSyncExternalStore(
    subscribe,
    () => mediaCollapsed(scope, groupKey),
    () => false,
  );
  useEffect(() => {
    if (!seek || seek.retiredGroups.has(groupKey)) return;
    if (openOnSeek) setMediaCollapsed(scope, groupKey, false);
    else if (mediaCollapsed(scope, groupKey)) seek.retiredGroups.add(groupKey);
  }, [scope, groupKey, seek, openOnSeek]);
  useLayoutEffect(() => {
    const container = group.current;
    const images = list.current;
    const overlay = disclosure.current;
    if (collapsed || !container || !images || !overlay) return;
    if (typeof ResizeObserver === "undefined") return;

    const row = container.closest<HTMLElement>(`.${styles.message}`);
    const attachments = images.hasAttribute("data-image-grid")
      ? container.closest("[data-forwarded-attachments]")
      : null;
    const card = attachments?.parentElement;
    const history = card?.closest("[data-message-scroller]");
    if (card) overlay.setAttribute("data-disclosure-unpositioned", "");
    let clipRetries: [min: number, max: number][] = [];
    let galleryVisible = typeof IntersectionObserver === "undefined";
    let trackingScroll = false;
    const placeOnScroll = () => {
      const top = container.getBoundingClientRect().top;
      if (clipRetries.some(([min, max]) => min <= top && top <= max)) place();
    };
    const trackScroll = () => {
      // Re-entry is handled by the observer, including in long threads that
      // keep every gallery mounted. Scroll only checks in-view retry ranges.
      const track = galleryVisible && clipRetries.length > 0;
      if (track === trackingScroll) return;
      trackingScroll = track;
      if (track)
        history?.addEventListener("scroll", placeOnScroll, { passive: true });
      else history?.removeEventListener("scroll", placeOnScroll);
    };
    let toolbar: HTMLElement | null = null;
    const place = (layout = true) => {
      const next =
        row?.querySelector<HTMLElement>("[data-message-actions]") ?? null;
      if (next !== toolbar) {
        if (toolbar) resize.unobserve(toolbar);
        actionPosition.disconnect();
        toolbar = next;
        if (toolbar) {
          resize.observe(toolbar);
          actionPosition.observe(toolbar, {
            attributes: true,
            attributeFilter: ["style"],
          });
        }
      }
      const nextRetries: typeof clipRetries = [];
      placeMediaDisclosure(
        container,
        images,
        overlay,
        row,
        toolbar,
        layout,
        (min, max) => nextRetries.push([min, max]),
      );
      if (layout || !container.hasAttribute("data-disclosure-row")) {
        clipRetries = nextRetries;
        trackScroll();
      }
    };
    const resize = new ResizeObserver((entries) =>
      place(entries.some(({ target }) => target !== toolbar)),
    );
    const placeOverlay = () => {
      if (!container.hasAttribute("data-disclosure-row")) place(false);
    };
    const actionPosition = new MutationObserver(placeOverlay);
    let previews: Element[] = [];
    const refreshPreviews = () => {
      const next = Array.from(images.children);
      for (const preview of previews) {
        if (!next.includes(preview)) resize.unobserve(preview);
      }
      for (const preview of next) {
        if (!previews.includes(preview)) resize.observe(preview);
      }
      previews = next;
      place();
    };
    resize.observe(container);
    if (row) resize.observe(row);
    let captionChildren: Element[] = [];
    const observeCaption = () => {
      if (!card) return;
      const next = Array.from(card.children).filter(
        (child) => child !== attachments,
      );
      for (const child of captionChildren) {
        if (!next.includes(child)) resize.unobserve(child);
      }
      for (const child of next) {
        if (!captionChildren.includes(child)) resize.observe(child);
      }
      captionChildren = next;
    };
    if (card) {
      if (history) resize.observe(history);
      resize.observe(card);
      observeCaption();
    }
    const mutations = new MutationObserver((records) => {
      if (records.some(({ target }) => target === images)) refreshPreviews();
      else if (records.some(({ target }) => overlay.contains(target))) place();
      else placeOverlay();
    });
    mutations.observe(images, { childList: true, subtree: true });
    mutations.observe(overlay, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    const captionChanges =
      card &&
      new MutationObserver((records) => {
        if (!records.some(({ target }) => !attachments?.contains(target)))
          return;
        // The forwarded caption can replace its toggle or move a hit target
        // without changing the total height of the message.
        observeCaption();
        place();
      });
    if (card) {
      captionChanges?.observe(card, {
        childList: true,
        attributes: true,
        attributeFilter: ["aria-expanded", "data-expanded", "data-overflows"],
        subtree: true,
      });
    }
    const clip =
      card &&
      typeof IntersectionObserver !== "undefined" &&
      new IntersectionObserver(
        (entries) => {
          const wasVisible = galleryVisible;
          let overlayClipped = false;
          for (const entry of entries) {
            if (entry.target === images) galleryVisible = entry.isIntersecting;
            else overlayClipped = entry.intersectionRatio < 1;
          }
          // A jump can bring the gallery and the default overlay fully into
          // view at once. The gallery must trigger placement independently.
          if (
            galleryVisible &&
            (!wasVisible ||
              (overlayClipped &&
                !container.hasAttribute("data-disclosure-row")))
          ) {
            place();
          }
          trackScroll();
        },
        { threshold: [0, 1] },
      );
    if (clip) {
      clip.observe(images);
      clip.observe(overlay);
    }
    // The floating action bar mounts on demand. Capture its toggle even
    // before the first toolbar element has been measured.
    row?.addEventListener("toggle", placeOverlay, true);
    row?.addEventListener("animationend", placeOverlay);
    const fonts = container.ownerDocument.fonts;
    const placeAfterFontLoad = () => place();
    fonts?.addEventListener("loadingdone", placeAfterFontLoad);
    refreshPreviews();
    return () => {
      overlay.removeAttribute("data-disclosure-unpositioned");
      fonts?.removeEventListener("loadingdone", placeAfterFontLoad);
      resize.disconnect();
      mutations.disconnect();
      captionChanges?.disconnect();
      if (clip) clip.disconnect();
      history?.removeEventListener("scroll", placeOnScroll);
      actionPosition.disconnect();
      row?.removeEventListener("toggle", placeOverlay, true);
      row?.removeEventListener("animationend", placeOverlay);
    };
  }, [collapsed]);
  const groupLabel = label === "Image" ? "1 image" : label;
  const Caret = collapsed ? CaretRightIcon : CaretDownIcon;
  return (
    <div
      ref={group}
      className={styles.mediaGroup}
      data-collapsed={collapsed || undefined}
      data-media-grid={grid || undefined}
    >
      <div
        ref={disclosure}
        className={styles.mediaDisclosure}
        data-copy-text=""
      >
        <Button
          variant={collapsed ? "ghost" : "inverted"}
          size="inline"
          data-highlight-expanded="false"
          aria-expanded={!collapsed}
          aria-controls={id}
          onClick={() => {
            seek?.retiredGroups.add(groupKey);
            setMediaCollapsed(scope, groupKey, !collapsed);
          }}
        >
          <Caret size={14} aria-hidden="true" />
          <span className="truncate" data-disclosure-label="">
            {collapsed ? label : `Hide ${label.toLowerCase()}`}
          </span>
        </Button>
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: Groups related media rather than form fields. */}
      <div
        ref={list}
        id={id}
        role="group"
        aria-label={groupLabel}
        className={
          collapsed
            ? undefined
            : imageList
              ? `${styles.imageList} ${grid ? styles.imageGrid : ""}`
              : styles.mediaList
        }
        data-image-grid={(grid && !collapsed) || undefined}
        hidden={collapsed}
      >
        {!collapsed && children(!seek?.retiredGroups.has(groupKey))}
      </div>
    </div>
  );
}
