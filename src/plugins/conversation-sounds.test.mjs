// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { PluginRuntime } from "./runtime.ts";
import { NotificationsService } from "../features/notifications/service.ts";
import { createNotificationPreferences } from "../features/notifications/preferences.ts";
import { provideNavigation } from "../features/navigation/service.ts";
import { ConversationService } from "../features/conversation/service.tsx";
import { provideRelay } from "../features/relay/service.ts";
import * as readStateStorage from "../features/relay/read-state-storage.ts";
import {
  bindMessageNotifications,
  notificationAuthorized,
} from "../features/notifications/messages.ts";
import {
  keypair,
  metadata,
  message,
  roster,
} from "../features/relay/testing.ts";
import { ChannelSettingsPanel } from "../bundled/channels/ChannelSettingsPanel.tsx";
import { SettingsCardsService } from "../features/settings/service.ts";
import { pluginUi } from "../features/plugin-ui/service.tsx";
import * as plugin from "../../examples/plugins/conversation-sounds/plugin.js";
import manifest from "../../examples/plugins/conversation-sounds/manifest.json";

const roots = [];
afterEach(async () => {
  cleanup();
  for (const root of roots.splice(0)) await root.fiber.dispose();
  vi.restoreAllMocks();
  localStorage.clear();
});
const storageKey = (viewer, origin, id) =>
  `local.conversation-sounds.v1:${JSON.stringify([viewer, origin, id])}`;
async function harness() {
  const root = new Context();
  roots.push(root);
  const runtime = new PluginRuntime(root, async () => plugin);
  root.effect(() => () => runtime.dispose());
  root.provide("react", React);
  root.provide("ui", pluginUi);
  const relayListeners = new Set();
  const viewer = "a".repeat(64);
  const origin = "https://community.example.org";
  const rows = [
    { id: "alpha", name: "Alpha", channelType: "stream", members: [viewer] },
    { id: "beta", name: "Beta", channelType: "dm", members: [viewer] },
    { id: "retired", name: "Retired", archived: true, members: [viewer] },
  ];
  let list = { status: "ready", channels: rows };
  const listListeners = new Set();
  let owner = {
    viewer,
    origin,
    status: "ready",
    session: {
      channels: {
        list: () => list,
        subscribeList(listener) {
          listListeners.add(listener);
          return () => listListeners.delete(listener);
        },
      },
    },
  };
  root.provide("relay", {
    snapshot: () => owner,
    subscribe(listener) {
      relayListeners.add(listener);
      return () => relayListeners.delete(listener);
    },
  });
  const cards = new SettingsCardsService(root);
  const conversation = new ConversationService(root);
  const plays = [];
  const previewStop = vi.fn();
  const preview = vi.fn(() => ({
    stop: previewStop,
    finished: new Promise(() => {}),
  }));
  const show = vi.fn(async () => {});
  const service = new NotificationsService(
    root,
    provideNavigation(root).navigation,
    {
      label: "Test",
      permission: async () => "granted",
      requestPermission: async () => "granted",
      show,
      dispose() {},
    },
    createNotificationPreferences(window),
    () => true,
    (name) => plays.push(name),
    () => true,
    preview,
  );
  service.selectViewer(viewer);
  const info = {
    manifest,
    enabled: true,
    source: "external",
    revision: "test",
    previous: null,
    error: null,
    reloadable: true,
  };
  const install = async () => {
    runtime.reconcile([info]);
    await waitFor(() =>
      expect(conversation.detailsRows.snapshot()).toHaveLength(1),
    );
    expect(cards.snapshot()).toHaveLength(0);
  };
  await install();
  return {
    viewer,
    origin,
    preview,
    previewStop,
    service,
    show,
    plays,
    mount: (id = "alpha") => {
      const panel = (id) =>
        React.createElement(ChannelSettingsPanel, {
          scope: `${owner.viewer}:${owner.origin}`,
          channel: rows.find((row) => row.id === id),
          session: owner.session,
          close() {},
          detailsRows: conversation.detailsRows,
        });
      const view = render(panel(id));
      return { ...view, open: (id) => view.rerender(panel(id)) };
    },
    install,
    async disable() {
      await act(async () => {
        runtime.reconcile([]);
      });
      await waitFor(() =>
        expect(conversation.detailsRows.snapshot()).toHaveLength(0),
      );
    },
    revoke(id) {
      list = {
        ...list,
        channels: list.channels.map((row) =>
          row.id === id ? { ...row, members: [] } : row,
        ),
      };
      for (const listener of listListeners) listener();
    },
    switchOrigin(next) {
      owner = { ...owner, origin: next };
      for (const listener of relayListeners) listener();
    },
    async notify(id, category = "mention", sourceKey = crypto.randomUUID()) {
      const before = show.mock.calls.length;
      await service.admit(
        category,
        "Notification",
        {
          sourceKey,
          target: {
            version: 1,
            kind: "conversation",
            scope: { viewer, communityOrigin: owner.origin },
            channelId: id,
          },
        },
        () => true,
      );
      await waitFor(() => expect(show).toHaveBeenCalledTimes(before + 1));
    },
  };
}
async function choose(label, option) {
  const user = userEvent.setup();
  await user.click(screen.getByRole("combobox", { name: label }));
  await user.click(
    await screen.findByRole("option", { name: option, exact: true }),
  );
}

it("runs the actual external plugin through the host: independent channel/DM choices, platform acceptance, persistence and disable", async () => {
  const t = await harness();
  t.service.updatePreferences({
    sounds: {
      mention: "doop",
      direct: "unison",
      thread: "dng",
      agent: "doodone",
    },
  });
  const defaults = t.service.snapshot().preferences;
  let view = t.mount();
  await choose("Custom channel sound", "ping");
  view.open("beta");
  await choose("Notification sound", "boo");
  expect(t.preview).toHaveBeenLastCalledWith("boo");
  await t.notify("alpha");
  await t.notify("alpha", "thread");
  await t.notify("alpha", "channel-posts");
  await t.notify("beta", "direct");
  await waitFor(() => expect(t.plays).toEqual(["ping", "ping", "ping", "boo"]));
  expect(t.show).toHaveBeenCalledTimes(4);
  view.unmount();
  expect(t.previewStop).toHaveBeenCalled();
  await t.disable();
  await t.install();
  view = t.mount();
  expect(
    screen.getByRole("combobox", { name: "Custom channel sound" }),
  ).toHaveTextContent("ping");
  await choose("Custom channel sound", "Use default");
  await t.notify("alpha");
  await waitFor(() => expect(t.plays.at(-1)).toBe("doop"));
  await t.notify("alpha", "thread");
  await waitFor(() => expect(t.plays.at(-1)).toBe("dng"));
  expect(t.service.snapshot().preferences).toEqual(defaults);
  await t.disable();
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  await t.notify("beta", "direct");
  await waitFor(() => expect(t.plays.at(-1)).toBe("unison"));
});

it("matches a choice saved in real session details to a real incoming channel notification", async () => {
  // Keep read-state disk I/O in memory while exercising the real relay owner,
  // unread policy, incoming producer, plugin persistence and audio decision.
  vi.spyOn(readStateStorage, "browserReadStateStorage").mockImplementation(
    () => {
      let saved;
      return {
        capture: async () => saved,
        async update(change) {
          saved = change(saved);
          return saved;
        },
        close() {},
      };
    },
  );
  const root = new Context();
  roots.push(root);
  const runtime = new PluginRuntime(root, async () => plugin);
  root.effect(() => () => runtime.dispose());
  root.provide("react", React);
  root.provide("ui", pluginUi);
  const conversation = new ConversationService(root);
  const viewer = keypair();
  const peer = keypair();
  const relayKey = keypair();
  let incoming;
  const relay = provideRelay(root, async () => ({
    viewer: viewer.pubkey,
    relayAuthor: relayKey.pubkey,
    scope: "https://community.example.org",
    query: async () => [],
    media: () => undefined,
    subscribe(callbacks) {
      incoming = callbacks;
      return { update() {}, retry() {}, dispose() {} };
    },
  }));
  await waitFor(() => expect(relay.snapshot().status).toBe("ready"));
  // The producer normalizes the selected community independently of the
  // relay snapshot the plugin uses to save. Never construct its target here.
  const selected = "wss://COMMUNITY.EXAMPLE.ORG:443/";
  const communities = {
    relay,
    snapshot: () => ({
      status: "ready",
      viewer: viewer.pubkey,
      selected,
      memberships: [{ id: selected, name: "Example" }],
    }),
    subscribe: () => () => {},
    held: () => [selected],
    subscribeHeld: (listener) => relay.subscribe(listener),
    retained: ({ viewer: heldViewer, communityOrigin }) => {
      const state = relay.snapshot();
      return state.viewer === heldViewer && state.origin === communityOrigin
        ? state
        : undefined;
    },
  };
  const plays = [];
  const show = vi.fn(async () => {});
  const notifications = new NotificationsService(
    root,
    provideNavigation(root).navigation,
    {
      label: "Test",
      permission: async () => "granted",
      requestPermission: async () => "granted",
      show,
      dispose() {},
    },
    createNotificationPreferences(window),
    (target) => notificationAuthorized(communities, target),
    (name) => plays.push(name),
    () => true,
    () => ({ stop() {}, finished: new Promise(() => {}) }),
  );
  root.effect(() => bindMessageNotifications(notifications, communities));
  incoming.receive([
    roster(relayKey, "room", [viewer.pubkey, peer.pubkey]),
    metadata(relayKey, "room", "Room", 1_700_000_000, [["t", "stream"]]),
  ]);
  const session = relay.snapshot().session;
  await waitFor(() => expect(session.channels.list().status).toBe("ready"));
  runtime.reconcile([
    {
      manifest,
      enabled: true,
      source: "external",
      revision: "test",
      previous: null,
      error: null,
      reloadable: true,
    },
  ]);
  await waitFor(() =>
    expect(conversation.detailsRows.snapshot()).toHaveLength(1),
  );
  render(
    React.createElement(ChannelSettingsPanel, {
      scope: relay.snapshot().scope,
      session,
      channel: session.channels
        .list()
        .channels.find((row) => row.id === "room"),
      close() {},
      detailsRows: conversation.detailsRows,
    }),
  );
  notifications.updatePreferences({ sounds: { mention: "doop" } });
  await choose("Custom channel sound", "ping");
  const notify = (text) =>
    incoming.receive(
      [
        message(peer, "room", text, Math.floor(Date.now() / 1000), [
          ["p", viewer.pubkey],
        ]),
      ],
      { phase: "live", channelId: "room" },
    );
  notify("First mention");
  await waitFor(() => expect(plays).toEqual(["ping"]));
  await choose("Custom channel sound", "Use default");
  notify("Next mention");
  await waitFor(() => expect(plays).toEqual(["ping", "doop"]));
  expect(show).toHaveBeenCalledTimes(2);
});

it("keeps an unsaved choice active, reports the failure and retries without losing another conversation", async () => {
  const t = await harness();
  const view = t.mount();
  const write = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(() => {
      throw new Error("Disk full");
    });
  await choose("Custom channel sound", "ping");
  expect(screen.getByRole("alert")).toHaveTextContent("could not be saved");
  await t.notify("alpha");
  await waitFor(() => expect(t.plays).toEqual(["ping"]));
  write.mockRestore();
  await userEvent.click(screen.getByRole("button", { name: "Retry saving" }));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(localStorage.getItem(storageKey(t.viewer, t.origin, "alpha"))).toBe(
    "ping",
  );
  view.open("beta");
  await choose("Notification sound", "bong");
  expect(localStorage.getItem(storageKey(t.viewer, t.origin, "alpha"))).toBe(
    "ping",
  );
});

it("separates community/account keys, ignores corrupt or retired values and responds to another window", async () => {
  const t = await harness();
  localStorage.setItem(storageKey(t.viewer, t.origin, "alpha"), "silent");
  localStorage.setItem(storageKey("b".repeat(64), t.origin, "alpha"), "ping");
  t.mount();
  const sound = screen.getByRole("combobox", { name: "Custom channel sound" });
  expect(sound).toHaveTextContent("Use default");
  const key = storageKey(t.viewer, t.origin, "alpha");
  act(() => {
    localStorage.setItem(key, "boo");
    window.dispatchEvent(
      new StorageEvent("storage", { key, storageArea: localStorage }),
    );
  });
  expect(sound).toHaveTextContent("boo");
  await t.notify("alpha");
  await waitFor(() => expect(t.plays.at(-1)).toBe("boo"));
  act(() => t.switchOrigin("https://other.example.org"));
  expect(
    screen.getByRole("combobox", { name: "Custom channel sound" }),
  ).toHaveTextContent("Use default");
  await t.notify("alpha");
  await waitFor(() => expect(t.plays.at(-1)).toBe("flutter"));
  await choose("Custom channel sound", "ping");
  const stops = t.previewStop.mock.calls.length;
  act(() => t.revoke("alpha"));
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  expect(t.previewStop.mock.calls.length).toBeGreaterThan(stops);
});

it("refuses an older host rather than pretending saved sound choices will work", () => {
  expect(() =>
    plugin.apply({
      react: React,
      notifications: {},
      reflect: { get: () => pluginUi },
    }),
  ).toThrow("sound-selector API");
  expect(() =>
    plugin.apply({
      react: React,
      notifications: { soundSelector() {}, soundNames() {}, previewSound() {} },
      conversation: {},
      reflect: { get: () => pluginUi },
    }),
  ).toThrow("conversation details rows");
});
