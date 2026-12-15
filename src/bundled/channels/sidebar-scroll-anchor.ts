const rowSelector = '[data-variant="row"], summary, [data-solo-disclosure]';
const candidateSelector = `[data-solo-destination-root], ${rowSelector}`;

function layoutTop(row: Element, rect: DOMRect) {
  const slide = row.closest("[data-moving]");
  if (!slide) return rect.top;
  // Team rows animate a vertical translation over their new layout slots.
  return (
    rect.top - new DOMMatrixReadOnly(getComputedStyle(slide).transform).m42
  );
}

/**
 * Find the first laid-out candidate at or after `startLo` whose bottom exceeds
 * `threshold`. Hidden/collapsed rows (height 0) or `[inert]` rows are skipped.
 */
function findFirstVisible(
  candidates: readonly Element[],
  startLo: number,
  threshold: number,
  rectOf: (el: Element | undefined) => DOMRect | undefined,
): number {
  let lo = startLo;
  let hi = candidates.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    let probe = mid;
    let rect = rectOf(candidates[probe]);
    while (!rect && probe < hi) {
      probe++;
      rect = rectOf(candidates[probe]);
    }
    if (!rect) {
      hi = mid - 1;
      continue;
    }
    if (rect.bottom <= threshold) {
      lo = probe + 1;
    } else {
      found = probe;
      hi = mid - 1;
    }
  }
  return found;
}

/**
 * Sample visible rows in `viewport` without full-document `elementsFromPoint`
 * hit-testing when no animated slide overlaps rows. Uses binary search over
 * candidate elements to find the top strip (up to 3 rows) and one fallback
 * row near the bottom edge.
 */
function captureWithoutHitTest(
  viewport: HTMLElement,
  x: number,
  top: number,
  bottom: number,
  primaryBottom: number,
): { row: Element; offset: number; fallback: boolean }[] | undefined {
  const raw = viewport.querySelectorAll(candidateSelector);
  if (!raw.length) return [];
  const candidates: Element[] = [];
  for (let i = 0; i < raw.length; i++) {
    const el = raw[i];
    if (!el) continue;
    if (
      !el.hasAttribute("data-solo-destination-root") &&
      el.closest("[data-solo-destination-root]")
    )
      continue;
    candidates.push(el);
  }
  if (!candidates.length) return [];
  const rectOf = (el: Element | undefined) => {
    if (!el || el.closest("[inert]")) return undefined;
    const rect = el.getBoundingClientRect();
    return rect.height > 0 && rect.left <= x && rect.right > x
      ? rect
      : undefined;
  };
  const anchors: { row: Element; offset: number; fallback: boolean }[] = [];
  const firstIdx = findFirstVisible(candidates, 0, top + 1, rectOf);
  let primaryEnd = primaryBottom;
  if (firstIdx >= 0) {
    for (let i = firstIdx; i < candidates.length && anchors.length < 3; i++) {
      const row = candidates[i];
      const rect = rectOf(row);
      if (!row || !rect) continue;
      if (rect.top >= primaryBottom) break;
      const offset = rect.top - top;
      if (offset >= 0 && offset + rect.height <= primaryBottom - top) {
        anchors.push({ row, offset, fallback: false });
        primaryEnd = rect.bottom + 1;
      }
    }
  }
  const fallbackTop = Math.max(
    anchors.length === 3 ? primaryEnd : primaryBottom,
    bottom - 80,
  );
  const fbIdx = findFirstVisible(
    candidates,
    firstIdx >= 0 ? firstIdx : 0,
    fallbackTop,
    rectOf,
  );
  if (fbIdx >= 0) {
    for (let i = fbIdx; i < candidates.length; i++) {
      const row = candidates[i];
      const rect = rectOf(row);
      if (!row || !rect) continue;
      if (rect.top >= bottom) break;
      const offset = rect.top - top;
      if (offset >= 0 && offset + rect.height <= bottom - top) {
        anchors.push({ row, offset, fallback: true });
        break;
      }
    }
  }
  return anchors.length ? anchors : undefined;
}

/**
 * Coalesce requests into one call in the next animation frame, which runs
 * before that frame's paint. A flag set by any request stays set until the call.
 */
function oncePerFrame(run: (flag: boolean) => void) {
  let frame = 0;
  let flag = false;
  function cancel() {
    cancelAnimationFrame(frame);
    frame = 0;
    const requested = flag;
    flag = false;
    return requested;
  }
  function now(next = false) {
    run(cancel() || next);
  }
  return {
    cancel,
    now,
    request(next = false) {
      flag ||= next;
      frame ||= requestAnimationFrame(() => now());
    },
    flush() {
      if (frame) now();
    },
  };
}

/**
 * Native anchoring can lose its anchor during a keyed reorder or follow the
 * focused row as it moves. Keep a small sample of the rows the user is reading.
 */
export function sidebarScrollAnchor(
  viewport: HTMLElement,
  adjust: (top: number) => void,
) {
  let scrollTop = 0;
  let anchors: { row: Element; offset: number; fallback: boolean }[] = [];
  let inputFrame = 0;
  let pointerDown = false;
  const events = new AbortController();
  const inputOptions = { passive: true, signal: events.signal };

  function onInput() {
    cancelAnimationFrame(inputFrame);
    inputFrame = requestAnimationFrame(() => {
      inputFrame = requestAnimationFrame(() => {
        inputFrame = 0;
      });
    });
  }
  for (const event of ["wheel", "touchmove"])
    viewport.addEventListener(event, onInput, inputOptions);
  // The browser can scroll a newly focused row before dispatching scroll.
  // Explicit sidebar reveals already capture their new position directly.
  viewport.addEventListener("focusin", onInput, inputOptions);
  // The conversation stepping shortcut can start outside the sidebar.
  window.addEventListener("keydown", onInput, {
    ...inputOptions,
    capture: true,
  });
  viewport.addEventListener(
    "pointerdown",
    () => {
      pointerDown = true;
    },
    inputOptions,
  );
  for (const event of ["pointerup", "pointercancel"])
    window.addEventListener(
      event,
      () => {
        pointerDown = false;
      },
      inputOptions,
    );
  // Each refresh reads geometry and so forces a style and layout flush. Row
  // animations can finish many times per frame, so DOM mutations share one.
  const refreshes = oncePerFrame(refresh);
  function scrolled() {
    // Scroll events dispatch before animation frame callbacks. Correct the
    // pending layout change against the old baseline before taking a new one.
    refreshes.flush();
    if (inputFrame || pointerDown) onInput();
    capture();
  }

  /** An explicit position replaces any correction against the old baseline. */
  function rebase() {
    refreshes.cancel();
    capture();
  }

  function capture() {
    scrollTop = viewport.scrollTop;
    anchors = [];
    if (scrollTop <= 0) return;

    const { left, top, width } = viewport.getBoundingClientRect();
    const bottom = top + viewport.clientHeight;
    const primaryBottom = Math.min(top + 160, bottom);
    const x = left + width / 2;
    if (!viewport.querySelector("[data-moving]")) {
      const sampled = captureWithoutHitTest(
        viewport,
        x,
        top,
        bottom,
        primaryBottom,
      );
      if (sampled) {
        anchors = sampled;
        return;
      }
    }
    // Sample two bounded strips. The lower row can survive a batch promotion
    // that moves all three top samples.
    let fallback = false;
    for (let y = Math.max(0, top + 1); y < bottom; ) {
      if (!fallback && (anchors.length === 3 || y >= primaryBottom)) {
        fallback = true;
        y = Math.max(y, bottom - 80);
      }
      const row = document
        .elementsFromPoint(x, y)
        // A Solo link can cover just one part of its rendered row.
        .map(
          (hit) =>
            hit.closest("[data-solo-destination-root]") ??
            hit.closest(rowSelector),
        )
        .find(
          (hit) => hit && viewport.contains(hit) && !hit.closest("[inert]"),
        );
      if (!row) {
        y += 8;
        continue;
      }
      const rect = row.getBoundingClientRect();
      const offset = layoutTop(row, rect) - top;
      if (
        offset >= 0 &&
        offset + rect.height <= (fallback ? bottom : primaryBottom) - top
      ) {
        anchors.push({ row, offset, fallback });
        if (fallback) break;
      }
      y = Math.max(y + 1, rect.bottom + 1);
    }
  }

  function refresh(slideSettled = false) {
    // At scrollTop === 0 with no captured anchors, DOM mutations cannot drift
    // content above the viewport; reading viewport.scrollTop synchronously
    // inside MutationObserver would force a full sidebar style+layout flush.
    if (!anchors.length && scrollTop <= 0) return;
    const current = viewport.scrollTop;
    // A browser can move the scrollport during the DOM commit. Treat that
    // move as drift only when layout changed and no input is in flight.
    const userInput = inputFrame || pointerDown;
    if (anchors.length && (current === scrollTop || !userInput)) {
      const top = viewport.getBoundingClientRect().top;
      const bottom = top + viewport.clientHeight;
      const positions = anchors.flatMap(({ row, offset, fallback }) => {
        // Motion can retain a removed row as an inert element during its exit.
        if (!viewport.contains(row) || row.closest("[inert]")) return [];
        const rect = row.getBoundingClientRect();
        const rowTop = layoutTop(row, rect);
        return rect.height
          ? [
              {
                shift: rowTop - top - offset,
                outside: rowTop + rect.height <= top || rowTop >= bottom,
                fallback,
              },
            ]
          : [];
      });
      const primary = positions.filter(({ fallback }) => !fallback);
      // A single surviving sample far from view may have been promoted. Keep
      // the current scroll offset and sample the rows that remain nearby.
      if (primary.length === 1 && primary[0]?.outside) {
        capture();
        return;
      }
      if (
        current === scrollTop &&
        positions.length === anchors.length &&
        positions.every(({ shift }) => Math.abs(shift) < 0.5)
      ) {
        // Painted rows can overlap during a slide and hide other candidates.
        if (slideSettled) capture();
        return;
      }
      const nearby = primary.filter(({ outside }) => !outside);
      const farther = positions.find(
        ({ fallback, outside }) => fallback && !outside,
      );
      const shifts = (
        nearby.length ? nearby : farther ? [farther] : primary
      ).map(({ shift }) => shift);
      // A single task can move past otherwise stationary neighbors. Use the
      // middle shift when three candidates remain so it cannot pull the viewport.
      // With two, prefer the row that moved less in the content.
      const browserShift = current - scrollTop;
      const shift =
        shifts.length === 3
          ? shifts.sort((a, b) => a - b)[1]
          : shifts.sort(
              (a, b) => Math.abs(a + browserShift) - Math.abs(b + browserShift),
            )[0];
      if (shift && Math.abs(shift + browserShift) >= 0.5)
        adjust(current + shift);
    }
    capture();
  }

  function dispose() {
    cancelAnimationFrame(inputFrame);
    refreshes.cancel();
    events.abort();
  }

  return {
    capture: rebase,
    scrolled,
    refresh: refreshes.now,
    refreshBeforePaint: refreshes.request,
    dispose,
  };
}
