import { expect, it } from "vitest";
import {
  diffFileHash,
  formatDiffLines,
  parsePullDiffLink,
} from "./pull-diff-link";

const hash = "a".repeat(64);
const base = "https://github.com/block/buzz-app/pull/5437/files";

it("parses PR diff file and line links", () => {
  expect(parsePullDiffLink(`${base}#diff-${hash.toUpperCase()}`)).toEqual({
    reference: {
      url: "https://github.com/block/buzz-app/pull/5437",
      repository: "block/buzz-app",
      kind: "pull",
      label: "#5437",
    },
    fileHash: hash,
  });

  const single = parsePullDiffLink(`${base}#diff-${hash}R12`);
  expect(single?.lines).toEqual({
    start: { side: "R", line: 12 },
    end: { side: "R", line: 12 },
  });
  expect(single?.lines && formatDiffLines(single.lines)).toBe("R12");

  const range = parsePullDiffLink(`${base}?w=1#diff-${hash}L30-L12`);
  expect(range?.lines).toEqual({
    start: { side: "L", line: 12 },
    end: { side: "L", line: 30 },
  });
  expect(range?.lines && formatDiffLines(range.lines)).toBe("L12–L30");

  const cross = parsePullDiffLink(
    `https://github.com/block/buzz-app/pull/5437/changes#diff-${hash}L10-R20`,
  );
  expect(cross?.lines).toEqual({
    start: { side: "L", line: 10 },
    end: { side: "R", line: 20 },
  });
  expect(cross?.lines && formatDiffLines(cross.lines)).toBe("L10–R20");
});

it.each([
  `${base}`,
  `${base}#diff-0123abcd`,
  `${base}#diff-${hash}R0`,
  `${base}#diff-${hash}R2147483648`,
  `${base}#diff-${hash}X12`,
  `${base}#r4240253516`,
  `${base}/abcdef1..0123456#diff-${hash}`,
  `https://github.com.evil.test/block/buzz-app/pull/5437/files#diff-${hash}`,
  `https://user@github.com/block/buzz-app/pull/5437/files#diff-${hash}`,
  `http://github.com/block/buzz-app/pull/5437/files#diff-${hash}`,
  `https://github.com/block/buzz-app/pull/0/files#diff-${hash}`,
  `https://github.com/block/buzz-app/issues/5437/files#diff-${hash}`,
  "not a url",
])("rejects %s", (url) => {
  expect(parsePullDiffLink(url)).toBeUndefined();
});

it("hashes file paths with lowercase SHA-256 matching GitHub diff anchors", async () => {
  expect(await diffFileHash("README.md")).toBe(
    "b335630551682c19a781afebcf4d07bf978fb1f8ac04c6bf87428ed5106870f5",
  );
});
