import type { ReadTransport } from "../relay/transport";
import type { LiveSubscription } from "../relay/live";
import { transportPartition } from "../relay/partition";
import type { PresenceActivity } from "./activity";

export type PresenceStatus = "online" | "away" | "offline" | "unknown";
type Subject = {
  listeners: Map<() => void, boolean>;
  profiles: number;
  status: PresenceStatus;
  expires: number;
  revision: number;
};
const minute = () => 60000 + Math.random() * 5000;
const startGate = () => 5000 + Math.random() * 1000;
/** Headroom past a failure's next scheduled read for that read's transit. */
const TRANSIT = 15000;
/** Unexpired evidence kept for subjects no longer shown, so a remount paints
 * it immediately instead of waiting for the next gated read. */
const RETAINED = 1024;
/** Volatile session-owned evidence. No event retention or outbox. */
export function createPresence(
  transport: ReadTransport | null,
  activity: PresenceActivity | undefined,
  publish: NonNullable<LiveSubscription["publishPresence"]>,
  notify: (listener: () => void) => void,
) {
  const subjects = new Map<string, Subject>();
  const profiles = new Map<string, Subject>();
  const retained = new Map<
    string,
    { status: PresenceStatus; expires: number }
  >();
  const remembered = (key: string) => {
    const evidence = retained.get(key);
    return evidence && evidence.expires > Date.now() ? evidence : undefined;
  };
  let selected = new Map<string, Subject>();
  /** Told when demand moves subjects within or past the limit. */
  const selectionListeners = new Set<() => void>();
  let connected = false,
    closed = false,
    reading = false;
  let nextRead = Infinity,
    readGate = 0,
    failedUntil = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The read whose result still counts. */
  let controller: AbortController | undefined;
  /** The read on the wire, retired or not, until it settles. */
  let inflight: AbortController | undefined;
  let publisher: AbortController | undefined;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let stopPublisher: (() => void) | undefined;
  let lastStatus = activity?.status();
  let lastCommand = activity?.command?.();
  let stopObservation: (() => void) | undefined;
  let observedKeys = "";
  function observe() {
    const keys = eligible() ? [...selected.keys()].sort() : [];
    const identity = keys.join(",");
    if (identity === observedKeys) return;
    observedKeys = identity;
    const stopPrevious = stopObservation;
    stopObservation = keys.length
      ? transport?.observePresence?.(keys, (event) => {
          if (!eligible() || event.kind !== 20001) return;
          const subject = selected.get(event.pubkey);
          if (!subject) return;
          let status: unknown = event.content;
          if (event.content.startsWith("{")) {
            try {
              status = JSON.parse(event.content).status;
            } catch {
              status = undefined;
            }
          }
          subject.revision++;
          subject.expires = Date.now() + 75000;
          change(
            subject,
            status === "online" || status === "away" || status === "offline"
              ? status
              : "unknown",
          );
          schedule();
        })
      : undefined;
    stopPrevious?.();
  }
  const change = (subject: Subject, status: PresenceStatus) => {
    if (subject.status === status) return;
    subject.status = status;
    for (const listener of subject.listeners.keys()) notify(listener);
  };
  const eligible = () =>
    !closed &&
    connected &&
    !!transport?.presenceSnapshot &&
    !!activity?.visible();
  function schedule() {
    clearTimeout(timer);
    if (!eligible() || !selected.size) return;
    let wake = reading ? Infinity : nextRead;
    for (const subject of selected.values())
      if (subject.status !== "unknown") wake = Math.min(wake, subject.expires);
    if (Number.isFinite(wake))
      timer = setTimeout(tick, Math.max(0, wake - Date.now()));
  }
  function demand() {
    const previous = selected;
    selected = new Map();
    const self = transport && subjects.get(transport.viewer);
    if (self && transport) selected.set(transport.viewer, self);
    // Stop each source at the cap. Overflow and duplicate rows must not turn
    // mounting a thread into a full-directory scan per subscription.
    for (const source of [profiles, previous, subjects]) {
      for (const [key, subject] of source) {
        if (selected.size === 256) break;
        if (subjects.get(key) === subject) selected.set(key, subject);
      }
    }
    let evicted = false,
      admitted = false;
    for (const [key, subject] of previous)
      if (!selected.has(key)) {
        evicted = true;
        change(subject, "unknown");
        for (const listener of subject.listeners.keys()) notify(listener);
      }
    for (const [key, subject] of selected)
      if (previous.get(key) !== subject) {
        admitted = true;
        for (const listener of subject.listeners.keys()) notify(listener);
      }
    if (admitted) {
      const initial = Math.max(Date.now() + 100, readGate);
      nextRead = previous.size ? Math.min(nextRead, initial) : initial;
    }
    if (!selected.size) {
      nextRead = Infinity;
      abandon();
    }
    schedule();
    if (admitted || evicted)
      for (const listener of selectionListeners) listener();
  }
  let selectionQueued = false;
  function queueDemand() {
    if (selectionQueued || closed) return;
    selectionQueued = true;
    queueMicrotask(() => {
      selectionQueued = false;
      if (!closed) demand();
    });
  }
  async function tick() {
    const now = Date.now();
    for (const subject of selected.values())
      if (subject.expires <= now) change(subject, "unknown");
    if (
      !eligible() ||
      !transport?.presenceSnapshot ||
      reading ||
      now < nextRead ||
      !selected.size
    ) {
      schedule();
      return;
    }
    observe();
    const captured = new Map(selected);
    const revisions = new Map(
      [...captured].map(([key, subject]) => [key, subject.revision]),
    );
    const owned = new AbortController();
    controller = inflight = owned;
    reading = true;
    readGate = now + 5000;
    nextRead = Infinity;
    schedule();
    try {
      const values = await transport.presenceSnapshot(
        [...captured.keys()],
        owned.signal,
      );
      if (closed || owned.signal.aborted || controller !== owned) return;
      if (values === null)
        readGate = nextRead = Math.max(readGate, Date.now() + startGate());
      else {
        for (const [key, subject] of captured)
          if (
            subjects.get(key) === subject &&
            selected.get(key) === subject &&
            revisions.get(key) === subject.revision
          ) {
            subject.expires = now + 75000;
            change(
              subject,
              Date.now() < subject.expires
                ? (values.get(key) ?? "unknown")
                : "unknown",
            );
          }
        failedUntil = -Infinity;
        nextRead = Math.min(nextRead, Date.now() + minute());
      }
    } catch (error) {
      if (closed || owned.signal.aborted) return;
      const retry =
        error &&
        typeof error === "object" &&
        "retryAfterMs" in error &&
        typeof error.retryAfterMs === "number" &&
        Number.isFinite(error.retryAfterMs) &&
        error.retryAfterMs >= 0
          ? error.retryAfterMs
          : 0;
      // A retired read's failure is not about the current subjects, but a
      // broker refusal still paces the next read.
      if (controller !== owned) {
        readGate = Math.max(readGate, Date.now() + retry);
        return;
      }
      // A failed read is not evidence: unexpired statuses stay until their
      // lease ends. One failure retries at the start gate, which lands inside
      // the lease when it fails fast; a failure that takes the 10s timeout can
      // still leave a few seconds unknown. A read that starts before the
      // previous failure's window ends and fails again waits a minute,
      // however it was started; the window covers the next scheduled read.
      const repeated = now < failedUntil;
      const settled = Date.now();
      readGate = nextRead =
        settled + Math.max(repeated ? minute() : startGate(), retry);
      failedUntil = Math.max(readGate, settled + 60000) + TRANSIT;
    } finally {
      // The broker starts its gate after transit. Measure from settlement so
      // shorter transit on the next read cannot spend a second busy interval.
      readGate = Math.max(readGate, Date.now() + 5000);
      nextRead = Math.max(nextRead, readGate);
      reading = false;
      if (controller === owned) controller = undefined;
      if (inflight === owned) inflight = undefined;
      schedule();
    }
  }
  function clear(publication = true) {
    retained.clear();
    stopObservation?.();
    stopObservation = undefined;
    observedKeys = "";
    // Retire, do not abort, a sent read while demand remains: an abort settles
    // here before the broker may admit it and start its gate, so pacing from
    // that settlement would send the next read into the broker's busy window.
    controller = undefined;
    nextRead = Math.max(Date.now() + 100, readGate);
    if (publication) {
      stopPublishing();
      startPublishing();
    }
    for (const subject of subjects.values()) change(subject, "unknown");
    schedule();
  }
  /** No demand remains, or the tab is hidden: cancel the read on the wire,
   * retired or not, so it frees the broker's shared presence slot for another
   * community or tab, and a late refusal cannot reach a successor session. */
  function abandon() {
    controller = undefined;
    inflight?.abort();
  }
  function stopPublishing() {
    publisher?.abort();
    publisher = undefined;
    clearTimeout(renewal);
    stopPublisher?.();
    stopPublisher = undefined;
  }
  function startPublishing(immediate = false) {
    if (
      publisher ||
      !connected ||
      !transport?.presenceSnapshot ||
      !activity ||
      closed ||
      typeof navigator === "undefined" ||
      !navigator.locks
    )
      return;
    const owned = new AbortController();
    publisher = owned;
    const valid = () =>
      !closed && connected && publisher === owned && !owned.signal.aborted;
    void navigator.locks
      .request(
        `buzz-presence:${transportPartition(transport)}`,
        { signal: owned.signal },
        async () => {
          if (!valid()) return;
          await new Promise<void>((resolve) => {
            stopPublisher = resolve;
            const renew = async () => {
              if (!valid()) return;
              let delay = minute();
              try {
                const status = activity.status();
                const before = subjects.get(transport.viewer)?.revision;
                const accepted = await publish(status, owned.signal);
                if (!valid()) return;
                if (accepted === true) {
                  const subject = subjects.get(transport.viewer);
                  if (
                    subject &&
                    subject.revision === before &&
                    eligible() &&
                    selected.has(transport.viewer)
                  ) {
                    subject.revision++;
                    subject.expires = Date.now() + 75000;
                    change(subject, status);
                    schedule();
                  }
                }
                // Offline is a clear, not a lease. Keep the lock, but stop
                // renewing once accepted; failed/unsent clears still retry.
                if (accepted === true && status === "offline") return;
                if (accepted === null) delay = 5000 + Math.random() * 1000;
                else if (typeof accepted === "object")
                  delay = accepted.retryAfterMs + 50;
              } catch {
                /* Lossy; next renewal owns current state. */
              }
              if (valid()) renewal = setTimeout(() => void renew(), delay);
            };
            renewal = setTimeout(
              () => void renew(),
              immediate ? 0 : 250 + Math.random() * 750,
            );
          });
        },
      )
      .catch(() => {})
      .finally(() => {
        if (publisher === owned) publisher = undefined;
      });
  }
  /** Read soon without discarding current evidence; the start gate still applies. */
  function refresh() {
    nextRead = Math.min(nextRead, Math.max(Date.now() + 100, readGate));
    schedule();
  }
  const stopActivity = activity?.subscribe(() => {
    if (!activity.visible()) {
      clear(false);
      abandon();
    } else refresh();
    if (
      lastStatus !== activity.status() ||
      lastCommand !== activity.command?.()
    ) {
      lastStatus = activity.status();
      lastCommand = activity.command?.();
      // Replace desired state, not an event backlog. Restarting the lock cancels late signing.
      stopPublishing();
      startPublishing(true);
    }
  });
  return {
    status(key: string): PresenceStatus {
      return subjects.get(key)?.status ?? remembered(key)?.status ?? "unknown";
    },
    limited: (key: string) => subjects.has(key) && !selected.has(key),
    /** Notifies when demand moves subjects within or past the limit, so a
     * presence layered on this one can keep to the same window. */
    subscribeSelection(listener: () => void) {
      selectionListeners.add(listener);
      return () => {
        selectionListeners.delete(listener);
      };
    },
    subscribe(key: string, listener: () => void, profile = false) {
      if (closed || !/^[0-9a-f]{64}$/.test(key)) return () => {};
      let subject = subjects.get(key);
      const fresh = !subject;
      if (!subject) {
        subject = {
          listeners: new Map(),
          profiles: 0,
          status: "unknown",
          expires: 0,
          revision: 0,
          ...remembered(key),
        };
        retained.delete(key);
        subjects.set(key, subject);
      }
      const priority = subject.profiles > 0;
      if (subject.listeners.get(listener)) subject.profiles--;
      if (profile) subject.profiles++;
      subject.listeners.set(listener, profile);
      if (subject.profiles) profiles.set(key, subject);
      else profiles.delete(key);
      if (
        (!selected.has(key) &&
          (selected.size < 256 || key === transport?.viewer)) ||
        priority !== subject.profiles > 0
      )
        demand();
      // Past the demand limit, nothing would renew or expire retained evidence.
      if (fresh && !selected.has(key)) change(subject, "unknown");
      return () => {
        if (subjects.get(key) !== subject || !subject.listeners.has(listener))
          return;
        const priority = subject.profiles > 0;
        if (subject.listeners.get(listener)) subject.profiles--;
        subject.listeners.delete(listener);
        if (!subject.profiles) profiles.delete(key);
        if (!subject.listeners.size) {
          subjects.delete(key);
          // The viewer's own status changes by publication, which skips an
          // unmounted subject, so only other authors' evidence is retained.
          if (
            selected.delete(key) &&
            subject.status !== "unknown" &&
            key !== transport?.viewer
          ) {
            retained.set(key, {
              status: subject.status,
              expires: subject.expires,
            });
            for (const old of retained.keys()) {
              if (retained.size <= RETAINED) break;
              retained.delete(old);
            }
          }
        }
        if (!subjects.size) {
          nextRead = Infinity;
          abandon();
          clearTimeout(timer);
          observe();
        } else if (selected.size < 256 || priority !== subject.profiles > 0)
          queueDemand();
      };
    },
    connected(value: boolean) {
      if (connected === value || closed) return;
      connected = value;
      clear();
    },
    clear,
    refresh,
    dispose() {
      closed = true;
      stopActivity?.();
      stopObservation?.();
      stopPublishing();
      clearTimeout(timer);
      abandon();
      subjects.clear();
      profiles.clear();
      selected.clear();
      retained.clear();
      selectionListeners.clear();
    },
  };
}
export type Presence = ReturnType<typeof createPresence>;
