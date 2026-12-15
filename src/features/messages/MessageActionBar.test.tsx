// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  StrictMode,
  useRef,
  useState,
  type ReactElement,
  type ComponentProps,
  type ReactNode,
} from "react";
import { ConversationPresentation } from "../conversation/ConversationPresentation";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { useKeyboardFocusVisibility } from "../../shared/design-system/useKeyboardFocusVisibility";
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: ToastProvider });
import { MessageActionBar, MessageContextMenus } from "./MessageActionBar";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { PreviewCard } from "../../shared/design-system/ui/PreviewCard";
import { hoverOpenTiming } from "../../shared/design-system/ui/hoverIntent";
import { createPortal } from "react-dom";
import { MessageLink } from "../conversation/MessageLink";
import { LinkThreadTabContext } from "../conversation/LinkLabelContext";
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([true, false])(
  "offers forwarding only in the menu with link available=%s",
  async (available) => {
    pointerMedia(false);
    const user = userEvent.setup();
    const forward = vi.fn();
    render(
      <Row
        copyText={() => "Message"}
        link={available ? "buzz://message?channel=alpha&id=abc" : undefined}
        onForward={forward}
      />,
    );
    fireEvent.pointerEnter(screen.getByTestId("message"));
    await user.click(
      await screen.findByRole("button", { name: "More message actions" }),
    );
    expect(
      screen.queryByRole("button", { name: "Forward message" }),
    ).toBeNull();
    const item = await screen.findByRole("menuitem", {
      name: "Forward message",
    });
    expect(item.hasAttribute("data-disabled")).toBe(!available);
    if (available) {
      await user.click(item);
      await waitFor(() => expect(forward).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole("menu")).toBeNull();
    }
  },
);

function Row(props: ComponentProps<typeof MessageActionBar>) {
  const rowRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={rowRef} data-testid="message">
      <span>Message author</span>
      <div data-message-action-anchor>
        <span>Message bubble</span>
      </div>
      <div data-message-attachments>
        <span>Message attachment</span>
      </div>
      <MessageActionBar {...props} rowRef={rowRef} />
    </div>
  );
}

function KeyboardModality({ children }: { children: ReactNode }) {
  useKeyboardFocusVisibility();
  return children;
}

function pointerMedia(matches = true) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const listeners = new Set<() => void>();
  const query = {
    matches,
    addEventListener: (_: string, listener: () => void) =>
      listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) =>
      listeners.delete(listener),
  };
  vi.stubGlobal("matchMedia", () => query);
  return (next: boolean) =>
    act(() => {
      query.matches = next;
      for (const listener of listeners) listener();
    });
}

it("leaves portalled message content outside its context-menu target", () => {
  render(
    <MessageActionBar copyText={() => "Message"}>
      <div>
        <button type="button">Expand coordination</button>
        {createPortal(
          <button type="button">Viewer content</button>,
          document.body,
        )}
      </div>
    </MessageActionBar>,
  );
  const viewer = screen.getByRole("button", { name: "Viewer content" });
  expect(
    fireEvent.contextMenu(viewer, { clientX: 20, clientY: 20, button: 2 }),
  ).toBe(true);
  fireEvent.keyDown(viewer, { key: "F10", shiftKey: true });
  expect(screen.queryByRole("menu")).toBeNull();
});

it("keeps coordination long presses owned by the app menu", () => {
  vi.useFakeTimers();
  try {
    render(
      <MessageActionBar copyText={() => "Coordination"}>
        <div>
          <button type="button">Expand coordination</button>
        </div>
      </MessageActionBar>,
    );
    const row = screen.getByRole("button", { name: "Expand coordination" });
    const touch = new MouseEvent("pointerdown", {
      bubbles: true,
      clientX: 5,
      clientY: 5,
    });
    Object.defineProperty(touch, "pointerType", { value: "touch" });
    fireEvent(row, touch);
    fireEvent.touchStart(row, { touches: [{ clientX: 5, clientY: 5 }] });
    act(() => vi.advanceTimersByTime(600));
    expect(
      screen.getByRole("menuitem", { name: "Copy message" }),
    ).toBeDefined();
    expect(fireEvent.contextMenu(row, { clientX: 5, clientY: 5 })).toBe(false);
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    fireEvent.touchEnd(row);
  } finally {
    cleanup();
    vi.useRealTimers();
  }
});

it("leaves a message's links, media, fields, selection and touch native", () => {
  vi.useFakeTimers();
  try {
    render(
      <MessageActionBar withToolbar copyText={() => "Message"}>
        <div>
          <p>Plain text</p>
          <a href="https://example.com/">Plain link</a>
          <img alt="Sunset" src="data:," />
          <textarea aria-label="Draft" />
        </div>
      </MessageActionBar>,
    );
    const text = screen.getByText("Plain text");
    for (const target of [
      screen.getByRole("link", { name: "Plain link" }),
      screen.getByRole("img", { name: "Sunset" }),
      screen.getByRole("textbox", { name: "Draft" }),
    ])
      expect(fireEvent.contextMenu(target, { button: 2 })).toBe(true);
    fireEvent.touchStart(text, { touches: [{ clientX: 5, clientY: 5 }] });
    act(() => vi.advanceTimersByTime(1000));
    fireEvent.touchEnd(text);
    expect(screen.queryByRole("menu")).toBeNull();

    // jsdom has no layout: the selected text occupies 0–10 on both axes.
    Range.prototype.getClientRects = () =>
      [new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList;
    const range = document.createRange();
    range.selectNodeContents(text);
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);
    fireEvent.pointerDown(text, { button: 2, clientX: 5, clientY: 5 });
    expect(fireEvent.contextMenu(text, { button: 2 })).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();

    const touch = new MouseEvent("pointerdown", {
      bubbles: true,
      clientX: 5,
      clientY: 5,
    });
    Object.defineProperty(touch, "pointerType", { value: "touch" });
    fireEvent(text, touch);
    expect(fireEvent.contextMenu(text, { clientX: 5, clientY: 5 })).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();

    // A press beside the selection opens the message's menu.
    fireEvent.pointerDown(text, { button: 2, clientX: 20, clientY: 5 });
    expect(fireEvent.contextMenu(text, { button: 2 })).toBe(false);
    act(() => vi.runOnlyPendingTimers());
    expect(screen.getByRole("menuitem", { name: "Copy link" })).toBeDefined();
  } finally {
    document.getSelection()?.removeAllRanges();
    delete (Range.prototype as Partial<Range>).getClientRects;
    vi.useRealTimers();
  }
});

it.each([
  ["external", "{Shift>}{F10}{/Shift}"],
  ["thread", "{ContextMenu}"],
])(
  "leaves a nested %s link's %s menu to the link owner",
  async (kind, keys) => {
    const user = userEvent.setup();
    render(
      <LinkThreadTabContext value={() => true}>
        <MessageActionBar copyText={() => "Message"}>
          <div>
            <button type="button">Coordination</button>
            <MessageLink
              url={
                kind === "external"
                  ? "https://example.com/context"
                  : `buzz://message?channel=alpha&id=${"a".repeat(64)}`
              }
              label="Nested destination"
              registry={undefined}
              onOpenLink={() => true}
            />
          </div>
        </MessageActionBar>
      </LinkThreadTabContext>,
    );
    const link = screen.getByRole("link", { name: "Nested destination" });
    link.focus();
    await user.keyboard(keys);
    await screen.findByRole("menuitem", {
      name: kind === "external" ? "Open in browser" : "Open link",
    });
    expect(screen.getAllByRole("menu", { hidden: true })).toHaveLength(1);
    expect(screen.queryByRole("menuitem", { name: "Copy message" })).toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(link));
    const row = screen.getByRole("button", { name: "Coordination" });
    row.focus();
    await user.keyboard(keys);
    await screen.findByRole("menuitem", { name: "Copy message" });
    expect(screen.getAllByRole("menu", { hidden: true })).toHaveLength(1);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(row));
  },
);

it("defers desktop controls until row interaction and retains them after leaving", () => {
  pointerMedia();
  render(
    <StrictMode>
      <Row copyText={() => "Hello"} />
    </StrictMode>,
  );
  expect(
    screen.queryByRole("button", {
      name: "More message actions",
      hidden: true,
    }),
  ).toBeNull();
  fireEvent.pointerEnter(screen.getByTestId("message"));
  const trigger = screen.getByRole("button", {
    name: "More message actions",
    hidden: true,
  });
  fireEvent.pointerLeave(screen.getByTestId("message"));
  expect(
    screen.getByRole("button", { name: "More message actions", hidden: true }),
  ).toBe(trigger);
});

it("reveals actions only over message content or the toolbar, not the row's empty space", () => {
  pointerMedia();
  render(
    <StrictMode>
      <Row copyText={() => "Hello"} />
    </StrictMode>,
  );
  const row = screen.getByTestId("message");
  // First entry prepares the lazy controls without revealing them over whitespace.
  fireEvent.pointerEnter(row);
  const bar = screen.getByRole("group", { hidden: true });
  fireEvent.pointerLeave(row);
  fireEvent.pointerEnter(row);
  fireEvent.pointerOver(row);
  expect(row.hasAttribute("data-actions-revealed")).toBe(false);
  for (const content of ["Message bubble", "Message attachment"]) {
    const target = screen.getByText(content);
    fireEvent.pointerOver(target, { relatedTarget: row });
    expect(row.hasAttribute("data-actions-revealed")).toBe(true);
    fireEvent.pointerOut(target, { relatedTarget: bar });
    expect(row.hasAttribute("data-actions-revealed")).toBe(true);
    fireEvent.pointerOver(bar, { relatedTarget: target });
    expect(row.hasAttribute("data-actions-revealed")).toBe(true);
    fireEvent.pointerOut(bar, { relatedTarget: row });
    expect(row.hasAttribute("data-actions-revealed")).toBe(false);
  }
  fireEvent.pointerOver(screen.getByText("Message author"));
  expect(row.hasAttribute("data-actions-revealed")).toBe(false);
});

it("keeps actions under the row's own open preview card until it closes", async () => {
  pointerMedia();
  function PreviewRow({ open }: { open: boolean }) {
    const rowRef = useRef<HTMLDivElement>(null);
    return (
      <div ref={rowRef} data-testid="message">
        <div data-message-action-anchor>
          <PreviewCard
            open={open}
            trigger={<a href="#linked">Linked message</a>}
            link={<a href="#linked" />}
            aria-label="Message preview"
          >
            Preview body
          </PreviewCard>
        </div>
        <MessageActionBar rowRef={rowRef} copyText={() => "Linked message"} />
      </div>
    );
  }
  const view = render(<PreviewRow open />);
  const row = screen.getByTestId("message");
  const link = screen.getByRole("link", { name: "Linked message" });
  const card = screen.getByText("Preview body");
  // An open card keeps only actions that are already shown.
  expect(row.hasAttribute("data-actions-revealed")).toBe(false);
  fireEvent.pointerEnter(row);
  fireEvent.pointerOver(link);
  expect(row.hasAttribute("data-actions-revealed")).toBe(true);
  // A card growing over its trigger under a still pointer leaves for a frame.
  fireEvent.pointerOut(link, { relatedTarget: card });
  expect(row.hasAttribute("data-actions-revealed")).toBe(true);
  fireEvent.pointerOver(link, { relatedTarget: card });
  expect(row.hasAttribute("data-actions-revealed")).toBe(true);
  // Off the bubble's edge and back while the card is open: hiding here would
  // show the actions again above the card.
  fireEvent.pointerOut(link, { relatedTarget: row });
  fireEvent.pointerOver(row, { relatedTarget: link });
  expect(row.hasAttribute("data-actions-revealed")).toBe(true);
  fireEvent.pointerOut(row, { relatedTarget: link });
  fireEvent.pointerOver(link, { relatedTarget: row });
  fireEvent.pointerOut(link, { relatedTarget: card });
  expect(row.hasAttribute("data-actions-revealed")).toBe(true);
  // The row never hears the pointer leave the portaled card; its close ends it.
  await act(async () => view.rerender(<PreviewRow open={false} />));
  expect(row.hasAttribute("data-actions-revealed")).toBe(false);
  // A closed card holds nothing: the row's empty space hides the actions.
  fireEvent.pointerOver(link, { relatedTarget: row });
  expect(row.hasAttribute("data-actions-revealed")).toBe(true);
  fireEvent.pointerOut(link, { relatedTarget: row });
  fireEvent.pointerOver(row, { relatedTarget: link });
  expect(row.hasAttribute("data-actions-revealed")).toBe(false);
  await act(async () => view.rerender(<PreviewRow open />));
  expect(row.hasAttribute("data-actions-revealed")).toBe(false);
});

it("keeps actions under a preview card that reopens during its exit", async () => {
  pointerMedia();
  vi.useFakeTimers();
  const rest = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  // jsdom has no top layer. Model its order: the last popover shown is on top.
  const layer: Element[] = [];
  HTMLElement.prototype.showPopover = function () {
    if (!layer.includes(this)) layer.push(this);
  };
  HTMLElement.prototype.hidePopover = function () {
    if (layer.includes(this)) layer.splice(layer.indexOf(this), 1);
  };
  function PreviewRow() {
    const rowRef = useRef<HTMLDivElement>(null);
    return (
      <div ref={rowRef} data-testid="message">
        <div data-message-action-anchor>
          <PreviewCard
            trigger={<a href="#linked">Linked message</a>}
            link={<a href="#linked" />}
            aria-label="Message preview"
          >
            Preview body
          </PreviewCard>
        </div>
        <MessageActionBar rowRef={rowRef} copyText={() => "Linked message"} />
      </div>
    );
  }
  let release = () => {};
  try {
    render(<PreviewRow />);
    const row = screen.getByTestId("message");
    const link = screen.getByRole("link", { name: "Linked message" });
    fireEvent.pointerEnter(row);
    const bar = screen.getByRole("group", { hidden: true });
    fireEvent.pointerOver(link);
    fireEvent.mouseEnter(link);
    fireEvent.mouseMove(link);
    await rest(hoverOpenTiming.preview.delay);
    const card = screen.getByRole("link", {
      name: "Message preview",
      hidden: true,
    });
    const positioner = card.parentElement;
    expect(layer).toEqual([bar, positioner]);
    // Hold the card's exit at Base UI's animation boundary.
    const finished = new Promise<void>((resolve) => {
      release = resolve;
    });
    const animations = vi.fn(() => [{ finished }]);
    Object.defineProperty(card, "getAnimations", { value: animations });
    // Off the bubble's edge into the row's empty space until the card's close
    // grace ends. Its close releases the hold on the actions.
    fireEvent.pointerOut(link, { relatedTarget: row });
    fireEvent.pointerOver(row, { relatedTarget: link });
    fireEvent.mouseLeave(link, { relatedTarget: row });
    await rest(hoverOpenTiming.preview.closeDelay);
    expect(link.hasAttribute("data-popup-open")).toBe(false);
    // Base UI reads the exit's animations a frame after the close.
    await rest(16);
    expect(animations).toHaveBeenCalled();
    expect(layer).toEqual([positioner]);
    // Back onto the link while the card is still exiting. One pointer move
    // shows the actions again and reopens the same card before React commits
    // either, so the card must join the top layer after that commit.
    act(() => {
      fireEvent.pointerOut(row, { relatedTarget: link });
      fireEvent.pointerOver(link, { relatedTarget: row });
      fireEvent.mouseEnter(link, { relatedTarget: row });
    });
    await rest(0);
    expect(link.hasAttribute("data-popup-open")).toBe(true);
    expect(card.isConnected).toBe(true);
    expect(layer).toEqual([bar, positioner]);
  } finally {
    await act(async () => release());
    vi.useRealTimers();
    Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
    Reflect.deleteProperty(HTMLElement.prototype, "hidePopover");
  }
});

it("keeps timestamp hover and keyboard focus separate from message actions", () => {
  pointerMedia();
  function TimeRow() {
    const rowRef = useRef<HTMLDivElement>(null);
    return (
      <div ref={rowRef} data-testid="message">
        <div data-message-action-anchor>
          <button type="button" data-media-timecode>
            0:18
          </button>
          <span>Comment body</span>
        </div>
        <MessageActionBar rowRef={rowRef} copyText={() => "Comment body"} />
      </div>
    );
  }
  render(<TimeRow />);
  const row = screen.getByTestId("message");
  const time = screen.getByRole("button", { name: "0:18" });
  const body = screen.getByText("Comment body");
  fireEvent.pointerEnter(row);
  fireEvent.pointerOver(body);
  expect(row.hasAttribute("data-actions-revealed")).toBe(true);
  fireEvent.pointerOut(body, { relatedTarget: time });
  fireEvent.pointerOver(time);
  expect(row.hasAttribute("data-actions-revealed")).toBe(false);
  document.documentElement.setAttribute("data-keyboard-navigation", "");
  try {
    act(() => time.focus());
    expect(row.hasAttribute("data-actions-revealed")).toBe(false);
  } finally {
    document.documentElement.removeAttribute("data-keyboard-navigation");
  }
  act(() => time.blur());
  fireEvent.pointerOver(body);
  expect(row.hasAttribute("data-actions-revealed")).toBe(true);
});

it("keeps reaction hover separate from message actions without losing keyboard access", async () => {
  pointerMedia();
  function ReactionRow() {
    const rowRef = useRef<HTMLDivElement>(null);
    return (
      <div ref={rowRef} data-testid="message">
        <div data-message-action-anchor>
          <span>Message body</span>
          <div data-message-reactions>
            <button type="button">Existing reaction</button>
            <button type="button">Add reaction</button>
          </div>
        </div>
        <MessageActionBar rowRef={rowRef} copyText={() => "Message body"} />
        <div>
          <span data-message-reactions>
            <button type="button">First reaction</button>
          </span>
          <span>Unused reaction space</span>
        </div>
      </div>
    );
  }
  render(<ReactionRow />);
  const row = screen.getByTestId("message");
  const body = screen.getByText("Message body");
  const reaction = screen.getByRole("button", { name: "Existing reaction" });
  const plus = screen.getByRole("button", { name: "Add reaction" });
  // The first entry mounts deferred controls; jsdom cannot retain native :hover.
  fireEvent.pointerEnter(row);
  fireEvent.pointerEnter(row);
  fireEvent.pointerOver(body);
  expect(row.hasAttribute("data-actions-revealed")).toBe(true);
  fireEvent.pointerOut(body, { relatedTarget: reaction });
  fireEvent.pointerOver(reaction, { relatedTarget: body });
  expect(row.hasAttribute("data-actions-revealed")).toBe(false);
  fireEvent.pointerOut(reaction, { relatedTarget: plus });
  fireEvent.pointerOver(plus, { relatedTarget: reaction });
  expect(row.hasAttribute("data-actions-revealed")).toBe(false);
  fireEvent.pointerOut(plus, { relatedTarget: body });
  fireEvent.pointerOver(body, { relatedTarget: plus });
  expect(row.hasAttribute("data-actions-revealed")).toBe(true);
  const actions = screen.getByRole("group", { hidden: true });
  fireEvent.pointerOut(body, { relatedTarget: actions });
  fireEvent.pointerOver(actions, { relatedTarget: body });
  expect(row.hasAttribute("data-actions-revealed")).toBe(true);
  fireEvent.pointerOut(actions, { relatedTarget: document.body });
  fireEvent.pointerLeave(row);
  expect(row.hasAttribute("data-actions-revealed")).toBe(false);
  fireEvent.pointerEnter(row);
  fireEvent.pointerOver(reaction);
  expect(row.hasAttribute("data-actions-revealed")).toBe(false);
  fireEvent.pointerOver(screen.getByRole("button", { name: "First reaction" }));
  expect(row.hasAttribute("data-actions-revealed")).toBe(false);
  fireEvent.pointerOver(screen.getByText("Unused reaction space"));
  expect(row.hasAttribute("data-actions-revealed")).toBe(false);
  fireEvent.pointerOver(reaction);
  expect(row.hasAttribute("data-actions-revealed")).toBe(false);
  document.documentElement.setAttribute("data-keyboard-navigation", "");
  try {
    act(() => reaction.focus());
    expect(row.hasAttribute("data-actions-revealed")).toBe(true);
    fireEvent.click(
      screen.getByRole("button", {
        name: "More message actions",
        hidden: true,
      }),
    );
    await screen.findByRole("menu");
    fireEvent.pointerOver(reaction);
    expect(row.hasAttribute("data-actions-revealed")).toBe(true);
  } finally {
    document.documentElement.removeAttribute("data-keyboard-navigation");
  }
});

it("prepares untouched rows synchronously for Tab navigation and leaves new pointer rows deferred", () => {
  pointerMedia();
  const view = (extra = false) => (
    <KeyboardModality>
      <Row copyText={() => "First"} />
      <Row copyText={() => "Second"} />
      {extra && <Row copyText={() => "Third"} />}
    </KeyboardModality>
  );
  const { rerender } = render(view());
  fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
  expect(screen.queryAllByRole("button", { hidden: true })).toHaveLength(0);
  const atDefaultAction = vi.fn(() => {
    expect(
      screen.getAllByRole("button", {
        name: "More message actions",
        hidden: true,
      }),
    ).toHaveLength(2);
  });
  window.addEventListener("keydown", atDefaultAction, { once: true });
  fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
  expect(atDefaultAction).toHaveBeenCalledOnce();
  fireEvent.pointerDown(window);
  rerender(view(true));
  expect(
    screen.getAllByRole("button", {
      name: "More message actions",
      hidden: true,
    }),
  ).toHaveLength(2);
  fireEvent.keyDown(window, { key: "Tab" });
  expect(
    screen.getAllByRole("button", {
      name: "More message actions",
      hidden: true,
    }),
  ).toHaveLength(3);
});

it("renders coarse-pointer controls immediately and activates when pointer capability changes", () => {
  const changePointer = pointerMedia(false);
  const { rerender } = render(<Row key="touch" copyText={() => "Touch"} />);
  expect(
    screen.getByRole("button", { name: "More message actions", hidden: true }),
  ).toBeTruthy();
  changePointer(true);
  rerender(<Row key="desktop" copyText={() => "Desktop"} />);
  expect(
    screen.queryByRole("button", {
      name: "More message actions",
      hidden: true,
    }),
  ).toBeNull();
  changePointer(false);
  expect(
    screen.getByRole("button", { name: "More message actions", hidden: true }),
  ).toBeTruthy();
});
it("replies and exposes real sibling controls without placeholders", () => {
  const reply = vi.fn();
  render(<MessageActionBar onReply={reply} copyText={() => "Hello"} />);
  fireEvent.click(screen.getByRole("button", { name: "Reply" }));
  expect(reply).toHaveBeenCalledOnce();
  expect(
    screen.getByRole("button", { name: "Copy link" }).hasAttribute("disabled"),
  ).toBe(true);
});
it("opens with keyboard, invokes a sibling action, and returns focus on Escape", async () => {
  const user = userEvent.setup();
  const action = vi.fn();
  render(
    <MessageActionBar
      copyText={() => "Hello"}
      menuItems={{ edit: <MenuItem onClick={action}>Edit message</MenuItem> }}
    />,
  );
  const trigger = screen.getByRole("button", { name: "More message actions" });
  trigger.focus();
  await user.keyboard("{Enter}");
  await user.click(
    await screen.findByRole("menuitem", { name: "Edit message" }),
  );
  expect(action).toHaveBeenCalledOnce();
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  trigger.focus();
  await user.keyboard("{Enter}");
  const menu = await screen.findByRole("menu");
  await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
  await user.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});
it.each(["{Escape}", "{ArrowDown}{Escape}"])(
  "returns focus after pointer open then keyboard close: %s",
  async (keys) => {
    const user = userEvent.setup();
    render(<MessageActionBar copyText={() => "Hello"} />);
    const trigger = screen.getByRole("button", {
      name: "More message actions",
    });
    await user.click(trigger);
    const menu = await screen.findByRole("menu");
    await waitFor(() =>
      expect(menu.contains(document.activeElement)).toBe(true),
    );
    await user.keyboard(keys);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
  },
);
it("keeps keyboard retry reachable after pointer open and a failed copy", async () => {
  const user = userEvent.setup();
  const write = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new Error("denied"))
    .mockResolvedValueOnce();
  render(<MessageActionBar copyText={() => "Hello"} />);
  const trigger = screen.getByRole("button", { name: "More message actions" });
  await user.click(trigger);
  const menu = await screen.findByRole("menu");
  await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
  await user.keyboard("{ArrowDown}");
  expect(document.activeElement).toBe(
    screen.getByRole("menuitem", { name: "Copy message" }),
  );
  await user.keyboard("{Enter}");
  await screen.findByText("Couldn’t copy. Try again from the message menu.");
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  await user.keyboard("{Enter}");
  const retry = await screen.findByRole("menuitem", { name: "Copy message" });
  await waitFor(() => expect(document.activeElement).toBe(retry));
  await user.keyboard("{Enter}");
  await screen.findByText("Message copied");
  expect(write).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenLastCalledWith("Hello");
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});
it("copies the message, shows failure, and allows retry", async () => {
  const user = userEvent.setup();
  const write = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new Error("denied"))
    .mockResolvedValueOnce();
  render(<MessageActionBar copyText={() => "Hello"} />);
  const trigger = screen.getByRole("button", { name: "More message actions" });
  await user.click(trigger);
  await user.click(
    await screen.findByRole("menuitem", { name: "Copy message" }),
  );
  await screen.findByText("Couldn’t copy. Try again from the message menu.");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(document.activeElement).not.toBe(trigger);
  await user.click(trigger);
  await user.click(
    await screen.findByRole("menuitem", { name: "Copy message" }),
  );
  const copied = await screen.findByText("Message copied");
  expect(copied.closest(".buzz-toast")).not.toBeNull();
  expect(write).toHaveBeenLastCalledWith("Hello");
});
it("prevents duplicate clipboard writes until the first settles", async () => {
  userEvent.setup();
  let finish!: () => void;
  const write = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  render(
    <MessageActionBar
      link="buzz://link"
      copyText={() => "Hello"}
      replyDisabled
      onReply={() => {}}
    />,
  );
  const link = screen.getByRole("button", { name: "Copy link" });
  link.focus();
  fireEvent.click(link);
  try {
    // Disabled in behavior only: a natively disabled button would drop the
    // keyboard focus that keeps its toolbar, and so its check, on screen.
    expect(link.getAttribute("aria-disabled")).toBe("true");
    expect(link.hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(link);
    fireEvent.click(link);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith("buzz://link");
    expect(
      screen.getByRole("button", { name: "Reply" }).hasAttribute("disabled"),
    ).toBe(true);
  } finally {
    finish();
  }
  await waitFor(() =>
    expect(link.querySelector(".tabler-icon-check")).not.toBeNull(),
  );
  expect(link.getAttribute("aria-disabled")).toBe("false");
});

it("shows the toolbar's copied link as a check in its button for 1.5 seconds, with no toast", async () => {
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  render(<MessageActionBar link="buzz://link" copyText={() => "Hello"} />);
  const link = screen.getByRole("button", { name: "Copy link" });
  vi.useFakeTimers();
  await act(async () => fireEvent.click(link));
  expect(write).toHaveBeenCalledExactlyOnceWith("buzz://link");
  expect(link.querySelector(".tabler-icon-check")).not.toBeNull();
  expect(screen.getByRole("button", { name: "Copy link" })).toBe(link);
  expect(screen.getByRole("status").textContent).toBe("Copied");

  act(() => vi.advanceTimersByTime(1499));
  expect(link.querySelector(".tabler-icon-check")).not.toBeNull();
  // The clock a toast mounts on has run: the status is all that says so.
  expect(screen.getAllByText(/copied/i)).toHaveLength(1);
  expect(document.querySelector("[data-sonner-toast]")).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(link.querySelector(".tabler-icon-link")).not.toBeNull();
  expect(screen.getByRole("status").textContent).toBe("");
});

it("reports the toolbar's refused link copy in a toast, and shows no check", async () => {
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(
    new Error("denied"),
  );
  render(<MessageActionBar link="buzz://link" copyText={() => "Hello"} />);
  const link = screen.getByRole("button", { name: "Copy link" });
  fireEvent.click(link);
  const refusal = await screen.findByText(
    "Couldn’t copy. Try again from the message menu.",
  );
  expect(refusal.closest(".buzz-toast")).not.toBeNull();
  expect(link.querySelector(".tabler-icon-link")).not.toBeNull();
  expect(screen.getByRole("status").textContent).toBe("");
  expect(link.getAttribute("aria-disabled")).toBe("false");
});

it.each([false, true])(
  "sends from the overflow menu and keeps feedback after it closes (failure=%s)",
  async (failure) => {
    const user = userEvent.setup();
    const send = vi.fn(() => {
      if (failure) throw new Error("Join the conversation before posting");
    });
    render(
      <MessageActionBar copyText={() => "Reply"} onSendToChannel={send} />,
    );
    await user.click(
      screen.getByRole("button", { name: "More message actions" }),
    );
    await user.click(
      await screen.findByRole("menuitem", { name: "Send to channel" }),
    );
    expect(send).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(
      await screen.findByText(
        failure ? "Join the conversation before posting" : "Sending to channel",
      ),
    ).toBeTruthy();
  },
);

it("retires the native top-layer bar and its open menu with the source", async () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const show = vi.fn(function (this: HTMLElement) {
      this.style.display = "block";
    }),
    hide = vi.fn(function (this: HTMLElement) {
      this.style.display = "";
    });
  HTMLElement.prototype.showPopover = show;
  HTMLElement.prototype.hidePopover = hide;
  function Visit({ active }: { active: boolean }) {
    const row = useRef<HTMLDivElement>(null);
    return (
      <ConversationPresentation value={active}>
        <div ref={row} data-testid="row" hidden={!active} inert={!active}>
          <MessageActionBar rowRef={row} copyText={() => "Source"} />
        </div>
      </ConversationPresentation>
    );
  }
  try {
    const view = render(<Visit active />);
    fireEvent.pointerEnter(screen.getByTestId("row"));
    // The first interaction now mounts lazy controls. jsdom has no real hover;
    // opening their menu supplies the floating owner's retained-open evidence.
    fireEvent.click(
      screen.getByRole("button", {
        name: "More message actions",
        hidden: true,
      }),
    );
    expect(await screen.findByRole("menu")).toBeTruthy();
    expect(show).toHaveBeenCalled();
    view.rerender(<Visit active={false} />);
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
    expect(document.body.querySelector('[popover="manual"]')).toBeNull();
    expect(hide).toHaveBeenCalled();
    view.rerender(<Visit active />);
    await act(() => Promise.resolve());
    expect(document.body.querySelector('[role="menu"]')).toBeNull();
  } finally {
    cleanup();
    Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
    Reflect.deleteProperty(HTMLElement.prototype, "hidePopover");
    vi.unstubAllGlobals();
  }
});

it("opens a list's menu with the actions of the row under the press", async () => {
  function List({ rows }: { rows: string[] }) {
    return (
      <MessageContextMenus>
        <div>
          <p>List header</p>
          {rows.map((id) => (
            <MessageActionBar
              key={id}
              withToolbar
              messageId={id}
              copyText={() => id}
              menuItems={{ edit: <MenuItem>{`Edit ${id}`}</MenuItem> }}
            >
              <div data-message-id={id}>
                <p>{`Text ${id}`}</p>
              </div>
            </MessageActionBar>
          ))}
        </div>
      </MessageContextMenus>
    );
  }
  const view = render(<List rows={["a", "b"]} />);
  expect(
    fireEvent.contextMenu(screen.getByText("List header"), { button: 2 }),
  ).toBe(true);
  expect(screen.queryByRole("menu")).toBeNull();

  expect(fireEvent.contextMenu(screen.getByText("Text a"), { button: 2 })).toBe(
    false,
  );
  expect(await screen.findByRole("menuitem", { name: "Edit a" })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

  fireEvent.contextMenu(screen.getByText("Text b"), { button: 2 });
  expect(await screen.findByRole("menuitem", { name: "Edit b" })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: "Edit a" })).toBeNull();

  view.rerender(<List rows={["a"]} />);
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
});

it("drops a row's queued Forward when the row goes before its list's menu closes", async () => {
  const forward = vi.fn();
  function List({ rows }: { rows: string[] }) {
    return (
      <MessageContextMenus>
        <div>
          {rows.map((id) => (
            <MessageActionBar
              key={id}
              withToolbar
              messageId={id}
              link={`buzz://${id}`}
              copyText={() => id}
              onForward={forward}
            >
              <div data-message-id={id}>
                <p>{`Text ${id}`}</p>
              </div>
            </MessageActionBar>
          ))}
        </div>
      </MessageContextMenus>
    );
  }
  const view = render(<List rows={["a"]} />);
  fireEvent.contextMenu(screen.getByText("Text a"), { button: 2 });
  const item = await screen.findByRole("menuitem", { name: "Forward message" });
  act(() => {
    fireEvent.click(item);
    view.rerender(<List rows={[]} />);
  });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(forward).not.toHaveBeenCalled();
});

it("opens a list's menu from the keyboard and keeps its focus in the list", async () => {
  const focused = vi.fn();
  const rowRef = { current: null as HTMLDivElement | null };
  render(
    <MessageContextMenus>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: Observes focus within the list, as the timeline does. */}
      <div
        onFocus={(event) =>
          focused(
            event.target.closest("[role=menu]") ? "menu" : "row",
            event.target.closest<HTMLElement>("[data-message-id]")?.dataset
              .messageId,
          )
        }
      >
        <button type="button">Jump to latest</button>
        <MessageActionBar
          withToolbar
          rowRef={rowRef}
          messageId="a"
          copyText={() => "a"}
          menuItems={{ edit: <MenuItem>Edit a</MenuItem> }}
        >
          <div data-message-id="a">
            <div ref={rowRef} tabIndex={-1} data-testid="message a">
              <button type="button">Open a</button>
            </div>
          </div>
        </MessageActionBar>
      </div>
    </MessageContextMenus>,
  );
  fireEvent.keyDown(screen.getByRole("button", { name: "Jump to latest" }), {
    key: "F10",
    shiftKey: true,
  });
  expect(screen.queryByRole("menu")).toBeNull();

  const control = screen.getByRole("button", { name: "Open a" });
  control.focus();
  fireEvent.keyDown(control, { key: "F10", shiftKey: true });
  const menu = await screen.findByRole("menu");
  await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
  // The list sees focus enter message a's menu, as it did a row's own.
  expect(focused).toHaveBeenLastCalledWith("menu", "a");
  fireEvent.keyDown(menu, { key: "Escape" });
  await waitFor(() => expect(document.activeElement).toBe(control));

  // A selected message gets focus back itself, not its first control.
  const message = screen.getByTestId("message a");
  message.focus();
  fireEvent.keyDown(message, { key: "F10", shiftKey: true });
  const again = await screen.findByRole("menu");
  await waitFor(() =>
    expect(again.contains(document.activeElement)).toBe(true),
  );
  fireEvent.keyDown(again, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(message));
});

it("does not steal focus from another open menu when a selected message's menu closes", async () => {
  const rowRef = { current: null as HTMLDivElement | null };
  let openOther!: () => void;
  const siblingChanges: Array<{ open: boolean; reason: string }> = [];
  function CompetingMenus() {
    const [otherOpen, setOtherOpen] = useState(false);
    openOther = () => setOtherOpen(true);
    return (
      <>
        <MessageContextMenus>
          <div>
            <MessageActionBar
              withToolbar
              rowRef={rowRef}
              messageId="a"
              copyText={() => "a"}
              menuItems={{ edit: <MenuItem>Edit a</MenuItem> }}
            >
              <div data-message-id="a">
                <div ref={rowRef} tabIndex={-1} data-testid="message a">
                  <button type="button">Open a</button>
                </div>
              </div>
            </MessageActionBar>
          </div>
        </MessageContextMenus>
        <MenuRoot
          modal={false}
          open={otherOpen}
          onOpenChange={(next, details) => {
            siblingChanges.push({ open: next, reason: details.reason });
            setOtherOpen(next);
          }}
        >
          <MenuTrigger render={<button type="button">Other menu</button>} />
          <MenuPopup>
            <MenuItem>Sibling action</MenuItem>
          </MenuPopup>
        </MenuRoot>
      </>
    );
  }
  render(<CompetingMenus />);

  const message = screen.getByTestId("message a");
  message.focus();
  fireEvent.keyDown(message, { key: "F10", shiftKey: true });
  const rowMenu = await screen.findByRole("menu");
  await waitFor(() =>
    expect(rowMenu.contains(document.activeElement)).toBe(true),
  );

  // Hold the selected row's menu in its exit transition so a competing open
  // menu can take focus before finalFocus runs.
  let release!: () => void;
  const finished = new Promise<void>((resolve) => {
    release = resolve;
  });
  const animations = vi.fn(() => [{ finished }]);
  Object.defineProperty(rowMenu, "getAnimations", { value: animations });

  try {
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit a" }));
    await waitFor(() => expect(animations).toHaveBeenCalled());

    // Another open menu takes focus while the selected row's menu is exiting.
    act(() => openOther());
    const siblingItem = await screen.findByRole("menuitem", {
      name: "Sibling action",
    });
    const siblingMenu = siblingItem.closest<HTMLElement>('[role="menu"]');
    expect(siblingMenu).not.toBeNull();
    await waitFor(() =>
      expect(siblingMenu?.contains(document.activeElement)).toBe(true),
    );

    // Finishing the selected row menu's exit must not steal focus from or
    // dismiss the sibling open menu.
    const stolenFocus = vi.fn();
    message.addEventListener("focusin", stolenFocus);
    try {
      await act(async () => release());
      await waitFor(() => expect(screen.queryByText("Edit a")).toBeNull());
      expect(stolenFocus).not.toHaveBeenCalled();
      expect(siblingChanges).toEqual([]);
      expect(
        screen.queryByRole("menuitem", { name: "Sibling action" }),
      ).not.toBeNull();
      expect(siblingMenu?.contains(document.activeElement)).toBe(true);
    } finally {
      message.removeEventListener("focusin", stolenFocus);
    }
  } finally {
    await act(async () => release());
  }
});

it("hides a revealed floating toolbar when a side workspace mounts over it", async () => {
  pointerMedia();
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const show = vi.fn();
  const hide = vi.fn();
  HTMLElement.prototype.showPopover = show;
  HTMLElement.prototype.hidePopover = hide;
  let frontElement: Element | null = null;
  const originalElementsFromPoint = document.elementsFromPoint;
  document.elementsFromPoint = () => (frontElement ? [frontElement] : []);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.hasAttribute("data-panel-workspace"))
        return new DOMRect(0, 0, 400, 600);
      if (this.hasAttribute("data-main-workspace"))
        return new DOMRect(0, 0, 400, 600);
      return new DOMRect(20, 40, 200, 30);
    },
  );
  function WorkspaceRow({ sideOpen }: { sideOpen: boolean }) {
    const rowRef = useRef<HTMLDivElement>(null);
    return (
      <>
        <div data-main-workspace="">
          <div ref={rowRef} data-testid="row">
            <div data-message-action-anchor="">Hello</div>
            <MessageActionBar rowRef={rowRef} copyText={() => "Hello"} />
          </div>
        </div>
        {sideOpen && (
          <div data-panel-workspace="">
            <div data-testid="side-pane">Thread</div>
          </div>
        )}
      </>
    );
  }
  try {
    const view = render(<WorkspaceRow sideOpen={false} />);
    const row = screen.getByTestId("row");
    fireEvent.pointerEnter(row);
    fireEvent.pointerOver(screen.getByText("Hello"));
    expect(row.hasAttribute("data-actions-revealed")).toBe(true);
    expect(show).toHaveBeenCalled();
    hide.mockClear();

    view.rerender(<WorkspaceRow sideOpen />);
    frontElement = screen.getByTestId("side-pane");
    // Let the DOM mutation observer invalidate the cached workspaces before rAF.
    await act(async () => {
      await Promise.resolve();
      const pending = frames.splice(0);
      for (const callback of pending) callback(16);
    });
    expect(hide).toHaveBeenCalled();
    expect(row.hasAttribute("data-actions-revealed")).toBe(false);
  } finally {
    document.elementsFromPoint = originalElementsFromPoint;
    Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
    Reflect.deleteProperty(HTMLElement.prototype, "hidePopover");
    vi.unstubAllGlobals();
  }
});

it("places the floating toolbar from the first attachment that draws, past a hidden blank one", () => {
  pointerMedia();
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const show = vi.fn();
  HTMLElement.prototype.showPopover = show;
  HTMLElement.prototype.hidePopover = vi.fn();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.hidden) return new DOMRect(0, 0, 0, 0);
      if (this.hasAttribute("data-message-scroller"))
        return new DOMRect(0, 100, 400, 600);
      return new DOMRect(20, 140, 200, 40);
    },
  );
  function FilesRow() {
    const rowRef = useRef<HTMLDivElement>(null);
    return (
      <div data-message-scroller="">
        <div ref={rowRef} data-testid="row">
          <div data-message-attachments="">
            <div hidden />
            <div>notes.md</div>
          </div>
          <MessageActionBar rowRef={rowRef} copyText={() => "notes.md"} />
        </div>
      </div>
    );
  }
  try {
    render(<FilesRow />);
    const row = screen.getByTestId("row");
    fireEvent.pointerEnter(row);
    fireEvent.pointerOver(screen.getByText("notes.md"));
    expect(row.hasAttribute("data-actions-revealed")).toBe(true);
    expect(show).toHaveBeenCalled();
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
    Reflect.deleteProperty(HTMLElement.prototype, "hidePopover");
    vi.unstubAllGlobals();
  }
});
