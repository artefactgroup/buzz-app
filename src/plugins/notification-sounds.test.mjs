// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { PluginRuntime } from "./runtime.ts";
import { NotificationsService } from "../features/notifications/service.ts";
import { createNotificationPreferences } from "../features/notifications/preferences.ts";
import { provideNavigation } from "../features/navigation/service.ts";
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

const roots = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await root.fiber.dispose();
  vi.restoreAllMocks();
  localStorage.clear();
});

it("matches a plugin's scoped sound choice to real incoming messages and restores category fallback", async () => {
  // Only disk, transport and OS/audio I/O are controlled. Targets come from
  // the real session, unread policy and incoming-notification producer.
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
  const choices = new Map();
  const keyFor = (viewer, origin, channelId) =>
    JSON.stringify([viewer, origin, channelId]);
  let ready = false;
  const runtime = new PluginRuntime(root, async () => ({
    inject: ["notifications", "relay"],
    apply(ctx) {
      const owner = ctx.relay.snapshot();
      choices.set(keyFor(owner.viewer, owner.origin, "room"), "ping");
      ctx.notifications.soundSelector({
        id: "choice",
        select({ target }) {
          return target.kind === "conversation" && target.scope
            ? choices.get(
                keyFor(
                  target.scope.viewer,
                  target.scope.communityOrigin,
                  target.channelId,
                ),
              )
            : undefined;
        },
      });
      ready = true;
    },
  }));
  root.effect(() => () => runtime.dispose());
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
  await vi.waitFor(() => expect(relay.snapshot().status).toBe("ready"));
  // The producer normalizes this community independently of the snapshot
  // the plugin uses for its choice. Never construct a notification target here.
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
  );
  root.effect(() => bindMessageNotifications(notifications, communities));
  incoming.receive([
    roster(relayKey, "room", [viewer.pubkey, peer.pubkey]),
    metadata(relayKey, "room", "Room", 1_700_000_000, [["t", "stream"]]),
  ]);
  await vi.waitFor(() =>
    expect(relay.snapshot().session.channels.list().status).toBe("ready"),
  );
  runtime.reconcile([
    {
      manifest: { id: "fixture.sound-choice", name: "Example", apiVersion: 1 },
      enabled: true,
      source: "external",
      revision: "test",
      previous: null,
      error: null,
      reloadable: true,
    },
  ]);
  await vi.waitFor(() => expect(ready).toBe(true));
  notifications.updatePreferences({ sounds: { mention: "doop" } });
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
  await vi.waitFor(() => expect(plays).toEqual(["ping"]));
  choices.clear();
  notify("Next mention");
  await vi.waitFor(() => expect(plays).toEqual(["ping", "doop"]));
  expect(show).toHaveBeenCalledTimes(2);
});
