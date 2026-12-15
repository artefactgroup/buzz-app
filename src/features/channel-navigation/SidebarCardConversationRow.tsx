import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { ChannelActivityPopover } from "../../bundled/channels/ChannelActivityPopover";
import { channelDurationLabel } from "../../bundled/channels/ChannelDurationField";
import { ChannelSidebarRow } from "../../bundled/channels/ChannelSidebarRow";
import rowStyles from "../../bundled/channels/ChannelSidebarRow.module.css";
import styles from "../../bundled/channels/Channels.module.css";
import {
  ChatSharedMark,
  soloSharedMarkId,
} from "../../bundled/channels/ChatSharedMark";
import { DmTypingBadge } from "../../bundled/channels/DmTypingBadge";
import { SoloChatName } from "../../bundled/channels/SoloChatName";
import {
  UnreadBadge,
  ordinaryUnread,
} from "../../bundled/channels/UnreadBadge";
import { WorkingAgentsBadge } from "../../bundled/channels/WorkingAgentsBadge";
import { useChannelReadAction } from "../../bundled/channels/useChannelReadAction";
import { useWorkingAgents } from "../../bundled/channels/useWorkingAgents";
import { channelIcon } from "../channels/channel-icon";
import { ContributionBoundary } from "../conversation/ContributionBoundary";
import type { ChatIcon } from "../conversation/service";
import { dmIdentity } from "../identity-names/participant-order";
import type { Navigation } from "../navigation/controller";
import { targetKey, type OpenTarget } from "../navigation/targets";
import { usePresenceStatus } from "../presence/react";
import type { ChannelSummary, Profile } from "../relay/contracts";
import { relayPartition, splitPartition } from "../relay/partition";
import type { RelaySession } from "../relay/session";
import { useConfirmedMute, useNeedsYou } from "../relay/useNeedsYou";
import { canEditLifetime } from "../solo/Lifetime";
import { SoloChatTitle } from "../solo/SoloChatTitle";
import { UserStatusDisplay } from "../user-status/StatusDisplay";
import { avatarMedia } from "../../shared/avatar-source";
import {
  ClockIcon,
  DotsThreeIcon,
} from "../../shared/design-system/icons/index";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  ContextMenuRoot,
  ContextMenuTrigger,
  MenuGroup,
  MenuGroupLabel,
  MenuIcon,
  MenuItem,
  MenuNote,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import type { ChannelMenuSurface } from "./ChannelNavigationState";
import type {
  SidebarCardConversation,
  SidebarCardRowAction,
  SidebarCardRowActionMenuItem,
} from "./sidebar-sections-service";
import type { ClaimConversation } from "./useSidebarCardClaims";

/** Host data ChannelInventory passes to SidebarCard for conversation-aware rows. */
export type SidebarCardConversationHost = Readonly<{
  session: RelaySession;
  channels: readonly ChannelSummary[];
  dmProfiles: ReadonlyMap<string, Profile>;
  dmAgents: ReadonlyMap<string, string>;
  workingChannels: ReadonlySet<string>;
  chatIcon?: ChatIcon["component"] | undefined;
  pendingClick?: RefObject<ReturnType<typeof setTimeout> | undefined>;
  onOpenThread?: (channelId: string, rootId: string) => void;
  onOpenMessage?: (channelId: string, messageId: string) => void;
  onOpenWorkingAgent?: (
    channelId: string,
    agent: string,
    messageId: string | undefined,
  ) => void;
  onOpenAgentActivity?: (
    channelId: string,
    agent: string,
    messageId: string | undefined,
  ) => void;
  menuItems?: (
    channel: ChannelSummary,
    options: {
      onRename?: (() => void) | undefined;
      surface: ChannelMenuSurface;
    },
  ) => readonly ReactNode[];
  claimConversation?: ClaimConversation | undefined;
}>;

const MAX_ROW_ACTIONS = 4;
const MAX_ACTION_MENU_ITEMS = 32;

function useOrdinaryUnread(
  session: RelaySession,
  channelId: string,
  dm: boolean,
  muted: boolean,
) {
  const target = useMemo(
    () => ({ kind: "channel" as const, channelId }),
    [channelId],
  );
  const subscribe = useCallback(
    (listener: () => void) => session.unread.subscribe(target, listener),
    [session, target],
  );
  const get = useCallback(
    () => ordinaryUnread(session.unread.snapshot(target), dm, muted),
    [session, target, dm, muted],
  );
  return useSyncExternalStore(subscribe, get, get);
}

function safeTargetKey(target: OpenTarget | undefined, fallback: string) {
  if (!target) return fallback;
  try {
    return targetKey(target);
  } catch {
    return fallback;
  }
}

function validRowActions(
  actions: readonly SidebarCardRowAction[] | undefined,
): readonly SidebarCardRowAction[] {
  if (!Array.isArray(actions)) return [];
  return actions
    .filter(
      (action): action is SidebarCardRowAction =>
        !!action &&
        typeof action.id === "string" &&
        action.id.length > 0 &&
        typeof action.label === "string" &&
        !!action.label.trim() &&
        action.icon != null &&
        typeof action.onSelect === "function",
    )
    .slice(0, MAX_ROW_ACTIONS);
}

/** A host-drawn conversation row inside a contributed sidebar card. */
export function SidebarCardConversationRow({
  channel,
  conversation,
  label,
  icon,
  subtitle,
  trailing,
  destination,
  host,
  current,
  scope,
  navigator,
  open,
  run,
  active,
  rowCommitted,
  cardOpen = true,
  isHoldEligible,
}: {
  channel: ChannelSummary;
  conversation: SidebarCardConversation;
  label?: string | undefined;
  icon?: ReactNode;
  subtitle?: string | undefined;
  trailing?: string | undefined;
  destination?: OpenTarget | undefined;
  host: SidebarCardConversationHost;
  current: OpenTarget;
  scope: string | undefined;
  navigator: Navigation;
  open: (destination: OpenTarget) => void;
  run: (action: () => unknown) => void;
  active: () => boolean;
  rowCommitted: () => void;
  cardOpen?: boolean | undefined;
  isHoldEligible?: (() => boolean) | undefined;
}) {
  const { session } = host;
  const root = useRef<HTMLDivElement>(null);
  const restoreRename = useRef(false);
  const [renaming, setRenaming] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [contextAnchor, setContextAnchor] = useState<HTMLElement>();
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [openActionMenus, setOpenActionMenus] = useState(0);
  const readAction = useChannelReadAction();
  const readWrite = readAction.state;
  const contextFinalFocus = useRef<(() => HTMLElement | false) | undefined>(
    undefined,
  );
  const overflowFinalFocus = useRef<(() => HTMLElement | false) | undefined>(
    undefined,
  );

  const muted = useConfirmedMute(session, channel.id);
  const { agents, agentProfiles, waiting } = useWorkingAgents(
    session,
    channel.id,
    host.workingChannels.has(channel.id),
  );
  const solo = channel.channelType === "solo";
  const backlog = useOrdinaryUnread(
    session,
    channel.id,
    channel.channelType === "dm" || solo,
    muted,
  );
  const needs = useNeedsYou(session, channel.id);
  const ordinary = backlog || (solo && needs.waiting);

  const parts = scope ? splitPartition(scope) : undefined;
  const navScope =
    parts ?? ("scope" in current && current.scope ? current.scope : undefined);
  const wholeChannelTarget: OpenTarget | undefined = navScope
    ? {
        version: 1,
        kind: "conversation",
        channelId: channel.id,
        scope: navScope,
      }
    : undefined;
  const isThreadRow = !!conversation.threadRootId;
  const deepLink =
    !isThreadRow &&
    (conversation.open?.threadRootId || conversation.open?.messageId)
      ? conversation.open
      : undefined;
  const clickTarget: OpenTarget | undefined = (() => {
    if (!navScope) return destination;
    if (isThreadRow && conversation.threadRootId) {
      const threadRootId = conversation.threadRootId;
      const messageId = conversation.open?.messageId ?? threadRootId;
      return {
        version: 1,
        kind: "conversation",
        channelId: channel.id,
        scope: navScope,
        messageId,
        threadRootId,
        messageLink: "thread" as const,
      };
    }
    if (deepLink) {
      const threadRootId = deepLink.threadRootId;
      const messageId = deepLink.messageId ?? threadRootId;
      return {
        version: 1,
        kind: "conversation",
        channelId: channel.id,
        scope: navScope,
        ...(messageId ? { messageId } : {}),
        ...(messageId && threadRootId
          ? { threadRootId, messageLink: "thread" as const }
          : {}),
      };
    }
    return wholeChannelTarget;
  })();

  const selected =
    current.kind === "conversation" &&
    (scope === undefined ||
      relayPartition(current.scope.communityOrigin, current.scope.viewer) ===
        scope) &&
    (isThreadRow
      ? (current.inline === conversation.threadRootId &&
          (current.inlineChannel ?? current.channelId) === channel.id) ||
        (current.channelId === channel.id &&
          (current.threadRootId === conversation.threadRootId ||
            current.messageId === conversation.threadRootId))
      : current.channelId === channel.id);

  const rowIdentity = useMemo(
    () =>
      isThreadRow
        ? {
            sidebarRowId: safeTargetKey(
              clickTarget,
              `${channel.id}:thread:${conversation.threadRootId}`,
            ),
            sidebarChannelId: undefined,
          }
        : {
            sidebarRowId: channel.id,
            sidebarChannelId: channel.id,
          },
    [channel.id, clickTarget, conversation.threadRootId, isThreadRow],
  );

  const focusRow = useCallback(
    () =>
      root.current?.querySelector<HTMLElement>("button[data-sidebar-row-id]") ??
      false,
    [],
  );

  useLayoutEffect(() => {
    rowCommitted();
    if (restoreRename.current && !renaming) {
      restoreRename.current = false;
      (focusRow() || undefined)?.focus({ preventScroll: true });
    }
  });

  const shouldClaim = Boolean(
    conversation.claim && !isThreadRow && cardOpen && host.claimConversation,
  );
  const holdEligibleRef = useRef(isHoldEligible);
  holdEligibleRef.current = isHoldEligible;
  useLayoutEffect(() => {
    if (!shouldClaim || !host.claimConversation) return;
    const release = host.claimConversation(channel.id);
    return () => {
      release({ holdEligible: holdEligibleRef.current?.() ?? false });
    };
  }, [shouldClaim, host.claimConversation, channel.id]);

  useLayoutEffect(() => {
    const row = root.current;
    const body = row?.closest<HTMLElement>("[data-contribution-body]");
    if (!selected || !row || !body) return;
    const rowBox = row.getBoundingClientRect();
    const bodyBox = body.getBoundingClientRect();
    if (rowBox.top < bodyBox.top) body.scrollTop -= bodyBox.top - rowBox.top;
    else if (rowBox.bottom > bodyBox.bottom)
      body.scrollTop += rowBox.bottom - bodyBox.bottom;
  }, [selected]);

  const handleActionMenuOpenChange = useCallback((isOpen: boolean) => {
    setOpenActionMenus((count) => Math.max(0, count + (isOpen ? 1 : -1)));
  }, []);

  const canRename = solo && !isThreadRow && canEditLifetime(session, channel);
  const dm =
    channel.channelType === "dm"
      ? dmIdentity(channel.participants ?? [])
      : undefined;
  const peer = dm && "face" in dm ? dm.face : undefined;
  const profile = peer ? host.dmProfiles.get(peer) : undefined;
  const dmAgents = host.dmAgents.get(channel.id);
  const presence = usePresenceStatus(peer ? session.presence : undefined, peer);
  const actions = validRowActions(conversation.actions);
  const hasHostMenu =
    !channel.cached &&
    (!!host.menuItems || (!!deepLink && !!wholeChannelTarget));
  const trailingActionCount = actions.length + (hasHostMenu ? 1 : 0);

  if (renaming) {
    return (
      <div ref={root} className={styles.contributionNavigationItem}>
        <SoloChatName
          session={session}
          id={channel.id}
          title={channel.name}
          close={(restore) => {
            restoreRename.current = restore;
            setRenaming(false);
          }}
        />
      </div>
    );
  }

  const Icon = channelIcon(channel);
  const ChatIconComponent = solo ? host.chatIcon : undefined;
  const dmAgentsLabel =
    !label && channel.channelType === "dm" && dmAgents
      ? `${channel.name}, with agents ${dmAgents}`
      : undefined;

  const makeSurface = (
    close: (finalFocus?: () => HTMLElement | false) => void,
  ): ChannelMenuSurface => ({
    close,
    focus: () => {
      (focusRow() || undefined)?.focus({ preventScroll: true });
    },
    pending: readWrite?.pending ?? false,
    runRead: (action) =>
      readAction.run(action, () => {
        close();
        (focusRow() || undefined)?.focus({ preventScroll: true });
      }),
  });

  const buildMenuItems = (
    close: (finalFocus?: () => HTMLElement | false) => void,
  ) => {
    const surface = makeSurface(close);
    const nativeItems =
      host.menuItems?.(channel, {
        onRename: canRename
          ? () => {
              close(() => false);
              if (active()) setRenaming(true);
            }
          : undefined,
        surface,
      }) ?? [];
    const statusItems = [
      ...(readWrite?.pending
        ? [
            <MenuNote key="read-pending" role="status">
              Saving…
            </MenuNote>,
          ]
        : []),
      ...(readWrite?.error
        ? [
            <MenuNote key="read-error" role="alert">
              {readWrite.error}
            </MenuNote>,
          ]
        : []),
    ];
    if (!deepLink || !wholeChannelTarget)
      return [...nativeItems, ...statusItems];
    return [
      <MenuItem key="open-channel" onClick={() => open(wholeChannelTarget)}>
        <MenuIcon>
          <Icon size={14} />
        </MenuIcon>
        Open channel
      </MenuItem>,
      ...(nativeItems.length > 0
        ? [<MenuSeparator key="open-channel-sep" />, ...nativeItems]
        : []),
      ...statusItems,
    ];
  };

  const closeContextMenu = (finalFocus?: () => HTMLElement | false) => {
    readAction.reset();
    contextFinalFocus.current = finalFocus;
    setContextOpen(false);
    setContextAnchor(undefined);
  };
  const closeOverflowMenu = (finalFocus?: () => HTMLElement | false) => {
    readAction.reset();
    overflowFinalFocus.current = finalFocus;
    setOverflowOpen(false);
  };

  const trailingActions = trailingActionCount > 0 && (
    <div data-card-row-actions="">
      {actions.map((action) => (
        <CardRowActionButton
          key={action.id}
          action={action}
          run={run}
          onMenuOpenChange={handleActionMenuOpenChange}
        />
      ))}
      {hasHostMenu && (
        <MenuRoot
          open={overflowOpen}
          onOpenChange={(next) => {
            readAction.reset();
            if (next) overflowFinalFocus.current = undefined;
            setOverflowOpen(next);
          }}
        >
          <MenuTrigger
            render={(props) => (
              <IconButton
                {...props}
                variant="bare"
                size="sm"
                aria-label={`Actions for ${label ?? channel.name}`}
                data-card-row-overflow=""
                icon={<DotsThreeIcon size={15} strokeWidth={2.5} />}
              />
            )}
          />
          <MenuPopup
            align="end"
            side="right"
            aria-label={`Actions for ${label ?? channel.name}`}
            finalFocus={() =>
              overflowFinalFocus.current
                ? overflowFinalFocus.current()
                : focusRow()
            }
          >
            {overflowOpen ? buildMenuItems(closeOverflowMenu) : null}
          </MenuPopup>
        </MenuRoot>
      )}
    </div>
  );

  const openThread = (channelId: string, rootId: string) => {
    if (host.onOpenThread) host.onOpenThread(channelId, rootId);
    else if (navScope)
      open({
        version: 1,
        kind: "conversation",
        channelId,
        messageId: rootId,
        threadRootId: rootId,
        messageLink: "thread",
        scope: navScope,
      });
  };
  const openMessage = (channelId: string, messageId: string) => {
    if (host.onOpenMessage) host.onOpenMessage(channelId, messageId);
    else if (navScope)
      open({
        version: 1,
        kind: "conversation",
        channelId,
        messageId,
        scope: navScope,
      });
  };

  const trimmedTrailing = trailing?.trim();
  const trimmedSubtitle = subtitle?.trim();

  return (
    <div ref={root} className={styles.contributionNavigationItem}>
      <ChannelSidebarRow
        channel={channel}
        rowIdentity={rowIdentity}
        isSelected={selected}
        title={
          label ? (
            label
          ) : solo ? (
            <SoloChatTitle
              key={channel.id}
              channelId={channel.id}
              title={channel.name}
              details={session.channelDetails}
            />
          ) : dmAgentsLabel ? (
            <>
              <span className="sr-only">{dmAgentsLabel}</span>
              <span aria-hidden="true">
                {channel.name}
                <span className={styles.dmAgents}>, {dmAgents}</span>
              </span>
            </>
          ) : undefined
        }
        subtitle={trimmedSubtitle || undefined}
        tooltip={dmAgentsLabel}
        menuAction={trailingActions}
        rowActionKind={trailingActionCount > 0 ? "card" : undefined}
        trailingActionCount={trailingActionCount}
        actionMenuOpen={overflowOpen || openActionMenus > 0}
        sharedDescription={solo ? soloSharedMarkId(channel.id) : undefined}
        sharedAction={
          solo ? (
            <ChatSharedMark session={session} channel={channel} />
          ) : undefined
        }
        working={agents.length > 0}
        ordinary={ordinary}
        muted={muted}
        dmVisualSpacing={icon === undefined && channel.channelType === "dm"}
        icon={
          icon !== undefined ? (
            icon
          ) : channel.channelType === "dm" ? (
            <DmTypingBadge
              session={session}
              channelId={channel.id}
              agents={agents}
            >
              {peer ? (
                <span className={styles.dmAvatar} data-dm-identity="">
                  <Avatar
                    src={avatarMedia(profile?.picture, session.media)}
                    alt=""
                    fallback={channel.name}
                    size="fill"
                    shape={profile?.isAgent ? "squircle" : "circle"}
                    statusBadge={presence === "unknown" ? undefined : presence}
                  />
                </span>
              ) : dm && "count" in dm ? (
                <span
                  className={styles.dmCount}
                  data-dm-identity=""
                  data-dm-participant-count=""
                  title={`${dm.count} other participants`}
                  aria-hidden="true"
                >
                  {dm.count}
                </span>
              ) : (
                <Icon size={16} />
              )}
            </DmTypingBadge>
          ) : ChatIconComponent ? (
            <ContributionBoundary fallback={<Icon size={16} />}>
              <ChatIconComponent
                session={session}
                channelId={channel.id}
                fallback={<Icon size={16} />}
              />
            </ContributionBoundary>
          ) : (
            <Icon size={16} />
          )
        }
        nameAccessory={
          !label &&
          peer && (
            <UserStatusDisplay
              session={session}
              userId={peer}
              compact
              focusable={false}
            />
          )
        }
        badge={
          <>
            <span className={styles.indicatorStack} data-channel-indicators="">
              <span className={styles.indicatorLayer}>
                {solo ? (
                  <UnreadBadge
                    session={session}
                    channelId={channel.id}
                    labelUnread="all"
                  />
                ) : (
                  <UnreadBadge
                    session={session}
                    channelId={channel.id}
                    dm={channel.channelType === "dm"}
                  />
                )}
              </span>
              <WorkingAgentsBadge
                agents={agents}
                profiles={agentProfiles}
                channelName={channel.name}
                waiting={waiting}
              />
            </span>
            {trimmedTrailing && (
              <span
                className={rowStyles.trailingText}
                data-card-row-trailing=""
              >
                {trimmedTrailing}
              </span>
            )}
            {channel.ttlSeconds !== undefined &&
              agents.length === 0 &&
              !trimmedTrailing && (
                <TemporaryMarker ttlSeconds={channel.ttlSeconds} />
              )}
          </>
        }
        wrapSelect={(trigger) => {
          const activity = (
            <ChannelActivityPopover
              session={session}
              channelId={channel.id}
              channelName={channel.name}
              agents={agents}
              agentProfiles={agentProfiles}
              {...(host.onOpenWorkingAgent
                ? { onOpenWorkingAgent: host.onOpenWorkingAgent }
                : {})}
              {...(host.onOpenAgentActivity
                ? { onOpenAgentActivity: host.onOpenAgentActivity }
                : {})}
              onOpenThread={(item) => openThread(item.channelId, item.rootId)}
              onOpenMention={(item) =>
                openMessage(item.channelId, item.messageId)
              }
              trigger={trigger}
            />
          );
          if (!hasHostMenu) return activity;
          return (
            <ContextMenuRoot
              open={contextOpen}
              onOpenChange={(next) => {
                readAction.reset();
                if (next) contextFinalFocus.current = undefined;
                setContextOpen(next);
                if (!next) setContextAnchor(undefined);
              }}
            >
              <ContextMenuTrigger
                render={
                  <div
                    className={styles.rowContext}
                    data-context-menu-present={contextOpen || undefined}
                  />
                }
                onKeyDown={(event) => {
                  if (
                    event.key === "ContextMenu" ||
                    (event.shiftKey && event.key === "F10")
                  ) {
                    event.preventDefault();
                    event.stopPropagation();
                    readAction.reset();
                    contextFinalFocus.current = undefined;
                    setContextAnchor(event.currentTarget);
                    setContextOpen(true);
                  }
                }}
              >
                {activity}
              </ContextMenuTrigger>
              <MenuPopup
                aria-label={`Actions for ${label ?? channel.name}`}
                anchor={contextAnchor}
                finalFocus={() =>
                  contextFinalFocus.current
                    ? contextFinalFocus.current()
                    : focusRow()
                }
              >
                {contextOpen ? buildMenuItems(closeContextMenu) : null}
              </MenuPopup>
            </ContextMenuRoot>
          );
        }}
        presenceDescription={
          dm && "count" in dm
            ? `${dm.count} other participants`
            : presence === "unknown"
              ? undefined
              : `Presence: ${presence}`
        }
        onPrepare={(id) => session.channels.prepare?.(id)}
        onSelect={() => {
          if (clickTarget) open(clickTarget);
        }}
        navigation={navigator}
        onRename={
          canRename
            ? () => {
                if (!active()) return false;
                setRenaming(true);
                return true;
              }
            : undefined
        }
        {...(host.pendingClick ? { pendingClick: host.pendingClick } : {})}
      />
    </div>
  );
}

function CardRowActionButton({
  action,
  run,
  onMenuOpenChange,
}: {
  action: SidebarCardRowAction;
  run: (fn: () => unknown) => void;
  onMenuOpenChange: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const afterClose = useRef<(() => void | Promise<void>) | undefined>(
    undefined,
  );
  const wasOpen = useRef(false);

  const setMenuOpen = (next: boolean) => {
    if (next !== wasOpen.current) {
      wasOpen.current = next;
      onMenuOpenChange(next);
    }
    setOpen(next);
  };

  useLayoutEffect(
    () => () => {
      if (wasOpen.current) {
        wasOpen.current = false;
        onMenuOpenChange(false);
      }
    },
    [onMenuOpenChange],
  );

  if (!action.menu) {
    return (
      <IconButton
        variant="bare"
        size="sm"
        aria-label={action.label}
        title={action.label}
        icon={action.icon}
        data-card-row-action={action.id}
        onClick={() => run(() => action.onSelect())}
      />
    );
  }

  let items: readonly SidebarCardRowActionMenuItem[] = [];
  if (open) {
    try {
      items = (action.menu() ?? [])
        .slice(0, MAX_ACTION_MENU_ITEMS)
        .filter(
          (item): item is SidebarCardRowActionMenuItem =>
            !!item &&
            typeof item.id === "string" &&
            typeof item.label === "string" &&
            typeof item.onSelect === "function",
        );
    } catch {
      items = [];
    }
  }

  const groups = [...new Set(items.map((item) => item.group ?? ""))];
  const choose = (item: Pick<SidebarCardRowActionMenuItem, "onSelect">) => {
    afterClose.current = item.onSelect;
    setMenuOpen(false);
  };

  return (
    <MenuRoot
      open={open}
      onOpenChange={(next) => {
        if (next) afterClose.current = undefined;
        setMenuOpen(next);
      }}
      onOpenChangeComplete={(next) => {
        if (next) return;
        const selected = afterClose.current;
        afterClose.current = undefined;
        if (!selected) return;
        anchor.current?.focus({ preventScroll: true });
        run(selected);
      }}
    >
      <MenuTrigger
        render={
          <IconButton
            ref={anchor}
            variant="bare"
            size="sm"
            aria-label={action.label}
            title={action.label}
            icon={action.icon}
            data-card-row-action={action.id}
          />
        }
      />
      <MenuPopup align="end" size="compact" aria-label={action.label}>
        {groups.map((name) => {
          const group = items.filter((item) => (item.group ?? "") === name);
          const radios = group.filter(
            (item) => typeof item.checked === "boolean",
          );
          const plain = group.filter(
            (item) => typeof item.checked !== "boolean",
          );
          return (
            <MenuGroup key={name}>
              {name && <MenuGroupLabel>{name}</MenuGroupLabel>}
              {radios.length > 0 && (
                <MenuRadioGroup
                  value={radios.find((item) => item.checked)?.id ?? ""}
                >
                  {radios.map((item) => (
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
              {plain.map((item) => (
                <MenuItem
                  key={item.id}
                  {...(item.tone ? { tone: item.tone } : {})}
                  onClick={() => choose(item)}
                >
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

function TemporaryMarker({ ttlSeconds }: { ttlSeconds: number }) {
  const label = `Temporary channel. Cleans up after ${channelDurationLabel(ttlSeconds)} without activity.`;
  return (
    <span
      className={styles.temporaryMarker}
      data-channel-temporary=""
      role="img"
      aria-label={label}
      title={label}
    >
      <ClockIcon size={16} />
    </span>
  );
}
