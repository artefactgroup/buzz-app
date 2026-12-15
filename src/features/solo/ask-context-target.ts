import { messageBuzzLink } from "../messages/message-copy";
import { messageListOf } from "../messages/message-selection";
import { parseBuzzLink } from "../navigation/buzz-links";
import { safeLinkUrl } from "../relay/message-content";
import { plainText } from "../markdown/plain-text";

/** Resolve a dropped item to a link for the Ask draft. */
export function askContextTarget(node: Element | null, scope: string) {
  if (!node || node.closest("[inert], [hidden]")) return;
  // Linkable objects, including contributed sidebar rows, can expose their
  // existing permalink directly. Anchors need no Ask-specific integration.
  const linked = node.closest<HTMLElement>("[data-buzz-link], a[href]");
  const href =
    linked?.getAttribute("data-buzz-link") ?? linked?.getAttribute("href");
  if (
    linked &&
    !linked.closest('[aria-hidden="true"]') &&
    href &&
    (parseBuzzLink(href) || safeLinkUrl(href))
  ) {
    return {
      element: linked,
      link: href,
      label: "this item",
      title:
        linked.dataset.buzzLinkLabel ??
        linked.getAttribute("aria-label") ??
        linked.textContent?.trim() ??
        href,
    };
  }
  const header = node.closest<HTMLElement>(
    "[data-ask-thread], [role=tab][aria-controls]",
  );
  const panelId = header?.getAttribute("aria-controls");
  const panel = panelId
    ? document.getElementById(panelId)
    : header?.closest("[data-details-sheet-surface], aside");
  const root = panel?.querySelector<HTMLElement>("[data-ask-thread-root]");
  if (
    header &&
    (!root ||
      root.closest('[inert], [hidden], [aria-hidden="true"]') ||
      (panelId &&
        root.closest("[role=tabpanel], [data-details-sheet-surface]") !==
          panel))
  )
    return;
  const rowElement = node.closest<HTMLElement>("[data-message-id]");
  const surface = rowElement?.querySelector<HTMLElement>(
    ":scope > [data-layout]",
  );
  if (!header && surface && node !== rowElement && !surface.contains(node))
    return;
  const element = header ?? surface ?? rowElement;
  if (element?.closest('[aria-hidden="true"]')) return;
  const listElement = root ?? rowElement;
  const id = header
    ? root?.dataset.askThreadRoot
    : rowElement?.dataset.messageId;
  if (!element || !listElement || !id) return;
  const owner = messageListOf(listElement);
  if (owner?.list.scope !== scope) return;
  const row = owner.list.row(id);
  // Keep the internal message reference so Ask can save it as a post-back source.
  const link = row && messageBuzzLink(row, scope);
  if (link)
    return {
      element,
      link,
      label: header ? "this thread" : "this message",
      title:
        plainText(row?.content ?? "", { limit: 44 }) ||
        (header ? "Thread" : "Message"),
    };
}

export type AskContextTarget = NonNullable<ReturnType<typeof askContextTarget>>;
