import { messageEditText, validateMessageEdit } from "./message-edit";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ChannelMessage } from "../relay/contracts";
import type { OutgoingEvent } from "../relay/outbox";
import type { ComposerSession } from "./composer-session";

/** The outbox entry is an event of `kind` aimed at message `id`. */
const targets = (item: OutgoingEvent, kind: number, id: string) =>
  item.event.kind === kind &&
  item.event.tags.some(([name, value]) => name === "e" && value === id);

export function lastEditableMessage(
  session: ComposerSession,
  rows: readonly ChannelMessage[],
  authorId = session.viewer,
): ChannelMessage | undefined {
  if (!session.viewer || !session.outbox?.supports(40003)) return;
  const pending = session.outbox.snapshot();
  return [...rows]
    .reverse()
    .find(
      (row) =>
        row.authorId === authorId &&
        !row.membership &&
        !row.agentEnvelope &&
        !row.diff &&
        (!row.delivery ||
          row.delivery === "accepted" ||
          row.delivery === "seen") &&
        !pending.some(
          (item) =>
            (targets(item, 40003, row.id) &&
              item.delivery !== "accepted" &&
              item.delivery !== "seen") ||
            targets(item, 5, row.id),
        ),
    );
}

const source = (row: ChannelMessage) => row.sourceContent ?? row.content;

const empty: readonly OutgoingEvent[] = [];
const snapshot = () => empty;
const subscribe = () => () => {};

export type DraftMessageEdit = {
  id: string;
  content: string;
  saveDraft(body: string): Promise<void>;
  cancelDraft(): void;
};

/** Closes a task after the next frame, so the optimistic row paints first. */
export function useCloseAfterPaint(active: boolean, close: () => void) {
  const finish = useEffectEvent(close);
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(finish);
    });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [active]);
}

/** Edit delivery uses the session outbox; the composer owns input and draft restoration. */
export function useMessageEdit(session: ComposerSession, restore: () => void) {
  const [target, setTarget] = useState<ChannelMessage | DraftMessageEdit>();
  const [draftSaving, setDraftSaving] = useState(false);
  const [operation, setOperation] = useState<string>();
  const submitted = useRef<string | undefined>(undefined);
  const initial = useRef<string | undefined>(undefined);
  // The message text the edit opened from; a resumed edit keeps its own.
  const base = useRef<string | undefined>(undefined);
  const [error, setError] = useState<string>();
  const pending = useSyncExternalStore(
    session.outbox?.subscribe ?? subscribe,
    session.outbox?.snapshot ?? snapshot,
    session.outbox?.snapshot ?? snapshot,
  );
  const delivery = pending.find((item) => item.event.id === operation);
  const busy = draftSaving || (!!operation && delivery?.delivery === "sending");
  const retryable =
    delivery?.delivery === "failed" || delivery?.delivery === "unknown";
  useEffect(
    () => () => {
      if (target && "cancelDraft" in target) target.cancelDraft();
    },
    [target],
  );
  const close = () => {
    if (target && "cancelDraft" in target) target.cancelDraft();
    restore();
    setTarget(undefined);
    setOperation(undefined);
    submitted.current = undefined;
    initial.current = undefined;
    base.current = undefined;
    setError(undefined);
  };
  // The row shows the edit optimistically; MessageManagementStatus owns
  // failures.
  useCloseAfterPaint(!!operation && !retryable, close);
  // Deleting the message from its menu or a key leaves nothing to edit.
  const deleted =
    !!target && pending.some((item) => targets(item, 5, target.id));
  const closeDeleted = useEffectEvent(close);
  useEffect(() => {
    if (deleted) closeDeleted();
  }, [deleted]);
  return {
    target,
    busy,
    locked: !!operation || draftSaving,
    retryable,
    error: error ?? delivery?.error,
    close,
    clearError: () => setError(undefined),
    base: () => base.current,
    start(
      row: ChannelMessage,
      normalize: (body: string) => string = (body) => body,
      opened = source(row),
    ) {
      setTarget(row);
      base.current = opened;
      setError(undefined);
      const body = messageEditText(
        row,
        session.profiles.snapshot(),
        session.agentLibrary.snapshot().identities,
      );
      initial.current = normalize(body);
      return body;
    },
    startDraft(draft: DraftMessageEdit) {
      setTarget(draft);
      setError(undefined);
      initial.current = draft.content;
      return draft.content;
    },
    /** True once the outbox owns the edit. */
    save(body: string, current: ChannelMessage | undefined) {
      if (!target || submitted.current || draftSaving) return;
      if ("saveDraft" in target) {
        setDraftSaving(true);
        void target
          .saveDraft(body)
          .then(close, (reason) => {
            setError(reason instanceof Error ? reason.message : String(reason));
          })
          .finally(() => setDraftSaving(false));
        return;
      }
      if (!body.trim()) return;
      if (!current || !lastEditableMessage(session, [current])) {
        setError("This message is no longer available to edit.");
        return;
      }
      if (source(current) !== base.current) {
        setError(
          "This message changed while you were editing. Copy your changes, then cancel and reopen it.",
        );
        return;
      }
      if (body === initial.current || body === source(target)) {
        close();
        return;
      }
      try {
        const id = session.messages.edit(
          target.id,
          validateMessageEdit(target, source(target), body),
          current.attachmentSourceId ?? current.id,
        );
        submitted.current = id;
        setOperation(id);
        setError(undefined);
        return true;
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    },
    retry() {
      if (!operation) return;
      try {
        session.outbox?.retry(operation);
        setError(undefined);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    },
  };
}
