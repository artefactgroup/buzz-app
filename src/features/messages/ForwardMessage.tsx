import { isPrivateForwardSource } from "./is-private-forward-source";
import { snapshotAttachments } from "../relay/forwarded-message";
import { copyAsForward } from "./forward-clipboard";
import { CopyLabel, useCopyFeedback } from "../../shared/CopyFeedback";
import { snapshotMessage } from "../relay/forwarded-message";
import { writeClipboardText } from "../../shared/clipboard";
import { ForwardDisclosure } from "./ForwardDisclosure";
import { projectMarkdownAttachments } from "../relay/message-content";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { ToastNotice } from "../../shared/design-system/ui/Toast";
import { useForwardSource } from "./use-forward-source";
import { ForwardedMessage } from "./ForwardedMessage";
import { MessageMarkdown } from "./MessageMarkdown";
import { useReferenceDirectory } from "./ReferenceText";
import {
  useChannelIdentityNames,
  useIdentityNames,
} from "../identity-names/react";
import { dmLabel } from "../../bundled/inbox/dm-label";
import { useConversationPresentation } from "../conversation/ConversationPresentation";
import { agentUnavailable } from "../agents/choices";
import {
  RecipientPicker,
  type RecipientChannel,
  destinationLabel,
} from "../direct-messages/RecipientPicker";
import { recipientView, type Recipient } from "../direct-messages/usePeople";
import {
  useVerifiedNames,
  withVerifiedNames,
} from "../profiles/useVerifiedNames";
import type {
  ComposerTool,
  ContributionReader,
  ConversationExtensions,
} from "../conversation/contracts";
import type { Navigation } from "../navigation/controller";
import type { OpenTarget } from "../navigation/targets";
import type { ChannelMessage, ChannelSummary } from "../relay/contracts";
import type { OutgoingEvent } from "../relay/outbox";
import { buzzOpenUrl } from "../navigation/buzz-links";
import { splitPartition } from "../relay/partition";
import type { RelaySession } from "../relay/session";
import styles from "./ForwardMessage.module.css";
import { MessageComposer } from "./MessageComposer";
import { composerMarkdown } from "./composer-markdown";
import { ComposerScopeProvider } from "./composer-overlay";
import { DraftMentionRoster } from "./draft-mention-roster";
import { reserveDirectMessageMentions } from "./mention-admission";
import {
  hostComposerProvenance,
  mentionDraft,
  type MentionDraft,
} from "./mention-draft";
import { clearView, readView } from "../../shared/view-state";

type Source = Extract<OpenTarget, { kind: "conversation" }> & {
  forward: string;
};
const ForwardMessageContext = createContext<
  ((row: ChannelMessage) => void) | undefined
>(undefined);
/** Set by the provider that renders the dialog and owns pending forwards. */
const ForwardOwnerContext = createContext(false);
export const useForwardMessage = () => useContext(ForwardMessageContext);
const noSubscribe = () => () => {};
const noSnapshot = () => undefined;
const emptyOperations: readonly OutgoingEvent[] = [];
const noOperations = () => emptyOperations;

// Channels, Solo chats and group DMs; a 1:1 DM is chosen by its person.
const writableDestination = (item: ChannelSummary) =>
  (item.channelType === "stream" ||
    item.channelType === "forum" ||
    item.channelType === "solo" ||
    (item.channelType === "dm" && (item.participants?.length ?? 0) > 1)) &&
  !item.huddle &&
  !item.metadataPending &&
  !item.pending &&
  !item.cached &&
  !item.readOnly &&
  !item.archived;
const recoveryKey = "message:forward";
const hex64 = /^[0-9a-f]{64}$/;
type PendingForward = {
  id: string;
  channelId: string;
  source: { channelId: string; forward: string };
  people: Recipient[];
  channel?: RecipientChannel | undefined;
  note: string;
};
// The durable outbox, not component state, owns an uncertain forward: a reload
// must restore and confirm the original event rather than publish another.
function pendingForward(
  operations: readonly OutgoingEvent[],
  viewer: string | undefined,
): PendingForward | undefined {
  for (const item of operations) {
    if (item.recovery?.key !== recoveryKey || item.event.kind !== 9) continue;
    const channelId = item.event.tags.find(([name]) => name === "h")?.[1];
    try {
      const {
        source,
        person,
        people: savedPeople,
        channel,
        note,
      } = JSON.parse(item.recovery.value);
      const people = savedPeople ?? (person ? [person] : []);
      if (
        channelId &&
        typeof source?.channelId === "string" &&
        source.channelId &&
        typeof source.forward === "string" &&
        hex64.test(source.forward) &&
        typeof note === "string" &&
        Array.isArray(people) &&
        people.length <= 8 &&
        people.every(
          (person: Recipient) =>
            person &&
            typeof person.pubkey === "string" &&
            hex64.test(person.pubkey) &&
            person.pubkey !== viewer &&
            typeof person.name === "string",
        ) &&
        (channel
          ? !people.length &&
            typeof channel.id === "string" &&
            channel.id === channelId &&
            typeof channel.name === "string"
          : people.length > 0)
      )
        return {
          id: item.event.id,
          channelId,
          source: { channelId: source.channelId, forward: source.forward },
          people,
          channel,
          note,
        };
    } catch {
      /* An unreadable payload stays visible in the outbox for removal. */
    }
  }
}
const isPendingSource = (
  pending: PendingForward,
  target: { channelId: string; forward?: string | undefined },
) =>
  target.forward === pending.source.forward &&
  target.channelId === pending.source.channelId;

const toolless: readonly never[] = [];
const noTools: ContributionReader<ComposerTool> = {
  snapshot: () => toolless,
  subscribe: () => () => {},
};

export function ForwardMessageProvider({
  session,
  scope,
  navigation,
  extensions,
  renderDialog = false,
  children,
}: {
  session: RelaySession;
  scope: string;
  navigation: Navigation | undefined;
  extensions?: ConversationExtensions | undefined;
  renderDialog?: boolean;
  children: ReactNode;
}) {
  const active = useConversationPresentation();
  // Hosted conversations nest beneath the dialog's owner. Delegate to it so
  // one provider holds the source, the pending guard and the retry notice.
  const owned = useContext(ForwardOwnerContext);
  const ownerForward = useContext(ForwardMessageContext);
  const ownsDialog = renderDialog && !owned;
  const delegate = owned || (!ownsDialog && !!ownerForward);
  const operations = useSyncExternalStore(
    session.outbox?.subscribe ?? noSubscribe,
    session.outbox?.snapshot ?? noOperations,
    noOperations,
  );
  const pending = pendingForward(operations, session.viewer);
  const snapshot = useSyncExternalStore(
    navigation?.subscribe ?? noSubscribe,
    navigation?.snapshot ?? noSnapshot,
  );
  const target = snapshot?.entry.target;
  const parts = splitPartition(scope);
  const navigated =
    target?.kind === "conversation" &&
    target.forward &&
    target.scope.viewer === session.viewer &&
    target.scope.communityOrigin === parts?.communityOrigin
      ? (target as Source)
      : undefined;
  // Non-conversation pages (such as Activity) cannot carry `?forward=` on their
  // route target, so a dialog owner mounted on one keeps the dialog local to
  // that visit instead of navigating the user away to Channels.
  const [local, setLocal] = useState<{
    source: Source;
    entryId: string | undefined;
  }>();
  const requested =
    navigated ??
    (local &&
    local.entryId === snapshot?.entry.id &&
    local.source.scope.viewer === session.viewer &&
    local.source.scope.communityOrigin === parts?.communityOrigin
      ? local.source
      : undefined);
  const locked = useRef(false);
  const [source, setSource] = useState(requested);
  if (
    requested &&
    !locked.current &&
    (!pending || isPendingSource(pending, requested)) &&
    (source?.forward !== requested.forward ||
      source.channelId !== requested.channelId)
  )
    setSource(requested);
  const trigger = useRef<HTMLElement | null>(null);
  const [blocked, setBlocked] = useState(false);
  const open = useCallback(
    (channelId: string, id: string) => {
      const scopeParts = splitPartition(scope);
      if (!navigation || !scopeParts) return;
      const entry = navigation.snapshot?.()?.entry;
      const current = entry?.target;
      trigger.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      if (ownsDialog && current?.kind !== "conversation") {
        setLocal({
          source: {
            version: 1,
            kind: "conversation",
            scope: scopeParts,
            channelId,
            forward: id,
          },
          entryId: entry?.id,
        });
        return;
      }
      void navigation.open({
        ...(current?.kind === "conversation" && current.channelId === channelId
          ? current
          : {}),
        version: 1,
        kind: "conversation",
        scope: scopeParts,
        channelId,
        forward: id,
      });
    },
    [navigation, ownsDialog, scope],
  );
  const forward = useCallback(
    (row: ChannelMessage) => {
      if (!active || !session.directMessages?.available) return;
      const target = { channelId: row.channelId, forward: row.id };
      if (
        (locked.current &&
          (row.id !== source?.forward ||
            row.channelId !== source?.channelId)) ||
        (pending && !isPendingSource(pending, target))
      ) {
        setBlocked(true);
        return;
      }
      open(row.channelId, row.id);
    },
    [active, open, pending, session, source],
  );
  const close = (source: Source) => {
    if (
      local &&
      local.source.forward === source.forward &&
      local.source.channelId === source.channelId
    ) {
      setLocal(undefined);
      return;
    }
    if (!navigation) return;
    const { forward: _forward, ...fallback } = source;
    navigation.dismiss(
      (target) =>
        target.kind === "conversation" &&
        target.forward === source.forward &&
        target.channelId === source.channelId &&
        target.scope.viewer === source.scope.viewer &&
        target.scope.communityOrigin === source.scope.communityOrigin,
      fallback,
    );
  };
  return (
    <ForwardOwnerContext value={owned || ownsDialog}>
      <ForwardMessageContext
        value={
          delegate
            ? ownerForward
            : navigation && session.directMessages?.available
              ? forward
              : undefined
        }
      >
        {children}
        {ownsDialog && source && navigation && (
          <ForwardMessageDialog
            key={`${source.channelId}:${source.forward}`}
            session={session}
            scope={scope}
            navigation={navigation}
            extensions={extensions}
            source={source}
            recovered={
              pending && isPendingSource(pending, source) ? pending : undefined
            }
            open={
              requested?.forward === source.forward &&
              requested.channelId === source.channelId &&
              active
            }
            close={() => close(source)}
            finalFocus={trigger}
            lock={(value) => {
              locked.current = value;
            }}
          />
        )}
        {blocked && !delegate && (
          <ToastNotice
            title="Retry the pending forward before forwarding another message."
            tone="info"
            timeout={pending ? 0 : 4000}
            onDismiss={() => setBlocked(false)}
          >
            {pending && (
              <Button
                onClick={() => {
                  setBlocked(false);
                  open(pending.source.channelId, pending.source.forward);
                }}
              >
                Review pending forward
              </Button>
            )}
          </ToastNotice>
        )}
      </ForwardMessageContext>
    </ForwardOwnerContext>
  );
}

function ForwardMessageDialog({
  session,
  scope,
  navigation,
  extensions,
  source,
  recovered,
  open,
  close,
  finalFocus,
  lock,
}: {
  session: RelaySession;
  scope: string;
  navigation: Navigation;
  extensions: ConversationExtensions | undefined;
  source: Source;
  recovered: PendingForward | undefined;
  open: boolean;
  close(): void;
  finalFocus: React.RefObject<HTMLElement | null>;
  lock(value: boolean): void;
}) {
  const [people, setPeople] = useState<Recipient[]>(
    () => recovered?.people ?? [],
  );
  const [channel, setChannel] = useState<RecipientChannel | undefined>(
    recovered?.channel,
  );
  // The note is a composer, so it completes and tags mentions like any
  // message. Its draft lives only as long as this dialog.
  const [noteChannel] = useState(() => crypto.randomUUID());
  const noteKey = `message:forward-note:${noteChannel}`;
  const [draft, setDraft] = useState(() =>
    mentionDraft(recovered?.note ?? readView<unknown>(scope, noteKey, "")),
  );
  const note = composerMarkdown(draft);
  const [noteRevision, setNoteRevision] = useState(0);
  const [noteFocus, setNoteFocus] = useState(0);
  useEffect(() => {
    // Mentions in a note to people follow the DM it opens.
    const release = reserveDirectMessageMentions(noteChannel);
    return () => {
      release();
      clearView(scope, noteKey);
    };
  }, [scope, noteChannel, noteKey]);
  // A channel destination completes from its members; people from the picks.
  const roster = useMemo(
    () => (channel ? undefined : { recipients: people }),
    [channel, people],
  );
  // Completions and their chips only: the forward carries no note attachments.
  const noteExtensions = useMemo(
    () =>
      extensions && {
        tools: noTools,
        inline: extensions.inline,
        ...(extensions.completions
          ? { completions: extensions.completions }
          : {}),
      },
    [extensions],
  );
  const restored = useRef(recovered?.id);
  // The outbox can finish loading after the dialog mounts.
  if (recovered && restored.current !== recovered.id) {
    restored.current = recovered.id;
    setPeople(recovered.people);
    setChannel(recovered.channel);
    setDraft(mentionDraft(recovered.note));
    setNoteRevision((revision) => revision + 1);
  }
  const [typed, setTyped] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{
    text: string;
    error: boolean;
    navigation?: { label: string; open(): void };
  }>();
  const fields = useRef<HTMLDivElement>(null);
  const operation = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => operation.current?.abort(), []);
  // Labels follow current verification, then the current profile name.
  const verified = useVerifiedNames(session, people);
  const profiles = useSyncExternalStore(
    session.profiles.subscribe,
    session.profiles.snapshot,
  );
  const named = useMemo(
    () =>
      withVerifiedNames(
        people.map((person) => {
          const current = profiles.get(person.pubkey);
          return current && !current.verified
            ? { ...person, name: current.name }
            : person;
        }),
        verified,
        profiles,
      ),
    [people, verified, profiles],
  );
  const privacyId = useId();
  const pasteHintId = useId();
  const sourceRead = useForwardSource(
    session,
    source.channelId,
    source.forward,
    open,
    true,
  );
  const directory = useReferenceDirectory(session);
  const resolveName = useChannelIdentityNames(session, source.channelId);
  const row = sourceRead.row;
  const authorId = row?.workflowOwnerId ?? row?.authorId;
  const authorName = authorId
    ? resolveName(
        authorId,
        profiles.get(authorId)?.name ?? authorId.slice(0, 10),
      )
    : "";
  const sourceSnapshot = row
    ? snapshotMessage(row, authorName, profiles, directory.agents)
    : undefined;
  const channels = useSyncExternalStore(
    session.channels.subscribeList,
    session.channels.list,
  );
  const resolveAny = useIdentityNames(session.names);
  const destinations = useMemo(
    () =>
      channels.channels.filter(writableDestination).map(
        (item): RecipientChannel =>
          item.channelType === "dm"
            ? {
                id: item.id,
                name: dmLabel(item.participants, profiles, resolveAny),
                private: true,
                kind: "dm",
              }
            : item.channelType === "solo"
              ? { ...item, kind: "solo" }
              : item,
      ),
    [channels, profiles, resolveAny],
  );
  const destinationName = channel
    ? destinationLabel(channel)
    : named.length > 2
      ? `${named.length} people`
      : named.map((person) => person.name).join(" and ");
  const privateSource = isPrivateForwardSource(sourceRead.reference);
  const privacy = privateSource && channel?.id !== source.channelId;

  const forwardRow = row
    ? { ...row, mentionLabels: sourceSnapshot?.mentionLabels ?? [] }
    : undefined;
  const forwardProblem =
    forwardRow && !recovered
      ? session.messages.forwardProblem?.(
          channel?.id ?? "0".repeat(256),
          forwardRow,
          authorName,
          note,
        )
      : undefined;
  // Whether there is a message Copy as forward can copy. Its paste hint shows
  // only then, so it never points at a button that cannot be pressed.
  const copyable = !!forwardRow && !forwardProblem;
  // Each copy button shows its own copy.
  const forwardCopy = useCopyFeedback();
  const linkCopy = useCopyFeedback();
  const copyLink = async () => {
    const buzz = `buzz://message?${new URLSearchParams({ channel: source.channelId, id: source.forward })}`;
    const link =
      buzzOpenUrl(buzz, splitPartition(scope)?.communityOrigin) ?? buzz;
    if ((await linkCopy.copy(() => writeClipboardText(link))) === "failed")
      setError("Couldn’t copy the link. Try again.");
  };

  const locked = pending || !!recovered;
  const submit = async (current: MentionDraft = draft) => {
    const note = composerMarkdown(current);
    if (
      !open ||
      (!channel && !people.length) ||
      (!row && !recovered) ||
      typed ||
      forwardProblem ||
      operation.current
    )
      return;
    const controller = new AbortController();
    operation.current = controller;
    lock(true);
    setPending(true);
    setError("");
    setNotice(undefined);
    try {
      // The confirmed record names its recipient: the outbox can turn up a
      // saved forward to someone other than the person picked.
      let sent:
        | Pick<PendingForward, "id" | "channelId" | "people" | "channel">
        | undefined = recovered;
      if (!sent) {
        const validateRecipient = () => {
          if (
            channel &&
            !session.channels
              .list()
              .channels.some(
                (item) => item.id === channel.id && writableDestination(item),
              )
          )
            throw new Error(
              "You can no longer post in this channel. Choose another destination.",
            );
          for (const person of people)
            if (
              agentUnavailable(session, person.pubkey) ||
              ((person.isAgent ||
                session.profiles.snapshot().get(person.pubkey)?.isAgent) &&
                !session.agentChoices
                  .snapshot()
                  .identities.some((choice) => choice.pubkey === person.pubkey))
            )
              throw new Error(
                "This agent is no longer available for direct messages. Choose another person.",
              );
        };
        validateRecipient();
        const channelId =
          channel?.id ??
          (await session.directMessages.open(
            people.map((person) => person.pubkey),
            controller.signal,
          ));
        controller.signal.throwIfAborted();
        await session.outbox?.ready();
        controller.signal.throwIfAborted();
        const saved = pendingForward(
          session.outbox?.snapshot() ?? [],
          session.viewer,
        );
        if (saved && !isPendingSource(saved, source))
          throw new Error(
            "Retry the pending forward before forwarding another message.",
          );
        validateRecipient();
        if (!forwardRow)
          throw new Error("Couldn’t load this message. Try again.");
        // Anyone named outside the destination is a reference, not a mention.
        const tagged = current.recipients.map((person) => person.pubkey);
        const members = new Set(
          channel
            ? (session.channels
                .list()
                .channels.find((item) => item.id === channel.id)?.members ?? [])
            : [session.viewer, ...people.map((person) => person.pubkey)],
        );
        const mentions = tagged.filter((key) => members.has(key));
        const references = tagged.filter((key) => !members.has(key));
        sent = saved ?? {
          id: session.messages.forward(
            channelId,
            forwardRow,
            authorName,
            note,
            {
              key: recoveryKey,
              value: JSON.stringify({
                source: {
                  channelId: source.channelId,
                  forward: source.forward,
                },
                people: people.map(recipientView),
                // The picker's summary carries the roster, which can exceed
                // the outbox's recovery budget in large channels.
                channel: channel && {
                  id: channel.id,
                  name: channel.name,
                  private: channel.private,
                  ...(channel.kind ? { kind: channel.kind } : {}),
                },
                note,
              }),
            },
            tagged.length ? { mentions, references } : undefined,
          ),
          channelId,
          people,
          channel,
        };
        // This dialog's own send keeps its selection, avatars included.
        if (!saved) restored.current = sent.id;
      }
      await session.directMessages.delivered(
        sent.id,
        sent.channelId,
        controller.signal,
      );
      controller.signal.throwIfAborted();
      // Releasing recovery is the last step: until then a retry only confirms.
      await session.outbox?.acknowledge(sent.id);
      controller.signal.throwIfAborted();
      lock(false);
      setPeople([]);
      setChannel(undefined);
      setDraft(mentionDraft(""));
      clearView(scope, noteKey);
      setNoteRevision((revision) => revision + 1);
      close();
      const { id, channelId } = sent;
      const to = sent.channel
        ? destinationLabel(sent.channel)
        : sent.people.map((person) => person.name).join(", ");
      // You stay where you forwarded from; the notice opens what you sent.
      setNotice({
        text: `Message forwarded to ${to}`,
        error: false,
        navigation: {
          label: `Open ${to}`,
          open: () => {
            setNotice(undefined);
            void navigation.open({
              version: 1,
              kind: "conversation",
              scope: source.scope,
              channelId,
              messageId: id,
            });
          },
        },
      });
    } catch (reason) {
      if (!controller.signal.aborted) {
        // A sent forward stays locked by its outbox recovery.
        lock(false);
        const text =
          reason instanceof Error
            ? reason.message
            : "Couldn’t forward the message. Try again.";
        setError(text);
        setNotice({ text, error: true });
      }
    } finally {
      if (!controller.signal.aborted) {
        operation.current = undefined;
        setPending(false);
      }
    }
  };
  return (
    <>
      <Dialog
        open={open}
        title="Forward message"
        description="Send a copy to people or a channel, with an optional note."
        footerGap="compact"
        preventClose={pending}
        dismissOnOutsideClick={false}
        onOpenChange={(next) => {
          if (!next) close();
        }}
        initialFocus={() =>
          fields.current?.querySelector<HTMLInputElement>(
            '[role="combobox"]',
          ) ?? null
        }
        finalFocus={() =>
          finalFocus.current?.isConnected ? finalFocus.current : false
        }
        actions={
          <>
            <Button
              aria-label="Copy as forward"
              aria-describedby={copyable ? pasteHintId : undefined}
              disabled={pending || !copyable}
              onClick={() => {
                if (!forwardRow) return;
                void forwardCopy
                  .copy(() =>
                    copyAsForward(session, forwardRow, authorName, note),
                  )
                  .then((result) => {
                    if (result)
                      setNotice(
                        result === "failed"
                          ? {
                              text: "Couldn't copy. Try again, or use Forward.",
                              error: true,
                            }
                          : undefined,
                      );
                  });
              }}
            >
              <CopyLabel label="Copy as forward" copied={forwardCopy.copied} />
            </Button>
            {forwardCopy.status}
            {forwardProblem && (
              <>
                <Button aria-label="Copy link" onClick={() => void copyLink()}>
                  <CopyLabel label="Copy link" copied={linkCopy.copied} />
                </Button>
                {linkCopy.status}
              </>
            )}
            <Button disabled={pending} onClick={close}>
              Cancel
            </Button>
            <Button
              variant="prominent"
              loading={pending}
              disabled={
                pending ||
                !!forwardProblem ||
                (!channel && !people.length) ||
                (!row && !recovered) ||
                typed
              }
              aria-describedby={privacy ? privacyId : undefined}
              onClick={() => void submit()}
            >
              {recovered
                ? "Retry forward"
                : destinationName
                  ? `Forward to ${destinationName}`
                  : "Forward"}
            </Button>
          </>
        }
      >
        <div className={styles.form} ref={fields}>
          <RecipientPicker
            session={session}
            scope={scope}
            selected={people}
            labels={named}
            disabled={locked}
            maxRecipients={8}
            channelOptions={destinations}
            selectedChannel={channel}
            onChannelChange={setChannel}
            appearance="field"
            initiallyOpen={false}
            searchOnly
            onChange={setPeople}
            onTyped={setTyped}
            onComplete={() => setNoteFocus((request) => request + 1)}
          />
          {/* Its own view: the note must not dock as the conversation's composer. */}
          <div className={styles.note}>
            <ComposerScopeProvider local>
              <DraftMentionRoster.Provider value={roster}>
                <MessageComposer
                  evidenceOwner={hostComposerProvenance}
                  key={`${noteKey}:${noteRevision}`}
                  session={session}
                  scope={scope}
                  extensions={noteExtensions}
                  channelId={channel?.id ?? noteChannel}
                  channelName={destinationName || "recipients"}
                  label="Note (optional)"
                  placeholder="Add a note (optional)"
                  focusRequest={noteFocus}
                  submission={{
                    draftKey: noteKey,
                    recoveredDraft: recovered
                      ? mentionDraft(recovered.note)
                      : undefined,
                    locked,
                    disabled:
                      locked ||
                      !!forwardProblem ||
                      (!channel && !people.length) ||
                      (!row && !recovered) ||
                      typed,
                    onDraftChange: setDraft,
                    sendButton: false,
                    // A pasted forward link carries at most 4,096 characters.
                    maxLength: 4096,
                    submit: (next) => void submit(next),
                  }}
                />
              </DraftMentionRoster.Provider>
            </ComposerScopeProvider>
          </div>
          {open &&
            (sourceSnapshot && row ? (
              <ForwardedMessage
                fill
                snapshot={sourceSnapshot}
                session={session}
                compact
              >
                <MessageMarkdown
                  directory={directory}
                  session={session}
                  scope={scope}
                  row={{
                    ...row,
                    content: projectMarkdownAttachments(
                      sourceSnapshot.content,
                      new Set(
                        snapshotAttachments(row).map(
                          (attachment) => attachment.url,
                        ),
                      ),
                    ).content,
                    mentions: [],
                    mentionReferences:
                      sourceSnapshot.mentionLabels?.map(({ id }) => id) ?? [],
                    mentionLabels: sourceSnapshot.mentionLabels ?? [],
                    emoji: sourceSnapshot.emoji ?? [],
                  }}
                  media={session.media}
                  onOpenLink={() => false}
                  interactive={false}
                />
                {!forwardProblem && snapshotAttachments(row).length > 0 && (
                  <span className="text-body-sm">
                    {snapshotAttachments(row).length}{" "}
                    {snapshotAttachments(row).length === 1
                      ? "attachment"
                      : "attachments"}{" "}
                    included
                  </span>
                )}
              </ForwardedMessage>
            ) : (
              <p role="status" className="text-body-sm">
                {sourceRead.unavailable
                  ? "Couldn’t load this message. It may have been deleted, or you no longer have access."
                  : "Loading message…"}
              </p>
            ))}
          {forwardProblem && (
            <p role="alert" className="text-body-sm">
              {forwardProblem}
            </p>
          )}
          {privacy && (
            <ForwardDisclosure
              id={privacyId}
              audience={
                channel
                  ? `Everyone in ${destinationLabel(channel)}`
                  : destinationName || "The recipients"
              }
            />
          )}
          {error && (
            <p role="alert" className="text-body-sm text-subtle">
              {error}
            </p>
          )}

          {/* Shown before and after a copy, so a copy adds no line that would
              move its button. It stays while a forward is sent: the button is
              disabled for that moment, and a line removed would resize the
              dialog under the pointer. */}
          {copyable && (
            <p id={pasteHintId} className="text-body-sm text-subtle">
              Paste the copy in any message box to forward it.
            </p>
          )}
        </div>
      </Dialog>
      {notice && (
        <ToastNotice
          title={notice.text}
          tone={notice.error ? "error" : "success"}
          timeout={notice.error ? 0 : 4000}
          onDismiss={() => setNotice(undefined)}
          navigation={notice.navigation}
        />
      )}
    </>
  );
}
