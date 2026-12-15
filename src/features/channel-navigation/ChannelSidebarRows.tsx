import { useDndContext } from "@dnd-kit/core";
import { animate } from "motion/mini";
import { AnimatePresence, usePresence } from "motion/react";
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import styles from "./ChannelSidebarRows.module.css";

// Fast Refresh preserves refs; a replaced module must restart the prepared batch.
const animationGeneration = {};

const fadeSeconds = 0.1;
// Generous beside the fade, so only a lost completion ever reaches it.
const fadeDeadlineMs = 500;

type RowPositions = Map<
  HTMLElement,
  { index: number; top: number; left: number }
>;

/** Tiles wrap in a grid, so a row can move across as well as down. */
const inTiles = (node: Element | null | undefined) =>
  !!node?.closest('[data-card-display="icons"]');

/** A motion token's value, for animations scripted outside CSS. */
function motionToken(node: Element, name: string) {
  return getComputedStyle(node).getPropertyValue(name).trim();
}

const reducedMotionQuery = "(prefers-reduced-motion: reduce)";
function subscribeReducedMotion(change: () => void) {
  const media = window.matchMedia?.(reducedMotionQuery);
  media?.addEventListener("change", change);
  return () => media?.removeEventListener("change", change);
}
const prefersReducedMotion = () =>
  !!window.matchMedia?.(reducedMotionQuery).matches;

function clearSlide(node: HTMLElement) {
  if (node.style.transform && node.style.transform !== "none")
    node.style.transform = "none";
  if (node.hasAttribute("data-moving")) delete node.dataset.moving;
  if (node.style.zIndex) node.style.zIndex = "";
}

function fadeOpacity(
  node: HTMLElement,
  to: number,
  durationSeconds: number,
  onDone?: () => void,
): () => void {
  const parsed = Number.parseFloat(node.style.opacity);
  const from = Number.isFinite(parsed) ? parsed : 1;
  if (durationSeconds <= 0 || from === to) {
    node.style.opacity = String(to);
    if (onDone) {
      let cancelled = false;
      queueMicrotask(() => {
        if (!cancelled) onDone();
      });
      return () => {
        cancelled = true;
      };
    }
    return () => {};
  }
  const durationMs = durationSeconds * 1000;
  if (typeof node.animate === "function") {
    let cancelled = false;
    const animation = node.animate([{ opacity: from }, { opacity: to }], {
      duration: durationMs,
      easing: "linear",
      fill: "forwards",
    });
    void animation.finished.then(
      () => {
        if (cancelled) return;
        node.style.opacity = String(to);
        animation.cancel();
        onDone?.();
      },
      () => {},
    );
    return () => {
      cancelled = true;
      const progress = animation.effect?.getComputedTiming().progress;
      if (typeof progress === "number" && Number.isFinite(progress)) {
        node.style.opacity = String(from + (to - from) * progress);
      }
      animation.cancel();
    };
  }
  let frame = 0;
  let start: number | undefined;
  let cancelled = false;
  const step = (now: number) => {
    if (cancelled) return;
    start ??= now;
    const progress = Math.min(1, Math.max(0, (now - start) / durationMs));
    const value = from + (to - from) * progress;
    node.style.opacity = String(value);
    if (progress < 1) {
      frame = requestAnimationFrame(step);
    } else {
      frame = 0;
      onDone?.();
    }
  };
  frame = requestAnimationFrame(step);
  return () => {
    cancelled = true;
    if (frame) cancelAnimationFrame(frame);
  };
}

type Props = Record<string, unknown>;
const sameProps = (a: Props, b: Props) => {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.is(a[key], b[key]))
  );
};

// The inventory builds fresh row elements on every render, so rows compare by
// type, key and props. Rows must render only from props, context and hooks.
const sameElement = (a: ReactElement, b: ReactElement | undefined) =>
  !!b &&
  a.type === b.type &&
  a.key === b.key &&
  sameProps(a.props as Props, b.props as Props);

type ChannelSidebarRowsProps = {
  children: ReactElement[];
  open: boolean;
  onDisplayedOrderChange?:
    | ((ids: readonly string[], settled: boolean) => void)
    | undefined;
};

/** Keep local movement short; fade distant jumps between their endpoints. */
export const ChannelSidebarRows = memo(function ChannelSidebarRows({
  children,
  open,
  onDisplayedOrderChange,
}: ChannelSidebarRowsProps) {
  const { active } = useDndContext();
  const reducedMotion = useSyncExternalStore(
    subscribeReducedMotion,
    prefersReducedMotion,
  );
  const animated = open && !active && !reducedMotion;
  const desired = JSON.stringify(children.map((child) => String(child.key)));
  const [order, setOrder] = useState(desired);
  const container = useRef<HTMLDivElement>(null);
  const positions = useRef<RowPositions>(new Map()).current;
  const onDisplayedOrderChangeRef = useRef(onDisplayedOrderChange);
  onDisplayedOrderChangeRef.current = onDisplayedOrderChange;
  const updateOrder = useCallback(
    (next: string) => {
      // Visibility and text scaling can change geometry without changing indices.
      // Read the live old slots together, immediately before React reorders them.
      for (const [node, position] of positions) {
        position.top = node.offsetTop;
        position.left = node.offsetLeft;
      }
      setOrder(next);
    },
    [positions],
  );
  const [fading, setFading] = useState<ReadonlySet<string>>(() => new Set());
  const target = useRef(desired);
  const pending = useRef(new Set<string>());
  const batchStart = useRef<number | null>(null);
  const generation = useRef(animationGeneration);
  // Before Motion 13.4.4, AnimatePresence initial={false} also blocks the enter
  // of a row that returns after its exit finished, leaving it invisible. Skip
  // only the first render's fade, per row.
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
  }, []);
  const ids: string[] = JSON.parse(order);
  const byId = new Map(children.map((child) => [String(child.key), child]));
  const currentStubKeys = new Set(
    children
      .filter((child) => "data-card-stub" in (child.props as Props))
      .map((child) => String(child.key)),
  );
  const stubKeys = useRef<Set<string>>(currentStubKeys);
  stubKeys.current = currentStubKeys;
  const sameMembers =
    ids.length === children.length && ids.every((id) => byId.has(id));
  // Intermediate (unsettled) order commits notify synchronously before paint so
  // overlapping reorders keep the union of active prefixes full without gaps.
  useLayoutEffect(() => {
    if (!onDisplayedOrderChangeRef.current) return;
    if (order === desired && fading.size === 0) return;
    onDisplayedOrderChangeRef.current(JSON.parse(order), false);
  }, [order, desired, fading.size]);
  // Settled order notifications run passively after paint so clicks/double-clicks
  // never trigger a synchronous layout flush.
  useEffect(() => {
    if (!onDisplayedOrderChangeRef.current) return;
    if (order !== desired || fading.size > 0) return;
    onDisplayedOrderChangeRef.current(JSON.parse(order), true);
  }, [order, desired, fading.size]);
  useLayoutEffect(() => {
    if (
      !animated ||
      !sameMembers ||
      order === desired ||
      generation.current !== animationGeneration
    ) {
      generation.current = animationGeneration;
      target.current = desired;
      pending.current.clear();
      batchStart.current = null;
      if (order !== desired) updateOrder(desired);
      setFading((previous) => (previous.size ? new Set() : previous));
      return;
    }
    if (fading.size) return;
    const now = performance.now();
    batchStart.current ??= now;
    const timer = setTimeout(
      () => {
        batchStart.current = null;
        target.current = desired;
        const next: string[] = JSON.parse(desired);
        const positions = new Map(next.map((id, index) => [id, index]));
        const displayed: string[] = JSON.parse(order);
        // Tiles glide to any slot; list rows fade over long jumps instead.
        // Stubs bypass ChannelRow and never emit onHidden, so exclude them.
        const distant = inTiles(container.current)
          ? new Set<string>()
          : new Set(
              displayed.filter(
                (id, index) =>
                  !stubKeys.current.has(id) &&
                  Math.abs((positions.get(id) ?? index) - index) > 2,
              ),
            );
        pending.current = new Set(distant);
        if (distant.size) setFading(distant);
        else updateOrder(desired);
      },
      Math.min(200, Math.max(0, 600 - (now - batchStart.current))),
    );
    return () => clearTimeout(timer);
  }, [animated, desired, fading.size, order, sameMembers, updateOrder]);
  // Finish the prepared batch; subsequent activity gets its own quiet period.
  const finishBatch = useCallback(() => {
    pending.current.clear();
    updateOrder(target.current);
    setFading((previous) => (previous.size ? new Set() : previous));
  }, [updateOrder]);
  const applyOrder = useCallback(
    (id: string) => {
      if (pending.current.delete(id) && !pending.current.size) finishBatch();
    },
    [finishBatch],
  );
  // A fade whose completion never arrives must not leave its rows invisible.
  useEffect(() => {
    if (!fading.size) return;
    const timer = setTimeout(finishBatch, fadeDeadlineMs);
    return () => clearTimeout(timer);
  }, [fading, finishBatch]);
  // Membership changes render immediately, before their old slots can be read.
  // Preserve presence fades, but do not slide from an unverified baseline.
  const rows = sameMembers
    ? ids.flatMap((id) => {
        const child = byId.get(id);
        return child ? [child] : [];
      })
    : children;
  return (
    <div ref={container} className={styles.rows}>
      <AnimatePresence mode="popLayout" presenceAffectsLayout={false}>
        {rows.map((child, index) =>
          "data-card-stub" in (child.props as Props) ? (
            child
          ) : (
            <ChannelRow
              key={child.key}
              animated={animated}
              appear={mounted.current}
              slide={animated && sameMembers}
              index={index}
              positions={positions}
              hiding={animated && sameMembers && fading.has(String(child.key))}
              onHidden={applyOrder}
            >
              {child}
            </ChannelRow>
          ),
        )}
      </AnimatePresence>
    </div>
  );
}, sameRows);

function sameRows(
  previous: ChannelSidebarRowsProps,
  next: ChannelSidebarRowsProps,
) {
  return (
    previous.open === next.open &&
    previous.onDisplayedOrderChange === next.onDisplayedOrderChange &&
    previous.children.length === next.children.length &&
    previous.children.every((row, index) =>
      sameElement(row, next.children[index]),
    )
  );
}

type ChannelRowProps = {
  children: ReactElement;
  animated: boolean;
  appear: boolean;
  slide: boolean;
  index: number;
  positions: RowPositions;
  hiding: boolean;
  onHidden: (id: string) => void;
};

function sameRow(
  { children: a, ...previous }: ChannelRowProps,
  { children: b, ...next }: ChannelRowProps,
) {
  return sameElement(a, b) && sameProps(previous, next);
}

const ChannelRow = memo(
  forwardRef<HTMLDivElement, ChannelRowProps>(function ChannelRow(
    { children, animated, appear, slide, index, positions, hiding, onHidden },
    forwardedRef,
  ) {
    const ref = useRef<HTMLDivElement>(null);
    const playback = useRef<ReturnType<typeof animate> | null>(null);
    const tilePlayback = useRef<Animation | null>(null);
    const [present, safeToRemove] = usePresence();
    useImperativeHandle(forwardedRef, () => ref.current as HTMLDivElement);
    useEffect(() => {
      const node = ref.current;
      return () => {
        playback.current?.stop();
        tilePlayback.current?.cancel();
        if (node) positions.delete(node);
        if (node) clearSlide(node);
      };
    }, [positions]);
    useLayoutEffect(() => {
      const node = ref.current;
      if (!node) return;
      const previous = positions.get(node);
      const top = node.offsetTop;
      const left = node.offsetLeft;
      positions.set(node, { index, top, left });
      if (!present || !slide) {
        playback.current?.stop();
        tilePlayback.current?.cancel();
        clearSlide(node);
        return;
      }
      if (!previous || previous.index === index) return;
      if (inTiles(node)) {
        // Every tile glides from its old slot to its new one, together, so the
        // one that moved to the front takes its place as the rest shift over.
        const matrix = new DOMMatrixReadOnly(getComputedStyle(node).transform);
        const dx = previous.left - left + matrix.m41;
        const dy = previous.top - top + matrix.m42;
        tilePlayback.current?.cancel();
        if (dx === 0 && dy === 0) return;
        node.dataset.moving = "";
        // The tile moving forward passes over the ones making room.
        node.style.zIndex = previous.index > index ? "2" : "1";
        const glide = node.animate(
          [
            { transform: `translate(${dx}px, ${dy}px)` },
            { transform: "translate(0px, 0px)" },
          ],
          {
            duration:
              Number.parseFloat(motionToken(node, "--duration-glide")) || 400,
            easing: motionToken(node, "--easing-enter") || "ease-out",
          },
        );
        tilePlayback.current = glide;
        glide.onfinish = glide.oncancel = () => {
          if (tilePlayback.current !== glide) return;
          tilePlayback.current = null;
          delete node.dataset.moving;
          node.style.zIndex = "";
        };
        return;
      }
      if (previous.top === top) return;
      const matrix = new DOMMatrixReadOnly(getComputedStyle(node).transform);
      const delta = previous.top - top + matrix.m42;
      const rect = node.getBoundingClientRect();
      const visible =
        Math.max(rect.bottom - matrix.m42, rect.bottom + previous.top - top) >
          0 &&
        Math.min(rect.top - matrix.m42, rect.top + previous.top - top) <
          window.innerHeight;
      playback.current?.stop();
      if (!visible || Math.abs(previous.index - index) > 2 || delta === 0) {
        clearSlide(node);
        return;
      }
      // Nearby crossings retain an opaque backing. Distant rows never sweep
      // through their neighbors; their opacity transition owns the hidden swap.
      node.dataset.moving = "";
      node.style.zIndex = delta > 0 ? "2" : "1";
      node.style.transform = `translateY(${delta}px)`;
      const animation = animate(
        node,
        { transform: [`translateY(${delta}px)`, "translateY(0px)"] },
        { duration: 0.14, ease: "easeOut" },
      );
      playback.current = animation;
      void animation.then(() => {
        if (playback.current !== animation) return;
        delete node.dataset.moving;
        node.style.zIndex = "";
      });
    }, [slide, index, present, positions]);
    const stopFade = useRef<(() => void) | undefined>(undefined);
    const initialized = useRef(false);
    const fadeMode = useRef<"show" | "hide" | "exit" | undefined>(undefined);
    const safeToRemoveRef = useRef(safeToRemove);
    safeToRemoveRef.current = safeToRemove;
    const onHiddenRef = useRef(onHidden);
    onHiddenRef.current = onHidden;
    const rowKeyRef = useRef(String(children.key));
    rowKeyRef.current = String(children.key);
    useEffect(
      () => () => {
        stopFade.current?.();
        stopFade.current = undefined;
        fadeMode.current = undefined;
      },
      [],
    );
    useLayoutEffect(() => {
      const node = ref.current;
      if (!node) return;
      if (!present) {
        if (fadeMode.current === "exit") return;
        stopFade.current?.();
        stopFade.current = undefined;
        fadeMode.current = "exit";
        stopFade.current = fadeOpacity(
          node,
          0,
          animated ? fadeSeconds : 0,
          () => {
            fadeMode.current = undefined;
            safeToRemoveRef.current?.();
          },
        );
        return;
      }
      if (!initialized.current) {
        initialized.current = true;
        if (appear && animated) {
          node.style.opacity = "0";
          fadeMode.current = "show";
          stopFade.current = fadeOpacity(node, 1, fadeSeconds, () => {
            fadeMode.current = undefined;
          });
        } else {
          const initialOpacity = hiding ? 0 : 1;
          node.style.opacity = String(initialOpacity);
          fadeMode.current = undefined;
        }
        return;
      }
      const nextMode = hiding ? "hide" : "show";
      // Avoid cancelling and restarting an in-flight fade to the same target
      // when sibling exits re-render AnimatePresence.
      if (fadeMode.current === nextMode) return;
      stopFade.current?.();
      stopFade.current = undefined;
      fadeMode.current = nextMode;
      if (hiding) {
        stopFade.current = fadeOpacity(
          node,
          0,
          animated ? fadeSeconds : 0,
          () => {
            fadeMode.current = undefined;
            onHiddenRef.current(rowKeyRef.current);
          },
        );
      } else {
        stopFade.current = fadeOpacity(
          node,
          1,
          animated ? fadeSeconds : 0,
          () => {
            fadeMode.current = undefined;
          },
        );
      }
    }, [present, hiding, animated, appear]);

    return (
      <div
        ref={ref}
        className={styles.row}
        data-card-row=""
        inert={!present}
        aria-hidden={!present || undefined}
        data-card-leaving={!present || undefined}
      >
        {children}
      </div>
    );
  }),
  sameRow,
);
