// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { StrictMode, type ReactNode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { ApiPaused } from "../relay/http-admission";
import type { RelayData, RelaySnapshot } from "../relay/service";
import type { RelaySession } from "../relay/session";
import {
  ChannelLifecycleStale,
  ChannelLifecycleUnconfirmed,
} from "../relay/channel-lifecycle";
import { PanelWorkspace } from "../panels/PanelWorkspace";
import {
  ChannelNavigationProvider,
  useChannelNavigation,
  useChannelMenuActions,
} from "./ChannelNavigationState";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});
function fixture(
  run: (
    action: string,
    id: string,
    signal?: AbortSignal,
  ) => Promise<void> = async () => {},
) {
  let ids = ["existing"];
  // A stable snapshot per roster, as the session's list is.
  let listed = { ids, list: { channels: ids.map((id) => ({ id })) } };
  const list = () => {
    if (listed.ids !== ids)
      listed = { ids, list: { channels: ids.map((id) => ({ id })) } };
    return listed.list;
  };
  const refreshList = vi.fn();
  const refreshVisibility = vi.fn(async () => {});
  const session = () =>
    ({
      channels: {
        list,
        subscribeList: () => () => {},
        refreshList,
      },
      sidebarPreferences: { setMute: async () => [] },
      channelLifecycle: { run, refreshVisibility },
    }) as unknown as RelaySession;
  let snapshot: RelaySnapshot = {
    status: "ready",
    scope: "community:viewer",
    viewer: "viewer",
    generation: 1,
    session: session(),
  };
  const listeners = new Set<() => void>();
  const relay = {
    snapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as RelayData;
  return {
    relay,
    refreshList,
    refreshVisibility,
    roster: (next: string[]) => {
      ids = next;
    },
    replace() {
      snapshot = {
        ...snapshot,
        generation: snapshot.generation + 1,
        session: session(),
      };
      for (const listener of listeners) listener();
    },
  };
}
function mount(relay: RelayData, toasts = false) {
  return renderHook(
    () => {
      const value = useChannelNavigation();
      if (!value) throw new Error("Missing channel navigation provider");
      return value;
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <StrictMode>
          {toasts ? (
            <ToastProvider>
              <ChannelNavigationProvider relay={relay}>
                {children}
              </ChannelNavigationProvider>
            </ToastProvider>
          ) : (
            <ChannelNavigationProvider relay={relay}>
              {children}
            </ChannelNavigationProvider>
          )}
        </StrictMode>
      ),
    },
  );
}
it("captures the roster before DM preparation and preserves it across participant changes", () => {
  const h = fixture();
  const view = mount(h.relay);
  act(() => {
    view.result.current?.prepareDm(["peer"]);
    h.roster(["existing", "new"]);
  });
  expect(view.result.current.preparingDm?.existing).toEqual(
    new Set(["existing"]),
  );
  expect(view.result.current.preparingDm?.members).toEqual(
    new Set(["viewer", "peer"]),
  );
  act(() => view.result.current?.prepareDm(["other"]));
  expect(view.result.current.preparingDm?.existing).toEqual(
    new Set(["existing"]),
  );
  expect(view.result.current.preparingDm?.members).toEqual(
    new Set(["viewer", "other"]),
  );
  act(() => view.result.current?.clearPreparingDm());
  expect(view.result.current.preparingDm).toBeUndefined();
});
it("resets transient handoffs and rejects retired callbacks on session replacement", () => {
  const h = fixture();
  const view = mount(h.relay);
  act(() => {
    view.result.current?.prepareDm(["peer"]);
    view.result.current.openLifecycle(
      { id: "channel", name: "Channel" },
      "leave",
    );
  });
  const retired = view.result.current;
  retired.activityThread.current = {
    channelId: "channel",
    messageId: "root",
    entryId: "visit",
    signal: new AbortController().signal,
    trigger: null,
  };
  retired.activityAgent.current = {
    channelId: "channel",
    agent: "agent",
    trigger: null,
  };
  act(() => h.replace());
  expect(view.result.current.preparingDm).toBeUndefined();
  expect(view.result.current.lifecycleDialog).toBeUndefined();
  expect(view.result.current.activityThread.current).toBeUndefined();
  expect(view.result.current.activityAgent.current).toBeUndefined();
  act(() => {
    retired.prepareDm(["late"]);
    retired.openLifecycle({ id: "late", name: "Late" }, "leave");
  });
  expect(view.result.current.preparingDm).toBeUndefined();
  expect(view.result.current.lifecycleDialog).toBeUndefined();
});

it("hands both entrances to one confirmation and preserves its origin until closed", () => {
  const h = fixture();
  const view = mount(h.relay);
  const channel = { id: "channel", name: "Channel" };
  const trigger = document.createElement("button");
  act(() => view.result.current.openLifecycle(channel, "leave", trigger));
  expect(view.result.current.lifecycleDialog).toEqual({
    channel,
    action: "leave",
    trigger,
  });
  act(() =>
    view.result.current.openLifecycle({ id: "other", name: "Other" }, "delete"),
  );
  expect(view.result.current.lifecycleDialog?.channel).toBe(channel);
  act(() => view.result.current.closeLifecycle());
  expect(view.result.current.lifecycleDialog).toBeUndefined();
  act(() => view.result.current.openLifecycle(channel, "archive"));
  expect(view.result.current.lifecycleDialog).toEqual({
    channel,
    action: "archive",
  });
});

it("does not depart through a retired session's submission callback", () => {
  const h = fixture();
  const view = mount(h.relay);
  const depart = vi.fn();
  act(() =>
    view.result.current.openLifecycle(
      { id: "plans", name: "Plans", channelType: "solo" },
      "delete",
      undefined,
      undefined,
      { close: vi.fn(), depart },
    ),
  );
  const retired = view.result.current;
  act(() => h.replace());
  act(() => retired.beginLifecycle());
  expect(depart).not.toHaveBeenCalled();
});

it.each([true, false])(
  "says whether archiving starter channel (%s) resumes adding new members on Unarchive",
  async (autoJoin) => {
    const view = mount(fixture().relay, true);
    act(() =>
      view.result.current.openLifecycle(
        { id: "general", name: "general", ...(autoJoin && { autoJoin }) },
        "archive",
      ),
    );
    const archive =
      "Archive this channel for everyone and remove it from the sidebar. Messages are kept. Find it in search to unarchive it later.";
    expect(
      await screen.findByRole("dialog", { name: "Archive channel: general" }),
    ).toHaveAccessibleDescription(
      autoJoin
        ? `${archive} It’s a starter channel, so new members will be added to it again once it’s unarchived. To stop that, turn off Starter channel for new members in Settings first.`
        : archive,
    );
  },
);

it("retains the settings tab close control when an archive action remounts", () => {
  const view = mount(fixture().relay);
  const content = (archived: boolean) => (
    <PanelWorkspace
      value="settings"
      select={() => {}}
      items={[
        {
          id: "settings",
          label: "Channel settings",
          close: () => {},
          content: (
            <aside aria-label="Channel settings">
              <button type="button">Canvas</button>
              <button key={String(archived)} type="button">
                {archived ? "Unarchive channel" : "Archive channel"}
              </button>
            </aside>
          ),
        },
      ]}
    />
  );
  const panel = render(content(false));
  const trigger = panel.getByRole("button", { name: "Archive channel" });
  const close = panel.getByRole("button", {
    name: "Close Channel settings tab",
  });
  act(() =>
    view.result.current.openLifecycle(
      { id: "channel", name: "Channel" },
      "archive",
      trigger,
    ),
  );
  panel.rerender(content(true));
  expect(trigger.isConnected).toBe(false);
  expect(view.result.current.lifecycleDialog?.focusFallback).toBe(close);
  expect(close.isConnected).toBe(true);
});

it("publishes sidebar actions to a sibling menu and retires them with the session", () => {
  const h = fixture();
  const view = renderHook(
    () => ({
      handoff: useChannelNavigation(),
      actions: useChannelMenuActions(),
    }),
    {
      wrapper: ({ children }) => (
        <ChannelNavigationProvider relay={h.relay}>
          {children}
        </ChannelNavigationProvider>
      ),
    },
  );
  const retired = view.result.current.handoff?.menuActions;
  if (!retired) throw new Error("Missing navigation provider");
  const actions = () => ["Mute"];
  act(() => retired.publish(actions));
  expect(view.result.current.actions).toBe(actions);
  act(() => h.replace());
  expect(view.result.current.actions).toBeUndefined();
  act(() => retired.publish(() => ["stale"]));
  expect(view.result.current.actions).toBeUndefined();
  act(() => view.result.current.handoff?.menuActions.publish(actions));
  expect(view.result.current.actions).toBe(actions);
  act(() => view.result.current.handoff?.menuActions.publish(undefined));
  expect(view.result.current.actions).toBeUndefined();
});

it("retires only the originating header confirmation and rejects its deferred reopening", () => {
  const h = fixture();
  const view = mount(h.relay);
  const channel = { id: "channel", name: "Channel" };
  const origin = new AbortController();
  act(() =>
    view.result.current.openLifecycle(
      channel,
      "delete",
      undefined,
      origin.signal,
    ),
  );
  expect(view.result.current.lifecycleDialog?.origin).toBe(origin.signal);
  act(() => origin.abort());
  expect(view.result.current.lifecycleDialog).toBeUndefined();
  act(() =>
    view.result.current.openLifecycle(
      channel,
      "delete",
      undefined,
      origin.signal,
    ),
  );
  expect(view.result.current.lifecycleDialog).toBeUndefined();
  const old = new AbortController();
  act(() =>
    view.result.current.openLifecycle(channel, "delete", undefined, old.signal),
  );
  act(() => view.result.current.closeLifecycle());
  act(() => view.result.current.openLifecycle(channel, "archive"));
  act(() => old.abort());
  expect(view.result.current.lifecycleDialog).toEqual({
    channel,
    action: "archive",
  });
});

it("runs a chat archive's Undo through the lifecycle gate, after any action holding it", async () => {
  // The slow-Undo notice is due after the dialog's own 1 s timer; drive that
  // clock so a busy runner cannot race it.
  vi.useFakeTimers();
  const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
  const pending = new Map<string, () => void>();
  const run = vi.fn(
    (action: string, id: string) =>
      new Promise<void>((resolve) => pending.set(`${action}:${id}`, resolve)),
  );
  const view = mount(fixture(run).relay, true);
  const planning = { id: "a", name: "Planning", channelType: "solo" as const };
  const roadmap = { id: "b", name: "Roadmap", channelType: "solo" as const };
  act(() => view.result.current.openLifecycle(planning, "archive"));
  await settle();
  expect(pending.has("archive:a")).toBe(true);
  await act(async () => pending.get("archive:a")?.());
  await settle();
  screen.getByRole("dialog", { name: "Chat archived: Planning" });
  expect(view.result.current.lifecycleDialog).toBeUndefined();

  // Another archive holds the session's one lifecycle slot.
  act(() => view.result.current.openLifecycle(roadmap, "archive"));
  await settle();
  expect(pending.has("archive:b")).toBe(true);
  const [undo] = screen.getAllByRole("button", { name: "Undo" });
  if (!undo) throw new Error("Missing Undo");
  fireEvent.click(undo);
  expect(run).not.toHaveBeenCalledWith("unarchive", "a", expect.anything());
  expect(view.result.current.lifecycleDialog?.channel).toBe(roadmap);

  await act(async () => pending.get("archive:b")?.());
  await settle();
  // Undo then holds the gate, so lifecycle menus stay disabled until it settles.
  expect(run).toHaveBeenLastCalledWith(
    "unarchive",
    "a",
    expect.any(AbortSignal),
  );
  expect(view.result.current.lifecycleDialog).toMatchObject({
    channel: planning,
    action: "unarchive",
    confirmed: true,
  });
  // A slow Undo is announced instead of leaving the click unanswered.
  await act(() => vi.advanceTimersByTimeAsync(999));
  await settle();
  expect(
    screen.queryByRole("dialog", { name: "Unarchiving chat…" }),
  ).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1));
  await settle();
  expect(
    screen.getByRole("dialog", { name: "Unarchiving chat…" }),
  ).toBeDefined();
  await act(async () => pending.get("unarchive:a")?.());
  await settle();
  screen.getByRole("dialog", { name: "Chat unarchived: Planning" });
  expect(view.result.current.lifecycleDialog).toBeUndefined();
  expect(run).toHaveBeenCalledTimes(3);
});

it("keeps a paused delete's confirmation open in place of the failure toast, then retries it", async () => {
  const run = vi
    .fn<(action: string, id: string, signal?: AbortSignal) => Promise<void>>()
    .mockRejectedValueOnce(new ApiPaused(0))
    .mockResolvedValueOnce();
  const view = mount(fixture(run).relay, true);
  const channel = { id: "plans", name: "Plans" };
  act(() => view.result.current.openLifecycle(channel, "delete"));
  fireEvent.click(
    await screen.findByRole("button", { name: "Delete channel" }),
  );
  const retry = await screen.findByRole("button", { name: "Retry" });
  expect(screen.getByRole("dialog", { name: "Delete Plans?" })).toBeVisible();
  expect(
    screen.queryByRole("dialog", { name: "Delete channel failed" }),
  ).toBeNull();
  expect(view.result.current.lifecycleDialog?.channel).toBe(channel);
  fireEvent.click(retry);
  await screen.findByRole("dialog", { name: "Channel deleted: Plans" });
  expect(run).toHaveBeenCalledTimes(2);
  expect(view.result.current.lifecycleDialog).toBeUndefined();
});

it.each([
  [{}, ""],
  [
    { archived: true },
    " You may need an invitation to rejoin a private channel.",
  ],
  [
    { metadataCached: true },
    " You may need an invitation to rejoin a private channel.",
  ],
] as const)(
  "drops the invitation warning only for a live, unarchived public channel (%o)",
  (extra, rejoin) => {
    const view = mount(fixture().relay, true);
    act(() =>
      view.result.current.openLifecycle(
        { id: "news", name: "News", visibility: "public", ...extra },
        "leave",
      ),
    );
    expect(
      screen.getByRole("dialog", { name: "Leave channel: News" }),
    ).toHaveAccessibleDescription(
      `Leave this channel and remove it from your sidebar.${rejoin}`,
    );
  },
);

it("offers Refresh channels when a lifecycle action failed on stale state", async () => {
  const stale = new ChannelLifecycleStale(
    "This action is no longer permitted. Refresh channels to see what you can do now.",
  );
  const h = fixture(async () => {
    throw stale;
  });
  const view = mount(h.relay, true);
  act(() =>
    view.result.current.openLifecycle(
      { id: "channel", name: "Channel" },
      "archive",
    ),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Archive channel" }),
  );
  const toast = await screen.findByRole("dialog", {
    name: "Archive channel failed",
  });
  expect(toast).toHaveAccessibleDescription(stale.message);
  const refresh = within(toast).getByRole("button", {
    name: "Refresh channels",
  });
  // The shared card puts its dismiss control first, then the actions.
  expect(within(toast).getAllByRole("button")).toEqual([
    within(toast).getByRole("button", { name: "Dismiss notification" }),
    refresh,
  ]);
  fireEvent.click(refresh);
  expect(h.refreshList).toHaveBeenCalledExactlyOnceWith({
    consistency: "strong",
  });
  expect(h.refreshVisibility).not.toHaveBeenCalled();
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Archive channel failed" }),
    ).toBeNull(),
  );
});

it("also rereads DM visibility from the writer after an unconfirmed Hide", async () => {
  const unconfirmed = new ChannelLifecycleUnconfirmed(
    new Error("Relay connection lost"),
  );
  const h = fixture(async () => {
    throw unconfirmed;
  });
  const view = mount(h.relay, true);
  act(() =>
    view.result.current.openLifecycle({ id: "dm", name: "Alice" }, "hide"),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Hide conversation" }),
  );
  const toast = await screen.findByRole("dialog", {
    name: "Hide conversation failed",
  });
  expect(toast).toHaveAccessibleDescription(unconfirmed.message);
  fireEvent.click(
    within(toast).getByRole("button", { name: "Refresh channels" }),
  );
  expect(h.refreshList).toHaveBeenCalledExactlyOnceWith({
    consistency: "strong",
  });
  // Whether the DM was hidden is in its visibility, not the channel list.
  expect(h.refreshVisibility).toHaveBeenCalledExactlyOnceWith(undefined, {
    consistency: "strong",
  });
});

it("keeps other lifecycle failures' toasts to Dismiss", async () => {
  const h = fixture(async () => {
    throw new Error("Archive check unavailable. Try again.");
  });
  const view = mount(h.relay, true);
  act(() =>
    view.result.current.openLifecycle(
      { id: "channel", name: "Channel" },
      "archive",
    ),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Archive channel" }),
  );
  const toast = await screen.findByRole("dialog", {
    name: "Archive channel failed",
  });
  expect(within(toast).getAllByRole("button")).toEqual([
    within(toast).getByRole("button", { name: "Dismiss notification" }),
  ]);
  expect(h.refreshList).not.toHaveBeenCalled();
});
