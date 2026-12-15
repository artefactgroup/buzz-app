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
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { composerDOMFixture } from "./composer-testing";
import { writeView } from "../../shared/view-state";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { createNavigationController } from "../navigation/controller";
import { createMemoryHistory } from "../navigation/history";
import type { OpenTarget } from "../navigation/targets";
import { forwardBody } from "../relay/forwarded-message";
import type { ChannelSummary, ChannelMessage } from "../relay/contracts";
import type { OutboxRecovery, OutgoingEvent } from "../relay/outbox";
import type { RelaySession } from "../relay/session";
import { ForwardMessageProvider, useForwardMessage } from "./ForwardMessage";
import { MessageActionBar } from "./MessageActionBar";
import { MessageMarkdown } from "./MessageMarkdown";

const viewer = "a".repeat(64),
  recipient = "b".repeat(64),
  messageId = "c".repeat(64);
const scope = `https://relay.example:${viewer}`;
const destination = "11111111-1111-4111-8111-111111111111";
const sourceRow: ChannelMessage = {
  id: messageId,
  channelId: "alpha",
  authorId: viewer,
  createdAt: 1,
  content: "Source message",
  mentions: [],
  participants: [],
  attachments: [],
  reactions: [],
  replyCount: 0,
};
const sourceSnapshot = {
  id: messageId,
  channelId: "alpha",
  authorId: viewer,
  authorName: viewer.slice(0, 10),
  createdAt: 1,
  content: "Source message",
};
const stops: (() => void)[] = [];
// Toast actions sit on Sonner's swipeable card, which captures the pointer.
HTMLElement.prototype.setPointerCapture ??= () => {};
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.parentElement;
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        queueMicrotask(() =>
          this.callback(
            [
              {
                target,
                contentRect: {
                  width: 400,
                  height: target.getAttribute("role") === "listbox" ? 400 : 40,
                },
              } as ResizeObserverEntry,
            ],
            this as unknown as ResizeObserver,
          ),
        );
      }
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  for (const stop of stops.splice(0)) stop();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function Trigger() {
  const forward = useForwardMessage();
  return (
    <>
      <button
        type="button"
        onClick={() =>
          forward?.({ channelId: "alpha", id: messageId } as ChannelMessage)
        }
      >
        Forward source
      </button>
      <button
        type="button"
        onClick={() =>
          forward?.({
            channelId: "alpha",
            id: "f".repeat(64),
          } as ChannelMessage)
        }
      >
        Forward another
      </button>
    </>
  );
}
function pendingForward(note = "Saved note"): OutgoingEvent {
  return {
    event: {
      id: "9".repeat(64),
      kind: 9,
      tags: [["h", destination]],
      content: "",
    } as unknown as OutgoingEvent["event"],
    recovery: {
      key: "message:forward",
      value: JSON.stringify({
        source: { channelId: "alpha", forward: messageId },
        person: { pubkey: recipient, name: "Avery Chen" },
        note,
      }),
    },
    delivery: "unknown",
  };
}
composerDOMFixture();
const emptyEmoji = { status: "ready", entries: [] };
const emptyLibrary = { status: "ready", definitions: [], identities: [] };
function setup({
  saved = [] as OutgoingEvent[],
  nested = false,
  content = <Trigger />,
  unavailable = false,
  initialTarget = {
    version: 1,
    kind: "conversation",
    channelId: "alpha",
    scope: { viewer, communityOrigin: "https://relay.example" },
  } as OpenTarget,
}: {
  saved?: OutgoingEvent[];
  nested?: boolean;
  content?: ReactNode;
  /** The source message can't be read: deleted, or no longer the viewer's. */
  unavailable?: boolean;
  initialTarget?: OpenTarget;
} = {}) {
  const history = createMemoryHistory();
  const controller = createNavigationController(history);
  const navigation = controller.navigation;
  const complete = () => {
    const state = navigation.snapshot();
    if (state.status === "opening")
      controller.complete(state.attempt, { status: "opened" });
  };
  navigation.subscribe(complete);
  complete();
  void navigation.open(initialTarget);
  stops.push(controller.dispose);
  const channels = { status: "ready", channels: [] as ChannelSummary[] },
    profiles = new Map();
  const choices = {
    identities: [] as { pubkey: string; managed: boolean }[],
    // None is archived or being deleted.
    get selectable() {
      return this.identities;
    },
    archives: { status: "ready", archived: [] },
    pending: false,
  };
  const directMessages = {
    available: true,
    people: vi.fn<RelaySession["directMessages"]["people"]>(async () => ({
      people: [
        { pubkey: recipient, name: "Avery Chen" },
        { pubkey: "d".repeat(64), name: "Morgan Lee" },
      ],
      hasMore: false,
    })),
    open: vi.fn(async () => destination),
    delivered: vi.fn<RelaySession["directMessages"]["delivered"]>(
      async () => {},
    ),
  };
  let operations: readonly OutgoingEvent[] = saved;
  const listeners = new Set<() => void>();
  const publish = (next: readonly OutgoingEvent[]) => {
    operations = next;
    for (const listener of [...listeners]) listener();
  };
  const outbox = {
    ready: async () => {},
    snapshot: () => operations,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    acknowledge: vi.fn(async (id: string) =>
      publish(operations.filter((item) => item.event.id !== id)),
    ),
    supports: () => true,
  };
  const messages = {
    forwardProblem: vi.fn<RelaySession["messages"]["forwardProblem"]>(
      () => undefined,
    ),
    forward: vi.fn<RelaySession["messages"]["forward"]>(
      (channelId, _row, _name, note, recovery): string =>
        messages.send(
          channelId,
          forwardBody(sourceSnapshot, note),
          [],
          [],
          recovery,
        ),
    ),
    send: vi.fn<RelaySession["messages"]["send"]>(
      (channelId, content, _mentions, _attachments, recovery) => {
        const id = "e".repeat(64);
        publish([
          ...operations,
          {
            event: {
              id,
              kind: 9,
              tags: [["h", channelId]],
              content,
            } as unknown as OutgoingEvent["event"],
            recovery: recovery as OutboxRecovery,
            delivery: "sending",
          },
        ]);
        return id;
      },
    ),
  };
  const session = {
    viewer,
    scope,
    directMessages,
    messages,
    outbox,
    channels: {
      list: () => channels,
      subscribeList: () => () => {},
      describe: () => ({
        state: "found",
        name: "Source",
        private: true,
        hidden: false,
        archived: false,
        joined: true,
      }),
    },
    profiles: { snapshot: () => profiles, subscribe: () => () => {} },
    agentChoices: {
      snapshot: () => choices,
      subscribe: () => () => {},
      retain: () => () => {},
    },
    media: (url: string) => url,
    emoji: {
      snapshot: () => emptyEmoji,
      subscribe: () => () => {},
      ensure: async () => {},
    },
    agentLibrary: {
      snapshot: () => emptyLibrary,
      subscribe: () => () => {},
      refresh: async () => {},
    },
    thread: () => {
      const snapshot = unavailable
        ? { status: "ready", replies: [], canLoadMore: false }
        : {
            status: "ready",
            root: sourceRow,
            replies: [],
            target: sourceRow,
            targetStatus: "ready",
            canLoadMore: false,
          };
      return {
        snapshot: () => snapshot,
        subscribe: () => () => {},
        refresh: async () => {},
        dispose: () => {},
      };
    },
  } as unknown as RelaySession;
  render(
    <ToastProvider>
      <ForwardMessageProvider
        session={session}
        scope={scope}
        navigation={navigation}
        renderDialog
      >
        {nested ? (
          <ForwardMessageProvider
            session={session}
            scope={scope}
            navigation={navigation}
          >
            {content}
          </ForwardMessageProvider>
        ) : (
          content
        )}
      </ForwardMessageProvider>
    </ToastProvider>,
  );
  return {
    navigation,
    directMessages,
    messages,
    outbox,
    operations: () => operations,
    publish,
    choices,
    profiles,
    channels,
  };
}
async function choose(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Forward source" }));
  await screen.findByRole("dialog", { name: "Forward message" });
  await user.type(screen.getByRole("combobox"), "Avery");
  await user.click(await screen.findByRole("option", { name: /Avery Chen/ }));
}

it("keeps the verified name after choosing a forwarding recipient", async () => {
  const user = userEvent.setup();
  const { profiles } = setup();
  profiles.set(recipient, {
    name: "Editable name",
    verified: {
      displayName: "Verified recipient",
      username: "verified",
      issuerLabel: "Community",
      verifiedAt: 1,
      status: "checked",
      multipleIssuers: false,
    },
  });
  await user.click(screen.getByRole("button", { name: "Forward source" }));
  await user.type(screen.getByRole("combobox"), "Verified");
  await user.click(
    await screen.findByRole("option", { name: /Verified recipient/ }),
  );
  expect(
    screen.getByRole("button", { name: "Remove Verified recipient" }),
  ).toBeInTheDocument();
});

it("lets multiple people form a group destination", async () => {
  const user = userEvent.setup();
  const { directMessages } = setup();
  await choose(user);
  await user.type(screen.getByRole("combobox"), "Morgan");
  await user.click(await screen.findByRole("option", { name: /Morgan Lee/ }));
  await user.click(
    screen.getByRole("button", {
      name: "Forward to Avery Chen and Morgan Lee",
    }),
  );
  await waitFor(() =>
    expect(directMessages.open).toHaveBeenCalledWith(
      [recipient, "d".repeat(64)],
      expect.any(AbortSignal),
    ),
  );
});

it("forwards a snapshot and note through the chosen person's DM and retires the completed dialog", async () => {
  const user = userEvent.setup();
  const { navigation, directMessages, messages, outbox, operations } = setup();
  // An inline avatar must not reach the outbox's 64 KiB recovery budget.
  directMessages.people.mockResolvedValue({
    people: [
      {
        pubkey: recipient,
        name: "Avery Chen",
        picture: `data:image/png;base64,${"A".repeat(70_000)}`,
      },
    ],
    hasMore: false,
  });
  await choose(user);
  expect(
    screen.getByRole("combobox", { name: "Message recipients" }),
  ).not.toHaveAttribute("readonly");
  await user.type(
    screen.getByRole("textbox", { name: "Note (optional)" }),
    "Worth a look",
  );
  await user.click(
    screen.getByRole("button", { name: "Forward to Avery Chen" }),
  );
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Forward message" }),
    ).not.toBeInTheDocument(),
  );
  expect(directMessages.open).toHaveBeenCalledWith(
    [recipient],
    expect.any(AbortSignal),
  );
  expect(messages.send).toHaveBeenCalledWith(
    destination,
    forwardBody(sourceSnapshot, "Worth a look"),
    [],
    [],
    {
      key: "message:forward",
      value: JSON.stringify({
        source: { channelId: "alpha", forward: messageId },
        people: [{ pubkey: recipient, name: "Avery Chen" }],
        note: "Worth a look",
      }),
    },
  );
  expect(directMessages.delivered).toHaveBeenCalledWith(
    "e".repeat(64),
    destination,
    expect.any(AbortSignal),
  );
  expect(outbox.acknowledge).toHaveBeenCalledWith("e".repeat(64));
  expect(operations()).toEqual([]);
  act(() => navigation.back());
  act(() => navigation.forward());
  expect(
    screen.queryByRole("dialog", { name: "Forward message" }),
  ).not.toBeInTheDocument();
  expect(messages.send).toHaveBeenCalledTimes(1);
});

it("opens the forwarded message in the DM from the success notice, with the source behind it", async () => {
  const user = userEvent.setup();
  const { navigation } = setup();
  const source = navigation.snapshot().entry.target;
  await choose(user);
  await user.click(
    screen.getByRole("button", { name: "Forward to Avery Chen" }),
  );
  await screen.findByText("Message forwarded to Avery Chen");
  // Forwarding leaves you where you were; the notice is the way on.
  expect(navigation.snapshot().entry.target).toEqual(source);
  await user.click(screen.getByRole("button", { name: "Open Avery Chen" }));
  await waitFor(() =>
    expect(navigation.snapshot().entry.target).toEqual({
      version: 1,
      kind: "conversation",
      scope: { viewer, communityOrigin: "https://relay.example" },
      channelId: destination,
      messageId: "e".repeat(64),
    }),
  );
  await waitFor(() =>
    expect(
      screen.queryByText("Message forwarded to Avery Chen"),
    ).not.toBeInTheDocument(),
  );
  act(() => navigation.back());
  expect(navigation.snapshot().entry.target).toEqual(source);
});

it.each([
  ["Enter", "{Enter}"],
  ["Space", " "],
])(
  "reaches the success notice's link by Tab and opens the DM with %s",
  async (_key, press) => {
    const user = userEvent.setup();
    const { navigation } = setup();
    const source = navigation.snapshot().entry.target;
    await choose(user);
    await user.click(
      screen.getByRole("button", { name: "Forward to Avery Chen" }),
    );
    const link = await screen.findByRole("button", {
      name: "Open Avery Chen",
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Forward message" }),
      ).not.toBeInTheDocument(),
    );
    // F6 is Sonner's hotkey for the stack; user-event has no F6 key code.
    fireEvent.keyDown(document.body, { key: "F6", code: "F6" });
    expect(link.closest("[data-sonner-toaster]")).toHaveFocus();
    await user.tab();
    await user.tab();
    expect(link).toHaveFocus();
    await user.keyboard(press);
    await waitFor(() =>
      expect(navigation.snapshot().entry.target).toMatchObject({
        kind: "conversation",
        channelId: destination,
        messageId: "e".repeat(64),
      }),
    );
    act(() => navigation.back());
    expect(navigation.snapshot().entry.target).toEqual(source);
  },
);

it("preserves the selection and note across Back/Forward; Cancel retires the visit", async () => {
  const user = userEvent.setup();
  const { navigation, messages } = setup();
  await choose(user);
  await user.type(
    screen.getByRole("textbox", { name: "Note (optional)" }),
    "Keep this draft",
  );
  act(() => navigation.back());
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Forward message" }),
    ).not.toBeInTheDocument(),
  );
  act(() => navigation.forward());
  expect(
    await screen.findByRole("textbox", { name: "Note (optional)" }),
  ).toHaveValue("Keep this draft");
  expect(
    screen.getByRole("button", { name: "Remove Avery Chen" }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  act(() => navigation.back());
  act(() => navigation.forward());
  expect(
    screen.queryByRole("dialog", { name: "Forward message" }),
  ).not.toBeInTheDocument();
  expect(messages.send).not.toHaveBeenCalled();
});

it("keeps an uncertain send locked and retries its exact event without another DM open or send", async () => {
  const user = userEvent.setup();
  const { navigation, directMessages, messages } = setup();
  directMessages.delivered.mockRejectedValueOnce(
    new Error("Delivery could not be confirmed"),
  );
  directMessages.people.mockResolvedValue({
    people: [
      {
        pubkey: recipient,
        name: "Avery Chen",
        picture: "https://media.example/avery.png",
      },
    ],
    hasMore: false,
  });
  await choose(user);
  await user.click(
    screen.getByRole("button", { name: "Forward to Avery Chen" }),
  );
  const retry = await screen.findByRole("button", { name: "Retry forward" });
  // The saved operation is trimmed; the open dialog keeps the picked avatar.
  expect(
    screen
      .getByRole("dialog", { name: "Forward message" })
      .querySelector('img[src="https://media.example/avery.png"]'),
  ).not.toBeNull();
  expect(
    screen.getByRole("textbox", { name: "Note (optional)" }),
  ).toHaveAttribute("aria-disabled", "true");
  expect(retry).toBeEnabled();
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await user.click(screen.getByRole("button", { name: "Forward another" }));
  expect(navigation.snapshot().entry.target).not.toHaveProperty("forward");
  await user.click(screen.getByRole("button", { name: "Forward source" }));
  await user.click(
    await screen.findByRole("button", { name: "Retry forward" }),
  );
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Forward message" }),
    ).not.toBeInTheDocument(),
  );
  expect(directMessages.open).toHaveBeenCalledTimes(1);
  expect(messages.send).toHaveBeenCalledTimes(1);
  expect(directMessages.delivered).toHaveBeenCalledTimes(2);
  expect(messages.send.mock.calls[0]?.[1]).toBe(
    forwardBody(sourceSnapshot, ""),
  );
});

it("restores a saved forward after reload and confirms its exact event instead of sending again", async () => {
  const user = userEvent.setup();
  const { navigation, directMessages, messages, outbox, operations } = setup({
    saved: [pendingForward()],
  });
  await user.click(screen.getByRole("button", { name: "Forward source" }));
  const retry = await screen.findByRole("button", { name: "Retry forward" });
  expect(
    screen.getByRole("button", { name: "Remove Avery Chen" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Note (optional)" })).toHaveValue(
    "Saved note",
  );
  expect(
    screen.getByRole("textbox", { name: "Note (optional)" }),
  ).toHaveAttribute("aria-disabled", "true");
  await user.click(retry);
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Forward message" }),
    ).not.toBeInTheDocument(),
  );
  expect(directMessages.open).not.toHaveBeenCalled();
  expect(messages.send).not.toHaveBeenCalled();
  expect(directMessages.delivered).toHaveBeenCalledWith(
    "9".repeat(64),
    destination,
    expect.any(AbortSignal),
  );
  expect(outbox.acknowledge).toHaveBeenCalledWith("9".repeat(64));
  expect(operations()).toEqual([]);
  // The notice names the recovery payload's person and opens its h-tag DM.
  await user.click(
    await screen.findByRole("button", { name: "Open Avery Chen" }),
  );
  await waitFor(() =>
    expect(navigation.snapshot().entry.target).toMatchObject({
      channelId: destination,
      messageId: "9".repeat(64),
    }),
  );
});

it("names and opens the saved forward's DM when the outbox loads it after another person is picked", async () => {
  const user = userEvent.setup();
  const { navigation, directMessages, messages, outbox, publish } = setup();
  directMessages.open.mockResolvedValueOnce(
    "22222222-2222-4222-8222-222222222222",
  );
  // The outbox finishes loading mid-submit with a forward to Avery pending.
  outbox.ready = async () => publish([pendingForward()]);
  await user.click(screen.getByRole("button", { name: "Forward source" }));
  await user.type(screen.getByRole("combobox"), "Morgan");
  await user.click(await screen.findByRole("option", { name: /Morgan Lee/ }));
  await user.click(
    screen.getByRole("button", { name: "Forward to Morgan Lee" }),
  );
  await screen.findByText("Message forwarded to Avery Chen");
  await user.click(screen.getByRole("button", { name: "Open Avery Chen" }));
  await waitFor(() =>
    expect(navigation.snapshot().entry.target).toMatchObject({
      channelId: destination,
      messageId: "9".repeat(64),
    }),
  );
  expect(messages.send).not.toHaveBeenCalled();
});

it("blocks another forward while a saved one is pending and offers to review it", async () => {
  const user = userEvent.setup();
  const { navigation, messages } = setup({ saved: [pendingForward()] });
  await user.click(screen.getByRole("button", { name: "Forward another" }));
  expect(navigation.snapshot().entry.target).not.toHaveProperty("forward");
  await user.click(
    await screen.findByRole("button", { name: "Review pending forward" }),
  );
  expect(navigation.snapshot().entry.target).toMatchObject({
    channelId: "alpha",
    forward: messageId,
  });
  expect(
    await screen.findByRole("button", { name: "Retry forward" }),
  ).toBeEnabled();
  expect(messages.send).not.toHaveBeenCalled();
});

it("routes a hosted conversation's forwards through the dialog owner's pending guard", async () => {
  const user = userEvent.setup();
  const { navigation, directMessages, messages } = setup({ nested: true });
  directMessages.delivered.mockRejectedValueOnce(
    new Error("Delivery could not be confirmed"),
  );
  await choose(user);
  await user.click(
    screen.getByRole("button", { name: "Forward to Avery Chen" }),
  );
  await screen.findByRole("button", { name: "Retry forward" });
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await user.click(screen.getByRole("button", { name: "Forward another" }));
  expect(navigation.snapshot().entry.target).not.toHaveProperty("forward");
  await user.click(
    await screen.findByRole("button", { name: "Review pending forward" }),
  );
  await user.click(
    await screen.findByRole("button", { name: "Retry forward" }),
  );
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Forward message" }),
    ).not.toBeInTheDocument(),
  );
  expect(messages.send).toHaveBeenCalledTimes(1);
});

it("retains an editable draft when opening the DM fails", async () => {
  const user = userEvent.setup();
  const { directMessages, messages } = setup();
  directMessages.open.mockRejectedValueOnce(
    new Error("Connection unavailable"),
  );
  await choose(user);
  const note = screen.getByRole("textbox", { name: "Note (optional)" });
  await user.type(note, "Try again");
  await user.click(
    screen.getByRole("button", { name: "Forward to Avery Chen" }),
  );
  await screen.findByRole("alert");
  // The error notice reports the failure; there is no sent message to open.
  await screen.findByRole("button", { name: "Dismiss notification" });
  expect(
    screen.queryByRole("button", { name: /^Open Avery/ }),
  ).not.toBeInTheDocument();
  expect(note).toBeEnabled();
  expect(note).toHaveValue("Try again");
  expect(messages.send).not.toHaveBeenCalled();
  await user.click(
    screen.getByRole("button", { name: "Forward to Avery Chen" }),
  );
  await waitFor(() => expect(messages.send).toHaveBeenCalledTimes(1));
});

it("keeps pending work through passive Back and completes without replay on Forward", async () => {
  const user = userEvent.setup();
  const { navigation, directMessages, messages } = setup();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  directMessages.delivered.mockImplementationOnce(() => gate);
  try {
    await choose(user);
    await user.click(
      screen.getByRole("button", { name: "Forward to Avery Chen" }),
    );
    await waitFor(() =>
      expect(directMessages.delivered).toHaveBeenCalledTimes(1),
    );
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(
      screen.getByRole("textbox", { name: "Note (optional)" }),
    ).toHaveAttribute("aria-disabled", "true");
    act(() => navigation.back());
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Forward message" }),
      ).not.toBeInTheDocument(),
    );
    const signal = directMessages.delivered.mock.calls[0]?.[2];
    await user.click(screen.getByRole("button", { name: "Forward another" }));
    expect(signal?.aborted).toBe(false);
    expect(navigation.snapshot().entry.target).not.toHaveProperty("forward");
  } finally {
    await act(async () => release());
  }
  await screen.findByText("Message forwarded to Avery Chen");
  act(() => navigation.forward());
  expect(
    screen.queryByRole("dialog", { name: "Forward message" }),
  ).not.toBeInTheDocument();
  expect(messages.send).toHaveBeenCalledTimes(1);
});

it("tags the note's mentions on the forward, naming outsiders as references", async () => {
  const user = userEvent.setup();
  const { messages } = setup();
  const morgan = "d".repeat(64);
  // The note keeps its draft under the dialog's own key.
  const id = "00000000-0000-4000-8000-000000000000";
  vi.spyOn(crypto, "randomUUID").mockReturnValue(id);
  writeView(scope, `message:forward-note:${id}`, {
    text: "@Avery Chen and @Morgan Lee",
    recipients: [
      { pubkey: recipient, name: "Avery Chen", start: 0, end: 11 },
      { pubkey: morgan, name: "Morgan Lee", start: 16, end: 27 },
    ],
  });
  await choose(user);
  await waitFor(() =>
    expect(
      screen.getByRole("textbox", { name: "Note (optional)" }),
    ).toHaveTextContent("@Avery Chen and @Morgan Lee"),
  );
  await user.click(
    screen.getByRole("button", { name: "Forward to Avery Chen" }),
  );
  await waitFor(() => expect(messages.forward).toHaveBeenCalledOnce());
  expect(messages.forward.mock.calls[0]?.[5]).toEqual({
    mentions: [recipient],
    references: [morgan],
  });
});
it("tags a channel's members from the note, naming outsiders as references", async () => {
  const user = userEvent.setup();
  const { channels, messages } = setup();
  const morgan = "d".repeat(64);
  channels.channels.push({
    id: destination,
    name: "design",
    channelType: "stream",
    members: [viewer, recipient],
  } as ChannelSummary);
  const id = "00000000-0000-4000-8000-000000000001";
  vi.spyOn(crypto, "randomUUID").mockReturnValue(id);
  writeView(scope, `message:forward-note:${id}`, {
    text: "@Avery Chen and @Morgan Lee",
    recipients: [
      { pubkey: recipient, name: "Avery Chen", start: 0, end: 11 },
      { pubkey: morgan, name: "Morgan Lee", start: 16, end: 27 },
    ],
  });
  await user.click(screen.getByRole("button", { name: "Forward source" }));
  await user.type(
    screen.getByRole("combobox", { name: "Message recipients" }),
    "#",
  );
  await user.click(await screen.findByRole("option", { name: /design/ }));
  await user.click(screen.getByRole("button", { name: "Forward to #design" }));
  await waitFor(() => expect(messages.forward).toHaveBeenCalledOnce());
  expect(messages.forward.mock.calls[0]?.[5]).toEqual({
    mentions: [recipient],
    references: [morgan],
  });
});
it("keeps the quoted snapshot renderable when the note holds a code block", async () => {
  const user = userEvent.setup();
  const { messages } = setup();
  await choose(user);
  // The note is a composer: a fence starts a code block, closed on send.
  await user.type(
    screen.getByRole("textbox", { name: "Note (optional)" }),
    "```{Shift>}{Enter}{/Shift}Please check this",
  );
  await user.click(
    screen.getByRole("button", { name: "Forward to Avery Chen" }),
  );
  await waitFor(() => expect(messages.send).toHaveBeenCalledTimes(1));
  render(
    <MessageMarkdown
      row={{
        id: "e".repeat(64),
        channelId: destination,
        authorId: viewer,
        content: messages.send.mock.calls[0]?.[1] ?? "",
        createdAt: 1,
        mentions: [],
        participants: [],
        attachments: [],
        reactions: [],
        replyCount: 0,
      }}
      media={() => undefined}
      onOpenLink={() => true}
    />,
  );
  expect(document.querySelector("blockquote")).toHaveTextContent(
    "Source message",
  );
  expect(screen.getByText(/Please check this/)).toBeVisible();
});

it.each([true, false])(
  "rechecks current DM eligibility after preparation with selected agent metadata=%s",
  async (selectedAgent) => {
    const user = userEvent.setup();
    const { directMessages, messages, choices, profiles } = setup();
    // Owned, but run by another machine's app.
    choices.identities = [{ pubkey: recipient, managed: false }];
    directMessages.people.mockResolvedValue({
      people: [
        {
          pubkey: recipient,
          name: "Avery Chen",
          ...(selectedAgent ? { isAgent: true } : {}),
        },
      ],
      hasMore: false,
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    directMessages.open.mockImplementationOnce(async () => {
      await gate;
      return destination;
    });
    try {
      await choose(user);
      await user.click(
        screen.getByRole("button", { name: "Forward to Avery Chen" }),
      );
      await waitFor(() => expect(directMessages.open).toHaveBeenCalledOnce());
      choices.identities = [];
      if (!selectedAgent)
        profiles.set(recipient, { name: "Avery Chen", isAgent: true });
    } finally {
      await act(async () => release());
    }
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "no longer available for direct messages",
    );
    expect(messages.send).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
  },
);

it("refuses at submit someone whose Delete started after preparation, without agent flags", async () => {
  const user = userEvent.setup();
  const { directMessages, messages, choices } = setup();
  directMessages.people.mockResolvedValue({
    people: [{ pubkey: recipient, name: "Avery Chen" }],
    hasMore: false,
  });
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  directMessages.open.mockImplementationOnce(async () => {
    await gate;
    return destination;
  });
  try {
    await choose(user);
    await user.click(
      screen.getByRole("button", { name: "Forward to Avery Chen" }),
    );
    await waitFor(() => expect(directMessages.open).toHaveBeenCalledOnce());
    choices.identities = [
      { pubkey: recipient, managed: true, deleting: true } as {
        pubkey: string;
        managed: boolean;
      },
    ];
  } finally {
    await act(async () => release());
  }
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "no longer available for direct messages",
  );
  expect(messages.send).not.toHaveBeenCalled();
});

it("closes the people list on Escape, then the dialog, retiring its visit", async () => {
  const user = userEvent.setup();
  const { navigation } = setup();
  await user.click(screen.getByRole("button", { name: "Forward source" }));
  const dialog = await screen.findByRole("dialog", { name: "Forward message" });
  await waitFor(() => expect(screen.getByRole("combobox")).toHaveFocus());
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  await user.type(screen.getByRole("combobox"), "Avery");
  await screen.findByRole("listbox", { name: "People" });
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(
      screen.queryByRole("listbox", { name: "People" }),
    ).not.toBeInTheDocument(),
  );
  expect(dialog).toBeInTheDocument();
  expect(navigation.snapshot().entry.target).toHaveProperty(
    "forward",
    messageId,
  );
  expect(
    screen.getByRole("combobox", { name: "Message recipients" }),
  ).toHaveFocus();
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Forward message" }),
    ).not.toBeInTheDocument(),
  );
  expect(navigation.snapshot().entry.target).not.toHaveProperty("forward");
  act(() => navigation.back());
  act(() => navigation.forward());
  expect(
    screen.queryByRole("dialog", { name: "Forward message" }),
  ).not.toBeInTheDocument();
});

function MenuForward({ children }: { children?: ReactElement }) {
  const forward = useForwardMessage();
  return (
    <MessageActionBar
      copyText={() => "Message"}
      link={`buzz://message?channel=alpha&id=${messageId}`}
      onForward={() =>
        forward?.({ channelId: "alpha", id: messageId } as ChannelMessage)
      }
    >
      {children}
    </MessageActionBar>
  );
}
async function chooseForward(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    await screen.findByRole("menuitem", { name: "Forward message" }),
  );
  await screen.findByRole("dialog", { name: "Forward message" });
}
async function cancelForward(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Forward message" }),
    ).not.toBeInTheDocument(),
  );
}

it.each(["Cancel", "Escape"])(
  "returns focus to More message actions when Forward from its keyboard-opened menu is dismissed with %s",
  async (dismissal) => {
    const user = userEvent.setup();
    setup({ content: <MenuForward /> });
    const more = screen.getByRole("button", { name: "More message actions" });
    more.focus();
    await user.keyboard("{Enter}");
    const item = await screen.findByRole("menuitem", {
      name: "Forward message",
    });
    await user.keyboard("{Home}");
    expect(item).toHaveFocus();
    await user.keyboard("{Enter}");
    await screen.findByRole("dialog", { name: "Forward message" });
    // The item Forward started from left with the menu.
    expect(item).not.toBeInTheDocument();
    if (dismissal === "Cancel") await cancelForward(user);
    else {
      await waitFor(() => expect(screen.getByRole("combobox")).toHaveFocus());
      await user.keyboard("{Escape}");
      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: "Forward message" }),
        ).not.toBeInTheDocument(),
      );
    }
    await waitFor(() => expect(more).toHaveFocus());
  },
);

it("returns focus to More message actions, not an earlier control, when a press opened its menu without focusing it", async () => {
  const user = userEvent.setup();
  setup({
    content: (
      <>
        <MenuRoot>
          <MenuTrigger render={<button type="button">Elsewhere</button>} />
          <MenuPopup>
            <MenuItem>Unrelated action</MenuItem>
          </MenuPopup>
        </MenuRoot>
        <MenuForward />
      </>
    ),
  });
  const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
  await user.click(elsewhere);
  await screen.findByRole("menu");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  await waitFor(() => expect(elsewhere).toHaveFocus());
  // WebKit opens the menu on press without focusing its button.
  const more = screen.getByRole("button", { name: "More message actions" });
  fireEvent.pointerDown(more, { pointerType: "mouse", button: 0 });
  fireEvent.mouseDown(more, { button: 0, detail: 1 });
  await chooseForward(user);
  await cancelForward(user);
  await waitFor(() => expect(more).toHaveFocus());
});

it.each([
  ["right-click", "First"],
  ["Shift+F10", "Second"],
])(
  "returns focus to the context menu's own target when Forward from a %s menu is cancelled",
  async (opening, target) => {
    const user = userEvent.setup();
    setup({
      content: (
        <MenuForward>
          <div data-testid="row">
            <button type="button">First</button>
            <button type="button">Second</button>
          </div>
        </MenuForward>
      ),
    });
    if (opening === "right-click") {
      fireEvent.contextMenu(screen.getByTestId("row"), {
        clientX: 20,
        clientY: 20,
        button: 2,
      });
      await chooseForward(user);
    } else {
      screen.getByRole("button", { name: "Second" }).focus();
      await user.keyboard("{Shift>}{F10}{/Shift}");
      const item = await screen.findByRole("menuitem", {
        name: "Forward message",
      });
      const menu = screen.getByRole("menu");
      await waitFor(() =>
        expect(menu.contains(document.activeElement)).toBe(true),
      );
      await user.keyboard("{Home}");
      expect(item).toHaveFocus();
      await user.keyboard("{Enter}");
      await screen.findByRole("dialog", { name: "Forward message" });
    }
    await cancelForward(user);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: target })).toHaveFocus(),
    );
  },
);

it("offers only writable channels and forwards there without opening a DM", async () => {
  const user = userEvent.setup();
  const { channels, directMessages, messages } = setup();
  const channel = {
    id: destination,
    name: "design",
    channelType: "stream",
    private: true,
    // A large roster must not reach the outbox's 64 KiB recovery budget.
    members: Array.from({ length: 1200 }, (_, index) =>
      index.toString(16).padStart(64, "0"),
    ),
  } as ChannelSummary;
  channels.channels.push(
    channel,
    { ...channel, id: "archived", name: "archived", archived: true },
    { ...channel, id: "guest", name: "guest", readOnly: true },
  );
  await user.click(screen.getByRole("button", { name: "Forward source" }));
  expect(
    screen.queryByRole("option", { name: /archived/ }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("option", { name: /guest/ }),
  ).not.toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole("combobox")).toHaveFocus());
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  await user.type(
    screen.getByRole("combobox", { name: "Message recipients" }),
    "#",
  );
  expect(
    screen.queryByRole("option", { name: /Avery Chen/ }),
  ).not.toBeInTheDocument();
  await user.click(await screen.findByRole("option", { name: /design/ }));
  const submit = screen.getByRole("button", { name: "Forward to #design" });
  expect(submit).toHaveAccessibleDescription(
    /Everyone in #design will be able to read/,
  );
  await user.click(submit);
  await waitFor(() => expect(messages.forward).toHaveBeenCalledOnce());
  expect(messages.forward.mock.calls[0]?.[0]).toBe(destination);
  expect(
    JSON.parse(messages.forward.mock.calls[0]?.[4]?.value ?? "").channel,
  ).toEqual({ id: destination, name: "design", private: true });
  expect(directMessages.open).not.toHaveBeenCalled();
  await screen.findByText("Message forwarded to #design");
});
it("offers group DMs and Solo chats by their labels, never a 1:1 DM", async () => {
  const user = userEvent.setup();
  const { channels, directMessages, messages, profiles } = setup();
  const [blake, casey] = ["b".repeat(64), "c".repeat(64)];
  profiles.set(blake, { name: "Blake" });
  profiles.set(casey, { name: "Casey" });
  channels.channels.push(
    {
      id: destination,
      name: "dm-group",
      channelType: "dm",
      participants: [casey, blake],
    } as ChannelSummary,
    {
      id: "one-to-one",
      name: "dm-one",
      channelType: "dm",
      participants: [blake],
    } as ChannelSummary,
    { id: "solo", name: "Planning", channelType: "solo" } as ChannelSummary,
  );
  await user.click(screen.getByRole("button", { name: "Forward source" }));
  const field = screen.getByRole("combobox", { name: "Message recipients" });
  await user.type(field, "Plan");
  expect(
    await screen.findByRole("option", { name: "Planning, solo chat" }),
  ).toBeVisible();
  await user.clear(field);
  await user.type(field, "Blake");
  await user.click(
    await screen.findByRole("option", { name: "Blake, Casey, group DM" }),
  );
  expect(screen.queryByRole("option", { name: /dm-one/ })).toBeNull();
  await user.click(
    screen.getByRole("button", { name: "Forward to Blake, Casey" }),
  );
  await waitFor(() => expect(messages.forward).toHaveBeenCalledOnce());
  expect(messages.forward.mock.calls[0]?.[0]).toBe(destination);
  expect(
    JSON.parse(messages.forward.mock.calls[0]?.[4]?.value ?? "").channel,
  ).toEqual({
    id: destination,
    name: "Blake, Casey",
    private: true,
    kind: "dm",
  });
  expect(directMessages.open).not.toHaveBeenCalled();
  await screen.findByText("Message forwarded to Blake, Casey");
});
it("retains the source and note when a forward exceeds the payload budget", async () => {
  const user = userEvent.setup();
  const { messages } = setup();
  messages.forward.mockImplementationOnce(() => {
    throw new Error(
      "This message is too long to forward. Copy its link instead.",
    );
  });
  await choose(user);
  await user.type(
    screen.getByRole("textbox", { name: "Note (optional)" }),
    "Keep me",
  );
  await user.click(
    screen.getByRole("button", { name: "Forward to Avery Chen" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This message is too long to forward. Copy its link instead.",
  );
  expect(screen.getByRole("textbox", { name: "Note (optional)" })).toHaveValue(
    "Keep me",
  );
  expect(screen.getByRole("dialog", { name: "Forward message" })).toBeVisible();
  expect(messages.send).not.toHaveBeenCalled();
});

it("shows a forwarding problem before submission and offers a working Copy link", async () => {
  const user = userEvent.setup();
  const { messages } = setup();
  messages.forwardProblem.mockReturnValue(
    "This message is too long to forward. Copy its link instead.",
  );
  await choose(user);
  expect(
    screen.getByRole("button", { name: "Forward to Avery Chen" }),
  ).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent("too long");
  // Nothing can be pasted to forward it, so no instruction says so.
  expect(screen.queryByText(pasteHint)).toBeNull();
  const copy = screen.getByRole("button", { name: "Copy link" });
  expect(copy).toHaveTextContent(/^Copy link$/);
  vi.useFakeTimers();
  await act(async () => fireEvent.click(copy));
  expect(messages.forward).not.toHaveBeenCalled();
  // The button shows the copy under the name it always has.
  expect(copy).toHaveTextContent(/^Copied$/);
  expect(copy.querySelector(".tabler-icon-check")).not.toBeNull();
  expect(copy).toHaveAccessibleName("Copy link");
  expect(copyStatus()).toBe("Copied");
  act(() => vi.advanceTimersByTime(1499));
  expect(copy).toHaveTextContent(/^Copied$/);
  // The clock a toast mounts on has run: the button and its status are all.
  expect(screen.getAllByText(/copied/i)).toHaveLength(2);
  expect(document.querySelector("[data-sonner-toast]")).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(copy).toHaveTextContent(/^Copy link$/);
  expect(copyStatus()).toBe("");
  // Reading the clipboard back takes the real clock.
  vi.useRealTimers();
  expect(await navigator.clipboard.readText()).toBe(
    `https://relay.example/open/message?channel=alpha&id=${messageId}`,
  );
});

const pasteHint = "Paste the copy in any message box to forward it.";
/** Everything the dialog's copy statuses say. Each copy button shown has one,
 * and only the one pressed speaks. */
const copyStatus = () =>
  within(screen.getByRole("dialog", { name: "Forward message" }))
    .getAllByRole("status")
    .map((status) => status.textContent)
    .join("");
/** A clipboard that takes the rich copy Copy as forward writes. */
function richClipboard(write: () => Promise<void>) {
  vi.stubGlobal(
    "ClipboardItem",
    class {
      constructor(readonly items: Record<string, Blob>) {}
    },
  );
  vi.spyOn(navigator, "clipboard", "get").mockReturnValue({
    write,
  } as unknown as Clipboard);
}

it("shows a copied forward in the Copy as forward button, beside the standing paste instruction, with no toast", async () => {
  const user = userEvent.setup();
  setup();
  await choose(user);
  const write = vi.fn(async () => {});
  richClipboard(write);
  const copy = screen.getByRole("button", { name: "Copy as forward" });
  // The instruction is there before any copy, and describes the button.
  expect(screen.getByText(pasteHint)).toBeVisible();
  expect(copy).toHaveAccessibleDescription(pasteHint);
  expect(copy).toHaveTextContent(/^Copy as forward$/);
  vi.useFakeTimers();
  await act(async () => fireEvent.click(copy));
  expect(write).toHaveBeenCalledOnce();
  expect(copy).toHaveTextContent(/^Copied$/);
  expect(copy.querySelector(".tabler-icon-check")).not.toBeNull();
  expect(copy).toHaveAccessibleName("Copy as forward");
  expect(copyStatus()).toBe("Copied");

  act(() => vi.advanceTimersByTime(1499));
  expect(copy).toHaveTextContent(/^Copied$/);
  // The clock a toast mounts on has run: the button and its status are all.
  expect(screen.getAllByText(/copied/i)).toHaveLength(2);
  expect(document.querySelector("[data-sonner-toast]")).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(copy).toHaveTextContent(/^Copy as forward$/);
  expect(copy.querySelector("svg")).toBeNull();
  expect(copyStatus()).toBe("");
  expect(screen.getByText(pasteHint)).toBeVisible();
});

it("gives no paste instruction while Copy as forward has no message to copy", async () => {
  const user = userEvent.setup();
  setup({ unavailable: true });
  await user.click(screen.getByRole("button", { name: "Forward source" }));
  const dialog = await screen.findByRole("dialog", { name: "Forward message" });
  expect(
    await within(dialog).findByText(/^Couldn’t load this message\./),
  ).toBeVisible();
  const copy = screen.getByRole("button", { name: "Copy as forward" });
  expect(copy).toBeDisabled();
  // An instruction would point at a button that cannot be pressed.
  expect(screen.queryByText(pasteHint)).toBeNull();
  expect(copy).not.toHaveAccessibleDescription();
});

it("reports a refused Copy as forward in a toast, and leaves the button's label alone", async () => {
  const user = userEvent.setup();
  setup();
  await choose(user);
  richClipboard(
    vi.fn(async () => {
      throw new DOMException("denied", "NotAllowedError");
    }),
  );
  const copy = screen.getByRole("button", { name: "Copy as forward" });
  await user.click(copy);
  const refusal = await screen.findByText(
    "Couldn't copy. Try again, or use Forward.",
  );
  expect(refusal.closest(".buzz-toast")).not.toBeNull();
  expect(copy).toHaveTextContent(/^Copy as forward$/);
  expect(copyStatus()).toBe("");
});

it("forwards in place on a non-conversation page without leaving it, and retires on Cancel or send", async () => {
  const user = userEvent.setup();
  const pageTarget = {
    version: 1 as const,
    kind: "page" as const,
    pluginId: "buzz.inbox",
    pageId: "inbox",
  };
  const { navigation, messages } = setup({ initialTarget: pageTarget });
  await user.click(screen.getByRole("button", { name: "Forward source" }));
  await screen.findByRole("dialog", { name: "Forward message" });
  expect(navigation.snapshot().entry.target).toEqual(pageTarget);

  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Forward message" }),
    ).not.toBeInTheDocument(),
  );
  expect(navigation.snapshot().entry.target).toEqual(pageTarget);

  await choose(user);
  expect(navigation.snapshot().entry.target).toEqual(pageTarget);
  await user.click(
    screen.getByRole("button", { name: "Forward to Avery Chen" }),
  );
  await screen.findByText("Message forwarded to Avery Chen");
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Forward message" }),
    ).not.toBeInTheDocument(),
  );
  expect(navigation.snapshot().entry.target).toEqual(pageTarget);
  expect(messages.send).toHaveBeenCalledTimes(1);

  await user.click(screen.getByRole("button", { name: "Open Avery Chen" }));
  await waitFor(() =>
    expect(navigation.snapshot().entry.target).toEqual({
      version: 1,
      kind: "conversation",
      scope: { viewer, communityOrigin: "https://relay.example" },
      channelId: destination,
      messageId: "e".repeat(64),
    }),
  );
  act(() => navigation.back());
  expect(navigation.snapshot().entry.target).toEqual(pageTarget);
});

it("hides a local forward dialog when navigating to a different page visit", async () => {
  const user = userEvent.setup();
  const pageTarget = {
    version: 1 as const,
    kind: "page" as const,
    pluginId: "buzz.inbox",
    pageId: "inbox",
  };
  const { navigation } = setup({ initialTarget: pageTarget });
  await user.click(screen.getByRole("button", { name: "Forward source" }));
  await screen.findByRole("dialog", { name: "Forward message" });

  act(() => {
    void navigation.open({
      version: 1,
      kind: "page",
      pluginId: "buzz.inbox",
      pageId: "inbox",
      route: { version: 1, params: { activity: "mentions" } },
    });
  });
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Forward message" }),
    ).not.toBeInTheDocument(),
  );
});

it("preserves an outer non-dialog forward handler when nested without navigation", async () => {
  const user = userEvent.setup();
  const history = createMemoryHistory();
  const controller = createNavigationController(history);
  const navigation = controller.navigation;
  stops.push(controller.dispose);
  const session = {
    viewer,
    directMessages: { available: true },
  } as unknown as RelaySession;
  render(
    <ForwardMessageProvider
      session={session}
      scope={scope}
      navigation={navigation}
    >
      <ForwardMessageProvider
        session={session}
        scope={scope}
        navigation={undefined}
      >
        <Trigger />
      </ForwardMessageProvider>
    </ForwardMessageProvider>,
  );
  await user.click(screen.getByRole("button", { name: "Forward source" }));
  expect(navigation.snapshot().entry.target).toMatchObject({
    kind: "conversation",
    channelId: "alpha",
    forward: messageId,
  });
});
