import { workflowLabel } from "../../features/relay/workflow-attribution";
import { useChannelActivitySubscription } from "../../features/agents/use-channel-agent-activity";
import { useIsPresent } from "motion/react";
import { LightningIcon } from "../../shared/design-system/icons";
import { useChannelIdentityNames } from "../../features/identity-names/react";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { EnvelopeOpenIcon } from "../../shared/design-system/icons";
import {
  PopoverRoot,
  PopoverTrigger,
  PopoverPopup,
  createPopoverHandle,
  type PopoverHandle,
} from "../../shared/design-system/ui/Popover";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";
import { selectProfiles } from "../../features/relay/profile-selection";
import type { Profile } from "../../features/relay/contracts";
import type { RelaySession } from "../../features/relay/session";
import type {
  MentionActivityItem,
  ThreadActivityItem,
} from "../../features/relay/unread";
import { Avatar } from "../../shared/Avatar";
import { Avatar as WorkflowAvatar } from "../../shared/design-system/ui/Avatar";
import { publicKeyLabels } from "../../shared/identity/public-key";
import styles from "./Channels.module.css";
import activityStyles from "../../features/agents/ActivityRows.module.css";
import { AgentActivityRow } from "../../features/agents/AgentActivityRow";
import { workingAgentDetails } from "./working-agents";
import { isSteppingConversation } from "./conversation-rows";
import { avatarMedia } from "../../shared/avatar-source";
import { incompletePreview } from "../inbox/InboxRow";
import { shortRelativeTimestamp } from "../../shared/relative-timestamp";

const workingDuration = (startedAt: number, now: number) => {
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${seconds % 60}s`;
};
const noSubscribe = () => () => {};

function ActivityRow({
  item,
  noun,
  previewId,
  session,
  agents,
  onOpen,
  read,
}: {
  item: ThreadActivityItem | MentionActivityItem;
  noun: "thread" | "mention";
  /** A message whose body Activity must not show until its edits and
   * deletions are checked. */
  previewId?: string;
  session: RelaySession;
  agents: readonly string[];
  onOpen(): void;
  read(): Promise<unknown>;
}) {
  const selection = useMemo(
    () =>
      selectProfiles(session.profiles, [item.workflowOwnerId ?? item.authorId]),
    [session.profiles, item.authorId, item.workflowOwnerId],
  );
  const profiles = useSyncExternalStore(
    selection.subscribe,
    selection.snapshot,
    selection.snapshot,
  );
  const displayId = item.workflowOwnerId ?? item.authorId;
  const profile = profiles.get(displayId);
  const resolveName = useChannelIdentityNames(session, item.channelId);
  const resolved = resolveName(
    displayId,
    profile?.name ?? displayId.slice(0, 10),
  );
  const name = item.workflowOwnerId ? workflowLabel(resolved) : resolved;
  const feed = useSyncExternalStore(
    session.inboxFeed.subscribe,
    session.inboxFeed.snapshot,
    session.inboxFeed.snapshot,
  );
  const preview = incompletePreview(feed, [previewId]) ?? item.preview;
  const isAgent =
    agents.includes(item.authorId) ||
    !!profile?.isAgent ||
    session.agentChoices
      .snapshot()
      .identities.some(({ pubkey }) => pubkey === item.authorId);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const markRead = async () => {
    if (pending) return;
    setPending(true);
    setError(false);
    try {
      await read();
    } catch {
      setError(true);
    } finally {
      setPending(false);
    }
  };
  // The error sits outside the row, so Mark as read stays centered on the dot.
  return (
    <>
      <div
        className={`${activityStyles.activityItem} ${activityStyles.activityItemUnread}`}
      >
        <NavigationItem
          type="button"
          aria-label={`Open unread ${noun} from ${name}: ${preview}`}
          onClick={onOpen}
          icon={
            item.workflowOwnerId ? (
              <WorkflowAvatar
                alt="Workflow"
                fallback="Workflow"
                fallbackContent={<LightningIcon size={20} />}
                shape="squircle"
              />
            ) : (
              <Avatar
                name={name}
                src={avatarMedia(profile?.picture, session.media)}
                shape={isAgent ? "squircle" : "circle"}
                className={activityStyles.activityAvatar ?? ""}
              />
            )
          }
          label={
            <span className={activityStyles.activityItemBody}>
              <span className={activityStyles.activityItemHeading}>
                <strong>{name}</strong>
                <span className={activityStyles.activityTimestamp}>
                  {shortRelativeTimestamp(item.createdAt)}
                </span>
              </span>
              <span className={styles.activityItemPreview}>{preview}</span>
            </span>
          }
          trailing={
            <span
              className={activityStyles.activityUnreadDot}
              aria-hidden="true"
              data-activity-unread=""
            />
          }
        />
        <span className={activityStyles.activityItemAction}>
          <IconButton
            size="toolbar"
            icon={<EnvelopeOpenIcon />}
            aria-label={`Mark ${noun} from ${name} as read`}
            title="Mark as read"
            loading={pending}
            onClick={() => void markRead()}
          />
        </span>
      </div>
      {error && (
        <p className={styles.activityReadError} role="alert">
          Could not mark this {noun} as read. Try again.
        </p>
      )}
    </>
  );
}

type ChannelActivityPopoverProps = {
  session: RelaySession;
  channelId: string;
  channelName: string;
  trigger: ReactElement;
  agents?: readonly string[] | undefined;
  agentProfiles?: ReadonlyMap<string, Profile> | undefined;
  onOpenWorkingAgent?:
    | ((
        channelId: string,
        agent: string,
        messageId: string | undefined,
      ) => void)
    | undefined;
  onOpenAgentActivity?:
    | ((
        channelId: string,
        agent: string,
        messageId: string | undefined,
      ) => void)
    | undefined;
  onOpenThread(item: ThreadActivityItem): void;
  onOpenMention(item: MentionActivityItem): void;
};

type ActivityPopoverEntry = Omit<ChannelActivityPopoverProps, "trigger"> & {
  present: boolean;
  hasActivity: boolean;
  items: readonly ThreadActivityItem[];
  mentions: readonly MentionActivityItem[];
  activeAgents: readonly string[];
  stale: boolean;
};

type ActivityPopoverHost = {
  handle: PopoverHandle<string>;
  /** Unattached handle for quiet rows so they never register in `handle`'s trigger map or remount when activity changes. */
  idleHandle: PopoverHandle<string>;
  entries: Map<string, ActivityPopoverEntry>;
  triggerPointerType: { current: string | null };
  getPreviewId(): string | undefined;
  subscribePreview(listener: () => void): () => void;
  setPreviewId(id: string | undefined): void;
  closeIfActive(id: string): void;
  notifyEntryChange(id: string): void;
  registerHostControls(controls: {
    closeIfActive(id: string): void;
    notifyEntryChange(id: string): void;
  }): () => void;
};

const ActivityPopoverHostContext = createContext<
  ActivityPopoverHost | undefined
>(undefined);

function ensureActivityProfiles(
  session: RelaySession,
  items: readonly ThreadActivityItem[],
  mentions: readonly MentionActivityItem[],
) {
  if (!items.length && !mentions.length) return;
  void session.profiles
    .ensure(
      [
        ...new Set(
          [...mentions, ...items].map(
            ({ authorId, workflowOwnerId }) => workflowOwnerId ?? authorId,
          ),
        ),
      ],
      "background",
    )
    .catch(() => {});
}

/**
 * Hosts a single Base UI PopoverRoot for every ChannelActivityPopover inside
 * the sidebar using detached triggers (Popover.createHandle), keeping native
 * hover intent, focus management, ARIA, and enter/exit transitions without
 * mounting per-row popup trees.
 */
export function ChannelActivityPopoverHost({
  children,
}: {
  children: ReactNode;
}) {
  const [host] = useState<ActivityPopoverHost>(() => {
    const handle = createPopoverHandle<string>();
    const idleHandle = createPopoverHandle<string>();
    const entries = new Map<string, ActivityPopoverEntry>();
    const triggerPointerType = { current: null as string | null };
    let previewId: string | undefined;
    const previewListeners = new Set<() => void>();
    let controls:
      | {
          closeIfActive(id: string): void;
          notifyEntryChange(id: string): void;
        }
      | undefined;
    return {
      handle,
      idleHandle,
      entries,
      triggerPointerType,
      getPreviewId: () => previewId,
      subscribePreview: (listener) => {
        previewListeners.add(listener);
        return () => previewListeners.delete(listener);
      },
      setPreviewId: (next) => {
        if (previewId === next) return;
        previewId = next;
        for (const listener of previewListeners) listener();
      },
      closeIfActive: (id) => controls?.closeIfActive(id),
      notifyEntryChange: (id) => controls?.notifyEntryChange(id),
      registerHostControls: (next) => {
        controls = next;
        return () => {
          if (controls === next) controls = undefined;
        };
      },
    };
  });
  return (
    <ActivityPopoverHostContext value={host}>
      {children}
      <SharedActivityPopover host={host} />
    </ActivityPopoverHostContext>
  );
}

function FocusPopupOnSwitch({
  popupEl,
  target,
  payload,
}: {
  popupEl: { current: HTMLDivElement | null };
  target: { token: number; triggerId: string } | undefined;
  payload: string | undefined;
}) {
  const handled = useRef(0);
  useLayoutEffect(() => {
    if (
      !target ||
      payload !== target.triggerId ||
      handled.current === target.token
    )
      return;
    handled.current = target.token;
    const popup = popupEl.current;
    if (!popup) return;
    const firstTabbable = popup.querySelector<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    (firstTabbable ?? popup).focus({ preventScroll: true });
  }, [popupEl, target, payload]);
  return null;
}

function SharedActivityPopover({ host }: { host: ActivityPopoverHost }) {
  const [open, setOpen] = useState(false);
  const [, setRevision] = useState(0);
  const [pressSwitchFocus, setPressSwitchFocus] = useState<
    { token: number; triggerId: string } | undefined
  >(undefined);
  const activeId = useRef<string | undefined>(undefined);
  const popupEl = useRef<HTMLDivElement | null>(null);
  const actions =
    useRef<
      NonNullable<ComponentProps<typeof PopoverRoot>["actionsRef"]>["current"]
    >(null);
  const pressedOpen = useRef(false);
  // An opened thread or mention takes focus itself. Base UI returns focus to
  // the trigger in a microtask after closing, which can land after, and steal
  // it from, what opened.
  const handoff = useRef(false);
  const close = useCallback(() => {
    if (actions.current) actions.current.close();
    else setOpen(false);
  }, []);
  useEffect(
    () =>
      host.registerHostControls({
        closeIfActive: (id) => {
          if (activeId.current === id) close();
        },
        notifyEntryChange: (id) => {
          if (activeId.current !== id) return;
          const entry = host.entries.get(id);
          if (!entry?.present || !entry.hasActivity) close();
          else setRevision((value) => value + 1);
        },
      }),
    [host, close],
  );
  // Base UI treats focus landing on *any* registered trigger as inside the
  // shared popover. Close when focus moves from the popup/active trigger onto
  // a different registered row trigger.
  useEffect(() => {
    if (!open) return;
    const onFocusIn = (event: FocusEvent) => {
      const id = activeId.current;
      const target = event.target;
      if (!id || !(target instanceof Element)) return;
      if (popupEl.current?.contains(target)) return;
      const otherTrigger = target.closest<HTMLElement>("[id]");
      if (
        otherTrigger &&
        otherTrigger.id !== id &&
        host.entries.has(otherTrigger.id)
      ) {
        close();
      }
    };
    document.addEventListener("focusin", onFocusIn, true);
    return () => document.removeEventListener("focusin", onFocusIn, true);
  }, [open, host, close]);
  return (
    <PopoverRoot
      handle={host.handle}
      modal={false}
      actionsRef={actions}
      onOpenChange={(next, details) => {
        const triggerId =
          details.trigger instanceof HTMLElement
            ? details.trigger.id
            : activeId.current;
        const entry = triggerId ? host.entries.get(triggerId) : undefined;
        const switchedTrigger =
          !!activeId.current && !!triggerId && triggerId !== activeId.current;
        const closeCurrentOnRefusal = () => {
          if (!switchedTrigger) return;
          const previous = activeId.current;
          queueMicrotask(() => {
            if (activeId.current === previous) close();
          });
        };
        if (next && (!entry?.hasActivity || !entry.present)) {
          details.cancel();
          closeCurrentOnRefusal();
          return;
        }
        if (details.reason === "trigger-press") {
          const mousePress =
            host.triggerPointerType.current === "mouse" &&
            details.event instanceof MouseEvent &&
            details.event.detail > 0;
          host.triggerPointerType.current = null;
          if (mousePress || isSteppingConversation(details.trigger)) {
            details.cancel();
            closeCurrentOnRefusal();
            return;
          }
        }
        // Keep a keyboard/touch opening pinned against both hover dismissal and
        // hover-switching onto another active row.
        if (details.reason === "trigger-hover" && pressedOpen.current) {
          details.cancel();
          return;
        }
        const wasPressedOpen = pressedOpen.current;
        pressedOpen.current = next && details.reason === "trigger-press";
        activeId.current = next ? triggerId : undefined;
        host.setPreviewId(
          next && details.reason === "trigger-hover" ? triggerId : undefined,
        );
        setOpen(next);
        if (next) {
          handoff.current = false;
          if (entry)
            ensureActivityProfiles(entry.session, entry.items, entry.mentions);
          // Only manually focus on press→press switches; hover→press enables
          // FloatingFocusManager so Base UI's native initialFocus handles it.
          if (
            switchedTrigger &&
            wasPressedOpen &&
            details.reason === "trigger-press" &&
            triggerId
          ) {
            setPressSwitchFocus((previous) => ({
              token: (previous?.token ?? 0) + 1,
              triggerId,
            }));
          } else {
            setPressSwitchFocus(undefined);
          }
        } else {
          setPressSwitchFocus(undefined);
        }
      }}
    >
      {({ payload }) => {
        const entry = payload ? host.entries.get(payload) : undefined;
        return (
          <PopoverPopup
            ref={popupEl}
            data-channel-activity=""
            side="right"
            align="start"
            sideOffset={6}
            size="wide"
            padding="list"
            aria-label={
              entry ? `Activity in ${entry.channelName}` : "Channel activity"
            }
            finalFocus={() => !handoff.current}
          >
            {open && entry && (
              <>
                <ActivityPopupBody
                  key={entry.channelId}
                  session={entry.session}
                  channelId={entry.channelId}
                  channelName={entry.channelName}
                  activeAgents={entry.activeAgents}
                  agentProfiles={entry.agentProfiles}
                  items={entry.items}
                  mentions={entry.mentions}
                  stale={entry.stale}
                  handoff={handoff}
                  close={close}
                  onOpenWorkingAgent={entry.onOpenWorkingAgent}
                  onOpenAgentActivity={entry.onOpenAgentActivity}
                  onOpenThread={entry.onOpenThread}
                  onOpenMention={entry.onOpenMention}
                />
                <FocusPopupOnSwitch
                  popupEl={popupEl}
                  target={pressSwitchFocus}
                  payload={payload}
                />
              </>
            )}
          </PopoverPopup>
        );
      }}
    </PopoverRoot>
  );
}

export function ChannelActivityPopover(props: ChannelActivityPopoverProps) {
  const host = useContext(ActivityPopoverHostContext);
  if (host) return <HostedChannelActivityPopover {...props} host={host} />;
  return (
    <ChannelActivityPopoverHost>
      <ChannelActivityPopover {...props} />
    </ChannelActivityPopoverHost>
  );
}

function HostedChannelActivityPopover({
  host,
  session,
  channelId,
  channelName,
  trigger,
  agents,
  agentProfiles,
  onOpenWorkingAgent,
  onOpenAgentActivity,
  onOpenThread,
  onOpenMention,
}: ChannelActivityPopoverProps & { host: ActivityPopoverHost }) {
  const present = useIsPresent();
  const generatedId = useId();
  const triggerId =
    (trigger.props as { id?: string | undefined }).id ??
    `base-ui-${generatedId}`;
  const subscribe = useCallback(
    (listener: () => void) =>
      session.unread.subscribeActivity(channelId, listener),
    [session, channelId],
  );
  const get = useCallback(
    () => session.unread.activity(channelId),
    [session, channelId],
  );
  const snapshot = useSyncExternalStore(subscribe, get, get);
  const items = snapshot.items ?? [];
  const mentions = snapshot.mentions ?? [];
  const activeAgents = agents ?? [];
  const unread = items.length + mentions.length;
  const hasActivity = unread > 0 || activeAgents.length > 0;
  const stale = unread > 0 && snapshot.freshness === "stale";
  const entry = useMemo<ActivityPopoverEntry>(
    () => ({
      session,
      channelId,
      channelName,
      agents,
      agentProfiles,
      onOpenWorkingAgent,
      onOpenAgentActivity,
      onOpenThread,
      onOpenMention,
      present,
      hasActivity,
      items,
      mentions,
      activeAgents,
      stale,
    }),
    [
      session,
      channelId,
      channelName,
      agents,
      agentProfiles,
      onOpenWorkingAgent,
      onOpenAgentActivity,
      onOpenThread,
      onOpenMention,
      present,
      hasActivity,
      items,
      mentions,
      activeAgents,
      stale,
    ],
  );
  const didMount = useRef(false);
  useLayoutEffect(() => {
    host.entries.set(triggerId, entry);
    if (didMount.current) host.notifyEntryChange(triggerId);
    else didMount.current = true;
  }, [host, triggerId, entry]);
  useLayoutEffect(() => {
    return () => {
      didMount.current = false;
      host.entries.delete(triggerId);
      host.closeIfActive(triggerId);
    };
  }, [host, triggerId]);
  const isPreview = useSyncExternalStore(
    host.subscribePreview,
    () => host.getPreviewId() === triggerId,
    () => false,
  );
  return (
    <PopoverTrigger
      id={triggerId}
      handle={hasActivity ? host.handle : host.idleHandle}
      payload={triggerId}
      render={trigger}
      data-popup-preview={isPreview ? "" : undefined}
      openOnHover={hasActivity && "preview"}
      onPointerDown={(event) => {
        host.triggerPointerType.current = event.pointerType;
      }}
    />
  );
}

/** Mounted only while the popover is open so idle sidebar rows avoid
 * working-agent subscriptions, JSON serialization, and timer hooks. */
const ActivityPopupBody = memo(function ActivityPopupBody({
  session,
  channelId,
  channelName,
  activeAgents,
  agentProfiles,
  items,
  mentions,
  stale,
  handoff,
  close,
  onOpenWorkingAgent,
  onOpenAgentActivity,
  onOpenThread,
  onOpenMention,
}: {
  session: RelaySession;
  channelId: string;
  channelName: string;
  activeAgents: readonly string[];
  agentProfiles?: ReadonlyMap<string, Profile> | undefined;
  items: readonly ThreadActivityItem[];
  mentions: readonly MentionActivityItem[];
  stale: boolean;
  handoff: { current: boolean };
  close(): void;
  onOpenWorkingAgent?:
    | ((
        channelId: string,
        agent: string,
        messageId: string | undefined,
      ) => void)
    | undefined;
  onOpenAgentActivity?:
    | ((
        channelId: string,
        agent: string,
        messageId: string | undefined,
      ) => void)
    | undefined;
  onOpenThread(item: ThreadActivityItem): void;
  onOpenMention(item: MentionActivityItem): void;
}) {
  const agentIds = activeAgents.join(",");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!activeAgents.length) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activeAgents.length]);
  const subscribeWork = useChannelActivitySubscription(
    session.agentActivity,
    channelId,
  );
  const getTargets = useCallback(() => {
    if (!agentIds) return "[]";
    const activity = session.agentActivity.snapshot(channelId);
    return JSON.stringify(
      agentIds
        .split(",")
        .map(
          (agent) => workingAgentDetails(activity, channelId, agent) ?? null,
        ),
    );
  }, [session, channelId, agentIds]);
  const details = JSON.parse(
    useSyncExternalStore(
      activeAgents.length ? subscribeWork : noSubscribe,
      getTargets,
      getTargets,
    ),
  ) as ({
    startedAt: number;
    messageId?: string;
    label?: string;
  } | null)[];
  const keyLabels = publicKeyLabels(activeAgents);
  return (
    <div className={activityStyles.activityList}>
      {stale && <p className={styles.activityStale}>May be out of date</p>}
      {activeAgents.length > 0 && (
        <section aria-label="Agents working now">
          <h2 className={activityStyles.activitySectionLabel}>Working now</h2>
          {activeAgents.map((agent, index) => {
            const profile = agentProfiles?.get(agent);
            const name = profile?.name ?? keyLabels.get(agent) ?? "Agent";
            const { messageId, startedAt, label } = details[index] ?? {};
            return (
              <AgentActivityRow
                key={agent}
                name={name}
                picture={avatarMedia(profile?.picture, session.media)}
                status={label ?? "Working"}
                meta={
                  startedAt === undefined
                    ? "—"
                    : workingDuration(startedAt, now)
                }
                openLabel={`Open ${messageId ? "thread" : "conversation"} for ${name} in ${channelName}`}
                onOpen={() => {
                  close();
                  onOpenWorkingAgent?.(channelId, agent, messageId);
                }}
                onOpenActivity={
                  onOpenAgentActivity
                    ? () => {
                        close();
                        onOpenAgentActivity(channelId, agent, messageId);
                      }
                    : undefined
                }
              />
            );
          })}
        </section>
      )}
      {mentions.length > 0 && (
        <section aria-label="Mentions">
          <h2 className={activityStyles.activitySectionLabel}>Mentions</h2>
          {mentions.map((mention) => (
            <ActivityRow
              key={mention.messageId}
              item={mention}
              noun="mention"
              previewId={mention.messageId}
              session={session}
              agents={activeAgents}
              onOpen={() => {
                handoff.current = true;
                close();
                onOpenMention(mention);
              }}
              read={() =>
                session.unread.markThrough(
                  {
                    kind: "message",
                    channelId: mention.channelId,
                    messageId: mention.messageId,
                  },
                  mention.messageId,
                )
              }
            />
          ))}
        </section>
      )}
      {items.length > 0 && (
        <section aria-label="Unread threads">
          <h2 className={activityStyles.activitySectionLabel}>
            Unread threads
          </h2>
          {items.map((item) => (
            <ActivityRow
              key={item.rootId}
              item={item}
              noun="thread"
              session={session}
              agents={activeAgents}
              onOpen={() => {
                handoff.current = true;
                close();
                onOpenThread(item);
              }}
              read={() =>
                session.unread.markThrough(
                  {
                    kind: "thread",
                    channelId: item.channelId,
                    rootId: item.rootId,
                  },
                  item.latestMessageId,
                )
              }
            />
          ))}
        </section>
      )}
    </div>
  );
});
