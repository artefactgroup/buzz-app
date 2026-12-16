// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  ALL_PLUGINS_SEARCH_THRESHOLD,
  AllPlugins,
  arrangePlugins,
  resolvePluginDrop,
  type AllPluginsEntry,
} from "./AllPlugins";

afterEach(cleanup);

const entry = (
  key: string,
  overrides: Partial<AllPluginsEntry> = {},
): AllPluginsEntry => ({
  key,
  pluginId: key,
  label: (key[0] ?? "").toUpperCase() + key.slice(1),
  icon: null,
  pinned: false,
  active: false,
  ...overrides,
});

function setup(plugins: AllPluginsEntry[]) {
  const props = {
    onOpen: vi.fn(),
    onExplore: vi.fn(),
    onPinnedChange: vi.fn(),
    onPinnedOrderChange: vi.fn(),
  };
  render(<AllPlugins plugins={plugins} {...props} />);
  return props;
}

async function openPopover() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "All plugins" }));
  return { user, popup: await screen.findByRole("dialog") };
}

it("can explore plugins by keyboard with no plugin pages", async () => {
  const { onExplore } = setup([]);
  const user = userEvent.setup();
  screen.getByRole("button", { name: "All plugins" }).focus();
  await user.keyboard("{Enter}");
  const explore = await screen.findByRole("button", {
    name: "Explore plugins",
  });
  await waitFor(() => expect(explore).toHaveFocus());
  await user.keyboard("{Enter}");
  expect(onExplore).toHaveBeenCalledOnce();
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
});

it("keeps pinned plugins in the person's order and sorts the rest A–Z", () => {
  const { pinned, rest } = arrangePlugins([
    entry("zebra", { pinned: true }),
    entry("delta"),
    entry("alpha", { pinned: true }),
    entry("charlie"),
    entry("bravo"),
  ]);
  expect(pinned.map(({ key }) => key)).toEqual(["zebra", "alpha"]);
  expect(rest.map(({ key }) => key)).toEqual(["bravo", "charlie", "delta"]);
});

it("filters both groups by name", () => {
  const { pinned, rest } = arrangePlugins(
    [entry("reminders", { pinned: true }), entry("repos"), entry("agents")],
    "RE",
  );
  expect(pinned.map(({ key }) => key)).toEqual(["reminders"]);
  expect(rest.map(({ key }) => key)).toEqual(["repos"]);
});

it("shows search only once there are enough plugins to need it", async () => {
  const few = Array.from({ length: ALL_PLUGINS_SEARCH_THRESHOLD - 1 }, (_, i) =>
    entry(`plugin${i}`),
  );
  setup(few);
  await openPopover();
  expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  cleanup();

  setup([...few, entry("extra")]);
  const { user, popup } = await openPopover();
  await user.type(screen.getByRole("searchbox"), "nothing");
  expect(within(popup).getByRole("status")).toHaveTextContent(
    "No plugins match “nothing”.",
  );
});

it("opens and pins from the list, without switches", async () => {
  const props = setup([entry("reminders", { pinned: true }), entry("agents")]);
  const { user, popup } = await openPopover();
  expect(within(popup).queryByRole("switch")).not.toBeInTheDocument();

  await user.click(within(popup).getByRole("button", { name: "Pin Agents" }));
  expect(props.onPinnedChange).toHaveBeenCalledWith("agents", true);

  await user.click(
    within(popup).getByRole("button", { name: "Unpin Reminders" }),
  );
  expect(props.onPinnedChange).toHaveBeenCalledWith("reminders", false);

  await user.click(within(popup).getByRole("button", { name: "Agents" }));
  expect(props.onOpen).toHaveBeenCalledWith("agents");
});

it("opens on the first destination and moves between plugins with the arrow keys", async () => {
  const props = setup([
    entry("reminders", { pinned: true }),
    entry("agents", { pinned: true }),
  ]);
  const user = userEvent.setup();
  screen.getByRole("button", { name: "All plugins" }).focus();
  await user.keyboard("{Enter}");
  const popup = await screen.findByRole("dialog");
  // The popup moves focus in after it mounts.
  await waitFor(() =>
    expect(
      within(popup).getByRole("button", { name: "Reminders" }),
    ).toHaveFocus(),
  );
  await user.keyboard("{ArrowDown}");
  expect(within(popup).getByRole("button", { name: "Agents" })).toHaveFocus();
  expect(props.onPinnedOrderChange).not.toHaveBeenCalled();
});

it("keeps focus on the pin button and secondary destinations reachable after unpinning", async () => {
  const onOpen = vi.fn();
  function Launcher() {
    const [pinned, setPinned] = useState(true);
    return (
      <AllPlugins
        plugins={[
          entry("docs", { pinned }),
          entry("archive", { pluginId: "docs", pinned }),
        ]}
        onOpen={onOpen}
        onPinnedChange={(_, next) => setPinned(next)}
        onPinnedOrderChange={vi.fn()}
      />
    );
  }
  render(<Launcher />);
  const { user, popup } = await openPopover();
  within(popup).getByRole("button", { name: "Unpin Archive" }).focus();
  await user.keyboard("{Enter}");
  expect(
    within(popup).getByRole("button", { name: "Pin Archive" }),
  ).toHaveFocus();
  await user.keyboard("{ArrowDown}");
  expect(within(popup).getByRole("button", { name: "Docs" })).toHaveFocus();
  await user.keyboard("{ArrowUp}{Enter}");
  expect(onOpen).toHaveBeenCalledWith("archive");
});

it("reorders pinned plugins with the arrow keys on the handle", async () => {
  const props = setup([
    entry("alpha", { pinned: true }),
    entry("bravo", { pinned: true }),
    entry("charlie"),
  ]);
  const { user, popup } = await openPopover();
  // Unpinned plugins have no handle.
  expect(
    within(popup).queryByRole("button", { name: "Reorder Charlie" }),
  ).not.toBeInTheDocument();
  within(popup).getByRole("button", { name: "Reorder Alpha" }).focus();
  await user.keyboard("{ArrowDown}");
  expect(props.onPinnedOrderChange).toHaveBeenCalledWith(["bravo", "alpha"]);
});

it("resolves drags between pinned and unpinned plugins", () => {
  const plugins = [
    entry("agents", { pinned: true }),
    entry("bestie", { pinned: true }),
    entry("docs"),
    entry("workflows"),
  ];
  // Below the last pin: the line shows on its bottom edge.
  expect(resolvePluginDrop(plugins, "agents", "bestie", "after")).toEqual({
    pins: ["bestie", "agents"],
    line: { key: "bestie", edge: "after" },
  });
  // An unpinned plugin dropped among the pins is pinned there.
  expect(resolvePluginDrop(plugins, "docs", "agents", "before")).toEqual({
    pins: ["docs", "agents", "bestie"],
    line: { key: "agents", edge: "before" },
  });
  const archive = entry("archive", { pluginId: "docs" });
  const agentsArchive = entry("agents-archive", {
    pluginId: "agents",
    pinned: true,
  });
  expect(
    resolvePluginDrop(
      [...plugins.slice(0, 1), agentsArchive, ...plugins.slice(1), archive],
      "archive",
      "agents",
      "after",
    ),
  ).toEqual({
    pins: ["agents", "docs", "bestie"],
    line: { key: "agents-archive", edge: "after" },
  });
  // A pin dropped among the rest is unpinned; the line marks its A–Z spot.
  expect(resolvePluginDrop(plugins, "bestie", "workflows", "after")).toEqual({
    unpin: "bestie",
    line: { key: "docs", edge: "before" },
  });
  // Moves that change nothing show no line.
  expect(resolvePluginDrop(plugins, "agents", "bestie", "before")).toBe(
    undefined,
  );
  expect(resolvePluginDrop(plugins, "docs", "workflows", "before")).toBe(
    undefined,
  );
});

/** Browsers take focus off an element when it moves in the page; jsdom keeps
 * it. Emulate the browser so focus restoring is actually exercised. */
function blurOnMove() {
  const insertBefore = Node.prototype.insertBefore;
  const spy = vi
    .spyOn(Node.prototype, "insertBefore")
    .mockImplementation(function <T extends Node>(
      this: Node,
      node: T,
      child: Node | null,
    ) {
      const active = document.activeElement;
      if (
        node.isConnected &&
        active instanceof HTMLElement &&
        node.contains(active)
      )
        active.blur();
      return insertBefore.call(this, node, child) as T;
    });
  return () => spy.mockRestore();
}

it("keeps focus on the handle while reordering down with the arrow keys", async () => {
  function Launcher() {
    const [order, setOrder] = useState<readonly string[]>([
      "alpha",
      "bravo",
      "charlie",
    ]);
    return (
      <AllPlugins
        plugins={[
          ...order.map((key) => entry(key, { pinned: true })),
          entry("delta"),
        ]}
        onOpen={vi.fn()}
        onPinnedChange={vi.fn()}
        onPinnedOrderChange={setOrder}
      />
    );
  }
  render(<Launcher />);
  const { user, popup } = await openPopover();
  const restore = blurOnMove();
  try {
    within(popup).getByRole("button", { name: "Reorder Alpha" }).focus();
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(
      within(popup)
        .getAllByRole("button", { name: /^Reorder / })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Reorder Bravo", "Reorder Charlie", "Reorder Alpha"]);
    expect(
      within(popup).getByRole("button", { name: "Reorder Alpha" }),
    ).toHaveFocus();
  } finally {
    restore();
  }
});

it("keeps focus on a plugin's row when a click on its pin moves it", async () => {
  function Launcher() {
    const [pinned, setPinned] = useState(true);
    return (
      <AllPlugins
        plugins={[entry("alpha", { pinned }), entry("bravo")]}
        onOpen={vi.fn()}
        onPinnedChange={(_, next) => setPinned(next)}
        onPinnedOrderChange={vi.fn()}
      />
    );
  }
  render(<Launcher />);
  const { popup } = await openPopover();
  const row = within(popup).getByRole("button", { name: "Alpha" });
  row.focus();
  // WebKit doesn't focus a button on click, so focus stays on the row.
  fireEvent.click(within(popup).getByRole("button", { name: "Unpin Alpha" }));
  expect(
    within(popup).getByRole("button", { name: "Pin Alpha" }),
  ).toBeVisible();
  expect(within(popup).getByRole("button", { name: "Alpha" })).toHaveFocus();
});
