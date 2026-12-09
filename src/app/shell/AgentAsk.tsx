import { useChannelNavigation } from "../../features/channel-navigation/ChannelNavigationState";
import {
  askSidePane,
  subscribeAskSidePane,
} from "../../features/solo/ask-side-pane";
import {
  AnimatePresence,
  motion,
  useIsPresent,
  useReducedMotion,
} from "motion/react";
import {
  useCallback,
  useId,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type RefObject,
} from "react";
import { useAgentChoices } from "../../features/agents/use-choices";
import {
  conversationTarget,
  matchesConversation,
} from "../../features/channel-navigation/routes";
import type { ConversationExtensions } from "../../features/conversation/contracts";
import { useAskAgentDrag } from "../../features/solo/useAskAgentDrag";
import {
  AskConversation,
  askConversationSpring,
} from "../../features/messages/AskConversation";
import { buzzLinkTarget } from "../../features/navigation/buzz-links";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { MessageComposerProps } from "../../features/messages/MessageComposer";
import type { Navigation } from "../../features/navigation/controller";
import { useChannelList } from "../../features/relay/react";
import { splitPartition } from "../../features/relay/partition";
import type { RelaySession } from "../../features/relay/session";
import {
  askWorkspaceId,
  registerAskOpener,
  registerAskView,
} from "../../features/solo/ask-workspace";
import { useSavedAgentState } from "../../features/solo/default-agent";
import { useAskAgentList } from "../../features/solo/ask-agent-list";
import { SoloDraft } from "../../features/solo/SoloDraft";
import { compareRecent } from "../../bundled/channels/sidebar-sections";
import { UnreadBadge } from "../../bundled/channels/UnreadBadge";
import {
  CaretDownIcon,
  ChatCircleIcon,
  CheckIcon,
  SparklesIcon,
} from "../../shared/design-system/icons";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { Button } from "../../shared/design-system/ui/Button";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import { NavigationSectionHeading } from "../../shared/design-system/ui/NavigationSection";
import type { ComposerInputElement } from "../../features/messages/composer-dom";
import { SurfaceButton } from "../../shared/design-system/ui/SurfaceButton";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { readView, writeView } from "../../shared/view-state";
import { useTabDrag } from "../../features/panels/useTabDrag";

import { AskAgentAvatar as AskAvatar } from "../../features/solo/AskAgentAvatar";
import { AskAgentChecklist } from "../../features/solo/AskAgentChecklist";

const lastAgentKey = "ask:last-agent";
const noTabs = new Set<string>();

export function AgentAsk({
  session,
  navigation,
  extensions,
}: {
  session: RelaySession;
  navigation: Navigation;
  extensions?: ConversationExtensions | undefined;
}) {
  const { scope } = session;
  const notify = useToastNotification();
  const handoff = useChannelNavigation();
  const choices = useAgentChoices(session, true, true);
  const agents = choices.selectable;
  const saved = useSavedAgentState(session, scope);
  const [picked, setPicked] = useState(() => readView(scope, lastAgentKey, ""));
  const active =
    agents.find(({ pubkey }) => pubkey === (picked || saved.agent)) ??
    (picked || saved.read || saved.error ? agents[0] : undefined);
  const name = active?.managedName ?? active?.name ?? "";
  const pickAgent = (pubkey: string) => {
    setPicked(pubkey);
    writeView(scope, lastAgentKey, pubkey);
  };
  const [open, setOpen] = useState(false);
  const reduceMotion = useReducedMotion();
  const [conversation, setConversation] = useState<{
    channel: ChannelSummary;
    firstSend?: boolean | undefined;
    agent: { pubkey: string; name: string };
  }>();
  const channelList = useChannelList(session.channels);
  const [choosingAgent, setChoosingAgent] = useState(false);
  const [editingAgents, setEditingAgents] = useState(false);
  const agentOptionsId = useId();
  const agentPicker = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [droppedLink, setDroppedLink] = useState<
    | (NonNullable<MessageComposerProps["droppedLink"]> & { agent: string })
    | undefined
  >();
  const trigger = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  const attachContent = useCallback((node: HTMLDivElement | null) => {
    content.current = node;
    setContentNode(node);
  }, []);
  const [panelHeight, setPanelHeight] = useState<number>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: Measure the new conversation before its entry animation starts.
  useLayoutEffect(() => {
    if (!open || reduceMotion || !contentNode) {
      setPanelHeight(undefined);
      return;
    }

    const measure = () => setPanelHeight(contentNode.offsetHeight || undefined);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(contentNode);
    return () => observer.disconnect();
  }, [open, reduceMotion, conversation, contentNode]);
  const openingChat = useRef(false);
  const [docking, setDocking] = useState(false);
  const dockGesture = useRef<(() => void) | undefined>(undefined);
  const workspaceDrag = useTabDrag({
    visit: session,
    navigationSignal: navigation.snapshot().attempt.signal,
    movable: noTabs,
    order: noTabs,
    canMove: () => false,
    move() {},
  });
  const viewedChat = open ? conversation?.channel.id : undefined;
  useLayoutEffect(() => {
    const stopViewing = viewedChat
      ? registerAskView(session, viewedChat)
      : undefined;
    return () => {
      dockGesture.current?.();
      stopViewing?.();
    };
  }, [session, viewedChat]);
  const sidePane = useSyncExternalStore(
    subscribeAskSidePane,
    () => askSidePane(session),
    () => undefined,
  );
  const canOpenSidePane =
    !!conversation && (sidePane?.canOpen(conversation.channel.id) ?? false);
  const closeForHandoff = () => {
    openingChat.current = true;
    setOpen(false);
    setEditingAgents(false);
    setChoosingAgent(false);
    setConversation(undefined);
  };
  const openChat = (channelId: string) => {
    closeForHandoff();
    void navigation.open(conversationTarget(session.scope, channelId));
  };
  useEffect(
    () =>
      registerAskOpener(session, (channelId) => {
        const channel = session.channels.get?.(channelId);
        if (!channel || channel.cached || channel.channelType !== "solo")
          return false;
        const agent = choices.selectable.find((choice) =>
          channel.members?.includes(choice.pubkey),
        );
        if (!agent) return false;
        setPicked(agent.pubkey);
        writeView(scope, lastAgentKey, agent.pubkey);
        openingChat.current = false;
        setEditingAgents(false);
        setChoosingAgent(false);
        setConversation({
          channel,
          agent: {
            pubkey: agent.pubkey,
            name: agent.managedName ?? agent.name,
          },
        });
        setOpen(true);
        return true;
      }),
    [session, scope, choices.selectable],
  );
  const drag = useAskAgentDrag({
    trigger,
    session,
    navigation,
    enabled: !!active && !busy && !open,
    agent: active?.pubkey,
    artwork: active && (
      <AskAvatar session={session} agent={active} size="default" />
    ),
    onDrop: ({ uri: url, label }) => {
      if (!active) return;
      const request = {
        url,
        ...(label !== undefined ? { label } : {}),
        agent: active.pubkey,
        onHandled: () =>
          setDroppedLink((current) =>
            current === request ? undefined : current,
          ),
      };
      setDroppedLink(request);
      setConversation(undefined);
      openingChat.current = false;
      setOpen(true);
    },
  });
  return (
    <>
      {drag.overlay}
      {workspaceDrag.feedback}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (next) openingChat.current = false;
          else {
            setEditingAgents(false);
            setChoosingAgent(false);
            setConversation(undefined);
          }
          setOpen(next);
        }}
        preventClose={busy}
        onEscape={() => {
          if (editingAgents) {
            setEditingAgents(false);
            return true;
          }
          if (conversation) {
            setConversation(undefined);
            return true;
          }
          if (!choosingAgent || busy) return false;
          setChoosingAgent(false);
          agentPicker.current?.focus();
          return true;
        }}
        title="Ask an agent"
        presentation="search"
        density={conversation ? "default" : "compact"}
        footerGap={conversation ? "default" : "none"}
        placement="topbar"
        horizontalAnchor={trigger}
        modal={!!conversation && !docking}
        dismissOnOutsideClick={!docking}
        dragging={docking}
        trigger={
          <IconButton
            ref={trigger}
            data-agent-ask={scope}
            size="sm"
            shape="round"
            variant="glass"
            aria-label="Ask an agent"
            icon={
              active ? (
                <span className={open ? "opacity-60" : undefined}>
                  <AskAvatar session={session} agent={active} size="small" />
                </span>
              ) : (
                <SparklesIcon size={16} aria-hidden="true" />
              )
            }
            data-ask-draggable={active ? "" : undefined}
            style={
              active
                ? { touchAction: "none", userSelect: "none", cursor: "grab" }
                : undefined
            }
            title={
              active
                ? `Ask ${name} · drag onto an item to ask about it`
                : undefined
            }
            onPointerDown={drag.begin}
            onClickCapture={drag.suppressClick}
            onDragStart={(event) => event.preventDefault()}
            onDragOver={drag.onDragOver}
            onDragLeave={drag.onDragLeave}
            onDrop={drag.onDrop}
          />
        }
        bodyLayout="flex"
        initialFocus={() =>
          content.current?.querySelector<HTMLElement>('[role="textbox"]') ??
          content.current
        }
        finalFocus={() => (openingChat.current ? false : trigger.current)}
      >
        {/* Clip the height reveal so autofocus cannot scroll the dialog body. */}
        {open && (
          <motion.div
            className="shrink-0 overflow-y-clip"
            initial={false}
            animate={{
              height: panelHeight ?? "auto",
            }}
            transition={reduceMotion ? { duration: 0 } : askConversationSpring}
          >
            {/* biome-ignore lint/a11y/noStaticElementInteractions: Delegate arrow-key navigation. */}
            <div
              ref={attachContent}
              tabIndex={-1}
              className="flex max-h-[var(--ask-max-height)] [--ask-max-height:min(var(--ask-height),calc(var(--dialog-available-height)-2*var(--dialog-padding)-2px))] [--ask-height:min(24rem,60dvh)] data-[expanded]:[--ask-height:min(40rem,85dvh)] min-h-0 flex-col gap-2"
              data-expanded={!!conversation || choosingAgent || undefined}
              onKeyDown={(event) => {
                if (
                  busy ||
                  editingAgents ||
                  event.defaultPrevented ||
                  event.nativeEvent.isComposing ||
                  event.nativeEvent.keyCode === 229 ||
                  event.altKey ||
                  event.ctrlKey ||
                  event.metaKey ||
                  event.shiftKey ||
                  (event.key !== "ArrowDown" && event.key !== "ArrowUp")
                )
                  return;
                const prompt =
                  event.currentTarget.querySelector<ComposerInputElement>(
                    '[role="textbox"]',
                  );
                // Keep native line movement and selections inside the rich editor.
                if (
                  event.target === prompt &&
                  prompt &&
                  (prompt.selectionStart !== prompt.selectionEnd ||
                    prompt.selectionEnd !== prompt.value.length)
                )
                  return;
                const rows = Array.from(
                  event.currentTarget.querySelectorAll<HTMLButtonElement>(
                    "section:not([inert]) button[data-ask-option]:enabled",
                  ),
                );
                const index =
                  event.target instanceof HTMLButtonElement
                    ? rows.indexOf(event.target)
                    : -1;
                const down = event.key === "ArrowDown";
                const next =
                  down &&
                  (event.target === prompt ||
                    (choosingAgent && event.target === agentPicker.current))
                    ? rows[0]
                    : index < 0
                      ? undefined
                      : down
                        ? rows[index + 1]
                        : index === 0
                          ? prompt
                          : rows[index - 1];
                if (!next) return;
                event.preventDefault();
                next.focus();
              }}
            >
              <motion.div
                key={conversation?.channel.id ?? "recent"}
                className="flex min-h-0 flex-col"
                initial={reduceMotion ? false : { opacity: 0.75 }}
                animate={{ opacity: 1 }}
                transition={{
                  duration: reduceMotion ? 0 : 0.18,
                  ease: "easeOut",
                }}
              >
                {conversation ? (
                  <AskConversation
                    key={conversation.channel.id}
                    session={session}
                    channel={
                      channelList.channels.find(
                        ({ id }) => id === conversation.channel.id,
                      ) ?? conversation.channel
                    }
                    agent={conversation.agent}
                    firstSend={conversation.firstSend ?? false}
                    extensions={extensions}
                    onPostBack={(target) => {
                      closeForHandoff();
                      void navigation.open(target).then((result) => {
                        if (result.status === "failed")
                          notify(
                            "The source couldn’t open. Your draft is saved there.",
                            "error",
                          );
                      });
                    }}
                    onOpenChat={() => openChat(conversation.channel.id)}
                    onArchive={
                      handoff?.session === session && !handoff.lifecycleDialog
                        ? (chat) => {
                            closeForHandoff();
                            handoff.openLifecycle(
                              chat,
                              "archive",
                              trigger.current ?? undefined,
                              undefined,
                              {
                                close() {},
                                depart() {
                                  if (
                                    matchesConversation(
                                      navigation.snapshot().entry.target,
                                      scope,
                                      chat.id,
                                    )
                                  )
                                    handoff.openSuccessor.current?.(chat.id);
                                },
                              },
                            );
                          }
                        : undefined
                    }
                    onOpenSidePane={
                      canOpenSidePane
                        ? () => {
                            if (
                              askSidePane(session)?.open(
                                conversation.channel.id,
                              )
                            )
                              closeForHandoff();
                          }
                        : undefined
                    }
                    onDockDrag={(event, dropTarget) => {
                      dockGesture.current?.();
                      const pane = askSidePane(session);
                      dockGesture.current =
                        pane?.beginDrag?.(
                          conversation.channel.id,
                          event,
                          setDocking,
                          closeForHandoff,
                          dropTarget,
                        ) ??
                        workspaceDrag.beginExternal(event, {
                          id: conversation.channel.id,
                          label: conversation.channel.name,
                          canMove: () => false,
                          move() {},
                          dragging: setDocking,
                          dropTarget,
                        });
                    }}
                    onBack={() => setConversation(undefined)}
                    onOpenLink={(url) => {
                      const community = splitPartition(scope);
                      const target =
                        community && buzzLinkTarget(url, community);
                      if (!target) return false;
                      openingChat.current = true;
                      setConversation(undefined);
                      setOpen(false);
                      void navigation.open(target);
                      return true;
                    }}
                  />
                ) : (
                  <AgentAskContent
                    choices={choices}
                    agents={agents}
                    saved={saved}
                    active={active}
                    name={name}
                    pickAgent={(pubkey) => {
                      pickAgent(pubkey);
                      setEditingAgents(false);
                      setChoosingAgent(false);
                      content.current
                        ?.querySelector<HTMLElement>('[role="textbox"]')
                        ?.focus();
                    }}
                    choosingAgent={choosingAgent}
                    editingAgents={editingAgents}
                    setEditingAgents={setEditingAgents}
                    toggleAgentPicker={() => {
                      setEditingAgents(false);
                      setChoosingAgent((current) => !current);
                    }}
                    agentPicker={agentPicker}
                    agentOptionsId={agentOptionsId}
                    session={session}
                    extensions={extensions}
                    busy={busy}
                    setBusy={setBusy}
                    onStartFailed={(channelId) => {
                      setConversation((current) =>
                        current?.channel.id === channelId ? undefined : current,
                      );
                    }}
                    showChat={(channel, firstSend) => {
                      if (active)
                        setConversation({
                          channel,
                          firstSend,
                          agent: { pubkey: active.pubkey, name },
                        });
                    }}
                    droppedLink={
                      droppedLink?.agent === active?.pubkey
                        ? droppedLink
                        : undefined
                    }
                  />
                )}
              </motion.div>
            </div>
          </motion.div>
        )}
      </Dialog>
    </>
  );
}

function AgentAskContent({
  choices,
  agents,
  saved,
  active,
  name,
  pickAgent,
  choosingAgent,
  editingAgents,
  setEditingAgents,
  toggleAgentPicker,
  agentPicker,
  agentOptionsId,
  session,
  extensions,
  busy,
  setBusy,
  onStartFailed,
  showChat,
  droppedLink,
}: {
  choices: ReturnType<typeof useAgentChoices>;
  agents: ReturnType<typeof useAgentChoices>["selectable"];
  saved: ReturnType<typeof useSavedAgentState>;
  active: ReturnType<typeof useAgentChoices>["selectable"][number] | undefined;
  name: string;
  pickAgent: (pubkey: string) => void;
  choosingAgent: boolean;
  editingAgents: boolean;
  setEditingAgents: (editing: boolean) => void;
  toggleAgentPicker: () => void;
  agentPicker: RefObject<HTMLButtonElement | null>;
  agentOptionsId: string;
  session: RelaySession;
  extensions?: ConversationExtensions | undefined;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onStartFailed: (channelId: string) => void;
  showChat: (chat: ChannelSummary, firstSend?: boolean) => void;
  droppedLink: MessageComposerProps["droppedLink"];
}) {
  const { scope, sidebarPreferences: preferences } = session;
  const recentChatsId = useId();
  const selectedAgents = useAskAgentList(scope);
  const orderedAgents = [...agents].sort(
    (a, b) =>
      (a.managedName ?? a.name).localeCompare(b.managedName ?? b.name) ||
      a.pubkey.localeCompare(b.pubkey),
  );
  const visibleAgents = orderedAgents.filter(
    (agent) =>
      selectedAgents === undefined || selectedAgents.includes(agent.pubkey),
  );
  const agentSearch = useRef<HTMLElement>(null);
  const editList = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useLayoutEffect(() => {
    if (editingAgents) agentSearch.current?.focus();
    else if (wasEditing.current) editList.current?.focus();
    wasEditing.current = editingAgents;
  }, [editingAgents]);
  const project = active ? askWorkspaceId(active.pubkey) : undefined;
  const list = useChannelList(session.channels);
  const sidebar = useSyncExternalStore(
    preferences.subscribe,
    preferences.snapshot,
  );
  useEffect(() => {
    void preferences.ensure();
  }, [preferences]);
  const chats = project
    ? list.channels
        .filter(
          (chat) =>
            sidebar.data?.assignments[chat.id] === project &&
            chat.channelType === "solo" &&
            chat.private &&
            !chat.archived &&
            !chat.cached &&
            !chat.metadataCached &&
            chat.viewerMembership?.joined !== false,
        )
        .sort(compareRecent)
    : [];
  const notify = useToastNotification();
  const fileChat = async (id: string, projectId: string) => {
    try {
      await preferences.ensure();
      if (
        preferences.snapshot().data?.sections.some(({ id }) => id === projectId)
      )
        await preferences.assign(id, projectId);
      else
        await preferences.createAndAssign(id, {
          id: projectId,
          name: `Chats with ${name}`.slice(0, 256),
        });
    } catch {
      notify(
        "Chat started, but it couldn’t be filed in your agent history.",
        "error",
        {
          label: "Retry filing",
          onClick: () =>
            void preferences.refresh().then(() => fileChat(id, projectId)),
          timeout: Infinity,
        },
      );
    }
  };
  return (
    <>
      {active && project ? (
        <>
          {/* Leave room for the recent-chat heading and a reachable result. */}
          <div className="shrink-0 [--composer-input-height-limit:max(1lh,calc(var(--ask-max-height)-3*var(--space-16)))]">
            <SoloDraft
              key={project}
              session={session}
              scope={scope}
              extensions={extensions}
              focusRequest={1}
              compact={{
                promptAccessory: (
                  <SurfaceButton
                    ref={agentPicker}
                    type="button"
                    data-size="sm"
                    className="buzz-artwork-picker-trigger motion-safe:transition-transform motion-safe:active:scale-95"
                    aria-label={`Choose agent. Selected: ${name}`}
                    aria-expanded={choosingAgent}
                    aria-controls={choosingAgent ? agentOptionsId : undefined}
                    disabled={busy}
                    onClick={toggleAgentPicker}
                  >
                    <span aria-hidden="true">
                      <AskAvatar
                        session={session}
                        agent={active}
                        size="default"
                      />
                    </span>
                    <CaretDownIcon
                      size={14}
                      className="buzz-dropdown-chevron text-subtle"
                      aria-hidden="true"
                    />
                  </SurfaceButton>
                ),
                draftKey: "ask",
                droppedLink,
                recipient: { pubkey: active.pubkey, name },
                onBusyChange: setBusy,
                onConfirmed: (id) => void fileChat(id, project),
              }}
              onStarted={(id) =>
                showChat(
                  session.channels
                    .list()
                    .channels.find((chat) => chat.id === id) ?? {
                    id,
                    name: `Chat with ${name}`,
                    channelType: "solo",
                    private: true,
                    pending: true,
                  },
                  true,
                )
              }
              onFailed={(channelId, message, retry) => {
                const action = retry
                  ? {
                      label: "Retry restoring message",
                      onClick: () => void retry(),
                      timeout: Infinity,
                    }
                  : undefined;
                notify(message, "error", action);
                onStartFailed(channelId);
              }}
            />
          </div>
          <div className="relative flex min-h-0 flex-col has-[section]:border-t has-[section]:border-standard has-[section]:pt-3 -me-3 empty:pb-3">
            <AnimatePresence initial={false} mode="popLayout">
              {choosingAgent ? (
                <AskListFade
                  key="agents"
                  id={agentOptionsId}
                  aria-label={
                    editingAgents ? "Available agents" : "Your agents"
                  }
                  className="flex min-h-0 min-w-0 flex-col pe-3 pb-3"
                >
                  {editingAgents ? (
                    <>
                      <div className="shrink-0 space-y-2 px-3 pb-2">
                        <InlineHeader
                          title="Available agents"
                          actions={
                            <Button
                              size="sm"
                              disabled={busy}
                              onClick={() => setEditingAgents(false)}
                            >
                              Done
                            </Button>
                          }
                        />
                        <p className="text-body-sm text-subtle">
                          Choose which agents appear in this list.
                        </p>
                      </div>
                      <div className="min-h-0 overflow-y-auto overscroll-contain px-3">
                        <AskAgentChecklist
                          session={session}
                          agents={agents}
                          disabled={busy}
                          inputRef={agentSearch}
                        />
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="grid auto-rows-max min-h-0 gap-1 overflow-y-auto overscroll-contain">
                        {visibleAgents.map((agent) => {
                          const selected = agent.pubkey === active.pubkey;
                          return (
                            <NavigationItem
                              key={agent.pubkey}
                              data-ask-option=""
                              variant="option"
                              label={
                                <span className="text-label">
                                  {agent.managedName ?? agent.name}
                                </span>
                              }
                              icon={
                                <AskAvatar
                                  session={session}
                                  agent={agent}
                                  size="small"
                                />
                              }
                              selected={selected}
                              aria-current={selected}
                              trailing={
                                selected && (
                                  <CheckIcon size={16} aria-hidden="true" />
                                )
                              }
                              disabled={busy}
                              onClick={() => {
                                pickAgent(agent.pubkey);
                              }}
                            />
                          );
                        })}
                        {visibleAgents.length === 0 && (
                          <p
                            role="status"
                            className="px-3 py-2 text-body-sm text-subtle"
                          >
                            No agents in your list. Choose Edit list to add
                            some.
                          </p>
                        )}
                      </div>
                      <div className="mt-2 shrink-0 border-t border-standard pt-2">
                        <Button
                          ref={editList}
                          data-ask-option=""
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => {
                            setEditingAgents(true);
                          }}
                        >
                          Edit list
                        </Button>
                      </div>
                    </>
                  )}
                </AskListFade>
              ) : (
                chats.length > 0 && (
                  <AskListFade
                    key="chats"
                    aria-labelledby={recentChatsId}
                    className="flex min-h-0 min-w-0 flex-col pe-3 pb-3"
                  >
                    <div
                      className="palette-list contents"
                      data-density="compact"
                    >
                      <div className="shrink-0">
                        <NavigationSectionHeading>
                          <h3
                            id={recentChatsId}
                            className="navigation-section-label"
                          >
                            Recent chats
                          </h3>
                        </NavigationSectionHeading>
                      </div>
                      <div className="grid auto-rows-max min-h-0 gap-1 overflow-y-auto overscroll-contain">
                        {chats.map((chat) => (
                          <NavigationItem
                            key={chat.id}
                            data-ask-option=""
                            variant="option"
                            label={
                              <span className="text-label font-normal">
                                {chat.name}
                              </span>
                            }
                            icon={
                              <span className="palette-row-icon">
                                <ChatCircleIcon
                                  size={16}
                                  className="text-subtle"
                                  aria-hidden="true"
                                />
                              </span>
                            }
                            disabled={busy}
                            trailing={
                              <UnreadBadge
                                session={session}
                                channelId={chat.id}
                                dm
                                labelUnread="all"
                                unreadDot
                              />
                            }
                            onClick={() => showChat(chat)}
                          />
                        ))}
                      </div>
                    </div>
                  </AskListFade>
                )
              )}
            </AnimatePresence>
          </div>
        </>
      ) : (
        <p role="status" className="px-2 pb-2 text-body-sm text-subtle">
          {choices.error
            ? "Your agents are unavailable."
            : choices.pending || (!saved.read && !saved.error)
              ? "Loading your agents…"
              : "Create an agent to start a chat."}
        </p>
      )}
    </>
  );
}

function AskListFade(props: ComponentProps<typeof motion.section>) {
  const present = useIsPresent();
  const reduceMotion = useReducedMotion();
  return (
    <motion.section
      {...props}
      inert={!present}
      aria-hidden={!present || undefined}
      initial={reduceMotion ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: reduceMotion ? 0 : 0.16 }}
    />
  );
}
