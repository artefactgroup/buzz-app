// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  RegisteredSearchSupplement,
  SearchSupplementRequest,
  SearchSupplementResult,
} from "../../features/pages/service";
import {
  SUPPLEMENT_LIMIT,
  SUPPLEMENT_WAIT,
  type PageTarget,
  useSearchSupplements,
} from "./useSearchSupplements";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const scope = { viewer: "a".repeat(64), communityOrigin: "wss://relay.test" };
const target = (overrides: object = {}) => ({
  version: 1 as const,
  kind: "page" as const,
  pluginId: "example.docs",
  pageId: "doc",
  scope,
  ...overrides,
});
const supplement = (
  search: RegisteredSearchSupplement["search"],
  subscribe?: RegisteredSearchSupplement["subscribe"],
): RegisteredSearchSupplement => ({
  key: "example.docs/docs",
  pluginId: "example.docs",
  revision: "one",
  id: "docs",
  title: "Docs",
  search,
  ...(subscribe ? { subscribe } : {}),
});
const hasPage = (page: PageTarget) => page.pageId === "doc";

it("keeps only rows that open the plugin's own page in this scope", async () => {
  expect(SUPPLEMENT_LIMIT).toBe(8);
  let read = false;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const entry = supplement(() => ({
    status: "Keep typing to narrow it.",
    items: [
      { id: "one", label: "Release", detail: "First", target: target() },
      { id: "two", label: "Release", detail: "Second", target: target() },
      { id: "other", label: "Other", target: target({ pluginId: "other" }) },
      {
        id: "elsewhere",
        label: "Elsewhere",
        target: target({
          scope: { ...scope, communityOrigin: "wss://other.test" },
        }),
      },
      {
        id: "joined",
        label: "Joined",
        target: target({
          join: { viewer: scope.viewer, visit: "visit" },
        }),
      },
      { id: "nopage", label: "No page", target: target({ pageId: "gone" }) },
      { id: "lines", label: "Two\nlines", target: target() },
      { id: "one", label: "Repeated id", target: target() },
      // Past the limit: never read.
      {
        get id() {
          read = true;
          return "late";
        },
        label: "Late",
        target: target(),
      },
    ],
  }));
  const { result } = renderHook(() =>
    useSearchSupplements({
      entries: [entry],
      query: " release ",
      scope,
      hasPage,
    }),
  );
  await waitFor(() => expect(result.current[0]?.state).toBe("ready"));
  const [answer] = result.current;
  expect(answer?.rows.map(({ label, detail }) => [label, detail])).toEqual([
    ["Release", "First"],
    ["Release", "Second"],
  ]);
  expect(read).toBe(false);
  expect(answer?.rows[0]?.key).toBe("example.docs/docs/one");
  expect(answer?.status).toBe("Keep typing to narrow it.");
  expect(warn).toHaveBeenCalledOnce();
});

it("reads each answer field once and rejects ids a DOM id cannot hold", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let itemReads = 0;
  let statusReads = 0;
  // A plugin that breaks its own types: only the host's reads keep it safe.
  const answer = {
    get items() {
      return ++itemReads === 1
        ? [
            { id: "one", label: "Release", target: target() },
            { id: "two words", label: "Spaced", target: target() },
            { id: " ", label: "Blank", target: target() },
            { id: "line\nbreak", label: "Broken", target: target() },
          ]
        : Array.from({ length: 20 }, (_, index) => ({
            id: `extra${index}`,
            label: "Extra",
            target: target(),
          }));
    },
    get status() {
      return ++statusReads === 1 ? "Narrow it." : 42;
    },
  };
  const entry = supplement(() => answer as unknown as SearchSupplementResult);
  const entries = [entry];
  const { result } = renderHook(() =>
    useSearchSupplements({ entries, query: "rel", scope, hasPage }),
  );
  await waitFor(() => expect(result.current[0]?.state).toBe("ready"));
  expect(result.current[0]?.rows.map(({ label }) => label)).toEqual([
    "Release",
  ]);
  expect(result.current[0]?.status).toBe("Narrow it.");
  expect([itemReads, statusReads]).toEqual([1, 1]);
});

it("drops answers to superseded queries and reports rows as stale", async () => {
  const requests: SearchSupplementRequest[] = [];
  const answers: ((result: SearchSupplementResult) => void)[] = [];
  const entry = supplement(
    (request) =>
      new Promise((resolve) => {
        requests.push(request);
        answers.push(resolve);
      }),
  );
  const { result, rerender } = renderHook(
    ({ query, entries }) =>
      useSearchSupplements({ entries, query, scope, hasPage }),
    { initialProps: { query: "rel", entries: [entry] } },
  );
  await waitFor(() => expect(requests).toHaveLength(1));
  rerender({ query: "release", entries: [entry] });
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[0]?.signal.aborted).toBe(true);
  let oldRead = false;
  await act(async () =>
    answers[0]?.({
      get items() {
        oldRead = true;
        return [{ id: "old", label: "Old", target: target() }];
      },
    }),
  );
  expect(result.current[0]?.rows ?? []).toEqual([]);
  expect(oldRead).toBe(false);
  await act(async () =>
    answers[1]?.({
      items: [{ id: "new", label: "Release", target: target() }],
    }),
  );
  const answer = result.current[0];
  expect(answer?.rows.map(({ label }) => label)).toEqual(["Release"]);
  expect(answer?.current()).toBe(true);
  rerender({ query: "released", entries: [entry] });
  expect(answer?.current()).toBe(false);
  rerender({ query: "release", entries: [] });
  expect(result.current).toEqual([]);
  expect(answer?.current()).toBe(false);
  expect(requests.at(-1)?.signal.aborted).toBe(true);
});

it("asks again once when the supplement reports a change, and shows a failure", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let changed = () => {};
  const stop = vi.fn();
  let fail = false;
  const search = vi.fn(() => {
    if (fail) throw new Error("index unavailable");
    return { items: [] };
  });
  const entry = supplement(search, (listener) => {
    changed = listener;
    return stop;
  });
  const entries = [entry];
  const { result, unmount } = renderHook(() =>
    useSearchSupplements({ entries, query: "rel", scope, hasPage }),
  );
  await waitFor(() => expect(result.current[0]?.state).toBe("ready"));
  expect(search).toHaveBeenCalledOnce();
  fail = true;
  await act(async () => {
    changed();
    changed();
  });
  await waitFor(() => expect(result.current[0]?.state).toBe("failed"));
  expect(search).toHaveBeenCalledTimes(2);
  unmount();
  expect(stop).toHaveBeenCalledOnce();
});

it("counts an answer that never comes as failed, and leaves a prompt one alone", async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const requests: SearchSupplementRequest[] = [];
    const silent = {
      ...supplement((request) => {
        requests.push(request);
        return new Promise<SearchSupplementResult>(() => {});
      }),
      key: "example.docs/silent",
      id: "silent",
    };
    const prompt = supplement(() => ({ items: [] }));
    const entries = [silent, prompt];
    const { result } = renderHook(() =>
      useSearchSupplements({ entries, query: "rel", scope, hasPage }),
    );
    await act(async () => {});
    expect(result.current.map(({ state }) => state)).toEqual([
      "pending",
      "ready",
    ]);
    await act(async () => {
      vi.advanceTimersByTime(SUPPLEMENT_WAIT - 1);
    });
    expect(result.current[0]?.state).toBe("pending");
    expect(requests[0]?.signal.aborted).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.map(({ state }) => state)).toEqual([
      "failed",
      "ready",
    ]);
    expect(requests[0]?.signal.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the wait for an unchanged search when change notices restart a stalled one, and lets a later answer recover", async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const requests: SearchSupplementRequest[] = [];
    let changed = () => {};
    let recovered = false;
    const entries = [
      supplement(
        (request) => {
          requests.push(request);
          // A recovered index answers on a later timer turn, as a real
          // lookup would.
          return recovered
            ? new Promise<SearchSupplementResult>((resolve) =>
                setTimeout(
                  () =>
                    resolve({
                      items: [{ id: "a", label: "Release", target: target() }],
                    }),
                  25,
                ),
              )
            : new Promise<SearchSupplementResult>(() => {});
        },
        (notify) => {
          changed = notify;
          return () => {};
        },
      ),
    ];
    const { result } = renderHook(() =>
      useSearchSupplements({ entries, query: "rel", scope, hasPage }),
    );
    await act(async () => {});
    expect(result.current[0]?.waiting).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(750);
      changed();
    });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.signal.aborted).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(SUPPLEMENT_WAIT - 751);
    });
    expect(result.current[0]?.waiting).toBe(true);
    // The wait for this text ends on time, though the newer search still
    // has its own full time to answer.
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current[0]).toMatchObject({
      state: "pending",
      waiting: false,
    });
    expect(requests[1]?.signal.aborted).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(750);
    });
    expect(result.current[0]?.state).toBe("failed");
    expect(requests[1]?.signal.aborted).toBe(true);
    // Once the plugin recovers, its next search answers normally, and
    // nothing waits for it meanwhile.
    recovered = true;
    await act(async () => {
      changed();
    });
    expect(requests).toHaveLength(3);
    expect(result.current[0]).toMatchObject({
      state: "pending",
      waiting: false,
    });
    await act(async () => {
      vi.advanceTimersByTime(25);
    });
    expect(requests[2]?.signal.aborted).toBe(false);
    expect(result.current[0]).toMatchObject({ state: "ready", waiting: false });
    expect(result.current[0]?.rows.map(({ label }) => label)).toEqual([
      "Release",
    ]);
    // An answer starts a fresh wait for the next search.
    recovered = false;
    await act(async () => {
      changed();
    });
    expect(result.current[0]?.waiting).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(SUPPLEMENT_WAIT - 1);
    });
    expect(result.current[0]?.waiting).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current[0]).toMatchObject({
      state: "failed",
      waiting: false,
    });
  } finally {
    vi.useRealTimers();
  }
});

it("gives the plugin its own frozen scope and checks rows against the host's", async () => {
  const hostScope = { ...scope };
  let asked: SearchSupplementRequest | undefined;
  const entry = supplement((request) => {
    asked = request;
    try {
      (request.scope as { communityOrigin: string }).communityOrigin =
        "wss://other.test";
    } catch {}
    return {
      items: [
        {
          id: "other",
          label: "Release",
          target: target({
            scope: { ...scope, communityOrigin: "wss://other.test" },
          }),
        },
      ],
    };
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const entries = [entry];
  const { result } = renderHook(() =>
    useSearchSupplements({ entries, query: "rel", scope: hostScope, hasPage }),
  );
  await waitFor(() => expect(result.current[0]?.state).toBe("ready"));
  expect(asked?.scope).not.toBe(hostScope);
  expect(Object.isFrozen(asked?.scope)).toBe(true);
  expect(hostScope).toEqual(scope);
  expect(result.current[0]?.rows).toEqual([]);
});

it("shows a failure when reading the answer throws", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const entry = supplement(() => ({
    get items(): never {
      throw new Error("broken getter");
    },
  }));
  const entries = [entry];
  const { result } = renderHook(() =>
    useSearchSupplements({ entries, query: "rel", scope, hasPage }),
  );
  await waitFor(() => expect(result.current[0]?.state).toBe("failed"));
});

it("watches and keeps answers only while search asks", async () => {
  const subscribe = vi.fn(() => stop);
  const stop = vi.fn();
  let answer = (_: SearchSupplementResult) => {};
  let calls = 0;
  const entry = supplement(
    () =>
      ++calls === 1
        ? { items: [{ id: "one", label: "Release", target: target() }] }
        : new Promise((resolve) => (answer = resolve)),
    subscribe,
  );
  const entries = [entry];
  const { result, rerender } = renderHook(
    ({ query }) => useSearchSupplements({ entries, query, scope, hasPage }),
    { initialProps: { query: "" } },
  );
  expect(subscribe).not.toHaveBeenCalled();
  rerender({ query: "rel" });
  await waitFor(() => expect(result.current[0]?.rows).toHaveLength(1));
  expect(subscribe).toHaveBeenCalledOnce();
  rerender({ query: "" });
  expect(stop).toHaveBeenCalledOnce();
  // Asking the same text again shows nothing until the new answer lands.
  rerender({ query: "rel" });
  expect(result.current[0]?.rows ?? []).toEqual([]);
  expect(result.current[0]?.state ?? "pending").toBe("pending");
  await act(async () =>
    answer({ items: [{ id: "two", label: "Released", target: target() }] }),
  );
  expect(result.current[0]?.rows.map(({ label }) => label)).toEqual([
    "Released",
  ]);
});

it("never brings back rows from an ended search when the data changes as search asks again", async () => {
  let changed = () => {};
  let answer = (_: SearchSupplementResult) => {};
  let calls = 0;
  const entry = supplement(
    () => {
      if (++calls === 1)
        return { items: [{ id: "one", label: "Release", target: target() }] };
      if (calls === 2) changed();
      return new Promise((resolve) => (answer = resolve));
    },
    (listener) => {
      changed = listener;
      return () => {};
    },
  );
  const entries = [entry];
  const { result, rerender } = renderHook(
    ({ query }) => useSearchSupplements({ entries, query, scope, hasPage }),
    { initialProps: { query: "rel" } },
  );
  await waitFor(() => expect(result.current[0]?.rows).toHaveLength(1));
  rerender({ query: "" });
  rerender({ query: "rel" });
  expect(result.current[0]?.rows ?? []).toEqual([]);
  expect(result.current[0]?.current() ?? false).toBe(false);
  await act(async () => {});
  expect(result.current[0]?.rows ?? []).toEqual([]);
  await act(async () =>
    answer({ items: [{ id: "two", label: "Released", target: target() }] }),
  );
  expect(result.current[0]?.rows.map(({ label }) => label)).toEqual([
    "Released",
  ]);
  expect(result.current[0]?.current()).toBe(true);
});

it("keeps rows in place but stops them opening as soon as the data changes", async () => {
  let changed = () => {};
  let answer = (_: SearchSupplementResult) => {};
  let calls = 0;
  const entry = supplement(
    () =>
      ++calls === 1
        ? { items: [{ id: "doc", label: "Release", target: target() }] }
        : new Promise((resolve) => (answer = resolve)),
    (listener) => {
      changed = listener;
      return () => {};
    },
  );
  const entries = [entry];
  const { result } = renderHook(() =>
    useSearchSupplements({ entries, query: "rel", scope, hasPage }),
  );
  await waitFor(() => expect(result.current[0]?.rows).toHaveLength(1));
  const before = result.current[0];
  expect(before?.current()).toBe(true);
  // The doc was archived: the notice alone retires the answer shown.
  changed();
  expect(before?.current()).toBe(false);
  await waitFor(() => expect(calls).toBe(2));
  const refreshing = result.current[0];
  expect(refreshing?.rows.map(({ label }) => label)).toEqual(["Release"]);
  expect(refreshing?.current()).toBe(false);
  await act(async () => answer({ items: [] }));
  expect(result.current[0]?.rows).toEqual([]);
  await act(async () => {
    changed();
  });
  await waitFor(() => expect(calls).toBe(3));
  await act(async () =>
    answer({ items: [{ id: "next", label: "Release", target: target() }] }),
  );
  expect(result.current[0]?.current()).toBe(true);
});

it.each([
  ["before", false],
  ["after", true],
])(
  "never shows an answer a later change notice retired, the notice coming %s its callback",
  async (_, callbackFirst) => {
    let changed = () => {};
    const answers: ((result: SearchSupplementResult) => void)[] = [];
    const entry = supplement(
      () =>
        new Promise((resolve) => {
          if (answers.length) answers.push(resolve);
          else {
            answers.push(() => {});
            resolve({
              items: [{ id: "doc", label: "Release", target: target() }],
            });
          }
        }),
      (listener) => {
        changed = listener;
        return () => {};
      },
    );
    const entries = [entry];
    const { result } = renderHook(() =>
      useSearchSupplements({ entries, query: "rel", scope, hasPage }),
    );
    await waitFor(() => expect(result.current[0]?.rows).toHaveLength(1));
    await act(async () => {
      changed();
    });
    await waitFor(() => expect(answers).toHaveLength(2));
    expect(result.current[0]?.state).toBe("pending");
    // The refresh resolves empty, and a second notice arrives in the same
    // turn: before its callback runs, or after it queued the answer but
    // before React shows it.
    await act(async () => {
      answers[1]?.({ items: [] });
      if (callbackFirst) await Promise.resolve();
      changed();
    });
    await waitFor(() => expect(answers).toHaveLength(3));
    expect(result.current[0]?.rows.map(({ label }) => label)).toEqual([
      "Release",
    ]);
    expect(result.current[0]?.state).toBe("pending");
    await act(async () =>
      answers[2]?.({
        items: [{ id: "next", label: "Released", target: target() }],
      }),
    );
    expect(result.current[0]?.state).toBe("ready");
    expect(result.current[0]?.rows.map(({ label }) => label)).toEqual([
      "Released",
    ]);
    expect(result.current[0]?.current()).toBe(true);
  },
);
