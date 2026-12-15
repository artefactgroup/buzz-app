// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { MenuItem } from "../../shared/design-system/ui/Menu";
import type { Navigation } from "../navigation/controller";
import type { OpenTarget } from "../navigation/targets";
import type { ChannelSummary } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import type {
  RegisteredSidebarCard,
  SidebarCardState,
  SidebarSectionContribution,
  SidebarSectionRow,
  SidebarSections,
} from "./sidebar-sections-service";
import { SidebarCard, type SidebarCardConversationHost } from "./SidebarCard";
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

function conversationHostFixture(
  channels: readonly ChannelSummary[],
  {
    attentionChannelId,
    menuItemLabel = "Native action",
    onNativeAction = vi.fn(),
  }: {
    attentionChannelId?: string;
    menuItemLabel?: string;
    onNativeAction?: () => void;
  } = {},
): SidebarCardConversationHost {
  const noTyping = Object.freeze([]);
  const profiles = new Map();
  const prefs = { data: { muted: [] as string[] } };
  const agentSnap = {
    status: "listening" as const,
    records: [],
    turns: [],
    typing: [],
    trimmed: 0,
  };
  const agentChoicesSnap = { identities: [] };
  const inboxSnap = {
    status: "ready" as const,
    items: attentionChannelId
      ? [
          {
            channelId: attentionChannelId,
            messageId: "d".repeat(64),
            kind: "mention" as const,
            unreadCount: 1,
            createdAt: 1,
          },
        ]
      : [],
    freshness: "observed" as const,
  };
  const unreadByChannel = new Map<
    string,
    ReturnType<RelaySession["unread"]["snapshot"]>
  >();
  const activityByChannel = new Map<
    string,
    ReturnType<RelaySession["unread"]["activity"]>
  >();
  for (const channel of channels) {
    unreadByChannel.set(channel.id, {
      target: { kind: "channel", channelId: channel.id },
      observedCount: channel.id === attentionChannelId ? 2 : 0,
      attentionCount: channel.id === attentionChannelId ? 1 : 0,
      coverage: "observed",
      freshness: "observed",
      manual: "none",
    });
    activityByChannel.set(channel.id, {
      channelId: channel.id,
      items: [],
      coverage: "observed",
      freshness: "observed",
    });
  }
  const session = {
    channels: { prepare: vi.fn() },
    channelDetails: {
      available: true,
      snapshot: () => undefined,
      subscribe: () => () => {},
      load: vi.fn().mockImplementation(async (id: string) => {
        const channel = channels.find((item) => item.id === id);
        return {
          id,
          name: channel?.name ?? id,
          channelType: channel?.channelType ?? "solo",
          visibility: "private" as const,
          canEdit: true,
          labels: [],
          revision: 1,
        };
      }),
      update: vi.fn().mockResolvedValue(undefined),
    },
    sidebarPreferences: {
      snapshot: () => prefs,
      subscribe: () => () => {},
    },
    agentActivity: {
      subscribe: () => () => {},
      snapshot: () => agentSnap,
    },
    agentChoices: {
      subscribe: () => () => {},
      snapshot: () => agentChoicesSnap,
    },
    memberAdministration: {
      subscribe: () => () => {},
      snapshot: () => undefined,
    },
    media: (url: string) => url,
    profiles: {
      snapshot: () => profiles,
      subscribe: () => () => {},
    },
    typing: { snapshot: () => noTyping, subscribe: () => () => {} },
    unread: {
      snapshot: (t: { channelId: string }) => unreadByChannel.get(t.channelId),
      subscribe: () => () => {},
      activity: (channelId: string) => activityByChannel.get(channelId),
      inbox: () => inboxSnap,
      subscribeInbox: () => () => {},
      subscribeActivity: () => () => {},
    },
  } as unknown as RelaySession;

  return {
    session,
    channels,
    dmProfiles: new Map(),
    dmAgents: new Map(),
    workingChannels: new Set(),
    menuItems: (channel, { onRename }) => [
      ...(onRename
        ? [
            <MenuItem key="rename" onClick={onRename}>
              Rename
            </MenuItem>,
          ]
        : []),
      <MenuItem
        key="native"
        onClick={() => {
          onNativeAction();
        }}
      >
        {`${menuItemLabel} ${channel.name}`}
      </MenuItem>,
    ],
  };
}

it("hides and reveals a card from its state observable, renders header metadata, and handles collapsible: false", () => {
  let stateValue: SidebarCardState = { hidden: true, metadata: "0" };
  const listeners = new Set<() => void>();
  const entry: RegisteredSidebarCard = {
    id: "queue",
    title: "Review queue",
    collapsible: false,
    state: {
      // Return a fresh object every time to verify snapshot caching never loops.
      snapshot: () => ({ ...stateValue }),
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    component: () => <p>Active items</p>,
    key: "fixture/queue",
    pluginId: "fixture",
    revision: "one",
  };
  const registry = { snapshot: () => [entry] };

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
        // Even when persisted as collapsed, collapsible: false stays expanded.
        open={false}
        onToggle={() => {}}
        groupIndex={0}
        reorderable
        move={{}}
      />
    </ChannelSidebarDnd>,
  );

  expect(screen.queryByText("Review queue")).toBeNull();
  expect(screen.queryByText("Active items")).toBeNull();

  act(() => {
    stateValue = { hidden: false, metadata: "3" };
    for (const listener of listeners) listener();
  });

  expect(screen.getByText("Review queue")).toBeVisible();
  expect(screen.getByText("Active items")).toBeVisible();
  expect(screen.getByText("3")).toHaveAttribute("data-card-metadata");
  const card = document.querySelector(
    '[data-sidebar-section="plugin:fixture/queue"]',
  );
  expect(card?.querySelector("details > summary")).toBeNull();
  expect(card?.querySelector("[data-sidebar-static-heading]")).not.toBeNull();
});

it("degrades safely when a card state snapshot throws", () => {
  const entry: RegisteredSidebarCard = {
    id: "faulty-state",
    title: "Resilient card",
    state: {
      snapshot() {
        throw new Error("state failed");
      },
      subscribe: () => () => {},
    },
    component: () => <p>Still visible</p>,
    key: "fixture/faulty-state",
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
        move={{}}
      />
    </ChannelSidebarDnd>,
  );

  expect(screen.getByText("Resilient card")).toBeVisible();
  expect(screen.getByText("Still visible")).toBeVisible();
});

it("renders host-drawn conversation rows with subtitle, trailing slot, deep-link Open channel, hover actions, and native menu", async () => {
  const viewer = "a".repeat(64);
  const communityOrigin = "https://relay.example";
  const scope = relayPartition(communityOrigin, viewer);
  const threadRootId = "b".repeat(64);
  const messageId = "c".repeat(64);
  const current: OpenTarget = {
    version: 1,
    kind: "conversation",
    channelId: "alpha",
    scope: { viewer, communityOrigin },
  };
  const open = vi.fn().mockResolvedValue({ status: "opened" });
  const quickAction = vi.fn();
  const menuChoice = vi.fn();
  const nativeAction = vi.fn();
  const host = conversationHostFixture(
    [
      { id: "alpha", name: "alpha", channelType: "stream" },
      { id: "beta", name: "beta", channelType: "stream" },
    ],
    { attentionChannelId: "alpha", onNativeAction: nativeAction },
  );

  const entry: RegisteredSidebarCard = {
    id: "follow-ups",
    title: "Follow-ups",
    component: ({ Row }) => (
      <>
        <Row
          conversation={{
            channelId: "alpha",
            open: { threadRootId, messageId },
            actions: [
              {
                id: "done",
                label: "Mark complete",
                icon: <span aria-hidden="true">✓</span>,
                onSelect: quickAction,
              },
              {
                id: "defer",
                label: "Defer item",
                icon: <span aria-hidden="true">⏱</span>,
                onSelect: () => {},
                menu: () => [
                  {
                    id: "later",
                    label: "Later today",
                    group: "Schedule",
                    onSelect: menuChoice,
                  },
                ],
              },
            ],
          }}
          subtitle="Can you review the release notes?"
          trailing="4m"
        />
        <Row
          conversation={{
            channelId: "beta",
            threadRootId,
          }}
          label="Release checklist"
          subtitle="2 replies"
        />
      </>
    ),
    key: "fixture/follow-ups",
    pluginId: "fixture",
    revision: "one",
  };

  render(
    <nav aria-label="Subscribed channels">
      <ChannelSidebarDnd
        writable={false}
        onMove={() => {}}
        onReorder={() => {}}
        overlay={() => null}
      >
        <SidebarCard
          entry={entry}
          registry={{ snapshot: () => [entry] }}
          scope={scope}
          navigator={navigatorAt(current, open)}
          target={current}
          open
          onToggle={() => {}}
          groupIndex={0}
          reorderable={false}
          move={{}}
          conversationHost={host}
        />
      </ChannelSidebarDnd>
    </nav>,
  );

  const alphaRow = document.querySelector<HTMLButtonElement>(
    'button[data-sidebar-row-id="alpha"]',
  );
  expect(alphaRow).not.toBeNull();
  expect(alphaRow).toHaveAttribute("data-sidebar-channel-id", "alpha");
  // Whole-channel row with open deep-link stays selected whenever the channel is open.
  expect(alphaRow).toHaveAttribute("aria-current", "page");
  expect(alphaRow).toHaveTextContent("alpha");
  expect(alphaRow).toHaveTextContent("Can you review the release notes?");
  expect(alphaRow).toHaveTextContent("4m");
  expect(alphaRow?.querySelector("[data-channel-needs-you]")).not.toBeNull();

  // Thread-only row has its own sidebar row id, no sidebar-channel-id, and is not selected.
  const threadRow = [
    ...document.querySelectorAll<HTMLButtonElement>(
      "button[data-sidebar-row-id]",
    ),
  ].find((row) => row.dataset.sidebarRowId !== "alpha");
  expect(threadRow).toBeDefined();
  expect(threadRow).not.toHaveAttribute("data-sidebar-channel-id");
  expect(threadRow).not.toHaveAttribute("aria-current");
  expect(threadRow).toHaveTextContent("Release checklist");

  // Keyboard stepping walks from the whole-channel card row to the thread-only card row.
  expect(adjacentConversation("next", false)).toBe(threadRow);

  const user = userEvent.setup();
  if (!alphaRow) throw new Error("expected alpha row");
  // Clicking the deep-linked whole-channel row opens the specified thread/message.
  await user.click(alphaRow);
  expect(open).toHaveBeenCalledWith({
    version: 1,
    kind: "conversation",
    channelId: "alpha",
    messageId,
    threadRootId,
    messageLink: "thread",
    scope: { viewer, communityOrigin },
  });

  // Direct hover action runs without triggering row click.
  open.mockClear();
  await user.click(screen.getByRole("button", { name: "Mark complete" }));
  expect(quickAction).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();

  // Dropdown hover action opens its menu and runs the chosen option.
  await user.click(screen.getByRole("button", { name: "Defer item" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Later today" }),
  );
  expect(menuChoice).toHaveBeenCalledOnce();

  // Native overflow menu includes "Open channel" for deep-linked rows plus host items.
  await user.click(screen.getByRole("button", { name: "Actions for alpha" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Open channel" }),
  );
  expect(open).toHaveBeenCalledWith({
    version: 1,
    kind: "conversation",
    channelId: "alpha",
    scope: { viewer, communityOrigin },
  });

  await user.click(screen.getByRole("button", { name: "Actions for alpha" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Native action alpha" }),
  );
  expect(nativeAction).toHaveBeenCalledOnce();

  // Thread-only row menu does not include "Open channel".
  await user.click(
    screen.getByRole("button", { name: "Actions for Release checklist" }),
  );
  expect(
    await screen.findByRole("menuitem", { name: "Native action beta" }),
  ).toBeVisible();
  expect(screen.queryByRole("menuitem", { name: "Open channel" })).toBeNull();
});

it("supports in-place Solo chat rename inside a sidebar card conversation row", async () => {
  const viewer = "a".repeat(64);
  const communityOrigin = "https://relay.example";
  const scope = relayPartition(communityOrigin, viewer);
  const host = conversationHostFixture([
    { id: "chat-1", name: "Scratch notes", channelType: "solo" },
  ]);
  const entry: RegisteredSidebarCard = {
    id: "solo-queue",
    title: "Active chats",
    component: ({ Row }) => <Row conversation={{ channelId: "chat-1" }} />,
    key: "fixture/solo-queue",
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
        scope={scope}
        navigator={navigatorAt(target)}
        target={target}
        open
        onToggle={() => {}}
        groupIndex={0}
        reorderable={false}
        move={{}}
        conversationHost={host}
      />
    </ChannelSidebarDnd>,
  );

  const user = userEvent.setup();
  await user.click(
    screen.getByRole("button", { name: "Actions for Scratch notes" }),
  );
  await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
  expect(
    screen.getByRole("form", { name: "Rename Scratch notes" }),
  ).toBeVisible();
});

it("selects a thread-only card row when opened inline over another channel", () => {
  const viewer = "a".repeat(64);
  const communityOrigin = "https://relay.example";
  const scope = relayPartition(communityOrigin, viewer);
  const rootId = "c".repeat(64);
  const host = conversationHostFixture([
    { id: "alpha", name: "alpha", channelType: "stream" },
    { id: "beta", name: "beta", channelType: "stream" },
  ]);
  const entry: RegisteredSidebarCard = {
    id: "threads",
    title: "Threads",
    component: ({ Row }) => (
      <>
        <Row
          conversation={{ channelId: "alpha", threadRootId: rootId }}
          label="Alpha thread"
        />
        <Row
          conversation={{ channelId: "beta", threadRootId: rootId }}
          label="Beta thread"
        />
      </>
    ),
    key: "fixture/threads",
    pluginId: "fixture",
    revision: "one",
  };
  const inlineTarget: OpenTarget = {
    version: 1,
    kind: "conversation",
    channelId: "alpha",
    inlineChannel: "beta",
    inline: rootId,
    scope: { communityOrigin, viewer },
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
        scope={scope}
        navigator={navigatorAt(inlineTarget)}
        target={inlineTarget}
        open
        onToggle={() => {}}
        groupIndex={0}
        reorderable={false}
        move={{}}
        conversationHost={host}
      />
    </ChannelSidebarDnd>,
  );

  expect(screen.getByRole("button", { name: "Beta thread" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(
    screen.getByRole("button", { name: "Alpha thread" }),
  ).not.toHaveAttribute("aria-current");
});

it("surfaces read-action pending and failure states inside the card row menu", async () => {
  const viewer = "a".repeat(64);
  const communityOrigin = "https://relay.example";
  const scope = relayPartition(communityOrigin, viewer);
  let rejectRead!: (error: Error) => void;
  const baseHost = conversationHostFixture([
    { id: "alpha", name: "alpha", channelType: "stream" },
  ]);
  const host: SidebarCardConversationHost = {
    ...baseHost,
    menuItems: (_channel, { surface }) => [
      <MenuItem
        key="mark-read"
        closeOnClick={false}
        disabled={surface.pending}
        onClick={() =>
          void surface.runRead(
            () =>
              new Promise((_resolve, reject) => {
                rejectRead = reject;
              }),
          )
        }
      >
        Mark as read
      </MenuItem>,
    ],
  };
  const entry: RegisteredSidebarCard = {
    id: "queue",
    title: "Queue",
    component: ({ Row }) => <Row conversation={{ channelId: "alpha" }} />,
    key: "fixture/queue",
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
        scope={scope}
        navigator={navigatorAt(target)}
        target={target}
        open
        onToggle={() => {}}
        groupIndex={0}
        reorderable={false}
        move={{}}
        conversationHost={host}
      />
    </ChannelSidebarDnd>,
  );

  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Actions for alpha" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Mark as read" }),
  );
  const menu = screen.getByRole("menu", { name: "Actions for alpha" });
  expect(within(menu).getByRole("status")).toHaveTextContent("Saving…");
  expect(
    within(menu).getByRole("menuitem", { name: "Mark as read" }),
  ).toHaveAttribute("aria-disabled", "true");
  await act(async () => rejectRead(new Error("Read journal failed")));
  expect(await within(menu).findByRole("alert")).toHaveTextContent(
    "Read journal failed",
  );
  await user.keyboard("{Escape}");
  await user.click(screen.getByRole("button", { name: "Actions for alpha" }));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("claims whole-channel rows while open and classifies collapse, fallback and unload releases", () => {
  const viewer = "a".repeat(64);
  const communityOrigin = "https://relay.example";
  const scope = relayPartition(communityOrigin, viewer);
  const claimed: Array<{
    channelId: string;
    released?: boolean | undefined;
    holdEligible?: boolean | undefined;
  }> = [];
  const baseHost = conversationHostFixture([
    { id: "alpha", name: "alpha", channelType: "stream" },
    { id: "beta", name: "beta", channelType: "stream" },
  ]);
  const host: SidebarCardConversationHost = {
    ...baseHost,
    claimConversation: (channelId) => {
      const record: {
        channelId: string;
        released?: boolean | undefined;
        holdEligible?: boolean | undefined;
      } = {
        channelId,
      };
      claimed.push(record);
      return (options) => {
        record.released = true;
        record.holdEligible = options?.holdEligible;
      };
    },
  };

  let showAlpha = true;
  let shouldThrow = false;
  const entry: RegisteredSidebarCard = {
    id: "queue",
    title: "Queue",
    component: ({ Row }) => {
      if (shouldThrow) throw new Error("boom");
      return (
        <>
          {showAlpha && (
            <Row
              conversation={{
                channelId: "alpha",
                open: { threadRootId: "root-1" },
                claim: true,
              }}
            />
          )}
          <Row
            conversation={{
              channelId: "beta",
              threadRootId: "root-2",
              claim: true,
            }}
          />
        </>
      );
    },
    key: "fixture/queue",
    pluginId: "fixture",
    revision: "one",
  };
  let registered: readonly RegisteredSidebarCard[] = [entry];
  const registry = { snapshot: () => registered };

  const renderCard = (open: boolean) => (
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={() => null}
    >
      <SidebarCard
        entry={entry}
        registry={registry}
        scope={scope}
        navigator={navigatorAt(target)}
        target={target}
        open={open}
        onToggle={() => {}}
        groupIndex={0}
        reorderable={false}
        move={{}}
        conversationHost={host}
      />
    </ChannelSidebarDnd>
  );

  // Deep-linked whole-channel row claims; thread-only row with claim: true does not.
  const { rerender } = render(renderCard(true));
  expect(claimed).toEqual([{ channelId: "alpha" }]);

  // Collapsing releases without hold eligibility.
  rerender(renderCard(false));
  expect(claimed[0]).toEqual({
    channelId: "alpha",
    released: true,
    holdEligible: false,
  });

  // Re-expanding claims again; dropping a single row while open is hold-eligible.
  rerender(renderCard(true));
  expect(claimed).toHaveLength(2);
  showAlpha = false;
  rerender(renderCard(true));
  expect(claimed[1]).toEqual({
    channelId: "alpha",
    released: true,
    holdEligible: true,
  });

  // Error fallback releases without hold eligibility.
  showAlpha = true;
  rerender(renderCard(true));
  expect(claimed).toHaveLength(3);
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    shouldThrow = true;
    rerender(renderCard(true));
  } finally {
    consoleError.mockRestore();
  }
  expect(claimed[2]).toEqual({
    channelId: "alpha",
    released: true,
    holdEligible: false,
  });

  // Recovery via Retry re-claims, and plugin unload releases without hold eligibility.
  shouldThrow = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(claimed).toHaveLength(4);
  registered = [];
  rerender(
    <ChannelSidebarDnd
      writable={false}
      onMove={() => {}}
      onReorder={() => {}}
      overlay={() => null}
    >
      {null}
    </ChannelSidebarDnd>,
  );
  expect(claimed[3]).toEqual({
    channelId: "alpha",
    released: true,
    holdEligible: false,
  });
});
