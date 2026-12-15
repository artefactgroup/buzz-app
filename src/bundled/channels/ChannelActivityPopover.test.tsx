// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { StrictMode } from "react";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import {
  ChannelActivityPopover,
  ChannelActivityPopoverHost,
} from "./ChannelActivityPopover";
import { stepConversation } from "./conversation-rows";
import { Button } from "../../shared/design-system/ui/Button";
import { ChannelSidebarRows } from "../../features/channel-navigation/ChannelSidebarRows";
import type { RelaySession } from "../../features/relay/session";
import type {
  MentionActivityItem,
  ThreadActivityItem,
  ThreadActivitySnapshot,
} from "../../features/relay/unread";
import { createInboxFeed } from "../../features/relay/inbox-feed";
import type { InboxFeedSnapshot } from "../../features/relay/inbox-feed";
import type { ChannelQueries } from "../../features/relay/contracts";
import type { RelayEvent } from "../../features/relay/events";

afterEach(cleanup);

const settled: InboxFeedSnapshot = { status: "ready", incomplete: [] };
// No message's edits or deletions are still being checked.
const settledFeed = { snapshot: () => settled, subscribe: () => () => {} };

test("closes activity while its row exits and does not reopen on re-entry", async () => {
  const user = userEvent.setup();
  const snapshot: ThreadActivitySnapshot = {
    channelId: "studio",
    items: [],
    coverage: "observed",
    freshness: "observed",
  };
  const session = {
    unread: {
      activity: () => snapshot,
      inbox: () => ({
        status: "ready" as const,
        items: [],
        freshness: "unknown" as const,
      }),
      subscribeInbox: () => () => {},
      subscribeActivity: () => () => {},
    },
    agentActivity: {
      snapshot: () => ({ records: [], turns: [], typing: [] }),
      subscribe: () => () => {},
    },
    media: (url: string) => url,
  } as unknown as RelaySession;
  const view = (present: boolean) => (
    <ChannelSidebarRows open>
      {present
        ? [
            <ChannelActivityPopover
              key="studio"
              session={session}
              channelId="studio"
              channelName="Studio"
              trigger={<Button>Activity</Button>}
              agents={["a".repeat(64)]}
              onOpenThread={vi.fn()}
              onOpenMention={vi.fn()}
            />,
          ]
        : []}
    </ChannelSidebarRows>
  );
  const mounted = render(view(true));
  const trigger = screen.getByRole("button", { name: "Activity" });
  trigger.focus();
  await user.keyboard("{Enter}");
  await screen.findByRole("dialog", { name: "Activity in Studio" });
  mounted.rerender(view(false));
  expect(trigger.closest("[inert]")).not.toBeNull();
  expect(
    screen.queryByRole("dialog", { name: "Activity in Studio" }),
  ).toBeNull();
  mounted.rerender(view(true));
  expect(screen.getByRole("button", { name: "Activity" })).toBe(trigger);
  expect(
    screen.queryByRole("dialog", { name: "Activity in Studio" }),
  ).toBeNull();
});

test("mouse presses do not pin the hover preview open, and only hover marks it a preview", async () => {
  const user = userEvent.setup();
  const snapshot: ThreadActivitySnapshot = {
    channelId: "studio",
    items: [
      {
        channelId: "studio",
        rootId: "thread",
        latestMessageId: "message",
        authorId: "alex",
        createdAt: 1,
        preview: "Please review the designs",
        unreadCount: 1,
      },
    ],
    coverage: "observed",
    freshness: "observed",
  };
  const session = {
    unread: {
      activity: () => snapshot,
      inbox: () => ({
        status: "ready" as const,
        items: [],
        freshness: "unknown" as const,
      }),
      subscribeInbox: () => () => {},
      subscribeActivity: () => () => {},
    },
    profiles: {
      snapshot: () => new Map(),
      subscribe: () => () => {},
      ensure: async () => {},
    },
    agentChoices: { snapshot: () => ({ identities: [] }) },
    inboxFeed: settledFeed,
  } as unknown as RelaySession;
  render(
    <ChannelActivityPopover
      session={session}
      channelId="studio"
      channelName="Studio"
      trigger={<Button>Activity</Button>}
      onOpenThread={vi.fn()}
      onOpenMention={vi.fn()}
    />,
  );
  const trigger = screen.getByRole("button", { name: "Activity" });
  await user.hover(trigger);
  const preview = await screen.findByRole("dialog", {
    name: "Activity in Studio",
  });
  expect(trigger).toHaveAttribute("data-popup-preview");
  await user.click(trigger);
  expect(preview).toBeVisible();
  expect(trigger).toHaveAttribute("data-popup-preview");
  await user.hover(preview);
  expect(preview).toBeVisible();
  await user.unhover(preview);
  await waitFor(() => expect(preview).not.toBeInTheDocument());
  trigger.focus();
  await user.keyboard("{Enter}");
  await screen.findByRole("dialog", { name: "Activity in Studio" });
  expect(trigger).not.toHaveAttribute("data-popup-preview");
});

test("activity keeps profile loading lazy, explains stale results and opens the selected thread", async () => {
  const user = userEvent.setup();
  const item: ThreadActivityItem = {
    channelId: "studio",
    rootId: "thread",
    latestMessageId: "message",
    authorId: "alex",
    createdAt: 1,
    preview: "Please review the designs",
    unreadCount: 2,
  };
  const snapshot: ThreadActivitySnapshot = {
    channelId: "studio",
    items: [item],
    coverage: "observed",
    freshness: "stale",
  };
  const profiles = new Map([["alex", { name: "Alex" }]]);
  const ensure = vi.fn(async () => {});
  const open = vi.fn();
  const markThrough = vi
    .fn()
    .mockRejectedValueOnce(new Error("Storage unavailable"))
    .mockResolvedValueOnce({ durability: "saved" });
  const session = {
    agentChoices: {
      snapshot: () => ({ identities: [{ pubkey: "alex" }] }),
    },
    unread: {
      activity: () => snapshot,
      inbox: () => ({
        status: "ready" as const,
        items: [],
        freshness: "unknown" as const,
      }),
      subscribeInbox: () => () => {},
      subscribeActivity: () => () => {},
      markThrough,
    },
    profiles: { snapshot: () => profiles, subscribe: () => () => {}, ensure },
    inboxFeed: settledFeed,
  } as unknown as RelaySession;
  render(
    <ChannelActivityPopover
      session={session}
      channelId="studio"
      channelName="Studio"
      trigger={<Button>Activity</Button>}
      onOpenThread={open}
      onOpenMention={vi.fn()}
    />,
  );
  expect(ensure).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  screen.getByRole("button", { name: "Activity" }).focus();
  await user.keyboard("{Enter}");
  expect(
    await screen.findByRole("dialog", { name: "Activity in Studio" }),
  ).toBeVisible();
  expect(ensure).toHaveBeenCalledExactlyOnceWith(["alex"], "background");
  expect(
    screen.queryByRole("heading", { name: "Channel activity" }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("heading", { level: 2, name: "Unread threads" }),
  ).toBeVisible();
  const unreadRow = screen.getByRole("button", {
    name: "Open unread thread from Alex: Please review the designs",
  });
  expect(
    unreadRow.querySelector('[data-avatar-shape="squircle"]'),
  ).not.toBeNull();
  expect(unreadRow).not.toHaveTextContent(/\bThread\b|2 unread/);
  expect(screen.getByText("May be out of date")).toBeVisible();
  const markRead = screen.getByRole("button", {
    name: "Mark thread from Alex as read",
  });
  expect(markRead.closest(".navigation-item")).toBeNull();
  await user.click(markRead);
  expect(markThrough).toHaveBeenCalledExactlyOnceWith(
    { kind: "thread", channelId: "studio", rootId: "thread" },
    "message",
  );
  expect(open).not.toHaveBeenCalled();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not mark this thread as read. Try again.",
  );
  await user.click(markRead);
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(markThrough).toHaveBeenCalledTimes(2);
  await user.click(
    screen.getByRole("button", {
      name: "Open unread thread from Alex: Please review the designs",
    }),
  );
  expect(open).toHaveBeenCalledExactlyOnceWith(item);
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
});

test("dates unread activity by day count for under a week, then by date, with the year outside this year", async () => {
  const user = userEvent.setup();
  // Local noon keeps each calendar day the same in every time zone.
  const now = new Date(2026, 10, 16, 12).getTime() / 1000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
  const thread = (preview: string, createdAt: number): ThreadActivityItem => ({
    channelId: "studio",
    rootId: preview,
    latestMessageId: preview,
    authorId: "alex",
    createdAt,
    preview,
    unreadCount: 1,
  });
  const snapshot: ThreadActivitySnapshot = {
    channelId: "studio",
    items: [
      thread("Under a week", now - 604799),
      thread("A week", now - 604800),
      thread("Another year", new Date(2023, 10, 14, 12).getTime() / 1000),
    ],
    coverage: "observed",
    freshness: "observed",
  };
  const profiles = new Map([["alex", { name: "Alex" }]]);
  const session = {
    agentChoices: { snapshot: () => ({ identities: [] }) },
    unread: { activity: () => snapshot, subscribeActivity: () => () => {} },
    profiles: {
      snapshot: () => profiles,
      subscribe: () => () => {},
      ensure: async () => {},
    },
    inboxFeed: settledFeed,
  } as unknown as RelaySession;
  try {
    render(
      <ChannelActivityPopover
        session={session}
        channelId="studio"
        channelName="Studio"
        trigger={<Button>Activity</Button>}
        onOpenThread={vi.fn()}
        onOpenMention={vi.fn()}
      />,
    );
    screen.getByRole("button", { name: "Activity" }).focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("dialog", { name: "Activity in Studio" });
    for (const [preview, time] of [
      ["Under a week", "6d"],
      ["A week", "Nov 9"],
      ["Another year", "Nov 14, 2023"],
    ] as const)
      expect(
        within(
          screen.getByRole("button", {
            name: `Open unread thread from Alex: ${preview}`,
          }),
        ).getByText(time),
      ).toBeVisible();
  } finally {
    clock.mockRestore();
  }
});

test("unread mentions open activity alone, list above threads, open by message and read by message", async () => {
  const user = userEvent.setup();
  const mention: MentionActivityItem = {
    channelId: "studio",
    messageId: "mention",
    authorId: "sam",
    createdAt: 2,
    preview: "@you can you sign off?",
  };
  const thread: ThreadActivityItem = {
    channelId: "studio",
    rootId: "thread",
    latestMessageId: "reply",
    authorId: "alex",
    createdAt: 1,
    preview: "Please review the designs",
    unreadCount: 1,
  };
  let snapshot: ThreadActivitySnapshot = {
    channelId: "studio",
    items: [],
    mentions: [mention],
    coverage: "observed",
    freshness: "observed",
  };
  const listeners = new Set<() => void>();
  const profiles = new Map([
    ["sam", { name: "Sam" }],
    ["alex", { name: "Alex" }],
  ]);
  const ensure = vi.fn(async () => {});
  const openMention = vi.fn();
  const openThread = vi.fn();
  const markThrough = vi
    .fn()
    .mockRejectedValueOnce(new Error("Storage unavailable"))
    .mockResolvedValueOnce({ durability: "saved" });
  const session = {
    agentChoices: { snapshot: () => ({ identities: [] }) },
    unread: {
      activity: () => snapshot,
      inbox: () => ({
        status: "ready" as const,
        items: [],
        freshness: "unknown" as const,
      }),
      subscribeInbox: () => () => {},
      subscribeActivity: (_: string, listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      markThrough,
    },
    profiles: { snapshot: () => profiles, subscribe: () => () => {}, ensure },
    inboxFeed: settledFeed,
  } as unknown as RelaySession;
  render(
    <ChannelActivityPopover
      session={session}
      channelId="studio"
      channelName="Studio"
      trigger={<Button>Activity</Button>}
      onOpenThread={openThread}
      onOpenMention={openMention}
    />,
  );
  const trigger = screen.getByRole("button", { name: "Activity" });
  await user.hover(trigger);
  const popup = await screen.findByRole("dialog", {
    name: "Activity in Studio",
  });
  expect(
    screen.getByRole("heading", { level: 2, name: "Mentions" }),
  ).toBeVisible();
  expect(screen.queryByRole("region", { name: "Unread threads" })).toBeNull();
  // Revealing the popover reads nothing.
  expect(markThrough).not.toHaveBeenCalled();
  const markRead = screen.getByRole("button", {
    name: "Mark mention from Sam as read",
  });
  await user.click(markRead);
  expect(markThrough).toHaveBeenCalledExactlyOnceWith(
    { kind: "message", channelId: "studio", messageId: "mention" },
    "mention",
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not mark this mention as read. Try again.",
  );
  await user.click(markRead);
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  snapshot = { ...snapshot, items: [thread] };
  act(() => {
    for (const listener of listeners) listener();
  });
  expect(
    within(popup)
      .getAllByRole("region")
      .map((section) => section.getAttribute("aria-label")),
  ).toEqual(["Mentions", "Unread threads"]);
  await user.click(
    screen.getByRole("button", {
      name: "Open unread mention from Sam: @you can you sign off?",
    }),
  );
  expect(openMention).toHaveBeenCalledExactlyOnceWith(mention);
  expect(openThread).not.toHaveBeenCalled();
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  trigger.focus();
  await user.keyboard("{Enter}");
  await screen.findByRole("dialog", { name: "Activity in Studio" });
  expect(ensure).toHaveBeenLastCalledWith(["sam", "alex"], "background");
});

test("a mention whose edits or deletions are unchecked shows the Inbox placeholder until they settle", async () => {
  const user = userEvent.setup();
  const body = "@you can you sign off?";
  const mention: MentionActivityItem = {
    channelId: "studio",
    messageId: "mention",
    authorId: "sam",
    createdAt: 2,
    preview: body,
  };
  const snapshot: ThreadActivitySnapshot = {
    channelId: "studio",
    items: [],
    mentions: [mention],
    coverage: "observed",
    freshness: "observed",
  };
  const event = {
    id: mention.messageId,
    kind: 9,
    pubkey: mention.authorId,
    created_at: mention.createdAt,
    content: body,
    tags: [["p", "you"]],
  } as unknown as RelayEvent;
  // Each attempt's edit/deletion read of the mention is held until released.
  const reads: {
    resolve(events: RelayEvent[]): void;
    reject(error: Error): void;
  }[] = [];
  const feed = createInboxFeed({
    viewer: "you",
    channels: {
      list: () => ({ channels: [] }),
      subscribeList: () => () => {},
    } as unknown as ChannelQueries,
    reader: {
      read: ([filter]) =>
        filter?.["#e"]?.includes(event.id)
          ? new Promise((resolve, reject) => reads.push({ resolve, reject }))
          : Promise.resolve([]),
    },
    async addressedRead(_filter, _signal, prepare) {
      prepare([event]);
      return [event];
    },
    retainedEvent: (id) => (id === event.id ? event : undefined),
    retainedEditIds: () => [],
  });
  const profiles = new Map([["sam", { name: "Sam" }]]);
  const session = {
    agentChoices: { snapshot: () => ({ identities: [] }) },
    unread: {
      activity: () => snapshot,
      inbox: () => ({
        status: "ready" as const,
        items: [],
        freshness: "unknown" as const,
      }),
      subscribeInbox: () => () => {},
      subscribeActivity: () => () => {},
    },
    profiles: {
      snapshot: () => profiles,
      subscribe: () => () => {},
      ensure: async () => {},
    },
    inboxFeed: feed,
  } as unknown as RelaySession;
  render(
    <ChannelActivityPopover
      session={session}
      channelId="studio"
      channelName="Studio"
      trigger={<Button>Activity</Button>}
      onOpenThread={vi.fn()}
      onOpenMention={vi.fn()}
    />,
  );
  const row = (preview: string) =>
    screen.getByRole("button", {
      name: `Open unread mention from Sam: ${preview}`,
    });
  try {
    screen.getByRole("button", { name: "Activity" }).focus();
    await user.keyboard("{Enter}");
    const popup = await screen.findByRole("dialog", {
      name: "Activity in Studio",
    });
    expect(row(body)).toHaveTextContent(body);
    let work = Promise.resolve();
    await act(async () => {
      work = feed.ensure();
    });
    await waitFor(() => expect(reads).toHaveLength(1));
    expect(feed.snapshot()).toMatchObject({
      status: "loading",
      incomplete: [event.id],
    });
    expect(row("Preview updating…")).toHaveTextContent("Preview updating…");
    expect(popup).not.toHaveTextContent(body);
    await act(async () => {
      reads[0]?.reject(new Error("Edits unavailable"));
      await work;
    });
    expect(feed.snapshot()).toMatchObject({
      status: "error",
      incomplete: [event.id],
    });
    expect(row("Preview unavailable. Retry activity.")).toHaveTextContent(
      "Preview unavailable. Retry activity.",
    );
    expect(popup).not.toHaveTextContent(body);
    await act(async () => {
      work = feed.refresh();
    });
    await waitFor(() => expect(reads).toHaveLength(2));
    expect(row("Preview updating…")).toHaveTextContent("Preview updating…");
    await act(async () => {
      reads[1]?.resolve([]);
      await work;
    });
    expect(feed.snapshot()).toMatchObject({ status: "ready", incomplete: [] });
    expect(row(body)).toHaveTextContent(body);
  } finally {
    for (const read of reads) read.resolve([]);
    feed.dispose();
  }
});

test("working agents open their thread when linked, otherwise the conversation", async () => {
  const user = userEvent.setup();
  const first = "a".repeat(64);
  const second = "b".repeat(64);
  const ensure = vi.fn(async () => {});
  const media = vi.fn((url: string) => `media:${url}`);
  const openWorkingAgent = vi.fn();
  const openAgentActivity = vi.fn();
  const messageId = "c".repeat(64);
  const snapshot = {
    channelId: "studio",
    items: [],
    coverage: "observed",
    freshness: "observed",
  };
  const startedAt = Date.now() - 125_000;
  const session = {
    agentActivity: {
      snapshot: () => ({
        status: "listening",
        records: [
          {
            id: "d".repeat(64),
            agent: first,
            receivedAt: Date.now(),
            kind: "turn_started",
            plaintext: JSON.stringify({
              kind: "turn_started",
              channelId: "studio",
              turnId: "one",
              timestamp: new Date(startedAt).toISOString(),
              payload: { triggeringEventIds: [messageId] },
            }),
          },
        ],
        turns: [
          {
            agent: first,
            channelId: "studio",
            turnId: "one",
            timestamp: Date.now(),
            state: "working",
          },
        ],
        typing: [],
        trimmed: 0,
      }),
      subscribe: () => () => {},
    },
    unread: {
      activity: () => snapshot,
      inbox: () => ({
        status: "ready" as const,
        items: [],
        freshness: "unknown" as const,
      }),
      subscribeInbox: () => () => {},
      subscribeActivity: () => () => {},
    },
    profiles: { ensure },
    media,
  } as unknown as RelaySession;
  render(
    <ChannelActivityPopover
      session={session}
      channelId="studio"
      channelName="Studio"
      trigger={<Button>Activity</Button>}
      agents={[first, second]}
      agentProfiles={
        new Map([[first, { name: "Buzzy", picture: "https://safe/avatar" }]])
      }
      onOpenWorkingAgent={openWorkingAgent}
      onOpenAgentActivity={openAgentActivity}
      onOpenThread={vi.fn()}
      onOpenMention={vi.fn()}
    />,
  );
  screen.getByRole("button", { name: "Activity" }).focus();
  await user.keyboard("{Enter}");
  expect(
    screen.getByRole("region", { name: "Agents working now" }),
  ).toBeVisible();
  expect(
    screen.getByRole("heading", { level: 2, name: "Working now" }),
  ).toBeVisible();
  expect(
    screen.getAllByRole("button", { name: /Open (thread|conversation) for/ }),
  ).toHaveLength(2);
  const agents = screen.getByRole("region", { name: "Agents working now" });
  expect(
    agents.querySelectorAll('[data-avatar-shape="squircle"]'),
  ).toHaveLength(2);
  expect(agents.querySelector("img")).toHaveAttribute(
    "src",
    "media:https://safe/avatar",
  );
  expect(agents.querySelectorAll(".buzz-avatar")[1]).toHaveTextContent(/\S/);
  expect(
    agents.querySelectorAll(".buzz-avatar")[1]?.querySelector("img"),
  ).toBeNull();
  expect(media).toHaveBeenCalledExactlyOnceWith("https://safe/avatar", "small");
  expect(ensure).not.toHaveBeenCalled();
  expect(screen.getByText(/2m \d+s/)).toBeVisible();
  expect(agents).toHaveTextContent("Working");
  expect(agents).not.toHaveTextContent("Open thread");
  const activityAction = screen.getByRole("button", {
    name: "View Buzzy activity",
  });
  expect(activityAction.closest(".navigation-item")).toBeNull();
  await user.click(activityAction);
  expect(openAgentActivity).toHaveBeenCalledExactlyOnceWith(
    "studio",
    first,
    messageId,
  );
  expect(openWorkingAgent).not.toHaveBeenCalled();
  screen.getByRole("button", { name: "Activity" }).focus();
  await user.keyboard("{Enter}");
  await user.click(
    screen.getByRole("button", { name: "Open thread for Buzzy in Studio" }),
  );
  expect(openWorkingAgent).toHaveBeenCalledExactlyOnceWith(
    "studio",
    first,
    messageId,
  );
});

test("a typing agent still opens its profile activity while Agent Activity is off", async () => {
  const user = userEvent.setup();
  const agent = "a".repeat(64);
  const openWorkingAgent = vi.fn();
  const openAgentActivity = vi.fn();
  const unread = {
    channelId: "studio",
    items: [],
    coverage: "observed",
    freshness: "observed",
  };
  const session = {
    agentActivity: {
      snapshot: () => ({
        status: "disabled",
        records: [],
        turns: [],
        typing: [],
        trimmed: 0,
      }),
      subscribe: () => () => {},
    },
    unread: {
      activity: () => unread,
      inbox: () => ({
        status: "ready" as const,
        items: [],
        freshness: "unknown" as const,
      }),
      subscribeInbox: () => () => {},
      subscribeActivity: () => () => {},
    },
    profiles: { ensure: vi.fn(async () => {}) },
    media: vi.fn(),
  } as unknown as RelaySession;
  render(
    <ChannelActivityPopover
      session={session}
      channelId="studio"
      channelName="Studio"
      trigger={<Button>Activity</Button>}
      agents={[agent]}
      agentProfiles={new Map([[agent, { name: "Buzzy" }]])}
      onOpenWorkingAgent={openWorkingAgent}
      onOpenAgentActivity={openAgentActivity}
      onOpenThread={vi.fn()}
      onOpenMention={vi.fn()}
    />,
  );
  screen.getByRole("button", { name: "Activity" }).focus();
  await user.keyboard("{Enter}");
  await user.click(screen.getByRole("button", { name: "View Buzzy activity" }));
  expect(openAgentActivity).toHaveBeenCalledExactlyOnceWith(
    "studio",
    agent,
    undefined,
  );
  screen.getByRole("button", { name: "Activity" }).focus();
  await user.keyboard("{Enter}");
  await user.click(
    screen.getByRole("button", {
      name: "Open conversation for Buzzy in Studio",
    }),
  );
  expect(openWorkingAgent).toHaveBeenCalledExactlyOnceWith(
    "studio",
    agent,
    undefined,
  );
});

test("a press while there is no activity does not block the hover preview once activity arrives", async () => {
  const user = userEvent.setup();
  let snapshot: ThreadActivitySnapshot = {
    channelId: "studio",
    items: [],
    coverage: "observed",
    freshness: "observed",
  };
  const listeners = new Set<() => void>();
  const session = {
    unread: {
      activity: () => snapshot,
      inbox: () => ({
        status: "ready" as const,
        items: [],
        freshness: "unknown" as const,
      }),
      subscribeInbox: () => () => {},
      subscribeActivity: (_: string, listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    profiles: {
      snapshot: () => new Map(),
      subscribe: () => () => {},
      ensure: async () => {},
    },
    agentChoices: { snapshot: () => ({ identities: [] }) },
    inboxFeed: settledFeed,
  } as unknown as RelaySession;
  render(
    <ChannelActivityPopover
      session={session}
      channelId="studio"
      channelName="Studio"
      trigger={<Button>Activity</Button>}
      onOpenThread={vi.fn()}
      onOpenMention={vi.fn()}
    />,
  );
  const trigger = screen.getByRole("button", { name: "Activity" });
  await user.click(trigger);
  await user.unhover(trigger);
  snapshot = {
    ...snapshot,
    items: [
      {
        channelId: "studio",
        rootId: "thread",
        latestMessageId: "message",
        authorId: "alex",
        createdAt: 1,
        preview: "Please review the designs",
        unreadCount: 1,
      },
    ],
  };
  act(() => {
    for (const listener of listeners) listener();
  });
  await user.hover(trigger);
  expect(
    await screen.findByRole("dialog", { name: "Activity in Studio" }),
  ).toBeVisible();
});

test("keyboard conversation stepping activates the row without opening its Activity popup", async () => {
  const user = userEvent.setup();
  const selectStudio = vi.fn();
  const snapshot: ThreadActivitySnapshot = {
    channelId: "studio",
    items: [
      {
        channelId: "studio",
        rootId: "thread",
        latestMessageId: "message",
        authorId: "alex",
        createdAt: 1,
        preview: "Please review the designs",
        unreadCount: 1,
      },
    ],
    coverage: "observed",
    freshness: "observed",
  };
  const session = {
    unread: {
      activity: () => snapshot,
      inbox: () => ({
        status: "ready" as const,
        items: [],
        freshness: "unknown" as const,
      }),
      subscribeInbox: () => () => {},
      subscribeActivity: () => () => {},
    },
    profiles: {
      snapshot: () => new Map(),
      subscribe: () => () => {},
      ensure: async () => {},
    },
    agentChoices: { snapshot: () => ({ identities: [] }) },
    inboxFeed: settledFeed,
  } as unknown as RelaySession;
  render(
    <nav aria-label="Subscribed channels">
      <button
        type="button"
        data-solo-destination-id="item-1"
        aria-current="page"
      >
        Fix the release checklist
      </button>
      <ChannelActivityPopover
        session={session}
        channelId="studio"
        channelName="Studio"
        trigger={
          <Button data-channel-id="studio" onClick={selectStudio}>
            Studio
          </Button>
        }
        onOpenThread={vi.fn()}
        onOpenMention={vi.fn()}
      />
    </nav>,
  );
  const pluginRow = screen.getByRole("button", {
    name: "Fix the release checklist",
  });
  const studioRow = screen.getByRole("button", { name: "Studio" });
  pluginRow.focus();
  act(() => {
    stepConversation("next", false);
  });
  expect(selectStudio).toHaveBeenCalledTimes(1);
  expect(
    screen.queryByRole("dialog", { name: "Activity in Studio" }),
  ).toBeNull();

  // Stepping onto an already-focused row still skips the popup, while Enter opens it.
  studioRow.focus();
  act(() => {
    stepConversation("next", false);
  });
  expect(selectStudio).toHaveBeenCalledTimes(2);
  expect(
    screen.queryByRole("dialog", { name: "Activity in Studio" }),
  ).toBeNull();

  await user.keyboard("{Enter}");
  expect(
    await screen.findByRole("dialog", { name: "Activity in Studio" }),
  ).toBeVisible();
});

test("shared ChannelActivityPopoverHost works under StrictMode, closes hover preview across quiet rows, closes on clicking another active row, and keeps keyboard open pinned", async () => {
  const user = userEvent.setup();
  const listeners = new Set<() => void>();
  let studioSnapshot: ThreadActivitySnapshot = {
    channelId: "studio",
    items: [
      {
        channelId: "studio",
        rootId: "thread",
        latestMessageId: "message",
        authorId: "alex",
        createdAt: 1,
        preview: "Shared host unread",
        unreadCount: 1,
      },
    ],
    coverage: "observed",
    freshness: "observed",
  };
  const betaSnapshot: ThreadActivitySnapshot = {
    channelId: "beta",
    items: [
      {
        channelId: "beta",
        rootId: "thread-beta",
        latestMessageId: "message-beta",
        authorId: "alex",
        createdAt: 2,
        preview: "Beta unread",
        unreadCount: 1,
      },
    ],
    coverage: "observed",
    freshness: "observed",
  };
  const quietSnapshot: ThreadActivitySnapshot = {
    channelId: "quiet",
    items: [],
    coverage: "observed",
    freshness: "observed",
  };
  const session = {
    unread: {
      activity: (channelId: string) =>
        channelId === "studio"
          ? studioSnapshot
          : channelId === "beta"
            ? betaSnapshot
            : quietSnapshot,
      inbox: () => ({
        status: "ready" as const,
        items: [],
        freshness: "unknown" as const,
      }),
      subscribeInbox: () => () => {},
      subscribeActivity: (_channelId: string, listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    profiles: {
      snapshot: () => new Map(),
      subscribe: () => () => {},
      ensure: async () => {},
    },
    agentChoices: { snapshot: () => ({ identities: [] }) },
    inboxFeed: settledFeed,
  } as unknown as RelaySession;
  render(
    <StrictMode>
      <ChannelActivityPopoverHost>
        <ChannelActivityPopover
          session={session}
          channelId="studio"
          channelName="Studio"
          trigger={<Button>Studio</Button>}
          onOpenThread={vi.fn()}
          onOpenMention={vi.fn()}
        />
        <ChannelActivityPopover
          session={session}
          channelId="beta"
          channelName="Beta"
          trigger={<Button>Beta</Button>}
          onOpenThread={vi.fn()}
          onOpenMention={vi.fn()}
        />
        <ChannelActivityPopover
          session={session}
          channelId="quiet"
          channelName="Quiet"
          trigger={<Button>Quiet</Button>}
          onOpenThread={vi.fn()}
          onOpenMention={vi.fn()}
        />
      </ChannelActivityPopoverHost>
    </StrictMode>,
  );
  const studio = screen.getByRole("button", { name: "Studio" });
  const beta = screen.getByRole("button", { name: "Beta" });
  const quiet = screen.getByRole("button", { name: "Quiet" });
  expect(studio).toHaveAttribute("aria-expanded", "false");
  expect(quiet).toHaveAttribute("aria-expanded", "false");

  // StrictMode mount keeps entries registered; hovering active -> quiet -> outside closes preview.
  await user.hover(studio);
  const studioDialog = await screen.findByRole("dialog", {
    name: "Activity in Studio",
  });
  expect(studioDialog).toBeVisible();
  expect(studio).toHaveAttribute("data-popup-preview");
  expect(quiet).not.toHaveAttribute("data-popup-preview");
  await user.hover(quiet);
  await user.unhover(quiet);
  await waitFor(() => expect(studioDialog).not.toBeInTheDocument());

  // Keyboard-opened popup stays pinned when hovering another active row, and closes when clicking another active row.
  studio.focus();
  await user.keyboard("{Enter}");
  const pinnedDialog = await screen.findByRole("dialog", {
    name: "Activity in Studio",
  });
  expect(pinnedDialog).toBeVisible();
  await user.hover(beta);
  expect(
    screen.getByRole("dialog", { name: "Activity in Studio" }),
  ).toBeVisible();
  expect(
    screen.queryByRole("dialog", { name: "Activity in Beta" }),
  ).not.toBeInTheDocument();

  await user.click(beta);
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Activity in Studio" }),
    ).not.toBeInTheDocument(),
  );

  // Moving focus from an open popup to another active trigger dismisses it.
  studio.focus();
  await user.keyboard("{Enter}");
  await screen.findByRole("dialog", { name: "Activity in Studio" });
  act(() => {
    beta.focus();
  });
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Activity in Studio" }),
    ).not.toBeInTheDocument(),
  );

  // Hover→press switch: focus Beta, hover Studio (preview), press Enter on Beta;
  // Base UI's native initialFocus focuses Beta's first tabbable item (not the dialog container).
  beta.focus();
  await user.hover(studio);
  await screen.findByRole("dialog", { name: "Activity in Studio" });
  await user.keyboard("{Enter}");
  const betaDialog = await screen.findByRole("dialog", {
    name: "Activity in Beta",
  });
  const betaItem = within(betaDialog).getByRole("button", {
    name: /Open unread thread from/,
  });
  await waitFor(() => expect(betaItem).toHaveFocus());

  // Press→press virtual click switch: Studio's first tabbable item takes focus synchronously.
  act(() => {
    studio.click();
  });
  const studioSwitched = await screen.findByRole("dialog", {
    name: "Activity in Studio",
  });
  const studioItem = within(studioSwitched).getByRole("button", {
    name: /Open unread thread from/,
  });
  await waitFor(() => expect(studioItem).toHaveFocus());
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Activity in Studio" }),
    ).not.toBeInTheDocument(),
  );

  // After a press switch and close, later hover previews must NOT steal focus.
  quiet.focus();
  expect(quiet).toHaveFocus();
  await user.unhover(studio);
  await user.hover(beta);
  await screen.findByRole("dialog", { name: "Activity in Beta" });
  await user.hover(studio);
  await screen.findByRole("dialog", { name: "Activity in Studio" });
  expect(quiet).toHaveFocus();
  await user.unhover(studio);
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Activity in Studio" }),
    ).not.toBeInTheDocument(),
  );

  // Clearing activity closes an open popup.
  await user.unhover(studio);
  await user.hover(studio);
  const closingDialog = await screen.findByRole("dialog", {
    name: "Activity in Studio",
  });
  studioSnapshot = { ...studioSnapshot, items: [] };
  act(() => {
    for (const listener of listeners) listener();
  });
  await waitFor(() => expect(closingDialog).not.toBeInTheDocument());
});
