// Mention turns that were working when the app closed or reloaded, for a type
// whose turns end with the page (`AgentType.resumes`), kept until the owner
// resumes or forgets them. The event is read again from the relay. Each agent
// membership has its own key, so a program writes only the agents it changed.
import { AGENT_KEY, type AgentKey } from "./membership";
import type { MentionPlacement } from "./mention-placement";
import type { AgentStore } from "./store";

export const INTERRUPTED_PREFIX = "buzz.agents.interrupted.v1:";

/** Where a plugin placed the mention, and the notes its turn was given
 * (`Agents.registerMentionPlacement`, `Agents.deliverMention`), so it
 * resumes in the same conversation with them. */
export type InterruptedMention = Readonly<{
  placement?: MentionPlacement;
  notes?: readonly string[];
}>;
/** A channel string, including legacy records, keeps native placement, as
 * does a record without `placement`. Pending work can still route; any
 * accepted routed subthread has its own saved route. */
type InterruptedEntry =
  | string
  | Readonly<{
      channel: string;
      placement?: "pending";
      mention?: InterruptedMention;
      /** A change of harness stopped it, so any harness takes it again. */
      switched?: true;
    }>;
export type InterruptedTurns = Readonly<Record<string, InterruptedEntry>>;
export type Interrupted = Readonly<Record<string, InterruptedTurns>>;

const ID = /^[0-9a-f]{64}$/;

function interruptedMention(value: unknown): value is InterruptedMention {
  if (!value || typeof value !== "object") return false;
  const { placement, notes } = value as Record<string, unknown>;
  const placed =
    placement === undefined ||
    (!!placement &&
      typeof placement === "object" &&
      (("topLevel" in placement && placement.topLevel === true) ||
        ("root" in placement &&
          typeof placement.root === "string" &&
          ID.test(placement.root))));
  return (
    placed &&
    (notes === undefined ||
      (Array.isArray(notes) && notes.every((note) => typeof note === "string")))
  );
}

function interruptedEntry(value: unknown): value is InterruptedEntry {
  return (
    typeof value === "string" ||
    (!!value &&
      typeof value === "object" &&
      "channel" in value &&
      typeof value.channel === "string" &&
      (!("placement" in value) || value.placement === "pending") &&
      (!("switched" in value) || value.switched === true) &&
      (!("mention" in value) || interruptedMention(value.mention)))
  );
}

/** Whether the turn kept its native placement. */
export const interruptedNative = (entry: InterruptedEntry | undefined) =>
  typeof entry === "string" || (!!entry && entry.placement !== "pending");
/** Whether a change of harness stopped the turn. */
export const interruptedBySwitch = (entry: InterruptedEntry | undefined) =>
  typeof entry === "object" && entry.switched === true;
/** The entry, marked as stopped by a change of harness. */
export const switchedEntry = (entry: InterruptedEntry): InterruptedEntry =>
  typeof entry === "string"
    ? { channel: entry, switched: true }
    : { ...entry, switched: true };
/** What a plugin gave the mention's turn, when anything. */
export const interruptedMentionOf = (entry: InterruptedEntry | undefined) =>
  typeof entry === "object" ? entry.mention : undefined;

/** A switch-stopped turn is saved wrapped, without a top-level channel, so a
 * client that predates it skips the turn rather than taking it for one Buzz
 * closing stopped, which it may resume without asking. */
function savedEntry(entry: InterruptedEntry) {
  if (!interruptedBySwitch(entry) || typeof entry !== "object") return entry;
  const { switched: _, ...turn } = entry;
  return { switched: turn };
}
function readEntry(value: unknown): InterruptedEntry | undefined {
  if (
    value &&
    typeof value === "object" &&
    "switched" in value &&
    value.switched &&
    typeof value.switched === "object"
  ) {
    const turn = value.switched;
    return interruptedEntry(turn) && typeof turn === "object"
      ? switchedEntry(turn)
      : undefined;
  }
  return interruptedEntry(value) ? value : undefined;
}

export function interruptedChannels(turns: InterruptedTurns = {}) {
  return Object.fromEntries(
    Object.entries(turns).map(([id, turn]) => [
      id,
      typeof turn === "string" ? turn : turn.channel,
    ]),
  );
}

export function readInterrupted(storage: AgentStore): Interrupted {
  return interruptedOf(
    storage.keys().map((key) => [key, storage.get(key)] as const),
  );
}

/** What is saved now, also by another program sharing agent storage, which
 * this program's copy shows only after a restart. */
export async function readSavedInterrupted(
  storage: AgentStore,
): Promise<Interrupted> {
  return interruptedOf(Object.entries(await storage.scan(INTERRUPTED_PREFIX)));
}

function interruptedOf(
  entries: readonly (readonly [string, string | null])[],
): Interrupted {
  const turns: Record<string, InterruptedTurns> = {};
  for (const [key, value] of entries) {
    if (!key.startsWith(INTERRUPTED_PREFIX)) continue;
    const agent = key.slice(INTERRUPTED_PREFIX.length);
    let stored: unknown;
    try {
      stored = JSON.parse(value ?? "null");
    } catch {
      continue;
    }
    if (!AGENT_KEY.test(agent) || !stored || typeof stored !== "object")
      continue;
    const ids = Object.entries(stored).flatMap(([id, value]) => {
      const entry = ID.test(id) ? readEntry(value) : undefined;
      return entry === undefined ? [] : [[id, entry] as const];
    });
    if (ids.length) turns[agent] = Object.fromEntries(ids);
  }
  return turns;
}

/** Saves a membership's turns in its own key. Settles once the write is
 * saved; rejects when storage refuses it. */
export function writeInterrupted(
  storage: AgentStore,
  agent: AgentKey,
  turns: InterruptedTurns,
) {
  return storage.set(
    `${INTERRUPTED_PREFIX}${agent}`,
    Object.keys(turns).length
      ? JSON.stringify(
          Object.fromEntries(
            Object.entries(turns).map(([id, entry]) => [id, savedEntry(entry)]),
          ),
        )
      : null,
  );
}
