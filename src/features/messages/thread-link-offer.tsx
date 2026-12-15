import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import type { PageNavigation } from "../navigation/service";
import type { RelaySession } from "../relay/session";
import type { ThreadSnapshot } from "../relay/threads";
import {
  spendMessageLinkOffer,
  useMessageLinkOffer,
  useSpentMessageLinkOffer,
} from "./use-message-link-offer";

type ThreadView = ReturnType<RelaySession["thread"]>;

/** How long a held thread waits for pages before it is drawn anyway. */
const HOLD = 1000;

/** The root a thread reader has verified for the message it opened at: the
 * root itself, or the root of the reply it named. */
export function verifiedThreadRoot(
  { rootVerified, root, target, targetStatus }: ThreadSnapshot,
  messageId: string,
) {
  if (!rootVerified || !root || root.delivery || root.threadRootId)
    return undefined;
  if (root.id === messageId) return root.id;
  if (
    targetStatus === "ready" &&
    target?.id === messageId &&
    target.threadRootId === root.id &&
    !target.delivery
  )
    return root.id;
}

/** Whether the reader is still reading what could verify that root. */
export function checkingThreadRoot(
  snapshot: ThreadSnapshot,
  messageId: string,
) {
  return (
    (snapshot.status === "loading" && snapshot.targetStatus === "ready") ||
    ((snapshot.status === "loading" || !!snapshot.resumed) &&
      snapshot.root?.id === messageId)
  );
}

/** Reads a thread visit's root without drawing it and offers the visit to
 * pages, so a claimed thread opens straight to its page. Mount it only while
 * `holdsMessageLinkOffer` admits the visit, in place of the thread's sheet or
 * tab. Its root is read once the relay has confirmed the channel, as the
 * thread's own reader would. `onSettled` runs once no page took it, or after
 * a second, and the thread can be drawn; the offer is spent then, so the
 * reader drawn next reveals at once. */
export function ThreadLinkOffer({
  confirmed,
  navigation,
  onSettled,
  ...thread
}: {
  session: RelaySession;
  /** Whether the relay has confirmed the thread's channel. */
  confirmed: boolean;
  channelId: string;
  /** The message the visit opens at: the root or one of its replies. */
  messageId: string;
  threadRootId: string;
  navigation: PageNavigation;
  onSettled(): void;
}) {
  // However the hold ends, the visit's offer ends with it: the reader drawn
  // next is never claimed once it shows.
  const settle = useCallback(() => {
    spendMessageLinkOffer(navigation);
    onSettled();
  }, [navigation, onSettled]);
  useEffect(() => {
    const timer = setTimeout(settle, HOLD);
    return () => clearTimeout(timer);
  }, [settle]);
  // An offer spent elsewhere, as by Reply on the same thread, ends the hold.
  const spent = useSpentMessageLinkOffer(navigation);
  useEffect(() => {
    if (spent) onSettled();
  }, [spent, onSettled]);
  return confirmed && !spent ? (
    <ThreadRootRead {...thread} navigation={navigation} onSettled={settle} />
  ) : null;
}

function ThreadRootRead({
  session,
  channelId,
  messageId,
  threadRootId,
  navigation,
  onSettled,
}: Omit<Parameters<typeof ThreadLinkOffer>[0], "confirmed">) {
  const [read, setRead] = useState<{
    view: ThreadView;
    rootId: string;
    exact: boolean;
  }>();
  // A link that names only its message reads it as the thread; a reply found
  // there is read again exactly, under the root it names, to verify it.
  const [found, setFound] = useState<{ from: string; root: string }>();
  const rootId = found?.from === threadRootId ? found.root : threadRootId;
  const exact = messageId !== rootId;
  const foundRoot = useCallback(
    (root: string) => setFound({ from: threadRootId, root }),
    [threadRootId],
  );
  // Allocated and disposed together, so a discarded render leaks no view. A
  // layout effect disposes before the thread's own reader allocates in the
  // commit that releases the hold: the reader resumes from what this read.
  useLayoutEffect(() => {
    let next: ThreadView;
    try {
      next = session.thread(channelId, messageId, {
        exact,
        openedRoot: rootId,
        reading: true,
      });
    } catch {
      onSettled();
      return;
    }
    const shown = { view: next, rootId, exact };
    setRead(shown);
    void next.refresh();
    return () => {
      next.dispose();
      setRead((current) => (current === shown ? undefined : current));
    };
  }, [session, channelId, messageId, rootId, exact, onSettled]);
  // Only the read made for this root answers for it: the read that found the
  // root still shows for a render after it, and judged as the exact read it
  // would fail.
  return read && read.rootId === rootId && read.exact === exact ? (
    <ThreadRootOffer
      view={read.view}
      messageId={messageId}
      onReply={exact ? undefined : foundRoot}
      navigation={navigation}
      onSettled={onSettled}
    />
  ) : null;
}

function ThreadRootOffer({
  view,
  messageId,
  onReply,
  navigation,
  onSettled,
}: {
  view: ThreadView;
  messageId: string;
  /** Given while the message is read as its own thread: a reply found there
   * is read again under its root. */
  onReply?: ((root: string) => void) | undefined;
  navigation: PageNavigation;
  onSettled(): void;
}) {
  const snapshot = useSyncExternalStore(
    view.subscribe,
    view.snapshot,
    view.snapshot,
  );
  const verifiedRoot = useCallback(
    () => verifiedThreadRoot(view.snapshot(), messageId),
    [view, messageId],
  );
  // Nothing is drawn while the root is checked, so wait for the relay's
  // answer within the hold, not the reader's short wait for a cached root.
  const offering = useMessageLinkOffer(
    navigation,
    verifiedRoot,
    false,
    onSettled,
  );
  // Read as its own thread, a reply shows the root it belongs to.
  const replyRoot =
    onReply &&
    snapshot.rootVerified &&
    snapshot.root &&
    snapshot.root.id !== messageId &&
    !snapshot.root.delivery &&
    !snapshot.root.threadRootId
      ? snapshot.root.id
      : undefined;
  useEffect(() => {
    if (replyRoot) onReply?.(replyRoot);
  }, [replyRoot, onReply]);
  // A root that can't be verified, or a read that fails, has nothing to
  // offer: draw the thread, which explains it.
  const failed =
    !replyRoot &&
    !offering &&
    !checkingThreadRoot(snapshot, messageId) &&
    (snapshot.status === "error" ||
      snapshot.targetStatus === "unavailable" ||
      snapshot.targetStatus === "error" ||
      (snapshot.status === "ready" && !verifiedRoot()));
  useEffect(() => {
    if (failed) onSettled();
  }, [failed, onSettled]);
  return null;
}
