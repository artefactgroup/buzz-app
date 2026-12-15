import {
  useCallback,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import styles from "./SidebarFrame.module.css";

function motionToken(element: Element, name: string, fallback: string) {
  const value = getComputedStyle(element).getPropertyValue(name).trim();
  return value || fallback;
}

function durationMs(value: string, fallback: number) {
  const amount = Number.parseFloat(value);
  if (!Number.isFinite(amount)) return fallback;
  return value.endsWith("ms") ? amount : amount * 1000;
}

/** A second page in the same viewport and navigation landmark as the list. */
export function SidebarListPage({
  onBack,
  children,
}: {
  onBack(): void;
  children: ReactNode;
}) {
  const pageRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const page = pageRef.current;
    const list = page?.parentElement?.closest<HTMLElement>(
      `.${styles.channelList}`,
    );
    if (!list) return;
    list.dataset.sidebarPageOpen = "";
    return () => {
      // React 19 runs layout effect cleanups before removing the component's
      // host child, so ignore this unmounting page when checking for others.
      if (
        [...list.querySelectorAll("[data-sidebar-page]")].every(
          (element) => element === page,
        )
      )
        delete list.dataset.sidebarPageOpen;
    };
  }, []);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape lets child controls navigate back.
    <div
      ref={pageRef}
      className={`${styles.channelList} ${styles.channelListPage}`}
      data-sidebar-page=""
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.defaultPrevented ||
          !(event.target instanceof Node) ||
          !event.currentTarget.contains(event.target)
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        onBack();
      }}
    >
      <div
        className={`${styles.channelListContent} ${styles.channelListPageContent}`}
      >
        {children}
      </div>
    </div>
  );
}

/**
 * Runs a scoped GPU slide on the entering sidebar layer using the design
 * system's settle motion tokens, avoiding document-global view transitions
 * and :root invalidation.
 */
export function useSidebarPageTransition(
  viewport: RefObject<HTMLElement | null>,
) {
  const frameRef = useRef<number>(0);
  const animRef = useRef<Animation | null>(null);
  const cancel = useCallback(() => {
    if (frameRef.current) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = 0;
    }
    animRef.current?.cancel();
    animRef.current = null;
  }, []);

  useLayoutEffect(() => cancel, [cancel]);

  return (direction: "forward" | "back", update: () => void) => {
    cancel();
    const node = viewport.current;
    const shouldAnimate = () =>
      !!node?.getClientRects().length &&
      !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches &&
      !document.documentElement.hasAttribute("data-keyboard-navigation");
    const animate = shouldAnimate();
    update();
    if (!animate || !node) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0;
      if (!shouldAnimate()) return;
      const target =
        direction === "forward"
          ? node.querySelector<HTMLElement>("[data-sidebar-page]")
          : node.querySelector<HTMLElement>(
              ":scope > [data-sidebar-list-content]",
            );
      if (!target || typeof target.animate !== "function") return;
      const fromX = direction === "forward" ? "20%" : "-12%";
      const duration = durationMs(
        motionToken(node, "--duration-settle", "180ms"),
        180,
      );
      const easing = motionToken(
        node,
        "--easing-settle",
        "cubic-bezier(0.2, 0, 0, 1)",
      );
      const animation = target.animate(
        [
          { transform: `translate3d(${fromX}, 0, 0)`, opacity: 0.72 },
          { transform: "translate3d(0, 0, 0)", opacity: 1 },
        ],
        {
          duration,
          easing,
        },
      );
      animRef.current = animation;
      const clear = () => {
        if (animRef.current === animation) animRef.current = null;
      };
      void animation.finished.then(clear, clear);
    });
  };
}
