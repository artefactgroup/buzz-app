// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodeUnpreviewable, type Code, type CodeReader } from "./code";
import {
  CodeLinkLabel,
  CodePanel,
  CodeRailCard,
  codeCardSizes,
  RAIL_LINES,
} from "./CodePreview";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const base = "https://github.com/example-org/sample";
const text = Array.from({ length: 30 }, (_, i) => `const v${i + 1} = ${i + 1};`)
  .join("\n")
  .concat("\n");

function reader(code: Code | Error = { ref: "main", path: "src/a.ts", text }) {
  return {
    read: vi.fn(async () => {
      if (code instanceof Error) throw code;
      return code;
    }),
  } satisfies CodeReader;
}
/** The line numbers a code view draws, once it has drawn. */
async function drawnLines(root: HTMLElement) {
  let lines: string[] = [];
  await vi.waitFor(() => {
    const shadow = root.querySelector("diffs-container")?.shadowRoot;
    lines = [...(shadow?.querySelectorAll("[data-column-number]") ?? [])].map(
      (node) => node.textContent ?? "",
    );
    expect(lines.length).toBeGreaterThan(0);
  });
  return lines;
}
const selectedLines = (root: HTMLElement) =>
  new Set(
    [
      ...(root
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelectorAll("[data-selected-line][data-line]") ??
        []),
    ].map((node) => node.getAttribute("data-line")),
  );

const card = (
  url: string,
  code: CodeReader,
  size: "small" | "large" = "large",
  open = vi.fn(() => true),
  report?: (state: "loading" | "found" | "empty") => void,
) =>
  render(
    <CodeRailCard
      url={url}
      messageId="m"
      open={open}
      report={report}
      size={size}
      reader={code}
    />,
  );

it("names a file link by its file and lines, and gives a whole file no card", () => {
  const label = render(
    <CodeLinkLabel url={`${base}/blob/feature/x/src/a.ts#L12-L14`} />,
  );
  expect(label.container.textContent).toBe("a.ts:12–14");
  label.unmount();
  const code = reader();
  const { container } = card(`${base}/blob/main/src/a.ts`, code);
  expect(container.textContent).toBe("");
  expect(code.read).not.toHaveBeenCalled();
});

it("shows a range's first lines with their own numbers in a large card, and opens the file from it", async () => {
  const open = vi.fn(() => true);
  const { container } = card(
    `${base}/blob/main/src/a.ts#L12-L30`,
    reader(),
    "large",
    open,
  );
  expect(await drawnLines(container)).toEqual(
    Array.from({ length: RAIL_LINES }, (_, i) => String(12 + i)),
  );
  expect(screen.getByText("a.ts:12–30")).toBeTruthy();
  expect(screen.getByText("example-org/sample · main")).toBeTruthy();
  fireEvent.click(screen.getByRole("link"), { metaKey: true });
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("link"));
  expect(open).toHaveBeenCalledTimes(1);
  cleanup();
  // A blank last line still shows.
  const blank = card(
    `${base}/blob/main/src/a.ts#L1-L2`,
    reader({ ref: "main", path: "src/a.ts", text: "a\n\nb\n" }),
  );
  expect(await drawnLines(blank.container)).toEqual(["1", "2"]);
});

it("names the file, lines and branch in a small card", async () => {
  card(`${base}/blob/main/src/a.ts#L12-L14`, reader(), "small");
  expect(await screen.findByText("example-org/sample · main")).toBeTruthy();
  expect(screen.getByText("a.ts:12–14")).toBeTruthy();
});

it("prefers the small card for a line that fits its caption, and shows the line there", async () => {
  expect(codeCardSizes(`${base}/blob/main/src/a.ts#L12`)).toEqual({
    small: true,
    large: { aspect: 1.6 },
    prefer: "small",
  });
  expect(codeCardSizes(`${base}/blob/main/src/a.ts#L12-L13`).prefer).toBe(
    "large",
  );
  card(
    `${base}/blob/main/src/a.ts#L2`,
    reader({ ref: "main", path: "src/a.ts", text: "a\n    const x = 1;\n" }),
    "small",
  );
  expect(await screen.findByText("const x = 1;")).toBeTruthy();
  expect(screen.getByText("example-org/sample · main")).toBeTruthy();
});

it("shows the whole file in the panel with the linked lines marked", async () => {
  const { container } = render(
    <CodePanel
      target={`${base}/blob/main/src/a.ts#L12-L14`}
      close={() => {}}
      reader={reader()}
    />,
  );
  expect(await drawnLines(container)).toHaveLength(30);
  await vi.waitFor(() =>
    expect(selectedLines(container)).toEqual(new Set(["12", "13", "14"])),
  );
  expect(screen.getByTitle("Branch main")).toBeTruthy();
  expect(
    screen.getByRole("link", { name: "Open on GitHub" }).getAttribute("href"),
  ).toBe(`${base}/blob/main/src/a.ts#L12-L14`);
});

it("says when the lines are gone, or why a file can't be read, and drops unpreviewable files from the rail", async () => {
  card(`${base}/blob/main/src/a.ts#L99`, reader());
  expect(
    await screen.findByText("This file no longer has line 99."),
  ).toBeTruthy();
  cleanup();
  const unpreviewable = vi.fn();
  card(
    `${base}/blob/main/big.ts#L1`,
    reader(new CodeUnpreviewable("This file is too large to show here.")),
    "large",
    vi.fn(() => true),
    unpreviewable,
  );
  await vi.waitFor(() =>
    expect(unpreviewable).toHaveBeenLastCalledWith("empty"),
  );
  cleanup();
  const privateFile = vi.fn();
  card(
    `${base}/blob/main/secret.ts#L1`,
    reader(new Error("Sign in to the gh CLI to see private repositories.")),
    "small",
    vi.fn(() => true),
    privateFile,
  );
  expect(
    await screen.findByText(
      "Sign in to the gh CLI to see private repositories.",
    ),
  ).toBeTruthy();
  expect(privateFile).toHaveBeenLastCalledWith("found");
});
