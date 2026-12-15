import type { ComponentProps } from "react";
import { useDragScroll } from "../useDragScroll";

type ScrollRowProps = Omit<
  ComponentProps<"div">,
  keyof ReturnType<typeof useDragScroll>
> & { as?: "div" | "ul" };

/**
 * One row of items that scrolls sideways instead of wrapping, such as a
 * message's link previews. It stops with an item's start against its edge,
 * keyboard focus brings an item fully into view, and a mouse can drag and
 * fling it. Beside another item, each keeps the
 * next one peeking past the edge in place of a scrollbar. The host sets the
 * gap and the inset its items' focus rings need.
 */
export function ScrollRow({ as = "div", className, ...props }: ScrollRowProps) {
  const drag = useDragScroll();
  const Row = as as "div";
  return (
    <Row
      {...props}
      {...drag}
      data-buzz-ui=""
      className={className ? `buzz-scroll-row ${className}` : "buzz-scroll-row"}
    />
  );
}
