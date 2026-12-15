// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  ScheduledSend,
  ScheduledSends,
  ScheduledSendsState,
} from "../relay/scheduled-sends";
import type { RelaySession } from "../relay/session";
import { ComposerScopeProvider, useComposerDockRef } from "./composer-overlay";
import {
  ComposerScheduledBar,
  requestScheduledEdit,
  ScheduledList,
  ScheduleSend,
  useScheduledEditRequest,
  type ScheduledNotify,
} from "./ScheduleSend";

type Props = Partial<Parameters<typeof ScheduleSend>[0]> & {
  scheduled: ScheduledSends;
  notify?: ScheduledNotify;
};
const noop = () => () => {};
const noChannels = { channels: [] };
const noProfiles = new Map();
// Only what the rendered list reads: no channels, profiles or agents.
const session = {
  channels: {
    ensureList: noop,
    subscribeList: noop,
    list: () => noChannels,
  },
  profiles: {
    subscribe: noop,
    snapshot: () => noProfiles,
    ensure: async () => {},
  },
  media: () => undefined,
} as unknown as RelaySession;
const Schedule = ({ notify = () => {}, ...props }: Props) => (
  <>
    <ComposerScheduledBar
      session={session}
      channelId={props.channelId ?? "c1"}
      {...(props.rootId ? { rootId: props.rootId } : {})}
      scheduled={props.scheduled}
      notify={notify}
    />
    <ScheduleSend
      channelId="c1"
      disabled={false}
      onSchedule={() => {}}
      {...props}
    />
  </>
);

async function openList(
  user: ReturnType<typeof userEvent.setup>,
  summary: RegExp,
) {
  await user.click(screen.getByRole("button", { name: summary }));
  await screen.findByRole("dialog", { name: "Scheduled messages" });
}

async function rowAction(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
  index = 0,
) {
  const trigger = screen.getAllByRole("button", { name: "Message actions" })[
    index
  ];
  if (!trigger) throw new Error("Expected a Message actions button");
  await user.click(trigger);
  await user.click(await screen.findByRole("menuitem", { name }));
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const NOW = Math.floor(Date.now() / 1000);
const limits = {
  accepting: true,
  maxAhead: 120 * 86_400,
  maxPending: 100,
  window: 900,
  textRetention: 604_800,
  statusRetention: 2_592_000,
  maxContentLen: 393_216,
  maxLimit: 200,
  relaySelf: "a".repeat(64),
};

function scheduler(
  schedules: ScheduledSend[] = [],
  overrides: Partial<ScheduledSends> = {},
) {
  const state: ScheduledSendsState = { status: "ready", schedules };
  return {
    limits,
    snapshot: () => state,
    subscribe: () => () => {},
    refresh: vi.fn(async () => {}),
    reconnected: vi.fn(),
    schedule: vi.fn(async () => "d"),
    edit: vi.fn(async () => {}),
    reschedule: vi.fn(async () => {}),
    sendNow: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    scheduleAgain: vi.fn(async () => "d2"),
    dismiss: vi.fn(),
    restore: vi.fn(),
    ...overrides,
  } satisfies ScheduledSends;
}

const row = (partial: Partial<ScheduledSend>): ScheduledSend => ({
  id: "a".repeat(32),
  eventId: "e",
  createdAt: NOW,
  generation: 1,
  state: "pending",
  sendAt: NOW + 3600,
  channelId: "c1",
  message: {
    id: "m",
    pubkey: "p",
    created_at: NOW + 3600,
    kind: 9,
    tags: [["h", "c1"]],
    content: "see you Monday",
  },
  ...partial,
});

/** A Wednesday morning in June, local time, so the calendar and the
 * suggestions read the same whenever the test runs. */
const WEDNESDAY = new Date(2026, 5, 10, 10, 0, 0);

function atWednesday() {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(WEDNESDAY);
  return userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
}

it("opens the scheduled list inside the composer dock on the first click", async () => {
  const user = userEvent.setup();
  const rect = new DOMRect(0, 0, 100, 20);
  const rects = Object.assign([rect], {
    item: (index: number) => (index === 0 ? rect : null),
  });
  let dock: HTMLElement | null = null;
  function Dock() {
    const attach = useComposerDockRef();
    return (
      <div
        ref={(element) => {
          if (element) element.getClientRects = () => rects;
          dock = element;
          return attach(element);
        }}
      >
        <form data-message-composer="" />
      </div>
    );
  }
  render(
    <ComposerScopeProvider>
      <Schedule scheduled={scheduler([row({})])} />
      <Dock />
    </ComposerScopeProvider>,
  );
  await user.click(screen.getByRole("button", { name: /^1 scheduled/ }));
  const sheet = await screen.findByRole("dialog", {
    name: "Scheduled messages",
  });
  expect(dock).toContainElement(sheet);
});

it("schedules a day and time picked beside the button", async () => {
  const user = atWednesday();
  const onSchedule = vi.fn();
  // The composer is a form: the picker's own submit mustn't send the draft.
  const send = vi.fn((event: { preventDefault(): void }) =>
    event.preventDefault(),
  );
  render(
    <form onSubmit={send}>
      <Schedule scheduled={scheduler()} onSchedule={onSchedule} />
    </form>,
  );
  screen.getByRole("button", { name: "Schedule send" }).focus();
  await user.keyboard("{Enter}");
  await user.click(
    await screen.findByRole("menuitem", { name: "Pick date & time…" }),
  );
  const picker = await screen.findByRole("dialog", { name: "Schedule send" });
  await user.click(within(picker).getByRole("button", { name: /June 12/ }));
  await user.click(
    within(picker).getByRole("button", { name: /^Send time: / }),
  );
  await user.click(
    await screen.findByRole("menuitemradio", { name: "9:30 AM" }),
  );
  expect(picker).toHaveTextContent(/Sends Fri, Jun 12.*9:30/);
  await user.click(within(picker).getByRole("button", { name: "Schedule" }));
  expect(onSchedule).toHaveBeenCalledWith(
    new Date(2026, 5, 12, 9, 30).getTime() / 1000,
  );
  expect(send).not.toHaveBeenCalled();
});

it("offers suggestions and no day or time past the community's limit", async () => {
  const user = atWednesday();
  const onSchedule = vi.fn();
  const s = scheduler([], { limits: { ...limits, maxAhead: 2 * 86_400 } });
  render(<Schedule scheduled={s} onSchedule={onSchedule} />);
  await user.click(screen.getByRole("button", { name: "Schedule send" }));
  // A week is past the limit, so only an hour and a day ahead are offered.
  const suggestions = await screen.findAllByRole("menuitem");
  expect(suggestions.map((item) => item.textContent)).toEqual([
    expect.stringMatching(/^In 1 hour11:00/),
    expect.stringMatching(/^TomorrowThu 10:00/),
    "Pick date & time…",
  ]);
  await user.click(suggestions[1] as HTMLElement);
  expect(onSchedule).toHaveBeenCalledWith(
    new Date(2026, 5, 11, 10).getTime() / 1000,
  );
  // An idle draft's suggestions count from when the menu opens again.
  vi.setSystemTime(new Date(2026, 5, 10, 12, 30));
  await user.click(screen.getByRole("button", { name: "Schedule send" }));
  const later = await screen.findByRole("menuitem", { name: /^In 1 hour/ });
  expect(later).toHaveTextContent(/1:30/);
  await user.click(later);
  expect(onSchedule).toHaveBeenLastCalledWith(
    new Date(2026, 5, 10, 13, 30).getTime() / 1000,
  );
  await user.click(screen.getByRole("button", { name: "Schedule send" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Pick date & time…" }),
  );
  const picker = await screen.findByRole("dialog", { name: "Schedule send" });
  expect(within(picker).getByRole("button", { name: /June 12/ })).toBeEnabled();
  expect(
    within(picker).getByRole("button", { name: /June 13/ }),
  ).toBeDisabled();
  expect(within(picker).getByRole("button", { name: /June 9/ })).toBeDisabled();
});

it("is unavailable while the community is not accepting schedules, while cancel stays available", async () => {
  const user = userEvent.setup();
  const s = scheduler([row({})], { limits: { ...limits, accepting: false } });
  render(<Schedule scheduled={s} />);
  expect(screen.getByRole("button", { name: "Schedule send" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await openList(user, /^1 scheduled/);
  expect(
    screen.queryByRole("button", { name: "Send now" }),
  ).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Message actions" }));
  await screen.findByRole("menuitem", { name: "Cancel scheduled message" });
  expect(
    screen.queryByRole("menuitem", { name: "Edit" }),
  ).not.toBeInTheDocument();
  await user.click(
    screen.getByRole("menuitem", { name: "Cancel scheduled message" }),
  );
  expect(s.cancel).toHaveBeenCalledWith("a".repeat(32));
});

it("hides cancel when the relay stops serving the send-later descriptor while keeping copy available", async () => {
  const user = userEvent.setup();
  const unavailableState: ScheduledSendsState = {
    status: "ready",
    unavailable: true,
    schedules: [row({ state: "unknown" })],
  };
  const s = scheduler([], {
    limits: { ...limits, accepting: false },
    snapshot: () => unavailableState,
  });
  render(<Schedule scheduled={s} />);
  await openList(user, /^1 not sent/);
  expect(
    screen.getByText("Status unknown. Check the conversation."),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Message actions" }));
  expect(
    await screen.findByRole("menuitem", { name: "Copy text" }),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("menuitem", { name: "Cancel scheduled message" }),
  ).not.toBeInTheDocument();
});

function EditListener({ start }: { start: (item: ScheduledSend) => void }) {
  useScheduledEditRequest("c1", undefined, start);
  return null;
}

it("copies, recovers failed rows, and hands edits to the composer from their actions menus", async () => {
  const user = userEvent.setup();
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
  const pendingRow = row({ id: "a".repeat(32) });
  const failedRow = row({
    id: "b".repeat(32),
    state: "failed",
    reason: "archived",
    message: {
      id: "m2",
      pubkey: "p",
      created_at: NOW - 60,
      kind: 9,
      tags: [["h", "c1"]],
      content: "archived note",
    },
  });
  const s = scheduler([pendingRow, failedRow]);
  const notify = vi.fn();
  const start = vi.fn();
  render(
    <>
      <Schedule scheduled={s} notify={notify} />
      <EditListener start={start} />
    </>,
  );

  await openList(user, /^1 not sent · 1 scheduled · Review/);
  // What didn't send comes first, with why.
  expect(
    screen.getByText("The conversation was archived."),
  ).toBeInTheDocument();

  // Here it has nothing to open or edit, so the row isn't a control.
  expect(
    screen.getByRole("button", { name: /^Scheduled message: archived note/ }),
  ).toBeDisabled();
  await rowAction(user, "Copy text", 0);
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("archived note"));
  expect(notify).toHaveBeenCalledWith("Copied", "success");

  // One that can't send is dismissed, with a way back; a waiting one isn't.
  await user.click(
    screen.getAllByRole("button", {
      name: "Message actions",
    })[1] as HTMLElement,
  );
  expect(
    await screen.findByRole("menuitem", { name: "Copy text" }),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("menuitem", { name: "Dismiss" }),
  ).not.toBeInTheDocument();
  await user.click(screen.getByRole("menuitem", { name: "Copy text" }));
  await rowAction(user, "Dismiss", 0);
  expect(s.dismiss).toHaveBeenCalledWith("b".repeat(32));
  const dismissed = notify.mock.calls.find(
    ([text]) => text === "Message dismissed",
  );
  dismissed?.[2]?.onClick();
  expect(s.restore).toHaveBeenCalledWith("b".repeat(32));

  // Send now on the failed row schedules it again for now.
  const [sendFailed] = screen.getAllByRole("button", { name: "Send now" });
  await user.click(sendFailed as HTMLElement);
  await waitFor(() =>
    expect(s.scheduleAgain).toHaveBeenCalledWith(
      "b".repeat(32),
      expect.any(Number),
    ),
  );

  // Choosing the waiting message closes the list and gives it to this
  // conversation's composer.
  await user.click(
    screen.getByRole("button", {
      name: /^Edit scheduled message: see you Monday/,
    }),
  );
  expect(start).toHaveBeenCalledWith(pendingRow);
  await waitFor(() =>
    expect(screen.queryByText("see you Monday")).not.toBeInTheDocument(),
  );
});

it("opens a message's conversation from a list spanning conversations, and edits it from its menu", async () => {
  const user = userEvent.setup();
  const pending = row({});
  const open = vi.fn();
  const edit = vi.fn();
  render(
    <ScheduledList
      items={[pending]}
      scheduled={scheduler([pending])}
      unavailable={false}
      loading={false}
      empty="Nothing yet"
      notify={() => {}}
      identity={() => ({ avatar: null, title: "#design", where: "#design" })}
      line={(item) => item.message?.content ?? ""}
      open={open}
      edit={edit}
    />,
  );
  await user.click(screen.getByRole("button", { name: /^Open #design: / }));
  expect(open).toHaveBeenCalledWith(pending);
  expect(edit).not.toHaveBeenCalled();
  await rowAction(user, "Edit");
  expect(edit).toHaveBeenCalledWith(pending);
});

it("cancels with an Undo that puts back the same message at the same time", async () => {
  const user = userEvent.setup();
  const pending = row({});
  const s = scheduler([pending]);
  const notify = vi.fn();
  render(<Schedule scheduled={s} notify={notify} />);
  await openList(user, /^1 scheduled/);
  await rowAction(user, "Cancel scheduled message");
  await waitFor(() => expect(s.cancel).toHaveBeenCalledWith(pending.id));
  await waitFor(() =>
    expect(notify).toHaveBeenCalledWith(
      "Scheduled message cancelled",
      "success",
      expect.objectContaining({ label: "Undo" }),
    ),
  );
  act(() => notify.mock.calls[0]?.[2].onClick());
  expect(s.schedule).toHaveBeenCalledWith(
    { kind: 9, content: "see you Monday", tags: [["h", "c1"]] },
    pending.sendAt,
  );
});

it("hands an edit to the composer of its thread, or drops it when none takes it", () => {
  vi.useFakeTimers();
  const reply = row({ rootId: "r".repeat(64) });
  const start = vi.fn();
  function ThreadListener() {
    useScheduledEditRequest("c1", reply.rootId, start);
    return null;
  }
  const { unmount } = render(<ThreadListener />);
  act(() => requestScheduledEdit(reply));
  expect(start).toHaveBeenCalledWith(reply);
  unmount();

  // No composer for its conversation: the request expires, so a composer
  // opened later is not taken over.
  start.mockClear();
  act(() => requestScheduledEdit(reply));
  act(() => {
    vi.advanceTimersByTime(5_000);
  });
  render(<ThreadListener />);
  expect(start).not.toHaveBeenCalled();
});

it("refreshes through the release window without re-renders postponing the timer", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  const due = 1_800_000_000 + 30;
  const s = scheduler([row({ sendAt: due })]);
  const { rerender } = render(<Schedule scheduled={s} />);
  expect(s.refresh).toHaveBeenCalledTimes(1);

  await act(async () => {
    vi.advanceTimersByTime(50_000);
  });
  rerender(<Schedule scheduled={s} />);
  await act(async () => {
    vi.advanceTimersByTime(45_000);
  });
  expect(s.refresh).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: /^1 scheduled/ }));
  expect(s.refresh).toHaveBeenCalledTimes(3);
});

it("labels past-due pending rows as sending now", async () => {
  const user = userEvent.setup();
  const pastDue = row({
    id: "c".repeat(32),
    sendAt: Math.floor(Date.now() / 1000) - 90,
  });
  const s = scheduler([pastDue]);
  render(<Schedule scheduled={s} />);

  await openList(user, /^1 scheduled/);
  expect(screen.getByText("Sending…")).toBeInTheDocument();
});

it("re-checks limits on channel switch and window focus only while not accepting", () => {
  const paused = scheduler([], { limits: { ...limits, accepting: false } });
  const { rerender } = render(<Schedule scheduled={paused} channelId="c1" />);
  expect(paused.refresh).toHaveBeenCalledTimes(1);

  rerender(<Schedule scheduled={paused} channelId="c2" />);
  expect(paused.refresh).toHaveBeenCalledTimes(2);

  fireEvent(window, new Event("focus"));
  expect(paused.refresh).toHaveBeenCalledTimes(3);

  const active = scheduler([], { limits: { ...limits, accepting: true } });
  const activeView = render(<Schedule scheduled={active} channelId="c1" />);
  expect(active.refresh).toHaveBeenCalledTimes(1);
  activeView.rerender(<Schedule scheduled={active} channelId="c2" />);
  fireEvent(window, new Event("focus"));
  expect(active.refresh).toHaveBeenCalledTimes(1);
});

it("keeps the exact send time when a change of time leaves the fields untouched", async () => {
  const user = userEvent.setup();
  const initial = Math.floor((NOW + 3600) / 60) * 60 + 37;
  const pending = row({ sendAt: initial });
  const s = scheduler([pending]);
  render(<Schedule scheduled={s} />);
  await openList(user, /^1 scheduled/);
  await rowAction(user, "Change time…");
  const picker = await screen.findByRole("dialog", { name: "Change time" });
  await user.click(within(picker).getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(s.reschedule).toHaveBeenCalledWith(pending.id, initial),
  );
});

it("lists only what still needs attention: not sent, cancelled, dismissed or scheduled again", async () => {
  const user = userEvent.setup();
  const pending = row({});
  const sent = row({
    id: "s".repeat(32),
    state: "sent",
    message: {
      id: "m2",
      pubkey: "p",
      created_at: NOW,
      kind: 9,
      tags: [["h", "c1"]],
      content: "already out",
    },
  });
  const cancelled = row({
    id: "c".repeat(32),
    state: "cancelled",
    message: {
      id: "m4",
      pubkey: "p",
      created_at: NOW - 30,
      kind: 9,
      tags: [["h", "c1"]],
      content: "cancelled note",
    },
  });
  const failed = (content: string, recovered?: true) =>
    row({
      id: content.slice(0, 1).repeat(32),
      state: "failed",
      reason: "archived",
      ...(recovered ? { recovered } : {}),
      message: {
        id: content,
        pubkey: "p",
        created_at: NOW,
        kind: 9,
        tags: [["h", "c1"]],
        content,
      },
    });
  // Dismissing or scheduling again marks the row recovered.
  let state: ScheduledSendsState = {
    status: "ready",
    schedules: [
      pending,
      sent,
      cancelled,
      failed("handled", true),
      failed("never went"),
    ],
  };
  const listeners = new Set<() => void>();
  const s = scheduler([], {
    snapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dismiss: vi.fn((id: string) => {
      state = {
        ...state,
        schedules: state.schedules.map((item) =>
          item.id === id ? { ...item, recovered: true } : item,
        ),
      };
      for (const listener of listeners) listener();
    }),
  });
  render(<Schedule scheduled={s} />);

  await openList(user, /^1 not sent · 1 scheduled · Review/);
  expect(screen.getByText("see you Monday")).toBeInTheDocument();
  expect(screen.getByText("never went")).toBeInTheDocument();
  expect(screen.queryByText("handled")).not.toBeInTheDocument();
  expect(screen.queryByText("already out")).not.toBeInTheDocument();
  expect(screen.queryByText("cancelled note")).not.toBeInTheDocument();

  await rowAction(user, "Dismiss", 0);
  await waitFor(() =>
    expect(screen.queryByText("never went")).not.toBeInTheDocument(),
  );
  expect(screen.getByText("see you Monday")).toBeInTheDocument();
});

it("says so when scheduling again fails after its row has left the list", async () => {
  const user = userEvent.setup();
  const failedRow = row({
    id: "b".repeat(32),
    state: "failed",
    reason: "archived",
  });
  let state: ScheduledSendsState = { status: "ready", schedules: [failedRow] };
  const listeners = new Set<() => void>();
  const set = (recovered: boolean) => {
    state = {
      ...state,
      schedules: [{ ...failedRow, ...(recovered ? { recovered } : {}) }],
    };
    for (const listener of listeners) listener();
  };
  // As the store does: marked handled while it saves, lifted on failure.
  const s = scheduler([], {
    snapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    scheduleAgain: vi.fn(async () => {
      act(() => set(true));
      await Promise.resolve();
      act(() => set(false));
      throw new Error("The community refused it.");
    }),
  });
  const notify = vi.fn();
  render(<Schedule scheduled={s} notify={notify} />);

  await openList(user, /^1 not sent · Review/);
  await user.click(screen.getByRole("button", { name: "Send now" }));
  await waitFor(() =>
    expect(notify).toHaveBeenCalledWith("The community refused it.", "error"),
  );
  expect(screen.getByText("see you Monday")).toBeInTheDocument();

  notify.mockClear();
  await rowAction(user, "Schedule again…");
  const picker = await screen.findByRole("dialog", { name: "Schedule again" });
  await user.click(within(picker).getByRole("button", { name: "Schedule" }));
  await waitFor(() =>
    expect(notify).toHaveBeenCalledWith("The community refused it.", "error"),
  );
  expect(screen.getByText("see you Monday")).toBeInTheDocument();
});
