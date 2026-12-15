/** The sidebar's navigation landmark, which scopes every scan below. */
export const CONVERSATION_LIST_LABEL = "Subscribed channels";
/** What a row carries while it needs you (see `needsYou` in the relay inbox):
 * a DM, a mention of you or a reply in a thread you follow, unmuted. Ordinary
 * channel backlog is not among them; it only makes the row bold. */
export const NEEDS_YOU = "[data-channel-needs-you]";

/** Whether a row needs you. Every scan over rendered rows asks this. */
export function needsYou(row: Element) {
  return row.matches(NEEDS_YOU) || row.querySelector(NEEDS_YOU) !== null;
}

/** Host channel and Solo rows plus plugin region and card conversation rows. */
const ROWS =
  "button[data-channel-id], button[data-solo-channel-id], button[data-solo-destination-id], button[data-sidebar-row-id]";
const rowId = (row: HTMLElement) =>
  row.dataset.sidebarRowId ??
  row.dataset.channelId ??
  row.dataset.soloChannelId ??
  row.dataset.soloDestinationId;
/** Rows that stay `aria-current="page"` while a more specific thread, message
 * or plugin view inside their channel is open. */
const isWholeChannelRow = (row: HTMLElement) =>
  row.hasAttribute("data-channel-id") ||
  row.hasAttribute("data-solo-channel-id") ||
  row.hasAttribute("data-sidebar-channel-id");

/** What a card makes inert past its edge (SidebarCardResize). */
const CLIPPED = "[data-card-clipped]";
/** A clipped row rendered as a lightweight stub past a card's edge. */
const STUB = "[data-card-stub]";
/** A row's copy fading out of the list: never a conversation to step to,
 * even past a card's edge. */
const LEAVING = "[data-card-leaving]";

let steppingRow: Element | null = null;

/** Whether `stepConversation` is currently activating this row. */
export function isSteppingConversation(target?: Element | null) {
  return steppingRow !== null && (!target || steppingRow === target);
}

/**
 * Rendered sidebar conversations in document order. Sorting, sections, filters
 * and collapse are already applied by what the sidebar renders; rows in a
 * collapsed section (`inert`) or the inactive All/Solo/Team pane (`hidden`) are
 * skipped. Rows past a card's edge are inert only to keep focus out; they are
 * still in the order, and opening one pins it under the edge. An inert or
 * hidden ancestor outside the list, such as a collapsed sidebar, does not
 * count: the order still exists and can be stepped through.
 */
export function conversationRows(root: ParentNode = document) {
  const list = root.querySelector<HTMLElement>(
    `nav[aria-label="${CONVERSATION_LIST_LABEL}"]`,
  );
  if (!list) return [];
  const blocked = (row: HTMLElement) => {
    for (
      let node = row.closest(
        '[hidden], [inert], [aria-hidden="true"], [style*="display"]',
      );
      node && list.contains(node);
      node =
        node.parentElement?.closest(
          '[hidden], [inert], [aria-hidden="true"], [style*="display"]',
        ) ?? null
    )
      if (
        node.hasAttribute("hidden") ||
        (!node.matches(STUB) &&
          (node.getAttribute("aria-hidden") === "true" ||
            (node instanceof HTMLElement && node.style.display === "none"))) ||
        (node.hasAttribute("inert") &&
          (node.matches(LEAVING) || !node.matches(CLIPPED)))
      )
        return true;
    return false;
  };
  return [...list.querySelectorAll<HTMLButtonElement>(ROWS)].filter(
    (row) =>
      !row.disabled &&
      row.getAttribute("aria-disabled") !== "true" &&
      !blocked(row),
  );
}

/**
 * The nearest conversation before or after the open one, optionally only those
 * showing unread. Only unread stepping wraps around to the other end. The open
 * conversation is the row marked `aria-current`; when it is not among the
 * rendered rows, "next" starts from the top and "previous" from the bottom. A
 * conversation listed in two sections is stepped over once.
 */
export function adjacentConversation(
  direction: "previous" | "next",
  unreadOnly: boolean,
  root: ParentNode = document,
) {
  const rows = conversationRows(root);
  const current = rows.filter(
    (row) => row.getAttribute("aria-current") === "page",
  );
  const specific = current.filter((row) => !isWholeChannelRow(row));
  const active =
    specific.length > 0 && new Set(current.map(rowId)).size > 1
      ? specific
      : current;
  const first = active[0];
  const last = active[active.length - 1];
  const currentId = first && rowId(first);
  const candidates =
    first && last
      ? direction === "next"
        ? rows.slice(rows.indexOf(last) + 1)
        : rows.slice(0, rows.indexOf(first))
      : rows;
  const sameAsCurrent = (row: HTMLButtonElement) =>
    currentId !== undefined ? rowId(row) === currentId : active.includes(row);
  const nearest = (from: HTMLButtonElement[]) => {
    const eligible = from.filter(
      (row) => !sameAsCurrent(row) && (!unreadOnly || needsYou(row)),
    );
    return direction === "next" ? eligible[0] : eligible[eligible.length - 1];
  };
  return nearest(candidates) ?? (unreadOnly ? nearest(rows) : undefined);
}

/**
 * Opens a neighbouring conversation by activating its own row, so it takes the
 * exact path of a click: saved selection, navigation intent, staleness guards
 * and Solo's immediate activation. Scrolls the sidebar list, and nothing above
 * it, just far enough to show the row, or where it pins past a card's edge.
 */
export function stepConversation(
  direction: "previous" | "next",
  unreadOnly: boolean,
) {
  const row = adjacentConversation(direction, unreadOnly);
  if (!row) return;
  const list = conversationScrollport(row);
  if (list) {
    const frame = list.getBoundingClientRect();
    const bottom = frame.bottom - conversationBottomInset(list);
    // A row past a card's edge opens pinned under the card's last row: where
    // the current pin is, or one row under the card when there is none.
    const clipped = row.closest<HTMLElement>(CLIPPED);
    const card = clipped?.closest("[data-card-rows]");
    const pin = card?.querySelector("[data-card-pinned]");
    const edge = card?.getBoundingClientRect().bottom ?? 0;
    const box = pin
      ? pin.getBoundingClientRect()
      : clipped && card
        ? { top: edge, bottom: edge + clipped.getBoundingClientRect().height }
        : row.getBoundingClientRect();
    if (box.top < frame.top) list.scrollTop -= frame.top - box.top;
    else if (box.bottom > bottom) list.scrollTop += box.bottom - bottom;
  }
  steppingRow = row;
  try {
    row.click();
  } finally {
    steppingRow = null;
  }
}

/** What scrolls a row into view: the nearest scrolling box between it and the
 * sidebar's list (an open card's own rows), or the list itself. */
export function conversationScrollport(row: HTMLElement) {
  const nav = row.closest("nav");
  for (
    let node = row.parentElement;
    node && node !== nav && nav?.contains(node);
    node = node.parentElement
  ) {
    const { overflowY } = getComputedStyle(node);
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      node.scrollHeight > node.clientHeight
    )
      return node;
  }
  return nav;
}

/** The card reserves space at the bottom so rows can clear the floating New button. */
export function conversationBottomInset(viewport: HTMLElement) {
  if (!viewport.hasAttribute("data-sidebar-page-rows")) return 0;
  const padding = Number.parseFloat(
    getComputedStyle(viewport).scrollPaddingBlockEnd,
  );
  return Number.isFinite(padding)
    ? Math.min(padding, viewport.clientHeight / 2)
    : 0;
}

/** Terminals keep Escape and Option+Arrow for the shell. */
export const inTerminal = () => !!document.activeElement?.closest(".xterm");

/** A text field other than the composer owns its own keys, like Escape. */
export function inFieldOutsideComposer() {
  const active = document.activeElement;
  return (
    !!active &&
    !active.closest("[data-composer-surface]") &&
    !!active.closest(
      'input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])',
    )
  );
}
