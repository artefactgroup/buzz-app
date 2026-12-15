import { describe, expect, it } from "vitest";
import type { EventWatch, IntervalTimer } from "./attention";
import {
  AGENT_BYTES,
  ABSENT,
  checkedWrite,
  interestIds,
  show,
  token,
  watchSummaries,
} from "./attention-objects";
import { setAttention, type AgentRecord } from "./store";

const channel = "0b8e2a3c-1d4f-4a5b-8c6d-7e8f9a0b1c2d";
const now = 10_000;
const interest = (instructions: string) =>
  ({ type: "interest", instructions }) as const;
const watch = (patch: Partial<EventWatch> = {}): EventWatch => ({
  type: "event",
  interest_id: "triage",
  enabled: true,
  since: 1,
  channels: [channel],
  kinds: [9],
  ...patch,
});
const timer = (patch: Partial<IntervalTimer> = {}): IntervalTimer => ({
  type: "timer",
  interest_id: "triage",
  prompt: "check",
  enabled: true,
  interval_secs: 60,
  armed_at: now,
  max_occurrences: 1,
  expires_at: null,
  ...patch,
});
function record(): AgentRecord {
  let value: AgentRecord = {
    pubkey: "a".repeat(64),
    attention: {},
    config: {},
  };
  value = setAttention(value, "interest/triage", interest("Triage."), now);
  value = setAttention(value, "interest/other", interest("Other."), now);
  value = setAttention(value, "watch/asks", watch({ name: "Asks" }), now);
  return value;
}
const write = async (
  value: AgentRecord,
  slug: string,
  next: Parameters<typeof checkedWrite>[2],
  scope?: string,
) =>
  checkedWrite(
    value,
    slug,
    next,
    {
      expected: (await show(value, slug, now)).expected_state,
      ...(scope ? { interest: scope } : {}),
    },
    now,
  );

describe("expected-state tokens", () => {
  it("are absent for a missing object, and follow content, not key order", async () => {
    expect(await show(record(), "watch/none", now)).toEqual({
      result: "not-found",
      object: null,
      expected_state: ABSENT,
    });
    const a = await token({ id: "x", type: "interest", instructions: "i" });
    const b = await token({ instructions: "i", type: "interest", id: "x" });
    expect(a).toMatch(/^object-v1:[0-9a-f]{64}$/);
    expect(a).toBe(b);
    expect(
      await token({ id: "x", type: "interest", instructions: "j" }),
    ).not.toBe(a);
  });

  it("refuse a write without a token, with a stale one, or creating over an object", async () => {
    const start = record();
    const shown = await show(start, "watch/asks", now);
    await expect(
      checkedWrite(start, "watch/asks", null, { expected: "" }, now),
    ).rejects.toThrow(/^invalid-operation:/);
    const edited = await write(start, "watch/asks", watch({ name: "Edited" }));
    await expect(
      checkedWrite(
        edited,
        "watch/asks",
        null,
        { expected: shown.expected_state },
        now,
      ),
    ).rejects.toThrow(/^conflict:/);
    await expect(
      checkedWrite(edited, "watch/asks", watch(), { expected: ABSENT }, now),
    ).rejects.toThrow(/^conflict:/);
    // An unrelated object's edit does not conflict.
    const other = await write(edited, "interest/other", interest("Changed."));
    expect((await show(other, "watch/asks", now)).expected_state).toBe(
      (await show(edited, "watch/asks", now)).expected_state,
    );
  });
});

describe("checked writes", () => {
  it("keep a scoped caller to its own Interest", async () => {
    const start = record();
    await expect(show(start, "watch/asks", now, "other")).rejects.toThrow(
      /^wrong-scope:/,
    );
    await expect(
      write(start, "watch/new", watch({ interest_id: "other" }), "triage"),
    ).rejects.toThrow(/^wrong-scope:/);
    await expect(
      write(start, "interest/other", interest("x"), "triage"),
    ).rejects.toThrow(/^wrong-scope:/);
    const added = await write(start, "watch/new", watch(), "triage");
    expect(added.attention["watch/new"]).toBeDefined();
  });

  it("need the watch's Interest, and never move or retype a watch", async () => {
    const start = record();
    await expect(
      write(start, "watch/lost", watch({ interest_id: "missing" })),
    ).rejects.toThrow(/^not-found:.*set it first/);
    await expect(
      write(start, "watch/asks", watch({ interest_id: "other" })),
    ).rejects.toThrow(/^invalid-operation:.*move/);
    await expect(write(start, "watch/asks", timer())).rejects.toThrow(
      /^invalid-operation:.*type/,
    );
    await expect(write(start, "watch/asks", interest("x"))).rejects.toThrow(
      /^invalid:/,
    );
  });

  it("lets an internal helper move a watch with its current owner's token", async () => {
    const start = record();
    const expected = (await show(start, "watch/asks", now)).expected_state;
    const next = watch({ interest_id: "other" });
    const options = { expected, interest: "triage", move: true };
    const moved = await checkedWrite(start, "watch/asks", next, options, now);
    expect(moved.attention["watch/asks"]?.value).toEqual(next);
    await expect(
      checkedWrite(
        start,
        "watch/asks",
        next,
        { ...options, interest: "other" },
        now,
      ),
    ).rejects.toThrow(/^wrong-scope:/);
    await expect(
      checkedWrite(moved, "watch/asks", next, options, now),
    ).rejects.toThrow(/^wrong-scope:/);
    const edited = await write(start, "watch/asks", watch({ name: "Edited" }));
    await expect(
      checkedWrite(edited, "watch/asks", next, options, now),
    ).rejects.toThrow(/^conflict:/);
    await expect(
      checkedWrite(
        start,
        "watch/asks",
        watch({ interest_id: "missing" }),
        options,
        now,
      ),
    ).rejects.toThrow(/^not-found:/);
    await expect(
      checkedWrite(
        start,
        "watch/asks",
        timer({ interest_id: "other" }),
        options,
        now,
      ),
    ).rejects.toThrow(/^invalid-operation:.*type/);
  });

  it("remove an Interest only after its watches", async () => {
    const start = record();
    await expect(write(start, "interest/triage", null)).rejects.toThrow(
      /^invalid-operation:.*asks/,
    );
    const bare = await write(start, "watch/asks", null);
    const gone = await write(bare, "interest/triage", null);
    expect(interestIds(gone)).toEqual(["other"]);
  });

  it("keep an Interest whose only remaining watch this app skipped", async () => {
    const bare = await write(record(), "watch/asks", null);
    const value: AgentRecord = {
      ...bare,
      skipped: {
        "watch/over": {
          slug: "watch/over",
          value: timer(),
          modifiedAt: 1,
          problem: "Over the limit",
        },
      },
    };
    await expect(write(value, "interest/triage", null)).rejects.toThrow(
      /^invalid-operation: .*over.*your owner can remove/,
    );
  });

  it("report the format's own problems as invalid", async () => {
    await expect(
      write(record(), "watch/asks", watch({ since: 0 })),
    ).rejects.toThrow(/^invalid: since/);
    // Before any scope or Interest check could name a field it lacks.
    await expect(
      write(record(), "watch/junk", "junk" as never, "triage"),
    ).rejects.toThrow(/^invalid:/);
  });

  it("keep an agent's timers at least a minute apart, except one the owner set", async () => {
    await expect(
      write(record(), "watch/fast", timer({ interval_secs: 1 })),
    ).rejects.toThrow(/^invalid: interval_secs must be at least 60/);
    const owned = setAttention(
      record(),
      "watch/fast",
      timer({ interval_secs: 1 }),
      now,
    );
    const edited = await write(
      owned,
      "watch/fast",
      timer({ interval_secs: 1, prompt: "faster" }),
    );
    expect(edited.attention["watch/fast"]?.value).toMatchObject({
      prompt: "faster",
    });
  });

  it("cap the attention one agent can store", async () => {
    let value = record();
    const long = "x".repeat(16_000);
    for (let index = 0; index < Math.floor(AGENT_BYTES / 16_100); index++)
      value = await write(value, `interest/i${index}`, interest(long));
    await expect(write(value, "interest/more", interest(long))).rejects.toThrow(
      `invalid: Your attention would take more than ${AGENT_BYTES / 1024} KB`,
    );
    // Removing is always allowed.
    value = await write(value, "interest/i0", null);
    expect(value.attention).not.toHaveProperty("interest/i0");
  });

  it("refuse to replace an object this app could not read", async () => {
    const value: AgentRecord = {
      ...record(),
      skipped: {
        "watch/new": {
          slug: "watch/new",
          value: { type: "future" },
          modifiedAt: 1,
          problem: "Unknown type",
        },
      },
    };
    for (const next of [watch(), null])
      await expect(write(value, "watch/new", next)).rejects.toThrow(
        /^invalid-operation: watch\/new is stored in a form this app cannot read/,
      );
  });
});

describe("summaries", () => {
  it("includes source names in summaries and searches", async () => {
    const value = await write(record(), "watch/ci", {
      type: "source",
      provider: "example/command",
      interest_id: "triage",
      enabled: true,
      name: "Release checks",
      config: {},
    });
    expect(
      watchSummaries(value, { type: "source", search: "Release checks" }, now),
    ).toEqual([
      {
        id: "ci",
        interest_id: "triage",
        name: "Release checks",
        type: "source",
        status: "enabled",
      },
    ]);
  });
  it("give each watch's status and filter by type, status and search", async () => {
    let value = record();
    value = await write(value, "watch/once", timer());
    value = await write(value, "watch/off", timer({ enabled: false }));
    value = await write(
      value,
      "watch/done",
      timer({ armed_at: now - 600, max_occurrences: 2 }),
    );
    value = await write(
      value,
      "watch/judged",
      watch({
        enabled: false,
        classifier: { questions: { a: { question: "q" } } },
      }),
    );
    expect(watchSummaries(value, {}, now)).toEqual([
      {
        id: "asks",
        interest_id: "triage",
        name: "Asks",
        type: "event",
        status: "enabled",
      },
      { id: "done", interest_id: "triage", type: "timer", status: "spent" },
      {
        id: "judged",
        interest_id: "triage",
        type: "event",
        status: "disabled",
        classified: true,
      },
      { id: "off", interest_id: "triage", type: "timer", status: "inactive" },
      { id: "once", interest_id: "triage", type: "timer", status: "armed" },
    ]);
    const ids = (filter: Parameters<typeof watchSummaries>[1]) =>
      watchSummaries(value, filter, now).map((summary) => summary.id);
    expect(ids({ type: "timer", status: "spent" })).toEqual(["done"]);
    expect(ids({ search: "As" })).toEqual(["asks"]);
    expect(ids({ search: "as" })).toEqual(["asks"]);
    expect(ids({ interest: "other" })).toEqual([]);
    expect((await show(value, "watch/once", now)).object).toMatchObject({
      status: "armed",
      used: 0,
      next_due: now + 60,
    });
  });
});

describe("calendar time zones from an agent's tools", () => {
  it("refuses a new non-IANA zone, but keeps a stored one editable", async () => {
    const scheduled = (time_zone: string, enabled = true) =>
      ({
        ...timer(),
        interval_secs: undefined,
        schedule: { time: "09:00", time_zone },
        enabled,
      }) as unknown as IntervalTimer;
    await expect(
      write(record(), "watch/cal", scheduled("+05:30")),
    ).rejects.toThrow(/IANA time zone name/);
    // As Stable may have stored it locally.
    const stored = setAttention(
      record(),
      "watch/cal",
      scheduled("+05:30"),
      now,
    );
    const paused = await write(stored, "watch/cal", scheduled("+05:30", false));
    expect(paused.attention["watch/cal"]?.value).toMatchObject({
      enabled: false,
    });
    await expect(
      write(stored, "watch/cal", scheduled("america/new_york")),
    ).rejects.toThrow(/IANA time zone name/);
    const named = await write(stored, "watch/cal", scheduled("Asia/Kolkata"));
    expect(named.attention["watch/cal"]?.value).toMatchObject({
      schedule: { time_zone: "Asia/Kolkata" },
    });
  });
});
