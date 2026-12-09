// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { setAskAgentIncluded, useAskAgentList } from "./ask-agent-list";

const first = "a".repeat(64);
const second = "b".repeat(64);
const unavailable = "c".repeat(64);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

it("retains unavailable choices, isolates scopes, and restores an intentionally empty list", () => {
  const { result, rerender, unmount } = renderHook(
    ({ scope }) => useAskAgentList(scope),
    { initialProps: { scope: "community-a" } },
  );
  expect(result.current).toBeUndefined();
  act(() => {
    setAskAgentIncluded("community-a", first, false, [
      first,
      second,
      unavailable,
    ]);
    // A source temporarily stops listing one of the saved choices.
    setAskAgentIncluded("community-a", second, false, [first, second]);
  });
  expect(result.current).toEqual([unavailable]);
  rerender({ scope: "community-b" });
  expect(result.current).toBeUndefined();
  act(() => {
    setAskAgentIncluded("community-a", unavailable, false, [first, second]);
  });
  unmount();
  const restored = renderHook(() => useAskAgentList("community-a"));
  expect(restored.result.current).toEqual([]);
});

it("reports a failed save without changing the list and allows retry", () => {
  const { result } = renderHook(() => useAskAgentList("community"));
  const write = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(() => {
      throw new Error("Storage unavailable");
    });
  act(() => {
    expect(
      setAskAgentIncluded("community", first, false, [first, second]),
    ).toBe(false);
  });
  expect(result.current).toBeUndefined();
  write.mockRestore();
  act(() => {
    expect(
      setAskAgentIncluded("community", first, false, [first, second]),
    ).toBe(true);
  });
  expect(result.current).toEqual([second]);
});
