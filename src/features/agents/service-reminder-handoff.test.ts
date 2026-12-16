// A desktop reminder's durable handoff when custody moves, its community
// disconnects, or putting back an occurrence that never started keeps failing.
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { echo, setup } from "./service-setup";
import { bot, channel, event } from "./service-testing";
import { fileStore } from "./state";
import { type AgentStore, StaleWrite } from "./store";
import { sharedFiles } from "./test-fakes";
import type { AgentIdentity } from "./native";
import type { ReadFilter, RelayEvent } from "../relay/events";

afterEach(() => {
  vi.useRealTimers();
});
afterAll(() => {
  for (const level of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, level).mockImplementation(() => {});
});

function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => (resolve = accept));
  return { promise, resolve };
}

const record = `buzz.agent.v1:${bot}`;
const root = "e".repeat(64);
const timer = {
  type: "timer",
  interest_id: "default",
  prompt: "check in",
  enabled: true,
  interval_secs: 60,
  armed_at: 1_000,
  max_occurrences: 10,
  expires_at: null,
} as const;
const watch = {
  type: "event",
  interest_id: "a",
  enabled: true,
  since: 1,
  channels: [channel],
  kinds: [9],
} as const;

/** A disk whose writes `write` may hold or fail first. */
function disk(write?: (value: string | null) => Promise<void> | void) {
  const files = new Map<string, string>();
  const storage = fileStore(
    new Map(),
    async (key, value) => {
      if (key === record) await write?.(value);
      if (value === null) files.delete(key);
      else files.set(key, value);
    },
    undefined,
    async (key) => files.get(key) ?? null,
  );
  return { files, storage };
}

/** `storage`, whose record reads by the app, not by its own saves, run
 * `read` first, which may fail them. */
function reading(storage: AgentStore, read: () => void): AgentStore {
  return {
    ...storage,
    read: async (key) => {
      if (key === record) read();
      return storage.read(key);
    },
  };
}

/** Fails the next `count` record reads once armed, or once armed for after
 * a stale save, after this program next drops a save as stale: as when the
 * file can't be read just after another copy wrote it. */
function unreadableAfterStale(count: number) {
  let left = 0;
  let armed = false;
  let failed = 0;
  vi.spyOn(console, "warn").mockImplementation((_text, error) => {
    if (armed && error instanceof StaleWrite) {
      armed = false;
      left = count;
    }
  });
  return {
    arm: (now = false) => {
      if (now) left = count;
      else armed = true;
    },
    read: () => {
      if (left <= 0) return;
      left--;
      failed++;
      throw new Error("record unreadable");
    },
    failed: () => failed,
  };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

/** Another copy claims the agent, as a heard event makes this copy ask. */
async function takenOver(f: Fixture, id = "e1") {
  const claims = f.native.claim.mock.calls.length;
  f.native.claim.mockResolvedValue(false);
  f.emit({ events: [event(id, { content: id, created_at: 1_061 })] });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.native.claim.mock.calls.length).toBeGreaterThan(claims);
}

/** Replaces the agent's runner while its handoff saves, so its turn never
 * starts. */
async function replaced(f: Fixture, identities: AgentIdentity[]) {
  identities[0] = { ...echo, protectionRevision: 1 };
  await f.service.refresh();
}

it.each(["before", "during", "after"] as const)(
  "never starts or rewrites a reminder another copy took over %s its handoff saved",
  async (at) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const lookup = gate();
    const writing = gate();
    const written = gate();
    const turn = gate();
    const { files, storage } = disk(async (value) => {
      if (at === "during" && value?.includes('"delivery":"handing-off"')) {
        writing.resolve();
        await written.promise;
      }
    });
    const f = await setup({
      identities: [echo],
      storage,
      extend: ({ native }) => {
        const query = native.query.getMockImplementation();
        native.query.mockImplementation(async (member, filters) => {
          if (!(filters as ReadFilter[]).some((f) => f.ids?.includes(root)))
            return (await query?.(member, filters)) ?? [];
          if (at === "before") await lookup.promise;
          return [event(root, { tags: [["h", channel]] })] as RelayEvent[];
        });
      },
    });
    try {
      f.run.mockImplementation(async ({ trigger }) => {
        if (trigger.type === "timer") await turn.promise;
      });
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/tick": { ...timer, channel, root },
          "watch/a": watch,
        } as never,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      if (at === "before") {
        await takenOver(f);
        lookup.resolve();
      } else if (at === "during") {
        await writing.promise;
        await takenOver(f);
        written.resolve();
        await vi.advanceTimersByTimeAsync(0);
      } else {
        await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
        await takenOver(f);
      }
      const theirs = "the other copy's record";
      if (at !== "before") files.set(record, theirs);
      turn.resolve();
      await vi.advanceTimersByTimeAsync(400_000);
      expect(f.run).toHaveBeenCalledTimes(at === "after" ? 1 : 0);
      if (at === "before") expect(files.get(record)).not.toContain("handing");
      else expect(files.get(record)).toBe(theirs);
    } finally {
      lookup.resolve();
      written.resolve();
      turn.resolve();
      await f.ctx.fiber.dispose();
    }
  },
);

it("leaves another copy's record when its community disconnects before a reminder settles", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const turn = gate();
  const { files, storage } = disk();
  const f = await setup({ identities: [echo], storage });
  try {
    f.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer") await turn.promise;
    });
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": timer },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    f.connect(false);
    await vi.waitFor(() => expect(f.native.release).toHaveBeenCalledWith(bot));
    const theirs = files.get(record)?.replace('"used":1', '"used":5');
    if (!theirs?.includes('"used":5')) throw new Error("Expected a handoff");
    files.set(record, theirs);
    turn.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    f.connect(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(files.get(record)).toBe(theirs);
    expect(f.run).toHaveBeenCalledOnce();
  } finally {
    turn.resolve();
    await f.ctx.fiber.dispose();
  }
});

it.each(["is saved", "fails"] as const)(
  "lets the agent go only once a reminder's settle that began before its community disconnected %s",
  async (outcome) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const turn = gate();
    const writing = gate();
    const written = gate();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { files, storage } = disk(async (value) => {
      if (
        files.get(record)?.includes("handing-off") &&
        !value?.includes("handing-off")
      ) {
        writing.resolve();
        await written.promise;
        if (outcome === "fails") throw new Error("disk full");
      }
    });
    const f = await setup({ identities: [echo], storage });
    try {
      f.run.mockImplementation(async ({ trigger }) => {
        if (trigger.type === "timer") await turn.promise;
      });
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: { "watch/tick": timer },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
      turn.resolve();
      await writing.promise;
      f.connect(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.native.release).not.toHaveBeenCalled();
      written.resolve();
      await vi.waitFor(() =>
        expect(f.native.release).toHaveBeenCalledWith(bot),
      );
      const saved = files.get(record);
      if (outcome === "is saved") {
        expect(saved).toContain('"used":1');
        expect(saved).not.toContain("handing-off");
      } else {
        expect(saved).toContain('"delivery":"handing-off"');
        // Another copy holds it now: this one never writes again.
        files.set(record, "the other copy's record");
        await vi.advanceTimersByTimeAsync(400_000);
        expect(files.get(record)).toBe("the other copy's record");
      }
      expect(f.run).toHaveBeenCalledOnce();
    } finally {
      turn.resolve();
      written.resolve();
      warn.mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

it.each(["is put back", "can't be put back"] as const)(
  "lets the agent go once a reminder whose handoff landed as its last community disconnected %s, without starting it",
  async (outcome) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const writing = gate();
    const written = gate();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { files, storage } = disk(async (value) => {
      if (
        value?.includes("handing-off") &&
        !files.get(record)?.includes("handing-off")
      ) {
        writing.resolve();
        await written.promise;
      } else if (
        outcome === "can't be put back" &&
        files.get(record)?.includes("handing-off")
      )
        throw new Error("disk full");
    });
    const f = await setup({ identities: [echo], storage });
    let atRelease: string | undefined;
    f.native.release.mockImplementation(async () => {
      atRelease = files.get(record);
    });
    try {
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: { "watch/tick": timer },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await writing.promise;
      f.connect(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.native.release).not.toHaveBeenCalled();
      written.resolve();
      await vi.waitFor(() =>
        expect(f.native.release).toHaveBeenCalledWith(bot),
      );
      expect(f.run).not.toHaveBeenCalled();
      if (outcome === "is put back") {
        expect(JSON.parse(atRelease ?? "{}").timers["watch/tick"]).toEqual({
          armedAt: 1_000,
          nextDue: 1_060,
          used: 0,
        });
        f.connect(true);
        await vi.advanceTimersByTimeAsync(30_000);
        await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(5_000);
        expect(files.get(record)).not.toContain("handing-off");
        expect(files.get(record)).toContain('"used":1');
      } else {
        expect(atRelease).toContain('"delivery":"handing-off"');
        // Another copy may hold it now: this one never writes it again.
        files.set(record, "the other copy's record");
        await vi.advanceTimersByTimeAsync(400_000);
        expect(files.get(record)).toBe("the other copy's record");
        expect(f.run).not.toHaveBeenCalled();
      }
    } finally {
      written.resolve();
      warn.mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

it("settles a reminder when its community disconnects while another community still runs the agent", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const turn = gate();
  const { files, storage } = disk();
  const f = await setup({ storage });
  try {
    await f.service.create({ type: "example/echo", name: "Echo" });
    f.select(f.second.origin);
    await vi.waitFor(() =>
      expect(f.service.joinable().map((agent) => agent.key)).toEqual([bot]),
    );
    await f.service.join(bot);
    f.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer") await turn.promise;
    });
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": timer },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() =>
      expect(
        f.run.mock.calls.filter(([{ trigger }]) => trigger.type === "timer"),
      ).toHaveLength(1),
    );
    expect(files.get(record)).toContain("handing-off");
    f.connect(false);
    turn.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.native.release).not.toHaveBeenCalled();
    expect(files.get(record)).toContain('"used":1');
    expect(files.get(record)).not.toContain("handing-off");
  } finally {
    turn.resolve();
    await f.ctx.fiber.dispose();
  }
});

/** A reminder whose turn never started, and whose occurrence can't be put
 * back until `recovers` says the disk works again. */
async function unstarted(
  recovers: (failures: number) => boolean,
  attention: Record<string, unknown> = { "watch/tick": timer },
  read?: () => void,
) {
  vi.useFakeTimers({ now: 1_000_000 });
  const identities: AgentIdentity[] = [echo];
  const writing = gate();
  const written = gate();
  let failures = 0;
  const { files, storage } = disk(async (value) => {
    if (value?.includes('"delivery":"handing-off"')) {
      if (failures) return;
      writing.resolve();
      await written.promise;
    } else if (
      files.get(record)?.includes("handing-off") &&
      !recovers(failures)
    ) {
      failures++;
      throw new Error("disk full");
    }
  });
  const f = await setup({
    identities,
    storage: read ? reading(storage, read) : storage,
  });
  await f.service.save(bot, {
    attentionEnabled: true,
    attention: attention as never,
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await writing.promise;
  await replaced(f, identities);
  written.resolve();
  await vi.waitFor(() => expect(failures).toBe(1));
  expect(f.run).not.toHaveBeenCalled();
  return { f, files };
}

it("puts back a reminder that never started once its disk recovers after 400 seconds", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let until = Number.POSITIVE_INFINITY;
  const { f, files } = await unstarted(() => Date.now() >= until, {
    "watch/tick": { ...timer, max_occurrences: 1 },
  });
  until = Date.now() + 400_000;
  try {
    await vi.advanceTimersByTimeAsync(700_000);
    expect(files.get(record)).not.toContain("handing-off");
    expect(f.service.find(bot)?.timers["watch/tick"]?.delivery).not.toBe(
      "uncertain",
    );
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
  } finally {
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("stops putting back a reminder when the app stops", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { f } = await unstarted(() => false);
  const tries = () =>
    warn.mock.calls.filter(
      ([text]) => text === "Reminder handoff was not settled",
    ).length;
  await vi.advanceTimersByTimeAsync(700_000);
  expect(tries()).toBeGreaterThan(5);
  try {
    await f.ctx.fiber.dispose();
    const stopped = tries();
    await vi.advanceTimersByTimeAsync(3_000_000);
    expect(tries()).toBe(stopped);
  } finally {
    warn.mockRestore();
  }
});

it("starts both occurrences of a twice-run reminder when the next falls due while the first is put back", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  // Putting the first back fails at 0, 5, 15 and 35 seconds; the next falls
  // due at 60 seconds, before the retry at 75.
  const { f, files } = await unstarted((failures) => failures >= 4, {
    "watch/tick": { ...timer, max_occurrences: 2 },
  });
  try {
    await vi.advanceTimersByTimeAsync(200_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
    // Both counted, it is spent.
    await vi.waitFor(() =>
      expect(f.service.find(bot)?.attention["watch/tick"]).toBeUndefined(),
    );
    expect(files.get(record)).not.toContain("handing-off");
  } finally {
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it.each(["runs", "is cancelled"] as const)(
  "keeps holding a reminder being put back across a prompt edit, and the held occurrence %s once",
  async (outcome) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let failed = 0;
    // Putting the first back fails at 0, 5, 15 and 35 seconds; the prompt is
    // edited then, and the next falls due at 60, before the retry at 75.
    const { f, files } = await unstarted(
      (failures) => {
        if (failures < 4) failed = failures + 1;
        return failures >= 4;
      },
      { "watch/tick": { ...timer, max_occurrences: 2 } },
    );
    try {
      for (let waited = 0; failed < 4 && waited < 60; waited++)
        await vi.advanceTimersByTimeAsync(1_000);
      expect(failed).toBe(4);
      await f.service.save(bot, {
        attention: {
          "watch/tick": { ...timer, max_occurrences: 2, prompt: "edited" },
        } as never,
      });
      const handle = f.plugin.agents.handle(bot);
      if (!handle?.attention) throw new Error("Expected attention");
      const held = () => handle.attention?.wakes({ watch: "tick" }).wakes;
      expect(held()).toEqual([
        expect.objectContaining({ id: "timer/tick@1060", state: "held" }),
      ]);
      if (outcome === "is cancelled")
        handle.attention.cancelWake("timer/tick@1060");
      // The next occurrence falls due at 1120, before the retry at 1136: it
      // waits for the held one, or runs on time once that is cancelled.
      await vi.advanceTimersByTimeAsync(1_125_000 - Date.now());
      const runs = () =>
        f.run.mock.calls.filter(([{ trigger }]) => trigger.type === "timer");
      expect(runs()).toHaveLength(outcome === "runs" ? 0 : 1);
      if (outcome === "runs") expect(held()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(200_000);
      await vi.waitFor(() =>
        expect(runs()).toHaveLength(outcome === "runs" ? 2 : 1),
      );
      await vi.waitFor(() =>
        expect(f.service.find(bot)?.attention["watch/tick"]).toBeUndefined(),
      );
      expect(files.get(record)).not.toContain("handing-off");
    } finally {
      warn.mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

it("skips only the occurrence being put back when its wake is cancelled", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let cancelled = false;
  const { f, files } = await unstarted(() => cancelled, {
    "watch/tick": { ...timer, max_occurrences: 3 },
    "watch/a": watch,
  });
  try {
    f.emit({ events: [event("e1", { content: "e1", created_at: 1_061 })] });
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    const attention = f.run.mock.calls[0]?.[0].agent.attention;
    if (!attention) throw new Error("Expected a run");
    expect(attention.wakes({ watch: "tick" }).wakes).toEqual([
      expect.objectContaining({ id: "timer/tick@1060", state: "held" }),
    ]);
    attention.cancelWake("timer/tick@1060");
    cancelled = true;
    expect(attention.wakes({ watch: "tick" }).wakes).toEqual([]);
    // Saved as used once its retry comes, before the next one is due.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(files.get(record)).not.toMatch(/handing-off|uncertain/);
    expect(files.get(record)).toContain('"used":1');
    expect(f.service.find(bot)?.timers["watch/tick"]?.delivery).toBeUndefined();
    expect(f.run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(70_000);
    await vi.waitFor(() =>
      expect(
        f.run.mock.calls.filter(([{ trigger }]) => trigger.type === "timer"),
      ).toHaveLength(1),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(
      f.run.mock.calls.filter(([{ trigger }]) => trigger.type === "timer"),
    ).toHaveLength(1);
    expect(f.service.find(bot)?.timers["watch/tick"]).toMatchObject({
      used: 2,
    });
    expect(files.get(record)).toContain('"used":2');
  } finally {
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

/** Echo, the agent's harness, with Relay registered beside it to switch to. */
async function switchable(storage: ReturnType<typeof disk>["storage"]) {
  const f = await setup({ identities: [echo], storage });
  const relay = vi.fn(async () => {});
  f.ctx
    .extend({ pluginOwner: Object.freeze({ id: "other", revision: "one" }) })
    .agents.register<{ prompt: string }>({
      id: "relay",
      title: "Relay",
      defaults: () => ({ config: { prompt: "" } }),
      run: relay,
    });
  return { ...f, relay };
}

it.each([
  "preparing",
  "saving",
  "saving, and putting it back fails twice,",
] as const)(
  "gives a reminder to the new harness once when a harness change stops it while %s its handoff",
  async (at) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const lookup = gate();
    const writing = gate();
    const written = gate();
    const saving = at !== "preparing";
    const failing = at === "saving, and putting it back fails twice,";
    let failures = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { files, storage } = disk(async (value) => {
      if (saving && value?.includes('"delivery":"handing-off"')) {
        writing.resolve();
        await written.promise;
      } else if (
        failing &&
        failures < 2 &&
        files.get(record)?.includes("handing-off")
      ) {
        failures++;
        throw new Error("disk full");
      }
    });
    const f = await switchable(storage);
    const query = f.native.query.getMockImplementation();
    f.native.query.mockImplementation(async (member, filters) => {
      if (!(filters as ReadFilter[]).some((f) => f.ids?.includes(root)))
        return (await query?.(member, filters)) ?? [];
      if (at === "preparing") await lookup.promise;
      return [event(root, { tags: [["h", channel]] })] as RelayEvent[];
    });
    try {
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/tick": { ...timer, max_occurrences: 1, channel, root },
        } as never,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      if (saving) await writing.promise;
      const switching = f.service.retype(bot, "other/relay");
      await vi.advanceTimersByTimeAsync(0);
      lookup.resolve();
      written.resolve();
      await switching;
      expect(f.service.find(bot)?.type).toBe("other/relay");
      await vi.advanceTimersByTimeAsync(400_000);
      expect(f.run).not.toHaveBeenCalled();
      expect(f.relay).toHaveBeenCalledOnce();
      expect(files.get(record)).not.toMatch(/handing-off|uncertain/);
      expect(f.service.find(bot)?.attention["watch/tick"]).toBeUndefined();
      expect(failures).toBe(failing ? 2 : 0);
    } finally {
      lookup.resolve();
      written.resolve();
      warn.mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

it("never gives a reminder a harness change stopped mid-delivery to the new harness", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { files, storage } = disk();
  const f = await switchable(storage);
  const signals: AbortSignal[] = [];
  try {
    f.run.mockImplementation(async ({ signal }) => {
      signals.push(signal);
      await new Promise((resolve) =>
        signal.addEventListener("abort", resolve, { once: true }),
      );
    });
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, max_occurrences: 1 } },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    expect(files.get(record)).toContain("handing-off");
    await f.service.retype(bot, "other/relay");
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    await vi.advanceTimersByTimeAsync(400_000);
    expect(f.relay).not.toHaveBeenCalled();
    expect(f.run).toHaveBeenCalledOnce();
    expect(files.get(record)).toContain('"used":1');
    expect(files.get(record)).not.toContain("handing-off");
    expect(f.service.find(bot)?.timers["watch/tick"]?.delivery).toBe(
      "uncertain",
    );
    expect(f.service.snapshot().interrupted).toEqual([]);
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it.each(["completed", "left uncertain"] as const)(
  "never replays a reminder another copy %s when this copy holds the agent again",
  async (outcome) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk: shared, open } = sharedFiles();
    const turn = gate();
    const first = await setup({ identities: [echo], storage: open() });
    first.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer" && outcome === "left uncertain")
        await turn.promise;
    });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": timer },
    });
    const second = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
      if (outcome === "completed")
        await vi.waitFor(() =>
          expect(shared.get(record)).not.toContain("handing-off"),
        );
      first.native.claim.mockResolvedValue(false);
      second.native.claim.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(second.run).not.toHaveBeenCalled();
      expect(second.service.find(bot)?.timers["watch/tick"]).toMatchObject({
        used: 1,
        ...(outcome === "left uncertain" ? { delivery: "uncertain" } : {}),
      });
      // The next occurrence is this copy's to run.
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
      expect(first.run).toHaveBeenCalledOnce();
    } finally {
      turn.resolve();
      await first.ctx.fiber.dispose();
      await second.ctx.fiber.dispose();
    }
  },
);

it.each(["completed and removed", "removed", "turned off", "rearmed"] as const)(
  "takes a reminder another copy %s once this copy holds the agent again, never running its old schedule",
  async (change) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk: shared, open } = sharedFiles();
    const once = { ...timer, max_occurrences: 1 };
    const first = await setup({ identities: [echo], storage: open() });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": once },
    });
    const second = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    try {
      if (change === "completed and removed") {
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
      } else
        await first.service.save(bot, {
          attention: {
            "watch/tick":
              change === "removed"
                ? null
                : change === "turned off"
                  ? { ...once, enabled: false }
                  : { ...once, armed_at: 1_200 },
          } as never,
        });
      await vi.waitFor(() =>
        expect(shared.get(record)).not.toContain("handing-off"),
      );
      const saved = shared.get(record);
      first.native.claim.mockResolvedValue(false);
      second.native.claim.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(second.run).not.toHaveBeenCalled();
      expect(shared.get(record)).toBe(saved);
      const wakes = () =>
        second.plugin.agents.handle(bot)?.attention?.wakes({ watch: "tick" })
          .wakes;
      expect(wakes()).toEqual([]);
      // A rearmed one's first occurrence falls due at 1260, and runs once.
      await vi.advanceTimersByTimeAsync(140_000);
      if (change === "rearmed") {
        await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
        expect(second.run.mock.calls[0]?.[0].trigger).toMatchObject({
          type: "timer",
          timer: { armed_at: 1_200 },
        });
        await vi.advanceTimersByTimeAsync(120_000);
        expect(second.run).toHaveBeenCalledOnce();
      } else {
        expect(second.run).not.toHaveBeenCalled();
        expect(shared.get(record)).toBe(saved);
      }
      expect(first.run).toHaveBeenCalledTimes(
        change === "completed and removed" ? 1 : 0,
      );
    } finally {
      await first.ctx.fiber.dispose();
      await second.ctx.fiber.dispose();
    }
  },
);

it("backs off instead of running a reminder while the saved record can't be read, then runs only the next occurrence", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { disk: shared, open } = sharedFiles();
  const first = await setup({ identities: [echo], storage: open() });
  await first.service.save(bot, {
    attentionEnabled: true,
    attention: { "watch/tick": timer },
  });
  const store = open();
  let unreadable = true;
  let failures = 0;
  const second = await setup({
    identities: [echo],
    storage: {
      ...store,
      read: async (key) => {
        if (key === record && unreadable && Date.now() >= 1_060_000) {
          failures++;
          throw new Error("unreadable");
        }
        return store.read(key);
      },
    },
    extend: ({ native }) => native.claim.mockResolvedValue(false),
  });
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(shared.get(record)).not.toContain("handing-off"),
    );
    first.native.claim.mockResolvedValue(false);
    second.native.claim.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(failures).toBeGreaterThan(1);
    expect(second.run).not.toHaveBeenCalled();
    unreadable = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(second.run).not.toHaveBeenCalled();
    expect(second.service.find(bot)?.timers["watch/tick"]).toMatchObject({
      used: 1,
    });
    // The next occurrence, due at 1120, is this copy's to run.
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
    expect(first.run).toHaveBeenCalledOnce();
  } finally {
    await first.ctx.fiber.dispose();
    await second.ctx.fiber.dispose();
  }
});

it.each([
  "its paused Interest",
  "a new paused Interest",
  "a new active Interest",
] as const)(
  "takes a reminder another copy rearmed under %s once this copy holds the agent again",
  async (parent) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk: shared, open } = sharedFiles();
    const once = { ...timer, max_occurrences: 1 };
    const first = await setup({ identities: [echo], storage: open() });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": once },
    });
    const second = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    try {
      const id = parent === "its paused Interest" ? "default" : "later";
      const paused = parent !== "a new active Interest";
      await first.service.save(bot, {
        attention: {
          [`interest/${id}`]: {
            type: "interest",
            instructions: "Only while it runs.",
            paused,
          },
          "watch/tick": { ...once, interest_id: id, armed_at: 1_200 },
        } as never,
      });
      const saved = shared.get(record);
      first.native.claim.mockResolvedValue(false);
      second.native.claim.mockResolvedValue(true);
      // Its first occurrence falls due at 1260.
      await vi.advanceTimersByTimeAsync(300_000);
      expect(first.run).not.toHaveBeenCalled();
      if (paused) {
        expect(second.run).not.toHaveBeenCalled();
        expect(shared.get(record)).toBe(saved);
      } else {
        await vi.waitFor(() => expect(second.run).toHaveBeenCalledOnce());
        expect(second.run.mock.calls[0]?.[0].trigger).toMatchObject({
          type: "timer",
          timer: { armed_at: 1_200, interest_id: id },
          interest: { instructions: "Only while it runs." },
        });
      }
    } finally {
      await first.ctx.fiber.dispose();
      await second.ctx.fiber.dispose();
    }
  },
);

it.each([
  ["handoff", "noticed"],
  ["handoff", "unnoticed"],
  ["settle", "noticed"],
  ["settle", "unnoticed"],
] as const)(
  "drops a reminder's %s save still waiting behind another write once another copy takes the agent over, %s",
  async (stage, takeover) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const turn = gate();
    const stalled = gate();
    const unstall = gate();
    const files = new Map<string, string>();
    const storage = fileStore(
      new Map(),
      async (key, value) => {
        if (key === "other") {
          stalled.resolve();
          await unstall.promise;
        }
        if (value === null) files.delete(key);
        else files.set(key, value);
      },
      undefined,
      async (key) => files.get(key) ?? null,
    );
    const f = await setup({ identities: [echo], storage });
    let stall: Promise<void> | undefined;
    try {
      f.run.mockImplementation(async ({ trigger }) => {
        if (trigger.type === "timer") await turn.promise;
      });
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: { "watch/tick": timer, "watch/a": watch } as never,
      });
      if (stage === "handoff") {
        stall = storage.set("other", "held");
        await stalled.promise;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(storage.get(record)).toContain("handing-off");
      } else {
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
        stall = storage.set("other", "held");
        await stalled.promise;
        turn.resolve();
        await vi.waitFor(() =>
          expect(storage.get(record)).not.toContain("handing-off"),
        );
      }
      // Queued, not saved: the file still holds what it did.
      expect(files.get(record)?.includes("handing-off")).toBe(
        stage === "settle",
      );
      // Noticed, this copy is told another holds it; unnoticed, as when the
      // packaged app takes custody, only the saved record shows it.
      if (takeover === "noticed") await takenOver(f);
      // The copy that holds it now ran the occurrence and saved its record.
      const theirs = JSON.parse(files.get(record) ?? "{}");
      theirs.timers = {
        "watch/tick": {
          armedAt: 1_000,
          used: stage === "handoff" ? 1 : 2,
          nextDue: stage === "handoff" ? 1_120 : 1_180,
        },
      };
      files.set(record, JSON.stringify(theirs));
      const saved = files.get(record);
      unstall.resolve();
      await stall;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(files.get(record)).toBe(saved);
      expect(f.run).toHaveBeenCalledTimes(stage === "handoff" ? 0 : 1);
      // Reopened from the file, it runs nothing before the next occurrence.
      const reopened = await setup({
        identities: [echo],
        storage: fileStore(
          new Map(files),
          async (key, value) => {
            if (value === null) files.delete(key);
            else files.set(key, value);
          },
          undefined,
          async (key) => files.get(key) ?? null,
        ),
      });
      try {
        await vi.advanceTimersByTimeAsync(
          (stage === "handoff" ? 1_115_000 : 1_175_000) - Date.now(),
        );
        expect(
          reopened.run.mock.calls.filter(
            ([{ trigger }]) => trigger.type === "timer",
          ),
        ).toEqual([]);
      } finally {
        await reopened.ctx.fiber.dispose();
      }
    } finally {
      unstall.resolve();
      turn.resolve();
      await f.ctx.fiber.dispose();
    }
  },
);

it("runs a reminder whose Interest was never saved", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { storage } = disk();
  const f = await setup({ identities: [echo], storage });
  try {
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, interest_id: "solo" } } as never,
    });
    expect(f.service.find(bot)?.attention["interest/solo"]).toBeUndefined();
    await vi.advanceTimersByTimeAsync(65_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    expect(f.service.find(bot)?.attention["watch/tick"]).toBeDefined();
  } finally {
    await f.ctx.fiber.dispose();
  }
});

it("puts back an unstarted reminder after this copy pauses its Interest", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let recovered = false;
  const { f, files } = await unstarted(() => recovered);
  try {
    recovered = true;
    await f.service.save(bot, {
      attention: {
        "interest/default": {
          type: "interest",
          instructions: "Be brief.",
          paused: true,
        },
      } as never,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(files.get(record)).not.toContain("handing-off");
    expect(f.service.find(bot)?.timers["watch/tick"]).toMatchObject({
      used: 0,
    });
    expect(f.run).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it.each([
  ["rearmed", 0],
  ["rearmed", 3],
  ["rearmed and saved by a restarted copy", 0],
  ["given an earlier deadline", 0],
  ["given an earlier deadline", 3],
  ["put back", 0],
] as const)(
  "keeps a reminder another copy %s while this copy's save waited behind another write, with the record then unreadable %i times",
  async (change, unreadable) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const reads = unreadableAfterStale(unreadable);
    const turn = gate();
    const stalled = gate();
    const unstall = gate();
    const files = new Map<string, string>();
    const writes: string[] = [];
    const storage = fileStore(
      new Map(),
      async (key, value) => {
        if (key === record && value) writes.push(value);
        if (key === "other") {
          stalled.resolve();
          await unstall.promise;
        }
        if (value === null) files.delete(key);
        else files.set(key, value);
      },
      undefined,
      async (key) => files.get(key) ?? null,
    );
    const f = await setup({
      identities: [echo],
      storage: reading(storage, reads.read),
    });
    let stall: Promise<void> | undefined;
    try {
      f.run.mockImplementation(async ({ trigger }) => {
        if (trigger.type === "timer") await turn.promise;
      });
      const rearm = change.startsWith("rearmed");
      const once = { ...timer, max_occurrences: rearm ? 1 : 10 };
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: { "watch/tick": once },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
      stall = storage.set("other", "held");
      await stalled.promise;
      turn.resolve();
      await vi.advanceTimersByTimeAsync(1_000);
      // Unnoticed, another copy saved its change meanwhile.
      const theirs = JSON.parse(files.get(record) ?? "{}");
      if (rearm) {
        theirs.attention["watch/tick"].value.armed_at = 1_200;
        // A copy that restarted since saves a rearm's fresh count.
        theirs.timers =
          change === "rearmed"
            ? {}
            : { "watch/tick": { armedAt: 1_200, used: 0, nextDue: 1_260 } };
      } else if (change === "given an earlier deadline") {
        theirs.attention["watch/tick"].value.interval_secs = 40;
        theirs.timers = {
          "watch/tick": { armedAt: 1_000, used: 1, nextDue: 1_100 },
        };
      } else
        theirs.timers = {
          "watch/tick": { armedAt: 1_000, used: 0, nextDue: 1_060 },
        };
      files.set(record, JSON.stringify(theirs));
      const after = writes.length;
      reads.arm();
      unstall.resolve();
      await stall;
      await vi.advanceTimersByTimeAsync(1_000);
      // This copy's settle never lands over their change; it runs on from it.
      const [next] = writes.slice(after);
      if (next && rearm)
        expect(JSON.parse(next).attention["watch/tick"].value.armed_at).toBe(
          1_200,
        );
      else if (next && change === "given an earlier deadline")
        expect(
          JSON.parse(next).attention["watch/tick"].value.interval_secs,
        ).toBe(40);
      // Their put-back occurrence is due, so this copy hands it off again.
      else if (next) expect(next).toContain('"delivery":"handing-off"');
      // This copy still holds the agent, so it runs their occurrence once,
      // when it falls due, without a restart.
      const due = {
        rearmed: 1_260,
        "rearmed and saved by a restarted copy": 1_260,
        "given an earlier deadline": 1_100,
        "put back": 1_060,
      }[change];
      // Unreadable, it backs off 5, 10 then 20 s, still before 1100.
      await vi.advanceTimersByTimeAsync(
        Math.max(0, due * 1000 - Date.now()) + 5_000,
      );
      expect(reads.failed()).toBe(unreadable);
      expect(f.run).toHaveBeenCalledTimes(2);
      const saved = JSON.parse(files.get(record) ?? "{}");
      // A spent one-time reminder is removed once it runs.
      if (rearm) expect(saved.attention["watch/tick"]).toBeUndefined();
      else
        expect(saved.timers["watch/tick"]).toMatchObject({
          used: change === "given an earlier deadline" ? 2 : 1,
        });
    } finally {
      vi.mocked(console.warn).mockRestore();
      unstall.resolve();
      turn.resolve();
      await f.ctx.fiber.dispose();
    }
  },
);

it("keeps another copy's disable of a second reminder saved while the first ran, through its next wake", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { disk: shared, open } = sharedFiles();
  const turn = gate();
  const first = await setup({ identities: [echo], storage: open() });
  const saved = () => JSON.parse(shared.get(record) ?? "{}");
  const slugs = () =>
    first.run.mock.calls.map(([{ trigger }]) =>
      trigger.type === "timer" ? trigger.slug : trigger.type,
    );
  try {
    first.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer") await turn.promise;
    });
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "watch/a": timer,
        "watch/b": { ...timer, interval_secs: 90 },
      } as never,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
    // The other copy, reading the file fresh, turns B off.
    const theirs = saved();
    theirs.attention["watch/b"].value.enabled = false;
    shared.set(record, JSON.stringify(theirs));
    turn.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(saved().attention["watch/b"].value.enabled).toBe(false);
    expect(saved().timers["watch/a"]).toEqual({
      armedAt: 1_000,
      nextDue: 1_120,
      used: 1,
    });
    expect(first.service.find(bot)?.attention["watch/b"]?.value).toMatchObject({
      enabled: false,
    });
    // A wakes again, saving its history with the rest of the record.
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(slugs()).toEqual(["watch/a", "watch/a"]);
    expect(saved().attention["watch/b"].value.enabled).toBe(false);
    expect(saved().timers["watch/a"]).toEqual({
      armedAt: 1_000,
      nextDue: 1_180,
      used: 2,
    });
  } finally {
    turn.resolve();
    await first.ctx.fiber.dispose();
  }
  const reopened = await setup({ identities: [echo], storage: open() });
  try {
    expect(
      reopened.service.find(bot)?.attention["watch/b"]?.value,
    ).toMatchObject({ enabled: false });
    expect(reopened.service.find(bot)?.timers["watch/a"]).toEqual({
      armedAt: 1_000,
      nextDue: 1_180,
      used: 2,
    });
  } finally {
    await reopened.ctx.fiber.dispose();
  }
});

it.each([
  "puts back an unstarted reminder",
  "settles a delivered reminder",
] as const)(
  "%s after this copy pauses then resumes its Interest",
  async (outcome) => {
    const resume = async (f: Fixture) => {
      for (const paused of [true, false])
        await f.service.save(bot, {
          attention: {
            "interest/default": {
              type: "interest",
              instructions: "Be brief.",
              paused,
            },
          } as never,
        });
    };
    if (outcome === "puts back an unstarted reminder") {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let recovered = false;
      const { f, files } = await unstarted(() => recovered);
      try {
        recovered = true;
        await resume(f);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(files.get(record)).not.toContain("handing-off");
        await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
      } finally {
        warn.mockRestore();
        await f.ctx.fiber.dispose();
      }
      return;
    }
    vi.useFakeTimers({ now: 1_000_000 });
    const turn = gate();
    const { files, storage } = disk();
    const f = await setup({ identities: [echo], storage });
    try {
      f.run.mockImplementation(async ({ trigger }) => {
        if (trigger.type === "timer") await turn.promise;
      });
      await f.service.save(bot, {
        attentionEnabled: true,
        attention: { "watch/tick": timer },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
      await resume(f);
      turn.resolve();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(files.get(record)).not.toContain("handing-off");
      expect(files.get(record)).toContain('"used":1');
      expect(
        f.service.find(bot)?.timers["watch/tick"]?.delivery,
      ).toBeUndefined();
    } finally {
      turn.resolve();
      await f.ctx.fiber.dispose();
    }
  },
);

it("keeps another reminder's handoff as saved when one running beside it settles", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const a = gate();
  const b = gate();
  const { files, storage } = disk();
  const f = await setup({ identities: [echo], storage });
  try {
    f.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer")
        await (trigger.slug === "watch/a" ? a : b).promise;
    });
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "interest/other": { type: "interest", instructions: "Also." },
        "watch/a": timer,
        "watch/b": { ...timer, interest_id: "other" },
      } as never,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
    const timers = () => JSON.parse(files.get(record) ?? "{}").timers;
    expect(timers()["watch/b"].delivery).toBe("handing-off");
    a.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(timers()["watch/a"].delivery).toBeUndefined();
    expect(timers()["watch/b"]).toMatchObject({
      used: 1,
      delivery: "handing-off",
    });
    b.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(timers()["watch/b"]).toEqual({
      armedAt: 1_000,
      nextDue: 1_120,
      used: 1,
    });
  } finally {
    a.resolve();
    b.resolve();
    await f.ctx.fiber.dispose();
  }
});

it("keeps a reminder running beside one that settles onto another copy's edit settling as its own", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { disk: shared, open } = sharedFiles();
  const a = gate();
  const c = gate();
  const f = await setup({ identities: [echo], storage: open() });
  const saved = () => JSON.parse(shared.get(record) ?? "{}");
  try {
    f.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer")
        await (trigger.slug === "watch/a" ? a : c).promise;
    });
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "interest/other": { type: "interest", instructions: "Also." },
        "watch/a": timer,
        "watch/b": { ...timer, interval_secs: 3_600 },
        "watch/c": { ...timer, interest_id: "other" },
      } as never,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledTimes(2));
    const theirs = saved();
    theirs.attention["watch/b"].value.enabled = false;
    shared.set(record, JSON.stringify(theirs));
    a.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.service.find(bot)?.attention["watch/b"]?.value).toMatchObject({
      enabled: false,
    });
    expect(f.service.find(bot)?.timers["watch/c"]?.delivery).toBe(
      "handing-off",
    );
    c.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(saved().attention["watch/b"].value.enabled).toBe(false);
    expect(saved().timers["watch/c"]).toEqual({
      armedAt: 1_000,
      nextDue: 1_120,
      used: 1,
    });
    expect(f.service.find(bot)?.timers["watch/c"]?.delivery).toBeUndefined();
  } finally {
    a.resolve();
    c.resolve();
    await f.ctx.fiber.dispose();
  }
});

it.each([
  ["its Interest paused", "resumes it with new instructions"],
  ["turned off", "rearms it"],
  ["its Interest paused", "resumes it while its record can't be read"],
] as const)(
  "runs a reminder this copy took as saved with %s once another copy that %s gives the agent back",
  async (off, on) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk: shared, open } = sharedFiles();
    const paused = off === "its Interest paused";
    let unreadable = false;
    let failures = 0;
    const store = open();
    const b = await setup({
      identities: [echo],
      storage: {
        ...store,
        read: async (key) => {
          if (key === record && unreadable) {
            failures++;
            throw new Error("unreadable");
          }
          return store.read(key);
        },
      },
    });
    await b.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "interest/default": { type: "interest", instructions: "v1" },
        "watch/tick": timer,
      } as never,
    });
    const a = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    const bRuns = () =>
      b.run.mock.calls.filter(([{ trigger }]) => trigger.type === "timer");
    const hold = async (holder: Fixture, other: Fixture) => {
      other.native.claim.mockResolvedValue(false);
      holder.native.claim.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(3_000);
    };
    const turn = (back: boolean) =>
      (paused
        ? {
            "interest/default": {
              type: "interest",
              instructions: back ? "v2" : "v1",
              paused: !back,
            },
          }
        : {
            "watch/tick": back
              ? { ...timer, armed_at: 1_090 }
              : { ...timer, enabled: false },
          }) as never;
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      await hold(a, b);
      await a.service.save(bot, { attention: turn(false) });
      await hold(b, a);
      // Due at 1060, this copy finds it off as saved and takes it so.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(bRuns()).toHaveLength(0);
      const shown = b.service.find(bot)?.attention;
      if (paused)
        expect(shown?.["interest/default"]?.value).toMatchObject({
          paused: true,
        });
      else
        expect(shown?.["watch/tick"]?.value).toMatchObject({ enabled: false });
      await hold(a, b);
      await a.service.save(bot, { attention: turn(true) });
      await vi.advanceTimersByTimeAsync(1_000);
      unreadable = on === "resumes it while its record can't be read";
      await hold(b, a);
      const due = JSON.parse(shared.get(record) ?? "{}").timers["watch/tick"];
      expect(due.nextDue).toBeGreaterThan(Date.now() / 1000);
      if (unreadable) {
        // Read again with backoff, still before the occurrence falls due.
        await vi.advanceTimersByTimeAsync(20_000);
        expect(failures).toBeGreaterThan(0);
        expect(bRuns()).toHaveLength(0);
        unreadable = false;
      }
      await vi.advanceTimersByTimeAsync(
        Math.max(0, due.nextDue * 1000 - Date.now()) + 10_000,
      );
      expect(bRuns()).toHaveLength(1);
      if (paused)
        expect(
          b.service.find(bot)?.attention["interest/default"]?.value,
        ).toEqual({ type: "interest", instructions: "v2" });
      expect(b.service.find(bot)?.timers["watch/tick"]).toMatchObject({
        armedAt: due.armedAt,
        used: due.used + 1,
      });
    } finally {
      await a.ctx.fiber.dispose();
      await b.ctx.fiber.dispose();
    }
  },
);

it.each(["turned off", "kept on", "left off"] as const)(
  "runs a second reminder another copy %s while the first ran once a third copy rearms it and gives the agent back",
  async (edit) => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { disk: shared, open } = sharedFiles();
    const turn = gate();
    const first = await setup({ identities: [echo], storage: open() });
    const saved = () => JSON.parse(shared.get(record) ?? "{}");
    const slugs = () =>
      first.run.mock.calls.map(([{ trigger }]) =>
        trigger.type === "timer" ? trigger.slug : trigger.type,
      );
    const enabled = edit === "kept on";
    try {
      first.run.mockImplementation(async ({ trigger }) => {
        if (trigger.type === "timer") await turn.promise;
      });
      await first.service.save(bot, {
        attentionEnabled: true,
        attention: {
          "watch/a": { ...timer, interval_secs: 180, armed_at: 880 },
          "watch/b": { ...timer, interval_secs: 90 },
        } as never,
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
      const editor = await setup({
        identities: [echo],
        storage: open(),
        extend: ({ native }) => native.claim.mockResolvedValue(false),
      });
      try {
        await editor.service.save(bot, {
          attention: {
            "watch/b": { ...timer, interval_secs: 90, enabled },
          } as never,
        });
      } finally {
        await editor.ctx.fiber.dispose();
      }
      // A settles onto the edit and keeps it.
      turn.resolve();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(
        first.service.find(bot)?.attention["watch/b"]?.value,
      ).toMatchObject({ enabled });
      const other = await setup({
        identities: [echo],
        storage: open(),
        extend: ({ native }) => native.claim.mockResolvedValue(false),
      });
      try {
        const hold = async (holder: Fixture, previous: Fixture) => {
          const asked = [previous, holder].map(
            ({ native }) => native.claim.mock.calls.length,
          );
          previous.native.claim.mockResolvedValue(false);
          holder.native.claim.mockResolvedValue(true);
          await vi.advanceTimersByTimeAsync(15_000);
          expect(previous.native.claim.mock.calls.length).toBeGreaterThan(
            asked[0] ?? 0,
          );
          expect(holder.native.claim.mock.calls.length).toBeGreaterThan(
            asked[1] ?? 0,
          );
        };
        await hold(other, first);
        if (edit !== "left off")
          await other.service.save(bot, {
            attention: {
              "watch/b": { ...timer, interval_secs: 90, armed_at: 1_090 },
            } as never,
          });
        await vi.advanceTimersByTimeAsync(1_000);
        await hold(first, other);
        const due = saved().timers["watch/b"];
        await vi.advanceTimersByTimeAsync(
          Math.max(0, (due?.nextDue ?? 0) * 1000 - Date.now()) + 10_000,
        );
        expect(other.run).not.toHaveBeenCalled();
        if (edit === "left off") {
          expect(slugs()).toEqual(["watch/a"]);
          expect(saved().attention["watch/b"].value.enabled).toBe(false);
        } else {
          expect(slugs()).toEqual(["watch/a", "watch/b"]);
          expect(saved().timers["watch/b"]).toMatchObject({
            armedAt: 1_090,
            used: due.used + 1,
          });
        }
      } finally {
        await other.ctx.fiber.dispose();
      }
    } finally {
      turn.resolve();
      await first.ctx.fiber.dispose();
    }
  },
);

it("runs a one-time reminder a waiting copy loaded mid-handoff once the holder puts it back and lets the agent go", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const shared = new Map<string, string>();
  const handoff = gate();
  const handedOff = gate();
  const restore = gate();
  const restoring = gate();
  const open = (hold = false) =>
    fileStore(
      new Map(shared),
      async (key, value) => {
        if (hold && key === record) {
          if (value?.includes('"delivery":"handing-off"')) {
            handoff.resolve();
            await handedOff.promise;
          } else if (shared.get(record)?.includes("handing-off")) {
            restoring.resolve();
            await restore.promise;
          }
        }
        if (value === null) shared.delete(key);
        else shared.set(key, value);
      },
      async (key, value) => {
        const held = shared.get(key);
        if (held !== undefined) return held;
        shared.set(key, value);
        return null;
      },
      async (key) => shared.get(key) ?? null,
    );
  const a = await setup({ identities: [echo], storage: open(true) });
  let b: Fixture | undefined;
  try {
    await a.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": { ...timer, max_occurrences: 1 } },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await handoff.promise;
    // Its last community disconnects while the handoff saves, so its turn
    // never starts and it puts the occurrence back before letting go.
    a.connect(false);
    await vi.advanceTimersByTimeAsync(1_000);
    handedOff.resolve();
    await restoring.promise;
    expect(shared.get(record)).toContain('"delivery":"handing-off"');
    // The waiting copy starts now, with the handoff saved.
    b = await setup({
      identities: [echo],
      storage: open(),
      extend: ({ native }) => native.claim.mockResolvedValue(false),
    });
    restore.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(
      JSON.parse(shared.get(record) ?? "{}").timers["watch/tick"],
    ).toMatchObject({ used: 0 });
    await vi.waitFor(() => expect(a.native.release).toHaveBeenCalledWith(bot));
    a.native.claim.mockResolvedValue(false);
    b.native.claim.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(a.run).not.toHaveBeenCalled();
    expect(b.run).toHaveBeenCalledOnce();
    expect(shared.get(record)).not.toContain("handing-off");
  } finally {
    handedOff.resolve();
    restore.resolve();
    await a.ctx.fiber.dispose();
    await b?.ctx.fiber.dispose();
  }
});

it.each([
  ["prompt", 0],
  ["prompt", 1],
  ["prompt", 3],
  ["Interest instructions", 0],
] as const)(
  "keeps another copy's %s edit and puts the occurrence back once while putting it back keeps failing, with the record then unreadable %i times",
  async (edit, unreadable) => {
    const reads = unreadableAfterStale(unreadable);
    let recovered = false;
    const { f, files } = await unstarted(
      () => recovered,
      {
        "interest/default": { type: "interest", instructions: "Be brief." },
        "watch/tick": { ...timer, max_occurrences: 1 },
      },
      reads.read,
    );
    try {
      // Another copy, reading the file fresh, edits only the wording.
      const theirs = JSON.parse(files.get(record) ?? "{}");
      if (edit === "prompt")
        theirs.attention["watch/tick"].value.prompt = "check in twice";
      else theirs.attention["interest/default"].value.instructions = "Be kind.";
      files.set(record, JSON.stringify(theirs));
      reads.arm(true);
      recovered = true;
      // Unreadable, putting it back waits out its backoff before it runs.
      for (
        let waited = 0;
        !f.run.mock.calls.length && waited < 700;
        waited += 5
      )
        await vi.advanceTimersByTimeAsync(5_000);
      const saved = JSON.parse(files.get(record) ?? "{}");
      // It ran once, as reworded, so the spent one-time reminder is gone.
      expect(f.run.mock.calls[0]?.[0].trigger).toMatchObject({
        type: "timer",
        timer: { prompt: edit === "prompt" ? "check in twice" : "check in" },
      });
      if (edit !== "prompt")
        expect(saved.attention["interest/default"].value.instructions).toBe(
          "Be kind.",
        );
      expect(files.get(record)).not.toContain("handing-off");
      await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(f.run).toHaveBeenCalledOnce();
      expect(reads.failed()).toBe(unreadable);
    } finally {
      vi.mocked(console.warn).mockRestore();
      await f.ctx.fiber.dispose();
    }
  },
);

it("leaves another copy's new schedule unwritten while putting an occurrence back keeps failing", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let recovered = false;
  const { f, files } = await unstarted(() => recovered);
  try {
    const theirs = JSON.parse(files.get(record) ?? "{}");
    theirs.attention["watch/tick"].value.interval_secs = 90;
    files.set(record, JSON.stringify(theirs));
    const saved = files.get(record);
    recovered = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(files.get(record)).toBe(saved);
    expect(f.run).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    await f.ctx.fiber.dispose();
  }
});

it("never sends again a delivered reminder whose settle meets another copy's prompt edit", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const turn = gate();
  const { files, storage } = disk();
  const f = await setup({ identities: [echo], storage });
  try {
    f.run.mockImplementation(async ({ trigger }) => {
      if (trigger.type === "timer") await turn.promise;
    });
    await f.service.save(bot, {
      attentionEnabled: true,
      attention: { "watch/tick": timer },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledOnce());
    const theirs = JSON.parse(files.get(record) ?? "{}");
    theirs.attention["watch/tick"].value.prompt = "check in twice";
    files.set(record, JSON.stringify(theirs));
    turn.resolve();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.run).toHaveBeenCalledOnce();
    expect(
      JSON.parse(files.get(record) ?? "{}").attention["watch/tick"].value
        .prompt,
    ).toBe("check in twice");
  } finally {
    turn.resolve();
    await f.ctx.fiber.dispose();
  }
});

it("reads an unchanged spent reminder left uncertain once, and again only once the agent comes back", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { disk: shared, open } = sharedFiles();
  const first = await setup({ identities: [echo], storage: open() });
  first.run.mockImplementation(() => new Promise(() => {}));
  await first.service.save(bot, {
    attentionEnabled: true,
    attention: { "watch/tick": { ...timer, max_occurrences: 1 } },
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(first.run).toHaveBeenCalledOnce());
  // The app quits mid-delivery.
  const crash = new Map(shared);
  await first.ctx.fiber.dispose();
  expect(crash.get(record)).toContain('"delivery":"handing-off"');
  const { disk: again, open: reopen } = sharedFiles(Object.fromEntries(crash));
  const store = reopen();
  let reads = 0;
  const second = await setup({
    identities: [echo],
    storage: {
      ...store,
      read: async (key) => {
        if (key === record) reads++;
        return store.read(key);
      },
    },
  });
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    const seen = reads;
    expect(seen).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads).toBe(seen);
    // Another copy holds the agent for a while, then gives it back.
    const asked = second.native.claim.mock.calls.length;
    second.native.claim.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(second.native.claim.mock.calls.length).toBeGreaterThan(asked);
    second.native.claim.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(reads).toBe(seen + 1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads).toBe(seen + 1);
    expect(second.run).not.toHaveBeenCalled();
    expect(again.get(record)).toContain('"delivery":"handing-off"');
  } finally {
    await second.ctx.fiber.dispose();
  }
});
