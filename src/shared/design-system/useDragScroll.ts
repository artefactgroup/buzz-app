import {
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type SyntheticEvent,
  type WheelEvent,
  useRef,
} from "react";

/** How far a mouse press moves sideways before it drags rather than clicks. */
const SLOP = 4;
/** How long a fling carries the row on at its release speed before it settles. */
const CARRY = 250;
/** How far back the release speed is measured, so a pause before letting go
 * stops the row where it is. */
const SAMPLE = 80;

type Press = {
  pointer: number;
  x: number;
  left: number;
  dragging: boolean;
  /** Recent pointer positions, for the speed at release. */
  samples: { at: number; x: number }[];
};

const px = (value: string) => Number.parseFloat(value) || 0;

/** Every scroll position where a tile's start meets the row's, as
 * `ScrollRow` snaps them, plus both ends of the row. */
function snapPositions(row: HTMLElement) {
  const style = getComputedStyle(row);
  const padStart = px(style.scrollPaddingInlineStart);
  const max = row.scrollWidth - row.clientWidth;
  const origin = row.getBoundingClientRect().left - row.scrollLeft;
  const positions = [0, max];
  for (const tile of row.children) {
    // A hidden tile has no box, and its zero rect would add a stray stop.
    if (!tile.getClientRects().length) continue;
    const box = tile.getBoundingClientRect();
    positions.push(box.left - origin - padStart);
  }
  return positions.map((left) => Math.min(max, Math.max(0, left)));
}

const glides = new WeakMap<HTMLElement, number>();

function stopGlide(row: HTMLElement) {
  const frame = glides.get(row);
  if (frame !== undefined) cancelAnimationFrame(frame);
  glides.delete(row);
  delete row.dataset.settling;
}

/** Glides to the snap position nearest where a fling at `speed` (scroll
 * pixels a millisecond) would carry the row, then hands snapping back to the
 * browser. It animates the scroll itself: a native smooth scroll over the few
 * pixels to the nearest edge looks like a jump. */
function settle(row: HTMLElement, speed: number) {
  const from = row.scrollLeft;
  const aim = from + speed * CARRY;
  const to = snapPositions(row).reduce((best, each) =>
    Math.abs(each - aim) < Math.abs(best - aim) ? each : best,
  );
  const duration =
    Number.parseFloat(
      getComputedStyle(row).getPropertyValue("--duration-glide"),
    ) || 400;
  if (
    Math.abs(to - from) < 1 ||
    matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    row.scrollLeft = to;
    return;
  }
  row.dataset.settling = "";
  const began = performance.now();
  const step = (now: number) => {
    const t = Math.min(1, (now - began) / duration);
    // Ease out, so a fling carries on at speed and slows into place.
    const eased = 1 - (1 - t) ** 3;
    row.scrollLeft = from + (to - from) * eased;
    if (t < 1) glides.set(row, requestAnimationFrame(step));
    else stopGlide(row);
  };
  glides.set(row, requestAnimationFrame(step));
}

/** Snapping starts with the first input that could scroll the row. */
function startSnapping(row: HTMLElement) {
  row.dataset.moved = "";
}

/** Focus from the keyboard, which may scroll the row to the tile. A mouse
 * press focuses the tile under it, which must stay put. */
function keyboardFocus(event: FocusEvent<HTMLElement>) {
  return (
    event.target !== event.currentTarget &&
    event.target.matches(":focus-visible")
  );
}

/** Settles the row on a snap position once it stops scrolling. A passive
 * wheel can scroll the row before its snapping applies, and Chromium doesn't
 * snap a row whose scroll has already ended. */
function settleWhenStill(row: HTMLElement) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      row.removeEventListener("scroll", wait);
      if (row.dataset.dragging === undefined && !glides.has(row))
        settle(row, 0);
    }, 150);
  };
  row.addEventListener("scroll", wait, { passive: true });
  wait();
}

/** Handlers for a `ScrollRow` so a mouse can drag it sideways, as touch
 * and trackpads scroll it natively, and keyboard focus brings each tile into
 * view. A press that barely moves stays a click; one that drags never opens
 * or selects the tile under it. */
export function useDragScroll() {
  const press = useRef<Press | undefined>(undefined);
  const dragged = useRef(false);
  const release = (event: PointerEvent<HTMLElement>) => {
    const current = press.current;
    if (!current || current.pointer !== event.pointerId) return;
    press.current = undefined;
    if (!current.dragging) return;
    dragged.current = true;
    // The click a drag ends on fires in this task. When none comes, such as a
    // release off the row, the guard must not outlive it and eat a later click.
    setTimeout(() => {
      dragged.current = false;
    });
    const row = event.currentTarget;
    const recent = current.samples.filter(
      (sample) => event.timeStamp - sample.at <= SAMPLE,
    );
    const first = recent[0];
    const span = first ? event.timeStamp - first.at : 0;
    // Dragging right scrolls left, so the row moves against the pointer.
    const speed = first && span > 0 ? (first.x - event.clientX) / span : 0;
    // Settle before snapping returns: WebKit snaps the row as soon as it
    // restyles, so the glide would find it already on a tile.
    settle(row, speed);
    delete row.dataset.dragging;
  };
  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      dragged.current = false;
      const row = event.currentTarget;
      // Touch scrolls the row natively; a mouse moves it only once it drags.
      if (event.pointerType !== "mouse") startSnapping(row);
      if (event.pointerType !== "mouse" || event.button !== 0) return;
      if (row.scrollWidth <= row.clientWidth) return;
      if (
        (event.target as Element).closest(
          "input, textarea, select, [contenteditable]",
        )
      )
        return;
      press.current = {
        pointer: event.pointerId,
        x: event.clientX,
        left: row.scrollLeft,
        dragging: false,
        samples: [],
      };
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const current = press.current;
      if (!current || current.pointer !== event.pointerId) return;
      const row = event.currentTarget;
      const moved = event.clientX - current.x;
      if (!current.dragging) {
        if (Math.abs(moved) < SLOP) return;
        current.dragging = true;
        row.setPointerCapture(event.pointerId);
        // Snapping would pull the row back to a tile on every step.
        row.dataset.dragging = "";
        startSnapping(row);
        stopGlide(row);
        row.ownerDocument.getSelection()?.removeAllRanges();
      }
      row.scrollLeft = current.left - moved;
      current.samples.push({ at: event.timeStamp, x: event.clientX });
      if (current.samples.length > 8) current.samples.shift();
    },
    // A vertical wheel over the row scrolls the page, not the row.
    onWheel(event: WheelEvent<HTMLElement>) {
      const row = event.currentTarget;
      if (!event.deltaX && !event.shiftKey) return;
      if (row.dataset.moved !== undefined) return;
      startSnapping(row);
      settleWhenStill(row);
    },
    onKeyDown(event: KeyboardEvent<HTMLElement>) {
      startSnapping(event.currentTarget);
    },
    onFocus(event: FocusEvent<HTMLElement>) {
      if (!keyboardFocus(event)) return;
      const row = event.currentTarget;
      startSnapping(row);
      // Browsers leave a focused tile that is partly in view cut off at the
      // edge. Aligned to its start, it rests where the row snaps.
      const tile = [...row.children].find((child) =>
        child.contains(event.target),
      );
      const box = tile?.getBoundingClientRect();
      const bounds = row.getBoundingClientRect();
      if (box && (box.left < bounds.left || box.right > bounds.right))
        tile?.scrollIntoView({ block: "nearest", inline: "start" });
    },
    onPointerUp: release,
    onPointerCancel: release,
    // A link or image would otherwise start a native drag and end the press.
    onDragStart(event: SyntheticEvent) {
      if (press.current) event.preventDefault();
    },
    onClickCapture(event: MouseEvent<HTMLElement>) {
      // A click with no press count comes from the keyboard or a script, never
      // from the drag.
      if (!dragged.current || event.detail === 0) return;
      dragged.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
