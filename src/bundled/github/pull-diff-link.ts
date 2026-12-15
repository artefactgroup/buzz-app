import type { GitHubReference } from "./references";

export type DiffSide = "L" | "R";
export type DiffLine = Readonly<{ side: DiffSide; line: number }>;
export type DiffLines = Readonly<{ start: DiffLine; end: DiffLine }>;

/** A link to a file (and optionally lines) in a pull request's Files changed tab. */
export type PullDiffLink = Readonly<{
  reference: GitHubReference;
  /** Lowercase 64-hex SHA-256 of the file path in the diff. */
  fileHash: string;
  lines?: DiffLines | undefined;
}>;

const MAX_INT32 = 0x7fffffff;
const DIFF_HASH = /^#diff-([0-9a-f]{64})(?:([LR])(\d+)(?:-([LR])(\d+))?)?$/i;

function validLine(value: string): number | undefined {
  const line = Number(value);
  return line >= 1 && line <= MAX_INT32 ? line : undefined;
}

/** Parses `https://github.com/<owner>/<repo>/pull/<n>/(files|changes)#diff-<sha256>([LR]<n>(-[LR]<n>)?)?`. */
export function parsePullDiffLink(value: string): PullDiffLink | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "github.com" ||
    url.port ||
    url.username ||
    url.password
  )
    return;
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 5) return;
  const [owner, repo, surface, number, tab] = parts;
  if (
    !owner ||
    !repo ||
    !/^[\w.-]+$/.test(owner) ||
    !/^[\w.-]+$/.test(repo) ||
    surface !== "pull" ||
    (tab !== "files" && tab !== "changes") ||
    !number ||
    !/^[1-9]\d*$/.test(number) ||
    Number(number) > MAX_INT32
  )
    return;
  const match = DIFF_HASH.exec(url.hash);
  if (!match) return;
  const fileHash = (match[1] as string).toLowerCase();
  let lines: DiffLines | undefined;
  if (match[2] && match[3]) {
    const startLine = validLine(match[3]);
    if (!startLine) return;
    const startSide = match[2].toUpperCase() as DiffSide;
    if (match[4] && match[5]) {
      const endLine = validLine(match[5]);
      if (!endLine) return;
      const endSide = match[4].toUpperCase() as DiffSide;
      lines =
        startSide === endSide && startLine > endLine
          ? {
              start: { side: startSide, line: endLine },
              end: { side: endSide, line: startLine },
            }
          : {
              start: { side: startSide, line: startLine },
              end: { side: endSide, line: endLine },
            };
    } else {
      const point = { side: startSide, line: startLine };
      lines = { start: point, end: point };
    }
  }
  const repository = `${owner}/${repo}`;
  return {
    reference: {
      url: `https://github.com/${repository}/pull/${number}`,
      repository,
      kind: "pull",
      label: `#${number}`,
    },
    fileHash,
    ...(lines && { lines }),
  };
}

/** GitHub's `#diff-<sha256>` file identifier: lowercase SHA-256 of the UTF-8 file path. */
export async function diffFileHash(path: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(path),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Short label for a diff line range, e.g. `R12` or `R12–R30`. */
export function formatDiffLines({ start, end }: DiffLines): string {
  const a = `${start.side}${start.line}`;
  const b = `${end.side}${end.line}`;
  return a === b ? a : `${a}–${b}`;
}
