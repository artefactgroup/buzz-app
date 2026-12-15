// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useRef, type ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { RegisteredPanel } from "../panels/service";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { ComposerLinkMenu } from "./ComposerLinkMenu";

afterEach(cleanup);

type MenuProps = Partial<
  Omit<ComponentProps<typeof ComposerLinkMenu>, "editor">
>;

function Draft({ children, ...props }: MenuProps) {
  const editor = useRef<HTMLDivElement>(null);
  return (
    <ToastProvider>
      <ComposerLinkMenu active editor={editor} {...props}>
        <div ref={editor} tabIndex={-1}>
          {children}
        </div>
      </ComposerLinkMenu>
    </ToastProvider>
  );
}

it("opens the draft token's URL even when its renderer contains another anchor", async () => {
  render(
    <Draft>
      <span data-source="https://docs.example/guide">
        <a href="https://other.example/">Custom preview</a>
      </span>
    </Draft>,
  );
  fireEvent.contextMenu(screen.getByText("Custom preview"));
  const open = await screen.findByRole("menuitem", { name: "Open in browser" });
  expect(open).toHaveAttribute("href", "https://docs.example/guide");
  expect(open).toHaveAccessibleDescription("https://docs.example/guide");
});

it.each([
  "https://user:pass@docs.example/",
  "buzz://not-a-route/",
  "javascript:void(0)",
])("leaves the native menu available for invalid destinations (%s)", (href) => {
  render(
    <Draft>
      <a href={href}>Invalid destination</a>
    </Draft>,
  );
  expect(fireEvent.contextMenu(screen.getByText("Invalid destination"))).toBe(
    true,
  );
  expect(screen.queryByRole("menu")).toBeNull();
});

it("reports when an internal link could not be opened", async () => {
  render(
    <Draft onOpenLink={() => false}>
      <a href="buzz://channel/alpha">Alpha</a>
    </Draft>,
  );
  fireEvent.contextMenu(screen.getByText("Alpha"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Open link" }));
  expect(
    await screen.findByText("Couldn’t open the link in Buzz."),
  ).toBeVisible();
});

it("removes a disabled plugin action and refuses to open a stale selection", async () => {
  const registered: RegisteredPanel = {
    id: "docs",
    key: "demo/docs",
    pluginId: "demo",
    revision: "one",
    title: "Docs",
    matches: () => true,
    component: () => null,
    linkMenu: { label: "Open in Docs" },
  };
  let panel: RegisteredPanel | undefined = registered;
  const onOpenLink = vi.fn(() => true);
  const listeners = new Set<() => void>();
  render(
    <Draft
      canOpenLink={() => true}
      onOpenLink={onOpenLink}
      panels={{
        resolve: () => panel,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      }}
    >
      <a href="https://docs.example/guide">Guide</a>
    </Draft>,
  );
  fireEvent.contextMenu(screen.getByText("Guide"));
  expect(
    await screen.findByRole("menuitem", { name: "Open in Docs" }),
  ).toBeVisible();
  act(() => {
    panel = undefined;
    for (const listener of listeners) listener();
  });
  expect(screen.queryByRole("menuitem", { name: "Open in Docs" })).toBeNull();
  expect(
    screen.getByRole("menuitem", { name: "Open in browser" }),
  ).toBeVisible();
  act(() => {
    panel = registered;
    for (const listener of listeners) listener();
  });
  const action = await screen.findByRole("menuitem", { name: "Open in Docs" });
  // The plugin can retire after the last observed render and before opening.
  panel = undefined;
  fireEvent.click(action);
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(onOpenLink).not.toHaveBeenCalled();
});

it("offers Open link for same-community HTTPS /open/ links and Open in browser for other origins", async () => {
  const origin = "https://community.example";
  const sameHref = `${origin}/open/channel/alpha`;
  const otherHref = "https://other.example/open/channel/alpha";
  const onOpenLink = vi.fn(() => true);
  render(
    <Draft communityOrigin={origin} onOpenLink={onOpenLink}>
      <a href={sameHref}>Same</a>
      <a href={otherHref}>Other</a>
    </Draft>,
  );
  fireEvent.contextMenu(screen.getByText("Same"));
  expect(
    await screen.findByRole("menuitem", { name: "Open link" }),
  ).toBeVisible();
  expect(
    screen.queryByRole("menuitem", { name: "Open in browser" }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "Open link" }));
  await waitFor(() => expect(onOpenLink).toHaveBeenCalledWith(sameHref));

  fireEvent.contextMenu(screen.getByText("Other"));
  expect(
    await screen.findByRole("menuitem", { name: "Open in browser" }),
  ).toBeVisible();
  expect(screen.queryByRole("menuitem", { name: "Open link" })).toBeNull();
});
