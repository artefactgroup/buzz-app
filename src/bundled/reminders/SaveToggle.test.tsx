// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelMessage } from "../../features/relay/contracts";
import type { RelaySession } from "../../features/relay/session";
import { SaveToggle } from "./SaveToggle";

afterEach(cleanup);

const message = {
  id: "m",
  channelId: "c",
  authorId: "a",
  content: "Ship it",
} as ChannelMessage;
const sessionWith = (reminders: object) =>
  ({ reminders }) as unknown as RelaySession;
const state = (saved: boolean) => ({
  status: "ready",
  hydrated: true,
  reminders: saved
    ? [{ id: "r1", status: "pending", createdAt: 1, target: { eventId: "m" } }]
    : [],
});

it("saves an unsaved message once, reopens a closed one, and removes a saved one", async () => {
  const create = vi.fn(async () => {});
  const cancel = vi.fn(async () => {});
  const close = vi.fn();
  render(
    <StrictMode>
      <SaveToggle
        message={message}
        session={sessionWith({ create, snapshot: () => state(false) })}
        close={close}
      />
    </StrictMode>,
  );
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(create).toHaveBeenCalledExactlyOnceWith({
    eventId: "m",
    channelId: "c",
    authorPubkey: "a",
    preview: "Ship it",
  });
  cleanup();
  render(
    <SaveToggle
      message={message}
      session={sessionWith({ cancel, snapshot: () => state(true) })}
      close={close}
    />,
  );
  await waitFor(() => expect(cancel).toHaveBeenCalledExactlyOnceWith("r1"));
  cleanup();
  // Done before: the same item reopens, label and all, never a second entry.
  const restore = vi.fn(async () => {});
  const onSaved = vi.fn();
  render(
    <SaveToggle
      message={message}
      session={sessionWith({
        create,
        restore,
        snapshot: () => ({
          ...state(false),
          reminders: [
            {
              id: "r0",
              status: "done",
              createdAt: 1,
              target: { eventId: "m" },
            },
            {
              id: "r2",
              status: "cancelled",
              createdAt: 2,
              target: { eventId: "m" },
              label: "keep",
            },
          ],
        }),
      })}
      close={close}
      onSaved={onSaved}
    />,
  );
  await waitFor(() => expect(restore).toHaveBeenCalledExactlyOnceWith("r2"));
  // Its label stands: only an unlabeled save is sent to be filed.
  expect(onSaved).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledOnce();
});

it("explains a failed save, and Try again finishes it rather than undoing it", async () => {
  const create = vi
    .fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(undefined);
  const cancel = vi.fn();
  let saved = false;
  const close = vi.fn();
  render(
    <SaveToggle
      message={message}
      session={sessionWith({ create, cancel, snapshot: () => state(saved) })}
      close={close}
    />,
  );
  const user = userEvent.setup();
  expect(
    await screen.findByRole("dialog", {
      name: "The message could not be saved",
    }),
  ).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(create).toHaveBeenCalledTimes(2);
  cleanup();
  // The relay kept a save whose confirmation was lost: Try again finds it
  // saved and leaves it, never removing it.
  create.mockReset().mockRejectedValueOnce(new Error("lost"));
  close.mockReset();
  saved = false;
  render(
    <SaveToggle
      message={message}
      session={sessionWith({ create, cancel, snapshot: () => state(saved) })}
      close={close}
    />,
  );
  await screen.findByRole("dialog", { name: "The message could not be saved" });
  saved = true;
  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(create).toHaveBeenCalledOnce();
  expect(cancel).not.toHaveBeenCalled();
});

it("saves and marks unread, keeping a message saved already", async () => {
  const create = vi.fn(async () => "r2");
  const markUnreadLocal = vi.fn(async () => ({}));
  const close = vi.fn();
  const onSaved = vi.fn();
  render(
    <SaveToggle
      message={message}
      session={
        {
          reminders: { create, snapshot: () => state(false) },
          unread: { markUnreadLocal },
        } as unknown as RelaySession
      }
      close={close}
      onSaved={onSaved}
      markUnread
    />,
  );
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(onSaved).toHaveBeenCalledExactlyOnceWith("r2");
  expect(markUnreadLocal).toHaveBeenCalledExactlyOnceWith({
    kind: "message",
    channelId: "c",
    messageId: "m",
  });
  cleanup();
  const cancel = vi.fn();
  render(
    <SaveToggle
      message={message}
      session={
        {
          reminders: { cancel, snapshot: () => state(true) },
          unread: { markUnreadLocal },
        } as unknown as RelaySession
      }
      close={close}
      markUnread
    />,
  );
  await waitFor(() => expect(markUnreadLocal).toHaveBeenCalledTimes(2));
  expect(cancel).not.toHaveBeenCalled();
});

it("writes one item when the same message is saved again before the first save lands", async () => {
  let land: (id: string) => void = () => {};
  const landing = new Promise<string>((resolve) => {
    land = resolve;
  });
  const create = vi.fn(() => landing);
  const markUnreadLocal = vi.fn(async () => {});
  const session = {
    reminders: { create, snapshot: () => state(false) },
    unread: { markUnreadLocal },
  } as unknown as RelaySession;
  const close = vi.fn();
  const onSaved = vi.fn();
  // Save, then Save and mark unread from another view, while the first write
  // is still in flight.
  render(
    <SaveToggle
      message={message}
      session={session}
      close={close}
      onSaved={onSaved}
    />,
  );
  render(
    <SaveToggle
      message={message}
      session={session}
      close={close}
      onSaved={onSaved}
      markUnread
    />,
  );
  land("r1");
  await waitFor(() => expect(close).toHaveBeenCalledTimes(2));
  expect(create).toHaveBeenCalledOnce();
  expect(onSaved).toHaveBeenCalledExactlyOnceWith("r1");
  expect(markUnreadLocal).toHaveBeenCalledOnce();
});
