// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { useEffect, useState, type ReactNode } from "react";
import { afterEach, assert, beforeAll, expect, it, vi } from "vitest";
import { ChannelInventory } from "../../bundled/channels/ChannelInventory";
import { SoloRegions } from "../../bundled/channels/SoloRegions";
import {
  SidebarSectionSlotView,
  SidebarSectionSources,
} from "./SidebarSectionSources";
import { SidebarSectionsService } from "./sidebar-sections-service";
import { createSoloRegionFixture } from "./solo-navigation-testing";
import type { ChannelSummary } from "../relay/contracts";
import type { SidebarPreferences } from "../relay/sidebar-preferences";
import type {
  SoloRegionAction,
  SoloRegionProps,
} from "./solo-navigation-contract";
import type { OpenTarget } from "../navigation/targets";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { writeView } from "../../shared/view-state";
import { teamSidebarSource } from "../../bundled/channels/TeamSidebarSource";
import { bundledOwner } from "../../plugins/provenance";

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as typeof ResizeObserver;
  }
});

const disposals: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  cleanup();
  while (disposals.length) await disposals.pop()?.();
  localStorage.clear();
  vi.restoreAllMocks();
});

function soloRegionChannel(
  id: string,
  name: string,
  label: string,
  viewer: string,
): ChannelSummary {
  return {
    id,
    name,
    channelType: "solo",
    creator: viewer,
    labels: ["buzz.solo", label],
  };
}

function fixture(workspaces: readonly { id: string; name: string }[] = []) {
  const h = createSoloRegionFixture();
  const prefs: SidebarPreferences = {
    sections: workspaces.map((w, order) => ({ id: w.id, name: w.name, order })),
    assignments: {},
    starred: [],
    muted: [],
  };
  const prefSnapshot = { status: "ready" as const, data: prefs };
  Object.defineProperty(h.session, "sidebarPreferences", {
    configurable: true,
    value: {
      ...h.session.sidebarPreferences,
      snapshot: () => prefSnapshot,
      subscribe: () => () => {},
      ensure: async () => {},
      writable: true,
      starWritable: true,
      sectionOrderWritable: true,
      sectionCreationWritable: true,
      sectionRemovalWritable: true,
    },
  });
  const sidebarSections = new SidebarSectionsService(h.root);
  const teamFiber = h.root
    .extend({
      pluginOwner: bundledOwner({ id: "buzz.channels", revision: "bundled" }),
    })
    .plugin((ctx) => {
      ctx.sidebarSections?.registerSource?.(teamSidebarSource);
    });
  disposals.push(() => teamFiber.dispose());
  disposals.push(h.dispose);
  return { ...h, sidebarSections, ready: () => teamFiber.await() };
}

function mountSidebar(
  h: ReturnType<typeof fixture>,
  options: {
    target?: OpenTarget;
    chatsOnly?: boolean;
  } = {},
) {
  let currentTarget: OpenTarget = options.target ?? {
    version: 1,
    kind: "home",
  };
  let currentChatsOnly = options.chatsOnly ?? false;
  const open = vi.fn(async (destination: OpenTarget) => {
    currentTarget = destination;
    await h.navigate(destination);
    return { status: "opened" as const };
  });
  const navigator = { ...h.navigator, open } as typeof h.navigator;

  function Harness({
    target,
    chatsOnly,
  }: {
    target: OpenTarget;
    chatsOnly: boolean;
  }) {
    return (
      <ToastProvider>
        <ChannelInventory
          relay={h.relay}
          navigator={navigator}
          target={target}
          queries={h.session}
          scope={h.scope}
          viewer={h.viewer}
          sidebarSections={h.sidebarSections}
          cached={false}
          chatsOnly={chatsOnly}
          render={({ sidebar, team, workspaceComposition }) => (
            <SidebarSectionSources
              registry={h.sidebarSections}
              environment={{ target, active: () => true }}
              settled
            >
              {(slots, sources) => (
                <div ref={sidebar.list as never}>
                  {team(sources("team"))}
                  {slots.map((slot) => (
                    <SidebarSectionSlotView key={slot.key} slot={slot} />
                  ))}
                  <SoloRegions
                    session={h.session}
                    scope={h.scope}
                    navigator={navigator}
                    target={target}
                    sidebar={sidebar}
                    pendingClick={workspaceComposition.pendingChatClick}
                  />
                </div>
              )}
            </SidebarSectionSources>
          )}
        />
      </ToastProvider>
    );
  }

  const view = render(
    <Harness target={currentTarget} chatsOnly={currentChatsOnly} />,
  );
  return {
    ...view,
    open,
    update(next: { target?: OpenTarget; chatsOnly?: boolean }) {
      if (next.target) {
        currentTarget = next.target;
        void h.navigate(next.target);
      }
      if (next.chatsOnly !== undefined) currentChatsOnly = next.chatsOnly;
      view.rerender(
        <Harness target={currentTarget} chatsOnly={currentChatsOnly} />,
      );
    },
  };
}

function BoardBody({
  live,
  ui,
  revealRequests,
  onRevealed,
  onNewWorkspaceTask,
}: SoloRegionProps & {
  onRevealed?: (channelId: string) => void;
  onNewWorkspaceTask?: (workspaceId: string) => void;
}) {
  const [revealed, setRevealed] = useState<string[]>([]);
  useEffect(
    () =>
      revealRequests.subscribe((channelId) => {
        setRevealed((items) => [...items, channelId]);
        onRevealed?.(channelId);
      }),
    [revealRequests, onRevealed],
  );
  const Workspace = ui.Workspace;
  const rows: ReactNode = [...live].map((channelId) => (
    <ui.Conversation key={channelId} channelId={channelId}>
      {(conversation) => (
        <ui.Card>
          <conversation.Menu>
            <conversation.Link
              label={conversation.name}
              trailing={<conversation.Unread />}
            />
            <conversation.Actions />
          </conversation.Menu>
        </ui.Card>
      )}
    </ui.Conversation>
  ));
  return (
    <div data-board-revealed={revealed.join(",")}>
      {Workspace ? (
        <Workspace
          id="ws-1"
          headerCreateAction={{
            label: "New doc",
            onActivate: () => onNewWorkspaceTask?.("ws-1"),
          }}
          contentLabel="docs"
        >
          {rows}
        </Workspace>
      ) : (
        rows
      )}
    </div>
  );
}

it("hosts a plugin's Solo region in one movable sidebar card with native controls, workspace selection, and reveal", async () => {
  const h = fixture([{ id: "ws-1", name: "Roadmap" }]);
  await h.ready();
  const openWorkspace = vi.fn(async () => {});
  const onAction = vi.fn();
  const onRevealed = vi.fn();
  const onNewWorkspaceTask = vi.fn();

  const source = await h.register(
    {
      id: "board",
      title: "Board",
      openWorkspace,
      actions: (): readonly SoloRegionAction[] => [
        {
          id: "view",
          label: "Board view",
          icon: "view",
          onSelect: () => {},
          menu: () => [
            {
              id: "flat",
              label: "Flat view",
              checked: true,
              group: "View",
              onSelect: onAction,
            },
          ],
        },
      ],
      component: (props) => (
        <BoardBody
          {...props}
          onRevealed={onRevealed}
          onNewWorkspaceTask={onNewWorkspaceTask}
        />
      ),
    },
    "example.board",
  );
  h.roster(
    [
      { id: "team-general", name: "general", channelType: "stream" },
      soloRegionChannel(
        "task-1",
        "Ship contract",
        source.handle.label,
        h.viewer,
      ),
    ],
    "ready",
  );

  const cardFiber = h.root
    .extend({ pluginOwner: { id: "example.board", revision: "one" } })
    .plugin((ctx) => {
      ctx.sidebarSections?.registerCard?.({
        id: "board",
        title: "Board",
        soloRegion: source.handle,
      });
    });
  disposals.push(() => cardFiber.dispose());
  await cardFiber.await();

  const target: OpenTarget = {
    version: 1,
    kind: "conversation",
    scope: {
      communityOrigin: h.origin,
      viewer: h.viewer,
    },
    channelId: "task-1",
  };
  await h.navigate(target);
  const view = mountSidebar(h, { target });

  // Exactly one card renders; SoloRegions does not draw a duplicate region section.
  const card = view.container.querySelector<HTMLElement>(
    '[data-sidebar-section="plugin:example.board/board"]',
  );
  assert(card);
  expect(
    view.container.querySelector('[data-sidebar-section^="solo-region:"]'),
  ).toBeNull();

  // Native workspace chrome, create action, and conversation row render inside the card.
  expect(within(card).getByText("Roadmap")).toBeTruthy();
  fireEvent.click(
    within(card).getByRole("button", { name: "New doc in Roadmap" }),
  );
  expect(onNewWorkspaceTask).toHaveBeenCalledWith("ws-1");

  const rowButton = within(card).getByRole("button", {
    name: "Ship contract",
  });
  expect(rowButton.getAttribute("aria-current")).toBe("page");

  // Source header actions (including menus) render on the card frame.
  fireEvent.click(within(card).getByRole("button", { name: "Board view" }));
  fireEvent.click(
    await screen.findByRole("menuitemradio", { name: "Flat view" }),
  );
  expect(onAction).toHaveBeenCalledTimes(1);

  // Native workspace creation routes to the card-hosted source's openWorkspace.
  await expect(h.service.openCreatedWorkspace("ws-2")).resolves.toBe(true);
  expect(openWorkspace).toHaveBeenCalledExactlyOnceWith(
    source.binding(),
    "ws-2",
  );

  // Reveal routes to the card's revealRequests subscription.
  act(() => {
    h.service.reveal("task-1");
  });
  expect(onRevealed).toHaveBeenCalledWith("task-1");
});

it("keeps Solo-region cards visible in Focus mode while hiding ordinary plugin cards, and carries legacy collapse and order", async () => {
  const h = fixture([{ id: "ws-1", name: "Roadmap" }]);
  await h.ready();
  const source = await h.register(
    {
      id: "board",
      title: "Board",
      component: (props) => <BoardBody {...props} />,
    },
    "example.board",
  );
  h.roster(
    [
      { id: "team-general", name: "general", channelType: "stream" },
      soloRegionChannel(
        "task-1",
        "Ship contract",
        source.handle.label,
        h.viewer,
      ),
    ],
    "ready",
  );

  // Pre-seed legacy Solo region position (above Favorites) and collapsed state.
  writeView(h.scope, "channel-sidebar", {
    collapsed: [
      "solo-region:example.board/board",
      "solo-region:example.board/board:workspace:ws-1",
    ],
    contributionOrder: [
      "solo-region:example.board/board",
      "starred",
      "channels",
      "dms",
      "solo",
    ],
  });

  const pluginFiber = h.root
    .extend({ pluginOwner: { id: "example.board", revision: "one" } })
    .plugin((ctx) => {
      ctx.sidebarSections?.registerCard?.({
        id: "board",
        title: "Board",
        soloRegion: source.handle,
      });
      ctx.sidebarSections?.registerCard?.({
        id: "notes",
        title: "Notes",
        component: () => <div>Ordinary card</div>,
      });
    });
  disposals.push(() => pluginFiber.dispose());
  await pluginFiber.await();

  const view = mountSidebar(h, { chatsOnly: false });

  // Both cards render in community mode, and Board inherits its legacy position ahead of Solo and Notes.
  const sections = [
    ...view.container.querySelectorAll<HTMLElement>("[data-sidebar-section]"),
  ].map((node) => node.dataset.sidebarSection);
  expect(sections).toContain("plugin:example.board/board");
  expect(sections).toContain("plugin:example.board/notes");
  expect(sections.indexOf("plugin:example.board/board")).toBe(0);
  expect(sections.indexOf("plugin:example.board/board")).toBeLessThan(
    sections.indexOf("plugin:example.board/notes"),
  );

  // Legacy collapsed state keeps the card collapsed until toggled open.
  const boardCard = view.container.querySelector<HTMLElement>(
    '[data-sidebar-section="plugin:example.board/board"]',
  );
  assert(boardCard);
  const details = boardCard.querySelector("details");
  assert(details);
  expect(details.open).toBe(false);
  const summary = boardCard.querySelector("summary");
  assert(summary);
  fireEvent.click(summary);
  expect(details.open).toBe(true);

  // Legacy workspace collapse state also carried over.
  const workspaceToggle = within(boardCard).getByRole("button", {
    name: "Show docs in Roadmap",
  });
  expect(workspaceToggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(workspaceToggle);
  expect(
    within(boardCard)
      .getByRole("button", { name: "Hide docs in Roadmap" })
      .getAttribute("aria-expanded"),
  ).toBe("true");

  // In Focus (chatsOnly) mode, the Solo-region card stays visible while the ordinary card hides.
  view.update({ chatsOnly: true });
  expect(
    view.container.querySelector(
      '[data-sidebar-section="plugin:example.board/board"]',
    ),
  ).not.toBeNull();
  expect(
    view.container.querySelector(
      '[data-sidebar-section="plugin:example.board/notes"]',
    ),
  ).toBeNull();

  const remaining = await act(async () =>
    h.register({ id: "remaining", title: "Remaining" }, "example.board"),
  );
  const remainingFiber = h.root
    .extend({ pluginOwner: { id: "example.board", revision: "one" } })
    .plugin((ctx) => {
      ctx.sidebarSections?.registerCard?.({
        id: "remaining",
        title: "Remaining",
        soloRegion: remaining.handle,
      });
    });
  disposals.push(() => remainingFiber.dispose());
  await act(async () => {
    await remainingFiber.await();
  });
  summary.focus();
  expect(document.activeElement).toBe(summary);

  // Hidden ready snapshot hides the card without surfacing it in SoloRegions.
  act(() => {
    source.update({
      status: "ready",
      binding: source.binding(),
      revision: 2,
      hidden: true,
    });
  });
  expect(
    view.container.querySelector(
      '[data-sidebar-section="plugin:example.board/board"]',
    ),
  ).toBeNull();
  expect(
    view.container.querySelector('[data-sidebar-section^="solo-region:"]'),
  ).toBeNull();

  await act(async () => {});
  expect(document.activeElement).toBe(
    view.container.querySelector(
      '[data-sidebar-section="plugin:example.board/remaining"] summary',
    ),
  );

  const ordinary = render(
    <div data-sidebar-section="solo">
      <details open>
        <summary>Solo</summary>
      </details>
    </div>,
  );
  const remainingHeading = view.container.querySelector<HTMLElement>(
    '[data-sidebar-section="plugin:example.board/remaining"] summary',
  );
  assert(remainingHeading);
  remainingHeading.focus();
  await act(async () => {
    remaining.update({
      status: "ready",
      binding: remaining.binding(),
      revision: 2,
      hidden: true,
    });
  });
  expect(document.activeElement).toBe(
    ordinary.container.querySelector("summary"),
  );

  // Unavailable state renders recovery in the card frame without duplicating into SoloRegions.
  act(() => {
    source.update({
      status: "unavailable",
      binding: source.binding(),
      revision: 3,
    });
  });
  const recoveryCard = view.container.querySelector<HTMLElement>(
    '[data-sidebar-section="plugin:example.board/board"]',
  );
  assert(recoveryCard);
  expect(
    within(recoveryCard).getByRole("button", { name: "Retry" }),
  ).toBeTruthy();
  expect(
    view.container.querySelector('[data-sidebar-section^="solo-region:"]'),
  ).toBeNull();
});
