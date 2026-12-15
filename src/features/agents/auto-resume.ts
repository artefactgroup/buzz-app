// Whether turns the app stopped by closing or reloading resume at startup
// without asking, as the owner chose in Settings → Agent setup. Off unless
// chosen. The device also keeps which turns it resumed that way: a turn the
// app stops again, as it would if that turn crashed it, asks the owner next
// time instead of resuming at every start.
import type { AgentKey } from "./membership";
import type { AgentStore } from "./store";

export const AUTO_RESUME_KEY = "buzz.agents.resume-interrupted.v1";
/** Each agent membership's own key, written only by the copy that holds it. */
export const AUTO_RESUMED_PREFIX = "buzz.agents.auto-resumed.v1:";
/** A mention older than this asks the owner: after a long time away, they may
 * no longer want it done. */
export const AUTO_RESUME_MAX_AGE_SECONDS = 24 * 60 * 60;

const ID = /^[0-9a-f]{64}$/;

export const autoResumes = (storage: AgentStore) =>
  storage.get(AUTO_RESUME_KEY) === "on";

/** Settles once the choice is saved; rejects when storage refuses it. */
export const setAutoResumes = (storage: AgentStore, on: boolean) =>
  storage.set(AUTO_RESUME_KEY, on ? "on" : null);

/** Whether the owner chose it, as saved now, also by another program
 * sharing agent storage. */
export const readAutoResumes = async (storage: AgentStore) =>
  (await storage.read(AUTO_RESUME_KEY)) === "on";

/** The mentions this device last resumed for `agent` without asking, as
 * saved now, also by another program sharing agent storage. */
export async function readAutoResumed(
  storage: AgentStore,
  agent: AgentKey,
): Promise<ReadonlySet<string>> {
  // A failed read rejects, so the caller asks: unread history is not empty.
  const text = await storage.read(`${AUTO_RESUMED_PREFIX}${agent}`);
  try {
    const saved: unknown = JSON.parse(text ?? "[]");
    return new Set(
      Array.isArray(saved)
        ? saved.filter(
            (id): id is string => typeof id === "string" && ID.test(id),
          )
        : [],
    );
  } catch {
    return new Set();
  }
}

/** Settles once `ids` are saved; rejects when storage refuses them. */
export const saveAutoResumed = (
  storage: AgentStore,
  agent: AgentKey,
  ids: readonly string[],
) =>
  storage.set(
    `${AUTO_RESUMED_PREFIX}${agent}`,
    ids.length ? JSON.stringify(ids) : null,
  );
