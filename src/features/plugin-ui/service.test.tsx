// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement as h, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createRelaySession } from "../relay/session";
import { keypair, scriptedTransport, signed } from "../relay/testing";
import type { PluginMenuItem, PluginUi } from "./contract";
import { createPluginUi, pluginUi } from "./service";
import { ToastProvider } from "../../shared/design-system/ui/Toast";

afterEach(cleanup);

const fail = (message: string): never => {
  throw new Error(message);
};

/** Reads `ui` the way a plugin does: optionally, from its own context. */
async function readUi(host: Context) {
  let ui: PluginUi | undefined;
  await host
    .plugin((ctx) => {
      ui = ctx.reflect.get("ui");
    })
    .await();
  return ui;
}

it("is absent on a host without it, so plugins can fall back", async () => {
  expect(await readUi(new Context())).toBeUndefined();
});

it("lets a plugin build a form in a dialog from host controls", async () => {
  const host = new Context();
  host.provide("ui", pluginUi);
  const ui = await readUi(host);
  if (!ui) throw new Error("ui was not provided");
  // React keys components by identity; a fresh one per read would remount.
  expect(ui.Dialog).toBe((await readUi(host))?.Dialog);
  const saved = vi.fn();
  const user = userEvent.setup();

  // Plain JS without the author types, passing props outside the contract.
  const loose = ui as unknown as Record<
    keyof PluginUi,
    (props: Record<string, unknown>) => ReturnType<PluginUi["Button"]>
  >;
  const { Button, Field, Switch } = ui;
  function Page() {
    const [open, setOpen] = useState(false);
    const [name, setName] = useState("");
    const [attempted, setAttempted] = useState(false);
    const [alerts, setAlerts] = useState(false);
    const save = (event: { preventDefault(): void }) => {
      event.preventDefault();
      setAttempted(true);
      if (!name) return;
      saved(name);
      setOpen(false);
    };
    return h(
      "section",
      null,
      // A Switch applies at once, so it lives on the page, not behind Save.
      h(Switch, {
        label: "Desktop alerts",
        checked: alerts,
        onCheckedChange: setAlerts,
      }),
      h(
        loose.Button,
        {
          variant: "glass",
          className: "plugin-chrome",
          onClick: () => setOpen(true),
        },
        "Edit profile",
      ),
      h(
        loose.Dialog,
        {
          open,
          onOpenChange: setOpen,
          title: "Profile",
          description: "Shown to people in this community.",
          dismissOnOutsideClick: false,
          // Host-owned options are not part of the contract.
          visit: true,
          // The footer sits outside the body, so Save names the form it submits.
          actions: h(
            Button,
            { variant: "prominent", type: "submit", form: "profile" },
            "Save",
          ),
        },
        // Fields that cannot take focus come first; the dialog skips them.
        h(
          "fieldset",
          { disabled: true },
          h(loose.Input, { "aria-label": "Locked" }),
        ),
        h(
          "div",
          { style: { display: "none" } },
          h(loose.Input, { "aria-label": "Later" }),
        ),
        h(
          "details",
          null,
          h("summary", { tabIndex: -1 }, "More"),
          h(loose.Input, { "aria-label": "Folded" }),
        ),
        h(
          "form",
          { id: "profile", onSubmit: save },
          h(
            Field,
            {
              label: "Display name",
              error: attempted && !name ? "Required" : "",
            },
            h(loose.Input, {
              value: name,
              onValueChange: (...args: unknown[]) => setName(args.join("|")),
            }),
          ),
        ),
      ),
    );
  }

  const view = render(h(Page));
  const alerts = screen.getByRole("switch", { name: "Desktop alerts" });
  await user.click(alerts);
  expect(alerts).toBeChecked();
  const trigger = screen.getByRole("button", { name: "Edit profile" });
  expect(trigger).toHaveAttribute("data-variant", "subtle");
  expect(trigger).not.toHaveClass("plugin-chrome");

  await user.click(trigger);
  const dialog = await screen.findByRole("dialog", { name: "Profile" });
  expect(dialog).toHaveAccessibleDescription(
    "Shown to people in this community.",
  );
  const input = screen.getByRole("textbox", { name: "Display name" });
  // Opens on the field, not on header Close, where Enter would discard it.
  await vi.waitFor(() => expect(input).toHaveFocus());
  expect(input).not.toHaveAttribute("aria-invalid");
  // The footer Save submits the body's form.
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(input).toHaveAttribute("aria-invalid", "true");
  expect(screen.getByRole("alert")).toHaveTextContent("Required");
  await user.type(input, "Ada");
  // Only the value reaches the plugin, never Base UI's event details.
  expect(input).toHaveValue("Ada");
  expect(input).not.toHaveAttribute("aria-invalid");
  await user.type(input, "{Enter}");
  expect(saved).toHaveBeenCalledExactlyOnceWith("Ada");
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  // Escape returns focus. Then unmount the page with the dialog open; this is
  // component cleanup only, not the plugin runtime's disable path.
  await user.click(trigger);
  await screen.findByRole("dialog", { name: "Profile" });
  await user.keyboard("{Escape}");
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(trigger).toHaveFocus();
  await user.click(trigger);
  await screen.findByRole("dialog", { name: "Profile" });
  view.unmount();
  // No leftover portal, inert siblings or scroll lock.
  expect(document.body.innerHTML).toBe("<div></div>");
  await vi.waitFor(() => expect(document.body.style.overflowY).toBe(""));
});

it("lets a plugin offer actions in a host menu that leads to a dialog", async () => {
  const { Dialog, Button } = pluginUi;
  const Menu = pluginUi.Menu ?? fail("Menu was not provided");
  const snoozed = vi.fn();
  const user = userEvent.setup();
  function Card() {
    const [confirming, setConfirming] = useState(false);
    return h(
      // A card that clips its overflow, like a scrolling sheet.
      "article",
      { "data-testid": "card", style: { overflow: "hidden", height: 24 } },
      h(Menu, {
        "aria-label": "More",
        align: "end",
        items: [
          { label: "Snooze", onSelect: snoozed },
          { label: "Archive", onSelect: snoozed, disabled: true },
          {
            label: "Dismiss without answering",
            tone: "destructive",
            onSelect: () => setConfirming(true),
          },
        ],
      }),
      h(
        Dialog,
        {
          open: confirming,
          onOpenChange: setConfirming,
          title: "Dismiss item?",
          actions: h(Button, { onClick: () => setConfirming(false) }, "Cancel"),
        },
        "The agent will see you chose not to answer.",
      ),
    );
  }
  render(h(Card));
  const trigger = screen.getByRole("button", { name: "More" });

  // Keyboard: open, move with the arrows, and choose by typeahead.
  trigger.focus();
  await user.keyboard("{Enter}");
  const menu = await screen.findByRole("menu", { name: "More" });
  // Rendered outside the card, so the card's overflow cannot clip it.
  expect(screen.getByTestId("card")).not.toContainElement(menu);
  const item = (name: string) => screen.getByRole("menuitem", { name });
  await vi.waitFor(() => expect(item("Snooze")).toHaveFocus());
  await user.keyboard("{ArrowDown}");
  await vi.waitFor(() => expect(item("Snooze")).not.toHaveFocus());
  await user.keyboard("s");
  await vi.waitFor(() => expect(item("Snooze")).toHaveFocus());
  // A disabled item does nothing and keeps the menu open.
  await user.click(item("Archive"));
  expect(snoozed).not.toHaveBeenCalled();
  expect(menu).toBeInTheDocument();
  await user.keyboard("s");
  await vi.waitFor(() => expect(item("Snooze")).toHaveFocus());
  await user.keyboard("{Enter}");
  expect(snoozed).toHaveBeenCalledExactlyOnceWith();
  await vi.waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(trigger).toHaveFocus();

  // A destructive item opens a confirmation; Escape returns to the trigger.
  await user.click(trigger);
  await user.click(
    await screen.findByRole("menuitem", { name: "Dismiss without answering" }),
  );
  await screen.findByRole("dialog", { name: "Dismiss item?" });
  await vi.waitFor(() =>
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus(),
  );
  await user.keyboard("{Escape}");
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.queryByRole("menu")).toBeNull();
  expect(trigger).toHaveFocus();
});

it("lets a plugin set or leave out an icon trigger's tooltip, which describes it", async () => {
  const loose = pluginUi as unknown as Record<
    "Menu" | "Popover",
    (props: Record<string, unknown>) => ReturnType<typeof h>
  >;
  // The tooltip a keyboard user sees on the trigger, which keeps its name.
  const hint = async (
    control: "Menu" | "Popover",
    props: Record<string, unknown>,
  ) => {
    const { unmount } = render(
      h(loose[control], { "aria-label": "Snooze", items: [], ...props }),
    );
    const trigger = screen.getByRole("button", { name: "Snooze" });
    act(() => trigger.focus());
    await act(() => vi.advanceTimersByTimeAsync(0));
    const text = screen.queryByRole("tooltip")?.textContent ?? null;
    if (text !== null) expect(trigger).toHaveAccessibleDescription(text);
    unmount();
    return text;
  };
  vi.useFakeTimers();
  try {
    const icon = h("svg");
    expect(await hint("Menu", {})).toBe("Snooze");
    expect(await hint("Popover", { icon })).toBe("Snooze");
    expect(await hint("Menu", { tooltip: "Snooze until later" })).toBe(
      "Snooze until later",
    );
    expect(
      await hint("Popover", {
        icon,
        tooltip: h("span", null, h("strong", null, "Snooze"), " until later"),
      }),
    ).toBe("Snooze until later");
    expect(await hint("Menu", { tooltip: false })).toBeNull();
    expect(await hint("Popover", { icon, tooltip: false })).toBeNull();
    // A malformed value keeps the default.
    expect(await hint("Menu", { tooltip: 5 })).toBe("Snooze");
  } finally {
    vi.useRealTimers();
  }
});

it("lets a plugin offer view choices in a submenu with check marks", async () => {
  expect(pluginUi.menuItemKinds).toBe(true);
  const Menu = pluginUi.Menu ?? fail("Menu was not provided");
  const opened = vi.fn();
  const user = userEvent.setup();
  function Tile() {
    const [order, setOrder] = useState("plan");
    const [secondLine, setSecondLine] = useState(true);
    return h(
      "div",
      null,
      h("output", null, `${order} ${secondLine ? "two lines" : "one line"}`),
      h(Menu, {
        "aria-label": "Plan actions",
        items: [
          {
            label: "Open plan",
            description: "In a side tab",
            onSelect: opened,
          },
          { kind: "separator" },
          {
            kind: "submenu",
            label: "View",
            items: [
              {
                kind: "radio",
                label: "Order",
                value: order,
                onValueChange: setOrder,
                options: [
                  { value: "plan", label: "Plan order" },
                  { value: "attention", label: "Attention first" },
                ],
              },
              { kind: "separator" },
              {
                kind: "checkbox",
                label: "Show second line",
                checked: secondLine,
                onCheckedChange: setSecondLine,
              },
              { kind: "note", text: "Applies to every task." },
            ],
          },
          // A kind from a newer host is dropped, not shown as a dead action.
          {
            kind: "slider",
            label: "Density",
            onSelect: opened,
          } as unknown as PluginMenuItem,
        ],
      }),
    );
  }
  render(h(Tile));
  const trigger = screen.getByRole("button", { name: "Plan actions" });
  trigger.focus();
  await user.keyboard("{Enter}");
  const menu = await screen.findByRole("menu", { name: "Plan actions" });
  expect(
    screen.getByRole("menuitem", { name: /^Open plan/ }),
  ).toHaveTextContent("In a side tab");
  expect(screen.getByRole("separator")).toBeInTheDocument();
  expect(screen.queryByRole("menuitem", { name: "Density" })).toBeNull();

  // Arrow keys reach the submenu, open it, and move into its choices.
  const view = screen.getByRole("menuitem", { name: "View" });
  await vi.waitFor(() =>
    expect(screen.getByRole("menuitem", { name: /^Open plan/ })).toHaveFocus(),
  );
  await user.keyboard("{ArrowDown}");
  await vi.waitFor(() => expect(view).toHaveFocus());
  await user.keyboard("{ArrowRight}");
  const submenu = await screen.findByRole("menu", { name: "View" });
  expect(
    within(submenu).getByRole("group", { name: "Order" }),
  ).toBeInTheDocument();
  const radio = (name: string) =>
    within(submenu).getByRole("menuitemradio", { name });
  await vi.waitFor(() => expect(radio("Plan order")).toHaveFocus());
  expect(radio("Plan order")).toBeChecked();
  expect(within(submenu).getByText("Applies to every task.")).toBeVisible();

  // Choosing keeps the menu open so the new check mark shows.
  await user.keyboard("{ArrowDown}{Enter}");
  expect(screen.getByRole("status")).toHaveTextContent("attention two lines");
  expect(radio("Attention first")).toBeChecked();
  expect(radio("Plan order")).not.toBeChecked();
  const check = within(submenu).getByRole("menuitemcheckbox", {
    name: "Show second line",
  });
  expect(check).toBeChecked();
  await user.click(check);
  expect(screen.getByRole("status")).toHaveTextContent("attention one line");
  expect(check).not.toBeChecked();

  // Arrow left closes only the submenu; Escape closes the menu.
  check.focus();
  await user.keyboard("{ArrowLeft}");
  await vi.waitFor(() =>
    expect(screen.queryByRole("menu", { name: "View" })).toBeNull(),
  );
  await vi.waitFor(() => expect(view).toHaveFocus());
  expect(menu).toBeInTheDocument();
  await user.keyboard("{Escape}");
  await vi.waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(trigger).toHaveFocus();
  expect(opened).not.toHaveBeenCalled();
});

it("treats plain-JS values of the wrong type as absent", async () => {
  const loose = pluginUi as unknown as Record<
    keyof PluginUi,
    (props: Record<string, unknown>) => ReturnType<PluginUi["Button"]>
  >;
  const user = userEvent.setup();
  render(
    h(
      "div",
      null,
      h(loose.Button, { disabled: 1, onClick: "x" }, "Go"),
      h(loose.Input, { "aria-label": "Name", disabled: 1, maxLength: "4" }),
      h(loose.Switch, { label: "Alerts", disabled: 1, checked: "yes" }),
      h(loose.Switch, { label: null, "aria-label": "Sync" }),
      h(loose.Menu, {
        label: "Actions",
        icon: "x",
        items: [
          null,
          { label: 5 },
          { label: "Go", onSelect: "x", disabled: 1 },
          { kind: "unknown", label: "Later" },
        ],
      }),
      h(loose.Tabs, {
        label: "Views",
        value: 3,
        variant: "glass",
        items: [
          null,
          { value: 1, label: "One" },
          { value: "two", label: "Two" },
        ],
      }),
      h(loose.Select, {
        label: "Sound",
        value: "a",
        options: [{ value: "a", label: "A" }, { value: 2 }],
        name: 5,
      }),
      h(loose.Avatar, { alt: "Ada", src: 7, size: "huge", status: "busy" }),
      h(loose.CountBadge, { count: "3", label: 3 }),
      h(loose.Tooltip, { content: "Hint", side: "left" }, "Plain text"),
      h(loose.PreviewCard, { trigger: "Ada", side: 1 }, "Card"),
      h(loose.EmptyState, { title: "Nothing yet", level: 2 }),
      h(loose.LoadingRegion, { pending: "yes", label: "Loading" }, "Body"),
      h(loose.SettingsGroupExpand, { open: "yes" }, "Hidden"),
      h(loose.Accordion, {
        value: "second",
        variant: "popout",
        items: [
          null,
          { value: 1, title: "First" },
          { value: "second", title: "Second" },
        ],
      }),
      h(loose.AvatarStack, {
        max: "1",
        items: [
          null,
          { id: 5, name: "Nobody" },
          ...["Ada", "Bo", "Cy", "Di"].map((name) => ({ id: name, name })),
        ],
      }),
      h(loose.IconButton, { icon: "x", "aria-label": "Pin", disabled: 1 }),
      h(loose.SearchField, { value: 5, label: 3, onValueChange: "x" }),
      h(loose.AlertDialog, { open: "yes", title: "Gone?" }),
      h(loose.NavigationItem, { label: "Inbox", selected: "yes" }),
      h(loose.IdentityRow, { pubkey: "npub1nope", name: "Nobody" }),
      h(loose.RelativeTime, { time: "yesterday" }),
    ),
  );
  const go = screen.getByRole("button", { name: "Go" });
  expect(go).toBeEnabled();
  await user.click(go);
  const name = screen.getByRole("textbox", { name: "Name" });
  expect(name).toBeEnabled();
  expect(name).not.toHaveAttribute("maxlength");
  const alerts = screen.getByRole("switch", { name: "Alerts" });
  expect(alerts).not.toHaveAttribute("aria-disabled");
  expect(alerts).not.toBeChecked();
  expect(screen.getByRole("switch", { name: "Sync" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Actions" }));
  expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Two",
  ]);
  expect(screen.getByRole("combobox", { name: "Sound" })).toHaveTextContent(
    "A",
  );
  expect(screen.getByRole("img", { name: "Ada" })).toBeInTheDocument();
  expect(screen.getByText("Plain text")).toBeInTheDocument();
  expect(
    screen.getByRole("heading", { level: 3, name: "Nothing yet" }),
  ).toBeInTheDocument();
  expect(screen.getByText("Body").closest("[aria-busy]")).toHaveAttribute(
    "aria-busy",
    "false",
  );
  expect(screen.queryByRole("button", { name: "First" })).toBeNull();
  expect(screen.getByRole("button", { name: "Second" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  expect(screen.getByText("+1")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Pin" })).toBeEnabled();
  expect(screen.getByRole("searchbox", { name: "Search" })).toHaveValue("");
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.getByRole("button", { name: "Inbox" })).not.toHaveAttribute(
    "aria-current",
  );
  expect(screen.queryByText("Nobody")).toBeNull();
  expect(document.querySelector("time")).toBeNull();
  const item = await screen.findByRole("menuitem");
  expect(item).toHaveAccessibleName("Go");
  expect(item).not.toHaveAttribute("aria-disabled");
  await user.click(item);
});

it("drops a function passed where a plugin control takes a node", () => {
  const PreferenceRow = pluginUi.PreferenceRow ?? fail("no PreferenceRow");
  // Plain-JS plugins can pass what the contract types rule out.
  const renderTrailing = vi.fn(() => h("input", { "aria-label": "Inner" }));
  const trailing = renderTrailing as never;
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  let errors = 0;
  try {
    render(
      h(
        "div",
        null,
        h(PreferenceRow, { title: "Static", trailing }),
        h(PreferenceRow, { title: "Clickable", onClick: vi.fn(), trailing }),
      ),
    );
  } finally {
    errors = consoleError.mock.calls.length;
    consoleError.mockRestore();
  }
  // The clickable row would hand the function to React as a child.
  expect(errors).toBe(0);
  expect(renderTrailing).not.toHaveBeenCalled();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByText("Static")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Clickable" })).toBeInTheDocument();
});

it("lets a plugin build a settings page from host controls", async () => {
  const ui = pluginUi;
  const Tabs = ui.Tabs ?? fail("Tabs was not provided");
  const Select = ui.Select ?? fail("Select was not provided");
  const RadioGroup = ui.RadioGroup ?? fail("RadioGroup was not provided");
  const Checkbox = ui.Checkbox ?? fail("Checkbox was not provided");
  const SettingsGroup = ui.SettingsGroup ?? fail("no SettingsGroup");
  const PreferenceRow = ui.PreferenceRow ?? fail("no PreferenceRow");
  const reset = vi.fn();
  const user = userEvent.setup();
  function Settings() {
    const [tab, setTab] = useState("general");
    const [sound, setSound] = useState("chime");
    const [density, setDensity] = useState("comfortable");
    const [digest, setDigest] = useState(false);
    const [alerts, setAlerts] = useState(true);
    return h(Tabs, {
      label: "Settings",
      value: tab,
      onValueChange: setTab,
      items: [
        {
          value: "general",
          label: "General",
          panel: h(
            SettingsGroup,
            null,
            h(PreferenceRow, {
              title: "Alerts",
              controlId: "alerts",
              trailing: h(ui.Switch, {
                id: "alerts",
                "aria-label": "Alerts",
                checked: alerts,
                onCheckedChange: setAlerts,
              }),
            }),
            h(PreferenceRow, { title: "Reset", onClick: reset }),
          ),
        },
        {
          value: "sounds",
          label: "Sounds",
          panel: h(
            "div",
            null,
            h(Select, {
              label: "Sound",
              value: sound,
              onValueChange: setSound,
              options: [
                { value: "chime", label: "Chime" },
                { value: "pop", label: "Pop" },
              ],
            }),
            h(RadioGroup, {
              "aria-label": "Density",
              value: density,
              onValueChange: setDensity,
              options: [
                { value: "comfortable", label: "Comfortable" },
                { value: "compact", label: "Compact" },
              ],
            }),
            h(Checkbox, {
              label: "Daily digest",
              checked: digest,
              onCheckedChange: setDigest,
            }),
          ),
        },
      ],
    });
  }
  render(h(Settings));

  await user.click(screen.getByRole("switch", { name: "Alerts" }));
  expect(screen.getByRole("switch", { name: "Alerts" })).not.toBeChecked();
  await user.click(screen.getByRole("button", { name: "Reset" }));
  expect(reset).toHaveBeenCalledExactlyOnceWith();

  await user.click(screen.getByRole("tab", { name: "Sounds" }));
  expect(screen.getByRole("tab", { name: "Sounds" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const sound = screen.getByRole("combobox", { name: "Sound" });
  expect(sound).toHaveTextContent("Chime");
  await user.click(sound);
  await user.click(await screen.findByRole("option", { name: "Pop" }));
  await vi.waitFor(() => expect(sound).toHaveTextContent("Pop"));

  const compact = screen.getByRole("radio", { name: "Compact" });
  await user.click(compact);
  expect(compact).toBeChecked();
  expect(screen.getByRole("radiogroup", { name: "Density" })).toBeVisible();
  const digest = screen.getByRole("checkbox", { name: "Daily digest" });
  await user.click(digest);
  expect(digest).toBeChecked();
});

it("lets a host menu hold toggles, a choice and a submenu", async () => {
  const Menu = pluginUi.Menu ?? fail("Menu was not provided");
  const moved = vi.fn();
  const user = userEvent.setup();
  let addFirst = () => {};
  function View() {
    const [unread, setUnread] = useState(false);
    const [sort, setSort] = useState("newest");
    const [first, setFirst] = useState(false);
    addFirst = () => setFirst(true);
    return h(Menu, {
      label: "View",
      items: [
        ...(first ? [{ label: "Refresh", onSelect: () => {} }] : []),
        {
          kind: "checkbox",
          label: "Unread only",
          checked: unread,
          onCheckedChange: setUnread,
        },
        { kind: "separator" },
        {
          kind: "radio",
          label: "Sort",
          value: sort,
          onValueChange: setSort,
          options: [
            { value: "newest", label: "Newest" },
            { value: "oldest", label: "Oldest" },
          ],
        },
        {
          kind: "submenu",
          label: "Move to",
          items: [{ label: "Archive", onSelect: () => moved("archive") }],
        },
      ],
    });
  }
  render(h(View));
  const trigger = screen.getByRole("button", { name: "View" });
  await user.click(trigger);
  const unread = await screen.findByRole("menuitemcheckbox", {
    name: "Unread only",
  });
  await user.click(unread);
  // A toggle keeps the menu open.
  expect(unread).toHaveAttribute("aria-checked", "true");
  await user.click(screen.getByRole("menuitemradio", { name: "Oldest" }));
  expect(screen.getByRole("menuitemradio", { name: "Oldest" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  expect(screen.getByRole("separator")).toBeInTheDocument();
  screen.getByRole("menuitem", { name: "Move to" }).focus();
  await user.keyboard("{ArrowRight}");
  const archive = await screen.findByRole("menuitem", { name: "Archive" });
  await vi.waitFor(() => expect(archive).toHaveFocus());
  // An entry arriving above keeps the open submenu and its highlight.
  act(() => addFirst());
  expect(screen.getByRole("menuitem", { name: "Refresh" })).toBeVisible();
  expect(archive).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(moved).toHaveBeenCalledExactlyOnceWith("archive");
  await vi.waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
});

it("lets a plugin build a page with search, options and a confirmation", async () => {
  const ui = pluginUi;
  const need = <T,>(control: T | undefined, name: string): T =>
    control ?? fail(`${name} was not provided`);
  const PanelHeader = need(ui.PanelHeader, "PanelHeader");
  const Popover = need(ui.Popover, "Popover");
  const SwitchPreferenceRow = need(ui.SwitchPreferenceRow, "SwitchRow");
  const SearchField = need(ui.SearchField, "SearchField");
  const Accordion = need(ui.Accordion, "Accordion");
  const SplitButton = need(ui.SplitButton, "SplitButton");
  const IconButton = need(ui.IconButton, "IconButton");
  const AlertDialog = need(ui.AlertDialog, "AlertDialog");
  const saved = vi.fn();
  const deleted = vi.fn();
  const user = userEvent.setup();
  function Page() {
    const [query, setQuery] = useState("");
    const [done, setDone] = useState(false);
    const [confirming, setConfirming] = useState(false);
    const shown = ["Call Ada", "Pay rent"].filter((title) =>
      title.toLowerCase().includes(query.toLowerCase()),
    );
    return h(
      "div",
      null,
      h(PanelHeader, {
        title: "Reminders",
        actions: h(
          Popover,
          {
            label: "Filter",
            "aria-label": "Filters",
            icon: h("svg"),
            // Empty values add no title or description to the popup.
            title: "",
            description: false,
          },
          h(SwitchPreferenceRow, {
            label: "Show done",
            description: "Include finished reminders",
            checked: done,
            onCheckedChange: setDone,
          }),
        ),
      }),
      h(SearchField, {
        label: "Search reminders",
        value: query,
        onValueChange: setQuery,
      }),
      h("ul", null, ...shown.map((title) => h("li", { key: title }, title))),
      h(Accordion, {
        variant: "settings",
        items: [
          { value: "advanced", title: "Advanced", content: "Repeat rules" },
        ],
      }),
      h(
        SplitButton,
        {
          menuLabel: "Save options",
          onClick: () => saved("save"),
          items: [{ label: "Save and close", onSelect: () => saved("close") }],
        },
        "Save",
      ),
      h(IconButton, {
        icon: h("svg"),
        "aria-label": "Delete",
        onClick: () => setConfirming(true),
      }),
      h(AlertDialog, {
        open: confirming,
        onOpenChange: setConfirming,
        title: "Delete reminder?",
        description: "It is gone for everyone.",
        actions: [
          h(
            ui.Button,
            { key: "cancel", onClick: () => setConfirming(false) },
            "Cancel",
          ),
          h(
            ui.Button,
            {
              key: "delete",
              variant: "destructive",
              onClick: () => {
                deleted();
                setConfirming(false);
              },
            },
            "Delete",
          ),
        ],
      }),
    );
  }
  render(h(Page));

  expect(
    screen.getByRole("heading", { level: 2, name: "Reminders" }),
  ).toBeInTheDocument();

  await user.type(
    screen.getByRole("searchbox", { name: "Search reminders" }),
    "ada",
  );
  expect(
    screen.getAllByRole("listitem").map((item) => item.textContent),
  ).toEqual(["Call Ada"]);
  await user.click(
    screen.getByRole("button", { name: "Clear search reminders" }),
  );
  expect(screen.getAllByRole("listitem")).toHaveLength(2);

  await user.click(screen.getByRole("button", { name: "Filters" }));
  // The popup takes the trigger's name.
  const filters = await screen.findByRole("dialog", { name: "Filters" });
  expect(filters).not.toHaveAttribute("aria-describedby");
  const done = await screen.findByRole("switch", { name: "Show done" });
  expect(done).toHaveAccessibleDescription("Include finished reminders");
  await user.click(done);
  expect(done).toBeChecked();
  await user.keyboard("{Escape}");
  await vi.waitFor(() =>
    expect(screen.queryByRole("switch", { name: "Show done" })).toBeNull(),
  );

  const advanced = screen.getByRole("button", { name: "Advanced" });
  expect(advanced).toHaveAttribute("aria-expanded", "false");
  await user.click(advanced);
  expect(advanced).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("Repeat rules")).toBeVisible();

  await user.click(screen.getByRole("button", { name: "Save" }));
  await user.click(screen.getByRole("button", { name: "Save options" }));
  await user.click(
    await screen.findByRole("menuitem", { name: "Save and close" }),
  );
  expect(saved.mock.calls).toEqual([["save"], ["close"]]);

  // Escape dismisses the confirmation without its action.
  const remove = screen.getByRole("button", { name: "Delete" });
  await user.click(remove);
  await screen.findByRole("alertdialog", { name: "Delete reminder?" });
  await user.keyboard("{Escape}");
  await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  await user.click(remove);
  const confirm = await screen.findByRole("alertdialog", {
    name: "Delete reminder?",
  });
  expect(confirm).toHaveAccessibleDescription("It is gone for everyone.");
  await user.click(within(confirm).getByRole("button", { name: "Delete" }));
  expect(deleted).toHaveBeenCalledExactlyOnceWith();
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

it("lets a plugin list messages with Buzz's own rows, marking the current one itself", async () => {
  const need = <T,>(control: T | undefined, name: string): T =>
    control ?? fail(`${name} was not provided`);
  const NavigationItem = need(pluginUi.NavigationItem, "NavigationItem");
  const MessageListRow = need(pluginUi.MessageListRow, "MessageListRow");
  const RelativeTime = need(pluginUi.RelativeTime, "RelativeTime");
  const IdentityRow = need(pluginUi.IdentityRow, "IdentityRow");
  const now = Math.floor(Date.now() / 1000);
  const opened = vi.fn();
  const user = userEvent.setup();
  function Page() {
    const [view, setView] = useState("inbox");
    const [message, setMessage] = useState<string>();
    return h(
      "div",
      null,
      h(
        "nav",
        { "aria-label": "Views" },
        ...["inbox", "sent"].map((id) =>
          h(NavigationItem, {
            key: id,
            label: id === "inbox" ? "Inbox" : "Sent",
            selected: view === id,
            onClick: () => setView(id),
          }),
        ),
      ),
      h(MessageListRow, {
        avatar: h(pluginUi.Avatar ?? "span", { alt: "", fallback: "Ada" }),
        sender: "Ada",
        source: "#design",
        time: h(RelativeTime, { time: now - 300, format: "short" }),
        preview: "Shipped the new rows",
        unread: message === undefined,
        // Its detail shows beside the list, so it is current in the list.
        selected: message === "m1",
        current: "true",
        onClick: () => {
          opened("m1");
          setMessage("m1");
        },
      }),
      h(RelativeTime, { time: now - 300 }),
      h(IdentityRow, { pubkey: "a".repeat(64), name: "Ada", isAgent: true }),
    );
  }
  render(h(Page));

  const views = within(screen.getByRole("navigation", { name: "Views" }));
  expect(views.getByRole("button", { name: "Inbox" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await user.click(views.getByRole("button", { name: "Sent" }));
  expect(views.getByRole("button", { name: "Sent" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(views.getByRole("button", { name: "Inbox" })).not.toHaveAttribute(
    "aria-current",
  );

  const row = screen.getByRole("button", { name: /Shipped the new rows/ });
  expect(row).toHaveTextContent("Ada#design5mShipped the new rows");
  expect(within(row).getByRole("img", { name: "Unread" })).toBeInTheDocument();
  await user.click(row);
  expect(opened).toHaveBeenCalledExactlyOnceWith("m1");
  expect(row).toHaveAttribute("aria-current", "true");
  expect(within(row).queryByRole("img", { name: "Unread" })).toBeNull();

  expect(screen.getByText("5 minutes ago").tagName).toBe("TIME");
  expect(
    screen.getByRole("button", { name: "Preview Ada identity" }),
  ).toHaveTextContent(/Agent/);
});

it("shows a person's status from the host's own session, which plugins never pass", async () => {
  const viewer = keypair();
  const ada = keypair();
  const wire = scriptedTransport(viewer.pubkey, keypair().pubkey, {
    statuses: true,
  });
  const owner = createRelaySession(wire.transport, {
    outboxStorage: { load: () => [], save() {} },
  });
  const relay = {
    snapshot: () => ({
      status: "ready" as const,
      generation: 1,
      session: owner.session,
    }),
    subscribe: () => () => {},
  };
  const UserStatus =
    createPluginUi(() => relay).UserStatus ?? fail("no UserStatus");
  const Unhosted = pluginUi.UserStatus ?? fail("no UserStatus");
  try {
    render(
      h(
        "div",
        null,
        h(UserStatus, { pubkey: ada.pubkey }),
        h(Unhosted, { pubkey: ada.pubkey }),
      ),
    );
    await vi.waitFor(() =>
      expect(
        wire.pending.some((entry) =>
          entry.filters.some((filter) => filter.kinds?.includes(30315)),
        ),
      ).toBe(true),
    );
    const read = wire.pending.find((entry) =>
      entry.filters.some((filter) => filter.kinds?.includes(30315)),
    );
    read?.respond([
      signed(ada, {
        kind: 30315,
        content: "Heads down",
        tags: [["d", "general"]],
      }),
    ]);
    // Only the hosted control shows it.
    expect(await screen.findAllByText("Heads down")).toHaveLength(1);
  } finally {
    owner.dispose();
  }
});

it("lets a plugin offer Undo in a host toast", async () => {
  const ui = createPluginUi();
  const toast = ui.toast ?? fail("toast is missing");
  // No host toasts yet: the plugin learns nothing showed.
  expect(toast({ message: "Shown as one line" })).toBeUndefined();
  render(h(ToastProvider, null, h("main")));
  const undo = vi.fn();
  act(() => {
    toast({
      message: "Shown as one line",
      action: { label: "Undo", onClick: undo },
    });
  });
  fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
  expect(undo).toHaveBeenCalledOnce();
  // Plain JS can pass anything; a toast needs words.
  expect(
    toast({ message: 7 } as unknown as Parameters<typeof toast>[0]),
  ).toBeUndefined();
  let close: (() => void) | undefined;
  act(() => {
    close = toast({ message: "Saved" });
  });
  expect(await screen.findByText("Saved")).toBeInTheDocument();
  act(() => close?.());
  await vi.waitFor(() => expect(screen.queryByText("Saved")).toBeNull());
});
