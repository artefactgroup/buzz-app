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
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
  keypair,
  nativeSignatureChecks,
  signed,
} from "../features/relay/testing";
import { stubAvatarBrowserApis } from "../features/agents/avatar-testing";
import type { RelayEvent } from "../features/relay/events";
import type { Context } from "@deepseek-ai/cordis";
import {
  parseOpenTarget,
  type OpenTarget,
} from "../features/navigation/targets";
import type { SessionSnapshot } from "../features/federated-identity/service";
import { App } from "./App";
import { createServices, type AppServices } from "./services";
import { shellSnapshot } from "./navigation";
import { createNavigationController } from "../features/navigation/controller";
import {
  createMemoryHistory,
  homeTarget,
} from "../features/navigation/history";

/** Any variant of the App-owned "page couldn't open" card. */
const pageFailure =
  /^(This page isn’t available|Can’t connect|You don’t have access to this|This link doesn’t work)$/;

const activation = vi.hoisted(() => {
  const gate = {
    held: Promise.resolve(),
    release: () => {},
    reset() {
      gate.held = new Promise<void>((resolve) => {
        gate.release = resolve;
      });
    },
  };
  return gate;
});
vi.mock("../bundled", async () => ({
  bundledPlugins: [
    {
      manifest: { id: "buzz.moderation", name: "Moderation", apiVersion: 1 },
      module: await import("../bundled/moderation"),
    },
    {
      manifest: { id: "test.gated", name: "Gated", apiVersion: 1 },
      module: {
        inject: ["settingsCards", "agents"],
        async apply(ctx: Context) {
          await activation.held;
          ctx.settingsCards.register({
            id: "card",
            title: "Gated card",
            group: "Communities",
            component: () => <p>Gated card body</p>,
          });
          const state = { readiness: "ready" as const };
          ctx.agents.register({
            id: "provider",
            title: "Gated provider",
            defaults: () => ({ config: {} }),
            provider: {
              snapshot: () => state,
              subscribe: () => () => {},
              check() {},
              DialogBody: () => <p>Gated provider controls</p>,
            },
          });
        },
      },
    },
  ],
}));
// jsdom has no media queries; responsive geometry is covered in browser tests.
beforeEach(() => {
  activation.reset();
  vi.stubGlobal("matchMedia", (media: string) => ({
    media,
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
});
let services: AppServices | undefined;
afterEach(async () => {
  activation.release();
  cleanup();
  await services?.dispose();
  services = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

it("waits for a starting plugin before opening its addressed Settings card", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const target = { version: 1, kind: "settings", section: "test.gated/card" };
  window.history.replaceState(
    null,
    "",
    `/#buzz=${encodeURIComponent(JSON.stringify(target))}`,
  );
  const current = createServices();
  services = current;
  render(<App services={current} />);
  try {
    await waitFor(() =>
      expect(current.plugins.snapshot().activation["test.gated"]?.status).toBe(
        "starting",
      ),
    );
    expect(current.navigation.snapshot().status).not.toBe("failed");
    expect(screen.queryByText(pageFailure)).not.toBeInTheDocument();
  } finally {
    await act(async () => activation.release());
  }
  expect(await screen.findByText("Gated card body")).toBeVisible();
  expect(current.navigation.snapshot().status).toBe("opened");
});

it("waits for a cold Settings provider address until its plugin registers", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const target = {
    version: 1,
    kind: "settings",
    section: "agents",
    provider: "test.gated/provider",
  };
  window.history.replaceState(
    null,
    "",
    `/#buzz=${encodeURIComponent(JSON.stringify(target))}`,
  );
  const current = createServices();
  services = current;
  render(<App services={current} />);
  try {
    await waitFor(() =>
      expect(current.plugins.snapshot().activation["test.gated"]?.status).toBe(
        "starting",
      ),
    );
    expect(current.navigation.snapshot().status).toBe("opening");
    expect(screen.queryByText(pageFailure)).toBeNull();
  } finally {
    await act(async () => activation.release());
  }
  expect(
    await screen.findByRole("dialog", { name: "Gated provider" }),
  ).toBeVisible();
  await waitFor(() =>
    expect(current.navigation.snapshot().status).toBe("opened"),
  );
  await act(async () => {
    await current.plugins.change("disable", "test.gated");
  });
  expect(await screen.findByText(pageFailure)).toBeVisible();
});

it("Back closes a Settings provider while leaving Settings open and Forward reopens it", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  activation.release();
  const current = createServices();
  services = current;
  render(<App services={current} />);
  await waitFor(() =>
    expect(current.navigation.snapshot().status).not.toBe("pending"),
  );
  void current.navigation.open({
    version: 1,
    kind: "settings",
    section: "agents",
  });
  const trigger = await screen.findByRole("button", {
    name: "Gated provider, ready",
  });
  const agentSetup = current.navigation.snapshot().entry.target;
  expect(agentSetup).not.toHaveProperty("provider");
  fireEvent.click(trigger);
  const provider = await screen.findByRole("dialog", {
    name: "Gated provider",
  });
  expect(provider).toHaveAttribute("data-navigation-visit");
  expect(current.navigation.snapshot().entry.target).toEqual({
    ...agentSetup,
    provider: "test.gated/provider",
  });
  expect(fireEvent.keyDown(provider, { ctrlKey: true, key: "[" })).toBe(false);
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Gated provider" })).toBeNull(),
  );
  expect(screen.getByRole("dialog", { name: "Settings" })).toBeVisible();
  expect(current.navigation.snapshot().entry.target).toEqual(agentSetup);
  fireEvent.keyDown(screen.getByRole("dialog", { name: "Settings" }), {
    ctrlKey: true,
    key: "]",
  });
  expect(
    await screen.findByRole("dialog", { name: "Gated provider" }),
  ).toBeVisible();
  expect(current.navigation.snapshot().entry.target).toEqual({
    ...agentSetup,
    provider: "test.gated/provider",
  });
});

it("reports a settled plugin's absent Settings provider as unavailable", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  activation.release();
  const target = {
    version: 1,
    kind: "settings",
    section: "agents",
    provider: "test.gated/missing",
  };
  window.history.replaceState(
    null,
    "",
    `/#buzz=${encodeURIComponent(JSON.stringify(target))}`,
  );
  const current = createServices();
  services = current;
  render(<App services={current} />);
  await waitFor(() =>
    expect(current.plugins.snapshot().activation["test.gated"]?.status).toBe(
      "active",
    ),
  );
  expect(await screen.findByText(pageFailure)).toBeVisible();
  expect(current.navigation.snapshot()).toMatchObject({
    status: "failed",
    reason: "unavailable",
  });
});

it("leaves the app's own navigation as the way out when Messages itself is unavailable", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  activation.release();
  window.history.replaceState(
    null,
    "",
    `/#buzz=${encodeURIComponent(
      JSON.stringify({
        version: 1,
        kind: "page",
        pluginId: "buzz.channels",
        pageId: "channels",
        scope: null,
      }),
    )}`,
  );
  const current = createServices();
  services = current;
  render(<App services={current} />);
  expect(
    await screen.findByRole("heading", { name: "This page isn’t available" }),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Go to Messages" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Open Settings" })).toBeNull();
});

it("opens Pair mobile in Personal space with no saved communities", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const target = {
    version: 1,
    kind: "settings",
    section: "buzz.pairing/mobile",
    scope: null,
  };
  window.history.replaceState(
    null,
    "",
    `/#buzz=${encodeURIComponent(JSON.stringify(target))}`,
  );
  const current = createServices();
  services = current;
  render(<App services={current} />);
  expect(
    await screen.findByRole("heading", { name: "Pair mobile" }),
  ).toBeVisible();
  expect(current.communities.snapshot().memberships).toEqual([]);
  expect(current.communities.snapshot().selected).toBeNull();
  await waitFor(() =>
    expect(current.navigation.snapshot().status).toBe("opened"),
  );
  expect(current.navigation.snapshot().entry.target).toEqual(target);
  const [navigation] = screen.getAllByRole("navigation", {
    name: "Settings sections",
  });
  const group = within(navigation as HTMLElement)
    .getByText("Personal space")
    .closest("section");
  expect(group).not.toBeNull();
  expect(
    within(group as HTMLElement).getByRole("button", { name: "Pair mobile" }),
  ).toHaveAttribute("aria-current", "page");
});

const viewer = keypair();
const authority = keypair();
const primary = "https://membership-a.example";
const secondary = "https://membership-b.example";
const membershipTarget = {
  version: 1 as const,
  kind: "settings" as const,
  section: "buzz.moderation/membership",
  scope: { viewer: viewer.pubkey, communityOrigin: primary },
};
function membershipFixture() {
  stubAvatarBrowserApis();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubEnv("VITE_BUZZ_LIVE", "1");
  localStorage.setItem(
    `buzz-client.v1:${viewer.pubkey}`,
    JSON.stringify({
      profile: { name: "Fixture", picture: "" },
      memberships: [
        { id: primary, name: "Primary" },
        { id: secondary, name: "Secondary" },
      ],
      selected: secondary,
    }),
  );
  let respond: () => Promise<Response> = async () => Response.json([]);
  const rosterReads: string[] = [];
  let offline = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, options?: RequestInit) => {
      if (url.endsWith("/identity"))
        return Response.json({ viewer: viewer.pubkey });
      if (url.endsWith("/verify-signatures"))
        return Response.json(
          nativeSignatureChecks(JSON.parse(String(options?.body))),
        );
      const community = decodeURIComponent(url.split("/").at(-2) ?? "");
      if (url.endsWith("/session")) {
        if (offline)
          return Response.json({ error: "offline" }, { status: 503 });
        return Response.json({
          viewer: viewer.pubkey,
          relayAuthor: authority.pubkey,
          relayUrl: community,
        });
      }
      if (url.endsWith("/query")) {
        const filters = JSON.parse(String(options?.body));
        if (
          filters.some((filter: { kinds?: number[] }) =>
            filter.kinds?.includes(13534),
          )
        ) {
          rosterReads.push(community);
          return respond();
        }
        return Response.json([]);
      }
      return Response.json({});
    }),
  );
  const roster = (role: string): RelayEvent =>
    signed(authority, {
      kind: 13534,
      content: "",
      tags: [["member", viewer.pubkey, role]],
    });
  return {
    rosterReads,
    offline(value = true) {
      offline = value;
    },
    hold() {
      let release!: (role: string) => void;
      const response = new Promise<string>((resolve) => {
        release = resolve;
      });
      respond = async () => Response.json([roster(await response)]);
      return (role = "owner") => release(role);
    },
    fail() {
      respond = async () =>
        Response.json({ error: "offline" }, { status: 503 });
    },
    owner() {
      respond = async () => Response.json([roster("owner")]);
    },
  };
}
function restoreMembership() {
  window.history.replaceState(
    null,
    "",
    `/#buzz=${encodeURIComponent(JSON.stringify(membershipTarget))}`,
  );
  const current = createServices();
  services = current;
  render(<App services={current} />);
  return current;
}
function expectPending(current: AppServices) {
  expect(current.navigation.snapshot().status).toBe("opening");
  expect(
    document.querySelector('.page-status [aria-busy="true"]'),
  ).not.toBeNull();
  expect(screen.queryByText(pageFailure)).toBeNull();
  expect(screen.queryByRole("button", { name: "Membership" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Profile" })).toBeNull();
}
it("restores a scoped Membership URL only after its verified roster is applied", async () => {
  const fixture = membershipFixture();
  const release = fixture.hold();
  const current = restoreMembership();
  try {
    await waitFor(() => expect(fixture.rosterReads).toContain(primary));
    expect(current.communities.snapshot().selected).toBe(primary);
    expectPending(current);
  } finally {
    await act(async () => release());
  }
  expect(
    await screen.findByRole("heading", { name: "Membership" }),
  ).toBeVisible();
  await waitFor(() =>
    expect(current.navigation.snapshot().status).toBe("opened"),
  );
});
it("reselects and reauthorizes Membership when Back returns from another community", async () => {
  const fixture = membershipFixture();
  fixture.owner();
  const current = restoreMembership();
  await screen.findByRole("heading", { name: "Membership" });
  await act(async () => {
    current.communities.select(secondary);
    void current.navigation.open({
      version: 1,
      kind: "settings",
      section: "appearance",
      scope: { viewer: viewer.pubkey, communityOrigin: secondary },
    });
  });
  await waitFor(() =>
    expect(current.navigation.snapshot().status).toBe("opened"),
  );
  const before = fixture.rosterReads.length;
  const release = fixture.hold();
  try {
    act(() => current.navigation.back());
    await waitFor(() =>
      expect(fixture.rosterReads.length).toBeGreaterThan(before),
    );
    expect(current.communities.snapshot().selected).toBe(primary);
    expectPending(current);
  } finally {
    await act(async () => release());
  }
  expect(
    await screen.findByRole("heading", { name: "Membership" }),
  ).toBeVisible();
  await waitFor(() =>
    expect(current.navigation.snapshot().status).toBe("opened"),
  );
});
it("fails a completed ordinary-member read without exposing Membership", async () => {
  const fixture = membershipFixture();
  const release = fixture.hold();
  const current = restoreMembership();
  try {
    await waitFor(() => expect(fixture.rosterReads).toContain(primary));
  } finally {
    await act(async () => release("member"));
  }
  await waitFor(() =>
    expect(current.navigation.snapshot().status).toBe("failed"),
  );
  expect(screen.getByText(pageFailure)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Membership" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "Membership" })).toBeNull();
});
it.each([true, false])(
  "Retry navigation refreshes permission and hands off only its own focus (focused: %s)",
  async (focused) => {
    const fixture = membershipFixture();
    fixture.fail();
    const current = restoreMembership();
    const retry = await screen.findByRole("button", {
      name: "Try again",
    });
    const main = document.getElementById("settings-content");
    if (!main) throw new Error("Missing Settings content focus target");
    const elsewhere = screen.getByRole("button", { name: "Close Settings" });
    (focused ? retry : elsewhere).focus();
    const before = fixture.rosterReads.length;
    expect(before).toBeGreaterThan(0);
    const release = fixture.hold();
    try {
      fireEvent.click(retry);
      expect(focused ? main : elsewhere).toHaveFocus();
      await waitFor(() =>
        expect(fixture.rosterReads.length).toBeGreaterThan(before),
      );
      expectPending(current);
      expect(focused ? main : elsewhere).toHaveFocus();
    } finally {
      await act(async () => release());
    }
    expect(
      await screen.findByRole("heading", { name: "Membership" }),
    ).toBeVisible();
    await waitFor(() =>
      expect(current.navigation.snapshot().status).toBe("opened"),
    );
  },
);

it("reconnects the selected Membership community after its transport fails", async () => {
  const fixture = membershipFixture();
  fixture.offline();
  fixture.owner();
  const current = restoreMembership();
  await screen.findByRole("button", { name: "Try again" });
  expect(current.communities.snapshot().selected).toBe(primary);
  expect(current.relay.snapshot().status).toBe("error");
  const retry = vi.spyOn(current.relay, "tryAgain");
  fixture.offline(false);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("heading", { name: "Membership" });
  // The route and its relay both retry; the relay joins the second call.
  expect(retry).toHaveBeenCalled();
  expect(current.navigation.snapshot().status).toBe("opened");
});
it("does not reconnect an unrelated community when the addressed Settings scope is denied", async () => {
  const fixture = membershipFixture();
  fixture.offline();
  const current = restoreMembership();
  await screen.findByRole("button", { name: "Try again" });
  const retry = vi.spyOn(current.relay, "tryAgain");
  act(() => {
    void current.navigation.open({
      ...membershipTarget,
      scope: { viewer: authority.pubkey, communityOrigin: primary },
    });
  });
  await waitFor(() =>
    expect(current.navigation.snapshot().reason).toBe("denied"),
  );
  // Retry cannot grant access, so the denied card offers only a way out.
  expect(
    await screen.findByRole("heading", {
      name: "You don’t have access to this",
    }),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(current.navigation.snapshot().reason).toBe("denied");
  expect(retry).not.toHaveBeenCalled();
});

it("keeps the confirmed departure mounted through removal, then opens Personal Profile", async () => {
  membershipFixture();
  const target = {
    ...membershipTarget,
    section: "leave-community",
  };
  window.history.replaceState(
    null,
    "",
    `/#buzz=${encodeURIComponent(JSON.stringify(target))}`,
  );
  const current = createServices();
  services = current;
  let finish!: () => void;
  const pendingCleanup = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const remove = current.communities.leave;
  vi.spyOn(current.communities, "leave").mockImplementation(async (...args) => {
    const result = remove(...args);
    await pendingCleanup;
    return result;
  });
  render(<App services={current} />);
  await screen.findByRole("heading", { name: "Leave or remove" });
  fireEvent.click(
    screen.getByRole("button", { name: "Remove from this device" }),
  );
  const dialog = await screen.findByRole("alertdialog");
  try {
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Remove from this device" }),
    );
    await waitFor(() =>
      expect(current.communities.snapshot().selected).toBeNull(),
    );
    expect(
      current.communities.snapshot().memberships.some((m) => m.id === primary),
    ).toBe(false);
    expect(dialog).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Cancel" }),
    ).toBeDisabled();
    expect(screen.queryByText(pageFailure)).toBeNull();
  } finally {
    await act(async () => finish());
  }
  await screen.findByRole("heading", { name: "Profile" });
  await waitFor(() =>
    expect(current.navigation.snapshot().entry.target).toEqual({
      version: 1,
      kind: "settings",
      section: "profile",
      scope: null,
    }),
  );
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.queryByText(pageFailure)).toBeNull();
  await waitFor(() =>
    expect(document.getElementById("settings-content")).toHaveFocus(),
  );
  // The presentation lease never makes a removed community navigable again.
  await act(async () => {
    void current.navigation.open(target);
  });
  await screen.findByText(pageFailure);
  expect(current.navigation.snapshot().reason).toBe("denied");
});

it("opens removed Messages settings links at Appearance without adding a navigation entry", async () => {
  // jsdom does not measure layout; this test exercises route normalization, not geometry.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const target = {
    version: 1,
    kind: "settings",
    section: "buzz.channels/messages",
  };
  window.history.replaceState(
    null,
    "",
    `/#buzz=${encodeURIComponent(JSON.stringify(target))}`,
  );
  services = createServices();
  render(<App services={services} />);
  await screen.findByRole("heading", { name: "Conversations" });
  expect(
    screen.getByRole("combobox", { name: "Open threads in" }),
  ).toBeVisible();
  expect(
    screen.queryByRole("switch", { name: "Remember mentioned agents" }),
  ).not.toBeInTheDocument();
  await waitFor(() =>
    expect(services?.navigation.snapshot().status).toBe("opened"),
  );
  expect(services.navigation.snapshot().entry.target).toEqual({
    ...target,
    section: "appearance",
  });
  expect(screen.queryByRole("button", { name: "Messages" })).toBeNull();
});

it("keeps a return path for addressed plugin settings through Back and Forward", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  activation.release();
  const current = createServices();
  services = current;
  render(<App services={current} />);
  await waitFor(() =>
    expect(current.navigation.snapshot().status).not.toBe("pending"),
  );
  const target = {
    version: 1,
    kind: "settings",
    section: "plugins",
    pluginId: "test.gated",
    scope: null,
  } as const;
  const list = {
    version: 1,
    kind: "settings",
    section: "plugins",
    scope: null,
  } as const;
  void current.navigation.open(list);
  await screen.findByRole("region", { name: "Plugins" });
  await waitFor(() =>
    expect(current.navigation.snapshot().status).toBe("opened"),
  );
  void current.navigation.open(target);
  expect(
    await screen.findByRole("complementary", { name: "Gated details" }),
  ).toBeVisible();
  current.navigation.back();
  await waitFor(() =>
    expect(current.navigation.snapshot().entry.target).toEqual(list),
  );
  await waitFor(() =>
    expect(
      screen.queryByRole("complementary", { name: "Gated details" }),
    ).not.toBeInTheDocument(),
  );
  current.navigation.forward();
  expect(
    await screen.findByRole("complementary", { name: "Gated details" }),
  ).toBeVisible();
});

it("retires addressed plugin details on Close while keeping the Plugins page", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  activation.release();
  const current = createServices();
  services = current;
  render(<App services={current} />);
  await waitFor(() =>
    expect(current.navigation.snapshot().status).not.toBe("pending"),
  );
  const target = {
    version: 1,
    kind: "settings",
    section: "plugins",
    pluginId: "test.gated",
    scope: null,
  } as const;
  const list = {
    version: 1,
    kind: "settings",
    section: "plugins",
    scope: null,
  } as const;
  void current.navigation.open(list);
  await screen.findByRole("region", { name: "Plugins" });
  await waitFor(() =>
    expect(current.navigation.snapshot().status).toBe("opened"),
  );
  // An earlier details visit stays behind Appearance; Close must retire it too.
  void current.navigation.open(target);
  await screen.findByRole("complementary", { name: "Gated details" });
  const appearance = { ...list, section: "appearance" };
  void current.navigation.open(appearance);
  await waitFor(() =>
    expect(current.navigation.snapshot().status).toBe("opened"),
  );
  void current.navigation.open(target);
  await screen.findByRole("complementary", { name: "Gated details" });
  fireEvent.click(
    within(screen.getByRole("dialog", { name: "Plugin details" })).getByRole(
      "button",
      { name: "Close" },
    ),
  );
  await waitFor(() =>
    expect(current.navigation.snapshot().entry.target).toEqual({
      version: 1,
      kind: "settings",
      section: "plugins",
      scope: null,
    }),
  );
  current.navigation.back();
  await waitFor(() =>
    expect(current.navigation.snapshot().entry.target).toEqual(appearance),
  );
  current.navigation.back();
  await waitFor(() =>
    expect(current.navigation.snapshot().entry.target).toEqual(list),
  );
  expect(
    screen.queryByRole("complementary", { name: "Gated details" }),
  ).not.toBeInTheDocument();
});

it("Back closes Settings onto the view beneath and Forward reopens it; other shortcuts stay blocked", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  activation.release();
  const current = createServices();
  services = current;
  render(<App services={current} />);
  // Whatever view the app settles on first lies beneath Settings.
  await waitFor(() =>
    expect(current.navigation.snapshot().status).not.toBe("pending"),
  );
  const beneath = current.navigation.snapshot().entry.target;
  const settings = { version: 1, kind: "settings", scope: null } as const;
  void current.navigation.open(settings);
  const dialog = await screen.findByRole("dialog", { name: "Settings" });
  expect(dialog).toHaveAttribute("data-navigation-visit");
  const key = (init: KeyboardEventInit) =>
    fireEvent.keyDown(screen.getByRole("button", { name: "Close Settings" }), {
      ctrlKey: true,
      ...init,
    });
  // Home is not a Back/Forward shortcut: Settings keeps today's modal policy.
  key({ key: "o", shiftKey: true });
  await act(async () => {});
  expect(screen.getByRole("dialog", { name: "Settings" })).toBeVisible();
  key({ key: "[" });
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull(),
  );
  expect(current.navigation.snapshot().entry.target).toEqual(beneath);
  fireEvent.keyDown(document.body, { ctrlKey: true, key: "]" });
  expect(await screen.findByRole("dialog", { name: "Settings" })).toBeVisible();
  await act(async () => {
    await current.navigation.open({
      ...settings,
      route: { version: 1, params: "invite" },
    });
  });
  fireEvent.click(screen.getByRole("button", { name: "Close Settings" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull(),
  );
  await act(async () => current.navigation.back());
  expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();
  await act(async () => current.navigation.forward());
  expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();
});

it("keeps the shell's snapshot when a visit opens, and follows any other change", () => {
  const host = createNavigationController(createMemoryHistory(homeTarget));
  const navigation = host.navigation;
  const view = shellSnapshot(navigation);
  void navigation.open({ version: 1, kind: "settings", section: "appearance" });
  const departed = navigation.snapshot().entry.id;
  void navigation.open({
    version: 1,
    kind: "page",
    pluginId: "test",
    pageId: "board",
  });
  const opening = view();
  host.complete(opening.attempt, { status: "opened" });
  expect(navigation.snapshot().status).toBe("opened");
  expect(view()).toBe(opening);
  // History that changes under the opened visit still reaches the shell.
  navigation.dismiss([departed], homeTarget);
  expect(view()).not.toBe(opening);
  expect(view()).toBe(navigation.snapshot());
  host.dispose();
});

/** Where Builderlab's Identity links open Settings. Like every link, it names
 * no community. */
const organizationSignIn = {
  version: 1,
  kind: "settings",
  section: "identity",
  part: "organization-sign-in",
} as const;

/** The app settled on the view Settings opens over; with that view and any
 * uncaught errors. `prepare` runs before the app first renders. */
async function startedApp(prepare?: (services: AppServices) => void) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  // Identity lands on Community sign-ins, which jsdom cannot scroll to; a
  // test that asserts on the landing stubs it first.
  HTMLElement.prototype.scrollIntoView ??= () => {};
  onTestFinished(() => {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });
  activation.release();
  const current = createServices();
  services = current;
  prepare?.(current);
  const errors: unknown[] = [];
  const record = (event: ErrorEvent) => errors.push(event.error);
  window.addEventListener("error", record);
  onTestFinished(() => window.removeEventListener("error", record));
  render(<App services={current} />);
  await waitFor(() =>
    expect(current.navigation.snapshot().status).not.toBe("pending"),
  );
  const beneath = current.navigation.snapshot().entry.target;
  return { current, beneath, errors };
}

/** Opens `target`; Settings, once it shows it. */
async function openSettings(current: AppServices, target: OpenTarget) {
  void current.navigation.open(target);
  await waitFor(() => {
    expect(current.navigation.snapshot().entry.target).toEqual(
      parseOpenTarget(target),
    );
    expect(current.navigation.snapshot().status).toBe("opened");
  });
  return screen.findByRole("dialog", { name: "Settings" });
}

/** Close retired the whole Settings visit: from where it closed to, neither
 * Back nor Forward has an entry left to reopen it. */
function expectSettingsRetired(current: AppServices) {
  expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();
  expect(current.navigation.snapshot().entry.target.kind).not.toBe("settings");
  expect(current.navigation.snapshot().canGoBack).toBe(false);
  expect(current.navigation.snapshot().canGoForward).toBe(false);
}

it.each(["Close Settings", "Escape"])(
  "closes Settings opened at Community sign-ins (%s)",
  async (close) => {
    const { current, beneath, errors } = await startedApp();
    await openSettings(current, organizationSignIn);
    if (close === "Escape")
      fireEvent.keyDown(document.activeElement ?? document.body, {
        key: "Escape",
      });
    else fireEvent.click(screen.getByRole("button", { name: close }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull(),
    );
    expect(current.navigation.snapshot().entry.target).toEqual(beneath);
    expectSettingsRetired(current);
    expect(errors).toEqual([]);
  },
);

it("keeps Community sign-ins through a section switch and Back, and still closes Settings", async () => {
  const { current, beneath, errors } = await startedApp();
  const dialog = await openSettings(current, organizationSignIn);
  fireEvent.click(within(dialog).getByRole("button", { name: "Appearance" }));
  await waitFor(() =>
    expect(current.navigation.snapshot().entry.target).toEqual({
      version: 1,
      kind: "settings",
      section: "appearance",
      scope: null,
    }),
  );
  current.navigation.back();
  await waitFor(() =>
    expect(current.navigation.snapshot().entry.target).toEqual(
      organizationSignIn,
    ),
  );
  current.navigation.forward();
  await waitFor(() =>
    expect(current.navigation.snapshot().entry.target).toMatchObject({
      section: "appearance",
    }),
  );
  // Close retires the Community sign-ins visit behind it as well, though
  // only the section names Personal space.
  fireEvent.click(screen.getByRole("button", { name: "Close Settings" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull(),
  );
  expect(current.navigation.snapshot().entry.target).toEqual(beneath);
  expectSettingsRetired(current);
  expect(errors).toEqual([]);
});

it.each([false, true])(
  "retires the sections behind a link to Settings, which names no community, on Close (in a community: %s)",
  async (community) => {
    if (community) membershipFixture();
    const { current, beneath, errors } = await startedApp();
    await openSettings(current, {
      version: 1,
      kind: "settings",
      section: "appearance",
      scope: community
        ? { viewer: viewer.pubkey, communityOrigin: secondary }
        : null,
    });
    await openSettings(current, organizationSignIn);
    fireEvent.click(screen.getByRole("button", { name: "Close Settings" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull(),
    );
    expect(current.navigation.snapshot().entry.target).toEqual(beneath);
    expectSettingsRetired(current);
    expect(errors).toEqual([]);
  },
);

it("focuses Community sign-ins when a link opens Settings there, and the dialog's initial focus leaves the landing in place", async () => {
  const scrollIntoView = vi.fn();
  HTMLElement.prototype.scrollIntoView = scrollIntoView;
  onTestFinished(() => {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });
  // Identity shows the section to a Buzz viewer.
  membershipFixture();
  const { current, errors } = await startedApp((services) => {
    const signedIn: SessionSnapshot = {
      ...services.federatedIdentity.snapshot(),
      status: "signed-in",
      authority: {
        id: "test",
        identityOrigin: "https://builderlab.example",
        apiBasePath: "/api/goose/",
        signIn: "on-demand",
        organization: null,
        communityHosts: [],
      },
      email: "a@example.com",
      failure: null,
    };
    vi.spyOn(services.federatedIdentity, "snapshot").mockReturnValue(signedIn);
  });
  // Opened from outside Settings, as an app panel's Open settings does.
  const dialog = await openSettings(current, organizationSignIn);
  const heading = within(dialog).getByRole("heading", {
    name: "Community sign-ins",
  });
  // The dialog places its initial focus after a microtask and a frame.
  for (let frame = 0; frame < 3; frame++)
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  expect(heading).toHaveFocus();
  expect(scrollIntoView.mock.contexts).toEqual([heading]);
  expect(
    within(dialog).getByRole("button", { name: "Sign out of organization" }),
  ).not.toHaveFocus();
  expect(errors).toEqual([]);
});

it("closes Settings back to an addressed Plugins page", async () => {
  const { current, errors } = await startedApp();
  const target = {
    version: 1,
    kind: "settings",
    section: "plugins",
    pluginImport: {
      repository: "https://example.com/p.git",
      reference: "main",
    },
  } as const;
  void current.navigation.open(target);
  await screen.findByRole("region", { name: "Plugins" });
  await waitFor(() =>
    expect(current.navigation.snapshot().status).toBe("opened"),
  );
  await openSettings(current, {
    version: 1,
    kind: "settings",
    section: "appearance",
  });
  fireEvent.click(screen.getByRole("button", { name: "Close Settings" }));
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull();
    expect(current.navigation.snapshot().entry.target).toEqual(target);
  });
  expect(screen.getByRole("region", { name: "Plugins" })).toBeVisible();
  expect(errors).toEqual([]);
});
