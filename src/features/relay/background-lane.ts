/** How long live evidence for a conversation that is not shown may wait before
 * its subscribers hear of it. Shown conversations are told at once. */
export const BACKGROUND_MS = 250;

function isolated(run: () => void) {
  try {
    run();
  } catch (error) {
    console.error("Background announcement failed", error);
  }
}

/** One timer for every background lane of a session, so their announcements
 * land in one task and the UI commits once per tick, not once per store. */
export function backgroundClock() {
  const due = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    schedule(flush: () => void) {
      due.add(flush);
      timer ??= setTimeout(() => {
        timer = undefined;
        const flushes = [...due];
        due.clear();
        // One failing subscriber must not strand the other lanes' flushes.
        for (const run of flushes) isolated(run);
      }, BACKGROUND_MS);
    },
    stop() {
      clearTimeout(timer);
      timer = undefined;
      due.clear();
    },
  };
}
export type BackgroundClock = ReturnType<typeof backgroundClock>;

/** How a store tells shown conversations from background ones, and the clock
 * its background announcements share. */
export type Background = Readonly<{
  shown(channelId: string): boolean;
  clock: BackgroundClock;
}>;
/** Every conversation counts as shown: subscribers hear at once. */
export const foreground = (): Background => ({
  shown: () => true,
  clock: backgroundClock(),
});

/** A store that folds live evidence into its snapshot and then tells its
 * subscribers. `fold` must be safe to run again with no new evidence. */
export interface LaneStore {
  fold(): void;
  announce(): void;
}

/** Folds and announces evidence for shown conversations at once. Evidence for
 * any other conversation waits for the clock's next tick, so however many
 * agents send it, subscribers hear at most once per BACKGROUND_MS. Reads fold
 * pending evidence first, so they never see an old snapshot. */
export function backgroundLane(store: LaneStore, background: Background) {
  let stale = false,
    stopped = false,
    scheduled = false;
  function read() {
    if (!stale) return;
    stale = false;
    store.fold();
  }
  function flush() {
    if (!scheduled) return;
    scheduled = false;
    read();
    store.announce();
  }
  function now() {
    scheduled = false;
    stale = false;
    store.fold();
    store.announce();
  }
  /** Evidence arrived that only background subscribers need. */
  function later() {
    if (stopped) return;
    stale = true;
    if (scheduled) return;
    scheduled = true;
    background.clock.schedule(flush);
  }
  return {
    now,
    read,
    later,
    /** Evidence arrived for these conversations. */
    touched(channelIds: Iterable<string | null | undefined>) {
      for (const id of channelIds) if (id && background.shown(id)) return now();
      later();
    },
    stop() {
      stopped = true;
      scheduled = stale = false;
    },
  };
}

/** Group roster, role and moderation events (NIP-29) and membership hints
 * change access, so subscribers always hear of them at once. */
const STRICT_KINDS = new Set([
  ...Array.from({ length: 23 }, (_, index) => 9000 + index),
  39000,
  39001,
  39002,
  39003,
  44100,
  44101,
]);
/** Whether a live batch only changes conversations that are not shown.
 * Access and roster changes, the viewer's own events and events without a
 * conversation always reach subscribers at once. */
export function backgroundBatch(
  events: readonly {
    kind: number;
    pubkey: string;
    tags: readonly (readonly string[])[];
  }[],
  viewer: string | undefined,
  shown: (channelId: string) => boolean,
) {
  return (
    events.length > 0 &&
    events.every(
      (event) =>
        event.pubkey !== viewer &&
        !STRICT_KINDS.has(event.kind) &&
        event.tags.some(([name]) => name === "h") &&
        event.tags.every(([name, id]) => name !== "h" || !id || !shown(id)),
    )
  );
}

/** Listener calls that live batches for background conversations owe. While
 * such a batch folds, its listener calls wait for the clock's next tick, each
 * listener once. */
export function quietListeners(
  clock: BackgroundClock,
  call: (listener: () => void) => void,
) {
  const owed = new Set<() => void>();
  let depth = 0;
  const take = () => {
    const pending = [...owed];
    owed.clear();
    return pending;
  };
  const lane = backgroundLane(
    {
      fold() {},
      announce() {
        for (const listener of take()) isolated(() => call(listener));
      },
    },
    { shown: () => false, clock },
  );
  return {
    /** Whether a background batch is folding now. */
    active: () => depth > 0,
    owe(listener: () => void) {
      owed.add(listener);
      lane.later();
    },
    /** Runs `fold`; a background batch's listener calls then wait. */
    during<T>(background: boolean, fold: () => T): T {
      if (!background) return fold();
      depth++;
      try {
        return fold();
      } finally {
        depth--;
      }
    },
    /** Hands over what is owed, for a caller that must tell it at once. */
    take,
    /** Runs `tell` with listener calls going out at once. */
    immediately(tell: () => void) {
      const outer = depth;
      depth = 0;
      try {
        tell();
      } finally {
        depth = outer;
      }
    },
    stop() {
      lane.stop();
      owed.clear();
    },
  };
}

/** The conversations of a batch of relay events. */
export function channelsOf(
  events: readonly { tags: readonly (readonly string[])[] }[],
) {
  return events.map((event) => event.tags.find(([name]) => name === "h")?.[1]);
}
