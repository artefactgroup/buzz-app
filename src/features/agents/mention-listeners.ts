import type { AgentStore } from "./store";

const KEY = "buzz.agents.mention-listeners.v1";
const RESTART_KEY = "buzz.agents.restart-listeners.v1";
type Position = { viewer: string; scope: string; start: number };

/** A WebKit replacement keeps the previous document's mention catch-up
 * boundary for the same relay and identity. So does an admitted restart. */
export class MentionListeners {
  private readonly previous: Record<string, Position>;
  private readonly listening: Record<string, Position>;

  constructor(
    private readonly storage: AgentStore,
    private readonly recovering: boolean | undefined,
  ) {
    const restart = storage.get(RESTART_KEY);
    this.previous = {
      ...positions(restart),
      ...(recovering ? positions(storage.get(KEY)) : {}),
    };
    this.listening = { ...this.previous };
    if (restart !== null)
      void this.cancelRestart().catch((error) => {
        console.warn("Agent restart listener record was not cleared", error);
      });
    if (recovering === false && storage.get(KEY) !== null) this.save();
  }

  /** Saves the listening boundary before the app asks the host to quit. */
  prepareRestart() {
    return this.storage.set(RESTART_KEY, JSON.stringify(this.listening));
  }

  cancelRestart() {
    return this.storage.set(RESTART_KEY, null);
  }

  recover(origin: string, viewer: string, scope: string, now: number) {
    const saved = this.previous[origin];
    delete this.previous[origin];
    if (
      saved?.viewer === viewer &&
      saved.scope === scope &&
      Number.isSafeInteger(saved.start) &&
      saved.start > 0 &&
      saved.start <= now
    )
      return saved.start;
  }

  remember(origin: string, position: Position) {
    const prior = this.listening[origin];
    if (
      prior?.viewer === position.viewer &&
      prior.scope === position.scope &&
      prior.start === position.start
    )
      return;
    this.listening[origin] = position;
    this.save();
  }

  forget(origin: string) {
    delete this.previous[origin];
    if (Object.hasOwn(this.listening, origin)) {
      delete this.listening[origin];
      this.save();
    }
  }

  private save() {
    if (this.recovering === undefined) return;
    const value = Object.keys(this.listening).length
      ? JSON.stringify(this.listening)
      : null;
    void this.storage.set(KEY, value).catch((error) => {
      console.warn("Agent mention listener start was not saved", error);
    });
  }
}

function positions(value: string | null): Record<string, Position> {
  try {
    const parsed = JSON.parse(value ?? "null");
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    // Invalid local state falls back to the new listener's boundary.
  }
  return {};
}
