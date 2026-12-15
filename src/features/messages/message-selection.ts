import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { focusWithKeyboard } from "../../shared/design-system/useKeyboardFocusVisibility";
import { markHostKeyEvent } from "../shortcuts/service";
import type { ChannelMessage } from "../relay/contracts";

/**
 * Keyboard message selection. A selected message is a focused row, so focus,
 * Virtua's keep-mounted rule and screen readers all follow the same fact.
 * Lists publish row lookup and editing; shortcuts act on the focused row.
 */
export type MessageList = Readonly<{
  /** The session partition used by the message's existing Copy link action. */
  scope?: string | undefined;
  row(id: string): ChannelMessage | undefined;
  /** The conversation's newest message, rendered or not. */
  newest(): string | undefined;
  canEdit(row: ChannelMessage): boolean;
  edit(row: ChannelMessage): void;
  /** Your own messages, through the menu's delete confirmation. */
  canDelete(row: ChannelMessage): boolean;
  remove(row: ChannelMessage): void;
  canMarkUnread(row: ChannelMessage): boolean;
  markUnread(row: ChannelMessage): void;
  /** Where Escape and Down past the newest message return focus. */
  composer(): HTMLElement | null;
  /** Append copied message HTML and its source links to this list's own composer. */
  quote(html: string, sourceLinks?: readonly string[]): boolean;
  canQuote(): boolean;
}>;

const ROW = "[data-message-id]";
const lists = new Map<HTMLElement, MessageList>();

export function registerMessageList(element: HTMLElement, list: MessageList) {
  lists.set(element, list);
  return () => {
    if (lists.get(element) === list) lists.delete(element);
  };
}

/** The row's message box, not its day divider, takes focus. */
function focusTarget(row: HTMLElement) {
  return row.querySelector<HTMLElement>(":scope > [data-layout]") ?? row;
}

/** Rows that can act as messages: not membership notices, folded or collapsed. */
function rowsIn(list: HTMLElement) {
  const owner = lists.get(list);
  return Array.from(list.querySelectorAll<HTMLElement>(ROW)).filter(
    (row) =>
      !!row.dataset.messageId &&
      !!owner?.row(row.dataset.messageId) &&
      !row.closest("[inert], [hidden]"),
  );
}

/** The innermost registered list containing this node. */
function listFor(element: Node) {
  let found: HTMLElement | undefined;
  for (const list of lists.keys())
    if (list.contains(element) && (!found || found.contains(list)))
      found = list;
  return found;
}

/** The innermost registered list containing this node, with its controller. */
export function messageListOf(node: Node) {
  const element = listFor(node);
  const list = element && lists.get(element);
  return element && list ? { element, list } : undefined;
}

export function selectMessage(row: HTMLElement) {
  const target = focusTarget(row);
  if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
  focusWithKeyboard(target);
  target.scrollIntoView?.({ block: "nearest" });
}

/**
 * A virtualized list scrolled away from its end has unmounted the newest
 * message; its last rendered row is then not "the newest".
 */
function showsNewest(list: HTMLElement) {
  const id = lists.get(list)?.newest();
  return (
    !id ||
    Array.from(list.querySelectorAll<HTMLElement>(ROW)).some(
      (row) => row.dataset.messageId === id,
    )
  );
}

/**
 * Selects the newest message by identity, since a nested thread's tree order
 * can put an older sibling last; false when it isn't rendered or there is none.
 */
export function selectNewestMessage(list: HTMLElement | null | undefined) {
  if (!list?.isConnected || !showsNewest(list)) return false;
  const rows = rowsIn(list);
  const newest = lists.get(list)?.newest();
  const row =
    rows.find((row) => row.dataset.messageId === newest) ?? rows.at(-1);
  if (!row) return false;
  selectMessage(row);
  return true;
}

export type SelectedMessage = Readonly<{
  element: HTMLElement;
  row: ChannelMessage;
  list: MessageList;
}>;

export function selectedMessage(): SelectedMessage | undefined {
  const active = document.activeElement;
  const element = active?.closest<HTMLElement>(ROW);
  if (!element || focusTarget(element) !== active) return;
  const owner = listFor(element);
  const list = owner && lists.get(owner);
  const id = element.dataset.messageId;
  const row = id ? list?.row(id) : undefined;
  return list && row ? { element, row, list } : undefined;
}

/** The focused pane's list, else the first visible one, as composer shortcuts do. */
export function activeMessageList() {
  const visible = [...lists.keys()].filter(
    (element) =>
      element.isConnected &&
      !element.closest('[inert], [hidden], [aria-hidden="true"]') &&
      (element.checkVisibility?.({ visibilityProperty: true }) ?? true),
  );
  for (
    let element = document.activeElement;
    element;
    element = element.parentElement
  ) {
    const contained = visible.filter((list) => element.contains(list));
    if (contained.length === 1) return contained[0];
  }
  return visible[0];
}

/** The selected row's own reaction picker trigger, preferring its action bar. */
export function reactionTrigger(element: HTMLElement) {
  const triggers = Array.from(
    element.querySelectorAll<HTMLButtonElement>(
      "[data-reaction-tool] button[aria-haspopup]:not(:disabled)",
    ),
  ).filter((trigger) => trigger.closest(ROW) === element);
  return (
    triggers.find((trigger) => trigger.closest('[role="group"]')) ?? triggers[0]
  );
}

/** The selected row's own Reply control, which opens or answers its thread. */
export function replyTrigger(element: HTMLElement) {
  return Array.from(
    element.querySelectorAll<HTMLButtonElement>(
      '[role="group"] button[aria-label="Reply"]:not(:disabled)',
    ),
  ).find((trigger) => trigger.closest(ROW) === element);
}

/**
 * Up/Down move between messages and Escape returns to the composer, but only
 * while a message itself is selected; controls inside it keep their keys.
 * Up at the oldest rendered row stays native so history can load, as does
 * Down at the last rendered row while newer ones are unmounted.
 */
export function moveMessageSelection(event: ReactKeyboardEvent<HTMLElement>) {
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    !["ArrowUp", "ArrowDown", "Escape"].includes(event.key)
  )
    return;
  const selected = selectedMessage();
  if (!selected || !event.currentTarget.contains(selected.element)) return;
  const owner = listFor(selected.element);
  if (!owner) return;
  if (event.key === "Escape") {
    const composer = selected.list.composer();
    if (!composer) return;
    event.preventDefault();
    focusWithKeyboard(composer);
    return;
  }
  const rows = rowsIn(owner);
  const index = rows.indexOf(selected.element);
  const next = rows[index + (event.key === "ArrowUp" ? -1 : 1)];
  if (next) {
    event.preventDefault();
    selectMessage(next);
    return;
  }
  // Past the last rendered row, native scrolling brings newer rows in.
  if (event.key === "ArrowDown" && showsNewest(owner)) {
    const composer = selected.list.composer();
    if (!composer) return;
    event.preventDefault();
    focusWithKeyboard(composer);
  }
}

function activeListAndRows() {
  const selected = selectedMessage();
  const owner = selected ? listFor(selected.element) : activeMessageList();
  if (!owner) return undefined;
  const rows = rowsIn(owner);
  return { owner, rows, selected };
}

/** Whether stepping message selection in `direction` has a target row. */
export function canMoveMessageStep(direction: "next" | "prev"): boolean {
  const state = activeListAndRows();
  if (!state || state.rows.length === 0) return false;
  if (!state.selected) return true;
  const index = state.rows.indexOf(state.selected.element);
  if (index === -1) return false;
  return !!state.rows[index + (direction === "next" ? 1 : -1)];
}

/** Step message selection forward (newer) or backward (older) in the active list. */
export function moveMessageStep(direction: "next" | "prev"): boolean {
  const state = activeListAndRows();
  if (!state || state.rows.length === 0) return false;
  if (!state.selected) {
    if (selectNewestMessage(state.owner)) return true;
    const fallback = direction === "prev" ? state.rows.at(-1) : state.rows[0];
    if (!fallback) return false;
    selectMessage(fallback);
    return true;
  }
  const index = state.rows.indexOf(state.selected.element);
  if (index === -1) return false;
  const target = state.rows[index + (direction === "next" ? 1 : -1)];
  if (!target) return false;
  selectMessage(target);
  return true;
}

/** Whether selecting the first or last (newest) message can act right now. */
export function canSelectBoundaryMessage(edge: "first" | "last"): boolean {
  const state = activeListAndRows();
  if (!state || state.rows.length === 0) return false;
  if (edge === "last") return showsNewest(state.owner);
  return true;
}

/** Select the first (oldest rendered) or last (newest) message in the active list. */
export function selectBoundaryMessage(edge: "first" | "last"): boolean {
  const state = activeListAndRows();
  if (!state || state.rows.length === 0) return false;
  if (edge === "last") return selectNewestMessage(state.owner);
  const target = state.rows[0];
  if (!target) return false;
  selectMessage(target);
  return true;
}

/** Move message selection by roughly half a viewport in the active list. */
export function pageMessageSelection(direction: "up" | "down"): boolean {
  const state = activeListAndRows();
  if (!state || state.rows.length === 0) return false;
  const scroller =
    state.owner.closest<HTMLElement>("[data-message-scroller]") ?? state.owner;
  const pagePx = Math.max(scroller.clientHeight * 0.5, 240);
  const currentIndex = state.selected
    ? state.rows.indexOf(state.selected.element)
    : state.rows.length - 1;
  const start = currentIndex === -1 ? state.rows.length - 1 : currentIndex;
  const startTop = state.rows[start]?.getBoundingClientRect().top ?? 0;
  let targetIndex = start;
  if (direction === "up") {
    for (let i = start - 1; i >= 0; i -= 1) {
      targetIndex = i;
      const row = state.rows[i];
      if (row && startTop - row.getBoundingClientRect().top >= pagePx) break;
    }
    if (targetIndex === start && start > 0)
      targetIndex = Math.max(0, start - 5);
  } else {
    for (let i = start + 1; i < state.rows.length; i += 1) {
      targetIndex = i;
      const row = state.rows[i];
      if (row && row.getBoundingClientRect().top - startTop >= pagePx) break;
    }
    if (targetIndex === start && start < state.rows.length - 1)
      targetIndex = Math.min(state.rows.length - 1, start + 5);
  }
  const target = state.rows[targetIndex];
  if (!target) return false;
  selectMessage(target);
  return true;
}

/** Open the selected message's action menu via its keyboard menu shortcut. */
export function openSelectedMessageActions(): boolean {
  const selected = selectedMessage();
  if (!selected) return false;
  const target = focusTarget(selected.element);
  const event = new globalThis.KeyboardEvent("keydown", {
    key: "F10",
    shiftKey: true,
    bubbles: true,
    cancelable: true,
  });
  markHostKeyEvent(event);
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

/** What a rendered row does to open its thread, keyed by its focus target.
 * The row registers it when it mounts, so it is there before the row's action
 * bar renders, unlike the bar's Reply button. */
export type RowThread = Readonly<{
  /** Undefined when the row has no thread to open or start now. */
  open(): (() => void) | undefined;
}>;
const rowThreads = new WeakMap<HTMLElement, RowThread>();

export function registerRowThread(target: HTMLElement, thread: RowThread) {
  rowThreads.set(target, thread);
  return () => {
    if (rowThreads.get(target) === thread) rowThreads.delete(target);
  };
}

function selectedThread() {
  const selected = selectedMessage();
  return selected && rowThreads.get(focusTarget(selected.element))?.open();
}

export function canOpenSelectedMessageThread(): boolean {
  return !!selectedThread();
}

/** Open the selected message's thread, or start one, as its row would. */
export function openSelectedMessageThread(): boolean {
  const open = selectedThread();
  if (!open) return false;
  open();
  return true;
}
