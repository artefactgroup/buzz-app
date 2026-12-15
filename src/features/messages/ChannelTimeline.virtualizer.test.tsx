import { setThreadTitlePresentation } from "./thread-title-preference";
// @vitest-environment jsdom
import "../../../tests/sonner-dom";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, type ComponentProps } from "react";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { createRelaySession } from "../relay/session";
import type { LiveCallbacks } from "../relay/live";
import {
  completeHeads,
  flush,
  keypair,
  message,
  roster,
  scriptedTransport,
} from "../relay/testing";
import { ChannelTimeline } from "./ChannelTimeline";
import { selectNewestMessage, selectedMessage } from "./message-selection";

// The real Virtua Virtualizer, driven by a ResizeObserver that reports sizes,
// so a list item can be re-rendered by Virtua alone and by the Timeline.
const rowRenders = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock("./MessageRow", async (original) => {
  const actual = await original<typeof import("./MessageRow")>();
  return {
    ...actual,
    MessageRow(props: ComponentProps<typeof actual.MessageRow>) {
      rowRenders.ids.push(props.row.id);
      return <actual.MessageRow {...props} />;
    },
  };
});

type Entry = {
  target: Element;
  contentRect: { width: number; height: number };
};
const observers = new Set<{
  callback: (entries: Entry[]) => void;
  targets: Set<Element>;
  virtua: boolean;
}>();
const viewer = keypair(),
  other = keypair(),
  relay = keypair();
const owners: { dispose(): void }[] = [];

beforeEach(() => {
  rowRenders.ids.length = 0;
  vi.stubGlobal("scrollTo", () => {});
  Element.prototype.scrollTo = () => {};
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.parentElement;
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly watch = {
        callback: undefined as unknown as (entries: Entry[]) => void,
        targets: new Set<Element>(),
        virtua: new Error().stack?.includes("node_modules/virtua") ?? false,
      };
      constructor(callback: (entries: Entry[]) => void) {
        this.watch.callback = callback;
        observers.add(this.watch);
      }
      observe(target: Element) {
        this.watch.targets.add(target);
      }
      unobserve(target: Element) {
        this.watch.targets.delete(target);
      }
      disconnect() {
        observers.delete(this.watch);
      }
    },
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(Element.prototype, "scrollTo");
  observers.clear();
  for (const owner of owners.splice(0)) owner.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** Virtua's own observer: the one that watches list items. */
function resizeVirtualizer(viewport: number) {
  act(() => {
    for (const { callback, targets, virtua } of observers) {
      if (!virtua) continue;
      callback(
        [...targets].map((target) => ({
          target,
          contentRect: {
            width: 800,
            height: target.tagName === "LI" ? 60 : viewport,
          },
        })),
      );
    }
  });
}

async function mount({ gutter = false, titleLast = false } = {}) {
  if (gutter) setThreadTitlePresentation("viewer", "c", "gutter");
  let live: LiveCallbacks | undefined;
  const wire = scriptedTransport(viewer.pubkey, relay.pubkey);
  const owner = createRelaySession(
    {
      ...wire.transport,
      subscribe(callbacks) {
        live = callbacks;
        return { update() {}, retry() {}, dispose() {} };
      },
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  owners.push(owner);
  owner.session.channels.ensure("c");
  const first = message(other, "c", "First message", 1);
  const coordination = message(other, "c", "Agent coordination", 2, [
    ["audience", "agents"],
  ]);
  const last = message(other, "c", "Last message", 3);
  const title = message(
    other,
    "c",
    "A title in the gutter",
    titleLast ? 4 : 2,
    [["thread-title", "1"]],
  );
  const events = [first, gutter ? title : coordination, last];
  live?.receive([roster(relay, "c", [viewer.pubkey], 1), ...events]);
  completeHeads(wire, relay, events);
  await flush();
  const rows = owner.session.channels.window("c");
  const tree = (props: { openThreadRootId?: string } = {}) => (
    <StrictMode>
      <ToastProvider>
        <ChannelTimeline
          channelId="c"
          scope="viewer"
          queries={owner.session}
          window={rows}
          onOpenLink={() => false}
          {...(gutter ? { onOpenThread() {} } : {})}
          {...props}
        />
      </ToastProvider>
    </StrictMode>
  );
  const result = render(tree());
  for (let i = 0; i < 3; i++) {
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    resizeVirtualizer(600);
  }
  const row = (id: string) =>
    document.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
  return { first, last, title, rows, row, tree, rerender: result.rerender };
}

it("renders the timeline rows through the real Virtualizer", async () => {
  const h = await mount();
  expect(h.row(h.first.id)).not.toBeNull();
  expect(h.row(h.last.id)).not.toBeNull();
});

it("serves current elements when the rows are unchanged but the open thread or an expanded activity changes", async () => {
  const user = userEvent.setup();
  const h = await mount();
  const first = h.row(h.first.id);
  expect(first).not.toBeNull();
  expect(first).not.toHaveAttribute("aria-current");

  h.rerender(h.tree({ openThreadRootId: h.first.id }));
  expect(h.row(h.first.id)).toHaveAttribute("aria-current", "true");
  expect(h.row(h.last.id)).not.toHaveAttribute("aria-current");

  h.rerender(h.tree({ openThreadRootId: h.last.id }));
  expect(h.row(h.first.id)).not.toHaveAttribute("aria-current");
  expect(h.row(h.last.id)).toHaveAttribute("aria-current", "true");

  const disclosure = screen.getByRole("button", {
    name: /^Show activity history: .*Agent coordination$/,
  });
  expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await user.click(disclosure);
  expect(
    screen.getByRole("button", {
      name: /^Collapse activity history: .*Agent coordination$/,
    }),
  ).toHaveAttribute("aria-expanded", "true");
});

it("keeps the rendered list items when only the Virtualizer re-renders", async () => {
  const h = await mount();
  rowRenders.ids.length = 0;
  resizeVirtualizer(601);
  resizeVirtualizer(602);
  expect(rowRenders.ids).toEqual([]);

  h.rerender(h.tree({ openThreadRootId: h.first.id }));
  expect(rowRenders.ids.length).toBeGreaterThan(0);
});

it("measures a gutter disclosure and keeps its title controls current through a virtualizer resize", async () => {
  const user = userEvent.setup();
  const h = await mount({ gutter: true });
  const mark = screen.getByRole("button", {
    name: /thread: A title in the gutter/,
  });
  expect(h.row(h.title.id)).toBeNull();
  await user.click(mark);
  expect(h.row(h.title.id)).not.toBeNull();
  const tray = screen.getByRole("region", { name: "1 update" });
  resizeVirtualizer(602);
  expect(
    within(tray).getByRole("button", {
      name: /^Thread by .*: A title in the gutter/,
    }),
  ).toBeVisible();
  await user.click(mark);
  expect(h.row(h.title.id)).toBeNull();
});

it("selects the newest visible message while gutter titles are collapsed and includes open tray rows", async () => {
  const user = userEvent.setup();
  const h = await mount({ gutter: true, titleLast: true });
  const history = screen.getByRole("region", {
    name: "Channel message history",
  });
  expect(selectNewestMessage(history)).toBe(true);
  expect(selectedMessage()?.row.id).toBe(h.last.id);
  const mark = screen.getByRole("button", {
    name: /thread: A title in the gutter/,
  });
  await user.click(mark);
  expect(selectNewestMessage(history)).toBe(true);
  expect(selectedMessage()?.row.id).toBe(h.title.id);
  await user.click(mark);
  expect(selectNewestMessage(history)).toBe(true);
  expect(selectedMessage()?.row.id).toBe(h.last.id);
});
