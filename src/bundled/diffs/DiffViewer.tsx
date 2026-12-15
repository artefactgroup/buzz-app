import {
  type ComponentProps,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { RawDiff, scrollParent } from "./LazyDiffViewer";
export { scrollParent };
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  getFiletypeFromFileName,
  getHighlighterIfLoaded,
  parsePatchFiles,
  preloadHighlighter,
  type FileDiffMetadata,
  type SelectedLineRange,
} from "@pierre/diffs";
import {
  FileDiff as PierreFileDiff,
  WorkerPoolContext,
} from "@pierre/diffs/react";
import { bundledLanguages } from "./grammars";
import { useHighlightWorker } from "./highlight-worker";
import { useColorMode } from "../../shared/color-mode";
import { gitPatch, type FileData } from "./parse";
import styles from "./Diffs.module.css";

export const theme = { light: "pierre-light", dark: "pierre-dark" } as const;

/** The grammar that highlights a file: "text" keeps the diff view without
 * tokens. @pierre/diffs stores partial patches compactly, so absolute line
 * numbers do not measure highlighting cost; bound the supplied content. */
function languageFor(file: FileData, name: string) {
  const changes = file.hunks.flatMap((hunk) => hunk.changes);
  if (
    changes.length > 500 ||
    changes.reduce((size, change) => size + change.content.length, 0) > 12_000
  )
    return "text";
  const language = getFiletypeFromFileName(name);
  return Object.hasOwn(bundledLanguages, language) ? language : "text";
}

/** About as tall as a file draws (20px lines, a separator per hunk and the
 * header), so the scrollbar holds still while files mount near view. */
function estimatedHeight(
  file: FileData,
  viewType: "unified" | "split",
  hideHeader: boolean,
) {
  const lines = file.hunks.reduce(
    (count, hunk) =>
      count +
      (viewType === "split"
        ? Math.max(hunk.oldLines, hunk.newLines)
        : hunk.changes.length),
    0,
  );
  return lines * 20 + file.hunks.length * 32 + (hideHeader ? 0 : 60);
}

/** Whether `element` has come within a screen of its scroll view. It stays
 * drawn after, so find and selection keep what was seen. Without
 * IntersectionObserver, as in tests, everything draws. */
function useNearView(element: RefObject<HTMLElement | null>, active: boolean) {
  const [near, setNear] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  useEffect(() => {
    const target = element.current;
    if (near || !active || !target) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { root: scrollParent(target), rootMargin: "100% 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [active, element, near]);
  return near;
}

/** A collision-resistant cache key for text, so the shared worker's
 * cache never serves one file's highlighting under another file's header. */
export function textKey(text: string) {
  return bytesToHex(sha256(utf8ToBytes(text)));
}

const languages = (files: FileDiffMetadata[]) => [
  ...new Set(files.map((file) => file.lang ?? "text")),
];

/** @pierre/diffs' FileDiff, highlighted by the app's worker. Each new file
 * wakes the worker if it left while idle; if the worker fails, switching the
 * key remounts onto the main thread. */
function ReactFileDiff(props: ComponentProps<typeof PierreFileDiff>) {
  const workers = useHighlightWorker();
  return (
    <WorkerPoolContext.Provider value={workers}>
      <PierreFileDiff key={workers ? "worker" : "main"} {...props} />
    </WorkerPoolContext.Provider>
  );
}

/** All three diff callers share this strict parse gate and readable fallback. */
export function DiffViewer({
  content,
  files,
  filePath,
  viewType = "unified",
  visible = true,
  hideFileHeader = false,
  splitLabels,
  selectedLines,
  scrollToSelected = false,
  onSelectedScrolled,
}: {
  content: string;
  files: FileData[] | undefined;
  filePath?: string | undefined;
  viewType?: "unified" | "split";
  visible?: boolean | undefined;
  hideFileHeader?: boolean;
  splitLabels?: Readonly<{ old: string; new: string }> | undefined;
  selectedLines?: SelectedLineRange | undefined;
  /** Scroll the first selected line into view once the diff renders. */
  scrollToSelected?: boolean;
  /** Called once a selected line has been scrolled into view. */
  onSelectedScrolled?: (() => void) | undefined;
}) {
  if (!files) return <RawDiff content={content} />;
  if (!files.length) return <p className="text-body-sm">No diff content</p>;
  if (files.some((file) => file.isBinary || !file.hunks.length))
    return <RawDiff content={content} />;
  return (
    <ParsedDiff
      key={content}
      content={content}
      files={files}
      filePath={filePath}
      viewType={viewType}
      visible={visible}
      hideFileHeader={hideFileHeader}
      splitLabels={splitLabels}
      selectedLines={selectedLines}
      scrollToSelected={scrollToSelected}
      onSelectedScrolled={onSelectedScrolled}
    />
  );
}

function ParsedDiff({
  content,
  files,
  filePath,
  viewType,
  visible,
  hideFileHeader,
  splitLabels,
  selectedLines,
  scrollToSelected,
  onSelectedScrolled,
}: {
  content: string;
  files: FileData[];
  filePath?: string | undefined;
  viewType: "unified" | "split";
  visible: boolean;
  hideFileHeader: boolean;
  splitLabels: Readonly<{ old: string; new: string }> | undefined;
  selectedLines?: SelectedLineRange | undefined;
  scrollToSelected: boolean;
  onSelectedScrolled?: (() => void) | undefined;
}) {
  const parsed = useMemo(() => {
    try {
      // Both parsers read the same Git-headed text, so their names agree.
      // Keyed by a hash of its own text, a patch drawn again takes the
      // worker's highlighting from its cache.
      const entries = parsePatchFiles(gitPatch(content), {
        cacheKeyPrefix: textKey(content),
      }).flatMap((patch) => patch.files);
      if (
        entries.length !== files.length ||
        entries.some(
          (entry, index) =>
            entry.name !==
            (files[index]?.newPath === "/dev/null"
              ? files[index]?.oldPath
              : files[index]?.newPath),
        )
      )
        return undefined;
      return entries.map((entry, index) => ({
        ...entry,
        lang: languageFor(files[index] as FileData, entry.name),
      }));
    } catch {
      return undefined;
    }
  }, [content, files]);
  // A highlighter that already holds these grammars renders at once.
  const [ready, setReady] = useState(
    () =>
      !!parsed && !!getHighlighterIfLoaded({ theme, langs: languages(parsed) }),
  );
  const [failed, setFailed] = useState(false);
  const themeType = useColorMode();
  useEffect(() => {
    if (!parsed) return;
    let active = true;
    void preloadHighlighter({
      themes: [theme.light, theme.dark],
      langs: languages(parsed),
      preferredHighlighter: "shiki-js",
    }).then(
      () => {
        if (active) setReady(true);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [parsed]);
  if (!parsed || failed || !ready) return <RawDiff content={content} />;
  return (
    <div className={styles.viewer}>
      {parsed.map((file, index) => (
        <PierreFile
          // biome-ignore lint/suspicious/noArrayIndexKey: A path may repeat across commits; its position is stable in this patch.
          key={`${file.prevName ?? ""}:${file.name}:${index}`}
          file={file}
          lines={files[index] as FileData}
          filePath={filePath}
          hideHeader={
            hideFileHeader ||
            (parsed.length === 1 &&
              filePath === file.name &&
              file.type === "change")
          }
          onFailure={() => setFailed(true)}
          themeType={themeType}
          viewType={viewType}
          splitLabels={splitLabels}
          visible={visible}
          selectedLines={selectedLines}
          scrollToSelected={scrollToSelected}
          onSelectedScrolled={onSelectedScrolled}
        />
      ))}
    </div>
  );
}

function PierreFile({
  file,
  lines,
  filePath,
  hideHeader,
  onFailure,
  themeType,
  viewType,
  splitLabels,
  visible,
  selectedLines,
  scrollToSelected,
  onSelectedScrolled,
}: {
  file: FileDiffMetadata;
  /** The same file as parsed for the strict gate, to size its placeholder. */
  lines: FileData;
  filePath?: string | undefined;
  hideHeader: boolean;
  onFailure: () => void;
  themeType: "light" | "dark";
  viewType: "unified" | "split";
  splitLabels: Readonly<{ old: string; new: string }> | undefined;
  visible: boolean;
  selectedLines?: SelectedLineRange | undefined;
  scrollToSelected: boolean;
  onSelectedScrolled?: (() => void) | undefined;
}) {
  // A long diff draws only the files near view; the rest hold their place
  // until the first render completes so WebKit never clamps scrollTop on a
  // transient 0-px collapse between placeholder unmount and hydration.
  const section = useRef<HTMLElement>(null);
  const near =
    useNearView(section, visible) || (scrollToSelected && !!selectedLines);
  const rendered = useRef(false);
  const scrolledSelection = useRef<SelectedLineRange | undefined>(undefined);
  const selectionRef = useRef({
    selectedLines,
    scrollToSelected,
    onSelectedScrolled,
  });
  selectionRef.current = {
    selectedLines,
    scrollToSelected,
    onSelectedScrolled,
  };
  const onFailureRef = useRef(onFailure);
  onFailureRef.current = onFailure;
  const scrollSelected = useCallback((root: ShadowRoot | null | undefined) => {
    const {
      selectedLines: active,
      scrollToSelected: shouldScroll,
      onSelectedScrolled: notifyScrolled,
    } = selectionRef.current;
    if (!shouldScroll || !active || scrolledSelection.current === active)
      return;
    const line = root?.querySelector(
      "[data-column-number][data-selected-line], [data-selected-line]",
    );
    if (line) {
      scrolledSelection.current = active;
      line.scrollIntoView?.({ block: "center" });
      notifyScrolled?.();
    }
  }, []);
  useEffect(() => {
    if (!near || !scrollToSelected || !selectedLines) return;
    scrollSelected(
      section.current?.querySelector("diffs-container")?.shadowRoot,
    );
  }, [near, scrollToSelected, selectedLines, scrollSelected]);
  // Keep onPostRender referentially stable: @pierre/diffs compares options
  // shallowly and force-rerenders the shadow DOM if callbacks change.
  const onPostRender = useCallback(
    (node: HTMLElement) => {
      if (node.shadowRoot?.querySelector("[data-error-wrapper]"))
        onFailureRef.current();
      // Split code columns own their horizontal scrollports.
      const columns = node.shadowRoot?.querySelectorAll("code") ?? [];
      for (const [index, code] of Array.from(columns).entries()) {
        code.tabIndex = 0;
        code.setAttribute("role", "region");
        code.setAttribute(
          "aria-label",
          (viewType === "split" &&
            (index === 0 ? splitLabels?.old : splitLabels?.new)) ||
            `${file.name} ${viewType === "split" ? (index === 0 ? "old code" : "new code") : "code"}`,
        );
      }
      if (
        !rendered.current &&
        (file.lang === "text" ||
          node.shadowRoot?.querySelector('[style*="--diffs-token"]'))
      ) {
        rendered.current = true;
        requestAnimationFrame(() => {
          if (section.current) section.current.style.minHeight = "";
        });
      }
      scrollSelected(node.shadowRoot);
    },
    [file.lang, file.name, viewType, splitLabels, scrollSelected],
  );
  return (
    <section
      ref={section}
      className={styles.file}
      style={
        rendered.current
          ? undefined
          : { minHeight: estimatedHeight(lines, viewType, hideHeader) }
      }
      aria-label={filePath || file.name}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: File-level keyboard focus precedes inner code scrollports.
      tabIndex={0}
    >
      {near && (
        <ReactFileDiff
          fileDiff={file}
          selectedLines={selectedLines ?? null}
          options={{
            theme,
            themeType,
            diffStyle: viewType,
            diffIndicators: "classic",
            disableFileHeader: hideHeader,
            overflow: "scroll",
            tokenizeMaxLineLength: 2_000,
            onPostRender,
          }}
        />
      )}
    </section>
  );
}
