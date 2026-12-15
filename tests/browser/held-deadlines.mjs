import { isUnreadRepair } from "./policy-relay.mjs";

// A journey that deliberately holds unread repair reads must own their
// deadlines too. Start their normal durations on release, without pausing
// presence, chat or other clocks.
export async function holdReadDeadlines(page) {
  // Node owns the broker's 20s upstream abort. Presence upstream uses 10s and
  // chat uses the socket, so neither is deferred here.
  const timeout = AbortSignal.timeout;
  let upstream = [];
  AbortSignal.timeout = (ms) => {
    if (!upstream || ms !== 20_000) return timeout.call(AbortSignal, ms);
    const deadline = new AbortController();
    upstream.push(deadline);
    return deadline.signal;
  };
  const releaseNode = () => {
    for (const deadline of upstream ?? [])
      timeout
        .call(AbortSignal, 20_000)
        .addEventListener("abort", (event) =>
          deadline.abort(event.target.reason),
        );
    upstream = undefined;
  };
  try {
    await page.addInitScript({
      content: `(${holdPageDeadlines})(${isUnreadRepair});`,
    });
  } catch (error) {
    releaseNode();
    AbortSignal.timeout = timeout;
    throw error;
  }
  return {
    async release() {
      releaseNode();
      if (!page.isClosed())
        await page.evaluate(() => window.__releaseReadDeadlines?.());
    },
    async restore() {
      try {
        await this.release();
      } finally {
        AbortSignal.timeout = timeout;
      }
    },
  };
}

// The page owns the unread caller's abort signal and the reader's timer, both
// 10s. Both are created in the same synchronous run that issues the read's
// fetch, so a 10s deadline starts at the end of its run unless that run sent a
// held unread repair read; those start on release. Cancellation survives.
function holdPageDeadlines(isUnreadRepair) {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const schedule = window.setTimeout.bind(window);
  const clear = window.clearTimeout.bind(window);
  const fetch = window.fetch.bind(window);
  let holding = true;
  const created = new Map();
  const held = new Map();
  const started = new Map();
  let next = -1;
  const startAll = (deadlines) => {
    for (const start of deadlines.values()) start();
    deadlines.clear();
  };
  const defer = (start) => {
    const id = next--;
    if (!created.size) queueMicrotask(() => startAll(created));
    created.set(id, start);
    return id;
  };
  AbortSignal.timeout = (ms) => {
    if (!holding || ms !== 10_000) return timeout(ms);
    const deadline = new AbortController();
    defer(() =>
      timeout(ms).addEventListener("abort", (event) =>
        deadline.abort(event.target.reason),
      ),
    );
    return deadline.signal;
  };
  window.setTimeout = (callback, ms, ...args) => {
    if (!holding || ms !== 10_000) return schedule(callback, ms, ...args);
    const id = defer(() => started.set(id, schedule(callback, ms, ...args)));
    return id;
  };
  window.clearTimeout = (id) => {
    if (created.delete(id) || held.delete(id)) return;
    clear(started.get(id) ?? id);
    started.delete(id);
  };
  const unreadRepair = (input, init) => {
    if (!String(input?.url ?? input).endsWith("/query")) return false;
    try {
      return isUnreadRepair(JSON.parse(init?.body)[0]);
    } catch {
      return false;
    }
  };
  window.fetch = (input, init) => {
    if (holding && created.size && unreadRepair(input, init)) {
      for (const [id, start] of created) held.set(id, start);
      created.clear();
    }
    return fetch(input, init);
  };
  window.__releaseReadDeadlines = () => {
    holding = false;
    startAll(held);
  };
}
