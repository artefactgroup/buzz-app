// Code that GitHub file links point at: a file at a ref, optionally some of
// its lines. Read with the person's `gh` sign-in where there is one, else
// from the public API.
import { ReadError, transientStatus } from "../../features/relay/errors";
import { GitHubRateLimited } from "./data";
import { GhUnavailable, GitHubError, type GitHubCli } from "./gh";
import { readable } from "./object";

export type Lines = Readonly<{ start: number; end: number }>;
/** A `/blob/` link: a file at a ref, and maybe some of its lines. */
export type CodeLink = Readonly<{
  repository: string;
  /** The ref and path after `/blob/`: a ref can hold slashes too. */
  segments: readonly string[];
  lines?: Lines | undefined;
}>;
export type Code = Readonly<{ ref: string; path: string; text: string }>;

/** A ref that is a commit rather than a branch or tag. */
export const isCommit = (ref: string) => /^[0-9a-f]{7,40}$/i.test(ref);

/** Past this a file shows only a link to GitHub. */
export const MAX_BYTES = 256 * 1024;
/** GitHub numbers lines with 32-bit integers too. */
const MAX_LINE = 0x7fffffff;

const anchor = /^#L(\d+)(?:C\d+)?(?:-L(\d+)(?:C\d+)?)?$/;

function lineRange(start: string, end = start): Lines | undefined {
  const [a, b] = [Number(start), Number(end)];
  if (!(a >= 1 && b >= 1 && a <= MAX_LINE && b <= MAX_LINE)) return;
  return { start: Math.min(a, b), end: Math.max(a, b) };
}

/** Exact host parsing, as for GitHub references: a lookalike domain or
 * credentials never become a card. */
export function parseCodeLink(value: string): CodeLink | undefined {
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
  let parts: string[];
  try {
    parts = url.pathname
      .split("/")
      .flatMap((part) => decodeURIComponent(part).split("/"))
      .filter(Boolean);
  } catch {
    return;
  }
  // A dot segment, as an encoded one survives parsing, would read some other
  // API path.
  if (parts.some((part) => part === "." || part === "..")) return;
  const [owner, repo, surface, ...rest] = parts;
  if (!owner || !repo || !/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo))
    return;
  const repository = `${owner}/${repo}`;
  if (surface !== "blob" || rest.length < 2) return;
  if (!url.hash) return { repository, segments: rest };
  const match = anchor.exec(url.hash);
  const lines = match && lineRange(match[1] as string, match[2]);
  return lines ? { repository, segments: rest, lines } : undefined;
}

/** Maximum ref segments to try when splitting a `/blob/<ref>/<path>` URL. */
const MAX_REF_SEGMENTS = 20;
/** The public API costs a request per split, so it tries fewer. */
const PUBLIC_REF_SEGMENTS = 3;

/** Where a blob link's ref might end. Git refs can't nest (`a` and `a/b`
 * never both exist), so at most one split names a file. */
function candidates(segments: readonly string[]) {
  return segments
    .slice(0, Math.min(segments.length - 1, MAX_REF_SEGMENTS))
    .map((_, index) => ({
      ref: segments.slice(0, index + 1).join("/"),
      path: segments.slice(index + 1).join("/"),
    }));
}

type Blob = { byteSize: number; isBinary: boolean | null; text: string | null };
const blobFields = "... on Blob { byteSize isBinary text }";

/** A file that exists, but can't be previewed as text (binary or too large). */
export class CodeUnpreviewable extends Error {}

/** A body's bytes, refused once they pass MAX_BYTES, whatever its headers
 * say. */
async function cappedBytes(response: Response) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  for (;;) {
    const chunk = await reader?.read();
    if (!chunk || chunk.done) break;
    size += chunk.value.byteLength;
    if (size > MAX_BYTES) {
      void reader?.cancel();
      throw new CodeUnpreviewable("This file is too large to show here.");
    }
    chunks.push(chunk.value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/** No public file at any of a link's ref and path splits. */
class PublicMissing extends Error {}

function blobText(blob: Blob) {
  if (blob.byteSize > MAX_BYTES)
    throw new CodeUnpreviewable("This file is too large to show here.");
  if (blob.isBinary || blob.text === null)
    throw new CodeUnpreviewable(
      "This is a binary file, so it can’t be shown here.",
    );
  return blob.text;
}

async function readBlobSignedIn(
  gh: GitHubCli,
  link: CodeLink,
  signal: AbortSignal,
): Promise<Code> {
  const [owner, name] = link.repository.split("/");
  const options = candidates(link.segments);
  const data = await gh<{ repository: Record<string, Blob | null> | null }>(
    `query($owner:String!,$name:String!,${options.map((_, i) => `$e${i}:String!`).join(",")}){repository(owner:$owner,name:$name){${options
      .map((_, i) => `f${i}:object(expression:$e${i}){${blobFields}}`)
      .join(" ")}}}`,
    Object.fromEntries([
      ["owner", owner],
      ["name", name],
      ...options.map(({ ref, path }, i) => [`e${i}`, `${ref}:${path}`]),
    ]),
    signal,
  );
  // A tree matches the Blob fragment as `{}`, so look for a Blob's field.
  const index = options.findIndex(
    (_, i) => typeof data.repository?.[`f${i}`]?.byteSize === "number",
  );
  const blob = data.repository?.[`f${index}`];
  if (!blob) throw new GitHubError("Not found", "NOT_FOUND");
  const { ref, path } = options[index] as { ref: string; path: string };
  return { ref, path, text: blobText(blob) };
}

async function readBlobPublic(
  link: CodeLink,
  signal: AbortSignal,
): Promise<Code> {
  for (const { ref, path } of candidates(link.segments).slice(
    0,
    PUBLIC_REF_SEGMENTS,
  )) {
    const response = await fetch(
      `https://api.github.com/repos/${link.repository}/contents/${path
        .split("/")
        .map(encodeURIComponent)
        .join("/")}?ref=${encodeURIComponent(ref)}`,
      {
        signal,
        headers: { Accept: "application/vnd.github.raw+json" },
        credentials: "omit",
      },
    );
    if (response.status === 404) continue;
    if (
      response.status === 429 ||
      (response.status === 403 &&
        response.headers.get("x-ratelimit-remaining") === "0")
    )
      throw new GitHubRateLimited(
        Number(response.headers.get("x-ratelimit-reset")) * 1000 ||
          Date.now() + 60 * 60_000,
      );
    if (!response.ok) {
      const message = `GitHub couldn’t load this file (${response.status}).`;
      throw transientStatus(response.status)
        ? new ReadError("unavailable", message, response.status)
        : new Error(message);
    }
    const bytes = await cappedBytes(response);
    return {
      ref,
      path,
      text: blobText({
        byteSize: bytes.byteLength,
        isBinary: bytes.includes(0),
        text: new TextDecoder().decode(bytes),
      }),
    };
  }
  throw new PublicMissing(
    "This is private or unavailable. Sign in to the gh CLI to see private repositories, or open it on GitHub.",
  );
}

async function readCode(
  link: CodeLink,
  gh: GitHubCli | undefined,
  signal: AbortSignal,
  checkPublicLimit: () => void,
): Promise<Code> {
  try {
    if (gh) return await readBlobSignedIn(gh, link, signal);
  } catch (error) {
    if (!(error instanceof GhUnavailable)) throw readable(error);
  }
  checkPublicLimit();
  return readBlobPublic(link, signal);
}

/** How many files the reader keeps, so scrolling past a link again does
 * not read it again. */
const HELD = 32;
/** How long a file is kept before it is read again, as a branch may move. */
export const CODE_KEEP_MS = 5 * 60_000;
/** How long a failure is kept, so a dead link is not read on every remount;
 * a public rate limit is kept until it resets. */
export const CODE_FAILURE_KEEP_MS = 60_000;

export type CodeReader = Readonly<{
  read(link: CodeLink): Promise<Code>;
}>;

export function createCodeReader(gh: GitHubCli | undefined): CodeReader {
  const held = new Map<string, { read: Promise<Code>; until: number }>();
  // A public rate limit holds every public read, not only the one that hit it.
  let limited: GitHubRateLimited | undefined;
  const readHeld = (link: CodeLink, signal: AbortSignal) =>
    readCode(link, gh, signal, () => {
      if (limited && Date.now() < limited.resetAt) throw limited;
    });
  const key = (link: CodeLink) =>
    `${link.repository}/blob/${link.segments.join("/")}`;
  return {
    read(link) {
      const id = key(link);
      const found = held.get(id);
      if (found && Date.now() < found.until) return found.read;
      held.delete(id);
      const read = readHeld(link, AbortSignal.timeout(30_000));
      const entry = { read, until: Infinity };
      held.set(id, entry);
      read.then(
        () => {
          entry.until = Date.now() + CODE_KEEP_MS;
        },
        (failure: unknown) => {
          if (failure instanceof GitHubRateLimited) limited = failure;
          entry.until = Math.max(
            // A missing public file cost a request per split, so it waits
            // as long as a found one.
            Date.now() +
              (failure instanceof PublicMissing
                ? CODE_KEEP_MS
                : CODE_FAILURE_KEEP_MS),
            failure instanceof GitHubRateLimited ? failure.resetAt : 0,
          );
        },
      );
      // The oldest finished entry goes; a running read stays, so it is not
      // started again.
      if (held.size > HELD)
        for (const [old, { until }] of held)
          if (until !== Infinity) {
            held.delete(old);
            break;
          }
      return read;
    },
  };
}
