import type { Contribution } from "../../plugins/contributions";
import type { RelayEvent } from "../relay/events";
import type { AgentKey } from "./membership";
import { PLACEMENT_NOTE_LIMIT } from "./mention-placement";
import type { AgentHandle } from "./service";

// The actual reply root can differ from the address of a shared session's notes.
export const actualTurnNotes = Symbol("actual turn notes");

export function takeNotesForActualTurn(
  agent: AgentHandle & {
    [actualTurnNotes]?: (
      channel: string,
      noteRoot: string | undefined,
      replyRoot: string,
    ) => readonly string[];
  },
  channel: string,
  noteRoot: string | undefined,
  replyRoot: string,
) {
  return (
    agent[actualTurnNotes]?.(channel, noteRoot, replyRoot) ??
    agent.notes?.(channel, noteRoot) ??
    []
  );
}

type MentionRequest = Readonly<{
  agent: AgentKey;
  communityOrigin: string;
  channel: string;
  event: RelayEvent;
}>;

export type MentionContextSource = Readonly<{
  id: string;
  /** Reads context already available on this device. The host does not wait. */
  note(request: MentionRequest): string | undefined;
}>;

export function mentionContext(
  active: () => readonly Contribution<MentionContextSource>[],
  request: MentionRequest,
) {
  let note = "";
  for (const source of [...active()].sort((a, b) =>
    a.key.localeCompare(b.key),
  )) {
    const separator = note ? "\n\n" : "";
    const remaining = PLACEMENT_NOTE_LIMIT - note.length - separator.length;
    if (remaining <= 0) break;
    if (!active().includes(source)) continue;
    try {
      const answer: unknown = source.note(request);
      if (answer instanceof Promise) void answer.catch(() => {});
      if (typeof answer !== "string" || !active().includes(source)) continue;
      const text = answer.trimStart().slice(0, remaining).trimEnd();
      if (text) note += separator + text;
    } catch {
      console.warn(`Mention context source failed: ${source.key}`);
    }
  }
  return note;
}
