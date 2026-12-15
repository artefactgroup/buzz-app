// @vitest-environment jsdom
import "../../../tests/sonner-dom";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, type ReactElement, type ReactNode } from "react";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { createRelaySession } from "../relay/session";
import type { LiveCallbacks } from "../relay/live";
import { eventDto, type RelayEvent } from "../relay/events";
import {
  keypair,
  message,
  roster,
  completeHeads,
  flush,
  scriptedTransport,
  signed,
} from "../relay/testing";
import { ThreadPanel } from "./ThreadPanel";
import { ChannelTimeline } from "./ChannelTimeline";
import { ReportMessageProvider } from "./ReportMessageDialog";

// Render all rows without browser layout; the menus use real message rows.
vi.mock("virtua", async () => {
  const { Children, forwardRef, useImperativeHandle } = await import("react");
  return {
    Virtualizer: forwardRef(function Virtualizer(
      {
        children,
        data = [],
      }: {
        children: ReactNode | ((row: unknown, index: number) => ReactNode);
        data?: readonly unknown[];
      },
      ref,
    ) {
      useImperativeHandle(ref, () => ({
        cache: undefined,
        findItemIndex: () => 0,
        getItemOffset: () => 0,
        scrollOffset: 0,
        scrollSize: 0,
        viewportSize: 0,
        scrollTo() {},
        scrollToIndex() {},
      }));
      return (
        <ol>
          {Children.toArray(
            typeof children === "function" ? data.map(children) : children,
          ).map((child) => (
            <li key={(child as ReactElement).key}>{child}</li>
          ))}
        </ol>
      );
    }),
  };
});

const viewer = keypair(),
  other = keypair(),
  relay = keypair();
const owners: { dispose(): void }[] = [];
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  for (const owner of owners.splice(0)) owner.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function mount(initial: RelayEvent[], threadRoot?: string) {
  let live: LiveCallbacks | undefined;
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey, {
    scope: "https://relay.example",
  });
  const owner = createRelaySession(
    {
      ...wire.transport,
      // The relay names itself explicitly, so its signed output is attributed.
      archiveAuthority: relay.pubkey,
      ...(threadRoot ? { query: async () => initial } : {}),
      writer: {
        sign: async (template) => signed(viewer, template),
        publish: async () => {},
      },
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  owners.push(owner);
  owner.session.channels.ensure("c");
  live?.receive([roster(relay, "c", [viewer.pubkey], 1), ...initial]);
  completeHeads(wire, relay, initial);
  await flush();
  const tree = () => (
    <StrictMode>
      <ToastProvider>
        <ReportMessageProvider>
          {threadRoot ? (
            <ThreadPanel
              session={owner.session}
              scope="viewer"
              channelName="C"
              channelId="c"
              messageId={threadRoot}
              onOpenLink={() => false}
            />
          ) : (
            <ChannelTimeline
              channelId="c"
              scope="viewer"
              queries={owner.session}
              window={owner.session.channels.window("c")}
              onOpenLink={() => false}
            />
          )}
        </ReportMessageProvider>
      </ToastProvider>
    </StrictMode>
  );
  render(tree());
}

async function menuItems(row: HTMLElement, open: "more" | "context") {
  const user = userEvent.setup();
  if (open === "more")
    await user.click(
      within(row).getByRole("button", { name: "More message actions" }),
    );
  else fireEvent.contextMenu(row);
  const menu = await screen.findByRole("menu");
  const names = within(menu)
    .getAllByRole("menuitem")
    .map((item) => item.textContent?.trim());
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  return names;
}

it.each([
  ["timeline", "more"],
  ["timeline", "context"],
  ["thread", "more"],
  ["thread", "context"],
] as const)(
  "offers Report on a peer's message and the viewer's workflow output but not the viewer's own in the %s %s menu",
  async (host, open) => {
    const root = message(viewer, "c", "Root", 1);
    const inThread =
      host === "thread"
        ? [
            ["e", root.id, "", "root"],
            ["e", root.id, "", "reply"],
          ]
        : [];
    const reply = (author: typeof viewer, content: string, at: number) =>
      message(author, "c", content, at, inThread);
    const own = reply(viewer, "Mine", 2);
    const peer = reply(other, "Theirs", 3);
    // The relay signs workflow output and names its owner in the leading `p`,
    // which the fold shows as the author. Only an admitted event is attributed.
    const workflow = eventDto(
      signed(relay, {
        kind: 9,
        content: "Automated",
        created_at: 4,
        tags: [
          ["p", viewer.pubkey, "", "owner"],
          ["h", "c"],
          ["buzz:workflow", "true"],
          ["buzz:workflow-owner", viewer.pubkey],
          ...inThread,
        ],
      }),
    );
    await mount(
      [root, own, peer, workflow],
      host === "thread" ? root.id : undefined,
    );
    const row = (id: string) =>
      waitFor(() => {
        const found = document.querySelector<HTMLElement>(
          `[data-message-id="${id}"]`,
        );
        if (!found) throw new Error(`Missing row ${id}`);
        return found;
      });
    const ownItems = await menuItems(await row(own.id), open);
    expect(ownItems).toContain("Copy message");
    expect(ownItems).not.toContain("Report");
    expect(await menuItems(await row(peer.id), open)).toContain("Report");
    const workflowRow = await row(workflow.id);
    // Attributed to the viewer, so only the signer tells it from their own.
    within(workflowRow).getByRole("button", {
      name: "Workflow message details",
    });
    expect(await menuItems(workflowRow, open)).toContain("Report");
  },
);
