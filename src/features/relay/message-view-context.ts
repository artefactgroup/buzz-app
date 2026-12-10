/** Sender-supplied view at submission, distinct from the message destination.
 * Wire format: block/buzz docs/nips/NIP-VC.md. Identifiers grant no access. */
export type MessageViewContext = Readonly<{
  channelId: string;
  thread?: Readonly<{ channelId: string; rootId: string }> | undefined;
}>;

export const VIEW_CONTEXT_TAG = "buzz:view";

const channelId = (id: string) =>
  !!id && [...id].length <= 256 && !/\p{Cc}/u.test(id);

export function viewContextTags(
  view: MessageViewContext | undefined,
): string[][] {
  if (!view || !channelId(view.channelId)) return [];
  const tags = [[VIEW_CONTEXT_TAG, "channel", view.channelId]];
  if (
    view.thread &&
    channelId(view.thread.channelId) &&
    /^[0-9a-f]{64}$/.test(view.thread.rootId)
  )
    tags.push([
      VIEW_CONTEXT_TAG,
      "thread",
      view.thread.channelId,
      view.thread.rootId,
    ]);
  return tags;
}
