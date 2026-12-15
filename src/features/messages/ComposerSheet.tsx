import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  type UIEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { SidebarRightIcon, XIcon } from "../../shared/design-system/icons";
import { behindModal } from "../../shared/design-system/overlayLayer";
import { DialogBarMaterial } from "../../shared/design-system/ui/DialogBarMaterial";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { TypingDots } from "../../shared/design-system/ui/TypingDots";
import { useFinalFocusUnlessMoved } from "../../shared/design-system/ui/finalFocus";
import { PanelHeadingContext } from "../panels/PanelHeading";
import {
  detailsSheetOverlap,
  type ComposerOverlayHost,
} from "./composer-overlay";
import {
  type InlineThreadIntroStep,
  IntroSpotlight,
} from "./InlineThreadIntro";
import styles from "./ComposerSheet.module.css";
import { type SheetReveal, SheetRevealContext } from "./sheet-reveal";
import messageStyles from "./Messages.module.css";

/** Where the sheet's top may reach, measured where container units can't
 * say: the dock's bottom, and the top edge of the view it reads over, in the
 * window. A top-level view's edge is its pane's, and the sheet stays 8rem
 * below the window's top; a view inside another sheet is that sheet's
 * padding box. CSS turns these into the sheet's maximum height. The dock's
 * height is the composer's, which the sheet folds into. */
function dockGeometry(dock: HTMLElement): CSSProperties {
  const box = dock.getBoundingClientRect();
  const outer = dock.parentElement?.closest<HTMLElement>(
    "[data-details-sheet-surface]",
  );
  const outerBox = outer?.getBoundingClientRect();
  // An entering parent sheet can be scaled. Measure a stacked sheet in its
  // parent's layout coordinates so it keeps its height after the entrance.
  const scale = (outerBox?.height ?? 0) / (outer?.offsetHeight || 1) || 1;
  const dockBottom = outerBox
    ? (box.bottom - outerBox.top) / scale
    : box.bottom;
  const viewTop =
    outer?.clientTop ??
    (dock.parentElement ?? dock).getBoundingClientRect().top;
  return {
    "--composer-height": `${box.height / scale}px`,
    "--dock-bottom": `${dockBottom}px`,
    "--view-top": `${viewTop}px`,
  } as CSSProperties;
}

/** The top-level scrim dims the conversation's panel, which is not the
 * dock's containing block, so it is placed in the window: over the panel's
 * outer surface, clipped to the panel's own region. Joined panels share
 * their shell's rounded shape; their inner panels have no radius. A scrim
 * inside another sheet is placed by CSS. */
function scrimGeometry(dock: HTMLElement): CSSProperties {
  const pane = dock.parentElement ?? dock;
  const surface =
    pane.closest<HTMLElement>("[data-buzz-surface][data-joined]") ??
    pane.closest<HTMLElement>("[data-buzz-surface]") ??
    pane;
  const box = surface.getBoundingClientRect();
  const style = getComputedStyle(surface);
  const clip = (
    pane.closest<HTMLElement>("[data-overlay-boundary]") ?? pane
  ).getBoundingClientRect();
  // A region edge at the surface's border extends through that border.
  const inset = (distance: number, border: string) =>
    distance <= Number.parseFloat(border) ? 0 : distance;
  return {
    "--scrim-top": `${box.top}px`,
    "--scrim-left": `${box.left}px`,
    "--scrim-width": `${box.width}px`,
    "--scrim-height": `${box.height}px`,
    "--scrim-radius": style.borderRadius,
    "--scrim-inset": [
      inset(clip.top - box.top, style.borderTopWidth),
      inset(box.right - clip.right, style.borderRightWidth),
      inset(box.bottom - clip.bottom, style.borderBottomWidth),
      inset(clip.left - box.left, style.borderLeftWidth),
    ]
      .map((value) => `${value}px`)
      .join(" "),
  } as CSSProperties;
}

/** Follows the dock while the sheet is mounted: the composer grows as a reply
 * is typed, and the pane resizes with the window and its splits. */
function useDockGeometry(dock: HTMLElement, mounted: boolean) {
  const measure = () => ({
    sheet: dockGeometry(dock),
    scrim: dock.parentElement?.closest("[data-details-sheet-surface]")
      ? {}
      : scrimGeometry(dock),
  });
  const [style, setStyle] = useState(measure);
  // biome-ignore lint/correctness/useExhaustiveDependencies: measure reads only the dock.
  useLayoutEffect(() => {
    if (!mounted) return;
    const update = () => setStyle(measure());
    update();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(update);
    observer?.observe(dock);
    if (dock.parentElement) observer?.observe(dock.parentElement);
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [dock, mounted]);
  return style;
}

/** A layer over another sheet's composer grows that sheet to fit it: while
 * open, details publish the height their content needs, whatever height they
 * fill now, to the sheet beneath; a panel asks for the full height. */
function useStackedHeight(
  popup: HTMLElement | null,
  dock: HTMLElement,
  enabled: boolean,
  full: boolean,
) {
  useLayoutEffect(() => {
    const beneath = dock.parentElement?.closest<HTMLElement>(
      "[data-details-sheet-surface]",
    );
    const body = popup?.querySelector<HTMLElement>("[data-sheet-body]");
    const content = body?.parentElement;
    const header = content?.firstElementChild;
    if (
      !enabled ||
      !popup ||
      !beneath ||
      !body ||
      !content ||
      !(header instanceof HTMLElement)
    )
      return;
    // Details fill the height they are given; their content needs the header,
    // the whole body, and what lies outside the content: the composer's space.
    const update = () =>
      beneath.style.setProperty(
        "--layer-height",
        full
          ? "var(--sheet-max-height)"
          : `${popup.offsetHeight - content.offsetHeight + header.offsetHeight + body.scrollHeight}px`,
      );
    update();
    const observer =
      full || typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(update);
    observer?.observe(popup);
    if (body.firstElementChild) observer?.observe(body.firstElementChild);
    return () => {
      observer?.disconnect();
      beneath.style.removeProperty("--layer-height");
    };
  }, [popup, dock, enabled, full]);
}

const immediate = () =>
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ||
  document.documentElement.hasAttribute("data-keyboard-navigation");

/** Motion tokens, read where the sheet paints so scaled themes agree. */
function token(element: Element, name: string, fallback: string) {
  return getComputedStyle(element).getPropertyValue(name).trim() || fallback;
}
const milliseconds = (value: string) =>
  value.endsWith("ms")
    ? Number.parseFloat(value)
    : Number.parseFloat(value) * 1000;

/** The quick open's handoff. The view's composer stays where it
 * is, drawn over the sheet, while its placeholder turns into the thread's in
 * place. The thread stays hidden and inert while it reads and positions its
 * rows. As soon as it is ready, its reply box replaces the view's composer
 * and can take focus, even during the sheet's entrance. */
function useQuickHandoff(
  sheet: HTMLElement | null,
  source: HTMLElement,
  enabled: boolean,
  placeholder: string | undefined,
  onReveal: (() => void) | undefined,
) {
  const revealed = useRef(onReveal);
  revealed.current = onReveal;
  const [handoff] = useState(() => {
    const state = {
      ready: false,
      drawn: false,
      placeholder: undefined as string | undefined,
      // Set while a sheet is handed off to; until then reports only record.
      draw: undefined as (() => void) | undefined,
      name: undefined as ((text: string) => void) | undefined,
    };
    const settle = () => {
      if (state.drawn || !state.ready || !state.draw) return;
      state.drawn = true;
      state.draw();
      revealed.current?.();
    };
    const reveal: SheetReveal = {
      ready() {
        state.ready = true;
        settle();
      },
      placeholder(text) {
        state.placeholder = text;
        state.name?.(text);
      },
    };
    return { state, settle, reveal };
  });
  useLayoutEffect(() => {
    if (!sheet || !enabled) return;
    const { state } = handoff;
    const body = sheet.querySelector<HTMLElement>("[data-sheet-body]");
    // One frame: the rows and reply box show, the view's composer hides.
    const draw = () => {
      sheet.dataset.revealed = "";
      if (body) body.inert = false;
      source.dataset.composerCovered = "";
      delete source.dataset.composerAbove;
    };
    const name = (text: string) => {
      source.style.setProperty("--thread-placeholder", JSON.stringify(text));
      source.dataset.threadPlaceholder = "";
    };
    if (state.drawn) draw();
    else {
      if (body) body.inert = true;
      source.dataset.composerAbove = "";
      const text = state.placeholder ?? placeholder;
      if (text) name(text);
      state.name = name;
      state.draw = draw;
      handoff.settle();
    }
    return () => {
      state.draw = undefined;
      state.name = undefined;
      if (body) body.inert = false;
      delete source.dataset.composerAbove;
      delete source.dataset.composerCovered;
      delete source.dataset.threadPlaceholder;
      source.style.removeProperty("--thread-placeholder");
    };
  }, [handoff, sheet, source, enabled, placeholder]);
  return handoff;
}

const sheetRest = {
  transform: "scale(1)",
  opacity: 1,
};

/** Opens from the composer's edge and folds back into it on close. Base UI
 * owns the unmount timing. */
function useGrowth() {
  const last = useRef<{
    open: boolean;
    animation?: Animation;
  }>(undefined);
  return (element: HTMLElement, open: boolean, mounting = false) => {
    if (mounting) last.current = undefined;
    const previous = last.current;
    if (previous?.open === open) return;
    const { clipPath, borderRadius, transform, opacity } =
      getComputedStyle(element);
    previous?.animation?.cancel();
    last.current = { open };
    if (typeof element.animate !== "function" || immediate()) return;
    const easing = token(
      element,
      "--easing-enter",
      "cubic-bezier(0.23, 1, 0.32, 1)",
    );
    const expanded = `inset(0px round ${borderRadius})`;
    if (open) {
      const reversing = clipPath !== "none";
      // Give tall sheets the same short travel without over-shrinking small ones.
      const scale = Math.max(0.95, 1 - 32 / (element.offsetHeight || 1));
      last.current.animation = element.animate(
        reversing
          ? [
              { ...sheetRest, clipPath },
              { ...sheetRest, clipPath: expanded },
            ]
          : [{ transform: `scale(${scale})`, opacity: 0.86 }, sheetRest],
        {
          duration: 260,
          // Carry the opening past its resting scale before settling back.
          easing: reversing ? easing : "cubic-bezier(0.23, 1, 0.32, 1.1)",
        },
      );
      return;
    }
    const height = token(element, "--composer-height", "0px");
    const gap = token(element, "--sheet-gap", "8px");
    const radius = token(element, "--composer-radius", borderRadius);
    const folded = `inset(max(0px, calc(100% - ${height} - ${gap})) ${gap} ${gap} round ${radius})`;
    last.current.animation = element.animate(
      [
        {
          transform,
          opacity,
          clipPath: clipPath === "none" ? expanded : clipPath,
        },
        { ...sheetRest, clipPath: folded },
      ],
      {
        duration: milliseconds(token(element, "--duration-fast", "120ms")),
        easing,
        fill: "forwards",
      },
    );
  };
}

/** Crossfades the view's own composer into the sheet's, in place, without
 * moving focus or draft ownership. A close that interrupts the opening
 * reverses from the painted opacity rather than jumping. */
function useComposerHandoff(
  sheet: HTMLElement | null,
  source: HTMLElement,
  open: boolean,
  enabled: boolean,
) {
  const interrupted = useRef<{
    target: HTMLElement;
    opacity: string;
    sourceOpacity: string;
  } | null>(null);
  useLayoutEffect(() => {
    if (!sheet || !enabled) return;
    let animations: Animation[] = [];
    let started = false;
    let editor: HTMLElement | null = null;
    const start = () => {
      const target = sheet.querySelector<HTMLElement>(
        "[data-message-composer]",
      );
      if (!target || started) return;
      started = true;
      editor = target;
      if (immediate() || typeof target.animate !== "function") {
        if (open) source.dataset.composerCovered = "";
        return;
      }
      const options: KeyframeAnimationOptions = {
        duration: milliseconds(
          token(sheet, open ? "--duration-settle" : "--duration-fast", "220ms"),
        ),
        easing: token(
          sheet,
          "--easing-enter",
          "cubic-bezier(0.23, 1, 0.32, 1)",
        ),
        fill: "both",
      };
      const prior =
        interrupted.current?.target === target ? interrupted.current : null;
      interrupted.current = null;
      const incoming = target.animate(
        [
          { opacity: prior?.opacity ?? (open ? 0 : 1) },
          { opacity: open ? 1 : 0 },
        ],
        options,
      );
      const outgoing = source.animate(
        [
          { opacity: prior?.sourceOpacity ?? (open ? 1 : 0) },
          { opacity: open ? 0 : 1 },
        ],
        options,
      );
      animations = [incoming, outgoing];
      incoming.onfinish = () => {
        if (!open) return;
        source.dataset.composerCovered = "";
        for (const animation of animations) animation.cancel();
      };
    };
    start();
    // A thread's reply box, or media's comment box, arrives after its verified
    // root, independently of the sheet's render.
    const observer = new MutationObserver(start);
    if (!started) observer.observe(sheet, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      interrupted.current =
        editor && animations.some((item) => item.playState === "running")
          ? {
              target: editor,
              opacity: getComputedStyle(editor).opacity,
              sourceOpacity: getComputedStyle(source).opacity,
            }
          : null;
      for (const animation of animations) animation.cancel();
      delete source.dataset.composerCovered;
    };
  }, [sheet, source, open, enabled]);
}

/** The header every sheet shares: its title, with what leads it and its
 * description, and its actions before Close. */
function SheetHeader({
  title,
  description,
  leading,
  closeLabel,
  headerActions,
  material,
  onMoveToTab,
  spotlight,
  onSpotlightAnchor,
  covered = false,
}: {
  title: ReactNode;
  description?: ReactNode;
  leading?: ReactNode;
  closeLabel: string;
  headerActions?: ReactNode;
  /** The progressive material behind it, for a reader that runs beneath. */
  material: boolean;
  onMoveToTab?: (() => void) | undefined;
  spotlight?: InlineThreadIntroStep | undefined;
  onSpotlightAnchor?: ((element: HTMLElement | null) => void) | undefined;
  /** A layer covers it: its controls leave the focus order as well as the
   * pointer's reach, so a hidden Close can't dismiss both. */
  covered?: boolean | undefined;
}) {
  return (
    <header className={`buzz-dialog-header ${styles.header}`} inert={covered}>
      {material && <DialogBarMaterial className={styles.headerMaterial} />}
      <div className={styles.byline}>
        {leading}
        <BaseDialog.Title
          className={`text-label ${styles.name}`}
          data-spotlight={spotlight === 1 || undefined}
        >
          {spotlight === undefined ? (
            title
          ) : (
            <IntroSpotlight
              shape="pill"
              active={spotlight === 1}
              anchorRef={onSpotlightAnchor}
            >
              {title}
            </IntroSpotlight>
          )}
        </BaseDialog.Title>
        {description && (
          <BaseDialog.Description
            className={`buzz-dialog-description ${styles.time}`}
          >
            {description}
          </BaseDialog.Description>
        )}
      </div>
      <div className="buzz-dialog-header-actions">
        {headerActions}
        {onMoveToTab && (
          <IntroSpotlight
            shape="ring"
            active={spotlight === 2}
            anchorRef={onSpotlightAnchor}
          >
            <IconButton
              aria-label="Move to side panel"
              // An intro step names it while it points here.
              title={spotlight === undefined ? "Move to side panel" : undefined}
              variant="glass"
              shape="round"
              size="compact"
              icon={<SidebarRightIcon size={16} aria-hidden="true" />}
              onClick={onMoveToTab}
            />
          </IntroSpotlight>
        )}
        <BaseDialog.Close
          render={
            <IconButton
              aria-label={closeLabel}
              title={closeLabel}
              variant="glass"
              shape="round"
              size="compact"
              icon={<XIcon size={16} aria-hidden="true" />}
            />
          }
        />
      </div>
    </header>
  );
}

/** What a press in the history uses, which keeps the sheet open. */
const pressControl =
  "[data-details-sheet-surface], a[href], button, input, select, textarea, label, summary, [contenteditable]:not([contenteditable=false]), [role=button], [role=link], [role=menuitem], [role=checkbox], [role=switch], [role=tab], [role=option], [role=slider]";

/** A scrim that dims the history keeps the wheel from scrolling it. The
 * browser can route a wheel to the scroller beneath a fixed layer by its
 * composited layers, as Chromium on Linux does, so the scrim cancels it. */
function useScrimHoldsWheel(scrim: HTMLElement | null, enabled: boolean) {
  useEffect(() => {
    if (!scrim || !enabled) return;
    const hold = (event: WheelEvent) => event.preventDefault();
    scrim.addEventListener("wheel", hold, { passive: false });
    return () => scrim.removeEventListener("wheel", hold);
  }, [scrim, enabled]);
}

/** A press on a scroller's own scrollbar, as a drag that scrolls it starts. */
function onScrollbar(event: Event | undefined, target: Element) {
  if (
    !(event instanceof MouseEvent) ||
    !(target instanceof HTMLElement) ||
    !target.clientWidth ||
    !target.clientHeight
  )
    return false;
  const box = target.getBoundingClientRect();
  return (
    event.clientX >= box.left + target.clientLeft + target.clientWidth ||
    event.clientY >= box.top + target.clientTop + target.clientHeight
  );
}

/** A scrim can dismiss the sheet or a sheet stacked above it. When the scrim
 * lets input reach the history, a press anywhere it dims dismisses too, as the
 * scrim did: anywhere in the pane outside the composer's dock, except on a
 * control, or at the end of a drag, which selects text or scrolls. */
function pressedAroundSheet(
  event: Event | undefined,
  popup: HTMLElement | null,
  scrollBehind: HTMLElement | undefined,
  pressStart: { x: number; y: number } | undefined,
) {
  const target = event?.target;
  if (!(target instanceof Element) || !popup) return false;
  if (target.hasAttribute("data-sheet-scrim"))
    return !!target.parentElement?.contains(popup);
  if (!scrollBehind || event?.type === "touchmove") return false;
  const pane = popup.closest("[data-overlay-boundary]");
  const dragged =
    event instanceof MouseEvent &&
    !!pressStart &&
    Math.hypot(event.clientX - pressStart.x, event.clientY - pressStart.y) > 4;
  return (
    !dragged &&
    !!pane &&
    !onScrollbar(event, target) &&
    target.closest("[data-overlay-boundary]") === pane &&
    !scrollBehind.contains(target) &&
    !target.closest(pressControl)
  );
}

/** The dialog every sheet is: non-modal, so the rest of the app stays
 * interactive. Moving focus keeps it open, and Escape leaves it to a modal
 * over it, such as media. Once closed, focus returns to what opened it. */
function SheetRoot({
  open,
  onOpenChange,
  onClosed,
  finalFocus,
  popup,
  scrollBehind,
  children,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  onClosed(): void;
  finalFocus?: RefObject<HTMLElement | null> | undefined;
  popup: RefObject<HTMLElement | null>;
  /** The dock of a sheet whose history scrolls behind it. */
  scrollBehind: HTMLElement | undefined;
  children: ReactNode;
}) {
  // Where the latest press went down, to tell a click from a drag.
  const pressStart = useRef<{ x: number; y: number }>(undefined);
  useEffect(() => {
    if (!open || !scrollBehind) return;
    const doc = scrollBehind.ownerDocument;
    const press = (event: PointerEvent) => {
      pressStart.current = { x: event.clientX, y: event.clientY };
    };
    doc.addEventListener("pointerdown", press, true);
    return () => {
      doc.removeEventListener("pointerdown", press, true);
      pressStart.current = undefined;
    };
  }, [open, scrollBehind]);
  return (
    <BaseDialog.Root
      open={open}
      modal={false}
      onOpenChange={(next, details) => {
        if (
          !next &&
          (details.reason === "focus-out" ||
            (details.reason === "outside-press" &&
              !pressedAroundSheet(
                details.event,
                popup.current,
                scrollBehind,
                pressStart.current,
              )) ||
            (details.reason === "escape-key" && behindModal(popup.current)))
        ) {
          details.cancel();
          // The modal over the sheet owns Escape; let it reach that modal.
          if (details.reason === "escape-key") details.allowPropagation();
          return;
        }
        onOpenChange(next);
      }}
      onOpenChangeComplete={(next) => {
        if (next) return;
        onClosed();
        const active = document.activeElement;
        if (active === document.body || popup.current?.contains(active))
          finalFocus?.current?.focus({ preventScroll: true });
      }}
    >
      {children}
    </BaseDialog.Root>
  );
}

/** A dialog that rises out of its view's composer, drawn in the composer's
 * dock and placed around it, which stays in place below it so a reply can be
 * written while reading. A thread brings its own reply box, which takes the
 * composer's place; a panel covers the composer at full height. */
export function ComposerSheet({
  open,
  onOpenChange,
  host,
  title,
  description,
  leading,
  closeLabel = "Close",
  finalFocus,
  children,
  containsComposer = false,
  readerKey,
  openingTrigger,
  readerOnly = false,
  scrollBehind = false,
  tall = false,
  list = false,
  leavesFocus,
  onClosed,
  onMoveToTab,
  spotlight,
  onSpotlightAnchor,
  quick,
}: {
  /** A thread's quick open, and the placeholder its reply box will
   * show, which the view's composer turns into in place. */
  quick?:
    | { placeholder?: string | undefined; onReveal?: () => void }
    | undefined;
  open: boolean;
  onOpenChange(open: boolean): void;
  host: ComposerOverlayHost;
  title: ReactNode;
  description?: ReactNode;
  /** Shown before the title, such as its author's avatar. */
  leading?: ReactNode;
  closeLabel?: string;
  finalFocus?: RefObject<HTMLElement | null> | undefined;
  children: ReactNode;
  /** A thread supplies its own reply box in place of the view's composer. */
  containsComposer?: boolean;
  /** Replaces the panel reader while keeping the sheet in place. */
  readerKey?: string | undefined;
  /** The control that opened this reader, if it still holds focus. */
  openingTrigger?: HTMLElement | null | undefined;
  /** A panel: it takes the full height and covers the composer, which it
   * leaves untouched underneath. */
  readerOnly?: boolean;
  /** The exposed conversation history can be scrolled with this sheet open. */
  scrollBehind?: boolean;
  /** A layer sits over it: it grows to fit that layer and its covered header
   * is inert, then settles back to its content after. */
  tall?: boolean;
  /** A short list of rows: the sheet hugs it, even over a thread instead of
   * covering it, and the rows' text lines up with the title while their
   * hover backgrounds reach past it. */
  list?: boolean;
  /** True when the close at hand leaves focus where it is, because whoever
   * closed it moves focus itself. */
  leavesFocus?: (() => boolean) | undefined;
  /** Once a close has finished its motion. */
  onClosed?: (() => void) | undefined;
  /** Hands what this sheet reads to a side-pane tab. */
  onMoveToTab?: (() => void) | undefined;
  /** The intro step pointing into this sheet: 1 its title, 2 Move to side
   * panel. */
  spotlight?: InlineThreadIntroStep | undefined;
  /** Receives the element the current intro step points at. */
  onSpotlightAnchor?: ((element: HTMLElement | null) => void) | undefined;
}) {
  const { composer, dock } = host;
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  const [scrim, setScrim] = useState<HTMLDivElement | null>(null);
  useScrimHoldsWheel(scrim, !scrollBehind);
  const style = useDockGeometry(dock, mounted);
  useCoveredComposer(composer, mounted, containsComposer, readerOnly);
  useHeldPane(dock, mounted);
  useDetailsScrollRoom(surface, dock, mounted && scrollBehind);
  useComposerHandoff(surface, composer, open, containsComposer && !quick);
  const handoff = useQuickHandoff(
    surface,
    composer,
    open && !!quick && containsComposer,
    quick?.placeholder,
    quick?.onReveal,
  );
  useStackedHeight(surface, dock, open && !containsComposer, readerOnly);
  const popup = useRef<HTMLDivElement | null>(null);
  const grown = useRef<HTMLDivElement | null>(null);
  // Base UI returns focus to the sheet's opener; a close whose owner moves
  // focus itself opts out, and other closes still leave focus that moved on.
  const focus = useFinalFocusUnlessMoved(
    leavesFocus ? () => !leavesFocus() : finalFocus,
    undefined,
  );
  const previousReaderKey = useRef(readerKey);
  useLayoutEffect(() => {
    if (previousReaderKey.current === readerKey) return;
    previousReaderKey.current = readerKey;
    const element = popup.current;
    if (!element) return;
    element.removeAttribute("data-scrolled");
    element.removeAttribute("data-artwork-under-header");
    const { activeElement, body } = element.ownerDocument;
    if (activeElement === body || activeElement === openingTrigger)
      element.focus({ preventScroll: true });
  }, [readerKey, openingTrigger]);
  const grow = useGrowth();
  // Later changes reverse whatever motion is running.
  useLayoutEffect(() => {
    if (popup.current) grow(popup.current, open);
  });
  return (
    <SheetRoot
      open={open}
      onOpenChange={onOpenChange}
      onClosed={() => {
        setMounted(false);
        onClosed?.();
      }}
      finalFocus={finalFocus}
      popup={popup}
      scrollBehind={scrollBehind ? dock : undefined}
    >
      <BaseDialog.Portal
        container={dock}
        className={messageStyles.detailsSheetLayer}
        data-details-sheet=""
      >
        <BaseDialog.Backdrop
          ref={setScrim}
          forceRender
          className={styles.scrim}
          style={style.scrim}
          data-sheet-scrim=""
          data-scroll-behind={scrollBehind || undefined}
        />
        <BaseDialog.Popup
          ref={(element) => {
            // React reattaches this callback each render; grow once per mount.
            if (element && element !== grown.current) {
              grown.current = element;
              setSurface(element);
              grow(element, open, true);
            }
            popup.current = element;
            focus.ref(element);
          }}
          className={styles.sheet}
          data-details-sheet-surface=""
          data-contained-composer={containsComposer || undefined}
          data-reader-only={readerOnly || undefined}
          data-tall={tall || undefined}
          data-list={list || undefined}
          data-quick={quick ? "" : undefined}
          // Threads and details fit their content and grow with it, up to the
          // maximum; a panel takes the full height (`data-reader-only`).
          data-height="content"
          style={style.sheet}
          // A thread places focus in its reply box; a reader takes it itself.
          initialFocus={containsComposer ? false : popup}
          finalFocus={focus.finalFocus}
          onScrollCapture={readerOnly ? updateReaderHeader : undefined}
        >
          <div className={styles.content}>
            <SheetHeader
              title={title}
              description={description}
              leading={leading}
              closeLabel={closeLabel}
              material={containsComposer || readerOnly}
              onMoveToTab={onMoveToTab}
              spotlight={spotlight}
              onSpotlightAnchor={onSpotlightAnchor}
              covered={tall}
            />
            <div
              className={`buzz-dialog-body ${styles.body}`}
              data-sheet-body=""
            >
              <div className={styles.reader} key={readerKey}>
                <SheetRevealContext.Provider
                  value={quick ? handoff.reveal : undefined}
                >
                  <PanelHeadingContext value={readerOnly}>
                    {children}
                  </PanelHeadingContext>
                </SheetRevealContext.Provider>
              </div>
            </div>
          </div>
          {quick && (
            <div className={styles.quickLoader}>
              <TypingDots />
            </div>
          )}
          {/* The composer shows through here, inside the sheet's ring. */}
          {!containsComposer && !readerOnly && (
            <div className={styles.composerSpace} aria-hidden="true" />
          )}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </SheetRoot>
  );
}

/** Apply the neutral header fill when scrolled past the panel artwork. */
function updateReaderHeader({ currentTarget: sheet, target }: UIEvent) {
  if (
    !(target instanceof Element) ||
    target.closest("[data-details-sheet-surface]") !== sheet
  )
    return;
  const scrolled = target.scrollTop > 0;
  const artwork = target.querySelector("[data-panel-artwork]");
  const overArtwork =
    artwork !== null &&
    artwork.getBoundingClientRect().bottom > sheet.getBoundingClientRect().top;
  sheet.toggleAttribute("data-scrolled", scrolled);
  sheet.toggleAttribute("data-artwork-under-header", overArtwork);
}

// Sheets drawn in each pane's dock: one may still be closing as the next opens.
const heldPanes = new WeakMap<HTMLElement, number>();
/** Marks the pane `dock` is in (`data-holds-sheet`) while a sheet is drawn in
 * the dock, so the reader under the sheet hides its jump control. */
function useHeldPane(dock: HTMLElement, mounted: boolean) {
  useLayoutEffect(() => {
    const pane = dock.parentElement;
    if (!mounted || !pane) return;
    heldPanes.set(pane, (heldPanes.get(pane) ?? 0) + 1);
    pane.dataset.holdsSheet = "";
    return () => {
      const held = (heldPanes.get(pane) ?? 1) - 1;
      if (held) return void heldPanes.set(pane, held);
      heldPanes.delete(pane);
      delete pane.dataset.holdsSheet;
    };
  }, [dock, mounted]);
}

/** Reserve room after the last message equal to the history the sheet covers. */
function useDetailsScrollRoom(
  sheet: HTMLElement | null,
  dock: HTMLElement,
  enabled: boolean,
) {
  useLayoutEffect(() => {
    const pane = dock.parentElement;
    if (!enabled || !sheet || !pane) return;
    const findHistory = () =>
      pane.querySelector<HTMLElement>("[data-channel-timeline]");
    let history = findHistory();
    const measure = () => {
      if (!history) return;
      const viewport = history.getBoundingClientRect();
      const overlap = Math.min(
        viewport.height,
        Math.max(0, viewport.bottom - sheet.getBoundingClientRect().top),
      );
      history.style.setProperty(detailsSheetOverlap, `${Math.ceil(overlap)}px`);
    };
    const resize =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measure);
    resize?.observe(sheet, { box: "border-box" });
    const observeHistory = () => {
      if (!history) return;
      resize?.observe(history, { box: "border-box" });
      measure();
    };
    // A restored sheet may reach its message before the timeline is ready.
    const pending = history
      ? undefined
      : new MutationObserver(() => {
          history = findHistory();
          if (!history) return;
          pending?.disconnect();
          observeHistory();
        });
    pending?.observe(pane, { childList: true, subtree: true });
    observeHistory();
    return () => {
      pending?.disconnect();
      resize?.disconnect();
      history?.style.removeProperty(detailsSheetOverlap);
    };
  }, [sheet, dock, enabled]);
}

/** The view's own composer stays usable under a details reader; a sheet's
 * reply box replaces it, and a panel covers it, keeping its text. */
function useCoveredComposer(
  composer: HTMLElement,
  mounted: boolean,
  containsComposer: boolean,
  readerOnly: boolean,
) {
  useLayoutEffect(() => {
    if (!mounted || (!containsComposer && !readerOnly)) return;
    if (readerOnly) composer.dataset.composerCovered = "";
    const inert = composer.inert;
    composer.inert = true;
    return () => {
      composer.inert = inert;
      if (readerOnly) delete composer.dataset.composerCovered;
    };
  }, [composer, mounted, containsComposer, readerOnly]);
}
