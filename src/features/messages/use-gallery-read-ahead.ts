import { useEffect, useRef, type RefObject } from "react";
import { saveData } from "../relay/media";
import { isProxySource } from "./attachment-source";

/** Once the shown image has loaded, read its gallery neighbors' originals so
 * the next step paints from cache instead of waiting on a read. Only HTTP
 * proxy sources are prefetched: third-party URLs are never fetched
 * speculatively, and native custom-scheme sources (`buzz-media://`) are
 * skipped because WebKit refetches custom schemes per element, large originals
 * bypass the disk cache, and native reads run as uncancelled tasks. At most
 * two neighbors are held, and only while the gallery is open. */
export function useGalleryReadAhead(
  image: RefObject<HTMLImageElement | null>,
  source: string | undefined,
  neighbors: readonly (string | undefined)[],
) {
  const held = useRef<readonly (readonly [string, HTMLImageElement])[]>([]);
  const wanted: string[] = [];
  for (const neighbor of neighbors) {
    if (
      neighbor &&
      neighbor !== source &&
      isProxySource(neighbor) &&
      !wanted.includes(neighbor)
    )
      wanted.push(neighbor);
  }
  const key = wanted.join("\n");
  useEffect(() => {
    // The stage keys its image by source: wait on the element now shown.
    void source;
    const current = image.current;
    if (!key || !current || saveData() || typeof Image === "undefined") return;
    let active = true;
    const read = () => {
      if (!active) return;
      // Keep the previous step's reads until these exist: one of them may be
      // the image now on stage, still loading.
      held.current = key.split("\n").map((url) => {
        const kept = held.current.find(([read]) => read === url);
        if (kept) return kept;
        const element = new Image();
        element.decoding = "async";
        element.referrerPolicy = "no-referrer";
        element.src = url;
        return [url, element] as const;
      });
    };
    if (current.complete) read();
    else {
      current.addEventListener("load", read, { once: true });
      current.addEventListener("error", read, { once: true });
    }
    return () => {
      active = false;
      current.removeEventListener("load", read);
      current.removeEventListener("error", read);
    };
  }, [image, source, key]);
  useEffect(
    () => () => {
      held.current = [];
    },
    [],
  );
}
