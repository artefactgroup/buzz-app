import type { Reminders } from "../../features/relay/reminders";

/** New items still being written, per session and message. A new item joins
 * the list only once its write lands, so without this a second save of the
 * same message in that window (Save then Remind me, or two open views) would
 * write a second item. */
const writing = new WeakMap<Reminders, Map<string, Promise<string>>>();

/** The id of a new item for this message that is still being written. */
export const savingMessage = (reminders: Reminders, messageId: string) =>
  writing.get(reminders)?.get(messageId);

/** Writes a new item for a message, visible to `savingMessage` until the
 * write settles. */
export function createFor(
  reminders: Reminders,
  messageId: string,
  create: () => Promise<string>,
) {
  const forMessage =
    writing.get(reminders) ?? new Map<string, Promise<string>>();
  writing.set(reminders, forMessage);
  const id = create();
  forMessage.set(messageId, id);
  const settle = () => {
    if (forMessage.get(messageId) === id) forMessage.delete(messageId);
  };
  id.then(settle, settle);
  return id;
}
