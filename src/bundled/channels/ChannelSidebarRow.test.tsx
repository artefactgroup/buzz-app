// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLayoutEffect, useState } from "react";
import {
  ChannelNavigationProvider,
  useChannelNavigation,
  type ChannelRowButton,
} from "../../features/channel-navigation/ChannelNavigationState";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { RelayData } from "../../features/relay/service";
import {
  SPRING_LOAD_DELAY_MS,
  SPRING_LOAD_GRACE_MS,
} from "../../features/messages/spring-loaded-drag";
import { ChannelSidebarRow } from "./ChannelSidebarRow";

afterEach(cleanup);
it("offers a separate hide action only for DM rows", async () => {
  const onHideDm = vi.fn();
  const onSelect = vi.fn();
  render(
    <ChannelSidebarRow
      channel={{ id: "dm", name: "Alice", channelType: "dm" }}
      icon={<svg />}
      onSelect={onSelect}
      onPrepare={() => {}}
      onHideDm={onHideDm}
    />,
  );
  const remove = screen.getByRole("button", {
    name: "Remove Alice from DMs",
  });
  expect(remove).not.toHaveAttribute("title");
  await userEvent.setup().click(remove);
  expect(onHideDm).toHaveBeenCalledWith("dm");
  expect(onSelect).not.toHaveBeenCalled();
});
it("keeps focus in the sidebar when removing its last visible DM", async () => {
  function OnlyDm() {
    const [visible, setVisible] = useState(true);
    return (
      <div>
        <div data-sidebar-section="">
          <details open>
            <summary>Channels</summary>
          </details>
        </div>
        {visible && (
          <div data-sidebar-section="">
            <details open>
              <summary>DMs</summary>
            </details>
            <ChannelSidebarRow
              channel={{ id: "dm", name: "Alice", channelType: "dm" }}
              icon={<svg />}
              onSelect={() => {}}
              onPrepare={() => {}}
              onHideDm={() => setVisible(false)}
            />
          </div>
        )}
      </div>
    );
  }
  render(<OnlyDm />);
  const remove = screen.getByRole("button", { name: "Remove Alice from DMs" });
  remove.focus();
  await userEvent.setup().keyboard("{Enter}");
  expect(screen.queryByText("DMs")).not.toBeInTheDocument();
  expect(screen.getByText("Channels")).toHaveFocus();
});

it("skips an exiting neighbor when removing a DM", async () => {
  render(
    <div data-sidebar-section="dms">
      <ChannelSidebarRow
        channel={{ id: "alice", name: "Alice", channelType: "dm" }}
        icon={<svg />}
        onSelect={() => {}}
        onPrepare={() => {}}
        onHideDm={() => {}}
      />
      <div inert>
        <button type="button" data-channel-id="bob">
          Leaving Bob
        </button>
      </div>
      <button type="button" data-channel-id="bob">
        Bob
      </button>
    </div>,
  );
  const user = userEvent.setup();
  await user.click(
    screen.getByRole("button", { name: "Remove Alice from DMs" }),
  );
  expect(screen.getByRole("button", { name: "Bob" })).toHaveFocus();
});
it("draws a tile as its identity alone, named and selectable, with its unread on top", async () => {
  const onSelect = vi.fn();
  render(
    <ChannelSidebarRow
      channel={{ id: "eng", name: "engineering", channelType: "stream" }}
      icon={<svg />}
      tile={<span data-testid="monogram">ENG</span>}
      badge={<span data-testid="unread" />}
      onSelect={onSelect}
      onPrepare={() => {}}
      onHideDm={() => {}}
    />,
  );
  const tile = screen.getByRole("button", { name: "engineering" });
  expect(tile).toHaveAttribute("data-variant", "avatar");
  expect(tile).toContainElement(screen.getByTestId("monogram"));
  // The unread mark sits in the button, like a row's, so unread scans that
  // resolve a marker to its row find it in either display.
  expect(tile).toContainElement(screen.getByTestId("unread"));
  expect(
    screen.queryByRole("button", { name: /^Remove / }),
  ).not.toBeInTheDocument();
  await userEvent.setup().click(tile);
  expect(onSelect).toHaveBeenCalledWith("eng");
});

it("opens the pressed Channels row when it moves away under a still pointer, never twice", async () => {
  const onSelect = vi.fn();
  const onSelectDm = vi.fn();
  render(
    <>
      <ChannelSidebarRow
        channel={{ id: "eng", name: "engineering", channelType: "forum" }}
        icon={<svg />}
        onSelect={onSelect}
        onPrepare={() => {}}
      />
      <ChannelSidebarRow
        channel={{ id: "dm", name: "Alice", channelType: "dm" }}
        icon={<svg />}
        onSelect={onSelectDm}
        onPrepare={() => {}}
      />
      <div data-testid="moved-in" />
    </>,
  );
  const row = screen.getByRole("button", { name: "engineering" });
  const movedIn = screen.getByTestId("moved-in");
  const pointer = (type: string, target: Element, x = 10, ctrlKey = false) => {
    const event = new MouseEvent(type, {
      bubbles: true,
      button: 0,
      clientX: x,
      clientY: 10,
      ctrlKey,
    });
    Object.defineProperty(event, "isPrimary", { value: true });
    fireEvent(target, event);
  };
  const settle = () => act(() => new Promise((done) => setTimeout(done)));

  // Another row slid under the pointer: the release lands outside this row.
  pointer("pointerdown", row);
  pointer("pointerup", movedIn);
  fireEvent.click(document.body);
  await settle();
  expect(onSelect).toHaveBeenCalledTimes(1);

  // The browser's own click still selects once.
  pointer("pointerdown", row);
  pointer("pointerup", row);
  fireEvent.click(row);
  await settle();
  expect(onSelect).toHaveBeenCalledTimes(2);

  // A pull past the slop is a drag, not a click.
  pointer("pointerdown", row);
  pointer("pointermove", document.body, 30);
  pointer("pointerup", movedIn, 30);
  await settle();
  expect(onSelect).toHaveBeenCalledTimes(2);

  // A macOS Control-click opens the row's context menu, whose backdrop takes the release.
  pointer("pointerdown", row, 10, true);
  fireEvent.contextMenu(row);
  pointer("pointerup", movedIn, 10, true);
  await settle();
  expect(onSelect).toHaveBeenCalledTimes(2);

  // Other rows keep the browser's outcome.
  pointer("pointerdown", screen.getByRole("button", { name: "Alice" }));
  pointer("pointerup", movedIn);
  await settle();
  expect(onSelectDm).not.toHaveBeenCalled();
});

it("names a tile by its tooltip label when its title isn't plain text", async () => {
  render(
    <ChannelSidebarRow
      channel={{ id: "dm", name: "Alice", channelType: "dm" }}
      icon={<svg />}
      tile={<span>A</span>}
      title={<span>Alice, Helper</span>}
      tooltip="Alice, with agents Helper"
      onSelect={() => {}}
      onPrepare={() => {}}
      onHideDm={() => {}}
    />,
  );
  await userEvent.setup().hover(screen.getByRole("button"));
  expect(await screen.findByRole("tooltip")).toHaveTextContent(
    "Alice, with agents Helper",
  );
});

it("opens its conversation when a file drag rests on it, unless already open", () => {
  vi.useFakeTimers();
  try {
    const onSelect = vi.fn();
    // jsdom drag events carry no pointer position, and each drag here comes
    // in at its own point.
    let clientX = 1;
    const drag = (
      kind: "dragEnter" | "dragOver" | "dragLeave",
      target: HTMLElement,
    ) => {
      const event = createEvent[kind](target, {
        dataTransfer: { types: ["Files"] },
      });
      Object.defineProperty(event, "clientX", { value: clientX });
      fireEvent(target, event);
    };
    // The delay ends, and the target opens on the drag's next dragover.
    const rest = () => {
      vi.advanceTimersByTime(SPRING_LOAD_DELAY_MS);
      drag("dragOver", row);
    };
    const view = render(
      <ChannelSidebarRow
        channel={{ id: "general", name: "General", channelType: "stream" }}
        icon={<svg />}
        onSelect={onSelect}
        onPrepare={() => {}}
      />,
    );
    const row = screen.getByRole("button", { name: "General" });
    fireEvent.dragEnter(row, { dataTransfer: { types: ["text/plain"] } });
    vi.advanceTimersByTime(SPRING_LOAD_DELAY_MS);
    expect(onSelect).not.toHaveBeenCalled();
    drag("dragEnter", row);
    expect(row).not.toHaveAttribute("data-spring-loaded");
    vi.advanceTimersByTime(SPRING_LOAD_GRACE_MS);
    expect(row).toHaveAttribute("data-spring-loaded", "on");
    rest();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("general");
    drag("dragLeave", row);
    clientX = 2;
    view.rerender(
      <ChannelSidebarRow
        channel={{ id: "general", name: "General", channelType: "stream" }}
        icon={<svg />}
        selected="general"
        onSelect={onSelect}
        onPrepare={() => {}}
      />,
    );
    drag("dragEnter", row);
    expect(row).not.toHaveAttribute("data-spring-loaded");
    rest();
    expect(onSelect).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

const channel = { id: "general", name: "general", channelType: "stream" };
const connection = {
  session: { sidebarPreferences: { setMute: async () => [] } },
  status: "ready",
  scope: "row-test",
};
const relay = {
  snapshot: () => connection,
  subscribe: () => () => {},
} as unknown as RelayData;
function RowButtonHarness({
  eligible,
  selected,
  activate,
}: {
  /** A function is read whenever the row reads its buttons. */
  eligible: boolean | (() => boolean);
  selected: boolean;
  activate: (trigger: HTMLElement | null) => void;
}) {
  return (
    <ChannelNavigationProvider relay={relay}>
      <LendRowButtons
        channelId="general"
        buttons={() =>
          (typeof eligible === "function" ? eligible() : eligible)
            ? [{ key: "panel", text: "Sketch", label: "New sketch", activate }]
            : []
        }
      />
      <ChannelSidebarRow
        channel={channel as ChannelSummary}
        icon={<svg />}
        selected={selected ? "general" : undefined}
        onSelect={() => {}}
        onPrepare={() => {}}
      />
    </ChannelNavigationProvider>
  );
}
function LendRowButtons({
  channelId,
  buttons,
}: {
  channelId: string;
  buttons: () => readonly ChannelRowButton[];
}) {
  const rowButtons = useChannelNavigation()?.rowButtons;
  useLayoutEffect(
    () => rowButtons?.publish({ channelId, buttons }),
    [rowButtons, channelId, buttons],
  );
  return null;
}

it("lends the selected row its eligible channel menu buttons, which open their panel", async () => {
  const activate = vi.fn();
  const view = render(
    <RowButtonHarness eligible selected={false} activate={activate} />,
  );
  expect(screen.queryByRole("button", { name: "New sketch" })).toBeNull();
  view.rerender(
    <RowButtonHarness eligible={false} selected activate={activate} />,
  );
  expect(screen.queryByRole("button", { name: "New sketch" })).toBeNull();
  view.rerender(<RowButtonHarness eligible selected activate={activate} />);
  const button = screen.getByRole("button", { name: "New sketch" });
  expect(button).toHaveTextContent("Sketch");
  await userEvent.setup().click(button);
  expect(activate).toHaveBeenCalledWith(button);
});

it("reads its row buttons' eligibility again when pointed at or focused", () => {
  let eligible = false;
  render(
    <RowButtonHarness eligible={() => eligible} selected activate={() => {}} />,
  );
  const select = screen.getByRole("button", { name: "general" });
  const row = select.closest("[data-channel-sidebar-row]") as HTMLElement;
  expect(screen.queryByRole("button", { name: "New sketch" })).toBeNull();
  eligible = true;
  fireEvent.pointerEnter(row);
  expect(
    screen.getByRole("button", { name: "New sketch" }),
  ).toBeInTheDocument();
  eligible = false;
  fireEvent.pointerLeave(row);
  fireEvent.pointerEnter(row);
  expect(screen.queryByRole("button", { name: "New sketch" })).toBeNull();
  eligible = true;
  act(() => select.focus());
  expect(
    screen.getByRole("button", { name: "New sketch" }),
  ).toBeInTheDocument();
});
