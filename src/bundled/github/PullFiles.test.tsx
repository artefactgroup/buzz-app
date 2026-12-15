// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PullFiles } from "./PullFiles";
import { diffFileHash } from "./pull-diff-link";

let resizeCallback: ResizeObserverCallback | undefined;

beforeEach(() => {
  resizeCallback = undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

it("shows Kotlin syntax from a GitHub PR diff without losing its patch rows", async () => {
  const patch = `diff --git a/src/Main.kt b/src/Main.kt
--- a/src/Main.kt
+++ b/src/Main.kt
@@ -1 +1,2 @@
-val name = "old"
+val name = "new"
+fun greet() = name
`;
  const diff = vi.fn(async () => patch);
  const { container } = render(
    <PullFiles
      url="https://github.com/example-org/sample/pull/1"
      pull={{ repository: "example-org/sample", base: "a", head: "b" }}
      diff={diff}
    />,
  );
  expect(
    await screen.findByRole("region", { name: "src/Main.kt" }),
  ).toBeTruthy();
  expect(diff).toHaveBeenCalledWith(
    {
      repository: "example-org/sample",
      base: "a",
      head: "b",
      merged: undefined,
    },
    expect.any(AbortSignal),
  );
  await vi.waitFor(() =>
    expect(container.querySelector("diffs-container")).not.toBeNull(),
  );
  const rendered = container.querySelector("diffs-container")?.shadowRoot;
  expect(rendered?.textContent).toContain('val name = "old"');
  expect(rendered?.textContent).toContain("fun greet() = name");
  expect(rendered?.querySelectorAll("pre [data-line]").length).toBeGreaterThan(
    0,
  );
});

it("keeps scroll position across hidden tab toggles", async () => {
  const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-const a = 1;
+const a = 2;
`;
  const scrollBy = vi.fn();
  const { container } = render(
    <div style={{ overflowY: "auto" }}>
      <PullFiles
        url="https://github.com/example-org/sample/pull/1"
        pull={{ repository: "example-org/sample", base: "a", head: "b" }}
        diff={async () => patch}
      />
    </div>,
  );
  await screen.findByRole("region", { name: "a.ts" });
  const scroller = container.firstElementChild as HTMLElement;
  const list = scroller.querySelector("div > div") as HTMLElement;
  const item = list.firstElementChild as HTMLElement;
  Object.defineProperty(scroller, "scrollHeight", {
    configurable: true,
    value: 1000,
  });
  Object.defineProperty(scroller, "clientHeight", {
    configurable: true,
    value: 400,
  });
  scroller.scrollBy = scrollBy;
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 600, 400);

  let hidden = false;
  list.getClientRects = () =>
    (hidden ? [] : [new DOMRect(0, -300, 600, 200)]) as unknown as DOMRectList;
  item.getBoundingClientRect = () =>
    hidden ? new DOMRect(0, 0, 0, 0) : new DOMRect(0, -300, 600, 200);

  const fire = () =>
    resizeCallback?.(
      [{ target: item } as unknown as ResizeObserverEntry],
      {} as ResizeObserver,
    );

  // Initial measurement while visible.
  fire();
  // Hidden tab toggle: element is not laid out and reports height 0.
  hidden = true;
  fire();
  // Returned to Changes tab: height returns to 200 and must not scroll.
  hidden = false;
  fire();
  expect(scrollBy).not.toHaveBeenCalled();
});

it("binds IntersectionObserver to the scroll parent once visible", async () => {
  const observedRoots: (Element | Document | null | undefined)[] = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(
        _callback: IntersectionObserverCallback,
        options?: IntersectionObserverInit,
      ) {
        observedRoots.push(options?.root);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-const a = 1;
+const a = 2;
`;
  const diff = vi.fn(async () => patch);
  const { container, rerender } = render(
    <div style={{ overflowY: "auto" }}>
      <PullFiles
        url="https://github.com/example-org/sample/pull/1"
        pull={{ repository: "example-org/sample", base: "a", head: "b" }}
        diff={diff}
        visible={false}
      />
    </div>,
  );
  await screen.findByRole("region", { name: "a.ts" });
  expect(observedRoots).toEqual([]);

  const scroller = container.firstElementChild as HTMLElement;
  Object.defineProperty(scroller, "scrollHeight", {
    configurable: true,
    value: 1000,
  });
  Object.defineProperty(scroller, "clientHeight", {
    configurable: true,
    value: 400,
  });

  await act(async () => {
    rerender(
      <div style={{ overflowY: "auto" }}>
        <PullFiles
          url="https://github.com/example-org/sample/pull/1"
          pull={{ repository: "example-org/sample", base: "a", head: "b" }}
          diff={diff}
          visible={true}
        />
      </div>,
    );
  });
  expect(observedRoots).toEqual([scroller]);
});

it("expands and scrolls to the file matching targetFileHash", async () => {
  const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-const a = 1;
+const a = 2;
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1 +1 @@
-const b = 1;
+const b = 2;
`;
  const scrollIntoView = vi.fn();
  const originalScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = scrollIntoView;
  try {
    const targetHash = await diffFileHash("b.ts");
    const gh = vi.fn(async () => ({
      node: {
        headRefOid: "b",
        files: {
          nodes: [
            { path: "a.ts", viewerViewedState: "VIEWED" },
            { path: "b.ts", viewerViewedState: "VIEWED" },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    }));
    const { container } = render(
      <PullFiles
        url="https://github.com/example-org/sample/pull/1"
        pull={{ repository: "example-org/sample", base: "a", head: "b" }}
        diff={async () => patch}
        review={{ gh: gh as never, id: "PR_1" }}
        targetFileHash={targetHash}
        targetLines={{
          start: { side: "R", line: 1 },
          end: { side: "R", line: 1 },
        }}
      />,
    );
    await screen.findByRole("figure", { name: "b.ts" });
    await vi.waitFor(() => {
      const selected = container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelectorAll("[data-selected-line]");
      expect(selected?.length).toBeGreaterThan(0);
    });
    await vi.waitFor(() =>
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" }),
    );
    expect(
      screen
        .getByRole("button", { name: "Collapse b.ts" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      screen
        .getByRole("button", { name: "Expand a.ts" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
  } finally {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  }
});
