// @vitest-environment jsdom
import type { InboxItem } from "../relay/inbox";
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
import { afterEach, assert, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import {
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { SoloRegions } from "../../bundled/channels/SoloRegions";
import { adjacentConversation } from "../../bundled/channels/conversation-rows";
import { SidebarSectionsService } from "./sidebar-sections-service";
import { PrimarySidebar } from "../../app/shell/sidebar-section-testing";
import {
  TeamRowChannelGroup,
  TeamRowTileAttentionContext,
} from "./RegionChannelGroup";
import { SoloInventory } from "../../bundled/channels/SoloInventory";
import {
  ChannelNavigationProvider,
  useChannelNavigation,
} from "./ChannelNavigationState";
import type { ChannelSummary } from "../relay/contracts";
import type { ConfigurationState } from "../../plugins/types";
import { conversationTarget, soloDraftTarget } from "./routes";
import { MessageComposer } from "../messages/MessageComposer";
import { composerDOMFixture } from "../messages/composer-testing";
import { SPRING_LOAD_DELAY_MS } from "../messages/spring-loaded-drag";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { MenuItem } from "../../shared/design-system/ui/Menu";
import { FlagIcon } from "../../shared/design-system/icons";
import { SoloHeading } from "../../bundled/channels/SoloHeading";
import { WorkspaceControl } from "../solo/WorkspaceControl";
import type { OpenTarget } from "../navigation/targets";
import { createSoloRegionFixture } from "./solo-navigation-testing";
import type {
  SoloRegionAction,
  SoloRegionProps,
} from "./solo-navigation-contract";
import type { Navigation } from "../navigation/controller";
import { useSidebarView } from "../../bundled/channels/useSidebarView";
import { writeView } from "../../shared/view-state";

composerDOMFixture();
const disposals: (() => unknown)[] = [];
afterEach(async () => {
  cleanup();
  for (const dispose of disposals.splice(0)) await dispose();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function fixture() {
  const h = createSoloRegionFixture();
  disposals.push(h.dispose);
  return h;
}
function mount(
  h: ReturnType<typeof fixture>,
  target: OpenTarget = { version: 1, kind: "home" },
  wrap: (children: ReactNode) => ReactNode = (children) => children,
  fallback?: ReactNode,
  composeOrdinary?: Parameters<typeof SoloRegions>[0]["composeOrdinary"],
) {
  const open = vi.fn<Navigation["open"]>(async () => ({
    status: "opened" as const,
  }));
  const retryReveal = vi.fn();
  const revealAgain = vi.fn();
  const navigator = { ...h.navigator, open } as Navigation;
  function View() {
    const [collapsed, setCollapsed] = useState<string[]>([]);
    const [order, setOrder] = useState<string[]>([]);
    const list = useRef<HTMLElement>(null);
    const toggle = useCallback((key: string, expanded: boolean) => {
      setCollapsed((keys) =>
        keys.includes(key) === !expanded
          ? keys
          : expanded
            ? keys.filter((item) => item !== key)
            : [...keys, key],
      );
    }, []);
    return (
      <SoloRegions
        session={h.session}
        scope={h.scope}
        target={target}
        navigator={navigator}
        fallback={fallback}
        composeOrdinary={composeOrdinary}
        sidebar={{
          list,
          savedLocation: undefined,
          collapsed,
          contributionOrder: order,
          soloRegionOrder: undefined,
          setContributionOrder: (next) => setOrder([...next]),
          toggle,
          retryReveal,
          revealAgain,
          adjustScrollAnchor: () => {},
          captureScrollAnchor: { current: undefined },
        }}
      />
    );
  }
  const mounted = render(<ToastProvider>{wrap(<View />)}</ToastProvider>);
  return {
    ...mounted,
    open,
    retryReveal,
    revealAgain,
    navigate(next: OpenTarget) {
      target = next;
      void h.navigate(next);
      mounted.rerender(<ToastProvider>{wrap(<View />)}</ToastProvider>);
    },
  };
}
/** A minimal source composition of the host conversation parts. */
function Row({
  ui,
  channelId,
  label,
  supporting,
  menuActions,
  before,
  after,
  rest,
  secondary,
  footer,
  children,
  tone,
  dropTarget,
}: Pick<SoloRegionProps, "ui"> & {
  channelId: string;
  label?: string;
  supporting?: string;
  menuActions?: SoloRegionAction[];
  before?: ReactNode;
  after?: ReactNode;
  rest?: ReactNode;
  secondary?: string;
  footer?: ReactNode;
  children?: ReactNode;
  tone?: "default" | "tonal" | "inset";
  dropTarget?: boolean;
}) {
  return (
    <ui.Conversation
      channelId={channelId}
      {...(menuActions ? { menuActions } : {})}
    >
      {(c) => (
        <ui.Card
          {...(tone ? { tone } : {})}
          {...(dropTarget ? { dropTarget } : {})}
          footer={footer}
          body={children}
        >
          <c.Menu>
            <div>
              {before}
              <c.Link
                label={
                  <>
                    {label ?? c.name}
                    {supporting && " "}
                    {supporting && <span>{supporting}</span>}
                  </>
                }
                trailing={<c.Unread />}
              />
              {after}
              {rest && <c.Reveal on="rest">{rest}</c.Reveal>}
              <c.Actions />
            </div>
            {secondary && (
              <c.Link
                secondary
                aria-label={`Open ${c.name}: ${secondary}`}
                label={secondary}
              />
            )}
          </c.Menu>
        </ui.Card>
      )}
    </ui.Conversation>
  );
}
function Body({ ui }: SoloRegionProps) {
  return (
    <>
      <Row ui={ui} channelId="owned" />
      <Row ui={ui} channelId="chat" label="Must stay outside" />
    </>
  );
}

it.each([
  ["delete", "selected"],
  ["archive", "selected"],
  ["delete", "other chat"],
  ["delete", "navigated away"],
  ["delete", "reopened"],
  ["delete", "other community"],
  ["delete", "failed"],
] as const)(
  "%s of a plugin-owned chat preserves Solo and newer navigation (%s)",
  async (action, outcome) => {
    const h = fixture();
    // Menus offer lifecycle actions from a real chat's signed roster.
    const owned = "0b6c5f3e-7d2a-4e1b-9c8d-1f2e3a4b5c6d";
    h.roster(
      h.session.channels.list().channels.map((channel) =>
        channel.id === "owned"
          ? {
              ...channel,
              id: owned,
              members: [h.session.viewer],
              owners: [h.session.viewer],
              viewerRole: "owner",
            }
          : channel,
      ),
    );
    await h.register({
      component: ({ ui }) => (
        <>
          <Row ui={ui} channelId={owned} />
          <Row ui={ui} channelId="chat" label="Must stay outside" />
        </>
      ),
    });
    const target = conversationTarget(
      h.scope,
      outcome === "other chat" ? "chat" : owned,
    );
    await h.navigate(target);
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const pending = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const run = vi.fn(() => pending);
    h.session.channelLifecycle = {
      ...h.session.channelLifecycle,
      available: true,
      load: async (channelId) => ({
        channelId,
        channelType: "stream",
        canDelete: true,
        canArchive: true,
        canUnarchive: false,
        canLeave: false,
        canHide: false,
      }),
      run,
    };
    const view = mount(h, target, (children) => (
      <ChannelNavigationProvider relay={h.relay}>
        {children}
      </ChannelNavigationProvider>
    ));
    view.open.mockImplementation((next) => h.navigate(next));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for Owned" }));
    const actionName = action === "delete" ? "Delete chat" : "Archive chat";
    await user.click(await screen.findByRole("menuitem", { name: actionName }));
    if (action === "delete") {
      const dialog = await screen.findByRole("dialog", {
        name: "Delete Owned?",
      });
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(view.open).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      await user.click(
        screen.getByRole("button", { name: "Actions for Owned" }),
      );
      await user.click(
        await screen.findByRole("menuitem", { name: actionName }),
      );
      await user.click(await screen.findByRole("button", { name: actionName }));
    }
    try {
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
      if (action === "delete" && outcome !== "other chat")
        expect(view.open).toHaveBeenCalledExactlyOnceWith(
          soloDraftTarget(h.scope),
        );
      else expect(view.open).not.toHaveBeenCalled();
      if (outcome === "navigated away")
        act(() => view.navigate(conversationTarget(h.scope, "chat")));
      if (outcome === "reopened")
        act(() => view.navigate(conversationTarget(h.scope, owned)));
      if (outcome === "other community")
        act(() =>
          view.navigate(
            conversationTarget(
              h.scope.replace(
                "https://fixture.invalid",
                "https://other.invalid",
              ),
              owned,
            ),
          ),
        );
      if (outcome === "failed")
        await act(async () => fail(new Error("Deletion unavailable")));
      else {
        // Roster removal unmounts the row before the session-owned write completes.
        act(() =>
          h.roster(
            h.session.channels.list().channels.filter((c) => c.id !== owned),
          ),
        );
        expect(
          screen.queryByRole("button", { name: "Owned" }),
        ).not.toBeInTheDocument();
        await act(async () => finish());
      }
      await screen.findByRole("dialog", {
        name:
          outcome === "failed"
            ? "Delete chat failed"
            : `${action === "delete" ? "Chat deleted" : "Chat archived"}: Owned`,
      });
      if (outcome === "reopened") {
        expect(view.open).toHaveBeenCalledTimes(2);
        expect(view.open).toHaveBeenLastCalledWith(soloDraftTarget(h.scope));
      } else if (
        outcome === "selected" ||
        (action === "delete" && outcome !== "other chat")
      )
        expect(view.open).toHaveBeenCalledExactlyOnceWith(
          soloDraftTarget(h.scope),
        );
      else expect(view.open).not.toHaveBeenCalled();
    } finally {
      await act(async () => finish());
    }
  },
);

it("keeps header actions and every owned channel reachable through body failure and retry", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const h = fixture();
  let broken = true;
  const choose = vi.fn();
  await h.register({
    component: (props) => {
      if (broken) throw new Error("broken body");
      return <Body {...props} />;
    },
    actions: () => [
      { id: "choose", label: "Choose view", icon: <span />, onSelect: choose },
    ],
  });
  const view = mount(h);
  expect(screen.getByText("Work could not load")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Choose view" }));
  expect(choose).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Owned" }));
  expect(view.open).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "conversation", channelId: "owned" }),
  );
  broken = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() =>
    expect(screen.queryByText("Work could not load")).not.toBeInTheDocument(),
  );
  expect(screen.getByRole("button", { name: "Owned" })).toBeVisible();
  expect(screen.queryByText("Must stay outside")).not.toBeInTheDocument();
});

it("shares state before mount and notifies mounted and headless consumers", async () => {
  const h = fixture();
  let props: SoloRegionProps | undefined;
  function StateBody(value: SoloRegionProps) {
    props = value;
    const [state, setState] = useState(() => value.state.get());
    useEffect(
      () => value.state.subscribe(() => setState(value.state.get())),
      [value.state],
    );
    return <output aria-label="Saved filter">{JSON.stringify(state)}</output>;
  }
  const source = await h.register({ component: StateBody });
  const state = source.handle.state(source.binding());
  expect(state.get()).toBeUndefined();
  const listener = vi.fn(() => state.get());
  const stop = state.subscribe(listener);
  expect(state.set({ filter: "running" })).toBe(true);
  expect(listener).toHaveLastReturnedWith({ filter: "running" });
  const view = mount(h);
  expect(screen.getByLabelText("Saved filter")).toHaveTextContent('"running"');
  act(() => {
    state.set({ filter: "all-active" });
  });
  expect(screen.getByLabelText("Saved filter")).toHaveTextContent(
    '"all-active"',
  );
  act(() => {
    props?.state.set({ filter: "needs-you" });
  });
  expect(listener).toHaveLastReturnedWith({ filter: "needs-you" });
  view.unmount();
  stop();
  listener.mockClear();
  expect(state.set(null)).toBe(true);
  expect(listener).not.toHaveBeenCalled();
  expect(state.get()).toBeNull();
});

it("scopes storage notifications and removes subscriptions when a binding or source ends", async () => {
  const h = fixture();
  const source = await h.register();
  const binding = source.binding();
  const state = source.handle.state(binding);
  const listener = vi.fn();
  const remove = vi.spyOn(window, "removeEventListener");
  state.subscribe(listener);
  const storageKey = `buzz-view.v1:${JSON.stringify([h.scope, `solo-region-state:${binding.viewer}:example/work`])}`;
  localStorage.setItem(storageKey, JSON.stringify({ filter: "running" }));
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: `buzz-view.v1:${JSON.stringify([h.scope, "other"])}`,
      storageArea: localStorage,
    }),
  );
  expect(listener).not.toHaveBeenCalled();
  window.dispatchEvent(
    new StorageEvent("storage", { key: storageKey, storageArea: localStorage }),
  );
  expect(listener).toHaveBeenCalledOnce();
  expect(state.get()).toEqual({ filter: "running" });
  h.reconnect();
  expect(remove).toHaveBeenCalledWith("storage", expect.any(Function));
  expect(() => state.get()).toThrow("ended");
  expect(state.set(null)).toBe(false);
  expect(() => state.subscribe(listener)).toThrow("ended");
  expect(() => source.handle.state(binding)).toThrow("ended");
  listener.mockClear();
  const next = source.handle.state(source.binding());
  next.subscribe(listener);
  await source.fiber.dispose();
  window.dispatchEvent(
    new StorageEvent("storage", { key: storageKey, storageArea: localStorage }),
  );
  expect(listener).not.toHaveBeenCalled();
  expect(() => next.get()).toThrow("ended");
  const replacement = await h.register();
  expect(replacement.handle.state(replacement.binding()).get()).toEqual({
    filter: "running",
  });
});

it("distinguishes missing state from unavailable storage and rejects invalid or oversized writes", async () => {
  const h = fixture();
  const source = await h.register();
  const state = source.handle.state(source.binding());
  expect(state.get()).toBeUndefined();
  const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("denied");
  });
  expect(() => state.get()).toThrow("unavailable");
  read.mockRestore();
  expect(state.set({ huge: "é".repeat(8192) })).toBe(false);
  const circular: { self?: unknown } = {};
  circular.self = circular;
  expect(state.set(circular as never)).toBe(false);
  expect(state.get()).toBeUndefined();
  const listener = vi.fn();
  state.subscribe(listener);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("full");
  });
  expect(state.set({ filter: "running" })).toBe(false);
  expect(listener).not.toHaveBeenCalled();
  expect(state.get()).toBeUndefined();
});

it("retains the latest accepted subscriber write when storage becomes unavailable", async () => {
  const h = fixture();
  const source = await h.register();
  const state = source.handle.state(source.binding());
  const nested = vi.fn(() => state.set("second"));
  const stop = state.subscribe(() => {
    if (state.get() === "first") nested();
  });
  expect(state.set("first")).toBe(true);
  expect(nested).toHaveLastReturnedWith(true);
  expect(state.get()).toBe("second");
  stop();
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("denied");
  });
  expect(state.get()).toBe("second");
  expect(state.set("rejected")).toBe(false);
  expect(state.get()).toBe("second");
});

it("retains accepted presentation state across unmount, disposal and re-registration and refuses stale or failed writes", async () => {
  const h = fixture();
  let props: SoloRegionProps | undefined;
  const source = await h.register({
    component: (value) => {
      props = value;
      return <Body {...value} />;
    },
  });
  const view = mount(h);
  expect(props).toBeDefined();
  const old = props?.state;
  expect(old?.set({ pins: ["owned"] })).toBe(true);
  view.unmount();
  await act(() => source.fiber.dispose());
  expect(old?.set({ pins: [] })).toBe(false);
  await act(async () => {
    await h.register({
      component: (value) => {
        props = value;
        return <Body {...value} />;
      },
    });
  });
  mount(h);
  expect(props?.state.get()).toEqual({ pins: ["owned"] });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("full");
  });
  expect(props?.state.set({ pins: [] })).toBe(false);
  expect(props?.state.get()).toEqual({ pins: ["owned"] });
  expect(props?.state.set({ huge: "x".repeat(16 * 1024) })).toBe(false);
  expect(props?.state.get()).toEqual({ pins: ["owned"] });
});

it("reads newer presentation state from another host before returning cached accepted state", async () => {
  const a = fixture();
  const b = fixture();
  const sourceA = await a.register();
  const sourceB = await b.register();
  const registeredA = a.service.sources()[0],
    registeredB = b.service.sources()[0];
  assert(registeredA && registeredB);
  const stateA = a.service.presentation(registeredA, sourceA.binding()).state;
  const stateB = b.service.presentation(registeredB, sourceB.binding()).state;
  expect(stateA.set({ v: 1, views: { projects: { closed: true } } })).toBe(
    true,
  );
  expect(stateB.get()).toEqual({ v: 1, views: { projects: { closed: true } } });
  expect(
    stateB.set({
      v: 1,
      pins: ["shared"],
      views: { projects: { closed: true } },
    }),
  ).toBe(true);
  expect(stateA.get()).toEqual(stateB.get());
  expect(stateB.set({ v: 2, pins: ["future"] })).toBe(true);
  expect(stateA.get()).toEqual({ v: 2, pins: ["future"] });
});

it("contains throwing header actions and reports rejected actions without failing the source body", async () => {
  const h = fixture();
  const source = await h.register({
    component: Body,
    actions: () => [
      {
        id: "broken",
        label: "Fail action",
        icon: <span />,
        onSelect: async () => {
          throw new Error("rejected");
        },
      },
    ],
  });
  mount(h);
  fireEvent.click(screen.getByRole("button", { name: "Fail action" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The action could not run.",
  );
  expect(screen.getByRole("button", { name: "Owned" })).toBeVisible();
  await act(() => source.fiber.dispose());
  await act(async () => {
    await h.register({
      component: Body,
      actions: () => {
        throw new Error("invalid actions");
      },
    });
  });
  expect(screen.getByRole("button", { name: "Owned" })).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Fail action" }),
  ).not.toBeInTheDocument();
});

it("restores accepted state in a new host service, including JSON null", async () => {
  let props: SoloRegionProps | undefined;
  const component = (value: SoloRegionProps) => {
    props = value;
    return <Body {...value} />;
  };
  const first = fixture();
  await first.register({ component });
  const view = mount(first);
  expect(props?.state.set(null)).toBe(true);
  expect(props?.state.get()).toBeNull();
  view.unmount();
  const restarted = fixture();
  await restarted.register({ component });
  mount(restarted);
  expect(props?.state.get()).toBeNull();
});

it("keeps Destination navigation, unread and local state stable across source updates, with host-only menu actions", async () => {
  const h = fixture();
  const unread = {
    ...h.session.unread.snapshot({ kind: "channel", channelId: "owned" }),
    manual: "local-only" as const,
  };
  Object.assign(h.session, {
    unread: { ...h.session.unread, snapshot: () => unread },
  });
  const custom = vi.fn(async () => {
    throw new Error("rejected");
  });
  const source = await h.register({
    component: ({ ui }) => (
      <>
        <input aria-label="View draft" defaultValue="" />
        <Row
          ui={ui}
          channelId="owned"
          label="My task"
          supporting="Waiting for review"
          footer={<button type="button">Show workers</button>}
          menuActions={[
            {
              id: "custom",
              label: "Pin task",
              icon: <span />,
              onSelect: custom,
            },
          ]}
        />
        <Row ui={ui} channelId="chat" label="Unowned destination" />
      </>
    ),
  });
  const view = mount(h, {
    version: 1,
    kind: "conversation",
    scope: {
      communityOrigin: "https://fixture.invalid",
      viewer: h.session.viewer ?? "",
    },
    channelId: "owned",
  });
  fireEvent.change(screen.getByRole("textbox", { name: "View draft" }), {
    target: { value: "keep this" },
  });
  const row = screen.getByRole("button", {
    name: /My task Waiting for review/,
  });
  expect(row).toHaveAttribute("data-solo-destination-id", "owned");
  expect(row).toHaveAttribute("aria-current", "page");
  expect(
    screen.getByRole("img", { name: "Marked unread on this device only" }),
  ).toBeInTheDocument();
  fireEvent.click(row);
  expect(view.open).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "conversation", channelId: "owned" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Show workers" }));
  expect(view.open).toHaveBeenCalledTimes(1);
  await act(() =>
    source.update({ status: "ready", binding: source.binding(), revision: 2 }),
  );
  expect(screen.getByRole("textbox", { name: "View draft" })).toHaveValue(
    "keep this",
  );
  expect(
    screen.getByRole("button", { name: /My task Waiting for review/ }),
  ).toBe(row);
  expect(screen.queryByText("Unowned destination")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Actions for Owned" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Pin task" }));
  expect(custom).toHaveBeenCalledOnce();
  expect(
    await screen.findByText("The action could not run."),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Actions for Owned" }));
  expect(
    await screen.findByRole("menuitem", { name: "Chat settings" }),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("menuitem", { name: "Move to" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("menuitem", { name: /Convert/ }),
  ).not.toBeInTheDocument();
  const stale = screen.getByRole("menuitem", { name: "Pin task" });
  await act(() => h.reconnect());
  expect(stale).not.toBeInTheDocument();
  fireEvent.click(stale);
  expect(custom).toHaveBeenCalledOnce();
});

it("keeps an open conversation menu, focus and active row across a source status update", async () => {
  const h = fixture();
  const user = userEvent.setup();
  const Shared = memo(function Shared({ ui }: Pick<SoloRegionProps, "ui">) {
    return (
      <ui.Conversation channelId="shared">
        {(c) => (
          <c.Menu>
            <c.Link label={c.name} />
            <c.Actions />
          </c.Menu>
        )}
      </ui.Conversation>
    );
  });
  const source = await h.register({
    component: ({ snapshot, ui }) => (
      <>
        <Row
          ui={ui}
          channelId="owned"
          supporting={String(snapshot.model ?? "Waiting")}
        />
        <Shared ui={ui} />
      </>
    ),
  });
  const view = mount(h);
  const shared = screen.getByRole("button", { name: "Shared" });
  shared.focus();
  await user.keyboard("{Shift>}{F10}{/Shift}");
  const menu = await screen.findByRole("menu", { name: "Actions for Shared" });

  await act(() =>
    source.update({
      status: "ready",
      binding: source.binding(),
      revision: 2,
      model: "Working",
    }),
  );
  expect(screen.getByText("Working")).toBeInTheDocument();
  expect(menu).toBeVisible();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(menu).not.toBeInTheDocument());
  const owned = screen.getByRole("button", { name: "Owned Working" });
  expect(shared).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(view.open).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "conversation", channelId: "shared" }),
  );
  await act(() => view.navigate(conversationTarget(h.scope, "shared")));
  expect(shared).toHaveAttribute("aria-current", "page");
  expect(owned).not.toHaveAttribute("aria-current");

  const roster = h.session.channels.list().channels;
  await act(() =>
    h.roster(roster.filter((channel) => channel.id !== "shared")),
  );
  expect(shared).not.toBeInTheDocument();
  await waitFor(() => expect(owned).toHaveFocus());
  await act(() =>
    h.roster(
      roster.map((channel) =>
        channel.id === "shared" ? { ...channel, name: "Restored" } : channel,
      ),
    ),
  );
  expect(screen.getByRole("button", { name: "Restored" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});

it("replays only this region's live reveals and ignores old incarnation subscribers", async () => {
  const h = fixture();
  const seen = vi.fn();
  let props: SoloRegionProps | undefined;
  const source = await h.register({
    component: (value) => {
      props = value;
      return <Body {...value} />;
    },
  });
  await h.navigate({
    version: 1,
    kind: "conversation",
    scope: {
      communityOrigin: "https://fixture.invalid",
      viewer: h.session.viewer ?? "",
    },
    channelId: "owned",
  });
  h.service.reveal("owned");
  mount(h);
  const stop = props?.revealRequests.subscribe(seen);
  expect(seen).toHaveBeenCalledWith("owned");
  h.service.reveal("chat");
  expect(seen).toHaveBeenCalledTimes(1);
  await act(() => h.reconnect());
  h.service.reveal("owned");
  expect(seen).toHaveBeenCalledTimes(1);
  expect(source.signal().aborted).toBe(false);
  stop?.();
});

it("replaces personal filing with a reveal chip and rejects a move selected just after ownership changes", async () => {
  const h = fixture();
  await h.register();
  const channel = h.session.channels
    .list()
    .channels.find((item) => item.id === "owned");
  assert(channel);
  const data = {
    sections: [{ id: "personal", name: "Personal", order: 0 }],
    assignments: { owned: "personal" },
    starred: [],
    muted: [],
  };
  const snapshot = { status: "ready" as const, data };
  const assign = vi.fn(async () => {});
  Object.assign(h.session, {
    sidebarPreferences: {
      ...h.session.sidebarPreferences,
      snapshot: () => snapshot,
      assign,
    },
  });
  await h.navigate({
    version: 1,
    kind: "conversation",
    scope: {
      communityOrigin: "https://fixture.invalid",
      viewer: h.session.viewer ?? "",
    },
    channelId: "owned",
  });
  const reveal = vi.fn();
  const stop = h.service.subscribeReveal(reveal);
  const menuItems = [
    {
      key: "test/huddle",
      id: "huddle",
      pluginId: "test",
      revision: "1",
      component: () => <MenuItem>Start a huddle</MenuItem>,
    },
  ];
  render(
    <ToastProvider>
      <SoloHeading
        chatMenus={{
          subscribe: () => () => {},
          snapshot: () => menuItems,
        }}
        session={h.session}
        scope={h.scope}
        channel={channel}
        onConvert={() => {}}
        onLifecycle={() => {}}
        onMove={() => {}}
      >
        <WorkspaceControl session={h.session} channelId="owned" />
      </SoloHeading>
    </ToastProvider>,
  );
  expect(
    screen.queryByRole("button", { name: "Workspace: Personal" }),
  ).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Chat actions" }));
  expect(
    await screen.findByRole("menuitem", { name: "Chat settings" }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("menuitem", { name: "Start a huddle" }),
  ).toBeInTheDocument();
  const items = screen.getAllByRole("menuitem").map((item) => item.textContent);
  expect(items.indexOf("Start a huddle")).toBeGreaterThan(
    items.indexOf("Chat settings"),
  );
  expect(items.indexOf("Start a huddle")).toBeLessThan(
    items.indexOf("Copy link"),
  );
  expect(
    screen.queryByRole("menuitem", { name: "Move to" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("menuitem", { name: /Convert/ }),
  ).not.toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole("menuitem", { name: "Chat settings" }), {
    key: "Escape",
  });
  fireEvent.click(screen.getByRole("button", { name: "In Work" }));
  expect(reveal).toHaveBeenCalledWith("owned", true);
  await act(() => h.roster([{ ...channel, labels: ["buzz.solo"] }]));
  expect(
    screen.queryByRole("button", { name: "In Work" }),
  ).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Workspace: Personal" }));
  const move = await screen.findByRole("menuitemradio", {
    name: "No workspace",
  });
  act(() => {
    h.roster([channel]);
    fireEvent.click(move);
  });
  expect(assign).not.toHaveBeenCalled();
  expect(data.assignments).toEqual({ owned: "personal" });
  expect(screen.getByRole("button", { name: "In Work" })).toBeInTheDocument();
  stop();
});

it.each([
  ["owned", false],
  ["shared", false],
  ["owned", true],
  ["shared", true],
] as const)(
  "moves focus from a removed %s Destination to its neighbor (recovery=%s)",
  async (id, recovery) => {
    const h = fixture();
    if (!recovery)
      await h.register({
        component: ({ ui }) => (
          <>
            <Row ui={ui} channelId="owned" />
            <Row ui={ui} channelId="shared" />
          </>
        ),
      });
    mount(h);
    const remaining = id === "owned" ? "Shared" : "Owned";
    screen
      .getByRole("button", { name: id === "owned" ? "Owned" : "Shared" })
      .focus();
    await act(() =>
      h.roster(
        h.session.channels
          .list()
          .channels.filter((channel) => channel.id !== id),
      ),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: remaining })).toHaveFocus(),
    );
  },
);

it("does not restore focus after the user leaves a mounted destination for the page body", async () => {
  const h = fixture();
  await h.register({ component: Body });
  mount(h);
  const row = screen.getByRole("button", { name: "Owned" });
  row.focus();
  row.blur();
  expect(document.body).toHaveFocus();
  await act(() =>
    h.roster(
      h.session.channels
        .list()
        .channels.filter((channel) => channel.id !== "owned"),
    ),
  );
  expect(document.body).toHaveFocus();
});

it.each(["hidden", "inert"])(
  "skips a %s neighbor and restores the section summary",
  async (attribute) => {
    const h = fixture();
    await h.register({
      component: ({ ui }) => (
        <>
          <Row ui={ui} channelId="owned" />
          <div
            {...(attribute === "hidden" ? { hidden: true } : { inert: true })}
          >
            <Row ui={ui} channelId="shared" />
          </div>
        </>
      ),
    });
    mount(h);
    screen.getByRole("button", { name: "Owned" }).focus();
    await act(() =>
      h.roster(
        h.session.channels
          .list()
          .channels.filter((channel) => channel.id !== "owned"),
      ),
    );
    expect(screen.getByLabelText("Work")).toHaveFocus();
  },
);

async function narrowRenameFixture() {
  const h = fixture();
  Object.assign(h.session, {
    channelDetails: {
      ...h.session.channelDetails,
      available: true,
      load: async () => {
        throw new Error("Offline");
      },
    },
  });
  await h.register({
    component: ({ ui }) => (
      <>
        <Row ui={ui} channelId="owned" />
        <Row ui={ui} channelId="shared" />
      </>
    ),
  });
  const view = mount(h);
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.useFakeTimers();
  return { h, ...view };
}

it("keeps the narrow drawer available for double-click rename and cancels the delayed navigation", async () => {
  const { open } = await narrowRenameFixture();
  const row = screen.getByRole("button", { name: "Owned" });
  fireEvent.click(row, { detail: 1 });
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(row, { detail: 2 });
  fireEvent.doubleClick(row);
  expect(screen.getByRole("textbox", { name: "Chat name" })).toHaveFocus();
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(open).not.toHaveBeenCalled();
});

it("opens only the latest narrow mouse selection after the double-click boundary", async () => {
  const { open } = await narrowRenameFixture();
  fireEvent.click(screen.getByRole("button", { name: "Owned" }), { detail: 1 });
  fireEvent.click(screen.getByRole("button", { name: "Shared" }), {
    detail: 1,
  });
  await act(() => vi.advanceTimersByTimeAsync(499));
  expect(open).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(open).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({ channelId: "shared" }),
  );
});

it("shares delayed activation across source regions", async () => {
  const { h, open } = await narrowRenameFixture();
  await act(async () => {
    await h.register({
      id: "other",
      title: "Other",
      component: ({ ui }) => <Row ui={ui} channelId="shared" />,
    });
    h.roster(
      h.session.channels
        .list()
        .channels.map((channel) =>
          channel.id === "shared"
            ? { ...channel, labels: ["buzz.solo", "buzz.region:example:other"] }
            : channel,
        ),
    );
  });
  fireEvent.click(screen.getByRole("button", { name: "Owned" }), { detail: 1 });
  fireEvent.click(screen.getByRole("button", { name: "Shared" }), {
    detail: 1,
  });
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(open).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({ channelId: "shared" }),
  );
});

it.each(["navigation", "unmount", "context menu"])(
  "cancels narrow delayed activation after %s",
  async (action) => {
    const { h, open, unmount } = await narrowRenameFixture();
    const row = screen.getByRole("button", { name: "Owned" });
    fireEvent.click(row, { detail: 1 });
    if (action === "navigation")
      await act(() => h.navigate({ version: 1, kind: "home" }));
    else if (action === "unmount") unmount();
    else fireEvent.contextMenu(row);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(open).not.toHaveBeenCalled();
  },
);

it.each(["keyboard", "touch", "rename unavailable"])(
  "activates a narrow row immediately for %s",
  async (input) => {
    const { h, open } = await narrowRenameFixture();
    if (input === "rename unavailable") {
      Object.assign(h.session.channelDetails, { available: false });
      await act(() => h.reconnect());
    }
    const row = screen.getByRole("button", { name: "Owned" });
    if (input === "touch") {
      // jsdom lacks PointerEvent; preserve the browser's pointerType field.
      fireEvent(
        row,
        Object.assign(new Event("pointerdown", { bubbles: true }), {
          pointerType: "touch",
        }),
      );
    }
    fireEvent.click(row, { detail: input === "keyboard" ? 0 : 1 });
    expect(open).toHaveBeenCalledTimes(1);
  },
);

it("returns focus to the Destination after cancelling the existing rename editor, including a failed details read", async () => {
  const h = fixture();
  Object.assign(h.session, {
    channelDetails: {
      ...h.session.channelDetails,
      available: true,
      load: async () => {
        throw new Error("Offline");
      },
    },
  });
  await h.register({ component: Body });
  mount(h);
  const row = screen.getByRole("button", { name: "Owned" });
  row.focus();
  fireEvent.doubleClick(row);
  const input = screen.getByRole("textbox", { name: "Chat name" });
  expect(input).toHaveFocus();
  expect(await screen.findByText("Offline")).toBeInTheDocument();
  fireEvent.keyDown(input, { key: "Escape" });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Owned" })).toHaveFocus(),
  );
});

it.each([true, false])(
  "keeps the region collapsed through navigation, reconnect and In Work (restored=%s)",
  async (restored) => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    // The heading and row have different offsets in the scrollport.
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const hidden = !!this.closest("[hidden]");
        const row = this.matches('[aria-current="page"]');
        const offset = row
          ? 200
          : this.getAttribute("role") === "alert"
            ? 450
            : 60;
        const top =
          this.tagName === "NAV"
            ? 0
            : offset - (this.closest("nav")?.scrollTop ?? 0);
        return {
          top,
          bottom: top + 20,
          height: hidden ? 0 : 20,
        } as DOMRect;
      },
    );
    const h = fixture();
    const viewer = h.session.viewer;
    assert(viewer);
    h.roster([
      ...h.session.channels.list().channels,
      {
        id: "source",
        name: "Source channel",
        channelType: "stream",
        members: [viewer],
      },
    ]);
    await h.register({
      component: function FilterableBody(props) {
        const [filtered, setFiltered] = useState(false);
        const [expanded, setExpanded] = useState(true);
        const Group = props.ui.ChannelGroup;
        assert(Group);
        return (
          <>
            <button type="button" onClick={() => setFiltered(true)}>
              Filter chats
            </button>
            <Group
              channelId="source"
              onSelect={() => {}}
              expanded={expanded}
              controls="source-tasks"
              disclosureLabel="Toggle source tasks"
              onToggle={() => setExpanded(!expanded)}
            >
              {!filtered && <Body {...props} />}
            </Group>
          </>
        );
      },
      actions: () => [
        {
          id: "fail",
          label: "Run action",
          icon: "plus",
          onSelect: () => {
            throw new Error("Action unavailable");
          },
        },
      ],
    });
    const target: OpenTarget = {
      version: 1,
      kind: "conversation",
      channelId: "owned",
      scope: {
        communityOrigin: "https://fixture.invalid",
        viewer: h.session.viewer ?? "",
      },
    };
    await h.navigate(target);
    const channel = h.session.channels
      .list()
      .channels.find(({ id }) => id === "owned");
    assert(channel);
    writeView(h.scope, "channel-sidebar", {
      collapsed: ["solo-region:example/work"],
      location: restored ? "conversation:owned" : "conversation:chat",
    });
    const View = () => {
      const sidebar = useSidebarView(h.scope, true, "conversation:owned");
      const [showCopy, setShowCopy] = useState(false);
      return (
        <ToastProvider>
          <SoloHeading
            session={h.session}
            scope={h.scope}
            channel={channel}
            onLifecycle={() => {}}
            onMove={() => {}}
          />
          <button type="button" onClick={() => setShowCopy(true)}>
            Show another link to the current chat
          </button>
          <nav ref={sidebar.list} data-testid="region-viewport">
            {showCopy && (
              <button type="button" aria-current="page">
                Chat shortcut
              </button>
            )}
            <SoloRegions
              session={h.session}
              scope={h.scope}
              target={target}
              navigator={h.navigator}
              sidebar={sidebar}
            />
          </nav>
        </ToastProvider>
      );
    };
    render(<View />);
    const viewport = screen.getByTestId("region-viewport");
    const heading = screen.getByLabelText("Work");
    expect(heading.parentElement).not.toHaveAttribute("open");
    expect(viewport.scrollTop).toBe(0);
    await act(() => h.reconnect());
    expect(screen.getByLabelText("Work").parentElement).not.toHaveAttribute(
      "open",
    );
    fireEvent.click(screen.getByRole("button", { name: "Run action" }));
    expect(await screen.findByRole("alert")).toBeVisible();
    const reveal = screen.getByRole("button", { name: "In Work" });
    reveal.focus();
    fireEvent.click(reveal);
    expect(screen.getByLabelText("Work")).toHaveFocus();
    expect(viewport.scrollTop).toBe(0);
    viewport.scrollTop = 400;
    fireEvent.scroll(viewport);
    fireEvent.click(reveal);
    expect(viewport.scrollTop).toBe(20);
    expect(screen.getByLabelText("Work").parentElement).not.toHaveAttribute(
      "open",
    );
    fireEvent.click(screen.getByLabelText("Work"));
    fireEvent.click(reveal);
    expect(viewport.scrollTop).toBe(160);
    expect(screen.getByRole("button", { name: "Owned" })).toHaveFocus();
    expect(screen.getByLabelText("Work").parentElement).toHaveAttribute("open");
    const group = screen.getByRole("button", { name: "Toggle source tasks" });
    fireEvent.click(group);
    reveal.focus();
    fireEvent.click(reveal);
    expect(group).toHaveFocus();
    expect(group).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByLabelText("Work").parentElement).toHaveAttribute("open");
    await userEvent.setup().keyboard("{Enter}");
    expect(group).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByLabelText("Work").parentElement).toHaveAttribute("open");
    fireEvent.click(screen.getByRole("button", { name: "Filter chats" }));
    expect(screen.queryByRole("button", { name: "Owned" })).toBeNull();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Show another link to the current chat",
      }),
    );
    reveal.focus();
    fireEvent.click(reveal);
    expect(screen.getByLabelText("Work")).toHaveFocus();
    expect(screen.getByLabelText("Work").parentElement).toHaveAttribute("open");
  },
);

it("does not replay host reveals on roster updates or re-arm after navigation leaves, but honors an explicit current reveal", async () => {
  const h = fixture();
  await h.register({ component: Body });
  const target: OpenTarget = {
    version: 1,
    kind: "conversation",
    scope: {
      communityOrigin: "https://fixture.invalid",
      viewer: h.session.viewer ?? "",
    },
    channelId: "owned",
  };
  await h.navigate(target);
  const view = mount(h, target);
  expect(view.revealAgain).not.toHaveBeenCalled();
  act(() => h.service.reveal("owned"));
  expect(view.revealAgain).toHaveBeenCalledOnce();
  const heading = screen.getByLabelText("Work");
  fireEvent.click(heading);
  expect(heading.parentElement).not.toHaveAttribute("open");
  await act(() => h.roster([...h.session.channels.list().channels]));
  expect(screen.getByLabelText("Work").parentElement).not.toHaveAttribute(
    "open",
  );
  expect(view.revealAgain).toHaveBeenCalledOnce();
  await act(() => view.navigate({ ...target, channelId: "chat" }));
  await act(() => h.roster([...h.session.channels.list().channels]));
  view.unmount();
  const remount = mount(h, { ...target, channelId: "chat" });
  expect(remount.revealAgain).not.toHaveBeenCalled();
  const late = vi.fn();
  const region = h.service.snapshot().regions[0];
  const binding = h.service.snapshot().binding;
  assert(region?.source && binding);
  h.service.presentation(region.source, binding).revealRequests.subscribe(late);
  expect(late).not.toHaveBeenCalled();
});

it.each(["Owned", "Hide tasks", "Open Owned: Supporting"])(
  "restores the surviving destination after reconnect with focus on %s",
  async (focused) => {
    const h = fixture();
    await h.register({
      component: ({ ui }) => (
        <Row
          ui={ui}
          channelId="owned"
          secondary="Supporting"
          after={
            <ui.Disclosure
              label="Hide tasks"
              summary=""
              expanded
              controls="owned-tasks"
              onToggle={() => {}}
            />
          }
        />
      ),
    });
    mount(h);
    screen.getByRole("button", { name: focused }).focus();
    await act(() => h.reconnect());
    expect(screen.getByRole("button", { name: "Owned" })).toHaveFocus();
  },
);

it("keeps reconnect focus on a nested destination instead of its parent", async () => {
  const h = fixture();
  await h.register({
    component: ({ ui }) => (
      <Row ui={ui} channelId="owned">
        <Row ui={ui} channelId="shared" />
      </Row>
    ),
  });
  mount(h);
  screen.getByRole("button", { name: "Shared" }).focus();
  await act(() => h.reconnect());
  expect(screen.getByRole("button", { name: "Shared" })).toHaveFocus();
});

it("restores focus in the latest source order when a quiet destination leaves the roster", async () => {
  const h = fixture();
  const roster = h.session.channels.list().channels;
  const owned = roster.find((channel) => channel.id === "owned");
  assert(owned);
  const expandedRoster = [...roster, { ...owned, id: "third", name: "Third" }];
  h.roster(expandedRoster);
  const StableRow = memo(Row);
  const source = await h.register({
    component: ({ ui, snapshot }) =>
      (snapshot.model
        ? ["shared", "third", "owned"]
        : ["shared", "owned", "third"]
      ).map((channelId) => (
        <StableRow key={channelId} ui={ui} channelId={channelId} />
      )),
  });
  mount(h);
  const shared = screen.getByRole("button", { name: "Shared" });
  shared.focus();
  await act(() =>
    source.update({
      status: "ready",
      binding: source.binding(),
      revision: 2,
      model: { reordered: true },
    }),
  );
  expect(shared).toHaveFocus();
  await act(() =>
    h.roster(expandedRoster.filter((channel) => channel.id !== "shared")),
  );
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Third" })).toHaveFocus(),
  );
});

it("moves focus to the region summary after the last row disappears and to Solo after its region disappears", async () => {
  const h = fixture();
  const source = await h.register({ component: Body });
  const solo = document.createElement("button");
  solo.dataset.soloHeading = "";
  solo.textContent = "Solo";
  document.body.append(solo);
  try {
    mount(h);
    screen.getByRole("button", { name: "Owned" }).focus();
    await act(() => h.roster([]));
    await waitFor(() => expect(screen.getByLabelText("Work")).toHaveFocus());
    await act(() => source.fiber.dispose());
    await waitFor(() => expect(solo).toHaveFocus());
  } finally {
    solo.remove();
  }
});

it.each(["heading", "destination"])(
  "moves focus from a removed region's %s to a remaining region",
  async (focused) => {
    const h = fixture();
    const source = await h.register({ component: Body });
    await h.register({ id: "other", title: "Other" });
    mount(h, undefined, (children) => (
      <>
        <div data-sidebar-section="solo">
          <details open>
            <summary>Solo</summary>
          </details>
        </div>
        {children}
      </>
    ));
    (focused === "heading"
      ? screen.getByLabelText("Work")
      : screen.getByRole("button", { name: "Owned" })
    ).focus();
    await act(async () => {
      h.roster([]);
      await source.fiber.dispose();
    });
    await waitFor(() => expect(screen.getByLabelText("Other")).toHaveFocus());
  },
);

it("keeps recovery chats reachable while distinguishing installed, unknown and not-installed plugin state", async () => {
  const h = fixture();
  mount(h);
  expect(
    screen.getByText("The plugin for these chats is off."),
  ).toBeInTheDocument();
  await act(() => h.plugins({ status: "loading" }));
  expect(screen.getByRole("status")).toHaveTextContent("Loading Plugin chats…");
  await act(() =>
    h.plugins({ status: "recovery", reason: "Unavailable", canReset: false }),
  );
  expect(screen.getByRole("status")).toHaveTextContent(
    "The plugin for these chats is off.",
  );
  await act(() =>
    h.plugins({
      status: "ready",
      catalog: { profile: "fixture", location: "Fixture", plugins: [] },
      externalPluginsPaused: false,
    }),
  );
  expect(
    screen.getByText("The plugin for these chats is not installed."),
  ).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Owned" })).toBeInTheDocument();
  expect(screen.queryByText(/buzz\.region:/)).not.toBeInTheDocument();
});

it.each([
  { composing: false, hidden: false },
  { composing: true, hidden: false },
  { composing: false, hidden: true },
  { composing: true, hidden: true },
])(
  "shows explicitly disabled region chats once in ordinary Solo (composing: $composing, hidden: $hidden)",
  async ({ composing, hidden }) => {
    const h = fixture();
    const source = await h.register({
      composeWorkspaces: true,
      workspace: () => ({ id: "personal", file: async () => {} }),
    });
    source.update({
      status: "ready",
      binding: source.binding(),
      revision: 2,
      hidden,
    });
    if (composing)
      await h.register(
        {
          title: "Other work",
          composeWorkspaces: true,
          component: ({ ui }) => {
            const Chats = ui.Chats;
            const Workspace = ui.Workspace;
            assert(Chats);
            assert(Workspace);
            return (
              <>
                <Workspace id="personal" />
                <Chats />
              </>
            );
          },
        },
        "other",
      );
    const saved = {
      sections: [{ id: "personal", name: "Personal", order: 0 }],
      assignments: { owned: "personal" },
      starred: [],
      muted: [],
    };
    const preferences = { status: "ready" as const, data: saved };
    Object.assign(h.session, {
      sidebarPreferences: {
        ...h.session.sidebarPreferences,
        snapshot: () => preferences,
        subscribe: () => () => {},
      },
    });
    const configuration: ConfigurationState = {
      status: "ready",
      externalPluginsPaused: false,
      catalog: {
        profile: "fixture",
        location: "Fixture",
        plugins: [
          {
            manifest: { id: "example", name: "Example", apiVersion: 1 },
            source: "external",
            enabled: false,
            revision: "one",
            previous: null,
            reloadable: false,
            error: null,
          },
          ...(composing
            ? [
                {
                  manifest: {
                    id: "other",
                    name: "Other",
                    apiVersion: 1 as const,
                  },
                  source: "external" as const,
                  enabled: true,
                  revision: "one",
                  previous: null,
                  reloadable: false,
                  error: null,
                },
              ]
            : []),
        ],
      },
    };
    const channel = h.session.channels
      .list()
      .channels.find((item) => item.id === "owned");
    assert(channel);
    const target = {
      version: 1,
      kind: "conversation",
      scope: {
        communityOrigin: "https://fixture.invalid",
        viewer: h.session.viewer ?? "",
      },
      channelId: "owned",
    } as const;
    await act(async () => {
      await h.navigate(target);
      h.plugins(configuration);
    });
    function Inventory() {
      const sidebar = useSidebarView(h.scope, true);
      return (
        <SoloInventory
          session={h.session}
          scope={h.scope}
          navigator={h.navigator}
          target={target}
          renderContents={(ordinary, header, pendingClick, composeOrdinary) => (
            <SoloRegions
              session={h.session}
              scope={h.scope}
              navigator={h.navigator}
              target={target}
              sidebar={sidebar}
              ordinary={ordinary}
              composeOrdinary={composeOrdinary}
              pendingClick={pendingClick}
              fallback={
                <>
                  {header}
                  {ordinary}
                </>
              }
            />
          )}
        />
      );
    }
    render(
      <ToastProvider>
        <ChannelNavigationProvider relay={h.relay}>
          <Inventory />
          <SoloHeading
            session={h.session}
            scope={h.scope}
            channel={channel}
            onConvert={() => {}}
            onLifecycle={() => {}}
            onMove={() => {}}
          >
            <WorkspaceControl session={h.session} channelId="owned" />
          </SoloHeading>
        </ChannelNavigationProvider>
      </ToastProvider>,
    );

    expect(screen.getByRole("button", { name: "Owned" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    if (composing)
      expect(screen.getByLabelText("Other work")).toBeInTheDocument();
    for (const id of ["owned", "shared"]) {
      expect(
        document.querySelectorAll(`[data-solo-channel-id="${id}"]`),
      ).toHaveLength(1);
    }
    expect(screen.getByRole("button", { name: "Shared" })).toBeInTheDocument();
    expect(
      document
        .querySelector('[data-solo-project="personal"]')
        ?.querySelector('[data-solo-channel-id="owned"]'),
    ).toBeNull();
    expect(
      document
        .querySelector('[data-solo-project=""]')
        ?.querySelector('[data-solo-channel-id="owned"]'),
    ).not.toBeNull();
    expect(
      document
        .querySelector('[data-solo-project=""]')
        ?.querySelector('[data-solo-channel-id="shared"]'),
    ).not.toBeNull();
    expect(saved.assignments).toEqual({ owned: "personal" });
    expect(
      screen.queryByText("The plugin for these chats is off."),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Work could not load")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Open plugin settings" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "In Work" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Workspace: Personal" }),
    ).not.toBeInTheDocument();
    const user = userEvent.setup();
    if (!composing) {
      await user.click(
        screen.getByRole("button", { name: "New chat or workspace" }),
      );
      expect(
        await screen.findByRole("menuitem", { name: "New chat" }),
      ).toBeInTheDocument();
      await user.keyboard("{Escape}");
    }
    expect(
      screen.getByRole("button", { name: "Chat actions" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Chat actions" }));
    expect(
      await screen.findByRole("menuitem", { name: "Chat settings" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: "Move to" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: /convert/i }),
    ).not.toBeInTheDocument();
  },
);

it("uses shared populated menus for header choices and refuses retired menu callbacks", async () => {
  const h = fixture();
  const select = vi.fn();
  const source = await h.register({
    component: Body,
    actions: () => [
      {
        id: "view",
        label: "View and filter",
        icon: "view",
        onSelect() {},
        menu: () => [
          {
            id: "projects",
            label: "Projects",
            group: "View",
            checked: true,
            onSelect: select,
          },
          {
            id: "flat",
            label: "Flat",
            group: "View",
            checked: false,
            onSelect: select,
          },
        ],
      },
    ],
  });
  mount(h);
  fireEvent.click(screen.getByRole("button", { name: "View and filter" }));
  const item = await screen.findByRole("menuitemradio", { name: "Flat" });
  fireEvent.click(item);
  expect(select).toHaveBeenCalledOnce();
  await waitFor(() =>
    expect(
      screen.queryByRole("menuitemradio", { name: "Flat" }),
    ).not.toBeInTheDocument(),
  );
  fireEvent.click(screen.getByRole("button", { name: "View and filter" }));
  const stale = await screen.findByRole("menuitemradio", { name: "Flat" });
  await act(() => source.fiber.dispose());
  fireEvent.click(stale);
  expect(select).toHaveBeenCalledOnce();
});

it("contains a throwing contributed menu without losing the source body", async () => {
  const h = fixture();
  await h.register({
    component: Body,
    actions: () => [
      {
        id: "broken",
        label: "Broken menu",
        icon: "view",
        onSelect() {},
        menu() {
          throw new Error("broken menu");
        },
      },
    ],
  });
  mount(h);
  expect(screen.getByRole("button", { name: "Owned" })).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Broken menu" }),
  ).not.toBeInTheDocument();
});

it("draws nothing for a hidden region and restores it when the source shows it", async () => {
  const h = fixture();
  const source = await h.register({ component: Body });
  source.update({
    status: "ready",
    binding: source.binding(),
    revision: 2,
    hidden: true,
  });
  mount(h);
  expect(screen.queryByText("Work")).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Owned" }),
  ).not.toBeInTheDocument();
  await act(async () =>
    source.update({ status: "ready", binding: source.binding(), revision: 3 }),
  );
  expect(screen.getByRole("button", { name: "Owned" })).toBeVisible();
});

it("allows an unadorned source heading without a placeholder icon", async () => {
  const h = fixture();
  await h.register({ icon: null, component: Body });
  mount(h);
  expect(screen.getByRole("button", { name: "Owned" })).toBeVisible();
});

it.each(["footer", "row"] as const)(
  "collapsing workers restores focus to a %s disclosure without selecting the destination",
  async (placement) => {
    const h = fixture();
    function Tree({ ui }: SoloRegionProps) {
      const [expanded, setExpanded] = useState(true);
      const disclosure = (
        <ui.Disclosure
          label={`${expanded ? "Hide" : "Show"} 1 worker`}
          summary={placement === "footer" ? "1 waiting" : ""}
          expanded={expanded}
          controls="owned-workers"
          onToggle={() => setExpanded(!expanded)}
        />
      );
      return (
        <Row
          ui={ui}
          channelId="owned"
          {...(placement === "footer"
            ? { footer: disclosure }
            : { before: disclosure })}
        >
          <div id="owned-workers">
            {expanded ? <Row ui={ui} channelId="shared" /> : undefined}
          </div>
        </Row>
      );
    }
    await h.register({ component: Tree });
    const target: OpenTarget = {
      version: 1,
      kind: "conversation",
      channelId: "owned",
      scope: {
        communityOrigin: "https://fixture.invalid",
        viewer: h.session.viewer ?? "",
      },
    };
    await h.navigate(target);
    const view = mount(h, target);
    const worker = screen.getByRole("button", { name: /^Shared/ });
    worker.focus();
    const control = screen.getByRole("button", { name: /^Hide 1 worker/ });
    const primary = screen.getByRole("button", { name: "Owned" });
    expect(primary).not.toContainElement(control);
    expect(
      document.getElementById(control.getAttribute("aria-controls") ?? ""),
    ).toContainElement(worker);
    // WKWebView does not focus a button on a pointer click.
    fireEvent.click(control);
    await waitFor(() => expect(control).toHaveFocus());
    expect(
      screen.queryByRole("button", { name: /^Shared/ }),
    ).not.toBeInTheDocument();
    expect(control).toHaveAttribute("aria-expanded", "false");
    expect(view.open).not.toHaveBeenCalled();
    await userEvent.setup().keyboard("{Enter}");
    expect(control).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /^Shared/ })).toBeVisible();
    expect(view.open).not.toHaveBeenCalled();
    fireEvent.click(primary);
    expect(view.open).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: "owned" }),
    );
  },
);

it("opens the conversation from a secondary link without its focus identity, current state or rename", async () => {
  const h = fixture();
  await h.register({
    component: ({ ui }) => (
      <Row ui={ui} channelId="owned" secondary="1 hidden" />
    ),
  });
  const view = mount(h, {
    version: 1,
    kind: "conversation",
    scope: {
      communityOrigin: "https://fixture.invalid",
      viewer: h.session.viewer ?? "",
    },
    channelId: "owned",
  });
  const primary = screen.getByRole("button", { name: "Owned" });
  const secondary = screen.getByRole("button", {
    name: "Open Owned: 1 hidden",
  });
  expect(primary).toHaveAttribute("aria-current", "page");
  expect(primary).toHaveAttribute("data-solo-destination-id", "owned");
  expect(secondary).not.toHaveAttribute("aria-current");
  expect(secondary).not.toHaveAttribute("data-solo-destination-id");
  fireEvent.doubleClick(secondary);
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  fireEvent.click(secondary);
  expect(view.open).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "conversation", channelId: "owned" }),
  );
});

it("passes the authorized name, preview and selection to the source and honors a rename opt-out", async () => {
  const h = fixture();
  h.roster(
    h.session.channels
      .list()
      .channels.map((channel) => ({ ...channel, preview: "A recent message" })),
  );
  const seen: {
    name: string;
    preview?: string | undefined;
    selected: boolean;
  }[] = [];
  await h.register({
    component: ({ ui }) => (
      <>
        <ui.Conversation channelId="owned">
          {(c) => {
            seen.push({
              name: c.name,
              preview: c.preview,
              selected: c.selected,
            });
            return <c.Link label="Project title" rename={false} />;
          }}
        </ui.Conversation>
        <ui.Conversation channelId="chat">
          {() => {
            throw new Error("An unowned conversation must not render.");
          }}
        </ui.Conversation>
      </>
    ),
  });
  mount(h, {
    version: 1,
    kind: "conversation",
    scope: {
      communityOrigin: "https://fixture.invalid",
      viewer: h.session.viewer ?? "",
    },
    channelId: "owned",
  });
  expect(seen.at(-1)).toEqual({
    name: "Owned",
    preview: "A recent message",
    selected: true,
  });
  fireEvent.doubleClick(screen.getByRole("button", { name: "Project title" }));
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
});

it("lets the source place resting content and the overflow menu", async () => {
  const h = fixture();
  await h.register({
    component: ({ ui }) => (
      <Row
        ui={ui}
        channelId="owned"
        rest={<span role="img" aria-label="Waiting" />}
      />
    ),
  });
  mount(h);
  const status = screen.getByRole("img", { name: "Waiting" });
  const action = screen.getByRole("button", { name: "Actions for Owned" });
  expect(status.parentElement?.parentElement).toBe(action.parentElement);
  expect(screen.getByRole("button", { name: "Owned" })).not.toContainElement(
    action,
  );
});

it("withholds every chat menu for a cached conversation", async () => {
  const h = fixture();
  h.roster(
    h.session.channels
      .list()
      .channels.map((channel) =>
        channel.id === "owned" ? { ...channel, cached: true } : channel,
      ),
  );
  await h.register({ component: Body });
  mount(h);
  const row = screen.getByRole("button", { name: "Owned" });
  expect(
    screen.queryByRole("button", { name: "Actions for Owned" }),
  ).not.toBeInTheDocument();
  fireEvent.contextMenu(row);
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
});

it.each(["mention", "thread reply"] as const)(
  "the Unread part carries a %s that needs you inside the source's link, as one status",
  async (kind) => {
    const h = fixture();
    const unread = {
      ...h.session.unread.snapshot({ kind: "channel", channelId: "shared" }),
      manual: "none" as const,
      observedCount: 1,
      attentionCount: 1,
    };
    // Activity holds the mention, or the reply in a thread you follow.
    const inbox = {
      status: "ready" as const,
      freshness: "observed" as const,
      items: [
        {
          channelId: "shared",
          unreadCount: 1,
          manual: false,
          mentioned: kind === "mention",
          thread: kind === "thread reply",
        } as InboxItem,
      ],
    };
    Object.assign(h.session, {
      unread: {
        ...h.session.unread,
        snapshot: () => unread,
        inbox: () => inbox,
      },
    });
    await h.register({
      component: ({ ui }) => <Row ui={ui} channelId="shared" />,
    });
    mount(h);
    const row = screen.getByRole("button", { name: /^Shared/ });
    // Needing you names the row once, in place of the observed count.
    const status = screen.getByRole("img", { name: "1 unread" });
    expect(row).toContainElement(status);
    expect(within(row).getAllByRole("img", { name: /unread/ })).toHaveLength(1);
    const cue = row.querySelector("[data-channel-needs-you]");
    expect(cue).toBeInTheDocument();
    expect(cue).toHaveAttribute("aria-hidden", "true");
  },
);

it.each(["before", "after"] as const)(
  "restores the primary destination after closing its menu with a disclosure %s it",
  async (placement) => {
    const h = fixture();
    await h.register({
      component: ({ ui }) => (
        <Row
          ui={ui}
          channelId="owned"
          {...{
            [placement]: (
              <ui.Disclosure
                label="Show tasks"
                summary=""
                expanded={false}
                controls="owned-tasks"
                onToggle={() => {}}
              />
            ),
          }}
        />
      ),
    });
    mount(h);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for Owned" }));
    const popup = await screen.findByRole("menu");
    await waitFor(() =>
      expect(popup).toContainElement(document.activeElement as HTMLElement),
    );
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.getByRole("button", {
          name: "Owned",
        }),
      ).toHaveFocus(),
    );
  },
);

it("hands a header menu action the durable trigger as its dialog origin", async () => {
  const h = fixture();
  let origin: Element | null = null;
  const selected = vi.fn(() => {
    origin = document.activeElement;
  });
  await h.register({
    component: Body,
    actions: () => [
      {
        id: "create",
        label: "Create",
        icon: "plus",
        onSelect() {},
        menu: () => [
          {
            id: "container",
            label: "New container…",
            onSelect: selected,
          },
        ],
      },
    ],
  });
  mount(h);
  const user = userEvent.setup();
  const trigger = screen.getByRole("button", { name: "Create" });
  await user.click(trigger);
  await user.click(
    await screen.findByRole("menuitem", { name: "New container…" }),
  );
  await waitFor(() => expect(origin).toBe(trigger));
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(selected).toHaveBeenCalledOnce();
  await user.click(trigger);
  await waitFor(() =>
    expect(screen.getByRole("menu")).toContainElement(
      document.activeElement as HTMLElement,
    ),
  );
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(screen.queryByRole("menu")).not.toBeInTheDocument(),
  );
  expect(selected).toHaveBeenCalledOnce();
});

/** jsdom has no CSS animations; hold the real menu's close-completion boundary. */
function holdDestinationMenuClose(menu: HTMLElement) {
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const observed = vi.fn();
  Object.defineProperty(menu, "getAnimations", {
    configurable: true,
    value: () => {
      if (!menu.hasAttribute("data-closed")) return [];
      observed();
      return [{ finished }];
    },
  });
  return {
    observed,
    release: () => act(async () => finish()),
  };
}

async function openDestinationActionMenu(
  user: ReturnType<typeof userEvent.setup>,
  surface: "context" | "ellipsis",
  input: "pointer" | "keyboard",
) {
  const row = screen.getByRole("button", { name: "Owned" });
  const trigger = screen.getByRole("button", { name: "Actions for Owned" });
  if (surface === "context") {
    if (input === "pointer") fireEvent.contextMenu(row);
    else {
      row.focus();
      await user.keyboard("{Shift>}{F10}{/Shift}");
    }
  } else if (input === "pointer") await user.click(trigger);
  else {
    trigger.focus();
    await user.keyboard("{Enter}");
  }
  const menu = await waitFor(() => {
    const open = screen
      .getAllByRole("menu")
      .find((item) => !item.hasAttribute("data-closed"));
    assert(open);
    return open;
  });
  await waitFor(() =>
    expect(menu).toContainElement(document.activeElement as HTMLElement),
  );
  return menu;
}

it.each([
  ["context", "keyboard"],
  ["ellipsis", "pointer"],
] as const)(
  "hands the seventh %s destination action focus after %s menu close completes",
  async (surface, input) => {
    const h = fixture();
    const pending: readonly never[] = [];
    Object.assign(h.session, {
      outbox: {
        ready: async () => {},
        recovery: async () => undefined,
        supports: (kind: number) => kind === 9,
        snapshot: () => pending,
        subscribe: () => () => {},
        observeDismiss: () => () => {},
      },
    });
    const selected = vi.fn();
    function Destination({ ui }: SoloRegionProps) {
      const [editing, setEditing] = useState(false);
      return (
        <>
          <Row
            ui={ui}
            channelId="owned"
            menuActions={[
              ...Array.from({ length: 6 }, (_, index) => ({
                id: `action-${index}`,
                label: `Action ${index + 1}`,
                icon: <span />,
                onSelect: () => {},
              })),
              {
                id: "new-task",
                label: "New task",
                icon: <span />,
                onSelect: () => {
                  selected(document.activeElement);
                  setEditing(true);
                },
              },
            ]}
          />
          {editing && (
            <MessageComposer
              scope={h.scope}
              session={h.session}
              channelId="owned"
              channelName="Owned"
              label="New task draft"
              autoFocus
            />
          )}
        </>
      );
    }
    await h.register({ component: Destination });
    mount(h);
    const user = userEvent.setup();
    const menu = await openDestinationActionMenu(user, surface, input);
    const close = holdDestinationMenuClose(menu);
    try {
      const action = screen.getByRole("menuitem", { name: "New task" });
      if (input === "pointer") await user.click(action);
      else {
        await user.keyboard("{End}");
        expect(action).toHaveFocus();
        await user.keyboard("{Enter}");
      }
      await waitFor(() => expect(close.observed).toHaveBeenCalled());
      expect(selected).not.toHaveBeenCalled();
      expect(
        screen.queryByRole("textbox", { name: "New task draft" }),
      ).toBeNull();
    } finally {
      await close.release();
    }
    await waitFor(() =>
      expect(
        screen.getByRole("textbox", { name: "New task draft" }),
      ).toHaveFocus(),
    );
    expect(selected).toHaveBeenCalledExactlyOnceWith(
      screen.getByRole("button", { name: "Owned" }),
    );
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  },
);

it.each([
  ["context", "rebind"],
  ["ellipsis", "unmount"],
] as const)(
  "drops a queued %s destination action after %s before late close completion",
  async (surface, retirement) => {
    const h = fixture();
    const selected = vi.fn();
    await h.register({
      component: ({ ui }) => (
        <Row
          ui={ui}
          channelId="owned"
          menuActions={[
            {
              id: "new-task",
              label: "New task",
              icon: <span />,
              onSelect: selected,
            },
          ]}
        />
      ),
    });
    const view = mount(h);
    const user = userEvent.setup();
    const menu = await openDestinationActionMenu(user, surface, "pointer");
    const close = holdDestinationMenuClose(menu);
    try {
      await user.click(screen.getByRole("menuitem", { name: "New task" }));
      await waitFor(() => expect(close.observed).toHaveBeenCalled());
      expect(selected).not.toHaveBeenCalled();
      if (retirement === "rebind") await act(() => h.reconnect());
      else view.unmount();
    } finally {
      await close.release();
    }
    expect(selected).not.toHaveBeenCalled();
    expect(menu).not.toBeInTheDocument();
  },
);

it.each(["context"] as const)(
  "drops a queued %s destination action when its menu reopens and then closes with Escape",
  async (surface) => {
    const h = fixture();
    const selected = vi.fn();
    await h.register({
      component: ({ ui }) => (
        <Row
          ui={ui}
          channelId="owned"
          menuActions={[
            {
              id: "new-task",
              label: "New task",
              icon: <span />,
              onSelect: selected,
            },
          ]}
        />
      ),
    });
    mount(h);
    const user = userEvent.setup();
    const menu = await openDestinationActionMenu(user, surface, "pointer");
    const close = holdDestinationMenuClose(menu);
    try {
      await user.click(screen.getByRole("menuitem", { name: "New task" }));
      await waitFor(() => expect(close.observed).toHaveBeenCalled());
      if (surface === "context")
        fireEvent.contextMenu(screen.getByRole("button", { name: "Owned" }));
      else
        fireEvent.click(
          screen.getByRole("button", { name: "Actions for Owned" }),
        );
      await waitFor(() => expect(menu).not.toHaveAttribute("data-closed"));
      await user.keyboard("{Escape}");
      await waitFor(() => expect(menu).toHaveAttribute("data-closed"));
    } finally {
      await close.release();
    }
    await waitFor(() => expect(menu).not.toBeInTheDocument());
    expect(selected).not.toHaveBeenCalled();
  },
);

async function deferredDestinationFixture(
  label = "Pin",
  run?: () => void | Promise<void>,
) {
  const h = fixture();
  const pending: readonly never[] = [];
  Object.assign(h.session, {
    outbox: {
      ready: async () => {},
      recovery: async () => undefined,
      supports: (kind: number) => kind === 9,
      snapshot: () => pending,
      subscribe: () => () => {},
      observeDismiss: () => () => {},
    },
  });
  const selected = vi.fn();
  function Destination({ ui }: SoloRegionProps) {
    const [editing, setEditing] = useState(false);
    return (
      <>
        <Row
          ui={ui}
          channelId="owned"
          menuActions={[
            {
              id: "chosen",
              label,
              icon: <span />,
              onSelect: () => {
                selected(document.activeElement);
                if (label === "New task") setEditing(true);
                return run?.();
              },
            },
          ]}
        />
        {editing && (
          <MessageComposer
            scope={h.scope}
            session={h.session}
            channelId="owned"
            channelName="Owned"
            label="New task draft"
            autoFocus
          />
        )}
      </>
    );
  }
  await h.register({ component: Destination });
  const view = mount(h);
  const external = render(<input aria-label="Elsewhere" />);
  return {
    h,
    view,
    selected,
    external,
    user: userEvent.setup(),
    row: screen.getByRole("button", { name: "Owned" }),
    input: screen.getByRole("textbox", { name: "Elsewhere" }),
  };
}

it.each(["context"] as const)(
  "keeps ordinary %s Escape and outside dismissal focus without running a contribution",
  async (surface) => {
    const h = await deferredDestinationFixture();
    let menu = await openDestinationActionMenu(h.user, surface, "keyboard");
    await h.user.keyboard("{Escape}");
    await waitFor(() => expect(menu).not.toBeInTheDocument());
    expect(h.row).toHaveFocus();
    menu = await openDestinationActionMenu(h.user, surface, "pointer");
    await h.user.click(h.input);
    await waitFor(() => expect(menu).not.toBeInTheDocument());
    expect(h.input).toHaveFocus();
    expect(h.selected).not.toHaveBeenCalled();
  },
);

it.each([
  ["context", "New task", "keyboard", "input"],
  ["ellipsis", "Pin", "pointer", "other menu"],
] as const)(
  "cancels selected %s %s after %s selection moves to %s during exit",
  async (surface, label, input, destination) => {
    const h = await deferredDestinationFixture(label);
    const menu = await openDestinationActionMenu(h.user, surface, input);
    const close = holdDestinationMenuClose(menu);
    let elsewhere: HTMLElement = h.input;
    try {
      const action = screen.getByRole("menuitem", { name: label });
      if (input === "pointer") await h.user.click(action);
      else {
        await h.user.keyboard("{End}");
        expect(action).toHaveFocus();
        await h.user.keyboard("{Enter}");
      }
      await waitFor(() => expect(close.observed).toHaveBeenCalled());
      if (destination === "other menu") {
        render(
          <div role="menu" aria-label="Other menu">
            <button type="button" role="menuitem">
              Other action
            </button>
          </div>,
        );
        elsewhere = screen.getByRole("menuitem", { name: "Other action" });
      }
      elsewhere.focus();
      expect(elsewhere).toHaveFocus();
      expect(h.selected).not.toHaveBeenCalled();
    } finally {
      await close.release();
    }
    await waitFor(() => expect(menu).not.toBeInTheDocument());
    expect(elsewhere).toHaveFocus();
    expect(h.selected).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("textbox", { name: "New task draft" }),
    ).toBeNull();
  },
);

it.each(["ellipsis"] as const)(
  "runs selected %s Pin once from body and returns its non-navigation focus to the row",
  async (surface) => {
    const h = await deferredDestinationFixture();
    const menu = await openDestinationActionMenu(h.user, surface, "pointer");
    const close = holdDestinationMenuClose(menu);
    try {
      await h.user.click(screen.getByRole("menuitem", { name: "Pin" }));
      await waitFor(() => expect(close.observed).toHaveBeenCalled());
      (document.activeElement as HTMLElement).blur();
      expect(document.body).toHaveFocus();
      expect(h.selected).not.toHaveBeenCalled();
    } finally {
      await close.release();
    }
    await waitFor(() => expect(menu).not.toBeInTheDocument());
    expect(h.selected).toHaveBeenCalledExactlyOnceWith(h.row);
    expect(h.row).toHaveFocus();
  },
);

it.each(["context"] as const)(
  "keeps the %s row origin and visible error after a deferred contribution rejects",
  async (surface) => {
    const h = await deferredDestinationFixture("Pin", () =>
      Promise.reject(new Error("no")),
    );
    const menu = await openDestinationActionMenu(h.user, surface, "pointer");
    await h.user.click(screen.getByRole("menuitem", { name: "Pin" }));
    await waitFor(() => expect(menu).not.toBeInTheDocument());
    expect(await screen.findByText("The action could not run.")).toBeVisible();
    expect(h.selected).toHaveBeenCalledExactlyOnceWith(h.row);
    expect(h.row).toHaveFocus();
  },
);

it.each([["context", "ellipsis"]] as const)(
  "does not let late %s completion consume a new %s selection",
  async (first, second) => {
    const h = await deferredDestinationFixture();
    const oldMenu = await openDestinationActionMenu(h.user, first, "pointer");
    const oldClose = holdDestinationMenuClose(oldMenu);
    let nextClose: ReturnType<typeof holdDestinationMenuClose> | undefined;
    try {
      await h.user.click(screen.getByRole("menuitem", { name: "Pin" }));
      await waitFor(() => expect(oldClose.observed).toHaveBeenCalled());
      const nextMenu = await openDestinationActionMenu(
        h.user,
        second,
        "pointer",
      );
      nextClose = holdDestinationMenuClose(nextMenu);
      await h.user.click(
        within(nextMenu).getByRole("menuitem", { name: "Pin" }),
      );
      await waitFor(() => expect(nextClose?.observed).toHaveBeenCalled());
      await oldClose.release();
      await waitFor(() => expect(oldMenu).not.toBeInTheDocument());
      expect(h.selected).not.toHaveBeenCalled();
      await nextClose.release();
      await waitFor(() => expect(nextMenu).not.toBeInTheDocument());
      expect(h.selected).toHaveBeenCalledExactlyOnceWith(h.row);
      expect(h.row).toHaveFocus();
    } finally {
      await oldClose.release();
      await nextClose?.release();
    }
  },
);

it.each(["ellipsis"] as const)(
  "resets the chosen %s handoff on keyboard reopen before Escape",
  async (surface) => {
    const h = await deferredDestinationFixture();
    const first = await openDestinationActionMenu(h.user, surface, "pointer");
    await h.user.click(screen.getByRole("menuitem", { name: "Pin" }));
    await waitFor(() => expect(first).not.toBeInTheDocument());
    expect(h.selected).toHaveBeenCalledExactlyOnceWith(h.row);
    const reopened = await openDestinationActionMenu(
      h.user,
      surface,
      "keyboard",
    );
    await h.user.keyboard("{Escape}");
    await waitFor(() => expect(reopened).not.toBeInTheDocument());
    expect(h.row).toHaveFocus();
    expect(h.selected).toHaveBeenCalledOnce();
  },
);

it.each([false, true])(
  "preserves muted Solo unread markers in source and recovery destinations (recovery=%s)",
  async (recovery) => {
    const h = fixture();
    const unread = {
      ...h.session.unread.snapshot({ kind: "channel", channelId: "owned" }),
      manual: "none" as const,
      observedCount: 1,
      attentionCount: 0,
    };
    const mutedInbox = {
      status: "ready" as const,
      freshness: "observed" as const,
      items: [{ channelId: "owned", unreadCount: 1 } as InboxItem],
    };
    const preferences = h.session.sidebarPreferences.snapshot();
    Object.assign(h.session, {
      sidebarPreferences: {
        ...h.session.sidebarPreferences,
        snapshot: () => ({
          ...preferences,
          data: { ...preferences.data, muted: ["owned"] },
        }),
      },
      unread: {
        ...h.session.unread,
        snapshot: () => unread,
        // Activity holds a mention, but the muted row never needs you.
        inbox: () => mutedInbox,
      },
    });
    if (!recovery)
      await h.register({
        component: ({ ui }) => <Row ui={ui} channelId="owned" />,
      });
    mount(h);
    const row = screen.getByRole("button", { name: /^Owned/ });
    expect(
      within(row).getByRole("img", { name: /^1 observed unread messages/ }),
    ).toBeInTheDocument();
    expect(row.querySelector("[data-channel-needs-you]")).toBeNull();
  },
);

it("keeps unread evidence but no needs-you cue on a muted Solo recovery destination", () => {
  const h = fixture();
  const unread = {
    ...h.session.unread.snapshot({ kind: "channel", channelId: "owned" }),
    manual: "none" as const,
    observedCount: 1,
    attentionCount: 1,
  };
  const inbox = {
    status: "ready" as const,
    freshness: "observed" as const,
    items: [{ channelId: "owned", unreadCount: 1 } as InboxItem],
  };
  const preferences = h.session.sidebarPreferences.snapshot();
  Object.assign(h.session, {
    sidebarPreferences: {
      ...h.session.sidebarPreferences,
      snapshot: () => ({
        ...preferences,
        data: { ...preferences.data, muted: ["owned"] },
      }),
    },
    unread: {
      ...h.session.unread,
      snapshot: () => unread,
      inbox: () => inbox,
    },
  });
  mount(h);
  const row = screen.getByRole("button", { name: /^Owned/ });
  expect(row.querySelector("[data-channel-needs-you]")).toBeNull();
  expect(
    within(row).getByRole("img", { name: /^1 observed unread messages/ }),
  ).toBeInTheDocument();
});

it("keeps native rename and selection with a source-owned destination", async () => {
  const h = fixture();
  Object.assign(h.session, {
    channelDetails: {
      ...h.session.channelDetails,
      available: true,
      load: async () => {
        throw new Error("Offline");
      },
    },
  });
  const open = vi.fn();
  await h.register({
    component: ({ ui }) => (
      <ui.Conversation channelId="owned" selected onOpen={open}>
        {(c) => <c.Link label={c.name} />}
      </ui.Conversation>
    ),
  });
  const view = mount(h);
  const row = screen.getByRole("button", { name: "Owned" });
  expect(row).toHaveAttribute("aria-current", "page");
  fireEvent.click(row);
  expect(open).toHaveBeenCalledOnce();
  expect(view.open).not.toHaveBeenCalled();
  fireEvent.doubleClick(row);
  expect(
    await screen.findByRole("textbox", { name: "Chat name" }),
  ).toBeInTheDocument();
});

it.each(["before", "after"] as const)(
  "keeps a source-owned Solo destination distinct from a whole-chat row %s it when stepping",
  async (order) => {
    const h = fixture();
    await h.register({
      component: ({ ui }) => {
        const messageLink = (
          <ui.Conversation channelId="owned" selected onOpen={() => {}}>
            {(c) => <c.Link label="Message in Owned" />}
          </ui.Conversation>
        );
        const between = (
          <ui.Conversation channelId="shared">
            {(c) => <c.Link label="Between" />}
          </ui.Conversation>
        );
        const wholeChat = (
          <ui.Conversation channelId="owned">
            {(c) => <c.Link label="Whole Owned" />}
          </ui.Conversation>
        );
        return order === "after" ? (
          <>
            {messageLink}
            {between}
            {wholeChat}
          </>
        ) : (
          <>
            {wholeChat}
            {between}
            {messageLink}
          </>
        );
      },
    });
    const openMessage = {
      ...conversationTarget(h.scope, "owned"),
      messageId: "b".repeat(64),
    };
    await h.navigate(openMessage);
    mount(h, openMessage, (children) => (
      <nav aria-label="Subscribed channels">
        {children}
        <button type="button" data-channel-id="after">
          After
        </button>
      </nav>
    ));

    const sourceRow = screen.getByRole("button", { name: "Message in Owned" });
    const betweenRow = screen.getByRole("button", { name: "Between" });
    const wholeRow = screen.getByRole("button", { name: "Whole Owned" });
    const trailing = screen.getByRole("button", { name: "After" });
    expect(sourceRow).toHaveAttribute("aria-current", "page");
    expect(wholeRow).toHaveAttribute("aria-current", "page");
    // Focus recovery still identifies the row's channel via data-solo-destination-id.
    expect(sourceRow).toHaveAttribute("data-solo-destination-id", "owned");

    if (order === "after") {
      expect(adjacentConversation("next", false)).toBe(betweenRow);
      expect(adjacentConversation("previous", false)).toBeUndefined();
    } else {
      expect(adjacentConversation("previous", false)).toBe(betweenRow);
      expect(adjacentConversation("next", false)).toBe(trailing);
    }
  },
);

it("steps past a plain chat row when an onOpen-only Solo link shares its channel selection", async () => {
  const h = fixture();
  await h.register({
    component: ({ ui }) => (
      <ui.Conversation channelId="owned" onOpen={() => {}}>
        {(c) => <c.Link label="Custom-open Owned" />}
      </ui.Conversation>
    ),
  });
  const openOwned = conversationTarget(h.scope, "owned");
  await h.navigate(openOwned);
  mount(h, openOwned, (children) => (
    <nav aria-label="Subscribed channels">
      {children}
      <button type="button" data-channel-id="owned" aria-current="page">
        Plain Owned
      </button>
      <button type="button" data-channel-id="next">
        Next chat
      </button>
    </nav>
  ));

  const soloRow = screen.getByRole("button", { name: "Custom-open Owned" });
  const plainRow = screen.getByRole("button", { name: "Plain Owned" });
  const nextRow = screen.getByRole("button", { name: "Next chat" });
  expect(soloRow).toHaveAttribute("aria-current", "page");
  expect(plainRow).toHaveAttribute("aria-current", "page");
  expect(adjacentConversation("next", false)).toBe(nextRow);
  expect(adjacentConversation("previous", false)).toBeUndefined();
});

it.each([
  { name: "joined stream", change: {}, visible: true, writable: true },
  {
    name: "joined forum",
    change: { channelType: "forum" },
    visible: true,
    writable: true,
  },
  { name: "cached", change: { cached: true }, visible: true, writable: false },
  {
    name: "archived",
    change: { archived: true },
    visible: true,
    writable: false,
  },
  {
    name: "read-only guest",
    change: { readOnly: true, viewerRole: "guest" },
    visible: true,
    writable: false,
  },
  {
    name: "not joined",
    change: { members: [] },
    visible: false,
    writable: false,
  },
  {
    name: "Solo chat",
    change: { channelType: "solo" },
    visible: false,
    writable: false,
  },
  {
    name: "system channel",
    change: { channelType: "system" },
    visible: false,
    writable: false,
  },
  { name: "missing", change: {}, visible: false, writable: false },
] satisfies {
  name: string;
  change: Partial<ChannelSummary>;
  visible: boolean;
  writable: boolean;
}[])(
  "channel groups retain host access rules for $name",
  async ({ name, change, visible, writable }) => {
    const h = fixture();
    const viewer = h.session.viewer;
    assert(viewer);
    h.session.channelWrites = { ...h.session.channelWrites, available: true };
    h.roster(
      name === "missing"
        ? []
        : [
            {
              id: "source",
              name: "Source channel",
              channelType: "stream",
              members: [viewer],
              ...change,
            },
          ],
    );
    await h.register({
      component: ({ ui }) => {
        const Group = ui.ChannelGroup;
        assert(Group);
        return (
          <Group
            channelId="source"
            onSelect={() => {}}
            expanded
            controls="source-tasks"
            disclosureLabel="Hide source tasks"
            onToggle={() => {}}
            headerCreateAction={{ label: "Log call", onActivate: () => {} }}
          >
            Task content
          </Group>
        );
      },
    });
    mount(h);
    expect(!!screen.queryByRole("button", { name: "Source channel" })).toBe(
      visible,
    );
    expect(!!screen.queryByText("Task content")).toBe(visible);
    expect(
      !!screen.queryByRole("button", { name: "Log call in Source channel" }),
    ).toBe(writable);
  },
);

it("shows channel actions with artwork and help below details for the row that supplied them", async () => {
  const h = fixture();
  const viewer = h.session.viewer;
  assert(viewer);
  h.session.channelWrites = { ...h.session.channelWrites, available: true };
  const channel = {
    id: "source",
    name: "Source channel",
    channelType: "stream",
    members: [viewer],
  } as const satisfies ChannelSummary;
  const other = { ...channel, id: "other", name: "Other channel" };
  h.roster([channel, other]);
  const inspect = vi.fn();
  await h.register({
    component: ({ ui }) => {
      const Group = ui.ChannelGroup;
      assert(Group);
      return [channel, other].map(({ id }) => (
        <Group
          key={id}
          channelId={id}
          onSelect={() => {}}
          expanded={false}
          controls={`${id}-tasks`}
          disclosureLabel="Show tasks"
          onToggle={() => {}}
          {...(id === channel.id
            ? { headerCreateAction: { label: "Log call", onActivate() {} } }
            : // Plugins built before headerCreateAction pass onNewTask.
              { onNewTask() {} })}
          headerMenuActions={
            id === channel.id
              ? [
                  {
                    id: "inspect",
                    label: "Inspect catalog",
                    icon: <FlagIcon data-testid="catalog-icon" />,
                    hint: "Inspect the catalog for this channel",
                    onSelect: () => inspect(id),
                  },
                ]
              : undefined
          }
        />
      ));
    },
  });
  mount(h, conversationTarget(h.scope, other.id));
  const user = userEvent.setup();
  await user.click(
    screen.getByRole("button", { name: "Actions for Other channel" }),
  );
  expect(
    within(await screen.findByRole("menu"))
      .getAllByRole("menuitem")
      .map((item) => item.textContent),
  ).toEqual(["New task", "View channel details"]);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

  const trigger = screen.getByRole("button", {
    name: "Actions for Source channel",
  });
  await user.click(trigger);
  const menu = within(await screen.findByRole("menu"));
  const action = menu.getByRole("menuitem", { name: "Inspect catalog" });
  expect(menu.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(
    ["Log call", "View channel details", "Inspect catalog"],
  );
  expect(within(action).getByTestId("catalog-icon")).toBeVisible();
  await user.click(action);
  expect(inspect).toHaveBeenCalledExactlyOnceWith(channel.id);
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

  trigger.focus();
  await user.keyboard("{ArrowDown}");
  const keyboardAction = await screen.findByRole("menuitem", {
    name: "Inspect catalog",
  });
  const keyboardMenu = screen.getByRole("menu");
  await waitFor(() =>
    expect(keyboardMenu.contains(document.activeElement)).toBe(true),
  );
  await user.keyboard("i");
  expect(keyboardAction).toHaveFocus();
  expect(await screen.findByRole("tooltip")).toHaveTextContent(
    "Inspect the catalog for this channel",
  );
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(trigger).toHaveFocus();
  expect(inspect).toHaveBeenCalledTimes(1);

  await user.keyboard("{ArrowDown}");
  const reopenedMenu = await screen.findByRole("menu");
  await waitFor(() =>
    expect(reopenedMenu.contains(document.activeElement)).toBe(true),
  );
  await user.keyboard("i");
  await user.keyboard("{Enter}");
  expect(inspect).toHaveBeenCalledTimes(2);
  expect(inspect).toHaveBeenLastCalledWith(channel.id);
});

it("adds region entries to the existing workspace and channel heading menus", async () => {
  const h = fixture();
  const viewer = h.session.viewer;
  assert(viewer);
  h.roster([
    { id: "source", name: "Source", channelType: "stream", members: [viewer] },
  ]);
  const preferences = {
    status: "ready" as const,
    data: {
      sections: [{ id: "work", name: "Work", order: 0 }],
      assignments: {},
      starred: [],
      muted: [],
    },
  };
  h.session.sidebarPreferences = {
    ...h.session.sidebarPreferences,
    snapshot: () => preferences,
  };
  const pin = vi.fn();
  const unpin = vi.fn().mockRejectedValue(new Error("Action failed"));
  await h.register({
    composeWorkspaces: true,
    component: ({ ui }) => {
      const { Workspace, ChannelGroup } = ui;
      assert(Workspace && ChannelGroup);
      return (
        <>
          <Workspace
            id="work"
            headerMenuActions={
              ui.headerMenuActions === true
                ? [{ id: "pin", label: "Pin", onSelect: pin }]
                : undefined
            }
          />
          <ChannelGroup
            channelId="source"
            onSelect={() => {}}
            expanded
            controls="source-tasks"
            disclosureLabel="Hide source tasks"
            onToggle={() => {}}
            headerMenuActions={
              ui.headerMenuActions === true
                ? [{ id: "unpin", label: "Unpin", onSelect: unpin }]
                : undefined
            }
          />
        </>
      );
    },
  });
  const target = { version: 1, kind: "home" } as const;
  function Inventory() {
    const sidebar = useSidebarView(h.scope, true);
    return (
      <SoloInventory
        session={h.session}
        scope={h.scope}
        navigator={h.navigator}
        target={target}
        renderContents={(ordinary, _header, pendingClick, composeOrdinary) => (
          <SoloRegions
            session={h.session}
            scope={h.scope}
            navigator={h.navigator}
            target={target}
            sidebar={sidebar}
            ordinary={ordinary}
            composeOrdinary={composeOrdinary}
            pendingClick={pendingClick}
          />
        )}
      />
    );
  }
  render(<Inventory />);
  const user = userEvent.setup();
  screen.getByRole("button", { name: "Actions for Work" }).focus();
  await user.keyboard("{Enter}");
  const workspaceMenu = await screen.findByRole("menu");
  expect(
    within(workspaceMenu).getByRole("menuitem", { name: "Workspace settings" }),
  ).toBeEnabled();
  await user.click(
    within(workspaceMenu).getByRole("menuitem", { name: "Pin" }),
  );
  expect(pin).toHaveBeenCalledOnce();
  await waitFor(() =>
    expect(screen.queryByRole("menu")).not.toBeInTheDocument(),
  );
  await user.click(screen.getByRole("button", { name: "Actions for Source" }));
  const channelMenu = await screen.findByRole("menu");
  expect(
    within(channelMenu).getByRole("menuitem", { name: "View channel details" }),
  ).toBeEnabled();
  await user.click(
    within(channelMenu).getByRole("menuitem", { name: "Unpin" }),
  );
  expect(unpin).toHaveBeenCalledOnce();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The action could not run.",
  );
});

it.each([
  {
    name: "a removed viewer with retained peers",
    joined: false,
    retainedRoster: true,
  },
  {
    name: "a joined viewer without a peer roster",
    joined: true,
    retainedRoster: false,
  },
])(
  "channel groups use viewer membership for $name",
  async ({ joined, retainedRoster }) => {
    const h = fixture();
    const viewer = h.session.viewer;
    assert(viewer);
    h.roster([
      {
        id: "source",
        name: "Source channel",
        channelType: "stream",
        ...(retainedRoster ? { members: [viewer] } : {}),
        viewerMembership: { pubkey: viewer, joined },
      },
    ]);
    await h.register({
      component: ({ ui }) => {
        const Group = ui.ChannelGroup;
        assert(Group);
        return (
          <Group
            channelId="source"
            onSelect={() => {}}
            expanded
            controls="source-tasks"
            disclosureLabel="Hide source tasks"
            onToggle={() => {}}
          >
            Task content
          </Group>
        );
      },
    });
    mount(h);
    expect(!!screen.queryByRole("button", { name: "Source channel" })).toBe(
      joined,
    );
    expect(!!screen.queryByText("Task content")).toBe(joined);
  },
);

it("channel groups separate selection from disclosure, preserve children, and recheck task access", async () => {
  const h = fixture();
  const viewer = h.session.viewer;
  assert(viewer);
  h.session.channelWrites = { ...h.session.channelWrites, available: true };
  const channel: ChannelSummary = {
    id: "source",
    name: "Source channel",
    channelType: "stream",
    members: [viewer],
  };
  h.roster([channel]);
  const select = vi.fn(),
    create = vi.fn();
  function Body({ ui }: SoloRegionProps) {
    const [expanded, setExpanded] = useState(true);
    const Group = ui.ChannelGroup;
    assert(Group);
    return (
      <Group
        channelId="source"
        onSelect={select}
        expanded={expanded}
        controls="source-tasks"
        disclosureLabel="Toggle source tasks"
        onToggle={() => setExpanded(!expanded)}
        headerCreateAction={{ label: "Log call", onActivate: create }}
      >
        <input aria-label="Task draft" defaultValue="Saved draft" />
      </Group>
    );
  }
  await h.register({ component: Body });
  mount(h);
  const user = userEvent.setup();
  const title = screen.getByRole("button", { name: "Source channel" });
  await user.click(title);
  expect(select).toHaveBeenCalledOnce();
  const disclosure = screen.getByRole("button", {
    name: "Toggle source tasks",
  });
  expect(disclosure).toHaveAttribute("aria-expanded", "true");
  const draft = screen.getByRole("textbox", { name: "Task draft" });
  await user.click(disclosure);
  expect(disclosure).toHaveAttribute("aria-expanded", "false");
  expect(draft).toBeInTheDocument();
  expect(draft).not.toBeVisible();
  const dataTransfer = { types: ["Files"] };
  vi.useFakeTimers();
  try {
    fireEvent.dragEnter(title, { dataTransfer });
    act(() => vi.advanceTimersByTime(SPRING_LOAD_DELAY_MS));
    fireEvent.dragOver(title, { dataTransfer });
    expect(select).toHaveBeenCalledTimes(2);
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
  } finally {
    fireEvent.dragEnd(title, { dataTransfer });
    vi.useRealTimers();
  }
  await user.click(disclosure);
  expect(screen.getByRole("textbox", { name: "Task draft" })).toBe(draft);
  const createButton = screen.getByRole("button", {
    name: "Log call in Source channel",
  });
  // The connection can lose its writer before a roster notification rerenders it.
  h.session.channelWrites = { ...h.session.channelWrites, available: false };
  await user.click(createButton);
  expect(create).not.toHaveBeenCalled();
  h.session.channelWrites = { ...h.session.channelWrites, available: true };
  await user.click(createButton);
  expect(create).toHaveBeenCalledOnce();
  await user.click(
    screen.getByRole("button", { name: "Actions for Source channel" }),
  );
  await screen.findByRole("menu");
  await act(() => h.reconnect());
  await waitFor(() =>
    expect(screen.queryByRole("menu")).not.toBeInTheDocument(),
  );
  await act(() => h.roster([{ ...channel, members: [] }]));
  expect(draft).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Source channel" }),
  ).not.toBeInTheDocument();
});

it("gives a Team row to the first channel group that asks and the next one when it leaves", async () => {
  const h = fixture();
  const viewer = h.session.viewer;
  assert(viewer);
  h.roster([
    { id: "source", name: "Source", channelType: "stream", members: [viewer] },
  ]);
  function Body({ ui }: SoloRegionProps) {
    const [first, setFirst] = useState(true);
    const Group = ui.ChannelGroup;
    assert(Group);
    const group = (name: string) => (
      <Group
        key={name}
        channelId="source"
        placement="team-row"
        onSelect={() => {}}
        expanded
        controls={`${name}-tasks`}
        disclosureLabel={`Hide ${name} tasks`}
        onToggle={() => {}}
      >
        {name} tasks
      </Group>
    );
    return (
      <>
        <button type="button" onClick={() => setFirst(false)}>
          Remove first
        </button>
        {first && group("First")}
        {group("Second")}
      </>
    );
  }
  await h.register({ component: Body });
  mount(h);
  // No Team row is mounted yet: the holder waits, the other stays in the region.
  expect(screen.queryByText("First tasks")).not.toBeInTheDocument();
  expect(
    screen.getByText("Second tasks").closest("[data-solo-channel-group]"),
  ).not.toBeNull();
  const row = render(
    <TeamRowChannelGroup session={h.session} channelId="source">
      <button type="button">Team row</button>
    </TeamRowChannelGroup>,
  );
  const inRow = (text: string) =>
    row.container.contains(screen.queryByText(text));
  expect(inRow("First tasks")).toBe(true);
  expect(inRow("Second tasks")).toBe(false);
  await userEvent.click(screen.getByRole("button", { name: "Remove first" }));
  expect(screen.queryByText("First tasks")).not.toBeInTheDocument();
  expect(inRow("Second tasks")).toBe(true);
  expect(row.container.querySelector("[data-solo-channel-group]")).toBeNull();
  row.unmount();
  expect(screen.queryByText("Second tasks")).not.toBeInTheDocument();
});

it("keeps a Team-row group out of its channel's tile, which shows the group's attention", async () => {
  const h = fixture();
  const viewer = h.session.viewer;
  assert(viewer);
  h.roster([
    { id: "source", name: "Source", channelType: "stream", members: [viewer] },
  ]);
  let setAttention: (attention: string | undefined) => void = () => {};
  function Body({ ui }: SoloRegionProps) {
    const [attention, set] = useState<string | undefined>("2 items to review");
    setAttention = set;
    const Group = ui.ChannelGroup;
    assert(Group);
    return (
      <Group
        channelId="source"
        placement="team-row"
        onSelect={() => {}}
        expanded
        controls="source-tasks"
        disclosureLabel="Hide Source tasks"
        onToggle={() => {}}
        headerCreateAction={{ label: "Log call", onActivate: () => {} }}
        tileAttention={attention}
      >
        Source tasks
      </Group>
    );
  }
  await h.register({ component: Body });
  mount(h);
  function Tile() {
    return (
      <output>
        {useContext(TeamRowTileAttentionContext) ?? "No attention"}
      </output>
    );
  }
  const row = (tiled: boolean) => (
    <TeamRowChannelGroup session={h.session} channelId="source" tiled={tiled}>
      <Tile />
    </TeamRowChannelGroup>
  );
  const view = render(row(true));
  // The tile has no room for the group: none of it mounts.
  expect(screen.queryByText("Source tasks")).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Hide Source tasks" }),
  ).not.toBeInTheDocument();
  const tile = screen.getByRole("status");
  expect(tile).toHaveTextContent("2 items to review");
  act(() => setAttention(undefined));
  expect(tile).toHaveTextContent("No attention");
  act(() => setAttention("1 task needs you"));
  expect(tile).toHaveTextContent("1 task needs you");
  // Back in a list, the row shows the group again and no tile attention.
  view.rerender(row(false));
  expect(view.container.contains(screen.getByText("Source tasks"))).toBe(true);
  expect(
    screen.getByRole("button", { name: "Hide Source tasks" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("No attention");
  view.unmount();
  expect(screen.queryByText("Source tasks")).not.toBeInTheDocument();
});

it("omits disclosure and body on a non-expandable in-region channel group while keeping leading, create and focus safety", async () => {
  const h = fixture();
  const viewer = h.session.viewer;
  assert(viewer);
  h.session.channelWrites = { ...h.session.channelWrites, available: true };
  h.roster([
    {
      id: "source",
      name: "Handbook",
      channelType: "stream",
      members: [viewer],
    },
  ]);
  const select = vi.fn();
  const create = vi.fn();
  const openSummary = vi.fn();
  const toggle = vi.fn();
  let setExpandable: ((value: boolean) => void) | undefined;
  let seenMarker: boolean | undefined;
  function Body({ ui }: SoloRegionProps) {
    const [expandable, changeExpandable] = useState(false);
    setExpandable = changeExpandable;
    seenMarker = ui.channelGroupExpandable;
    const Group = ui.ChannelGroup;
    assert(Group);
    return (
      <Group
        channelId="source"
        expandable={expandable}
        expanded
        onSelect={select}
        controls="handbook-docs"
        disclosureLabel="Toggle Handbook docs"
        onToggle={toggle}
        headerCreateAction={{ label: "New doc", onActivate: create }}
        headerLeading={{
          icon: <span>Index</span>,
          label: "Open Handbook index",
          onActivate: openSummary,
          wrapControls: (controls) => (
            <span data-testid="leading-wrapper">{controls}</span>
          ),
        }}
      >
        <input aria-label="Doc draft" />
      </Group>
    );
  }
  await h.register({ component: Body });
  mount(h);
  const user = userEvent.setup();
  expect(seenMarker).toBe(true);
  expect(
    screen.queryByRole("button", { name: "Toggle Handbook docs" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("textbox", { name: "Doc draft" }),
  ).not.toBeInTheDocument();
  expect(toggle).not.toHaveBeenCalled();

  const leadingButton = screen.getByRole("button", {
    name: "Open Handbook index",
  });
  expect(screen.getByTestId("leading-wrapper")).toContainElement(leadingButton);
  await user.click(leadingButton);
  expect(openSummary).toHaveBeenCalledOnce();

  // Toggling expandability preserves the leading action element and its focus.
  leadingButton.focus();
  expect(leadingButton).toHaveFocus();
  await act(() => setExpandable?.(true));
  expect(screen.getByRole("button", { name: "Open Handbook index" })).toBe(
    leadingButton,
  );
  expect(leadingButton).toHaveFocus();
  await act(() => setExpandable?.(false));
  expect(screen.getByRole("button", { name: "Open Handbook index" })).toBe(
    leadingButton,
  );
  expect(leadingButton).toHaveFocus();

  await user.click(screen.getByRole("button", { name: "New doc in Handbook" }));
  expect(create).toHaveBeenCalledOnce();

  const heading = screen.getByRole("button", { name: "Handbook" });
  await user.click(heading);
  expect(select).toHaveBeenCalledOnce();

  // Flipping from expandable to non-expandable while focus is on the
  // disclosure returns focus to the group's channel heading button.
  await act(() => setExpandable?.(true));
  const disclosure = screen.getByRole("button", {
    name: "Toggle Handbook docs",
  });
  expect(screen.getByRole("textbox", { name: "Doc draft" })).toBeVisible();
  disclosure.focus();
  expect(disclosure).toHaveFocus();
  await act(() => setExpandable?.(false));
  expect(
    screen.queryByRole("button", { name: "Toggle Handbook docs" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("textbox", { name: "Doc draft" }),
  ).not.toBeInTheDocument();
  await waitFor(() => expect(heading).toHaveFocus());
});

it("channel groups share a 3,000-record roster and retain the complete native menu", async () => {
  const h = fixture();
  const viewer = h.session.viewer;
  assert(viewer);
  const channels: ChannelSummary[] = Array.from(
    { length: 3_000 },
    (_, index) => ({
      id: `source-${index}`,
      name: `Source ${index}`,
      channelType: "stream",
      members: [viewer],
    }),
  );
  h.roster(channels);
  await h.register({
    component: ({ ui }) => {
      const Group = ui.ChannelGroup;
      assert(Group);
      return (
        <>
          {channels.slice(-100).map((channel) => (
            <Group
              key={channel.id}
              channelId={channel.id}
              onSelect={() => {}}
              expanded={false}
              controls={`tasks-${channel.id}`}
              disclosureLabel={`Show ${channel.name}`}
              onToggle={() => {}}
            />
          ))}
        </>
      );
    },
  });
  const list = vi.spyOn(h.session.channels, "list");
  const ensureList = vi.spyOn(h.session.channels, "ensureList");
  const ensureChannel = vi.spyOn(h.session.channels, "ensure");
  const ensureProfiles = vi.fn(h.session.profiles.ensure);
  h.session.profiles = { ...h.session.profiles, ensure: ensureProfiles };
  const offered = Array.from(
    { length: 12 },
    (_, index) => `Native action ${index + 1}`,
  );
  const nativeActions = vi.fn(() =>
    offered.map((label) => <MenuItem key={label}>{label}</MenuItem>),
  );
  function NativeMenuOwner() {
    const navigation = useChannelNavigation();
    useEffect(() => {
      navigation?.menuActions.publish(nativeActions);
      return () => navigation?.menuActions.publish(undefined);
    }, [navigation?.menuActions]);
    return null;
  }
  const view = mount(h, undefined, (children) => (
    <ChannelNavigationProvider relay={h.relay}>
      <NativeMenuOwner />
      {children}
    </ChannelNavigationProvider>
  ));
  expect(
    view.container.querySelectorAll("[data-solo-channel-group]"),
  ).toHaveLength(100);
  expect(list.mock.calls.length).toBeLessThan(20);
  expect(ensureList).not.toHaveBeenCalled();
  expect(ensureChannel).not.toHaveBeenCalled();
  expect(ensureProfiles).not.toHaveBeenCalled();
  expect(nativeActions).not.toHaveBeenCalled();
  const user = userEvent.setup();
  const group = view.container.querySelector<HTMLElement>(
    '[data-solo-channel-group="source-2999"]',
  );
  assert(group);
  await user.click(
    within(group).getByRole("button", {
      name: "Actions for Source 2999",
    }),
  );
  const menu = await screen.findByRole("menu");
  expect(
    within(menu)
      .getAllByRole("menuitem")
      .map((item) => item.textContent),
  ).toEqual([
    "View channel details",
    ...offered,
    "Channel actions unavailable on this connection",
  ]);
});

it("renders native workspace controls for an independent source without consuming ordinary chats", async () => {
  const h = fixture();
  const viewer = h.session.viewer;
  assert(viewer);
  h.roster([
    ...h.session.channels.list().channels,
    {
      id: "team-work",
      name: "Team work",
      channelType: "stream",
      members: [viewer],
    },
  ]);
  let saved = {
    sections: [
      { id: "work", name: "Work", order: 0 },
      { id: "other", name: "Other", order: 1 },
    ],
    assignments: { "team-work": "work" } as Record<string, string>,
    starred: [] as string[],
    muted: [] as string[],
    sectionOrder: [
      "pages",
      "starred",
      "solo",
      "group:work",
      "channels",
      "group:other",
      "dms",
    ],
  };
  let snap = { status: "ready" as const, data: saved };
  const listeners = new Set<() => void>();
  const notify = () => {
    snap = { status: "ready" as const, data: saved };
    for (const listener of listeners) listener();
  };
  const reorderSections = vi.fn(
    async (_sectionId: string, sectionIds: readonly string[]) => {
      saved = { ...saved, sectionOrder: [...sectionIds] };
      notify();
      return saved;
    },
  );
  const removeSection = vi
    .fn(async (id: string) => {
      saved = {
        ...saved,
        sections: saved.sections.filter((section) => section.id !== id),
        sectionOrder: saved.sectionOrder.filter((key) => key !== `group:${id}`),
      };
      notify();
      return saved;
    })
    .mockRejectedValueOnce(new Error("Delete refused"));
  h.session.sidebarPreferences = {
    ...h.session.sidebarPreferences,
    sectionOrderWritable: true,
    sectionRemovalWritable: true,
    snapshot: () => snap,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reorderSections,
    removeSection,
  };
  const select = vi.fn();
  const create = vi.fn();
  const custom = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("Action failed"));
  const leadingActivate = vi.fn();
  await h.register({
    component: ({ ui }) => {
      const [selected, setSelected] = useState<string>();
      const Workspace = ui.Workspace;
      assert(Workspace);
      expect(ui.Chats).toBeUndefined();
      expect(ui.ChatList).toBeUndefined();
      return (
        <>
          <Workspace
            id="work"
            selected={selected === "work"}
            onSelect={() => {
              select("work");
              setSelected("work");
            }}
            headerCreateAction={{
              label: "New doc",
              onActivate: () => create("work"),
            }}
            contentLabel="docs"
            headerLeading={{
              icon: <span>Summary</span>,
              label: "Open Work summary",
              onActivate: leadingActivate,
            }}
            headerAccessory={<button type="button">Accessory</button>}
            headerMenuActions={
              ui.headerMenuActions === true
                ? [{ id: "pin", label: "Pin", onSelect: custom }]
                : undefined
            }
          >
            <button type="button">Work item</button>
          </Workspace>
          {/* Plugins built before headerCreateAction pass onNewTask. */}
          <Workspace id="other" onNewTask={() => create("other")}>
            <button type="button">Other item</button>
          </Workspace>
        </>
      );
    },
  });
  mount(h);
  const user = userEvent.setup();
  const workTitle = screen.getByRole("button", { name: "Work" });
  await user.click(workTitle);
  expect(select).toHaveBeenCalledExactlyOnceWith("work");
  expect(workTitle).toHaveAttribute("aria-current", "page");

  await user.click(screen.getByRole("button", { name: "Hide docs in Work" }));
  expect(screen.queryByRole("button", { name: "Work item" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Show docs in Work" }));
  expect(screen.getByRole("button", { name: "Work item" })).toBeVisible();

  await user.click(screen.getByRole("button", { name: "New doc in Work" }));
  expect(create).toHaveBeenCalledExactlyOnceWith("work");
  await user.click(screen.getByRole("button", { name: "New task in Other" }));
  expect(create).toHaveBeenLastCalledWith("other");
  // Plugins built before contentLabel keep the "tasks" disclosure.
  expect(
    screen.getByRole("button", { name: "Hide tasks in Other" }),
  ).toBeVisible();

  await user.click(screen.getByRole("button", { name: "Open Work summary" }));
  expect(leadingActivate).toHaveBeenCalledTimes(1);

  // Context menu stays suppressed on the independent accessory control.
  const accessory = screen.getByRole("button", { name: "Accessory" });
  accessory.focus();
  await user.keyboard("{Shift>}{F10}{/Shift}");
  expect(screen.queryByRole("menu", { name: "Actions for Work" })).toBeNull();

  await user.click(screen.getByRole("button", { name: "Actions for Work" }));
  const workMenu = await screen.findByRole("menu", {
    name: "Actions for Work",
  });
  expect(
    within(workMenu).getByRole("menuitem", { name: "Move up" }),
  ).toHaveAttribute("aria-disabled", "true");
  await user.click(within(workMenu).getByRole("menuitem", { name: "Pin" }));
  expect(custom).toHaveBeenCalledTimes(1);

  await user.click(screen.getByRole("button", { name: "Actions for Work" }));
  await user.click(
    within(await screen.findByRole("menu")).getByRole("menuitem", {
      name: "Workspace settings",
    }),
  );
  const settings = await screen.findByRole("dialog", {
    name: "Workspace settings",
  });
  await user.keyboard("{Escape}");
  await waitFor(() => expect(settings).not.toBeInTheDocument());
  expect(screen.getByRole("button", { name: "Work" })).toHaveFocus();

  await user.click(screen.getByRole("button", { name: "Actions for Work" }));
  await user.click(
    within(await screen.findByRole("menu")).getByRole("menuitem", {
      name: "Pin",
    }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The action could not run.",
  );

  await user.click(screen.getByRole("button", { name: "Actions for Work" }));
  await user.click(
    within(await screen.findByRole("menu")).getByRole("menuitem", {
      name: "Move down",
    }),
  );
  expect(reorderSections).toHaveBeenCalledExactlyOnceWith("group:work", [
    "pages",
    "starred",
    "solo",
    "group:other",
    "channels",
    "group:work",
    "dms",
  ]);

  // Removing a shared/mixed workspace prompts before clearing assignments.
  await user.click(screen.getByRole("button", { name: "Actions for Work" }));
  await user.click(
    within(await screen.findByRole("menu")).getByRole("menuitem", {
      name: "Remove workspace",
    }),
  );
  const removeDialog = await screen.findByRole("dialog", {
    name: "Remove Work?",
  });
  expect(removeDialog).toHaveTextContent(
    "1 conversation will return to their default sections.",
  );
  await waitFor(() =>
    expect(
      within(removeDialog).getByRole("button", { name: "Cancel" }),
    ).toHaveFocus(),
  );
  await user.click(
    within(removeDialog).getByRole("button", { name: "Cancel" }),
  );
  await waitFor(() => expect(removeDialog).not.toBeInTheDocument());
  expect(removeSection).not.toHaveBeenCalled();
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Work" })).toHaveFocus(),
  );

  await user.click(screen.getByRole("button", { name: "Actions for Work" }));
  await user.click(
    within(await screen.findByRole("menu")).getByRole("menuitem", {
      name: "Remove workspace",
    }),
  );
  const retryDialog = await screen.findByRole("dialog", {
    name: "Remove Work?",
  });
  await user.click(
    within(retryDialog).getByRole("button", { name: "Remove workspace" }),
  );
  expect(await within(retryDialog).findByRole("alert")).toHaveTextContent(
    "Delete refused",
  );

  await user.click(
    within(retryDialog).getByRole("button", { name: "Remove workspace" }),
  );
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Work" })).toBeNull(),
  );
  expect(removeSection).toHaveBeenCalledTimes(2);
  // Removing Work from confirmation recovers focus to the surviving sibling workspace.
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Other" })).toHaveFocus(),
  );
});

it("recovers focus, isolates keyed settings, and prevents duplicate context menus in independent workspaces", async () => {
  const h = fixture();
  let saved = {
    sections: [
      { id: "work", name: "Work", order: 0 },
      { id: "other", name: "Other", order: 1 },
    ],
    assignments: {},
    starred: [] as string[],
    muted: [] as string[],
  };
  let snap: ReturnType<typeof h.session.sidebarPreferences.snapshot> = {
    status: "idle",
  };
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const ensure = vi.fn(async () => {
    snap = { status: "ready", data: saved };
    notify();
  });
  const reorderSections = vi.fn(
    async (_sectionId: string, sectionIds: readonly string[]) => {
      saved = {
        ...saved,
        sections: sectionIds
          .map((id, order) => {
            const match = saved.sections.find((item) => item.id === id);
            return match ? { ...match, order } : undefined;
          })
          .filter((item): item is NonNullable<typeof item> => item != null),
      };
      snap = { status: "ready", data: saved };
      notify();
      return saved;
    },
  );
  const removeSection = vi.fn(async (id: string) => {
    saved = {
      ...saved,
      sections: saved.sections.filter((section) => section.id !== id),
    };
    snap = { status: "ready", data: saved };
    notify();
    return saved;
  });
  h.session.sidebarPreferences = {
    ...h.session.sidebarPreferences,
    sectionOrderWritable: true,
    sectionRemovalWritable: true,
    snapshot: () => snap,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ensure,
    reorderSections,
    removeSection,
  };
  let switchId!: (next: string) => void;
  await h.register({
    component: ({ ui }) => {
      const [activeId, setActiveId] = useState("work");
      switchId = setActiveId;
      const Workspace = ui.Workspace;
      assert(Workspace);
      return (
        <>
          <Workspace
            id={activeId}
            headerMetadata={<time dateTime="PT2M">2m</time>}
          >
            <button type="button">Custom panel item</button>
          </Workspace>
          {activeId === "work" && (
            <Workspace id="other">
              <button type="button">Other panel item</button>
            </Workspace>
          )}
        </>
      );
    },
  });
  mount(h);
  const user = userEvent.setup();
  expect(ensure).toHaveBeenCalled();
  expect(await screen.findByRole("button", { name: "Work" })).toBeVisible();
  expect(screen.getByText("2m")).toBeVisible();

  // Shift+F10 on the header opens the context menu; Shift+F10 inside the
  // overflow menu must not open a second context menu.
  await user.click(screen.getByRole("button", { name: "Actions for Work" }));
  const overflowMenu = await screen.findByRole("menu", {
    name: "Actions for Work",
  });
  const firstItem = within(overflowMenu).getAllByRole("menuitem")[0];
  assert(firstItem);
  firstItem.focus();
  await user.keyboard("{Shift>}{F10}{/Shift}");
  expect(
    screen.getAllByRole("menu", { name: "Actions for Work" }),
  ).toHaveLength(1);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

  // Legacy sectionOrder: undefined passes bare section IDs to reorderSections.
  const workHeader = screen.getByRole("button", { name: "Work" });
  workHeader.focus();
  await user.keyboard("{Shift>}{F10}{/Shift}");
  await user.click(
    within(
      await screen.findByRole("menu", { name: "Actions for Work" }),
    ).getByRole("menuitem", { name: "Move down" }),
  );
  expect(reorderSections).toHaveBeenCalledExactlyOnceWith("work", [
    "other",
    "work",
  ]);

  // Changing props.id without remounting resets settings state via key={props.id}.
  await user.click(screen.getByRole("button", { name: "Actions for Work" }));
  await user.click(
    within(await screen.findByRole("menu")).getByRole("menuitem", {
      name: "Workspace settings",
    }),
  );
  expect(
    await screen.findByRole("dialog", { name: "Workspace settings" }),
  ).toBeVisible();
  act(() => switchId("other"));
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Workspace settings" }),
    ).toBeNull(),
  );

  // Removing the last workspace while a custom panel button holds focus
  // recovers focus to the outer region summary (not document.body).
  const customItem = screen.getByRole("button", { name: "Custom panel item" });
  customItem.focus();
  expect(customItem).toHaveFocus();
  await act(async () => {
    await removeSection("other");
  });
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "Custom panel item" }),
    ).toBeNull(),
  );
  await waitFor(() =>
    expect(
      document.querySelector(
        '[data-sidebar-section="solo-region:example/work"] summary',
      ),
    ).toHaveFocus(),
  );
  expect(document.activeElement).not.toBe(document.body);

  // Reappearing after a context-menu unmount must not pop open a ghost menu,
  // and disappearing while a keyboard-opened context menu is open recovers focus.
  act(() => {
    saved = {
      ...saved,
      sections: [{ id: "other", name: "Other", order: 0 }],
    };
    snap = { status: "ready", data: saved };
    notify();
  });
  const otherHeader = await screen.findByRole("button", { name: "Other" });
  otherHeader.focus();
  await user.keyboard("{Shift>}{F10}{/Shift}");
  expect(
    await screen.findByRole("menu", { name: "Actions for Other" }),
  ).toBeVisible();
  await act(async () => {
    await removeSection("other");
  });
  await waitFor(() =>
    expect(
      document.querySelector(
        '[data-sidebar-section="solo-region:example/work"] summary',
      ),
    ).toHaveFocus(),
  );
  act(() => {
    saved = {
      ...saved,
      sections: [{ id: "other", name: "Other", order: 0 }],
    };
    snap = { status: "ready", data: saved };
    notify();
  });
  expect(await screen.findByRole("button", { name: "Other" })).toBeVisible();
  expect(screen.queryByRole("menu", { name: "Actions for Other" })).toBeNull();
});

it("keeps ui.Workspace absent for secondary composing sources without a composition provider", async () => {
  const h = fixture();
  const seen: Record<
    string,
    { workspace: boolean; chats: boolean; chatList: boolean }
  > = {};
  await h.register(
    {
      id: "first",
      order: 0,
      composeWorkspaces: true,
      component: ({ ui }) => {
        seen.first = {
          workspace: Boolean(ui.Workspace),
          chats: Boolean(ui.Chats),
          chatList: Boolean(ui.ChatList),
        };
        return <div>Primary composing</div>;
      },
    },
    "first",
  );
  await h.register(
    {
      id: "second",
      order: 1,
      composeWorkspaces: true,
      component: ({ ui }) => {
        seen.second = {
          workspace: Boolean(ui.Workspace),
          chats: Boolean(ui.Chats),
          chatList: Boolean(ui.ChatList),
        };
        return <div>Secondary composing</div>;
      },
    },
    "second",
  );
  mount(h, undefined, undefined, undefined, (compose) =>
    compose({
      ordinary: <div>Ordinary</div>,
      chats: <div>Chats</div>,
      chatList: <div>Chat list</div>,
      workspaces: [],
    }),
  );
  expect(screen.getByText("Primary composing")).toBeVisible();
  expect(screen.getByText("Secondary composing")).toBeVisible();
  expect(seen.first).toEqual({
    workspace: true,
    chats: true,
    chatList: true,
  });
  expect(seen.second).toEqual({
    workspace: false,
    chats: false,
    chatList: false,
  });
});

it("recovers focus to a surviving sidebar heading when an independent region disappears while a dialog or menu is open", async () => {
  const h = fixture();
  const saved = {
    sections: [{ id: "work", name: "Work", order: 0 }],
    assignments: {},
    starred: [] as string[],
    muted: [] as string[],
  };
  const snap = { status: "ready" as const, data: saved };
  h.session.sidebarPreferences = {
    ...h.session.sidebarPreferences,
    sectionOrderWritable: true,
    sectionRemovalWritable: true,
    snapshot: () => snap,
    subscribe: () => () => {},
  };
  const source = await h.register({
    id: "work",
    order: 0,
    component: ({ ui }) => {
      const Workspace = ui.Workspace;
      assert(Workspace);
      return <Workspace id="work" />;
    },
  });
  mount(h, undefined, (children) => (
    <>
      {children}
      <div data-sidebar-section="solo">
        <details open>
          <summary tabIndex={0}>Solo</summary>
        </details>
      </div>
    </>
  ));
  const user = userEvent.setup();
  const soloSummary = document.querySelector<HTMLElement>(
    '[data-sidebar-section="solo"] summary',
  );
  assert(soloSummary);

  // Hiding the entire region while Workspace settings holds focus recovers to Solo.
  await user.click(screen.getByRole("button", { name: "Actions for Work" }));
  await user.click(
    within(await screen.findByRole("menu")).getByRole("menuitem", {
      name: "Workspace settings",
    }),
  );
  expect(
    await screen.findByRole("dialog", { name: "Workspace settings" }),
  ).toBeVisible();
  act(() => {
    source.update({
      status: "ready",
      binding: source.binding(),
      revision: 2,
      hidden: true,
    });
  });
  await waitFor(() => expect(soloSummary).toHaveFocus());

  // Reappear, open the context menu by keyboard, and hide the region again.
  act(() => {
    source.update({
      status: "ready",
      binding: source.binding(),
      revision: 3,
      hidden: false,
    });
  });
  const workHeader = await screen.findByRole("button", { name: "Work" });
  workHeader.focus();
  await user.keyboard("{Shift>}{F10}{/Shift}");
  expect(
    await screen.findByRole("menu", { name: "Actions for Work" }),
  ).toBeVisible();
  act(() => {
    source.update({
      status: "ready",
      binding: source.binding(),
      revision: 4,
      hidden: true,
    });
  });
  await waitFor(() => expect(soloSummary).toHaveFocus());
});

it("moves independent workspaces across their visible neighbors when the region renders a subset", async () => {
  const h = fixture();
  let saved = {
    sections: [
      { id: "b", name: "Beta", order: 0 },
      { id: "a", name: "Alpha", order: 1 },
      { id: "c", name: "Gamma", order: 2 },
    ],
    assignments: {},
    starred: [] as string[],
    muted: [] as string[],
    sectionOrder: [
      "pages",
      "starred",
      "solo",
      "group:b",
      "group:a",
      "channels",
      "group:c",
      "dms",
    ],
  };
  let snap = { status: "ready" as const, data: saved };
  const listeners = new Set<() => void>();
  const reorderSections = vi.fn(
    async (_sectionId: string, sectionIds: readonly string[]) => {
      saved = { ...saved, sectionOrder: [...sectionIds] };
      snap = { status: "ready", data: saved };
      for (const listener of listeners) listener();
      return saved;
    },
  );
  h.session.sidebarPreferences = {
    ...h.session.sidebarPreferences,
    sectionOrderWritable: true,
    snapshot: () => snap,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reorderSections,
  };
  await h.register({
    component: ({ ui }) => {
      const Workspace = ui.Workspace;
      assert(Workspace);
      const [order, setOrder] = useState<readonly string[]>(saved.sectionOrder);
      useEffect(
        () =>
          h.session.sidebarPreferences.subscribe(() => {
            const next =
              h.session.sidebarPreferences.snapshot().data?.sectionOrder;
            if (next) setOrder([...next]);
          }),
        [],
      );
      const visibleOrder = order
        .filter((key) => key === "group:a" || key === "group:c")
        .map((key) => key.slice(6));
      return (
        <>
          {visibleOrder.map((id) => (
            <Workspace key={id} id={id} />
          ))}
        </>
      );
    },
  });
  mount(h);
  const user = userEvent.setup();

  // Alpha is first in the region even though Beta precedes it in shared order.
  await user.click(screen.getByRole("button", { name: "Actions for Alpha" }));
  const alphaMenu = await screen.findByRole("menu", {
    name: "Actions for Alpha",
  });
  expect(
    within(alphaMenu).getByRole("menuitem", { name: "Move up" }),
  ).toHaveAttribute("aria-disabled", "true");
  expect(
    within(alphaMenu).getByRole("menuitem", { name: "Move down" }),
  ).not.toHaveAttribute("aria-disabled", "true");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

  // Moving Gamma up crosses visible neighbor Alpha (not hidden Beta).
  await user.click(screen.getByRole("button", { name: "Actions for Gamma" }));
  const gammaMenu = await screen.findByRole("menu", {
    name: "Actions for Gamma",
  });
  expect(
    within(gammaMenu).getByRole("menuitem", { name: "Move down" }),
  ).toHaveAttribute("aria-disabled", "true");
  await user.click(
    within(gammaMenu).getByRole("menuitem", { name: "Move up" }),
  );
  expect(reorderSections).toHaveBeenLastCalledWith("group:c", [
    "pages",
    "starred",
    "solo",
    "group:b",
    "group:c",
    "channels",
    "group:a",
    "dms",
  ]);

  // Now Gamma is first visually; moving it down crosses Alpha back into [Beta, Alpha, Gamma].
  await user.click(screen.getByRole("button", { name: "Actions for Gamma" }));
  const movedGammaMenu = await screen.findByRole("menu", {
    name: "Actions for Gamma",
  });
  await user.click(
    within(movedGammaMenu).getByRole("menuitem", { name: "Move down" }),
  );
  expect(reorderSections).toHaveBeenLastCalledWith("group:c", [
    "pages",
    "starred",
    "solo",
    "group:b",
    "group:a",
    "channels",
    "group:c",
    "dms",
  ]);
});

it("orders independent workspace groups by the saved section order across many workspace rows", async () => {
  const { deriveIndependentWorkspaceGroups } = await import(
    "./WorkspaceComposition"
  );
  const count = 120;
  const sections = Array.from({ length: count }, (_, index) => ({
    id: `ws-${index}`,
    name: `Workspace ${index}`,
    order: index,
  }));
  const sectionOrder = [
    "pages",
    "starred",
    "solo",
    ...[...sections].reverse().map((section) => `group:${section.id}`),
    "channels",
    "dms",
  ];
  const saved = {
    sections,
    assignments: {},
    starred: [] as string[],
    muted: [] as string[],
    sectionOrder,
  };
  const first = deriveIndependentWorkspaceGroups(saved);
  expect(first.groups.map((group) => group.id)).toEqual(
    [...sections].reverse().map((section) => section.id),
  );
  expect(first.byId.get("ws-0")?.name).toBe("Workspace 0");
  expect(first.byId.get(`ws-${count - 1}`)?.name).toBe(
    `Workspace ${count - 1}`,
  );
  const updated = { ...saved, sectionOrder: [...sectionOrder].reverse() };
  const next = deriveIndependentWorkspaceGroups(updated);
  expect(next.groups.map((group) => group.id)).toEqual(
    sections.map((section) => section.id),
  );

  const h = fixture();
  const snap = { status: "ready" as const, data: saved };
  h.session.sidebarPreferences = {
    ...h.session.sidebarPreferences,
    snapshot: () => snap,
    subscribe: () => () => {},
  };
  await h.register({
    component: ({ ui }) => {
      const Workspace = ui.Workspace;
      assert(Workspace);
      return (
        <>
          {first.groups.map((group) => (
            <Workspace key={group.id} id={group.id} />
          ))}
        </>
      );
    },
  });
  const view = mount(h);
  expect(view.container.querySelectorAll("[data-solo-workspace]")).toHaveLength(
    count,
  );
  expect(screen.getByRole("button", { name: "Workspace 0" })).toBeVisible();
  expect(
    screen.getByRole("button", { name: `Workspace ${count - 1}` }),
  ).toBeVisible();
});

it.each([false, true])(
  "moves independent region slots among native cards without remounting (hosted: %s)",
  async (hosted) => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const h = fixture();
    function Body() {
      const [clicks, setClicks] = useState(0);
      return (
        <button type="button" onClick={() => setClicks(clicks + 1)}>
          Clicks {clicks}
        </button>
      );
    }
    const sections = new SidebarSectionsService(h.root);
    const work = await h.register({ component: Body });
    if (hosted) {
      const card = h.root
        .extend({ pluginOwner: { id: "example", revision: "one" } })
        .plugin((ctx) => {
          ctx.sidebarSections?.registerCard?.({
            id: "work-card",
            title: "Work",
            soloRegion: work.handle,
          });
        });
      await card.await();
    }
    await h.register({
      id: "other",
      title: "Other",
      component: () => <p>Other region</p>,
    });
    h.roster(
      [
        {
          id: "chat",
          name: "Ordinary chat",
          channelType: "solo",
          creator: h.session.viewer,
          labels: ["buzz.solo"],
          cached: true,
        },
      ],
      "ready",
    );
    const view = () => (
      <ToastProvider>
        <ChannelNavigationProvider relay={h.relay}>
          <PrimarySidebar
            sidebarSections={{
              version: 1,
              register: () => {},
              snapshot: sections.snapshot,
              subscribe: sections.subscribe,
            }}
            relay={h.relay}
            navigator={h.navigator}
            target={{ version: 1, kind: "home" }}
          >
            {null}
          </PrimarySidebar>
        </ChannelNavigationProvider>
      </ToastProvider>
    );
    const mounted = render(view());
    const user = userEvent.setup();
    await screen.findByLabelText("Favorites", { selector: "summary" });
    const heading = await screen.findByLabelText("Work", {
      selector: "summary",
    });
    const key = heading
      .closest("[data-sidebar-section]")
      ?.getAttribute("data-sidebar-section");
    assert(key);
    if (hosted) expect(key).toBe("plugin:example/work-card");
    const order = () =>
      [...document.querySelectorAll("[data-sidebar-section]")].map((node) =>
        node.getAttribute("data-sidebar-section"),
      );
    await user.click(screen.getByRole("button", { name: "Clicks 0" }));
    const body = screen.getByRole("button", { name: "Clicks 1" });
    const move = async (direction: "up" | "down") => {
      const menu = screen.getByRole("button", {
        name: "More actions for Work",
      });
      menu.focus();
      await user.keyboard("{Enter}");
      const item = await screen.findByRole("menuitem", {
        name: direction === "up" ? /^Move up$/ : /^Move down$/,
      });
      item.focus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    };
    const initial = order();
    expect(initial.indexOf(key)).toBeGreaterThan(initial.indexOf("solo"));
    // The preference writer is unavailable in this fixture; region placement is local.
    for (
      let count = 0;
      order().indexOf(key) > 0 && count < initial.length;
      count++
    )
      await move("up");
    expect(order()).toEqual([key, ...initial.filter((id) => id !== key)]);
    await move("down");
    expect(order().slice(0, 2)).toEqual([initial[0], key]);
    await move("up");
    expect(order()).toEqual([key, ...initial.filter((id) => id !== key)]);
    expect(screen.getByRole("button", { name: "Clicks 1" })).toBe(body);
    expect(screen.getByText("Other region")).toBeVisible();
    expect(
      screen.getAllByRole("button", { name: /^Ordinary chat(?: |$)/ }),
    ).toHaveLength(1);
    const placed = order();
    mounted.unmount();
    render(view());
    await screen.findByLabelText("Work", { selector: "summary" });
    expect(order()).toEqual(placed);
    expect(
      screen.getAllByRole("button", { name: /^Ordinary chat(?: |$)/ }),
    ).toHaveLength(1);
  },
);

it("keeps the workspace-hosting Solo card active when moving built-ins after sync and keeps it above Team when an embedded workspace moves", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const h = fixture();
  let savedPrefs = {
    sections: [
      { id: "ws1", name: "First WS", order: 0 },
      { id: "ws2", name: "Second WS", order: 1 },
    ],
    assignments: {},
    starred: [] as string[],
    muted: [] as string[],
    sectionOrder: [
      "pages",
      "starred",
      "solo",
      "group:ws1",
      "group:ws2",
      "channels",
      "dms",
    ],
  };
  let prefSnap = { status: "ready" as const, data: savedPrefs };
  const prefListeners = new Set<() => void>();
  h.session.sidebarPreferences = {
    ...h.session.sidebarPreferences,
    writable: true,
    starWritable: true,
    sectionOrderWritable: true,
    snapshot: () => prefSnap,
    subscribe: (listener) => {
      prefListeners.add(listener);
      return () => prefListeners.delete(listener);
    },
    reorderSections: vi.fn(
      async (_sectionId: string, sectionIds: readonly string[]) => {
        savedPrefs = { ...savedPrefs, sectionOrder: [...sectionIds] };
        prefSnap = { status: "ready", data: savedPrefs };
        for (const listener of prefListeners) listener();
        return savedPrefs;
      },
    ),
  };
  await h.register({
    id: "host",
    title: "Host",
    order: 0,
    composeWorkspaces: true,
    component: ({ ui }) => {
      const Workspace = ui.Workspace;
      const Chats = ui.Chats;
      assert(Workspace && Chats);
      return (
        <div data-host-composing="">
          <Workspace id="ws1" />
          <Workspace id="ws2" />
          <Chats />
        </div>
      );
    },
  });
  await h.register({
    id: "indep",
    title: "Indep",
    order: 1,
    component: () => <p>Indep region</p>,
  });
  h.roster(
    [
      {
        id: "chat",
        name: "Ordinary chat",
        channelType: "solo",
        creator: h.session.viewer,
        labels: ["buzz.solo"],
        cached: true,
      },
      {
        id: "general",
        name: "general",
        channelType: "stream",
        cached: true,
      },
      {
        id: "dm-1",
        name: "Alice",
        channelType: "dm",
        cached: true,
      },
    ],
    "ready",
  );
  // Pre-seed synced order: Host after Favorites, Indep after Team; then sync moved Team above Favorites.
  const hostKey = "solo-region:example/host";
  const indepKey = "solo-region:example/indep";
  writeView(h.scope, "channel-sidebar", {
    collapsed: [],
    contributionOrder: ["starred", hostKey, "channels", indepKey, "dms"],
    scrollTop: 0,
  });
  savedPrefs = {
    ...savedPrefs,
    sectionOrder: [
      "pages",
      "channels",
      "starred",
      "solo",
      "group:ws1",
      "group:ws2",
      "dms",
    ],
  };
  prefSnap = { status: "ready", data: savedPrefs };
  render(
    <ToastProvider>
      <ChannelNavigationProvider relay={h.relay}>
        <PrimarySidebar
          relay={h.relay}
          navigator={h.navigator}
          target={{ version: 1, kind: "home" }}
        >
          {null}
        </PrimarySidebar>
      </ChannelNavigationProvider>
    </ToastProvider>,
  );
  const user = userEvent.setup();
  await screen.findByLabelText("Host", { selector: "summary" });
  const topOrder = () =>
    [...document.querySelectorAll("[data-sidebar-section]")]
      .filter((el) => !el.parentElement?.closest("[data-sidebar-section]"))
      .map((el) => el.getAttribute("data-sidebar-section"));
  expect(topOrder()).toContain(hostKey);
  expect(topOrder()).toContain(indepKey);
  expect(topOrder().indexOf(indepKey)).toBeLessThan(
    topOrder().indexOf("starred"),
  );
  expect(document.querySelector("[data-host-composing]")).not.toBeNull();
  // Move Direct messages up (only a built-in move): Host must stay workspace-hosting.
  const clickMenu = async (label: string, item: RegExp) => {
    const btn = screen.getByRole("button", { name: label });
    btn.focus();
    await user.keyboard("{Enter}");
    const menuitem = await screen.findByRole("menuitem", { name: item });
    menuitem.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  };
  await clickMenu("More actions for Direct messages", /^Move up$/);
  expect(document.querySelector("[data-host-composing]")).not.toBeNull();

  // Move Favorites up across Indep (built-in move saving local card placement):
  // Favorites crosses Indep visually while Host remains the workspace-hosting card.
  await clickMenu("More actions for Favorites", /^Move up$/);
  expect(topOrder()).toContain(hostKey);
  expect(topOrder()).toContain(indepKey);
  expect(topOrder().indexOf("starred")).toBeLessThan(
    topOrder().indexOf(indepKey),
  );
  expect(topOrder().indexOf(indepKey)).toBeLessThan(
    topOrder().indexOf(hostKey),
  );
  expect(document.querySelector("[data-host-composing]")).not.toBeNull();

  // Move Direct messages up across Host so Host lands in the trailing bucket:
  // Host still retains workspace composition even after trailing placement.
  act(() => {
    savedPrefs = {
      ...savedPrefs,
      sectionOrder: [
        "pages",
        "channels",
        "solo",
        "group:ws1",
        "group:ws2",
        "starred",
        "dms",
      ],
    };
    prefSnap = { status: "ready", data: savedPrefs };
    for (const listener of prefListeners) listener();
  });
  await clickMenu("More actions for Direct messages", /^Move up$/);
  expect(topOrder()).toContain(hostKey);
  expect(topOrder().indexOf("dms")).toBeLessThan(topOrder().indexOf(hostKey));
  expect(document.querySelector("[data-host-composing]")).not.toBeNull();

  // Put Team after the two embedded workspaces, move Host above Team, then
  // Move down on Second WS: Host must stay above Team.
  act(() => {
    savedPrefs = {
      ...savedPrefs,
      sectionOrder: [
        "pages",
        "starred",
        "solo",
        "group:ws1",
        "group:ws2",
        "channels",
        "dms",
      ],
    };
    prefSnap = { status: "ready", data: savedPrefs };
    for (const listener of prefListeners) listener();
  });
  for (
    let guard = 0;
    topOrder().indexOf(hostKey) > topOrder().indexOf("channels") && guard < 10;
    guard++
  )
    await clickMenu("More actions for Host", /^Move up$/);
  expect(topOrder()).toContain(hostKey);
  expect(topOrder()).toContain("channels");
  expect(topOrder().indexOf(hostKey)).toBeLessThan(
    topOrder().indexOf("channels"),
  );
  await clickMenu("Actions for Second WS", /^Move down$/);
  expect(topOrder()).toContain(hostKey);
  expect(topOrder()).toContain("channels");
  expect(topOrder().indexOf(hostKey)).toBeLessThan(
    topOrder().indexOf("channels"),
  );

  // Built-in Solo remains a top-level target while Host composes workspaces:
  // Host can move above Solo and stays there.
  for (
    let guard = 0;
    topOrder().indexOf(hostKey) > topOrder().indexOf("solo") && guard < 10;
    guard++
  )
    await clickMenu("More actions for Host", /^Move up$/);
  expect(topOrder()).toContain(hostKey);
  expect(topOrder()).toContain("solo");
  expect(topOrder().indexOf(hostKey)).toBeLessThan(topOrder().indexOf("solo"));
});

it("renders the Solo fallback once when multiple sourceless recovery regions render per-slot", () => {
  const h = fixture();
  h.roster([
    {
      id: "first",
      name: "First recovery",
      channelType: "solo",
      creator: h.session.viewer,
      labels: ["buzz.solo", "buzz.region:example:alpha"],
      cached: true,
    },
    {
      id: "second",
      name: "Second recovery",
      channelType: "solo",
      creator: h.session.viewer,
      labels: ["buzz.solo", "buzz.region:example:beta"],
      cached: true,
    },
  ]);
  const sidebar = {
    list: { current: null },
    savedLocation: undefined,
    collapsed: [] as string[],
    contributionOrder: [] as string[],
    soloRegionOrder: undefined,
    setContributionOrder: () => {},
    toggle: () => {},
    retryReveal: () => {},
    revealAgain: () => {},
    adjustScrollAnchor: () => {},
    captureScrollAnchor: { current: undefined },
  };
  render(
    <ToastProvider>
      <SoloRegions
        session={h.session}
        scope={h.scope}
        target={{ version: 1, kind: "home" }}
        navigator={h.navigator}
        sidebar={sidebar}
        regionKey="example/alpha"
        fallback={<div data-solo-fallback="">Ordinary fallback</div>}
      />
      <SoloRegions
        session={h.session}
        scope={h.scope}
        target={{ version: 1, kind: "home" }}
        navigator={h.navigator}
        sidebar={sidebar}
        regionKey="example/beta"
        fallback={<div data-solo-fallback="">Ordinary fallback</div>}
      />
    </ToastProvider>,
  );
  expect(screen.getAllByText("Ordinary fallback")).toHaveLength(1);
});

it("keeps unembedded top-level workspace headings in Solo card move order when a composing plugin omits them", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const h = fixture();
  let savedPrefs = {
    sections: [
      { id: "ws1", name: "Embedded WS", order: 0 },
      { id: "ws2", name: "Top Level WS", order: 1 },
    ],
    assignments: {},
    starred: [] as string[],
    muted: [] as string[],
    sectionOrder: [
      "pages",
      "starred",
      "solo",
      "group:ws1",
      "group:ws2",
      "channels",
      "dms",
    ],
  };
  let prefSnap = { status: "ready" as const, data: savedPrefs };
  const prefListeners = new Set<() => void>();
  h.session.sidebarPreferences = {
    ...h.session.sidebarPreferences,
    writable: true,
    starWritable: true,
    sectionOrderWritable: true,
    snapshot: () => prefSnap,
    subscribe: (listener) => {
      prefListeners.add(listener);
      return () => prefListeners.delete(listener);
    },
    reorderSections: vi.fn(
      async (_sectionId: string, sectionIds: readonly string[]) => {
        savedPrefs = { ...savedPrefs, sectionOrder: [...sectionIds] };
        prefSnap = { status: "ready", data: savedPrefs };
        for (const listener of prefListeners) listener();
        return savedPrefs;
      },
    ),
  };
  await h.register({
    id: "host",
    title: "Host",
    order: 0,
    composeWorkspaces: true,
    component: ({ ui }) => {
      const Workspace = ui.Workspace;
      const Chats = ui.Chats;
      assert(Workspace && Chats);
      return (
        <div data-embedded-ws="">
          <Workspace id="ws1" />
          <Chats />
        </div>
      );
    },
  });
  await h.register({
    id: "indep",
    title: "Indep",
    order: 1,
    component: () => <p>Indep region</p>,
  });
  h.roster(
    [
      {
        id: "chat",
        name: "Ordinary chat",
        channelType: "solo",
        creator: h.session.viewer,
        labels: ["buzz.solo"],
        cached: true,
      },
      {
        id: "general",
        name: "general",
        channelType: "stream",
        cached: true,
      },
    ],
    "ready",
  );
  const hostKey = "solo-region:example/host";
  const indepKey = "solo-region:example/indep";
  writeView(h.scope, "channel-sidebar", {
    collapsed: [],
    contributionOrder: [
      "pages",
      "starred",
      hostKey,
      "solo",
      "group:ws2",
      indepKey,
      "channels",
      "dms",
    ],
    scrollTop: 0,
  });
  render(
    <ToastProvider>
      <ChannelNavigationProvider relay={h.relay}>
        <PrimarySidebar
          relay={h.relay}
          navigator={h.navigator}
          target={{ version: 1, kind: "home" }}
        >
          {null}
        </PrimarySidebar>
      </ChannelNavigationProvider>
    </ToastProvider>,
  );
  const user = userEvent.setup();
  await screen.findByLabelText("Top Level WS", { selector: "summary" });
  expect(document.querySelector("[data-embedded-ws]")).not.toBeNull();
  const topOrder = () =>
    [...document.querySelectorAll("[data-sidebar-section]")]
      .filter((el) => !el.parentElement?.closest("[data-sidebar-section]"))
      .map((el) => el.getAttribute("data-sidebar-section"));
  expect(topOrder()).toContain("group:ws2");
  expect(topOrder()).toContain(indepKey);
  expect(topOrder().indexOf("group:ws2")).toBeLessThan(
    topOrder().indexOf(indepKey),
  );
  const btn = screen.getByRole("button", { name: "More actions for Indep" });
  btn.focus();
  await user.keyboard("{Enter}");
  const moveUp = await screen.findByRole("menuitem", { name: /^Move up$/ });
  moveUp.focus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(topOrder().indexOf(indepKey)).toBeLessThan(
    topOrder().indexOf("group:ws2"),
  );
});
