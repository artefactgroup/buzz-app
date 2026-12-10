import type { RelaySession } from "../relay/session";
import type { MessageViewContext } from "../relay/message-view-context";

const views = new WeakMap<RelaySession, () => MessageViewContext | undefined>();

/** Only the currently presented conversation registers; retained tabs do not. */
export function registerAskViewContext(
  session: RelaySession,
  read: () => MessageViewContext | undefined,
) {
  views.set(session, read);
  return () => {
    if (views.get(session) === read) views.delete(session);
  };
}

/** Copy before any send preparation can yield or navigation can replace it. */
export function askViewContext(
  session: RelaySession,
  destinationId?: string,
): MessageViewContext | undefined {
  if (destinationId) {
    const channel = session.channels.get?.(destinationId);
    if (
      channel?.channelType !== "solo" ||
      channel.creator !== session.viewer ||
      !(channel.visibility === "private" || channel.private) ||
      channel.visibility === "public" ||
      channel.cached ||
      channel.metadataCached ||
      channel.metadataPending ||
      !channel.members?.length ||
      channel.members.some(
        (member) =>
          member !== session.viewer &&
          session.profiles.owner?.(member) !== session.viewer,
      )
    )
      return;
  }
  const view = views.get(session)?.();
  return (
    view && {
      channelId: view.channelId,
      ...(view.thread ? { thread: { ...view.thread } } : {}),
    }
  );
}
