import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  CanvasHistoryPage,
  ChannelCanvas,
} from "../../features/channel-templates/capability";
import type { ProfileQueries } from "../../features/relay/profile-directory";
import { CodeIcon } from "../../shared/design-system/icons";
import { usePanelHeading } from "../../features/panels/PanelHeading";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  DocumentEditor,
  type DocumentEditorHandle,
} from "../../features/messages/DocumentEditor";
import { LIVE_CANVAS_BYTES } from "../../features/channel-templates/canvas-limits";
import { MAX_MARKDOWN_LENGTH } from "../../features/relay/message-content";
import { Select } from "../../shared/design-system/ui/Select";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { CanvasRevisionMenu } from "./CanvasRevisionMenu";
import type { avatarMedia } from "../../shared/avatar-source";
import { CanvasHistory } from "./CanvasHistory";
import { CanvasRevisionDiff } from "./CanvasRevisionDiff";
import type {
  CodeBlockRenderer,
  ContributionReader,
} from "../../features/conversation/contracts";
import { CanvasView } from "./CanvasView";
import type { RelayEvent } from "../../features/relay/events";
import {
  clearView,
  readView,
  replaceView,
  subscribeView,
  viewRevision,
  writeView,
} from "../../shared/view-state";
import { Button } from "../../shared/design-system/ui/Button";
import { Dialog } from "../../shared/design-system/ui/Dialog";
import { Textarea } from "../../shared/design-system/ui/Textarea";
import styles from "./ChannelTemplates.module.css";
import panelStyles from "./Canvas.module.css";

type Draft = { content: string; base: string | null };
export function CanvasEditor({
  canvas,
  profiles,
  media,
  scope,
  channelId,
  readOnly = false,
  openLink = () => false,
  codeBlocks,
}: {
  canvas: ChannelCanvas;
  profiles: ProfileQueries;
  media?: Parameters<typeof avatarMedia>[1] | undefined;
  scope: string;
  channelId: string;
  readOnly?: boolean;
  /** Opens a Buzz link in the app; false lets the link open externally. */
  openLink?: (url: string) => boolean;
  /** Plugin code-block renderers for the View tab. */
  codeBlocks?: ContributionReader<CodeBlockRenderer> | undefined;
}) {
  // A stable callback keeps the retained View from re-rendering its Markdown.
  const linkOpener = useRef(openLink);
  linkOpener.current = openLink;
  const openViewLink = useCallback(
    (url: string) => linkOpener.current(url),
    [],
  );
  const inline = usePanelHeading();
  const notify = useToastNotification();
  const [mode, setMode] = useState<"view" | "edit">("view");
  const [history, setHistory] = useState<{
    request?: Promise<CanvasHistoryPage> | undefined;
    revision?: string | undefined;
  }>();
  const historyOpen = !!history;
  const [revisionToUse, setRevisionToUse] = useState<RelayEvent>();
  const [restoreError, setRestoreError] = useState("");
  const [saveStatus, setSaveStatus] = useState("");
  const [editorRevision, setEditorRevision] = useState(0);
  const revisionTrigger = useRef<HTMLElement | null>(null);
  const revisionApplied = useRef(false);
  const cancelRevision = useRef<HTMLButtonElement>(null);
  const [source, setSource] = useState(false);
  const tab = historyOpen ? "history" : mode;
  const key = `canvas-draft-v1:${channelId}`;
  const draftRevision = useSyncExternalStore(
    useCallback((notify) => subscribeView(scope, notify, key), [scope, key]),
    () => viewRevision(scope, key),
  );
  // Only edits are stored. When a stored draft disappears, another editor
  // saved, discarded or reverted it. Unless this editor removed it, it reloads
  // once idle, even if another draft is stored by then. An editor holding text
  // typed here stores that text again and only rereads.
  const retiredDraft = useRef(draftRevision === null);
  const retirement = useRef(false);
  const retire = useCallback(
    (expected: string | null | undefined) => {
      if (expected == null || viewRevision(scope, key) !== expected) return;
      retiredDraft.current = true;
      try {
        clearView(scope, key);
      } catch {
        /* Storage unavailable; the draft stays, as after a failed write. */
      }
    },
    [scope, key],
  );
  const [saved] = useState(() => {
    const value = readView<unknown>(scope, key, null);
    if (!value || typeof value !== "object") return undefined;
    const raw = value as Partial<Draft>;
    return typeof raw.content === "string" &&
      (raw.base === null || typeof raw.base === "string")
      ? (raw as Draft)
      : undefined;
  });
  const [draft, setDraft] = useState(saved?.content ?? "");
  const sourceEditing =
    source || readOnly || draft.length > MAX_MARKDOWN_LENGTH;
  const formattedEditor = useRef<DocumentEditorHandle>(null);
  const [base, setBase] = useState<string | null>(saved?.base ?? null);
  // Text this editor took from the relay or the stored draft it opened with.
  // A draft that differs from it was typed here.
  const [adopted, setAdopted] = useState(saved?.content);
  const [head, setHead] = useState<RelayEvent>();
  const [loaded, setLoaded] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [readError, setReadError] = useState("");
  const operation = useRef(0);
  const editor = useRef<HTMLTextAreaElement>(null);
  const view = useRef<HTMLElement>(null);
  const viewRetry = useRef<HTMLButtonElement>(null);
  const recovery = useRef<HTMLButtonElement>(null);
  const comparison = useRef<HTMLDivElement>(null);
  const historyRetry = useRef<HTMLButtonElement>(null);
  const [recovering, setRecovering] = useState(false);
  // The tab host places focus when Canvas opens, and a recovery button holds
  // it while its read is pending. Take it into the active tab's content once a
  // read lands only if it is still there; never pull it back from elsewhere.
  const handoff = useRef<Element | null>(null);
  useEffect(() => {
    const host = view.current?.closest("[data-panel-workspace]");
    handoff.current = host?.contains(document.activeElement)
      ? document.activeElement
      : null;
  }, []);
  useEffect(() => {
    const previous = handoff.current;
    if (!previous || !loaded || busy) return;
    handoff.current = null;
    if (
      previous !== document.activeElement &&
      (previous.isConnected || document.activeElement !== document.body)
    )
      return;
    if (tab === "edit" && !sourceEditing) formattedEditor.current?.focusEnd();
    else
      (tab === "view"
        ? view
        : tab === "history"
          ? comparison
          : editor
      ).current?.focus();
  }, [loaded, busy, tab, sourceEditing]);
  const [confirmReload, setConfirmReload] = useState(false);
  const cancelReload = useRef<HTMLButtonElement>(null);
  useEffect(
    () => () => {
      operation.current++;
    },
    [],
  );
  const load = useCallback(
    async (replace = false, discard = false) => {
      const generation = ++operation.current;
      // A draft stored while this read is pending is newer than its result.
      const stored = viewRevision(scope, key);
      setBusy(true);
      setError("");
      try {
        const event = await canvas.read(channelId);
        if (generation !== operation.current) return;
        setHead(event);
        setLoaded(true);
        setReadError("");
        if (replace || (!saved && !loaded)) {
          setDraft(event?.content ?? "");
          setAdopted(event?.content ?? "");
          setBase(event?.id ?? null);
          if (discard) retire(stored);
        } else if ((event?.id ?? null) !== base)
          setError(
            "Canvas changed since this draft began. Your draft is kept. Copy any edits you want to keep before reloading the saved Canvas.",
          );
      } catch (reason) {
        if (generation === operation.current) {
          // Focus stays on the renewed recovery button.
          handoff.current = null;
          setError(String(reason));
          setReadError(String(reason));
        }
      } finally {
        if (generation === operation.current) setBusy(false);
      }
    },
    [canvas, channelId, saved, loaded, scope, key, base, retire],
  );
  useEffect(() => {
    if (!loaded) void load();
  }, [loaded, load]);
  const differs = (content: string) =>
    (head?.id ?? null) !== base || content !== (head?.content ?? "");
  const dirty = differs(draft);
  const edited = dirty && draft !== adopted;
  useEffect(() => {
    // An edit can retire the draft before this render's passive effect runs.
    if (draftRevision !== null && viewRevision(scope, key) !== null)
      retiredDraft.current = false;
    else if (!retiredDraft.current)
      retiredDraft.current = retirement.current = true;
    if (!retirement.current || !loaded || busy) return;
    retirement.current = false;
    if (edited) replaceView(scope, key, null, { content: draft, base });
    void load(!edited);
  }, [draftRevision, loaded, busy, edited, load, scope, key, draft, base]);
  const recover = (
    replace: boolean,
    control: HTMLElement | null = recovery.current,
  ) => {
    handoff.current = control;
    setRecovering(true);
    void load(replace, replace).finally(() => setRecovering(false));
  };
  const save = async (revision?: RelayEvent, trigger?: HTMLButtonElement) => {
    if (readOnly || busy) return;
    const generation = ++operation.current;
    // An editor that opens during this write starts from this snapshot and
    // reconciles with the Canvas once the write settles and removes it.
    const snapshot =
      viewRevision(scope, key) === null &&
      writeView(scope, key, { content: draft, base });
    const stored = viewRevision(scope, key);
    const storedDraft = readView<Draft | null>(scope, key, null);
    const ownsStoredDraft =
      storedDraft?.content === draft && storedDraft.base === base;
    setBusy(true);
    setError("");
    try {
      const event = revision
        ? await canvas.save(channelId, revision.content, head?.id, {
            restoredFrom: revision,
          })
        : await canvas.save(channelId, draft, base ?? undefined);
      // Retire the saved draft even if this editor has closed since.
      if (!revision || ownsStoredDraft) retire(stored);
      if (generation === operation.current) {
        if (
          trigger &&
          (document.activeElement === trigger ||
            document.activeElement === document.body)
        )
          handoff.current = trigger;
        setHead(event);
        setBase(event.id);
        setAdopted(event.content);
        if (revision) {
          setDraft(event.content);
          setEditorRevision((previous) => previous + 1);
          setMode("view");
          setHistory(undefined);
          revisionApplied.current = true;
          setRevisionToUse(undefined);
        } else setSaveStatus("Canvas saved.");
      }
    } catch (reason) {
      if (generation === operation.current) {
        const message =
          reason instanceof Error ? reason.message : String(reason);
        if (revision) {
          setRestoreError(message);
          await load(!dirty);
        } else setError(message);
      }
    } finally {
      // Save is enabled only on the loaded head, so a dirty snapshot holds text
      // typed here. A failed write keeps it as the draft.
      if (snapshot && !(revision ? edited : dirty)) retire(stored);
      if (generation === operation.current) setBusy(false);
    }
  };
  const updateDraft = (content: string) => {
    setSaveStatus("");
    setDraft(content);
    if (differs(content)) writeView(scope, key, { content, base });
    else retire(viewRevision(scope, key));
  };
  const canSaveDraft =
    loaded && canvas.available && !readOnly && (head?.id ?? null) === base;
  const canUseRevision = (revision: RelayEvent) =>
    loaded &&
    !readError &&
    !busy &&
    !readOnly &&
    canvas.available &&
    revision.id !== head?.id &&
    new TextEncoder().encode(revision.content).length <= LIVE_CANVAS_BYTES;
  const requestRevision = (
    revision: RelayEvent,
    trigger: HTMLElement | null,
  ) => {
    if (!canUseRevision(revision)) return;
    revisionTrigger.current = trigger;
    revisionApplied.current = false;
    setRestoreError("");
    setRevisionToUse(revision);
  };
  const saveAction = dirty && canSaveDraft && (
    <Button
      variant="prominent"
      size="sm"
      aria-label="Save Canvas"
      title="Save Canvas"
      loading={busy}
      onClick={(event) =>
        void save(
          undefined,
          event.currentTarget === document.activeElement
            ? event.currentTarget
            : undefined,
        )
      }
    >
      Save
    </Button>
  );
  const recoverAction = (error || recovering) && (
    <Button
      ref={recovery}
      loading={busy}
      onClick={() => {
        if (!loaded) recover(false);
        else setConfirmReload(true);
      }}
    >
      {loaded ? "Reload saved Canvas" : "Retry loading"}
    </Button>
  );
  const controls = (
    <div className={panelStyles.controls}>
      <Select
        label="Canvas mode"
        variant="compact"
        appearance={tab === "edit" ? "subtle" : "outlined"}
        size="sm"
        value={historyOpen ? "" : tab === "edit" ? "editing" : "viewing"}
        placeholder="Saved versions"
        disabled={busy && historyOpen}
        groups={[
          {
            label: "Canvas mode",
            options: [
              { value: "viewing", label: "Viewing" },
              { value: "editing", label: "Editing" },
            ],
          },
        ]}
        onValueChange={(next) => {
          setMode(next === "editing" ? "edit" : "view");
          setHistory(undefined);
        }}
      />
      <CanvasRevisionMenu
        head={head}
        profiles={profiles}
        media={media}
        disabled={busy}
        read={() => canvas.history(channelId)}
        onSelect={(request, revision, trigger) => {
          if (revision && canUseRevision(revision))
            requestRevision(revision, trigger);
          else setHistory({ request, revision: revision?.id });
        }}
      />
      {tab === "edit" && !readOnly && (
        <IconButton
          size="toolbar"
          variant={sourceEditing ? "prominent" : "ghost"}
          aria-label="Markdown source"
          title="Markdown source"
          aria-pressed={sourceEditing}
          disabled={draft.length > MAX_MARKDOWN_LENGTH}
          icon={<CodeIcon size="1rem" />}
          onClick={() => setSource((selected) => !selected)}
        />
      )}
      {tab === "edit" && sourceEditing && saveAction}
    </div>
  );
  const body = (
    <>
      <div
        className={`${styles.stack} ${panelStyles.views}`}
        data-source-editing={(tab === "edit" && sourceEditing) || undefined}
      >
        {readOnly && <p role="status">Canvas is read-only.</p>}
        {controls}
        <span aria-live="polite" className="sr-only">
          {saveStatus}
        </span>
        <section hidden={tab !== "view"} aria-label="Saved Canvas view">
          {/* View stays mounted so returning to it does not render again. */}
          <CanvasView
            content={head?.content}
            loaded={loaded}
            readError={readError}
            busy={busy}
            retry={() => recover(false, viewRetry.current)}
            openLink={openViewLink}
            scope={scope}
            codeBlocks={codeBlocks}
            focusRef={view}
            retryRef={viewRetry}
            active={tab === "view"}
          />
        </section>
        <section
          hidden={tab !== "edit"}
          aria-label="Canvas editor"
          className={panelStyles.editView}
        >
          <div className={`${styles.stack} ${panelStyles.editBody}`}>
            {readOnly && loaded && dirty && (
              <p role="status">
                Showing your unsaved local draft. Use the version menu to view
                saved versions.
              </p>
            )}
            {sourceEditing ? (
              <div className={panelStyles.sourceField}>
                <Textarea
                  ref={editor}
                  data-tab-focus
                  readOnly={readOnly || busy}
                  aria-label="Canvas Markdown"
                  variant="code"
                  rows={4}
                  value={draft}
                  disabled={!loaded}
                  onChange={(event) => updateDraft(event.target.value)}
                />
              </div>
            ) : (
              <DocumentEditor
                key={editorRevision}
                ref={formattedEditor}
                label="Canvas body"
                tabFocus
                placeholder="Write your Canvas…"
                editing={tab === "edit"}
                disabled={!loaded || busy}
                value={draft}
                maxLength={LIVE_CANVAS_BYTES}
                onChange={(content) => {
                  if (content.length > MAX_MARKDOWN_LENGTH) {
                    if (formattedEditor.current?.selection())
                      handoff.current = document.activeElement;
                    setSource(true);
                    notify(
                      "Switched to Markdown source because this Canvas is too long for formatted editing.",
                      "info",
                    );
                  }
                  updateDraft(content);
                }}
                toolbarAction={saveAction}
              />
            )}
            {(error || recovering) && (
              <div className={styles.actions}>
                {error && (
                  <p role="alert" className={styles.error}>
                    {error}
                  </p>
                )}
                {recoverAction}
              </div>
            )}
          </div>
        </section>
        <section hidden={tab !== "history"} aria-label="Saved versions">
          {history && (
            <>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={(event) => {
                  handoff.current = event.currentTarget;
                  setHistory(undefined);
                }}
              >
                Back to Canvas
              </Button>
              <CanvasHistory
                canvas={canvas}
                channelId={channelId}
                profiles={profiles}
                head={head}
                busy={busy}
                // A failed refresh leaves `head` possibly stale, so History
                // treats it as unread until a read lands.
                loaded={loaded && !readError}
                readOnly={readOnly}
                refreshHead={() => load()}
                retryHead={() => recover(false, historyRetry.current)}
                comparisonRef={comparison}
                retryRef={historyRetry}
                onUseRevision={requestRevision}
                initialRequest={history.request}
                initialRevision={history.revision}
              />
            </>
          )}
        </section>
      </div>
      <Dialog
        size="wide"
        footerGap="compact"
        open={!!revisionToUse}
        onOpenChange={(open) => {
          if (!open) setRevisionToUse(undefined);
        }}
        title="Restore this version?"
        preventClose={busy}
        description={
          dirty
            ? "This publishes the selected version and discards your unsaved draft."
            : "This publishes the selected version. The current version stays in history."
        }
        initialFocus={cancelRevision}
        finalFocus={() =>
          revisionApplied.current ? view.current : revisionTrigger.current
        }
        dismissOnOutsideClick
        actions={
          <>
            <Button
              ref={cancelRevision}
              disabled={busy}
              onClick={() => setRevisionToUse(undefined)}
            >
              Cancel
            </Button>
            <Button
              variant="prominent"
              disabled={
                !revisionToUse ||
                !canUseRevision(revisionToUse) ||
                (!!restoreError && head?.content === revisionToUse.content)
              }
              loading={busy}
              onClick={() => {
                if (revisionToUse && canUseRevision(revisionToUse)) {
                  setRestoreError("");
                  void save(revisionToUse);
                }
              }}
            >
              Restore
            </Button>
          </>
        }
      >
        {restoreError && (
          <p role="alert" className={styles.error}>
            {restoreError}
          </p>
        )}
        {revisionToUse &&
          (revisionToUse.content === (head?.content ?? "") ? (
            <p>Same as current version.</p>
          ) : (
            <CanvasRevisionDiff
              current={head?.content ?? ""}
              revision={revisionToUse.content}
              fallback={(note) => (
                <div className={styles.stack}>
                  <p>{note}</p>
                  <Textarea
                    aria-label="Revision Markdown"
                    variant="code"
                    rows={10}
                    readOnly
                    value={revisionToUse.content}
                  />
                </div>
              )}
            />
          ))}
      </Dialog>
      <Dialog
        size="compact"
        open={confirmReload}
        onOpenChange={setConfirmReload}
        dismissOnOutsideClick
        initialFocus={cancelReload}
        // A reload that lands before this closes has removed its button.
        finalFocus={() => {
          if (recovery.current || editor.current)
            return recovery.current ?? editor.current;
          formattedEditor.current?.focusEnd();
          return false;
        }}
        title="Reload saved Canvas?"
        actions={
          <>
            <Button ref={cancelReload} onClick={() => setConfirmReload(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                setConfirmReload(false);
                recover(true);
              }}
            >
              Discard and reload
            </Button>
          </>
        }
      >
        Discard your draft and reload the saved Canvas?
      </Dialog>
    </>
  );
  return (
    <section
      className={panelStyles.panel}
      data-inline={inline || undefined}
      aria-label="Channel Canvas"
      aria-busy={busy}
      onKeyDown={(event) => {
        if (event.key === "Escape" && busy) event.stopPropagation();
      }}
    >
      <div className={panelStyles.scroll}>{body}</div>
    </section>
  );
}
