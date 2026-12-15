type Position = { start: number; top: number; width: number; height: number };

function overlaps(a: Position, b: Position) {
  return (
    a.start < b.start + b.width &&
    a.start + a.width > b.start &&
    a.top < b.top + b.height &&
    a.top + a.height > b.top
  );
}

function coversCenter(button: Position, media: Position) {
  const x = media.start + media.width / 2;
  const y = media.top + media.height / 2;
  return (
    button.start <= x &&
    button.start + button.width >= x &&
    button.top <= y &&
    button.top + button.height >= y
  );
}

function actionBarBounds(toolbar: HTMLElement | null) {
  if (!toolbar) return;
  if (!toolbar.hasAttribute("popover")) return toolbar.getBoundingClientRect();
  if (!toolbar.matches(":popover-open")) return;

  // The floating bar is positioned by its bottom edge and translated up by
  // its height. Its entrance transform must not move a disclosure during a
  // pointer press.
  const left = Number.parseFloat(toolbar.style.left);
  const bottom = Number.parseFloat(toolbar.style.top);
  if (!Number.isFinite(left) || !Number.isFinite(bottom)) return;
  return new DOMRect(
    left,
    bottom - toolbar.offsetHeight,
    toolbar.offsetWidth,
    toolbar.offsetHeight,
  );
}

function surroundingTargets(
  surface: HTMLElement,
  overlay: HTMLElement,
  toolbar: HTMLElement | null,
  position: (rect: DOMRect, element?: Element) => Position,
  bounds: Position,
  includePointerDisabled: boolean,
) {
  const clips = new Map<Element, Position>();
  const clipFor = (element: Element): Position => {
    if (element === surface || !element.parentElement) return bounds;
    const cached = clips.get(element);
    if (cached) return cached;
    const outer = clipFor(element.parentElement);
    const { overflowX, overflowY } = getComputedStyle(element);
    if (overflowX === "visible" && overflowY === "visible") {
      clips.set(element, outer);
      return outer;
    }
    const rect = position(element.getBoundingClientRect(), element);
    const start =
      overflowX === "visible" ? outer.start : Math.max(outer.start, rect.start);
    const end =
      overflowX === "visible"
        ? outer.start + outer.width
        : Math.min(outer.start + outer.width, rect.start + rect.width);
    const top =
      overflowY === "visible" ? outer.top : Math.max(outer.top, rect.top);
    const bottom =
      overflowY === "visible"
        ? outer.top + outer.height
        : Math.min(outer.top + outer.height, rect.top + rect.height);
    const clipped = { start, top, width: end - start, height: bottom - top };
    clips.set(element, clipped);
    return clipped;
  };

  const targets = surface.querySelectorAll(
    "a[href], button, input, select, textarea, summary, [role='button'], [role='link'], [role='menuitem']",
  );
  return Array.from(targets).flatMap((element) => {
    if (
      overlay.contains(element) ||
      toolbar?.contains(element) ||
      element.closest("[data-media-preview]")
    )
      return [];
    const { visibility, pointerEvents } = getComputedStyle(element);
    // History can briefly suppress pointer input while rows move. A visible
    // caption control must keep its space when that suppression clears.
    if (
      visibility !== "visible" ||
      (!includePointerDisabled && pointerEvents === "none")
    ) {
      return [];
    }

    // Inline links can leave holes between their wrapped fragments. Clip each
    // fragment separately so folded caption text doesn't reserve invisible space.
    const clip = clipFor(element.parentElement ?? surface);
    return Array.from(element.getClientRects(), (rect) => {
      const target = position(rect, element);
      const start = Math.max(target.start, clip.start);
      const top = Math.max(target.top, clip.top);
      return {
        start,
        top,
        width:
          Math.min(target.start + target.width, clip.start + clip.width) -
          start,
        height:
          Math.min(target.top + target.height, clip.top + clip.height) - top,
      };
    }).filter(({ width, height }) => width > 0 && height > 0);
  });
}

function clippingBounds(element: HTMLElement) {
  const { documentElement } = element.ownerDocument;
  let left = 0;
  let top = 0;
  let right = documentElement.clientWidth;
  let bottom = documentElement.clientHeight;
  for (
    let parent = element.parentElement;
    parent;
    parent = parent.parentElement
  ) {
    const { overflowX, overflowY } = getComputedStyle(parent);
    if (overflowX === "visible" && overflowY === "visible") continue;
    const rect = parent.getBoundingClientRect();
    const x = rect.left + parent.clientLeft;
    const y = rect.top + parent.clientTop;
    if (overflowX !== "visible") {
      left = Math.max(left, x);
      right = Math.min(right, x + parent.clientWidth);
    }
    if (overflowY !== "visible") {
      top = Math.max(top, y);
      bottom = Math.min(bottom, y + parent.clientHeight);
    }
  }
  return new DOMRect(
    left,
    top,
    Math.max(0, right - left),
    Math.max(0, bottom - top),
  );
}

export function placeMediaDisclosure(
  group: HTMLElement,
  list: HTMLElement,
  overlay: HTMLElement,
  row: HTMLElement | null,
  toolbar: HTMLElement | null,
  layout: boolean,
  retryInClip: (minTop: number, maxTop: number) => void,
) {
  const button = overlay.querySelector("button");
  const icon = button?.querySelector("svg");
  const label = button?.querySelector<HTMLElement>("[data-disclosure-label]");
  const content = label?.parentElement;
  const previews = Array.from(list.children);
  const first = previews[0];
  if (!button || !icon || !label || !content || !first) return;

  const card = group.closest("[data-forwarded-attachments]")?.parentElement;
  const gridCard = card && list.hasAttribute("data-image-grid") ? card : null;
  const reserved = group.hasAttribute("data-disclosure-row");
  if (reserved && !layout) return;
  const reserve = () => {
    if (!reserved) group.setAttribute("data-disclosure-row", "");
    overlay.removeAttribute("data-disclosure-unpositioned");
  };
  const place = (candidate: Position) => {
    updatePosition(overlay, candidate);
    overlay.removeAttribute("data-disclosure-unpositioned");
    if (reserved) group.removeAttribute("data-disclosure-row");
  };

  const frame = group.getBoundingClientRect();
  const listStyle = getComputedStyle(list);
  const galleryRect = gridCard && list.getBoundingClientRect();
  // Measure where the gallery would be without its disclosure row. Removing
  // the row to measure would shrink the scroller under the reader.
  const reservedHeight =
    reserved && galleryRect
      ? galleryRect.top -
        frame.top -
        Number.parseFloat(listStyle.marginBlockStart)
      : 0;
  const rtl = listStyle.direction === "rtl";
  const belowDisclosure = (element?: Element) =>
    element &&
    card?.contains(element) &&
    group.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING;
  const position = (rect: DOMRect, element?: Element): Position => ({
    start: rtl ? frame.right - rect.right : rect.left - frame.left,
    top:
      rect.top -
      frame.top -
      (reservedHeight && belowDisclosure(element) ? reservedHeight : 0),
    width: rect.width,
    height: rect.height,
  });
  const visible = gridCard && position(clippingBounds(group));
  const hasClip = !visible || (visible.width > 0 && visible.height > 0);
  const retryGallery: [number, number] | undefined =
    hasClip &&
    visible &&
    galleryRect &&
    !overlaps(position(galleryRect), visible)
      ? [
          frame.top + visible.top - (galleryRect.bottom - frame.top) + 1,
          frame.top +
            visible.top +
            visible.height -
            (galleryRect.top - frame.top) -
            1,
        ]
      : undefined;
  const offscreen = !hasClip || !!retryGallery;
  if (offscreen && (reserved || !layout)) {
    if (retryGallery) retryInClip(...retryGallery);
    return;
  }
  const preview = position(first.getBoundingClientRect(), first);
  if (!preview.width || !preview.height) return;
  const style = getComputedStyle(button);
  // The inline Button's padding supplies the same spacing as the media inset.
  const inset = Number.parseFloat(style.paddingInlineStart);
  const minimum = Number.parseFloat(style.minBlockSize);
  const text = label.ownerDocument.createRange();
  text.selectNodeContents(label);
  if (reserved) {
    overlay.style.blockSize = `${overlay.getBoundingClientRect().height}px`;
    label.style.whiteSpace = "nowrap";
  }
  const textWidth = text.getBoundingClientRect().width;
  if (reserved) {
    label.style.removeProperty("white-space");
    overlay.style.removeProperty("block-size");
  }
  const iconBounds = icon.getBoundingClientRect();
  const width = Math.ceil(
    textWidth +
      iconBounds.width +
      Number.parseFloat(getComputedStyle(content).columnGap) +
      inset +
      Number.parseFloat(style.paddingInlineEnd),
  );
  const height = button.getBoundingClientRect().height;
  const cardBounds = gridCard && position(gridCard.getBoundingClientRect());
  if (visible && cardBounds?.width) {
    const available = offscreen
      ? cardBounds.width
      : Math.min(
          visible.start + visible.width,
          cardBounds.start + cardBounds.width,
        ) - Math.max(visible.start, cardBounds.start);
    // A label that cannot fit horizontally will need its row at every scroll
    // position. Reserve it now so entering history cannot stop a wheel gesture.
    if (width > available || (!offscreen && height > visible.height)) {
      if (layout) reserve();
      return;
    }
  }
  if (offscreen) {
    overlay.setAttribute("data-disclosure-unpositioned", "");
    if (retryGallery) retryInClip(...retryGallery);
    return;
  }
  const normal = {
    start: preview.start + inset,
    top: preview.top + inset,
    width: gridCard
      ? width
      : Math.min(width, Math.max(minimum, preview.width - 2 * inset)),
    height,
  };
  const gallery = galleryRect && position(galleryRect, list);
  if (cardBounds) cardBounds.height -= reservedHeight;
  const history = gridCard?.closest("[data-message-scroller]");
  const fitsInClip = (candidate: Position) => {
    if (!visible) return true;
    if (
      candidate.start < visible.start ||
      candidate.start + candidate.width > visible.start + visible.width ||
      candidate.height > visible.height
    ) {
      return false;
    }
    const min = frame.top + visible.top - candidate.top;
    const max = min + visible.height - candidate.height;
    if (min <= frame.top && frame.top <= max) return true;
    // Scroll changes the group's viewport position. Retry only when a safe
    // overlay can fit, even if the rest of the gallery is still clipped.
    retryInClip(min, max);
    return false;
  };

  const previewsInRow = new Set([
    ...previews,
    ...(row?.querySelectorAll("[data-media-preview]") ?? []),
  ]);
  const media = Array.from(previewsInRow, (item) =>
    position(item.getBoundingClientRect(), item),
  );

  const controls = Array.from(previewsInRow).flatMap((item) =>
    Array.from(
      item.querySelectorAll("[data-video-controls], button"),
      (control) => position(control.getBoundingClientRect(), control),
    ),
  );
  const anchor = row?.querySelector("[data-message-action-anchor]");
  const anchorRect =
    anchor && !anchor.contains(group) ? anchor.getBoundingClientRect() : null;
  const actionAnchor =
    anchorRect?.width && anchorRect.height ? position(anchorRect) : undefined;
  if (actionAnchor) controls.push(actionAnchor);
  const actionBar = actionBarBounds(toolbar);
  if (actionBar) controls.push(position(actionBar));
  const clears = (candidate: Position) =>
    !media.some((item) => coversCenter(candidate, item)) &&
    !controls.some((control) => overlaps(candidate, control));

  let placed = normal;
  const fitsOnPreview = (candidate: Position) =>
    candidate.start + candidate.width <= preview.start + preview.width &&
    candidate.top >= preview.top &&
    candidate.top + candidate.height <= preview.top + preview.height;
  const fitsOnFirstTile = clears(normal) && fitsOnPreview(normal);
  if (!fitsOnFirstTile || !fitsInClip(normal)) {
    const surface = card ?? row ?? group;
    const bounds = cardBounds ?? position(surface.getBoundingClientRect());
    if (!bounds.width) return;
    const nearby = surroundingTargets(
      surface,
      overlay,
      toolbar,
      position,
      bounds,
      !!gridCard,
    );
    const clearsNearby = (candidate: Position) =>
      clears(candidate) && !nearby.some((item) => overlaps(candidate, item));
    if (!gridCard && clearsNearby(normal)) {
      place(normal);
      return;
    }
    const fits = (candidate: Position) =>
      candidate.start >= bounds.start &&
      candidate.start + candidate.width <= bounds.start + bounds.width &&
      (!card ||
        (candidate.top >= bounds.top &&
          candidate.top + candidate.height <= bounds.top + bounds.height));
    const beside = {
      ...normal,
      top: preview.top,
      width,
    };
    const before = { ...beside, start: preview.start - inset - width };
    const after = { ...beside, start: preview.start + preview.width + inset };
    // Chromium 160 serializes flex-end as flow-end.
    const endAligned = /^(flex|flow)-end$/.test(listStyle.alignItems);
    const candidates = endAligned ? [before, after] : [after, before];
    const besidePreview = candidates.find(
      (candidate) =>
        fits(candidate) &&
        !media.some((item) => overlaps(candidate, item)) &&
        clearsNearby(candidate) &&
        fitsInClip(candidate),
    );
    if (besidePreview) placed = besidePreview;
    else {
      if (gridCard && gallery && visible) {
        const below = {
          ...beside,
          start: Math.max(
            bounds.start,
            visible.start,
            Math.min(
              normal.start,
              bounds.start + bounds.width - width,
              visible.start + visible.width - width,
            ),
          ),
          top: gallery.top + gallery.height + inset,
        };
        const navigation = history?.parentElement?.querySelector<HTMLElement>(
          "[data-jump-to-latest]",
        );
        if (
          fits(below) &&
          clearsNearby(below) &&
          !media.some((item) => overlaps(below, item)) &&
          (!navigation ||
            navigation.closest("[inert]") ||
            getComputedStyle(navigation).visibility !== "visible" ||
            !overlaps(below, position(navigation.getBoundingClientRect()))) &&
          fitsInClip(below)
        ) {
          place(below);
          return;
        }
      }
      // This band stays outside the preview without changing the message's
      // layout. Fit the label in the row and leave room for any controls in
      // that band, including the caption and the forwarded-card toggle.
      const aboveWidth = Math.min(width, bounds.width);
      const start = Math.max(
        bounds.start,
        Math.min(normal.start, bounds.start + bounds.width - aboveWidth),
      );
      const above = {
        ...beside,
        start,
        top:
          preview.top -
          height -
          (gridCard
            ? Number.parseFloat(getComputedStyle(overlay).marginBlockEnd)
            : inset),
        width: aboveWidth,
      };
      // An above-preview label can cover the caption that reveals the toolbar.
      // When the button fits above the preview center, give up some inset to
      // leave that hover target clear while keeping the button's full hit area.
      // Keep one CSS pixel clear of the center for fractional pointer rounding.
      if (actionAnchor && overlaps(above, actionAnchor)) {
        const corner = {
          ...normal,
          top: preview.top + Math.min(inset, preview.height / 2 - height - 1),
        };
        if (
          fitsOnPreview(corner) &&
          clearsNearby(corner) &&
          fitsInClip(corner)
        ) {
          place(corner);
          return;
        }
      }
      const obstructions = [...media, ...controls, ...nearby];
      // Keep a forwarded gallery's overlay adjacent to its previews. A slot
      // higher in the caption can scroll away while every tile stays visible.
      const tops = [above.top];
      if (!gridCard) {
        tops.push(
          ...obstructions
            .filter((item) => item.top < above.top + height)
            .map((item) => item.top - height - inset),
        );
        if (card) tops.push(bounds.top);
      }
      const availableTops = Array.from(new Set(tops))
        .filter((top) => !card || (top >= bounds.top && top <= above.top))
        .sort((a, b) => b - a);
      let freePosition: Position | undefined;
      for (const top of availableTops) {
        const starts = [
          start,
          ...obstructions
            .filter(
              (item) => item.top < top + height && item.top + item.height > top,
            )
            .flatMap((item) => [
              item.start - aboveWidth - inset,
              item.start + item.width + inset,
            ]),
        ].sort((a, b) => Math.abs(a - start) - Math.abs(b - start));
        const free = starts
          .map((start) => ({ ...above, start, top }))
          .find(
            (candidate) =>
              fits(candidate) &&
              clearsNearby(candidate) &&
              !media.some((item) => overlaps(candidate, item)) &&
              fitsInClip(candidate),
          );
        if (free) {
          freePosition = free;
          break;
        }
      }
      if (!freePosition) {
        // A row above the first tile would be clipped too. Keep the current
        // placement while the reader scrolls the tile back into reach.
        const rowClippedAbove =
          fitsOnFirstTile && visible && normal.top < visible.top;
        if (gridCard && layout && !rowClippedAbove) reserve();
        return;
      }
      placed = freePosition;
    }
  }

  place(placed);
}

function updatePosition(overlay: HTMLElement, placed: Position) {
  const geometry = {
    "--disclosure-start": placed.start,
    "--disclosure-top": placed.top,
    "--disclosure-width": placed.width,
  };
  for (const [key, pixels] of Object.entries(geometry)) {
    const value = `${pixels}px`;
    if (overlay.style.getPropertyValue(key) !== value) {
      overlay.style.setProperty(key, value);
    }
  }
}
