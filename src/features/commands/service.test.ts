// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { CommandsService } from "./service";
import { pluginHarness } from "./plugin-testing";

const roots: Context[] = [];

function setup() {
  const root = new Context();
  roots.push(root);
  const plugin = pluginHarness(root, ["commands"]);
  const service = new CommandsService(root);
  return { root, service, plugin };
}

afterEach(async () => {
  document.body.innerHTML = "";
  while (roots.length > 0) await roots.pop()?.fiber.dispose();
});

describe("CommandsService", () => {
  it("exposes only forPlugins commands to plugins, while host can run any", async () => {
    const { service, plugin } = setup();
    const publicRun = vi.fn();
    const internalRun = vi.fn();
    service.registerHost({
      id: "search.global",
      title: "Search Buzz",
      forPlugins: true,
      run: publicRun,
    });
    service.registerHost({
      id: "host.internal",
      title: "Internal",
      run: internalRun,
    });
    const ctx = await plugin.start();

    expect(ctx.commands.ids()).toEqual(["search.global"]);
    expect(ctx.commands.canRun("host.internal")).toBe(false);
    expect(ctx.commands.run("host.internal")).toBe(false);
    expect(internalRun).not.toHaveBeenCalled();
    expect(ctx.commands.run("search.global")).toBe(true);
    expect(publicRun).toHaveBeenCalledTimes(1);

    expect(service.ids()).toEqual(["search.global", "host.internal"]);
    expect(service.run("host.internal")).toBe(true);
    expect(internalRun).toHaveBeenCalledTimes(1);
  });

  it("refuses a kept handle while the plugin is starting, after it reloads, and after it stops, even once it is back", async () => {
    const { service, plugin } = setup();
    const run = vi.fn();
    service.registerHost({
      id: "settings.open",
      title: "Open Settings",
      forPlugins: true,
      run,
    });

    // Handles a plugin keeps from apply, as a long-lived keymap would.
    const starting = await plugin.starting("one");
    const r1 = starting.ctx.commands;
    expect(r1.ids()).toEqual([]);
    expect(r1.canRun("settings.open")).toBe(false);
    expect(r1.run("settings.open")).toBe(false);
    await starting.finish();
    expect(r1.run("settings.open")).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);

    const r2 = (await plugin.start("two")).commands;
    expect(r1.ids()).toEqual([]);
    expect(r1.run("settings.open")).toBe(false);
    expect(r2.run("settings.open")).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);

    await plugin.stop();
    expect(r2.ids()).toEqual([]);
    expect(r2.canRun("settings.open")).toBe(false);
    expect(r2.run("settings.open")).toBe(false);
    expect(run).toHaveBeenCalledTimes(2);

    // Turned back on at the same revision: the old handle stays dead.
    const r3 = (await plugin.start("two")).commands;
    expect(r2.ids()).toEqual([]);
    expect(r2.run("settings.open")).toBe(false);
    expect(r3.run("settings.open")).toBe(true);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("keeps registerHost to Buzz", async () => {
    const { service, plugin } = setup();
    const ctx = await plugin.start();
    const commands = ctx.commands as unknown as CommandsService;
    expect(() =>
      commands.registerHost({ id: "new.chat", title: "Claimed", run: vi.fn() }),
    ).toThrow(/Only Buzz/);
    // The host can still claim the id itself.
    expect(() =>
      service.registerHost({ id: "new.chat", title: "New chat", run: vi.fn() }),
    ).not.toThrow();
  });

  it("gates commands on modals, and plugin calls on open menus and suggestions", async () => {
    const { service, plugin } = setup();
    const ordinary = vi.fn();
    const inModal = vi.fn();
    const inVisit = vi.fn();
    service.registerHost({
      id: "ordinary",
      title: "Ordinary",
      forPlugins: true,
      run: ordinary,
    });
    service.registerHost({
      id: "in.modal",
      title: "In modal",
      forPlugins: true,
      allowInModal: true,
      run: inModal,
    });
    service.registerHost({
      id: "in.visit",
      title: "In visit",
      forPlugins: true,
      allowInVisit: true,
      run: inVisit,
    });
    const ctx = await plugin.start();

    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    expect(ctx.commands.run("ordinary")).toBe(false);
    expect(ctx.commands.run("in.visit")).toBe(false);
    expect(ctx.commands.run("in.modal")).toBe(true);
    expect(inModal).toHaveBeenCalledTimes(1);

    // A dialog animating closed still blocks, as it does for shortcuts.
    dialog.setAttribute("data-ending-style", "");
    expect(ctx.commands.run("ordinary")).toBe(false);
    dialog.removeAttribute("data-ending-style");

    dialog.setAttribute("data-navigation-visit", "");
    expect(ctx.commands.run("in.visit")).toBe(true);
    expect(inVisit).toHaveBeenCalledTimes(1);
    dialog.remove();

    // An open popup menu keeps its keys from plugins, not from Buzz, even
    // for a command that may run in a modal.
    const portal = document.createElement("div");
    portal.setAttribute("data-base-ui-portal", "");
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    menu.setAttribute("data-open", "");
    portal.append(menu);
    document.body.append(portal);
    expect(ctx.commands.canRun("ordinary")).toBe(false);
    expect(ctx.commands.run("ordinary")).toBe(false);
    expect(ctx.commands.canRun("in.modal")).toBe(false);
    expect(service.run("ordinary")).toBe(true);
    expect(ordinary).toHaveBeenCalledTimes(1);
    portal.remove();

    const suggestions = document.createElement("div");
    suggestions.setAttribute("role", "listbox");
    suggestions.setAttribute("aria-label", "Mention suggestions");
    document.body.append(suggestions);
    expect(ctx.commands.run("ordinary")).toBe(false);
    expect(ctx.commands.run("in.modal")).toBe(false);
    expect(inModal).toHaveBeenCalledTimes(1);
    suggestions.remove();
    expect(ctx.commands.run("ordinary")).toBe(true);
    expect(ordinary).toHaveBeenCalledTimes(2);
  });

  it("respects when predicates, catches failures, and unregisters cleanly", () => {
    const { service } = setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let ready = false;
    const run = vi.fn();
    const remove = service.registerHost({
      id: "settings.open",
      title: "Open Settings",
      forPlugins: true,
      when: () => ready,
      run,
    });
    expect(service.run("settings.open")).toBe(false);
    ready = true;
    expect(service.run("settings.open")).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(() =>
      service.registerHost({ id: "settings.open", title: "Dup", run: vi.fn() }),
    ).toThrow(/already registered/);
    service.registerHost({
      id: "throws.when",
      title: "Throws in when",
      when: () => {
        throw new Error("boom");
      },
      run: vi.fn(),
    });
    expect(service.canRun("throws.when")).toBe(false);
    remove();
    expect(service.canRun("settings.open")).toBe(false);
    error.mockRestore();
  });
});
