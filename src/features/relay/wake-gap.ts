/** Interval timers stop while the machine sleeps, so a gap between ticks
 * longer than this means it woke up, which a desktop window does not always
 * report as focus. */
const WAKE_GAP_MS = 15_000;

/** A tick to call every few seconds: true on the first tick after a sleep. */
export function wakeGap() {
  let tick = Date.now();
  return () => {
    const now = Date.now();
    const woke = now - tick > WAKE_GAP_MS;
    tick = now;
    return woke;
  };
}
