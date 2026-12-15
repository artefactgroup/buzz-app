import type { ChannelMessage } from "../../features/relay/contracts";
import type { Reminders } from "../../features/relay/reminders";
import type { RelaySession } from "../../features/relay/session";
import { AlarmIcon } from "../../shared/design-system/icons/index";
import {
  MenuIcon,
  MenuItem,
  MenuSubmenu,
  MenuSubmenuPopup,
  MenuSubmenuTrigger,
  MenuTrailing,
} from "../../shared/design-system/ui/Menu";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import {
  TIME_PRESETS,
  closedForMessage,
  messageTarget,
  nowSeconds,
  presetHint,
  savedForMessages,
} from "./model";
import { createFor, savingMessage } from "./saving";

/** Gives the message's item the due time: one saved already, one done or
 * dismissed before (reopened in one write), or one whose save is still
 * landing. Otherwise saves a new item. Read at choice time, since the menu may
 * have opened before a save landed. */
async function remindAt(
  reminders: Reminders,
  message: ChannelMessage,
  notBefore: number,
  onSaved: ((id: string) => void) | undefined,
) {
  const state = reminders.snapshot();
  const saved = savedForMessages(state).get(message.id);
  const closed = closedForMessage(state, message.id);
  const landing = savingMessage(reminders, message.id);
  if (saved?.length)
    await Promise.all(saved.map(({ id }) => reminders.snooze(id, notBefore)));
  else if (closed) {
    await reminders.snooze(closed.id, notBefore);
    if (closed.label === undefined) onSaved?.(closed.id);
  }
  // The label that save asked for still lands on it.
  else if (landing) await reminders.snooze(await landing, notBefore);
  else {
    const id = await createFor(reminders, message.id, () =>
      reminders.create(messageTarget(message), notBefore),
    );
    onSaved?.(id);
  }
}

/** "Remind me" for one message: a submenu of preset times, saved on choice. */
export function RemindMenu({
  message,
  session,
  onSaved,
}: {
  message: ChannelMessage;
  session: RelaySession;
  /** Runs after a save lands with no label, new or reopened, with its id. */
  onSaved?: (id: string) => void;
}) {
  const notify = useToastNotification();
  const reminders = session.reminders;
  if (!reminders) return null;
  const now = nowSeconds();
  const remind = (at: number) => {
    // The menu closes on choice, so a toast reports the outcome.
    void remindAt(reminders, message, at, onSaved).then(
      () =>
        notify(`Reminder set for ${presetHint(at, nowSeconds())}`, "success"),
      () => notify("The reminder could not be saved. Try again.", "error"),
    );
  };
  return (
    <MenuSubmenu>
      <MenuSubmenuTrigger>
        <MenuIcon>
          <AlarmIcon size={16} aria-hidden="true" />
        </MenuIcon>
        Remind me
      </MenuSubmenuTrigger>
      <MenuSubmenuPopup aria-label="Remind me">
        {TIME_PRESETS.map((preset) => {
          // Save the time shown; recompute only if it has already passed.
          const at = preset.at();
          return (
            <MenuItem
              key={preset.label}
              onClick={() => remind(at > nowSeconds() ? at : preset.at())}
            >
              {preset.label}
              <MenuTrailing>{presetHint(at, now)}</MenuTrailing>
            </MenuItem>
          );
        })}
      </MenuSubmenuPopup>
    </MenuSubmenu>
  );
}
