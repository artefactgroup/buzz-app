import { SoloDisclosure } from "../../features/channel-navigation/SoloDisclosure";
import {
  RegionChannelGroup,
  RegionChannelGroups,
} from "../../features/channel-navigation/RegionChannelGroup";
import {
  WorkspaceCompositionContext,
  RegionWorkspaceHostContext,
  RegionWorkspace,
  RegionChats,
  RegionChatList,
  type ComposeWorkspaces,
} from "../../features/channel-navigation/WorkspaceComposition";
import {
  RegionDestinationContext,
  RegionCard,
  RegionConversation,
  RecoveryDestination,
} from "../../features/channel-navigation/SoloDestination";
import {
  useContext,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { OwnedContribution } from "../../plugins/OwnedContribution";
import { DroppableSidebarSection } from "../../features/channel-navigation/ChannelSidebarDnd";
import {
  soloRegionCardToken,
  type RegisteredSidebarCard,
} from "../../features/channel-navigation/sidebar-sections-service";
import { SidebarSection } from "./SidebarSection";
import { SidebarCardOrder } from "./TeamSidebarSource";
import styles from "./Channels.module.css";
import rowStyles from "./SoloWorkspaces.module.css";
import { orderContributedSidebarSections } from "./sidebar-sections";
import type { useSidebarView } from "./useSidebarView";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Button } from "../../shared/design-system/ui/Button";
import {
  SlidersHorizontalIcon,
  DotsThreeIcon,
  PlusIcon,
} from "../../shared/design-system/icons";
import {
  MenuRoot,
  MenuTrigger,
  MenuPopup,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuGroup,
  MenuGroupLabel,
} from "../../shared/design-system/ui/Menu";
import type { Navigation } from "../../features/navigation/controller";
import type { OpenTarget } from "../../features/navigation/targets";
import { relayPartition } from "../../features/relay/partition";
import type { RelaySession } from "../../features/relay/session";
import { useSoloNavigation } from "../../features/channel-navigation/solo-navigation-react";
import {
  soloNavigationFor,
  type SoloNavigationService,
} from "../../features/channel-navigation/solo-navigation";
import type { SoloRegion } from "../../features/channel-navigation/solo-navigation-model";
import type {
  SoloRegionAction,
  SoloRegionProps,
} from "../../features/channel-navigation/solo-navigation-contract";

const noSubscription = () => () => {};

export function visibleSoloRegions(
  regions: readonly SoloRegion[],
  order: readonly string[],
  isHostedCard?: (identity: object | undefined) => boolean,
) {
  return orderContributedSidebarSections(
    regions
      .filter(
        (region) =>
          !region.hidden &&
          region.reason !== "disabled" &&
          !isHostedCard?.(region.source?.identity),
      )
      .map((region) => ({ key: `solo-region:${region.key}`, region })),
    order,
  ).map(({ region }) => region);
}

export function SoloRegions({
  session,
  navigator,
  target,
  sidebar,
  scope,
  ordinary,
  composeOrdinary,
  fallback,
  pendingClick: sharedPendingClick,
  regionKey,
}: {
  regionKey?: string;
  session: RelaySession;
  navigator: Navigation;
  target: OpenTarget;
  scope: string;
  sidebar: ReturnType<typeof useSidebarView>;
  ordinary?: ReactNode;
  composeOrdinary?: ((compose: ComposeWorkspaces) => ReactNode) | undefined;
  fallback?: ReactNode;
  pendingClick?: RefObject<ReturnType<typeof setTimeout> | undefined>;
}) {
  const localPendingClick = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const pendingClick = sharedPendingClick ?? localPendingClick;
  const snapshot = useSoloNavigation(session);
  const service = soloNavigationFor(session);
  useSyncExternalStore(
    service?.subscribeCards ?? noSubscription,
    () =>
      snapshot.regions
        .map((region) =>
          service?.hostedCardKey(region.source?.identity) ? "1" : "0",
        )
        .join(""),
    () => "",
  );
  const regions = visibleSoloRegions(
    snapshot.regions,
    sidebar.contributionOrder,
    (identity) => !!service?.hostedCardKey(identity),
  );
  const primaryRegion = visibleSoloRegions(
    snapshot.regions,
    sidebar.soloRegionOrder ?? sidebar.contributionOrder,
    (identity) => !!service?.hostedCardKey(identity),
  ).find((region) => region.source);
  if (!service) return fallback ?? null;
  return (
    <>
      {/* Each region renders its card directly, unwrapped, so the cards'
          sibling gap rules reach it like every other card. */}
      {regions.map((region, index) =>
        regionKey && region.key !== regionKey ? null : (
          <RegionFrame
            key={`${region.key}:${snapshot.binding?.incarnation ?? "recovery"}`}
            region={region}
            service={service}
            session={session}
            scope={scope}
            navigator={navigator}
            pendingClick={pendingClick}
            target={target}
            sidebar={sidebar}
            move={(offset) => {
              const ids = regions.map((item) => `solo-region:${item.key}`);
              ids.splice(index, 1);
              ids.splice(index + offset, 0, `solo-region:${region.key}`);
              sidebar.setContributionOrder(
                [
                  ...sidebar.contributionOrder.filter(
                    (key) => !ids.includes(key),
                  ),
                  ...ids,
                ],
                ids,
              );
            }}
            first={index === 0}
            last={index === regions.length - 1}
            ordinary={region.key === primaryRegion?.key ? ordinary : undefined}
            composeOrdinary={
              region.key === primaryRegion?.key ? composeOrdinary : undefined
            }
          />
        ),
      )}
      {!primaryRegion && (!regionKey || regions[0]?.key === regionKey)
        ? fallback
        : null}
    </>
  );
}

/** Host-owned sidebar card frame for a plugin's own Solo region. */
export function SoloRegionCard({
  entry,
  session,
  scope,
  navigator,
  target,
  sidebar,
  pendingClick,
  groupIndex,
  reorderable,
  move,
}: {
  entry: RegisteredSidebarCard;
  session: RelaySession;
  scope: string;
  navigator: Navigation;
  target: OpenTarget;
  sidebar: ReturnType<typeof useSidebarView>;
  pendingClick: RefObject<ReturnType<typeof setTimeout> | undefined>;
  groupIndex: number;
  reorderable: boolean;
  move: { up?: () => void; down?: () => void } | undefined;
}) {
  const snapshot = useSoloNavigation(session);
  const service = soloNavigationFor(session);
  const token = soloRegionCardToken(entry);
  if (!service || !token) return null;
  const region = snapshot.regions.find(
    (item) => item.source?.identity === token.identity,
  );
  if (!region || region.hidden || region.reason === "disabled") return null;
  return (
    <RegionFrame
      key={`${entry.key}:${snapshot.binding?.incarnation ?? "recovery"}`}
      region={region}
      service={service}
      session={session}
      scope={scope}
      navigator={navigator}
      pendingClick={pendingClick}
      target={target}
      sidebar={sidebar}
      move={() => {}}
      first
      last
      card={{
        sectionKey: `plugin:${entry.key}`,
        title: entry.title,
        icon: entry.icon,
        groupIndex,
        reorderable,
        move,
      }}
    />
  );
}

function RegionFrame({
  scope,
  region,
  service,
  session,
  navigator,
  target,
  sidebar,
  move,
  first,
  last,
  ordinary,
  composeOrdinary,
  pendingClick,
  card,
}: {
  scope: string;
  region: SoloRegion;
  service: SoloNavigationService;
  session: RelaySession;
  navigator: Navigation;
  pendingClick: RefObject<ReturnType<typeof setTimeout> | undefined>;
  target: OpenTarget;
  sidebar: ReturnType<typeof useSidebarView>;
  move(offset: number): void;
  first: boolean;
  last: boolean;
  ordinary?: ReactNode;
  composeOrdinary?: ((compose: ComposeWorkspaces) => ReactNode) | undefined;
  card?: Readonly<{
    sectionKey: string;
    title: string;
    icon?: ReactNode;
    groupIndex: number;
    reorderable: boolean;
    move: { up?: () => void; down?: () => void } | undefined;
  }>;
}) {
  const cardOrder = useContext(SidebarCardOrder);
  const binding = service.snapshot().binding;
  const source = region.source;
  const [actionError, setActionError] = useState(false);
  const [revealRequest, setRevealRequest] = useState<string>();
  const current =
    target.kind === "conversation" &&
    relayPartition(target.scope.communityOrigin, target.scope.viewer) === scope
      ? target.channelId
      : undefined;
  const legacySectionKey = `solo-region:${region.key}`;
  const sectionKey = card?.sectionKey ?? legacySectionKey;
  useLayoutEffect(() => {
    // The card itself, so focus inside it can recover when the region leaves.
    const node = document.querySelector(
      `[data-sidebar-section="${CSS.escape(sectionKey)}"]`,
    );
    return () => {
      if (!node?.contains(document.activeElement)) return;
      // Destinations restore their own same-row/neighbor focus before a heading fallback.
      if (document.activeElement?.closest("[data-solo-destination-root]"))
        return;
      queueMicrotask(() => {
        if (document.activeElement !== document.body) return;
        const candidates = [
          document.querySelector<HTMLElement>(
            `[data-sidebar-section="${CSS.escape(sectionKey)}"] summary`,
          ),
          document.querySelector<HTMLElement>("[data-solo-heading]"),
          ...service
            .snapshot()
            .regions.filter(
              (item) => !item.hidden && item.reason !== "disabled",
            )
            .map((item) => {
              const key =
                service.hostedCardKey(item.source?.identity) ??
                `solo-region:${item.key}`;
              return document.querySelector<HTMLElement>(
                `[data-sidebar-section="${CSS.escape(key)}"] summary`,
              );
            }),
          document.querySelector<HTMLElement>(
            '[data-sidebar-section="solo"] summary',
          ),
        ];
        for (const candidate of candidates) {
          if (!candidate || candidate.closest("[hidden], [inert]")) continue;
          candidate.focus();
          if (document.activeElement === candidate) break;
        }
      });
    };
  }, [sectionKey, service]);
  const presentation = useMemo(
    () =>
      source && binding ? service.presentation(source, binding) : undefined,
    [service, source, binding],
  );
  const { retryReveal, revealAgain } = sidebar;
  const open =
    !sidebar.collapsed.includes(sectionKey) &&
    (!card || !sidebar.collapsed.includes(legacySectionKey));
  const toggleSection = (nextOpen: boolean) => {
    if (card && sidebar.collapsed.includes(legacySectionKey))
      sidebar.toggle(legacySectionKey, true);
    sidebar.toggle(sectionKey, nextOpen);
  };
  const { channels, live } = region;
  const destination = useMemo(() => {
    const active = () =>
      !!binding &&
      service.snapshot().binding === binding &&
      !!source &&
      service.sources().includes(source);
    const runAction = async (action: () => void | Promise<void>) => {
      if (!active()) return;
      setActionError(false);
      try {
        await action();
      } catch {
        if (active()) setActionError(true);
      }
    };
    return {
      channels,
      live,
      session,
      navigator,
      pendingClick,
      scope,
      current,
      active,
      runAction,
      retryReveal,
    };
  }, [
    channels,
    live,
    session,
    navigator,
    pendingClick,
    scope,
    current,
    binding,
    service,
    source,
    retryReveal,
  ]);
  const { runAction } = destination;
  useLayoutEffect(() => {
    if (!revealRequest) return;
    if (revealRequest === current) revealAgain(sectionKey);
    setRevealRequest(undefined);
  }, [current, revealAgain, revealRequest, sectionKey]);
  const reveal = useEffectEvent((id: string, explicit: boolean) => {
    if (!region.channels.some((channel) => channel.id === id)) return false;
    if (explicit && id === current) setRevealRequest(id);
    return true;
  });
  useLayoutEffect(() => service.subscribeReveal(reveal, true), [service]);
  let actions: readonly SoloRegionAction[] = [];
  try {
    if (binding && source?.actions)
      actions = source
        .actions(binding)
        .slice(0, 3)
        .filter(
          (action) =>
            action &&
            typeof action.label === "string" &&
            typeof action.onSelect === "function",
        );
  } catch {
    /* Actions do not fail the region body. */
  }
  const run = (action: Pick<SoloRegionAction, "onSelect">) =>
    runAction(() => action.onSelect());
  const recovery = (
    <>
      <p role={region.reason === "failed" ? "alert" : "status"}>
        {region.reason === "not-installed"
          ? "The plugin for these chats is not installed."
          : region.reason === "off"
            ? "The plugin for these chats is off."
            : region.reason === "loading"
              ? `Loading ${region.title}…`
              : `${region.title} could not load`}
      </p>
      {source ? (
        <Button
          size="sm"
          onClick={() => {
            service.retry(region.key);
          }}
        >
          Retry
        </Button>
      ) : (
        <Button
          size="sm"
          onClick={() =>
            void navigator.open({
              version: 1,
              kind: "settings",
              section: "plugins",
            })
          }
        >
          Open plugin settings
        </Button>
      )}
      {region.channels.map((channel) => (
        <RecoveryDestination key={channel.id} channelId={channel.id} />
      ))}
    </>
  );
  const composing = !!source?.composeWorkspaces && !!composeOrdinary;
  // The region's own create action trails its other actions. Composed
  // workspaces show a create menu as actions.
  const create = actions.find((action) => action.icon === "plus");
  const headerActions = (
    <>
      {actions
        .filter((action) => action.icon !== "plus")
        .map((action) => (
          <RegionAction key={action.id} action={action} run={run} />
        ))}
      {create && (
        <RegionAction
          action={
            composing && create.menu
              ? {
                  ...create,
                  icon: <DotsThreeIcon size={15} strokeWidth={2.5} />,
                }
              : create
          }
          run={run}
        />
      )}
    </>
  );
  const headerNotice = actionError && (
    <p className={styles.contributionFeedback} role="alert">
      The action could not run.
    </p>
  );
  const unavailable = (
    <>
      {recovery}
      {composing && <RegionChats all />}
    </>
  );
  const workspaceHost = useMemo(
    () => ({
      sectionKey,
      ...(card ? { legacySectionKey } : {}),
      collapsed: sidebar.collapsed,
      toggle: sidebar.toggle,
    }),
    [sectionKey, card, legacySectionKey, sidebar.collapsed, sidebar.toggle],
  );
  const body =
    source &&
    binding &&
    presentation &&
    region.snapshot?.status === "ready" &&
    !region.reason ? (
      <OwnedContribution
        entry={source}
        registry={{ snapshot: service.sources }}
        fallback={unavailable}
      >
        {(entry) => (
          <entry.component
            binding={binding}
            snapshot={region.snapshot as SoloRegionProps["snapshot"]}
            live={region.live}
            {...(current ? { current } : {})}
            {...presentation}
            ui={
              composing
                ? {
                    ...destinationUi,
                    Workspace: RegionWorkspace,
                    Chats: RegionChats,
                    ChatList: RegionChatList,
                  }
                : source.composeWorkspaces
                  ? destinationUi
                  : {
                      ...destinationUi,
                      Workspace: RegionWorkspace,
                    }
            }
          />
        )}
      </OwnedContribution>
    ) : (
      unavailable
    );
  const contents = composing
    ? composeOrdinary?.((parts) => (
        <WorkspaceCompositionContext value={parts}>
          {body}
        </WorkspaceCompositionContext>
      ))
    : body;
  const bodyContainer = (
    /* Source-owned rows outside a host destination read the sidebar
        row measurements from the region, as destinations do. */
    <div className={rowStyles.sidebarContents}>
      <RegionChannelGroups session={session}>
        <RegionWorkspaceHostContext
          value={source?.composeWorkspaces ? undefined : workspaceHost}
        >
          {contents}
        </RegionWorkspaceHostContext>
      </RegionChannelGroups>
    </div>
  );
  const Frame = card || cardOrder ? DroppableSidebarSection : SidebarSection;
  const nativeMove = cardOrder?.move(sectionKey);
  const frameMove = card
    ? card.move
    : cardOrder
      ? nativeMove
      : {
          ...(!first ? { up: () => move(-1) } : {}),
          ...(!last ? { down: () => move(1) } : {}),
        };
  return (
    <RegionDestinationContext.Provider value={destination}>
      <Frame
        accepts={[]}
        reorderable={card ? card.reorderable : !!cardOrder}
        groupIndex={card?.groupIndex ?? cardOrder?.index(sectionKey) ?? 0}
        sectionKey={sectionKey}
        title={card?.title ?? region.title}
        icon={card?.icon ?? source?.icon}
        open={open}
        onToggle={toggleSection}
        move={frameMove}
        hideMoreActions={!frameMove?.up && !frameMove?.down}
        headerActions={headerActions}
        headerNotice={headerNotice}
      >
        {bodyContainer}
      </Frame>
      {composing ? null : ordinary}
    </RegionDestinationContext.Provider>
  );
}

function RegionAction({
  action,
  run,
}: {
  action: SoloRegionAction;
  run(action: Pick<SoloRegionAction, "onSelect">): Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const afterClose = useRef<Pick<SoloRegionAction, "onSelect"> | undefined>(
    undefined,
  );
  const choose = (item: Pick<SoloRegionAction, "onSelect">) => {
    afterClose.current = item;
    setOpen(false);
  };
  let items: ReturnType<NonNullable<SoloRegionAction["menu"]>> | undefined;
  try {
    items = action
      .menu?.()
      .slice(0, 32)
      .filter(
        (item) =>
          item &&
          typeof item.label === "string" &&
          typeof item.onSelect === "function",
      );
  } catch {
    return null;
  }
  const icon =
    action.icon === "plus" ? (
      <PlusIcon size={15} strokeWidth={2.5} />
    ) : action.icon === "view" ? (
      <SlidersHorizontalIcon size={15} />
    ) : (
      action.icon
    );
  const trigger = (
    <IconButton
      ref={anchor}
      size="compact"
      icon={icon}
      aria-label={action.label}
      title={action.label}
    />
  );
  if (!items)
    return (
      <IconButton
        size="compact"
        icon={icon}
        aria-label={action.label}
        title={action.label}
        onClick={() => void run(action)}
      />
    );
  items ??= [{ id: action.id, label: action.label, onSelect: action.onSelect }];
  if (!items.length) return null;
  const groups = [...new Set(items.map((item) => item.group ?? ""))];
  return (
    <MenuRoot
      open={open}
      onOpenChange={(next) => {
        if (next) afterClose.current = undefined;
        setOpen(next);
      }}
      onOpenChangeComplete={(next) => {
        if (next) return;
        const item = afterClose.current;
        afterClose.current = undefined;
        if (!item) return;
        // Like tab-menu rename, wait for the menu's focus scope before opening a dialog.
        anchor.current?.focus({ preventScroll: true });
        void run(item);
      }}
    >
      <MenuTrigger render={trigger} />
      <MenuPopup align="end" size="compact" aria-label={action.label}>
        {groups.map((name) => {
          const group = items.filter((item) => (item.group ?? "") === name);
          return (
            <MenuGroup key={name}>
              {name && <MenuGroupLabel>{name}</MenuGroupLabel>}
              {group.some((item) => typeof item.checked === "boolean") && (
                <MenuRadioGroup
                  value={group.find((item) => item.checked)?.id ?? ""}
                >
                  {group
                    .filter((item) => typeof item.checked === "boolean")
                    .map((item) => (
                      <MenuRadioItem
                        key={item.id}
                        value={item.id}
                        onClick={() => choose(item)}
                      >
                        {item.label}
                      </MenuRadioItem>
                    ))}
                </MenuRadioGroup>
              )}
              {group
                .filter((item) => typeof item.checked !== "boolean")
                .map((item) => (
                  <MenuItem key={item.id} onClick={() => choose(item)}>
                    {item.label}
                  </MenuItem>
                ))}
            </MenuGroup>
          );
        })}
      </MenuPopup>
    </MenuRoot>
  );
}

const destinationUi = {
  Conversation: RegionConversation,
  Card: RegionCard,
  Disclosure: SoloDisclosure,
  ChannelGroup: RegionChannelGroup,
  channelGroupExpandable: true as const,
  headerMenuActions: true as const,
  headerCreateAction: true as const,
  workspaceContentLabel: true as const,
};
