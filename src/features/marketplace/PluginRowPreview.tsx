import { useReducedMotion } from "motion/react";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactElement,
  type RefObject,
} from "react";
import { PreviewCard } from "../../shared/design-system/ui/PreviewCard";
import {
  PluginMedia,
  pluginMediaImages,
  type PluginMediaSource,
} from "./PluginMedia";
import styles from "./PluginListingRow.module.css";

// The list stays warm across gaps and rows without media. Each panel owns
// its own session, and only the previous and next rows need to switch.
type SetPlace = (position: ReturnType<typeof placement>) => void;
const PreviewGroup = createContext<{
  warm: boolean;
  setWarm: (warm: boolean) => void;
  active: RefObject<SetPlace | null>;
} | null>(null);

export function PluginRowPreviewGroup(props: ComponentPropsWithoutRef<"div">) {
  const [warm, setWarm] = useState(false);
  const active = useRef<SetPlace | null>(null);
  return (
    <PreviewGroup.Provider value={{ warm, setWarm, active }}>
      <div {...props} onPointerLeave={() => setWarm(false)} />
    </PreviewGroup.Provider>
  );
}

const gap = 16;
const previewWidth = 360;
// Leave room for half the tallest (16:10) preview on either side of its center.
const inset = (previewWidth * 5) / 16 + gap;

// Measure only on intent. Account for the rows above and below the pointer,
// since the preview is taller than one row.
function placement(row: HTMLElement) {
  const pane = row.closest(".buzz-settings-page");
  if (!pane) return;
  const bounds = pane.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  if (box.width < 720 || bounds.height < 2 * inset) return;
  const y = Math.min(
    bounds.bottom - inset,
    Math.max(bounds.top + inset, (box.top + box.bottom) / 2),
  );
  const edge =
    row.closest(".buzz-settings-group")?.getBoundingClientRect().right ??
    box.right;
  if (bounds.right - edge >= previewWidth + 2 * gap)
    return { x: edge + gap, y, side: "right" as const };

  // Reserve space for row actions. Search and sort stay clickable through
  // the preview, so toolbar controls should not shift the first preview.
  let left = box.left;
  let right = box.right;
  const subtitles: { node: HTMLElement; rect: DOMRect }[] = [];
  for (const node of pane.querySelectorAll<HTMLElement>(
    `.${styles.title}, [data-plugin-copy], .buzz-choice-row-trailing, .${styles.action} > *, h1, h2, h3, p`,
  )) {
    let rect = node.getBoundingClientRect();
    if (!rect.width || rect.bottom <= y - inset || rect.top >= y + inset)
      continue;
    if (node.dataset.pluginCopy === "subtitle") {
      subtitles.push({ node, rect });
      continue;
    }
    // A heading or notice may have a full-width box around a few words.
    if (node.matches("h1,h2,h3,p")) {
      const range = document.createRange();
      range.selectNodeContents(node);
      rect = range.getBoundingClientRect();
      if (!rect.width || rect.bottom <= y - inset || rect.top >= y + inset)
        continue;
    }
    if (rect.left > box.left + box.width / 2)
      right = Math.min(right, rect.left);
    else left = Math.max(left, rect.right);
  }
  const x = right - gap;
  const previewLeft = x - previewWidth;
  if (previewLeft < left + gap) return;
  const limits = [];
  for (const { node, rect } of subtitles) {
    const available = previewLeft - gap - rect.left;
    if (Math.max(rect.width, node.scrollWidth) <= available) continue;
    if (available < 240) return;
    limits.push({ node, available });
  }
  return { x, y, limits, side: "left" as const };
}

export function PluginRowPreview({
  media,
  row,
  trigger,
}: {
  media: PluginMediaSource;
  row: RefObject<HTMLElement | null>;
  trigger: ReactElement;
}) {
  const [place, setPlace] = useState<ReturnType<typeof placement>>();
  const group = useContext(PreviewGroup);
  const active = group?.active;
  const setWarm = group?.setWarm;
  const reduced = useReducedMotion();
  useLayoutEffect(() => {
    const limits = place?.limits;
    if (!limits) return;
    for (const { node, available } of limits)
      node.style.maxWidth = `${available}px`;
    return () => {
      for (const { node } of limits) node.style.removeProperty("max-width");
    };
  }, [place]);
  const open = !!place;
  useEffect(() => {
    const target = row.current;
    const pane = target?.closest(".buzz-settings-page");
    if (!open || !target || !pane) return;
    const observer = new ResizeObserver(() => setPlace(placement(target)));
    observer.observe(pane);
    observer.observe(target);
    const dismiss = () => {
      setWarm?.(false);
      setPlace(undefined);
    };
    pane.addEventListener("scroll", dismiss);
    target.addEventListener("pointerdown", dismiss);
    return () => {
      if (active?.current === setPlace) active.current = null;
      observer.disconnect();
      pane.removeEventListener("scroll", dismiss);
      target.removeEventListener("pointerdown", dismiss);
    };
  }, [open, row, active, setWarm]);
  return (
    <PreviewCard
      trigger={trigger}
      tone="media"
      open={open}
      warm={group?.warm ?? false}
      onOpenChange={(next, details) => {
        const position =
          next && row.current ? placement(row.current) : undefined;
        if (next && !position) return details.cancel();
        if (next && active) {
          if (active.current !== setPlace) active.current?.(undefined);
          active.current = setPlace;
          setWarm?.(details.reason === "trigger-hover");
        } else if (details.reason === "escape-key") {
          setWarm?.(false);
        }
        setPlace(position);
      }}
      side={place?.side ?? "left"}
      sideOffset={0}
      align="center"
      anchor={
        place
          ? { getBoundingClientRect: () => new DOMRect(place.x, place.y, 0, 0) }
          : null
      }
    >
      {place && (
        <div className={styles.largePreview} style={{ width: previewWidth }}>
          <PluginMedia
            images={pluginMediaImages(media)}
            video={media.demo}
            playing={!reduced}
          />
        </div>
      )}
    </PreviewCard>
  );
}
