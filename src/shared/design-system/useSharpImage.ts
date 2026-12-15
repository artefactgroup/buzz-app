import { useEffect, useState } from "react";
import type { ReadyImage } from "./useReadyImage";
import { watchDensity } from "./watch-density";

// WebKit shrinks an image to its box in one step, sampling only some of its
// pixels. A 128px custom emoji drawn at 16px on a 1x display loses most of
// them: thin lines break up and the art looks smaller and blocky. Shrinking it
// by halves first, then drawing it at the box's exact device pixels, keeps
// every pixel's share, as other browsers' filtering does.

// Original source and device-pixel side -> a shrunk copy's object URL, or
// undefined when the original is better left alone. Bounded by the emoji a
// session shows times the sizes it shows them at; each copy is a few KB.
const copies = new Map<string, Promise<string | undefined>>();

/** Relay media proxies and same-origin URLs can be read; other sites' images
 * can't be, without CORS. */
function readable(src: string) {
  const url = new URL(src, location.href);
  return url.origin === location.origin || !/^https?:$/.test(url.protocol);
}

/** SVG already draws sharp at any size. Animation lives in GIFs and in
 * animated PNG and WebP, whose animation chunk comes near the start; a copy
 * would keep only the first frame. */
async function keepsOriginal(blob: Blob) {
  if (blob.type === "image/svg+xml" || blob.type === "image/gif") return true;
  const head = new Uint8Array(await blob.slice(0, 4096).arrayBuffer());
  const text = String.fromCharCode(...head);
  return text.includes("acTL") || text.includes("ANIM");
}

function canvas(width: number, height: number) {
  const step = document.createElement("canvas");
  step.width = width;
  step.height = height;
  const context = step.getContext("2d");
  if (!context) throw new Error("No 2D canvas");
  context.imageSmoothingQuality = "high";
  return { step, context };
}

/** Halves `bitmap` while that stays above twice its fitted size, then draws
 * it centered in a `side` square, keeping its aspect ratio as `object-fit:
 * contain` does. */
function shrunk(bitmap: ImageBitmap, side: number) {
  const fit = side / Math.max(bitmap.width, bitmap.height);
  const width = Math.max(1, Math.round(bitmap.width * fit));
  const height = Math.max(1, Math.round(bitmap.height * fit));
  let source: CanvasImageSource = bitmap;
  let w = bitmap.width;
  let h = bitmap.height;
  while (w / 2 > width && h / 2 > height) {
    const { step, context } = canvas(Math.ceil(w / 2), Math.ceil(h / 2));
    context.drawImage(source, 0, 0, step.width, step.height);
    source = step;
    w = step.width;
    h = step.height;
  }
  const { step, context } = canvas(side, side);
  context.drawImage(
    source,
    (side - width) / 2,
    (side - height) / 2,
    width,
    height,
  );
  return step;
}

async function shrink(src: string, side: number) {
  const response = await fetch(src);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const blob = await response.blob();
  if (await keepsOriginal(blob)) return undefined;
  const bitmap = await createImageBitmap(blob);
  try {
    if (Math.max(bitmap.width, bitmap.height) <= side) return undefined;
    const png = await new Promise<Blob | null>((resolve) =>
      shrunk(bitmap, side).toBlob(resolve, "image/png"),
    );
    if (!png) throw new Error("The copy didn't encode");
    return URL.createObjectURL(png);
  } finally {
    bitmap.close();
  }
}

/** A failed read isn't kept, so the image's next load tries again. */
function copyOf(src: string, side: number) {
  const key = `${side}\n${src}`;
  let copy = copies.get(key);
  if (!copy) {
    copy = shrink(src, side).catch(() => {
      copies.delete(key);
      return undefined;
    });
    copies.set(key, copy);
  }
  return copy;
}

/** Hosts without these keep drawing the original. */
function canSharpen(src: string) {
  if (typeof ResizeObserver === "undefined" || !window.createImageBitmap)
    return false;
  return readable(src);
}

/** `element`'s larger drawn side in CSS pixels, without forcing layout. */
// The square copy is contained in the box, so it fills the shorter side.
function drawnBox({ contentRect }: ResizeObserverEntry) {
  return Math.min(contentRect.width, contentRect.height);
}

/** Hands `use` a copy of `src` shrunk to `element`'s drawn size in device
 * pixels, or undefined once the original is no bigger than that, again after
 * a resize or a move to a display of another density, until the returned stop
 * runs. Only the latest size's copy is handed over. */
function sharpenWhileShown(
  element: HTMLImageElement,
  src: string,
  use: (url: string | undefined) => void,
) {
  const natural = Math.max(element.naturalWidth, element.naturalHeight);
  let box = 0;
  let latest = 0;
  const refresh = () => {
    const request = ++latest;
    const side = Math.ceil(box * (window.devicePixelRatio || 1));
    if (!side || side >= natural) return use(undefined);
    void copyOf(src, side).then((url) => {
      if (request === latest) use(url);
    });
  };
  const observer = new ResizeObserver(([entry]) => {
    box = entry ? drawnBox(entry) : 0;
    refresh();
  });
  observer.observe(element);
  const unwatch = watchDensity(refresh);
  return () => {
    latest = -1;
    observer.disconnect();
    unwatch();
  };
}

/** For small artwork such as custom emoji: once `ready` has loaded, swaps in a
 * copy shrunk to the image's drawn size. Spread the result onto the `<img>`
 * in place of `ready.image`. */
export function useSharpImage(ready: ReadyImage) {
  const { status, image } = ready;
  const { src, ref } = image;
  const [copy, setCopy] = useState<{ src: string; url: string }>();
  useEffect(() => {
    const element = ref.current;
    if (status !== "loaded" || !element) return;
    if (!canSharpen(src)) return;
    return sharpenWhileShown(element, src, (url) =>
      setCopy(url ? { src, url } : undefined),
    );
  }, [status, src, ref]);
  if (copy?.src !== src) return image;
  // Paint the copy over the original instead of loading it as the source:
  // the source stays the relay URL that the native Download Image saves.
  return { ...image, style: { content: `url("${copy.url}")` } };
}
