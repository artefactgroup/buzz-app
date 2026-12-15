// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  type EntryOutcome,
  entryOutcomes,
  type SavedCredentials,
  type StatusInvalidated,
} from "../features/host/secrets";
import { PluginCredentials } from "./PluginCredentials";

const slot = (id: string, label: string) => ({
  id,
  label,
  origins: ["https://api.example.test"],
  header: "authorization",
  scheme: "Bearer",
});
afterEach(cleanup);
const BUSY = "Saved plugin credentials are in use; try again in a moment";

const VIEWER = "a".repeat(64);

type SlotNotice = Extract<StatusInvalidated, { scope: "slot" }>;
type Target = Readonly<{ id: string; revision: string; slot: string }>;

/** Native's credential commands, and its status invalidations as the main
 * window's listeners would receive them: a Clear or Reset that ends says so,
 * as native's worker does. */
function credentials(status: SavedCredentials["status"]) {
  const listeners = new Set<(notice: StatusInvalidated) => void>();
  const emit = (notice: StatusInvalidated) => {
    for (const on of listeners) on(notice);
  };
  const native = {
    status: vi.fn(status),
    open: vi.fn(async (_: Target): Promise<EntryOutcome> => null),
    clear: vi.fn(async (target: Target) => {
      emit({ scope: "slot", viewer: VIEWER, ...target });
    }),
    reset: vi.fn(async (viewer: string) => {
      emit({ scope: "viewer", viewer });
    }),
    observeStatus: vi.fn(async (on: (notice: StatusInvalidated) => void) => {
      listeners.add(on);
      return () => listeners.delete(on);
    }),
  };
  const notify = (notice: Partial<SlotNotice> | StatusInvalidated = {}) =>
    act(async () => {
      emit({
        scope: "slot",
        viewer: VIEWER,
        id: "example.keys",
        revision: "one",
        slot: "api",
        ...notice,
      } as StatusInvalidated);
    });
  return Object.assign(native, { listeners, notify }) as typeof native &
    SavedCredentials & { listeners: typeof listeners; notify: typeof notify };
}
const row = (label: string) =>
  screen.getByText(label).closest(".buzz-preference-row") as HTMLElement;

it("shows each declared credential's state and never reports a failure as not set", async () => {
  const user = userEvent.setup();
  const answers: Record<string, () => Promise<"saved" | "missing">> = {
    api: async () => "saved",
    backup: () => Promise.reject(BUSY),
    old: async () => "missing",
  };
  const native = credentials(async ({ slot }) => {
    const answer = answers[slot];
    if (!answer) throw new Error(`Undeclared ${slot}`);
    return answer();
  });
  render(
    <PluginCredentials
      id="example.keys"
      revision="one"
      slots={[
        slot("api", "API key"),
        slot("backup", "Backup key"),
        slot("old", "Old key"),
      ]}
      viewer={VIEWER}
      credentials={native}
      onRevealed={() => {}}
    />,
  );
  expect(await within(row("API key")).findByText("Saved")).toBeVisible();
  expect(await within(row("Backup key")).findByText(BUSY)).toBeVisible();
  expect(await within(row("Old key")).findByText("Not set")).toBeVisible();
  expect(
    within(row("Backup key")).queryByRole("button", { name: /Set|Clear/ }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: "Clear Old key" })).toBeNull();

  await user.click(screen.getByRole("button", { name: "Clear API key" }));
  expect(native.clear).toHaveBeenCalledExactlyOnceWith({
    id: "example.keys",
    revision: "one",
    slot: "api",
  });
  expect(native.status).toHaveBeenCalledWith({
    id: "example.keys",
    revision: "one",
    slot: "api",
    viewer: VIEWER,
  });
  // Only a trusted click opens the form; a real browser test covers it.
  await user.click(screen.getByRole("button", { name: "Set Old key" }));
  expect(native.open).not.toHaveBeenCalled();

  answers.backup = async () => "missing";
  await user.click(
    within(row("Backup key")).getByRole("button", { name: "Try again" }),
  );
  expect(await within(row("Backup key")).findByText("Not set")).toBeVisible();
  expect(screen.queryByRole("button", { name: /Reset/ })).toBeNull();
});

it("offers Reset only for an unreadable credential, after confirming it covers this identity", async () => {
  const user = userEvent.setup();
  let state: "unreadable" | "missing" = "unreadable";
  const native = credentials(async () => state);
  render(
    <PluginCredentials
      id="example.keys"
      revision="one"
      slots={[slot("api", "API key")]}
      viewer={VIEWER}
      credentials={native}
      onRevealed={() => {}}
    />,
  );
  expect(await screen.findByText("Can’t be read")).toBeVisible();
  expect(within(row("API key")).queryByRole("button")).toBeNull();

  await user.click(
    screen.getByRole("button", { name: "Reset saved credentials" }),
  );
  const dialog = screen.getByRole("alertdialog");
  expect(dialog).toHaveTextContent(
    "this identity’s saved plugin credentials across its profiles",
  );
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(native.reset).not.toHaveBeenCalled();

  state = "missing";
  await user.click(
    screen.getByRole("button", { name: "Reset saved credentials" }),
  );
  await user.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Reset",
    }),
  );
  expect(native.reset).toHaveBeenCalledExactlyOnceWith(VIEWER);
  expect(await screen.findByText("Not set")).toBeVisible();
});

it("reads again only for its own identity, plugin revision and declared slots, never on focus", async () => {
  const native = credentials(async () => "missing");
  const view = (revision: string, ready = true) => (
    <PluginCredentials
      id="example.keys"
      revision={revision}
      slots={[slot("api", "API key")]}
      viewer={ready ? VIEWER : undefined}
      credentials={native}
      onRevealed={() => {}}
    />
  );
  const { rerender, unmount } = render(view("one"));
  expect(await screen.findByText("Not set")).toBeVisible();
  // Listening began before the first read.
  expect(native.observeStatus.mock.invocationCallOrder[0]).toBeLessThan(
    native.status.mock.invocationCallOrder[0] ?? 0,
  );
  native.status.mockClear();
  fireEvent.focus(window);
  await native.notify({ viewer: "b".repeat(64) });
  await native.notify({ id: "example.other" });
  await native.notify({ revision: "two" });
  await native.notify({ slot: "undeclared" });
  expect(native.status).not.toHaveBeenCalled();
  native.status.mockResolvedValueOnce("saved");
  await native.notify();
  expect(await screen.findByText("Saved")).toBeVisible();
  expect(native.status).toHaveBeenCalledOnce();

  // A new revision listens anew; the old pass's late answer is dropped.
  let late!: (state: "saved") => void;
  native.status.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        late = resolve;
      }),
  );
  rerender(view("two"));
  await waitFor(() =>
    expect(native.status).toHaveBeenLastCalledWith(
      expect.objectContaining({ revision: "two" }),
    ),
  );
  rerender(view("three"));
  expect(await screen.findByText("Not set")).toBeVisible();
  await act(async () => late("saved"));
  expect(screen.getByText("Not set")).toBeVisible();
  expect(native.listeners.size).toBe(1);
  // Without a ready identity nothing is read or listened for.
  native.status.mockClear();
  rerender(view("three", false));
  expect(await screen.findByText("Set up your identity first")).toBeVisible();
  expect(native.listeners.size).toBe(0);
  expect(native.status).not.toHaveBeenCalled();
  unmount();
  expect(native.listeners.size).toBe(0);
});

it("stops listening when it unmounts before listening begins, and says when it can't listen", async () => {
  const native = credentials(async () => "missing");
  let ready!: () => void;
  native.observeStatus.mockImplementationOnce(async (on) => {
    await new Promise<void>((resolve) => {
      ready = resolve;
    });
    native.listeners.add(on);
    return () => native.listeners.delete(on);
  });
  const view = (
    <PluginCredentials
      id="example.keys"
      revision="one"
      slots={[slot("api", "API key")]}
      viewer={VIEWER}
      credentials={native}
      onRevealed={() => {}}
    />
  );
  const { unmount } = render(view);
  unmount();
  await act(async () => ready());
  expect(native.listeners.size).toBe(0);
  expect(native.status).not.toHaveBeenCalled();

  // A refused listener still reads once, and says changes won't show.
  native.observeStatus.mockRejectedValueOnce("No event channel");
  render(view);
  expect(await screen.findByText("Not set")).toBeVisible();
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("No event channel");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(native.listeners.size).toBe(1);
});

it("reads one credential at a time and folds repeated notices into one more read", async () => {
  const pending: Array<{
    revision: string;
    slot: string;
    answer(state: "saved"): void;
  }> = [];
  const native = credentials(
    ({ revision, slot }) =>
      new Promise((answer) => {
        pending.push({ revision, slot, answer });
      }),
  );
  const slots = Array.from({ length: 16 }, (_, n) =>
    slot(`key${n}`, `Key ${n}`),
  );
  const view = (revision: string) => (
    <PluginCredentials
      id="example.keys"
      revision={revision}
      slots={slots}
      viewer={VIEWER}
      credentials={native}
      onRevealed={() => {}}
    />
  );
  const { rerender } = render(view("one"));
  const answerNext = async () => {
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending.shift()?.answer("saved"));
  };
  await answerNext();
  // key1 is being read: a notice for it then asks for one more read of it,
  // and repeated notices for key5 fold into its one pending read.
  await waitFor(() => expect(pending[0]?.slot).toBe("key1"));
  await native.notify({ slot: "key1" });
  for (let i = 0; i < 5; i++) await native.notify({ slot: "key5" });
  for (const _ of slots.slice(1)) await answerNext();
  await answerNext();
  expect(pending).toHaveLength(0);
  expect(screen.getAllByText("Saved")).toHaveLength(16);
  expect(native.status.mock.calls.map(([{ slot }]) => slot)).toEqual([
    ...slots.map((s) => s.id),
    "key1",
  ]);

  // Showing another revision stops the old pass's reads.
  await native.notify({ slot: "key2" });
  expect(pending.map((p) => p.revision)).toEqual(["one"]);
  rerender(view("two"));
  await act(async () => pending.shift()?.answer("saved"));
  await waitFor(() =>
    expect(pending.map((p) => [p.revision, p.slot])).toEqual([["two", "key0"]]),
  );
  expect(screen.queryByText("Saved")).toBeNull();
});

it("keeps an action's failure beside the status it reads again afterwards", async () => {
  const user = userEvent.setup();
  let state: "saved" | "missing" = "saved";
  const native = credentials(async () => state);
  const UNSURE =
    "Buzz couldn't confirm the result in time; check the credential's status";
  native.clear.mockImplementationOnce(async () => {
    throw UNSURE;
  });
  render(
    <PluginCredentials
      id="example.keys"
      revision="one"
      slots={[slot("api", "API key")]}
      viewer={VIEWER}
      credentials={native}
      entries={entryOutcomes()}
      onRevealed={() => {}}
    />,
  );
  await user.click(
    await screen.findByRole("button", { name: "Clear API key" }),
  );
  expect(
    await within(row("API key")).findByText(`${UNSURE} · Saved`),
  ).toBeVisible();
  // Its worker's later notice reads again without hiding that failure.
  state = "missing";
  await native.notify();
  expect(
    await within(row("API key")).findByText(`${UNSURE} · Not set`),
  ).toBeVisible();
  // A form's own failure shows the same way; only a trusted click opens one,
  // so the browser test covers it.
});

it("reads once for a Clear that ends, from native's notice, and itself only while it can't listen", async () => {
  const user = userEvent.setup();
  let state: "saved" | "missing" = "saved";
  const native = credentials(async () => state);
  const view = (
    <PluginCredentials
      id="example.keys"
      revision="one"
      slots={[slot("api", "API key"), slot("backup", "Backup key")]}
      viewer={VIEWER}
      credentials={native}
      entries={entryOutcomes()}
      onRevealed={() => {}}
    />
  );
  const { unmount } = render(view);
  await waitFor(() => expect(screen.getAllByText("Saved")).toHaveLength(2));
  native.status.mockClear();
  state = "missing";
  await user.click(screen.getByRole("button", { name: "Clear API key" }));
  expect(await within(row("API key")).findByText("Not set")).toBeVisible();
  expect(native.status).toHaveBeenCalledOnce();
  // A Reset's notice covers every slot of its identity.
  native.status.mockClear();
  await native.notify({ scope: "viewer", viewer: "b".repeat(64) });
  expect(native.status).not.toHaveBeenCalled();
  await native.notify({ scope: "viewer", viewer: VIEWER });
  await waitFor(() => expect(screen.getAllByText("Not set")).toHaveLength(2));
  expect(native.status).toHaveBeenCalledTimes(2);
  unmount();

  // Without a listener, it reads again itself.
  state = "saved";
  native.observeStatus.mockRejectedValueOnce("No event channel");
  render(view);
  expect(
    await within(row("API key")).findByRole("button", {
      name: "Clear API key",
    }),
  ).toBeVisible();
  native.status.mockClear();
  state = "missing";
  native.clear.mockImplementationOnce(async () => {});
  await user.click(screen.getByRole("button", { name: "Clear API key" }));
  expect(await within(row("API key")).findByText("Not set")).toBeVisible();
  expect(native.status).toHaveBeenCalledOnce();
});

it("keeps one listener when listening is tried again", async () => {
  const native = credentials(async () => "missing");
  native.observeStatus.mockRejectedValueOnce("No event channel");
  render(
    <PluginCredentials
      id="example.keys"
      revision="one"
      slots={[slot("api", "API key")]}
      viewer={VIEWER}
      credentials={native}
      entries={entryOutcomes()}
      onRevealed={() => {}}
    />,
  );
  const retry = within(
    (await screen.findByRole("alert")).parentElement as HTMLElement,
  ).getByRole("button", { name: "Try again" });
  // Pressed twice before the first try is answered: only the newest stays.
  let first!: () => void;
  native.observeStatus.mockImplementationOnce(async (on) => {
    await new Promise<void>((resolve) => {
      first = resolve;
    });
    native.listeners.add(on);
    return () => native.listeners.delete(on);
  });
  fireEvent.click(retry);
  fireEvent.click(retry);
  await waitFor(() => expect(native.listeners.size).toBe(1));
  native.status.mockClear();
  await act(async () => first());
  expect(native.status).not.toHaveBeenCalled();
  expect(native.listeners.size).toBe(1);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps a form's late failure for when Settings comes back, for its own identity and revision", async () => {
  const native = credentials(async () => "missing");
  const entries = entryOutcomes();
  const LATE =
    "Buzz couldn't confirm the result in time; check the credential's status";
  const target = {
    viewer: VIEWER,
    id: "example.keys",
    revision: "one",
    slot: "api",
  };
  const view = (revision: string) => (
    <PluginCredentials
      key={revision}
      id="example.keys"
      revision={revision}
      slots={[slot("api", "API key")]}
      viewer={VIEWER}
      credentials={native}
      entries={entries}
      onRevealed={() => {}}
    />
  );
  // Only a trusted click opens a form, so this starts one as Set does; the
  // browser test presses Set itself.
  let fail!: (reason: string) => void;
  native.open.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  const { unmount } = render(view("one"));
  expect(await screen.findByText("Not set")).toBeVisible();
  const opened = entries.open(native, target);
  unmount();
  await act(async () => {
    fail(LATE);
    await opened;
  });
  render(view("one"));
  expect(
    await within(row("API key")).findByText(`${LATE} · Not set`),
  ).toBeVisible();
  // Bringing another form forward doesn't hide it; ending one does.
  await act(() => entries.open(native, target));
  expect(within(row("API key")).getByText(`${LATE} · Not set`)).toBeVisible();
  native.open.mockResolvedValueOnce("cancelled");
  await act(() => entries.open(native, target));
  expect(screen.queryByText(LATE, { exact: false })).toBeNull();
  // Another revision never shows it, and showing one forgets the old one's.
  native.open.mockRejectedValueOnce(LATE);
  await act(() => entries.open(native, target));
  expect(screen.getByText(`${LATE} · Not set`)).toBeVisible();
  cleanup();
  render(view("two"));
  expect(await screen.findByText("Not set")).toBeVisible();
  expect(screen.queryByText(LATE, { exact: false })).toBeNull();
  expect(entries.failure(target)).toBeUndefined();
});

it("drops Reset's confirmation, failure and pending answer when the identity changes", async () => {
  const user = userEvent.setup();
  const native = credentials(async () => "unreadable");
  const OTHER = "b".repeat(64);
  let fail!: (reason: string) => void;
  native.reset.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  const view = (viewer: string | undefined) => (
    <PluginCredentials
      id="example.keys"
      revision="one"
      slots={[slot("api", "API key")]}
      viewer={viewer}
      credentials={native}
      entries={entryOutcomes()}
      onRevealed={() => {}}
    />
  );
  const { rerender } = render(view(VIEWER));
  await user.click(
    await screen.findByRole("button", { name: "Reset saved credentials" }),
  );
  await user.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Reset",
    }),
  );
  expect(native.reset).toHaveBeenCalledExactlyOnceWith(VIEWER);
  rerender(view(undefined));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.queryByRole("button", { name: /Reset/ })).toBeNull();
  rerender(view(OTHER));
  expect(await screen.findByText("Can’t be read")).toBeVisible();
  await act(async () => fail("Saved plugin credentials are unavailable"));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  const reset = screen.getByRole("button", { name: "Reset saved credentials" });
  expect(reset).toBeEnabled();
  await user.click(reset);
  native.reset.mockClear();
  await user.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Reset",
    }),
  );
  expect(native.reset).toHaveBeenCalledExactlyOnceWith(OTHER);
});
