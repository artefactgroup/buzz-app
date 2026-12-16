import { cachedByteSize } from "./budget";
import type { ConfirmedRoster } from "./channel-roster-persistence";
import {
  channelJoinRole,
  channelTtl,
  channelVisibility,
} from "./channel-details-protocol";
import { huddleParent } from "../huddle/lifecycle";
import { soloLabels } from "../solo/labels";
import { objectBody } from "./body";
import { newer, hasTag, tag, type RelayEvent } from "./events";
import type { ChannelSummary } from "./contracts";
import { channelIdentity } from "./channel-labels";
import { freezeArray } from "../../shared/freeze-array.ts";
import {
  firstListCounts,
  listMembershipAuthority,
  metadataMembershipAuthority,
  listCommunityMatches,
  metadataCommunity,
} from "./membership-authority";

type Held = {
  event: RelayEvent;
  cached: boolean;
  observedAt?: number | undefined;
  receivedAt?: number | undefined;
};

const names = new WeakMap<RelayEvent, string | undefined>();
/** Display name from signed channel metadata; the content body overrides the tag. */
export function metadataName(event: RelayEvent): string | undefined {
  if (names.has(event)) return names.get(event);
  const body = objectBody(event.content);
  const name =
    typeof body?.name === "string" && body.name
      ? body.name
      : tag(event, "name") || undefined;
  names.set(event, name);
  return name;
}

const noMembers: readonly string[] = Object.freeze([]);

/** Distinct valid member keys of a signed roster, optionally with one role. */
function rosterKeys(roster: RelayEvent, role?: string): readonly string[] {
  // biome-ignore lint/plugin: signed roster members stay frozen in production; frozen arrays count as stable
  return Object.freeze(
    [
      ...new Set(
        roster.tags.flatMap(([name, value, , hint]) =>
          name === "p" &&
          value &&
          /^[0-9a-f]{64}$/.test(value) &&
          (!role || hint === role)
            ? [value]
            : [],
        ),
      ),
    ].sort(),
  );
}

/** A Solo chat: a stream carrying the Solo label. Never access. */
export function soloChannelMetadata(event: RelayEvent): boolean {
  return (
    tag(event, "t") === "stream" && soloLabels(channelIdentity(event).labels)
  );
}

// Per signed metadata event: every access check of a public channel asks.
const opens = new WeakMap<RelayEvent, boolean>();
/** Explicit signed public metadata: readable and joinable by any viewer. */
export function openMetadata(event: RelayEvent): boolean {
  let open = opens.get(event);
  if (open === undefined) {
    open =
      event.tags.some(([name]) => name === "public") &&
      !event.tags.some(([name]) => name === "private" || name === "hidden") &&
      !event.tags.some(([name, value]) => name === "t" && value === "dm");
    opens.set(event, open);
  }
  return open;
}

/** A Set that reports each change it takes. */
class CountedSet<T> extends Set<T> {
  constructor(private readonly changed: () => void) {
    super();
  }
  override add(value: T) {
    if (!this.has(value)) this.changed();
    return super.add(value);
  }
  override delete(value: T) {
    const deleted = super.delete(value);
    if (deleted) this.changed();
    return deleted;
  }
  override clear() {
    if (this.size) this.changed();
    super.clear();
  }
}

/** A Map that reports each change it takes. */
class CountedMap<K, V> extends Map<K, V> {
  constructor(private readonly changed: () => void) {
    super();
  }
  override set(key: K, value: V) {
    if (!this.has(key) || this.get(key) !== value) this.changed();
    return super.set(key, value);
  }
  override delete(key: K) {
    const deleted = super.delete(key);
    if (deleted) this.changed();
    return deleted;
  }
  override clear() {
    if (this.size) this.changed();
    super.clear();
  }
}

/** NIP-29 discovery: relay-authored replaceable metadata (39000) and rosters
 * (39002), the latter signed by a channel's membership authority instead when
 * the relay supports NIP-MA and the channel's metadata names one. */
export class DiscoveryState {
  /** Counts changes to the state `get` reads, so `readable` can reuse its
   * last result: catch-up repeats lookups that change nothing. Every field
   * `get` reads must be counted. */
  private changes = 0;
  get revision() {
    return this.changes;
  }
  private readonly changed = () => {
    this.changes++;
  };
  private lastReadable:
    | { changes: number; channels: readonly ChannelSummary[] }
    | undefined;
  private denied = new CountedSet<string>(this.changed);
  /** Denied only because a complete read omitted them; a later one can list them again. */
  private absent = new CountedSet<string>(this.changed);
  /** Denied by the relay's answer for the channel itself (see `revoked`). */
  private revokedIds = new Set<string>();
  /** Fresh public resolution can restore reading while membership remains denied. */
  private confirmedPreviews = new CountedSet<string>(this.changed);
  private suspended = new CountedSet<string>(this.changed);
  private closed = false;
  private get complete() {
    return this.closed;
  }
  private set complete(value: boolean) {
    if (value !== this.closed) this.changed();
    this.closed = value;
  }
  private cached = new CountedSet<string>(this.changed);
  accessRevision = 0;
  /** A scan that drops evidence cannot certify completeness. */
  overflowRevision = 0;
  private rosters = new CountedMap<string, RelayEvent>(this.changed);
  private rosterObservations = new Map<string, number>();
  private changedSavedChannels = new Set<string>();
  private metadata = new CountedMap<string, RelayEvent>(this.changed);
  private creations = new CountedMap<string, RelayEvent>(this.changed);
  /** Solo chats this device started whose signed metadata and roster have not
   * both arrived. Local display and intent only: never saved, never proof.
   * It stands in for access only until a signed roster decides it. */
  private starting = new CountedMap<string, ChannelSummary>(this.changed);
  private retainedBytes = 0;
  private rejectedVersions = new Map<
    string,
    Pick<RelayEvent, "id" | "created_at">
  >();
  /** NIP-MA: per channel, then per signer, the newest roster signed by a
   * key other than the relay's, waiting for the channel's metadata to say
   * whether that key is its membership authority. Counted in the byte
   * budget. Never access; never saved. */
  private held = new Map<string, Map<string, Held>>();
  /** NIP-MA: each channel's authority chain: the key that signs its lists,
   * or null while the relay does. Until a list settles it, the channel's
   * metadata names it. After that only signed lists move it: the
   * authority's handoff to another key or back to the relay, or, while the
   * relay holds the channel, an upgrade signed by an owner or the creator. */
  private chains = new Map<
    string,
    { authority: string | null; settled: boolean }
  >();
  private moved = new Set<string>();
  constructor(
    readonly viewer: string,
    readonly relayAuthor: string,
    readonly maxBytes = 256 * 1024 * 1024,
    /** The relay supports NIP-MA: a channel whose metadata names a
     * membership authority has its roster signed by that key instead. */
    readonly membershipAuthority = false,
    /** The relay's community from NIP-11, for a channel whose metadata
     * carries none (relays from before every 39000 had one). */
    readonly relayCommunity?: string,
  ) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
      throw new Error("Invalid discovery byte budget");
  }
  private store(
    map: Map<string, RelayEvent>,
    id: string,
    event: RelayEvent,
  ): boolean {
    const previous = map.get(id);
    const bytes =
      this.retainedBytes +
      cachedByteSize(event) -
      (previous ? cachedByteSize(previous) : 0);
    if (bytes > this.maxBytes) {
      this.overflowRevision++;
      return false;
    }
    this.invalidateSummary(id);
    map.set(id, event);
    this.retainedBytes = bytes;
    return true;
  }
  private olderThanRejected(event: RelayEvent, id: string): boolean {
    const rejected = this.rejectedVersions.get(`${event.kind}:${id}`);
    return (
      !!rejected &&
      (event.created_at < rejected.created_at ||
        (event.created_at === rejected.created_at && event.id > rejected.id))
    );
  }
  /** Who signs this channel's roster now: its membership authority when the
   * relay supports NIP-MA and the channel has one, else the relay. Unknown
   * metadata answers the relay. */
  rosterSigner(id: string): string {
    return (
      (this.membershipAuthority && this.chains.get(id)?.authority) ||
      this.relayAuthor
    );
  }
  /** The keys whose lists can count for this channel now, for a read's
   * `authors`: its roster signer, whose latest list is its handoff once it
   * hands off; the signer of the list it holds, which stays the list after a
   * handoff until the next authority publishes; and, while the relay holds
   * the channel but its metadata names an authority, the owners and creator
   * who could have signed the upgrade. */
  rosterAuthors(id: string): string[] {
    const authors = new Set([this.rosterSigner(id)]);
    const roster = this.rosters.get(id);
    if (roster) authors.add(roster.pubkey);
    const chain = this.membershipAuthority ? this.chains.get(id) : undefined;
    if (chain?.authority === null && this.behind(id)) {
      for (const owner of roster ? this.parse(roster).owners : [])
        authors.add(owner);
      const creator = this.creator(id);
      if (creator) authors.add(creator);
    }
    return [...authors];
  }
  /** NIP-MA: the channel's metadata names an authority (or none) other than
   * the one its settled chain reached, so this session missed a signed step:
   * a handoff, which the outgoing authority's latest list holds, or an
   * upgrade. Reading `rosterAuthors` again takes the next step. */
  behind(id: string): boolean {
    const chain = this.membershipAuthority ? this.chains.get(id) : undefined;
    if (!chain?.settled) return false;
    const metadata = this.metadata.get(id);
    return (
      !!metadata &&
      (metadataMembershipAuthority(metadata) ?? null) !== chain.authority
    );
  }
  private creator(id: string): string | undefined {
    const metadata = this.metadata.get(id);
    const roster = this.rosters.get(id);
    return (
      (metadata && channelIdentity(metadata)?.creator) ||
      (roster && channelIdentity(roster)?.creator) ||
      undefined
    );
  }
  /** Whether a 39002 counts for its channel, whose metadata is known: from
   * its roster signer, or a step in the channel's authority chain. Whether
   * it is newer than the list held is checked where it is stored. */
  private counts(id: string, list: RelayEvent): boolean {
    const chain = this.membershipAuthority ? this.chains.get(id) : undefined;
    if (!chain) return list.pubkey === this.rosterSigner(id);
    if (!chain.settled)
      return firstListCounts(
        this.metadata.get(id),
        list,
        this.relayAuthor,
        true,
        this.relayCommunity,
      );
    if (
      list.pubkey !== this.relayAuthor &&
      !listCommunityMatches(
        list,
        metadataCommunity(this.metadata.get(id)) ?? this.relayCommunity,
      )
    )
      return false;
    const roster = this.rosters.get(id);
    // The list held counts again, such as a handoff the relay still serves.
    if (roster?.id === list.id) return true;
    const named = listMembershipAuthority(list);
    if (named === false) return false;
    if (list.pubkey === this.rosterSigner(id)) return true;
    // An upgrade: while the relay holds the channel, a list from an owner
    // of its current list, or from its creator, naming a key.
    if (chain.authority !== null || !named || list.pubkey === this.relayAuthor)
      return false;
    return (
      list.pubkey === this.creator(id) ||
      (!!roster && this.parse(roster).owners.includes(list.pubkey))
    );
  }
  /** After a list is taken: it settles the chain, and its
   * `membership_authority`, when another key's list carries one, moves the
   * channel to that key or back to the relay. */
  private advance(id: string, list: RelayEvent) {
    const chain = this.membershipAuthority ? this.chains.get(id) : undefined;
    if (!chain || !this.metadata.has(id)) return;
    chain.settled = true;
    const named =
      list.pubkey === this.relayAuthor
        ? undefined
        : listMembershipAuthority(list);
    if (named === undefined || named === false || named === chain.authority)
      return;
    chain.authority = named;
    this.moved.add(id);
    this.invalidateSummary(id);
  }
  /** Channels whose chain a signed list moved since the last call: the next
   * authority's own list may already be out, and the read that took the
   * handoff didn't ask for it. */
  takeMovedChains(): string[] {
    const moved = [...this.moved];
    this.moved.clear();
    return moved;
  }
  private hold(id: string, held: Held): void {
    const signers = this.held.get(id) ?? new Map<string, Held>();
    const previous = signers.get(held.event.pubkey);
    if (previous && newer(previous.event, held.event) !== held.event) return;
    const bytes =
      this.retainedBytes +
      cachedByteSize(held.event) -
      (previous ? cachedByteSize(previous.event) : 0);
    if (bytes > this.maxBytes) {
      this.overflowRevision++;
      return;
    }
    this.retainedBytes = bytes;
    signers.set(held.event.pubkey, held);
    this.held.set(id, signers);
  }
  /** Drops this channel's held rosters, or only those `keep` refuses. */
  private release(id: string, keep: (held: Held) => boolean = () => false) {
    const signers = this.held.get(id);
    if (!signers) return [];
    const released: Held[] = [];
    for (const [signer, held] of signers) {
      if (keep(held)) continue;
      signers.delete(signer);
      this.retainedBytes -= cachedByteSize(held.event);
      released.push(held);
    }
    if (!signers.size) this.held.delete(id);
    return released;
  }
  /** Whether a 39000/39002 comes from the key that speaks for it: metadata
   * from the relay; a roster from the channel's membership authority when
   * its metadata names one, else from the relay. A roster from another key
   * that arrives before the channel's metadata is held until it does. */
  private signedBy(
    event: RelayEvent,
    id: string,
    cached: boolean,
    observedAt: number | undefined,
    receivedAt: number | undefined,
  ): boolean {
    if (event.kind === 39000) return event.pubkey === this.relayAuthor;
    if (this.metadata.has(id)) return this.counts(id, event);
    if (event.pubkey === this.relayAuthor) return true;
    if (this.membershipAuthority)
      this.hold(id, { event, cached, observedAt, receivedAt });
    return false;
  }
  /** NIP-MA: a list from an earlier step of its channel's chain, such as a
   * handoff the relay keeps serving, that a newer list from another key has
   * replaced. It says whom that step listed, not who is listed now, so it
   * can't keep a channel the current list dropped the viewer from. */
  superseded(event: RelayEvent): boolean {
    if (!this.membershipAuthority || event.kind !== 39002) return false;
    const id = tag(event, "d");
    const held = id ? this.rosters.get(id) : undefined;
    return (
      !!held &&
      held.pubkey !== event.pubkey &&
      newer(held, event) === held &&
      held.id !== event.id
    );
  }
  /** A 39002 from a key whose list can count for its channel
   * (`rosterAuthors`). Taking it still checks the chain. */
  rosterSignedBy(event: RelayEvent): boolean {
    const id = event.kind === 39002 ? tag(event, "d") : undefined;
    return !!id && this.rosterAuthors(id).includes(event.pubkey);
  }
  /** Roster authors for these channels, for a read's `authors`. */
  rosterSigners(ids: Iterable<string>): string[] {
    return [...new Set([...ids].flatMap((id) => this.rosterAuthors(id)))];
  }
  /** How many lists a read of these channels' `rosterSigners` can return:
   * the relay serves the latest list of each author for each channel, and
   * handoffs stay served, so a key shared across channels (a service
   * authority) can have a list in several. One per channel off NIP-MA.
   * Callers drop lists whose signer isn't one of their own channel's
   * `rosterAuthors` (`rosterSignedBy`). */
  rosterCapacity(ids: Iterable<string>): number {
    const channels = [...new Set(ids)];
    return this.rosterSigners(channels).length * channels.length;
  }
  /** Whether a roster is held for metadata that may name its signer. */
  holds(id: string): boolean {
    return this.held.has(id);
  }
  /** Returns whether visible state changed. Events from other authors are ignored, not trusted. */
  accept(
    event: RelayEvent,
    cached = false,
    observedAt?: number,
    receivedAt = observedAt,
    scanObservations?: Set<string>,
  ): boolean {
    let changed = this.acceptSigned(
      event,
      cached,
      observedAt,
      receivedAt,
      scanObservations,
    );
    if (event.kind !== 39000) return changed;
    const id = tag(event, "d");
    if (!id || !this.metadata.has(id)) return changed;
    // Until a list settles the chain, metadata names the authority. After
    // that, metadata never moves it (NIP-MA: "an update to kind:39000 never
    // moves a reader's pin"); metadata naming another authority only marks
    // the chain `behind`, for the store to follow the signed steps.
    const chain = this.chains.get(id);
    if (this.membershipAuthority && !chain?.settled) {
      const named = metadataMembershipAuthority(this.metadata.get(id)) ?? null;
      if (chain?.authority !== named) {
        this.chains.set(id, { authority: named, settled: false });
        this.invalidateSummary(id);
      }
    }
    // A roster taken before the chain settled counts only if the chain the
    // metadata names would take it. A settled chain took its roster itself.
    const roster = this.rosters.get(id);
    if (roster && !this.chains.get(id)?.settled) {
      if (this.counts(id, roster)) this.advance(id, roster);
      else {
        const accessible = this.canAccess(id);
        this.invalidateSummary(id);
        this.retainedBytes -= cachedByteSize(roster);
        this.rosters.delete(id);
        this.rosterObservations.delete(id);
        this.cached.delete(id);
        if (accessible && !this.canAccess(id)) this.accessRevision++;
        changed = true;
      }
    }
    // Oldest first, since each list taken can move the chain to the next.
    const released = this.release(id).sort(
      (a, b) =>
        a.event.created_at - b.event.created_at ||
        (a.event.id < b.event.id ? 1 : -1),
    );
    for (const held of released)
      if (this.counts(id, held.event))
        changed =
          this.acceptSigned(
            held.event,
            held.cached,
            held.observedAt,
            held.receivedAt,
            scanObservations,
          ) || changed;
    return changed;
  }
  private acceptSigned(
    event: RelayEvent,
    cached = false,
    observedAt?: number,
    receivedAt = observedAt,
    scanObservations?: Set<string>,
  ): boolean {
    if (event.kind === 9007) {
      const id = tag(event, "h");
      const metadata = id && this.metadata.get(id);
      if (!id || !metadata || !huddleCreation(event, metadata)) return false;
      if (this.creations.get(id)?.id === event.id) return false;
      const stored = this.store(this.creations, id, event);
      if (stored && !cached) this.changedSavedChannels.add(id);
      return stored;
    }
    if (event.kind !== 39000 && event.kind !== 39002) return false;
    const id = tag(event, "d");
    if (!id || !this.signedBy(event, id, cached, observedAt, receivedAt))
      return false;
    const map = event.kind === 39002 ? this.rosters : this.metadata;
    const previous = map.get(id);
    const coordinate = `${event.kind}:${id}`;
    if (this.olderThanRejected(event, id)) return false;
    const next = newer(previous, event);
    const accessible = this.canAccess(id);
    if (next !== previous && !this.store(map, id, next)) {
      // Keep the version when its full body cannot fit. Older evidence cannot regrant access.
      if (previous)
        this.rejectedVersions.set(coordinate, {
          id: event.id,
          created_at: event.created_at,
        });
      if (
        previous &&
        (event.kind === 39002 || (!this.authorized(id) && !openMetadata(event)))
      )
        this.deny(id);
      return false;
    }
    if (next !== previous) this.rejectedVersions.delete(coordinate);
    // Only this version or a newer one confirms saved membership. An older
    // response must not promote a newer disk roster into write authority.
    const confirmed =
      event.kind === 39002 &&
      !cached &&
      (next !== previous || event.id === previous?.id) &&
      this.cached.delete(id);
    if (
      event.kind === 39002 &&
      !cached &&
      next.id === event.id &&
      observedAt !== undefined
    ) {
      if (hasTag(event, "p", this.viewer)) {
        const prior =
          next === previous ? (this.rosterObservations.get(id) ?? 0) : 0;
        const observed =
          receivedAt !== undefined && prior > receivedAt
            ? observedAt
            : Math.max(prior, observedAt);
        if (observed !== prior || confirmed) {
          if (next === previous && scanObservations) scanObservations.add(id);
          else this.changedSavedChannels.add(id);
        }
        this.rosterObservations.set(id, observed);
      } else this.rosterObservations.delete(id);
    }
    if (next === previous) return confirmed;
    if (!cached) this.changedSavedChannels.add(id);
    if (event.kind === 39000 && !this.open(id))
      this.confirmedPreviews.delete(id);
    if (event.kind === 39002) {
      this.advance(id, event);
      this.absent.delete(id);
      if (cached) this.cached.add(id);
      if (
        previous &&
        hasTag(previous, "p", this.viewer) &&
        !hasTag(event, "p", this.viewer)
      ) {
        this.denied.add(id);
        this.revokedIds.add(id);
      } else if (hasTag(event, "p", this.viewer)) this.regrant(id);
      // A signed roster without the viewer ends the start it stood in for.
      if (!hasTag(event, "p", this.viewer)) this.starting.delete(id);
    } else if (previous && !this.rosters.has(id) && this.open(id))
      this.regrant(id);
    if (this.authorized(id) || (event.kind === 39000 && this.open(id)))
      this.suspended.delete(id);
    if (this.metadata.has(id) && this.authorized(id)) this.starting.delete(id);
    if (accessible && !this.canAccess(id)) this.accessRevision++;
    return true;
  }
  /** Lists a Solo chat this device is creating until the relay confirms it. */
  start(channel: ChannelSummary) {
    if (this.metadata.has(channel.id) || this.rosters.has(channel.id)) return;
    this.starting.set(channel.id, Object.freeze({ ...channel, pending: true }));
  }
  /** Returns whether a started chat was still awaiting confirmation. */
  abandon(id: string): boolean {
    return this.starting.delete(id);
  }
  isPending(id: string): boolean {
    return this.starting.has(id);
  }
  /** A started chat no signed roster has decided yet. */
  private undecided(id: string) {
    return this.starting.has(id) && !this.rosters.has(id);
  }
  deny(id: string) {
    // A read can race the chat's own creation; only abandon() or a signed
    // roster ends a start.
    if (this.undecided(id)) return;
    // A relay denial outranks an omission that a later read could undo.
    this.absent.delete(id);
    if (!this.canAccess(id) && !this.suspended.has(id)) return;
    this.accessRevision++;
    this.suspended.delete(id);
    this.confirmedPreviews.delete(id);
    this.denied.add(id);
  }
  private regrant(id: string) {
    this.denied.delete(id);
    this.revokedIds.delete(id);
  }
  /** `deny`, on the relay's answer for this channel itself: a denied read of
   * it, or a removal. */
  revoke(id: string) {
    this.deny(id);
    if (this.denied.has(id)) this.revokedIds.add(id);
  }
  /** The relay ended the viewer's access to this channel itself: it denied a
   * read of the channel, or its roster dropped the viewer. That settles the
   * channel without a complete roster read. Not a channel a roster read only
   * omitted, nor one denied with every other when the roster was refused. */
  revoked(id: string): boolean {
    return this.revokedIds.has(id) && this.denied.has(id);
  }
  /** A CLOSED preview is unreadable pending fresh evidence, not permanently denied. */
  suspend(id: string): boolean {
    if (this.authorized(id) || !this.get(id)?.readOnly) return false;
    this.suspended.add(id);
    this.accessRevision++;
    return true;
  }
  suspendedChannels(): string[] {
    return [...this.suspended];
  }
  resume(id: string, metadata?: RelayEvent): boolean {
    const resumed = this.suspended.delete(id);
    if (
      this.denied.has(id) &&
      metadata?.kind === 39000 &&
      metadata.pubkey === this.relayAuthor &&
      tag(metadata, "d") === id &&
      !this.olderThanRejected(metadata, id) &&
      openMetadata(metadata) &&
      newer(this.metadata.get(id), metadata)?.id === metadata.id
    ) {
      const changed = !this.confirmedPreviews.has(id);
      this.confirmedPreviews.add(id);
      return resumed || changed;
    }
    return resumed;
  }
  /** A complete viewer-scoped roster read proves absence: rosters it omitted no longer include the viewer. */
  rosterVersions(): ReadonlyMap<string, RelayEvent> {
    return new Map(this.rosters);
  }
  /** Channels whose signed metadata is retained, joined or not. */
  metadataIds(): string[] {
    return [...this.metadata.keys()];
  }
  retain(
    ids: ReadonlySet<string>,
    started: ReadonlyMap<string, RelayEvent>,
  ): boolean {
    let changed = !this.complete;
    this.complete = true;
    // Keep the last signed version: an old replay cannot undo authoritative loss.
    // A NIP-CL pass reads system channels through their own opt-in filter
    // into the same complete set, so one absence rule covers them too.
    for (const [id, roster] of this.rosters) {
      if (!hasTag(roster, "p", this.viewer) || started.get(id) !== roster)
        continue;
      // A lagging read replica can omit a roster; a later complete read that
      // lists the same version again restores what omission alone revoked.
      if (ids.has(id)) {
        if (this.absent.delete(id)) {
          this.denied.delete(id);
          this.changedSavedChannels.add(id);
        }
      } else if (!this.denied.has(id)) {
        this.denied.add(id);
        this.absent.add(id);
        changed = true;
      }
    }
    if (changed) this.accessRevision++;
    return changed;
  }
  denyAll() {
    for (const id of [...this.held.keys()]) this.release(id);
    this.accessRevision++;
    this.complete = true;
    this.starting.clear();
    this.changedSavedChannels.clear();
    this.absent.clear();
    this.confirmedPreviews.clear();
    for (const id of [...this.rosters.keys(), ...this.metadata.keys()])
      this.denied.add(id);
  }
  /** A restored snapshot grants local display only for known signed channels.
   * Close the unknown-access boundary before hydrating content. Fresh exact
   * resolution still grants omitted/capped channels; cache is not roster completeness. */
  restrictToKnown() {
    if (this.complete) return;
    this.complete = true;
    this.accessRevision++;
  }
  /** Unknown is not denied until a complete roster or local snapshot closes that boundary. */
  canAccess(id: string): boolean {
    if (this.undecided(id)) return true;
    if (this.suspended.has(id)) return false;
    if (this.denied.has(id))
      return this.confirmedPreviews.has(id) && this.open(id);
    const roster = this.rosters.get(id);
    if (roster && this.parse(roster).member) return true;
    return (
      this.open(id) || (!roster && !this.metadata.has(id) && !this.complete)
    );
  }
  /** Explicit signed public metadata grants reading, never membership. */
  private open(id: string): boolean {
    const event = this.metadata.get(id);
    return !!event && openMetadata(event);
  }
  canParticipate(id: string): boolean {
    if (this.undecided(id)) return true;
    const roster = this.rosters.get(id);
    return (
      this.canAccess(id) &&
      !this.denied.has(id) &&
      !this.cached.has(id) &&
      (roster ? this.parse(roster).member : !this.complete && !this.open(id))
    );
  }
  canWrite(id: string): boolean {
    return this.canParticipate(id) && this.viewerRole(id) !== "guest";
  }
  // Per signed roster event, so a large roster is not parsed, sorted and
  // scanned for the (fixed) viewer again on every `get` or access check.
  private readonly parsed = new WeakMap<
    RelayEvent,
    {
      member: boolean;
      members: readonly string[];
      owners: readonly string[];
      viewerRole: ChannelSummary["viewerRole"];
    }
  >();
  private parse(roster: RelayEvent) {
    let parsed = this.parsed.get(roster);
    if (!parsed) {
      const entries = roster.tags.filter(
        ([key, value]) => key === "p" && value === this.viewer,
      );
      const role = entries.length === 1 ? entries[0]?.[3] : undefined;
      parsed = {
        member: entries.length > 0,
        members: rosterKeys(roster),
        owners: rosterKeys(roster, "owner"),
        // A contradictory guest entry cannot restore writing through another role.
        viewerRole: entries.some((entry) => entry[3] === "guest")
          ? "guest"
          : ["owner", "admin", "member", "bot"].includes(role ?? "")
            ? (role as ChannelSummary["viewerRole"])
            : undefined,
      };
      this.parsed.set(roster, parsed);
    }
    return parsed;
  }
  private viewerRole(id: string): ChannelSummary["viewerRole"] {
    const roster = this.rosters.get(id);
    return roster && this.parse(roster).viewerRole;
  }
  authorized(id: string): boolean {
    const roster = this.rosters.get(id);
    return !this.denied.has(id) && !!roster && this.parse(roster).member;
  }
  rosterVersion(id: string): RelayEvent | undefined {
    return this.rosters.get(id);
  }
  metadataVersion(id: string): RelayEvent | undefined {
    return this.metadata.get(id);
  }
  named(id: string): boolean {
    return this.metadata.has(id);
  }
  byteHeadroom(): number {
    return this.maxBytes - this.retainedBytes;
  }
  name(id: string): string {
    const event = this.metadata.get(id);
    return (event && metadataName(event)) || id.slice(0, 8);
  }
  /** NIP-29 `hidden` marks channels (DMs) that are members-only and absent from channel directories. */
  hidden(id: string): boolean {
    const event = this.metadata.get(id);
    return !!event && event.tags.some((entry) => entry[0] === "hidden");
  }
  isPrivate(id: string): boolean {
    const event = this.metadata.get(id);
    return !!event && event.tags.some(([name]) => name === "private");
  }
  /** Bare `auto_join` flag: present only while the relay actually auto-adds (open, unarchived). */
  autoJoin(id: string): boolean {
    const event = this.metadata.get(id);
    return !!event && event.tags.some(([name]) => name === "auto_join");
  }
  isSolo(id: string): boolean {
    if (this.starting.has(id)) return true;
    const event = this.metadata.get(id);
    return !!event && soloChannelMetadata(event);
  }
  // The summary last built from a channel's signed events, keyed by its
  // roster or else its metadata, with the access it was built for. Callers
  // read summaries on every event batch, so an unchanged channel is not
  // parsed again and keeps its identity.
  private readonly summaries = new WeakMap<
    RelayEvent,
    {
      joined: boolean;
      cached: boolean;
      summary: ChannelSummary;
    }
  >();
  private invalidateSummary(id: string) {
    // The old key can survive a metadata change or a roster omission.
    const key = this.rosters.get(id) ?? this.metadata.get(id);
    if (key) this.summaries.delete(key);
  }
  get(id: string): ChannelSummary | undefined {
    const starting = this.starting.get(id);
    if (starting) return starting;
    if (!this.canAccess(id)) return;
    const joined = this.authorized(id);
    if (!joined && !this.open(id)) return;
    const key = this.rosters.get(id) ?? this.metadata.get(id);
    if (!key) return;
    const cached = this.cached.has(id);
    const last = this.summaries.get(key);
    if (last && last.joined === joined && last.cached === cached)
      return last.summary;
    // Shared by every caller from now on, so no caller may change it.
    const summary = Object.freeze(this.summarize(id));
    this.summaries.set(key, { joined, cached, summary });
    return summary;
  }
  private summarize(id: string): ChannelSummary {
    const event = this.metadata.get(id);
    // The relay tags a system roster too, so a roster that arrives before its
    // metadata (the full pass reads names later) never lists as a channel.
    const roster = this.rosters.get(id);
    const parsed = roster && this.parse(roster);
    const viewerRole = this.authorized(id) ? parsed?.viewerRole : undefined;
    const type = this.isSolo(id)
      ? "solo"
      : event
        ? tag(event, "t")
        : roster && hasTag(roster, "t", "system")
          ? "system"
          : undefined;
    const channelType =
      type === "stream" ||
      type === "forum" ||
      type === "dm" ||
      type === "system" ||
      (type === "solo" && this.isSolo(id))
        ? type
        : undefined;
    const creation = this.creations.get(id);
    const huddle =
      event && creation && huddleCreation(creation, event)
        ? huddleParent(tag(creation, "about"))
        : undefined;
    const identity = event && channelIdentity(event);
    const authority = this.membershipAuthority
      ? this.chains.get(id)?.authority
      : undefined;
    const ttlSeconds = event && channelTtl(event);
    // Legacy generated rooms lack creation proof. This is presentation only;
    // their parent still needs independent signed lifecycle evidence.
    const legacyHuddle =
      event &&
      channelType === "stream" &&
      channelVisibility(event) === "private" &&
      ttlSeconds !== undefined &&
      metadataName(event) === `huddle-${id.slice(0, 8)}`;
    return {
      id,
      ...(huddle || legacyHuddle ? { huddle: true as const } : {}),
      ...(huddle ? { parentChannelId: huddle } : {}),
      ...(!this.authorized(id) || this.cached.has(id) || viewerRole === "guest"
        ? { readOnly: true as const }
        : {}),
      viewerMembership: { pubkey: this.viewer, joined: this.authorized(id) },
      ...(viewerRole ? { viewerRole } : {}),
      ...(this.cached.has(id) ? { cached: true as const } : {}),
      name: this.name(id),
      ...(event
        ? {
            visibility: channelVisibility(event),
            joinRole: channelJoinRole(event),
            description: tag(event, "about") ?? "",
          }
        : {}),
      members: parsed?.members ?? noMembers,
      ...(parsed ? { owners: parsed.owners } : {}),
      ...(this.hidden(id) ? { hidden: true } : {}),
      ...(this.isPrivate(id) ? { private: true } : {}),
      ...(this.autoJoin(id) ? { autoJoin: true } : {}),
      ...(channelType ? { channelType } : {}),
      ...(channelType === "solo" && event
        ? { updatedAt: event.created_at }
        : {}),
      ...(event && hasTag(event, "archived", "true") ? { archived: true } : {}),
      ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      ...(identity?.labels.length ? { labels: identity.labels } : {}),
      ...(identity?.creator ? { creator: identity.creator } : {}),
      ...(authority ? { membershipAuthority: authority } : {}),
      ...(identity?.createdAt !== undefined
        ? { createdAt: identity.createdAt }
        : {}),
      ...(channelType === "dm"
        ? {
            participants: [
              ...new Set(
                roster?.tags.flatMap(([name, value]) =>
                  name === "p" &&
                  typeof value === "string" &&
                  value !== this.viewer &&
                  /^[0-9a-f]{64}$/.test(value)
                    ? [value]
                    : [],
                ),
              ),
            ].sort(),
          }
        : {}),
    };
  }
  clearCached() {
    for (const id of [...this.held.keys()])
      this.release(id, (held) => !held.cached);
    for (const id of this.cached) {
      this.deny(id);
      this.invalidateSummary(id);
      this.rosterObservations.delete(id);
      // Clearing must allow a fresh identical signed roster to regrant access.
      this.chains.delete(id);
      for (const map of [this.rosters, this.metadata, this.creations]) {
        const event = map.get(id);
        if (event) this.retainedBytes -= cachedByteSize(event);
        map.delete(id);
      }
    }
    this.cached.clear();
    this.changedSavedChannels.clear();
  }
  savedChannels(
    ids: Iterable<string> = this.rosters.keys(),
  ): ReadonlyMap<string, ConfirmedRoster> {
    const channels = new Map<string, ConfirmedRoster>();
    for (const id of ids) {
      const roster = this.rosters.get(id);
      if (!roster || !this.authorized(id) || this.cached.has(id)) continue;
      const events = [roster];
      const metadata = this.metadata.get(id);
      const creation = this.creations.get(id);
      if (metadata) {
        events.push(metadata);
        if (creation) events.push(creation);
      }
      const observedAt = this.rosterObservations.get(id) ?? 0;
      channels.set(id, { events, observedAt });
    }
    return channels;
  }
  takeSavedChannelChanges(): ReadonlyMap<string, ConfirmedRoster> {
    const changes = this.savedChannels(this.changedSavedChannels);
    this.changedSavedChannels.clear();
    return changes;
  }
  retrySavedChannels(ids: Iterable<string>) {
    for (const id of ids) this.changedSavedChannels.add(id);
  }
  /** Every roster channel get() serves, system channels included. Membership,
   * not listing, decides what the device may keep.
   *
   * Invariant: every entry is a channel whose roster names the viewer, or one
   * the viewer is starting. An open channel the viewer has not joined is
   * served by get() alone and never enters this list or channels(). Thread
   * tabs read any confirmed (not `cached`) listed channel on that basis, a
   * Solo chat included, without checking its members again. */
  readable(): readonly ChannelSummary[] {
    if (this.lastReadable?.changes === this.changes)
      return this.lastReadable.channels;
    const channels = freezeArray(
      [
        ...new Set([
          ...[...this.rosters.keys()].filter((id) => this.authorized(id)),
          ...this.starting.keys(),
        ]),
      ].flatMap((id) => {
        const channel = this.get(id);
        return channel ? [channel] : [];
      }),
    );
    this.lastReadable = { changes: this.changes, channels };
    return channels;
  }
  /** The channel list. System channels (NIP-CL) hold app data, not
   * conversation: they stay readable through get() but never list here. */
  channels(
    readable: readonly ChannelSummary[] = this.readable(),
  ): ChannelSummary[] {
    return readable
      .filter((channel) => channel.channelType !== "system")
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }
}

/** A signed creation receipt must agree with the relay's immutable identity facts. */
export function huddleCreation(
  creation: RelayEvent,
  metadata: RelayEvent,
): boolean {
  const identity = channelIdentity(metadata);
  const coordinates = creation.tags.filter(([name]) => name === "h");
  return (
    creation.kind === 9007 &&
    coordinates.length === 1 &&
    coordinates[0]?.length === 2 &&
    coordinates[0]?.[1] === tag(metadata, "d") &&
    creation.pubkey === identity.creator &&
    tag(creation, "visibility") === "private" &&
    tag(creation, "channel_type") === "stream" &&
    !!huddleParent(tag(creation, "about"))
  );
}
