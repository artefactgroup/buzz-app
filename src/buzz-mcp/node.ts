// The Buzz tools' client for a standalone server: holds the agent's key from
// its environment, as a harness agent's is given, and talks to the community's
// HTTP API directly. Reads only files under `root`.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { decode } from "nostr-tools/nip19";
import { decrypt, encrypt, getConversationKey } from "nostr-tools/nip44";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { hexToBytes } from "nostr-tools/utils";
import { CANVAS_MAX_EVENT_BYTES } from "../features/channel-templates/canvas-limits.ts";
import {
  ARTIFACT_RELAY_CONTENT_BYTES,
  artifactFrameFits,
  artifactFrameLimit,
} from "../features/relay/artifact-event-limits.ts";
import { eventsDto } from "../features/relay/events";
import {
  verifiedProfileDiscovery,
  type VerifiedProfileAuthority,
} from "../features/relay/verified-profile";
import {
  effectiveEditDto,
  effectiveEditFilter,
} from "../features/relay/effective-edit";
import { relayOrigin } from "../features/communities/destination";
import type {
  BuzzClient,
  BuzzEvent,
  Media,
  Memory,
  Template,
  Upload,
} from "./client";

/** Most memory events one read asks for: the most the relay returns for one
 * query. A read that fills it may be missing older entries. */
const MEMORY_LIMIT = 1000;

const sha256 = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest("hex");
const now = () => Math.floor(Date.now() / 1000);
/** The largest image an agent is shown inline. Claude takes 5 MiB of base64 on its
 * strictest hosts, and base64 is 4 characters per 3 bytes. */
const MEDIA_LIMIT = (5 * 1024 * 1024 * 3) / 4;
/** The largest file an agent saves: the community's largest upload, a video. */
const MEDIA_FILE_LIMIT = 500 * 1024 * 1024;
/** Images an agent can be shown. */
const SHOWN_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];

/** The relay's NIP-11 document at `relay`: its own key, as it advertises it
 * in `self` (the operator-contact `pubkey` is not one), and its
 * verified-profile authority. `author` is what relay-signed records, such as
 * channel rosters, are checked against; undefined when the document
 * advertises none. Rejects when the document cannot be read or its key is
 * unusable, so a caller can tell an outage from a relay without a key. */
async function relayInfo(relay: string) {
  const response = await fetch(httpBase(relay), {
    headers: { Accept: "application/nostr+json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`The relay answered ${response.status} for its key.`);
  }
  let nip11: unknown;
  try {
    nip11 = JSON.parse(await readBoundedText(response, NIP11_MAX_BYTES));
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new Error("The relay returned an unreadable key document.");
    throw error;
  }
  if (!nip11 || typeof nip11 !== "object" || Array.isArray(nip11))
    throw new Error("The relay returned an unreadable key document.");
  const info = nip11 as Record<string, unknown>;
  const author = info.self;
  if (
    author !== undefined &&
    author !== null &&
    !(typeof author === "string" && /^[0-9a-f]{64}$/.test(author))
  )
    throw new Error("The relay advertises an unusable key.");
  let verified: VerifiedProfileAuthority | null | "malformed";
  try {
    verified = verifiedProfileDiscovery(info);
  } catch {
    verified = "malformed";
  }
  return { author: author ?? undefined, verified };
}

/** The relay's own key from its NIP-11 document; see `relayInfo`. */
export async function relayAuthority(relay: string) {
  return (await relayInfo(relay)).author;
}

/** How long one NIP-11 read is believed: its key, or its lack of one, and
 * its verified-profile authority, or its lack of one. */
const RELAY_INFO_TTL_MS = 60_000;
/** How long a failed NIP-11 read is not retried. */
const RELAY_INFO_FAILURE_BACKOFF_MS = 15_000;

/** The relay's key and verified-profile authority, from one NIP-11 read
 * shared by both and refreshed together each minute. The first key found is
 * kept for the process, and an authority is believed only when signed by
 * that key. A relay that validly stops advertising verified profiles clears
 * the authority; a malformed advertisement keeps the last one. A failed
 * read rejects and is not retried for 15 seconds. */
export function relayAuthorityLookup(
  relay: string,
  { now = Date.now }: { now?: () => number } = {},
) {
  let pinned: string | undefined;
  let authority: VerifiedProfileAuthority | undefined;
  let readAt: number | undefined;
  let failed: { error: unknown; until: number } | undefined;
  let pending: Promise<void> | undefined;
  const refresh = async () => {
    if (readAt !== undefined && now() - readAt < RELAY_INFO_TTL_MS) return;
    if (failed && now() < failed.until) throw failed.error;
    pending ??= relayInfo(relay)
      .then((info) => {
        pinned ??= info.author;
        // A relay now claiming another key, or a malformed advertisement
        // with no earlier answer, is no answer: strict sends refuse.
        if (info.author !== undefined && info.author !== pinned)
          throw new Error("The relay now advertises a different key.");
        if (info.verified === "malformed" && !authority)
          throw new Error("The relay advertises unusable verified profiles.");
        if (info.verified !== "malformed")
          authority =
            info.verified && info.verified.pubkey === pinned
              ? info.verified
              : undefined;
        readAt = now();
        failed = undefined;
      })
      .catch((error: unknown) => {
        failed = { error, until: now() + RELAY_INFO_FAILURE_BACKOFF_MS };
        throw error;
      })
      .finally(() => {
        pending = undefined;
      });
    await pending;
  };
  return {
    async author() {
      if (!pinned) await refresh();
      return pinned;
    },
    async verifiedProfileAuthority() {
      await refresh();
      return authority;
    },
  };
}

const NIP11_MAX_BYTES = 64 * 1024;
const SEARCH_FROM_FALSE_TTL_MS = 60_000;
const SEARCH_FROM_FAILURE_BACKOFF_MS = 15_000;

async function readBoundedText(response: Response, limit: number) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    void response.body?.cancel().catch(() => {});
    throw new Error("The relay capability document is too large.");
  }
  const body = response.body;
  if (!body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > limit)
      throw new Error("The relay capability document is too large.");
    return text;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new Error("The relay capability document is too large.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Whether the relay's NIP-11 document advertises `buzz-search-from`. */
export async function relaySearchFrom(relay: string) {
  const response = await fetch(httpBase(relay), {
    headers: { Accept: "application/nostr+json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(
      `The relay answered ${response.status} for its capabilities.`,
    );
  }
  const text = await readBoundedText(response, NIP11_MAX_BYTES);
  let nip11: { supported_extensions?: unknown } | null;
  try {
    nip11 = JSON.parse(text) as { supported_extensions?: unknown } | null;
  } catch {
    throw new Error("The relay returned an unreadable capability document.");
  }
  return (
    Array.isArray(nip11?.supported_extensions) &&
    nip11.supported_extensions.includes("buzz-search-from")
  );
}

/**
 * `relaySearchFrom` with single-flight coalescing, bounded failure backoff,
 * and TTL re-check for `false` (so a long-running server picks up a relay
 * upgrade without restarting). A settled `true` is kept for the process.
 */
export function relaySearchFromLookup(
  relay: string,
  options?: Readonly<{
    now?: () => number;
    falseTtlMs?: number;
    failureBackoffMs?: number;
  }>,
) {
  const clock = options?.now ?? Date.now;
  const falseTtlMs = options?.falseTtlMs ?? SEARCH_FROM_FALSE_TTL_MS;
  const failureBackoffMs =
    options?.failureBackoffMs ?? SEARCH_FROM_FAILURE_BACKOFF_MS;
  let known: boolean | undefined;
  let falseUntil = 0;
  let failed: { error: unknown; until: number } | undefined;
  let inflight: Promise<boolean> | undefined;

  return (signal?: AbortSignal) => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (known === true) return Promise.resolve(true);
    const ts = clock();
    if (known === false && ts < falseUntil) return Promise.resolve(false);
    if (failed && ts < failed.until) {
      if (known !== undefined) return Promise.resolve(known);
      return Promise.reject(failed.error);
    }

    if (!inflight) {
      inflight = relaySearchFrom(relay)
        .then((found) => {
          failed = undefined;
          if (found) {
            known = true;
          } else {
            known = false;
            falseUntil = clock() + falseTtlMs;
          }
          return found;
        })
        .catch((error: unknown) => {
          failed = { error, until: clock() + failureBackoffMs };
          if (known !== undefined) return known;
          throw error;
        })
        .finally(() => {
          inflight = undefined;
        });
    }
    return awaitWithSignal(inflight, signal);
  };
}

const httpBase = (relay: string) =>
  relay.replace(/^ws/, "http").replace(/\/+$/, "");

export function nodeClient(
  options: Readonly<{
    relay: string;
    /** The agent's secret key, hex. */
    key: string;
    /** The owner's NIP-OA `auth` tag, as JSON. */
    auth?: string;
    /** Files outside it cannot be read. */
    root: string;
    /** Where fetched media is saved; a temporary directory by default. */
    media?: string;
  }>,
): BuzzClient {
  const secret = options.key.startsWith("nsec1")
    ? (decode(options.key as `nsec1${string}`).data as Uint8Array)
    : hexToBytes(options.key);
  const pubkey = getPublicKey(secret);
  const base = httpBase(options.relay);
  const auth = options.auth
    ? (JSON.parse(options.auth) as string[])
    : undefined;
  const owner = auth?.[1];
  const sign = (event: Template, createdAt = now()) =>
    finalizeEvent(
      {
        kind: event.kind,
        content: event.content,
        tags: event.tags.map((tag) => [...tag]),
        created_at: createdAt,
      },
      secret,
    ) as BuzzEvent;
  // NIP-98 takes standard base64; Blossom takes it URL-safe and unpadded.
  const header = (event: BuzzEvent, encoding: "base64" | "base64url") =>
    `Nostr ${Buffer.from(JSON.stringify(event)).toString(encoding)}`;

  async function request(path: string, body: string, signal?: AbortSignal) {
    return json(await send(path, body, signal));
  }

  async function json(response: Response) {
    const text = await response.text();
    if (!response.ok)
      throw new Error(`${response.status} ${text.slice(0, 300)}`.trim());
    return JSON.parse(text) as unknown;
  }

  function send(path: string, body: string, signal?: AbortSignal) {
    const url = `${base}${path}`;
    const nip98 = sign({
      kind: 27235,
      content: "",
      tags: [
        ["u", url],
        ["method", "POST"],
        ["payload", sha256(body)],
        ["nonce", randomUUID()],
      ],
    });
    return fetch(url, {
      method: "POST",
      headers: {
        authorization: header(nip98, "base64"),
        "content-type": "application/json",
        ...(options.auth ? { "x-auth-tag": options.auth } : {}),
      },
      body,
      ...(signal ? { signal } : {}),
    });
  }

  async function post(event: BuzzEvent) {
    const reply = (await request("/events", JSON.stringify(event))) as {
      accepted?: boolean;
      message?: string;
    };
    if (!reply.accepted && !reply.message?.startsWith("duplicate"))
      throw new Error(reply.message || "The community refused the event");
    return event;
  }

  let cachedArtifactLimit: { bytes: number; expiresAt: number } | undefined;
  let artifactLimitRequest: Promise<number> | undefined;
  function artifactLimit() {
    if (cachedArtifactLimit && Date.now() < cachedArtifactLimit.expiresAt)
      return Promise.resolve(cachedArtifactLimit.bytes);
    artifactLimitRequest ??= fetchArtifactLimit().finally(() => {
      artifactLimitRequest = undefined;
    });
    return artifactLimitRequest;
  }
  async function fetchArtifactLimit() {
    const response = await fetch(base, {
      headers: { Accept: "application/nostr+json" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error("The relay did not return its artifact limits.");
    }
    const info: unknown = JSON.parse(
      await readBoundedText(response, NIP11_MAX_BYTES),
    );
    const bytes = artifactFrameLimit(info);
    cachedArtifactLimit = { bytes, expiresAt: Date.now() + 60_000 };
    return bytes;
  }

  async function publishArtifact(event: BuzzEvent) {
    if (
      new TextEncoder().encode(event.content).length >
      ARTIFACT_RELAY_CONTENT_BYTES
    )
      throw new Error("The artifact event is too large to publish.");
    if (!artifactFrameFits(event, await artifactLimit()))
      throw new Error("The artifact event is too large to publish.");
    return post(event);
  }

  const conversation = () => {
    if (!owner) throw new Error("Memory needs BUZZ_AUTH_TAG");
    return getConversationKey(secret, owner);
  };

  const communityOrigin = (() => {
    try {
      return relayOrigin(options.relay);
    } catch {
      return undefined;
    }
  })();
  return {
    pubkey,
    key: pubkey,
    owner,
    ...(communityOrigin ? { communityOrigin } : {}),
    searchFromLookup: relaySearchFromLookup(options.relay),
    query: async (filters, { signal } = {}) =>
      eventsDto(await request("/query", JSON.stringify(filters), signal)),
    async effectiveEdit(id, channel) {
      return effectiveEditDto(
        await request(
          "/query",
          JSON.stringify(effectiveEditFilter(id, channel)),
        ),
        id,
        channel,
      );
    },
    async searchProfiles(query, limit) {
      const response = await send(
        "/profiles/search",
        JSON.stringify({ query, limit }),
      );
      // A community without profile name search.
      if (response.status === 404 || response.status === 405) return undefined;
      return eventsDto(await json(response));
    },
    publish(event) {
      const tags = event.tags.filter(
        (tag) => tag[0] !== "auth" && tag[0] !== "ms",
      );
      if (tags.some((tag) => tag[0] === "h"))
        tags.push(["ms", String(Date.now() % 1000)]);
      if (auth) tags.push(auth);
      const signed = sign({ ...event, tags });
      // Escaping can carry Canvas content within its limit past the frame.
      if (
        signed.kind === 40100 &&
        new TextEncoder().encode(JSON.stringify(signed)).length >
          CANVAS_MAX_EVENT_BYTES
      )
        throw new Error("The canvas event is too large to publish.");
      if (signed.kind === 45010) return publishArtifact(signed);
      return post(signed);
    },
    async upload(data, mime) {
      const hash = sha256(data);
      const blossom = sign({
        kind: 24242,
        content: "Upload file",
        tags: [
          ["t", "upload"],
          ["x", hash],
          ["expiration", String(now() + 60)],
          ["server", new URL(base).host],
        ],
      });
      const response = await fetch(`${base}/upload`, {
        method: "PUT",
        headers: {
          authorization: header(blossom, "base64url"),
          "content-type": mime,
          "x-sha-256": hash,
          ...(options.auth ? { "x-auth-tag": options.auth } : {}),
        },
        body: data as Uint8Array<ArrayBuffer>,
      });
      const text = await response.text();
      if (!response.ok)
        throw new Error(
          `Upload failed: ${response.status} ${text.slice(0, 300)}`,
        );
      return JSON.parse(text) as Upload;
    },
    async media(input) {
      // Only the community's own media, so the signature goes nowhere else.
      const prefix = `${base}/media/`;
      const name = input.trim().startsWith(prefix)
        ? input.trim().slice(prefix.length)
        : input.trim();
      if (!/^[0-9a-f]{64}(\.[a-z0-9]{1,8}|\.thumb\.(?:jpg|webp))?$/.test(name))
        throw new Error("Agents fetch only their community's media");
      const blossom = sign({
        kind: 24242,
        content: "Get media",
        tags: [
          ["t", "get"],
          ["expiration", String(now() + 60)],
          ["server", new URL(base).host],
        ],
      });
      const response = await fetch(`${base}/media/${name}`, {
        headers: {
          authorization: header(blossom, "base64url"),
          ...(options.auth ? { "x-auth-tag": options.auth } : {}),
        },
        redirect: "error",
      });
      if (!response.ok) {
        // Read a bounded part of the refusal, so no body is unbounded.
        const reader = response.body?.getReader();
        const first = reader ? await reader.read() : undefined;
        await reader?.cancel();
        const text = Buffer.from(first?.value ?? []).subarray(0, 300);
        throw new Error(`Media failed: ${response.status} ${text.toString()}`);
      }
      const type =
        response.headers
          .get("content-type")
          ?.split(";")[0]
          ?.trim()
          .toLowerCase() || "application/octet-stream";
      const shown = SHOWN_TYPES.includes(type);
      // The blob's own name, so the same media is saved once; with an
      // extension from its type when the URL gives none.
      const ext = type.split("/")[1] ?? "";
      const file =
        name.includes(".") || !/^[a-z0-9]{1,8}$/.test(ext)
          ? name
          : `${name}.${ext}`;
      const dir = options.media ?? join(tmpdir(), "buzz-agent-media");
      await mkdir(dir, { recursive: true });
      const partial = join(dir, `.${file}.${randomUUID()}`);
      const hash = createHash("sha256");
      const image: Uint8Array[] = [];
      let size = 0;
      try {
        // pipeline owns the file stream's errors (open, write, close), so a
        // full disk or denied folder becomes a tool error, not a crash.
        await pipeline(
          Readable.from(response.body ?? []),
          async function* (source: AsyncIterable<Uint8Array>) {
            for await (const chunk of source) {
              size += chunk.length;
              if (size > MEDIA_FILE_LIMIT)
                throw new Error("Media over 500 MiB cannot be saved");
              hash.update(chunk);
              if (shown && size <= MEDIA_LIMIT) image.push(chunk);
              yield chunk;
            }
          },
          createWriteStream(partial),
        );
        if (
          !/\.thumb\.(?:jpg|webp)$/.test(name) &&
          hash.digest("hex") !== name.slice(0, 64)
        )
          throw new Error("Media did not match its SHA-256");
        const path = join(dir, file);
        await rename(partial, path);
        return {
          path,
          type,
          size,
          ...(shown && size <= MEDIA_LIMIT
            ? { data: Buffer.concat(image).toString("base64") }
            : {}),
        } satisfies Media;
      } catch (error) {
        await rm(partial, { force: true });
        throw error;
      }
    },
    async read(path) {
      const full = await realpath(resolve(options.root, path));
      const inside = relative(await realpath(options.root), full);
      if (inside.startsWith("..") || isAbsolute(inside))
        throw new Error(`${path} is outside ${options.root}`);
      return new Uint8Array(await readFile(full));
    },
    async memories(slug, strong) {
      const key = conversation();
      const events = eventsDto(
        await request(
          "/query",
          JSON.stringify([
            {
              kinds: [30174],
              authors: [pubkey],
              "#p": [owner],
              ...(slug ? { "#d": [memoryAddress(key, slug)] } : {}),
              ...(strong ? { consistency: "strong" } : {}),
              limit: MEMORY_LIMIT,
            },
          ]),
        ),
      );
      const heads = new Map<string, BuzzEvent>();
      for (const event of events) {
        const d = event.tags.find((tag) => tag[0] === "d")?.[1];
        if (!d) continue;
        const head = heads.get(d);
        if (
          !head ||
          head.created_at < event.created_at ||
          (head.created_at === event.created_at && event.id < head.id)
        )
          heads.set(d, event);
      }
      const entries: Memory[] = [];
      const deleted: { slug: string; createdAt: number }[] = [];
      for (const event of heads.values()) {
        try {
          const entry = JSON.parse(decrypt(event.content, key));
          const body = entry.slug === "core" ? entry.profile : entry.value;
          if (typeof entry.slug !== "string") continue;
          if (typeof body === "string")
            entries.push({
              slug: entry.slug,
              body,
              createdAt: event.created_at,
            });
          // A write that recreates a deleted slug must follow its tombstone.
          else if (body === null && entry.slug !== "core")
            deleted.push({ slug: entry.slug, createdAt: event.created_at });
        } catch {}
      }
      return {
        entries: entries.sort((a, b) => a.slug.localeCompare(b.slug)),
        ...(deleted.length ? { deleted } : {}),
        partial: events.length >= MEMORY_LIMIT,
      };
    },
    async remember(slug, body, after) {
      const key = conversation();
      const d = memoryAddress(key, slug);
      const plaintext = JSON.stringify(
        slug === "core" ? { slug, profile: body } : { slug, value: body },
      );
      await post(
        sign(
          {
            kind: 30174,
            content: encrypt(plaintext, key),
            tags: [
              ["d", d],
              ["p", owner as string],
            ],
          },
          Math.max(now(), after + 1),
        ),
      );
    },
  };
}

/** The `d` tag of memory `slug`, an HMAC under the conversation key. */
function memoryAddress(key: Uint8Array, slug: string) {
  return createHmac("sha256", key)
    .update(`agent-memory/v1/d-tag\0${slug}`)
    .digest("hex");
}
