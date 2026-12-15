// The `attention` field of a buzz-agent-snapshot v1 file: an agent's Interests
// and watches, each an agent-attention/v2 value, without `schema`, keyed by the
// id in its slug (NIP-AP "Portable attention"). Readers that predate the field
// ignore it. A timer's `armed_at` and an event watch's `since` are runtime
// state: export leaves them out, and import sets them to the time of import, so
// a timer starts over and a watch matches only new events.
import {
  interestSlug,
  OBJECT_LIMIT,
  parseSlug,
  validateObject,
  watchSlug,
  zoneProblem,
  type AttentionObject,
  type AttentionValue,
} from "./attention";

type Portable<T> = T extends unknown ? Omit<T, "armed_at" | "since"> : never;
export type SnapshotAttention = Readonly<{
  interests: Readonly<Record<string, Portable<AttentionValue>>>;
  watches: Readonly<Record<string, Portable<AttentionValue>>>;
}>;
/** Attention values by slug, Interests first, as an import writes them. */
export type ImportedAttention = Readonly<Record<string, AttentionValue>>;

/** The snapshot field for an agent's attention, or undefined when it has none.
 * It holds only what another client can import: an object v2 finds invalid,
 * such as a calendar timer whose zone is a UTC offset, stays behind, and so
 * does a watch whose Interest stays behind. */
export function snapshotAttention(
  attention: Readonly<Record<string, AttentionObject>>,
): SnapshotAttention | undefined {
  const interests: Record<string, Portable<AttentionValue>> = {};
  const watches: Record<string, Portable<AttentionValue>> = {};
  for (const { slug, value } of Object.values(attention)) {
    const parsed = parseSlug(slug);
    if (!parsed || problem(slug, value)) continue;
    (parsed.space === "interest" ? interests : watches)[parsed.id] =
      withoutRuntime(value);
  }
  const used = Object.fromEntries(
    Object.entries(watches).filter(
      ([, watch]) =>
        (watch as { interest_id: string }).interest_id in interests,
    ),
  );
  // Every watch it keeps uses one of its Interests.
  return Object.keys(interests).length
    ? { interests, watches: used }
    : undefined;
}

/** `value` without the times from where the agent ran. */
function withoutRuntime(value: AttentionValue) {
  const {
    armed_at: _,
    since: __,
    ...portable
  } = value as AttentionValue & { armed_at?: number; since?: number };
  return portable as Portable<AttentionValue>;
}

function record(value: unknown, label: string) {
  const object = typeof value === "object" && !Array.isArray(value);
  if (!value || !object) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

/** The values in a snapshot's `attention`, ready to save for a new agent.
 * Throws, naming the object, when any of them is not one this app could save,
 * so an import never leaves part of an agent's attention behind. */
export function importedAttention(
  field: unknown,
  now = Math.floor(Date.now() / 1000),
): ImportedAttention | undefined {
  if (field === undefined) return undefined;
  const { interests = {}, watches = {} } = record(field, "attention");
  const ids = Object.keys(record(interests, "attention.interests"));
  const entries = [
    ...ids.map(
      (id) =>
        [interestSlug(id), (interests as Record<string, unknown>)[id]] as const,
    ),
    ...Object.entries(record(watches, "attention.watches")).map(
      ([id, value]) => [watchSlug(id), stamped(value, now)] as const,
    ),
  ];
  checkLimits(ids.length, entries.length - ids.length);
  const imported = Object.fromEntries(
    entries.map(([slug, value]) => [slug, valid(slug, value, ids)]),
  );
  return entries.length ? imported : undefined;
}

function checkLimits(interests: number, watches: number) {
  if (interests > OBJECT_LIMIT || watches > OBJECT_LIMIT)
    throw new Error(
      `A snapshot holds at most ${OBJECT_LIMIT} Interests and ${OBJECT_LIMIT} watches`,
    );
}

/** `value` as one this app could save, its watch using one of `ids`. */
function valid(slug: string, value: unknown, ids: readonly string[]) {
  const found = problem(slug, value);
  if (found) throw new Error(`Attention ${slug}: ${found}`);
  const checked = value as AttentionValue;
  if (checked.type !== "interest" && !ids.includes(checked.interest_id))
    throw new Error(
      `Attention ${slug} uses Interest ${checked.interest_id}, which the snapshot does not have`,
    );
  return checked;
}

/** Why `value` is not a valid agent-attention/v2 object at `slug`. */
const problem = (slug: string, value: unknown) =>
  validateObject(slug, value) ?? zoneProblem(value);

/** A watch armed now: a timer's schedule starts and an event watch's matching
 * begins at the time of import. */
function stamped(value: unknown, now: number) {
  if (!value || typeof value !== "object") return value;
  const watch = value as Record<string, unknown>;
  if (watch.type === "timer") return { ...watch, armed_at: now };
  if (watch.type === "event") return { ...watch, since: now };
  return watch;
}
