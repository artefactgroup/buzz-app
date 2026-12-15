import {
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowSquareOutIcon,
  CaretDownIcon,
  CaretRightIcon,
} from "../../shared/design-system/icons/index";
import { Button } from "../../shared/design-system/ui/Button";
import { Checkbox } from "../../shared/design-system/ui/Checkbox";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import {
  LazyDiffViewer as DiffViewer,
  scrollParent,
} from "../diffs/LazyDiffViewer";
import { parsePatch } from "../diffs/parse";
import { OutputTooLarge, type GitHubCli, type GitHubDiff } from "./gh";
import {
  PushedError,
  readPullFileViews,
  setPullFileViewed,
} from "./file-review";
import { diffFileHash, type DiffLines } from "./pull-diff-link";
import { readable } from "./object";
import styles from "./GitHub.module.css";

/** One patch per file, so a file the parser cannot render falls back to raw
 * text without taking the rest of the diff with it. */
export function splitPatch(content: string): string[] {
  return content.split(/^(?=diff --git )/m).filter((part) => part.trim());
}

const gitEscapes = {
  a: "07",
  b: "08",
  t: "09",
  n: "0a",
  v: "0b",
  f: "0c",
  r: "0d",
  '"': "22",
  "\\": "5c",
} as const;

function gitPath(quoted: string) {
  if (!quoted.startsWith('"') || !quoted.endsWith('"')) return quoted;
  // Git quotes control characters and emits non-ASCII UTF-8 bytes as octal.
  const encoded = quoted
    .slice(1, -1)
    .replace(
      /%|\\([0-3][0-7]{2}|[abtnvfr"\\])/g,
      (_, escaped: string | undefined) => {
        if (!escaped) return "%25";
        const hex =
          gitEscapes[escaped as keyof typeof gitEscapes] ??
          Number.parseInt(escaped, 8).toString(16).padStart(2, "0");
        return `%${hex}`;
      },
    );
  try {
    return decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
}

function describeFile(content: string, index: number) {
  // Match Git's metadata directly. A path can contain spaces, even in a
  // binary patch or a patch too large for the diff renderer to parse.
  const moved = /^(?:rename|copy) from (.+)\n(?:rename|copy) to (.+)$/m.exec(
    content,
  );
  const same = /^diff --git a\/([^"\n]+) b\/\1(?:\n|$)/.exec(content)?.[1];
  const quoted = /^diff --git "a\/(.+)" "b\/\1"(?:\n|$)/.exec(content)?.[1];
  const from = moved?.[1] && gitPath(moved[1]);
  const path = moved?.[2]
    ? gitPath(moved[2])
    : (same ?? (quoted && gitPath(`"${quoted}"`)));
  const files = parsePatch(content);
  let additions = 0;
  let deletions = 0;
  for (const hunk of files?.[0]?.hunks ?? []) {
    for (const change of hunk.changes) {
      if (change.type === "insert") additions++;
      if (change.type === "delete") deletions++;
    }
  }
  return {
    content,
    files,
    change: /^new file mode /m.test(content)
      ? "New"
      : /^deleted file mode /m.test(content)
        ? "Deleted"
        : undefined,
    path,
    name:
      from && path ? `${from} → ${path}` : path || `File change ${index + 1}`,
    additions,
    deletions,
  };
}

type Review = { gh: GitHubCli; id: string };

function toSelectedLines(lines: DiffLines | undefined) {
  if (!lines) return undefined;
  return {
    start: lines.start.line,
    side:
      lines.start.side === "L"
        ? ("deletions" as const)
        : ("additions" as const),
    end: lines.end.line,
    endSide:
      lines.end.side === "L" ? ("deletions" as const) : ("additions" as const),
  };
}

function PullFile({
  file,
  viewed,
  error,
  refresh,
  changeViewed,
  visible,
  focusHash,
  selectedLines,
  scrollToLines,
  onFocused,
}: {
  file: ReturnType<typeof describeFile>;
  viewed: boolean | undefined;
  error: Error | undefined;
  refresh: (() => unknown) | undefined;
  changeViewed: ((viewed: boolean) => void) | undefined;
  visible: boolean;
  focusHash?: string | undefined;
  selectedLines?: ReturnType<typeof toSelectedLines>;
  scrollToLines?: boolean;
  onFocused?: (() => void) | undefined;
}) {
  const bodyId = useId();
  const figure = useRef<HTMLElement>(null);
  const scrolled = useRef<string | undefined>(undefined);
  const lineScrolled = useRef<string | undefined>(undefined);
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? (!!focusHash || !viewed);
  const handleLineScrolled = useCallback(() => {
    lineScrolled.current = focusHash;
    onFocused?.();
  }, [focusHash, onFocused]);
  useEffect(() => {
    if (!focusHash || !visible || scrolled.current === focusHash) return;
    scrolled.current = focusHash;
    setExpanded(true);
    if (lineScrolled.current !== focusHash)
      figure.current?.scrollIntoView({ block: "start" });
    if (!selectedLines) onFocused?.();
  }, [focusHash, visible, selectedLines, onFocused]);
  const toggleLabel = `${open ? "Collapse" : "Expand"} ${file.name}`;
  return (
    <figure ref={figure} className={styles.fileChange} aria-label={file.name}>
      <figcaption className={styles.fileChangeHeader}>
        <IconButton
          size="xs"
          icon={
            open ? <CaretDownIcon size={16} /> : <CaretRightIcon size={16} />
          }
          aria-label={toggleLabel}
          title={toggleLabel}
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setExpanded(!open)}
        />
        <span className={styles.fileChangeName} title={file.name}>
          {file.name}
        </span>
        {file.change && (
          <span className={styles.fileChangeType}>{file.change}</span>
        )}
        {(file.additions > 0 || file.deletions > 0) && (
          <span className={styles.fileChangeCounts}>
            {file.additions > 0 && (
              <span className={styles.additions}>+{file.additions}</span>
            )}
            {file.deletions > 0 && (
              <span className={styles.deletions}>−{file.deletions}</span>
            )}
          </span>
        )}
        {viewed !== undefined && changeViewed && (
          <span className={styles.fileChangeViewed}>
            <Checkbox
              size="sm"
              label="Viewed"
              aria-label={`Viewed: ${file.name}`}
              checked={viewed}
              onCheckedChange={(next) => {
                setExpanded(!next);
                changeViewed(next);
              }}
            />
          </span>
        )}
      </figcaption>
      {error && (
        <div role="alert" className={styles.fileViewNotice}>
          <span>{error.message}</span>
          {error instanceof PushedError && refresh && (
            <Button size="sm" onClick={() => refresh()}>
              Retry
            </Button>
          )}
        </div>
      )}
      <div id={bodyId} hidden={!open}>
        {open && (
          <DiffViewer
            content={file.content}
            files={file.files}
            visible={visible}
            hideFileHeader
            selectedLines={selectedLines}
            scrollToSelected={!!scrollToLines}
            onSelectedScrolled={selectedLines ? handleLineScrolled : undefined}
          />
        )}
      </div>
    </figure>
  );
}

/** Keeps the reader's place while files above it change height, as they draw
 * near view or swap raw text for highlighted code. WebKit's own scroll
 * anchoring ran away here (each drawn file pushed the view further down), so
 * the list opts out of it and this does the same job in every engine. */
function useHoldPlace(list: RefObject<HTMLElement | null>, parts: unknown) {
  useEffect(() => {
    const element = list.current;
    if (!element || !parts || typeof ResizeObserver === "undefined") return;
    const heights = new WeakMap<Element, number>();
    const observer = new ResizeObserver((entries) => {
      if (!element.getClientRects().length) return;
      const scroller = scrollParent(element);
      const top = scroller?.getBoundingClientRect().top ?? 0;
      let moved = 0;
      let shift = 0;
      // Document order: each file's old bottom is its bottom now, less what
      // it and the files above it grew by.
      for (const entry of [...entries].sort((a, b) =>
        a.target.compareDocumentPosition(b.target) &
        Node.DOCUMENT_POSITION_FOLLOWING
          ? -1
          : 1,
      )) {
        const height = entry.target.getBoundingClientRect().height;
        const before = heights.get(entry.target);
        heights.set(entry.target, height);
        if (before === undefined || height === before) continue;
        moved += height - before;
        if (entry.target.getBoundingClientRect().bottom - moved <= top)
          shift += height - before;
      }
      if (shift) (scroller ?? document.scrollingElement)?.scrollBy(0, shift);
    });
    for (const child of element.children) observer.observe(child);
    return () => observer.disconnect();
  }, [list, parts]);
}

/** A pull request's Files changed, read for the base and head it names. */
export function PullFiles({
  url,
  pull,
  diff,
  review,
  refresh,
  visible = true,
  retry,
  filesUrl,
  targetFileHash,
  targetLines,
  focusTarget = true,
  onTargetFocused,
}: {
  url: string;
  pull: Parameters<GitHubDiff>[0];
  diff: GitHubDiff;
  review?: Review | undefined;
  /** Reads the pull request again, for a head that moved on. */
  refresh?: (() => unknown) | undefined;
  visible?: boolean | undefined;
  /** Reads it again after a failure, as once GitHub answers again; shown
   * pending until it settles. */
  retry?: (() => Promise<unknown>) | undefined;
  /** External GitHub URL for the failure fallback (preserves `#diff-...` anchors). */
  filesUrl?: string | undefined;
  /** SHA-256 of a file path from a `#diff-<hash>` link to highlight and scroll to. */
  targetFileHash?: string | undefined;
  /** Linked line range within the target file, if present in the URL hash. */
  targetLines?: DiffLines | undefined;
  /** Whether to expand and scroll to the target file/lines (set false after initial focus). */
  focusTarget?: boolean;
  /** Called once the target file or linked line has been scrolled into view. */
  onTargetFocused?: (() => void) | undefined;
}) {
  const { repository, base, head, merged } = pull;
  const [result, setResult] = useState<string | Error>();
  const [retryable, setRetryable] = useState(false);
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    diff({ repository, base, head, merged }, controller.signal).then(
      (content) => {
        if (!controller.signal.aborted) setResult(content);
      },
      (failure) => {
        if (controller.signal.aborted) return;
        setResult(readable(failure));
        setRetryable(!(failure instanceof OutputTooLarge));
      },
    );
    return () => controller.abort();
  }, [diff, repository, base, head, merged]);
  const parts = useMemo(
    () =>
      typeof result === "string"
        ? splitPatch(result).map(describeFile)
        : undefined,
    [result],
  );
  const gh = review?.gh;
  const id = review?.id;
  const hasFiles = !!parts?.length;
  const [viewed, setViewed] = useState<Map<string, boolean> | Error>();
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry starts a fresh read.
  useEffect(() => {
    if (!gh || !id || !hasFiles) return;
    const controller = new AbortController();
    void readPullFileViews(gh, id, head, controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setViewed(data);
      },
      (failure) => {
        if (!controller.signal.aborted) setViewed(readable(failure));
      },
    );
    return () => controller.abort();
  }, [gh, id, head, hasFiles, attempt]);
  // The reader's own choices, by path, ahead of what GitHub last reported.
  // A path can appear twice in one diff, as when a file becomes a symlink.
  const [chosen, setChosen] = useState(new Map<string, boolean>());
  const [failed, setFailed] = useState(new Map<string, Error>());
  const saves = useRef(new Map<string, Promise<unknown>>());
  // A save outlives the panel, so moving or closing it cannot drop the
  // mutation halfway; only the state updates stop.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const known = viewed instanceof Map ? viewed : undefined;
  function changeViewed(path: string, next: boolean) {
    if (!gh || !id) return;
    const update = <T,>(map: Map<string, T>, value: T | undefined) => {
      const copy = new Map(map);
      if (value === undefined) copy.delete(path);
      else copy.set(path, value);
      return copy;
    };
    setChosen((current) => update(current, next));
    setFailed((current) => update(current, undefined));
    // Saves of one file run in click order, so the last click wins on GitHub.
    const save = (saves.current.get(path) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => setPullFileViewed(gh, id, head, path, next));
    saves.current.set(path, save);
    const newest = () => alive.current && saves.current.get(path) === save;
    // A failure falls back to what GitHub last confirmed, not to the click
    // before it, which may have failed too.
    save.then(
      () => {
        if (!alive.current) return;
        setViewed((current) =>
          current instanceof Map ? update(current, next) : current,
        );
        if (newest()) setChosen((current) => update(current, undefined));
      },
      (failure) => {
        if (!newest()) return;
        setChosen((current) => update(current, undefined));
        setFailed((current) => update(current, readable(failure)));
      },
    );
  }
  // Files wait for their Viewed status, so a viewed one never opens first.
  const waitingForViews = !!gh && !!id && hasFiles && viewed === undefined;
  const shown = waitingForViews ? undefined : parts;
  const [targetIndex, setTargetIndex] = useState<number>();
  useEffect(() => {
    if (!shown || !targetFileHash) {
      setTargetIndex(undefined);
      return;
    }
    let live = true;
    void Promise.all(
      shown.map((file) =>
        file.path ? diffFileHash(file.path) : Promise.resolve(undefined),
      ),
    ).then(
      (hashes) => {
        if (!live) return;
        const index = hashes.indexOf(targetFileHash);
        setTargetIndex(index >= 0 ? index : undefined);
      },
      () => {
        if (live) setTargetIndex(undefined);
      },
    );
    return () => {
      live = false;
    };
  }, [shown, targetFileHash]);
  const selectedLines = useMemo(
    () => toSelectedLines(targetLines),
    [targetLines],
  );
  const list = useRef<HTMLDivElement>(null);
  useHoldPlace(list, shown);
  return (
    <LoadingRegion
      pending={result === undefined || waitingForViews}
      label="Loading changes from GitHub…"
      feedback={
        result instanceof Error ? (
          <div role="alert">
            <p>{result.message}</p>
            <a
              className={styles.external}
              href={filesUrl ?? `${url}/files`}
              target="_blank"
              rel="noreferrer"
            >
              Open on GitHub <ArrowSquareOutIcon size={14} />
            </a>
            {retry && retryable && (
              <Button
                size="sm"
                loading={retrying}
                onClick={() => {
                  setRetrying(true);
                  void retry().finally(() => {
                    if (alive.current) setRetrying(false);
                  });
                }}
              >
                Retry
              </Button>
            )}
          </div>
        ) : undefined
      }
    >
      {shown &&
        (shown.length ? (
          <>
            {viewed instanceof Error && (
              <div className={styles.fileViewNotice}>
                <span role="status">
                  Couldn’t load Viewed status. {viewed.message}
                </span>
                <Button
                  size="sm"
                  onClick={() => {
                    setViewed(undefined);
                    // A refresh that finds a new head remounts this list;
                    // one that fails or finds the same head reads again.
                    void Promise.resolve(
                      viewed instanceof PushedError && refresh?.(),
                    ).finally(() => {
                      if (alive.current) setAttempt((current) => current + 1);
                    });
                  }}
                >
                  Retry
                </Button>
              </div>
            )}
            <div ref={list} className={styles.files}>
              {shown.map((file, index) => (
                <PullFile
                  // biome-ignore lint/suspicious/noArrayIndexKey: A file's patch can repeat; its place in this diff cannot.
                  key={index}
                  file={file}
                  viewed={
                    file.path
                      ? (chosen.get(file.path) ?? known?.get(file.path))
                      : undefined
                  }
                  error={file.path ? failed.get(file.path) : undefined}
                  refresh={refresh}
                  changeViewed={
                    file.path && known
                      ? (next) => changeViewed(file.path as string, next)
                      : undefined
                  }
                  visible={visible}
                  focusHash={
                    focusTarget && index === targetIndex
                      ? targetFileHash
                      : undefined
                  }
                  selectedLines={
                    index === targetIndex ? selectedLines : undefined
                  }
                  scrollToLines={focusTarget && index === targetIndex}
                  onFocused={
                    focusTarget && index === targetIndex
                      ? onTargetFocused
                      : undefined
                  }
                />
              ))}
            </div>
          </>
        ) : (
          <p className={styles.files}>No file changes.</p>
        ))}
    </LoadingRegion>
  );
}
