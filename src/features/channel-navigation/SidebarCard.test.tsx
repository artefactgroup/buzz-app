// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useEffect, useState, useSyncExternalStore } from "react";
import "@testing-library/jest-dom/vitest";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { Navigation } from "../navigation/controller";
import type { OpenTarget } from "../navigation/targets";
import type {
  RegisteredSidebarCard,
  SidebarCardBodyProps,
  SidebarSectionContribution,
  SidebarSectionRow,
  SidebarSections,
} from "./sidebar-sections-service";
import { SidebarCard } from "./SidebarCard";
import { adjacentConversation } from "../../bundled/channels/conversation-rows";
import { relayPartition } from "../relay/partition";
import { sidebarRowsCard } from "./SidebarRowsCard";
import { ChannelSidebarDnd } from "./ChannelSidebarDnd";

const target: OpenTarget = { version: 1, kind: "home" };
const row = {
  id: "item",
  label: "Useful item",
  badge: "New",
  count: 2,
  status: "Active",
};

/** A navigator whose open entry is `current`. */
const navigatorAt = (current: OpenTarget, open = vi.fn()) =>
  ({
    open,
    subscribe: () => () => {},
    snapshot: () => ({ entry: { target: current } }),
  }) as unknown as Navigation;

function ThrowingIcon(): never {
  throw new Error("fixture icon failed");
}

function makeEntry(
  id: string,
  rows: SidebarSectionContribution["rows"],
  select: SidebarSectionContribution["select"] = () => target,
): Extract<RegisteredSidebarCard, { component: unknown }> {
  const base = sidebarRowsCard({
    version: 1,
    id,
    title: id === "good" ? "Good section" : "Broken section",
    icon: "★",
    rows,
    select,
  });
  return {
    ...(base as Extract<typeof base, { component: unknown }>),
    key: `fixture/${id}`,
    pluginId: "fixture",
    revision: "one",
  };
}

afterEach(cleanup);

it("isolates a contribution render failure and keeps sibling section actions usable", async () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const broken = {
    ...makeEntry("broken", {
      snapshot: () => [row],
      subscribe: () => () => {},
    }),
    icon: <ThrowingIcon />,
  };
  const action = vi.fn().mockRejectedValue(new Error("fixture action failed"));
  let goodRows: readonly SidebarSectionRow[] = [row];
  const rowListeners = new Set<() => void>();
  const good: RegisteredSidebarCard = {
    ...makeEntry("good", {
      snapshot: () => goodRows,
      subscribe(listener) {
        rowListeners.add(listener);
        return () => rowListeners.delete(listener);
      },
    }),
    actions: [
      {
        id: "new",
        label: "Create item",
        icon: <span aria-hidden="true">+</span>,
        onSelect: action,
      },
    ],
  };
  const registry: SidebarSections = {
    version: 1,
    snapshot: () => [broken, good],
    subscribe: () => () => {},
    register: () => {},
  };
  const open = vi.fn().mockResolvedValue({ status: "opened" });
  const navigator = navigatorAt(target, open);

  render(
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={() => null}
    >
      {[broken, good].map((entry, index) => (
        <SidebarCard
          key={entry.key}
          entry={entry}
          registry={registry}
          navigator={navigator}
          target={target}
          open
          onToggle={() => {}}
          groupIndex={index}
          reorderable={false}
          move={{}}
        />
      ))}
    </ChannelSidebarDnd>,
  );

  expect(screen.getByText(/Broken section is unavailable/)).toHaveTextContent(
    "Other sidebar sections remain available.",
  );
  const rowButton = screen.getByRole("button", { name: /Useful item/ });
  const user = userEvent.setup();
  await user.click(rowButton);
  expect(open).toHaveBeenCalledWith(target);
  expect(screen.getByText("New · 2 · Active")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Create item" }));
  expect(action).toHaveBeenCalledOnce();
  expect(
    await screen.findByText("This sidebar action couldn’t finish."),
  ).toBeInTheDocument();
  act(() => {
    goodRows = [row, { id: "later", label: "Later item" }];
    for (const listener of rowListeners) listener();
  });
  expect(screen.getByRole("button", { name: "Later item" })).toBeTruthy();
  expect(consoleError).toHaveBeenCalled();
});

it("keeps failed header-action feedback visible while the section is collapsed", async () => {
  const action = vi.fn().mockRejectedValue(new Error("fixture action failed"));
  const rows: readonly SidebarSectionRow[] = [];
  const entry: RegisteredSidebarCard = {
    ...makeEntry("good", {
      snapshot: () => rows,
      subscribe: () => () => {},
    }),
    actions: [
      {
        id: "new",
        label: "Create item",
        icon: <span aria-hidden="true">+</span>,
        onSelect: action,
      },
    ],
  };
  const registry: SidebarSections = {
    version: 1,
    snapshot: () => [entry],
    subscribe: () => () => {},
    register: () => {},
  };

  render(
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={() => null}
    >
      <SidebarCard
        entry={entry}
        registry={registry}
        navigator={navigatorAt(target)}
        target={target}
        open={false}
        onToggle={() => {}}
        groupIndex={0}
        reorderable={false}
        move={{}}
      />
    </ChannelSidebarDnd>,
  );

  const sectionTitle = screen.getByText("Good section");
  expect(sectionTitle.closest("details")).not.toHaveAttribute("open");
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Create item" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This sidebar action couldn’t finish.",
  );
  expect(sectionTitle.closest("details")).not.toHaveAttribute("open");
});

it("selects an unscoped page row in its current community only", () => {
  const scope = {
    viewer: "a".repeat(64),
    communityOrigin: "https://relay.example",
  };
  const current: OpenTarget = {
    version: 1,
    kind: "page",
    pluginId: "fixture.pages",
    pageId: "board",
    scope,
  };
  const rows: readonly SidebarSectionRow[] = [
    { id: "current", label: "Current community page" },
    { id: "personal", label: "Personal page" },
    { id: "other", label: "Other community page" },
  ];
  const destinations: Record<string, OpenTarget> = {
    current: {
      version: 1,
      kind: "page",
      pluginId: current.pluginId,
      pageId: current.pageId,
    },
    personal: {
      version: 1,
      kind: "page",
      pluginId: current.pluginId,
      pageId: current.pageId,
      scope: null,
    },
    other: {
      version: 1,
      kind: "page",
      pluginId: current.pluginId,
      pageId: current.pageId,
      scope: { ...scope, communityOrigin: "https://other.example" },
    },
  };
  const entry: RegisteredSidebarCard = {
    ...makeEntry(
      "good",
      { snapshot: () => rows, subscribe: () => () => {} },
      (item) => {
        const destination = destinations[item.id];
        if (!destination) throw new Error("Missing fixture destination");
        return destination;
      },
    ),
  };
  const registry: SidebarSections = {
    version: 1,
    snapshot: () => [entry],
    subscribe: () => () => {},
    register: () => {},
  };

  render(
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={() => null}
    >
      <SidebarCard
        entry={entry}
        registry={registry}
        navigator={navigatorAt(target)}
        target={current}
        open
        onToggle={() => {}}
        groupIndex={0}
        reorderable={false}
        move={{}}
      />
    </ChannelSidebarDnd>,
  );

  expect(
    screen.getByRole("button", { name: "Current community page" }),
  ).toHaveAttribute("aria-current", "page");
  expect(
    screen.getByRole("button", { name: "Personal page" }),
  ).not.toHaveAttribute("aria-current");
  expect(
    screen.getByRole("button", { name: "Other community page" }),
  ).not.toHaveAttribute("aria-current");
});

it("keeps conversation-level rows selected through in-conversation navigation", () => {
  const scope = {
    viewer: "a".repeat(64),
    communityOrigin: "https://relay.example",
  };
  const conversation: OpenTarget = {
    version: 1,
    kind: "conversation",
    scope,
    channelId: "alpha",
  };
  const message: OpenTarget = {
    ...conversation,
    messageId: "b".repeat(64),
  };
  const inlineOne: OpenTarget = {
    ...conversation,
    inline: "e".repeat(64),
  };
  const inlineTwo: OpenTarget = {
    ...conversation,
    inline: "f".repeat(64),
  };
  const rows: readonly SidebarSectionRow[] = [
    { id: "conversation", label: "Conversation" },
    { id: "other-community", label: "Other community" },
    { id: "other-viewer", label: "Other viewer" },
    { id: "inline-one", label: "Inline thread 1" },
    { id: "inline-two", label: "Inline thread 2" },
    { id: "message", label: "Exact message" },
    { id: "other-channel", label: "Other conversation" },
  ];
  const otherCommunity: OpenTarget = {
    ...conversation,
    scope: { ...scope, communityOrigin: "https://other.example" },
  };
  const otherViewer: OpenTarget = {
    ...conversation,
    scope: { ...scope, viewer: "d".repeat(64) },
  };
  const destinations: Record<string, OpenTarget> = {
    conversation,
    "other-community": otherCommunity,
    "other-viewer": otherViewer,
    "inline-one": inlineOne,
    "inline-two": inlineTwo,
    message,
    "other-channel": { ...conversation, channelId: "beta" },
  };
  const entry: RegisteredSidebarCard = {
    ...makeEntry(
      "good",
      { snapshot: () => rows, subscribe: () => () => {} },
      (item) => {
        const destination = destinations[item.id];
        if (!destination) throw new Error("Missing fixture destination");
        return destination;
      },
    ),
  };
  const registry: SidebarSections = {
    version: 1,
    snapshot: () => [entry],
    subscribe: () => () => {},
    register: () => {},
  };
  // One navigator for the whole test: its open entry changes through its
  // listener, as a thread open does, without the sidebar rendering.
  let open: OpenTarget = message;
  const listeners = new Set<() => void>();
  const navigator = {
    open: vi.fn(),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => ({ entry: { target: open } }),
  } as unknown as Navigation;
  const navigate = (next: OpenTarget) =>
    act(() => {
      open = next;
      for (const listener of listeners) listener();
    });
  const renderSection = (target: OpenTarget) => (
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={() => null}
    >
      <SidebarCard
        entry={entry}
        registry={registry}
        navigator={navigator}
        target={target}
        open
        onToggle={() => {}}
        groupIndex={0}
        reorderable={false}
        move={{}}
      />
    </ChannelSidebarDnd>
  );

  const { rerender } = render(renderSection(message));
  const conversationRow = () =>
    screen.getByRole("button", { name: "Conversation" });
  const exactMessageRow = () =>
    screen.getByRole("button", { name: "Exact message" });

  expect(conversationRow()).toHaveAttribute("aria-current", "page");
  expect(exactMessageRow()).toHaveAttribute("aria-current", "page");

  // The shell's sidebar target names only the conversation; the open entry
  // still selects the exact message. Under Settings, the target stands.
  rerender(renderSection(conversation));
  expect(conversationRow()).toHaveAttribute("aria-current", "page");
  expect(exactMessageRow()).toHaveAttribute("aria-current", "page");
  // Leaving and returning to the message does not render the sidebar.
  navigate(conversation);
  expect(exactMessageRow()).not.toHaveAttribute("aria-current");
  navigate(message);
  expect(exactMessageRow()).toHaveAttribute("aria-current", "page");
  navigate({ version: 1, kind: "settings" });
  expect(conversationRow()).toHaveAttribute("aria-current", "page");
  expect(exactMessageRow()).not.toHaveAttribute("aria-current");

  navigate({ ...message, panel: "members" });
  rerender(renderSection({ ...message, panel: "members" }));
  expect(conversationRow()).toHaveAttribute("aria-current", "page");
  expect(exactMessageRow()).not.toHaveAttribute("aria-current");

  navigate({ ...conversation, messageId: "c".repeat(64) });
  rerender(renderSection({ ...conversation, messageId: "c".repeat(64) }));
  expect(conversationRow()).toHaveAttribute("aria-current", "page");
  expect(exactMessageRow()).not.toHaveAttribute("aria-current");

  rerender(
    renderSection({
      ...conversation,
      scope: { ...scope, communityOrigin: "https://other.example" },
    }),
  );
  expect(conversationRow()).not.toHaveAttribute("aria-current");
  expect(exactMessageRow()).not.toHaveAttribute("aria-current");
  expect(
    screen.getByRole("button", { name: "Other conversation" }),
  ).not.toHaveAttribute("aria-current");
  expect(
    screen.getByRole("button", { name: "Other community" }),
  ).toHaveAttribute("aria-current", "page");

  // Conversation rows in a plugin card take part in sidebar stepping in order,
  // while non-conversation page links in a card stay out of it.
  const pageRows: readonly SidebarSectionRow[] = [
    { id: "overview", label: "Overview page" },
  ];
  const pageEntry: RegisteredSidebarCard = makeEntry(
    "pages",
    {
      snapshot: () => pageRows,
      subscribe: () => () => {},
    },
    () => ({
      version: 1,
      kind: "page",
      pluginId: "example.overview",
      pageId: "main",
    }),
  );
  const sidebarScope = relayPartition(scope.communityOrigin, scope.viewer);
  const allEntries = [entry, pageEntry];
  const bothRegistry: SidebarSections = {
    ...registry,
    snapshot: () => allEntries,
  };
  const renderStepping = (target: OpenTarget, hostAlphaCurrent = false) => (
    <nav aria-label="Subscribed channels">
      <button
        type="button"
        data-channel-id="alpha"
        aria-current={hostAlphaCurrent ? "page" : undefined}
      >
        Host alpha
      </button>
      <ChannelSidebarDnd
        writable={false}
        onMove={() => {}}
        onReorder={() => {}}
        overlay={() => null}
      >
        <SidebarCard
          entry={entry}
          scope={sidebarScope}
          registry={bothRegistry}
          navigator={navigator}
          target={target}
          open
          onToggle={() => {}}
          groupIndex={0}
          reorderable={false}
          move={{}}
        />
        <SidebarCard
          entry={pageEntry}
          scope={sidebarScope}
          registry={bothRegistry}
          navigator={navigator}
          target={target}
          open
          onToggle={() => {}}
          groupIndex={1}
          reorderable={false}
          move={{}}
        />
      </ChannelSidebarDnd>
      <button type="button" data-channel-id="host-after">
        Host after
      </button>
    </nav>
  );
  // Same-scope whole-channel rows deduplicate with host rows for that channel,
  // while same-named channel IDs in another community or viewer scope stay
  // distinct stepping stops.
  navigate(conversation);
  rerender(renderStepping(conversation, true));
  expect(adjacentConversation("next", false)).toBe(
    screen.getByRole("button", { name: "Other community" }),
  );

  navigate(otherCommunity);
  rerender(renderStepping(otherCommunity));
  expect(adjacentConversation("previous", false)).toBe(conversationRow());
  expect(adjacentConversation("next", false)).toBe(
    screen.getByRole("button", { name: "Other viewer" }),
  );

  // Two inline thread destinations in one channel stay distinct for both
  // selection and stepping.
  navigate(inlineOne);
  rerender(renderStepping(inlineOne, true));
  const inlineOneRow = screen.getByRole("button", { name: "Inline thread 1" });
  const inlineTwoRow = screen.getByRole("button", { name: "Inline thread 2" });
  expect(conversationRow()).toHaveAttribute("aria-current", "page");
  expect(inlineOneRow).toHaveAttribute("aria-current", "page");
  expect(inlineTwoRow).not.toHaveAttribute("aria-current");
  expect(adjacentConversation("next", false)).toBe(inlineTwoRow);
  expect(adjacentConversation("previous", false)).toBe(
    screen.getByRole("button", { name: "Other viewer" }),
  );

  navigate(inlineTwo);
  rerender(renderStepping(inlineTwo, true));
  expect(inlineOneRow).not.toHaveAttribute("aria-current");
  expect(inlineTwoRow).toHaveAttribute("aria-current", "page");
  expect(adjacentConversation("previous", false)).toBe(inlineOneRow);
  expect(adjacentConversation("next", false)).toBe(exactMessageRow());

  // With Exact message open inside Conversation's channel, stepping is anchored
  // at Exact message rather than spanning from Conversation.
  navigate(message);
  rerender(renderStepping(message, true));
  expect(adjacentConversation("previous", false)).toBe(inlineTwoRow);
  expect(adjacentConversation("next", false)).toBe(
    screen.getByRole("button", { name: "Other conversation" }),
  );

  // From the last conversation row in the card, Next skips the page-only card
  // and lands on the host channel row below.
  const beta = { ...conversation, channelId: "beta" };
  navigate(beta);
  rerender(renderStepping(beta));
  expect(adjacentConversation("next", false)).toBe(
    screen.getByRole("button", { name: "Host after" }),
  );
});

it("preserves the receiver for an external row store", () => {
  const store: SidebarSectionContribution["rows"] & {
    rows: readonly SidebarSectionRow[];
    listeners: Set<() => void>;
  } = {
    rows: [row],
    listeners: new Set(),
    snapshot() {
      return this.rows;
    },
    subscribe(listener) {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    },
  };
  const entry = makeEntry("good", store);
  const registry: SidebarSections = {
    version: 1,
    snapshot: () => [entry],
    subscribe: () => () => {},
    register: () => {},
  };

  render(
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={() => null}
    >
      <SidebarCard
        entry={entry}
        registry={registry}
        navigator={navigatorAt(target)}
        target={target}
        open
        onToggle={() => {}}
        groupIndex={0}
        reorderable={false}
        move={{}}
      />
    </ChannelSidebarDnd>,
  );

  expect(screen.getByRole("button", { name: /Useful item/ })).toBeVisible();
  act(() => {
    store.rows = [row, { id: "later", label: "Later item" }];
    for (const listener of store.listeners) listener();
  });
  expect(screen.getByRole("button", { name: "Later item" })).toBeVisible();
});

it("draws a plugin's own card body in the host frame, with host rows", async () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const page: OpenTarget = {
    version: 1,
    kind: "page",
    pluginId: "fixture",
    pageId: "chart",
  };
  let fail = true;
  const refresh = {
    id: "refresh",
    label: "Refresh",
    icon: <span aria-hidden="true">↻</span>,
    count: 0,
    onSelect() {
      this.count += 1;
    },
  };
  const card = (
    id: string,
    component: NonNullable<RegisteredSidebarCard["component"]>,
  ): Extract<RegisteredSidebarCard, { component: unknown }> => ({
    id,
    title: id,
    icon: "C",
    component,
    key: `fixture/${id}`,
    pluginId: "fixture",
    revision: "one",
  });
  const chart: RegisteredSidebarCard = {
    ...card("Chart", ({ Row, open }) => {
      if (fail) throw new Error("fixture body failed");
      return (
        <>
          <svg role="img" aria-label="Weekly chart" />
          <button type="button" onClick={() => open(page)}>
            Open chart
          </button>
          <Row label="Today" trailing="3" destination={target} />
        </>
      );
    }),
    actions: [refresh],
  };
  const pending = card("Pending", () => {
    throw new Promise(() => {});
  });
  const registry: SidebarSections = {
    version: 1,
    snapshot: () => [pending, chart],
    subscribe: () => () => {},
    register: () => {},
  };
  const open = vi.fn().mockResolvedValue({ status: "opened" });
  render(
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={() => null}
    >
      {[pending, chart].map((entry, index) => (
        <SidebarCard
          key={entry.key}
          entry={entry}
          registry={registry}
          navigator={navigatorAt(target, open)}
          target={target}
          open
          onToggle={() => {}}
          groupIndex={index}
          reorderable={false}
          move={{}}
        />
      ))}
    </ChannelSidebarDnd>,
  );

  // A body that never resolves leaves its frame and its siblings in place.
  expect(screen.getByText("Pending")).toBeVisible();
  expect(screen.getByText(/Chart is unavailable/)).toBeVisible();
  fail = false;
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Retry" }));
  expect(screen.getByRole("img", { name: "Weekly chart" })).toBeVisible();
  const today = screen.getByRole("button", { name: /Today/ });
  expect(today).toHaveAttribute("aria-current", "page");
  await user.click(today);
  expect(open).toHaveBeenLastCalledWith(target);
  await user.click(screen.getByRole("button", { name: "Refresh" }));
  expect(refresh.count).toBe(1);
  expect(
    screen.queryByText("This sidebar action couldn’t finish."),
  ).not.toBeInTheDocument();
  open.mockResolvedValueOnce({ status: "failed", reason: "not-found" });
  await user.click(screen.getByRole("button", { name: "Open chart" }));
  expect(open).toHaveBeenLastCalledWith(page);
  expect(
    await screen.findByText("This sidebar action couldn’t finish."),
  ).toBeInTheDocument();
  consoleError.mockRestore();
});

it("draws a card registered without a header as its body alone", () => {
  const entry: RegisteredSidebarCard = {
    id: "agenda",
    title: "Agenda",
    header: false,
    component: () => <p>Standup at 10:30</p>,
    key: "fixture/agenda",
    pluginId: "fixture",
    revision: "one",
  };
  render(
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={() => null}
    >
      <SidebarCard
        entry={entry}
        registry={{ snapshot: () => [entry] }}
        navigator={navigatorAt(target)}
        target={target}
        // Collapsed before it dropped its header: nothing could reopen it.
        open={false}
        onToggle={() => {}}
        groupIndex={0}
        reorderable={false}
        move={{}}
      />
    </ChannelSidebarDnd>,
  );

  expect(screen.getByRole("group", { name: "Agenda" })).toBeVisible();
  expect(screen.getByText("Standup at 10:30")).toBeVisible();
  expect(screen.queryByText("Agenda")).not.toBeInTheDocument();
});

it("moves a card without a header by its body, but not from its fields", async () => {
  const checked = vi.fn();
  const entry: RegisteredSidebarCard = {
    id: "agenda",
    title: "Agenda",
    header: false,
    component: () => (
      <>
        <p>Standup at 10:30</p>
        <input aria-label="Note" />
        <input type="checkbox" aria-label="Done" onClick={checked} />
      </>
    ),
    key: "fixture/agenda",
    pluginId: "fixture",
    revision: "one",
  };
  render(
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={() => null}
    >
      <SidebarCard
        entry={entry}
        registry={{ snapshot: () => [entry] }}
        navigator={navigatorAt(target)}
        target={target}
        open
        onToggle={() => {}}
        groupIndex={0}
        reorderable
        move={{}}
      />
    </ChannelSidebarDnd>,
  );
  const card = screen.getByRole("group", { name: "Agenda" });
  const pull = (from: Element) => {
    fireEvent.pointerDown(from, {
      isPrimary: true,
      button: 0,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerMove(document, {
      isPrimary: true,
      clientX: 0,
      clientY: 20,
    });
  };
  const dragging = () => card.closest("[data-section-dragging]") !== null;
  pull(screen.getByRole("textbox", { name: "Note" }));
  expect(dragging()).toBe(false);
  fireEvent.pointerUp(document);
  pull(screen.getByText("Standup at 10:30"));
  expect(dragging()).toBe(true);
  fireEvent.pointerUp(document);
  // dnd-kit itself swallows clicks for 50 ms after a drag ends.
  await act(() => new Promise((resolve) => setTimeout(resolve, 60)));

  // A field's next press starts no move, yet its click still lands.
  const done = screen.getByRole("checkbox", { name: "Done" });
  fireEvent.pointerDown(done, { isPrimary: true, button: 0 });
  fireEvent.pointerUp(done);
  fireEvent.click(done, { detail: 1 });
  expect(checked).toHaveBeenCalledOnce();
  expect(done).toBeChecked();
});

it("marks unpadded titled and headerless cards and restores the padded titled frame on failure", async () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  let fail = true;
  const titled: RegisteredSidebarCard = {
    id: "scene",
    title: "Scene",
    padding: false,
    component: () => <p>Full-bleed canvas</p>,
    key: "fixture/scene",
    pluginId: "fixture",
    revision: "one",
  };
  const headerless: RegisteredSidebarCard = {
    id: "widget",
    title: "Widget",
    header: false,
    padding: false,
    component: () => {
      if (fail) throw new Error("widget crashed");
      return <p>Widget ready</p>;
    },
    key: "fixture/widget",
    pluginId: "fixture",
    revision: "one",
  };
  const registry = { snapshot: () => [titled, headerless] };
  render(
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={() => null}
    >
      <SidebarCard
        entry={titled}
        registry={registry}
        navigator={navigatorAt(target)}
        target={target}
        open
        onToggle={() => {}}
        groupIndex={0}
        reorderable={false}
        move={{}}
      />
      <SidebarCard
        entry={headerless}
        registry={registry}
        navigator={navigatorAt(target)}
        target={target}
        open
        onToggle={() => {}}
        groupIndex={1}
        reorderable={false}
        move={{}}
      />
    </ChannelSidebarDnd>,
  );

  const titledCard = screen
    .getByText("Full-bleed canvas")
    .closest("[data-sidebar-card]");
  expect(titledCard).toHaveAttribute("data-sidebar-unpadded");
  expect(titledCard).not.toHaveAttribute("data-sidebar-headerless");

  // A crashing unpadded headerless card falls back to a normal padded titled card.
  const fallbackCard = screen
    .getByText(/Widget is unavailable/)
    .closest("[data-sidebar-card]");
  expect(fallbackCard).not.toHaveAttribute("data-sidebar-unpadded");
  expect(fallbackCard).not.toHaveAttribute("data-sidebar-headerless");

  fail = false;
  await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
  const recoveredCard = screen
    .getByRole("group", { name: "Widget" })
    .closest("[data-sidebar-card]");
  expect(recoveredCard).toHaveAttribute("data-sidebar-unpadded");
  expect(recoveredCard).toHaveAttribute("data-sidebar-headerless");
  expect(screen.getByText("Widget ready")).toBeVisible();
  consoleError.mockRestore();
});

it("marks the drag preview unpadded only for unpadded headerless cards", async () => {
  const unpaddedHeaderless: RegisteredSidebarCard = {
    id: "bleed",
    title: "Bleed",
    header: false,
    padding: false,
    component: () => <p>Full-bleed body</p>,
    key: "fixture/bleed",
    pluginId: "fixture",
    revision: "one",
  };
  const unpaddedTitled: RegisteredSidebarCard = {
    id: "titled",
    title: "Titled",
    padding: false,
    component: () => <p>Titled bleed body</p>,
    key: "fixture/titled",
    pluginId: "fixture",
    revision: "one",
  };
  const registry = { snapshot: () => [unpaddedHeaderless, unpaddedTitled] };
  render(
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={(id) => id}
    >
      <SidebarCard
        entry={unpaddedHeaderless}
        registry={registry}
        navigator={navigatorAt(target)}
        target={target}
        open
        onToggle={() => {}}
        groupIndex={0}
        reorderable
        move={{}}
      />
      <SidebarCard
        entry={unpaddedTitled}
        registry={registry}
        navigator={navigatorAt(target)}
        target={target}
        open
        onToggle={() => {}}
        groupIndex={1}
        reorderable
        move={{}}
      />
    </ChannelSidebarDnd>,
  );

  const pull = (from: Element) => {
    fireEvent.pointerDown(from, {
      isPrimary: true,
      button: 0,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerMove(document, {
      isPrimary: true,
      clientX: 0,
      clientY: 20,
    });
  };

  pull(screen.getByText("Full-bleed body"));
  const headerlessPreview = document.querySelector("[data-card-drag-preview]");
  expect(headerlessPreview).toHaveAttribute("data-fit");
  expect(headerlessPreview).toHaveAttribute("data-unpadded");
  fireEvent.pointerUp(document);

  const titledSummary = screen.getByText("Titled").closest("summary");
  if (!titledSummary) throw new Error("Titled summary unavailable");
  pull(titledSummary);
  const titledPreview = document.querySelector("[data-card-drag-preview]");
  expect(titledPreview).not.toHaveAttribute("data-fit");
  expect(titledPreview).not.toHaveAttribute("data-unpadded");
  fireEvent.pointerUp(document);
  // dnd-kit itself swallows clicks for 50 ms after a drag ends.
  await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
});

it("shows a card body's menu actions in its header's More actions menu", async () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const edit = vi.fn();
  let items: unknown = [{ id: "edit", label: "Edit filter…", onSelect: edit }];
  let setItems: ((next: unknown) => void) | undefined;
  const Body = ({ setMenuActions }: SidebarCardBodyProps) => {
    const [current, setCurrent] = useState(items);
    setItems = setCurrent;
    useEffect(() => {
      setMenuActions?.(current as never);
    }, [current, setMenuActions]);
    return <p>Filtered rows</p>;
  };
  const entry: RegisteredSidebarCard = {
    id: "for-you",
    title: "For You",
    component: Body,
    key: "fixture/for-you",
    pluginId: "fixture",
    revision: "one",
  };
  const card = (reorderable: boolean) => (
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={() => null}
    >
      <SidebarCard
        entry={entry}
        registry={{ snapshot: () => [entry] }}
        navigator={navigatorAt(target)}
        target={target}
        open
        onToggle={() => {}}
        groupIndex={0}
        reorderable={reorderable}
        move={{ down: vi.fn() }}
      />
    </ChannelSidebarDnd>
  );
  const { rerender } = render(card(false));
  const user = userEvent.setup();
  const more = { name: "More actions for For You" };

  // A card that cannot move still shows its body's items, without Move.
  await user.click(await screen.findByRole("button", more));
  const editItem = await screen.findByRole("menuitem", {
    name: "Edit filter…",
  });
  expect(
    screen.queryByRole("menuitem", { name: "Move down" }),
  ).not.toBeInTheDocument();
  await user.click(editItem);
  await waitFor(() => expect(edit).toHaveBeenCalledOnce());

  // A card that can move lists its body's items after Move up and Move down.
  rerender(card(true));
  await user.click(screen.getByRole("button", more));
  await screen.findByRole("menuitem", { name: "Move down" });
  const names = screen.getAllByRole("menuitem").map((item) => item.textContent);
  expect(names.indexOf("Edit filter…")).toBeGreaterThan(
    names.indexOf("Move down"),
  );
  await user.keyboard("{Escape}");

  // Clearing the items removes the menu from a card that cannot move.
  rerender(card(false));
  act(() => setItems?.([]));
  expect(screen.queryByRole("button", more)).not.toBeInTheDocument();

  // Invalid items fail the card into its Retry frame.
  act(() => setItems?.([{ id: "edit", label: "", onSelect: edit }]));
  expect(screen.getByText(/For You is unavailable/)).toBeVisible();
  items = [];
  consoleError.mockRestore();
});

it("gives a card without a header no menu actions", () => {
  const seen = vi.fn();
  const entry: RegisteredSidebarCard = {
    id: "agenda",
    title: "Agenda",
    header: false,
    component: ({ setMenuActions }) => {
      seen(setMenuActions);
      return <p>Standup</p>;
    },
    key: "fixture/agenda",
    pluginId: "fixture",
    revision: "one",
  };
  render(
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={() => null}
    >
      <SidebarCard
        entry={entry}
        registry={{ snapshot: () => [entry] }}
        navigator={navigatorAt(target)}
        target={target}
        open
        onToggle={() => {}}
        groupIndex={0}
        reorderable={false}
        move={undefined}
      />
    </ChannelSidebarDnd>,
  );
  expect(seen).toHaveBeenCalledWith(undefined);
});

it("settles a body that sets fresh menu actions on every render", async () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const select = vi.fn();
  const entry: RegisteredSidebarCard = {
    id: "busy",
    title: "Busy",
    component: function Busy({ setMenuActions }) {
      const [clicks, setClicks] = useState(0);
      // A fresh list and callback on every render, with no dependencies.
      useEffect(() => {
        setMenuActions?.([
          { id: "go", label: `Go ${clicks}`, onSelect: () => select(clicks) },
        ]);
      });
      return (
        <button type="button" onClick={() => setClicks((n) => n + 1)}>
          Count
        </button>
      );
    },
    key: "fixture/busy",
    pluginId: "fixture",
    revision: "one",
  };
  render(
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={() => null}
    >
      <SidebarCard
        entry={entry}
        registry={{ snapshot: () => [entry] }}
        navigator={navigatorAt(target)}
        target={target}
        open
        onToggle={() => {}}
        groupIndex={0}
        reorderable={false}
        move={undefined}
      />
    </ChannelSidebarDnd>,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Count" }));
  await user.click(
    await screen.findByRole("button", { name: "More actions for Busy" }),
  );
  // The menu shows the body's latest item, and it runs the latest callback.
  await user.click(await screen.findByRole("menuitem", { name: "Go 1" }));
  await waitFor(() => expect(select).toHaveBeenCalledWith(1));
  // A publishing loop hangs or makes React log "Maximum update depth
  // exceeded"; the card stays up and nothing is logged.
  expect(screen.queryByText(/Busy is unavailable/)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Count" })).toBeVisible();
  expect(consoleError).not.toHaveBeenCalled();
  consoleError.mockRestore();
});

it("drops a nested publisher's items when it unmounts, and fails the card on bad items from a handler", async () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  let showEditor: ((shown: boolean) => void) | undefined;
  function Editor({ set }: { set: SidebarCardBodyProps["setMenuActions"] }) {
    useEffect(() => {
      set?.([{ id: "edit", label: "Edit filter…", onSelect: () => {} }]);
      return () => set?.([]);
    }, [set]);
    return (
      <button
        type="button"
        onClick={() => {
          try {
            // A sparse list: its first slot is a hole.
            const sparse = new Array(2);
            sparse[1] = { id: "x", label: "X", onSelect: () => {} };
            set?.(sparse);
          } catch {
            // The plugin swallows the error; the card still fails.
          }
        }}
      >
        Break menu
      </button>
    );
  }
  const entry: RegisteredSidebarCard = {
    id: "docked",
    title: "Docked",
    component: function Docked({ setMenuActions }) {
      const [shown, setShown] = useState(true);
      showEditor = setShown;
      return shown ? <Editor set={setMenuActions} /> : <p>Fallback</p>;
    },
    key: "fixture/docked",
    pluginId: "fixture",
    revision: "one",
  };
  render(
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={() => null}
    >
      <SidebarCard
        entry={entry}
        registry={{ snapshot: () => [entry] }}
        navigator={navigatorAt(target)}
        target={target}
        open
        onToggle={() => {}}
        groupIndex={0}
        reorderable={false}
        move={undefined}
      />
    </ChannelSidebarDnd>,
  );
  const more = { name: "More actions for Docked" };
  expect(await screen.findByRole("button", more)).toBeInTheDocument();
  act(() => showEditor?.(false));
  expect(screen.getByText("Fallback")).toBeVisible();
  expect(screen.queryByRole("button", more)).not.toBeInTheDocument();

  act(() => showEditor?.(true));
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Break menu" }));
  expect(screen.getByText(/Docked is unavailable/)).toBeVisible();
  consoleError.mockRestore();
});

it("offers no menu actions while the body is suspended", async () => {
  const save = vi.fn();
  let selected = "A";
  const listeners = new Set<() => void>();
  const select = (next: string) => {
    selected = next;
    for (const listener of listeners) listener();
  };
  let release: (() => void) | undefined;
  let pending: Promise<void> | undefined;
  const entry: RegisteredSidebarCard = {
    id: "messages",
    title: "Messages",
    component: function Messages({ setMenuActions }) {
      const message = useSyncExternalStore(
        (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        () => selected,
      );
      if (message === "B" && release) {
        pending ??= new Promise<void>((resolve) => {
          const done = release;
          release = () => {
            done?.();
            resolve();
          };
        });
        throw pending;
      }
      useEffect(() => {
        setMenuActions?.([
          { id: "save", label: "Save message", onSelect: () => save(message) },
        ]);
        return () => setMenuActions?.([]);
      }, [message, setMenuActions]);
      return <p>Message {message}</p>;
    },
    key: "fixture/messages",
    pluginId: "fixture",
    revision: "one",
  };
  render(
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={() => null}
    >
      <SidebarCard
        entry={entry}
        registry={{ snapshot: () => [entry] }}
        navigator={navigatorAt(target)}
        target={target}
        open
        onToggle={() => {}}
        groupIndex={0}
        reorderable={false}
        move={undefined}
      />
    </ChannelSidebarDnd>,
  );
  const more = { name: "More actions for Messages" };
  expect(await screen.findByRole("button", more)).toBeInTheDocument();

  // B is loading: A's command must not be offered.
  release = () => {
    release = undefined;
  };
  act(() => select("B"));
  expect(screen.queryByRole("button", more)).not.toBeInTheDocument();

  await act(async () => {
    release?.();
    await pending;
  });
  expect(await screen.findByText("Message B")).toBeVisible();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", more));
  await user.click(
    await screen.findByRole("menuitem", { name: "Save message" }),
  );
  await waitFor(() => expect(save).toHaveBeenCalledWith("B"));
  expect(save).not.toHaveBeenCalledWith("A");
});
