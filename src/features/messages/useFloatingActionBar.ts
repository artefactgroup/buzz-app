import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import {
  observeMessageActionHover,
  rememberMessagePointer,
  messageActionScroller,
} from "./messageActionHover";
import { useMessageDensity } from "../../shared/theme/message-density";
import {
  behindActiveOverlay,
  observeOverlays,
} from "../../shared/design-system/overlayLayer";

// A rail keeps a blank card mounted but hidden, with no box to place from.
const attachmentSelector = "[data-message-attachments] > :not([hidden])";

/** A row's rendered message content, without its byline or day divider. */
export const contentSelector = `[data-message-action-anchor], ${attachmentSelector}`;

const floatingQuery = "(hover: hover) and (pointer: fine)";
// One MediaQueryList for every row: `matchMedia` allocates and evaluates the
// query on each call, and these run in every row's first render and every
// external-store snapshot read. The list itself tracks modality changes. Keyed
// on the `matchMedia` function so a replaced implementation is re-queried.
let floatingSource: typeof window.matchMedia | undefined;
let floatingList: MediaQueryList | undefined;
const floating = () => {
  if (floatingSource !== window.matchMedia) {
    floatingSource = window.matchMedia;
    floatingList = floatingSource?.(floatingQuery);
  }
  return floatingList;
};
const subscribe = (notify: () => void) => {
  const query = floating();
  query?.addEventListener("change", notify);
  return () => query?.removeEventListener("change", notify);
};
const snapshot = () => floating()?.matches ?? false;

const awaitingKeyboard = new Set<() => void>();
const activateKeyboardActions = (event: KeyboardEvent) => {
  if (event.key !== "Tab" || event.metaKey || event.ctrlKey) return;
  // Native Tab must see the real controls before choosing its destination,
  // including continuation rows with no preceding avatar/button to focus.
  flushSync(() => {
    for (const activate of awaitingKeyboard) activate();
  });
};

/** Defer untouched desktop controls, then preserve their state for the row's life. */
export function useMessageActionBarReady(
  rowRef: RefObject<HTMLDivElement | null> | undefined,
) {
  const [ready, setReady] = useState(
    () =>
      !rowRef ||
      !snapshot() ||
      document.documentElement.hasAttribute("data-keyboard-navigation"),
  );
  useEffect(() => {
    // Response activity is a sibling of the painted message. Interaction with
    // either belongs to the same message and must prepare its focus destination.
    const row =
      rowRef?.current?.closest<HTMLElement>("[data-message-id]") ??
      rowRef?.current;
    if (ready || !row) return;
    const activate = (event?: Event) => {
      if (event) rememberMessagePointer(event);
      setReady(true);
    };
    const query = floating();
    const modalityChanged = () => {
      if (!query?.matches) activate();
    };
    if (
      !query?.matches ||
      row.matches(":hover") ||
      row.contains(document.activeElement) ||
      document.documentElement.hasAttribute("data-keyboard-navigation")
    ) {
      activate();
      return;
    }
    row.addEventListener("pointerenter", activate);
    row.addEventListener("focusin", activate);
    query.addEventListener("change", modalityChanged);
    if (awaitingKeyboard.size === 0)
      window.addEventListener("keydown", activateKeyboardActions, true);
    awaitingKeyboard.add(activate);
    return () => {
      row.removeEventListener("pointerenter", activate);
      row.removeEventListener("focusin", activate);
      query.removeEventListener("change", modalityChanged);
      awaitingKeyboard.delete(activate);
      if (awaitingKeyboard.size === 0)
        window.removeEventListener("keydown", activateKeyboardActions, true);
    };
  }, [ready, rowRef]);
  return ready;
}

/** Keep the controls in DOM/tab order while painting outside list containment. */
export function useFloatingActionBar(
  rowRef: RefObject<HTMLDivElement | null> | undefined,
  barRef: RefObject<HTMLDivElement | null>,
  slotRef: RefObject<HTMLDivElement | null>,
  open: boolean,
  actionHeaderRef?: RefObject<HTMLElement | null>,
) {
  const floating = useSyncExternalStore(subscribe, snapshot, () => false);
  const compact = useMessageDensity() === "compact";
  const [revealed, setRevealed] = useState(false);
  const contentBounds = useRef<{
    content: DOMRect;
    toolbar: DOMRect;
    /** Byline band from the content to a bar moved off the author's name. */
    clearance: DOMRect | null;
  } | null>(null);

  useEffect(() => {
    const row = rowRef?.current;
    const bar = barRef.current;
    if (!floating || !row || !bar) return;
    const contentAt = (target: EventTarget | null) =>
      target instanceof Element && row.contains(target)
        ? target.closest(contentSelector)
        : null;
    // Retain local gaps and the scroller gutter here. Travel over neighboring
    // rows belongs to the shared hover owner.
    let scroller: HTMLElement | null | undefined;
    const scrollScope = () => {
      if (scroller === undefined) scroller = messageActionScroller(row);
      return scroller;
    };
    const routeSurface = (target: Element) =>
      row.contains(target) ||
      (!!scrollScope()?.contains(target) && !target.closest("[data-layout]"));
    const hit = (target: EventTarget | null) =>
      target instanceof Element &&
      !target.closest("[data-media-timecode], [data-message-reactions]") &&
      (bar.contains(target) ||
        !!(compact ? row.contains(target) : contentAt(target)));
    const hoverTarget = (
      target: EventTarget | null,
      { x, y }: { x: number; y: number },
    ) => {
      if (
        !(target instanceof Element) ||
        target.closest("[data-media-timecode], [data-message-reactions]")
      )
        return false;
      if (hit(target)) return true;
      // Retain only an active hover: content gaps and the tapered route to the
      // toolbar are pass-through geometry, never activation or hit surfaces.
      const bounds = contentBounds.current;
      if (
        !hovered ||
        !bounds ||
        bounds.content.width <= 0 ||
        bounds.content.height <= 0 ||
        bounds.toolbar.width <= 0 ||
        bounds.toolbar.height <= 0 ||
        !routeSurface(target)
      )
        return false;
      const { content, toolbar, clearance } = bounds;
      if (
        target.closest("[data-message-payload]") &&
        x >= content.left &&
        x <= content.right &&
        y >= content.top &&
        y <= content.bottom
      )
        return true;
      // A bar moved off the author's name no longer meets the content's top
      // edge: the byline band from the content to the bar keeps the hover on
      // the way to either end.
      if (
        clearance &&
        x >= clearance.left &&
        x <= clearance.right &&
        y >= clearance.top &&
        y <= clearance.bottom
      )
        return true;
      // Browser hit testing can round a fractional toolbar edge inward.
      // Keep the active path through that edge pixel until the bar takes over.
      const toolbarBottom = Math.floor(toolbar.bottom);
      if (y < toolbarBottom || y > content.bottom) return false;
      const span = content.bottom - toolbarBottom;
      const fraction = span > 0 ? (y - toolbarBottom) / span : 0;
      const left = Math.min(
        content.left,
        toolbar.left + (content.left - toolbar.left) * fraction,
      );
      const right = Math.max(
        content.right,
        toolbar.right + (content.right - toolbar.right) * fraction,
      );
      return x >= left && x <= right;
    };
    // Compact activates across the row; Default uses painted message content.
    const initialContent = row.querySelector(`:is(${contentSelector}):hover`);
    let hovered =
      ((compact ? row.matches(":hover") : !!initialContent) &&
        !row.querySelector(
          ":is([data-media-timecode], [data-message-reactions]):hover",
        )) ||
      bar.matches(":hover");
    row.setAttribute("data-actions-hover-tracked", "");
    row.toggleAttribute("data-actions-hovered", hovered);
    // Read modality with focus on every update: pointer focus must not pin the
    // bar when hover leaves, including after keyboard-to-pointer transitions.
    const keyboardFocus = () =>
      !document.activeElement?.closest("[data-media-timecode]") &&
      (row.matches(":has(:focus-visible)") ||
        (document.documentElement.hasAttribute("data-keyboard-navigation") &&
          row.contains(document.activeElement)));
    // A preview card joins the top layer after a toolbar that is already
    // shown. Hiding that toolbar while the card is open would show it again
    // above the card on the next hover, so this row's open preview keeps it.
    // The card's close releases it. The selector finds a preview trigger with
    // any popup open, not only its card: MessageLink's context menu shares
    // the link, so that menu holds the toolbar too, hidden behind the menu.
    let shown = false;
    const update = (focused = keyboardFocus()) => {
      const ownsPopup = !!bar.querySelector(
        '[aria-haspopup][aria-expanded="true"]',
      );
      const next =
        hovered ||
        focused ||
        open ||
        ownsPopup ||
        (shown &&
          !!row.querySelector("[data-preview-card-trigger][data-popup-open]"));
      shown = next;
      if (!next) row.removeAttribute("data-actions-revealed");
      setRevealed(next);
    };
    const stopHover = observeMessageActionHover(
      {
        row,
        bar,
        scope: scrollScope,
        hit,
        retain: hoverTarget,
        changed: (next) => {
          hovered = next;
          row.toggleAttribute("data-actions-hovered", next);
          update();
        },
      },
      hovered,
    );
    const focusIn = () => update();
    const focusOut = (event: FocusEvent) => {
      update(
        event.relatedTarget instanceof Node &&
          row.contains(event.relatedTarget) &&
          keyboardFocus(),
      );
    };
    // Delegation also covers content replaced by an edit or attachment load.
    row.addEventListener("focusin", focusIn);
    row.addEventListener("focusout", focusOut);
    const observer = new MutationObserver(() => {
      // Recheck focus if a control is removed without dispatching focusout.
      update();
    });
    observer.observe(row, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["aria-expanded", "data-popup-open"],
    });
    update();
    return () => {
      row.removeEventListener("focusin", focusIn);
      row.removeEventListener("focusout", focusOut);
      stopHover();
      observer.disconnect();
      row.removeAttribute("data-actions-revealed");
      row.removeAttribute("data-actions-hovered");
      row.removeAttribute("data-actions-hover-tracked");
    };
  }, [floating, compact, open, rowRef, barRef]);

  useLayoutEffect(() => {
    const row = rowRef?.current;
    const bar = barRef.current;
    const slot = slotRef.current;
    if (!floating || !revealed || !row || !bar || !slot) return;
    const scroller = messageActionScroller(row);
    let header: HTMLElement | null = null;
    const threadRoot =
      row.parentElement?.matches("[data-thread-root] > [data-message-id]") ??
      false;
    const workspaceSelector = "[data-main-workspace], [data-panel-workspace]";
    const workspace = row.closest(workspaceSelector);
    let workspaces: Element[] | undefined;
    let frame = 0;
    // Overlay state changes only through the attributes and nodes observed below.
    let blocked: boolean | undefined;
    // Positioning hides the bar while its message is scrolled past the edge.
    // Overlay changes fire on unrelated page edits, such as composer typing,
    // so they must not reveal a row that positioning hid.
    let placed = false;
    // Returns whether the row shows as revealed. Positioning defers that row
    // write until the bar is placed, so an offscreen frame writes nothing.
    const updateVisibility = (reveal = true) => {
      const trigger = bar.querySelector(
        '[aria-haspopup][aria-expanded="true"]',
      );
      const ownsPopup = !!trigger;
      // The bar's own menu opens beside its trigger, so the bar stays to show
      // what the menu acts on. Pickers, modals and other popups still cover it.
      const menu =
        trigger?.getAttribute("aria-haspopup") === "menu"
          ? document.getElementById(trigger.getAttribute("aria-controls") ?? "")
          : null;
      blocked ??= behindActiveOverlay(row, menu);
      // The toolbar yields, but its popup must still identify the target message.
      const revealed = !blocked || ownsPopup;
      if (reveal)
        row.toggleAttribute("data-actions-revealed", revealed && placed);
      bar.style.visibility = blocked ? "hidden" : "";
      return revealed;
    };
    const hide = () => {
      placed = false;
      row.removeAttribute("data-actions-revealed");
      contentBounds.current = null;
      if (bar.hasAttribute("popover")) bar.hidePopover?.();
      // Closed popovers return to their slot's containing block. Viewport offsets
      // there would create invisible overflow and interfere with scrolling.
      bar.style.top = "";
      bar.style.left = "";
      bar.style.right = "";
      bar.style.maxWidth = "";
      bar.style.visibility = "";
      bar.style.clipPath = "";
    };
    // A narrow side pane covers, but does not unmount, the channel. Only a
    // second workspace can cover this one, so skip the hit test without it.
    const covered = (anchor: DOMRect) => {
      if (!workspace) return false;
      if (!workspaces || workspaces.some((node) => !node.isConnected))
        workspaces = [...document.querySelectorAll(workspaceSelector)];
      const x = Math.max(
        0,
        Math.min(
          anchor.x + anchor.width / 2,
          document.documentElement.clientWidth - 1,
        ),
      );
      const y = Math.max(0, Math.min(anchor.top + 1, window.innerHeight - 1));
      // Hit testing every scroll frame is costly. Side-by-side workspaces
      // don't overlap, so test only where another one spans the point.
      const overlapped = workspaces.some((other) => {
        if (other === workspace) return false;
        const rect = other.getBoundingClientRect();
        return (
          x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom
        );
      });
      if (!overlapped) return false;
      const front = document
        .elementsFromPoint(x, y)
        .find(
          (element) =>
            !bar.contains(element) && element.closest(workspaceSelector),
        )
        ?.closest(workspaceSelector);
      return !!front && front !== workspace;
    };
    const position = () => {
      // A frame can outlive the document that held the bar (for example after
      // the page content is replaced). showPopover throws on detached elements.
      if (!bar.isConnected) return;
      // Resolve the painted message again when edits replace text with media.
      const visual =
        row.querySelector<HTMLElement>("[data-message-action-anchor]") ??
        row.querySelector<HTMLElement>(attachmentSelector) ??
        slot;
      // Read every rect before writing any style. A write between reads forces
      // a synchronous layout of the whole timeline on each positioning frame.
      const anchor = visual.getBoundingClientRect();
      // The payload wrapper can be full width. Measure only rendered content,
      // excluding bylines, reactions, activity and the row's empty side space.
      let whole = anchor;
      let first: Element = visual;
      for (const element of row.querySelectorAll(contentSelector)) {
        const rect =
          element === visual ? anchor : element.getBoundingClientRect();
        if (!rect.width || !rect.height) continue;
        if (rect.top < whole.top) first = element;
        const left = Math.min(whole.left, rect.left);
        const top = Math.min(whole.top, rect.top);
        whole = new DOMRect(
          left,
          top,
          Math.max(whole.right, rect.right) - left,
          Math.max(whole.bottom, rect.bottom) - top,
        );
      }
      // The author's name opens a profile; the bar must not cover it.
      const author = row
        .querySelector("[data-message-author]")
        ?.getBoundingClientRect();
      const pin = row
        .querySelector("[data-message-pin]")
        ?.getBoundingClientRect();
      const nextHeader = actionHeaderRef?.current;
      const mountedHeader =
        nextHeader?.isConnected &&
        nextHeader.ownerDocument === row.ownerDocument
          ? nextHeader
          : null;
      if (header !== mountedHeader) {
        if (header) observer.unobserve(header);
        header = mountedHeader;
        if (header) observer.observe(header);
      }
      const headerBounds = header?.getBoundingClientRect();
      const messageId =
        row.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;
      const seamMarks =
        compact && messageId && scroller?.hasAttribute("data-message-scroller")
          ? [
              ...(scroller?.querySelectorAll<HTMLElement>(
                "[data-gutter-next-message]",
              ) ?? []),
            ]
              .filter((run) => run.dataset.gutterNextMessage === messageId)
              .flatMap((run) => [
                ...run.querySelectorAll('[data-gutter-side="right"]'),
              ])
              .map((mark) => mark.getBoundingClientRect())
          : [];
      if (covered(anchor)) {
        hide();
        return;
      }
      // Hide the painting and keyboard controls without moving the anchor of
      // a picker launched from this bar. Base UI owns dismissal/return focus.
      const rowRevealed = updateVisibility(false);
      // Style reads are cheap here: the rect reads above already left layout clean.
      const style = getComputedStyle(bar);
      const overlap = Number.parseFloat(style.scrollMarginBlockStart) || 0;
      const gap = Number.parseFloat(style.scrollMarginInlineEnd) || 0;
      const rtl = getComputedStyle(row).direction === "rtl";
      const viewport = scroller?.getBoundingClientRect();
      const clipTop = Math.max(viewport?.top ?? 0, headerBounds?.bottom ?? 0);
      const rowBounds = row.getBoundingClientRect();
      if (
        (viewport || headerBounds) &&
        (threadRoot || headerBounds ? whole.bottom : whole.top) <= clipTop
      ) {
        hide();
        return;
      }
      const start =
        Math.max(0, viewport?.left ?? rowBounds.left) + (viewport ? gap : 0);
      let end =
        Math.min(
          document.documentElement.clientWidth,
          viewport?.right ?? rowBounds.right,
        ) - (viewport ? gap : 0);
      // A closed popover has no measurable size. Reveal it once to measure;
      // an already open bar keeps its constraint through positioning frames.
      if (!bar.matches(":popover-open")) {
        bar.style.maxWidth = `${Math.max(0, end - start)}px`;
        bar.showPopover?.();
      }
      // Compact actions sit above their row, beside its preceding seam. Give
      // that mark room in the top layer without covering or clipping controls.
      // An expanded tray moves the mark away, so it reserves nothing here.
      const seamBottom = rowBounds.top + overlap;
      const initialHeight = bar.offsetHeight;
      for (const mark of seamMarks) {
        if (mark.top < seamBottom && mark.bottom > seamBottom - initialHeight)
          end = Math.max(start, Math.min(end, mark.left - 6));
      }
      const maxWidth = `${Math.max(0, end - start)}px`;
      if (bar.style.maxWidth !== maxWidth) bar.style.maxWidth = maxWidth;
      const width = bar.offsetWidth;
      // Layout height: an opening scale transition must not move the bar.
      const height = bar.offsetHeight;
      // Only a text-first message has bubble padding to overlap.
      const aboveOverlap = first.closest("[data-message-attachments]")
        ? 0
        : overlap;
      const aboveTop = compact
        ? rowBounds.top + overlap
        : whole.top + aboveOverlap;
      const abovePaintedTop = aboveTop - height;
      // Thread roots nest below the sticky header. A Compact byline can scroll
      // away while its payload stays visible, so its actions need the same boundary.
      const nested =
        threadRoot &&
        !!viewport &&
        abovePaintedTop < clipTop + height + overlap;
      const headerClipped = !!headerBounds && abovePaintedTop < clipTop;
      const compactClipped = compact && !!viewport && abovePaintedTop < clipTop;
      if (headerClipped && whole.bottom - clipTop < height) {
        hide();
        return;
      }
      const rawPaintedTop =
        nested || headerClipped
          ? Math.max(rowBounds.top + overlap, clipTop + overlap)
          : compactClipped
            ? clipTop + overlap
            : abovePaintedTop;
      const paintedTop = headerClipped
        ? Math.max(clipTop, Math.min(rawPaintedTop, whole.bottom - height))
        : rawPaintedTop;
      const top = paintedTop + height;
      const left = compact
        ? rtl
          ? start
          : end - width
        : rtl
          ? whole.left - overlap
          : whole.right - width + overlap;
      // Over a short message the bar would cover the name, so it clears the
      // name on the side with room. A mirrored row keeps its place: its bar
      // already ends at the avatar.
      const cleared =
        !compact &&
        author?.width &&
        author.bottom > paintedTop &&
        author.top < top &&
        !row.hasAttribute("data-viewer-message")
          ? rtl
            ? Math.min(left, author.left - gap - width)
            : Math.max(left, author.right + gap)
          : left;
      const placedLeft = Math.max(start, Math.min(cleared, end - width));
      // The bar paints in the top layer, so an overlapping bar would take
      // clicks meant for the pin beside the timestamp.
      const coversPin =
        pin?.width &&
        pin.left < placedLeft + width &&
        pin.right > placedLeft &&
        pin.top < top &&
        pin.bottom > paintedTop;
      const pinAbove = coversPin && pin.top - height >= clipTop;
      const barTop = coversPin
        ? pinAbove
          ? pin.top - height
          : pin.bottom
        : paintedTop;
      if (viewport && barTop >= viewport.bottom) {
        hide();
        return;
      }
      bar.style.transformOrigin = (
        coversPin
          ? !pinAbove
          : nested || compactClipped || headerClipped
      )
        ? rtl
          ? "left top"
          : "right top"
        : rtl
          ? "left bottom"
          : "right bottom";
      // The row's siblings observer would reschedule on every row write; an
      // unchanged toggle records no mutation.
      placed = true;
      row.toggleAttribute("data-actions-revealed", rowRevealed);
      // Keep the pane header clickable as actions scroll beneath its edge.
      const hidden = viewport || headerBounds ? clipTop - barTop : 0;
      bar.style.clipPath =
        hidden > 0 ? `inset(${hidden}px -100vmax -100vmax)` : "";
      const toolbar = new DOMRect(placedLeft, barTop, width, height);
      const clearanceLeft = Math.min(whole.left, toolbar.left);
      contentBounds.current = {
        content: whole,
        toolbar,
        clearance:
          cleared === left && !coversPin
            ? null
            : new DOMRect(
                clearanceLeft,
                barTop,
                Math.max(whole.right, toolbar.right) - clearanceLeft,
                coversPin ? Math.max(height, whole.top - barTop) : height,
              ),
      };
      bar.style.top = `${barTop + height}px`;
      bar.style.left = `${placedLeft}px`;
      bar.style.right = "auto";
    };
    // A transition or animation on the slot or an ancestor (such as a sliding
    // drawer) moves it without resizing, mutating or scrolling anything.
    const moving = () => {
      for (let node: Element | null = slot; node; node = node.parentElement)
        for (const animation of node.getAnimations?.() ?? [])
          if (
            animation.playState === "running" &&
            Number.isFinite(animation.effect?.getComputedTiming().endTime)
          )
            return true;
      return false;
    };
    let following = false;
    // Every move of the slot arrives through an event or observer below. Read
    // its rect once per frame from those, rather than polling it every frame and
    // forcing a layout whenever the timeline is mid-mutation. Only while finite
    // motion is in flight does it follow every frame, ending with a realignment
    // at the resting position.
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        position();
        if (following) following = moving();
        if (following) schedule();
      });
    };
    const follow = () => {
      following = true;
      schedule();
    };
    const motion = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(slot)) follow();
    };
    const motionEvents = [
      "transitionrun",
      "transitionend",
      "transitioncancel",
      "animationstart",
      "animationend",
      "animationcancel",
    ];
    // Native top-layer boxes do not participate in their DOM ancestor's wheel
    // scroll chain. Keep scrolling the owning history when actions are under
    // the pointer; leave browser zoom gestures and boundary chaining alone.
    const wheel = (event: WheelEvent) => {
      if (!scroller || event.ctrlKey || !bar.matches(":popover-open")) return;
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? scroller.clientHeight
          : event.deltaMode === WheelEvent.DOM_DELTA_LINE
            ? Number.parseFloat(getComputedStyle(scroller).lineHeight) || 16
            : 1;
      const dx = event.deltaX * unit;
      const dy = event.deltaY * unit;
      const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const canScrollY =
        (dy < 0 && scroller.scrollTop > 0) ||
        (dy > 0 && scroller.scrollTop < maxTop - 0.5);
      const maxLeft = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
      const canScrollX =
        maxLeft > 1 &&
        ((dx < 0 && scroller.scrollLeft > 0) ||
          (dx > 0 && scroller.scrollLeft < maxLeft - 0.5));
      if (!canScrollY && !canScrollX) return;
      event.preventDefault();
      scroller.scrollBy({
        left: dx,
        top: dy,
        behavior: "instant",
      });
    };
    const observer = new ResizeObserver(schedule);
    bar.addEventListener("wheel", wheel, { passive: false });
    position();
    if (moving()) follow();
    for (const type of motionEvents)
      document.addEventListener(type, motion, true);
    document.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    observer.observe(slot);
    observer.observe(row);
    observer.observe(bar);
    // Sibling edits and media measurements move the slot without resizing any
    // observed node. The toolbar's own positioning writes must not retrigger it.
    const siblings = new MutationObserver((records) => {
      if (records.some((record) => !bar.contains(record.target))) schedule();
    });
    if (scroller) {
      observer.observe(scroller);
      siblings.observe(scroller, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      });
    }
    // Focus restoration can run before the next animation frame. Release the
    // hidden trigger as soon as its popup closes; coalesce only geometry work.
    const unobserveOverlays = observeOverlays(() => {
      blocked = undefined;
      workspaces = undefined;
      updateVisibility();
      schedule();
    });
    return () => {
      bar.removeEventListener("wheel", wheel);
      cancelAnimationFrame(frame);
      for (const type of motionEvents)
        document.removeEventListener(type, motion, true);
      document.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      observer.disconnect();
      siblings.disconnect();
      unobserveOverlays();
      hide();
      // An overlay or positioning update can restore this attribute between a
      // hover update removing it and React committing the hidden bar.
      row.removeAttribute("data-actions-revealed");
    };
  }, [floating, compact, revealed, rowRef, barRef, slotRef, actionHeaderRef]);

  return floating;
}
