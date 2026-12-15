import { describe, expect, it } from "vitest";
import { masonry, masonryLimit } from "./masonry";

const box = { height: 240, gap: 4 };
const shown = (rows: ReturnType<typeof masonry>["rows"]) =>
  rows.map(({ indexes }) => indexes);

describe("masonry", () => {
  it("keeps photos that fit in one full-height row at their own widths", () => {
    const { rows, hidden } = masonry([4 / 3, 1], 800, box);
    expect(rows).toEqual([
      { indexes: [0, 1], height: 240, widths: [320, 240] },
    ]);
    expect(hidden).toBe(0);
  });

  it("splits photos too wide for one row into two that share the height", () => {
    const { rows, hidden } = masonry([4 / 3, 4 / 3, 4 / 3, 4 / 3], 600, box);
    expect(shown(rows)).toEqual([
      [0, 1],
      [2, 3],
    ]);
    for (const row of rows) {
      expect(row.height).toBe(118);
      expect(row.widths.reduce((a, b) => a + b) + 4).toBeCloseTo(600);
    }
    expect(hidden).toBe(0);
  });

  it("squeezes one row only a little before two rows take over", () => {
    // Five photos at 880px: one row would squeeze them to about 0.6 of their
    // width, well past the +N tolerance's 1.3.
    const five = [4 / 3, 3 / 4, 3 / 2, 4 / 3, 1];
    expect(masonry(five, 880, box).rows).toHaveLength(2);
    // Squeezed by about 1.1, two photos stay in one row.
    expect(shown(masonry([1, 1], 440, box).rows)).toEqual([[0, 1]]);
    // Squeezed by about 1.2, they don't.
    expect(masonry([1, 1], 400, box).rows).toHaveLength(2);
  });

  it("leaves photos that don't fit in two rows for +N, fewer as it widens", () => {
    const twelve = Array.from({ length: 12 }, () => 4 / 3);
    const narrow = masonry(twelve, 360, box);
    const wide = masonry(twelve, 900, box);
    expect(narrow.hidden).toBeGreaterThan(0);
    expect(wide.hidden).toBeLessThan(narrow.hidden);
    expect(shown(narrow.rows).flat().length + narrow.hidden).toBe(12);
    // However wide, only the first `masonryLimit` can show.
    const forty = masonry(
      Array.from({ length: 40 }, () => 4 / 3),
      1e5,
      box,
    );
    expect(shown(forty.rows).flat()).toEqual(
      Array.from({ length: masonryLimit }, (_, i) => i),
    );
    expect(forty.hidden).toBe(40 - masonryLimit);
  });

  it("shows the rows that stray least when none stay within +N's tolerance, more on a tie", () => {
    // Panoramas: two rows of one each stray less than any with three.
    expect(masonry([8, 8, 8], 400, box)).toMatchObject({
      rows: [{ indexes: [0] }, { indexes: [1] }],
      hidden: 1,
    });
    // The wide first photo strays as far whether one or both of the others
    // show beside it, so both do.
    expect(shown(masonry([20, 1, 1], 400, box).rows)).toEqual([[0], [1, 2]]);
  });
});
