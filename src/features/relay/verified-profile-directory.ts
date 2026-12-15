import {
  ByteLru,
  cachedByteSize,
  PROFILE_CACHE_BASE,
  PROFILE_ENTRY_BYTES,
} from "./budget";
import { newer, type RelayEvent } from "./events";
import {
  VERIFIED_PROFILE_BATCH,
  VERIFIED_PROFILE_MAX_SYNCS,
  verifiedProfile,
  verifiedProfileFilter,
  verifiedProfileSubject,
  type VerifiedProfileAuthority,
  type VerifiedProfile,
  type VerifiedProfileFilter,
  type VerifiedProfileResume,
  type VerifiedProfileSink,
} from "./verified-profile";

/** One community/session owns this cache. No persistence across relay identities. */
export function createVerifiedProfileDirectory(
  initialAuthority: VerifiedProfileAuthority | undefined,
  /** Starts one sync of one or two filters; stopping it returns where a
   * replacement may resume, if the sync was live. */
  subscribe: (
    filters: readonly VerifiedProfileFilter[],
    sink: VerifiedProfileSink,
  ) => (() => VerifiedProfileResume | undefined) | undefined,
  changed: (replaySettled?: boolean) => void,
  readDiscovery?: (
    signal: AbortSignal,
  ) => Promise<VerifiedProfileAuthority | null>,
  /** Identities a view shows now; evicted last. */
  observed?: (subject: string) => boolean,
  /** Identities the owner protects without a view, such as DM partners:
   * evicted before observed ones and saved first by `heads`. */
  kept?: (subject: string) => boolean,
) {
  let limit = PROFILE_CACHE_BASE;
  const heads = new ByteLru<RelayEvent>(
    limit,
    limit * PROFILE_ENTRY_BYTES,
    (subject) => !!observed?.(subject) || !!kept?.(subject),
  );
  // Least recently ensured first.
  const wanted = new Set<string>();
  const checked = new Set<string>();
  // Subjects a sync answered under this authority. Unlike checked status, a
  // disconnect keeps them: a restored disk head never overrides an answer.
  const answered = new Set<string>();
  // Subjects whose head changed since the owner last took them.
  const accepted = new Set<string>();
  /** Subjects a replacement asks for only if changed since `since`. */
  type Resume = { since: number; known: ReadonlySet<string> };
  type Batch = {
    /** Returns where a replacement may resume the subjects it answered. */
    stop(): Resume | undefined;
    subjects: readonly string[];
    /** A change accepted before EOSE that is not yet published. */
    pending(): boolean;
  };
  const batches = new Set<Batch>();
  // Every profile publish projects every head: reuse the last projection of
  // an unchanged event so publishes skip revalidation and compare by identity.
  const projections = new WeakMap<
    RelayEvent,
    {
      authority: VerifiedProfileAuthority;
      checked: boolean;
      profile: VerifiedProfile | undefined;
    }
  >();
  let authority = initialAuthority;
  let enabled = !!authority;
  let discoveryFresh = !!authority;
  let discovery: AbortController | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let queued = false;
  let evicted = false;
  let closed = false;
  let online = true;

  function stopBatches() {
    for (const batch of batches) batch.stop();
    batches.clear();
    checked.clear();
  }
  function armRefresh() {
    clearTimeout(refreshTimer);
    if (readDiscovery && online && !closed && wanted.size)
      refreshTimer = setTimeout(() => void refresh(), 5 * 60_000);
  }
  async function refresh() {
    if (!readDiscovery || !online || closed || discovery) return;
    const request = new AbortController();
    discovery = request;
    const timeout = setTimeout(() => request.abort(), 10_000);
    try {
      const next = await readDiscovery(request.signal);
      if (request.signal.aborted || discovery !== request || closed || !online)
        return;
      discoveryFresh = true;
      if (!next) {
        enabled = false;
        stopBatches();
      } else {
        if (authority?.pubkey !== next.pubkey) {
          stopBatches();
          heads.clear();
          answered.clear();
        }
        // An equal refresh keeps the current object, so unchanged heads keep
        // their projections. Re-enabling starts a new one: whatever was checked
        // under the withdrawn authority must be checked again.
        if (
          !enabled ||
          authority?.pubkey !== next.pubkey ||
          authority.multipleIssuers !== next.multipleIssuers ||
          authority.searchable !== next.searchable
        )
          authority = { ...next };
        enabled = true;
        schedule();
      }
    } catch {
      // Failed discovery is not an operator disable. Keep historical evidence,
      // but never present cached discovery as freshly checked.
      if (discovery === request) discoveryFresh = false;
    } finally {
      clearTimeout(timeout);
      if (discovery === request) {
        if (request.signal.aborted) discoveryFresh = false;
        discovery = undefined;
        armRefresh();
        changed();
      }
    }
  }

  function project(
    event: RelayEvent,
    currentAuthority: VerifiedProfileAuthority,
    isChecked: boolean,
  ) {
    const memo = projections.get(event);
    if (memo?.authority === currentAuthority && memo.checked === isChecked)
      return memo.profile;
    const profile = verifiedProfile(event, currentAuthority, isChecked);
    projections.set(event, {
      authority: currentAuthority,
      checked: isChecked,
      profile,
    });
    return profile;
  }

  /** Returns whether the head changed; the caller owns notification. */
  function accept(event: RelayEvent, fromDisk = false) {
    if (!authority || !enabled) return false;
    const subject = verifiedProfileSubject(event, authority);
    if (!subject || !wanted.has(subject)) return false;
    const old = heads.peek(subject);
    if (newer(old, event) === old) return false;
    if (fromDisk) {
      const { entries, bytes } = heads.stats();
      const size = cachedByteSize(event);
      if (
        (!old && entries >= heads.maxEntries) ||
        bytes - (old ? cachedByteSize(old) : 0) + size > heads.maxBytes
      )
        return false;
      heads.set(subject, event, size);
    } else heads.set(subject, event);
    accepted.add(subject);
    return true;
  }
  function start(
    currentAuthority: VerifiedProfileAuthority,
    chunk: readonly string[],
    // A change accepted before EOSE that is not yet published.
    dirty = false,
    // Subjects this batch's predecessor answered: only heads changed since
    // its cursor. The rest of the chunk gets a full answer.
    resume?: Resume,
  ) {
    let active = true;
    let ready = false;
    const known = new Set(
      chunk.filter((subject) => resume?.known.has(subject)),
    );
    const fresh = chunk.filter((subject) => !known.has(subject));
    const seen = new Set<string>();
    // Events for fresh subjects, against their filter's limit.
    let count = 0;
    let stopWire: (() => VerifiedProfileResume | undefined) | undefined;
    /** Where a replacement resumes: from the socket's cursor once this batch
     * is live, else from this batch's own start point. Only subjects it still
     * holds and that are checked carry over; the rest need a full answer. */
    const carry = (cursor: VerifiedProfileResume | undefined) => {
      const since = ready ? cursor?.since : resume?.since;
      if (since === undefined) return undefined;
      return {
        since,
        known: new Set(
          batch.subjects.filter(
            (subject) => checked.has(subject) && (ready || known.has(subject)),
          ),
        ),
      };
    };
    const batch: Batch = {
      subjects: chunk,
      pending: () => !ready && dirty,
      stop() {
        const live = active ? stopWire?.() : undefined;
        active = false;
        clearTimeout(timeout);
        return carry(live);
      },
    };
    const fail = () => {
      if (!active) return;
      const wasPending = batch.pending();
      batch.stop();
      batches.delete(batch);
      // A subject evicted since may be live on another batch now.
      for (const subject of batch.subjects) checked.delete(subject);
      changed(wasPending);
      // No hot retry loop. A later ensure or connection recovery restarts it.
    };
    const timeout = setTimeout(fail, 10_000);
    batches.add(batch);
    try {
      stopWire = subscribe(
        [
          ...(known.size
            ? [
                verifiedProfileFilter(
                  currentAuthority.pubkey,
                  [...known],
                  resume?.since,
                ),
              ]
            : []),
          ...(fresh.length
            ? [verifiedProfileFilter(currentAuthority.pubkey, fresh)]
            : []),
        ],
        {
          event(event) {
            if (!active) return;
            const subject = verifiedProfileSubject(event, currentAuthority);
            if (!subject || !chunk.includes(subject)) return;
            // A key evicted since may have moved to a newer batch, which
            // owns its head now; it still counts toward truncation.
            const current = batch.subjects.includes(subject);
            // Each notification refolds the whole profile directory, so a
            // replay notifies once at EOSE (or failure), not per event.
            if (!ready) {
              if (!known.has(subject)) count++;
              seen.add(subject);
              if (current && accept(event)) dirty = true;
            } else if (current && accept(event)) changed();
          },
          eose() {
            if (!active) return;
            clearTimeout(timeout);
            ready = true;
            // A resume sends only changed heads; the predecessor was live
            // until its cursor, so an omitted known subject keeps its status
            // and head. A key evicted since may wait on a fresh batch's answer.
            for (const subject of seen) {
              if (
                !known.has(subject) ||
                !batch.subjects.includes(subject) ||
                checked.has(subject)
              )
                continue;
              checked.add(subject);
              answered.add(subject);
              dirty = true;
            }
            // A full response with missing subjects may be truncated. It is
            // never evidence that an omitted key has no current projection.
            const freshSeen = fresh.filter((subject) => seen.has(subject));
            const complete =
              count < fresh.length || freshSeen.length === fresh.length;
            for (const subject of batch.subjects) {
              if (known.has(subject)) continue;
              const had = checked.has(subject);
              if (wanted.has(subject) && (seen.has(subject) || complete)) {
                checked.add(subject);
                answered.add(subject);
              }
              // An incomplete replacement cannot confirm inherited status.
              else checked.delete(subject);
              if (had !== checked.has(subject)) dirty = true;
              if (complete && !seen.has(subject) && heads.peek(subject)) {
                heads.delete(subject);
                accepted.add(subject);
                dirty = true;
              }
            }
            // A replay that confirmed what was already shown changes nothing.
            if (dirty) changed(true);
          },
          closed(reason, resume) {
            if (!reason.startsWith("disconnected:")) return fail();
            // A replaced socket ends every sent sync. An outage then reports
            // the connection down in the same task, which stops every batch.
            // A planned renewal keeps it up: send the batch again and keep
            // its checked status until the replacement answers, as a rebuilt
            // batch does. One that reached EOSE resumes from the socket's
            // cursor; a resume that did not keeps its own start point.
            const next = carry(resume);
            queueMicrotask(() => {
              if (!active || !online) return fail();
              batch.stop();
              batches.delete(batch);
              start(currentAuthority, batch.subjects, batch.pending(), next);
            });
          },
        },
      );
      if (!stopWire) fail();
      else if (!active) stopWire();
    } catch {
      fail();
    }
  }
  function schedule() {
    if (queued || closed || !online) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (closed || !online || !enabled || !authority) return;
      const currentAuthority = authority;
      // Membership is stable: new subjects fill an open batch or a new one, and
      // evicted subjects leave membership but stay on the wire until their batch
      // is rebuilt. A rebuilt batch asks again only for heads changed since its
      // predecessor was live, plus full answers for its new subjects. It keeps
      // checked status until its replacement REQ responds; an incomplete
      // response clears it for omitted new keys.
      const assigned = new Set<string>();
      const open: Batch[] = [];
      for (const batch of batches) {
        for (const subject of batch.subjects) assigned.add(subject);
        if (!batch.subjects.length) {
          batch.stop();
          batches.delete(batch);
        } else if (batch.subjects.length < VERIFIED_PROFILE_BATCH)
          open.push(batch);
      }
      const unassigned = [...wanted.keys()].filter(
        (subject) => !assigned.has(subject),
      );
      // Full pages get their own batch while there is room, so new subjects
      // do not reissue the partial batches eviction left live.
      const room = Math.min(
        VERIFIED_PROFILE_MAX_SYNCS,
        2 * Math.ceil(limit / VERIFIED_PROFILE_BATCH),
      );
      while (unassigned.length >= VERIFIED_PROFILE_BATCH && batches.size < room)
        start(currentAuthority, unassigned.splice(0, VERIFIED_PROFILE_BATCH));
      for (const batch of open) {
        if (!unassigned.length) break;
        const resume = batch.stop();
        batches.delete(batch);
        start(
          currentAuthority,
          [
            ...batch.subjects,
            ...unassigned.splice(
              0,
              VERIFIED_PROFILE_BATCH - batch.subjects.length,
            ),
          ],
          batch.pending(),
          resume,
        );
      }
      while (unassigned.length)
        start(currentAuthority, unassigned.splice(0, VERIFIED_PROFILE_BATCH));
      // Starting REQs changes no snapshot; only eviction removes names.
      if (evicted) {
        evicted = false;
        changed();
      }
    });
  }
  /** Drops the least recently ensured unprotected identities first, then
   * protected ones no view shows, then observed ones. */
  function trim(protect = true) {
    const gone = new Set<string>();
    const tiers = protect
      ? [
          (subject: string) => !observed?.(subject) && !kept?.(subject),
          (subject: string) => !observed?.(subject),
          () => true,
        ]
      : [() => true];
    for (const evictable of tiers)
      for (const oldest of wanted) {
        if (wanted.size - gone.size <= limit) break;
        if (evictable(oldest)) gone.add(oldest);
      }
    forget(gone);
  }
  /** Evicted identities leave membership, so a later ensure asks again. */
  function forget(gone: ReadonlySet<string>) {
    if (!gone.size) return;
    for (const subject of gone) {
      wanted.delete(subject);
      heads.delete(subject);
      checked.delete(subject);
      answered.delete(subject);
    }
    evicted = true;
    // A later ensure must issue a fresh REQ; the old one is past EOSE.
    for (const batch of batches)
      batch.subjects = batch.subjects.filter((key) => !gone.has(key));
  }
  return {
    ensure(subjects: readonly string[]) {
      if (closed) return;
      for (const subject of subjects) {
        if (!/^[0-9a-f]{64}$/.test(subject)) continue;
        wanted.delete(subject);
        wanted.add(subject);
      }
      trim();
      schedule();
      if (!refreshTimer && !discovery) armRefresh();
    },
    /** Follows the profile directory's limit; shrinking evicts and notifies now. */
    resize(next: number) {
      if (closed || next === limit) return;
      limit = next;
      // Request order decides who goes. After the trim every head is still
      // wanted, so the head budget can only evict for bytes.
      trim();
      const before = heads.keys();
      if (heads.resize(limit, limit * PROFILE_ENTRY_BYTES))
        forget(new Set(before.filter((subject) => !heads.peek(subject))));
      if (evicted) {
        evicted = false;
        changed();
      }
      // Stop the live syncs a shrink emptied now, not at the next ensure.
      schedule();
    },
    /** The current authority, or undefined while discovery disables marks. */
    authority: (): VerifiedProfileAuthority | undefined =>
      enabled ? authority : undefined,
    discoveryReady: () =>
      online && (discoveryFresh || (!readDiscovery && !authority)),
    /** A replacement replay or queued publication still has newer evidence. */
    hasUnpublishedHeads: () =>
      accepted.size > 0 || [...batches].some((batch) => batch.pending()),
    /** Completed current reads, including identities with no verified head. */
    checked: (): ReadonlySet<string> =>
      enabled && discoveryFresh ? new Set(checked) : new Set(),
    /** Whether a head is held for `subject`: its snapshot entry, or its absence
     * for an inactive or malformed head, is then the answer. */
    holds: (subject: string) => enabled && !!heads.peek(subject),
    /** Up to `count` held heads, least valued first, for the device mirror:
     * protected identities last, the rest by least recent ensure. */
    heads(count: number) {
      const rest: RelayEvent[] = [];
      const protectedHeads: RelayEvent[] = [];
      for (const subject of wanted) {
        const event = heads.peek(subject);
        if (event) (kept?.(subject) ? protectedHeads : rest).push(event);
      }
      return [...rest, ...protectedHeads].slice(-count);
    },
    /** Heads an earlier session saved, shown as cached until a sync answers.
     * Restored subjects are the least recently ensured. A subject a sync has
     * already answered keeps that answer, even after a disconnect, so a
     * removed head cannot return. */
    restore(events: readonly RelayEvent[]) {
      const current = authority;
      if (closed || !enabled || !current) return;
      const restored = events.flatMap((event) => {
        const subject = verifiedProfileSubject(event, current);
        return subject && !answered.has(subject) ? [{ subject, event }] : [];
      });
      if (!restored.length) return;
      const ensured = [...wanted];
      wanted.clear();
      for (const subject of [...restored.map((r) => r.subject), ...ensured]) {
        wanted.delete(subject);
        wanted.add(subject);
      }
      // Restored subjects only fill spare room, even if a view observes them.
      // Entry trimming drops new disk subjects first, and byte admission below
      // likewise cannot evict a head already in memory.
      trim(false);
      let shown = false;
      for (const { event } of restored) shown = accept(event, true) || shown;
      schedule();
      if (shown) changed();
    },
    /** Subjects whose head changed since the last call, held or since evicted. */
    takeAccepted() {
      const taken = [...accepted];
      accepted.clear();
      return taken;
    },
    snapshot(): ReadonlyMap<string, VerifiedProfile> {
      const currentAuthority = authority;
      if (!enabled || !currentAuthority) return new Map();
      return new Map(
        [...wanted.keys()].flatMap((subject) => {
          const event = heads.peek(subject);
          const profile =
            event &&
            project(
              event,
              currentAuthority,
              discoveryFresh && checked.has(subject),
            );
          return profile ? [[subject, profile] as const] : [];
        }),
      );
    },
    connected(value: boolean) {
      const wasOnline = online;
      online = value;
      if (!value) {
        stopBatches();
        if (readDiscovery) discoveryFresh = false;
        discovery?.abort();
        discovery = undefined;
        clearTimeout(refreshTimer);
        refreshTimer = undefined;
        changed();
      } else {
        schedule();
        if (!wasOnline) void refresh();
      }
    },
    clear() {
      stopBatches();
      discovery?.abort();
      discovery = undefined;
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
      wanted.clear();
      heads.clear();
      answered.clear();
      changed();
    },
    dispose() {
      closed = true;
      this.clear();
    },
  };
}
