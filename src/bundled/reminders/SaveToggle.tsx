import { useEffect, useRef, useState } from "react";
import type { ChannelMessage } from "../../features/relay/contracts";
import type { RelaySession } from "../../features/relay/session";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { closedForMessage, messageTarget, savedForMessages } from "./model";
import { createFor, savingMessage } from "./saving";

const FAILED = {
  save: "The message could not be saved",
  remove: "The message could not be removed from Saved",
  unread: "The message was saved, but could not be marked unread",
} as const;

/** Saves a message, or removes it from Saved, as soon as the action opens.
 * With `markUnread`, it keeps the message saved and marks it unread instead.
 * It shows nothing unless a write fails. */
export function SaveToggle({
  message,
  session,
  close,
  onSaved,
  markUnread = false,
}: {
  message: ChannelMessage;
  session: RelaySession;
  close(): void;
  /** Runs after a save lands with no label, new or reopened, with its id. */
  onSaved?: (id: string) => void;
  markUnread?: boolean;
}) {
  const [failed, setFailed] = useState<keyof typeof FAILED>();
  const [pending, setPending] = useState(false);
  // What the activation meant, fixed at first run: a write whose confirmation
  // was lost may still land, so Try again must not flip save into remove.
  const intent = useRef<"save" | "remove">(undefined);
  const run = async () => {
    const reminders = session.reminders;
    if (!reminders) return close();
    const saved = () =>
      savedForMessages(reminders.snapshot()).get(message.id) ?? [];
    intent.current ??= saved().length && !markUnread ? "remove" : "save";
    let step: keyof typeof FAILED = intent.current;
    setPending(true);
    try {
      if (step === "remove")
        await Promise.all(saved().map(({ id }) => reminders.cancel(id)));
      else {
        // Already saved, by this activation or before it, counts as done, as
        // does a save of it from elsewhere that is still landing.
        const landing = saved().length
          ? undefined
          : savingMessage(reminders, message.id);
        if (landing) await landing;
        else if (!saved().length) {
          // A message done or dismissed before reopens its item, label and
          // all, so it never shows twice.
          const closed = closedForMessage(reminders.snapshot(), message.id);
          let id = closed?.id;
          if (id) await reminders.restore(id);
          // Awaited first: an optional call skips its arguments when unset.
          else
            id = await createFor(reminders, message.id, () =>
              reminders.create(messageTarget(message)),
            );
          if (closed?.label === undefined) onSaved?.(id);
        }
        step = "unread";
        if (markUnread)
          await session.unread.markUnreadLocal({
            kind: "message",
            channelId: message.channelId,
            messageId: message.id,
          });
      }
      close();
    } catch {
      setFailed(step);
      setPending(false);
    }
  };
  // One write per activation, even when effects run twice in development.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void run();
  });
  if (!failed) return null;
  return (
    <Dialog
      size="compact"
      open
      onOpenChange={(open) => !open && close()}
      preventClose={pending}
      title={FAILED[failed]}
      description="Check your connection, then try again."
      actions={
        <>
          <Button disabled={pending} onClick={close}>
            Close
          </Button>
          <Button
            variant="prominent"
            loading={pending}
            onClick={() => void run()}
          >
            Try again
          </Button>
        </>
      }
    />
  );
}
