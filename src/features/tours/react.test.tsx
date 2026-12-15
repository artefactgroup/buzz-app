// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { useTourTurn } from "./react";
import type { Tours } from "./service";

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

it("steps aside while a modal is open, then comes back", async () => {
  const tours: Tours = {
    declare: () => () => {},
    request: () => () => {},
    current: () => "buzz.channels/sidebar",
    end: () => {},
    subscribe: () => () => {},
  };
  const { result } = renderHook(() =>
    useTourTurn(tours, "buzz.channels/sidebar"),
  );
  expect(result.current).toBe(true);
  const modal = document.createElement("div");
  modal.setAttribute("aria-modal", "true");
  await act(async () => {
    document.body.append(modal);
  });
  expect(result.current).toBe(false);
  await act(async () => {
    modal.remove();
  });
  expect(result.current).toBe(true);
});

it("waits for a modal already open when its turn arrives", async () => {
  let current: string | undefined;
  const listeners = new Set<() => void>();
  const tours: Tours = {
    declare: () => () => {},
    request: () => () => {},
    current: () => current,
    end: () => {},
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const modal = document.createElement("div");
  modal.setAttribute("aria-modal", "true");
  document.body.append(modal);
  const { result } = renderHook(() =>
    useTourTurn(tours, "buzz.channels/sidebar"),
  );
  expect(result.current).toBe(false);
  await act(async () => {
    current = "buzz.channels/sidebar";
    for (const listener of listeners) listener();
  });
  expect(result.current).toBe(false);
  await act(async () => {
    modal.remove();
  });
  expect(result.current).toBe(true);
});
