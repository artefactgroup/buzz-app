import type {
  AttentionObject,
  AttentionValue,
  TimerState,
} from "../../../features/agents/attention";
import {
  recordProblem,
  settleRecords,
} from "../../../features/agents/attention-records";
import type { SkippedObject } from "../../../features/agents/store";
import type { HostedAttention } from "../../../features/agents/types";

const INVALID = "Builderlab returned invalid attention.";

type Row = Readonly<{
  slug?: unknown;
  schema?: unknown;
  value_json?: unknown;
  timer_status?: Readonly<{ next_due_at?: unknown; used?: unknown }> | null;
}>;

/** Builderlab's `get-agent-attention` answer. Each object is a relay record
 * (`{schema, slug, value}`) checked as the relay reader checks the set; one
 * that fails is kept as skipped, so it cannot hide the rest. */
export function hostedAttention(
  result: Record<string, unknown>,
): HostedAttention {
  if (result.shown !== true) return { shown: false };
  const rows = result.objects ?? [];
  if (!Array.isArray(rows)) throw new Error(INVALID);
  const seen = new Set<string>();
  const valid: AttentionObject[] = [];
  const skipped: Record<string, SkippedObject> = {};
  const rowOf = new Map<string, Row>();
  for (const row of rows as readonly Row[]) {
    const slug = row?.slug;
    if (typeof slug !== "string" || seen.has(slug)) continue;
    seen.add(slug);
    rowOf.set(slug, row);
    const { value, problem } = readRow(slug, row);
    // Builderlab sends no revision times; nothing shown reads them.
    if (problem !== undefined)
      skipped[slug] = { slug, value, modifiedAt: 0, problem };
    else valid.push({ slug, value: value as AttentionValue, modifiedAt: 0 });
  }
  const settled = settleRecords(valid, skipped);
  const timers: Record<string, TimerState> = {};
  for (const { slug, value } of Object.values(settled.attention)) {
    const status = rowOf.get(slug)?.timer_status;
    const nextDue = integer(status?.next_due_at);
    const used = integer(status?.used ?? 0);
    if (value.type === "timer" && nextDue !== undefined && used !== undefined)
      timers[slug] = {
        armedAt: value.armed_at,
        nextDue: Math.floor(nextDue / 1000),
        used,
      };
  }
  return { shown: true, ...settled, timers };
}

/** A safe integer from a number or a number's string, as proto JSON sends int64. */
function integer(value: unknown): number | undefined {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

/** The record's value as stored, and why it is not an attention object. */
function readRow(slug: string, row: Row): { value: unknown; problem?: string } {
  const content = String(row.value_json);
  let record: unknown;
  try {
    record = JSON.parse(content);
  } catch {
    return { value: row.value_json, problem: "Record content is not JSON" };
  }
  const fields = (record && typeof record === "object" ? record : undefined) as
    | Record<string, unknown>
    | undefined;
  const value = fields?.value ?? row.value_json;
  const problem =
    recordProblem(record, slug, content) ??
    (row.schema !== fields?.schema
      ? "Record schema does not match its row"
      : undefined);
  return problem === undefined ? { value } : { value, problem };
}
