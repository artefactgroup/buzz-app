import { useEffect, useMemo, useRef, useState } from "react";
import {
  File,
  type FileOptions,
  VirtualizedFile,
  Virtualizer,
  getFiletypeFromFileName,
  getHighlighterIfLoaded,
  preloadHighlighter,
} from "@pierre/diffs";
import { useColorMode } from "../../shared/color-mode";
import { textKey, theme } from "./DiffViewer";
import { bundledLanguages } from "./grammars";
import { useHighlightWorker } from "./highlight-worker";
import styles from "./Diffs.module.css";

export type LineRange = Readonly<{ start: number; end: number }>;

/** The grammar that highlights `name`; "text" for any other language. */
export function codeLanguage(name: string) {
  const language = getFiletypeFromFileName(name);
  return Object.hasOwn(bundledLanguages, language) ? language : "text";
}

const tokenizeMaxLineLength = 2_000;

/** The element `node` scrolls inside, if any. Unlike DiffViewer's
 * scrollParent, this runs before the file's lines are mounted, so the
 * container does not overflow yet. */
function scrollContainer(node: Element) {
  for (let el = node.parentElement; el; el = el.parentElement) {
    if (/(auto|scroll|overlay)/.test(getComputedStyle(el).overflowY)) return el;
  }
  return undefined;
}

/** A highlighted file with its line numbers: all of it, or only `lines`.
 * `selected` lines are marked. */
export function CodeFile({
  name,
  contents,
  label,
  lines,
  selected,
  scrollToSelected = false,
  windowed = false,
}: {
  name: string;
  contents: string;
  label: string;
  lines?: LineRange | undefined;
  selected?: LineRange | undefined;
  /** Bring the selection into view when the file first draws. */
  scrollToSelected?: boolean;
  /** Draw only the lines near the screen of the element it scrolls in. */
  windowed?: boolean;
}) {
  const language = codeLanguage(name);
  // A final newline ends the last line; it does not start another.
  const text = contents.replace(/\r?\n$/, "");
  const themeType = useColorMode();
  const wrapper = useRef<HTMLElement>(null);
  const instance = useRef<File | undefined>(undefined);
  const scroller = useRef<Virtualizer | undefined>(undefined);
  const shown = useRef(selected);
  shown.current = selected;
  const cacheKey = useMemo(() => `${name}:${textKey(text)}`, [name, text]);
  // With the shared worker, the file draws as plain text once it starts, and
  // its colors arrive from the worker. If the worker fails, `pool` becomes
  // undefined and this effect re-creates the file on the main thread.
  const pool = useHighlightWorker();
  const [ready, setReady] = useState(() =>
    pool?.isInitialized()
      ? true
      : !!getHighlighterIfLoaded({ theme, langs: [language] }),
  );
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    const preload = () =>
      preloadHighlighter({
        themes: [theme.light, theme.dark],
        langs: [language],
        preferredHighlighter: "shiki-js",
      });
    // Workers that fail to start leave the highlighting to this thread.
    void (pool ? pool.initialize().catch(preload) : preload()).then(
      () => active && setReady(true),
      () => active && setFailed(true),
    );
    return () => {
      active = false;
    };
  }, [pool, language]);
  const start = lines?.start;
  const end = lines?.end;
  useEffect(() => {
    const container = wrapper.current;
    if (!ready || failed || !container) return;
    const root = windowed ? scrollContainer(container) : undefined;
    const virtualizer = root ? new Virtualizer() : undefined;
    if (root) virtualizer?.setup(root);
    const options: FileOptions<undefined, undefined> = {
      theme,
      themeType,
      disableFileHeader: true,
      // The lines not drawn keep their height.
      disableVirtualizationBuffers: !virtualizer,
      overflow: "scroll",
      tokenizeMaxLineLength,
      onPostRender: (node) => {
        const root = node.shadowRoot;
        if (root?.querySelector("[data-error-wrapper]")) setFailed(true);
        const code = root?.querySelector("code");
        if (code) {
          // The code scrolls sideways on its own.
          code.tabIndex = 0;
          code.setAttribute("role", "region");
          code.setAttribute("aria-label", label);
        }
      },
    };
    const file = virtualizer
      ? new VirtualizedFile(options, virtualizer, undefined, pool)
      : new File(options, pool);
    file.render({
      file: { name, contents: text, lang: language, cacheKey },
      containerWrapper: container,
      ...(start !== undefined &&
        end !== undefined && {
          renderRange: {
            startingLine: start - 1,
            totalLines: end - start + 1,
            bufferBefore: 0,
            bufferAfter: 0,
          },
        }),
    });
    const selection = shown.current;
    if (selection) file.setSelectedLines(selection);
    instance.current = file;
    scroller.current = virtualizer;
    return () => {
      instance.current = undefined;
      scroller.current = undefined;
      file.cleanUp();
      virtualizer?.cleanUp();
    };
  }, [
    ready,
    failed,
    name,
    text,
    language,
    cacheKey,
    pool,
    label,
    themeType,
    start,
    end,
    windowed,
  ]);
  useEffect(() => {
    instance.current?.setSelectedLines(selected ?? null);
  }, [selected]);
  // Once, when the file first draws.
  const scrolled = useRef(false);
  useEffect(() => {
    if (!scrollToSelected || scrolled.current || !ready || !selected) return;
    scrolled.current = true;
    // A windowed file may not have drawn the line yet, so it goes by position.
    const file = instance.current;
    const root = scroller.current?.getRoot();
    if (file instanceof VirtualizedFile && root instanceof HTMLElement) {
      const line = file.getLinePosition(selected.start);
      if (line)
        root.scrollTop =
          (file.top ?? 0) + line.top - (root.clientHeight - line.height) / 2;
      return;
    }
    wrapper.current
      ?.querySelector("diffs-container")
      // The number, not the line: a long line would scroll the code sideways.
      ?.shadowRoot?.querySelector(`[data-column-number="${selected.start}"]`)
      ?.scrollIntoView?.({ block: "center" });
  }, [scrollToSelected, ready, selected]);
  if (failed || !ready)
    return (
      // biome-ignore lint/a11y/useSemanticElements: Keyboard-scrollable plain text while the highlighter loads.
      <pre
        className={styles.raw}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: The raw scrollport needs keyboard panning.
        tabIndex={0}
        role="region"
        aria-label={label}
      >
        {start !== undefined && end !== undefined
          ? text
              .split("\n")
              .slice(start - 1, end)
              .join("\n")
          : text}
      </pre>
    );
  return <section ref={wrapper} className={styles.viewer} aria-label={label} />;
}
