import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect } from "react";
import { isApplePlatform } from "../shortcuts/format";

type ClickEvent = Pick<
  MouseEvent,
  "button" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
>;

/** Whether a click is the platform's primary modified left-click for opening
 * an external link in the browser (Command-click on macOS, Control-click elsewhere). */
export function isPrimaryModifiedClick(
  event: ClickEvent,
  platform = typeof navigator === "undefined" ? "" : navigator.platform,
): boolean {
  if (event.button !== 0 || event.altKey || event.shiftKey) return false;
  return isApplePlatform(platform)
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

/** Tauri's automatic external-link opener skips primary-modified clicks, so
 * open unhandled `<a href="http(s)://..." target="_blank">` links in the
 * system browser at the host bubble boundary. */
export function useOpenModifiedExternalLinks() {
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        !isTauri() ||
        !isPrimaryModifiedClick(event)
      )
        return;
      const target =
        event.target instanceof Element
          ? event.target
          : event.target instanceof Node
            ? event.target.parentElement
            : null;
      const anchor = target?.closest("a[href]");
      if (!(anchor instanceof HTMLAnchorElement)) return;
      if (anchor.target.toLowerCase() !== "_blank") return;
      const rawHref = anchor.getAttribute("href")?.trim();
      if (!rawHref || !/^https?:\/\//i.test(rawHref)) return;
      if (anchor.protocol !== "https:" && anchor.protocol !== "http:") return;
      event.preventDefault();
      void invoke("plugin:opener|open_url", { url: anchor.href }).catch(
        () => {},
      );
    };
    window.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("click", onClick);
    };
  }, []);
}
