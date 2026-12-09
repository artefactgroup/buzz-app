import {
  ATTENTION_SCHEMA,
  nextOccurrence,
  OBJECT_LIMIT,
  validateObject,
  zoneProblem,
  type AttentionObject,
  type AttentionValue,
  type TimerWatch,
} from "./attention";
import type { SkippedObject } from "./store";

/** The largest record content (`validateObject`'s storage bound). */
export const CONTENT_BYTES = 65_535;

const encoder = new TextEncoder();

/** v1 plus calendar timers (a timer's `schedule`). Read, not yet written. */
export const ATTENTION_SCHEMA_V2 = "agent-attention/v2";

export const calendar = (value: unknown) =>
  !!value &&
  typeof value === "object" &&
  (value as { type?: unknown }).type === "timer" &&
  (value as { schedule?: unknown }).schedule !== undefined;

/** Why `value` has no `agent-attention/v1` form, or undefined: v1 defines
 * interval timers only. Calendar timers are `agent-attention/v2`, which this
 * build reads but does not write yet, so builds without a v2 reader never
 * meet one. */
export const unstorable = (value: unknown) =>
  calendar(value)
    ? `Calendar timers are not part of ${ATTENTION_SCHEMA}`
    : undefined;

/** Why a valid calendar timer can't run here, or undefined. NIP-AP lets
 * `armed_at` reach the last second a `Date` holds, and a first occurrence
 * past that has no date, so the record is skipped (and stays removable)
 * rather than throwing where the whole set applies. */
const unschedulable = (value: unknown) => {
  if (!calendar(value)) return undefined;
  try {
    nextOccurrence(value as TimerWatch, (value as TimerWatch).armed_at);
    return undefined;
  } catch {
    return "The timer's first scheduled time is past the last date this build can hold";
  }
};

/** A record's problem, or undefined; a check that throws is one too, so
 * one record never stops the others. */
const checked = (check: () => string | undefined) => {
  try {
    return check();
  } catch (error) {
    return `Record could not be read: ${String(error instanceof Error ? error.message : error)}`;
  }
};

/** Why the parsed `record`, whose JSON text is `content`, is not a readable
 * `agent-attention/v1` or `/v2` record of `slug`, or undefined. */
export const recordProblem = (
  record: unknown,
  slug: string | undefined,
  content: string,
) =>
  checked(() => {
    if (!record || typeof record !== "object" || Array.isArray(record))
      return "Record content is not a JSON object";
    const fields = record as Record<string, unknown>;
    if (!slug || fields.slug !== slug)
      return "Record identity does not match its slug";
    // Untrusted JSON: never coerced, as an object can throw.
    if (typeof fields.schema !== "string")
      return "Record schema is not a string";
    if (
      fields.schema !== ATTENTION_SCHEMA &&
      fields.schema !== ATTENTION_SCHEMA_V2
    )
      return `Unknown schema ${fields.schema}`;
    if (Object.keys(fields).sort().join() !== "schema,slug,value")
      return "Record content has other fields than schema, slug and value";
    if (encoder.encode(content).length > CONTENT_BYTES)
      return "Record content is too large";
    return (
      validateObject(slug, fields.value) ??
      (fields.schema === ATTENTION_SCHEMA
        ? unstorable(fields.value)
        : (zoneProblem(fields.value) ?? unschedulable(fields.value)))
    );
  });

/** The limit group a value counts in (NIP-AP Limits). */
export const group = (value: AttentionValue) =>
  value.type === "interest" ? "Interests" : "watches";

/** Applies the rules across records to the `valid` ones: a watch whose
 * Interest is in `skipped` is skipped, and each group keeps its first
 * `OBJECT_LIMIT` by slug. Returns the objects kept and every skipped one. */
export function settleRecords(
  valid: readonly AttentionObject[],
  skipped: Readonly<Record<string, SkippedObject>>,
) {
  const attention: Record<string, AttentionObject> = {};
  const settled: Record<string, SkippedObject> = { ...skipped };
  const counts = { Interests: 0, watches: 0 };
  // By slug, every Interest comes before every watch, so a watch sees whether
  // its Interest was skipped, including over the limit.
  for (const object of [...valid].sort((a, b) => (a.slug < b.slug ? -1 : 1))) {
    const kind = group(object.value);
    const parent =
      object.value.type === "interest"
        ? undefined
        : `interest/${object.value.interest_id}`;
    // A skipped Interest could be paused, so its watches do not run either.
    if (parent && settled[parent])
      settled[object.slug] = {
        ...object,
        problem: `Its Interest ${parent} is skipped`,
      };
    else if (++counts[kind] > OBJECT_LIMIT)
      settled[object.slug] = {
        ...object,
        problem: `Over the limit of ${OBJECT_LIMIT} ${kind}`,
      };
    else attention[object.slug] = object;
  }
  return { attention, skipped: settled };
}
