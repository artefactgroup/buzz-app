// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { CommandsService } from "./service";
import { pluginHarness } from "./plugin-testing";
import { ShortcutsService } from "../shortcuts/service";
import { registerAppShortcuts } from "../../app/shortcuts";
import { createAppearance } from "../../shared/theme/service";
import {
  registerMessageList,
  registerRowThread,
  selectedMessage,
} from "../messages/message-selection";
import type { ChannelMessage } from "../relay/contracts";

const roots: Context[] = [];
const cleanups: Array<() => void> = [];

function message(id: string): ChannelMessage {
  return {
    id,
    channelId: "ch-1",
    pubkey: "pub-1",
    content: `msg ${id}`,
    createdAt: 1,
    kind: 9,
    tags: [],
  } as unknown as ChannelMessage;
}

async function setup() {
  const root = new Context();
  roots.push(root);
  const plugin = pluginHarness(root, ["commands", "shortcuts"]);
  const shortcuts = new ShortcutsService(root);
  const commands = new CommandsService(root);
  const appearance = createAppearance();
  const openSettings = vi.fn();
  const disposeShortcuts = registerAppShortcuts(
    shortcuts,
    appearance,
    openSettings,
    true,
    vi.fn(),
    undefined,
    commands,
  );
  cleanups.push(() => {
    disposeShortcuts();
    appearance.dispose();
  });
  const pluginCtx = await plugin.start();
  return { root, commands, pluginCtx, openSettings };
}

afterEach(async () => {
  while (cleanups.length > 0) cleanups.pop()?.();
  document.body.innerHTML = "";
  while (roots.length > 0) await roots.pop()?.fiber.dispose();
});

describe("host commands", () => {
  it("exposes settings, sidebar, conversation, pane, and message commands to plugins", async () => {
    const { pluginCtx, openSettings } = await setup();

    expect(pluginCtx.commands.run("settings.open")).toBe(true);
    expect(openSettings).toHaveBeenCalledTimes(1);

    // Sidebar + conversation stepping
    const clicked: string[] = [];
    document.body.innerHTML = `
      <aside id="shell-navigation">
        <nav aria-label="Subscribed channels">
          <button data-channel-id="c1" aria-current="page">General</button>
          <button data-channel-id="c2">Random</button>
          <button data-channel-id="c3"><span data-channel-needs-you="true"></span>Unread</button>
        </nav>
      </aside>
    `;
    for (const btn of document.querySelectorAll<HTMLButtonElement>(
      "button[data-channel-id]",
    )) {
      btn.addEventListener("click", () => {
        if (btn.dataset.channelId) clicked.push(btn.dataset.channelId);
      });
    }

    expect(pluginCtx.commands.run("sidebar.focusActive")).toBe(true);
    expect(document.activeElement).toBe(
      document.querySelector('[data-channel-id="c1"]'),
    );

    expect(pluginCtx.commands.run("conversation.next")).toBe(true);
    expect(clicked).toEqual(["c2"]);

    expect(pluginCtx.commands.run("conversation.nextUnread")).toBe(true);
    expect(clicked).toEqual(["c2", "c3"]);

    // Pane close dispatches buzz:close-active-tab
    const onClose = vi.fn((event: Event) => event.preventDefault());
    window.addEventListener("buzz:close-active-tab", onClose);
    cleanups.push(() =>
      window.removeEventListener("buzz:close-active-tab", onClose),
    );
    expect(pluginCtx.commands.run("pane.close")).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    // A terminal keeps its own tab, as with the Close tab shortcut.
    const terminal = document.createElement("div");
    terminal.className = "xterm";
    const input = document.createElement("textarea");
    terminal.append(input);
    document.body.append(terminal);
    input.focus();
    expect(pluginCtx.commands.canRun("pane.close")).toBe(false);
    expect(pluginCtx.commands.run("pane.close")).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("drives message navigation, actions, and thread opening without exposing DOM handles", async () => {
    const { root, pluginCtx } = await setup();
    const list = document.createElement("div");
    const rows = [message("m1"), message("m2"), message("m3")];
    const openedActions = vi.fn();
    const openedThread = vi.fn();

    for (const row of rows) {
      const el = document.createElement("div");
      el.dataset.messageId = row.id;
      const box = document.createElement("div");
      box.dataset.layout = "row";
      box.addEventListener("keydown", (event) => {
        if (event.shiftKey && event.key === "F10") {
          event.preventDefault();
          openedActions(row.id);
        }
      });
      // Only m2 can open a thread, through its row's registered action.
      if (row.id === "m2")
        cleanups.push(
          registerRowThread(box, { open: () => () => openedThread(row.id) }),
        );
      el.append(box);
      list.append(el);
    }
    document.body.append(list);

    const unregister = registerMessageList(list, {
      row: (id) => rows.find((r) => r.id === id),
      newest: () => "m3",
      canEdit: () => false,
      edit: () => {},
      canDelete: () => false,
      remove: () => {},
      canMarkUnread: () => false,
      markUnread: () => {},
      composer: () => null,
      canQuote: () => false,
      quote: () => false,
    });
    cleanups.push(unregister);

    expect(pluginCtx.commands.run("message.focusLast")).toBe(true);
    expect(selectedMessage()?.row.id).toBe("m3");
    expect(pluginCtx.commands.canRun("message.openThread")).toBe(false);

    expect(pluginCtx.commands.run("message.focusPrev")).toBe(true);
    expect(selectedMessage()?.row.id).toBe("m2");

    expect(pluginCtx.commands.run("message.openActions")).toBe(true);
    expect(openedActions).toHaveBeenCalledWith("m2");

    // An active keymap scope that swallows all keys must still intercept normal
    // Shift+F10, while message.openActions' synthetic Shift+F10 bypasses it.
    const swallowAll = vi.fn(() => true);
    const popScope = root.shortcuts.pushScope(swallowAll);
    const manualKey = new KeyboardEvent("keydown", {
      key: "F10",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.activeElement?.dispatchEvent(manualKey);
    expect(swallowAll).toHaveBeenCalledTimes(1);
    expect(openedActions).toHaveBeenCalledTimes(1);

    expect(pluginCtx.commands.run("message.openActions")).toBe(true);
    expect(openedActions).toHaveBeenCalledTimes(2);
    expect(swallowAll).toHaveBeenCalledTimes(1);
    popScope();

    expect(pluginCtx.commands.run("message.openThread")).toBe(true);
    expect(openedThread).toHaveBeenCalledWith("m2");

    expect(pluginCtx.commands.run("message.focusFirst")).toBe(true);
    expect(selectedMessage()?.row.id).toBe("m1");

    expect(pluginCtx.commands.run("message.focusNext")).toBe(true);
    expect(selectedMessage()?.row.id).toBe("m2");
  });
});
