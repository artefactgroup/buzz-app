// Installs each ready Beta update without a click when the person launching
// Buzz listed the channel in BUZZ_AUTOMATIC_APP_UPDATES. It goes through the
// update owner's own check, signed download and install, so the result shows
// where a manual update's would. It waits while a terminal session is open,
// which the restart would end.
import { SCHEDULE_TICK_MS } from "./schedule";
import type { AgentAdmission, Updates } from "./updates";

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

/** The local agents' holds: `holdStarts` keeps queued work from starting
 * during the install; `holdForRestart` refuses new work and saves the relay
 * replay point before Quit, or returns null while work is pending. */
export type AgentHolds = {
  holdStarts: () => () => void;
  holdForRestart: () => Promise<(() => unknown) | null>;
};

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
  admit: AgentAdmission,
) {
  if (awaitingRestart(updates)) return updates.restartInstalled(admit);
  const status = installable(updates);
  return status && idle() ? updates.installUnattended(status, admit) : null;
}

/** Holds agents for the restart. The hold awaits a save, so the other
 * guards are checked again after it, and a refusal gives the hold back. A
 * save that fails leaves agents unheld, so the restart waits for a later
 * try as it does for busy agents. */
function restartAdmission(
  idle: () => boolean,
  holdForRestart: AgentHolds["holdForRestart"],
) {
  return async () => {
    if (!idle()) return null;
    const release = await holdForRestart().catch((error: unknown) => {
      console.warn("Agents could not be held for the update restart", error);
      return null;
    });
    if (!release || idle()) return release;
    await release();
    return null;
  };
}

/** Installs ready updates once the guards allow it, rechecked each minute,
 * and restarts into them once agents are idle. */
export function createAutomaticInstalls(
  updates: Updates,
  guards: InstallGuards = {},
  agents: AgentHolds = {
    holdStarts: () => () => {},
    holdForRestart: async () => () => {},
  },
) {
  let disposed = false;
  let installing = false;

  const idle = () => !disposed && unguarded(updates, guards);
  // Each check and its hold run in one task, so no work gets in between.
  const admit: AgentAdmission = {
    install: () => (idle() ? agents.holdStarts() : null),
    restart: restartAdmission(idle, agents.holdForRestart),
  };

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
