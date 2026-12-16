// Installs each ready Beta update without a click when the person launching
// Buzz listed the channel in BUZZ_AUTOMATIC_APP_UPDATES. It goes through the
// update owner's own check, signed download and install, so the result shows
// where a manual update's would. It waits while a terminal session is open,
// which the restart would end.
import { SCHEDULE_TICK_MS } from "./schedule";
import type { Updates } from "./updates";

/** Each reports a reason for the install to wait. */
export type InstallGuards = {
  /** Whether a local agent has work. Unlike the daily schedule, an automatic
   * install never stops it: the restart would lose work an agent started for
   * a watch, timer or plugin, which doesn't resume. */
  agentsWorking?: () => boolean;
  /** Whether a call is connected. */
  inCall?: () => boolean;
  /** Whether unsent drafts would have nothing to list them after the restart. */
  draftsAtRisk?: () => boolean;
};

/** The ready update an automatic install may take. An older release a manual
 * check offered is never installed unasked, and a newer one downloading behind
 * the ready one swaps in first. */
function installable(updates: Updates) {
  const status = updates.snapshot();
  if (status.state !== "ready" || status.isOlder) return null;
  return updates.replacing() ? null : status;
}

/** Installs ready updates once the guards allow it, rechecked each minute. */
export function createAutomaticInstalls(
  updates: Updates,
  guards: InstallGuards = {},
) {
  let disposed = false;
  let installing = false;

  const mayInstall = () =>
    !disposed &&
    updates.installsAutomatically() &&
    !Object.values(guards).some((busy) => busy?.());

  const advance = () => {
    const status = installing ? null : installable(updates);
    if (!status || !mayInstall()) return;
    installing = true;
    // An open terminal refuses it, and the guards run again right before
    // the install; a refusal leaves the update ready for a later tick.
    void updates.installUnattended(status, mayInstall).finally(() => {
      installing = false;
    });
  };

  const unsubscribe = updates.subscribe(advance);
  const interval = setInterval(advance, SCHEDULE_TICK_MS);

  return {
    dispose() {
      disposed = true;
      clearInterval(interval);
      unsubscribe();
    },
  };
}
