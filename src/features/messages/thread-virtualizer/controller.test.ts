// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserHoldCollector } from "./browser-state";
import { ThreadScrollController } from "./controller";
import { ThreadGeometry } from "./geometry";
import { watchThreadMeasurements } from "./measurements";
import type { ThreadLayoutModel } from "./types";

function makeModel(count: number, estimate = 64): ThreadLayoutModel {
  const items = Array.from({ length: count }, (_, i) => ({
    id: `m${i}`,
    estimate,
  }));
  return {
    items,
    ownerOf: new Map(items.map((item) => [item.id, item.id])),
    deferScrollCorrection: true,
  };
}

function makeThreadDom(mountedIds: readonly string[] = []) {
  const pane = document.createElement("section");
  const jump = document.createElement("div");
  jump.innerHTML = '<button data-jump-to-latest="">Jump to latest</button>';
  const rowsContainer = document.createElement("div");
  rowsContainer.setAttribute("data-thread-rows", "");
  const rootRow = document.createElement("article");
  rootRow.dataset.messageId = "root";
  const list = document.createElement("ol");
  for (const id of mountedIds) {
    const li = document.createElement("li");
    li.dataset.owner = id;
    const msg = document.createElement("article");
    msg.dataset.messageId = id;
    msg.textContent = `Message ${id}`;
    const btn = document.createElement("button");
    btn.textContent = "Action";
    msg.append(btn);
    li.append(msg);
    list.append(li);
  }
  const typing = document.createElement("div");
  rowsContainer.append(rootRow, list, typing);
  const endElement = document.createElement("div");
  endElement.setAttribute("data-thread-end", "");
  pane.append(jump, rowsContainer, endElement);
  document.body.append(pane);
  return { pane, jump, rowsContainer, rootRow, list, typing, endElement };
}

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("createBrowserHoldCollector", () => {
  it("holds native DOM focus inside the reply list and releases on blur", () => {
    const { pane, list } = makeThreadDom(["m2", "m3"]);
    const layout = new ThreadGeometry();
    layout.update(500, makeModel(10).items);
    const ac = new AbortController();
    const onChange = vi.fn();
    const holds = createBrowserHoldCollector(pane, list, onChange, ac.signal);

    expect([...holds.collect(layout)]).toEqual([]);

    const button = list.querySelector<HTMLButtonElement>(
      '[data-owner="m3"] button',
    );
    button?.focus();
    expect([...holds.collect(layout)]).toEqual([3]);

    button?.blur();
    expect([...holds.collect(layout)]).toEqual([]);
    ac.abort();
  });

  it("holds portaled menu focus mapped through ownerOf and releases when focus leaves", () => {
    const { pane, list } = makeThreadDom(["m2"]);
    const layout = new ThreadGeometry();
    const model = makeModel(10);
    const ownerOf = new Map(model.ownerOf);
    ownerOf.set("nested-reply", "m4");
    layout.update(500, model.items);
    const ac = new AbortController();
    const onChange = vi.fn();
    const holds = createBrowserHoldCollector(pane, list, onChange, ac.signal);

    const portalMenu = document.createElement("div");
    portalMenu.setAttribute("role", "menu");
    portalMenu.dataset.messageId = "nested-reply";
    portalMenu.tabIndex = -1;
    document.body.append(portalMenu);

    portalMenu.focus();
    holds.setPortalFocus({ id: "nested-reply", element: portalMenu });
    expect([...holds.collect(layout, ownerOf)]).toEqual([4]);

    const outside = document.createElement("button");
    document.body.append(outside);
    onChange.mockClear();
    outside.focus();
    expect(onChange).toHaveBeenCalled();
    expect([...holds.collect(layout, ownerOf)]).toEqual([]);

    // Disconnecting a focused portal clears the hold on next collect.
    portalMenu.focus();
    holds.setPortalFocus({ id: "nested-reply", element: portalMenu });
    expect([...holds.collect(layout, ownerOf)]).toEqual([4]);
    portalMenu.remove();
    expect([...holds.collect(layout, ownerOf)]).toEqual([]);
    ac.abort();
  });

  it("grows a non-collapsed list-anchored selection without mounting unmounted rows on overshoot or Cmd+A", () => {
    // Only indices 5..7 are currently mounted out of 50 loaded items.
    const { pane, rootRow, list, endElement } = makeThreadDom([
      "m5",
      "m6",
      "m7",
    ]);
    const layout = new ThreadGeometry();
    layout.update(500, makeModel(50).items);
    const ac = new AbortController();
    const onChange = vi.fn();
    const holds = createBrowserHoldCollector(pane, list, onChange, ac.signal);
    const selection = document.getSelection();
    expect(selection).not.toBeNull();

    // Collapsed selection (caret) holds nothing and does not wake the controller.
    const m5Text = list.querySelector('[data-owner="m5"] article')?.firstChild;
    const m6Text = list.querySelector('[data-owner="m6"] article')?.firstChild;
    const m7Text = list.querySelector('[data-owner="m7"] article')?.firstChild;
    if (!m5Text || !m6Text || !m7Text) throw new Error("missing text nodes");

    const caret = document.createRange();
    caret.setStart(m5Text, 1);
    caret.setEnd(m5Text, 1);
    selection?.removeAllRanges();
    selection?.addRange(caret);
    document.dispatchEvent(new Event("selectionchange"));
    expect(onChange).not.toHaveBeenCalled();
    expect([...holds.collect(layout)]).toEqual([]);

    // Non-collapsed selection anchored in m5..m6 holds [5, 6].
    const r1 = document.createRange();
    r1.setStart(m5Text, 0);
    r1.setEnd(m6Text, 4);
    selection?.removeAllRanges();
    selection?.addRange(r1);
    expect([...holds.collect(layout)]).toEqual([5, 6]);

    // Pane-edge overshoot (endContainer outside list) only holds currently mounted intersecting rows,
    // NEVER jumping to 49 (no instant full-thread mount).
    const overshoot = document.createRange();
    overshoot.setStart(m5Text, 0);
    overshoot.setEnd(endElement, 0);
    selection?.removeAllRanges();
    selection?.addRange(overshoot);
    expect([...holds.collect(layout)]).toEqual([5, 6, 7]);

    // Shrinking back to m5..m6 while still anchored in m5 keeps 5..7 mounted (grow-only).
    const shrink = document.createRange();
    shrink.setStart(m5Text, 0);
    shrink.setEnd(m6Text, 2);
    selection?.removeAllRanges();
    selection?.addRange(shrink);
    expect([...holds.collect(layout)]).toEqual([5, 6, 7]);

    // Cmd+A anchored outside the list (on pane/root) clears the span and holds nothing.
    const selectAll = document.createRange();
    selectAll.setStart(rootRow, 0);
    selectAll.setEnd(endElement, 0);
    selection?.removeAllRanges();
    selection?.addRange(selectAll);
    document.dispatchEvent(new Event("selectionchange"));
    expect([...holds.collect(layout)]).toEqual([]);

    // Editable input selection is ignored.
    const textarea = document.createElement("textarea");
    textarea.value = "editing";
    list.firstElementChild?.append(textarea);
    const editRange = document.createRange();
    editRange.selectNodeContents(textarea);
    selection?.removeAllRanges();
    selection?.addRange(editRange);
    expect([...holds.collect(layout)]).toEqual([]);

    ac.abort();
  });
});

describe("watchThreadMeasurements", () => {
  it("never observes rowsContainer or list and tolerates a ResizeObserver stub without unobserve", () => {
    const observed = new Set<Element>();
    const callbacks = new Set<() => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private cb: () => void) {}
        observe(target: Element) {
          observed.add(target);
          callbacks.add(this.cb);
        }
        disconnect() {
          callbacks.clear();
        }
      },
    );

    const { pane, jump, rowsContainer, rootRow, list, typing, endElement } =
      makeThreadDom(["m0"]);
    const nodes = new Map<string, HTMLElement>();
    const delivered = vi.fn();
    const ac = new AbortController();

    const measurements = watchThreadMeasurements(
      pane,
      rowsContainer,
      list,
      endElement,
      nodes,
      delivered,
      ac.signal,
    );
    const added = measurements.sync();

    expect(added.has("m0")).toBe(true);
    expect(observed.has(pane)).toBe(true);
    expect(observed.has(rootRow)).toBe(true);
    expect(observed.has(typing)).toBe(true);
    expect(observed.has(endElement)).toBe(true);
    expect(observed.has(list.firstElementChild as Element)).toBe(true);

    // Critical topology invariant: never observe rowsContainer, list, or jump button.
    expect(observed.has(rowsContainer)).toBe(false);
    expect(observed.has(list)).toBe(false);
    expect(observed.has(jump)).toBe(false);

    // Removing an <li> must not throw when ResizeObserver lacks `unobserve`.
    list.firstElementChild?.remove();
    expect(() => measurements.sync()).not.toThrow();

    // 0-arg callback from test stub delivers cleanly as an empty entries array.
    for (const cb of callbacks) cb();
    expect(delivered).toHaveBeenCalledWith([]);

    ac.abort();
  });
});

describe("ThreadScrollController", () => {
  it("keeps an idempotent zero-scrollHeight-read fast path on unchanged commits", () => {
    const { pane, rowsContainer, list, endElement } = makeThreadDom(["m0"]);
    const scrollHeightGetter = vi.fn(() => 2000);
    Object.defineProperty(pane, "scrollHeight", {
      configurable: true,
      get: scrollHeightGetter,
    });
    Object.defineProperty(pane, "clientHeight", {
      configurable: true,
      get: () => 600,
    });

    const controller = new ThreadScrollController({
      layout: new ThreadGeometry(),
    });
    const detach = controller.attach(pane, rowsContainer, list, endElement);
    const model = makeModel(5);
    const pins = new Set<string>();

    controller.commit(model, pins, true);
    scrollHeightGetter.mockClear();

    for (let i = 0; i < 5; i++) {
      controller.commit(model, new Set(), true);
    }
    expect(scrollHeightGetter).not.toHaveBeenCalled();

    detach();
  });

  it("mounts a normal estimated window while positioning (never zero rows) and fires onLanded once", () => {
    const { pane, rowsContainer, list, endElement } = makeThreadDom();
    Object.defineProperty(pane, "clientWidth", {
      configurable: true,
      get: () => 560,
    });
    Object.defineProperty(pane, "clientHeight", {
      configurable: true,
      get: () => 600,
    });
    Object.defineProperty(pane, "scrollHeight", {
      configurable: true,
      get: () => 6400,
    });
    Object.defineProperty(list, "clientWidth", {
      configurable: true,
      get: () => 520,
    });

    const onLanded = vi.fn();
    const controller = new ThreadScrollController({
      layout: new ThreadGeometry(),
      onLanded,
    });
    const detach = controller.attach(pane, rowsContainer, list, endElement);
    const model = makeModel(100, 64);

    // Positioning at tail (no destinationOwnerId): mounts tail viewport + overscan, not 0 rows.
    controller.commit(model, new Set(), true, { positioning: true });
    const tailFrame = controller.getSnapshot();
    expect(tailFrame.mode).toBe("positioning");
    expect(tailFrame.unlaidOut).toBe(false);
    expect(tailFrame.rows.length).toBeGreaterThan(0);
    expect(tailFrame.rows.length).toBeLessThan(100);
    expect(tailFrame.rows.at(-1)?.id).toBe("m99");

    // Positioning at an explicit destination mounts around that unit.
    controller.commit(model, new Set(), true, {
      destinationOwnerId: "m20",
      positioning: true,
    });
    const destFrame = controller.getSnapshot();
    expect(destFrame.rows.some((r) => r.id === "m20")).toBe(true);
    expect(destFrame.rows.some((r) => r.id === "m99")).toBe(false);

    // Single landed signal fires once until setPositioned(false) resets it.
    controller.markLanded();
    controller.markLanded();
    expect(onLanded).toHaveBeenCalledTimes(1);
    expect(controller.mode).toBe("reading");
    expect(controller.landed).toBe(true);

    controller.setPositioned(false);
    expect(controller.mode).toBe("positioning");
    expect(controller.landed).toBe(false);

    detach();
  });

  it("cancels following immediately on upwardGesture even within 80px and repins bottom without raising navigation intent", () => {
    const { pane, rowsContainer, list, endElement } = makeThreadDom(["m0"]);
    let scrollTop = 0;
    Object.defineProperty(pane, "clientHeight", {
      configurable: true,
      get: () => 600,
    });
    Object.defineProperty(pane, "scrollHeight", {
      configurable: true,
      get: () => 2000,
    });
    Object.defineProperty(pane, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = Math.max(0, Math.min(1400, v));
      },
    });

    const onNavigate = vi.fn();
    const controller = new ThreadScrollController({
      layout: new ThreadGeometry(),
      onNavigate,
    });
    const detach = controller.attach(pane, rowsContainer, list, endElement);
    controller.commit(makeModel(10), new Set(), true);

    controller.followLatest();
    expect(controller.mode).toBe("following");
    expect(scrollTop).toBe(1400);
    expect(onNavigate).toHaveBeenCalledTimes(1);

    // Explicit upward gesture cancels following immediately even at remaining = 0 (< 80px).
    controller.upwardGesture();
    expect(controller.mode).toBe("reading");

    // repinBottom returns to bottom in following mode without firing onNavigate.
    scrollTop = 900;
    controller.repinBottom();
    expect(controller.mode).toBe("following");
    expect(scrollTop).toBe(1400);
    expect(onNavigate).toHaveBeenCalledTimes(1);

    detach();
  });

  it("holds list height steady during small mid-drag measurement drift and drops pending positive shift on a direct jump to top", () => {
    const { pane, rowsContainer, list, endElement } = makeThreadDom();
    let scrollTop = 0;
    let listHeight = 0;
    Object.defineProperty(pane, "clientWidth", {
      configurable: true,
      get: () => 560,
    });
    Object.defineProperty(pane, "clientHeight", {
      configurable: true,
      get: () => 600,
    });
    Object.defineProperty(pane, "scrollHeight", {
      configurable: true,
      get: () => Math.max(600, listHeight),
    });
    Object.defineProperty(pane, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = Math.max(0, Math.min(Math.max(0, listHeight - 600), v));
      },
    });
    Object.defineProperty(list, "clientWidth", {
      configurable: true,
      get: () => 520,
    });
    const styleDescriptor = Object.getOwnPropertyDescriptor(
      CSSStyleDeclaration.prototype,
      "height",
    );
    Object.defineProperty(list.style, "height", {
      configurable: true,
      get: () => `${listHeight}px`,
      set: (value: string) => {
        listHeight = Number.parseFloat(value) || 0;
        styleDescriptor?.set?.call(list.style, value);
      },
    });

    const layout = new ThreadGeometry();
    const controller = new ThreadScrollController({ layout });
    const detach = controller.attach(pane, rowsContainer, list, endElement);
    const model = makeModel(100, 100);
    controller.commit(model, new Set(), true);
    controller.markLanded();

    const initialHeight = listHeight;
    expect(initialHeight).toBe(10_000);

    // Simulate active mid-list reading drag: small residual measurement changes
    // keep list.style.height frozen so native scrollbar dragging stays 1:1.
    controller.onReaderInput(false);
    scrollTop = 2_000;
    controller.onScroll();
    layout.measure("m20", 142.28125);
    controller.commit(model, new Set(), true);
    expect(listHeight).toBe(initialHeight);
    expect(controller.getSnapshot().height).toBe(initialHeight);

    // Direct jump all the way back to scrollTop = 0 clears positive scrollShift
    // instead of bouncing the reader back down to 0 + scrollShift, and height
    // updates at scrollTop = 0 apply immediately without freezing.
    controller.scrollShift = 240;
    scrollTop = 0;
    controller.onScroll();
    expect(controller.scrollShift).toBe(0);
    expect(scrollTop).toBe(0);
    layout.measure("m0", 128);
    controller.commit(makeModel(100, 100), new Set(), true);
    expect(listHeight).toBe(Math.round(layout.total));

    detach();
  });

  it("does not snap scrollTop to maxScroll on idle after scrolling within 80px of bottom, until content arrives", () => {
    vi.useFakeTimers();
    try {
      const { pane, rowsContainer, list, endElement } = makeThreadDom();
      let scrollTop = 0;
      let listHeight = 0;
      Object.defineProperty(pane, "clientWidth", {
        configurable: true,
        get: () => 560,
      });
      Object.defineProperty(pane, "clientHeight", {
        configurable: true,
        get: () => 600,
      });
      Object.defineProperty(pane, "scrollHeight", {
        configurable: true,
        get: () => Math.max(600, listHeight),
      });
      Object.defineProperty(pane, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: (v: number) => {
          scrollTop = Math.max(0, Math.min(Math.max(0, listHeight - 600), v));
        },
      });
      Object.defineProperty(list, "clientWidth", {
        configurable: true,
        get: () => 520,
      });
      const styleDescriptor = Object.getOwnPropertyDescriptor(
        CSSStyleDeclaration.prototype,
        "height",
      );
      Object.defineProperty(list.style, "height", {
        configurable: true,
        get: () => `${listHeight}px`,
        set: (value: string) => {
          listHeight = Number.parseFloat(value) || 0;
          styleDescriptor?.set?.call(list.style, value);
        },
      });

      const layout = new ThreadGeometry();
      const controller = new ThreadScrollController({ layout });
      const detach = controller.attach(pane, rowsContainer, list, endElement);
      controller.commit(makeModel(20, 100), new Set(), true);
      controller.markLanded();
      expect(listHeight).toBe(2000);

      // Scroll down to 50px above maxScroll (1400 - 50 = 1350): enters following
      // without yanking scrollTop down to 1400 when motion settles 150ms later.
      scrollTop = 1350;
      controller.onScroll();
      expect(controller.mode).toBe("following");
      vi.advanceTimersByTime(600);
      expect(scrollTop).toBe(1350);

      // A subsequent live arrival still follows cleanly to the new bottom.
      controller.commit(makeModel(21, 100), new Set(), true);
      expect(listHeight).toBe(2100);
      expect(scrollTop).toBe(1500);

      detach();
    } finally {
      vi.useRealTimers();
    }
  });
});
