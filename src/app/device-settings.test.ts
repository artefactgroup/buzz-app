// @vitest-environment jsdom
import { type Context as CordisContext, Context } from "@deepseek-ai/cordis";
import { afterEach, expect, it, vi } from "vitest";
import { PluginRuntime } from "../plugins/runtime";
import type { PluginInfo } from "../plugins/types";
import { createAppearance } from "../shared/theme/service";
import {
  type DeviceSettingKey,
  deviceSettings,
  provideDeviceSettings,
} from "./device-settings";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

/** Sets `key` to `value` as an agent's settings_set would. */
const set = (
  settings: ReturnType<typeof deviceSettings>,
  key: string,
  value: unknown,
) => settings.set(key, value);

it("offers appearance, clock, names and the message and agent preferences, and nothing else", () => {
  const appearance = createAppearance(window);
  const expected = [
    { key: "appearance.mode", value: "system", saved: true },
    { key: "appearance.interface_size", value: 100, saved: true },
    { key: "appearance.accent", value: "citrus", saved: true },
    { key: "appearance.vibe", value: "low", saved: true },
    { key: "appearance.message_width", value: "narrow", saved: true },
    { key: "conversations.message_density", value: "default", saved: true },
    {
      key: "conversations.profile_picture_size",
      value: "small",
      saved: true,
    },
    { key: "clock.hour_cycle", value: "system", saved: true },
    { key: "clock.seconds", value: false, saved: true },
    { key: "clock.message_timestamps", value: "show", saved: true },
    { key: "clock.local_time_details", value: true, saved: true },
    { key: "people.show_by", value: "username", saved: true },
    { key: "conversations.thread_placement", value: "inline", saved: true },

    {
      key: "conversations.latest_agent_message",
      value: "open",
      saved: true,
    },
    {
      key: "conversations.follow_up_behavior",
      value: "immediate",
      saved: true,
    },
    { key: "conversations.autocorrect", value: false, saved: true },
    { key: "conversations.disable_live_formatting", value: false, saved: true },
    { key: "conversations.convert_emoticons", value: true, saved: true },
    { key: "conversations.smooth_mouse_wheel", value: true, saved: true },
    { key: "agents.remember_mentioned", value: true, saved: true },
    { key: "search.unread_first", value: true, saved: true },
    { key: "search.message_sort", value: "relevance", saved: true },
  ] as const;
  type ExpectedKey = (typeof expected)[number]["key"];
  // Keep DeviceSettingKey narrowed to the exact literal union, never `string`.
  type AssertNever<T extends never> = T;
  type _NoExtraKeys = AssertNever<Exclude<DeviceSettingKey, ExpectedKey>>;
  type _NoMissingKeys = AssertNever<Exclude<ExpectedKey, DeviceSettingKey>>;
  const _checked: [_NoExtraKeys?, _NoMissingKeys?] = [];
  void _checked;
  expect(
    deviceSettings(appearance)
      .list()
      .map(({ key, value, saved }) => ({ key, value, saved })),
  ).toEqual(expected);
  appearance.dispose();
});

it("changes appearance as its own controls do: live, saved and announced", () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  const listener = vi.fn();
  appearance.subscribe(listener);
  expect(set(settings, "appearance.mode", "dark")).toMatchObject({
    value: "dark",
    saved: true,
  });
  expect(document.documentElement.dataset.colorMode).toBe("dark");
  expect(set(settings, "appearance.interface_size", 120).value).toBe(120);
  expect(
    document.documentElement.style.getPropertyValue("--buzz-text-scale"),
  ).toBe("1.2");
  expect(set(settings, "appearance.accent", "cobalt").value).toBe("cobalt");
  expect(set(settings, "appearance.vibe", "high").value).toBe("high");
  expect(set(settings, "conversations.message_density", "compact").value).toBe(
    "compact",
  );
  expect(document.documentElement.dataset.messageDensity).toBe("compact");
  expect(
    set(settings, "conversations.profile_picture_size", "large").value,
  ).toBe("large");
  expect(document.documentElement.dataset.messageAvatarSize).toBe("large");
  expect(listener).toHaveBeenCalledTimes(6);
  appearance.dispose();
  // Another window, or the next launch, reads what was saved.
  const next = createAppearance(window);
  expect(
    deviceSettings(next)
      .list()
      .slice(0, 7)
      .map(({ value }) => value),
  ).toEqual(["dark", 120, "cobalt", "high", "narrow", "compact", "large"]);
  next.dispose();
});

it("refuses an accent's legacy alias rather than mapping it", () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  for (const value of ["flame", "gray", "Cobalt"])
    expect(() => set(settings, "appearance.accent", value)).toThrow(
      /appearance.accent takes/,
    );
  expect(appearance.snapshot().accent).toBe("citrus");
  appearance.dispose();
});

it("answers saved false with the owner's reason when storage refuses", () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("QuotaExceededError");
  });
  expect(set(settings, "appearance.mode", "dark")).toMatchObject({
    value: "dark",
    saved: false,
    problem: expect.stringMatching(/could not be saved/),
  });
  expect(set(settings, "conversations.thread_placement", "main")).toEqual(
    expect.objectContaining({
      value: "main",
      saved: false,
      problem: expect.stringMatching(/could not be saved/),
    }),
  );
  vi.mocked(Storage.prototype.setItem).mockRestore();
  expect(set(settings, "conversations.thread_placement", "side").saved).toBe(
    true,
  );
  appearance.dispose();
});

it("changes nothing after the appearance it was made with is disposed", () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  appearance.dispose();
  expect(() => set(settings, "appearance.mode", "dark")).toThrow(
    "Buzz is closing",
  );
  expect(localStorage.length).toBe(0);
});

it("moves new threads, saved and announced to open settings screens", () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  const changed = vi.fn();
  window.addEventListener("buzz-thread-placement-changed", changed);
  expect(set(settings, "conversations.thread_placement", "main")).toEqual({
    key: "conversations.thread_placement",
    description: expect.any(String),
    schema: { type: "string", enum: ["side", "main", "inline"] },
    applies: expect.stringMatching(/New openings only/),
    value: "main",
    saved: true,
  });
  expect(changed).toHaveBeenCalledOnce();
  expect(localStorage.getItem("buzz-thread-placement.v1")).toBe("main");
  window.removeEventListener("buzz-thread-placement-changed", changed);
  appearance.dispose();
});

it("changes the message and agent preferences through their own setters", () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  const changed = vi.fn();
  const events = [
    "buzz-follow-up-behavior-changed",
    "buzz-message-autocorrect-changed",
    "buzz-smooth-mouse-wheel-changed",
    "buzz-remember-mentioned-agents-changed",
    "buzz-search-message-sort-changed",
  ];
  for (const event of events) window.addEventListener(event, changed);
  expect(set(settings, "conversations.follow_up_behavior", "queue").value).toBe(
    "queue",
  );
  expect(set(settings, "conversations.autocorrect", true).value).toBe(true);
  expect(set(settings, "conversations.smooth_mouse_wheel", false).value).toBe(
    false,
  );
  expect(set(settings, "agents.remember_mentioned", false).value).toBe(false);
  expect(set(settings, "search.message_sort", "newest").value).toBe("newest");
  expect(changed).toHaveBeenCalledTimes(5);
  expect(localStorage.getItem("buzz-follow-up-behavior.v1")).toBe("queue");
  expect(localStorage.getItem("buzz-message-autocorrect.v1")).toBe("on");
  expect(localStorage.getItem("buzz-smooth-mouse-wheel.v1")).toBe("off");
  expect(localStorage.getItem("buzz-remember-mentioned-agents.v1")).toBe("off");
  expect(localStorage.getItem("buzz-search-message-sort.v1")).toBe("newest");
  // Booleans take only true or false, not their stored spelling.
  for (const value of ["on", "off", 1, 0])
    expect(() => set(settings, "agents.remember_mentioned", value)).toThrow(
      "agents.remember_mentioned takes true or false",
    );
  expect(() => set(settings, "search.message_sort", "recent")).toThrow(
    /search.message_sort takes/,
  );
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("QuotaExceededError");
  });
  for (const [key, value] of [
    ["conversations.follow_up_behavior", "immediate"],
    ["conversations.autocorrect", false],
    ["conversations.smooth_mouse_wheel", true],
    ["agents.remember_mentioned", true],
    ["search.message_sort", "relevance"],
  ] as const)
    expect(set(settings, key, value)).toMatchObject({
      value,
      saved: false,
      problem: expect.stringMatching(/could not be saved/),
    });
  vi.mocked(Storage.prototype.setItem).mockRestore();
  // Saving again clears each owner's unsaved state.
  for (const key of [
    "conversations.follow_up_behavior",
    "conversations.autocorrect",
    "conversations.smooth_mouse_wheel",
    "agents.remember_mentioned",
    "search.message_sort",
  ])
    expect(set(settings, key, settings.get(key).value).saved).toBe(true);
  for (const event of events) window.removeEventListener(event, changed);
  appearance.dispose();
});

it("changes message width, the clock and names through their own setters", () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  expect(set(settings, "appearance.message_width", "wide").value).toBe("wide");
  expect(
    document.documentElement.style.getPropertyValue("--buzz-message-width"),
  ).toBe("78rem");
  expect(set(settings, "clock.hour_cycle", "h23").value).toBe("h23");
  expect(set(settings, "clock.seconds", true).value).toBe(true);
  expect(set(settings, "clock.message_timestamps", "hide-solo").value).toBe(
    "hide-solo",
  );
  expect(set(settings, "clock.local_time_details", false).value).toBe(false);
  expect(JSON.parse(localStorage.getItem("buzz-clock.v1") ?? "{}")).toEqual({
    hourCycle: "h23",
    seconds: true,
    messageTimestamps: "hide-solo",
    localTimeDetails: false,
  });
  expect(set(settings, "people.show_by", "full-name").value).toBe("full-name");
  expect(localStorage.getItem("buzz-name-preference.v1")).toBe("full-name");
  expect(() => set(settings, "clock.hour_cycle", "24")).toThrow(
    /clock.hour_cycle takes/,
  );
  // Leave the module-level clock as a fresh launch would find it.
  set(settings, "clock.hour_cycle", "system");
  set(settings, "clock.seconds", false);
  set(settings, "clock.message_timestamps", "show");
  set(settings, "clock.local_time_details", true);
  set(settings, "people.show_by", "username");
  appearance.dispose();
});

it("tells a subscriber about changes from the registry and from each owner", () => {
  const appearance = createAppearance(window);
  const settings = deviceSettings(appearance);
  const changed = vi.fn();
  const stop = settings.subscribe(changed);
  set(settings, "appearance.accent", "iris");
  expect(changed).toHaveBeenCalledTimes(1);
  // The Settings page calls the owners directly, not the registry.
  appearance.setMode("dark");
  expect(changed).toHaveBeenCalledTimes(2);
  set(settings, "clock.seconds", true);
  set(settings, "people.show_by", "full-name");
  set(settings, "conversations.autocorrect", true);
  set(settings, "conversations.smooth_mouse_wheel", false);
  set(settings, "search.message_sort", "newest");
  expect(changed).toHaveBeenCalledTimes(7);
  stop();
  set(settings, "clock.seconds", false);
  set(settings, "people.show_by", "username");
  set(settings, "conversations.smooth_mouse_wheel", true);
  set(settings, "search.message_sort", "relevance");
  expect(changed).toHaveBeenCalledTimes(7);
  appearance.dispose();
});

it("lets every plugin read and subscribe, and only one that declares host.deviceSettingWrites set", async () => {
  const appearance = createAppearance(window);
  const root = new Context();
  const provided = provideDeviceSettings(root, deviceSettings(appearance));
  const scopes = new Map<string, CordisContext>();
  const runtime = new PluginRuntime(root, async ({ manifest }) => ({
    apply: (ctx) => void scopes.set(manifest.id, ctx),
  }));
  const plugin = (id: string, host?: PluginInfo["manifest"]["host"]) => ({
    manifest: { id, name: id, apiVersion: 1 as const, ...(host && { host }) },
    source: "external" as const,
    enabled: true,
    revision: "one",
    previous: null,
    reloadable: true,
    error: null,
  });
  runtime.reconcile([
    plugin("example.reader", { deviceSettingWrites: false }),
    plugin("example.writer", {
      deviceSettingWrites: true,
      secrets: [
        {
          id: "api",
          label: "API key",
          origins: ["https://api.example.com"],
          header: "authorization",
          scheme: "Bearer",
        },
      ],
    }),
  ]);
  await vi.waitFor(() => expect(scopes.size).toBe(2));
  const reader = scopes.get("example.reader")?.reflect.get("deviceSettings");
  const writer = scopes.get("example.writer")?.reflect.get("deviceSettings");

  const changed = vi.fn();
  const stop = reader.subscribe(changed);
  expect(() => reader.set("appearance.mode", "dark")).toThrow(
    "Declare host.deviceSettingWrites",
  );
  expect(reader.get("appearance.mode").value).toBe("system");
  expect(changed).not.toHaveBeenCalled();

  expect(writer.set("appearance.mode", "dark").value).toBe("dark");
  // The owner that may write settings also carries its credential slots.
  const writerOwner = scopes.get("example.writer")?.pluginOwner;
  expect(writerOwner?.secretSlots).toEqual(["api"]);
  expect(Object.isFrozen(writerOwner?.secretSlots)).toBe(true);
  expect(reader.get("appearance.mode").value).toBe("dark");
  expect(reader.list()[0]).toMatchObject({ value: "dark" });
  expect(changed).toHaveBeenCalledTimes(1);
  stop();

  // No way around the grant: the registry behind the service, a forged
  // owner, the host's own handle, or replacing a method for everyone.
  expect(reader.settings).toBeUndefined();
  const scope = scopes.get("example.reader");
  const forged = scope
    ?.extend({
      pluginOwner: { ...scope.pluginOwner, deviceSettingWrites: true },
    })
    .reflect.get("deviceSettings");
  expect(() => forged.set("appearance.mode", "light")).toThrow(
    "Declare host.deviceSettingWrites",
  );
  expect(() => provided.set("appearance.mode", "light")).toThrow(
    "Declare host.deviceSettingWrites",
  );
  const replace = () => writer;
  expect(() => {
    reader.set = replace;
  }).toThrow(TypeError);
  expect(() => {
    Object.getPrototypeOf(reader).set = replace;
  }).toThrow(TypeError);
  expect(() =>
    Object.defineProperty(reader, "set", { value: replace }),
  ).toThrow(TypeError);
  expect(() => reader.set("appearance.mode", "light")).toThrow(
    "Declare host.deviceSettingWrites",
  );
  expect(reader.get("appearance.mode").value).toBe("dark");
  expect(writer.set("appearance.mode", "light").value).toBe("light");
  await runtime.dispose();
  await root.fiber.dispose();
  appearance.dispose();
});
