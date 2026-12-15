// @vitest-environment jsdom
import { Context } from "@deepseek-ai/cordis";
import { expect, it, vi } from "vitest";
import { ShortcutsService } from "./service";
import { createShortcutBindings } from "./preferences";
import { PluginRuntime } from "../../plugins/runtime";
import type { PluginInfo } from "../../plugins/types";
import type { KeyBinding, Shortcut } from "./bindings";

function browser(apple = true) {
  const captureListeners = new Map<string, (event: KeyboardEvent) => void>();
  const listeners = new Map<string, (event: KeyboardEvent) => void>();
  let modal = false;
  const host = {
    navigator: { platform: apple ? "MacIntel" : "Linux x86_64" },
    document: {
      querySelector: () => (modal ? {} : null),
      querySelectorAll: () =>
        modal ? [{ closest: () => null, matches: () => false }] : [],
    },
    addEventListener: (
      type: string,
      fn: (event: KeyboardEvent) => void,
      capture?: boolean | AddEventListenerOptions,
    ) => (capture ? captureListeners : listeners).set(type, fn),
    removeEventListener: (
      type: string,
      _fn?: (event: KeyboardEvent) => void,
      capture?: boolean | EventListenerOptions,
    ) => (capture ? captureListeners : listeners).delete(type),
  } as unknown as Window;
  return {
    host,
    listeners,
    modal(value: boolean) {
      modal = value;
    },
    key(key = "k", init: Partial<KeyboardEvent> = {}, path: unknown[] = []) {
      const event = {
        key,
        metaKey: apple,
        ctrlKey: !apple,
        altKey: false,
        shiftKey: false,
        defaultPrevented: false,
        repeat: false,
        isComposing: false,
        keyCode: 0,
        getModifierState: () => false,
        composedPath: () => path,
        preventDefault() {
          Object.defineProperty(this, "defaultPrevented", { value: true });
        },
        stopPropagation() {},
        ...init,
      } as KeyboardEvent;
      captureListeners.get("keydown")?.(event);
      listeners.get("keydown")?.(event);
      return event;
    },
  };
}
const shortcut = (run: Shortcut["run"] = vi.fn()): Shortcut => ({
  id: "action",
  title: "Action",
  binding: { key: "k", mod: true },
  run,
});
const plugin = (id: string, revision = "one"): PluginInfo => ({
  manifest: { id, name: id, apiVersion: 1 },
  enabled: true,
  source: "external",
  revision,
  previous: null,
  reloadable: true,
  error: null,
});

it("keeps reload observers independent and drops queued notifications after cleanup or replacement", async () => {
  const b = browser();
  const root = new Context();
  const observed: string[] = [];
  const unregister = new Map<string, () => void>();
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const runtime = new PluginRuntime(root, async (info) => ({
    inject: ["shortcuts"],
    apply(ctx) {
      const id = info.manifest.id;
      const stop = ctx.shortcuts.onReload?.((...args) => {
        expect(args).toEqual([]);
        observed.push(`${id}:${info.revision}`);
        if (id === "throws") throw new Error("Observer threw");
        if (id === "rejects")
          return Promise.reject(new Error("Observer rejected"));
        if (id === "pending") return pending;
        // JavaScript consumers can return anything; it never consumes Reload.
        return true as never;
      });
      if (stop) unregister.set(id, stop);
    },
  }));
  const service = new ShortcutsService(root, b.host);
  const initial = ["throws", "rejects", "pending", "last"].map((id) =>
    plugin(id),
  );
  const active = async (count: number) => {
    await vi.waitFor(() => {
      const states = Object.values(runtime.snapshot());
      expect(states).toHaveLength(count);
      expect(states.every(({ status }) => status === "active")).toBe(true);
    });
  };
  try {
    runtime.reconcile(initial);
    await active(4);
    service.notifyReload();
    expect(observed).toEqual([]);
    await vi.waitFor(() => expect(observed).toHaveLength(4));
    expect(observed).toEqual(
      expect.arrayContaining(
        initial.map(({ manifest }) => `${manifest.id}:one`),
      ),
    );
    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(2));

    // The returned cleanup revokes a notification already queued for this scope.
    observed.length = 0;
    service.notifyReload();
    unregister.get("throws")?.();
    unregister.get("throws")?.();
    await vi.waitFor(() => expect(observed).toHaveLength(3));
    expect(observed).not.toContain("throws:one");

    // Replace a still-registered predecessor: neither revision may receive
    // the old command, and only the replacement receives the next one.
    observed.length = 0;
    service.notifyReload();
    runtime.reconcile([plugin("last", "two")]);
    await active(1);
    expect(observed).toEqual([]);
    service.notifyReload();
    await vi.waitFor(() => expect(observed).toEqual(["last:two"]));

    observed.length = 0;
    service.notifyReload();
    await runtime.dispose();
    expect(observed).toEqual([]);
    service.notifyReload();
    await Promise.resolve();
    expect(observed).toEqual([]);
  } finally {
    release();
    await runtime.dispose();
    await root.fiber.dispose();
    errors.mockRestore();
  }
});

it.each([true, false])(
  "matches platform Mod and exact modifiers; protects local handlers, IME and focus (Apple=%s)",
  async (apple) => {
    const b = browser(apple),
      ctx = new Context();
    ctx.provide("pluginStatus", {
      isActive: () => true,
      subscribe: () => () => {},
    });
    const service = new ShortcutsService(ctx, b.host),
      run = vi.fn();
    service.registerHost(shortcut(run));
    expect(b.key().defaultPrevented).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    for (const init of [
      { altKey: true },
      { shiftKey: true },
      { ctrlKey: true, metaKey: true },
      { ctrlKey: false, metaKey: false },
      { isComposing: true },
      { keyCode: 229 },
      { defaultPrevented: true },
      { getModifierState: () => true },
    ])
      b.key("k", init);
    for (const target of [
      { tagName: "INPUT" },
      { tagName: "TEXTAREA" },
      { tagName: "SELECT" },
      { isContentEditable: true },
      { getAttribute: () => "textbox" },
    ]) {
      expect(
        b.key("k", {}, [target, { tagName: "SHADOW-HOST" }]).defaultPrevented,
      ).toBe(false);
    }
    b.modal(true);
    expect(b.key().defaultPrevented).toBe(false);
    b.modal(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(b.key("k", { repeat: true }).defaultPrevented).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    await ctx.fiber.dispose();
    expect(b.listeners.size).toBe(0);
    b.key();
    expect(run).toHaveBeenCalledTimes(1);
  },
);

it.each([true, false])(
  "matches Control beside Command only on Apple platforms (Apple=%s)",
  (apple) => {
    const b = browser(apple),
      ctx = new Context();
    ctx.provide("pluginStatus", {
      isActive: () => true,
      subscribe: () => () => {},
    });
    const service = new ShortcutsService(ctx, b.host),
      run = vi.fn();
    service.registerHost({
      ...shortcut(run),
      binding: { key: "a", mod: true, ctrl: true },
    });
    for (const init of [
      { ctrlKey: true, metaKey: true },
      { ctrlKey: !apple, metaKey: apple },
      { ctrlKey: true, metaKey: false },
    ])
      b.key("a", init);
    expect(run).toHaveBeenCalledTimes(apple ? 1 : 0);
  },
);

it("real plugin activation, stable conflicts, host reservations, replacement and disposal", async () => {
  const b = browser(),
    root = new Context(),
    calls: string[] = [];
  const runtime = new PluginRuntime(root, async (info) => ({
    inject: ["shortcuts"],
    apply(ctx) {
      ctx.shortcuts.register(
        shortcut(() => {
          calls.push(`${info.manifest.id}:${info.revision}`);
        }),
      );
    },
  }));
  const service = new ShortcutsService(root, b.host);
  try {
    // Reverse activation order deliberately; namespaced ID decides conflicts.
    runtime.reconcile([plugin("z")]);
    await vi.waitFor(() => expect(service.snapshot()).toHaveLength(1));
    runtime.reconcile([plugin("z"), plugin("a")]);
    await vi.waitFor(() => expect(service.snapshot()).toHaveLength(2));
    b.key();
    expect(calls).toEqual(["a:one"]);
    const remove = service.registerHost({
      ...shortcut(() => {
        calls.push("host");
      }),
      when: () => false,
    });
    expect(b.key().defaultPrevented).toBe(false);
    expect(calls).toHaveLength(1);
    remove();
    runtime.reconcile([plugin("z")]);
    await vi.waitFor(() => expect(service.snapshot()).toHaveLength(1));
    b.key();
    expect(calls.at(-1)).toBe("z:one");
    runtime.reconcile([plugin("z"), plugin("a", "two")]);
    await vi.waitFor(() => expect(service.snapshot()).toHaveLength(2));
    b.key();
    expect(calls.at(-1)).toBe("a:two");
    runtime.reconcile([plugin("z"), plugin("a", "three")]);
    await vi.waitFor(() =>
      expect(service.snapshot().find((s) => s.pluginId === "a")?.revision).toBe(
        "three",
      ),
    );
    b.key();
    expect(calls.at(-1)).toBe("a:three");
    const host = service.registerHost(
      shortcut(() => {
        calls.push("host");
      }),
    );
    b.key();
    expect(calls.at(-1)).toBe("host");
    host();
    await runtime.dispose();
    expect(service.snapshot()).toHaveLength(0);
    expect(b.key().defaultPrevented).toBe(false);
  } finally {
    await runtime.dispose();
    await root.fiber.dispose();
  }
  expect(b.listeners.size).toBe(0);
});

it("hides bindings before async apply finishes and after failed activation", async () => {
  const b = browser(),
    root = new Context(),
    run = vi.fn();
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const registered = vi.fn();
  const runtime = new PluginRuntime(root, async () => ({
    inject: ["shortcuts"],
    async apply(ctx) {
      ctx.shortcuts.register(shortcut(run));
      registered();
      await ready;
      throw new Error("failed apply");
    },
  }));
  const service = new ShortcutsService(root, b.host);
  runtime.reconcile([plugin("a")]);
  try {
    await vi.waitFor(() => expect(registered).toHaveBeenCalled());
    expect(service.snapshot()).toHaveLength(0);
    b.key();
    expect(run).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(runtime.snapshot().a?.status).toBe("failed"));
    b.key();
    expect(run).not.toHaveBeenCalled();
  } finally {
    release();
    await runtime.dispose();
    await root.fiber.dispose();
  }
});

it("normalizes presentation order without changing the registered shortcut contract", async () => {
  const root = new Context();
  root.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const service = new ShortcutsService(root, undefined);
  try {
    const owner = root.extend({
      pluginOwner: { id: "ordered", revision: "one" },
    });
    await owner.plugin((ctx) => {
      ctx.shortcuts.register({
        ...shortcut(),
        id: "default-order",
      });
      ctx.shortcuts.register({
        ...shortcut(),
        id: "custom-order",
        order: -5,
      });
      ctx.shortcuts.register({
        ...shortcut(),
        id: "non-finite-order",
        order: Number.POSITIVE_INFINITY,
      });
    });
    expect(service.snapshot().map(({ id, order }) => ({ id, order }))).toEqual([
      { id: "default-order", order: 0 },
      { id: "custom-order", order: -5 },
      { id: "non-finite-order", order: 0 },
    ]);
    await owner.fiber.dispose();
  } finally {
    await root.fiber.dispose();
  }
});

it("validates and copies bindings, keeps owner checks, and contains async handler failures", async () => {
  const b = browser(),
    root = new Context();
  root.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const service = new ShortcutsService(root, b.host),
    run = vi.fn();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(() => service.register(shortcut())).toThrow("installed plugin");
    for (const value of [
      null,
      { ...shortcut(), binding: [] },
      { ...shortcut(), binding: { key: "" } },
      { ...shortcut(), binding: { key: "k", mod: 1 } },
      { ...shortcut(), run: null },
    ])
      expect(() => service.registerHost(value as never)).toThrow();
    const binding = { key: "k", mod: true };
    const remove = service.registerHost({
      ...shortcut(run),
      binding,
      allowInEditable: true,
      allowInModal: true,
      repeat: true,
    });
    binding.key = "x";
    b.modal(true);
    b.key("k", { repeat: true }, [{ tagName: "INPUT" }]);
    expect(run).toHaveBeenCalledOnce();
    expect(() => service.registerHost(shortcut())).toThrow(
      "already registered",
    );
    remove();
    service.registerHost(
      shortcut(async () => {
        throw new Error("rejected");
      }),
    );
    b.modal(false);
    b.key();
    await Promise.resolve();
    expect(error).toHaveBeenCalledWith(
      "Shortcut failed: action",
      expect.any(Error),
    );
  } finally {
    error.mockRestore();
    await root.fiber.dispose();
  }
});

it("accepts the logical Space key but not an empty binding", async () => {
  const b = browser(),
    root = new Context(),
    run = vi.fn();
  root.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const service = new ShortcutsService(root, b.host);
  try {
    expect(() =>
      service.registerHost({ ...shortcut(), binding: { key: "" } }),
    ).toThrow();
    service.registerHost({
      ...shortcut(run),
      binding: { key: " ", mod: true },
    });
    expect(b.key(" ").defaultPrevented).toBe(true);
    expect(run).toHaveBeenCalledOnce();
    expect(b.key("Space").defaultPrevented).toBe(false);
  } finally {
    await root.fiber.dispose();
  }
});

it("resolves user overrides at match time for plugin and host bindings", async () => {
  const b = browser(),
    root = new Context(),
    calls: string[] = [];
  const overrides = new Map<string, readonly KeyBinding[]>();
  const runtime = new PluginRuntime(root, async (info) => ({
    inject: ["shortcuts"],
    apply(ctx) {
      ctx.shortcuts.register(
        shortcut(() => {
          calls.push(`${info.manifest.id}:${info.revision}`);
        }),
      );
    },
  }));
  const service = new ShortcutsService(root, b.host, {
    resolve: (key) => overrides.get(key),
  });
  try {
    runtime.reconcile([plugin("a")]);
    await vi.waitFor(() => expect(service.snapshot()).toHaveLength(1));
    // No override: the registered default applies.
    b.key();
    expect(calls).toEqual(["a:one"]);
    overrides.set("a/action", [{ key: "p", mod: true, shift: true }]);
    expect(b.key().defaultPrevented).toBe(false);
    expect(b.key("p", { shiftKey: true }).defaultPrevented).toBe(true);
    expect(calls).toEqual(["a:one", "a:one"]);
    // The plugin never re-registers; the override follows the stable key
    // across disable, re-enable and replacement.
    runtime.reconcile([]);
    await vi.waitFor(() => expect(service.snapshot()).toHaveLength(0));
    expect(b.key("p", { shiftKey: true }).defaultPrevented).toBe(false);
    runtime.reconcile([plugin("a", "two")]);
    await vi.waitFor(() => expect(service.snapshot()).toHaveLength(1));
    b.key("p", { shiftKey: true });
    expect(calls.at(-1)).toBe("a:two");
    expect(service.snapshot()[0]?.binding).toEqual([{ key: "k", mod: true }]);
    // A host binding's overridden chord is the reserved one.
    const hostRun = vi.fn();
    const remove = service.registerHost({
      ...shortcut(hostRun),
      id: "host-action",
      binding: { key: "h", mod: true },
    });
    overrides.set("host-action", [{ key: "p", mod: true, shift: true }]);
    b.key("p", { shiftKey: true });
    expect(hostRun).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(3);
    expect(b.key("h").defaultPrevented).toBe(false);
    overrides.delete("host-action");
    b.key("h");
    expect(hostRun).toHaveBeenCalledTimes(2);
    b.key("p", { shiftKey: true });
    expect(calls).toHaveLength(4);
    remove();
  } finally {
    await runtime.dispose();
    await root.fiber.dispose();
  }
});

it("keeps dispatching when a host id shadows an Object.prototype name or a resolver misbehaves", async () => {
  const b = browser(),
    root = new Context(),
    run = vi.fn();
  root.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const store = createShortcutBindings(undefined);
  const service = new ShortcutsService(root, b.host, store);
  try {
    // "constructor" passes the host id rule; the lookup must yield a binding
    // list or nothing, never Object.prototype.constructor.
    service.registerHost({ ...shortcut(run), id: "constructor" });
    expect(store.resolve("constructor")).toBeUndefined();
    expect(b.key().defaultPrevented).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    store.set("constructor", { key: "p", mod: true });
    expect(store.resolve("constructor")).toEqual([{ key: "p", mod: true }]);
    expect(b.key().defaultPrevented).toBe(false);
    expect(b.key("p").defaultPrevented).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    store.dispose();
    await root.fiber.dispose();
  }
  // Anything that is not a nonempty binding list means the registered default.
  for (const result of [
    Object,
    "⌘P",
    { key: "p", mod: true },
    [],
    [{ key: 5 }],
    [{ key: "p", mod: "yes" }],
    null,
  ]) {
    const ctx = new Context(),
      fallback = vi.fn();
    ctx.provide("pluginStatus", {
      isActive: () => true,
      subscribe: () => () => {},
    });
    const broken = new ShortcutsService(ctx, b.host, {
      resolve: () => result as never,
    });
    try {
      broken.registerHost(shortcut(fallback));
      expect(b.key("p").defaultPrevented).toBe(false);
      expect(b.key().defaultPrevented).toBe(true);
      expect(fallback).toHaveBeenCalledTimes(1);
    } finally {
      await ctx.fiber.dispose();
    }
  }
  expect(b.listeners.size).toBe(0);
});

it("keeps host shortcut methods to Buzz", async () => {
  const b = browser(),
    root = new Context(),
    restart = vi.fn(),
    onReload = vi.fn(),
    hostListener = vi.fn();
  let kept: ShortcutsService | undefined;
  let observerReady = false;
  const runtime = new PluginRuntime(root, async (info) => ({
    inject: ["shortcuts"],
    apply(ctx) {
      if (info.manifest.id === "vim") {
        kept = ctx.shortcuts as unknown as ShortcutsService;
      } else {
        ctx.shortcuts.onReload?.(onReload);
        observerReady = true;
      }
    },
  }));
  const service = new ShortcutsService(root, b.host);
  service.registerHost({ ...shortcut(restart), id: "app-restart" });
  const assertBlocked = () => {
    expect(() =>
      kept?.registerHost({ ...shortcut(), protectFromScopes: true }),
    ).toThrow(/Only Buzz/);
    expect(() => kept?.runHost("app-restart")).toThrow(/Only Buzz/);
    expect(() => kept?.hostSnapshot()).toThrow(/Only Buzz/);
    expect(() => kept?.hostSubscribe(hostListener)).toThrow(/Only Buzz/);
    expect(() => kept?.notifyReload()).toThrow(/Only Buzz/);
  };
  try {
    runtime.reconcile([plugin("vim"), plugin("observer")]);
    await vi.waitFor(() => expect(kept && observerReady).toBe(true));
    assertBlocked();
    // Same guarantee from a stopped plugin's kept handle.
    runtime.reconcile([plugin("observer")]);
    await vi.waitFor(() => expect(runtime.snapshot().vim).toBeUndefined());
    assertBlocked();
    await Promise.resolve();
    expect(restart).not.toHaveBeenCalled();
    expect(onReload).not.toHaveBeenCalled();
    expect(hostListener).not.toHaveBeenCalled();
    expect(service.hostSnapshot().map(({ id }) => id)).toEqual(["app-restart"]);
    expect(service.runHost("app-restart")).toBe(true);
    expect(restart).toHaveBeenCalledOnce();
    service.notifyReload();
    await Promise.resolve();
    expect(onReload).toHaveBeenCalledOnce();
  } finally {
    await root.fiber.dispose();
  }
});

it("exposes host bindings to the host with change notifications", async () => {
  const b = browser(),
    ctx = new Context();
  ctx.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const service = new ShortcutsService(ctx, b.host);
  const listener = vi.fn();
  const stop = service.hostSubscribe(listener);
  expect(service.hostSnapshot()).toEqual([]);
  const remove = service.registerHost(shortcut());
  expect(listener).toHaveBeenCalledTimes(1);
  const registered = service.hostSnapshot();
  expect(registered.map((entry) => entry.id)).toEqual(["action"]);
  expect(registered[0]?.binding).toEqual([{ key: "k", mod: true }]);
  expect(service.snapshot()).toEqual([]);
  remove();
  remove();
  expect(listener).toHaveBeenCalledTimes(2);
  expect(service.hostSnapshot()).toEqual([]);
  expect(service.hostSnapshot()).not.toBe(registered);
  stop();
  service.registerHost(shortcut());
  expect(listener).toHaveBeenCalledTimes(2);
  expect(service.hostSnapshot()).toHaveLength(1);
  await ctx.fiber.dispose();
  expect(service.hostSnapshot()).toEqual([]);
});

it("calls plugin predicates without arguments so default parameters retain their meaning", async () => {
  const b = browser(),
    root = new Context(),
    run = vi.fn();
  const target = { tagName: "BUTTON" };
  const when = vi.fn((active = target) => active === target);
  const runtime = new PluginRuntime(root, async () => ({
    inject: ["shortcuts"],
    apply(ctx) {
      ctx.shortcuts.register({ ...shortcut(run), when });
    },
  }));
  const service = new ShortcutsService(root, b.host);
  try {
    runtime.reconcile([plugin("example")]);
    await vi.waitFor(() => expect(service.snapshot()).toHaveLength(1));
    b.key();
    expect(when).toHaveBeenCalledWith();
    expect(run).toHaveBeenCalledOnce();
  } finally {
    await root.fiber.dispose();
  }
});

it("runs keymap scopes in LIFO order before shortcuts and removes them when the plugin stops", async () => {
  const b = browser(),
    root = new Context(),
    order: string[] = [],
    hostRun = vi.fn();
  let popTop: (() => void) | undefined;
  const runtime = new PluginRuntime(root, async () => ({
    inject: ["shortcuts"],
    apply(ctx) {
      ctx.shortcuts.pushScope((event) => {
        order.push("base");
        return event.key === "j";
      });
      popTop = ctx.shortcuts.pushScope((event) => {
        order.push("top");
        if (event.key === "k") return true;
        return false;
      });
    },
  }));
  const service = new ShortcutsService(root, b.host);
  service.registerHost(shortcut(hostRun));
  try {
    runtime.reconcile([plugin("vim")]);
    await vi.waitFor(() => expect(popTop).toBeTypeOf("function"));

    // Top scope consumes Mod+K before base scope and before host shortcut.
    expect(b.key("k").defaultPrevented).toBe(true);
    expect(order).toEqual(["top"]);
    expect(hostRun).not.toHaveBeenCalled();

    // Top scope passes through 'j'; base scope consumes it.
    order.length = 0;
    expect(b.key("j", { metaKey: false }).defaultPrevented).toBe(true);
    expect(order).toEqual(["top", "base"]);

    // IME composition is skipped by scopes.
    order.length = 0;
    expect(b.key("k", { isComposing: true }).defaultPrevented).toBe(false);
    expect(order).toEqual([]);

    // Manual pop restores normal shortcut dispatch.
    popTop?.();
    order.length = 0;
    expect(b.key("k").defaultPrevented).toBe(true);
    expect(order).toEqual(["base"]);
    expect(hostRun).toHaveBeenCalledTimes(1);

    // Disabling the plugin auto-removes remaining scopes.
    runtime.reconcile([]);
    await vi.waitFor(() => {
      order.length = 0;
      b.key("j", { metaKey: false });
      expect(order).toEqual([]);
    });
  } finally {
    await root.fiber.dispose();
  }
});

it("keeps a plugin's keymap scope inactive until its async apply finishes", async () => {
  const b = browser(),
    root = new Context(),
    handled = vi.fn(() => true);
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let pushed = false;
  const runtime = new PluginRuntime(root, async () => ({
    inject: ["shortcuts"],
    async apply(ctx) {
      ctx.shortcuts.pushScope(handled);
      pushed = true;
      await pending;
    },
  }));
  new ShortcutsService(root, b.host);
  try {
    runtime.reconcile([plugin("slow-vim")]);
    await vi.waitFor(() => expect(pushed).toBe(true));

    // Plugin is still starting: scope must not intercept keys yet.
    expect(b.key("j", { metaKey: false }).defaultPrevented).toBe(false);
    expect(handled).not.toHaveBeenCalled();

    finish();
    await vi.waitFor(() => {
      expect(b.key("j", { metaKey: false }).defaultPrevented).toBe(true);
    });
    expect(handled).toHaveBeenCalled();
  } finally {
    await root.fiber.dispose();
  }
});

it("keeps open modals, password fields and recovery chords from keymap scopes", async () => {
  const b = browser(),
    root = new Context(),
    scope = vi.fn(() => true),
    reload = vi.fn();
  const runtime = new PluginRuntime(root, async () => ({
    inject: ["shortcuts"],
    apply(ctx) {
      ctx.shortcuts.pushScope(scope);
    },
  }));
  const service = new ShortcutsService(root, b.host);
  service.registerHost({
    id: "app-reload",
    title: "Reload Buzz",
    binding: { key: "r", mod: true },
    allowInEditable: true,
    allowInModal: true,
    protectFromScopes: true,
    run: reload,
  });
  const plain = { metaKey: false };
  const element = (html: string) => {
    const template = document.createElement("template");
    template.innerHTML = html;
    return template.content.firstElementChild as Element;
  };
  try {
    runtime.reconcile([plugin("vim")]);
    await vi.waitFor(() =>
      expect(b.key("j", plain).defaultPrevented).toBe(true),
    );
    scope.mockClear();

    // The nsec import field is a password input, not a modal, and stays
    // secret after "Reveal private key" makes it a text input.
    b.key("n", plain, [element('<input type="password">')]);
    b.key("n", plain, [element('<input type="text" data-secret-input>')]);
    // Escape inside an open dialog belongs to the dialog.
    const inDialog = b.key("Escape", plain, [
      element("<button></button>"),
      element('<div role="dialog" aria-modal="true"></div>'),
    ]);
    expect(inDialog.defaultPrevented).toBe(false);
    // Any open modal, even with focus outside it.
    b.modal(true);
    expect(b.key("j", plain).defaultPrevented).toBe(false);
    b.modal(false);
    // Recovery chords always reach Buzz.
    expect(b.key("r").defaultPrevented).toBe(true);
    expect(reload).toHaveBeenCalledOnce();

    expect(scope).not.toHaveBeenCalled();
    expect(b.key("j", plain).defaultPrevented).toBe(true);
  } finally {
    await root.fiber.dispose();
  }
});

it("adds no scope for a kept handle after its plugin stops, even when it returns at the same revision", async () => {
  const b = browser(),
    root = new Context(),
    ghost = vi.fn(() => true);
  let kept: Context["shortcuts"] | undefined;
  const runtime = new PluginRuntime(root, async () => ({
    inject: ["shortcuts"],
    apply(ctx) {
      kept ??= ctx.shortcuts;
    },
  }));
  new ShortcutsService(root, b.host);
  const active = () => root.pluginStatus.isActive("vim", "one");
  try {
    runtime.reconcile([plugin("vim")]);
    await vi.waitFor(() => expect(active()).toBe(true));
    runtime.reconcile([]);
    await vi.waitFor(() => expect(active()).toBe(false));
    expect(() => kept?.pushScope(ghost)).toThrow();

    runtime.reconcile([plugin("vim")]);
    await vi.waitFor(() => expect(active()).toBe(true));
    expect(b.key("j", { metaKey: false }).defaultPrevented).toBe(false);
    expect(ghost).not.toHaveBeenCalled();
  } finally {
    await root.fiber.dispose();
  }
});

it("treats a scope that claims a key and then throws as having handled it", async () => {
  const b = browser(),
    root = new Context(),
    lower = vi.fn(() => false);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const runtime = new PluginRuntime(root, async () => ({
    inject: ["shortcuts"],
    apply(ctx) {
      ctx.shortcuts.pushScope(lower);
      ctx.shortcuts.pushScope((event) => {
        event.preventDefault();
        throw new Error("boom");
      });
    },
  }));
  new ShortcutsService(root, b.host);
  try {
    runtime.reconcile([plugin("vim")]);
    await vi.waitFor(() =>
      expect(root.pluginStatus.isActive("vim", "one")).toBe(true),
    );
    expect(b.key("j", { metaKey: false }).defaultPrevented).toBe(true);
    expect(lower).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
  } finally {
    error.mockRestore();
    await root.fiber.dispose();
  }
});
