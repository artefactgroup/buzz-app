const unavailable = '[hidden], [inert], [aria-hidden="true"]';

/** No modal, an addressable dialog that is its own navigation visit, or any other modal. */
export type ModalState = false | "visit" | true;

/** The topmost available modal: the last open one in document order. One
 * that is animating closed keeps `aria-modal` until it is gone, and no longer
 * counts. */
export function activeModal(document: Document) {
  return [
    ...document.querySelectorAll(
      '[aria-modal="true"]:not([data-ending-style]), dialog[open]',
    ),
  ]
    .filter((candidate) => !candidate.closest(unavailable))
    .at(-1);
}

/**
 * The modal gate shared by shortcuts, commands and keymap scopes. Any open
 * dialog counts, including one animating closed or inside a hidden subtree,
 * so keys stay blocked until it is gone. Only the topmost available modal can
 * be the current navigation visit, and not while a menu or popover over it
 * holds the interaction.
 */
export function modalState(document: Document | undefined): ModalState {
  if (!document?.querySelector('dialog[open], [aria-modal="true"]'))
    return false;
  const modal = activeModal(document);
  return modal?.matches("[data-navigation-visit]") &&
    !behindActiveOverlay(modal)
    ? "visit"
    : true;
}

function isInteractivePopup(
  document: Document,
  popup: Element,
  triggers?: Element[],
) {
  if (popup.closest(`${unavailable}, [popover="manual"]`)) return false;
  const portal = popup.closest("[data-base-ui-portal]");
  const surface = popup.closest("[data-open]");
  const positioned =
    surface === popup || surface?.getAttribute("role") === "presentation";
  if (portal && positioned) return true;
  if (!popup.id) return false;
  const list = triggers ?? [
    ...document.querySelectorAll("[aria-haspopup][aria-controls]"),
  ];
  return list.some(
    (trigger) =>
      trigger.getAttribute("aria-expanded") !== "false" &&
      trigger.getAttribute("aria-controls")?.split(/\s+/).includes(popup.id),
  );
}

/** Whether an interactive popup menu is currently open. */
export function hasOpenMenu(document: Document | undefined): boolean {
  if (!document) return false;
  const menus = document.querySelectorAll('[role="menu"]');
  if (menus.length === 0) return false;
  let triggers: Element[] | undefined;
  for (const menu of menus) {
    if (!menu.closest("[data-base-ui-portal]") && menu.id && !triggers)
      triggers = [
        ...document.querySelectorAll("[aria-haspopup][aria-controls]"),
      ];
    if (isInteractivePopup(document, menu, triggers)) return true;
  }
  return false;
}

/** Whether a composer or field suggestion listbox is currently open. */
export function hasOpenSuggestion(document: Document | undefined): boolean {
  if (!document) return false;
  const listboxes = document.querySelectorAll('[role="listbox"]');
  if (listboxes.length === 0) return false;
  let controls: Set<string> | undefined;
  for (const listbox of listboxes) {
    if (listbox.closest(`${unavailable}, [data-closed]`)) continue;
    const label = listbox.getAttribute("aria-label") ?? "";
    if (label.endsWith(" suggestions")) return true;
    if (!listbox.id) continue;
    if (!controls) {
      controls = new Set(
        [...document.querySelectorAll("[aria-controls]")]
          .filter((el) => el.getAttribute("aria-expanded") !== "false")
          .flatMap(
            (el) => el.getAttribute("aria-controls")?.split(/\s+/) ?? [],
          ),
      );
    }
    if (controls.has(listbox.id)) return true;
  }
  return false;
}

/** Whether a modal the element is not in is on top of it, such as media
 * opened from inside a dialog. Escape then belongs to that modal. */
export function behindModal(element: Element | null) {
  const modal = !!element && activeModal(element.ownerDocument);
  return !!modal && !modal.contains(element);
}

/**
 * Native top-layer hover surfaces paint above ordinary portals regardless of
 * z-index. Reuse popup semantics and Base UI's rendered lifetime, not a second
 * overlay registry. Inline lists, toasts and supplemental previews aren't popups.
 * The element's `own` popup, and popups nested in its portal, don't cover it.
 * A popup marked `data-overlay-ambient` floats beside ongoing work, as a tour
 * does, and covers nothing.
 */
export function behindActiveOverlay(element: Element, own?: Element | null) {
  const document = element.ownerDocument;
  const candidates = document.querySelectorAll(
    '[aria-modal="true"], dialog[open], [role="menu"], [role="listbox"], [role="dialog"]',
  );
  if (candidates.length === 0) return false;
  let modal: Element | undefined;
  const popups: Element[] = [];
  for (const candidate of candidates) {
    if (
      (candidate.getAttribute("aria-modal") === "true" ||
        (candidate.tagName === "DIALOG" && candidate.hasAttribute("open"))) &&
      !candidate.closest(unavailable)
    )
      modal = candidate;
    const role = candidate.getAttribute("role");
    if (role === "menu" || role === "listbox" || role === "dialog")
      popups.push(candidate);
  }
  if (modal && !modal.contains(element)) return true;
  if (popups.length === 0) return false;
  const owned = own?.closest("[data-base-ui-portal]") ?? own;

  let triggers: Element[] | undefined;
  return popups.some((popup) => {
    if (
      popup.contains(element) ||
      owned?.contains(popup) ||
      popup.closest(
        `${unavailable}, [popover="manual"], [data-overlay-ambient]`,
      )
    )
      return false;
    const portal = popup.closest("[data-base-ui-portal]");
    // Nested Base UI portals stay in their parent's portal. Allow a preview
    // inside the active interaction, not a background preview over its menu.
    if (portal?.contains(element)) return false;
    // A Select's listbox lives inside its presentation popup. Don't mistake an
    // inline list inside a larger dialog for another overlay.
    const surface = popup.closest("[data-open]");
    const positioned =
      surface === popup || surface?.getAttribute("role") === "presentation";
    // Base UI marks interactive popups open; closing surfaces no longer own
    // interaction or focus. Custom completions expose an accessible owner link.
    if (portal && positioned) return true;
    if (!popup.id) return false;
    if (!triggers)
      triggers = [
        ...document.querySelectorAll("[aria-haspopup][aria-controls]"),
      ];
    return triggers.some(
      (trigger) =>
        trigger.getAttribute("aria-expanded") !== "false" &&
        trigger.getAttribute("aria-controls")?.split(/\s+/).includes(popup.id),
    );
  });
}

/** Open/close need not move focus or the pointer; watch the existing DOM state. */
export function observeOverlays(
  update: () => void,
  root: Node | null = typeof document === "undefined" ? null : document.body,
) {
  if (!root) return () => {};
  const observer = new MutationObserver(update);
  observer.observe(root, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: [
      "aria-modal",
      "aria-hidden",
      "inert",
      "hidden",
      "open",
      "aria-expanded",
      "aria-haspopup",
      "aria-controls",
      "data-open",
      "data-closed",
      "data-ending-style",
    ],
  });
  return () => observer.disconnect();
}
