import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import {
  cloneElement,
  useCallback,
  useId,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type AriaAttributes,
  type ReactElement,
  type ReactNode,
  type ComponentProps,
} from "react";
import {
  DOCK_LABEL_REST_MS,
  FAMILIAR_HINT_REST_MS,
  HELPFUL_HINT_REST_MS,
} from "./hoverIntent";
import { anchor, node, oneOf, pluginProps } from "../plugin-props";

/** DESIGN.md "Hover timing": how long a hint waits for a resting pointer. */
export type HintTiming = "helpful" | "familiar" | "dock";

/** Widgets whose items share one roving focus. */
const COMPOSITE_WIDGETS =
  '[role="tablist"], [role="toolbar"], [role="menubar"], [role="radiogroup"]';

const promote = (positioner: HTMLDivElement | null) => {
  positioner?.showPopover?.();
};

/** Whether a filtered surface, such as a blurred sheet, holds the element.
 * WebKit makes one the containing block of fixed descendants while the
 * positioning library assumes it doesn't, so a fixed hint there lands off its
 * trigger. */
function insideFilter(element: Element | null) {
  for (let node = element; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (
      (style.backdropFilter && style.backdropFilter !== "none") ||
      (style.filter && style.filter !== "none")
    )
      return true;
  }
  return false;
}

/** Hints in one provider open instantly while a neighbor is showing. */
export function TooltipProvider({ children }: { children: ReactNode }) {
  return <BaseTooltip.Provider>{children}</BaseTooltip.Provider>;
}

/** A short supplementary hint. The trigger still owns its accessible name. */
export function Tooltip({
  children,
  content,
  hint = "helpful",
  closeOnClick = true,
  disableHoverablePopup = false,
  side = "top",
  follow = "trigger",
  open: controlledOpen,
  onOpenChange,
}: {
  children: ReactElement<
    Pick<
      AriaAttributes,
      "aria-describedby" | "aria-expanded" | "aria-haspopup"
    > & {
      "data-accent"?: string;
      "data-color-mode"?: string;
    }
  >;
  content: ReactNode;
  hint?: HintTiming | undefined;
  closeOnClick?: boolean;
  disableHoverablePopup?: boolean;
  side?: "top" | "right" | "bottom";
  /** Attach a non-interactive hint below/right of the native pointer. */
  follow?: "trigger" | "pointer";
  /** Action feedback may open a hint after an asynchronous result. */
  open?: boolean;
  onOpenChange?(open: boolean): void;
}) {
  const id = useId();
  const triggerRef = useRef<HTMLElement | null>(null);
  const attachTrigger = useCallback((element: HTMLElement | null) => {
    triggerRef.current = element;
  }, []);
  const [localOpen, setLocalOpen] = useState(false);
  const pressed = useRef(false);
  const cleanupKeydown = useRef<(() => void) | undefined>(undefined);
  // Focus returning to a pressed trigger, such as when its menu closes, is not
  // a request for the hint. Base UI blocks this only once the hint has opened,
  // which a resting hover may not have done yet. Tabbing ends the press, and so
  // does a key on another item of the trigger's composite widget, such as an
  // arrow key moving a dock's roving focus onto it. Keys inside the trigger's
  // own menu are outside that widget, so menu return stays quiet.
  useEffect(() => () => cleanupKeydown.current?.(), []);
  const handlePointerDown = () => {
    pressed.current = true;
    cleanupKeydown.current?.();
    const trigger = triggerRef.current;
    if (!trigger) return;
    const win = trigger.ownerDocument.defaultView ?? window;
    const composite = trigger.closest(COMPOSITE_WIDGETS);
    const release = (event: KeyboardEvent) => {
      const target = event.target;
      const fromSibling =
        !!composite &&
        target instanceof Node &&
        target !== trigger &&
        composite.contains(target);
      if (event.key !== "Tab" && !fromSibling) return;
      pressed.current = false;
      cleanupKeydown.current?.();
      cleanupKeydown.current = undefined;
    };
    win.addEventListener("keydown", release, true);
    cleanupKeydown.current = () =>
      win.removeEventListener("keydown", release, true);
  };
  const open = controlledOpen ?? localOpen;
  const [portalMounted, setPortalMounted] = useState(open);
  if (open && !portalMounted) setPortalMounted(true);
  // A trigger whose popup is open, such as a menu or picker, hides its hint
  // under that popup. A disclosure, such as a sidebar or pane toggle, keeps
  // its hint while what it shows is open: its next press closes it.
  const popup = children.props["aria-haspopup"];
  const expanded =
    (children.props["aria-expanded"] === true ||
      children.props["aria-expanded"] === "true") &&
    popup !== undefined &&
    popup !== false &&
    popup !== "false";
  const describedBy =
    [children.props["aria-describedby"], open && !expanded ? id : undefined]
      .filter(Boolean)
      .join(" ") || undefined;
  // A native top-layer surface, such as a preview card, paints above any
  // z-index. A hint inside one joins the top layer after it. Only query DOM
  // ancestors while the portal is mounted so closed buttons pay zero DOM walks
  // and exiting hints keep popover="manual" and collisionBoundary through fade.
  const trigger = portalMounted ? triggerRef.current : null;
  const [, syncInitialOpen] = useState(0);
  useLayoutEffect(() => {
    if (portalMounted && !trigger && triggerRef.current)
      syncInitialOpen((n) => n + 1);
  }, [portalMounted, trigger]);
  const topLayer = !!trigger?.closest(":popover-open");
  // A hint portaled into a filtered surface, such as a layer over a thread,
  // positions within it instead.
  const [contained, setContained] = useState(false);
  const positioned = useCallback(
    (positioner: HTMLDivElement | null) => {
      if (topLayer) promote(positioner);
      if (positioner) setContained(insideFilter(positioner.parentElement));
    },
    [topLayer],
  );
  return (
    <BaseTooltip.Root
      open={open}
      onOpenChange={(next, details) => {
        if (next && details.reason === "trigger-focus" && pressed.current) {
          details.cancel();
          return;
        }
        setLocalOpen(next);
        onOpenChange?.(next);
      }}
      onOpenChangeComplete={(next) => {
        if (!next) setPortalMounted(false);
      }}
      disabled={expanded}
      disableHoverablePopup={follow === "pointer" || disableHoverablePopup}
      trackCursorAxis={follow === "pointer" ? "both" : "none"}
    >
      <BaseTooltip.Trigger
        ref={attachTrigger}
        onPointerDown={handlePointerDown}
        delay={
          hint === "dock"
            ? DOCK_LABEL_REST_MS
            : hint === "familiar"
              ? FAMILIAR_HINT_REST_MS
              : HELPFUL_HINT_REST_MS
        }
        closeOnClick={closeOnClick}
        // Base UI merges render-element props last. Put the combined link on
        // that element so its original description cannot replace the hint.
        render={cloneElement(children, { "aria-describedby": describedBy })}
      />
      {portalMounted && (
        <BaseTooltip.Portal>
          <BaseTooltip.Positioner
            popover={topLayer ? "manual" : undefined}
            ref={positioned}
            // A host can keep hints inside its pane, including when a sibling
            // pane contains native content above the document's paint layer.
            collisionBoundary={
              trigger?.closest<HTMLElement>("[data-overlay-boundary]") ??
              undefined
            }
            side={follow === "pointer" ? "bottom" : side}
            align={follow === "pointer" ? "start" : "center"}
            // Clear the physical pointer silhouette; these offsets are not layout spacing.
            sideOffset={follow === "pointer" ? 18 : 4}
            alignOffset={follow === "pointer" ? 10 : 0}
            // Fixed hints never add page scroll width, even while WebKit keeps
            // one open across a resize.
            positionMethod={contained ? "absolute" : "fixed"}
            className="buzz-tooltip-positioner"
          >
            <BaseTooltip.Popup
              role="tooltip"
              id={id}
              data-buzz-ui=""
              data-accent={children.props["data-accent"]}
              data-color-mode={children.props["data-color-mode"]}
              className="buzz-tooltip"
              data-follow={follow}
              data-hint={hint}
            >
              {content}
            </BaseTooltip.Popup>
          </BaseTooltip.Positioner>
        </BaseTooltip.Portal>
      )}
    </BaseTooltip.Root>
  );
}

export const plugin = pluginProps<ComponentProps<typeof Tooltip>>()({
  children: anchor,
  content: node,
  hint: oneOf("helpful", "familiar").or("helpful"),
  side: oneOf("top", "right", "bottom").or("top"),
});
