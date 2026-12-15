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
import { npubEncode } from "nostr-tools/nip19";
import { ToastProvider } from "../shared/design-system/ui/Toast";
import {
  type BackupStatus,
  createBackupStatus,
} from "../features/identity/backup";
import { BACKUP_FAILURES } from "../features/identity/backup-failure";
import { backupOfferedFor } from "../features/identity/builderlab-account";
import type { Identity } from "../features/identity/service";
import type {
  FederatedIdentity,
  SessionSnapshot,
  SignInEnding,
} from "../features/federated-identity/service";
import { IdentitySettings } from "./IdentitySettings";
import { FOLLOW_MS, SETTLED_MS } from "./landing";
import { federatedFixture } from "../features/federated-identity/testing";

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    constructor(public onmessage: (status: unknown) => void) {}
  },
}));

const viewer = "ab".repeat(32);
async function confirmProviderSignOut(name: string) {
  await userEvent.click(await screen.findByRole("button", { name }));
  const confirmation = await screen.findByRole("alertdialog");
  await userEvent.click(
    within(confirmation).getByRole("button", { name: "Sign out" }),
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

type Send = NonNullable<Parameters<typeof createBackupStatus>[0]>;
type Progress<S = BackupStatus> = S extends unknown
  ? Omit<S, "seq" | "pass" | "builderlab">
  : never;
const at = (seq: number, progress: Progress, builderlab = true) =>
  ({
    seq,
    pass: seq,
    builderlab,
    management: {
      pubkey: viewer,
      policy: "self-managed",
      initialBackupConfirmed: false,
    },
    ...progress,
  }) as BackupStatus;

/** The real status store over a native side that answers `initial` and records its watcher. */
function backupHost(initial: BackupStatus, automatic: boolean | null = null) {
  const watchers: { onmessage: (status: BackupStatus) => void }[] = [];
  const send = vi.fn(
    async (
      command: string,
      args?: Record<string, unknown>,
    ): Promise<unknown> => {
      if (command === "nsec_backup_watch") {
        watchers.push(args?.onEvent as (typeof watchers)[number]);
        return undefined;
      }
      if (command === "nsec_backup_state") return initial;
      throw new Error(`Unexpected command: ${command}`);
    },
  );
  const store = createBackupStatus(send as Send);
  const setBackupChoice = vi.fn(async (pubkey: string, automatic: boolean) => ({
    available: true,
    pubkey,
    automatic,
  }));
  const getBackupChoice = vi.fn(async () => ({
    available: true,
    pubkey: viewer,
    automatic,
  }));
  return {
    send,
    identity: {
      exportKey: vi.fn(),
      backup: store,
      getBackupChoice,
      setBackupChoice,
    } as unknown as Identity,
    setBackupChoice,
    push: (status: BackupStatus) =>
      act(() => watchers.at(-1)?.onmessage(status)),
    /** Settles once the row's own offer check has: it started first on the same store. */
    settled: () => act(() => backupOfferedFor(store)),
  };
}

const renderBackup = (
  initial: BackupStatus,
  openBuilderlab?: () => void,
  automatic: boolean | null = null,
  builderlabIdentity?: FederatedIdentity,
) => {
  const host = backupHost(initial, automatic);
  render(
    <IdentitySettings
      viewer={viewer}
      identity={host.identity}
      openBuilderlab={openBuilderlab}
      builderlabIdentity={builderlabIdentity}
    />,
  );
  return host;
};
function accountResponse(path: string, key = viewer, backups = [key]) {
  return {
    status: 200,
    headers: {},
    body: JSON.stringify(
      path.endsWith("/nostr-identities/current")
        ? { identity: { pubkey_hex: key } }
        : { current_nostr_pubkey: key, backup_nostr_pubkeys: backups },
    ),
  };
}

function accountFixture(initial: BackupStatus) {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  const host = backupHost(initial);
  const fi = federatedFixture();
  fi.publish({ status: "signed-in", email: "a@example.com" });
  return {
    host,
    fi,
    mount: () =>
      render(
        <IdentitySettings
          viewer={viewer}
          identity={host.identity}
          builderlabIdentity={fi.service}
        />,
        { wrapper: ToastProvider },
      ),
  };
}

// The session is live, so a retry would send it again: signing in again asks
// for credentials, then retries.
it("offers Sign in again for a backup that needs a fresh authentication, then retries", async () => {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  const signIn = vi.fn(async () => ({}) as never);
  const host = backupHost(
    at(1, { status: "failed", kind: "reauthentication_required" }),
  );
  const fi = federatedFixture();
  fi.service.signIn = signIn;
  render(
    <IdentitySettings
      viewer={viewer}
      identity={host.identity}
      federatedIdentity={fi.service}
    />,
  );
  await host.settled();
  await showKeyDetails();
  expect(screen.queryByRole("button", { name: "Retry backup" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Sign in again" }));
  expect(signIn).toHaveBeenCalledExactlyOnceWith({ forceLogin: true });
  await waitFor(() =>
    expect(host.send).toHaveBeenCalledWith("nsec_backup_retry"),
  );
});

const backupRow = () => screen.queryByText("Key backup");
const description = () => screen.getByText("Back up this key to Builderlab");
async function showKeyDetails() {
  await userEvent.click(screen.getByRole("button", { name: "More options" }));
}
async function chooseKeyAction(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
) {
  await user.click(screen.getByRole("button", { name: "Private key actions" }));
  await user.click(await screen.findByRole("menuitem", { name }));
}

it.each([false, true])(
  "keeps focus after a delayed private-key reveal (moved elsewhere: %s)",
  async (moved) => {
    const h = backupHost(at(1, { status: "idle" }));
    let finish!: (key: string) => void;
    const pending = new Promise<string>((resolve) => {
      finish = resolve;
    });
    vi.mocked(h.identity.exportKey).mockReturnValue(pending);
    render(
      <>
        <IdentitySettings viewer={viewer} identity={h.identity} />
        <button type="button">Elsewhere</button>
      </>,
    );
    await h.settled();
    const user = userEvent.setup();
    await showKeyDetails();
    await chooseKeyAction(user, "Reveal private key");
    const trigger = screen.getByRole("button", { name: "Private key actions" });
    // Hold export until the menu has closed and returned focus to the masked trigger.
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    if (moved) await user.click(elsewhere);
    await act(async () => {
      finish("nsec-public-test-fixture");
      await pending;
    });
    const field = screen.getByLabelText("Private key (nsec)");
    expect(field).toHaveValue("nsec-public-test-fixture");
    expect(moved ? elsewhere : field).toHaveFocus();
  },
);

it("shows a copied Buzz ID in the badge's Copy button, and keeps a refusal's notice with the full ID", async () => {
  const writeText = vi
    .fn<(text: string) => Promise<void>>()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
  vi.spyOn(navigator, "clipboard", "get").mockReturnValue({
    writeText,
  } as unknown as Clipboard);
  render(<IdentitySettings viewer={viewer} />, { wrapper: ToastProvider });
  const copy = screen.getByRole("button", { name: "Copy Buzz ID" });
  // Only the timers: with the clock faked too, this test leaves it ahead of
  // the real one, and the tests after it fail to open their menus.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

  await act(async () => fireEvent.click(copy));
  expect(writeText).toHaveBeenCalledExactlyOnceWith(npubEncode(viewer));
  expect(copy.querySelector(".tabler-icon-check")).not.toBeNull();
  expect(copy).toHaveAccessibleName("Copy Buzz ID");
  expect(screen.getByRole("status")).toHaveTextContent(/^Copied$/);
  act(() => vi.advanceTimersByTime(1499));
  expect(copy.querySelector(".tabler-icon-check")).not.toBeNull();
  // The clock a toast mounts on has run: the status is all that says so.
  expect(screen.getAllByText(/copied/i)).toHaveLength(1);
  expect(document.querySelector("[data-sonner-toast]")).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(copy.querySelector(".tabler-icon-copy")).not.toBeNull();
  expect(screen.getByRole("status")).toBeEmptyDOMElement();

  // A refusal is the notice's to report, with the full ID to select instead.
  await act(async () => fireEvent.click(copy));
  act(() => vi.runOnlyPendingTimers());
  expect(screen.getByText("Identity wasn’t copied")).toBeVisible();
  expect(
    screen.getByText("Couldn’t copy buzz id. Select it and copy manually."),
  ).toBeVisible();
  expect(screen.getByText(npubEncode(viewer))).toBeVisible();
  expect(copy.querySelector(".tabler-icon-copy")).not.toBeNull();
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
});

it("clears a pending private-key reveal when the badge flips back", async () => {
  const h = backupHost(at(1, { status: "idle" }));
  let finish!: (key: string) => void;
  const pending = new Promise<string>((resolve) => {
    finish = resolve;
  });
  vi.mocked(h.identity.exportKey).mockReturnValue(pending);
  render(<IdentitySettings viewer={viewer} identity={h.identity} />);
  await h.settled();
  const user = userEvent.setup();
  await showKeyDetails();
  expect(h.identity.exportKey).not.toHaveBeenCalled();
  await chooseKeyAction(user, "Reveal private key");
  expect(h.identity.exportKey).toHaveBeenCalledOnce();
  await user.click(screen.getByRole("button", { name: "Back" }));
  await act(async () => {
    finish("nsec-public-test-fixture");
    await pending;
  });
  expect(screen.queryByLabelText("Private key (nsec)")).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Private key actions" }),
  ).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Remove from device" }),
  ).toBeNull();
  await showKeyDetails();
  expect(
    screen.getByRole("button", { name: "Private key actions" }),
  ).toHaveTextContent("••••••••••••••••");
  expect(h.identity.exportKey).toHaveBeenCalledOnce();
  vi.mocked(h.identity.exportKey).mockRejectedValueOnce(new Error("denied"));
  await chooseKeyAction(user, "Reveal private key");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn’t reveal your private key",
  );
  expect(screen.queryByLabelText("Private key (nsec)")).toBeNull();
});

// Methods that need their receiver, like the real service's class methods.
function bound(service: FederatedIdentity): FederatedIdentity {
  const self: FederatedIdentity = {
    apiAvailable: service.apiAvailable,
    request: service.request,
    snapshot: service.snapshot,
    subscribe: service.subscribe,
    signIn() {
      expect(this).toBe(self);
      return service.signIn();
    },
    cancelSignIn() {
      expect(this).toBe(self);
      return service.cancelSignIn();
    },
    signInLink() {
      expect(this).toBe(self);
      return service.signInLink();
    },
    signOut() {
      expect(this).toBe(self);
      return service.signOut();
    },
  };
  return self;
}

it("shows the organization account and signs out of it once", async () => {
  const h = federatedFixture();
  h.publish({ status: "signed-in", email: "a@example.com" });
  render(
    <IdentitySettings viewer={viewer} federatedIdentity={bound(h.service)} />,
    {
      wrapper: ToastProvider,
    },
  );
  const badge = screen.getByRole("region", { name: "Your Buzz ID" });
  const signIns = screen.getByRole("heading", { name: "Community sign-ins" });
  expect(
    badge.compareDocumentPosition(signIns) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(screen.getByText("a@example.com")).toBeVisible();
  await confirmProviderSignOut("Sign out of organization");
  expect(h.service.signOut).toHaveBeenCalledTimes(1);
  expect(await screen.findByRole("button", { name: "Sign in" })).toBeVisible();
});

const tenEvents: SignInEnding[] = [
  { at: "2026-01-01T07:00:00Z", reason: "signed-out", failure: null },
  {
    at: "2026-01-01T07:30:00Z",
    reason: "ended-by-server",
    failure: "reauthentication-required",
  },
  {
    at: "2026-01-02T08:00:00Z",
    reason: "not-confirmed",
    failure: "network-timeout",
  },
  // A code Settings has no sentence for keeps the label alone.
  {
    at: "2026-01-02T08:30:00Z",
    reason: "not-confirmed",
    failure: "storage-corrupt",
  },
  { at: "2026-01-03T09:00:00Z", reason: "expired", failure: null },
  {
    at: "2026-01-03T09:30:00Z",
    reason: "not-confirmed",
    failure: "clock-unavailable",
  },
  { at: "2026-01-04T10:00:00Z", reason: "already-ended", failure: null },
  {
    at: "2026-01-05T11:00:00Z",
    reason: "not-confirmed",
    failure: "storage-busy",
  },
  {
    at: "2026-01-06T12:00:00Z",
    reason: "unusable",
    failure: "dpop-refused",
  },
  { at: "2026-01-07T13:00:00Z", reason: "expired", failure: null },
];

it("lists recent sign-in events closed, after the account's actions, newest first", async () => {
  const h = federatedFixture();
  h.publish({
    status: "reauthentication-required",
    failure: "reauthentication-required",
    endings: tenEvents,
  });
  render(<IdentitySettings viewer={viewer} federatedIdentity={h.service} />, {
    wrapper: ToastProvider,
  });
  const events = screen.getByRole("group", { name: "Recent sign-in events" });
  expect(events.tagName).toBe("DETAILS");
  expect(events).not.toHaveAttribute("open");
  // Below the account's status and its recovery action, inside its article.
  const action = screen.getByRole("button", { name: "Sign in" });
  expect(events.closest("article")).toBe(action.closest("article"));
  expect(
    action.compareDocumentPosition(events) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  const summary = within(events).getByText("Recent sign-in events");
  expect(summary.tagName).toBe("SUMMARY");
  // jsdom has no keyboard activation for a summary: the browser spec
  // (sign-in-events.spec.mjs) opens it with Enter and Space.
  const user = userEvent.setup();
  await user.click(summary);
  expect(events).toHaveAttribute("open");
  // Named outright: WebKit drops the implicit role of an unstyled list.
  expect(within(events).getByRole("list")).toHaveAttribute("role", "list");
  const rows = within(events).getAllByRole("listitem");
  expect(rows.map((row) => row.textContent)).toEqual([
    expect.stringMatching(/^Sign-in expiredRecorded .+$/),
    expect.stringMatching(
      /^Saved sign-in couldn’t be usedRecorded .+The server didn’t accept this computer’s secure key\.$/,
    ),
    expect.stringMatching(
      /^Sign-in check couldn’t finishRecorded .+Secure storage was busy\.$/,
    ),
    expect.stringMatching(/^Sign-in endedRecorded .+$/),
    expect.stringMatching(
      /^Sign-in check couldn’t finishRecorded .+Buzz couldn’t read this device’s clock\.$/,
    ),
    expect.stringMatching(/^Sign-in expiredRecorded .+$/),
    expect.stringMatching(/^Sign-in check couldn’t finishRecorded [^.]+$/),
    expect.stringMatching(
      /^Sign-in check couldn’t finishRecorded .+The sign-in check took too long\.$/,
    ),
    expect.stringMatching(/^The server ended this sign-inRecorded .+$/),
    expect.stringMatching(/^Signed out on this deviceRecorded .+$/),
  ]);
  // Each time keeps its machine-readable value.
  expect(rows[0]?.querySelector("time")).toHaveAttribute(
    "dateTime",
    "2026-01-07T13:00:00Z",
  );
  await user.click(summary);
  expect(events).not.toHaveAttribute("open");
});

it("shows no sign-in history when there are no events", () => {
  const h = federatedFixture();
  h.publish({ status: "signed-in", email: "a@example.com", endings: [] });
  render(<IdentitySettings viewer={viewer} federatedIdentity={h.service} />, {
    wrapper: ToastProvider,
  });
  expect(screen.getByText("a@example.com")).toBeVisible();
  expect(screen.queryByText("Recent sign-in events")).toBeNull();
  expect(
    screen.queryByRole("group", { name: "Recent sign-in events" }),
  ).toBeNull();
});

// Each code a check can stop on has its own detail and advice beside Check
// again. Network and clock checks ran on a saved record; a storage failure
// can come before Buzz knows whether one is saved.
const SAVED = "Your sign-in is still saved on this device.";
const UNCHECKED = "Buzz couldn’t check for a saved sign-in on this device.";
it.each([
  [
    "network-unavailable",
    SAVED,
    "Buzz couldn’t complete the check with the sign-in server. Check your connection, then choose Check again.",
  ],
  [
    "network-timeout",
    SAVED,
    "The sign-in check took too long. Check your connection, then choose Check again.",
  ],
  [
    "clock-unavailable",
    SAVED,
    "Buzz couldn’t read this device’s clock. Check your device’s date and time settings, then choose Check again.",
  ],
  [
    "storage-unavailable",
    UNCHECKED,
    "Buzz couldn’t access secure storage. Check your system’s credential permissions, then choose Check again.",
  ],
  [
    "storage-busy",
    UNCHECKED,
    "Secure storage was busy. Close another Buzz instance, then choose Check again.",
  ],
])("explains a %s check beside Check again", (failure, saved, text) => {
  const h = federatedFixture();
  h.publish({ status: "unavailable", failure });
  render(<IdentitySettings viewer={viewer} federatedIdentity={h.service} />, {
    wrapper: ToastProvider,
  });
  expect(screen.getByRole("alert")).toHaveTextContent(`${saved} ${text}`);
  expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
});

// The check that couldn't finish is the newest event: its history stays
// beside Check again, though no account card is shown.
it("lists recent sign-in events beside Check again", async () => {
  const h = federatedFixture();
  h.publish({
    status: "unavailable",
    failure: "storage-busy",
    endings: tenEvents,
  });
  render(<IdentitySettings viewer={viewer} federatedIdentity={h.service} />, {
    wrapper: ToastProvider,
  });
  const check = screen.getByRole("button", { name: "Check again" });
  const events = screen.getByRole("group", { name: "Recent sign-in events" });
  expect(events).not.toHaveAttribute("open");
  expect(
    check.compareDocumentPosition(events) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  await userEvent
    .setup()
    .click(within(events).getByText("Recent sign-in events"));
  expect(within(events).getAllByRole("listitem")).toHaveLength(10);
});

it("only shows renewal and expiry within seven days, with the default caret and guarded sign-out", async () => {
  const h = federatedFixture();
  const now = Date.now();
  const expiresAt = new Date(now + 7 * 86_400_000).toISOString();
  h.publish({
    status: "signed-in",
    email: "a@example.com",
    expiresAt: new Date(now + 8 * 86_400_000).toISOString(),
  });
  render(<IdentitySettings viewer={viewer} federatedIdentity={h.service} />, {
    wrapper: ToastProvider,
  });
  expect(screen.queryByText(/^Expires at /)).toBeNull();
  expect(screen.queryByRole("button", { name: "Renew sign-in" })).toBeNull();
  act(() => h.publish({ expiresAt }));
  expect(screen.getByText(/^Expires at /)).toBeVisible();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Renew sign-in" }));
  expect(h.service.signIn).toHaveBeenCalledOnce();
  const menu = screen.getByRole("button", {
    name: "More actions for builderlab.example",
  });
  await user.click(menu);
  await user.click(await screen.findByRole("menuitem", { name: "Sign out" }));
  expect(h.service.signOut).not.toHaveBeenCalled();
  await user.click(
    within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Cancel",
    }),
  );
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Renew sign-in" })).toHaveFocus(),
  );
});

it("shows a renewal in progress with a Cancel that ends only the browser step", async () => {
  const h = federatedFixture();
  h.publish({
    status: "signed-in",
    email: "a@example.com",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  // Like native: a renewal keeps the session signed in until the browser
  // step ends, and canceling ends it without a new session.
  let finish: () => void = () => {};
  vi.mocked(h.service.signIn).mockImplementation(
    () =>
      new Promise((resolve) => {
        h.publish({ renewing: true });
        finish = () => {
          h.publish({ renewing: false });
          resolve(h.service.snapshot());
        };
      }),
  );
  vi.mocked(h.service.cancelSignIn).mockImplementation(async () => finish());
  render(<IdentitySettings viewer={viewer} federatedIdentity={h.service} />, {
    wrapper: ToastProvider,
  });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Renew sign-in" }));
  expect(
    screen.getByText("Finish in your browser", { selector: '[role="status"]' }),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Renew sign-in" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(h.service.cancelSignIn).toHaveBeenCalledOnce();
  expect(
    await screen.findByRole("button", { name: "Renew sign-in" }),
  ).toBeVisible();
  expect(screen.queryByText("Finish in your browser")).toBeNull();
  expect(screen.getByText("a@example.com")).toBeVisible();
  expect(h.service.signOut).not.toHaveBeenCalled();
});

it("keeps keyboard focus on the renewal action as Renew and Cancel swap", async () => {
  const h = federatedFixture();
  h.publish({
    status: "signed-in",
    email: "a@example.com",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  let finish: () => void = () => {};
  vi.mocked(h.service.signIn).mockImplementation(
    () =>
      new Promise((resolve) => {
        h.publish({ renewing: true });
        finish = () => {
          h.publish({ renewing: false });
          resolve(h.service.snapshot());
        };
      }),
  );
  vi.mocked(h.service.cancelSignIn).mockImplementation(async () => finish());
  render(<IdentitySettings viewer={viewer} federatedIdentity={h.service} />, {
    wrapper: ToastProvider,
  });
  const user = userEvent.setup();
  screen.getByRole("button", { name: "Renew sign-in" }).focus();
  await user.keyboard("{Enter}");
  expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  await user.keyboard("{Enter}");
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Renew sign-in" })).toHaveFocus(),
  );
});

// No click arms these: native ends the renewal on its own.
it("keeps keyboard focus on the renewal action when native ends a renewal", async () => {
  const h = federatedFixture();
  h.publish({
    status: "signed-in",
    email: "a@example.com",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    renewing: true,
  });
  render(<IdentitySettings viewer={viewer} federatedIdentity={h.service} />, {
    wrapper: ToastProvider,
  });
  screen.getByRole("button", { name: "Cancel" }).focus();
  act(() => h.publish({ renewing: false }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Renew sign-in" })).toHaveFocus(),
  );
});

// Native records a renewal only once it starts the browser step: a Cancel
// before then waits for it, then ends that step.
it("holds a Cancel chosen before native records the renewal, then ends it", async () => {
  const h = federatedFixture();
  h.publish({
    status: "signed-in",
    email: "a@example.com",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  let start: () => void = () => {};
  let finish: () => void = () => {};
  vi.mocked(h.service.signIn).mockImplementation(
    () =>
      new Promise((resolve) => {
        start = () => h.publish({ renewing: true });
        finish = () => {
          h.publish({ renewing: false });
          resolve(h.service.snapshot());
        };
      }),
  );
  vi.mocked(h.service.cancelSignIn).mockImplementation(async () => finish());
  render(<IdentitySettings viewer={viewer} federatedIdentity={h.service} />, {
    wrapper: ToastProvider,
  });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Renew sign-in" }));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(h.service.cancelSignIn).not.toHaveBeenCalled();
  act(() => start());
  await waitFor(() => expect(h.service.cancelSignIn).toHaveBeenCalledOnce());
  expect(
    await screen.findByRole("button", { name: "Renew sign-in" }),
  ).toBeVisible();
  expect(h.service.signOut).not.toHaveBeenCalled();
});

it("does not take focus back after the person moves away from Cancel", async () => {
  const h = federatedFixture();
  h.publish({
    status: "signed-in",
    email: "a@example.com",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    renewing: true,
  });
  let finish: () => void = () => {};
  vi.mocked(h.service.cancelSignIn).mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = () => {
          h.publish({ renewing: false });
          resolve();
        };
      }),
  );
  render(
    <>
      <IdentitySettings viewer={viewer} federatedIdentity={h.service} />
      <button type="button">Elsewhere</button>
    </>,
    { wrapper: ToastProvider },
  );
  const user = userEvent.setup();
  screen.getByRole("button", { name: "Cancel" }).focus();
  await user.keyboard("{Enter}");
  expect(h.service.cancelSignIn).toHaveBeenCalledOnce();
  const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
  elsewhere.focus();
  act(() => finish());
  expect(
    await screen.findByRole("button", { name: "Renew sign-in" }),
  ).toBeVisible();
  expect(elsewhere).toHaveFocus();
});

it("shows a renewal that native reports as waiting, after the page reopens", async () => {
  const h = federatedFixture();
  // Settings was left mid-renewal: only native knows it still waits.
  h.publish({
    status: "signed-in",
    email: "a@example.com",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    renewing: true,
  });
  vi.mocked(h.service.cancelSignIn).mockImplementation(async () => {
    h.publish({ renewing: false });
  });
  render(<IdentitySettings viewer={viewer} federatedIdentity={h.service} />, {
    wrapper: ToastProvider,
  });
  expect(
    screen.getByText("Finish in your browser", { selector: '[role="status"]' }),
  ).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(h.service.cancelSignIn).toHaveBeenCalledOnce();
  expect(
    await screen.findByRole("button", { name: "Renew sign-in" }),
  ).toBeVisible();
  expect(screen.getByText("a@example.com")).toBeVisible();
});

it("signs in to the organization once when signed out", async () => {
  const h = federatedFixture();
  render(
    <IdentitySettings viewer={viewer} federatedIdentity={bound(h.service)} />,
    {
      wrapper: ToastProvider,
    },
  );
  await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
  expect(h.service.signIn).toHaveBeenCalledTimes(1);
});

it("hides organization sign-in without an authority", () => {
  const h = federatedFixture();
  h.publish({ status: "unconfigured", authority: null });
  render(<IdentitySettings viewer={viewer} federatedIdentity={h.service} />, {
    wrapper: ToastProvider,
  });
  expect(screen.queryByText("Organization sign-in")).not.toBeInTheDocument();
});

it("keeps a failed organization sign-out visible when storage refuses", async () => {
  const h = federatedFixture();
  h.publish({ status: "signed-in", email: "a@example.com" });
  vi.mocked(h.service.signOut).mockImplementationOnce(async () => {
    h.publish({ status: "unavailable", failure: "storage-busy" });
    return h.service.snapshot();
  });
  render(
    <IdentitySettings viewer={viewer} federatedIdentity={bound(h.service)} />,
    {
      wrapper: ToastProvider,
    },
  );
  await confirmProviderSignOut("Sign out of organization");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Secure storage is busy",
  );
});

const builderlab = { name: "Builderlab" };

// Builderlab's page connects this key, or switches the account to it. Native
// reaches either only after consent, so the link starts no backup unasked.
it.each([
  [{ status: "waiting", reason: "not_linked" }, "not_linked"],
  [{ status: "failed", kind: "other_key_linked" }, "other_key_linked"],
] as const)(
  "links Builderlab from the %o sentence to its Settings page",
  async (progress, kind) => {
    vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
    const openBuilderlab = vi.fn();
    await renderBackup(at(1, progress), openBuilderlab).settled();
    await showKeyDetails();
    const message = BACKUP_FAILURES[kind].message.replace(/\.$/, "");
    const sentence = screen.getByText(
      (_, el) => el?.tagName === "P" && el.textContent === message,
    );
    expect(sentence.textContent).toBe(message);
    const link = within(sentence).getByRole("button", builderlab);
    expect(within(sentence).getAllByRole("button")).toEqual([link]);
    expect(screen.getByRole("button", { name: "Retry backup" })).toBeEnabled();
    await userEvent.setup().click(link);
    expect(openBuilderlab).toHaveBeenCalledOnce();
  },
);

// Consent is the row's own Sync; retrying failures need a new sign-in, and
// the rest have no fix on Builderlab's page.
it.each([
  { status: "waiting", reason: "no_consent" },
  { status: "idle" },
  { status: "running" },
  { status: "complete" },
  ...(
    [
      "signed_out",
      "busy",
      "unreachable",
      "unconfirmed",
      "storage",
      "not_offered",
      "invalid_service",
      "refused",
    ] as const
  ).map((kind) => ({ status: "failed", kind }) as const),
] as const)("names no Builderlab link for the %o status", async (progress) => {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  await renderBackup(at(1, progress), vi.fn()).settled();
  await showKeyDetails();
  const badge = screen.getByRole("region", { name: "Your Buzz ID" });
  expect(badge).toBeVisible();
  expect(within(badge).queryByRole("button", builderlab)).toBeNull();
});

// An old key that was never backed up, launched signed out of Builderlab:
// native stays idle, as it does after any launch with no session.
it("asks a key with no sign-in and no saved choice to sign in to Builderlab to back it up", async () => {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  const openBuilderlab = vi.fn();
  const fi = federatedFixture();
  fi.publish({ status: "restoring" });
  const host = renderBackup(
    at(1, { status: "idle" }),
    openBuilderlab,
    null,
    fi.service,
  );
  await host.settled();
  const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
  // A sign-in still being restored may yet start a pass.
  expect(badge.queryByText(/Backup not confirmed/)).toBeNull();
  act(() => fi.publish({ status: "signed-out" }));
  expect(await badge.findByText(/Backup not confirmed/)).toBeVisible();
  const user = userEvent.setup();
  await user.click(await badge.findByRole("button", { name: "Back up" }));
  const message =
    "This device hasn’t backed up your key. Sign in to Builderlab to back it up.";
  const sentence = await screen.findByText(
    (_, el) => el?.tagName === "P" && el.textContent === message,
  );
  expect(screen.queryByRole("button", { name: "Retry backup" })).toBeNull();
  await user.click(within(sentence).getByRole("button", builderlab));
  expect(openBuilderlab).toHaveBeenCalledOnce();
  // Signing in reaches consent, which only the person's answer gives.
  host.push(at(2, { status: "waiting", reason: "no_consent" }));
  expect(await screen.findByRole("button", sync)).toBeVisible();
  expect(host.setBackupChoice).not.toHaveBeenCalled();
});

it("doesn't offer Back up where this build offers no backup to sign in for", async () => {
  // No Builderlab URL: the card's back has nothing to show, so neither does the badge.
  const host = renderBackup(
    at(1, { status: "waiting", reason: "no_session" }),
    vi.fn(),
  );
  await host.settled();
  await waitFor(() => expect(host.identity.getBackupChoice).toHaveBeenCalled());
  const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
  expect(badge.getByRole("button", { name: "Save a copy" })).toBeVisible();
  expect(badge.queryByRole("button", { name: "Back up" })).toBeNull();
});

it("reads the saved choice again on each sign-out, never an earlier answer", async () => {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  const host = renderBackup(
    at(1, { status: "waiting", reason: "no_session" }),
    vi.fn(),
  );
  await host.settled();
  await showKeyDetails();
  const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
  expect(await badge.findByRole("button", builderlab)).toBeVisible();
  // Signed in, then out again; this time the choice can't be read.
  host.push(at(2, { status: "waiting", reason: "no_consent" }));
  vi.mocked(host.identity.getBackupChoice).mockRejectedValue(
    new Error("unavailable"),
  );
  host.push(at(3, { status: "waiting", reason: "no_session" }));
  expect(
    await badge.findByText("Sign in to Builderlab to back up your key"),
  ).toBeVisible();
  expect(badge.queryByRole("button", builderlab)).toBeNull();
});

it("never asks a key whose saved choice is no to sign in to back it up", async () => {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  const host = renderBackup(
    at(1, { status: "waiting", reason: "no_session" }),
    vi.fn(),
    false,
  );
  await host.settled();
  const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
  await waitFor(() => expect(host.identity.getBackupChoice).toHaveBeenCalled());
  expect(badge.getByRole("button", { name: "Save a copy" })).toBeVisible();
  await showKeyDetails();
  expect(badge.queryByText(/Sign in to Builderlab/)).toBeNull();
  expect(badge.queryByRole("button", builderlab)).toBeNull();
});

it("still asks an organization-managed key to sign in after a saved no", async () => {
  // Managed builds back up every key and ignore the saved choice.
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  const status = at(1, { status: "waiting", reason: "no_session" });
  const host = renderBackup(
    {
      ...status,
      management: {
        pubkey: viewer,
        policy: "organization-managed",
        initialBackupConfirmed: false,
      },
    } as BackupStatus,
    vi.fn(),
    false,
  );
  await host.settled();
  await showKeyDetails();
  const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
  expect(
    await badge.findByText(/This device hasn’t backed up your key/),
  ).toBeVisible();
  expect(badge.getByRole("button", builderlab)).toBeVisible();
});

it("names Builderlab as plain text where Settings can't open it", async () => {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  await renderBackup(
    at(1, { status: "waiting", reason: "not_linked" }),
  ).settled();
  await showKeyDetails();
  const message = BACKUP_FAILURES.not_linked.message.replace(/\.$/, "");
  const sentence = screen.getByText(
    (_, el) => el?.tagName === "P" && el.textContent === message,
  );
  expect(sentence.textContent).toBe(message);
  expect(within(sentence).queryByRole("button")).toBeNull();
});

const sync = { name: "Back up key" };
const prompt = () =>
  screen.getByRole("alertdialog", {
    name: "Back up your key?",
  });

it("while backup waits for consent, Back up key opens the backup prompt and saves its answer", async () => {
  const { host, fi, mount } = accountFixture(
    at(1, { status: "waiting", reason: "no_consent" }),
  );
  fi.request.mockRejectedValue(new Error("Account lookup failed"));
  const retry = vi.spyOn(host.identity.backup, "retry");
  mount();
  await host.settled();
  await showKeyDetails();
  const user = userEvent.setup();
  expect(description()).toBeVisible();
  const consent = screen.getByRole("button", sync);
  expect(consent.closest('[aria-label="Your Buzz ID"]')).not.toBeNull();
  expect(screen.queryByRole("button", { name: "Retry backup" })).toBeNull();
  expect(retry).not.toHaveBeenCalled();
  expect(host.setBackupChoice).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", sync));
  const open = prompt();
  // Closing saves nothing, and the surviving action takes focus back.
  await user.keyboard("{Escape}");
  await waitFor(() => expect(open).not.toBeInTheDocument());
  expect(host.setBackupChoice).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByRole("button", sync)).toHaveFocus());
  await user.click(screen.getByRole("button", sync));
  await user.click(within(prompt()).getByRole("button", sync));
  expect(host.setBackupChoice).toHaveBeenCalledExactlyOnceWith(viewer, true);
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  // The saved choice wakes the uploader, and the action goes with the wait.
  host.push(at(2, { status: "running" }));
  expect(screen.queryByRole("button", sync)).toBeNull();
});

it("a key waiting for its backup says Not backed up on the card, whose one link turns to Back up key", async () => {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  const host = renderBackup(at(1, { status: "waiting", reason: "no_consent" }));
  await host.settled();
  const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
  expect(badge.getByText(/Not backed up/)).toBeVisible();
  expect(badge.queryByText("Backed up")).toBeNull();
  const user = userEvent.setup();
  await user.click(badge.getByRole("button", { name: "Back up" }));
  expect(await screen.findByRole("button", sync)).toBeVisible();
  // A pass that backs it up retires the status for Backed up.
  host.push(at(2, { status: "complete" }));
  await waitFor(() => expect(badge.queryByText(/Not backed up/)).toBeNull());
});

// With no account signed in, a backup made from another device can't be
// ruled out, so the card says only what this device knows.
it("a key whose backup waits on a sign-in says Backup not confirmed, not Not backed up", async () => {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  const host = renderBackup(at(1, { status: "waiting", reason: "no_session" }));
  await host.settled();
  const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
  expect(badge.getByText(/Backup not confirmed/)).toBeVisible();
  expect(badge.queryByText(/Not backed up/)).toBeNull();
  expect(badge.getByRole("button", { name: "Save a copy" })).toBeVisible();
});

// Imported from a device that backed it up: no receipt here, but the
// account's read holds this key's backup.
it("a key with no receipt here that the account shows backed up says nothing about a missing backup", async () => {
  const { fi, mount } = accountFixture(
    at(1, { status: "waiting", reason: "no_consent" }),
  );
  fi.request.mockImplementation(async ({ path }) => accountResponse(path));
  mount();
  await waitFor(() =>
    expect(
      fi.request.mock.calls.filter(([{ path }]) =>
        path.endsWith("/nsec-backups/status"),
      ),
    ).toHaveLength(1),
  );
  await act(async () => {
    await Promise.allSettled(
      fi.request.mock.results.map((result) => result.value),
    );
  });
  const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
  expect(badge.queryByText(/Not backed up/)).toBeNull();
  expect(badge.queryByText(/Backup not confirmed/)).toBeNull();
});

it("closes the prompt when the consent wait settles without its answer", async () => {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  const host = renderBackup(at(1, { status: "waiting", reason: "no_consent" }));
  await host.settled();
  await showKeyDetails();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", sync));
  const open = prompt();
  // Every pass runs before admission, even one that waits for consent again.
  host.push(at(2, { status: "running" }));
  host.push(at(3, { status: "waiting", reason: "no_consent" }));
  expect(open).toBeVisible();
  // A hosted membership saved consent elsewhere, and its pass backed up.
  host.push(at(4, { status: "running" }));
  host.push(at(5, { status: "complete" }));
  await waitFor(() => expect(open).not.toBeInTheDocument());
  expect(host.setBackupChoice).not.toHaveBeenCalled();
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /^Back$/ })).toHaveFocus(),
  );
});

// Native publishes `running` before it answers, but the two reach the page
// on different channels, so either can arrive first.
it.each([
  ["after the save is answered", false],
  ["before the save is answered", true],
] as const)(
  "Consent returns focus to Back when the wait ends %s",
  async (_, waitEndsFirst) => {
    vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
    const host = renderBackup(
      at(1, { status: "waiting", reason: "no_consent" }),
    );
    await host.settled();
    await showKeyDetails();
    let answer = () => {};
    host.setBackupChoice.mockImplementationOnce(
      (pubkey, automatic) =>
        new Promise((resolve) => {
          answer = () => resolve({ available: true, pubkey, automatic });
        }),
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", sync));
    await user.click(within(prompt()).getByRole("button", sync));
    expect(host.setBackupChoice).toHaveBeenCalledExactlyOnceWith(viewer, true);
    if (waitEndsFirst) host.push(at(2, { status: "running" }));
    await act(async () => answer());
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    if (!waitEndsFirst) host.push(at(2, { status: "running" }));
    expect(screen.queryByRole("button", sync)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Retry backup" }),
    ).toHaveAttribute("aria-busy", "true");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Back$/ })).toHaveFocus(),
    );
  },
);

it("hides consent actions wherever first run would not offer backup", async () => {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  await renderBackup(
    at(1, { status: "waiting", reason: "no_consent" }, false),
  ).settled();
  await showKeyDetails();
  expect(screen.queryByRole("button", sync)).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry backup" })).toBeNull();
  cleanup();
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "");
  await renderBackup(
    at(1, { status: "waiting", reason: "no_consent" }),
  ).settled();
  await showKeyDetails();
  expect(screen.queryByRole("button", sync)).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry backup" })).toBeNull();
});

it("renders native status transitions and ignores a stale completion", async () => {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  const host = renderBackup(at(1, { status: "idle" }));
  await host.settled();
  await showKeyDetails();
  const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
  expect(badge.queryByRole("button", { name: "Retry backup" })).toBeNull();
  const states: Progress[] = [
    { status: "running" },
    { status: "waiting", reason: "no_session" },
    { status: "waiting", reason: "not_linked" },
    ...(
      ["signed_out", "busy", "unreachable", "unconfirmed", "storage"] as const
    ).map((kind) => ({ status: "failed" as const, kind })),
    { status: "complete" },
  ];
  let seq = 1;
  for (const progress of states) {
    host.push(at(++seq, progress));
    if (progress.status === "complete") {
      expect(badge.getByText(/A backup is saved/)).toBeVisible();
      expect(badge.queryByRole("button", { name: "Retry backup" })).toBeNull();
    } else if (
      // A sign-in on this page starts the next pass itself.
      progress.status === "waiting" &&
      progress.reason === "no_session"
    ) {
      expect(badge.queryByRole("button", { name: "Retry backup" })).toBeNull();
    } else {
      const retry = badge.getByRole("button", { name: "Retry backup" });
      if (progress.status === "running") {
        expect(retry).toBeDisabled();
        expect(retry).toHaveAttribute("aria-busy", "true");
      } else expect(retry).toBeEnabled();
    }
    if (progress.status === "failed" && progress.kind === "busy") {
      host.push(at(seq - 1, { status: "complete" }));
      expect(badge.getByRole("button", { name: "Retry backup" })).toBeEnabled();
    }
    expect(backupRow()).toBeNull();
  }
});

const confirmedAt = (seq: number, progress: Progress) => {
  const status = at(seq, progress);
  return {
    ...status,
    management: { ...status.management, initialBackupConfirmed: true },
  } as BackupStatus;
};

// The native receipt confirms the key at launch: a re-check that can't reach
// or sign in to Builderlab leaves it backed up.
it.each([
  { status: "idle" },
  { status: "waiting", reason: "no_session" },
  ...(
    ["unreachable", "signed_out", "busy", "storage", "not_offered"] as const
  ).map((kind) => ({ status: "failed", kind }) as const),
] as const)(
  "shows a confirmed key as backed up through a %o re-check",
  async (progress) => {
    vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
    await renderBackup(confirmedAt(1, progress)).settled();
    const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
    expect(badge.getByText("Backed up")).toBeVisible();
    expect(badge.queryByRole("button", { name: "Check backup" })).toBeNull();
    await showKeyDetails();
    expect(badge.getByText(/A backup is saved/)).toBeVisible();
    expect(badge.queryByRole("button", { name: "Retry backup" })).toBeNull();
    expect(
      badge.queryByText(/Couldn’t reach|Sign in to Builderlab/),
    ).toBeNull();
  },
);

it("shows a confirmed key as backed up when the account read fails", async () => {
  const { fi, mount } = accountFixture(confirmedAt(1, { status: "idle" }));
  fi.request.mockRejectedValue(new Error("Offline"));
  mount();
  await waitFor(() =>
    expect(
      fi.request.mock.calls.filter(([{ path }]) =>
        path.endsWith("/nsec-backups/status"),
      ),
    ).toHaveLength(1),
  );
  await act(async () => {
    await Promise.allSettled(
      fi.request.mock.results.map((result) => result.value),
    );
  });
  const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
  expect(badge.getByText("Backed up")).toBeVisible();
  await showKeyDetails();
  expect(badge.getByText(/A backup is saved/)).toBeVisible();
  expect(badge.queryByText("Backup status unknown")).toBeNull();
  expect(badge.queryByRole("button", { name: "Retry backup" })).toBeNull();
});

// Backed up K, turned automatic backup off, then linked K2 elsewhere: native
// stops at consent before it asks the account, so only Settings' own read
// sees K2.
it("withholds a receipt's Backed up while the account shows another backed-up key", async () => {
  const other = "cd".repeat(32);
  const { fi, mount } = accountFixture(
    confirmedAt(1, { status: "waiting", reason: "no_consent" }),
  );
  fi.request.mockImplementation(async ({ path }) =>
    accountResponse(path, other, [viewer, other]),
  );
  mount();
  expect(await screen.findByText("Backed-up key · Linked")).toBeVisible();
  const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
  expect(badge.queryByText("Backed up")).toBeNull();
  await showKeyDetails();
  expect(badge.queryByText(/A backup is saved/)).toBeNull();
});

// A receipt counts for any account. Backed up K with account A, turned
// automatic backup off, then signed in to B: native stops at consent before it
// asks B, and B's read finds no backup of K. The pill stays; the copy names
// this account only once it confirms the backup.
it.each([
  { linked: "cd".repeat(32), backups: [] as string[], holder: "a" },
  { linked: viewer, backups: [viewer], holder: "your" },
])(
  "says a receipt's backup is with $holder account after reading $linked",
  async ({ linked, backups, holder }) => {
    const { fi, mount } = accountFixture(
      confirmedAt(1, { status: "waiting", reason: "no_consent" }),
    );
    fi.request.mockImplementation(async ({ path }) =>
      accountResponse(path, linked, backups),
    );
    mount();
    await waitFor(() =>
      expect(
        fi.request.mock.calls.filter(([{ path }]) =>
          path.endsWith("/nsec-backups/status"),
        ),
      ).toHaveLength(1),
    );
    await act(async () => {
      await Promise.allSettled(
        fi.request.mock.results.map((result) => result.value),
      );
    });
    const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
    expect(badge.getByText("Backed up")).toBeVisible();
    await showKeyDetails();
    expect(
      badge.getByText(`A backup is saved with ${holder} Builderlab account.`, {
        exact: false,
      }),
    ).toBeVisible();
  },
);

// Another attempt gets the same answer: the copy says what to do instead.
it.each([
  [
    { status: "waiting", reason: "no_session" },
    "This device hasn’t backed up your key. Sign in to Builderlab to back it up.",
  ],
  ...(["not_offered", "invalid_service", "refused"] as const).map(
    (kind) =>
      [
        { status: "failed", kind },
        BACKUP_FAILURES[kind].message.replace(/\.$/, ""),
      ] as const,
  ),
] as const)("offers no Retry backup for %o", async (progress, copy) => {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  await renderBackup(at(1, progress)).settled();
  await showKeyDetails();
  const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
  expect(badge.getByText(copy)).toBeVisible();
  expect(badge.queryByRole("button", { name: "Retry backup" })).toBeNull();
});

/** bb-acme first, then bb-public, each with its own session. */
function twoServers() {
  const block = federatedFixture("block", "will@acme.example");
  const pub = federatedFixture("public", "will@example.com");
  block.publish({
    authority: {
      id: "bb-acme",
      identityOrigin: "https://acme.builderlab.xyz",
      apiBasePath: "/api/goose/",
      signIn: "at-launch",
      organization: "Acme",
      communityHosts: ["buzz.acme.builderlab.xyz"],
    },
  });
  pub.publish({
    authority: {
      id: "bb-public",
      identityOrigin: "https://app.builderlab.xyz",
      apiBasePath: "/api/goose/",
      signIn: "on-demand",
      organization: null,
      communityHosts: ["*.communities.buzz.xyz", "communities.buzz.xyz"],
    },
  });
  const root: FederatedIdentity = {
    ...block.service,
    forServer: (id) => (id === "bb-acme" ? block.service : pub.service),
  };
  const servers = async () => [
    block.service.snapshot(),
    pub.service.snapshot(),
  ];
  return { block, pub, root, servers };
}
const memberships = [
  { id: "wss://buzz.acme.builderlab.xyz", name: "Acme" },
  { id: "wss://will.communities.buzz.xyz", name: "will" },
  { id: "wss://kalvin.communities.buzz.xyz", name: "kalvin" },
  { id: "wss://buzz.homelab.example", name: "homelab" },
];

// A listed row has no error popup to take focus: Renew gets it back when a
// renewal fails on its own.
it("keeps keyboard focus on a listed server's Renew when its renewal fails", async () => {
  const { block, root, servers } = twoServers();
  block.publish({
    status: "signed-in",
    email: "will@acme.example",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  let fail: () => void = () => {};
  vi.mocked(block.service.signIn).mockImplementation(
    () =>
      new Promise((_, reject) => {
        fail = () => reject(new Error("refused"));
      }),
  );
  const listed = vi.fn(servers);
  render(
    <IdentitySettings
      viewer={viewer}
      federatedIdentity={root}
      servers={listed}
    />,
    { wrapper: ToastProvider },
  );
  await waitFor(() => expect(listed).toHaveBeenCalledOnce());
  await act(async () => {
    await listed.mock.results[0]?.value;
  });
  const card = screen.getByRole("article", {
    name: "Acme (acme.builderlab.xyz)",
  });
  within(card).getByRole("button", { name: "Renew sign-in" }).focus();
  await userEvent.keyboard("{Enter}");
  expect(within(card).getByRole("button", { name: "Cancel" })).toHaveFocus();
  await act(async () => fail());
  expect(await within(card).findByRole("alert")).toBeVisible();
  expect(
    within(card).getByRole("button", { name: "Renew sign-in" }),
  ).toHaveFocus();
});

it("lists each signed-in server and signs out of one without touching the other", async () => {
  const { block, pub, root, servers } = twoServers();
  block.publish({ status: "signed-in", email: "will@acme.example" });
  pub.publish({ status: "signed-in", email: "will@example.com" });
  render(
    <IdentitySettings
      viewer={viewer}
      federatedIdentity={root}
      memberships={memberships}
      servers={servers}
    />,
    { wrapper: ToastProvider },
  );
  await waitFor(() =>
    expect(screen.getByText("Acme (acme.builderlab.xyz)")).toBeVisible(),
  );
  expect(screen.getByText("app.builderlab.xyz")).toBeVisible();
  expect(screen.getByRole("img", { name: "Acme" })).toBeVisible();
  expect(screen.getByRole("img", { name: "will" })).toBeVisible();
  expect(screen.getByRole("img", { name: "kalvin" })).toBeVisible();
  // A self-hosted relay has no sign-in server.
  expect(screen.queryByText(/homelab/)).not.toBeInTheDocument();
  await confirmProviderSignOut("Sign out of app.builderlab.xyz");
  expect(pub.service.signOut).toHaveBeenCalledOnce();
  expect(block.service.signOut).not.toHaveBeenCalled();
  expect(block.service.snapshot().status).toBe("signed-in");
  expect(
    within(
      screen.getByRole("article", { name: "app.builderlab.xyz" }),
    ).getByText("Not signed in"),
  ).toBeVisible();
  expect(screen.getByText("Acme (acme.builderlab.xyz)")).toBeVisible();
});

// A covered community that doesn't require NIP-FI is reached with the key
// alone, whatever this session does.
it("names as using a server only the communities that require its sign-in", async () => {
  const { block, pub, root, servers } = twoServers();
  pub.publish({ status: "signed-in", email: "will@example.com" });
  const communityRequiresSignIn = vi.fn(
    async (relay: string) => relay === "https://kalvin.communities.buzz.xyz",
  );
  const publicSession = { ...pub.service, communityRequiresSignIn };
  render(
    <IdentitySettings
      viewer={viewer}
      federatedIdentity={{
        ...root,
        forServer: (id) => (id === "bb-acme" ? block.service : publicSession),
      }}
      memberships={memberships}
      servers={servers}
    />,
    { wrapper: ToastProvider },
  );
  expect(await screen.findByRole("img", { name: "kalvin" })).toBeVisible();
  await waitFor(() =>
    expect(screen.queryByRole("img", { name: "will" })).toBeNull(),
  );
  expect(screen.getByRole("img", { name: "kalvin" })).toBeVisible();
  expect(communityRequiresSignIn.mock.calls.map(([relay]) => relay)).toEqual([
    "https://will.communities.buzz.xyz",
    "https://kalvin.communities.buzz.xyz",
  ]);
});

it("keeps the first server's sign-in row when no server is signed in", async () => {
  const { root, servers } = twoServers();
  render(
    <IdentitySettings
      viewer={viewer}
      federatedIdentity={root}
      servers={servers}
    />,
    { wrapper: ToastProvider },
  );
  await waitFor(() => {
    const account = within(
      screen.getByRole("article", { name: "Acme (acme.builderlab.xyz)" }),
    );
    expect(account.getByText("Not signed in")).toBeVisible();
    expect(account.getByRole("button", { name: "Sign in" })).toBeVisible();
  });
});

it("keeps the first server's sign-in row, named, beside a signed-in server", async () => {
  const { block, pub, root, servers } = twoServers();
  block.publish({
    status: "reauthentication-required",
    failure: "reauthentication-required",
  });
  pub.publish({ status: "signed-in", email: "will@example.com" });
  render(
    <IdentitySettings
      viewer={viewer}
      federatedIdentity={root}
      memberships={memberships}
      servers={servers}
    />,
    { wrapper: ToastProvider },
  );
  await waitFor(() =>
    expect(screen.getByText("Acme (acme.builderlab.xyz)")).toBeVisible(),
  );
  expect(screen.getByText("Needs attention")).toBeVisible();
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Your sign-in has expired. Sign in again to continue.",
  );
  expect(
    screen.getByRole("button", { name: "Sign out of app.builderlab.xyz" }),
  ).toBeVisible();
  expect(
    screen.getAllByRole("heading", { name: "Community sign-ins" }),
  ).toHaveLength(1);
  await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
  expect(block.service.signIn).toHaveBeenCalledOnce();
  expect(pub.service.signIn).not.toHaveBeenCalled();
  expect(pub.service.signOut).not.toHaveBeenCalled();
});

it("names the first server's failed restore beside a signed-in server, without controls", async () => {
  const { block, pub, root, servers } = twoServers();
  block.publish({ status: "unavailable", failure: "storage-denied" });
  pub.publish({ status: "signed-in", email: "will@example.com" });
  render(
    <IdentitySettings
      viewer={viewer}
      federatedIdentity={root}
      memberships={memberships}
      servers={servers}
    />,
    { wrapper: ToastProvider },
  );
  await waitFor(() =>
    expect(screen.getByText("Acme (acme.builderlab.xyz)")).toBeVisible(),
  );
  expect(screen.getByRole("alert")).toHaveTextContent(
    /^Sign-in could not access secure storage\./,
  );
  expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

it.each([false, true])(
  "keeps Community sign-ins focused and in view as the server list loads and a session ends, until the user scrolls (scrolled: %s)",
  async (scrolled) => {
    const { block, root } = twoServers();
    block.publish({ status: "signed-in", email: "will@acme.example" });
    let list!: (servers: readonly SessionSnapshot[]) => void;
    const servers = () =>
      new Promise<readonly SessionSnapshot[]>((resolve) => {
        list = resolve;
      });
    // Settings' scrollport. The landing stops 48px down.
    const port = document.body.appendChild(document.createElement("div"));
    port.style.overflowY = "auto";
    let top = 0;
    Object.defineProperty(port, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (value: number) => {
        top = value;
      },
    });
    const scrollIntoView = vi.fn(() => {
      top = 48;
    });
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    const heading = () =>
      screen.getByRole("heading", { name: "Community sign-ins" });
    try {
      render(
        <IdentitySettings
          viewer={viewer}
          federatedIdentity={root}
          memberships={memberships}
          servers={servers}
          landing="visit"
        />,
        {
          container: port.appendChild(document.createElement("div")),
          wrapper: ToastProvider,
        },
      );
      const first = heading();
      expect(first).toHaveFocus();
      expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
      // Instant, so the place it reads back afterwards is where it stopped.
      expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({
        block: "start",
        behavior: "instant",
      });
      expect(scrollIntoView.mock.contexts[0]).toBe(first);
      expect(top).toBe(48);
      expect(
        screen.getByRole("button", { name: "Sign out of organization" }),
      ).toBeVisible();
      // The user pages up from the heading, which scrolls the port.
      if (scrolled) {
        fireEvent.keyDown(first, { key: "PageUp" });
        port.scrollTop = 20;
      }
      // The listed servers load below the heading, which stays and keeps
      // the landing's focus.
      await act(async () => list([block.service.snapshot()]));
      expect(heading()).toBe(first);
      expect(first).toHaveFocus();
      // The server's session ending in the background changes the list
      // below it, not the heading.
      act(() => {
        block.publish({ status: "signed-out", email: null });
      });
      expect(screen.getByText("Not signed in")).toBeVisible();
      expect(heading()).toBe(first);
      expect(first).toHaveFocus();
      // Nothing moved the heading, so the landing never scrolls again; a user
      // who scrolled keeps their place.
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(top).toBe(scrolled ? 20 : 48);
      // Once the user moves on, focus stays where it went.
      await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
      expect(
        await screen.findByRole("button", {
          name: "Sign out of acme.builderlab.xyz",
        }),
      ).toBeVisible();
      expect(first).not.toHaveFocus();
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
    } finally {
      focus.mockRestore();
      Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
      cleanup();
      port.remove();
    }
  },
);

/** Settings' scrollport as a real-browser probe measured it: 649px tall, with
 * the Community sign-ins heading 646px into 743px of content and its
 * section the rest. Landing scrolls as near the heading's top as the content
 * allows. Change `layout` as loading would; the landing notices it only on
 * `resize` or `scroll`. */
const SECTION = '[aria-labelledby="community-sign-ins-title"]';
const signInHeading = () =>
  screen.getByRole("heading", { name: "Community sign-ins" });
function probedScrollport() {
  const port = document.body.appendChild(document.createElement("div"));
  port.style.overflowY = "auto";
  const layout = { top: 0, height: 743 };
  Object.defineProperties(port, {
    scrollTop: {
      configurable: true,
      get: () => layout.top,
      set: (top: number) => {
        layout.top = top;
      },
    },
    scrollHeight: { configurable: true, get: () => layout.height },
    clientHeight: { configurable: true, get: () => 649 },
  });
  const box = (top: number, height: number) =>
    ({
      x: 0,
      y: top,
      top,
      bottom: top + height,
      left: 0,
      right: 0,
      width: 0,
      height,
      toJSON() {},
    }) as DOMRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      if (this.id === "community-sign-ins-title")
        return box(646 - layout.top, 24);
      if (this.getAttribute("aria-labelledby") === "community-sign-ins-title")
        return box(646 - layout.top, layout.height - 646);
      return box(0, 0);
    },
  );
  const scrollIntoView = vi.fn(() => {
    layout.top = Math.min(646, layout.height - 649);
  });
  HTMLElement.prototype.scrollIntoView = scrollIntoView;
  /** Each live observer, with what it observes. */
  const observers = new Map<
    object,
    { callback: ResizeObserverCallback; nodes: Set<Element> }
  >();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        observers.set(this, { callback, nodes: new Set() });
      }
      observe(node: Element) {
        observers.get(this)?.nodes.add(node);
      }
      unobserve(node: Element) {
        observers.get(this)?.nodes.delete(node);
      }
      disconnect() {
        observers.delete(this);
      }
    },
  );
  return {
    port,
    layout,
    scrollIntoView,
    /** Whether the whole section shows, its bottom at or above the port's. */
    shown: () => layout.height - layout.top <= 649,
    /** Live observers of the section: the landing's; the badge has its own. */
    observing: () => {
      const section = port.querySelector(SECTION);
      return [...observers.values()].filter(
        ({ nodes }) => !!section && nodes.has(section),
      ).length;
    },
    /** The section changed height, and with it every content-sized ancestor
     * below the port: what observes any of them hears of it. */
    resize: () =>
      act(() => {
        const section = port.querySelector(SECTION);
        for (const [observer, { callback, nodes }] of [...observers])
          if (
            section &&
            [...nodes].some(
              (node) =>
                node !== port && port.contains(node) && node.contains(section),
            )
          )
            callback([], observer as ResizeObserver);
      }),
    scroll: () =>
      act(() => {
        port.dispatchEvent(new Event("scroll"));
      }),
    restore() {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
      vi.unstubAllGlobals();
      cleanup();
      port.remove();
    },
  };
}

function landedSignIn(servers: () => Promise<readonly SessionSnapshot[]>) {
  const { block, root } = twoServers();
  block.publish({ status: "signed-in", email: "will@acme.example" });
  const scroll = probedScrollport();
  const container = scroll.port.appendChild(document.createElement("div"));
  render(
    <IdentitySettings
      viewer={viewer}
      federatedIdentity={root}
      memberships={memberships}
      servers={servers}
      landing="visit"
    />,
    { container, wrapper: ToastProvider },
  );
  return { block, scroll };
}

it.each([
  ["a clamp it notices resizing", 48, "resize"],
  ["a clamp it notices scrolling", 48, "scroll"],
  ["the section growing below the heading", 94, "resize"],
] as const)(
  "follows the layout after landing Community sign-ins, with no replacement, and lands again after %s",
  async (_, top, notice) => {
    const { scroll } = landedSignIn(() => new Promise(() => {}));
    try {
      expect(scroll.layout.top).toBe(94);
      expect(scroll.shown()).toBe(true);
      scroll.layout.height = 776;
      scroll.layout.top = top;
      expect(scroll.shown()).toBe(false);
      await scroll[notice]();
      expect(scroll.scrollIntoView).toHaveBeenCalledTimes(2);
      expect(scroll.layout.top).toBe(127);
      expect(scroll.shown()).toBe(true);
      expect(signInHeading()).toHaveFocus();
      // Where the landing put it, another notice leaves it.
      await scroll.resize();
      await scroll.scroll();
      expect(scroll.scrollIntoView).toHaveBeenCalledTimes(2);
    } finally {
      scroll.restore();
    }
  },
);

it("lands Community sign-ins no more once the user scrolls, though a replacement takes the focus back", async () => {
  let list!: (servers: readonly SessionSnapshot[]) => void;
  const { block, scroll } = landedSignIn(
    () =>
      new Promise((resolve) => {
        list = resolve;
      }),
  );
  try {
    expect(scroll.layout.top).toBe(94);
    fireEvent.wheel(scroll.port, { deltaY: -46 });
    scroll.layout.top = 48;
    scroll.layout.height = 776;
    await scroll.resize();
    await scroll.scroll();
    await act(async () => list([block.service.snapshot()]));
    expect(signInHeading()).toHaveFocus();
    await scroll.resize();
    expect(scroll.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scroll.layout.top).toBe(48);
  } finally {
    scroll.restore();
  }
});

it("lands Community sign-ins in full through the probed journey: a clamp to the end, then growth", async () => {
  const { scroll } = landedSignIn(() => new Promise(() => {}));
  try {
    expect(scroll.layout.top).toBe(94);
    // The content shrinks to 697px, clamping scrollTop to its end.
    scroll.layout.height = 697;
    scroll.layout.top = 48;
    await scroll.scroll();
    expect(scroll.layout.top).toBe(48);
    expect(scroll.shown()).toBe(true);
    // Then it grows to 776px, the heading where the clamp left it.
    scroll.layout.height = 776;
    await scroll.resize();
    expect(scroll.layout.top).toBe(127);
    expect(scroll.shown()).toBe(true);
    expect(signInHeading()).toHaveFocus();
  } finally {
    scroll.restore();
  }
});

it("follows the layout no more once focus moves on from Community sign-ins", async () => {
  const { scroll } = landedSignIn(() => new Promise(() => {}));
  try {
    expect(scroll.observing()).toBe(1);
    const signOut = screen.getByRole("button", {
      name: "Sign out of organization",
    });
    await act(async () => signOut.focus());
    expect(scroll.observing()).toBe(0);
    scroll.layout.height = 776;
    scroll.layout.top = 48;
    await scroll.resize();
    await scroll.scroll();
    expect(scroll.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(signOut).toHaveFocus();
  } finally {
    scroll.restore();
  }
});

it("follows the layout until it holds still for SETTLED_MS, then lands Community sign-ins no more", async () => {
  vi.useFakeTimers();
  const { scroll } = landedSignIn(() => new Promise(() => {}));
  try {
    act(() => vi.advanceTimersByTime(SETTLED_MS - 1));
    expect(scroll.observing()).toBe(1);
    act(() => vi.advanceTimersByTime(1));
    expect(scroll.observing()).toBe(0);
    scroll.layout.height = 776;
    await scroll.resize();
    await scroll.scroll();
    expect(scroll.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scroll.layout.top).toBe(94);
    expect(signInHeading()).toHaveFocus();
  } finally {
    scroll.restore();
    vi.useRealTimers();
  }
});

it("follows a layout that never holds still for FOLLOW_MS at most", async () => {
  vi.useFakeTimers();
  const { scroll } = landedSignIn(() => new Promise(() => {}));
  // Grows or shrinks the content, clamping scrollTop to it, and notices.
  const change = async () => {
    scroll.layout.height = scroll.layout.height === 743 ? 776 : 743;
    scroll.layout.top = Math.min(scroll.layout.top, scroll.layout.height - 649);
    await scroll.resize();
  };
  try {
    // Each change lands again and restarts the wait for the layout to settle.
    let elapsed = 0;
    let lands = 1;
    while (elapsed + SETTLED_MS - 1 < FOLLOW_MS) {
      act(() => vi.advanceTimersByTime(SETTLED_MS - 1));
      elapsed += SETTLED_MS - 1;
      await change();
      expect(scroll.scrollIntoView).toHaveBeenCalledTimes(++lands);
      expect(scroll.shown()).toBe(true);
    }
    expect(lands).toBeGreaterThan(2);
    act(() => vi.advanceTimersByTime(FOLLOW_MS - elapsed));
    expect(scroll.observing()).toBe(0);
    await change();
    expect(scroll.scrollIntoView).toHaveBeenCalledTimes(lands);
    expect(signInHeading()).toHaveFocus();
  } finally {
    scroll.restore();
    vi.useRealTimers();
  }
});

it("keeps a per-server sign-out that native couldn't finish visible, named, with Try again", async () => {
  const { block, pub, root, servers } = twoServers();
  block.publish({ status: "signed-in", email: "will@acme.example" });
  pub.publish({ status: "signed-in", email: "will@example.com" });
  // Native resolves a storage failure as an unavailable snapshot.
  vi.mocked(pub.service.signOut).mockImplementation(async () => {
    pub.publish({
      status: "unavailable",
      failure: "storage-denied",
      cleanup: true,
    });
    return pub.service.snapshot();
  });
  render(
    <IdentitySettings
      viewer={viewer}
      federatedIdentity={root}
      memberships={memberships}
      servers={servers}
    />,
    { wrapper: ToastProvider },
  );
  const user = userEvent.setup();
  await confirmProviderSignOut("Sign out of app.builderlab.xyz");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn’t sign out of app.builderlab.xyz. Sign-in could not access secure storage.",
  );
  // Its row is gone, the other server's stays.
  expect(screen.getByText("Acme (acme.builderlab.xyz)")).toBeVisible();
  expect(block.service.snapshot().status).toBe("signed-in");
  vi.mocked(pub.service.signOut).mockImplementation(async () => {
    pub.publish({ status: "signed-out", failure: null, cleanup: false });
    return pub.service.snapshot();
  });
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(pub.service.signOut).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(block.service.signOut).not.toHaveBeenCalled();
});

it("keeps a server's recent sign-in events beside its unfinished sign-out", async () => {
  const { block, pub, root, servers } = twoServers();
  block.publish({ status: "signed-in", email: "will@acme.example" });
  pub.publish({ status: "signed-in", email: "will@example.com" });
  const endings = [
    { at: "2026-01-06T12:00:00Z", reason: "expired", failure: null },
  ] as const;
  vi.mocked(pub.service.signOut).mockImplementation(async () => {
    pub.publish({
      status: "unavailable",
      failure: "storage-denied",
      cleanup: true,
      endings: [...endings],
    });
    return pub.service.snapshot();
  });
  render(
    <IdentitySettings
      viewer={viewer}
      federatedIdentity={root}
      memberships={memberships}
      servers={servers}
    />,
    { wrapper: ToastProvider },
  );
  await confirmProviderSignOut("Sign out of app.builderlab.xyz");
  const alert = await screen.findByRole("alert");
  // Its card is gone; its events stay, after Try again.
  const events = screen.getByRole("group", { name: "Recent sign-in events" });
  const retry = screen.getByRole("button", { name: "Try again" });
  expect(events.parentElement).toBe(alert.parentElement);
  expect(
    retry.compareDocumentPosition(events) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  await userEvent
    .setup()
    .click(within(events).getByText("Recent sign-in events"));
  expect(within(events).getAllByRole("listitem")).toHaveLength(1);
  // The server still signed in keeps its own card, and lists none here.
  expect(
    screen.getAllByRole("group", { name: "Recent sign-in events" }),
  ).toHaveLength(1);
});

it("restores an unfinished per-server sign-out's Try again when Settings opens again", async () => {
  const { block, pub, root, servers } = twoServers();
  block.publish({ status: "signed-in", email: "will@acme.example" });
  pub.publish({ status: "signed-in", email: "will@example.com" });
  vi.mocked(pub.service.signOut).mockImplementation(async () => {
    pub.publish({
      status: "unavailable",
      failure: "storage-denied",
      cleanup: true,
    });
    return pub.service.snapshot();
  });
  const settings = () => (
    <IdentitySettings
      viewer={viewer}
      federatedIdentity={root}
      memberships={memberships}
      servers={servers}
    />
  );
  const first = render(settings(), { wrapper: ToastProvider });
  const user = userEvent.setup();
  await confirmProviderSignOut("Sign out of app.builderlab.xyz");
  expect(await screen.findByRole("alert")).toBeVisible();
  // Closing Settings and opening it again, as a reload does.
  first.unmount();
  render(settings(), { wrapper: ToastProvider });
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn’t sign out of app.builderlab.xyz. Sign-in could not access secure storage.",
  );
  expect(screen.getByText("Acme (acme.builderlab.xyz)")).toBeVisible();
  vi.mocked(pub.service.signOut).mockImplementation(async () => {
    pub.publish({ status: "signed-out", failure: null, cleanup: false });
    return pub.service.snapshot();
  });
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(pub.service.signOut).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
});

// A failed restore keeps a stored session that may still be valid.
it("offers no sign-out retry for a server whose restore failed", async () => {
  const { block, pub, root, servers } = twoServers();
  block.publish({ status: "signed-in", email: "will@acme.example" });
  pub.publish({ status: "unavailable", failure: "network-unavailable" });
  render(
    <IdentitySettings
      viewer={viewer}
      federatedIdentity={root}
      memberships={memberships}
      servers={servers}
    />,
    { wrapper: ToastProvider },
  );
  await waitFor(() =>
    expect(screen.getByText("Acme (acme.builderlab.xyz)")).toBeVisible(),
  );
  expect(screen.queryByText(/Couldn’t sign out/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(pub.service.signOut).not.toHaveBeenCalled();
  // Only a check of the stored session, which a restore that works answers.
  const row = screen.getByRole("article", {
    name: "app.builderlab.xyz",
  });
  vi.mocked(pub.service.recheck).mockImplementation(async () =>
    pub.publish({ status: "signed-in", failure: null }),
  );
  await userEvent.click(
    within(row).getByRole("button", { name: "Check again" }),
  );
  expect(pub.service.recheck).toHaveBeenCalledOnce();
  expect(
    await within(row).findByRole("button", {
      name: "Sign out of app.builderlab.xyz",
    }),
  ).toBeVisible();
  expect(pub.service.signIn).not.toHaveBeenCalled();
  expect(pub.service.signOut).not.toHaveBeenCalled();
});

it("shows the first server's failed restore as its own recovery text", async () => {
  const { block, root, servers } = twoServers();
  block.publish({ status: "unavailable", failure: "network-unavailable" });
  const listed = vi.fn(servers);
  render(
    <IdentitySettings
      viewer={viewer}
      federatedIdentity={root}
      servers={listed}
    />,
    { wrapper: ToastProvider },
  );
  // Settings reads each server's session only once the list arrives.
  await waitFor(() => expect(listed).toHaveBeenCalledOnce());
  await act(async () => {
    await listed.mock.results[0]?.value;
  });
  expect(screen.getByRole("alert")).toHaveTextContent(
    /^Your sign-in is still saved on this device\. Buzz couldn’t complete the check with the sign-in server\. Check your connection, then choose Check again\.$/,
  );
  // Neither a sign-out retry nor a sign-in while the record is unchecked:
  // only a check that retries the restore and keeps the record.
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  const card = screen.getByRole("article", {
    name: "Acme (acme.builderlab.xyz)",
  });
  expect(within(card).queryByRole("button", { name: "Sign in" })).toBeNull();
  vi.mocked(block.service.recheck).mockImplementation(async () =>
    block.publish({ status: "unavailable", failure: "network-unavailable" }),
  );
  await userEvent.click(
    within(card).getByRole("button", { name: "Check again" }),
  );
  expect(block.service.recheck).toHaveBeenCalledOnce();
  // A check that fails again keeps its recovery text and its button.
  expect(await screen.findByRole("alert")).toHaveTextContent(
    /^Your sign-in is still saved on this device\. Buzz couldn’t complete the check with the sign-in server\. Check your connection, then choose Check again\.$/,
  );
  expect(
    within(card).getByRole("button", { name: "Check again" }),
  ).toBeVisible();
  expect(block.service.signIn).not.toHaveBeenCalled();
  expect(block.service.signOut).not.toHaveBeenCalled();
});

it("shows only the account's linked backed-up key when it differs from this device, read-only", async () => {
  const other = "cd".repeat(32);
  const { fi, mount } = accountFixture(
    at(1, { status: "failed", kind: "other_key_linked" }),
  );
  fi.request.mockImplementation(async ({ path }) =>
    accountResponse(path, other, [viewer, other]),
  );
  mount();
  expect(await screen.findByText("Backed-up key · Linked")).toBeVisible();
  expect(screen.getByText(npubEncode(other))).toBeVisible();
  expect(screen.queryByText(npubEncode(viewer))).toBeNull();
  expect(screen.queryByText(/Last active|Checking activity/)).toBeNull();
  expect(screen.queryByRole("radio")).toBeNull();
  // Reads only: nothing that could unlink a key.
  expect(
    fi.request.mock.calls.every(([{ path }]) =>
      /\/(?:nostr-identities\/current|nsec-backups\/status)$/.test(path),
    ),
  ).toBe(true);
});

it("rechecks the account after backup completes without adding a duplicate same-key row", async () => {
  const { host, fi, mount } = accountFixture(at(1, { status: "running" }));
  let backups: string[] = [];
  fi.request.mockImplementation(async ({ path }) =>
    accountResponse(path, viewer, backups),
  );
  mount();
  await waitFor(() =>
    expect(
      fi.request.mock.calls.filter(([{ path }]) =>
        path.endsWith("/nsec-backups/status"),
      ),
    ).toHaveLength(1),
  );
  await act(async () => {});
  expect(screen.queryByText(/^Backed-up key/)).toBeNull();
  backups = [viewer];
  host.push(at(2, { status: "complete" }));
  await waitFor(() =>
    expect(
      fi.request.mock.calls.filter(([{ path }]) =>
        path.endsWith("/nsec-backups/status"),
      ),
    ).toHaveLength(2),
  );
  await act(async () => {
    await Promise.allSettled(
      fi.request.mock.results.map((result) => result.value),
    );
  });
  expect(screen.queryByText(/^Backed-up key/)).toBeNull();
  expect(backupRow()).toBeNull();
});

it.each(["success", "failure"] as const)(
  "retries an account lookup through the card with %s while blocking duplicate starts",
  async (outcome) => {
    const { host, fi, mount } = accountFixture(at(1, { status: "idle" }));
    const retry = vi.spyOn(host.identity.backup, "retry").mockResolvedValue(2);
    let retrying = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fi.request.mockImplementation(async ({ path }) => {
      if (!retrying) throw new Error("Initial account lookup failed");
      await gate;
      if (outcome === "failure") throw new Error("Still offline");
      return accountResponse(path);
    });
    mount();
    await userEvent.click(
      await screen.findByRole("button", { name: "Check backup" }),
    );
    const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
    expect(badge.getByText("Backup status unknown")).toBeVisible();
    expect(
      badge.getByText("This key is stored securely on this device."),
    ).toBeVisible();
    expect(badge.queryByText(/A backup is saved/)).toBeNull();
    expect(screen.queryByText(/Couldn’t check your backup/)).toBeNull();
    retrying = true;
    const action = badge.getByRole("button", { name: "Retry backup" });
    try {
      await userEvent.click(action);
      await waitFor(() =>
        expect(
          fi.request.mock.calls.filter(([{ path }]) =>
            path.endsWith("/nsec-backups/status"),
          ),
        ).toHaveLength(2),
      );
      expect(action).toBeDisabled();
      expect(action).toHaveAttribute("aria-busy", "true");
      expect(badge.getByRole("button", { name: /^Back$/ })).toHaveFocus();
      await userEvent.click(action);
      expect(retry).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => release());
    }
    if (outcome === "success") {
      await waitFor(() =>
        expect(badge.queryByText("Backup status unknown")).toBeNull(),
      );
      expect(badge.queryByRole("button", { name: "Retry backup" })).toBeNull();
    } else {
      await waitFor(() => expect(action).toBeEnabled());
      expect(badge.getByText("Backup status unknown")).toBeVisible();
      expect(badge.queryByText(/A backup is saved/)).toBeNull();
    }
    expect(screen.queryByText(/^Backed-up key/)).toBeNull();
    expect(backupRow()).toBeNull();
  },
);

it("discards a failed account lookup after the session changes", async () => {
  const { fi, mount } = accountFixture(at(1, { status: "complete" }));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  fi.request.mockImplementation(async () => {
    await gate;
    throw new Error("Retired lookup failed");
  });
  mount();
  await waitFor(() =>
    expect(
      fi.request.mock.calls.filter(([{ path }]) =>
        path.endsWith("/nsec-backups/status"),
      ),
    ).toHaveLength(1),
  );
  act(() => fi.publish({ status: "signed-out", revision: "retired" }));
  await act(async () => {
    release();
    await Promise.allSettled(
      fi.request.mock.results.map((result) => result.value),
    );
  });
  await showKeyDetails();
  expect(screen.queryByText("Backup status unknown")).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry backup" })).toBeNull();
});

it("keeps guarded removal available while key management is unknown", async () => {
  const { management: _, ...unknown } = at(1, { status: "idle" });
  const h = renderBackup(unknown);
  h.identity.wipeRefusal = vi.fn(async () => null);
  h.identity.signOut = vi.fn(async () => {});
  await h.settled();
  await showKeyDetails();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Remove from device" }));
  const dialog = within(screen.getByRole("alertdialog"));
  expect(
    dialog.getByRole("button", { name: "Remove from device" }),
  ).toBeDisabled();
  expect(
    dialog.getByRole("checkbox", { name: "I have my key" }),
  ).toHaveAttribute("aria-disabled", "true");
  expect(h.identity.signOut).not.toHaveBeenCalled();
  await user.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(
    screen.getByRole("button", { name: "Remove from device" }),
  ).toHaveFocus();
});

it("checks on page opening and shares the bottom action space with backup retry", async () => {
  const { management: _, ...unknown } = at(1, { status: "running" });
  const h = backupHost(unknown);
  const management = {
    pubkey: viewer,
    policy: "organization-managed" as const,
    initialBackupConfirmed: false,
  };
  const retryBackup = vi
    .spyOn(h.identity.backup, "retry")
    .mockImplementation(async () => {
      h.push(at(3, { status: "running", management }));
      return 3;
    });
  let resolveRead!: (status: BackupStatus) => void;
  const retryRead = new Promise<BackupStatus>((resolve) => {
    resolveRead = resolve;
  });
  let reject!: (reason: Error) => void;
  const pending = new Promise<BackupStatus>((_resolve, fail) => {
    reject = fail;
  });
  const refresh = vi
    .spyOn(h.identity.backup, "refresh")
    .mockImplementationOnce(() => pending)
    .mockImplementationOnce(async () => {
      const confirmed = await retryRead;
      h.push(confirmed);
      return confirmed;
    });
  const user = userEvent.setup();
  render(<IdentitySettings viewer={viewer} identity={h.identity} />);
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  expect(
    screen.queryByRole("status", { name: "Backing up your key" }),
  ).toBeNull();
  await showKeyDetails();
  const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
  expect(badge.queryByRole("button", { name: "Retry backup" })).toBeNull();
  await act(async () => reject(new Error("Secure storage unavailable")));
  expect(badge.getByRole("status")).toHaveTextContent("Backup status unknown");
  const retryStatus = badge.getByRole("button", { name: "Retry backup" });
  await user.click(retryStatus);
  expect(retryStatus).toBeDisabled();
  expect(retryStatus).toHaveAttribute("aria-busy", "true");
  expect(retryBackup).not.toHaveBeenCalled();
  await user.click(retryStatus);
  expect(refresh).toHaveBeenCalledTimes(2);
  await user.click(badge.getByRole("button", { name: "Back" }));
  await showKeyDetails();
  expect(badge.getByRole("button", { name: "Retry backup" })).toBeDisabled();
  await act(async () => resolveRead(at(2, { status: "idle", management })));
  await waitFor(() => expect(retryBackup).toHaveBeenCalledOnce());
  expect(badge.queryByText("Backup status unknown")).toBeNull();
  expect(badge.getByRole("button", { name: "Retry backup" })).toBeDisabled();
  expect(badge.getByRole("button", { name: "Back" })).toHaveFocus();
  expect(refresh).toHaveBeenCalledTimes(2);
  h.push(at(4, { status: "complete", management }));
  expect(badge.queryByRole("button", { name: "Retry backup" })).toBeNull();
  expect(badge.getByText(/This key is stored securely/)).toHaveTextContent(
    "A backup is saved",
  );
});

it.each([
  "read failed",
  "different key",
  "unmounted",
  "already running",
  "upload refused",
  "upload rejected",
] as const)(
  "handles %s while retrying an unknown backup status",
  async (outcome) => {
    const { management: _, ...unknown } = at(1, { status: "idle" });
    const h = backupHost(unknown);
    const management = {
      pubkey: viewer,
      policy: "organization-managed" as const,
      initialBackupConfirmed: false,
    };
    let resolveRead!: (status: BackupStatus) => void;
    let rejectRead!: (reason: Error) => void;
    const read = new Promise<BackupStatus>((resolve, reject) => {
      resolveRead = resolve;
      rejectRead = reject;
    });
    const refresh = vi
      .spyOn(h.identity.backup, "refresh")
      .mockRejectedValueOnce(new Error("Controlled initial read failure"))
      .mockImplementationOnce(async () => {
        const next = await read;
        h.push(next);
        return next;
      });
    const retry = vi.spyOn(h.identity.backup, "retry");
    if (outcome === "upload rejected")
      retry.mockRejectedValue(new Error("Controlled upload refusal"));
    else retry.mockResolvedValue(null);
    const user = userEvent.setup();
    const view = render(
      <IdentitySettings viewer={viewer} identity={h.identity} />,
    );
    await showKeyDetails();
    const badge = within(screen.getByRole("region", { name: "Your Buzz ID" }));
    await badge.findByText("Backup status unknown");
    await user.click(badge.getByRole("button", { name: "Retry backup" }));
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(retry).not.toHaveBeenCalled();
    if (outcome === "unmounted") view.unmount();
    await act(async () => {
      if (outcome === "read failed")
        rejectRead(new Error("Controlled second read failure"));
      else
        resolveRead(
          at(2, {
            status: outcome === "already running" ? "running" : "idle",
            management: {
              ...management,
              pubkey: outcome === "different key" ? "cd".repeat(32) : viewer,
            },
          }),
        );
    });
    if (outcome === "upload refused" || outcome === "upload rejected") {
      expect(await badge.findByRole("alert")).toHaveTextContent(
        "Couldn’t start the backup",
      );
      expect(retry).toHaveBeenCalledOnce();
      expect(
        badge.getByRole("button", { name: "Retry backup" }),
      ).not.toBeDisabled();
      h.push(at(3, { status: "complete", management }));
      expect(badge.queryByRole("alert")).toBeNull();
      expect(badge.queryByRole("button", { name: "Retry backup" })).toBeNull();
    } else {
      expect(retry).not.toHaveBeenCalled();
      if (outcome === "read failed" || outcome === "different key") {
        expect(badge.getByText("Backup status unknown")).toBeVisible();
        expect(
          badge.getByRole("button", { name: "Retry backup" }),
        ).not.toBeDisabled();
      } else if (outcome === "already running") {
        expect(
          badge.getByRole("button", { name: "Retry backup" }),
        ).toBeDisabled();
      }
    }
  },
);
