import {
  type CSSProperties,
  type ReactNode,
  type SyntheticEvent,
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { LinkPreviewContent } from "../conversation/contracts";
import { ScrollRow } from "../../shared/design-system/ui/ScrollRow";
import { briefOf } from "./live-media";
import styles from "./LinkPreviews.module.css";

/** One card in a message's or draft's preview rails, whatever it previews. */
export type RailItem = Readonly<{
  key: string;
  /** What the message carries beyond its text comes first: its attachments,
   * then its links' cards. */
  kind: "attachment" | "link";
  /** The slot the card gets: small, large at that width over its height, or
   * none for a card whose renderer draws its own size. Decided from what the
   * card's renderer declares, never from what it draws, so the card is its
   * final size on the first frame. */
  slot: "small" | Readonly<{ large: number }> | undefined;
  /** A link's card says what it found: the rail hides empty cards beside one
   * that found something and keeps only the first when all are empty. A card
   * that never reports counts as found. Attachments take no part. */
  reports?: true | undefined;
  render(report: (content: LinkPreviewContent) => void): ReactNode;
}>;

const kindOrder: Readonly<Record<RailItem["kind"], number>> = {
  attachment: 0,
  link: 1,
};

const isLarge = ({ slot }: RailItem) => slot !== undefined && slot !== "small";

/** Where a host puts the large cards' rail instead of right after the small
 * one: the composer keeps it apart from its attachments' row. Null while the
 * host's target mounts; the rail waits rather than drawing inline and
 * remounting every large card in the portal a moment later. */
export const LargeRailTarget = createContext<HTMLElement | null | undefined>(
  undefined,
);

/** The small slot of a preview rail, for a card a host draws outside one. */
export function RailSlot({
  hidden,
  children,
}: {
  hidden?: boolean | undefined;
  children: ReactNode;
}) {
  return (
    <div hidden={hidden} className={styles.slot} data-rail-slot="small">
      {children}
    </div>
  );
}

function railLabel(large: boolean, items: readonly RailItem[]) {
  const links = items.some(({ kind }) => kind === "link");
  const attachments = items.some(({ kind }) => kind === "attachment");
  const what = !attachments
    ? "link previews"
    : links
      ? "link previews and attachments"
      : "attachments";
  return large ? `Large ${what}` : what.charAt(0).toUpperCase() + what.slice(1);
}

const holdsAttachments = (items: readonly RailItem[]) =>
  items.some(({ kind }) => kind === "attachment");

/** Whether a card's wrapper holds anything but hidden elements. */
function draws(card: Element) {
  return [...card.childNodes].some((node) =>
    // An element draws unless hidden, whatever its text: a bare <svg> is a
    // picture with none.
    node instanceof Element
      ? !node.hasAttribute("hidden")
      : !!node.textContent?.trim(),
  );
}

function shownWithin(element: HTMLElement, root: HTMLElement): boolean {
  if (element.closest("[inert], [aria-hidden='true']")) return false;
  const view = root.ownerDocument.defaultView;
  if (!view) return false;
  const { visibility } = view.getComputedStyle(element);
  if (visibility === "hidden" || visibility === "collapse") return false;
  for (
    let node: HTMLElement | null = element;
    node && node !== root;
    node = node.parentElement
  ) {
    if (node.hidden || view.getComputedStyle(node).display === "none")
      return false;
  }
  return true;
}

/** What each card reported, with one stable callback per card. */
function useReports() {
  const [contents, setContents] = useState<
    ReadonlyMap<string, LinkPreviewContent>
  >(() => new Map());
  const reporters = useRef(
    new Map<string, (content: LinkPreviewContent) => void>(),
  );
  const reporter = (key: string) => {
    let report = reporters.current.get(key);
    if (!report) {
      report = (content) =>
        setContents((all) =>
          all.get(key) === content ? all : new Map(all).set(key, content),
        );
      reporters.current.set(key, report);
    }
    return report;
  };
  return { contents, reporter };
}

/** The keys of cards whose wrapper draws nothing, measured in both rails. They
 * stay mounted, so a card that draws again is seen at once. */
function useBlanks(
  small: { readonly current: HTMLElement | null },
  large: HTMLElement | null,
) {
  const [blank, setBlank] = useState("");
  useLayoutEffect(() => {
    const present = [small.current, large].filter((root) => root !== null);
    const measure = () =>
      setBlank(
        present
          .flatMap((root) => [
            ...root.querySelectorAll<HTMLElement>(":scope > [data-rail-item]"),
          ])
          .filter((card) => !draws(card))
          .map((card) => card.dataset.railItem)
          .join("\n"),
      );
    measure();
    const observer = new MutationObserver(measure);
    for (const root of present)
      observer.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["hidden"],
      });
    return () => observer.disconnect();
  });
  return new Set(blank.split("\n"));
}

/** Cards that report nothing to show keep one between them, and none beside a
 * card that found something. A card still loading hides nothing. */
function emptyCards(
  items: readonly RailItem[],
  blanks: ReadonlySet<string>,
  contents: ReadonlyMap<string, LinkPreviewContent>,
) {
  const shown = items.flatMap(({ key, reports }) =>
    reports && !blanks.has(key)
      ? [{ key, content: contents.get(key) ?? "found" }]
      : [],
  );
  const found = shown.some(({ content }) => content === "found");
  const firstEmpty = shown.find(({ content }) => content === "empty");
  return new Set(
    shown
      .filter(
        ({ key, content }) =>
          content === "empty" && (found || key !== firstEmpty?.key),
      )
      .map(({ key }) => key),
  );
}

/** Hands focus back to the rails when a focused card leaves. */
function useFocusKeeper(
  small: { readonly current: HTMLElement | null },
  large: HTMLElement | null,
) {
  const lost = useRef(false);
  const [guard] = useState(() => (node: HTMLElement | null) => () => {
    if (node?.contains(node.ownerDocument.activeElement)) lost.current = true;
  });
  useLayoutEffect(() => {
    if (!lost.current) return;
    lost.current = false;
    const root = small.current;
    if (!root) return;
    const active = root.ownerDocument.activeElement;
    if (active && active !== root.ownerDocument.body) return;
    const within = [root, large].filter((rail) => !!rail);
    const candidates = within.flatMap((rail) =>
      [
        ...rail.querySelectorAll<HTMLElement>("[data-link-preview-setup]"),
        ...rail.querySelectorAll<HTMLElement>(
          "a[href], button:not([disabled]), [tabindex]:not([tabindex='-1'])",
        ),
      ].map((candidate) => ({ candidate, rail })),
    );
    for (const { candidate, rail } of candidates) {
      if (!shownWithin(candidate, rail)) continue;
      candidate.focus({ preventScroll: true });
      if (root.ownerDocument.activeElement === candidate) return;
    }
    root.focus({ preventScroll: true });
  });
  return guard;
}

type RowProps = Readonly<{
  sent: boolean;
  align: "start" | "end";
  onMedia?: ((event: SyntheticEvent<HTMLDivElement>) => void) | undefined;
  brief?: string | undefined;
}>;

const mediaHandlers = (
  onMedia: RowProps["onMedia"],
): Partial<Record<string, RowProps["onMedia"]>> => ({
  onPlay: onMedia,
  onPause: onMedia,
  onEnded: onMedia,
  onEmptied: onMedia,
  onError: onMedia,
});

/** The rail of a message's or draft's large cards, apart from the small one,
 * so a small card never sits beside a large one. */
function LargeRail({
  rail,
  drawn,
  listed,
  label,
  sent,
  align,
  onMedia,
  brief,
  children,
}: RowProps & {
  rail(node: HTMLDivElement): () => void;
  drawn: boolean;
  listed: boolean;
  label: string;
  children: ReactNode;
}) {
  const target = useContext(LargeRailTarget);
  const row = (
    <ScrollRow
      ref={rail}
      className={`${styles.rail} ${styles.previews}`}
      role="group"
      aria-label={label}
      data-large-rail=""
      data-drawn={drawn ? "" : undefined}
      data-message-attachments={listed ? true : undefined}
      data-sent={sent ? "" : undefined}
      data-align={align}
      {...(brief ? { [briefOf]: brief } : {})}
      {...mediaHandlers(onMedia)}
    >
      {children}
    </ScrollRow>
  );
  if (target === undefined) return row;
  return target && createPortal(row, target);
}

/** A message's or draft's preview rails: a small one, then a large one when
 * any card draws large. Each card's source decides its slot; the rail orders
 * the cards by kind, lays them out, and keeps focus and blank cards in hand. */
export function PreviewRail({
  items,
  sent,
  align = "start",
  list,
  onMedia,
  brief,
  onDrawn,
  keepEmpty = false,
}: {
  items: readonly RailItem[];
  /** Keeps the empty small rail mounted, so a focused card that leaves while
   * its source decides its cards hands focus to the rail. */
  keepEmpty?: boolean;
  /** In a sent message, not a draft. */
  sent: boolean;
  /** The edge the cards line up with: a viewer's own message ends at the end. */
  align?: "start" | "end";
  /** Makes the rails the row's attachment list, which its action bar and its
   * media tracking find, while they hold attachments. */
  list?: ((node: HTMLDivElement) => () => void) | undefined;
  /** Media events from the cards' players, plugin ones included. */
  onMedia?: RowProps["onMedia"];
  /** The message whose reader pauses these players; see `quietBriefs`. */
  brief?: string | undefined;
  /** Told whether any card draws, for a host that lays out around the rails. */
  onDrawn?: ((drawn: boolean) => void) | undefined;
}) {
  const ordered = [...items].sort(
    (a, b) => kindOrder[a.kind] - kindOrder[b.kind],
  );
  const small = useRef<HTMLDivElement>(null);
  // State, not a ref: a host's target can mount the large rail after this
  // renders, and blank cards in it must still be measured.
  const [large, setLarge] = useState<HTMLDivElement | null>(null);
  const blanks = useBlanks(small, large);
  const { contents, reporter } = useReports();
  const empty = emptyCards(ordered, blanks, contents);
  const guardFocus = useFocusKeeper(small, large);
  const listed = ordered.some(({ kind }) => kind === "attachment")
    ? list
    : undefined;
  const briefed = listed && brief;
  const smallRail = useCallback(
    (node: HTMLDivElement) => {
      small.current = node;
      const release = listed?.(node);
      return () => {
        small.current = null;
        release?.();
      };
    },
    [listed],
  );
  const largeRail = useCallback(
    (node: HTMLDivElement) => {
      setLarge(node);
      const release = listed?.(node);
      return () => {
        setLarge(null);
        release?.();
      };
    },
    [listed],
  );
  const hidden = (key: string) => blanks.has(key) || empty.has(key);
  const anyDrawn = (some: readonly RailItem[]) =>
    some.some(({ key }) => !hidden(key));
  const drawn = anyDrawn(ordered);
  useLayoutEffect(() => {
    if (!onDrawn) return;
    onDrawn(drawn);
    return () => onDrawn(false);
  }, [onDrawn, drawn]);
  if (!ordered.length && !keepEmpty) return null;
  const smallItems = ordered.filter((item) => !isLarge(item));
  const largeItems = ordered.filter(isLarge);
  const row = { sent, align, onMedia, brief: briefed };
  // Kept mounted while hidden, so a card goes on reporting.
  const card = (item: RailItem) => {
    const { key, kind, slot } = item;
    const ratio = typeof slot === "object" ? slot.large : undefined;
    return (
      <div
        key={key}
        ref={guardFocus}
        className={slot ? `${styles.card} ${styles.slot}` : styles.card}
        hidden={hidden(key)}
        data-rail-item={key}
        data-link-preview-card={kind === "link" ? key : undefined}
        data-rail-slot={slot && (ratio === undefined ? "small" : "large")}
        style={
          ratio === undefined
            ? undefined
            : ({ "--rail-ratio": ratio } as CSSProperties)
        }
      >
        {item.render(reporter(key))}
      </div>
    );
  };
  return (
    <>
      <ScrollRow
        ref={smallRail}
        className={`${styles.rail} ${styles.previews}`}
        role="group"
        // An empty small rail stays as the focus fallback, named for what the
        // message holds.
        aria-label={railLabel(false, smallItems.length ? smallItems : ordered)}
        tabIndex={-1}
        data-link-previews={
          ordered.some(({ kind }) => kind === "link") ? "" : undefined
        }
        data-drawn={anyDrawn(smallItems) ? "" : undefined}
        data-sent={sent ? "" : undefined}
        data-align={align}
        // Only a rail that holds attachments is the list, so the action bar
        // finds a large card when the small rail holds none.
        data-message-attachments={
          listed && holdsAttachments(smallItems) ? true : undefined
        }
        {...(briefed ? { [briefOf]: briefed } : {})}
        {...mediaHandlers(onMedia)}
      >
        {smallItems.map(card)}
      </ScrollRow>
      {largeItems.length > 0 && (
        <LargeRail
          {...row}
          rail={largeRail}
          drawn={anyDrawn(largeItems)}
          listed={!!listed && holdsAttachments(largeItems)}
          label={railLabel(true, largeItems)}
        >
          {largeItems.map(card)}
        </LargeRail>
      )}
    </>
  );
}
