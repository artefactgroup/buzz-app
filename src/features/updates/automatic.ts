// Installs each ready Beta update without a click when the person launching
// Buzz listed the channel in BUZZ_AUTOMATIC_APP_UPDATES. It goes through the
// update owner's own check, signed download and install, so the result shows
// where a manual update's would. It waits while a terminal session is open,
// which the restart would end.
import { SCHEDULE_TICK_MS } from "./schedule";
import type { RestartAdmission, Updates } from "./updates";

/** Each reports a reason for the install to wait. */
export type InstallGuards = {
  /** Whether a local agent has a turn working or a job queued to start.
   * Unlike the daily schedule, an automatic install never stops one: the
   * restart would lose work an agent started for a watch, timer or plugin,
   * which doesn't resume. */
  agentsWorking?: () => boolean;
  /** Whether a call is connected. */
  inCall?: () => boolean;
  /** Whether unsent drafts would have nothing to list them after the restart. */
  draftsAtRisk?: () => boolean;
};

/** Holds every local agent's queued work from starting until the returned
 * release. */
export type HoldAgents = () => () => void;

/** The ready update an automatic install may take. An older release a manual
 * check offered is never installed unasked, and a newer one downloading behind
 * the ready one swaps in first. */
function installable(updates: Updates) {
  const status = updates.snapshot();
  if (status.state !== "ready" || status.isOlder) return null;
  return updates.replacing() ? null : status;
}

/** Whether an unattended install finished and waits to restart. */
function awaitingRestart(updates: Updates) {
  const status = updates.snapshot();
  return status.state === "installing" && status.step === "restarting";
}

/** Whether automatic installs are on and no guard asks them to wait. */
function unguarded(updates: Updates, guards: InstallGuards) {
  return (
    updates.installsAutomatically() &&
    !Object.values(guards).some((busy) => busy?.())
  );
}

/** The install, or the restart into an installed update, that may run now. */
function nextStep(
  updates: Updates,
  idle: () => boolean,
  admit: RestartAdmission,
) {
  if (awaitingRestart(updates)) return updates.restartInstalled(admit);
  const status = installable(updates);
  return status && idle() ? updates.installUnattended(status, admit) : null;
}

/** Installs ready updates once the guards allow it, rechecked each minute,
 * and restarts into them once agents are idle. */
export function createAutomaticInstalls(
  updates: Updates,
  guards: InstallGuards = {},
  holdAgents: HoldAgents = () => () => {},
) {
  let disposed = false;
  let installing = false;

  const idle = () => !disposed && unguarded(updates, guards);
  // The check and the hold run in one task, so no turn starts between them
  // and the install or restart that the hold covers.
  const admit = () => (idle() ? holdAgents() : null);

  const advance = () => {
    if (installing) return;
    const running = nextStep(updates, idle, admit);
    if (!running) return;
    installing = true;
    void running.finally(() => {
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
