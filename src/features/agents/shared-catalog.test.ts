import { expect, it } from "vitest";
import type { EventData, ReadFilter } from "../relay/events";
import { AGENT_CATALOG_KIND } from "./catalog-envelope";
import { SharedCatalog } from "./shared-catalog";

const listing = (index: number): EventData => ({
  id: index.toString(16).padStart(64, "0"),
  pubkey: "a".repeat(64),
  created_at: 10_000 - index,
  kind: AGENT_CATALOG_KIND,
  content: "{}",
  tags: [["d", `agent-${index}`]],
});

/** A catalog of `size` listings, newest first, whose reads wait to be
 * answered and stop when aborted. */
function relay(size: number) {
  const catalog = Array.from({ length: size }, (_, index) => listing(index));
  const waiting: Array<() => void> = [];
  const read = (
    [filter]: readonly ReadFilter[],
    { signal }: { signal?: AbortSignal } = {},
  ) =>
    new Promise<readonly EventData[]>((resolve, reject) => {
      const until = (filter as { until?: number }).until;
      const start = until === undefined ? 0 : 10_000 - until + 1;
      signal?.addEventListener("abort", () =>
        reject(new DOMException("Aborted", "AbortError")),
      );
      waiting.push(() =>
        resolve(catalog.slice(start, start + (filter?.limit ?? 0))),
      );
    });
  return {
    read,
    /** Answers every read waiting now, then lets the catalog take its turn. */
    async answer() {
      for (const respond of waiting.splice(0)) respond();
      await new Promise((resolve) => setTimeout(resolve));
    },
  };
}

it("keeps reading to the end when a refresh interrupts a search", async () => {
  const source = relay(450);
  const catalog = new SharedCatalog(source);
  const searching = catalog.all();
  const browsing = catalog.refresh();
  for (let page = 0; page < 3; page += 1) await source.answer();

  await expect(searching).resolves.toBeUndefined();
  await expect(browsing).resolves.toBeUndefined();
  expect(catalog.snapshot()).toMatchObject({
    complete: true,
    loading: false,
    failed: false,
  });
  expect(catalog.snapshot().events).toHaveLength(450);
});

it("reads one page when nothing is searching", async () => {
  const source = relay(450);
  const catalog = new SharedCatalog(source);
  void catalog.refresh();
  void catalog.refresh();
  await source.answer();
  await source.answer();

  expect(catalog.snapshot()).toMatchObject({
    complete: false,
    loading: false,
  });
  expect(catalog.snapshot().events).toHaveLength(200);
});

it("stops reading on once a search is released, and browses one page after", async () => {
  const source = relay(650);
  const catalog = new SharedCatalog(source);
  void catalog.all();
  await source.answer();
  catalog.release();
  // The page already asked for still lands; no page after it is read.
  await source.answer();
  await source.answer();
  expect(catalog.snapshot()).toMatchObject({ complete: false, loading: false });
  expect(catalog.snapshot().events).toHaveLength(400);

  void catalog.refresh();
  await source.answer();
  await source.answer();
  expect(catalog.snapshot()).toMatchObject({ complete: false, loading: false });
  expect(catalog.snapshot().events).toHaveLength(200);
});
