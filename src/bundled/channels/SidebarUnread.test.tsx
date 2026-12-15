// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useState } from "react";
import {
  SidebarUnread,
  type UnreadDmPreview,
  unreadPreviews,
} from "./SidebarUnread";
import { SidebarSection } from "./SidebarSection";
import { UnreadBadge } from "./UnreadBadge";
import {
  createRelaySession,
  type RelaySession,
} from "../../features/relay/session";
import type { InboxItem } from "../../features/relay/inbox";

// Controlled geometry tests the production projection, not browser layout.
// Real scrolling, clipping and collapsed-section geometry remain browser checks.
let frameId = 0;
let frames: Map<number, FrameRequestCallback>;
beforeEach(() => {
  frames = new Map();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const top = this.tagName === "NAV" ? 100 : Number(this.dataset.top ?? 0);
      const height = this.tagName === "NAV" ? 200 : 20;
      return {
        top,
        bottom: top + height,
        left: 0,
        right: 240,
        width: 240,
        height,
        x: 0,
        y: top,
        toJSON() {},
      };
    },
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function measure() {
  await act(async () => {
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(0);
  });
}
const preview = (name: string): UnreadDmPreview => ({ name });
const avatars = (button: HTMLElement) =>
  [...button.querySelectorAll<HTMLElement>("[data-unread-dm]")].map(
    (el) => el.dataset.unreadDm,
  );
function row(id: string, top: number, onClick = vi.fn()) {
  return (
    <button
      key={`${id}-${top}`}
      type="button"
      data-channel-id={id}
      data-top={top}
      onClick={onClick}
    >
      {id}
      <span data-channel-unread="" />
      <span data-channel-needs-you="" aria-hidden="true" />
    </button>
  );
}

it.each([
  ["above", 60],
  ["below", 340],
] as const)("remeasures the %s cue when a slide settles", async (edge, top) => {
  render(
    <SidebarUnread>
      <div data-moving="">{row("moving", 180)}</div>
    </SidebarUnread>,
  );
  await measure();
  expect(
    screen.queryByRole("button", { name: /unread conversation/ }),
  ).toBeNull();
  const moving = screen.getByRole("button", { name: "moving" });
  await act(async () => {
    moving.dataset.top = String(top);
    moving.parentElement?.removeAttribute("data-moving");
  });
  await measure();
  expect(
    screen.getByRole("button", { name: `1 unread conversation ${edge}` }),
  ).toBeVisible();
});

it("keeps the visible row in place at the next frame after a burst of row changes", async () => {
  const listRef = { current: null as HTMLElement | null };
  render(
    <SidebarUnread
      listRef={listRef}
      adjustScrollAnchor={(top) => {
        if (listRef.current) listRef.current.scrollTop = top;
      }}
    >
      {[220, 240, 260, 340].map((top) => (
        <button key={top} type="button" data-variant="row" data-top={top}>
          {top}
        </button>
      ))}
    </SidebarUnread>,
  );
  const sidebar = screen.getByRole("navigation");
  const rows = screen.getAllByRole("button");
  for (const row of rows) {
    Object.defineProperty(row, "getBoundingClientRect", {
      value: () =>
        new DOMRect(0, Number(row.dataset.top) - sidebar.scrollTop, 240, 20),
    });
  }
  const visibleRow = screen.getByRole("button", { name: "220" });
  const viewportOffset = () =>
    visibleRow.getBoundingClientRect().top -
    sidebar.getBoundingClientRect().top;
  sidebar.scrollTop = 100;
  fireEvent.scroll(sidebar);
  await measure();
  const initialOffset = viewportOffset();
  expect(initialOffset).toBe(20);

  // Simulate separate row mutation deliveries before the next frame.
  for (let step = 1; step <= 5; step++) {
    await act(async () => {
      for (const row of rows) {
        row.dataset.top = String(Number(row.dataset.top) + 4);
        row.style.zIndex = String(step);
      }
    });
  }
  expect(viewportOffset()).toBe(initialOffset + 20);
  await measure();
  expect(viewportOffset()).toBe(initialOffset);
});

it("reveals the heading for an unread chat in a closed Solo workspace", async () => {
  const captureScrollAnchor = { current: vi.fn() };
  function Workspace() {
    const [open, setOpen] = useState(false);
    return (
      <SidebarUnread captureScrollAnchor={captureScrollAnchor}>
        <SidebarSection
          sectionKey="group:work"
          title="Work"
          open={open}
          onToggle={setOpen}
        >
          <button
            type="button"
            data-channel-id="chat"
            data-solo-destination-id="chat"
          >
            Solo chat
            <span data-channel-unread="" />
            <span data-channel-needs-you="" aria-hidden="true" />
          </button>
        </SidebarSection>
      </SidebarUnread>
    );
  }
  render(<Workspace />);
  const sidebar = screen.getByRole("navigation");
  const capturedPositions: number[] = [];
  captureScrollAnchor.current.mockImplementation(() => {
    capturedPositions.push(sidebar.scrollTop);
  });
  const heading = screen.getByLabelText("Work");
  heading.dataset.top = "340";
  await measure();
  fireEvent.click(
    screen.getByRole("button", { name: "1 unread conversation below" }),
  );
  await measure();
  expect(heading.closest("details")).not.toHaveAttribute("open");
  expect(heading).toHaveFocus();
  expect(sidebar.scrollTop).toBeGreaterThan(0);
  expect(capturedPositions).toEqual([sidebar.scrollTop]);
});

it.each([0, 1, 3, 5])(
  "previews at most three of %i eligible DMs without changing the conversation count",
  async (count) => {
    const previews = new Map(
      Array.from({ length: count }, (_, i) => [
        `dm-${i}`,
        preview(`Person ${i}`),
      ]),
    );
    render(
      <SidebarUnread dmPreviews={previews}>
        {row("ordinary", 310)}
        {Array.from(previews.keys(), (id, i) => row(id, 340 + 30 * i))}
      </SidebarUnread>,
    );
    await measure();
    const pill = screen.getByRole("button", {
      name: `${count + 1} unread ${count ? "conversations" : "conversation"} below`,
    });
    expect(pill).toHaveTextContent(`${count + 1} unread`);
    expect(avatars(pill)).toEqual([...previews.keys()].slice(0, 3));
    expect(pill.querySelectorAll("[role=img]")).toHaveLength(0);
    expect(pill).not.toHaveTextContent(/\+\d/);
  },
);

it("orders each stack nearest-first while revealing the nearest conversation, not a farther DM", async () => {
  const selected = vi.fn();
  const previews = new Map(
    ["far-above", "near-above", "near-below", "far-below"].map((id) => [
      id,
      preview(id),
    ]),
  );
  render(
    <SidebarUnread dmPreviews={previews}>
      {row("far-above", 0)}
      {row("near-above", 40)}
      {row("ordinary-above", 70, selected)}
      {row("visible", 150)}
      {row("ordinary-below", 310, selected)}
      {row("near-below", 340)}
      {row("far-below", 400)}
    </SidebarUnread>,
  );
  await measure();
  const above = screen.getByRole("button", {
    name: "3 unread conversations above",
  });
  const below = screen.getByRole("button", {
    name: "3 unread conversations below",
  });
  expect(avatars(above)).toEqual(["near-above", "far-above"]);
  expect(avatars(below)).toEqual(["near-below", "far-below"]);
  fireEvent.click(above);
  await measure();
  expect(screen.getByRole("button", { name: "ordinary-above" })).toHaveFocus();
  fireEvent.click(below);
  await measure();
  expect(screen.getByRole("button", { name: "ordinary-below" })).toHaveFocus();
  expect(selected).not.toHaveBeenCalled();
});

it("counts each destination once and suppresses any with a partly visible copy", async () => {
  render(
    <SidebarUnread>
      {row("visible-copy", 0)}
      {row("visible-copy", 90)}
      {row("duplicate", 310)}
      {row("duplicate", 350)}
      {row("thread-and-message", 400)}
    </SidebarUnread>,
  );
  await measure();
  expect(
    screen.queryByRole("button", { name: /conversations? above/ }),
  ).not.toBeInTheDocument();
  const pill = screen.getByRole("button", {
    name: "2 unread conversations below",
  });
  fireEvent.click(pill);
  await measure();
  expect(screen.getAllByRole("button", { name: "duplicate" })[0]).toHaveFocus();
});

it("leads to a card's unread row for rows past its edge, and skips cards without one", async () => {
  render(
    <SidebarUnread>
      <div data-card-body="">
        <div data-card-row="" data-card-clipped="">
          {row("clipped", 380)}
        </div>
        <button type="button" data-card-waiting="" data-top={360}>
          unread row
        </button>
      </div>
      <div data-card-body="">
        <div data-card-row="" data-card-clipped="">
          {row("no-unread-row", 420)}
        </div>
      </div>
    </SidebarUnread>,
  );
  await measure();
  const pill = screen.getByRole("button", {
    name: "1 unread conversation below",
  });
  fireEvent.click(pill);
  await measure();
  expect(screen.getByRole("button", { name: "unread row" })).toHaveFocus();
});

it("gives ordinary channel backlog no cue", async () => {
  render(
    <SidebarUnread>
      <button type="button" data-channel-id="plain" data-top={340}>
        plain
        <span data-channel-unread="" data-priority="false" />
      </button>
    </SidebarUnread>,
  );
  await measure();
  expect(
    screen.queryByRole("button", { name: /unread conversation/ }),
  ).toBeNull();
});

it("refreshes artwork and shapes without waiting for geometry or adding unread state", async () => {
  const children = [row("dm", 340), row("group-dm", 370), row("self-dm", 400)];
  const view = render(
    <SidebarUnread dmPreviews={new Map([["dm", preview("Alice")]])}>
      {children}
    </SidebarUnread>,
  );
  await measure();
  const pill = screen.getByRole("button", {
    name: "3 unread conversations below",
  });
  expect(avatars(pill)).toEqual(["dm"]);
  expect(pill.querySelector("[data-avatar-shape]")).toHaveAttribute(
    "data-avatar-shape",
    "circle",
  );
  expect(pill.querySelector("[data-unread-dm]")).toHaveTextContent("A");
  view.rerender(
    <SidebarUnread
      dmPreviews={
        new Map([
          ["dm", { name: "Agent", src: "/new-avatar.png", isAgent: true }],
        ])
      }
    >
      {children}
    </SidebarUnread>,
  );
  expect(pill.querySelector("img")).toHaveAttribute("src", "/new-avatar.png");
  expect(pill.querySelector("[data-avatar-shape]")).toHaveAttribute(
    "data-avatar-shape",
    "squircle",
  );
  const image = pill.querySelector("img");
  if (!image) throw new Error("Updated avatar image is missing");
  fireEvent.error(image);
  expect(pill.querySelector("[data-unread-dm]")).toHaveTextContent("A");
  view.rerender(
    <SidebarUnread dmPreviews={new Map()}>{children}</SidebarUnread>,
  );
  expect(avatars(pill)).toEqual([]);
  expect(pill).toHaveTextContent("3 unread");
});

it("removes both counts and previews when unread markers disappear", async () => {
  const previews = new Map([["dm", preview("Alice")]]);
  const view = render(
    <SidebarUnread dmPreviews={previews}>{row("dm", 340)}</SidebarUnread>,
  );
  await measure();
  const cue = screen.getByRole("button", {
    name: "1 unread conversation below",
  });
  const surface = cue.closest("[data-visible]");
  expect(surface).toHaveAttribute("data-visible", "true");
  expect(surface).not.toHaveAttribute("inert");
  view.rerender(
    <SidebarUnread dmPreviews={previews}>
      <button type="button" data-channel-id="dm" data-top="340">
        dm
      </button>
    </SidebarUnread>,
  );
  fireEvent.scroll(screen.getByRole("navigation"));
  await measure();
  expect(
    screen.queryByRole("button", { name: /unread conversation/ }),
  ).not.toBeInTheDocument();
  // Keep the surface for its exit transition, but exclude hidden controls.
  expect(surface).toBeInTheDocument();
  expect(surface).toHaveAttribute("inert");
  expect(surface).toHaveAttribute("aria-hidden", "true");
  expect(surface).toHaveAttribute("data-visible", "false");
  view.rerender(
    <SidebarUnread dmPreviews={previews}>{row("dm", 340)}</SidebarUnread>,
  );
  fireEvent.scroll(screen.getByRole("navigation"));
  await measure();
  expect(
    screen.getByRole("button", {
      name: "1 unread conversation below",
    }),
  ).toBe(cue);
  expect(surface).not.toHaveAttribute("inert");
  expect(surface).toHaveAttribute("data-visible", "true");
});

it.each([
  { name: "channel mention", dm: false, solo: false, thread: false },
  { name: "DM", dm: true, solo: false, thread: false },
  { name: "Solo message", dm: false, solo: true, thread: false },
  { name: "thread reply", dm: false, solo: false, thread: true },
  { name: "Solo thread reply", dm: false, solo: true, thread: true },
  { name: "manual unread", dm: false, solo: false, thread: false },
])(
  "excludes a muted $name from edge cues and restores it on unmute",
  async ({ name, dm, solo, thread }) => {
    const owner = createRelaySession(null);
    const base = owner.session;
    const target = { kind: "channel" as const, channelId: "muted" };
    const snapshot = {
      ...base.unread.snapshot(target),
      manual:
        name === "manual unread" ? ("local-only" as const) : ("none" as const),
      observedCount: thread ? 0 : 2,
      attentionCount: thread ? 0 : 1,
    };
    const activity = {
      ...base.unread.activity("muted"),
      items: thread
        ? [
            {
              channelId: "muted",
              rootId: "root",
              latestMessageId: "reply",
              authorId: "peer",
              createdAt: 1,
              preview: "Reply",
              unreadCount: 1,
            },
          ]
        : [],
    };
    // Activity counts this conversation, so it waits on you.
    const inbox = {
      status: "ready" as const,
      freshness: "observed" as const,
      items: [{ channelId: "muted", unreadCount: 1 } as InboxItem],
    };
    let muted = false;
    const listeners = new Set<() => void>();
    const session: RelaySession = {
      ...base,
      unread: {
        ...base.unread,
        snapshot: () => snapshot,
        activity: () => activity,
        inbox: () => inbox,
      },
      sidebarPreferences: {
        ...base.sidebarPreferences,
        snapshot: () => ({
          status: "ready",
          data: {
            sections: [],
            assignments: {},
            starred: [],
            muted: muted ? ["muted"] : [],
          },
        }),
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      },
    };
    try {
      render(
        <SidebarUnread>
          {row("ordinary", 310)}
          <button type="button" data-channel-id="muted" data-top="340">
            Muted destination
            <UnreadBadge
              session={session}
              channelId="muted"
              dm={dm}
              labelUnread={solo ? "all" : "ordinary"}
            />
          </button>
        </SidebarUnread>,
      );
      await measure();
      const needs = () =>
        document.querySelector(
          '[data-channel-id="muted"] [data-channel-needs-you]',
        );
      expect(needs()).not.toBeNull();
      expect(
        screen.getByRole("button", { name: "2 unread conversations below" }),
      ).toBeInTheDocument();
      await act(async () => {
        muted = true;
        for (const listener of listeners) listener();
      });
      await measure();
      expect(
        screen.getByRole("button", { name: "1 unread conversation below" }),
      ).toBeInTheDocument();
      expect(needs()).toBeNull();
      expect(session.unread.snapshot(target)).toBe(snapshot);
      expect(session.unread.activity("muted")).toBe(activity);
      await act(async () => {
        muted = false;
        for (const listener of listeners) listener();
      });
      await measure();
      expect(needs()).not.toBeNull();
      expect(
        screen.getByRole("button", { name: "2 unread conversations below" }),
      ).toBeInTheDocument();
    } finally {
      cleanup();
      owner.dispose();
    }
  },
);

it("shows faces only for 1:1 DMs", () => {
  const dm = {
    id: "dm",
    name: "Alice",
    channelType: "dm",
    participants: ["alice"],
  };
  const group = { ...dm, id: "group", participants: ["alice", "bob"] };
  // A person and an agent: counted like a group, so it never looks like the 1:1.
  const withAgent = { ...dm, id: "with-agent", participants: ["bot", "alice"] };
  const room = { id: "room", name: "room", channelType: "stream" };
  const previews = unreadPreviews(
    [dm, group, withAgent, room] as unknown as Parameters<
      typeof unreadPreviews
    >[0],
    new Map([
      ["alice", { name: "Alice", picture: "https://example.com/alice.png" }],
      ["bot", { name: "Bot", isAgent: true as const }],
    ]),
    undefined,
  );
  expect([...previews.keys()]).toEqual(["dm"]);
});
