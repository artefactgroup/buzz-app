import { ChannelCopyLinkMenuItem } from "../../bundled/channels/ChannelCopyLinkMenuItem";
import { MessageEditScope } from "./MessageEditScope";
import { Reading, readingPositioned } from "./use-reading";
import { useLifecycleOffer } from "../../bundled/channels/useLifecycleOffer";
import { LayoutGroup, motion, useReducedMotion } from "motion/react";
import { isAskWorkspace } from "../solo/ask-workspace";
import type { TabDragSource } from "../panels/useTabDrag";
import { NewWorkspace } from "../solo/NewWorkspace";
import {
  MenuIcon,
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuSeparator,
  MenuSubmenu,
  MenuSubmenuPopup,
  MenuSubmenuTrigger,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent,
} from "react";
import { avatarMedia } from "../../shared/avatar-source";
import {
  ArchiveIcon,
  CaretLeftIcon,
  DotsThreeIcon,
  FolderSimpleIcon,
  SidebarRightIcon,
} from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  PanelHeader,
  PanelHeaderLabel,
} from "../../shared/design-system/ui/PanelHeader";
import type { ConversationExtensions } from "../conversation/contracts";
import type {
  ChannelMessage,
  ChannelSummary,
  Profile,
} from "../relay/contracts";
import { useChannelWindow } from "../relay/react";
import type { RelaySession } from "../relay/session";
import { ownSolo } from "../solo/labels";
import { plainText } from "../markdown/plain-text";
import { askSources, type AskSource } from "../solo/ask-sources";
import { AskPostBack } from "../solo/AskPostBack";
import type { OpenTarget } from "../navigation/targets";
import { MessageAttachments, useAttachmentGroups } from "./MessageAttachments";
import { TypingIndicator } from "./TypingIndicator";
import { MessageComposer } from "./MessageComposer";
import { askViewContext } from "../solo/ask-view-context";
import { MessageMarkdown } from "./MessageMarkdown";
import { hostComposerProvenance } from "./mention-draft";
import styles from "./Messages.module.css";

type Recipient = { pubkey: string; name: string };

export const askConversationSpring = {
  type: "spring",
  stiffness: 440,
  damping: 40,
} as const;

export function AskConversation({
  session,
  channel,
  agent,
  extensions,
  firstSend,
  onBack,
  onOpenChat,
  onOpenSidePane,
  onDockDrag,
  onArchive,
  onOpenLink,
  onPostBack,
}: {
  session: RelaySession;
  channel: ChannelSummary;
  agent: Recipient;
  extensions?: ConversationExtensions | undefined;

  firstSend: boolean;
  onBack(): void;
  onOpenChat(): void;
  onOpenSidePane?: (() => void) | undefined;
  onDockDrag?:
    | ((
        event: PointerEvent<HTMLElement>,
        dropTarget: TabDragSource["dropTarget"],
      ) => void)
    | undefined;
  onArchive?: ((channel: ChannelSummary) => void) | undefined;
  onOpenLink(url: string): boolean;
  onPostBack(target: OpenTarget): void;
}) {
  const savedSources = askSources(channel.description);
  const sources = savedSources.map((source, index) => {
    const message = source.messageId
      ? session.channels
          .window(source.channelId)
          .rows.find((row) => row.id === source.messageId)
      : undefined;
    return {
      ...source,
      preview: message
        ? plainText(message.content, { limit: 44 }) || undefined
        : undefined,
      position:
        source.messageId &&
        savedSources.some(
          (other) =>
            other !== source &&
            other.channelId === source.channelId &&
            !!other.messageId &&
            !!other.threadRootId === !!source.threadRootId,
        )
          ? index + 1
          : undefined,
    };
  });
  const preferences = session.sidebarPreferences;
  const sidebar = useSyncExternalStore(
    preferences.subscribe,
    preferences.snapshot,
  );
  const workspaces =
    sidebar.data?.sections?.filter(({ id }) => !isAskWorkspace(id)) ?? [];
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [moving, setMoving] = useState(false);
  const movePending = useRef(false);
  const actionsTrigger = useRef<HTMLButtonElement>(null);
  const notify = useToastNotification();
  const keepChat = async () => {
    const details = session.channelDetails;
    if (!details?.available) {
      if (channel.ttlSeconds) throw new Error("Chat lifetime is unavailable.");
      return;
    }
    if (details.snapshot(channel.id)) await details.check(channel.id);
    const current = await details.load(channel.id);
    if (current.ttlSeconds !== undefined)
      await details.save(current, { ...current, ttlSeconds: undefined });
  };
  const moveToWorkspace = async (id: string) => {
    if (movePending.current) return;
    movePending.current = true;
    setMoving(true);
    try {
      await keepChat();
      await preferences.assign(channel.id, id);
      onOpenChat();
    } catch {
      notify("Could not move the chat. Try again.", "error");
    } finally {
      movePending.current = false;
      setMoving(false);
    }
  };
  const workspaceDropTarget: TabDragSource["dropTarget"] = (hit) => {
    const element = hit?.closest<HTMLElement>(
      '[data-sidebar-card][data-sidebar-section^="group:"]',
    );
    const id = element?.dataset.sidebarSection?.slice(6);
    const current = preferences.snapshot().data;
    if (
      !element ||
      !id ||
      !preferences.writable ||
      movePending.current ||
      !isAskWorkspace(current?.assignments[channel.id]) ||
      isAskWorkspace(id) ||
      !current?.sections.some((section) => section.id === id)
    )
      return;
    return { element, drop: () => void moveToWorkspace(id) };
  };
  const history = useChannelWindow(session.channels, channel.id);
  const profiles = useSyncExternalStore(
    session.profiles.subscribe,
    session.profiles.snapshot,
    session.profiles.snapshot,
  );
  const authors = JSON.stringify([
    ...new Set(history.rows.map((row) => row.authorId)),
  ]);
  useEffect(() => {
    void session.profiles
      .ensure(JSON.parse(authors) as string[])
      .catch(() => {});
  }, [session, authors]);
  const scroll = useRef<HTMLElement>(null);
  const settled = useRef(false);
  const reduceMotion = useReducedMotion();
  const previousRows = useRef<{
    ids: ReadonlySet<string>;
    tailTime: number;
  } | null>(null);
  const previousPrompt = useRef<string | undefined>(undefined);
  const [anchoredPrompt, setAnchoredPrompt] = useState<string>();
  const initialized = useRef(false);
  const promptAnchor = useRef<HTMLDivElement>(null);
  const earlier = useRef<number | undefined>(undefined);
  const rows = history.rows.filter(
    (row) => row.audience !== "agents" && !row.membership && !row.threadTitle,
  );
  const latestId = rows.at(-1)?.id;
  const latestPromptId = rows
    .filter((row) => row.authorId === session.viewer)
    .at(-1)?.id;
  // Reserve room for an answer only after a prompt sent during this visit.
  // Saved history opens at its natural height.
  const newLivePrompt =
    latestPromptId !== undefined &&
    previousPrompt.current !== latestPromptId &&
    (initialized.current || firstSend) &&
    earlier.current === undefined;
  const reservePromptSpace =
    newLivePrompt ||
    (latestPromptId !== undefined && anchoredPrompt === latestPromptId);
  const previous = previousRows.current;
  const exchanges: ChannelMessage[][] = [];
  for (const row of rows) {
    const exchange = exchanges.at(-1);
    if (!exchange || row.authorId === session.viewer) exchanges.push([row]);
    else exchange.push(row);
  }
  useLayoutEffect(() => {
    const tail = rows.at(-1);
    if (!tail) return;
    previousRows.current = {
      ids: new Set(rows.map((row) => row.id)),
      tailTime: tail.createdAtMs ?? tail.createdAt * 1000,
    };
  });
  useLayoutEffect(() => {
    settled.current = history.status === "ready" && !history.loadingOlder;
    const node = scroll.current;
    if (!node || !latestId) return;
    const initial = !initialized.current;
    const newPrompt = previousPrompt.current !== latestPromptId;
    initialized.current = true;
    previousPrompt.current = latestPromptId;

    if (earlier.current !== undefined && !history.loadingOlder) {
      node.scrollTop += node.scrollHeight - earlier.current;
      earlier.current = undefined;
    } else if (newPrompt && promptAnchor.current && (!initial || firstSend)) {
      setAnchoredPrompt(latestPromptId);
      const top =
        node.scrollTop +
        promptAnchor.current.getBoundingClientRect().top -
        node.getBoundingClientRect().top;
      node.scrollTo({
        top,
        behavior: initial || reduceMotion ? "instant" : "smooth",
      });
    } else if (initial) {
      node.scrollTop = node.scrollHeight - node.clientHeight;
    }
    readingPositioned(node);
  }, [
    firstSend,
    history.status,
    history.loadingOlder,
    latestId,
    latestPromptId,
    reduceMotion,
  ]);

  const activity = (
    <TypingIndicator
      audience="agents"
      inFlow
      animateEntrance={!reduceMotion}
      session={session}
      channelId={channel.id}
      previousAuthor={rows.at(-1)?.authorId}
      openActivity={onOpenLink}
    />
  );
  return (
    <MessageEditScope>
      <div
        data-reading-surface=""
        className="flex h-[var(--ask-max-height)] min-h-0 flex-col gap-2"
      >
        <Reading
          session={session}
          channelId={channel.id}
          scroller={scroll}
          settled={settled}
          latestMessageId={latestId}
          catchUpMessageId={
            rows.filter((row) => !row.threadRootId && !row.replyParentId).at(-1)
              ?.id
          }
        />
        <PanelHeader
          variant="card"
          title={<PanelHeaderLabel title={channel.name} />}
          dragHandle={
            onDockDrag
              ? {
                  label: "Drag to a workspace or side panel",
                  onPointerDown: (event) =>
                    onDockDrag(event, workspaceDropTarget),
                }
              : undefined
          }
          navigation={
            <IconButton
              aria-label="Back to Ask"
              icon={<CaretLeftIcon size={16} aria-hidden="true" />}
              onClick={onBack}
            />
          }
          actions={
            <>
              <MenuRoot modal={false}>
                <MenuTrigger
                  render={
                    <IconButton
                      ref={actionsTrigger}
                      aria-label="Chat actions"
                      title="Chat actions"
                      variant="glass"
                      shape="round"
                      size="sm"
                      icon={<DotsThreeIcon size={16} aria-hidden="true" />}
                    />
                  }
                />
                <MenuPopup aria-label="Chat actions" align="end">
                  {onOpenSidePane && (
                    <MenuItem onClick={onOpenSidePane}>
                      <MenuIcon>
                        <SidebarRightIcon size={14} />
                      </MenuIcon>
                      Open chat in side panel
                    </MenuItem>
                  )}
                  <MenuSubmenu>
                    <MenuSubmenuTrigger
                      disabled={
                        !preferences.writable ||
                        moving ||
                        !isAskWorkspace(sidebar.data?.assignments[channel.id])
                      }
                    >
                      <MenuIcon>
                        <FolderSimpleIcon size={14} />
                      </MenuIcon>
                      Move to workspace
                    </MenuSubmenuTrigger>
                    <MenuSubmenuPopup aria-label="Move to workspace">
                      {workspaces.map(({ id, name }) => (
                        <MenuItem
                          key={id}
                          onClick={() => void moveToWorkspace(id)}
                        >
                          {name}
                        </MenuItem>
                      ))}
                      <MenuItem onClick={() => setCreatingWorkspace(true)}>
                        New workspace
                      </MenuItem>
                    </MenuSubmenuPopup>
                  </MenuSubmenu>
                  <ChannelCopyLinkMenuItem channelId={channel.id} />
                  {onArchive && !channel.cached && !channel.readOnly && (
                    <ArchiveAskChat
                      session={session}
                      channel={channel}
                      onArchive={() => onArchive(channel)}
                    />
                  )}
                </MenuPopup>
              </MenuRoot>
              {creatingWorkspace && (
                <NewWorkspace
                  session={session}
                  moveConversation
                  finalFocus={actionsTrigger}
                  close={() => setCreatingWorkspace(false)}
                  create={async (section) => {
                    await keepChat();
                    await preferences.createAndAssign(channel.id, section);
                  }}
                  onCreated={onOpenChat}
                />
              )}
            </>
          }
        />
        {channel.archived && (
          <p className="text-body-sm text-subtle">
            This chat is archived and read-only.
          </p>
        )}

        <div className="flex min-h-0 flex-1 flex-col">
          <LayoutGroup>
            <motion.section
              layoutScroll
              ref={scroll}
              aria-label="Chat messages"
              tabIndex={0}
              className="-mx-3 min-h-0 flex-1 [container-type:size] overflow-y-auto overscroll-contain px-4 [&_[data-conversation-activity]]:ps-1"
            >
              {history.status === "error" && (
                <p className="px-2 text-body-sm text-subtle" role="status">
                  Chat history is unavailable.
                </p>
              )}
              {history.status === "loading" && !history.rows.length && (
                <p className="px-2 text-body-sm text-subtle" role="status">
                  Loading chat…
                </p>
              )}
              {history.status === "ready" && history.hasMore && (
                <div>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={history.loadingOlder}
                    onClick={() => {
                      earlier.current = scroll.current?.scrollHeight;
                      session.channels.loadOlder(channel.id);
                    }}
                  >
                    Load earlier messages
                  </Button>
                </div>
              )}
              <div className="flex min-w-0 flex-col gap-4 py-2">
                {exchanges.map((exchange) => {
                  const first = exchange[0];
                  const latest = exchange === exchanges.at(-1);
                  const anchor = latest && first?.id === latestPromptId;
                  return (
                    <div
                      key={first?.id}
                      ref={anchor ? promptAnchor : undefined}
                      className={
                        anchor && reservePromptSpace
                          ? "flex min-h-[calc(100cqh-var(--space-4))] flex-col gap-3"
                          : "flex flex-col gap-3"
                      }
                    >
                      {exchange.map((row) => (
                        <AskMessage
                          key={row.id}
                          row={row}
                          enter={
                            !reduceMotion &&
                            (previous
                              ? !history.loadingOlder &&
                                earlier.current === undefined &&
                                !previous.ids.has(row.id) &&
                                (row.createdAtMs ?? row.createdAt * 1000) >=
                                  previous.tailTime
                              : firstSend)
                          }
                          session={session}
                          profiles={profiles}
                          agent={agent}
                          extensions={extensions}
                          onOpenLink={onOpenLink}
                          sources={sources}
                          onPostBack={onPostBack}
                        />
                      ))}
                      {latest && activity}
                    </div>
                  );
                })}
                {exchanges.length === 0 && activity}
              </div>
            </motion.section>
          </LayoutGroup>
        </div>
        <div className="shrink-0" data-attachment-drop-zone="">
          <MessageComposer
            getViewContext={() => askViewContext(session, channel.id)}
            evidenceOwner={hostComposerProvenance}
            session={session}
            scope={session.scope}
            channelId={channel.id}
            channelName={channel.name}
            disabled={!!channel.archived || !!channel.readOnly}
            label={`Message ${agent.name}`}
            placeholder={`Message ${agent.name}`}
            compactPresentation
            soloConversation
            ownSoloConversation={ownSolo(channel, session.viewer)}
            requireMention
            defaultMention={agent}
            focusRequest={1}
            extensions={extensions}
            onOpenLink={onOpenLink}
          />
        </div>
      </div>
    </MessageEditScope>
  );
}

function ArchiveAskChat({
  session,
  channel,
  onArchive,
}: {
  session: RelaySession;
  channel: ChannelSummary;
  onArchive(): void;
}) {
  const offer = useLifecycleOffer(session, channel);
  if (!session.channelLifecycle.available || !offer?.canArchive) return null;
  return (
    <>
      <MenuSeparator />
      <MenuItem onClick={onArchive}>
        <MenuIcon>
          <ArchiveIcon size={14} />
        </MenuIcon>
        Archive chat
      </MenuItem>
    </>
  );
}

function AskMessage({
  row,
  enter: animateOnMount,
  session,
  profiles,
  agent,
  extensions,
  onOpenLink,
  sources,
  onPostBack,
}: {
  row: ChannelMessage;
  enter: boolean;
  session: RelaySession;
  profiles: ReadonlyMap<string, Profile>;
  agent: Recipient;
  extensions?: ConversationExtensions | undefined;
  onOpenLink(url: string): boolean;
  sources: readonly AskSource[];
  onPostBack(target: OpenTarget): void;
}) {
  const [enter] = useState(animateOnMount);
  const own = row.authorId === session.viewer;
  const name =
    profiles.get(row.authorId)?.name ??
    (row.authorId === agent.pubkey ? agent.name : own ? "You" : row.authorId);
  const { groups, drawn } = useAttachmentGroups(row, extensions, {
    claimed: () => false,
    gallery: false,
  });
  const media = (url: string, size?: "small") =>
    session.media(url, size, row.channelId);
  return (
    <div
      className={`${styles.askMessage} flex items-end gap-3 ${own ? "flex-row-reverse" : ""}`}
    >
      <Avatar
        src={avatarMedia(profiles.get(row.authorId)?.picture, session.media)}
        fallback={name}
        alt={name}
        shape={row.authorId === agent.pubkey ? "squircle" : "circle"}
        size="default"
      />
      <motion.div
        initial={enter && own ? { opacity: 0, y: 12 } : false}
        animate={enter && own ? { opacity: 1, y: 0 } : false}
        transition={{ delay: 0.12, duration: 0.2, ease: "easeOut" }}
        className={styles.messageBubble}
        data-ask-message=""
        data-message-id={row.id}
        data-own={own || undefined}
      >
        <MessageMarkdown
          row={row}
          session={session}
          scope={session.scope}
          participantProfiles={profiles}
          extensions={extensions}
          media={media}
          onOpenLink={onOpenLink}
        />
        {groups.length > 0 && (
          <MessageAttachments
            row={row}
            groups={groups}
            drawn={drawn}
            session={session}
            extensions={extensions}
            media={media}
            onOpenLink={onOpenLink}
          />
        )}
        <AskPostBack
          session={session}
          message={row}
          sources={sources}
          onStaged={onPostBack}
        />
      </motion.div>
    </div>
  );
}
