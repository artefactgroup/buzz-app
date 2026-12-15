/** One on-demand page capture. Only numeric aggregates survive a callback. */
type Total = { count: number; totalMs: number; maxMs: number };
const total = (): Total => ({ count: 0, totalMs: 0, maxMs: 0 });
const add = (entry: Total, value: number) => {
  entry.count++;
  entry.totalMs += value;
  entry.maxMs = Math.max(entry.maxMs, value);
};
const lagThresholdMs = 50;
const workStages = ["fold", "verify.read", "verify.restore"] as const;
type WorkStage = (typeof workStages)[number];

export const LEDGER_HOLD_MAX_MS = 600_000;

type LedgerGroup = Total & {
  selfMs: number;
  maxSelfMs: number;
  nested: number;
};
type LedgerFrame = { group: string; start: number; childMs: number };
type Ledger = {
  groups: Map<string, LedgerGroup>;
  stack: LedgerFrame[];
  outermost: Total;
  abandoned: number;
};

function closeFrame(ledger: Ledger, frame: LedgerFrame, at: number) {
  const ms = at - frame.start;
  const parent = ledger.stack.at(-1);
  if (parent) parent.childMs += ms;
  else add(ledger.outermost, ms);

  let entry = ledger.groups.get(frame.group);
  if (!entry) {
    entry = { ...total(), selfMs: 0, maxSelfMs: 0, nested: 0 };
    ledger.groups.set(frame.group, entry);
  }
  // Count recursive inclusive time once. Each frame still contributes self time.
  if (ledger.stack.some((open) => open.group === frame.group)) entry.nested++;
  else add(entry, ms);
  const selfMs = ms - frame.childMs;
  entry.selfMs += selfMs;
  entry.maxSelfMs = Math.max(entry.maxSelfMs, selfMs);
}

type Subscribe = (changed: () => void) => () => void;
type HoldInfo = { id: string; requestedMs: number };

export function createRuntimePerformance() {
  let sessionId: string | undefined;
  let active: ReturnType<typeof counters> | undefined;
  const counters = (ledger: Ledger, deadline: number) => ({
    work: Object.fromEntries(
      workStages.map((stage) => [stage, { ...total(), items: 0 }]),
    ) as Record<WorkStage, Total & { items: number }>,
    reads: { ...total(), codeUnits: 0, failed: 0, background: 0 },
    mcpReplies: { ...total(), codeUnits: 0, failed: 0 },
    rosterCache: { aborted: 0, disabled: 0 },
    ledger,
    deadline,
    tallies: new Map<string, Map<string, number>>(),
  });

  function recording() {
    const current = active;
    if (!current) return;
    if (current.deadline === Infinity || performance.now() < current.deadline)
      return current;
  }

  function openWindow(subscribe: Subscribe, maxMs = Infinity) {
    const start = performance.now();
    const deadline = start + maxMs;
    const current = counters(
      { groups: new Map(), stack: [], outermost: total(), abandoned: 0 },
      deadline,
    );
    active = current;
    const pageStartedAt = performance.timeOrigin;
    const startedAt = new Date(pageStartedAt + start).toISOString();
    const lag = total();
    const longTasks = total();
    let updates = 0;
    let visibleMs = 0;
    let visibilityAt = start;
    let hidden = document.hidden;
    let visibilityState = document.visibilityState;
    let expected = start + 100;
    let samples = 0;
    const supported =
      typeof PerformanceObserver !== "undefined" &&
      PerformanceObserver.supportedEntryTypes.includes("longtask");
    const cleanups: (() => void)[] = [];
    let observer: PerformanceObserver | undefined;
    function recordLongTasks(entries: PerformanceEntry[], end: number) {
      for (const entry of entries) {
        if (entry.startTime >= start && entry.startTime + entry.duration <= end)
          add(longTasks, entry.duration);
      }
    }
    const visibility = () => {
      const at = performance.now();
      if (at >= deadline) return;
      if (!hidden) visibleMs += at - visibilityAt;
      visibilityAt = at;
      hidden = document.hidden;
      visibilityState = document.visibilityState;
      expected = at + 100;
    };
    const sampleLag = (at: number) => {
      if (hidden) return;
      samples++;
      const delay = at - expected;
      if (delay >= lagThresholdMs) add(lag, delay);
    };
    function close() {
      active = undefined;
      for (const cleanup of cleanups.reverse()) cleanup();
    }
    try {
      cleanups.push(
        subscribe(() => {
          if (deadline === Infinity || performance.now() < deadline) updates++;
        }),
      );
      document.addEventListener("visibilitychange", visibility);
      cleanups.push(() =>
        document.removeEventListener("visibilitychange", visibility),
      );
      const timer = setInterval(() => {
        const at = performance.now();
        if (at >= deadline) return;
        sampleLag(at);
        expected = at + 100;
      }, 100);
      cleanups.push(() => clearInterval(timer));
      if (supported) {
        const ready = new PerformanceObserver((list) =>
          recordLongTasks(list.getEntries(), deadline),
        );
        observer = ready;
        cleanups.push(() => ready.disconnect());
        observer.observe({ type: "longtask" });
      }
    } catch (error) {
      close();
      throw error;
    }
    return {
      deadline,
      discard: close,
      finish(durationMs: number, hold?: HoldInfo) {
        const now = performance.now();
        const end = Math.min(now, deadline);
        // The deadline can run before an interval delayed by the same stall.
        if (end - expected >= lagThresholdMs) sampleLag(end);
        if (observer) recordLongTasks(observer.takeRecords(), end);
        close();
        if (!hidden) visibleMs += end - visibilityAt;
        const { work, reads, mcpReplies, rosterCache, ledger, tallies } =
          current;
        return {
          version: 1,
          sessionId,
          pageStartedAt,
          startedAt,
          endedAt: new Date(pageStartedAt + end).toISOString(),
          requestedMs: durationMs,
          elapsedMs: end - start,
          visibility: {
            visibleMs,
            hiddenMs: end - start - visibleMs,
            end: visibilityState,
          },
          mainThread: {
            timerLag: {
              ...lag,
              intervalMs: 100,
              samples,
              thresholdMs: lagThresholdMs,
            },
            longTasks: {
              supported,
              ...(supported
                ? longTasks
                : { reason: "Engine does not expose longtask entries." }),
            },
          },
          agentUpdates: updates,
          work,
          reads,
          mcpReplies,
          rosterCache,
          timeLedger: {
            outermost: ledger.outermost,
            groups: Object.fromEntries(
              [...ledger.groups].sort(([, a], [, b]) => b.selfMs - a.selfMs),
            ),
            valid: ledger.stack.length === 0 && ledger.abandoned === 0,
            open: ledger.stack.length,
            abandoned: ledger.abandoned,
          },
          tallies: Object.fromEntries(
            [...tallies].map(([site, fields]) => [
              site,
              Object.fromEntries(fields),
            ]),
          ),
          ...(hold ? { hold: { ...hold, expired: now >= deadline } } : {}),
          // Remove a stage here when its instrumentation ships.
          missing: [
            "storage.result",
            "storage.callback",
            "relay.queueWait",
            "relay.transport",
            "relay.apply",
          ],
          unsupported: [
            "process CPU",
            "heap bytes",
            "layout time",
            "style time",
            "all JavaScript time",
            "JSON outside plugin MCP replies",
            "subscriber count",
          ],
        };
      },
    };
  }

  type Report = ReturnType<ReturnType<typeof openWindow>["finish"]>;
  type HoldOwner = { id: string; caller: string };
  let held:
    | (HoldOwner & {
        deadline: number;
        expire(): void;
        stop(): Report;
      })
    | undefined;
  let expiredHold:
    | (HoldOwner & { report: Report; discard(): void })
    | undefined;

  function startHold(
    ms: number,
    subscribe: Subscribe,
    lifetime: AbortSignal,
    caller: string,
  ) {
    lifetime.throwIfAborted();
    const owner = { id: crypto.randomUUID(), caller };
    const window = openWindow(subscribe, ms);

    function clear() {
      clearTimeout(timer);
      lifetime.removeEventListener("abort", cancel);
    }

    function cancel() {
      held = undefined;
      clear();
      window.discard();
    }

    function stop() {
      held = undefined;
      clear();
      return window.finish(ms, { id: owner.id, requestedMs: ms });
    }

    function expire() {
      const report = stop();
      const discard = () => {
        expiredHold = undefined;
        lifetime.removeEventListener("abort", discard);
      };
      expiredHold = { ...owner, report, discard };
      lifetime.addEventListener("abort", discard, { once: true });
    }
    const timer = setTimeout(
      expire,
      Math.ceil(window.deadline - performance.now()),
    );
    expiredHold?.discard();
    held = { ...owner, deadline: window.deadline, stop, expire };
    lifetime.addEventListener("abort", cancel, { once: true });
    if (lifetime.aborted) cancel();
    lifetime.throwIfAborted();
    return { id: owner.id, requestedMs: ms };
  }

  function tallyFields(
    site: string,
    tallies: Map<string, Map<string, number>>,
  ) {
    let fields = tallies.get(site);
    if (!fields) {
      fields = new Map();
      tallies.set(site, fields);
    }
    return fields;
  }

  return {
    work(stage: string, ms: number, count: number) {
      const current = recording();
      if (!current || !workStages.includes(stage as WorkStage)) return;
      const entry = current.work[stage as WorkStage];
      add(entry, ms);
      entry.items += count;
    },
    read(input: { ms: number; bytes: number; ok: boolean; priority: string }) {
      const current = recording();
      if (!current) return;
      add(current.reads, input.ms);
      current.reads.codeUnits += input.bytes;
      if (!input.ok) current.reads.failed++;
      if (input.priority === "background") current.reads.background++;
    },
    rosterCache(outcome: "aborted" | "disabled") {
      const current = recording();
      if (current) current.rosterCache[outcome]++;
    },
    /** Same serialization as the transport, with no second payload traversal. */
    serializeMcpReply(value: unknown) {
      const current = active;
      if (!current) return JSON.stringify(value);
      const start = performance.now();
      if (start >= current.deadline) return JSON.stringify(value);
      let encoded: string | undefined;
      try {
        encoded = JSON.stringify(value);
        return encoded;
      } finally {
        const end = performance.now();
        if (end < current.deadline) {
          add(current.mcpReplies, end - start);
          if (encoded === undefined) current.mcpReplies.failed++;
          else current.mcpReplies.codeUnits += encoded.length;
        }
      }
    },
    /** Pass a fixed code label. Close the token in finally before yielding. */
    begin(group: string): LedgerFrame | undefined {
      if (!active) return;
      const start = performance.now();
      if (start >= active.deadline) return;
      const frame = { group, start, childMs: 0 };
      active.ledger.stack.push(frame);
      return frame;
    },
    end(frame: LedgerFrame | undefined) {
      if (!active || !frame) return;
      const ledger = active.ledger;
      const index = ledger.stack.lastIndexOf(frame);
      if (index < 0) return;
      const at = performance.now();
      if (at >= active.deadline) return;
      // Close skipped frames so their time still reaches the parent.
      let top = ledger.stack.pop();
      while (top) {
        closeFrame(ledger, top, at);
        if (top === frame) return;
        ledger.abandoned++;
        top = ledger.stack.pop();
      }
    },
    /** Use fixed site and field labels and a numeric amount. */
    tally(site: string, field: string, amount = 1) {
      const current = recording();
      if (!current) return;
      const fields = tallyFields(site, current.tallies);
      fields.set(field, (fields.get(field) ?? 0) + amount);
    },
    /** Use fixed site and field labels and a numeric value. */
    tallyMax(site: string, field: string, value: number) {
      const current = recording();
      if (!current) return;
      const fields = tallyFields(site, current.tallies);
      fields.set(field, Math.max(fields.get(field) ?? value, value));
    },
    capture(
      durationMs: number,
      subscribe: Subscribe,
      signals: readonly AbortSignal[] = [],
      options: {
        hold?: { ms: number; lifetime: AbortSignal };
        holdId?: string;
        caller?: string;
      } = {},
    ): Promise<Report & { nextHold?: { id: string; requestedMs: number } }> {
      const { hold, holdId, caller = "" } = options;
      if (
        !Number.isInteger(durationMs) ||
        durationMs < 1000 ||
        durationMs > 10000
      )
        throw new Error("duration_ms must be an integer from 1000 to 10000.");
      if (
        hold &&
        (!Number.isInteger(hold.ms) ||
          hold.ms < 1000 ||
          hold.ms > LEDGER_HOLD_MAX_MS)
      )
        throw new Error(
          `ledger_hold_ms must be an integer from 1000 to ${LEDGER_HOLD_MAX_MS}.`,
        );
      for (const signal of signals) signal.throwIfAborted();
      hold?.lifetime.throwIfAborted();
      if (typeof document === "undefined")
        throw new Error("Performance snapshots require the Buzz app page.");
      const withNextHold = (report: Report) =>
        hold
          ? {
              ...report,
              nextHold: startHold(hold.ms, subscribe, hold.lifetime, caller),
            }
          : report;
      if (held && performance.now() >= held.deadline) held.expire();
      if (held) {
        if (holdId !== held.id || caller !== held.caller)
          throw new Error(
            "Only the caller with the matching ledger_hold_id can collect the ledger hold.",
          );
        return Promise.resolve(withNextHold(held.stop()));
      }
      if (holdId !== undefined) {
        if (holdId !== expiredHold?.id || caller !== expiredHold.caller)
          throw new Error("No ledger hold has that ledger_hold_id.");
        if (active && hold)
          throw new Error("A performance snapshot is already running.");
        const { report } = expiredHold;
        expiredHold.discard();
        return Promise.resolve(withNextHold(report));
      }
      if (active) throw new Error("A performance snapshot is already running.");
      sessionId ??= crypto.randomUUID();

      return new Promise((resolve, reject) => {
        const window = openWindow(subscribe);
        const cleanups: (() => void)[] = [];
        let settled = false;
        const settle = (failure?: { reason: unknown }) => {
          if (settled) return;
          settled = true;
          for (const cleanup of cleanups.reverse()) cleanup();
          if (failure) {
            window.discard();
            reject(failure.reason);
            return;
          }
          try {
            resolve(withNextHold(window.finish(durationMs)));
          } catch (error) {
            reject(error);
          }
        };
        try {
          for (const signal of signals) {
            const cancel = () => settle({ reason: signal.reason });
            signal.addEventListener("abort", cancel, { once: true });
            cleanups.push(() => signal.removeEventListener("abort", cancel));
          }
          for (const signal of signals) signal.throwIfAborted();
          const deadline = setTimeout(settle, durationMs);
          cleanups.push(() => clearTimeout(deadline));
        } catch (error) {
          settle({ reason: error });
        }
      });
    },
  };
}

export const runtimePerformance = createRuntimePerformance();
