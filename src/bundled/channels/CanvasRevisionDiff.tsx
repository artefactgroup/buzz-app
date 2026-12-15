import { createPatch, FILE_HEADERS_ONLY } from "diff";
import { useMemo, useSyncExternalStore, type ReactNode } from "react";
import { DiffViewer } from "../diffs/DiffViewer";
import { parsePatch } from "../diffs/parse";
import {
  CANVAS_DIFF_EDIT_LENGTH,
  CANVAS_DIFF_LINES,
  CANVAS_DIFF_TIMEOUT_MS,
  CanvasDiff,
} from "./CanvasDiff";
import styles from "./Canvas.module.css";

const wideScreen = "(min-width: 48rem)";
const filePath = "Canvas.md";
const splitLabels = { old: "Saved Canvas", new: "Selected version" };

function subscribe(notify: () => void) {
  const query = window.matchMedia?.(wideScreen);
  query?.addEventListener("change", notify);
  return () => query?.removeEventListener("change", notify);
}

function splitFits() {
  return !!window.matchMedia?.(wideScreen).matches;
}

function canvasPatch(current: string, revision: string) {
  if (
    current.split("\n", CANVAS_DIFF_LINES + 2).length > CANVAS_DIFF_LINES + 1 ||
    revision.split("\n", CANVAS_DIFF_LINES + 2).length > CANVAS_DIFF_LINES + 1
  )
    return undefined;
  const content = createPatch(
    filePath,
    current,
    revision,
    undefined,
    undefined,
    {
      context: 3,
      maxEditLength: CANVAS_DIFF_EDIT_LENGTH,
      timeout: CANVAS_DIFF_TIMEOUT_MS,
      headerOptions: FILE_HEADERS_ONLY,
    },
  );
  if (!content) return undefined;
  const files = parsePatch(content);
  return files?.[0]?.hunks.length ? { content, files } : undefined;
}

export function CanvasRevisionDiff({
  current,
  revision,
  fallback,
}: {
  current: string;
  revision: string;
  fallback(note: string): ReactNode;
}) {
  const split = useSyncExternalStore(subscribe, splitFits, () => false);
  const patch = useMemo(
    () => (split ? canvasPatch(current, revision) : undefined),
    [split, current, revision],
  );
  if (!patch)
    return (
      <CanvasDiff current={current} revision={revision} fallback={fallback} />
    );
  return (
    <section aria-label="Changes from current version">
      <div className={`${styles.diffColumns} text-label`} aria-hidden="true">
        <span>{splitLabels.old}</span>
        <span>{splitLabels.new}</span>
      </div>
      <div className={styles.revisionDiff}>
        <DiffViewer
          {...patch}
          filePath={filePath}
          viewType="split"
          splitLabels={splitLabels}
        />
      </div>
    </section>
  );
}
