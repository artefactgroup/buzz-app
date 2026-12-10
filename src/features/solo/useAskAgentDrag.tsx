import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type DragEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { Navigation } from "../navigation/controller";
import type { RelaySession } from "../relay/session";
import { carriesLinkDrag, readLinkDrag } from "../navigation/link-drag";
import { safeLinkUrl } from "../relay/message-content";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { askContextTarget, type AskContextTarget } from "./ask-context-target";
import { parseBuzzLink } from "../navigation/buzz-links";
import { askContextDenied } from "./ask-context-access";
import { registerAskChannelDrop } from "./ask-channel-drop";
import styles from "./AskAgentDrag.module.css";

type Preview = {
  x: number;
  y: number;
  target?: AskContextTarget | undefined;
  denied: boolean;
};

/** Drag a copy of the avatar, leaving its normal click and keyboard action intact. */
export function useAskAgentDrag({
  session,
  navigation,
  enabled,
  agent,
  artwork,
  trigger,
  onDrop,
}: {
  session: RelaySession;
  navigation: Navigation;
  enabled: boolean;
  agent: string | undefined;
  artwork: ReactNode;
  trigger: RefObject<HTMLButtonElement | null>;
  onDrop(resource: { uri: string; label?: string }): void;
}) {
  const notify = useToastNotification();
  const stop = useRef<() => void>(undefined);
  const ignoreClick = useRef(false);
  const [preview, setPreview] = useState<Preview>();
  const [dropTarget, setDropTarget] = useState<HTMLButtonElement>();
  const acceptDrop = useCallback(
    (resource: { uri: string; label?: string }) => {
      const link = parseBuzzLink(resource.uri);
      if (
        link?.format === "legacy" &&
        askContextDenied(session.channels.get?.(link.channelId), agent)
      ) {
        notify("This agent can’t access this conversation", "error");
        return;
      }
      onDrop(resource);
    },
    [session, agent, notify, onDrop],
  );
  useEffect(() => {
    const element = trigger.current;
    if (!enabled || !element) return;
    return registerAskChannelDrop(session.scope, {
      element,
      hover: (over) => setDropTarget(over ? element : undefined),
      drop: (id) => {
        const label = session.channels.get?.(id)?.name;
        acceptDrop({
          uri: `buzz://channel/${encodeURIComponent(id)}`,
          ...(label ? { label } : {}),
        });
      },
    });
  }, [enabled, trigger, session, acceptDrop]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: An identity or navigation owner change invalidates the gesture.
  useEffect(() => {
    stop.current?.();
    setPreview(undefined);
    setDropTarget(undefined);
    return () => stop.current?.();
  }, [session, navigation, agent]);
  useEffect(() => {
    if (!enabled) {
      stop.current?.();
      setPreview(undefined);
      setDropTarget(undefined);
    }
  }, [enabled]);
  useEffect(() => {
    if (!dropTarget) return;
    const clear = () => setDropTarget(undefined);
    window.addEventListener("dragend", clear);
    window.addEventListener("drop", clear);
    window.addEventListener("blur", clear);
    window.addEventListener("resize", clear);
    return () => {
      window.removeEventListener("dragend", clear);
      window.removeEventListener("drop", clear);
      window.removeEventListener("blur", clear);
      window.removeEventListener("resize", clear);
    };
  }, [dropTarget]);

  const begin = (event: PointerEvent<HTMLButtonElement>) => {
    if (!enabled || event.button !== 0 || !event.isPrimary) return;
    stop.current?.();
    ignoreClick.current = false;
    const { pointerId, clientX, clientY, currentTarget } = event;
    const attempt = navigation.snapshot().attempt.id;
    let moved = false;
    let hovered: AskContextTarget | undefined;
    let position: { clientX: number; clientY: number } | undefined;
    const denied = (target: AskContextTarget | undefined) => {
      const link = target && parseBuzzLink(target.link);
      return !!(
        link?.format === "legacy" &&
        askContextDenied(session.channels.get?.(link.channelId), agent)
      );
    };
    const targetAt = (event: { clientX: number; clientY: number }) =>
      askContextTarget(
        document.elementFromPoint(event.clientX, event.clientY),
        session.scope,
      );
    const refresh = () => {
      if (!position) return;
      hovered = targetAt(position);
      setPreview({
        x: position.clientX,
        y: position.clientY,
        target: hovered,
        denied: denied(hovered),
      });
    };
    const cancel = () => {
      stop.current?.();
      setPreview(undefined);
    };
    const move = (next: globalThis.PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      if (!moved) {
        if (Math.hypot(next.clientX - clientX, next.clientY - clientY) < 6)
          return;
        moved = true;
        ignoreClick.current = true;
        currentTarget.setPointerCapture(pointerId);
      }
      next.preventDefault();
      position = { clientX: next.clientX, clientY: next.clientY };
      refresh();
    };
    const up = (next: globalThis.PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      const target = moved ? targetAt(next) : undefined;
      const accepted =
        target &&
        !denied(target) &&
        target.element === hovered?.element &&
        target.link === hovered.link;
      cancel();
      if (moved) next.preventDefault();
      if (accepted) onDrop({ uri: target.link, label: target.title });
    };
    const pointerCancel = (next: globalThis.PointerEvent) => {
      if (next.pointerId === pointerId) cancel();
    };
    const key = (next: KeyboardEvent) => {
      if (next.key !== "Escape") return;
      next.preventDefault();
      next.stopPropagation();
      cancel();
    };
    const scroll = () => {
      position = undefined;
      hovered = undefined;
      setPreview(
        (current) =>
          current && { ...current, target: undefined, denied: false },
      );
    };
    const unwatch = navigation.subscribe(() => {
      if (navigation.snapshot().attempt.id !== attempt) cancel();
    });
    const unwatchChannels = session.channels.subscribeList?.(refresh);
    stop.current = () => {
      stop.current = undefined;
      unwatch();
      unwatchChannels?.();
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", pointerCancel, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("resize", cancel);
      window.removeEventListener("scroll", scroll, true);
      currentTarget.removeEventListener("lostpointercapture", pointerCancel);
      if (moved && currentTarget.hasPointerCapture(pointerId))
        currentTarget.releasePointerCapture(pointerId);
    };
    window.addEventListener("pointermove", move, {
      capture: true,
      passive: false,
    });
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", pointerCancel, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", cancel);
    window.addEventListener("resize", cancel);
    window.addEventListener("scroll", scroll, true);
    currentTarget.addEventListener("lostpointercapture", pointerCancel);
  };
  const suppressClick = (event: MouseEvent<HTMLButtonElement>) => {
    const suppress = ignoreClick.current && event.detail > 0;
    ignoreClick.current = false;
    if (suppress) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const bounds =
    dropTarget?.getBoundingClientRect() ??
    (!preview?.denied && preview?.target?.element.getBoundingClientRect());
  return {
    begin,
    suppressClick,
    onDragOver(event: DragEvent<HTMLButtonElement>) {
      if (!enabled || !carriesLinkDrag(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      setDropTarget(event.currentTarget);
    },
    onDragLeave(event: DragEvent<HTMLButtonElement>) {
      if (
        event.relatedTarget instanceof Node &&
        event.currentTarget.contains(event.relatedTarget)
      )
        return;
      setDropTarget(undefined);
    },
    onDrop(event: DragEvent<HTMLButtonElement>) {
      setDropTarget(undefined);
      if (!enabled || !carriesLinkDrag(event.dataTransfer)) return;
      const uri =
        readLinkDrag(event.dataTransfer) ??
        safeLinkUrl(event.dataTransfer.getData("text/uri-list").trim());
      if (!uri) return;
      event.preventDefault();
      event.stopPropagation();
      acceptDrop({ uri });
    },
    overlay:
      (preview || bounds) &&
      createPortal(
        <div className={styles.overlay}>
          {bounds && (
            <span
              className={styles.outline}
              aria-hidden="true"
              style={{
                left: bounds.left,
                top: bounds.top,
                width: bounds.width,
                height: bounds.height,
              }}
            />
          )}
          {preview && (
            <>
              <span
                className={styles.avatar}
                aria-hidden="true"
                style={{ left: preview.x, top: preview.y }}
              >
                {artwork}
              </span>
              <span className={`text-caption ${styles.hint}`} role="status">
                {preview.denied
                  ? "This agent can’t access this conversation"
                  : preview.target
                    ? `Release to ask about ${preview.target.label}`
                    : "Drop on a message, thread, or linked item · Esc to cancel"}
              </span>
            </>
          )}
        </div>,
        document.body,
      ),
  };
}
