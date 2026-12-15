import type { PointerEvent } from "react";

/** How far a press on a Channels row may travel and still be a click. */
export const ROW_CLICK_SLOP = 10;

/**
 * Give a pressed Channels row its click when the row moved under a still
 * pointer. Live activity reorders rows and new rows push others down, so the
 * release can land on another element; the browser then clicks only their
 * common ancestor, and the pressed row never opens. A release within the
 * slop of the press clicks the pressed row instead. A pull past the slop, a
 * scroll, a cancelled press, or a context menu (a macOS Control-click is a
 * primary press) keeps the browser's own outcome.
 */
export function keepPressedRowClick(event: PointerEvent<HTMLElement>) {
  if (!event.isPrimary || event.button !== 0) return;
  const row = event.currentTarget;
  const view = row.ownerDocument.defaultView;
  if (!view) return;
  const { clientX, clientY, altKey, ctrlKey, metaKey, shiftKey } = event;
  const click = { clientX, clientY, altKey, ctrlKey, metaKey, shiftKey };
  const press = new AbortController();
  const listen = { capture: true, signal: press.signal };
  const forget = () => press.abort();
  view.addEventListener(
    "pointermove",
    (move) => {
      const travel = Math.hypot(move.clientX - clientX, move.clientY - clientY);
      if (travel > ROW_CLICK_SLOP) forget();
    },
    listen,
  );
  view.addEventListener("scroll", forget, listen);
  view.addEventListener("pointercancel", forget, listen);
  view.addEventListener("contextmenu", forget, listen);
  view.addEventListener("pointerdown", forget, listen);
  view.addEventListener(
    "pointerup",
    () => {
      forget();
      clickUnlessBrowserDid(view, row, click);
    },
    listen,
  );
}

/** After a release, click `row` unless the browser's own click reached it. */
function clickUnlessBrowserDid(
  view: Window,
  row: HTMLElement,
  click: MouseEventInit,
) {
  let reached = false;
  const release = new AbortController();
  view.addEventListener(
    "click",
    (event) => {
      reached = event.target instanceof Node && row.contains(event.target);
    },
    { capture: true, once: true, signal: release.signal },
  );
  // The browser sends its click, if any, in the same task as the release.
  view.setTimeout(() => {
    release.abort();
    if (reached || !row.isConnected) return;
    if (row.closest("[inert]")) return;
    row.dispatchEvent(
      new MouseEvent("click", {
        ...click,
        bubbles: true,
        cancelable: true,
        composed: true,
        view,
        detail: 1,
        button: 0,
      }),
    );
  });
}
