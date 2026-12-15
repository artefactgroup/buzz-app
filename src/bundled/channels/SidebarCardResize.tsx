import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";

const SidebarCardWindowContext = createContext<number | undefined>(undefined);
/** Row cap for a clipped vertical sidebar card when idle; undefined means render full rows. */
export const useSidebarCardWindow = () => useContext(SidebarCardWindowContext);
import { readView, subscribeView, writeView } from "../../shared/view-state";
import { EducationHint } from "../../shared/design-system/ui/EducationHint";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import { CaretRightIcon } from "../../shared/design-system/icons";
import { needsYou } from "./conversation-rows";
import styles from "./Channels.module.css";
import {
  fromEarlierSidebarKey,
  gripTipKey,
  sidebarTourKey,
  useSeen,
} from "./seen-context";
import { tidyShow } from "./tidy-show";

const never = () => () => {};

/** Conversations each card shows. The earlier pixel heights, saved under
 * "sidebar:card-heights", are no longer read: those cards show the default. */
const sizesKey = "sidebar:card-sizes";
/** Conversations a card shows until its grip is dragged, and after full is
 * toggled off. */
export const DEFAULT_SIZE = 7;
/** The saved size of a card opened full. */
const ALL = Number.MAX_SAFE_INTEGER;
/** Where a community stood on the tour, kept once known: "earlier" (from the
 * earlier sidebar, nothing sized yet), "sized" (already sized on the new one),
 * or "answered" (the tour was answered here). */
const tourStartKey = "sidebar:tour-start";
/** The grip's tip shows until the person resizes a card with it. */

function savedSizes(scope: string): Record<string, number> {
  const saved = readView<unknown>(scope, sizesKey, {});
  return saved && typeof saved === "object" && !Array.isArray(saved)
    ? Object.fromEntries(
        Object.entries(saved).filter(
          (entry): entry is [string, number] =>
            Number.isInteger(entry[1]) && entry[1] > 0,
        ),
      )
    : {};
}

type TourStart = "earlier" | "sized" | "answered";

function tourStart(scope: string): TourStart | undefined {
  const kept = readView<unknown>(scope, tourStartKey, undefined);
  return kept === "earlier" || kept === "sized" || kept === "answered"
    ? kept
    : undefined;
}

/** Communities with a card in the sidebar now, so the tour's answer lands in
 * the one it was given in. */
const shown = new Map<string, number>();

/** The tour was answered in the community on screen: its unsized cards take
 * the default from now on. Every other community stays as the earlier sidebar
 * showed it. */
export function answerShownCommunities() {
  for (const scope of shown.keys()) writeView(scope, tourStartKey, "answered");
}

/**
 * A card's size, remembered on this device: how many conversations it shows,
 * the same in a list or as icons, or full. Only the grip sets it, or the tour's
 * "Stay messy", which saves it full. Toggling opens a card full, and closes a
 * full card back to the default.
 *
 * A card never sized shows everything, as the earlier sidebar did, in a
 * community that comes from it: one with nothing sized, for someone who used
 * that sidebar, where the tour hasn't been answered. Solo was already trimmed
 * there, so it keeps the default.
 */
const tourStartKeys = [tourStartKey, sizesKey] as const;

export function useSidebarCardSize(scope: string, card: string) {
  const seen = useSeen();
  const subscribeSizes = useCallback(
    (change: () => void) => subscribeView(scope, change, sizesKey),
    [scope],
  );
  const getSaved = useCallback(() => savedSizes(scope)[card], [scope, card]);
  const saved = useSyncExternalStore(subscribeSizes, getSaved, getSaved);
  // Someone who used the earlier sidebar: the tour is still due, or they
  // answered it. A new account has neither.
  const earlierPerson = useSyncExternalStore(
    seen?.subscribe ?? never,
    () =>
      seen?.has(sidebarTourKey) === false ||
      seen?.has(fromEarlierSidebarKey) === true,
  );
  const subscribeStart = useCallback(
    (change: () => void) => subscribeView(scope, change, tourStartKeys),
    [scope],
  );
  const getStart = useCallback(
    () =>
      tourStart(scope) ??
      (!earlierPerson
        ? undefined
        : Object.keys(savedSizes(scope)).length === 0
          ? "earlier"
          : "sized"),
    [scope, earlierPerson],
  );
  const start = useSyncExternalStore(subscribeStart, getStart, getStart);
  // Keep where the community stood the first time it shows, so sizing a card
  // later doesn't change it.
  useEffect(() => {
    if (start && tourStart(scope) === undefined)
      writeView(scope, tourStartKey, start);
  }, [scope, start]);
  useEffect(() => {
    shown.set(scope, (shown.get(scope) ?? 0) + 1);
    return () => {
      const left = (shown.get(scope) ?? 1) - 1;
      if (left > 0) shown.set(scope, left);
      else shown.delete(scope);
    };
  }, [scope]);
  const key = `${scope}/${card}`;
  const held = useSyncExternalStore(tidyShow.subscribe, () =>
    tidyShow.held(key),
  );
  // Full only as the earlier sidebar showed it (or until the tidy show comes
  // here), and only for someone who used it, so a stray record can't keep a
  // new account's cards full.
  const provisional =
    saved === undefined &&
    card !== "solo" &&
    ((start === "earlier" && earlierPerson) || held);
  const size = provisional ? ALL : saved;
  const resize = useCallback(
    (next: number | undefined) => {
      const { [card]: _, ...rest } = savedSizes(scope);
      writeView(
        scope,
        sizesKey,
        next === undefined ? rest : { ...rest, [card]: next },
      );
    },
    [scope, card],
  );
  // Closing full lands on the default explicitly, so it holds while untidy.
  const toggle = () => resize(size === ALL ? DEFAULT_SIZE : ALL);
  // "Stay messy" saves the card full.
  const tidy = useMemo(
    () => (provisional ? { key, keep: () => resize(ALL) } : undefined),
    [provisional, key, resize],
  );
  return [size, resize, toggle, tidy] as const;
}

/**
 * A card's conversations and the grip on its bottom edge. A list shows exactly
 * the card's size; tiles that wrap show it rounded up to fill their last row,
 * without saving that. Full shows every one. The drag follows the pointer
 * exactly, then settles onto the nearest whole row (of rows or tiles) on
 * release and saves how many show; the bottom stop is full. Double-click or
 * Enter opens full, and closes full back to the default. Conversations are the
 * descendants marked `data-card-row`.
 */
export function SidebarCardResize({
  label,
  size,
  onResize,
  onToggle,
  tidy,
  onSeeMore,
  away = false,
  windowable = false,
  children,
}: {
  label: string;
  /** Conversations to show, ALL for full, or undefined for the default. */
  size: number | undefined;
  /** How many the grip settled on, ALL at its bottom stop. */
  onResize(size: number): void;
  /** Open full, or close full back to the default. */
  onToggle(): void;
  /** Set while the card is full only until the tour is answered: it may trim,
   * or be kept full. */
  tidy?: { key: string; keep(): void } | undefined;
  /** Show every conversation, from "See all" under the last one that shows. */
  onSeeMore?: ((opener: HTMLElement) => void) | undefined;
  /**
   * The rows show elsewhere (the open card), so they render only there: the
   * card holds its place, and what it shows, until they come back.
   */
  away?: boolean;
  /** True for vertical row lists where offscreen clipped rows can be stubbed. */
  windowable?: boolean;
  children: ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  // While the rows are away the card keeps the height it had, and nothing
  // re-measures the empty rows.
  const [heldHeight, setHeldHeight] = useState(0);
  const [expandedForResize, setExpandedForResize] = useState(false);
  const gripHovered = useRef(false);
  const gripFocused = useRef(false);
  const isAway = useRef(away);
  isAway.current = away;
  const windowLimit =
    windowable && !away && !expandedForResize && size !== ALL
      ? Math.max(size ?? DEFAULT_SIZE, DEFAULT_SIZE)
      : undefined;
  const handle = useRef<HTMLHRElement>(null);
  const stop = useRef<() => void>(undefined);
  // This card, as the owner of space held at the end of the sidebar's list.
  const [owner] = useState(() => ({}));
  // The list a finished drag still holds space at the end of, until it lets go.
  const holding = useRef<HTMLElement>(undefined);
  useEffect(
    () => () => {
      stop.current?.();
      // Gone mid-release, the card gives back the space it still holds, never
      // space another card's drag holds since.
      if (holding.current) dropHoldEnd(holding.current, owner);
    },
    [owner],
  );
  const [count, setCount] = useState(0);
  // Rows the default would hide: none when they all fit, as icons can.
  const [trims, setTrims] = useState(0);
  useEffect(() => {
    const rows = list.current;
    if (!tidy || !rows || trims <= 0) return;
    return tidyShow.register(tidy.key, rows, trims, tidy.keep);
  }, [tidy, trims]);
  // Rows the card shows now, for assistive technology.
  const [shown, setShown] = useState(0);
  // The size the card last settled on or was stepped to, ahead of any glide:
  // keyboard steps count from here, never from the edge mid-animation.
  const committed = useRef(0);
  // Conversations past the edge that wait on you, and the lowest one's row.
  const [waiting, setWaiting] = useState<Waiting>(none);
  // The card's last row: unreads past the edge take it from See all until
  // they show.
  const action =
    waiting.count > 0
      ? "unread"
      : onSeeMore && shown < count
        ? "see-all"
        : undefined;
  // The last row had focus when its action changed or went away (its last
  // unread was read elsewhere, or a new one arrived): focus moves to the grip
  // beside it, or the card's last row, or its heading, never onto the other
  // action, so Enter can't do something the person didn't choose.
  const rowFocused = useRef(false);
  const focusRow = {
    onFocus: () => {
      rowFocused.current = true;
    },
    onBlur: (event: FocusEvent) => {
      // Removal blurs without a next target; a move elsewhere has one.
      if (event.relatedTarget) rowFocused.current = false;
    },
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the row's action changes.
  useLayoutEffect(() => {
    if (!rowFocused.current) return;
    rowFocused.current = false;
    const lost = document.activeElement;
    if (lost && lost !== document.body && !lost.closest("[inert]")) return;
    const rows = list.current;
    (
      handle.current ??
      (rows ? cardRows(rows) : [])
        .filter((row) => !row.inert && row.getClientRects().length)
        .at(-1)
        ?.querySelector<HTMLElement>("button") ??
      rows
        ?.closest("[data-sidebar-section]")
        ?.querySelector<HTMLElement>("details > summary")
    )?.focus({ preventScroll: true });
  }, [action]);
  const apply = useCallback(
    (rows: HTMLElement, size: number | undefined, glide = false) => {
      // A hidden window (on another Space, or minimized) draws nothing and
      // holds its transitions until it shows again, so a change made while
      // it was away would glide in front of the person as it comes back.
      // It lands at once instead.
      const unseen = document.visibilityState === "hidden";
      if (unseen) rows.style.transition = "none";
      // A glide that leaves the open conversation past the edge pins it once
      // the edge lands, then settles again.
      const next = clip(rows, size, glide && !unseen, () => {
        if (rows.isConnected && !stop.current) apply(rows, saved.current);
      });
      if (unseen) {
        void rows.offsetHeight;
        rows.style.removeProperty("transition");
      }
      // What the default would hide, after tiles round up to fill a line.
      const totalRows = cardRows(rows).length;
      const ends = stops(rows);
      setTrims(totalRows - shownAt(ends, DEFAULT_SIZE));
      // Unclipped, as before the card is laid out, every row shows.
      committed.current = rows.style.maxHeight ? next : totalRows;
      setShown(next);
      const past = waitingPastEdge(rows);
      setWaiting((previous) =>
        previous.count === past.count && previous.lowest === past.lowest
          ? previous
          : past,
      );
    },
    [],
  );
  const saved = useRef(size);
  const seen = useSeen();
  // Resizing with the grip is what its tip teaches, so a resize that shows
  // more or fewer rows retires the tip; hovering, a plain click, or a
  // double-click or drag that changes nothing does not.
  const learned = () => seen?.mark(gripTipKey);
  const toggle = () => {
    if (shown < count || (size === ALL && trims > 0)) learned();
    onToggle();
  };
  // Apply the saved size before paint, and again whenever rows come, go,
  // re-wrap or first get a size (a card opened after starting closed). Only
  // the grip saves a size; settling never does.
  useLayoutEffect(() => {
    // A new size (not a first render) glides, such as the tour's trim.
    const glide = saved.current !== size;
    saved.current = size;
    if (list.current && !stop.current && !away)
      apply(list.current, size, glide);
  }, [size, apply, away]);
  // A row held in view (one just moved here) pins in the same commit, before
  // the sidebar's own layout effects move focus to it: an inert row can't
  // take focus. The observer below covers everything else.
  const held = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const rows = list.current;
    if (isAway.current || !rows || rows.closest("[hidden]")) return;
    const next = rows.querySelector(HELD);
    if (next === held.current) return;
    held.current = next;
    if (!stop.current) apply(rows, saved.current);
  });
  useEffect(() => {
    const rows = list.current;
    if (!rows) return;
    // The list's own size can stay put while its rows grow behind the cap a
    // clip sets (text size, density, a late font, re-wrapping tiles), so each
    // row is watched too, and the set follows rows as they come and go.
    // Reports arrive after the first frame, once schedule below exists.
    const sized =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(() => schedule());
    const watching = new Set<Element>();
    const track = (current: NodeListOf<Element>) => {
      if (!sized) return;
      const now = new Set<Element>(current);
      for (const row of watching)
        if (!now.has(row)) {
          sized.unobserve(row);
          watching.delete(row);
        }
      for (const row of now)
        if (!watching.has(row) && !row.hasAttribute("data-card-stub")) {
          sized.observe(row);
          watching.add(row);
        }
    };
    const update = () => {
      if (isAway.current) return;
      // A hidden row is still watched, so showing it again re-measures.
      track(rows.querySelectorAll("[data-card-row]"));
      setCount(cardRows(rows).length);
      if (!stop.current) apply(rows, saved.current);
    };
    // Observers settle at most once a frame: resizing the sidebar reports a
    // size every frame, and re-wrapping icon tiles reports again.
    let frame: number | undefined;
    let pending = false;
    const schedule = () => {
      // A hidden window draws no frames until it shows again, so what changed
      // while it was away (unread read elsewhere, rows sorting) would only
      // land, and glide, as it comes back. Settle now instead.
      if (document.visibilityState === "hidden") return settleNow();
      if (pending) return;
      pending = true;
      frame = requestAnimationFrame(() => {
        pending = false;
        update();
      });
    };
    const settleNow = () => {
      if (pending && frame !== undefined) cancelAnimationFrame(frame);
      pending = false;
      update();
    };
    // A frame still waiting as the window hides would only draw once it
    // shows again.
    const hiding = () => {
      if (pending && document.visibilityState === "hidden") settleNow();
    };
    document.addEventListener("visibilitychange", hiding);
    // A row, or a row's needs-you marker, arriving or leaving.
    const matters = (node: Node) =>
      node instanceof Element &&
      (node.matches(watched) || !!node.querySelector(watched));
    // Only rows coming or going, a row starting or stopping needing you, or
    // another conversation opening change what the card shows; other badges
    // don't.
    const added = new MutationObserver((records) => {
      if (
        records.some(
          (record) =>
            record.type === "attributes" ||
            [...record.addedNodes, ...record.removedNodes].some(matters),
        )
      )
        schedule();
    });
    added.observe(rows, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        "data-channel-needs-you",
        "aria-current",
        "data-card-held",
        "data-card-leaving",
      ],
    });
    sized?.observe(rows);
    update();
    return () => {
      if (pending && frame !== undefined) cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", hiding);
      added.disconnect();
      sized?.disconnect();
    };
  }, [apply]);

  return (
    <>
      <div className={styles.cardBody} data-card-body="">
        <div
          ref={list}
          className={styles.cardRows}
          data-card-rows=""
          style={away ? { height: heldHeight } : undefined}
        >
          {away ? null : (
            <SidebarCardWindowContext.Provider value={windowLimit}>
              {children}
            </SidebarCardWindowContext.Provider>
          )}
        </div>
        {/* Outside the clipped rows, so it follows the edge as the card
            resizes and always ends the card while some don't show. Unreads
            past the edge take this row instead of See all until they show. */}
        {action && (
          <div className={styles.cardSeeMore} data-card-see-more="">
            {action === "unread" ? (
              <NavigationItem
                key="unread"
                data-card-waiting=""
                label={`${waiting.count} more unread`}
                trailing={
                  <span className={styles.needsYouDot} aria-hidden="true" />
                }
                aria-label={`${waiting.count} more unread in ${label}`}
                {...focusRow}
                onClick={(event) => {
                  const rows = list.current;
                  if (!rows) return;
                  // Open just far enough to show the lowest one.
                  const next = waiting.lowest + 1;
                  onResize(next >= cardRows(rows).length ? ALL : next);
                  // From the keyboard, keep focus on the card as the row goes.
                  if (event.detail === 0) handle.current?.focus();
                }}
              />
            ) : (
              <NavigationItem
                key="see-all"
                label="See all"
                aria-label={`See all in ${label}, ${count} conversations`}
                trailing={<CaretRightIcon size="1rem" aria-hidden="true" />}
                {...focusRow}
                onClick={(event) => {
                  setHeldHeight(list.current?.offsetHeight ?? 0);
                  onSeeMore?.(event.currentTarget);
                }}
              />
            )}
          </div>
        )}
      </div>
      {/* Only a card with more than one row has anything to hide. */}
      {count > 1 && (
        <EducationHint
          seen={seen}
          seenKey={gripTipKey}
          // Double-click is offered only when it would show more or fewer
          // rows; a card that already shows everything just resizes.
          content={
            shown < count
              ? "Drag to resize · Double-click to expand"
              : size === ALL && trims > 0
                ? "Drag to resize · Double-click to collapse"
                : "Drag to resize"
          }
        >
          <hr
            ref={handle}
            className={styles.cardResize}
            aria-label={`Resize ${label}`}
            aria-orientation="horizontal"
            aria-valuemin={1}
            aria-valuemax={count}
            aria-valuenow={shown}
            aria-valuetext={`${shown} of ${count} conversations`}
            // Rows past the edge keep the handle showing, so the card reads
            // as having more.
            data-more={shown < count ? "" : undefined}
            aria-keyshortcuts="Enter"
            tabIndex={0}
            onPointerEnter={() => {
              gripHovered.current = true;
              if (windowLimit !== undefined) setExpandedForResize(true);
            }}
            onPointerLeave={() => {
              gripHovered.current = false;
              if (!stop.current && !gripFocused.current)
                setExpandedForResize(false);
            }}
            onFocus={() => {
              gripFocused.current = true;
              if (windowLimit !== undefined) setExpandedForResize(true);
            }}
            onBlur={() => {
              gripFocused.current = false;
              if (!stop.current && !gripHovered.current)
                setExpandedForResize(false);
            }}
            onDoubleClick={toggle}
            onKeyDown={(event) => {
              const rows = list.current;
              if (!rows || event.altKey || event.ctrlKey || event.metaKey)
                return;
              if (event.key === "Enter") {
                event.preventDefault();
                return toggle();
              }
              if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
              event.preventDefault();
              if (windowLimit !== undefined)
                flushSync(() => setExpandedForResize(true));
              // Step one whole row (or tile line) from the size the card last
              // committed to, so presses during the glide each count and the
              // glide heads on from wherever the edge is. A pinned row doesn't
              // count.
              unpin(rows);
              const ends = stops(rows);
              const [first, last] = [ends[0], ends.at(-1)];
              if (first === undefined || last === undefined) return;
              const current =
                ends[Math.min(committed.current, ends.length) - 1] ?? first;
              const target = through(
                ends,
                event.key === "ArrowUp"
                  ? (ends.filter((end) => end < current - 1).at(-1) ?? first)
                  : (ends.find((end) => end > current + 1) ?? last),
              );
              // At either end, a press changes nothing.
              if (through(ends, current) === target) return apply(rows, size);
              committed.current = Math.min(target, ends.length);
              learned();
              onResize(target);
            }}
            onPointerDown={(event) => {
              const rows = list.current;
              if (event.button !== 0 || stop.current || !rows) return;
              event.preventDefault();
              if (windowLimit !== undefined)
                flushSync(() => setExpandedForResize(true));
              const { pointerId, clientY: startY } = event;
              // The drag moves the edge of the shown rows; a pinned row goes back
              // to its place until the card settles.
              const pinned = unpin(rows);
              const ends = stops(rows);
              const start = pinned
                ? (ends[shown - 1] ?? rows.offsetHeight)
                : rows.offsetHeight;
              const [min = 0] = ends;
              const max = ends.at(-1) ?? start;
              // Rows sliding under the pointer must not take hover mid-drag. The
              // grip stays hit-testable, so a double-click still lands on it.
              const surface = rows.closest("nav") ?? rows;
              const grip = event.currentTarget;
              const startScroll = surface.scrollTop;
              // Blank space the list already holds at its end from an earlier
              // drag; shrinking adds to it, so the nav above never slides down.
              keepHoldEnd(surface, owner);
              const held = holdEnd(surface);
              let pointerY = startY;
              // How far the list has auto-scrolled under the pointer.
              let carried = 0;
              let next = start;
              let frame: number | undefined;
              // Where the edge follows the pointer to, with any auto-scroll.
              const edgeAt = () =>
                Math.min(
                  max,
                  Math.max(min, start + pointerY - startY + carried),
                );
              // Near or past the list's bottom edge, the edge keeps moving and
              // the list scrolls with it, faster the further in, so the grip
              // stays under the pointer; near the top, the same upward. The
              // pace eases in and out instead of jumping, and moves the edge
              // and the scroll by the same whole device pixels, so the rows
              // glide rather than shudder.
              let velocity = 0;
              let last: number | undefined;
              let exact = 0;
              const tick = (now: number) => {
                frame = undefined;
                const elapsed = Math.min(0.05, (now - (last ?? now)) / 1000);
                last = now;
                const wanted = edgeSpeed(surface, pointerY);
                velocity +=
                  (wanted - velocity) * (1 - Math.exp(-elapsed / ease));
                const room =
                  velocity > 0
                    ? next < max
                    : velocity < 0 && next > min && startScroll + carried > 0;
                const moving = room && Math.abs(velocity) > settleSpeed;
                if (moving) {
                  exact += velocity * elapsed;
                  const pixel = window.devicePixelRatio || 1;
                  carried = Math.round(exact * pixel) / pixel;
                } else velocity = 0;
                next = edgeAt();
                rows.style.maxHeight = `${next}px`;
                setHoldEnd(surface, held + Math.max(0, start - next));
                if (!moving && wanted === 0) {
                  last = undefined;
                  return;
                }
                surface.scrollTop = startScroll + carried;
                frame = requestAnimationFrame(tick);
              };
              // Preview on the element; the saved size changes on release.
              const move = (event: PointerEvent) => {
                if (event.pointerId !== pointerId) return;
                event.preventDefault();
                pointerY = event.clientY;
                frame ??= requestAnimationFrame(tick);
              };
              const finish = (event: Event) => {
                if ("pointerId" in event && event.pointerId !== pointerId)
                  return;
                // Settle from where the pointer let go, even when no frame has
                // drawn its last move yet.
                if (event.type === "pointerup") {
                  pointerY = (event as PointerEvent).clientY;
                  next = edgeAt();
                }
                // Released, the list glides onto the nearest whole row. Dragged
                // to the bottom, it keeps showing every row as new ones arrive.
                // A click without a drag (half of a double-click) changes nothing.
                const settles = event.type === "pointerup" && next !== start;
                const ends = stops(rows);
                const end = settles ? nearest(ends, next) : start;
                // Hold room for the glide too, so settling upward doesn't slide
                // the nav down either.
                setHoldEnd(
                  surface,
                  held + Math.max(0, start - Math.min(next, end)),
                );
                stop.current?.();
                if (!settles) return apply(rows, size);
                const target = through(ends, end);
                // Back where it started: nothing to save or learn.
                if (target === size || Math.min(target, count) === shown)
                  return apply(rows, size);
                learned();
                onResize(target);
              };
              stop.current = () => {
                stop.current = undefined;
                if (frame !== undefined) cancelAnimationFrame(frame);
                holding.current = surface;
                releaseHoldEnd(surface, owner);
                window.removeEventListener("pointermove", move);
                window.removeEventListener("pointerup", finish);
                window.removeEventListener("pointercancel", finish);
                window.removeEventListener("blur", finish);
                handle.current?.removeAttribute("data-resizing");
                rows.removeAttribute("data-resizing");
                document.documentElement.style.removeProperty("cursor");
                document.body.style.removeProperty("user-select");
                surface.style.removeProperty("pointer-events");
                grip.style.removeProperty("pointer-events");
                if (!gripHovered.current && !gripFocused.current)
                  setExpandedForResize(false);
              };
              window.addEventListener("pointermove", move);
              window.addEventListener("pointerup", finish);
              window.addEventListener("pointercancel", finish);
              window.addEventListener("blur", finish);
              event.currentTarget.setAttribute("data-resizing", "");
              rows.setAttribute("data-resizing", "");
              rows.style.maxHeight = `${start}px`;
              document.documentElement.style.cursor = "grabbing";
              document.body.style.userSelect = "none";
              surface.style.pointerEvents = "none";
              grip.style.pointerEvents = "auto";
            }}
          />
        </EducationHint>
      )}
    </>
  );
}

/**
 * Clip the list to a saved size: the default when unset, none when full. Tiles
 * round up to fill their last row. Rows past the clip are inert, so focus and
 * the keyboard skip what the card hides. Returns how many rows show.
 */
/** How many rows show at `size`: tiles round up to fill their last line. */
function shownAt(ends: readonly number[], size: number) {
  const total = ends.length;
  const wanted = Math.min(size, total);
  // A hidden card has no layout, so every stop is zero: show the count as it
  // is until the card is shown and can be measured.
  const laidOut = (ends.at(-1) ?? 0) > 0;
  return laidOut && wanted > 0
    ? Math.min(through(ends, ends[wanted - 1] ?? 0), total)
    : wanted;
}

/** Lists gliding to a new size, until the edge lands. */
const gliding = new WeakSet<HTMLElement>();

/** The longest max-height transition the list runs, in milliseconds. */
function glideDuration(list: HTMLElement) {
  const style = getComputedStyle(list);
  const durations = style.transitionDuration.split(",");
  const delays = style.transitionDelay.split(",");
  let longest = 0;
  style.transitionProperty.split(",").forEach((property, index) => {
    if (!/^\s*(max-height|all)\s*$/.test(property)) return;
    const ms = (value: string | undefined) => {
      const number = Number.parseFloat(value ?? "");
      if (!Number.isFinite(number)) return 0;
      return value?.trim().endsWith("ms") ? number : number * 1000;
    };
    const at = (list: string[]) => list[index % list.length];
    longest = Math.max(longest, ms(at(durations)) + ms(at(delays)));
  });
  return longest;
}

function clip(
  list: HTMLElement,
  size: number | undefined,
  glide = false,
  landed?: () => void,
): number {
  unpin(list);
  const rows = cardRows(list);
  const total = rows.length;
  const wanted = Math.min(size ?? DEFAULT_SIZE, total);
  let shown: number;
  let laidOut: boolean;
  let end = 0;
  let ends: number[] | undefined;
  let listTop: number | undefined;
  if (wanted >= total) {
    // Full/unclipped card needs no per-row geometry reads at all.
    shown = total;
    laidOut = true;
  } else if (
    wanted > 0 &&
    !rows.some((row) => row.hasAttribute("data-card-leaving"))
  ) {
    // Fast path for vertical lists (and exact tile-row boundaries): when no
    // rows are exiting (AnimatePresence mode="popLayout" keeps leaving rows at
    // their old tops while survivors reflow underneath), if the row right after
    // `wanted` starts strictly below `rows[wanted - 1]`, `wanted` already ends
    // a line and no rows past it need measuring.
    listTop = list.getBoundingClientRect().top - list.scrollTop;
    const lastRow = rows[wanted - 1];
    const nextRow = rows[wanted];
    const lastTop = lastRow
      ? lastRow.getBoundingClientRect().top - listTop - slideOffset(lastRow)
      : 0;
    const nextTop = nextRow
      ? nextRow.getBoundingClientRect().top - listTop - slideOffset(nextRow)
      : 0;
    if (nextTop > lastTop + 1) {
      end = Math.round(nextTop);
      laidOut = end > 0;
      shown = wanted;
    } else {
      ends = stops(list);
      laidOut = (ends.at(-1) ?? 0) > 0;
      shown = shownAt(ends, size ?? DEFAULT_SIZE);
      end = ends[shown - 1] ?? 0;
    }
  } else {
    ends = stops(list);
    laidOut = (ends.at(-1) ?? 0) > 0;
    shown = wanted > 0 ? shownAt(ends, size ?? DEFAULT_SIZE) : wanted;
    end = shown > 0 ? (ends[shown - 1] ?? 0) : 0;
  }
  const clipped = shown < total;
  // The open conversation never hides past the edge: it shows as one more row
  // (or tile line) under the last one, until another is opened. A row held in
  // view, one just moved here, takes that place first while it is held.
  const past = (selector: string) => {
    const index = rows.findIndex(
      (row) =>
        !row.hasAttribute("data-card-leaving") && row.querySelector(selector),
    );
    return index >= shown ? index : -1;
  };
  const held = clipped && laidOut ? past(HELD) : -1;
  const open =
    clipped && laidOut
      ? held >= 0
        ? held
        : past('[aria-current="page"]')
      : -1;
  const outside = clipped && laidOut && open >= 0 ? rows[open] : undefined;
  // Pinned while the edge still glides, every row past it would hide at once
  // and leave the card blank until it lands. It stays in its place until then,
  // and the card glides to the height it has pinned.
  if (outside && glide && !gliding.has(list)) {
    const duration = glideDuration(list);
    if (duration > 0) {
      gliding.add(list);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (event?: TransitionEvent) => {
        if (
          event &&
          (event.target !== list || event.propertyName !== "max-height")
        )
          return;
        clearTimeout(timer);
        list.removeEventListener("transitionend", done);
        list.removeEventListener("transitioncancel", done);
        if (!gliding.delete(list)) return;
        landed?.();
      };
      list.addEventListener("transitionend", done);
      list.addEventListener("transitioncancel", done);
      timer = setTimeout(done, duration + 100);
    }
  }
  const pinned = gliding.has(list) ? undefined : outside;
  if (!!pinned !== list.hasAttribute("data-card-has-pinned"))
    list.toggleAttribute("data-card-has-pinned", !!pinned);
  let room = 0;
  if (outside) {
    const top = listTop ?? list.getBoundingClientRect().top - list.scrollTop;
    // Where it lands, not where a slide has it now (a reorder's slide holds
    // still while the window is hidden, and the card settles then).
    const outsideTop =
      outside.getBoundingClientRect().top - top - slideOffset(outside);
    let openEnd: number;
    if (ends) {
      let nonStubIndex = 0;
      for (let i = 0; i < open; i++) {
        if (!rows[i]?.hasAttribute("data-card-stub")) nonStubIndex++;
      }
      openEnd = ends[nonStubIndex] ?? 0;
    } else {
      let nextLine = list.scrollHeight;
      for (let i = open + 1; i < rows.length; i++) {
        const afterRow = rows[i];
        if (!afterRow || afterRow.hasAttribute("data-card-stub")) continue;
        const afterTop =
          afterRow.getBoundingClientRect().top - top - slideOffset(afterRow);
        if (afterTop > outsideTop + 1) {
          nextLine = afterTop;
          break;
        }
      }
      openEnd = Math.round(nextLine);
    }
    room = openEnd - outsideTop;
  }
  if (pinned) {
    // Writes only what changed: style and attribute writes wake the unread cue.
    const at = `${end}px`;
    if (pinned.style.getPropertyValue("--card-pin-top") !== at)
      pinned.style.setProperty("--card-pin-top", at);
    pinned.setAttribute("data-card-pinned", "");
  }
  // An unclipped list has no height to transition from: start the glide at
  // its full height.
  if (glide && clipped && laidOut && !list.style.maxHeight) {
    list.style.maxHeight = `${list.scrollHeight}px`;
    void list.offsetHeight;
  }
  setMaxHeight(list, clipped && laidOut ? `${end + room}px` : "");
  rows.forEach((row, index) => {
    const hidden = index >= shown && row !== outside;
    // Only undo inertness this clip gave: a row leaving the list keeps its own.
    // Unchanged writes are skipped, so they don't wake the unread edge cue.
    if (hidden !== row.hasAttribute("data-card-clipped")) {
      if (hidden || !row.hasAttribute("data-card-leaving")) row.inert = hidden;
      row.toggleAttribute("data-card-clipped", hidden);
    } else if (hidden && !row.inert) row.inert = true;
  });
  return shown;
}

/** Put a pinned row back in its place, so the list measures as it is. */
function unpin(list: HTMLElement) {
  const pinned = list.querySelector<HTMLElement>("[data-card-pinned]");
  pinned?.removeAttribute("data-card-pinned");
  list.removeAttribute("data-card-has-pinned");
  return !!pinned;
}

/** The blank space a resize holds at the end of the sidebar's list. */
function holdEnd(surface: HTMLElement) {
  return parseFloat(surface.style.getPropertyValue(holdProperty)) || 0;
}

function setHoldEnd(surface: HTMLElement, height: number) {
  if (height > 0) surface.style.setProperty(holdProperty, `${height}px`);
  else surface.style.removeProperty(holdProperty);
}

const holdProperty = "--sidebar-hold-end";
const releasing = new WeakMap<HTMLElement, () => void>();
/** The card whose drag last took the held space; only it gives it back. */
const holders = new WeakMap<HTMLElement, object>();

/** Stop letting go of the space `owner` holds and give it all back. */
function dropHoldEnd(surface: HTMLElement, owner: object) {
  if (holders.get(surface) !== owner) return;
  keepHoldEnd(surface, owner);
  setHoldEnd(surface, 0);
  holders.delete(surface);
}

/** Stop letting go of the held space, while `owner`'s drag needs it. */
function keepHoldEnd(surface: HTMLElement, owner: object) {
  releasing.get(surface)?.();
  holders.set(surface, owner);
}

/**
 * Let go of the held space only as it leaves view: as the list scrolls up, and
 * once the card has settled. The list never gets shorter than what shows, so
 * nothing on screen moves.
 */
function releaseHoldEnd(surface: HTMLElement, owner: object) {
  keepHoldEnd(surface, owner);
  const trim = () => {
    const hold = holdEnd(surface);
    const needed = Math.ceil(
      surface.scrollTop + surface.clientHeight - (surface.scrollHeight - hold),
    );
    setHoldEnd(surface, Math.min(hold, Math.max(0, needed)));
    if (hold === 0 || needed <= 0) done();
  };
  // Only the card's glide onto its row, not a hover fading nearby.
  const settled = (event: TransitionEvent) => {
    if (event.propertyName === "max-height") trim();
  };
  // A settle that changes nothing has no transition to wait for.
  const timer = window.setTimeout(trim, settleTime);
  const done = () => {
    window.clearTimeout(timer);
    surface.removeEventListener("scroll", trim);
    surface.removeEventListener("transitionend", settled);
    releasing.delete(surface);
    if (holders.get(surface) === owner) holders.delete(surface);
  };
  surface.addEventListener("scroll", trim, { passive: true });
  surface.addEventListener("transitionend", settled);
  releasing.set(surface, done);
}

/** Longer than a card's glide onto its row. */
const settleTime = 400;

/**
 * How far to auto-scroll the list this frame for a pointer at `y`: down near
 * its bottom edge, up near its top, faster the deeper in, and fastest past it.
 */
function edgeSpeed(surface: HTMLElement, y: number) {
  const { top, bottom } = surface.getBoundingClientRect();
  const depth =
    y > bottom - edgeZone
      ? y - (bottom - edgeZone)
      : y < top + edgeZone
        ? y - (top + edgeZone)
        : 0;
  return Math.max(-2, Math.min(2, depth / edgeZone)) * edgePace;
}

/** The band inside the list's edges that auto-scrolls, its pace a band deep
 * (pixels a second), how long the pace takes to ease (seconds), and below
 * what pace it rests. */
const edgeZone = 48;
const edgePace = 400;
const ease = 0.12;
const settleSpeed = 4;

function setMaxHeight(list: HTMLElement, value: string) {
  if (list.style.maxHeight !== value) list.style.maxHeight = value;
}

const watched = "[data-card-row], [data-channel-needs-you]";
/**
 * The rows a card counts and measures. In icons, a row a contribution hides
 * keeps its wrapper empty and takes no cell (ChannelSidebarRows.module.css),
 * so it has no geometry and takes no slot. A list keeps every row.
 */
const COUNTED =
  '[data-card-row]:not([data-card-display="icons"] [data-card-row]:empty)';
function cardRows(list: HTMLElement) {
  return [...list.querySelectorAll<HTMLElement>(COUNTED)];
}
/** A conversation the sidebar holds in view past the card's edge. */
const HELD = "[data-card-held]";

type Waiting = { count: number; lowest: number };
const none: Waiting = { count: 0, lowest: -1 };

/**
 * Conversations past the card's edge that need you, counted once each, and
 * the index of the lowest one's row.
 */
function waitingPastEdge(list: HTMLElement): Waiting {
  const seen = new Set<string>();
  let lowest = -1;
  cardRows(list).forEach((row, index) => {
    // A conversation on its way out no longer waits on you.
    if (
      !row.hasAttribute("data-card-clipped") ||
      row.hasAttribute("data-card-leaving")
    )
      return;
    const button = row.querySelector<HTMLElement>(
      "button[data-channel-id], button[data-solo-channel-id]",
    );
    if (!button || !needsYou(button)) return;
    seen.add(button.dataset.channelId ?? button.dataset.soloChannelId ?? "");
    lowest = index;
  });
  return seen.size ? { count: seen.size, lowest } : none;
}

/**
 * Where the list ends after each of its rows: where the next line starts, so
 * tiles sharing a line share an end.
 */
function stops(list: HTMLElement) {
  const top = list.getBoundingClientRect().top - list.scrollTop;
  // A row sliding to a new place counts where it lands, not where the slide
  // has it now, so a live reorder never changes how many rows show.
  const tops = cardRows(list)
    .filter((row) => !row.hasAttribute("data-card-stub"))
    .map((row) => row.getBoundingClientRect().top - top - slideOffset(row));
  const scrollHeight = list.scrollHeight;
  let monotonic = true;
  for (let i = 1; i < tops.length; i++) {
    if ((tops[i] ?? 0) < (tops[i - 1] ?? 0)) {
      monotonic = false;
      break;
    }
  }
  if (!monotonic) {
    return tops.map((own, index) => {
      const next = tops.find(
        (other, later) => later > index && other > own + 1,
      );
      return Math.round(next ?? scrollHeight);
    });
  }
  const result = new Array<number>(tops.length);
  // Single O(N) backward pass for monotonic tops (all normal lists & tile grids).
  let groupEnd = scrollHeight;
  for (let i = tops.length - 1; i >= 0; i--) {
    const own = tops[i] ?? 0;
    if (i < tops.length - 1 && (tops[i + 1] ?? 0) > own + 1)
      groupEnd = tops[i + 1] ?? scrollHeight;
    result[i] = Math.round(groupEnd);
  }
  return result;
}

/** How far a sliding row's transform has it from its place. */
function slideOffset(row: HTMLElement) {
  if (!("moving" in row.dataset) || typeof DOMMatrixReadOnly === "undefined")
    return 0;
  const transform = getComputedStyle(row).transform;
  return transform && transform !== "none"
    ? new DOMMatrixReadOnly(transform).m42
    : 0;
}

/** How many rows show when the list ends at `end`, ALL when every one does. */
function through(ends: readonly number[], end: number) {
  const shown = ends.filter((each) => each <= end).length;
  return shown >= ends.length ? ALL : Math.max(1, shown);
}

/** The whole-row end closest to a dragged height. */
function nearest(ends: readonly number[], height: number) {
  return ends.reduce(
    (best, end) =>
      Math.abs(end - height) < Math.abs(best - height) ? end : best,
    Number.POSITIVE_INFINITY,
  );
}
