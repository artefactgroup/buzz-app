import { afterEach, expect, it, vi } from "vitest";
import { createRelayReader } from "./reader";
import { flush, scriptedTransport } from "./testing";

const owners: ReturnType<typeof createRelayReader>[] = [];
function setup(options: Parameters<typeof createRelayReader>[1] = {}) {
  const scripted = scriptedTransport("viewer", "relay");
  const owner = createRelayReader(scripted.transport, options);
  owners.push(owner);
  return { ...scripted, ...owner, read: owner.reader.read };
}
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const filter = (id: string) => [{ kinds: [9], "#h": [id], limit: 80 }];

it("shares equivalent concurrent filters but keeps each consumer's cancellation independent", async () => {
  const { read, next, pending } = setup();
  const a = new AbortController(),
    b = new AbortController();
  const first = read([{ kinds: [7, 5], "#e": ["b", "a"], limit: 50 }], {
    signal: a.signal,
  });
  const second = read([{ limit: 50, "#e": ["a", "b", "a"], kinds: [5, 7] }], {
    signal: b.signal,
  });
  expect(pending).toHaveLength(1);
  const wire = next();
  const rejected = expect(first).rejects.toMatchObject({ name: "AbortError" });
  a.abort();
  await rejected;
  expect(wire.signal?.aborted).toBe(false);
  wire.respond([]);
  expect(await second).toEqual([]);
  const again = read([{ kinds: [5, 7], "#e": ["a", "b"], limit: 50 }]);
  expect(pending).toHaveLength(1); // Settled results are owned by domain models, not cached here.
  next().respond([]);
  await again;
});
const background = (h: ReturnType<typeof setup>, ids: string[]) =>
  ids.map((id) => h.read(filter(id), { priority: "background" }));

it("runs a few background reads at once, foreground reads at once, and promotes a queued one", async () => {
  const h = setup();
  const reads = background(h, ["a", "b", "c", "d", "e", "f"]);
  expect(h.pending).toHaveLength(4);
  const promoted = h.read(filter("f"));
  const shown = h.read(filter("shown"));
  expect(h.pending).toHaveLength(6);
  // One slow answer holds its own place only: the rest keep moving.
  const [slow, ...rest] = h.pending.splice(0);
  for (const wire of rest) wire.respond([]);
  await flush();
  expect(h.pending.map((wire) => wire.filters[0]?.["#h"])).toEqual([["e"]]);
  h.next().respond([]);
  slow?.respond([]);
  await Promise.all([...reads, promoted, shown]);
});
it("an access change cancels every running and queued background read", async () => {
  const h = setup();
  const lost = background(h, ["a", "b", "c", "d", "e", "f"]).map((read) =>
    expect(read).rejects.toMatchObject({ name: "AbortError" }),
  );
  const wires = h.pending.splice(0);
  h.invalidate();
  await Promise.all(lost);
  expect(wires.every((wire) => wire.signal?.aborted)).toBe(true);
  expect(h.pending).toHaveLength(0);
});
it("removes cancelled queued work and rejects late results after invalidation", async () => {
  const { read, next, pending, invalidate } = setup({ backgroundReads: 1 });
  const old = read(filter("a"), { priority: "background" });
  const wire = next();
  const controller = new AbortController();
  const queued = read(filter("b"), {
    priority: "background",
    signal: controller.signal,
  });
  const stopped = expect(queued).rejects.toMatchObject({ name: "AbortError" });
  controller.abort();
  await stopped;
  const revoked = expect(old).rejects.toMatchObject({ name: "AbortError" });
  invalidate((filters) => filters.some((f) => f["#h"]?.includes("a")));
  await revoked;
  const fresh = read(filter("a"));
  wire.respond([]);
  await flush();
  expect(pending).toHaveLength(1);
  next().respond([]);
  await fresh;
});
it("gives a queued read its whole deadline once sent, bounds its wait and permits explicit retry", async () => {
  vi.useFakeTimers();
  const h = setup({ timeoutMs: 100, queueMs: 250, maxPending: 6 });
  const [a, b, c, d, e, f] = background(h, ["a", "b", "c", "d", "e", "f"]);
  const stalled = Promise.all(
    [a, b, c, d].map((read) => expect(read).rejects.toThrow("timed out")),
  );
  await expect(h.read(filter("g"))).rejects.toThrow("Too many");
  const wires = h.pending.splice(0);
  await vi.advanceTimersByTimeAsync(101);
  await stalled;
  expect(wires.every((wire) => wire.signal?.aborted)).toBe(true);
  // The two that waited are sent now, each with a deadline of its own.
  expect(h.pending).toHaveLength(2);
  const late = expect(f).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(98);
  h.next().respond([]);
  await expect(e).resolves.toEqual([]);
  await vi.advanceTimersByTimeAsync(2);
  await late;
  // A read that is never sent fails when its wait ends.
  for (const id of ["h", "i", "j", "k"])
    h.read(filter(id), { priority: "background", deadlineMs: 1000 }).catch(
      () => {},
    );
  const unsent = h.read(filter("l"), { priority: "background" });
  const expired = expect(unsent).rejects.toThrow("timed out");
  h.pending.splice(0);
  await vi.advanceTimersByTimeAsync(251);
  await expired;
  expect(h.pending).toHaveLength(0);
  const retry = h.read(filter("a"));
  h.next().respond([]);
  await retry;
});
it("propagates failures, isolates sessions, and settles all work on disposal", async () => {
  const one = setup(),
    two = setup();
  const a = one.read(filter("a")),
    b = two.read(filter("a"));
  one.next().fail(new Error("offline"));
  await expect(a).rejects.toThrow("offline");
  two.next().respond([]);
  await expect(b).resolves.toEqual([]);
  const running = one.read(filter("a"));
  const rejected = expect(running).rejects.toMatchObject({
    name: "AbortError",
  });
  one.dispose();
  await rejected;
  await expect(one.read(filter("a"))).rejects.toMatchObject({
    name: "AbortError",
  });
});
it("supports the desktop's ID, reference, address, and application-data reads without channel state", async () => {
  const { read, next } = setup();
  const filters = [
    { ids: ["event"], limit: 1 },
    {
      kinds: [40002, 9],
      "#e": ["root"],
      depth_limit: 10,
      limit: 80,
    },
    {
      kinds: [9],
      search: "design",
      search_mode: "prefix" as const,
      page: 2,
      limit: 20,
    },
    { kinds: [9], feed_types: ["mentions", "activity"], since: 100, limit: 20 },
    { kinds: [13534], authors: ["relay"], limit: 1 },
    { kinds: [1621], "#a": ["30617:owner:repo"], limit: 200 },
    {
      kinds: [30078],
      authors: ["viewer"],
      "#t": ["read-state"],
      since: 100,
      limit: 500,
    },
    { kinds: [30030], "#d": ["emojis"], limit: 500 },
  ];
  for (const filter of filters) {
    const result = read([filter]);
    const wire = next();
    expect(wire.filters).toEqual([filter]);
    wire.respond([]);
    await expect(result).resolves.toEqual([]);
  }
});

it("preserves ordered bridge extensions and distinguishes their request identity", async () => {
  const { read, next, pending } = setup();
  const first = read([
    { kinds: [9], feed_types: ["mentions", "activity"], limit: 20 },
  ]);
  const second = read([
    { kinds: [9], feed_types: ["activity", "mentions"], limit: 20 },
  ]);
  expect(pending).toHaveLength(2);
  const a = next(),
    b = next();
  expect(a.filters[0]?.feed_types).toEqual(["mentions", "activity"]);
  expect(b.filters[0]?.feed_types).toEqual(["activity", "mentions"]);
  a.respond([]);
  b.respond([]);
  await Promise.all([first, second]);
});

it("fresh reads never join older or simultaneous equal work", async () => {
  const h = setup();
  const old = h.read(filter("c"));
  const fresh = Array.from({ length: 3 }, () =>
    h.read(filter("c"), { fresh: true }),
  );
  expect(h.pending).toHaveLength(4);
  while (h.pending.length) {
    h.next().respond([]);
    await flush();
  }
  await Promise.all([old, ...fresh]);
});

it("bounds the send-time roster reserve and releases a slot on cancellation", async () => {
  const h = setup({ maxPending: 1 });
  const roster = { kinds: [39002], "#d": ["c"], limit: 1 };
  const controller = new AbortController();
  const ordinary = h.read(filter("ordinary"));
  const cancelled = expect(
    h.readMentionRoster(roster, "foreground", controller.signal),
  ).rejects.toMatchObject({ name: "AbortError" });
  await expect(h.read(filter("extra"))).rejects.toThrow("Too many");
  await expect(h.readMentionRoster(roster, "background")).rejects.toThrow(
    "Too many",
  );

  const checks = Array.from({ length: 3 }, () =>
    h.readMentionRoster(roster, "foreground"),
  );
  const completed = Promise.all([ordinary, ...checks]);
  void completed.catch(() => {});
  await expect(h.readMentionRoster(roster, "foreground")).rejects.toThrow(
    "Too many",
  );
  expect(h.pending).toHaveLength(5);

  controller.abort();
  await cancelled;
  const retry = h.readMentionRoster(roster, "foreground");
  for (const wire of h.pending.splice(0)) wire.respond([]);
  await expect(Promise.all([completed, retry])).resolves.toEqual([
    [[], [], [], []],
    [],
  ]);
});

/** Real owner wiring; tests dispatch lifecycle events, never toggle a private gate. */
function documentLife() {
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  const page = Object.assign(new EventTarget(), {
    requestAnimationFrame(callback: FrameRequestCallback) {
      frames.set(++id, callback);
      return id;
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id);
    },
  });
  vi.stubGlobal("window", page);
  return {
    frames,
    emit: (name: string) => page.dispatchEvent(new Event(name)),
    render() {
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback(0);
    },
  };
}

it.each(["success", "failure", "cancellation"] as const)(
  "navigation fences %s completion, new reads and promotion until a resumed render",
  async (outcome) => {
    const page = documentLife();
    const h = setup({ backgroundReads: 1 });
    const controller = new AbortController();
    const running = h.read(filter("running"), {
      priority: "background",
      signal: controller.signal,
    });
    const wire = h.next();
    const queued = h.read(filter("queued"), { priority: "background" });
    page.emit("beforeunload");
    const completion =
      outcome === "success"
        ? expect(running).resolves.toEqual([])
        : expect(running).rejects.toThrow();
    if (outcome === "success") wire.respond([]);
    else if (outcome === "failure") wire.fail(new Error("loader stopped"));
    else controller.abort();
    await completion;
    // Consumer continuations and recovery callbacks cannot restart admission.
    const retry = h.read(filter("retry"));
    h.promote(() => true);
    await flush();
    await flush();
    expect(h.pending).toHaveLength(0);
    // A cancelled navigation renders the same document again, without pageshow.
    page.render();
    await vi.waitFor(() => expect(h.pending).toHaveLength(2));
    h.next().respond([]);
    h.next().respond([]);
    await Promise.all([queued, retry]);
  },
);

it("pagehide cancels render resumption and pageshow resumes the same reader", async () => {
  const page = documentLife();
  const h = setup();
  page.emit("beforeunload");
  expect(page.frames.size).toBe(1);
  page.emit("pagehide");
  expect(page.frames.size).toBe(0);
  const reading = h.read(filter("queued"));
  page.render();
  await flush();
  expect(h.pending).toHaveLength(0);
  page.emit("pageshow");
  h.next().respond([]);
  await expect(reading).resolves.toEqual([]);
});

it("paused work retains deadlines and cancellation without dispatching on expiry", async () => {
  vi.useFakeTimers();
  const page = documentLife();
  const h = setup({ timeoutMs: 100, queueMs: 100 });
  const first = h.read(filter("first"));
  const wire = h.next();
  page.emit("beforeunload");
  page.emit("pagehide");
  const queued = h.read(filter("queued"));
  const expired = Promise.all([
    expect(first).rejects.toThrow("timed out"),
    expect(queued).rejects.toThrow("timed out"),
  ]);
  await vi.advanceTimersByTimeAsync(101);
  await expired;
  expect(wire.signal?.aborted).toBe(true);
  page.emit("pageshow");
  expect(h.pending).toHaveLength(0);
  const retry = h.read(filter("queued"));
  h.next().respond([]);
  await retry;
});

it("disposal settles paused work and removes lifecycle callbacks and pending renders", async () => {
  const page = documentLife();
  const h = setup({ backgroundReads: 1 });
  const running = h.read(filter("running"), { priority: "background" });
  const wire = h.next();
  const queued = h.read(filter("queued"), { priority: "background" });
  page.emit("beforeunload");
  const stopped = Promise.all([
    expect(running).rejects.toThrow(),
    expect(queued).rejects.toThrow(),
  ]);
  h.dispose();
  await stopped;
  expect(wire.signal?.aborted).toBe(true);
  expect(page.frames.size).toBe(0);
  page.emit("beforeunload");
  expect(page.frames.size).toBe(0);
  page.emit("pageshow");
  page.render();
  await flush();
  expect(h.pending).toHaveLength(0);
  await expect(h.read(filter("retry"))).rejects.toThrow();
});

it("admits only the bounded workflow batch exception without relaxing other read budgets", async () => {
  const { read, next, pending } = setup();
  const batch = Array.from({ length: 128 }, (_, i) => ({
    kinds: [30620],
    "#h": [`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`],
    limit: 100,
  }));
  const result = read(batch);
  expect(next().filters).toEqual(batch);
  for (const invalid of [
    [...batch, ...batch.slice(0, 1)],
    batch.map((f) => ({ ...f, kinds: [9] })),
    batch.map((f) => ({ ...f, limit: 500 })),
    batch.map((f) => ({ ...f, search: "anything" })),
    batch.map((f) => ({ ...f, "#h": ["invalid"] })),
    Array(5).fill(batch[0]),
    batch.map((f) => ({
      ...f,
      "#h": [...f["#h"], "00000000-0000-4000-8000-000000000999"],
    })),
  ])
    await expect(read(invalid)).rejects.toThrow("1–4 filters");
  expect(pending).toHaveLength(0);
  // Dispose cancels the valid in-flight batch exactly like an ordinary read.
  const rejected = expect(result).rejects.toMatchObject({ name: "AbortError" });
  owners.at(-1)?.dispose();
  await rejected;
});

it.each(["caller", "deadline", "dispose"] as const)(
  "%s retires a local inventory read queued during navigation",
  async (ending) => {
    vi.useFakeTimers();
    const page = documentLife();
    const scripted = scriptedTransport("viewer", "relay");
    const local = vi.fn(async () => ({ definitions: [], identities: [] }));
    const owner = createRelayReader(
      { ...scripted.transport, readAgentLibrary: local },
      { timeoutMs: 100, queueMs: 100 },
    );
    owners.push(owner);
    page.emit("beforeunload");
    const caller = new AbortController();
    const reading = owner.readAgentLibrary(caller.signal);
    const rejected =
      ending === "deadline"
        ? expect(reading).rejects.toThrow("timed out")
        : expect(reading).rejects.toMatchObject({ name: "AbortError" });
    if (ending === "caller") caller.abort();
    else if (ending === "deadline") await vi.advanceTimersByTimeAsync(100);
    else owner.dispose();
    await rejected;
    page.emit("pageshow");
    page.render();
    expect(local).not.toHaveBeenCalled();
  },
);

it("keeps local inventory consumers independent and ignores an abandoned read's late result", async () => {
  type Library = import("../agents/library").AgentLibrary;
  const wires: { signal: AbortSignal; respond: (library: Library) => void }[] =
    [];
  const local = vi.fn(
    (signal: AbortSignal) =>
      new Promise<Library>((respond) => {
        wires.push({ signal, respond });
      }),
  );
  const owner = createRelayReader({
    ...scriptedTransport("viewer", "relay").transport,
    readAgentLibrary: local,
  });
  owners.push(owner);
  const caller = new AbortController();
  const old = owner.readAgentLibrary(caller.signal);
  const retired = expect(old).rejects.toMatchObject({ name: "AbortError" });
  caller.abort();
  await retired;
  expect(wires[0]?.signal.aborted).toBe(true);
  const first = new AbortController(),
    second = new AbortController();
  const reading = owner.readAgentLibrary(first.signal);
  const joined = owner.readAgentLibrary(second.signal);
  const cancelled = expect(reading).rejects.toMatchObject({
    name: "AbortError",
  });
  first.abort();
  await cancelled;
  expect(wires[1]?.signal.aborted).toBe(false);
  wires[0]?.respond({ definitions: [], identities: [] });
  await Promise.resolve();
  const current = owner.readAgentLibrary(new AbortController().signal);
  expect(local).toHaveBeenCalledTimes(2);
  const library = {
    definitions: [{ id: "local", name: "Brain" }],
    identities: [],
  };
  wires[1]?.respond(library);
  await expect(joined).resolves.toEqual(library);
  await expect(current).resolves.toEqual(library);
});

it("retains local inventory failure and the existing deadline after dispatch", async () => {
  vi.useFakeTimers();
  let signal!: AbortSignal;
  const failure = new Error("Local library unavailable");
  const local = vi
    .fn()
    .mockRejectedValueOnce(failure)
    .mockImplementation((owned: AbortSignal) => {
      signal = owned;
      return new Promise(() => {});
    });
  const owner = createRelayReader(
    {
      ...scriptedTransport("viewer", "relay").transport,
      readAgentLibrary: local,
    },
    { timeoutMs: 100 },
  );
  owners.push(owner);
  await expect(
    owner.readAgentLibrary(new AbortController().signal),
  ).rejects.toBe(failure);
  const retry = owner.readAgentLibrary(new AbortController().signal);
  const expired = expect(retry).rejects.toThrow("timed out");
  // Recovery admission yields through the existing host boundary, not a new retry policy.
  await vi.advanceTimersByTimeAsync(0);
  await vi.waitFor(() => expect(local).toHaveBeenCalledTimes(2));
  await vi.advanceTimersByTimeAsync(100);
  await expired;
  expect(signal.aborted).toBe(true);
});

it("gives large reads their own deadline; a joining read keeps it", async () => {
  vi.useFakeTimers();
  const { read, next } = setup({ timeoutMs: 100 });
  const large = read(filter("a"), { deadlineMs: 1_000 });
  const joined = read(filter("a"));
  const ordinary = read(filter("b"));
  const wire = next();
  const expired = expect(ordinary).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(101);
  await expired;
  expect(wire.signal?.aborted).toBe(false);
  const failures = Promise.all([
    expect(large).rejects.toThrow("timed out"),
    expect(joined).rejects.toThrow("timed out"),
  ]);
  await vi.advanceTimersByTimeAsync(899);
  await failures;
  expect(wire.signal?.aborted).toBe(true);
});

it("refuses filters past the 64 KiB request budget in UTF-8 bytes", async () => {
  const { read, next } = setup();
  const filters = (search: string) => [{ kinds: [9], search, limit: 10 }];
  const overhead = JSON.stringify(filters("")).length;
  // Three bytes per character: the most that fit, then one more.
  const fits = Math.floor((64 * 1024 - overhead) / 3);
  const accepted = read(filters("€".repeat(fits)));
  next().respond([]);
  expect(await accepted).toEqual([]);
  await expect(read(filters("€".repeat(fits + 1)))).rejects.toThrow(
    "request budget",
  );
  await expect(
    read(filters("a".repeat(64 * 1024 - overhead + 1))),
  ).rejects.toThrow("request budget");
});
