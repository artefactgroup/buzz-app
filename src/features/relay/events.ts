import {
  getEventHash,
  verifyEvent,
  verifiedSymbol,
  type Event,
  type VerifiedEvent,
} from "nostr-tools";
import { ByteLru } from "./budget.ts";
/** A relay event whose signature has been verified at the transport boundary. */
export type RelayEvent = VerifiedEvent;
/** Event payload shared by locally authored intent and verified relay records.
 * Only RelayEvent carries signature verification; local intent never establishes relay authority. */
export type EventData = Readonly<
  Pick<RelayEvent, "id" | "pubkey" | "created_at" | "kind" | "content" | "tags">
>;
export type ReadFilter = Readonly<{
  kinds?: readonly number[];
  ids?: readonly string[];
  /** NIP-01 single-letter tag filters, including references (#e/#a) and topics (#t). */
  [tag: `#${string}`]: readonly string[] | undefined;
  limit: number;
  authors?: readonly string[];
  /** Read from the writer when resolving uncertain publication or admission. */
  consistency?: "strong";
  /** NIP-AR artifact reads: current heads only, or a `d`'s revision history. */
  artifact?: "current" | "history";
  /** NIP-AR artifact page offset (≤ 10,000). */
  offset?: number;
  until?: number;
  since?: number;
  "#h"?: readonly string[];
  "#d"?: readonly string[];
  "#p"?: readonly string[];
  /** Buzz relay extensions for channel history windows. */
  top_level?: boolean;
  include_aux?: boolean;
  include_summaries?: boolean;
  before_id?: string;
  /** HTTP bridge finite search, home-feed, and thread traversal extensions. */
  search?: string;
  search_mode?: "prefix" | "fulltext";
  /** Only for relays advertising `buzz-search-sort`. */
  search_sort?: "newest";
  /** Only for relays advertising `buzz-search-from`, alongside non-empty `search`. */
  search_from?: "people" | "agents";
  page?: number;
  feed_types?: readonly string[];
  thread_window?: boolean;
  depth_limit?: number;
}>;
// Identity-only evidence for immutable records owned by this admission boundary.
// Neither a caller-provided nostr-tools symbol nor a copied record is proof.
const admitted = new WeakSet<object>();
export function hasEventProof(event: EventData): boolean {
  return admitted.has(event);
}

export function eventDto(value: unknown): RelayEvent {
  const owned = wireEvent(value);
  if (!verifyEvent(owned)) throw invalidEvent();
  return admit(owned);
}

/** A whole query response; one bad event rejects it, as relay reads do. */
export function eventsDto(value: unknown): RelayEvent[] {
  if (!Array.isArray(value))
    throw new Error("Relay response is not an event array");
  return value.map(eventDto);
}

/** Checks that each `sig` is a BIP-340 signature over `id` by `pubkey`; one result per claim. */
export type SignatureVerifier = (
  claims: readonly Readonly<Pick<Event, "id" | "pubkey" | "sig">>[],
  signal?: AbortSignal,
) => Promise<readonly boolean[]>;

export const SIGNATURE_CHECK_TIMEOUT_MS = 15_000;

/** One owner's bounded proof memo (an HTTP connection, or a live subscription
 * across its reconnects), not an event/result cache. Only a matching content
 * hash AND exact signature can reuse a successful verification. Retains no
 * payload, authorization, freshness or caller-supplied proof symbols.
 * `prepare` does the synchronous wire/hash checks per event and `settle` sends
 * the memo misses to the host's `SignatureVerifier` in one call. */
export function createEventVerifier(
  signatures: SignatureVerifier,
  entries = 8192,
): EventVerifier {
  // Idle sessions periodically re-read the same events. An LRU smaller than that
  // working set misses on every in-order re-read, so keep it well above it.
  const proofs = new ByteLru<string>(entries, entries * 192);
  const proven = (event: Event) => proofs.get(event.id) === event.sig;
  const remember = (event: Event) => {
    // A resume never replays an ephemeral event, so its proof would rarely hit.
    if (event.kind < 20000 || event.kind >= 30000)
      proofs.set(event.id, event.sig, 192); // fixed ASCII id (64) + signature (128)
  };
  const prepare = (value: unknown): PreparedEvent => {
    const event = wireEvent(value);
    if (getEventHash(event) !== event.id) throw invalidEvent();
    return event as PreparedEvent;
  };
  const settle = async (
    events: readonly PreparedEvent[],
    signal?: AbortSignal,
  ): Promise<(RelayEvent | undefined)[]> => {
    signal?.throwIfAborted();
    const pending = events.filter((event) => !proven(event));
    const valid = pending.length
      ? await signatures(
          pending.map(({ id, pubkey, sig }) => ({ id, pubkey, sig })),
          signal,
        )
      : [];
    signal?.throwIfAborted();
    if (valid.length !== pending.length) throw invalidEvent();
    const rejected = new Set(
      pending.filter((_, index) => valid[index] !== true),
    );
    return events.map((event) => {
      if (rejected.has(event)) return undefined;
      remember(event);
      event[verifiedSymbol] = true;
      return admit(event as VerifiedEvent);
    });
  };
  return { prepare, settle };
}

declare const prepared: unique symbol;
/** A well-formed wire copy whose id matches its hash; its signature is unchecked.
 * Only `EventVerifier.prepare` produces one. */
export type PreparedEvent = Event & { readonly [prepared]: true };

export type EventVerifier = Readonly<{
  prepare(value: unknown): PreparedEvent;
  /** One result per input; invalid signatures have no proof. Host failures reject. */
  settle(
    events: readonly PreparedEvent[],
    signal?: AbortSignal,
  ): Promise<(RelayEvent | undefined)[]>;
}>;

const invalidEvent = () =>
  new Error("Relay supplied a malformed or invalidly signed event");

/** The wire fields of a well-formed event, copied and not yet verified. */
function wireEvent(value: unknown): Event {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw invalidEvent();
  const raw = value as Record<string, unknown>;
  // nostr-tools validates only typeof number here. JSON overflow becomes Infinity
  // and hashes as null; fractions/unsafe integers cannot be protocol timestamps.
  if (
    typeof raw.created_at !== "number" ||
    !Number.isSafeInteger(raw.created_at) ||
    raw.created_at < 0 ||
    typeof raw.kind !== "number" ||
    !Number.isInteger(raw.kind) ||
    raw.kind < 0 ||
    raw.kind > 65535 ||
    typeof raw.id !== "string" ||
    !/^[0-9a-f]{64}$/.test(raw.id) ||
    typeof raw.pubkey !== "string" ||
    !/^[0-9a-f]{64}$/.test(raw.pubkey) ||
    typeof raw.sig !== "string" ||
    !/^[0-9a-f]{128}$/.test(raw.sig) ||
    typeof raw.content !== "string" ||
    !Array.isArray(raw.tags) ||
    raw.tags.some(
      (tag) =>
        !Array.isArray(tag) || tag.some((item) => typeof item !== "string"),
    )
  )
    throw invalidEvent();
  // Copy only wire fields before verification. Never trust a cached verification
  // symbol from a caller-owned object whose signed bytes may have changed.
  return {
    id: raw.id,
    pubkey: raw.pubkey,
    sig: raw.sig,
    created_at: raw.created_at,
    kind: raw.kind,
    content: raw.content,
    tags: raw.tags.map((tag: string[]) => [...tag]),
  };
}

function admit(owned: VerifiedEvent): RelayEvent {
  for (const tag of owned.tags) Object.freeze(tag);
  Object.freeze(owned.tags);
  Object.freeze(owned);
  admitted.add(owned);
  return owned;
}

export const tag = (event: RelayEvent, name: string) =>
  event.tags.find((entry) => entry[0] === name)?.[1];
export const hasTag = (event: RelayEvent, name: string, value: string) =>
  event.tags.some((entry) => entry[0] === name && entry[1] === value);

/** Later created_at wins; ties break on lower id so replay order cannot flip the result. */
export function newer<T extends Pick<EventData, "created_at" | "id">>(
  current: T | undefined,
  candidate: T,
): T {
  return !current ||
    candidate.created_at > current.created_at ||
    (candidate.created_at === current.created_at && candidate.id < current.id)
    ? candidate
    : current;
}
