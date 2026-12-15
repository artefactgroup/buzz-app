import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type Masonry, masonry, masonryLimit } from "./masonry";
import railStyles from "./LinkPreviews.module.css";
import styles from "./Messages.module.css";

type Box = Readonly<{ width: number; height: number; gap: number }>;
const empty: Masonry = { rows: [], hidden: 0 };

/** The masonry box's size, measured before the first paint. Its height and
 * gap come from CSS, so a new layout is needed only when its width changes,
 * or its height with the text size. */
function useBox() {
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<Box>();
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      const gap = Number.parseFloat(getComputedStyle(element).rowGap) || 0;
      setBox((last) =>
        last?.width === width && last.height === height
          ? last
          : { width, height, gap },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, box] as const;
}

type Placement = Readonly<{
  top: number;
  start: number;
  width: number;
  height: number;
}>;

/** `values` as first rendered while they stay the same: callers map their
 * photos afresh on every render. */
function useSameValues(values: readonly number[]) {
  const [kept, setKept] = useState(values);
  const same =
    kept.length === values.length &&
    kept.every((value, index) => Object.is(value, values[index]));
  if (!same) setKept(values);
  return same ? kept : values;
}

/** Each laid-out tile's offset in the box, by its photo's index. */
function placements(layout: Masonry, gap: number) {
  const placed = new Map<number, Placement>();
  let top = 0;
  for (const { indexes, widths, height } of layout.rows) {
    let start = 0;
    indexes.forEach((index, place) => {
      const width = widths[place] ?? 0;
      placed.set(index, { top, start, width, height });
      start += width + gap;
    });
    top += height + gap;
  }
  return placed;
}

/** A message's photos and videos in rows of a fixed-height box, laid out by
 * `masonry` from their tile ratios, so the box never changes height as they
 * load. The last tile shown is `covered` when some don't fit. It lays out
 * inside a media group, which names it. */
export function PhotoMasonry({
  ratios,
  tile,
}: {
  ratios: readonly number[];
  tile(index: number, covered: boolean): ReactNode;
}) {
  const [ref, box] = useBox();
  // A box with no size, before its first measure or in a hidden panel, lays
  // nothing out, so no photo mounts and none is fetched.
  const measured = box && box.width > 0 && box.height > 0 ? box : undefined;
  const same = useSameValues(ratios);
  // As wide as the photos a layout can show, in one row.
  const tried = same.slice(0, masonryLimit);
  const layout = useMemo(
    () => (measured ? masonry(same, measured.width, measured) : empty),
    [same, measured],
  );
  const last = layout.rows.at(-1)?.indexes.at(-1);
  const placed = placements(layout, box?.gap ?? 0);
  // Tiles are the box's own children, placed by offset, and a photo once
  // shown stays mounted, hidden while it folds into "+N". A new layout then
  // never remounts a tile: focus, a playing video and the downloaded picture
  // survive a resize. A photo that never shows is never fetched.
  const [kept, setKept] = useState<ReadonlySet<number>>(() => new Set());
  const shown = new Set([...kept, ...placed.keys()]);
  if (shown.size > kept.size) setKept(shown);
  const mounted = [...shown]
    .filter((index) => index < ratios.length)
    .sort((a, b) => a - b);
  // A video that folds into "+N" stops: it would play on, heard but unseen.
  useEffect(() => {
    const folded = ref.current?.querySelectorAll<HTMLMediaElement>(
      "[data-masonry-tile][hidden] :is(video, audio)",
    );
    for (const media of folded ?? []) media.pause();
  });
  return (
    <div
      ref={ref}
      className={`${railStyles.rail} ${styles.masonry}`}
      style={
        {
          "--masonry-ratios": tried.reduce((sum, ratio) => sum + ratio, 0),
          "--masonry-gaps": tried.length - 1,
        } as CSSProperties
      }
      data-photo-masonry=""
    >
      {mounted.map((index) => {
        const placement = placed.get(index);
        return (
          <div
            key={index}
            className={styles.masonryTile}
            data-masonry-tile=""
            hidden={!placement}
            style={
              placement && {
                top: placement.top,
                insetInlineStart: placement.start,
                width: placement.width,
                height: placement.height,
              }
            }
          >
            {tile(index, !!layout.hidden && index === last)}
          </div>
        );
      })}
    </div>
  );
}
