// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readView, writeView } from "../../shared/view-state";
import type { SeenStore } from "../../shared/design-system/ui/EducationHint";
import {
  SidebarCardResize,
  useSidebarCardSize,
  useSidebarCardWindow,
} from "./SidebarCardResize";
import { SeenContext, sidebarTourKey } from "./seen-context";

const ROW = 32;
afterEach(cleanup);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
/** Reports from the card's size observer, as a width or row-height change
 * would send. */
let resized: () => void = () => {};
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
    run(0);
    return 1;
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(report: () => void) {
        resized = () => act(report);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

type Mark = "dm" | "mention" | "channel" | "muted";

function Card({
  rows,
  marks = {},
  open,
  held,
  onSeeMore,
}: {
  rows: number;
  onSeeMore?: () => void;
  /** The row of the open conversation. */
  open?: number;
  /** The row just moved into the card. */
  held?: number;
  /** Unread on a row: a DM, a mention of you, ordinary channel backlog, or a
   * mention in a muted channel. */
  marks?: Record<number, Mark>;
}) {
  const [size, resize, toggle] = useSidebarCardSize("scope", "group:work");
  return (
    <div data-testid="card" data-size={String(size)}>
      <SidebarCardResize
        label="Work"
        size={size}
        onResize={resize}
        onToggle={toggle}
        onSeeMore={onSeeMore}
      >
        {Array.from({ length: rows }, (_, index) => `Row ${index}`).map(
          (row) => (
            <div key={row} data-card-row="">
              <button
                type="button"
                aria-current={
                  open === Number(row.slice(4)) ? "page" : undefined
                }
                data-card-held={held === Number(row.slice(4)) ? "" : undefined}
                data-channel-id={row}
                data-channel-type={
                  marks[Number(row.slice(4))] === "dm" ? "dm" : "stream"
                }
              >
                {row}
                {marks[Number(row.slice(4))] && (
                  <span
                    data-channel-unread=""
                    data-channel-muted={
                      marks[Number(row.slice(4))] === "muted" ? "" : undefined
                    }
                  />
                )}
                {/* Only a DM or a mention of you needs you; backlog and a
                    muted conversation never do. */}
                {(marks[Number(row.slice(4))] === "dm" ||
                  marks[Number(row.slice(4))] === "mention") && (
                  <span data-channel-needs-you="" aria-hidden="true" />
                )}
              </button>
            </div>
          ),
        )}
      </SidebarCardResize>
    </div>
  );
}

/** jsdom has no layout: stack rows at a fixed pitch from the list's top, or
 * wrap them as tiles, `perRow` to a line. */
function layOut(pitch = ROW, perRow = 1) {
  const rows = [...document.querySelectorAll<HTMLElement>("[data-card-row]")];
  const list = rows[0]?.parentElement as HTMLElement;
  for (const [index, row] of rows.entries()) {
    const line = Math.floor(index / perRow);
    row.getBoundingClientRect = () =>
      ({ top: line * pitch, bottom: (line + 1) * pitch }) as DOMRect;
  }
  list.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  const full = Math.ceil(rows.length / perRow) * pitch;
  Object.defineProperty(list, "scrollHeight", {
    value: full,
    configurable: true,
  });
  Object.defineProperty(list, "offsetHeight", {
    get: () => Number.parseFloat(list.style.maxHeight) || full,
    configurable: true,
  });
  return list;
}

const saved = () => readView<unknown>("scope", "sidebar:card-sizes", {});

it("offers a grip only when there is a row to hide", async () => {
  const { rerender } = render(<Card rows={1} />);
  expect(screen.queryByLabelText("Resize Work")).toBeNull();
  rerender(<Card rows={3} />);
  expect(await screen.findByLabelText("Resize Work")).toBeInTheDocument();
});

it("follows the pointer, settles on a whole row, and remembers it", () => {
  render(<Card rows={5} />);
  const list = layOut();
  const grip = screen.getByLabelText("Resize Work");
  fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientY: 160 });
  fireEvent.pointerMove(window, { pointerId: 1, clientY: 110 });
  expect(list.style.maxHeight).toBe("110px");
  fireEvent.pointerUp(window, { pointerId: 1, clientY: 110 });
  expect(list.style.maxHeight).toBe(`${3 * ROW}px`);
  expect(saved()).toEqual({ "group:work": 3 });
  cleanup();
  render(<Card rows={5} />);
  expect(screen.getByTestId("card")).toHaveAttribute("data-size", "3");
  expect(
    [...document.querySelectorAll("[data-card-row]")].map((row) =>
      row.hasAttribute("data-card-clipped"),
    ),
  ).toEqual([false, false, false, true, true]);
});

it("keeps a card's count across a list, icons and back, and never saves the rounding", () => {
  render(<Card rows={20} />);
  const list = layOut();
  resized();
  expect(list.style.maxHeight).toBe(`${7 * ROW}px`);
  // As icons, five to a line: seven rounds up to fill the second line.
  layOut(ROW, 5);
  resized();
  expect(list.style.maxHeight).toBe(`${2 * ROW}px`);
  expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "10");
  // A wider sidebar fits all seven on one line, which shows full.
  layOut(ROW, 8);
  resized();
  expect(list.style.maxHeight).toBe(`${ROW}px`);
  expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "8");
  // Back as a list: exactly seven, and nothing was ever saved.
  layOut();
  resized();
  expect(list.style.maxHeight).toBe(`${7 * ROW}px`);
  expect(saved()).toEqual({});
});

it("saves the tiles through the row an icon drag settles on", () => {
  render(<Card rows={20} />);
  const list = layOut(ROW, 5);
  resized();
  const grip = screen.getByLabelText("Resize Work");
  fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientY: 64 });
  fireEvent.pointerMove(window, { pointerId: 1, clientY: 100 });
  fireEvent.pointerUp(window, { pointerId: 1, clientY: 100 });
  // Three lines of five.
  expect(list.style.maxHeight).toBe(`${3 * ROW}px`);
  expect(saved()).toEqual({ "group:work": 15 });
  layOut();
  resized();
  expect(list.style.maxHeight).toBe(`${15 * ROW}px`);
});

it("shows the default for a card whose old pixel height was saved", () => {
  writeView("scope", "sidebar:card-heights", { "group:work": 3 * ROW });
  render(<Card rows={20} />);
  const list = layOut();
  resized();
  expect(screen.getByTestId("card")).toHaveAttribute("data-size", "undefined");
  expect(list.style.maxHeight).toBe(`${7 * ROW}px`);
});

it("steps a row with the keyboard, and double-click opens full and resets to seven", () => {
  render(<Card rows={9} />);
  const list = layOut();
  const grip = screen.getByLabelText("Resize Work");
  fireEvent.keyDown(grip, { key: "ArrowUp" });
  expect(list.style.maxHeight).toBe(`${8 * ROW}px`);
  // A double-click's own clicks press and release without moving.
  for (const _ of [1, 2]) {
    fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientY: 128 });
    fireEvent.pointerUp(window, { pointerId: 1, clientY: 128 });
  }
  expect(grip.style.pointerEvents).toBe("");
  fireEvent.doubleClick(grip);
  expect(list.style.maxHeight).toBe("");
  // Closing full resets to the default, not the dragged height.
  fireEvent.doubleClick(grip);
  expect(list.style.maxHeight).toBe(`${7 * ROW}px`);
});

/** A Seen service where the tour is behind them but the grip's tip still
 * shows. */
function Unseen({ children }: { children: ReactNode }) {
  const [seen] = useState<SeenStore>(() => {
    const marks = new Set<string>([sidebarTourKey]);
    const listeners = new Set<() => void>();
    return {
      has: (key) => marks.has(key),
      mark: (key) => {
        marks.add(key);
        for (const listener of listeners) listener();
      },
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
  });
  return <SeenContext.Provider value={seen}>{children}</SeenContext.Provider>;
}

it.each([
  [9, false, "Drag to resize · Double-click to expand"],
  [9, true, "Drag to resize · Double-click to collapse"],
  [3, false, "Drag to resize"],
  [3, true, "Drag to resize"],
])(
  "offers double-click in the grip's tip only when it changes what %i rows show (full: %s)",
  async (rows, full, tip) => {
    const user = userEvent.setup();
    if (full)
      writeView("scope", "sidebar:card-sizes", {
        "group:work": Number.MAX_SAFE_INTEGER,
      });
    render(
      <Unseen>
        <Card rows={rows} />
      </Unseen>,
    );
    layOut();
    const grip = screen.getByRole("separator", { name: "Resize Work" });
    await user.hover(grip);
    const hint = await screen.findByRole(
      "tooltip",
      { hidden: true },
      { timeout: 3000 },
    );
    expect(hint).toHaveTextContent(new RegExp(`^${tip}$`));
    // The grip keeps its own name, and the tip describes it while it shows.
    expect(grip).toHaveAccessibleName("Resize Work");
    expect(grip).toHaveAccessibleDescription(tip);
  },
);

it("tells assistive technology how many rows show, and Enter toggles full", () => {
  render(<Card rows={9} />);
  const list = layOut();
  const grip = screen.getByRole("separator", { name: "Resize Work" });
  fireEvent.keyDown(grip, { key: "ArrowUp" });
  expect(grip).toHaveAttribute("aria-valuenow", "8");
  expect(grip).toHaveAttribute("aria-valuemax", "9");
  expect(grip).toHaveAttribute("aria-valuetext", "8 of 9 conversations");
  fireEvent.keyDown(grip, { key: "Enter" });
  expect(list.style.maxHeight).toBe("");
  expect(grip).toHaveAttribute("aria-valuenow", "9");
  fireEvent.keyDown(grip, { key: "Enter" });
  expect(list.style.maxHeight).toBe(`${7 * ROW}px`);
});

it("keeps the grip showing while rows are past the card's edge", () => {
  render(<Card rows={5} />);
  layOut();
  const grip = screen.getByRole("separator", { name: "Resize Work" });
  fireEvent.keyDown(grip, { key: "ArrowUp" });
  expect(grip).toHaveAttribute("data-more");
  fireEvent.keyDown(grip, { key: "Enter" });
  expect(grip).not.toHaveAttribute("data-more");
});

it("counts unread that waits on you past the edge, and opens to the lowest", () => {
  render(<Card rows={6} marks={{ 3: "dm", 4: "channel", 5: "mention" }} />);
  const list = layOut();
  const grip = screen.getByRole("separator", { name: "Resize Work" });
  expect(screen.queryByRole("button", { name: /unread/ })).toBeNull();
  for (const _ of [1, 2, 3]) fireEvent.keyDown(grip, { key: "ArrowUp" });
  expect(list.style.maxHeight).toBe(`${3 * ROW}px`);
  // The DM and the mention count; ordinary channel backlog does not.
  fireEvent.click(
    screen.getByRole("button", { name: "2 more unread in Work" }),
  );
  // The mention is the last row, so the card opens full.
  expect(list.style.maxHeight).toBe("");
  expect(screen.queryByRole("button", { name: /unread/ })).toBeNull();
});

it("opens only as far as the lowest unread that waits on you, then gives See all back", () => {
  render(
    <Card
      rows={6}
      marks={{ 3: "mention", 5: "channel" }}
      onSeeMore={() => {}}
    />,
  );
  const list = layOut();
  const grip = screen.getByRole("separator", { name: "Resize Work" });
  for (const _ of [1, 2, 3]) fireEvent.keyDown(grip, { key: "ArrowUp" });
  // The unread takes See all's place while it's hidden.
  expect(screen.queryByRole("button", { name: /^See all/ })).toBeNull();
  fireEvent.click(
    screen.getByRole("button", {
      name: "1 more unread in Work",
    }),
  );
  expect(list.style.maxHeight).toBe(`${4 * ROW}px`);
  expect(screen.queryByRole("button", { name: /unread/ })).toBeNull();
  // Rows are still past the edge, so See all returns for them.
  expect(
    screen.getByRole("button", { name: "See all in Work, 6 conversations" }),
  ).toBeInTheDocument();
});

it("follows a marker that changes in place, and leaves muted ones out", async () => {
  const { rerender } = render(<Card rows={5} marks={{ 4: "channel" }} />);
  layOut();
  const grip = screen.getByRole("separator", { name: "Resize Work" });
  for (const _ of [1, 2]) fireEvent.keyDown(grip, { key: "ArrowUp" });
  expect(screen.queryByRole("button", { name: /unread/ })).toBeNull();
  // The same row's backlog becomes a mention of you.
  rerender(<Card rows={5} marks={{ 4: "mention" }} />);
  await act(async () => {});
  expect(
    screen.getByRole("button", {
      name: "1 more unread in Work",
    }),
  ).toBeInTheDocument();
  // Then its channel is muted, without the row re-rendering: the row stops
  // needing you, so its marker goes while the muted evidence stays.
  await act(async () => {
    document
      .querySelector('[data-channel-id="Row 4"] [data-channel-unread]')
      ?.setAttribute("data-channel-muted", "");
    document
      .querySelector('[data-channel-id="Row 4"] [data-channel-needs-you]')
      ?.remove();
  });
  expect(screen.queryByRole("button", { name: /unread/ })).toBeNull();
});

it("leaves out a conversation on its way out", async () => {
  render(<Card rows={5} marks={{ 4: "dm" }} />);
  layOut();
  const grip = screen.getByRole("separator", { name: "Resize Work" });
  for (const _ of [1, 2]) fireEvent.keyDown(grip, { key: "ArrowUp" });
  expect(
    screen.getByRole("button", { name: "1 more unread in Work" }),
  ).toBeInTheDocument();
  await act(async () => {
    document
      .querySelector('[data-channel-id="Row 4"]')
      ?.closest("[data-card-row]")
      ?.setAttribute("data-card-leaving", "");
  });
  expect(screen.queryByRole("button", { name: /unread/ })).toBeNull();
});

it("settles what changed while the window was hidden before it shows again", async () => {
  const { rerender } = render(
    <Card rows={7} marks={{ 4: "mention", 5: "dm", 6: "mention" }} />,
  );
  const list = layOut();
  const grip = screen.getByRole("separator", { name: "Resize Work" });
  for (const _ of [1, 2, 3]) fireEvent.keyDown(grip, { key: "ArrowUp" });
  expect(
    screen.getByRole("button", { name: "3 more unread in Work" }),
  ).toBeInTheDocument();
  // The window goes to another Space: it draws no frames until it's back.
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
    frames.push(run);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  // Meanwhile two of them are read elsewhere.
  rerender(<Card rows={7} marks={{ 4: "mention" }} />);
  await act(async () => {});
  // The card already shows where it lands, so nothing moves as it returns.
  expect(
    screen.getByRole("button", { name: "1 more unread in Work" }),
  ).toBeInTheDocument();
  expect(list.style.maxHeight).toBe(`${4 * ROW}px`);
});

it("never counts a muted conversation past the edge", () => {
  render(<Card rows={5} marks={{ 3: "muted", 4: "dm" }} />);
  layOut();
  const grip = screen.getByRole("separator", { name: "Resize Work" });
  for (const _ of [1, 2]) fireEvent.keyDown(grip, { key: "ArrowUp" });
  expect(
    screen.getByRole("button", {
      name: "1 more unread in Work",
    }),
  ).toBeInTheDocument();
});

it("hands focus to the grip when a focused unread row goes because its unread was read elsewhere", async () => {
  const { rerender } = render(<Card rows={5} marks={{ 3: "mention" }} />);
  layOut();
  const grip = screen.getByRole("separator", { name: "Resize Work" });
  for (const _ of [1, 2]) fireEvent.keyDown(grip, { key: "ArrowUp" });
  const unreadRow = screen.getByRole("button", {
    name: "1 more unread in Work",
  });
  unreadRow.focus();
  rerender(<Card rows={5} />);
  await act(async () => {});
  expect(unreadRow).not.toBeInTheDocument();
  expect(grip).toHaveFocus();
});

it("never hands a focused unread row's focus to See all when it takes the row back", async () => {
  const { rerender } = render(
    <Card rows={5} marks={{ 3: "mention" }} onSeeMore={() => {}} />,
  );
  layOut();
  const grip = screen.getByRole("separator", { name: "Resize Work" });
  for (const _ of [1, 2]) fireEvent.keyDown(grip, { key: "ArrowUp" });
  screen.getByRole("button", { name: "1 more unread in Work" }).focus();
  rerender(<Card rows={5} onSeeMore={() => {}} />);
  await act(async () => {});
  expect(
    screen.getByRole("button", { name: /^See all in Work/ }),
  ).not.toHaveFocus();
  expect(grip).toHaveFocus();
});

it("leaves focus the user moved when an unread row goes", async () => {
  const { rerender } = render(<Card rows={5} marks={{ 3: "mention" }} />);
  layOut();
  const grip = screen.getByRole("separator", { name: "Resize Work" });
  for (const _ of [1, 2]) fireEvent.keyDown(grip, { key: "ArrowUp" });
  screen.getByRole("button", { name: "1 more unread in Work" }).focus();
  const elsewhere = screen.getByRole("button", { name: "Row 0" });
  elsewhere.focus();
  rerender(<Card rows={5} />);
  await act(async () => {});
  expect(elsewhere).toHaveFocus();
});

it("hands focus to the grip when the unread row is used from the keyboard", () => {
  render(<Card rows={5} marks={{ 3: "mention" }} />);
  layOut();
  const grip = screen.getByRole("separator", { name: "Resize Work" });
  for (const _ of [1, 2]) fireEvent.keyDown(grip, { key: "ArrowUp" });
  const unreadRow = screen.getByRole("button", {
    name: "1 more unread in Work",
  });
  unreadRow.focus();
  // Keyboard activation clicks with no pointer detail.
  fireEvent.click(unreadRow, { detail: 0 });
  expect(unreadRow).not.toBeInTheDocument();
  expect(grip).toHaveFocus();
});

it("remembers full when the unread row opens to the last row", () => {
  render(<Card rows={5} marks={{ 4: "dm" }} />);
  const list = layOut();
  const grip = screen.getByRole("separator", { name: "Resize Work" });
  for (const _ of [1, 2]) fireEvent.keyDown(grip, { key: "ArrowUp" });
  fireEvent.click(
    screen.getByRole("button", {
      name: "1 more unread in Work",
    }),
  );
  expect(list.style.maxHeight).toBe("");
  expect(screen.getByTestId("card")).toHaveAttribute(
    "data-size",
    String(Number.MAX_SAFE_INTEGER),
  );
});

/** Lay rows out before the first render, so the default clip can measure. */
function layOutAhead() {
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (!this.hasAttribute("data-card-row")) return { top: 0 } as DOMRect;
      const index = [...(this.parentElement?.children ?? [])].indexOf(this);
      return { top: index * ROW, bottom: (index + 1) * ROW } as DOMRect;
    });
  const height = vi
    .spyOn(HTMLElement.prototype, "scrollHeight", "get")
    .mockImplementation(function (this: HTMLElement) {
      return this.querySelectorAll("[data-card-row]").length * ROW;
    });
  return () => {
    rect.mockRestore();
    height.mockRestore();
  };
}

it("shows seven rows until changed, full shows every row, and full toggles back to seven", () => {
  const restore = layOutAhead();
  try {
    render(<Card rows={60} />);
    const list = document.querySelector<HTMLElement>("[data-card-row]")
      ?.parentElement as HTMLElement;
    expect(list.style.maxHeight).toBe(`${7 * ROW}px`);
    const grip = screen.getByLabelText("Resize Work");
    fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientY: 320 });
    fireEvent.pointerMove(window, { pointerId: 1, clientY: 9000 });
    fireEvent.pointerUp(window, { pointerId: 1, clientY: 9000 });
    // All sixty rows show, with no cap.
    expect(list.style.maxHeight).toBe("");
    // Closing full returns to the first seven rows.
    fireEvent.doubleClick(grip);
    expect(list.style.maxHeight).toBe(`${7 * ROW}px`);
  } finally {
    restore();
  }
});

it("makes rows past the card's edge inert and lands a saved height on a whole row", async () => {
  const { rerender } = render(<Card rows={5} />);
  const list = layOut();
  const grip = screen.getByLabelText("Resize Work");
  // Release between rows two and three, then change the text size so the
  // saved height no longer falls on a row edge.
  fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientY: 160 });
  fireEvent.pointerMove(window, { pointerId: 1, clientY: 70 });
  fireEvent.pointerUp(window, { pointerId: 1, clientY: 70 });
  expect(list.style.maxHeight).toBe(`${2 * ROW}px`);
  const rows = [...list.querySelectorAll<HTMLElement>("[data-card-row]")];
  expect(rows.map((row) => row.inert === true)).toEqual([
    false,
    false,
    true,
    true,
    true,
  ]);
  expect(rows[2]).toHaveAttribute("data-card-clipped");
  // Larger text: rows are now 40px tall, so 64px is nearest to row two's end.
  // A row arriving and leaving makes the card measure again.
  await act(async () => rerender(<Card rows={6} />));
  layOut(40);
  await act(async () => rerender(<Card rows={5} />));
  expect(list.style.maxHeight).toBe("80px");
  expect(rows.map((row) => row.inert === true)).toEqual([
    false,
    false,
    true,
    true,
    true,
  ]);
  // A row leaving the list is inert on its own; clipping never wakes it.
  (rows[0] as HTMLElement).inert = true;
  fireEvent.doubleClick(grip);
  expect(rows.map((row) => row.inert === true)).toEqual([
    true,
    false,
    false,
    false,
    false,
  ]);
});

it("keeps a copy leaving past the edge inert when the card opens over it", () => {
  render(<Card rows={10} />);
  layOut();
  resized();
  const rows = [...document.querySelectorAll<HTMLElement>("[data-card-row]")];
  const leaving = rows[8] as HTMLElement;
  expect(leaving).toHaveAttribute("data-card-clipped");
  leaving.setAttribute("data-card-leaving", "");
  fireEvent.doubleClick(screen.getByRole("separator"));
  expect(leaving).not.toHaveAttribute("data-card-clipped");
  expect(leaving.inert).toBe(true);
  expect(rows[7]?.inert).toBe(false);
});

it("pins the open conversation under the last row while it sorts past the edge", () => {
  const { rerender } = render(<Card rows={12} open={10} />);
  const list = layOut();
  resized();
  const rows = [...document.querySelectorAll<HTMLElement>("[data-card-row]")];
  const pinned = rows[10] as HTMLElement;
  // Seven rows, then the open one, which is neither inert nor clipped.
  expect(pinned).toHaveAttribute("data-card-pinned");
  expect(pinned.style.getPropertyValue("--card-pin-top")).toBe(`${7 * ROW}px`);
  expect(list.style.maxHeight).toBe(`${8 * ROW}px`);
  expect(pinned.inert).toBe(false);
  expect(pinned).not.toHaveAttribute("data-card-clipped");
  expect(rows[7]).toHaveAttribute("data-card-clipped");
  expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "7");
  // The size it saves is the card's own, not counting the pinned row.
  expect(saved()).toEqual({});
  // Caught mid-slide, as a reorder made while the window is hidden leaves it,
  // it still takes one row under the edge, not the slide's distance more.
  vi.stubGlobal(
    "DOMMatrixReadOnly",
    class {
      m42: number;
      constructor(transform: string) {
        this.m42 = Number(/translateY\((-?[\d.]+)px\)/.exec(transform)?.[1]);
      }
    },
  );
  pinned.dataset.moving = "";
  pinned.style.transform = `translateY(${-ROW}px)`;
  pinned.getBoundingClientRect = () =>
    ({ top: 9 * ROW, bottom: 10 * ROW }) as DOMRect;
  resized();
  expect(list.style.maxHeight).toBe(`${8 * ROW}px`);
  // Opening one that shows, or none, puts it back.
  rerender(<Card rows={12} open={2} />);
  resized();
  expect(pinned).not.toHaveAttribute("data-card-pinned");
  expect(pinned).toHaveAttribute("data-card-clipped");
  expect(list.style.maxHeight).toBe(`${7 * ROW}px`);
});

it("keeps rows showing while a glide trims past the open conversation, then pins it", () => {
  render(<Card rows={12} open={10} />);
  const list = layOut();
  resized();
  const grip = screen.getByRole("separator", { name: "Resize Work" });
  const rows = [...document.querySelectorAll<HTMLElement>("[data-card-row]")];
  const open = rows[10] as HTMLElement;
  fireEvent.doubleClick(grip);
  expect(list.style.maxHeight).toBe("");
  // Closing full glides; until the edge lands, the rows past it still show.
  const computed = window.getComputedStyle.bind(window);
  const transition: Record<string, string> = {
    transitionProperty: "max-height",
    transitionDuration: "0.5s",
    transitionDelay: "0s",
  };
  vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
    const style = computed(element, pseudo);
    if (element !== list) return style;
    return new Proxy(style, {
      get: (target, key) =>
        typeof key === "string" && key in transition
          ? transition[key]
          : Reflect.get(target, key),
    });
  });
  fireEvent.doubleClick(grip);
  expect(list.style.maxHeight).toBe(`${8 * ROW}px`);
  expect(open).not.toHaveAttribute("data-card-pinned");
  expect(open.inert).toBe(false);
  expect(rows[7]).toHaveAttribute("data-card-clipped");
  // A frame mid-glide settles again without pinning.
  resized();
  expect(open).not.toHaveAttribute("data-card-pinned");
  // Another property finishing is not the edge landing.
  fireEvent(
    list,
    Object.assign(new Event("transitionend"), { propertyName: "opacity" }),
  );
  expect(open).not.toHaveAttribute("data-card-pinned");
  fireEvent(
    list,
    Object.assign(new Event("transitionend"), { propertyName: "max-height" }),
  );
  expect(open).toHaveAttribute("data-card-pinned");
  expect(open.style.getPropertyValue("--card-pin-top")).toBe(`${7 * ROW}px`);
  expect(list.style.maxHeight).toBe(`${8 * ROW}px`);
});

it("pins a row just moved past the edge in place of the open one, before focus moves", () => {
  const { rerender } = render(<Card rows={12} open={9} />);
  const list = layOut();
  resized();
  const rows = [...document.querySelectorAll<HTMLElement>("[data-card-row]")];
  expect(rows[9]).toHaveAttribute("data-card-pinned");
  // Held in the same commit: focusable as soon as the render lands, with no
  // observer frame in between, and the card's saved size untouched.
  rerender(<Card rows={12} open={9} held={11} />);
  expect(rows[11]).toHaveAttribute("data-card-pinned");
  expect(rows[11]?.inert).toBe(false);
  expect(rows[9]).toHaveAttribute("data-card-clipped");
  expect(rows[11]?.style.getPropertyValue("--card-pin-top")).toBe(
    `${7 * ROW}px`,
  );
  expect(list.style.maxHeight).toBe(`${8 * ROW}px`);
  expect(saved()).toEqual({});
  // Let go, the open conversation takes its place back.
  rerender(<Card rows={12} open={9} />);
  expect(rows[9]).toHaveAttribute("data-card-pinned");
  expect(rows[11]).toHaveAttribute("data-card-clipped");
});

it("steps the keyboard from the card's own edge, not the pinned row", () => {
  render(<Card rows={12} open={10} />);
  const list = layOut();
  resized();
  fireEvent.keyDown(screen.getByLabelText("Resize Work"), { key: "ArrowUp" });
  expect(saved()).toEqual({ "group:work": 6 });
  expect(list.style.maxHeight).toBe(`${7 * ROW}px`);
});

it("settles where the pointer lets go, even before a frame draws its last move", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
    frames.push(run);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  render(<Card rows={5} />);
  layOut();
  const grip = screen.getByLabelText("Resize Work");
  fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientY: 160 });
  fireEvent.pointerMove(window, { pointerId: 1, clientY: 60 });
  fireEvent.pointerUp(window, { pointerId: 1, clientY: 60 });
  expect(saved()).toEqual({ "group:work": 2 });
});

it("counts each arrow press while the card still glides to the last one", () => {
  render(<Card rows={9} />);
  const list = layOut();
  // Mid-glide, the edge hasn't moved yet from where it started.
  Object.defineProperty(list, "offsetHeight", {
    get: () => 9 * ROW,
    configurable: true,
  });
  const grip = screen.getByLabelText("Resize Work");
  fireEvent.keyDown(grip, { key: "ArrowUp" });
  fireEvent.keyDown(grip, { key: "ArrowUp" });
  expect(saved()).toEqual({ "group:work": 7 });
  expect(grip).toHaveAttribute("aria-valuetext", "7 of 9 conversations");
  for (const _ of Array.from({ length: 8 })) {
    fireEvent.keyDown(grip, { key: "ArrowUp" });
  }
  // At the top stop, more presses change nothing.
  expect(saved()).toEqual({ "group:work": 1 });
});

it("counts rows where they land while a live reorder slides them", () => {
  vi.stubGlobal(
    "DOMMatrixReadOnly",
    class {
      m42: number;
      constructor(transform: string) {
        this.m42 = Number(/translateY\((-?[\d.]+)px\)/.exec(transform)?.[1]);
      }
    },
  );
  const restore = layOutAhead();
  try {
    render(<Card rows={9} />);
    const rows = [...document.querySelectorAll<HTMLElement>("[data-card-row]")];
    // Rows six and seven swap places across the seven-row edge.
    for (const [index, offset] of [
      [6, ROW],
      [7, -ROW],
    ] as const) {
      const row = rows[index] as HTMLElement;
      row.dataset.moving = "";
      row.style.transform = `translateY(${offset}px)`;
      row.getBoundingClientRect = () =>
        ({
          top: index * ROW + offset,
          bottom: (index + 1) * ROW + offset,
        }) as DOMRect;
    }
    resized();
    const grip = screen.getByLabelText("Resize Work");
    expect(grip).toHaveAttribute("aria-valuenow", "7");
  } finally {
    restore();
  }
});

function TwoCards({ first }: { first: boolean }) {
  const [a, setA] = useState<number>();
  const [b, setB] = useState<number>();
  const card = (
    label: string,
    size: number | undefined,
    set: (n: number) => void,
  ) => (
    <SidebarCardResize
      label={label}
      size={size}
      onResize={set}
      onToggle={() => {}}
    >
      {Array.from({ length: 5 }, (_, index) => `${label}-${index}`).map(
        (id) => (
          <div key={id} data-card-row="">
            <button type="button" data-channel-id={id}>
              {id}
            </button>
          </div>
        ),
      )}
    </SidebarCardResize>
  );
  return (
    <nav>
      {first && card("A", a, setA)}
      {card("B", b, setB)}
    </nav>
  );
}

it("leaves space another card holds when a card that held it goes away", () => {
  const restore = layOutAhead();
  const height = vi
    .spyOn(HTMLElement.prototype, "offsetHeight", "get")
    .mockImplementation(function (this: HTMLElement) {
      return (
        Number.parseFloat(this.style.maxHeight) ||
        this.querySelectorAll("[data-card-row]").length * ROW
      );
    });
  try {
    const { rerender } = render(<TwoCards first />);
    const nav = document.querySelector("nav") as HTMLElement;
    const shrink = (label: string) => {
      const grip = screen.getByLabelText(`Resize ${label}`);
      fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientY: 160 });
      fireEvent.pointerMove(window, { pointerId: 1, clientY: 64 });
      fireEvent.pointerUp(window, { pointerId: 1, clientY: 64 });
    };
    shrink("A");
    shrink("B");
    const held = nav.style.getPropertyValue("--sidebar-hold-end");
    expect(held).not.toBe("");
    rerender(<TwoCards first={false} />);
    expect(nav.style.getPropertyValue("--sidebar-hold-end")).toBe(held);
  } finally {
    height.mockRestore();
    restore();
  }
});

it("sizes an icon-tile card to one extra line when pinning a tile that is not last on its line", () => {
  writeView("scope", "sidebar:card-sizes", { "group:work": 6 });
  render(<Card rows={12} open={7} />);
  const list = layOut(ROW, 3);
  resized();
  // 3 tiles/line, size 6 (2 lines) + pinned tile #7 (line 3) = 3 lines (not 4).
  expect(list.style.maxHeight).toBe(`${3 * ROW}px`);
  expect(list).toHaveAttribute("data-card-has-pinned");
});

it("preserves exact stop ends when row tops are non-monotonic during a reorder", () => {
  writeView("scope", "sidebar:card-sizes", { "group:work": 1 });
  render(<Card rows={5} />);
  const rows = [...document.querySelectorAll<HTMLElement>("[data-card-row]")];
  const list = rows[0]?.parentElement as HTMLElement;
  const tops = [13, 14, 10, 15, 50];
  for (const [index, row] of rows.entries()) {
    const top = tops[index] ?? 0;
    row.getBoundingClientRect = () => ({ top, bottom: top + 10 }) as DOMRect;
  }
  list.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  Object.defineProperty(list, "scrollHeight", {
    value: 80,
    configurable: true,
  });
  resized();
  // stops([13, 14, 10, 15, 50]) = [15, 50, 15, 50, 80]: two stops <= 15 (not
  // four, which a stale groupEnd of 50 for index 0 would produce).
  expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "2");
});

it("falls back to stops() when leaving rows overlap reflowed survivors", () => {
  writeView("scope", "sidebar:card-sizes", { "group:work": 3 });
  render(<Card rows={5} />);
  const rows = [...document.querySelectorAll<HTMLElement>("[data-card-row]")];
  const list = rows[0]?.parentElement as HTMLElement;
  // Two rows leaving at 0/32px while three survivors reflowed underneath to 0/32/64px.
  const tops = [0, 32, 0, 32, 64];
  rows[0]?.setAttribute("data-card-leaving", "");
  rows[1]?.setAttribute("data-card-leaving", "");
  for (const [index, row] of rows.entries()) {
    const top = tops[index] ?? 0;
    row.getBoundingClientRect = () => ({ top, bottom: top + 32 }) as DOMRect;
  }
  list.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  Object.defineProperty(list, "scrollHeight", {
    value: 96,
    configurable: true,
  });
  resized();
  // Base stops([0, 32, 0, 32, 64]) = [32, 64, 32, 64, 96]: cap 64px, 2 shown.
  expect(list.style.maxHeight).toBe("64px");
  expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "2");
});

it("exposes windowLimit while clipped and resets expansion after grip hover and blur", () => {
  function Probe() {
    const limit = useSidebarCardWindow();
    const ids = ["r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8", "r9"];
    return (
      <>
        {ids.map((id, index) => (
          <div
            key={id}
            data-card-row=""
            data-window-limit={index === 0 ? (limit ?? "full") : undefined}
          >
            {id}
          </div>
        ))}
      </>
    );
  }
  render(
    <SidebarCardResize
      label="Channels"
      size={5}
      onResize={vi.fn()}
      onToggle={vi.fn()}
      windowable
    >
      <Probe />
    </SidebarCardResize>,
  );
  const rows = [...document.querySelectorAll<HTMLElement>("[data-card-row]")];
  const list = rows[0]?.parentElement as HTMLElement;
  for (const [index, row] of rows.entries()) {
    row.getBoundingClientRect = () =>
      ({ top: index * 32, bottom: (index + 1) * 32 }) as DOMRect;
  }
  list.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  Object.defineProperty(list, "scrollHeight", {
    value: rows.length * 32,
    configurable: true,
  });
  resized();
  const probe = document.querySelector<HTMLElement>("[data-window-limit]");
  const grip = screen.getByRole("separator");
  expect(probe).toHaveAttribute("data-window-limit", "7");

  fireEvent.pointerEnter(grip);
  expect(probe).toHaveAttribute("data-window-limit", "full");
  fireEvent.pointerLeave(grip);
  expect(probe).toHaveAttribute("data-window-limit", "7");

  fireEvent.focus(grip);
  expect(probe).toHaveAttribute("data-window-limit", "full");
  fireEvent.blur(grip);
  expect(probe).toHaveAttribute("data-window-limit", "7");
});
