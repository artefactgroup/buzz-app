/** Lays out a message's photos and videos in a box of fixed height: one row
 * at the full height when they fit, otherwise two justified rows that share
 * it, with the photos that don't fit left over. No DOM access. */

export type MasonryRow = Readonly<{
  /** Indexes into the ratios, in order. */
  indexes: readonly number[];
  height: number;
  widths: readonly number[];
}>;

export type Masonry = Readonly<{
  rows: readonly MasonryRow[];
  /** How many photos, from the end, have no tile. */
  hidden: number;
}>;

type Fitted = MasonryRow & Readonly<{ scale: number }>;

const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0);

const range = (start: number, end: number) =>
  Array.from({ length: Math.max(0, end - start) }, (_, i) => start + i);

/** The space photos are laid out in: a box, or one of its rows. */
type Box = Readonly<{ width: number; height: number; gap: number }>;

/** The photos at `indexes`, each at the box's height and its own ratio,
 * scaled together so that they and the gaps between them fill its width. */
function justify(
  ratios: readonly number[],
  indexes: readonly number[],
  { width, height, gap }: Box,
): Fitted {
  const natural = indexes.map((index) => (ratios[index] ?? 1) * height);
  const scale = (width - gap * (indexes.length - 1)) / sum(natural);
  return { indexes, height, widths: natural.map((w) => w * scale), scale };
}

/** How far rows stray from their photos' shapes: the worst row's stretch or
 * squeeze, on a log scale so that either way counts the same. */
const strain = (rows: readonly Fitted[]) =>
  Math.max(...rows.map(({ scale }) => Math.abs(Math.log(scale))));

/** The rows that stray least; the first of equals. */
const least = (options: readonly (readonly Fitted[])[]) =>
  options.reduce((best, rows) => (strain(rows) < strain(best) ? rows : best));

const shownIn = (rows: readonly Fitted[]) =>
  sum(rows.map(({ indexes }) => indexes.length));

/** Every photo in one row at the full height. A row narrower than the box
 * keeps its photos' own widths rather than stretching them. */
function oneRow(ratios: readonly number[], box: Box): readonly Fitted[] {
  const row = justify(ratios, range(0, ratios.length), box);
  if (row.scale < 1) return [row];
  return [
    { ...row, widths: ratios.map((ratio) => ratio * box.height), scale: 1 },
  ];
}

/** The first `shown` photos in two rows of half the height, cut where they
 * stray least. */
function twoRows(
  ratios: readonly number[],
  shown: number,
  box: Box,
): readonly Fitted[] {
  const row = { ...box, height: (box.height - box.gap) / 2 };
  return least(
    range(1, shown).map((cut) => [
      justify(ratios, range(0, cut), row),
      justify(ratios, range(cut, shown), row),
    ]),
  );
}

/** How far rows may scale their photos before leaving one over for "+N"
 * beats cropping further. */
const tolerance = Math.log(1.3);
/** How far one row may squeeze its photos before two rows take over: less
 * than `tolerance`, because a squeezed row crops each photo to a sliver. */
const squeeze = Math.log(1.15);

/** The most photos a layout tries to show; the rest fold into "+N". Trying
 * every count and cut costs the cube of how many it tries. */
export const masonryLimit = 16;

/** One full-height row when the photos fit, or nearly: they may squeeze by
 * `squeeze`. Otherwise two rows, showing as many photos as stay within
 * `tolerance`, or when none do, the rows that stray least, showing more on a
 * tie. A single photo too wide for the box squeezes, having no second row to
 * go to. Only the first `masonryLimit` photos can show. */
export function masonry(
  ratios: readonly number[],
  width: number,
  { height, gap }: Readonly<{ height: number; gap: number }>,
): Masonry {
  const box = { width, height, gap };
  const tried = ratios.slice(0, masonryLimit);
  const single = oneRow(tried, box);
  // Most shown first.
  const double = range(2, tried.length + 1)
    .reverse()
    .map((shown) => twoRows(tried, shown, box));
  const best =
    strain(single) <= squeeze || !double.length
      ? single
      : (double.find((rows) => strain(rows) <= tolerance) ?? least(double));
  return {
    rows: best.map(({ indexes, height: rowHeight, widths }) => ({
      indexes,
      height: rowHeight,
      widths,
    })),
    hidden: ratios.length - shownIn(best),
  };
}
