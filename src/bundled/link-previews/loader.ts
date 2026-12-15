import type { Host, HostPagePreview } from "../../features/host/service";
import { previewable } from "./safety";

export type Page = Readonly<{
  url: string;
  title: string;
  description?: string;
  siteName?: string;
  image?: string;
}>;

const MAX_REDIRECTS = 5;
// The host admits one byte operation at a time, and its deadline includes the
// wait, so a second call in flight only queues where it can no longer be withdrawn.
const PARALLEL = 1;
const KEEP_PAGES = 200;
const KEEP_FAILURES = 200;
const FAILURE_COOLDOWN_MS = 5 * 60_000;
const KEEP_IMAGES = 60;
const MAX_IMAGE_BYTES = 4_000_000;
/** The side of the card's tile, as `SmallCard` draws it. Images are
 * resampled to it, at the screen's density, so a kept image costs the same
 * whatever the page served. */
export const THUMBNAIL_REM = 2.5;
const IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
]);

type Reader = Pick<Host, "readPage" | "requestBytes">;
type Resample = (image: Blob) => Promise<Blob | null>;

/** A centred square crop, as the card's `object-fit: cover` draws it. Null
 * when the image can't be decoded. WebKit encodes PNG rather than WebP, which
 * at this size is still small. */
async function thumbnail(image: Blob): Promise<Blob | null> {
  const bitmap = await createImageBitmap(image).catch(() => null);
  if (!bitmap) return null;
  const rem = Number.parseFloat(
    getComputedStyle(document.documentElement).fontSize,
  );
  const side = Math.ceil(THUMBNAIL_REM * rem * devicePixelRatio);
  const scale = side / Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = side;
  canvas.height = side;
  const context = canvas.getContext("2d");
  if (context) {
    context.imageSmoothingQuality = "high";
    const width = bitmap.width * scale;
    const height = bitmap.height * scale;
    context.drawImage(
      bitmap,
      (side - width) / 2,
      (side - height) / 2,
      width,
      height,
    );
  }
  bitmap.close();
  if (!context) return null;
  return new Promise((resolve) => canvas.toBlob(resolve, "image/webp", 0.8));
}
type Pending<T> = {
  promise: Promise<T | null>;
  controller: AbortController;
  users: number;
  started: boolean;
  done: boolean;
};
type PageEntry = Pending<Page> & { value?: Page };
type Held = Pending<string> & { ready?: string | null; kept: boolean };
type Waiter = { start(run: boolean): void; signal: AbortSignal };
export type Lease<T> = Readonly<{ value: Promise<T | null>; release(): void }>;
export type ImageLease = Readonly<{
  src: Promise<string | null>;
  release(): void;
}>;

/** Reads previews and their images through the host one at a time, newest
 * request first, checking every redirect hop with
 * `previewable` before asking again. A request whose last lease is released
 * while it waits never reaches the host; one already under way finishes, so a
 * card that remounts joins it. Pages are kept for the session and
 * failures for a short cooldown. Image `src` values are only ever `blob:`
 * URLs, so the web view never fetches a page-chosen address. */
export function createLoader(
  host: Reader | undefined,
  now = Date.now,
  resample: Resample = thumbnail,
) {
  const readPage = host?.readPage?.bind(host);
  const requestBytes = host?.requestBytes?.bind(host);
  const pages = new Map<string, PageEntry>();
  const failures = new Map<string, number>();
  const imageFailures = new Map<string, number>();
  const images = new Map<string, Held>();
  const waiting: Waiter[] = [];
  let active = 0;
  let stopped = false;

  /** Hands a finished run's place straight to the newest waiter, so `active`
   * counts places rather than runs. */
  async function slot<T>(
    signal: AbortSignal,
    run: () => Promise<T>,
  ): Promise<T | null> {
    if (stopped || signal.aborted) return null;
    if (active >= PARALLEL) {
      const started = await new Promise<boolean>((resolve) => {
        const waiter: Waiter = { start: resolve, signal };
        waiting.push(waiter);
        signal.addEventListener(
          "abort",
          () => {
            const at = waiting.indexOf(waiter);
            if (at < 0) return;
            waiting.splice(at, 1);
            resolve(false);
          },
          { once: true },
        );
      });
      if (!started) return null;
    } else active++;
    try {
      return stopped || signal.aborted ? null : await run();
    } finally {
      const next = waiting.pop();
      if (next) next.start(true);
      else active--;
    }
  }

  /** Follows redirects one checked hop at a time; `ask` returns the next
   * location to try, a final value, or null. */
  async function follow<T>(
    start: string,
    entry: Pending<T>,
    ask: (url: URL) => Promise<{ location: string } | { value: T } | null>,
  ): Promise<T | null> {
    let current = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const target = previewable(current);
      if (!target || stopped) return null;
      const reply = await slot(entry.controller.signal, () => {
        entry.started = true;
        return ask(target);
      });
      if (!reply) return null;
      if ("value" in reply) return reply.value;
      try {
        current = new URL(reply.location, target).href;
      } catch {
        return null;
      }
    }
    return null;
  }

  const toPage = (url: string, preview: HostPagePreview): Page | null => {
    const title = preview.title?.trim();
    if (!title) return null;
    const image = preview.image && previewable(preview.image)?.href;
    return {
      url,
      title,
      ...(preview.description ? { description: preview.description } : {}),
      ...(preview.siteName ? { siteName: preview.siteName } : {}),
      ...(image ? { image } : {}),
    };
  };

  const failedRecently = (url: string, cache = failures) => {
    const until = cache.get(url);
    if (until === undefined) return false;
    if (until > now()) return true;
    cache.delete(url);
    return false;
  };
  const fail = (url: string, cache = failures) => {
    cache.delete(url);
    cache.set(url, now() + FAILURE_COOLDOWN_MS);
    for (const old of cache.keys()) {
      if (cache.size <= KEEP_FAILURES) break;
      cache.delete(old);
    }
  };
  const touch = <T>(cache: Map<string, T>, key: string, value: T) => {
    cache.delete(key);
    cache.set(key, value);
  };

  const loadPage = (url: string, entry: Pending<Page>) =>
    follow(url, entry, async (target) => {
      if (!readPage) return null;
      const reply = await readPage(target.href, { timeoutMs: 10_000 });
      if (reply.status >= 300 && reply.status < 400)
        return reply.location ? { location: reply.location } : null;
      return reply.preview
        ? { value: toPage(target.href, reply.preview) }
        : null;
    }).catch(() => null);

  const revoke = (held: Held) =>
    void held.promise.then((src) => src && URL.revokeObjectURL(src));
  const revokeIfUnused = (held: Held) => {
    if (!held.kept && held.users === 0) revoke(held);
  };

  // A pending image stays, so a card that remounts joins its read.
  const evictImages = () => {
    for (const [old, value] of images) {
      if (images.size <= KEEP_IMAGES) break;
      if (!value.done) continue;
      images.delete(old);
      value.kept = false;
      revokeIfUnused(value);
    }
  };

  const loadImage = (url: string, entry: Pending<string>) =>
    follow(url, entry, async (target) => {
      if (!requestBytes) return null;
      const reply = await requestBytes({
        url: target.href,
        maxBytes: MAX_IMAGE_BYTES,
        timeoutMs: 8000,
      });
      const header = (name: string) =>
        Object.entries(reply.headers).find(
          ([key]) => key.toLowerCase() === name,
        )?.[1];
      if (reply.status >= 300 && reply.status < 400) {
        const location = header("location");
        return location ? { location } : null;
      }
      const type = (header("content-type") ?? "")
        .split(";")[0]
        ?.trim()
        .toLowerCase();
      if (
        reply.status !== 200 ||
        !reply.body.byteLength ||
        !type ||
        !IMAGE_TYPES.has(type) ||
        stopped
      )
        return null;
      const small = await resample(
        new Blob([reply.body as BlobPart], { type }),
      );
      return small && !stopped ? { value: URL.createObjectURL(small) } : null;
    }).catch(() => null);

  const none = { value: Promise.resolve(null), release() {} };

  return {
    available: !!readPage,
    /** What this session already knows of the page: the page, null after a
     * recent failure, or undefined while it is unknown or still loading. */
    peek(url: string): Page | null | undefined {
      const value = pages.get(url)?.value;
      if (value) return value;
      return failedRecently(url) ? null : undefined;
    },
    /** The image's `blob:` URL when it has already loaded, or null after a
     * recent failure. */
    peekImage(url: string): string | null | undefined {
      const ready = images.get(url)?.ready;
      if (ready) return ready;
      return failedRecently(url, imageFailures) ? null : undefined;
    },
    /** A lease on the page's preview. Releasing the last lease before the
     * read finishes withdraws it. */
    page(url: string): Lease<Page> {
      if (!readPage || stopped || failedRecently(url)) return none;
      let entry = pages.get(url);
      if (entry) touch(pages, url, entry);
      else {
        const controller = new AbortController();
        const created: PageEntry = {
          promise: Promise.resolve(null),
          controller,
          users: 0,
          started: false,
          done: false,
        };
        created.promise = loadPage(url, created);
        entry = created;
        pages.set(url, created);
        void created.promise.then((value) => {
          created.done = true;
          if (pages.get(url) !== created) return;
          if (controller.signal.aborted) pages.delete(url);
          else if (!value) {
            pages.delete(url);
            if (!stopped) fail(url);
          } else {
            created.value = value;
            for (const [key, old] of pages) {
              if (pages.size <= KEEP_PAGES) break;
              if (old.done) pages.delete(key);
            }
          }
        });
      }
      const leased = entry;
      leased.users++;
      let released = false;
      return {
        value: leased.promise,
        release() {
          if (released) return;
          released = true;
          leased.users--;
          if (leased.users > 0 || leased.started) return;
          leased.controller.abort();
          if (pages.get(url) === leased) pages.delete(url);
        },
      };
    },
    /** A lease on the image's `blob:` URL. The cache keeps at most
     * `KEEP_IMAGES` for reuse, but a URL is revoked only once it has left the
     * cache and every lease on it is released. */
    image(url: string): ImageLease {
      if (!requestBytes || stopped || failedRecently(url, imageFailures))
        return { src: Promise.resolve(null), release() {} };
      let held = images.get(url);
      if (held) touch(images, url, held);
      else {
        const entry: Held = {
          promise: Promise.resolve(null),
          controller: new AbortController(),
          users: 0,
          started: false,
          done: false,
          kept: true,
        };
        entry.promise = loadImage(url, entry);
        held = entry;
        images.set(url, entry);
        void entry.promise.then((src) => {
          entry.done = true;
          entry.ready = src;
          if (src === null && images.get(url) === entry) {
            images.delete(url);
            entry.kept = false;
          }
          if (src === null && !entry.controller.signal.aborted && !stopped)
            fail(url, imageFailures);
          evictImages();
        });
        evictImages();
      }
      const leased = held;
      leased.users++;
      let released = false;
      return {
        src: leased.promise,
        release() {
          if (released) return;
          released = true;
          leased.users--;
          if (leased.users === 0 && !leased.started) {
            leased.controller.abort();
            leased.kept = false;
            if (images.get(url) === leased) images.delete(url);
          }
          revokeIfUnused(leased);
        },
      };
    },
    stop() {
      stopped = true;
      for (const held of images.values()) {
        held.kept = false;
        revoke(held);
      }
      images.clear();
      pages.clear();
      failures.clear();
      imageFailures.clear();
      for (const waiter of waiting.splice(0)) waiter.start(false);
    },
  };
}
export type Loader = ReturnType<typeof createLoader>;
