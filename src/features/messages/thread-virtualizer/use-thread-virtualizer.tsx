import {
  memo,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import { JumpToLatestButton } from "../JumpToLatestButton";
import { type ThreadCommitOptions, ThreadScrollController } from "./controller";
import { ThreadGeometry } from "./geometry";
import type {
  ThreadLayoutModel,
  ThreadProjection,
  ThreadReplyItem,
} from "./types";

const EMPTY_PINS: ReadonlySet<string> = new Set();

/**
 * Reference-counted mount pins for virtualized reply rows (e.g. open media
 * viewers, playing audio, or open popovers). Releasing one holder never drops
 * another holder's pin on the same message.
 */
export function useRowMountPins(): {
  pins: ReadonlySet<string>;
  keepRowMounted: (id: string) => () => void;
} {
  const [counts, setCounts] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const keepRowMounted = useCallback((id: string) => {
    let released = false;
    setCounts((current) => {
      const next = new Map(current);
      next.set(id, (next.get(id) ?? 0) + 1);
      return next;
    });
    return () => {
      if (released) return;
      released = true;
      setCounts((current) => {
        const existing = current.get(id);
        if (existing === undefined) return current;
        const next = new Map(current);
        if (existing > 1) next.set(id, existing - 1);
        else next.delete(id);
        return next;
      });
    };
  }, []);
  const pins = useMemo<ReadonlySet<string>>(
    () => (counts.size === 0 ? EMPTY_PINS : new Set(counts.keys())),
    [counts],
  );
  return { pins, keepRowMounted };
}

export type UseThreadVirtualizerOptions = {
  scroller: RefObject<HTMLElement | null>;
  rowsRef: RefObject<HTMLDivElement | null>;
  listRef: RefObject<HTMLOListElement | null>;
  endRef: RefObject<HTMLDivElement | null>;
  projection: ThreadProjection;
  onNavigate?: (() => void) | undefined;
  tallLatest?: ((pane: HTMLElement) => HTMLElement | undefined) | undefined;
  onLanded?: (() => void) | undefined;
  onResize?: (() => void) | undefined;
};

export type ThreadVirtualizerHandle = {
  controller: ThreadScrollController;
  model: ThreadLayoutModel;
  byId: ReadonlyMap<string, ThreadReplyItem>;
  totalCount: number;
};

/**
 * Creates the single `ThreadGeometry` + `ThreadScrollController` for a thread
 * view, derives the layout model from the full-thread display projection, and
 * attaches DOM observers in a layout effect.
 */
export function useThreadVirtualizer({
  scroller,
  rowsRef,
  listRef,
  endRef,
  projection,
  onNavigate,
  tallLatest,
  onLanded,
  onResize,
}: UseThreadVirtualizerOptions): ThreadVirtualizerHandle {
  const callbacks = useRef({ onNavigate, tallLatest, onLanded, onResize });
  callbacks.current = { onNavigate, tallLatest, onLanded, onResize };

  const [controller] = useState(() => {
    const layout = new ThreadGeometry();
    return new ThreadScrollController({
      layout,
      beforePaint: flushSync,
      onNavigate: () => callbacks.current.onNavigate?.(),
      tallLatest: (pane) => callbacks.current.tallLatest?.(pane),
      onLanded: () => callbacks.current.onLanded?.(),
      onResize: () => callbacks.current.onResize?.(),
    });
  });

  const model = useMemo<ThreadLayoutModel>(
    () => ({
      items: projection.items.map((item) => ({
        id: item.id,
        estimate: item.estimate,
        kind: item.estimateKind,
      })),
      ownerOf: projection.ownerOf,
      deferScrollCorrection: true,
    }),
    [projection],
  );

  const byId = useMemo<ReadonlyMap<string, ThreadReplyItem>>(
    () => new Map(projection.items.map((item) => [item.id, item])),
    [projection],
  );

  useLayoutEffect(() => {
    const pane = scroller.current;
    const rows = rowsRef.current;
    const list = listRef.current;
    if (!pane || !rows || !list) return;
    return controller.attach(pane, rows, list, endRef.current);
  }, [controller, scroller, rowsRef, listRef, endRef]);

  return {
    controller,
    model,
    byId,
    totalCount: projection.items.length,
  };
}

const MemoThreadUnit = memo(function MemoThreadUnit({
  item,
  renderUnit,
}: {
  item: ThreadReplyItem;
  renderUnit: (item: ThreadReplyItem) => ReactNode;
}) {
  return <>{renderUnit(item)}</>;
});

export type ThreadVirtualReplyListProps = {
  controller: ThreadScrollController;
  model: ThreadLayoutModel;
  byId: ReadonlyMap<string, ThreadReplyItem>;
  totalCount: number;
  pins: ReadonlySet<string>;
  active: boolean;
  commitOptions?: ThreadCommitOptions | undefined;
  listRef: RefObject<HTMLOListElement | null>;
  listClassName?: string | undefined;
  itemClassName?: string | undefined;
  rowRef?:
    | ((item: ThreadReplyItem) => Ref<HTMLLIElement> | undefined)
    | undefined;
  onCommitted?: (() => void) | undefined;
  renderUnit: (item: ThreadReplyItem) => ReactNode;
};

/**
 * Isolated subscriber to the virtualizer's mounted window so scroll frames
 * re-render only this list and newly mounted `<li data-owner>` units without
 * re-rendering `ThreadMessages`.
 */
export const ThreadVirtualReplyList = memo(function ThreadVirtualReplyList({
  controller,
  model,
  byId,
  totalCount,
  pins,
  active,
  commitOptions,
  listRef,
  listClassName,
  itemClassName,
  rowRef,
  onCommitted,
  renderUnit,
}: ThreadVirtualReplyListProps) {
  const frame = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  // Run after every render so newly mounted <li> rows are synchronously
  // measured before paint; unchanged commits hit controller.commit()'s
  // idempotent zero-scrollHeight-read fast path.
  useLayoutEffect(() => {
    controller.commit(model, pins, active, commitOptions);
    onCommitted?.();
  });

  return (
    <ol
      ref={listRef}
      className={listClassName}
      data-total-top-level={frame.unlaidOut ? undefined : totalCount}
      style={frame.unlaidOut ? undefined : { height: `${frame.height}px` }}
    >
      {frame.rows.map((mounted) => {
        const item = byId.get(mounted.id);
        if (!item) return null;
        return (
          <li
            key={item.id}
            ref={rowRef?.(item)}
            data-owner={item.id}
            data-first-owner={mounted.index === 0 ? "" : undefined}
            data-layout={item.continuation ? "continuation" : "thread"}
            data-reply-continuation={item.replyContinuation || undefined}
            className={itemClassName}
            style={frame.unlaidOut ? undefined : { top: `${mounted.top}px` }}
          >
            <MemoThreadUnit item={item} renderUnit={renderUnit} />
          </li>
        );
      })}
    </ol>
  );
});

export type ThreadJumpButtonProps = {
  controller: ThreadScrollController;
  frameRef: RefObject<HTMLDivElement | null>;
  scroller: RefObject<HTMLElement | null>;
  newMessageCount: number;
  onJump: () => void;
};

/**
 * Isolated `showJump` subscriber that renders `JumpToLatestButton` and keeps
 * `data-jump-visible` in sync on `.threadHistoryFrame` and `.threadHistory`
 * without forcing `ThreadMessages` to re-render during scrolling.
 */
export const ThreadJumpButton = memo(function ThreadJumpButton({
  controller,
  frameRef,
  scroller,
  newMessageCount,
  onJump,
}: ThreadJumpButtonProps) {
  const getShowJump = useCallback(
    () => controller.getSnapshot().showJump,
    [controller],
  );
  const showJump = useSyncExternalStore(
    controller.subscribe,
    getShowJump,
    getShowJump,
  );
  const visible = showJump || newMessageCount > 0;

  useLayoutEffect(() => {
    frameRef.current?.toggleAttribute("data-jump-visible", visible);
    scroller.current?.toggleAttribute("data-jump-visible", visible);
  }, [frameRef, scroller, visible]);

  return (
    <JumpToLatestButton
      visible={visible}
      newMessageCount={newMessageCount}
      onClick={onJump}
    />
  );
});
