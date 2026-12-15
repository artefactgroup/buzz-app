import { PreviewCard as BasePreviewCard } from "@base-ui/react/preview-card";
import {
  useCallback,
  useLayoutEffect,
  useRef,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { behindActiveOverlay, observeOverlays } from "../overlayLayer";
import { hoverOpenTiming, type HoverOpen } from "./hoverIntent";
import { anchor, node, oneOf, pluginProps, str } from "../plugin-props";

export type PreviewCardProps = {
  /** The one interactive element that anchors and reveals this preview. */
  trigger: ReactElement;
  /** Context that supplements, but never replaces, the trigger's destination. */
  children: ReactNode;
  open?: boolean;
  /** A controlled preview waiting for content. Only a rested hover or focus owns Escape. */
  pending?: "rest" | "hover" | "focus" | undefined;
  onOpenChange?: BasePreviewCard.Root.Props["onOpenChange"];
  side?: BasePreviewCard.Positioner.Props["side"];
  /** Distance from the anchor; defaults to 8px. */
  sideOffset?: BasePreviewCard.Positioner.Props["sideOffset"];
  /** Alignment along the anchor's edge; defaults to its start. */
  align?: BasePreviewCard.Positioner.Props["align"];
  /** Optional content anchor when the trigger owns a wider hit area. */
  anchor?: BasePreviewCard.Positioner.Props["anchor"];
  /** A preview in the same group is already open: move to this one at once. */
  warm?: boolean;
  /** Seam previews use the helpful hint rest before opening. */
  intent?: HoverOpen;
  className?: string | undefined;
  id?: string;
  "aria-label"?: string;
  /** Optional anchor that makes the whole card open the trigger's destination. */
  link?: ReactElement;
  /** First supplemental control or scrollport, reachable with Tab. Not used with link. */
  actionRef?: RefObject<HTMLElement | null>;
  /** Hover-only actions whose keyboard equivalents live outside this preview. */
  pointerActions?: boolean;
  /** Keep within the viewport when space is tight; defaults to interactive previews. */
  sticky?: boolean;
  /** "inverse" uses the tooltip's prominent fill, for a short tip about a control. */
  tone?: "surface" | "inverse";
};

const focusableActions =
  "button:not(:disabled), a[href], [tabindex]:not([tabindex='-1'])";

/** Whether a point lies on one of the element's line boxes, 1px inside. */
function isOver(element: Element, x: number, y: number) {
  for (const box of element.getClientRects()) {
    if (
      x >= box.left + 1 &&
      x <= box.right - 1 &&
      y >= box.top + 1 &&
      y <= box.bottom - 1
    )
      return true;
  }
  return false;
}

/**
 * A non-modal, portal-rendered preview of a resolved object.
 *
 * Base UI owns the hover/focus timing, anchored positioning, viewport collision,
 * and portal lifecycle. The preview stays supplemental: it does not take focus
 * automatically. A destination card can be reached with Tab.
 */
export function PreviewCard({
  trigger,
  children,
  open,
  pending,
  onOpenChange,
  side = "bottom",
  sideOffset = 8,
  align = "start",
  anchor,
  warm = false,
  intent = "preview",
  className,
  id,
  link,
  actionRef,
  pointerActions = false,
  sticky = !!actionRef || pointerActions,
  tone = "surface",
  "aria-label": label,
}: PreviewCardProps) {
  const triggerRef = useRef<HTMLAnchorElement>(null);
  const rememberTrigger = useCallback((element: HTMLAnchorElement | null) => {
    triggerRef.current = element;
  }, []);
  const actions = useRef<BasePreviewCard.Root.Actions>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  // Where the trigger was when opening began, or at the last scroll since.
  const triggerPlace = useRef<DOMRect | null>(null);
  // The latest pointer position while the preview is mounted.
  const pointer = useRef<{ x: number; y: number; time: number } | null>(null);
  // A hover close was refused because the pointer never left the trigger.
  const heldLeave = useRef(false);
  // The card reopened during its exit, keeping its place in the top layer.
  const rejoin = useRef(false);
  const observeScroll = useCallback((pending: boolean) => {
    // Hover cannot see its trigger scroll away from a still pointer: the
    // preview would stay open, follow the trigger out of its scroller and
    // take the wheel. Keyboard focus keeps its preview, because focusing a
    // clipped trigger scrolls it into view. A scroll that leaves the trigger
    // in place, such as scroll anchoring while rows above it are re-measured,
    // moves nothing relative to the pointer and keeps the preview.
    const closeOnScroll = ({ target }: Event) => {
      const trigger = triggerRef.current;
      const popup = popupRef.current;
      if (!trigger || !(target instanceof Node) || !target.contains(trigger))
        return;
      // Only an opening or open preview reads layout here: a timeline holds
      // many triggers, and every one of them hears each scroll.
      const before = triggerPlace.current;
      const place = before && trigger.getBoundingClientRect();
      triggerPlace.current = place;
      const keyboard = ":focus-visible, :has(:focus-visible)";
      if (
        (pending || popup?.hasAttribute("data-open")) &&
        !trigger.matches(keyboard) &&
        !popup?.matches(keyboard) &&
        (!before ||
          !place ||
          Math.abs(place.x - before.x) >= 1 ||
          Math.abs(place.y - before.y) >= 1)
      )
        actions.current?.close();
    };
    document.addEventListener("scroll", closeOnScroll, {
      capture: true,
      passive: true,
    });
    return () => document.removeEventListener("scroll", closeOnScroll, true);
  }, []);
  // Base UI mounts its dismissal handlers with the popup. Before then the
  // pending preview gets first chance at Escape, ahead of its enclosing pane.
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    if (!pending || !trigger) return;
    // A background recheck can take an open card back to pending. Return
    // focus before its destination unmounts, only if it still owns focus.
    if (popupRef.current?.contains(document.activeElement))
      trigger.focus({ preventScroll: true });
    const dismiss = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.shiftKey ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        behindActiveOverlay(trigger)
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      actions.current?.close();
    };
    if (pending !== "rest") document.addEventListener("keydown", dismiss, true);
    if (pending === "rest")
      triggerPlace.current = trigger.getBoundingClientRect();
    const stopScroll = pending !== "focus" && observeScroll(true);
    return () => {
      document.removeEventListener("keydown", dismiss, true);
      if (stopScroll) stopScroll();
    };
  }, [pending, observeScroll]);
  const promote = useCallback(
    (positioner: HTMLDivElement) => {
      // Join the top layer after the hovered row's floating actions, but not
      // above an unrelated interactive overlay. The portal is never inside one.
      // Base UI still owns placement, timing, focus and unmounting.
      const update = () => {
        const trigger = triggerRef.current;
        if (trigger && behindActiveOverlay(trigger)) positioner.hidePopover?.();
        else if (
          rejoin.current &&
          popupRef.current?.hasAttribute("data-open")
        ) {
          // The reopening has committed, with any row actions that the same
          // pointer move showed again. Join again, after them. A manual
          // popover keeps focus through this.
          rejoin.current = false;
          positioner.hidePopover?.();
          positioner.showPopover?.();
        } else positioner.showPopover?.();
      };
      update();
      const stopObserving = observeOverlays(update);
      const stopScroll = observeScroll(false);
      // While hit-testing is suppressed, the trigger cannot hear the pointer
      // leave. Close a held preview once the pointer is off both surfaces.
      const trackPointer = (event: PointerEvent) => {
        pointer.current = {
          x: event.clientX,
          y: event.clientY,
          time: event.timeStamp,
        };
        const trigger = triggerRef.current;
        if (
          heldLeave.current &&
          trigger &&
          !isOver(trigger, event.clientX, event.clientY) &&
          !(event.target instanceof Node && positioner.contains(event.target))
        ) {
          heldLeave.current = false;
          actions.current?.close();
        }
      };
      document.addEventListener("pointermove", trackPointer, {
        capture: true,
        passive: true,
      });
      return () => {
        stopObserving();
        heldLeave.current = false;
        pointer.current = null;
        stopScroll();
        document.removeEventListener("pointermove", trackPointer, true);
      };
    },
    [observeScroll],
  );
  const focusedTrigger = useRef<HTMLElement | null>(null);
  const closingPopup = useRef<HTMLDivElement | null>(null);
  const restoreFocus = () => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    // Pointer entry may never focus a child of a non-focusable trigger wrapper.
    const candidates = [
      focusedTrigger.current,
      trigger,
      ...trigger.querySelectorAll<HTMLElement>(
        "button, a[href], input, select, textarea, [tabindex]",
      ),
    ];
    for (const candidate of candidates) {
      if (!candidate || !trigger.contains(candidate)) continue;
      candidate.focus();
      if (document.activeElement === candidate) return;
    }
  };
  return (
    <BasePreviewCard.Root
      open={open}
      actionsRef={actions}
      onOpenChange={(next, details) => {
        if (pointerActions && next && details.reason === "trigger-focus") {
          details.cancel();
          return;
        }
        // Scrolling can briefly stop the trigger from hit-testing under a
        // still pointer: the virtualized timeline sets pointer-events: none
        // while it scrolls. WebKit then reports a mouseleave that the
        // pointer never made. Keep the preview while the pointer is still
        // on the trigger, as Base UI once did for Safari (mui/base-ui#869).
        const event = details.event;
        const trigger = triggerRef.current;
        const last = pointer.current;
        const point =
          last && event && last.time >= event.timeStamp
            ? last
            : event instanceof MouseEvent
              ? { x: event.clientX, y: event.clientY }
              : null;
        heldLeave.current =
          !next &&
          details.reason === "trigger-hover" &&
          event?.type === "mouseleave" &&
          !!trigger &&
          !!point &&
          isOver(trigger, point.x, point.y);
        if (heldLeave.current) {
          details.cancel();
          return;
        }
        onOpenChange?.(next, details);
        if (details.isCanceled) return;
        triggerPlace.current = next
          ? (triggerRef.current?.getBoundingClientRect() ?? null)
          : null;
        closingPopup.current =
          !next &&
          details.reason === "escape-key" &&
          popupRef.current?.contains(document.activeElement)
            ? popupRef.current
            : null;
        rejoin.current =
          next && !!popupRef.current?.hasAttribute("data-closed");
      }}
      onOpenChangeComplete={(next) => {
        if (next) return;
        // Retain the closing element through unmount, as finalFocus.ts does.
        // Escape grants return-focus ownership only until the user moves it.
        const popup = closingPopup.current;
        closingPopup.current = null;
        const active = popup?.ownerDocument.activeElement ?? null;
        if (
          popup &&
          (active === popup.ownerDocument.body || popup.contains(active))
        )
          restoreFocus();
      }}
    >
      <BasePreviewCard.Trigger
        render={trigger}
        {...hoverOpenTiming[intent]}
        {...(warm && { delay: 0 })}
        ref={rememberTrigger}
        // Base UI marks every open popup's trigger data-popup-open; this tells
        // a preview's trigger apart.
        data-preview-card-trigger=""
        onMouseEnter={() => {
          heldLeave.current = false;
        }}
        onFocus={(event) => {
          focusedTrigger.current = event.target as HTMLElement;
        }}
        onKeyDown={(event) => {
          if (
            (link || actionRef) &&
            event.key === "Tab" &&
            !event.shiftKey &&
            popupRef.current?.hasAttribute("data-open") &&
            !popupRef.current.closest("[data-anchor-hidden]")
          ) {
            event.preventDefault();
            (actionRef
              ? (popupRef.current.querySelector<HTMLElement>(
                  focusableActions,
                ) ?? actionRef.current)
              : popupRef.current
            )?.focus();
          }
        }}
      />
      <BasePreviewCard.Portal>
        <PreviewCardPositioner
          triggerRef={triggerRef}
          side={side}
          // Keep supplemental controls reachable when no side has enough room.
          sticky={sticky}
          anchor={anchor}
          align={align}
          sideOffset={sideOffset}
          positionMethod="fixed"
          popover="manual"
          ref={promote}
          className="buzz-preview-card-positioner"
        >
          <BasePreviewCard.Popup
            id={id}
            data-buzz-ui=""
            ref={popupRef}
            onKeyDown={(event) => {
              if ((link || actionRef) && event.key === "Tab") {
                if (actionRef) {
                  const buttons = Array.from(
                    event.currentTarget.querySelectorAll<HTMLElement>(
                      focusableActions,
                    ),
                  );
                  const boundary = event.shiftKey ? buttons[0] : buttons.at(-1);
                  if (document.activeElement !== boundary) return;
                }
                // The portal is at the end of the document. Resume from its
                // trigger so Tab order follows the link's position in prose.
                restoreFocus();
                if (event.shiftKey) event.preventDefault();
              }
            }}
            className={["buzz-preview-card", className]
              .filter(Boolean)
              .join(" ")}
            render={link}
            role={
              link
                ? "link"
                : actionRef
                  ? "dialog"
                  : pointerActions
                    ? "group"
                    : "tooltip"
            }
            aria-modal={actionRef ? false : undefined}
            data-interactive={actionRef || pointerActions ? "" : undefined}
            tabIndex={link ? 0 : undefined}
            data-destination={link ? "" : undefined}
            data-tone={tone === "inverse" ? tone : undefined}
            aria-label={label}
          >
            {children}
          </BasePreviewCard.Popup>
        </PreviewCardPositioner>
      </BasePreviewCard.Portal>
    </BasePreviewCard.Root>
  );
}
/** Mounted only inside Portal while open or exiting so closed triggers avoid
 * DOM walks while the first open frame still receives its pane boundary. */
function PreviewCardPositioner({
  triggerRef,
  ...props
}: Omit<BasePreviewCard.Positioner.Props, "collisionBoundary"> & {
  triggerRef: RefObject<HTMLAnchorElement | null>;
}) {
  const boundary =
    triggerRef.current?.closest<HTMLElement>("[data-overlay-boundary]") ??
    undefined;
  return <BasePreviewCard.Positioner {...props} collisionBoundary={boundary} />;
}

export const plugin = pluginProps<PreviewCardProps>()({
  trigger: anchor,
  children: node,
  side: oneOf("top", "right", "bottom", "left").or("bottom"),
  align: oneOf("start", "center", "end").or("start"),
  "aria-label": str,
});
