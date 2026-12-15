// @vitest-environment jsdom
// biome-ignore-all lint/style/noNonNullAssertion: Tests assert on fixtures they know exist.
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import demoFixture from "./fixtures/index.demo.json";
import { accessSummary, INDEX_URL } from "./catalog";
import {
  communityListing,
  gitOrigin,
  legacySlugOf,
  listingSlug,
  loadCommunity,
  npub,
  pluginFolders,
  repositoryHeads,
  repositoryOf,
  SHARE_PROMPT,
  shortKey,
} from "./community";
import { apply } from "./index";

const desktop = vi.hoisted(() => ({ tauri: true }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => desktop.tauri }));
beforeEach(() => {
  desktop.tauri = true;
});

const OWNER = "a".repeat(64);
const VIEWER = "b".repeat(64);
const COMMIT = "c".repeat(40);
const OTHER_COMMIT = "d".repeat(40);
const ORIGIN = "https://relay.example";
const manifest = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: "example.shelf",
    name: "Shelf",
    apiVersion: 1,
    description: "Shared from a shelf.",
    ...overrides,
  });

type Repo = {
  owner?: string;
  dtag: string;
  branch?: string | null;
  movedAfterTree?: boolean;
  files: Record<string, string>;
  readme?: string;
  fails?: boolean | string;
  hidden?: boolean;
  deleted?: boolean;
  channel?: string;
  at?: number;
};
function relayWith(
  repos: Repo[],
  options: {
    status?: string;
    git?: boolean;
    names?: Record<string, string>;
    origin?: string;
    hold?: Promise<void>;
  } = {},
) {
  let channelList = { channels: [{ id: "alpha" }, { id: "beta" }] };
  const channelListeners = new Set<() => void>();
  const events = () =>
    repos.flatMap((repo, index) => {
      if (repo.hidden) return [];
      const base = {
        pubkey: repo.owner ?? OWNER,
        created_at: repo.at ?? 1_800_000_000 + index,
      };
      return [
        {
          ...base,
          kind: 30617,
          tags: [
            ["d", repo.dtag],
            ...(repo.channel ? [["buzz-channel", repo.channel]] : []),
          ],
        },
        ...(repo.deleted
          ? [
              {
                ...base,
                created_at: base.created_at + 1,
                kind: 5,
                tags: [["a", `30617:${base.pubkey}:${repo.dtag}`]],
              },
            ]
          : []),
      ];
    });
  const running = { now: 0, most: 0 };
  const read = vi.fn(
    async (input: {
      owner: string;
      dtag: string;
      commit?: string;
      path?: string;
    }) => {
      const repo = repos.find(
        (entry) =>
          (entry.owner ?? OWNER) === input.owner && entry.dtag === input.dtag,
      );
      if (
        !repo ||
        repo.fails === true ||
        (repo.fails && repo.fails === input.path)
      )
        throw new Error("denied");
      running.most = Math.max(running.most, ++running.now);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running.now--;
      await options.hold;
      return {
        head: repo.movedAfterTree && input.path ? OTHER_COMMIT : COMMIT,
        branch: repo.branch === undefined ? "main" : repo.branch,
        files: Object.entries(repo.files).map(([path, text]) => ({
          path,
          size: text.length,
        })),
        readme: repo.readme ?? null,
        file: input.path ? { content: repo.files[input.path] ?? null } : null,
      };
    },
  );
  const session = {
    channels: {
      list: () => channelList,
      subscribeList: (listener: () => void) => {
        channelListeners.add(listener);
        return () => channelListeners.delete(listener);
      },
    },
    read: vi.fn(async (filters: readonly { kinds: number[] }[]) =>
      events().filter((event) =>
        filters.some((filter) => filter.kinds.includes(event.kind)),
      ),
    ),
    ...(options.git === false ? {} : { projectGit: { read } }),
    profiles: {
      snapshot: () =>
        new Map(
          Object.entries(options.names ?? {}).map(([pubkey, name]) => [
            pubkey,
            { name },
          ]),
        ),
    },
  };
  return {
    read,
    running,
    setChannels(ids: string[]) {
      channelList = { channels: ids.map((id) => ({ id })) };
      for (const listener of channelListeners) listener();
    },
    relay: {
      snapshot: () => ({
        status: options.status ?? "ready",
        origin: options.origin ?? ORIGIN,
        viewer: VIEWER,
        session,
      }),
    },
  };
}
const contextWith = (relay: unknown) =>
  ({
    reflect: { get: (name: string) => (name === "relay" ? relay : undefined) },
  }) as never;
const load = (relay: unknown) =>
  loadCommunity(contextWith(relay), new AbortController().signal);

afterEach(() => {
  cleanup();
  document.head.querySelectorAll("style[data-plugin]").forEach((style) => {
    style.remove();
  });
});

describe("pluginFolders", () => {
  const files = (...paths: string[]) => paths.map((path) => ({ path }));

  it("finds a built plugin at the root and in folders", () => {
    expect(
      pluginFolders(
        files(
          "manifest.json",
          "plugin.js",
          "tools/notes/manifest.json",
          "tools/notes/plugin.js",
        ),
      ),
    ).toEqual(["", "tools/notes"]);
  });

  it("skips a manifest without plugin.js, and dependencies", () => {
    expect(
      pluginFolders(
        files(
          "manifest.json",
          "src/manifest.json",
          "node_modules/x/manifest.json",
          "node_modules/x/plugin.js",
        ),
      ),
    ).toEqual([]);
  });
});

describe("communityListing", () => {
  const input = {
    origin: ORIGIN,
    owner: OWNER,
    dtag: "Shelf.Repo",
    folder: "",
    branch: "main",
    commit: COMMIT,
    readme: "# Shelf",
    member: "Ada",
    updatedAt: 1_800_000_000,
  };

  it("points the install at the relay repository and the read commit", () => {
    const listing = communityListing({
      ...input,
      folder: "tools/notes",
      manifest: manifest(),
    })!;
    expect(listing.source).toEqual({
      repository: `${ORIGIN}/git/${OWNER}/Shelf.Repo`,
      ref: "main",
      commit: COMMIT,
      path: "tools/notes",
    });
    expect(listing.slug).toMatch(/^[a-z0-9-]{1,120}$/);
    expect(listing.author).toEqual({ member: "Ada", npub: npub(OWNER) });
    expect(listing.official).toBe(false);
    expect(listing.verified).toBeUndefined();
  });

  it("tiers the declared access like the public index", () => {
    const tier = (host: unknown) =>
      communityListing({ ...input, manifest: manifest({ host }) })!.audit.tier;
    expect(tier(undefined)).toBe("low");
    expect(tier({ networkOrigins: ["https://api.example.com"] })).toBe(
      "medium",
    );
    expect(
      tier({ commands: [{ id: "status", program: "git", args: ["status"] }] }),
    ).toBe("high");
    expect(
      communityListing({
        ...input,
        manifest: manifest({
          host: { commands: [{ program: "git", args: ["status"] }] },
        }),
      })!.host.commands,
    ).toEqual(["git status"]);
  });

  it("shows every grant the install review would, and tiers by the full manifest", () => {
    const listing = (host: unknown) =>
      communityListing({ ...input, manifest: manifest({ host }) })!;
    for (const [host, line] of [
      [{ publicPages: true }, "Read link previews from any public website"],
      [{ publicImages: true }, "Load images from any public website"],
      [{ managedFiles: true }, "Save temporary files"],
      [
        { secrets: [{ id: "api" }] },
        "Use saved credentials for network requests",
      ],
      [{ deviceSettingWrites: true }, "Change Buzz settings on this device"],
      [
        { webhookGateway: true },
        "Create, list and delete your webhooks in a community",
      ],
      [{ agentExecution: ["codex"] }, "Run codex agents on another host"],
      [{ agentPromptSections: ["tools"] }, "Replace agent instructions: tools"],
      [
        {
          federatedIdentity: {
            authority: "https://sso.example",
            operations: [],
          },
        },
        "Call https://sso.example with your community session",
      ],
      [{ futureGrant: { any: true } }, "Unrecognized access: futureGrant"],
    ] as const) {
      const shown = listing(host);
      expect(accessSummary(shown.host)).toContain(line);
      expect(shown.audit.tier).toBe("high");
    }
    expect(accessSummary(listing({ publicPages: false }).host)).toEqual([]);
    expect(listing({ publicPages: false }).audit.tier).toBe("low");
  });

  it("refuses an origin it can't show as written, so less access is never implied", () => {
    for (const networkOrigins of [
      ["http://api.example.com"],
      ["https://*.example.com"],
      ["https://ok.example.com", "https://example.com/path"],
      [7],
      "https://example.com",
    ])
      expect(
        communityListing({
          ...input,
          manifest: manifest({ host: { networkOrigins } }),
        }),
      ).toBeNull();
  });

  it("refuses names that don't belong in an install address", () => {
    const ok = { ...input, manifest: manifest() };
    expect(communityListing(ok)).not.toBeNull();
    for (const dtag of [
      "a/b",
      "a b",
      "../x",
      "x?y=1",
      "x#y",
      "",
      "x".repeat(65),
    ])
      expect(communityListing({ ...ok, dtag })).toBeNull();
    for (const origin of [
      "http://relay.example",
      "ws://relay.example",
      "https://relay.example/x",
      "https://user@relay.example",
    ])
      expect(communityListing({ ...ok, origin })).toBeNull();
    for (const folder of ["../up", "a//b", "a/./b", "a b"])
      expect(communityListing({ ...ok, folder })).toBeNull();
    for (const branch of ["a..b", "/main", "main/", "ma in", "x".repeat(101)])
      expect(communityListing({ ...ok, branch })).toBeNull();
    expect(communityListing({ ...ok, owner: "A".repeat(64) })).toBeNull();
    expect(communityListing({ ...ok, commit: "main" })).toBeNull();
    expect(
      communityListing({
        ...ok,
        manifest: manifest({ pad: "x".repeat(256 * 1024) }),
      }),
    ).toBeNull();
  });

  it("keeps shelf slugs apart from public ones", () => {
    const slug = communityListing({
      ...input,
      dtag: "github-com--block--buzz-app",
      manifest: manifest(),
    })!.slug;
    expect(slug.startsWith("shared-")).toBe(true);
    expect(
      demoFixture.plugins.some(
        (plugin) => plugin.slug === slug || plugin.slug.startsWith("shared-"),
      ),
    ).toBe(false);
  });

  it("gives folders whose names differ only in punctuation their own routes", () => {
    const slugs = [
      ["tools-foo", ""],
      ["tools", "foo"],
      ["tools", "foo-bar"],
      ["tools", "foo/bar"],
      ["tools--foo", ""],
      ["Tools", "foo"],
      ["tools", "Foo"],
    ].map(([dtag, folder]) => {
      const listing = communityListing({
        ...input,
        dtag: dtag!,
        folder: folder!,
        manifest: manifest(),
      })!;
      expect(listing.slug).toBe(listingSlug(OWNER, dtag!, folder!));
      expect(listing.slug).toMatch(/^[a-z0-9-]{1,120}$/);
      return listing.slug;
    });
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(listingSlug(OWNER, "tools", "foo")).not.toBe(
      listingSlug("b".repeat(64), "tools", "foo"),
    );
    expect(listingSlug(OWNER, "tools", "foo")).toBe(
      listingSlug(OWNER, "tools", "foo"),
    );
  });

  it("recomputes the route links that were copied before the route held the whole key", () => {
    const old = (folder: string) =>
      `shared-${OWNER.slice(0, 16)}-tools--${folder}`;
    const slash = communityListing({
      ...input,
      dtag: "tools",
      folder: "foo",
      manifest: manifest(),
    })!;
    expect(legacySlugOf(slash)).toBe(old("foo"));
  });

  it("rejects a manifest that isn't JSON or has no valid id", () => {
    expect(communityListing({ ...input, manifest: "{" })).toBeNull();
    expect(
      communityListing({ ...input, manifest: manifest({ id: "Bad_Id" }) }),
    ).toBeNull();
  });
});

describe("keys and origins", () => {
  it("encodes a member's key as an npub", () => {
    const key = npub(
      "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d",
    );
    expect(key).toBe(
      "npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6",
    );
    expect(shortKey(key)).toBe("npub180cvv…h6w6");
  });

  it("serves repositories only from a community on TLS", () => {
    expect(gitOrigin("https://relay.example")).toBe("https://relay.example");
    expect(gitOrigin("wss://relay.example:8443")).toBe(
      "https://relay.example:8443",
    );
    for (const origin of [
      "ws://relay.example",
      "http://relay.example",
      "https://relay.example/x",
      "https://a:b@relay.example",
      "nope",
    ])
      expect(gitOrigin(origin)).toBeNull();
  });
});

describe("loadCommunity", () => {
  it("lists built plugins from readable repositories, on the branch the Git snapshot names", async () => {
    const { relay } = relayWith(
      [
        {
          dtag: "shelf",
          branch: "trunk",
          files: { "manifest.json": manifest(), "plugin.js": "" },
          readme: "# Shelf",
        },
        { dtag: "notes", files: { "README.md": "" } },
        { dtag: "secret", files: {}, fails: true },
        {
          dtag: "mine",
          owner: VIEWER,
          files: {
            "manifest.json": manifest({ id: "example.mine", name: "Mine" }),
            "plugin.js": "",
          },
        },
      ],
      { names: { [OWNER]: "Ada" } },
    );
    const listings = await load(relay);
    expect(
      listings.map((listing) => [
        listing.name,
        listing.author,
        listing.source.ref,
      ]),
    ).toEqual([
      ["Mine", { member: "you", npub: npub(VIEWER) }, "main"],
      ["Shelf", { member: "Ada", npub: npub(OWNER) }, "trunk"],
    ]);
    expect(listings[1]!.description).toBe("# Shelf");
  });

  it("lists folders whose names differ only in punctuation, each on its own route", async () => {
    const { relay } = relayWith([
      {
        dtag: "tools",
        files: {
          "foo-bar/manifest.json": manifest({
            id: "example.dash",
            name: "Dash",
          }),
          "foo-bar/plugin.js": "",
          "foo/bar/manifest.json": manifest({
            id: "example.slash",
            name: "Slash",
          }),
          "foo/bar/plugin.js": "",
        },
      },
      {
        dtag: "tools-foo",
        files: {
          "bar/manifest.json": manifest({ id: "example.other", name: "Other" }),
          "bar/plugin.js": "",
        },
      },
    ]);
    const listings = await load(relay);
    expect(listings.map((listing) => listing.name).sort()).toEqual([
      "Dash",
      "Other",
      "Slash",
    ]);
    expect(new Set(listings.map((listing) => listing.slug)).size).toBe(3);
  });

  it("leaves out a repository whose announcement was deleted", async () => {
    const { relay } = relayWith([
      {
        dtag: "gone",
        deleted: true,
        files: { "manifest.json": manifest(), "plugin.js": "" },
      },
      {
        dtag: "kept",
        files: {
          "manifest.json": manifest({ id: "example.kept", name: "Kept" }),
          "plugin.js": "",
        },
      },
    ]);
    expect((await load(relay)).map((listing) => listing.name)).toEqual([
      "Kept",
    ]);
  });

  it("keeps what it read from a repository when a later read fails", async () => {
    const built = (id: string) => ({
      [`${id}/manifest.json`]: manifest({ id: `example.${id}`, name: id }),
      [`${id}/plugin.js`]: "",
    });
    const { relay } = relayWith([
      {
        dtag: "shelf",
        files: { ...built("a"), ...built("b") },
        fails: "b/manifest.json",
      },
    ]);
    expect((await load(relay)).map((listing) => listing.name)).toEqual(["a"]);
  });

  it("uses the newest announcement of a repository", async () => {
    const files = { "manifest.json": manifest(), "plugin.js": "" };
    const { relay } = relayWith([
      { dtag: "shelf", files, at: 1_800_000_000 },
      { dtag: "shelf", files, at: 1_800_000_500 },
    ]);
    const listings = await load(relay);
    expect(listings).toHaveLength(1);
    expect(listings[0]!.updatedAt).toBe(
      new Date(1_800_000_500_000).toISOString(),
    );
  });

  it("skips repositories whose name can't go in an install address, without reading them", async () => {
    const files = { "manifest.json": manifest(), "plugin.js": "" };
    const { relay, read } = relayWith([
      { dtag: "bad/name", files },
      { dtag: "bad name", files },
      { dtag: "fine", files },
    ]);
    expect(
      (await load(relay)).map((listing) => listing.source.repository),
    ).toEqual([`${ORIGIN}/git/${OWNER}/fine`]);
    expect(
      read.mock.calls.some(([input]) => input.dtag.startsWith("bad")),
    ).toBe(false);
  });

  it("skips a repository whose snapshot has no usable default branch", async () => {
    const files = { "manifest.json": manifest(), "plugin.js": "" };
    const { relay } = relayWith([
      { dtag: "detached", branch: null, files },
      { dtag: "odd-branch", branch: "a..b", files },
      { dtag: "fine", branch: "release", files },
    ]);
    expect(
      (await load(relay)).map((listing) => [
        listing.source.repository,
        listing.source.ref,
      ]),
    ).toEqual([[`${ORIGIN}/git/${OWNER}/fine`, "release"]]);
  });

  it("reads each manifest as one file at HEAD, never as a commit diff", async () => {
    const { relay, read } = relayWith([
      {
        dtag: "shelf",
        files: { "manifest.json": manifest(), "plugin.js": "" },
      },
    ]);
    expect(await load(relay)).toHaveLength(1);
    expect(read.mock.calls.every(([input]) => !("commit" in input))).toBe(true);
    expect(read.mock.calls.some(([input]) => input.path)).toBe(true);
  });

  it("drops a manifest read after HEAD moved past the commit it lists", async () => {
    const { relay } = relayWith([
      {
        dtag: "shelf",
        movedAfterTree: true,
        files: { "manifest.json": manifest(), "plugin.js": "" },
      },
    ]);
    expect(await load(relay)).toEqual([]);
  });

  it("lists nothing from a community that isn't on TLS", async () => {
    const repos = [
      {
        dtag: "shelf",
        files: { "manifest.json": manifest(), "plugin.js": "" },
      },
    ];
    const { relay, read } = relayWith(repos, { origin: "ws://relay.example" });
    expect(await load(relay)).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect(
      (
        await load(relayWith(repos, { origin: "wss://relay.example" }).relay)
      )[0]!.source.repository,
    ).toBe(`${ORIGIN}/git/${OWNER}/shelf`);
  });

  it("caps repositories per member and in all, reads two at a time, and puts yours first", async () => {
    const files = { "manifest.json": manifest(), "plugin.js": "" };
    const flood = Array.from({ length: 30 }, (_, index) => ({
      dtag: `spam-${index}`,
      files,
      at: 1_900_000_000 + index,
    }));
    const others = Array.from({ length: 50 }, (_, index) => ({
      owner: index.toString(16).padStart(4, "0").padEnd(64, "0"),
      dtag: "shelf",
      files,
      at: 1_800_000_000 + index,
    }));
    const mine = { owner: VIEWER, dtag: "mine", files, at: 1_700_000_000 };
    const { relay, running } = relayWith([...flood, ...others, mine]);
    const listings = await load(relay);
    expect(listings).toHaveLength(40);
    expect(listings[0]!.author).toEqual({ member: "you", npub: npub(VIEWER) });
    expect(
      listings.filter((listing) => listing.source.repository.includes(OWNER)),
    ).toHaveLength(5);
    expect(running.most).toBe(2);
  });

  it("reads a manifest once per commit, so a refresh only re-reads each tree", async () => {
    const files = { "manifest.json": manifest(), "plugin.js": "" };
    const { relay, read } = relayWith([
      { dtag: "one", files },
      { dtag: "two", files },
    ]);
    const manifestReads = () =>
      read.mock.calls.filter(([input]) => input.path).length;
    expect(await load(relay)).toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(4);
    expect(await load(relay)).toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(6);
    expect(manifestReads()).toBe(2);
  });

  it("does not remember a manifest read after HEAD moved", async () => {
    const files = { "manifest.json": manifest(), "plugin.js": "" };
    const { relay, read } = relayWith([
      { dtag: "one", files, movedAfterTree: true },
    ]);
    expect(await load(relay)).toHaveLength(0);
    expect(await load(relay)).toHaveLength(0);
    expect(read.mock.calls.filter(([input]) => input.path)).toHaveLength(2);
  });

  it("stops reading after a fixed number of reads in one refresh, keeping what it has", async () => {
    const repos = Array.from({ length: 30 }, (_, index) => ({
      owner: index.toString(16).padStart(4, "0").padEnd(64, "0"),
      dtag: "shelf",
      files: Object.fromEntries(
        [0, 1, 2, 3].flatMap((plugin) => [
          [`p${plugin}/manifest.json`, manifest()],
          [`p${plugin}/plugin.js`, ""],
        ]),
      ),
      at: 1_800_000_000 + index,
    }));
    const { relay, read } = relayWith(repos);
    const listings = await load(relay);
    expect(read).toHaveBeenCalledTimes(80);
    expect(listings).toHaveLength(50);
    expect(new Set(listings.map((listing) => repositoryOf(listing))).size).toBe(
      30,
    );
  });

  it("reads every repository's tree and first manifest before spending reads on more folders", async () => {
    const repos = Array.from({ length: 40 }, (_, index) => ({
      owner: index.toString(16).padStart(4, "0").padEnd(64, "0"),
      dtag: "shelf",
      files: Object.fromEntries(
        [0, 1, 2].flatMap((plugin) => [
          [`p${plugin}/manifest.json`, manifest()],
          [`p${plugin}/plugin.js`, ""],
        ]),
      ),
      at: 1_800_000_000 + index,
    }));
    const { relay, read } = relayWith(repos);
    const listings = await load(relay);
    const reads = read.mock.calls.map(([input]) => input);
    for (const repo of repos) {
      const mine = reads.filter((input) => input.owner === repo.owner);
      expect(mine.some((input) => !input.path)).toBe(true);
      expect(mine.some((input) => input.path === "p0/manifest.json")).toBe(
        true,
      );
    }
    expect(read).toHaveBeenCalledTimes(80);
    expect(listings).toHaveLength(40);
  });

  it("skips a manifest over the size cap without reading it, and more than eight plugins in one repository", async () => {
    const built = (id: string, text = manifest({ id: `example.${id}` })) => ({
      [`${id}/manifest.json`]: text,
      [`${id}/plugin.js`]: "",
    });
    const big = relayWith([
      {
        dtag: "shelf",
        files: {
          ...built("big", manifest({ pad: "x".repeat(256 * 1024) })),
          ...built("ok"),
        },
      },
    ]);
    expect((await load(big.relay)).map((listing) => listing.id)).toEqual([
      "example.ok",
    ]);
    expect(
      big.read.mock.calls.some(([input]) => input.path === "big/manifest.json"),
    ).toBe(false);
    const many = Object.assign(
      {},
      ...Array.from({ length: 12 }, (_, index) =>
        built(`p${String(index).padStart(2, "0")}`),
      ),
    );
    expect(
      await load(relayWith([{ dtag: "shelf", files: many }]).relay),
    ).toHaveLength(8);
  });

  it("is empty when the community isn't ready or this Buzz can't read repositories", async () => {
    const repos = [
      {
        dtag: "shelf",
        files: { "manifest.json": manifest(), "plugin.js": "" },
      },
    ];
    expect(
      await load(relayWith(repos, { status: "connecting" }).relay),
    ).toEqual([]);
    expect(await load(relayWith(repos, { git: false }).relay)).toEqual([]);
    expect(await load(undefined)).toEqual([]);
  });
});

describe("From this community", () => {
  function page(
    relay: unknown,
    requestInstall = vi.fn(async (_source: unknown) => "installed"),
  ) {
    const registered: {
      component: React.ComponentType<{ navigation?: { target: unknown } }>;
    }[] = [];
    const services: Record<string, unknown> = {
      relay,
      pluginInstaller: { requestInstall },
    };
    const open = vi.fn(async () => ({ status: "opened" as const }));
    apply({
      react: React,
      effect: vi.fn(),
      pages: {
        register: vi.fn((entry) => registered.push(entry)),
        subscribe: vi.fn(() => () => {}),
        snapshot: () => [],
      },
      navigation: { open },
      host: {
        request: vi.fn(async (input: { url: string }) => {
          if (input.url !== INDEX_URL)
            throw new Error(`unexpected ${input.url}`);
          return {
            status: 200,
            headers: {},
            body: JSON.stringify(demoFixture),
          };
        }),
      },
      reflect: { get: (name: string) => services[name] },
    } as never);
    return { Page: registered[0]!.component, requestInstall, open };
  }
  const shelf = () =>
    relayWith(
      [
        {
          dtag: "shelf",
          files: { "manifest.json": manifest(), "plugin.js": "" },
          readme: "About the shelf.",
        },
      ],
      { names: { [OWNER]: "Ada" } },
    );

  it("shows shared plugins above the public ones and installs from the relay repository", async () => {
    const { Page, requestInstall } = page(shelf().relay);
    await act(async () => render(<Page />));
    const heading = await screen.findByRole("heading", {
      name: "From this community",
    });
    const card = screen
      .getByText("Shelf", { selector: ".bm-card-name" })
      .closest(".bm-card") as HTMLElement;
    expect(
      heading.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(within(card).getByText(/by Ada/)).toBeTruthy();
    expect(within(card).getByTitle(npub(OWNER)).textContent).toBe(
      shortKey(npub(OWNER)),
    );
    expect(within(card).getByText("Shared here").getAttribute("title")).toBe(
      "Shared here · not reviewed",
    );
    await act(async () =>
      fireEvent.click(
        within(card).getByRole("button", { name: "Add to Buzz" }),
      ),
    );
    expect(requestInstall).toHaveBeenCalledWith({
      repository: `${ORIGIN}/git/${OWNER}/shelf`,
      reference: "main",
      commit: COMMIT,
      path: ".",
    });
  });

  it("has no shelf when nothing is shared", async () => {
    const { Page } = page(relayWith([]).relay);
    await act(async () => render(<Page />));
    await screen.findByRole("heading", {
      name: "Community Marketplace",
      level: 1,
    });
    expect(
      screen.queryByRole("heading", { name: "From this community" }),
    ).toBeNull();
  });

  it("says on the listing page that it is unscanned and unreviewed", async () => {
    const listing = (await load(shelf().relay))[0]!;
    const { Page } = page(shelf().relay);
    await act(async () =>
      render(
        <Page
          navigation={{ target: { route: { params: { slug: listing.slug } } } }}
        />,
      ),
    );
    expect(
      await screen.findByRole("heading", { name: "Shelf", level: 1 }),
    ).toBeTruthy();
    const audit = screen.getByLabelText("Audit");
    expect(within(audit).getByText("Shared here · not reviewed")).toBeTruthy();
    expect(within(audit).getByText(/Not scanned/)).toBeTruthy();
    expect(within(audit).queryByText(/hasn't cleared/)).toBeNull();
    expect(screen.getByText("About the shelf.")).toBeTruthy();
    expect(screen.getByText(npub(OWNER))).toBeTruthy();
  });

  it("opens the public listing when a shelf listing claims its slug", async () => {
    const publicListing = demoFixture.plugins[0]!;
    const { relay } = shelf();
    const { Page } = page(relay);
    await act(async () =>
      render(
        <Page
          navigation={{
            target: { route: { params: { slug: publicListing.slug } } },
          }}
        />,
      ),
    );
    expect(
      await screen.findByRole("heading", {
        name: publicListing.name,
        level: 1,
      }),
    ).toBeTruthy();
    expect(
      within(screen.getByLabelText("Audit")).queryByText(
        "Shared here · not reviewed",
      ),
    ).toBeNull();
  });
});

describe("channel access", () => {
  const pageFor = (relay: unknown) => {
    const registered: {
      component: React.ComponentType<{ navigation?: { target: unknown } }>;
    }[] = [];
    apply({
      react: React,
      effect: vi.fn(),
      pages: {
        register: vi.fn((entry) => registered.push(entry)),
        subscribe: vi.fn(() => () => {}),
        snapshot: () => [],
      },
      navigation: { open: vi.fn() },
      host: {
        request: vi.fn(async () => ({
          status: 200,
          headers: {},
          body: JSON.stringify(demoFixture),
        })),
      },
      reflect: {
        get: (name: string) => (name === "relay" ? relay : undefined),
      },
    } as never);
    return registered[0]!.component;
  };
  const repos: Repo[] = [
    {
      dtag: "shelf",
      files: { "manifest.json": manifest(), "plugin.js": "" },
      readme: "About the shelf.",
    },
  ];

  it("clears the shelf, a listing page and its README when access to the repository is lost", async () => {
    const shared = [{ ...repos[0]! }];
    const { relay, setChannels } = relayWith(shared);
    const listing = (await load(relay))[0]!;
    const Page = pageFor(relay);
    await act(async () =>
      render(
        <Page
          navigation={{ target: { route: { params: { slug: listing.slug } } } }}
        />,
      ),
    );
    expect(await screen.findByText("About the shelf.")).toBeTruthy();
    shared[0]!.hidden = true;
    await act(async () => setChannels(["alpha"]));
    expect(screen.queryByText("About the shelf.")).toBeNull();
    expect(
      await screen.findByRole("heading", {
        name: "Community Marketplace",
        level: 1,
      }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("heading", { name: "From this community" }),
    ).toBeNull();
  });

  it("ignores a read that finishes after access changed", async () => {
    let release: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const shared = [{ ...repos[0]! }];
    const { relay, setChannels } = relayWith(shared, { hold });
    const Page = pageFor(relay);
    await act(async () => render(<Page />));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    shared[0]!.hidden = true;
    await act(async () => setChannels(["alpha"]));
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(
      screen.queryByRole("heading", { name: "From this community" }),
    ).toBeNull();
    expect(
      screen.queryByText("Shelf", { selector: ".bm-card-name" }),
    ).toBeNull();
  });

  describe("when only the repository announcement changes", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const tick = () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    const detail = async (relay: unknown, slug: string) => {
      const Page = pageFor(relay);
      await act(async () =>
        render(
          <Page navigation={{ target: { route: { params: { slug } } } }} />,
        ),
      );
    };

    it("clears a listing and its README when its repository is deleted, though the channel list never changed", async () => {
      const shared = [{ ...repos[0]! }];
      const { relay } = relayWith(shared);
      const listing = (await load(relay))[0]!;
      await detail(relay, listing.slug);
      expect(await screen.findByText("About the shelf.")).toBeTruthy();
      shared[0]!.deleted = true;
      await tick();
      expect(screen.queryByText("About the shelf.")).toBeNull();
      expect(
        await screen.findByRole("heading", {
          name: "Community Marketplace",
          level: 1,
        }),
      ).toBeTruthy();
    });

    it("drops a listing whose repository moved to a channel this person can't read", async () => {
      const shared = [{ ...repos[0]! }];
      const { relay, read } = relayWith(shared);
      const listing = (await load(relay))[0]!;
      await detail(relay, listing.slug);
      expect(await screen.findByText("About the shelf.")).toBeTruthy();
      shared[0]!.channel = "private";
      shared[0]!.fails = true;
      shared[0]!.at = 1_800_000_100;
      const reads = read.mock.calls.length;
      await tick();
      expect(read.mock.calls.length).toBeGreaterThan(reads);
      expect(screen.queryByText("About the shelf.")).toBeNull();
    });

    it("leaves the shelf alone while nothing was announced anew", async () => {
      const { relay, read } = relayWith(repos);
      const Page = pageFor(relay);
      await act(async () => render(<Page />));
      await screen.findByRole("heading", { name: "From this community" });
      const reads = read.mock.calls.length;
      await tick();
      expect(read.mock.calls.length).toBe(reads);
      expect(
        screen.getByRole("heading", { name: "From this community" }),
      ).toBeTruthy();
    });

    it("discards a read still pending when its repository is withdrawn", async () => {
      let release: () => void = () => {};
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const shared = [{ ...repos[0]! }];
      const { relay } = relayWith(shared, { hold });
      const Page = pageFor(relay);
      await act(async () => render(<Page />));
      await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
      shared[0]!.deleted = true;
      await tick();
      await act(async () => {
        release();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(
        screen.queryByRole("heading", { name: "From this community" }),
      ).toBeNull();
    });

    it("stops asking once the page is gone", async () => {
      const { relay, read } = relayWith(repos);
      const Page = pageFor(relay);
      const view = render(<Page />);
      await screen.findByRole("heading", { name: "From this community" });
      view.unmount();
      const reads = read.mock.calls.length;
      await tick();
      expect(read.mock.calls.length).toBe(reads);
    });
  });

  it("browses the shelf, with a note, for a link copied before routes carried the whole key", async () => {
    const { relay } = relayWith(repos);
    const listing = (await load(relay))[0]!;
    const Page = pageFor(relay);
    await act(async () =>
      render(
        <Page
          navigation={{
            target: { route: { params: { slug: legacySlugOf(listing) } } },
          }}
        />,
      ),
    );
    expect(
      await screen.findByRole("heading", { name: "From this community" }),
    ).toBeTruthy();
    expect(screen.getByRole("status").textContent).toMatch(/out of date/);
    expect(screen.queryByText("About the shelf.")).toBeNull();
  });

  it("opens a listing directly from its hashed route", async () => {
    const { relay } = relayWith(repos);
    const listing = (await load(relay))[0]!;
    const Page = pageFor(relay);
    await act(async () =>
      render(
        <Page
          navigation={{
            target: { route: { params: { slug: listing.slug } } },
          }}
        />,
      ),
    );
    expect(await screen.findByText("About the shelf.")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("opens neither of two listings for a link that fits both old routes", async () => {
    const { relay } = relayWith([
      {
        dtag: "tools",
        files: {
          "foo-bar/manifest.json": manifest({
            id: "example.dash",
            name: "Dash",
          }),
          "foo-bar/plugin.js": "",
          "foo/bar/manifest.json": manifest({
            id: "example.slash",
            name: "Slash",
          }),
          "foo/bar/plugin.js": "",
        },
        readme: "About tools.",
      },
    ]);
    const listings = await load(relay);
    expect(new Set(listings.map(legacySlugOf)).size).toBe(1);
    expect(listings).toHaveLength(2);
    const ambiguous = legacySlugOf(listings[0]!);
    const Page = pageFor(relay);
    await act(async () =>
      render(
        <Page
          navigation={{ target: { route: { params: { slug: ambiguous } } } }}
        />,
      ),
    );
    expect(
      await screen.findByRole("heading", { name: "From this community" }),
    ).toBeTruthy();
  });

  it("reads again when the channels change, without waiting for the connection to", async () => {
    const { relay, setChannels, read } = relayWith(repos);
    const Page = pageFor(relay);
    await act(async () => render(<Page />));
    await screen.findByRole("heading", { name: "From this community" });
    const reads = read.mock.calls.length;
    await act(async () => setChannels(["alpha"]));
    await screen.findByRole("heading", { name: "From this community" });
    expect(read.mock.calls.length).toBeGreaterThan(reads);
  });
});

describe("repository announcements", () => {
  const files = { "manifest.json": manifest(), "plugin.js": "" };

  it("changes what it says about a repository when it moves channel, and drops it when deleted", async () => {
    const shared: Repo[] = [{ dtag: "shelf", files }];
    const { relay } = relayWith(shared);
    const context = contextWith(relay);
    const before = await repositoryHeads(context);
    expect([...before!.keys()]).toEqual([`${OWNER}/shelf`]);
    expect(await repositoryHeads(context)).toEqual(before);
    shared[0]!.channel = "elsewhere";
    const moved = await repositoryHeads(context);
    expect(moved!.get(`${OWNER}/shelf`)).not.toBe(
      before!.get(`${OWNER}/shelf`),
    );
    shared[0]!.deleted = true;
    expect((await repositoryHeads(context))!.size).toBe(0);
  });

  it("is unavailable when the community isn't ready", async () => {
    const { relay } = relayWith([], { status: "connecting" });
    expect(await repositoryHeads(contextWith(relay))).toBeNull();
  });
});

describe("Add your plugin, with a community to share in", () => {
  async function dialogWith(relay: unknown) {
    const registered: { component: React.ComponentType }[] = [];
    apply({
      react: React,
      effect: vi.fn(),
      pages: {
        register: vi.fn((entry) => registered.push(entry)),
        subscribe: vi.fn(() => () => {}),
        snapshot: () => [],
      },
      navigation: { open: vi.fn() },
      host: {
        request: vi.fn(async () => ({
          status: 200,
          headers: {},
          body: JSON.stringify(demoFixture),
        })),
      },
      reflect: {
        get: (name: string) => (name === "relay" ? relay : undefined),
      },
    } as never);
    const Page = registered[0]!.component;
    await act(async () => render(<Page />));
    fireEvent.click(
      await screen.findByRole("button", { name: "Add your plugin" }),
    );
    return screen.getByRole("dialog", { name: "Add your plugin" });
  }

  it("leads with sharing in this community and a request to hand an agent", async () => {
    const dialog = await dialogWith(relayWith([]).relay);
    expect(
      within(dialog)
        .getByRole("button", { name: "This community" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(dialog.textContent).toContain("From this community");
    expect(within(dialog).getByTitle(SHARE_PROMPT)).toBeTruthy();
    expect(within(dialog).queryByRole("textbox")).toBeNull();
  });

  it("keeps what is typed in the public form", async () => {
    const dialog = await dialogWith(relayWith([]).relay);
    fireEvent.click(within(dialog).getByRole("button", { name: "Everyone" }));
    const [repository] = within(dialog).getAllByRole(
      "textbox",
    ) as HTMLInputElement[];
    fireEvent.change(repository!, { target: { value: "octo/plug" } });
    expect(
      (within(dialog).getAllByRole("textbox")[0] as HTMLInputElement).value,
    ).toBe("octo/plug");
    expect(within(dialog).getAllByRole("textbox")[0]).toBe(repository);
  });

  it("offers only the public form when this Buzz can't read repositories", async () => {
    const dialog = await dialogWith(relayWith([], { git: false }).relay);
    expect(
      within(dialog).queryByRole("button", { name: "This community" }),
    ).toBeNull();
    expect(within(dialog).getAllByRole("textbox")).toHaveLength(2);
  });
});
