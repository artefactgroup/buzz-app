// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { masonry } from "./masonry";
import { PhotoMasonry } from "./PhotoMasonry";

const ratios = [1.5, 1.5, 1.5, 1.5, 1.5, 1.5];
const layout = (width: number) =>
  masonry(ratios, width, { height: 240, gap: 0 });
let width = 0;
let resize = () => {};
// Every <img> element ever mounted, each once.
let mounts = new Set<HTMLImageElement>();

beforeEach(() => {
  mounts = new Set();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, 0, width, 240),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const renderAt = (initial: number) => {
  width = initial;
  return render(
    <PhotoMasonry
      ratios={ratios}
      tile={(index) => (
        <button type="button" aria-label={`Tile ${index + 1}`}>
          <img
            alt=""
            data-tile={index + 1}
            ref={(picture) => {
              if (picture) mounts.add(picture);
            }}
          />
          <video muted data-tile={index + 1} />
        </button>
      )}
    />,
  );
};

const resizeTo = (next: number) => {
  width = next;
  act(() => resize());
};

it("keeps each tile's picture when a resize moves it to another row or behind +N, and pauses what folds", () => {
  const paused = new Set<string | undefined>();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    paused.add(this.dataset.tile);
  });
  expect(layout(2000).rows).toHaveLength(1);
  expect(layout(800)).toMatchObject({ rows: { length: 2 }, hidden: 0 });
  expect(layout(200).hidden).toBe(4);
  const { container } = renderAt(2000);
  const pictures = [...container.querySelectorAll("img")];
  expect(pictures).toHaveLength(6);
  const fourth = screen.getByRole("button", { name: "Tile 4" });
  fourth.focus();

  resizeTo(800);
  expect(screen.getByRole("button", { name: "Tile 4" })).toBe(fourth);
  expect(fourth).toHaveFocus();

  resizeTo(200);
  expect(screen.getAllByRole("button")).toHaveLength(2);
  expect([...paused].sort()).toEqual(["3", "4", "5", "6"]);
  resizeTo(800);
  expect(screen.getAllByRole("button")).toHaveLength(6);
  container.querySelectorAll("img").forEach((picture, index) => {
    expect(picture).toBe(pictures[index]);
  });
  expect(mounts.size).toBe(6);
});

it("mounts no photo before it first shows, nor in a box with no size", () => {
  renderAt(0);
  expect(mounts.size).toBe(0);

  resizeTo(200);

  expect([...mounts].map((picture) => picture.dataset.tile)).toEqual([
    "1",
    "2",
  ]);
});
