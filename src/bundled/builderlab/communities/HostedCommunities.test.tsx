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
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { StrictMode, useState } from "react";
import { npubEncode } from "nostr-tools/nip19";
import { HostedCommunities } from "./HostedCommunities";
import { Dialog } from "../../../shared/design-system/ui/Dialog";
import { brokerApi } from "./api";
import { deferred } from "../test-helpers";

const local = "a".repeat(64);
const other = "b".repeat(64);
type Handler = (body: Record<string, string | number>) => unknown;
let routes: Record<string, Handler>;
let calls: [string, Record<string, string | number>][];

beforeEach(() => {
  localStorage.clear();
  calls = [];
  routes = {
    "/api/relay/identity": () => ({ viewer: local }),
    "/api/builderlab/auth": () => ({
      auth: {
        email: "a@example.com",
        name: "Ada",
        expiresAt: "2030",
      },
    }),
    "/api/builderlab/identity": () => ({ identity: { pubkey_hex: local } }),
    "/api/builderlab/list": () => ({
      communities: [],
      quota_used: 0,
      quota_limit: 5,
      can_create: true,
    }),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push([url, body]);
      const handler = routes[url];
      if (!handler) return Response.json({ error: "missing" }, { status: 404 });
      const result = await handler(body);
      if (result instanceof Response) return result;
      return Response.json(
        url === "/api/builderlab/identity"
          ? {
              capabilities: { can_repair_identity: true },
              ...(result as object),
            }
          : result,
      );
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
// The dev app renders under StrictMode, which remounts effects once.
const renderCard = (deviceBound = false) =>
  render(
    <StrictMode>
      <HostedCommunities
        api={brokerApi}
        active={() => true}
        deviceBound={deviceBound}
      />
    </StrictMode>,
  );

function refreshCommunities() {
  const recovery = screen.queryByRole("button", { name: "Refresh" });
  if (recovery) fireEvent.click(recovery);
  else fireEvent(window, new Event("focus"));
}

async function openCreate() {
  const existing = screen.queryByPlaceholderText("north-star");
  if (existing) return existing;
  const trigger = await screen.findByRole("button", {
    name: "Create community",
  });
  await waitFor(() => expect(trigger).toBeEnabled());
  fireEvent.click(trigger);
  return screen.findByPlaceholderText("north-star");
}

async function showArchived() {
  const tab = await screen.findByRole("tab", { name: "Archived" });
  if (tab.getAttribute("aria-selected") !== "true") await userEvent.click(tab);
}

async function communityAction(name: string, index = 0) {
  if (name === "Delete on the web" || name === "Unarchive")
    await showArchived();
  else {
    const tab = await screen.findByRole("tab", { name: "Active" });
    if (tab.getAttribute("aria-selected") !== "true")
      await userEvent.click(tab);
  }
  const item = screen.queryByRole("menuitem", { name });
  if (item) return item;
  const triggers = await screen.findAllByRole("button", {
    name: /^More actions for /,
  });
  const trigger = triggers[index];
  if (!trigger) throw new Error("Missing community action menu");
  await userEvent.click(trigger);
  return screen.findByRole("menuitem", { name });
}

function RerenderingParent() {
  const [, rerender] = useState(0);
  return (
    <>
      <button type="button" onClick={() => rerender((count) => count + 1)}>
        Parent update
      </button>
      <HostedCommunities api={brokerApi} active={() => true} />
    </>
  );
}

it("does not reload identity and list when the parent supplies new active closures", async () => {
  render(<RerenderingParent />);
  await screen.findByText(npubEncode(local));
  const identityReads = calls.filter(
    ([url]) => url === "/api/builderlab/identity",
  ).length;
  const listReads = calls.filter(
    ([url]) => url === "/api/builderlab/list",
  ).length;
  fireEvent.click(screen.getByRole("button", { name: "Parent update" }));
  fireEvent.click(screen.getByRole("button", { name: "Parent update" }));
  await act(async () => {});
  expect(
    calls.filter(([url]) => url === "/api/builderlab/identity"),
  ).toHaveLength(identityReads);
  expect(calls.filter(([url]) => url === "/api/builderlab/list")).toHaveLength(
    listReads,
  );
});

it("does not abort a held sign-in on a parent rerender", async () => {
  routes["/api/builderlab/auth"] = () => ({ auth: null });
  const signIn = hold();
  routes["/api/builderlab/login"] = signIn.answer as Handler;
  const abort = vi.spyOn(AbortController.prototype, "abort");
  render(<RerenderingParent />);
  fireEvent.click(
    await screen.findByRole("button", { name: /Sign in with Builderlab/ }),
  );
  await waitFor(() =>
    expect(calls.map(([url]) => url)).toContain("/api/builderlab/login"),
  );
  fireEvent.click(screen.getByRole("button", { name: "Parent update" }));
  expect(abort).not.toHaveBeenCalled();
  await act(async () =>
    signIn.release({
      auth: { expiresAt: "2030" },
    }),
  );
  await screen.findByText(npubEncode(local));
  expect(abort).not.toHaveBeenCalled();
});

it("offers browser sign-in when no Builderlab session exists", async () => {
  routes["/api/builderlab/auth"] = () => ({ auth: null });
  renderCard();
  expect(
    await screen.findByRole("button", { name: /Sign in with Builderlab/ }),
  ).toBeEnabled();
  expect(calls.map(([url]) => url)).not.toContain("/api/builderlab/list");
});

it("names the server it acts on and creates under its host", async () => {
  render(
    <HostedCommunities
      api={brokerApi}
      active={() => true}
      server="app.staging.example"
      hostSuffix="communities.staging.example"
    />,
  );
  expect(
    await screen.findByRole("region", { name: "Communities" }),
  ).toHaveTextContent("app.staging.example");
  const input = await openCreate();
  expect(
    screen.getByRole("dialog", { name: "Create community" }),
  ).toHaveAccessibleDescription(
    "Choose your community’s address on app.staging.example.",
  );
  expect(input).toHaveAccessibleDescription(".communities.staging.example");
});

it("connects the Buzz identity when the account has none", async () => {
  routes["/api/builderlab/identity"] = () => ({
    error: { code: "missing_mapping", setup_needed: true },
  });
  routes["/api/builderlab/list"] = () => ({
    error: { code: "missing_mapping", setup_needed: true },
  });
  routes["/api/builderlab/bind"] = () => ({ identity: { pubkey_hex: local } });
  renderCard();
  const connect = await screen.findByRole("button", {
    name: "Connect Buzz identity",
  });
  expect(
    screen.queryByRole("img", { name: "Buzz identity connected" }),
  ).not.toBeInTheDocument();
  fireEvent.click(connect);
  routes["/api/builderlab/identity"] = () => ({
    identity: { pubkey_hex: local },
  });
  expect(await screen.findByText(npubEncode(local))).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("pauses create and offers a warned switch when the account uses another identity", async () => {
  routes["/api/builderlab/identity"] = () => ({
    identity: { pubkey_hex: other },
  });
  routes["/api/builderlab/unbind"] = () => ({});
  routes["/api/builderlab/bind"] = () => ({ identity: { pubkey_hex: local } });
  renderCard();
  const region = await screen.findByRole("region", {
    name: "Identity mismatch",
  });
  expect(region).toHaveTextContent(npubEncode(other));
  expect(region).toHaveTextContent(npubEncode(local));
  expect(
    screen.queryByRole("img", { name: "Buzz identity connected" }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Create community" }),
  ).toBeDisabled();
  routes["/api/builderlab/identity"] = () => ({
    identity: { pubkey_hex: local },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Switch to this device’s identity" }),
  );
  const warning = await screen.findByRole("alertdialog");
  await waitFor(() =>
    expect(
      within(warning).getByRole("button", { name: "Cancel" }),
    ).toHaveFocus(),
  );
  expect(warning).toHaveAccessibleDescription(
    /unpair the replacement first.*approve its local agents/,
  );
  await userEvent.keyboard("{Enter}");
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(calls.map(([url]) => url)).not.toContain("/api/builderlab/unbind");
  fireEvent.click(
    screen.getByRole("button", { name: "Switch to this device’s identity" }),
  );
  fireEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: "Switch identity",
    }),
  );
  await waitFor(() =>
    expect(
      screen.queryByRole("region", { name: "Identity mismatch" }),
    ).not.toBeInTheDocument(),
  );
  const order = calls.map(([url]) => url);
  expect(order.indexOf("/api/builderlab/unbind")).toBeLessThan(
    order.indexOf("/api/builderlab/bind"),
  );
  expect(calls.find(([url]) => url === "/api/builderlab/unbind")?.[1]).toEqual({
    expected_pubkey_hex: other,
  });
});

it("device-bound reversible switching is unavailable, not downgraded to permanent deletion", async () => {
  routes["/api/builderlab/identity"] = () => ({
    identity: { pubkey_hex: other },
  });
  renderCard(true);
  const region = await screen.findByRole("region", {
    name: "Identity mismatch",
  });
  const button = within(region).getByRole("button", {
    name: "Switch to this device’s identity",
  });
  expect(button).toBeDisabled();
  expect(region).toHaveTextContent(
    /sign-in method doesn’t support identity switching/,
  );
  await userEvent.click(button);
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(
    calls
      .map(([url]) => url)
      .filter((url) => /\/(?:legacy-unbind|unbind|bind)$/.test(url)),
  ).toEqual([]);
});

it.each([false, true])(
  "keeps the warned permanent switch without self-service (device-bound=%s)",
  async (deviceBound) => {
    routes["/api/builderlab/identity"] = () => ({
      identity: { pubkey_hex: other },
      capabilities: {},
    });
    routes["/api/builderlab/legacy-unbind"] = () => ({});
    routes["/api/builderlab/bind"] = () => ({
      identity: { pubkey_hex: local },
    });
    renderCard(deviceBound);
    await userEvent.click(
      await screen.findByRole("button", {
        name: "Switch to this device’s identity",
      }),
    );
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveAccessibleDescription(/permanently unlinked/);
    await waitFor(() =>
      expect(
        within(dialog).getByRole("button", { name: "Cancel" }),
      ).toHaveFocus(),
    );
    expect(calls.some(([url]) => url.endsWith("legacy-unbind"))).toBe(false);
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Switch identity" }),
    );
    await waitFor(() =>
      expect(calls.some(([url]) => url.endsWith("legacy-unbind"))).toBe(true),
    );
    expect(calls.map(([url]) => url)).not.toContain("/api/builderlab/unbind");
  },
);

it.each(["move focus", "cancel"])(
  "preserves %s while direct creation is loading",
  async (action) => {
    const started = deferred<void>();
    const ready = deferred<void>();
    const reply = routes["/api/builderlab/list"];
    routes["/api/builderlab/list"] = async (body) => {
      started.resolve();
      await ready.promise;
      return reply?.(body);
    };
    render(
      <HostedCommunities api={brokerApi} active={() => true} initialCreate />,
    );
    let input: HTMLElement;
    let cancel: HTMLElement;
    try {
      await act(async () => started.promise);
      input = await screen.findByRole("textbox", { name: "Community address" });
      expect(input).toBeDisabled();
      cancel = screen.getByRole("button", { name: /^Cancel$/ });
      if (action === "move focus") cancel.focus();
      else await userEvent.click(cancel);
    } finally {
      await act(() => ready.resolve());
    }
    if (action === "move focus") {
      await waitFor(() => expect(input).toBeEnabled());
      expect(cancel).toHaveFocus();
    } else {
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Create community" }),
        ).toBeEnabled(),
      );
      expect(
        screen.queryByRole("dialog", { name: "Create community" }),
      ).toBeNull();
    }
  },
);

it("checks availability after a pause and creates a valid community", async () => {
  routes["/api/builderlab/availability"] = () => ({ available: true });
  routes["/api/builderlab/create"] = () => ({
    community: { id: "c1", normalized_host: "north.communities.buzz.xyz" },
  });
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  renderCard();
  const input = await openCreate();
  await waitFor(() => {
    expect(input).toBeEnabled();
    expect(input).toHaveFocus();
  });
  vi.useFakeTimers();
  fireEvent.change(input, { target: { value: "North" } });
  expect(input).toHaveValue("north");
  expect(input).toHaveAccessibleDescription(".communities.buzz.xyz");
  fireEvent.change(input, { target: { value: "-north" } });
  expect(input).toHaveAccessibleDescription(
    ".communities.buzz.xyz Use lowercase letters, numbers, and single hyphens.",
  );
  fireEvent.change(input, { target: { value: "North" } });
  expect(calls.map(([url]) => url)).not.toContain(
    "/api/builderlab/availability",
  );
  await act(() => vi.advanceTimersByTimeAsync(500));
  vi.useRealTimers();
  expect(
    await screen.findByText("That address is available."),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Create community" }));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith("wss://north.communities.buzz.xyz"),
  );
  expect(calls).toContainEqual(["/api/builderlab/create", { name: "north" }]);
  expect(await screen.findByText(/Join a community/)).toBeInTheDocument();
});

it("rejects invalid names and blocks create at the community limit", async () => {
  routes["/api/builderlab/list"] = () => ({
    communities: Array.from({ length: 5 }, (_, index) => ({
      id: `c${index}`,
      name: `c${index}`,
      normalized_host: `c${index}.communities.buzz.xyz`,
    })),
    quota_used: 5,
    quota_limit: 5,
    can_create: false,
  });
  renderCard();
  expect(
    await screen.findByText("You've reached your limit of 5 communities."),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Create community" }),
  ).toBeDisabled();
});

it("honors can_create false independently of informational quota usage", async () => {
  routes["/api/builderlab/list"] = () => ({
    communities: [],
    quota_used: 0,
    quota_limit: 5,
    can_create: false,
  });
  renderCard();
  expect(
    await screen.findByText("You've reached your limit of 5 communities."),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Create community" }),
  ).toBeDisabled();
  expect(calls.map(([url]) => url)).not.toContain("/api/builderlab/create");
});

it("archives and transfers after confirmation, surfacing friendly errors", async () => {
  routes["/api/builderlab/list"] = () => ({
    communities: [
      {
        id: "c1",
        name: "north",
        normalized_host: "north.communities.buzz.xyz",
      },
    ],
  });
  routes["/api/builderlab/archive"] = () => ({
    community: { id: "c1", archived_at: "2026-09-24" },
  });
  routes["/api/builderlab/transfer"] = () => ({
    error: { code: "transferee_not_registered" },
    correlation_id: "corr-1",
  });
  renderCard();
  fireEvent.click(await communityAction("Archive"));
  fireEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: "Archive",
    }),
  );
  await waitFor(() =>
    expect(calls).toContainEqual([
      "/api/builderlab/archive",
      { community_id: "c1" },
    ]),
  );
  fireEvent.click(await communityAction("Transfer ownership"));
  const recipient = npubEncode(other);
  fireEvent.change(screen.getByPlaceholderText("npub1…"), {
    target: { value: recipient },
  });
  fireEvent.click(screen.getByRole("button", { name: "Transfer ownership" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "That person needs a connected Buzz identity before you can transfer ownership to them. Reference code for support: corr-1",
  );
  const reads = calls.filter(([url]) => url === "/api/builderlab/list").length;
  fireEvent.focus(window);
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(calls.filter(([url]) => url === "/api/builderlab/list")).toHaveLength(
    reads,
  );
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Reference code for support: corr-1",
  );
  fireEvent.click(await communityAction("Transfer ownership"));
  fireEvent.change(screen.getByPlaceholderText("npub1…"), {
    target: { value: recipient },
  });
  expect(calls).toContainEqual([
    "/api/builderlab/transfer",
    { communityId: "c1", transfereeNpub: recipient },
  ]);
  routes["/api/builderlab/transfer"] = () => ({
    error: { code: "limit_reached" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Transfer ownership" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The recipient has reached their community limit.",
  );
});

it("attributes transfer limit_reached to the recipient, not this owner's quota", async () => {
  routes["/api/builderlab/list"] = () => ({
    communities: [{ ...archived, archived_at: null }],
    quota_used: 1,
    quota_limit: 7,
    can_create: true,
  });
  routes["/api/builderlab/transfer"] = () =>
    Response.json({ error: { code: "limit_reached" } }, { status: 409 });
  renderCard();
  fireEvent.click(await communityAction("Transfer ownership"));
  await waitFor(() =>
    expect(screen.getByLabelText("Recipient npub")).toHaveFocus(),
  );
  fireEvent.change(screen.getByPlaceholderText("npub1…"), {
    target: { value: npubEncode(other) },
  });
  fireEvent.click(screen.getByRole("button", { name: "Transfer ownership" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The recipient has reached their community limit.",
  );
  expect(screen.getByRole("alert")).not.toHaveTextContent("your limit of 7");
});

it("shows the zero-limit copy without guessing a reason from usage", async () => {
  routes["/api/builderlab/list"] = () => ({
    communities: [],
    quota_used: 0,
    quota_limit: 0,
    can_create: false,
  });
  renderCard();
  expect(
    await screen.findByText("You can't create more communities right now."),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Create community" }),
  ).toBeDisabled();
});

/** A route answer the test releases by hand. */
function hold() {
  let release!: (value: unknown) => void;
  const answer = new Promise((resolve) => {
    release = resolve;
  });
  return { answer: () => answer, release };
}

const renderShared = () =>
  render(
    <StrictMode>
      <HostedCommunities api={brokerApi} active={() => true} sharedSignIn />
    </StrictMode>,
  );

it("retries a failed shared-session account check in place", async () => {
  routes["/api/builderlab/auth"] = () =>
    Response.json({ error: "Builderlab is down" }, { status: 500 });
  renderShared();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Builderlab is down",
  );
  expect(calls.filter(([url]) => url === "/api/builderlab/list")).toHaveLength(
    0,
  );
  routes["/api/builderlab/auth"] = () => ({
    auth: { email: "a@example.com", expiresAt: "2030" },
  });
  routes["/api/builderlab/list"] = () => ({
    communities: [
      {
        id: "c1",
        name: "north",
        normalized_host: "north.communities.buzz.xyz",
      },
    ],
  });
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("north")).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

it("drops a held account retry when the session replaces the card", async () => {
  const held = hold();
  const getAuth = vi
    .fn<typeof brokerApi.getAuth>()
    .mockRejectedValueOnce(new Error("Builderlab is down"))
    .mockReturnValueOnce(held.answer() as ReturnType<typeof brokerApi.getAuth>);
  const view = render(
    <HostedCommunities
      api={{ ...brokerApi, getAuth }}
      active={() => true}
      sharedSignIn
    />,
  );
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  try {
    await waitFor(() => expect(getAuth).toHaveBeenCalledTimes(2));
    // index.tsx keys the card by account, so a new session remounts it.
    view.unmount();
  } finally {
    held.release({ email: "a@example.com", expiresAt: "2030" });
  }
  // The retry's continuation runs before this one, so any load has started.
  await act(async () => {
    await held.answer();
  });
  expect(calls.filter(([url]) => url === "/api/builderlab/list")).toHaveLength(
    0,
  );
});

it("keeps create and copy paused until this device's key is read and matches", async () => {
  const device = hold();
  routes["/api/relay/identity"] = device.answer as Handler;
  routes["/api/builderlab/availability"] = () => ({ available: true });
  routes["/api/builderlab/list"] = () => ({
    communities: [
      {
        id: "c1",
        name: "north",
        normalized_host: "north.communities.buzz.xyz",
      },
    ],
  });
  renderCard();
  expect(
    await screen.findByText("Checking this device’s Buzz identity…"),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Create community" }),
  ).toBeDisabled();
  expect(
    screen.queryByRole("button", { name: "Copy address" }),
  ).not.toBeInTheDocument();
  await act(async () => device.release({ viewer: other }));
  expect(
    await screen.findByRole("region", { name: "Identity mismatch" }),
  ).toHaveTextContent(
    "Your Builderlab account is linked to another Buzz key. Creating communities and copying addresses are paused until the identities match.",
  );
  expect(
    screen.getByRole("button", { name: "Create community" }),
  ).toBeDisabled();
});

it("pauses actions with a retry when this device's key cannot be read", async () => {
  routes["/api/relay/identity"] = () => {
    throw new Error("offline");
  };
  renderCard();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not read this device’s Buzz identity",
  );
  expect(
    screen.getByRole("button", { name: "Create community" }),
  ).toBeDisabled();
  routes["/api/relay/identity"] = () => ({ viewer: local });
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText(npubEncode(local))).toBeInTheDocument();
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Create community" }),
    ).toBeEnabled(),
  );
});

it("offers another email in place of Connect when another account holds this device's identity", async () => {
  routes["/api/builderlab/identity"] = () => ({
    error: { code: "missing_mapping", setup_needed: true },
  });
  routes["/api/builderlab/list"] = () => ({
    error: { code: "missing_mapping", setup_needed: true },
  });
  routes["/api/builderlab/bind"] = () => ({
    error: { code: "pubkey_already_bound" },
    correlation_id: "corr-taken",
  });
  routes["/api/builderlab/sign-out"] = () => ({});
  renderCard();
  fireEvent.click(
    await screen.findByRole("button", { name: "Connect Buzz identity" }),
  );
  const taken = await screen.findByRole("alert", {
    name: "Identity linked to another account",
  });
  expect(taken).toHaveTextContent("can’t be linked to a@example.com");
  expect(taken).toHaveTextContent("Nothing on this device has changed.");
  expect(taken).toHaveTextContent("Reference code for support: corr-taken");
  // Connecting again would get the same answer.
  expect(
    screen.queryByRole("button", { name: "Connect Buzz identity" }),
  ).toBeNull();
  const another = within(taken).getByRole("button", {
    name: "Sign in with a different email",
  });
  await waitFor(() => expect(another).toHaveFocus());
  // The email the identity was linked with holds it already.
  routes["/api/builderlab/login"] = () => ({
    auth: { email: "b@example.com", name: "Bea", expiresAt: "2030" },
  });
  routes["/api/builderlab/identity"] = () => ({
    identity: { pubkey_hex: local },
  });
  routes["/api/builderlab/list"] = () => ({
    communities: [],
    quota_used: 0,
    quota_limit: 5,
    can_create: true,
  });
  fireEvent.click(another);
  expect(await screen.findByText("Bea")).toBeInTheDocument();
  expect(
    await screen.findByRole("img", { name: "Buzz identity connected" }),
  ).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
  const urls = calls.map(([url]) => url);
  expect(urls.indexOf("/api/builderlab/sign-out")).toBeLessThan(
    urls.indexOf("/api/builderlab/login"),
  );
  expect(urls).not.toContain("/api/builderlab/unbind");
});

it("shows the account's identity, not a refusal, when Connect finds the account holds another", async () => {
  let held = false;
  routes["/api/builderlab/identity"] = () =>
    held
      ? { identity: { pubkey_hex: other } }
      : { error: { code: "missing_mapping", setup_needed: true } };
  routes["/api/builderlab/bind"] = () => {
    held = true;
    return { error: { code: "identity_already_bound" } };
  };
  renderCard();
  fireEvent.click(
    await screen.findByRole("button", { name: "Connect Buzz identity" }),
  );
  const region = await screen.findByRole("region", {
    name: "Identity mismatch",
  });
  expect(region).toHaveTextContent(npubEncode(other));
  expect(screen.queryByRole("alert")).toBeNull();
  // The way out that keeps every key comes first.
  const buttons = within(region).getAllByRole("button");
  expect(buttons[0]).toHaveAccessibleName("Sign in with a different email");
  expect(
    within(region).getByRole("button", {
      name: "Switch to this device’s identity",
    }),
  ).toBeInTheDocument();
});

it("leaves a shared sign-in's account change to its owner", async () => {
  routes["/api/builderlab/identity"] = () => ({
    error: { code: "missing_mapping", setup_needed: true },
  });
  routes["/api/builderlab/bind"] = () => ({
    error: { code: "pubkey_already_bound" },
  });
  const onSwitchAccount = vi.fn();
  render(
    <HostedCommunities
      api={brokerApi}
      active={() => true}
      sharedSignIn
      onSwitchAccount={onSwitchAccount}
    />,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Connect Buzz identity" }),
  );
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Sign in with a different email",
    }),
  );
  expect(onSwitchAccount).toHaveBeenCalledOnce();
  expect(calls.map(([url]) => url)).not.toContain("/api/builderlab/sign-out");
});

it("ignores an older load that finishes after a newer identity change", async () => {
  const stale = hold();
  let first = true;
  routes["/api/builderlab/identity"] = () => {
    if (first) {
      first = false;
      return stale.answer();
    }
    return { identity: { pubkey_hex: local } };
  };
  routes["/api/builderlab/bind"] = () => ({ identity: { pubkey_hex: local } });
  renderCard();
  fireEvent.click(
    await screen.findByRole("button", { name: "Connect Buzz identity" }),
  );
  expect(await screen.findByText(npubEncode(local))).toBeInTheDocument();
  // The initial read, begun before Connect, reports an older binding.
  await act(async () => stale.release({ identity: { pubkey_hex: other } }));
  expect(
    screen.queryByRole("region", { name: "Identity mismatch" }),
  ).not.toBeInTheDocument();
  expect(screen.getByText(npubEncode(local))).toBeInTheDocument();
});

it("does not bind after the card is deactivated during Switch", async () => {
  const unbind = hold();
  let live = true;
  routes["/api/builderlab/identity"] = () => ({
    identity: { pubkey_hex: other },
  });
  routes["/api/builderlab/unbind"] = unbind.answer as Handler;
  routes["/api/builderlab/bind"] = () => ({ identity: { pubkey_hex: local } });
  render(<HostedCommunities api={brokerApi} active={() => live} />);
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Switch to this device’s identity",
    }),
  );
  fireEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: "Switch identity",
    }),
  );
  await waitFor(() =>
    expect(calls.map(([url]) => url)).toContain("/api/builderlab/unbind"),
  );
  live = false;
  await act(async () => unbind.release({}));
  expect(calls.map(([url]) => url)).not.toContain("/api/builderlab/bind");
  expect(
    screen.getByRole("button", { name: "Connect Buzz identity" }),
  ).toBeInTheDocument();
});

it("never unlinks again after Switch unlinks but its bind fails", async () => {
  routes["/api/builderlab/identity"] = () => ({
    identity: { pubkey_hex: other },
  });
  routes["/api/builderlab/unbind"] = () => ({});
  // The bind may have landed on the server even though its response was lost.
  routes["/api/builderlab/bind"] = () =>
    new Response("Bad gateway", { status: 502 });
  renderCard();
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Switch to this device’s identity",
    }),
  );
  fireEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: "Switch identity",
    }),
  );
  const connect = await screen.findByRole("button", {
    name: "Connect Buzz identity",
  });
  expect(screen.queryByRole("alertdialog")).toBeNull();
  routes["/api/builderlab/bind"] = () => ({ identity: { pubkey_hex: local } });
  routes["/api/builderlab/identity"] = () => ({
    identity: { pubkey_hex: local },
  });
  fireEvent.click(connect);
  await screen.findByText("Buzz identity connected");
  const unlinks = calls.filter(([url]) => url === "/api/builderlab/unbind");
  expect(unlinks).toHaveLength(1);
});

async function typeName(value: string) {
  const input = await openCreate();
  await waitFor(() => expect(input).toBeEnabled());
  fireEvent.change(input, { target: { value } });
}

it("shows an availability failure and retries the same name", async () => {
  routes["/api/builderlab/availability"] = () => ({
    error: { code: "relay_unavailable" },
    correlation_id: "corr-2",
  });
  renderCard();
  await typeName("north");
  expect(
    await screen.findByRole("alert", {}, { timeout: 2000 }),
  ).toHaveTextContent(
    "Community provisioning is temporarily unavailable. Reference code for support: corr-2",
  );
  expect(screen.queryByText("Checking availability…")).not.toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Create community" }),
  ).toBeDisabled();
  routes["/api/builderlab/availability"] = () => ({ available: true });
  fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  expect(
    await screen.findByText(
      "That address is available.",
      {},
      { timeout: 2000 },
    ),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Create community" }),
  ).toBeEnabled();
});

it("opens the join for a created community instead of handing off its address", async () => {
  routes["/api/builderlab/availability"] = () => ({ available: true });
  routes["/api/builderlab/create"] = () => ({
    community: { id: "c1", normalized_host: "north.communities.buzz.xyz" },
  });
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const join = vi.fn(() => true);
  render(
    <StrictMode>
      <HostedCommunities api={brokerApi} active={() => true} join={join} />
    </StrictMode>,
  );
  await typeName("north");
  await screen.findByText("That address is available.", {}, { timeout: 2000 });
  fireEvent.click(screen.getByRole("button", { name: "Create community" }));
  await waitFor(() =>
    expect(join).toHaveBeenCalledWith("wss://north.communities.buzz.xyz"),
  );
  expect(join).toHaveBeenCalledOnce();
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Create community" }),
    ).not.toHaveAttribute("aria-busy", "true"),
  );
  expect(writeText).not.toHaveBeenCalled();
  expect(screen.queryByText(/Address copied/)).not.toBeInTheDocument();
});

it("hands off the address when the app cannot open the join", async () => {
  routes["/api/builderlab/availability"] = () => ({ available: true });
  routes["/api/builderlab/create"] = () => ({
    community: { id: "c1", normalized_host: "north.communities.buzz.xyz" },
  });
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const join = vi.fn(() => false);
  render(<HostedCommunities api={brokerApi} active={() => true} join={join} />);
  await typeName("north");
  await screen.findByText("That address is available.", {}, { timeout: 2000 });
  fireEvent.click(screen.getByRole("button", { name: "Create community" }));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith("wss://north.communities.buzz.xyz"),
  );
  expect(join).toHaveBeenCalledOnce();
  expect(await screen.findByText(/Address copied/)).toBeInTheDocument();
});

it("keeps the address visible when the clipboard rejects", async () => {
  routes["/api/builderlab/availability"] = () => ({ available: true });
  routes["/api/builderlab/create"] = () => ({
    community: { id: "c1", normalized_host: "north.communities.buzz.xyz" },
  });
  const writeText = vi.fn(async (_: string): Promise<void> => {
    throw new Error("denied");
  });
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  renderCard();
  await typeName("north");
  await screen.findByText("That address is available.", {}, { timeout: 2000 });
  fireEvent.click(screen.getByRole("button", { name: "Create community" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn’t copy the address.",
  );
  expect(
    screen.getByText("wss://north.communities.buzz.xyz", {
      selector: ".select-all",
    }),
  ).toBeInTheDocument();
  expect(screen.queryByText(/Address copied/)).not.toBeInTheDocument();
  writeText.mockResolvedValue(undefined);
  fireEvent.click(screen.getByRole("button", { name: "Try copying again" }));
  expect(await screen.findByText(/Address copied/)).toBeInTheDocument();
  expect(screen.getAllByRole("status")).toHaveLength(1);
});

it.each([
  ["an app-shell page", () => new Response("<!doctype html>", { status: 200 })],
  ["a missing route", () => new Response("Not found", { status: 404 })],
])(
  "reports hosted communities as unavailable when auth returns %s",
  async (_, reply) => {
    const base = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) =>
        url === "/api/builderlab/auth" ? reply() : base(url, init),
      ),
    );
    renderCard();
    expect(
      await screen.findByText(/need the Buzz development broker/),
    ).toBeInTheDocument();
    expect(screen.queryByText("Checking sign-in…")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Sign in with Builderlab/ }),
    ).not.toBeInTheDocument();
  },
);

const listed = {
  communities: [
    { id: "c1", name: "north", normalized_host: "north.communities.buzz.xyz" },
  ],
  quota_used: 1,
  quota_limit: 5,
  can_create: true,
};

it("does not carry a failed copy handoff into the next sign-in", async () => {
  routes["/api/builderlab/list"] = () => listed;
  routes["/api/builderlab/sign-out"] = () => ({});
  vi.stubGlobal("navigator", {
    clipboard: {
      writeText: async () => {
        throw new Error("denied");
      },
    },
  });
  renderCard();
  fireEvent.click(await communityAction("Copy address"));
  await screen.findByRole("button", { name: "Try copying again" });
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  routes["/api/builderlab/login"] = () => ({
    auth: { email: "b@example.com", name: "Bea", expiresAt: "2030" },
  });
  fireEvent.click(
    await screen.findByRole("button", { name: /Sign in with Builderlab/ }),
  );
  expect(await screen.findByText("Bea")).toBeInTheDocument();
  await communityAction("Copy address");
  expect(
    screen.queryByRole("button", { name: "Try copying again" }),
  ).not.toBeInTheDocument();
});

it("does not write to the clipboard when create finishes after the card retires", async () => {
  const create = hold();
  let live = true;
  routes["/api/builderlab/availability"] = () => ({ available: true });
  routes["/api/builderlab/create"] = create.answer as Handler;
  const writeText = vi.fn(async (_: string) => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  render(<HostedCommunities api={brokerApi} active={() => live} />);
  await typeName("north");
  await screen.findByText("That address is available.", {}, { timeout: 2000 });
  fireEvent.click(screen.getByRole("button", { name: "Create community" }));
  await waitFor(() =>
    expect(calls.map(([url]) => url)).toContain("/api/builderlab/create"),
  );
  live = false;
  await act(async () =>
    create.release({
      community: { id: "c1", normalized_host: "north.communities.buzz.xyz" },
    }),
  );
  expect(writeText).not.toHaveBeenCalled();
});

for (const ending of ["retires", "unmounts"] as const)
  it(`does not open the join when create finishes after the card ${ending}`, async () => {
    const create = hold();
    let live = true;
    routes["/api/builderlab/availability"] = () => ({ available: true });
    routes["/api/builderlab/create"] = create.answer as Handler;
    const join = vi.fn(() => true);
    const { unmount } = render(
      <HostedCommunities api={brokerApi} active={() => live} join={join} />,
    );
    await typeName("north");
    await screen.findByText(
      "That address is available.",
      {},
      { timeout: 2000 },
    );
    fireEvent.click(screen.getByRole("button", { name: "Create community" }));
    await waitFor(() =>
      expect(calls.map(([url]) => url)).toContain("/api/builderlab/create"),
    );
    if (ending === "retires") live = false;
    else unmount();
    await act(async () =>
      create.release({
        community: { id: "c1", normalized_host: "north.communities.buzz.xyz" },
      }),
    );
    expect(join).not.toHaveBeenCalled();
  });

it("keeps a created community's address when the following refresh fails", async () => {
  routes["/api/builderlab/availability"] = () => ({ available: true });
  routes["/api/builderlab/create"] = () => ({
    community: { id: "c1", normalized_host: "north.communities.buzz.xyz" },
  });
  vi.stubGlobal("navigator", {
    clipboard: {
      writeText: async () => {
        throw new Error("denied");
      },
    },
  });
  renderCard();
  await typeName("north");
  await screen.findByText("That address is available.", {}, { timeout: 2000 });
  routes["/api/builderlab/list"] = () => ({
    error: { code: "relay_unavailable" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Create community" }));
  expect(
    await screen.findByText(/The change was saved, but the list could not/),
  ).toBeInTheDocument();
  expect(
    screen.getByText("wss://north.communities.buzz.xyz", {
      selector: ".select-all",
    }),
  ).toBeInTheDocument();
  // Success closes the form, so the same create cannot be resubmitted.
  await waitFor(() =>
    expect(screen.queryByPlaceholderText("north-star")).not.toBeInTheDocument(),
  );
  routes["/api/builderlab/list"] = () => listed;
  fireEvent.focus(window);
  await openCreate();
  expect(
    await screen.findByText("1 of 5 communities used"),
  ).toBeInTheDocument();
  expect(screen.queryByText(/The change was saved/)).not.toBeInTheDocument();
  expect(
    calls.filter(([url]) => url === "/api/builderlab/create"),
  ).toHaveLength(1);
});

it("completes a transfer when the following refresh fails", async () => {
  routes["/api/builderlab/list"] = () => listed;
  routes["/api/builderlab/transfer"] = () => ({
    community: { id: "c1" },
  });
  renderCard();
  fireEvent.click(await communityAction("Transfer ownership"));
  fireEvent.change(screen.getByPlaceholderText("npub1…"), {
    target: { value: npubEncode(other) },
  });
  routes["/api/builderlab/list"] = () => ({
    error: { code: "relay_unavailable" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Transfer ownership" }));
  expect(
    await screen.findByText(/The change was saved, but the list could not/),
  ).toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  // The transferred row is no longer offered as owned.
  expect(screen.queryByText("north")).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Transfer" }),
  ).not.toBeInTheDocument();
  routes["/api/builderlab/list"] = () => ({
    communities: [],
    quota_used: 0,
    quota_limit: 5,
    can_create: true,
  });
  refreshCommunities();
  await openCreate();
  expect(
    await screen.findByText("0 of 5 communities used"),
  ).toBeInTheDocument();
  expect(
    calls.filter(([url]) => url === "/api/builderlab/transfer"),
  ).toHaveLength(1);
});

it.each([
  ["archive", "Archive", "Unarchive", null, "2026-09-24"],
  ["unarchive", "Unarchive", "Archive", "2026-09-24", null],
] as const)(
  "applies a confirmed %s when the following refresh fails",
  async (kind, action, next, before, after) => {
    const row = (archived_at: string | null) => ({
      communities: [{ ...listed.communities[0], archived_at }],
    });
    routes["/api/builderlab/list"] = () => row(before);
    routes[`/api/builderlab/${kind}`] = () => ({
      community: { id: "c1", archived_at: after },
    });
    renderCard();
    fireEvent.click(await communityAction(action));
    // Archive stops every connection, so Enter cancels; unarchive confirms.
    const dialog = await screen.findByRole("alertdialog");
    await waitFor(() =>
      expect(
        within(dialog).getByRole("button", {
          name: kind === "archive" ? "Cancel" : action,
        }),
      ).toHaveFocus(),
    );
    routes["/api/builderlab/list"] = () => ({
      error: { code: "relay_unavailable" },
    });
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: action,
      }),
    );
    expect(
      await screen.findByText(/The change was saved, but the list could not/),
    ).toBeInTheDocument();
    const restored = await communityAction(next);
    await waitFor(() =>
      expect(restored).not.toHaveAttribute("aria-disabled", "true"),
    );
    expect(
      screen.queryByRole("menuitem", { name: action }),
    ).not.toBeInTheDocument();
    // Copy is offered only for an active community, in the same menu.
    expect(
      Boolean(screen.queryByRole("menuitem", { name: "Copy address" })),
    ).toBe(kind === "unarchive");
    await userEvent.keyboard("{Escape}");
    routes["/api/builderlab/list"] = () => row(after);
    refreshCommunities();
    await waitFor(() =>
      expect(
        screen.queryByText(/The change was saved/),
      ).not.toBeInTheDocument(),
    );
    expect(await communityAction(next)).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(
      calls.filter(([url]) => url === `/api/builderlab/${kind}`),
    ).toHaveLength(1);
  },
);

const unbound = () => ({
  error: { code: "missing_mapping", setup_needed: true },
});
const different = () => ({ identity: { pubkey_hex: other } });

it.each([
  ["completed rejection", "unbound", unbound],
  ["late success", "a different identity", different],
])(
  "drops a %s copy handoff when Refresh finds the account %s",
  async (schedule, _, identity) => {
    routes["/api/builderlab/list"] = () => listed;
    const clipboard = hold();
    const writeText = vi.fn(async (_: string) => {
      if (schedule === "completed rejection") throw new Error("denied");
      if ((await clipboard.answer()) === "reject") throw new Error("denied");
    });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    renderCard();
    fireEvent.click(await communityAction("Copy address"));
    if (schedule === "completed rejection")
      await screen.findByRole("button", { name: "Try copying again" });
    else await waitFor(() => expect(writeText).toHaveBeenCalled());
    // Another window or device changes the account's identity.
    routes["/api/builderlab/identity"] = identity;
    refreshCommunities();
    expect(
      await screen.findByRole("button", {
        name:
          identity === unbound
            ? "Connect Buzz identity"
            : "Switch to this device’s identity",
      }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.getByRole("region", { name: "Communities" }),
      ).not.toHaveAttribute("aria-busy", "true"),
    );
    await act(async () =>
      clipboard.release(schedule === "late success" ? "resolve" : "reject"),
    );
    expect(screen.queryByText(/Address copied/)).not.toBeInTheDocument();
    expect(
      screen.queryByText("wss://north.communities.buzz.xyz", {
        selector: ".select-all",
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Try copying again" }),
    ).not.toBeInTheDocument();
  },
);

it("dismisses the copy hint with Escape without closing its parent", async () => {
  routes["/api/builderlab/list"] = () => listed;
  const user = userEvent.setup();
  const closeSettings = vi.fn();
  render(
    <Dialog open title="Settings" onOpenChange={closeSettings}>
      <HostedCommunities api={brokerApi} active={() => true} />
    </Dialog>,
  );
  await user.click(await communityAction("Copy address"));
  await screen.findByText(/Address copied/);
  const trigger = screen.getByRole("button", {
    name: "More actions for north",
  });
  trigger.focus();
  await user.keyboard("{Escape}");
  expect(screen.queryByText(/Address copied/)).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();
  expect(closeSettings).not.toHaveBeenCalled();
  await user.keyboard("{Escape}");
  expect(closeSettings).toHaveBeenCalledWith(false);
});

it("keeps a failed copy hint across a same-identity background refresh", async () => {
  routes["/api/builderlab/list"] = () => listed;
  vi.stubGlobal("navigator", {
    clipboard: {
      writeText: async () => {
        throw new Error("denied");
      },
    },
  });
  renderCard();
  fireEvent.click(await communityAction("Copy address"));
  await screen.findByRole("button", { name: "Try copying again" });
  fireEvent(window, new Event("focus"));
  await waitFor(() =>
    expect(
      screen.getByRole("region", { name: "Communities" }),
    ).not.toHaveAttribute("aria-busy", "true"),
  );
  expect(
    screen.getByText("wss://north.communities.buzz.xyz", {
      selector: ".select-all",
    }),
  ).toBeInTheDocument();
});

it.each([
  ["completed rejection", "fails"],
  ["late success", "succeeds"],
])(
  "drops a %s copy handoff when the community is archived and the refresh %s",
  async (schedule, refresh) => {
    routes["/api/builderlab/list"] = () => listed;
    routes["/api/builderlab/archive"] = () => ({
      community: { id: "c1", archived_at: "2026-09-24" },
    });
    const clipboard = hold();
    const writeText = vi.fn(async (_: string) => {
      if (schedule === "completed rejection") throw new Error("denied");
      if ((await clipboard.answer()) === "reject") throw new Error("denied");
    });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    renderCard();
    fireEvent.click(await communityAction("Copy address"));
    if (schedule === "completed rejection")
      await screen.findByRole("button", { name: "Try copying again" });
    else await waitFor(() => expect(writeText).toHaveBeenCalled());
    routes["/api/builderlab/list"] =
      refresh === "fails"
        ? () => ({ error: { code: "relay_unavailable" } })
        : () => ({
            communities: [
              { ...listed.communities[0], archived_at: "2026-09-24" },
            ],
          });
    fireEvent.click(await communityAction("Archive"));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Archive",
      }),
    );
    const restoredAction1 = await communityAction("Unarchive");
    await waitFor(() =>
      expect(restoredAction1).not.toHaveAttribute("aria-disabled", "true"),
    );
    await act(async () =>
      clipboard.release(schedule === "late success" ? "resolve" : "reject"),
    );
    expect(screen.queryByText(/Address copied/)).not.toBeInTheDocument();
    expect(
      screen.queryByText("wss://north.communities.buzz.xyz", {
        selector: ".select-all",
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Try copying again" }),
    ).not.toBeInTheDocument();
    expect(writeText).toHaveBeenCalledTimes(1);
  },
);

it.each(["missing quota", "invalid quota", "setup needed"])(
  "settles the overview after a completed %s read",
  async (kind) => {
    const overview = vi.fn();
    routes["/api/builderlab/list"] = () =>
      kind === "setup needed"
        ? { error: { setup_needed: true } }
        : {
            communities: [],
            quota_used: 0,
            quota_limit: kind === "invalid quota" ? "invalid" : undefined,
          };
    if (kind === "setup needed")
      routes["/api/builderlab/identity"] = () => ({
        error: { setup_needed: true },
      });
    render(
      <HostedCommunities
        api={brokerApi}
        active={() => true}
        onOverview={overview}
      />,
    );
    await waitFor(() =>
      expect(overview).toHaveBeenLastCalledWith({ kind: "empty" }),
    );
  },
);

it("keeps a failed hosted collection read separate from an empty result", async () => {
  let release!: (value: unknown) => void;
  const list = new Promise((resolve) => {
    release = resolve;
  });
  routes["/api/builderlab/list"] = () => list;
  renderCard();
  try {
    await waitFor(() =>
      expect(calls.some(([url]) => url === "/api/builderlab/list")).toBe(true),
    );
    expect(
      screen.queryByText("0 of 5 communities used"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Create community" }),
    ).toBeDisabled();
  } finally {
    release({ error: { message: "List unavailable" } });
  }
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "List unavailable",
  );
  expect(screen.queryByText("0 of 5 communities used")).not.toBeInTheDocument();
  routes["/api/builderlab/list"] = () => ({
    communities: [],
    quota_used: 0,
    quota_limit: 5,
    can_create: true,
  });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await openCreate();
  expect(await screen.findByText("0 of 5 communities used")).toBeVisible();
  expect(
    screen.getByRole("textbox", { name: "Community address" }),
  ).toBeEnabled();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

const archived = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "north",
  normalized_host: "North.communities.buzz.xyz",
  archived_at: "2026-09-24",
};
it("does not offer Connect or stale owner actions on an initial unauthorized load", async () => {
  routes["/api/builderlab/identity"] = () => ({
    error: { code: "unauthorized" },
  });
  routes["/api/builderlab/list"] = () => ({ error: { code: "unauthorized" } });
  renderCard();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This Builderlab account can't manage Buzz identities right now. Try signing in again.",
  );
  expect(
    screen.queryByRole("button", { name: "Connect Buzz identity" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: /^More actions for / }),
  ).not.toBeInTheDocument();
});

it.each([
  ["absent", {}],
  ["incomplete", { quota_used: 5, quota_limit: 5 }],
  ["malformed", { quota_used: "5", quota_limit: 5, can_create: false }],
])(
  "keeps Create available when the quota projection is %s",
  async (_label, projection) => {
    routes["/api/builderlab/list"] = () => ({
      communities: Array.from({ length: 5 }, (_, index) => ({
        id: `c${index}`,
        name: `c${index}`,
        normalized_host: `c${index}.communities.buzz.xyz`,
      })),
      ...projection,
    });
    renderCard();
    const input = await openCreate();
    await waitFor(() => expect(input).toBeEnabled());
    expect(screen.queryByText(/quota unavailable/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/\d+ of \d+ used/)).not.toBeInTheDocument();
    expect(screen.queryByText(/reached the limit/)).not.toBeInTheDocument();
  },
);

it("shows the server's limit_reached message when quota is absent", async () => {
  routes["/api/builderlab/list"] = () => ({ communities: [] });
  routes["/api/builderlab/availability"] = () => ({ available: true });
  routes["/api/builderlab/create"] = () =>
    Response.json({ error: { code: "limit_reached" } }, { status: 409 });
  renderCard();
  const input = await openCreate();
  await waitFor(() => expect(input).toBeEnabled());
  vi.useFakeTimers();
  fireEvent.change(input, { target: { value: "north" } });
  await act(() => vi.advanceTimersByTimeAsync(500));
  vi.useRealTimers();
  expect(await screen.findByText("That address is available.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Create community" }));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("You've reached your community limit.");
  expect(alert).not.toHaveTextContent(/\d/);
  expect(alert).not.toHaveTextContent("limit of 5");
  expect(calls).toContainEqual(["/api/builderlab/create", { name: "north" }]);
});

it("uses valid projected limit for a server limit_reached create error", async () => {
  routes["/api/builderlab/list"] = () => ({
    communities: [],
    quota_used: 0,
    quota_limit: 7,
    can_create: true,
  });
  routes["/api/builderlab/availability"] = () => ({ available: true });
  routes["/api/builderlab/create"] = () =>
    Response.json({ error: { code: "limit_reached" } }, { status: 409 });
  renderCard();
  const input = await openCreate();
  await waitFor(() => expect(input).toBeEnabled());
  vi.useFakeTimers();
  fireEvent.change(input, { target: { value: "north" } });
  await act(() => vi.advanceTimersByTimeAsync(500));
  vi.useRealTimers();
  fireEvent.click(screen.getByRole("button", { name: "Create community" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "You've reached your limit of 7 communities.",
  );
});

it("filters communities by state and searches names and hosts without changing quota", async () => {
  routes["/api/builderlab/list"] = () => ({
    communities: [
      { ...archived, archived_at: null },
      {
        ...archived,
        id: "south",
        name: "South",
        normalized_host: "south.communities.buzz.xyz",
      },
    ],
    quota_used: 2,
    quota_limit: 5,
    can_create: true,
  });
  renderCard();
  expect(await screen.findByText("north")).toBeVisible();
  expect(screen.queryByText("South")).not.toBeInTheDocument();
  const search = screen.getByRole("searchbox", { name: "Search communities" });
  await userEvent.type(search, "NORTH.COMMUNITIES");
  expect(screen.getByText("north")).toBeVisible();
  await userEvent.click(screen.getByRole("tab", { name: "Archived" }));
  expect(screen.getByText("No communities match your search.")).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: "Clear search communities" }),
  );
  expect(screen.getByText("South")).toBeVisible();
  expect(screen.queryByText("north")).not.toBeInTheDocument();
  await openCreate();
  expect(screen.getByText("2 of 5 communities used")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await userEvent.click(
    screen.getByRole("button", { name: "More actions for South" }),
  );
  expect(
    await screen.findByRole("menuitem", { name: "Unarchive" }),
  ).toBeVisible();
  expect(
    screen.queryByRole("menuitem", { name: "Archive" }),
  ).not.toBeInTheDocument();
  // Deletion is web-only: the app links an archived row to the web console.
  expect(
    screen.getByRole("menuitem", { name: "Delete on the web" }),
  ).toHaveAttribute("href", "https://app.builderlab.xyz/buzz");
  await userEvent.keyboard("{Escape}");
  await userEvent.click(screen.getByRole("tab", { name: "Active" }));
  await userEvent.click(
    screen.getByRole("button", { name: "More actions for north" }),
  );
  expect(
    await screen.findByRole("menuitem", { name: "Archive" }),
  ).toBeVisible();
  expect(
    screen.queryByRole("menuitem", { name: /Delete/ }),
  ).not.toBeInTheDocument();
});

it("shares owned/newer active previews and refreshes them on focus", async () => {
  const overview = vi.fn();
  const rows = [
    {
      id: "older",
      name: "Older",
      owner_pubkey: local,
      created_at: "2026-01-01",
    },
    {
      id: "other",
      name: "Other",
      owner_pubkey: other,
      created_at: "2026-03-01",
    },
    {
      id: "newer",
      name: "Newer",
      owner_pubkey: local,
      created_at: "2026-02-01",
    },
    { id: "archived", name: "Archived", archived_at: "2026-04-01" },
  ];
  routes["/api/builderlab/list"] = () => ({
    communities: rows,
    quota_used: 4,
    quota_limit: 5,
    can_create: true,
  });
  render(
    <HostedCommunities
      api={brokerApi}
      active={() => true}
      onOverview={overview}
    />,
  );
  expect(overview).toHaveBeenLastCalledWith({ kind: "pending" });
  await waitFor(() =>
    expect(overview).toHaveBeenLastCalledWith({
      kind: "filled",
      items: [
        { key: "newer", label: "Newer" },
        { key: "older", label: "Older" },
        { key: "other", label: "Other" },
      ],
    }),
  );
  expect(calls.filter(([url]) => url === "/api/builderlab/list")).toHaveLength(
    1,
  );
  let release!: (reply: unknown) => void;
  routes["/api/builderlab/list"] = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  fireEvent.focus(window);
  await waitFor(() => expect(release).toBeTypeOf("function"));
  try {
    expect(
      screen.getByRole("button", { name: "Create community" }),
    ).toBeEnabled();
    expect(screen.getByRole("region", { name: "Communities" })).toHaveAttribute(
      "aria-busy",
      "false",
    );
    await openCreate();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  } finally {
    await act(async () => {
      release(Response.json({ error: "offline" }, { status: 503 }));
    });
  }
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByText("Newer")).toBeVisible();
  await openCreate();
  fireEvent.focus(window);
  await userEvent.keyboard("{Escape}");
  expect(calls.filter(([url]) => url === "/api/builderlab/list")).toHaveLength(
    2,
  );
  routes["/api/builderlab/list"] = () => ({
    communities: [],
    quota_used: 0,
    quota_limit: 5,
    can_create: true,
  });
  fireEvent.focus(window);
  await waitFor(() =>
    expect(overview).toHaveBeenLastCalledWith({ kind: "empty" }),
  );
  expect(calls.filter(([url]) => url === "/api/builderlab/list")).toHaveLength(
    3,
  );
});
