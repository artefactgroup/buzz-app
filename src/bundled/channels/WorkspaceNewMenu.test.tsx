// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef } from "react";
import { clearViewScope, readView, writeView } from "../../shared/view-state";
import {
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { type WorkspaceCreateItem, WorkspaceNewMenu } from "./WorkspaceNewMenu";

const scope = "https://example.org:viewer";
const doc: WorkspaceCreateItem = {
  key: "notes/new-doc",
  label: "New doc",
  icon: <svg />,
  preferred: true,
};
const meeting: WorkspaceCreateItem = {
  key: "meetings/new-notes",
  label: "New meeting notes",
  icon: <svg />,
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clearViewScope(scope);
});

const menu = (
  createItems?: readonly WorkspaceCreateItem[],
  choose = vi.fn(),
) => (
  <WorkspaceNewMenu
    scope={scope}
    id="work"
    name="Work"
    channelAvailable
    dmAvailable
    createItems={createItems}
    choose={choose}
  />
);
const menuItems = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: "New options in Work" }));
  return (await screen.findAllByRole("menuitem")).map(
    (item) => item.textContent,
  );
};

it("keeps today's remembered pick and items without contributions", async () => {
  writeView(scope, "workspace-new-action:work", "dm");
  render(menu());
  expect(screen.getByRole("button", { name: "New DM in Work" })).toBeVisible();
  expect(await menuItems(userEvent.setup())).toEqual([
    "New chat",
    "New channel",
    "New DM",
  ]);
});

it("offers the preferred contribution over a pick saved before contributions, and lists contributions first", async () => {
  writeView(scope, "workspace-new-action:work", "dm");
  const choose = vi.fn();
  render(menu([meeting, doc], choose));
  const user = userEvent.setup();
  const primary = screen.getByRole("button", { name: "New doc in Work" });
  await user.click(primary);
  expect(choose).toHaveBeenCalledWith("notes/new-doc", primary);
  expect(await menuItems(user)).toEqual([
    "New meeting notes",
    "New doc",
    "New chat",
    "New channel",
    "New DM",
  ]);
});

it("remembers a built-in pick made beside contributions, for this and older builds", async () => {
  const choose = vi.fn();
  const view = render(menu([doc], choose));
  const user = userEvent.setup();
  await menuItems(user);
  await user.click(screen.getByRole("menuitem", { name: "New channel" }));
  expect(choose).toHaveBeenCalledWith("channel", expect.any(HTMLElement));
  expect(readView(scope, "workspace-new-action:work", null)).toBe("channel");
  view.unmount();
  render(menu([doc]));
  expect(
    screen.getByRole("button", { name: "New channel in Work" }),
  ).toBeVisible();
});

it("remembers a contributed pick, and falls back when its plugin is gone", async () => {
  writeView(scope, "workspace-new-action:work", "channel");
  const view = render(menu([doc, meeting]));
  const user = userEvent.setup();
  await menuItems(user);
  await user.click(screen.getByRole("menuitem", { name: "New meeting notes" }));
  expect(
    screen.getByRole("button", { name: "New meeting notes in Work" }),
  ).toBeVisible();
  view.unmount();
  const docOnly = render(menu([doc]));
  expect(screen.getByRole("button", { name: "New doc in Work" })).toBeVisible();
  docOnly.unmount();
  // Builds without the item, this one or an older one, show New chat.
  render(menu());
  expect(
    screen.getByRole("button", { name: "New chat in Work" }),
  ).toBeVisible();
});

it("prefers a newer pick made without contributed items over a remembered item", async () => {
  const user = userEvent.setup();
  const view = render(menu([doc]));
  await menuItems(user);
  await user.click(screen.getByRole("menuitem", { name: "New doc" }));
  view.unmount();
  // An older build, or this one with the plugin off, saves only the last pick.
  writeView(scope, "workspace-new-action:work", "dm");
  render(menu([doc]));
  expect(screen.getByRole("button", { name: "New DM in Work" })).toBeVisible();
});

it("keeps the latest built-in pick, even one made while no item was contributed", async () => {
  const user = userEvent.setup();
  const withDoc = render(menu([doc]));
  await menuItems(user);
  await user.click(screen.getByRole("menuitem", { name: "New chat" }));
  withDoc.unmount();
  const without = render(menu());
  await menuItems(user);
  await user.click(screen.getByRole("menuitem", { name: "New DM" }));
  without.unmount();
  render(menu([doc]));
  expect(screen.getByRole("button", { name: "New DM in Work" })).toBeVisible();
});

it("keeps the header when a contributed icon fails to render", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const Broken = () => {
    throw new Error("broken icon");
  };
  render(menu([{ ...doc, icon: <Broken /> }]));
  expect(screen.getByRole("button", { name: "New doc in Work" })).toBeVisible();
  expect(
    screen.getByRole("button", { name: "New options in Work" }),
  ).toBeVisible();
});

it("lists contributions first in the overflow-menu copy", async () => {
  const choose = vi.fn();
  function Overflow() {
    const anchor = useRef<HTMLButtonElement>(null);
    return (
      <MenuRoot>
        <MenuTrigger ref={anchor}>More actions</MenuTrigger>
        <MenuPopup>
          <WorkspaceNewMenu
            scope={scope}
            id="work"
            name="Work"
            channelAvailable
            dmAvailable
            createItems={[doc]}
            menuAnchor={anchor}
            choose={choose}
          />
        </MenuPopup>
      </MenuRoot>
    );
  }
  render(<Overflow />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "More actions" }));
  const items = await screen.findAllByRole("menuitem");
  expect(items.map((item) => item.textContent)).toEqual([
    "New doc",
    "New chat",
    "New channel",
    "New DM",
  ]);
  await user.click(items[0] as HTMLElement);
  expect(choose).toHaveBeenCalledWith(
    "notes/new-doc",
    screen.getByRole("button", { name: "More actions" }),
  );
});
