import type { Context } from "@deepseek-ai/cordis";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { type AuditTier, categories, type Listing } from "./catalog";

// Plugins a member keeps in a git repository on this community's relay. The relay's
// signed repository announcements are the list, so nothing extra has to be published.

type RelayEvent = Readonly<{
  id?: string;
  pubkey: string;
  kind: number;
  created_at: number;
  tags: readonly (readonly string[])[];
}>;
type GitSnapshot = Readonly<{
  head: string | null;
  branch?: string | null;
  files: readonly Readonly<{ path: string; size?: number }>[];
  readme: string | null;
  file: Readonly<{ content: string | null }> | null;
}>;
type Session = Readonly<{
  channels?: Readonly<{
    list(): Readonly<{
      channels: readonly Readonly<{
        id: string;
        viewerMembership?: Readonly<{ joined: boolean }>;
      }>[];
    }>;
    subscribeList(listener: () => void): () => void;
  }>;
  read(filters: readonly object[]): Promise<readonly RelayEvent[]>;
  projectGit?: Readonly<{
    read(
      input: { owner: string; dtag: string; commit?: string; path?: string },
      signal: AbortSignal,
    ): Promise<GitSnapshot>;
  }>;
  profiles?: Readonly<{
    snapshot(): Readonly<{
      get(pubkey: string): { name?: string } | undefined;
    }>;
  }>;
}>;
type Relay = Readonly<{
  snapshot(): Readonly<{
    status: string;
    scope?: string;
    origin?: string;
    viewer?: string;
    session?: Session;
  }>;
  subscribe?(listener: () => void): () => void;
}>;

/** Read through `reflect` so a Buzz without the service still runs the marketplace. */
export function relayOf(ctx: Context): Relay | undefined {
  return (
    ctx as unknown as { reflect?: { get?(name: string): unknown } }
  ).reflect?.get?.("relay") as Relay | undefined;
}

/** Names the connected community and person once this Buzz can read its repositories; empty until then. */
export function connection(relay: Relay | undefined): string {
  const snapshot = relay?.snapshot();
  return snapshot?.status === "ready" && snapshot.session?.projectGit
    ? (snapshot.scope ?? "ready")
    : "";
}

const accessKeys = new WeakMap<object, string>();
/** Names what this person can read here: the community, and the channels whose repositories follow them. Empty until repositories are readable. */
export function accessKey(relay: Relay | undefined): string {
  const scope = connection(relay);
  if (!scope) return "";
  const list = relay?.snapshot().session?.channels?.list();
  if (!list) return scope;
  let ids = accessKeys.get(list);
  if (ids === undefined) {
    ids = list.channels
      .filter((channel) => channel.viewerMembership?.joined !== false)
      .map((channel) => channel.id)
      .sort()
      .join(",");
    accessKeys.set(list, ids);
  }
  return `${scope}\n${ids}`;
}

/** Fires when the connection, or the channels of the session it currently holds, change. */
export function subscribeAccess(
  relay: Relay | undefined,
  listener: () => void,
): () => void {
  let detach = () => {};
  const attach = () => {
    detach();
    detach =
      relay?.snapshot().session?.channels?.subscribeList(listener) ??
      (() => {});
  };
  attach();
  const stop = relay?.subscribe?.(() => {
    attach();
    listener();
  });
  return () => {
    detach();
    stop?.();
  };
}

export const SHARE_PROMPT =
  "Share my Buzz plugin with this channel. Push the folder that holds its built manifest.json and plugin.js to this channel's git repository, creating the repository if there is none, then tell me its name.";

const ANNOUNCEMENT = 30617;
const MAX_REPOSITORIES = 40;
// So one member announcing many repositories can't crowd everyone else out.
const MAX_REPOSITORIES_PER_OWNER = 5;
const MAX_PLUGINS_PER_REPOSITORY = 8;
const MAX_MANIFEST_BYTES = 256 * 1024;
// The host runs two Git reads at a time, each with its own fetch and a deadline.
const CONCURRENT_READS = 2;
// Reserved first: a tree and the first manifest of every repository. What is left goes to further folders.
const MAX_READS_PER_REFRESH = MAX_REPOSITORIES * 2;
const MAX_CACHED_MANIFESTS = 200;
const manifests = new WeakMap<object, Map<string, string>>();

// Everything below comes from whoever announced the repository, and ends up in an install address.
const OWNER = /^[0-9a-f]{64}$/;
const DTAG = /^[A-Za-z0-9._-]{1,64}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,100}$/;
const SEGMENT = /^[A-Za-z0-9._@+-]{1,100}$/;
const ORIGIN = /^https:\/\/[a-z0-9.-]+(:\d+)?$/;
const safePath = (path: string) =>
  path
    .split("/")
    .every(
      (segment) => SEGMENT.test(segment) && segment !== "." && segment !== "..",
    );
const safeBranch = (branch: string) =>
  BRANCH.test(branch) &&
  !branch.includes("..") &&
  !branch.startsWith("/") &&
  !branch.endsWith("/");

/** The https origin repositories are served from, or null for a community that isn't on TLS. */
export function gitOrigin(origin: string): string | null {
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:" && url.protocol !== "wss:") return null;
    if (
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      return null;
    return `https://${url.host}`;
  } catch {
    return null;
  }
}

const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
/** A member's key in the form people compare, since a display name is anyone's to pick. */
export function npub(hex: string): string {
  const words: number[] = [];
  let bits = 0;
  let value = 0;
  for (let index = 0; index < hex.length; index += 2) {
    value = (value << 8) | Number.parseInt(hex.slice(index, index + 2), 16);
    bits += 8;
    for (; bits >= 5; bits -= 5) words.push((value >> (bits - 5)) & 31);
  }
  if (bits) words.push((value << (5 - bits)) & 31);
  const prefix = [
    ...[..."npub"].map((char) => char.charCodeAt(0) >> 5),
    0,
    ...[..."npub"].map((char) => char.charCodeAt(0) & 31),
  ];
  let check = 1;
  for (const word of [...prefix, ...words, 0, 0, 0, 0, 0, 0]) {
    const top = check >> 25;
    check = ((check & 0x1ffffff) << 5) ^ word;
    [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].forEach(
      (generator, bit) => {
        if ((top >> bit) & 1) check ^= generator;
      },
    );
  }
  check ^= 1;
  const checksum = [0, 1, 2, 3, 4, 5].map(
    (index) => (check >> (5 * (5 - index))) & 31,
  );
  return `npub1${[...words, ...checksum].map((word) => BECH32[word]).join("")}`;
}
export const shortKey = (key: string) => `${key.slice(0, 10)}…${key.slice(-4)}`;

async function pooled<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index] as T);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const tag = (event: RelayEvent, name: string) =>
  event.tags.find((entry) => entry[0] === name)?.[1];

function entry(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (!record(value)) return null;
  const program =
    typeof value.program === "string"
      ? value.program
      : typeof value.id === "string"
        ? value.id
        : null;
  if (!program) return null;
  return [
    program,
    ...(Array.isArray(value.args)
      ? value.args.filter((arg) => typeof arg === "string")
      : []),
  ].join(" ");
}
const declared = (value: unknown) =>
  Array.isArray(value)
    ? value.length > 0
    : record(value)
      ? Object.keys(value).length > 0
      : Boolean(value);
const list = (value: unknown) =>
  Array.isArray(value)
    ? value.map(entry).filter((item): item is string => item !== null)
    : [];

const KNOWN_GRANTS = new Set([
  "networkOrigins",
  "secrets",
  "processes",
  "commands",
  "files",
  "mcp",
  "agentHooks",
  "agentExecution",
  "agentPromptSections",
  "federatedIdentity",
  "managedFiles",
  "publicImages",
  "publicPages",
  "deviceSettingWrites",
  "agentInstructionReads",
  "webhookGateway",
]);
// Author-written text ends up in markdown the page renders, so only plain name characters survive.
const plain = (value: string) =>
  value.replace(/[^A-Za-z0-9._:/-]/g, "?").slice(0, 80);
const names = (value: unknown) =>
  Array.isArray(value)
    ? value.map((item) => (typeof item === "string" ? plain(item) : "?"))
    : declared(value)
      ? ["?"]
      : [];

// The same normalization and tiers the indexer gives a public listing, plus every other grant the
// install review shows, so a listing never reads as less access than it asks for. An origin this can't
// show as written, such as http:// or a wildcard, makes the whole listing unlistable.
function hostOf(raw: unknown): Listing["host"] | null {
  const host = record(raw) ? raw : {};
  const origins = host.networkOrigins === undefined ? [] : host.networkOrigins;
  if (
    !Array.isArray(origins) ||
    !origins.every(
      (origin) => typeof origin === "string" && ORIGIN.test(origin),
    )
  )
    return null;
  const federated = record(host.federatedIdentity)
    ? host.federatedIdentity
    : undefined;
  const other = [
    ...(declared(host.secrets)
      ? ["Use saved credentials for network requests"]
      : []),
    ...names(host.agentExecution).map(
      (harness) => `Run ${harness} agents on another host`,
    ),
    ...names(host.agentPromptSections).map(
      (section) => `Replace agent instructions: ${section}`,
    ),
    ...(declared(host.federatedIdentity)
      ? [
          `Call ${plain(typeof federated?.authority === "string" ? federated.authority : "?")} with your community session`,
        ]
      : []),
    ...(host.managedFiles ? ["Save temporary files"] : []),
    ...(host.publicImages ? ["Load images from any public website"] : []),
    ...(host.publicPages ? ["Read link previews from any public website"] : []),
    ...(host.deviceSettingWrites
      ? ["Change Buzz settings on this device"]
      : []),
    ...(host.webhookGateway
      ? ["Create, list and delete your webhooks in a community"]
      : []),
    ...(host.agentInstructionReads
      ? ["Read your agents' instructions and memory"]
      : []),
    ...Object.keys(host)
      .filter((key) => !KNOWN_GRANTS.has(key) && declared(host[key]))
      .map((key) => `Unrecognized access: ${plain(key)}`),
  ];
  return {
    networkOrigins: origins as string[],
    processes: list(host.processes),
    commands: list(host.commands),
    files: declared(host.files),
    mcp: declared(host.mcp),
    agentHooks: declared(host.agentHooks),
    ...(other.length ? { other } : {}),
  };
}
const tierOf = (host: Listing["host"]): AuditTier =>
  host.processes?.length ||
  host.commands?.length ||
  host.files ||
  host.mcp ||
  host.agentHooks ||
  host.other?.length
    ? "high"
    : host.networkOrigins?.length
      ? "medium"
      : "low";

/** Folders, `""` for the root, that hold a built plugin. */
export function pluginFolders(
  files: readonly Readonly<{ path: string; size?: number }>[],
): string[] {
  const paths = new Set(files.map((file) => file.path));
  return files
    .filter(
      (file) =>
        (file.path === "manifest.json" ||
          file.path.endsWith("/manifest.json")) &&
        (file.size ?? 0) <= MAX_MANIFEST_BYTES,
    )
    .map((file) =>
      file.path.slice(0, -"manifest.json".length).replace(/\/$/, ""),
    )
    .filter((folder, index, all) => all.indexOf(folder) === index)
    .filter((folder) => folder === "" || safePath(folder))
    .filter(
      (folder) =>
        !folder.split("/").includes("node_modules") &&
        paths.has(folder ? `${folder}/plugin.js` : "plugin.js"),
    )
    .sort()
    .slice(0, MAX_PLUGINS_PER_REPOSITORY);
}

/** Hashes the whole key, so no two folders or repositories share a route. */
export function listingSlug(owner: string, dtag: string, folder: string) {
  return `shared-${bytesToHex(sha256(utf8ToBytes(JSON.stringify([owner, dtag, folder]))))}`;
}

const legacySlug = (owner: string, dtag: string, folder: string) =>
  `shared-${owner.slice(0, 16)}-${`${dtag}${folder ? `--${folder}` : ""}`.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`.slice(
    0,
    120,
  );

const repositoryParts = (listing: Listing) => {
  const match = /\/git\/([0-9a-f]{64})\/([^/]+)$/.exec(
    listing.source.repository,
  );
  return match?.[1] && match[2] ? { owner: match[1], dtag: match[2] } : null;
};

/** The route links used before routes were derived from the whole key. */
export function legacySlugOf(listing: Listing): string | null {
  const repository = repositoryParts(listing);
  return repository
    ? legacySlug(repository.owner, repository.dtag, listing.source.path ?? "")
    : null;
}

/** Names the repository a listing came from, as `owner/dtag`. */
export function repositoryOf(listing: Listing): string | null {
  const repository = repositoryParts(listing);
  return repository ? `${repository.owner}/${repository.dtag}` : null;
}

export function communityListing(input: {
  origin: string;
  owner: string;
  dtag: string;
  folder: string;
  branch: string;
  commit: string;
  manifest: string;
  readme: string | null;
  member: string;
  updatedAt: number;
}): Listing | null {
  if (
    !ORIGIN.test(input.origin) ||
    !OWNER.test(input.owner) ||
    !DTAG.test(input.dtag) ||
    !COMMIT.test(input.commit)
  )
    return null;
  if (
    !safeBranch(input.branch) ||
    (input.folder && !safePath(input.folder)) ||
    input.manifest.length > MAX_MANIFEST_BYTES
  )
    return null;
  let raw: unknown;
  try {
    raw = JSON.parse(input.manifest);
  } catch {
    return null;
  }
  if (
    !record(raw) ||
    typeof raw.id !== "string" ||
    !/^[a-z][a-z0-9.-]{0,79}$/.test(raw.id)
  )
    return null;
  const discovery = record(raw.discovery) ? raw.discovery : {};
  const host = hostOf(raw.host);
  if (!host) return null;
  const repository = `${input.origin}/git/${input.owner}/${input.dtag}`;
  const key = `${repository.replace(/^https:\/\//, "")}${input.folder ? `/${input.folder}` : ""}`;
  return {
    key,
    slug: listingSlug(input.owner, input.dtag, input.folder),
    id: raw.id,
    name:
      typeof raw.name === "string" && raw.name.trim()
        ? raw.name.trim()
        : raw.id,
    tagline:
      typeof raw.description === "string"
        ? raw.description.trim().slice(0, 100)
        : "",
    ...(input.readme ? { description: input.readme.slice(0, 4000) } : {}),
    category:
      typeof discovery.category === "string" &&
      Object.hasOwn(categories, discovery.category)
        ? discovery.category
        : "productivity",
    tags: Array.isArray(discovery.tags)
      ? discovery.tags
          .filter(
            (item): item is string =>
              typeof item === "string" && item.length > 0,
          )
          .slice(0, 8)
      : [],
    author: { member: input.member, npub: npub(input.owner) },
    official: false,
    source: {
      repository,
      ref: input.branch,
      commit: input.commit,
      ...(input.folder ? { path: input.folder } : {}),
    },
    host,
    audit: { tier: tierOf(host), flags: [], cleared: false },
    updatedAt: new Date(input.updatedAt * 1000).toISOString(),
  };
}

const deletes = (
  deletion: RelayEvent,
  announcement: RelayEvent,
  address: string,
) =>
  deletion.kind === 5 &&
  deletion.pubkey === announcement.pubkey &&
  deletion.created_at >= announcement.created_at &&
  deletion.tags.some(
    ([name, value]) =>
      (name === "a" && value === address) ||
      (name === "e" && !!announcement.id && value === announcement.id),
  );

/** The newest announcement of each repository that hasn't been deleted, by `owner/dtag`. */
async function announcements(session: Session) {
  const announced = await session.read([{ kinds: [ANNOUNCEMENT], limit: 200 }]);
  const newest = new Map<string, RelayEvent>();
  for (const event of announced) {
    const dtag = tag(event, "d");
    if (
      event.kind !== ANNOUNCEMENT ||
      !OWNER.test(event.pubkey) ||
      !dtag ||
      !DTAG.test(dtag)
    )
      continue;
    const id = `${event.pubkey}/${dtag}`;
    if ((newest.get(id)?.created_at ?? -1) < event.created_at)
      newest.set(id, event);
  }
  if (!newest.size) return newest;
  const heads = [...newest.values()];
  const deletions = await session.read([
    {
      kinds: [5],
      authors: [...new Set(heads.map((event) => event.pubkey))],
      "#a": heads.map(
        (event) => `${event.kind}:${event.pubkey}:${tag(event, "d")}`,
      ),
      limit: 500,
    },
    {
      kinds: [5],
      authors: [...new Set(heads.map((event) => event.pubkey))],
      "#e": heads.flatMap((event) => (event.id ? [event.id] : [])),
      limit: 500,
    },
  ]);
  for (const [id, event] of newest) {
    const address = `${event.kind}:${event.pubkey}:${tag(event, "d")}`;
    if (deletions.some((deletion) => deletes(deletion, event, address)))
      newest.delete(id);
  }
  return newest;
}

const fingerprint = (event: RelayEvent) =>
  JSON.stringify([event.created_at, event.tags]);

/** What each live repository announcement says now, by `owner/dtag`; null when it can't be read. */
export async function repositoryHeads(
  ctx: Context,
): Promise<ReadonlyMap<string, string> | null> {
  const { status, session } = relayOf(ctx)?.snapshot() ?? {
    status: "disconnected",
  };
  if (status !== "ready" || !session) return null;
  try {
    return new Map(
      [...(await announcements(session))].map(([id, event]) => [
        id,
        fingerprint(event),
      ]),
    );
  } catch {
    return null;
  }
}

/**
 * Built plugins in the repositories this person can read here; empty when this Buzz can't read them.
 * `heard` gets what the announcements said when they were read, before anything else is.
 */
export async function loadCommunity(
  ctx: Context,
  signal: AbortSignal,
  heard?: (heads: ReadonlyMap<string, string>) => void,
): Promise<Listing[]> {
  const {
    status,
    origin: community,
    viewer,
    session,
  } = relayOf(ctx)?.snapshot() ?? { status: "disconnected" };
  const git = session?.projectGit;
  const origin = community ? gitOrigin(community) : null;
  if (status !== "ready" || !origin || !session || !git) return [];
  const newest = await announcements(session);
  heard?.(new Map([...newest].map(([id, event]) => [id, fingerprint(event)])));
  const perOwner = new Map<string, number>();
  const repositories = [...newest.values()]
    // Your own first, then the newest.
    .sort(
      (a, b) =>
        Number(b.pubkey === viewer) - Number(a.pubkey === viewer) ||
        b.created_at - a.created_at,
    )
    .filter((event) => {
      const count = perOwner.get(event.pubkey) ?? 0;
      perOwner.set(event.pubkey, count + 1);
      return count < MAX_REPOSITORIES_PER_OWNER;
    })
    .slice(0, MAX_REPOSITORIES);
  const profiles = session.profiles?.snapshot();
  let reads = MAX_READS_PER_REFRESH;
  const read = (input: { owner: string; dtag: string; path?: string }) => {
    if (reads-- <= 0) throw new Error("Read limit reached");
    return git.read(input, signal);
  };
  const known = manifests.get(git) ?? new Map<string, string>();
  manifests.set(git, known);
  type Shelf = {
    event: (typeof repositories)[number];
    owner: string;
    dtag: string;
    commit: string;
    branch: string;
    readme: string | null;
    folders: string[];
    listings: Listing[];
  };
  const list = async (shelf: Shelf, folder: string) => {
    const { owner, dtag, commit } = shelf;
    const path = folder ? `${folder}/manifest.json` : "manifest.json";
    const cacheKey = `${owner}/${dtag}/${commit}/${path}`;
    let manifest = known.get(cacheKey);
    if (!manifest) {
      // A read at a commit also builds that commit's full diff, which can exceed the
      // response budget; a read at HEAD is one bounded file, accepted only if HEAD hasn't moved.
      const file = await read({ owner, dtag, path });
      manifest = (file.head === commit && file.file?.content) || undefined;
      if (manifest && manifest.length <= MAX_MANIFEST_BYTES) {
        if (known.size >= MAX_CACHED_MANIFESTS)
          known.delete(known.keys().next().value as string);
        known.set(cacheKey, manifest);
      }
    }
    if (!manifest) return;
    const listing = communityListing({
      origin,
      owner,
      dtag,
      folder,
      branch: shelf.branch,
      commit,
      manifest,
      // A plugin in a folder never borrows the repository's README.
      readme: folder ? null : shelf.readme,
      member:
        owner === viewer
          ? "you"
          : profiles?.get(owner)?.name || "Unnamed member",
      updatedAt: shelf.event.created_at,
    });
    if (listing) shelf.listings.push(listing);
  };
  // One unreadable repository must not hide the rest, nor what was already read from it.
  const first = await pooled(
    repositories,
    CONCURRENT_READS,
    async (event): Promise<Shelf | null> => {
      const owner = event.pubkey;
      const dtag = tag(event, "d");
      if (!dtag) return null;
      try {
        const tree = await read({ owner, dtag });
        const commit = tree.head;
        const branch = tree.branch;
        if (!commit || !branch) return null;
        const shelf: Shelf = {
          event,
          owner,
          dtag,
          commit,
          branch,
          readme: tree.readme,
          folders: pluginFolders(tree.files),
          listings: [],
        };
        if (shelf.folders[0] !== undefined)
          await list(shelf, shelf.folders[0]).catch(() => {});
        return shelf;
      } catch {
        return null;
      }
    },
  );
  const shelves = first.filter((shelf): shelf is Shelf => !!shelf);
  await pooled(shelves, CONCURRENT_READS, async (shelf) => {
    try {
      for (const folder of shelf.folders.slice(1)) await list(shelf, folder);
    } catch {
      // Keeps what was read; the budget ran out or the repository stopped answering.
    }
  });
  const found = shelves.flatMap((shelf) => shelf.listings);
  const slugs = new Set<string>();
  return found.filter((listing) => {
    if (slugs.has(listing.slug)) return false;
    slugs.add(listing.slug);
    return true;
  });
}
