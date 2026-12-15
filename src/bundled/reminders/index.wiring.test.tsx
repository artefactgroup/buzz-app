// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { DecisionResult } from "../../features/decisions/service";
import type { MessageAction } from "../../features/conversation/contracts";
import type { ChannelMessage } from "../../features/relay/contracts";
import type { Reminder } from "../../features/relay/reminders";
import type { RelaySession } from "../../features/relay/session";
import { apply } from "./index";

afterEach(cleanup);

const viewer = "a".repeat(64);
const message = {
  id: "m",
  channelId: "c",
  authorId: "b".repeat(64),
  content: "Can you review the release notes?",
} as ChannelMessage;
const labeled: DecisionResult = {
  outcome: "answered",
  backend: "test/provider",
  model: "test",
  answers: {
    label: {
      type: "choice",
      choice: "to-do",
      confidence: 0.9,
      probabilities: {},
    },
  },
};

/** Saved's plugin with an in-memory list, Save's action and, unless `noProvider`,
 * a decisions provider that files everything under To-do. */
function mount({
  channelType = "stream",
  items = [] as Reminder[],
  noProvider = false,
} = {}) {
  let state = { status: "ready", hydrated: true, reminders: items };
  const listeners = new Set<() => void>();
  const set = (reminders: Reminder[]) => {
    state = { ...state, reminders };
    for (const listener of listeners) listener();
  };
  const reminders = {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    create: vi.fn(async () => {
      set([
        ...state.reminders,
        {
          id: "r1",
          eventId: "rev1",
          createdAt: 1,
          status: "pending",
          target: {
            eventId: "m",
            channelId: "c",
            preview: "",
            authorPubkey: "b",
          },
        } as Reminder,
      ]);
      return "r1";
    }),
    restore: vi.fn(async (id: string) =>
      set(
        state.reminders.map((item) =>
          item.id === id ? { ...item, status: "pending" as const } : item,
        ),
      ),
    ),
    suggest: vi.fn(async () => {}),
    refresh: async () => {},
    recover: async () => {},
  };
  const session = {
    viewer,
    reminders,
    channels: {
      list: () => ({ status: "ready", channels: [{ id: "c", channelType }] }),
    },
    live: {
      subscribe: () => () => {},
      snapshot: () => ({ status: "connected", roster: { state: "verified" } }),
    },
  } as unknown as RelaySession;
  const snapshot = {
    status: "ready",
    scope: "origin",
    origin: "wss://relay.example.org",
    viewer,
    session,
  };
  const inject = vi.fn();
  const registerMessageAction = vi.fn();
  apply({
    relay: { snapshot: () => snapshot, subscribe: () => () => {} },
    notifications: { register: () => ({ submit: vi.fn() }) },
    pages: { register: vi.fn() },
    navigation: {},
    conversation: { registerMessageAction },
    inject,
    effect: (body: () => () => void) => void body(),
  } as unknown as Parameters<typeof apply>[0]);
  const decide = vi.fn(async () => labeled);
  if (!noProvider) {
    const provide = inject.mock.calls.find(([keys]) =>
      String(keys).includes("decisions"),
    )?.[1];
    provide?.({ decisions: { decide }, effect: (body: () => void) => body() });
  }
  const save = registerMessageAction.mock.calls
    .map(([action]) => action as MessageAction)
    .find((action) => action.id === "save");
  if (!save?.component) throw new Error("Save is not registered");
  const Save = save.component as ComponentType<{
    message: ChannelMessage;
    session: RelaySession;
    close(): void;
  }>;
  const close = vi.fn();
  return {
    save,
    session,
    reminders,
    decide,
    close,
    activate: () =>
      render(<Save message={message} session={session} close={close} />),
  };
}

it("files a new save under the provider's label at the revision it was asked for", async () => {
  const h = mount();
  h.activate();
  await waitFor(() =>
    expect(h.reminders.suggest).toHaveBeenCalledExactlyOnceWith("r1", "rev1", {
      label: "to-do",
    }),
  );
  expect(h.decide).toHaveBeenCalledOnce();
});

it("asks nothing without a provider, in a direct message, or for a labeled item", async () => {
  for (const h of [
    mount({ noProvider: true }),
    mount({ channelType: "dm" }),
    mount({
      items: [
        {
          id: "r0",
          eventId: "rev0",
          createdAt: 1,
          status: "done",
          label: "keep",
          target: {
            eventId: "m",
            channelId: "c",
            preview: "",
            authorPubkey: "b",
          },
        } as Reminder,
      ],
    }),
  ]) {
    h.activate();
    await waitFor(() => expect(h.close).toHaveBeenCalled());
    await Promise.resolve();
    expect(h.decide).not.toHaveBeenCalled();
    expect(h.reminders.suggest).not.toHaveBeenCalled();
    cleanup();
  }
});

it("shows Save pressed once the save lands, and tells rows to look again", async () => {
  const h = mount({ noProvider: true });
  const changed = vi.fn();
  const off = h.save.subscribe?.(changed);
  expect(h.save.pressed?.(message, h.session)).toBe(false);
  h.activate();
  await waitFor(() => expect(h.close).toHaveBeenCalled());
  expect(changed).toHaveBeenCalled();
  expect(h.save.pressed?.(message, h.session)).toBe(true);
  off?.();
});
