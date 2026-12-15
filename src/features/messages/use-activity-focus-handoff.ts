import { useLayoutEffect, type RefObject } from "react";

/**
 * Preserve keyboard position when an activity owner retires or is replaced.
 * Controls marked `data-focus-handoff-skip` never take focus: an inline Stop
 * that shows only on hover or keyboard focus, so Enter or Space can't act on a
 * hidden control, and a working agent's profile buttons, which sit nearer than
 * the activity bubble the keyboard should reach.
 */
export function useActivityFocusHandoff(owner: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const node = owner.current;
    return () => {
      const scope = node?.closest<HTMLElement>("[data-message-scroller]");
      const focused = node?.ownerDocument.activeElement;
      if (!node || !scope || !focused || !node.contains(focused)) return;
      const atEnd = !!node.closest("[data-conversation-activity]");
      const top = node.getBoundingClientRect().top;
      queueMicrotask(() => {
        if (
          !scope.isConnected ||
          scope.ownerDocument.activeElement !== scope.ownerDocument.body
        )
          return;
        const buttons = [
          ...scope.querySelectorAll<HTMLButtonElement>(
            "[data-message-id] button:not([disabled])",
          ),
        ];
        const eligible = buttons.filter(
          (button) =>
            button.getClientRects().length &&
            !button.closest(
              "[inert], [aria-hidden='true'], [data-focus-handoff-skip]",
            ),
        );
        const byTop = [...eligible].sort(
          (a, b) =>
            Math.abs(a.getBoundingClientRect().top - top) -
            Math.abs(b.getBoundingClientRect().top - top),
        );
        // An end-of-chat cue sits below every message; stopping it can insert a
        // Stopped row above the last message and push that message below the
        // cue's old top, so anchor the handoff to the last message in flow.
        // Within the chosen message, the activity bubble is the control that
        // replaces the retiring one, not neighbors such as an agent avatar.
        const message = (atEnd ? eligible.at(-1) : byTop[0])?.closest(
          "[data-message-id]",
        );
        const inMessage = message
          ? byTop.filter((button) => message.contains(button))
          : [];
        const target =
          inMessage.find((button) =>
            button.matches("[data-activity-summary]"),
          ) ?? inMessage[0];
        (target ?? scope).focus({ preventScroll: true });
      });
    };
  }, [owner]);
}
