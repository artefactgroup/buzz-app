import type { ThreadScrollMode } from "./types";

export const SHIFT_EDGE_MARGIN = 96;

export type UnreadLineGeometry = Readonly<{
  top: number;
  cover: number;
  measuredToEnd: boolean;
  tailGrew: boolean;
  viewport: number;
}>;

export type ScrollTransitionInput = Readonly<{
  mode: ThreadScrollMode;
  physicalReadback: number;
  legalMax: number;
  extentChange: number;
  scrollShift: number;
  origin: number;
  total: number;
  activeInput: boolean;
  deferCorrection: boolean;
  upward: number;
  /** Absolute scroll offset (in current shifted coordinates) placing the landmark at its desired top. */
  desiredLandmark: number;
  unread?: UnreadLineGeometry | undefined;
}>;

export type ScrollTransitionResult = Readonly<{
  target: number;
  shift: number;
  mode: ThreadScrollMode;
}>;

/**
 * Flush deferred scrollShift when approaching the top of the list (within 96px)
 * or when the list's total extent shrinks below the active shift.
 */
export function nearShiftEdge(
  shift: number,
  top: number,
  origin: number,
  total: number,
): boolean {
  return (
    shift !== 0 &&
    (top - origin <= Math.max(0, -shift) + SHIFT_EDGE_MARGIN || total <= shift)
  );
}

/**
 * Solves a single layout/measurement transition in the currently shifted list
 * coordinate system.
 *
 * - While reading during active native input, absorbs anchor corrections into
 *   `scrollShift` so native macOS WebKit momentum is not interrupted.
 * - Never allows a shrink near the bottom to flip `"reading"` into `"following"`.
 */
export function solveScrollTransition(
  g: ScrollTransitionInput,
): ScrollTransitionResult {
  const top = Math.max(0, Math.min(g.physicalReadback, g.legalMax));
  let mode: ThreadScrollMode = g.mode;
  const line = g.unread;

  if (
    line &&
    mode === "following" &&
    line.tailGrew &&
    line.top >= line.cover - 0.5 &&
    line.top < line.viewport &&
    line.top - (g.legalMax - top) < line.cover
  ) {
    mode = "reading";
  } else if (
    line &&
    mode === "reading" &&
    !g.activeInput &&
    !g.upward &&
    line.measuredToEnd &&
    top + line.top - line.cover >= g.legalMax - 0.5
  ) {
    mode = "following";
  }

  let shift = g.scrollShift;
  let target = mode === "reading" ? g.desiredLandmark : top;

  // Compare clamp bounds in natural (unshifted) coordinates so a deferred
  // positive prepend does not reject negative measurement deltas near top.
  const naturalTarget = target + shift;
  const naturalMax = g.legalMax + g.extentChange + shift;

  if (
    mode === "reading" &&
    g.activeInput &&
    g.deferCorrection &&
    naturalTarget >= 0 &&
    naturalTarget <= naturalMax + 0.5
  ) {
    shift += target - g.physicalReadback;
    target = top;
  }

  if (
    !g.activeInput ||
    mode !== "reading" ||
    naturalTarget < 0 ||
    naturalTarget > naturalMax + 0.5 ||
    nearShiftEdge(shift, Math.max(0, target), g.origin, g.total)
  ) {
    target += shift;
    shift = 0;
  }

  // The physical maximum grows by the amount of translation released.
  if (mode === "following" && !g.upward) {
    target = g.legalMax + g.scrollShift;
  }

  return { target, shift, mode };
}
