import { useState, type ReactNode } from "react";
// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { SidebarScope } from "../../features/channel-navigation/sidebar-scope-service";
import { act, render } from "@testing-library/react";
import { vi } from "vitest";
import { createRelaySession } from "../../features/relay/session";
import type { RelaySession } from "../../features/relay/session";
import { channelTyping } from "../../features/relay/use-channel-typing";
import type { ReadTransport } from "../../features/relay/transport";
import type { FederatedIdentity } from "../../features/federated-identity/service";
import type { RelayData, RelaySnapshot } from "../../features/relay/service";
import type {
  Navigation,
  NavigationOpenOptions,
} from "../../features/navigation/controller";
import type { ChannelList } from "../../features/relay/contracts";
import {
  ChannelNavigationProvider,
  useChannelNavigation,
} from "../../features/channel-navigation/ChannelNavigationState";
import type { OpenTarget } from "../../features/navigation/targets";
import { NewMenu } from "./NewMenu";
import type { Agents } from "../../features/agents/service";
import { PrimarySidebar } from "./sidebar-section-testing";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { SoloInventory } from "../../bundled/channels/SoloInventory";
import {
  conversationTarget,
  sidebarTarget,
} from "../../features/channel-navigation/routes";
import type { ContributionReader } from "../../features/conversation/contracts";
import type { ChatIcon, ChatMenu } from "../../features/conversation/service";
import type { SidebarRows } from "../../features/channel-navigation/sidebar-rows-service";
import type { SidebarSections } from "../../features/channel-navigation/sidebar-sections-service";

export const owners: ReturnType<typeof createRelaySession>[] = [];
export const id = "11111111-1111-4111-8111-111111111111";
export const other = "22222222-2222-4222-8222-222222222222";
export const agent = "a".repeat(64);
export const outsider = "b".repeat(64);
export const viewer = "c".repeat(64);
export const root = "d".repeat(64);
export const scope = `https://relay.test:${viewer}`;
const emptyInbox = Object.freeze({
  status: "ready" as const,
  items: [],
  freshness: "unknown" as const,
});

export function fixture(
  combined = false,
  canCreate = false,
  agents?: Agents,
  counts = { observedCount: 2, attentionCount: 1 },
  /** Newer, read Solo chats ahead of Planning and Other; only Planning is unread. */
  newer = 0,
  chatIcons?: ContributionReader<ChatIcon>,
  chatMenus?: ContributionReader<ChatMenu>,
  host: {
    transport?: ReadTransport;
    federatedIdentity?: FederatedIdentity;
    sidebarScope?: SidebarScope;
    sidebarRows?: SidebarRows;
    sidebarSections?: SidebarSections;
  } = {},
) {
  const owner = createRelaySession(host.transport ?? null);
  owners.push(owner);
  const base = owner.session;
  const listeners = new Set<() => void>();
  const rosterListeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  let typing: ReturnType<RelaySession["typing"]["snapshot"]> = [];
  let activity: ReturnType<RelaySession["agentActivity"]["snapshot"]> = {
    ...base.agentActivity.snapshot(),
    status: "disabled",
  };
  let unread: ReturnType<RelaySession["unread"]["snapshot"]> = {
    target: { kind: "channel", channelId: id },
    ...counts,
    coverage: "observed",
    freshness: "observed",
    manual: "none",
  };
  let threads: ReturnType<RelaySession["unread"]["activity"]> = {
    channelId: id,
    items: [],
    coverage: "observed",
    freshness: "observed",
  };
  const read = new Map<
    string,
    ReturnType<RelaySession["unread"]["snapshot"]>
  >();
  const markThrough = vi.fn(async () => ({
    operationId: "read",
    durability: "saved" as const,
    sync: "pending" as const,
  }));
  let list: ChannelList = {
    status: "ready" as const,
    channels: [
      {
        id,
        name: "Planning",
        channelType: "solo" as const,
        creator: viewer,
        ...(combined ? { cached: true } : {}),
      },
      {
        id: other,
        name: "Other",
        channelType: "solo" as const,
        creator: viewer,
      },
      ...Array.from({ length: newer }, (_, index) => ({
        id: `newer-${index}`,
        name: `Newer ${index}`,
        channelType: "solo" as const,
        creator: viewer,
        lastActivityAt: 1_000 - index,
      })),
    ],
  };
  const preferences = {
    status: "ready" as const,
    // Fixture activity is near the epoch, so keep every Solo chat listed
    // rather than the default last 30 days.
    data: {
      sections: [],
      assignments: {},
      starred: [],
      muted: [],
      filters: { solo: "all" as const },
    },
  };
  const choices = {
    ...base.agentChoices.snapshot(),
    identities: [{ pubkey: agent, name: "Owned Agent", managed: true }],
  } satisfies ReturnType<RelaySession["agentChoices"]["snapshot"]>;
  const profiles = new Map([
    [agent, { name: "Owned Agent", isAgent: true as const }],
    [outsider, { name: "Outside Agent", isAgent: true as const }],
  ]);
  const session: RelaySession = {
    ...base,
    scope,
    viewer,
    channelCreation: { ...base.channelCreation, available: canCreate },
    channels: {
      ...base.channels,
      list: () => list,
      subscribeList(listener) {
        rosterListeners.add(listener);
        return () => rosterListeners.delete(listener);
      },
      ensureList() {},
    },
    sidebarPreferences: {
      ...base.sidebarPreferences,
      sectionCreationWritable: canCreate,
      snapshot: () => preferences,
      ensure: async () => {},
    },
    typing: {
      ...base.typing,
      snapshot: () => typing,
      subscribe,
      // Per-conversation readers see the same fake typing as snapshot readers.
      channel: (channelId: string) =>
        channelTyping({ snapshot: () => typing, subscribe }, channelId),
      subscribeChannel: (_channelId: string, listener: () => void) =>
        subscribe(listener),
    },
    agentActivity: {
      ...base.agentActivity,
      snapshot: () => activity,
      subscribe,
      subscribeWorking: subscribe,
      workingSnapshot: () =>
        JSON.stringify(
          activity.turns
            .filter((turn) => turn.state === "working")
            .map((turn) => turn.channelId),
        ),
    },
    agentChoices: { ...base.agentChoices, snapshot: () => choices },
    profiles: { ...base.profiles, snapshot: () => profiles },
    unread: {
      ...base.unread,
      snapshot: (target) => {
        if (!newer || target.kind !== "channel" || target.channelId === id)
          return unread;
        // Stable per channel, as external-store snapshots must be.
        const known = read.get(target.channelId);
        if (known) return known;
        const quiet = {
          ...unread,
          target,
          observedCount: 0,
          attentionCount: 0,
        };
        read.set(target.channelId, quiet);
        return quiet;
      },
      subscribe: (_target, listener) => subscribe(listener),
      activity: () => threads,
      // Like the real store, the same snapshot until the inbox changes.
      inbox: () => emptyInbox,
      subscribeInbox: () => () => {},
      subscribeActivity: (_id, listener) => subscribe(listener),
      markThrough,
    },
  };
  let snapshot: RelaySnapshot = {
    status: "ready",
    session,
    generation: 1,
    scope,
    viewer,
  };
  const relay: RelayData = {
    snapshot: () => snapshot,
    subscribe,
    retry() {},
    tryAgain() {},
    disconnect() {},
    async clearCache() {},
  };
  let attempt = 0;
  let visit = new AbortController();
  let sidebar: NavigationOpenOptions["sidebar"];
  // Each opening ends the previous attempt's visit, as the controller does.
  const begin = (next: OpenTarget, options?: NavigationOpenOptions) => {
    sidebar = options?.sidebar;
    target = next;
    attempt++;
    visit.abort();
    visit = new AbortController();
  };
  const open = vi.fn(
    async (next: OpenTarget, options?: NavigationOpenOptions) => {
      begin(next, options);
      rendered.rerender(tree());
      publish();
      return { status: "opened" as const };
    },
  );
  const navigator = {
    open,
    subscribe,
    snapshot: () => ({
      entry: { target },
      attempt: {
        id: String(attempt),
        signal: visit.signal,
        sidebar,
      },
    }),
  } as unknown as Navigation;
  let target: OpenTarget = conversationTarget(scope, other);
  let sidebarVisible = true;
  const publish = () => {
    for (const listener of listeners) listener();
  };
  let handoff: ReturnType<typeof useChannelNavigation>;
  const HandoffProbe = () => {
    handoff = useChannelNavigation();
    return null;
  };
  const tree = () => (
    <ToastProvider>
      <ChannelNavigationProvider relay={relay}>
        <HandoffProbe />
        {combined ? (
          <SidebarCreationHost
            relay={relay}
            navigator={navigator}
            agents={agents}
          >
            {(creationAction) =>
              sidebarVisible && (
                <PrimarySidebar
                  creationAction={creationAction}
                  relay={relay}
                  navigator={navigator}
                  target={sidebarTarget(target)}
                  chatIcons={chatIcons}
                  chatMenus={chatMenus}
                  sidebarRows={host.sidebarRows}
                  sidebarSections={host.sidebarSections}
                  sidebarScope={host.sidebarScope}
                  {...(host.federatedIdentity
                    ? { federatedIdentity: host.federatedIdentity }
                    : {})}
                >
                  <button type="button">Inbox</button>
                </PrimarySidebar>
              )
            }
          </SidebarCreationHost>
        ) : (
          <SoloInventory
            session={snapshot.session}
            scope={scope}
            navigator={navigator}
            target={target}
            chatIcons={chatIcons}
            chatMenus={chatMenus}
            sidebarRows={host.sidebarRows}
          />
        )}
      </ChannelNavigationProvider>
    </ToastProvider>
  );
  const rendered = render(tree());
  return {
    session,
    relay,
    navigate(next: OpenTarget) {
      target = next;
      rendered.rerender(tree());
    },
    sidebar(visible: boolean) {
      sidebarVisible = visible;
      rendered.rerender(tree());
    },
    connection(change: Partial<RelaySnapshot>) {
      act(() => {
        snapshot = { ...snapshot, ...change };
        publish();
      });
    },
    replaceSession() {
      act(() => {
        snapshot = { ...snapshot, session: { ...session }, generation: 2 };
        publish();
      });
    },
    open,
    /** A navigation the shell does not render the sidebar for, as a thread move. */
    navigateWithin(next: OpenTarget) {
      act(() => {
        begin(next);
        publish();
      });
    },
    /** The sidebar's hand-off to the conversation page it opens. */
    handoff: () => handoff,
    markThrough,
    listeners,
    typing(next: typeof typing) {
      act(() => {
        typing = next;
        publish();
      });
    },
    activity(next: typeof activity) {
      act(() => {
        activity = next;
        publish();
      });
    },
    threads(next: typeof threads) {
      act(() => {
        threads = next;
        publish();
      });
    },
    /** A roster update, as the relay delivers one: a new list of channels. */
    roster(update: (channels: typeof list.channels) => typeof list.channels) {
      act(() => {
        list = { ...list, channels: update(list.channels) };
        for (const listener of rosterListeners) listener();
      });
    },
    clearUnread() {
      act(() => {
        unread = { ...unread, observedCount: 0, attentionCount: 0 };
        publish();
      });
    },
    activitySnapshot: activity,
  };
}

function SidebarCreationHost({
  children,
  ...props
}: Parameters<typeof NewMenu>[0] & {
  children: (action: ReactNode) => ReactNode;
}) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <NewMenu {...props} triggerContainer={container} />
      {children(<div ref={setContainer} />)}
    </>
  );
}
