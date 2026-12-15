import type { AgentStore } from "./store";

const KEY = "buzz.agents.mention-listeners.v1";
type Position = { viewer: string; scope: string; start: number };

/** A WebKit replacement keeps the previous document's mention catch-up
 * boundary for the same relay and identity. A normal launch starts fresh. */
export class MentionListeners {
  private readonly previous: Record<string, Position>;
  private readonly listening: Record<string, Position>;

  constructor(
    private readonly storage: AgentStore,
    recovering: boolean,
  ) {
    let saved: Record<string, Position> = Object.create(null);
    if (recovering) {
      try {
        const parsed: unknown = JSON.parse(storage.get(KEY) ?? "null");
        if (parsed && typeof parsed === "object")
          saved = Object.assign(saved, parsed);
      } catch {
        // Invalid local state falls back to the new listener's boundary.
      }
    }
    this.previous = saved;
    this.listening = { ...saved };
    if (!recovering && storage.get(KEY) !== null) this.save();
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
    const value = Object.keys(this.listening).length
      ? JSON.stringify(this.listening)
      : null;
    void this.storage.set(KEY, value).catch((error) => {
      console.warn("Agent mention listener start was not saved", error);
    });
  }
}
