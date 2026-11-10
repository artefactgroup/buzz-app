import { describe, expect, it, vi } from "vitest";

import type {
  HostProcess,
  HostProcessOptions,
} from "../../features/host/service";
import { CodexLauncher, type LauncherHost } from "./launcher";

const encode = (s: string) => new TextEncoder().encode(s);
const decode = (b: Uint8Array) => new TextDecoder().decode(b);
/** A sign-in Codex could have written. */
const si = (name: string) => JSON.stringify({ name });

const DATA = "/data";
const HOME = `${DATA}/codex-home`;
const SHARED = "/user/.codex";
const REVIEW = `${DATA}/codex-review-home`;
const STATE = `${DATA}/codex-review-state`;

type Spawned = { id: string; options: HostProcessOptions };

type File = { bytes: Uint8Array; mtimeMs: number };

/** An in-memory computer: files with times, links, folders and processes. */
function fakeHost({
  windows = false,
  current = "0.1.0" as string | null,
  codexHome = null as string | null,
  login = (
    _home: string,
    _files: Map<string, File>,
    _held: () => number,
  ): number | null | Promise<number | null> => 0,
  logout = (_home: string): number | null => 0,
} = {}) {
  const files = new Map<string, File>();
  const links = new Map<string, string>();
  const folders = new Set<string>();
  const spawned: Spawned[] = [];
  const locks: string[] = [];
  const logouts: string[] = [];
  let clock = 1_000;
  // `managed.lock` holds one lock at a time, as the host's does.
  let tail = Promise.resolve();
  let held = 0;
  const state = {
    failCopies: 0,
    spawnError: "",
    current,
    missing: new Set<string>(),
    reads: [] as string[],
    readFile: undefined as LauncherHost["readFile"] | undefined,
    exited: undefined as Promise<number | null> | undefined,
  };
  const put = (path: string, text: string, mtimeMs = ++clock) =>
    files.set(path, { bytes: encode(text), mtimeMs });
  const exists = (path: string) =>
    files.has(path) || links.has(path) || folders.has(path);
  const resolve = (path: string): string => {
    for (const [from, to] of links)
      if (path === from || path.startsWith(`${from}/`))
        return resolve(to + path.slice(from.length));
    return path;
  };
  const process = (code: number | null): HostProcess => ({
    write: async () => {},
    end: async () => {},
    kill: async () => {},
    exited: Promise.resolve(code),
  });
  const host: LauncherHost = {
    windows,
    spawn: async (id, options = {}) => {
      spawned.push({ id, options });
      if (id === "codex" && state.missing.has(options.version ?? ""))
        throw new Error("not-installed");
      if (id === "codex" && state.spawnError) throw new Error(state.spawnError);
      if (id === "codex" && options.args?.includes("login"))
        return {
          ...process(0),
          exited: Promise.resolve(
            login(options.env?.CODEX_HOME ?? "", files, () => held),
          ),
        };
      if (id === "codex" && options.args?.includes("logout")) {
        // As Codex does: it removes the home's sign-in, a link itself.
        const home = options.env?.CODEX_HOME ?? "";
        logouts.push(home);
        links.delete(`${home}/auth.json`);
        files.delete(`${home}/auth.json`);
        return process(logout(home));
      }
      return { ...process(0), exited: state.exited ?? Promise.resolve(0) };
    },
    managed: {
      install: async () => "installed",
      current: async () => state.reads.shift() ?? state.current,
      use: async () => ({ previous: null, pruned: [], skipped: [] }),
      lock: async (_id, name) => {
        const before = tail;
        let release = () => {};
        tail = new Promise((resolve) => {
          release = resolve;
        });
        await before;
        held++;
        locks.push(`lock ${name}`);
        return async () => {
          held--;
          locks.push(`unlock ${name}`);
          release();
        };
      },
    },
    privateFolder: async (name) => {
      folders.add(`${DATA}/${name}`);
      return `${DATA}/${name}`;
    },
    envFolder: async () => codexHome,
    resolveDirectory: async (path) => {
      const full = resolve(path.replace(/^~/, "/user"));
      folders.add(full);
      return full;
    },
    stat: async (path) => {
      if (folders.has(resolve(path))) throw new Error(`${path} is not a file`);
      const file = files.get(resolve(path));
      if (!file) throw new Error(`${path}: No such file`);
      return { size: file.bytes.length, mtimeMs: file.mtimeMs };
    },
    readFile: async (path, options) => {
      if (state.readFile) return state.readFile(path, options);
      const file = files.get(resolve(path));
      if (!file) throw new Error(`${path}: No such file`);
      return file.bytes;
    },
    writeFile: async (path, bytes) => {
      if (links.has(path)) throw new Error("is a link");
      files.set(path, { bytes, mtimeMs: ++clock });
    },
    copyFile: async (from, to, options = {}) => {
      if (links.has(from) && !options.followFrom) throw new Error("is a link");
      const file = files.get(resolve(from));
      if (!file) throw new Error(`${from}: No such file`);
      if (links.has(to) && !options.replaceLink) throw new Error("is a link");
      if (state.failCopies > 0 && to === `${SHARED}/auth.json`) {
        state.failCopies--;
        throw new Error("disk full");
      }
      const at = files.get(resolve(to));
      if (
        options.unchanged &&
        !(
          at?.bytes.length === options.unchanged.size &&
          at.mtimeMs === options.unchanged.mtimeMs
        )
      )
        return false;
      links.delete(to);
      if (options.noClobber && exists(to)) return false;
      files.set(to, {
        bytes: file.bytes,
        mtimeMs: options.keepMtime ? file.mtimeMs : ++clock,
      });
      return true;
    },
    removeFile: async (path) => {
      if (links.has(path)) throw new Error("is a link");
      files.delete(path);
    },
    deletePrivate: async (path) => {
      for (const map of [files, links])
        for (const key of [...map.keys()])
          if (key === path || key.startsWith(`${path}/`)) map.delete(key);
      for (const key of [...folders])
        if (key === path || key.startsWith(`${path}/`)) folders.delete(key);
    },
    link: async (target, path) => {
      if (exists(path)) throw new Error("already there");
      links.set(path, target);
    },
    readLink: async (path) => links.get(path) ?? null,
    listFiles: async (dir, { suffix }) =>
      [...files.keys()]
        .filter((p) => p.startsWith(`${dir}/`) && p.endsWith(suffix))
        .map((path) => ({ path })),
    listEntries: async (dir) =>
      [
        ...new Set(
          [...files.keys(), ...links.keys(), ...folders]
            .filter((p) => p.startsWith(`${dir}/`))
            .map((p) => p.slice(dir.length + 1).split("/")[0] ?? ""),
        ),
      ].sort(),
  };
  const text = (path: string) => {
    const file = files.get(path);
    return file && decode(file.bytes);
  };
  return {
    host,
    files,
    links,
    folders,
    spawned,
    locks,
    logouts,
    state,
    put,
    text,
  };
}

/** What a call resolved, or the message it failed with. */
const settled = <T>(work: Promise<T>) =>
  work.then(
    (value) => ({ value, error: "" }),
    (error: unknown) => ({ value: undefined, error: String(error) }),
  );

/** A sign-in's exit code and output. */
const signIn = async (launcher: CodexLauncher) => {
  let output = "";
  const code = await launcher.login((text) => {
    output += text;
  });
  return { code, output };
};

describe("on macOS and Linux", () => {
  it("links the shared files and starts Codex in Buzz's home", async () => {
    const fake = fakeHost();
    const launcher = new CodexLauncher(fake.host);
    await launcher.spawn("app-server", { args: ["--listen"] });
    for (const name of [
      "config.toml",
      "auth.json",
      "AGENTS.md",
      "rules",
      "skills",
    ])
      expect(fake.links.get(`${HOME}/${name}`)).toBe(`${SHARED}/${name}`);
    expect(fake.folders).toContain(`${SHARED}/skills`);
    expect(fake.spawned.at(-1)).toMatchObject({
      id: "codex",
      options: {
        version: "0.1.0",
        env: { CODEX_HOME: HOME },
        args: ["-c", `sqlite_home=${HOME}`, "app-server", "--listen"],
      },
    });
  });

  it("starts the release it is given, and the one now in use when its own was pruned", async () => {
    const fake = fakeHost();
    const launcher = new CodexLauncher(fake.host);
    await launcher.spawn("codex", { version: "0.2.0", args: ["--version"] });
    expect(fake.spawned.at(-1)?.options.version).toBe("0.2.0");
    fake.state.missing.add("0.1.0");
    fake.state.reads.push("0.1.0", "0.3.0");
    await launcher.spawn("codex");
    expect(fake.spawned.slice(-2).map((s) => s.options.version)).toEqual([
      "0.1.0",
      "0.3.0",
    ]);
  });

  it("names the releases its processes still run from until they exit", async () => {
    const fake = fakeHost();
    const launcher = new CodexLauncher(fake.host);
    let exit = (_code: number) => {};
    fake.state.exited = new Promise((resolve) => {
      exit = resolve;
    });
    await launcher.spawn("app-server");
    fake.state.exited = undefined;
    await launcher.spawn("codex", { version: "0.2.0", args: ["--version"] });
    await new Promise((resolve) => setTimeout(resolve));
    expect(launcher.runningReleases()).toEqual(["0.1.0"]);
    exit(0);
    await new Promise((resolve) => setTimeout(resolve));
    expect(launcher.runningReleases()).toEqual([]);
  });

  it("names a release while its process is starting, and not after it failed to", async () => {
    const fake = fakeHost();
    let names: string[] = [];
    const launcher: CodexLauncher = new CodexLauncher({
      ...fake.host,
      spawn: async (id, options) => {
        names = launcher.runningReleases();
        return fake.host.spawn(id, options);
      },
    });
    fake.state.missing.add("0.2.0");
    await expect(launcher.spawn("codex", { version: "0.2.0" })).rejects.toThrow(
      /not-installed/,
    );
    expect(names).toEqual(["0.2.0"]);
    expect(launcher.runningReleases()).toEqual([]);
  });

  it("reports Codex not installed", async () => {
    const fake = fakeHost({ current: null });
    await expect(new CodexLauncher(fake.host).spawn("codex")).rejects.toThrow(
      /not-installed/,
    );
  });

  it("hands a sign-in Codex wrote back to the shared home, then links it again", async () => {
    const fake = fakeHost();
    fake.put(`${SHARED}/auth.json`, "old", 10);
    fake.put(`${HOME}/auth.json`, "new", 20);
    await new CodexLauncher(fake.host).spawn("codex");
    expect(fake.text(`${SHARED}/auth.json`)).toBe("new");
    expect(fake.links.get(`${HOME}/auth.json`)).toBe(`${SHARED}/auth.json`);
    expect(fake.locks).toEqual([
      "lock codex-home.lock",
      "unlock codex-home.lock",
    ]);
  });

  it("sets up Buzz's home once when runs start at once", async () => {
    const fake = fakeHost();
    fake.put(`${SHARED}/auth.json`, "old", 10);
    fake.put(`${HOME}/auth.json`, "new", 20);
    const launcher = new CodexLauncher(fake.host);
    await Promise.all(Array.from({ length: 6 }, () => launcher.spawn("codex")));
    expect(fake.text(`${SHARED}/auth.json`)).toBe("new");
    expect(fake.links.get(`${HOME}/auth.json`)).toBe(`${SHARED}/auth.json`);
    expect(fake.links.get(`${HOME}/skills`)).toBe(`${SHARED}/skills`);
  });

  it("replaces a linked shared sign-in with its own file, never writing through the link", async () => {
    const fake = fakeHost();
    fake.links.set(`${SHARED}/auth.json`, "/dotfiles/auth.json");
    fake.put("/dotfiles/auth.json", "dotfile", 10);
    fake.put(`${HOME}/auth.json`, "new", 20);
    await new CodexLauncher(fake.host).spawn("codex");
    expect(fake.links.has(`${SHARED}/auth.json`)).toBe(false);
    expect(fake.text(`${SHARED}/auth.json`)).toBe("new");
    expect(fake.text("/dotfiles/auth.json")).toBe("dotfile");
  });

  it("doesn't hand back an empty sign-in, one Codex is still writing", async () => {
    const fake = fakeHost();
    fake.put(`${SHARED}/auth.json`, "old", 10);
    fake.put(`${HOME}/auth.json`, "", 20);
    await new CodexLauncher(fake.host).spawn("codex").catch(() => {});
    expect(fake.text(`${SHARED}/auth.json`)).toBe("old");
  });

  it("keeps a sign-in it failed to hand back, and hands it back next time", async () => {
    const fake = fakeHost();
    fake.state.failCopies = 1;
    fake.put(`${SHARED}/auth.json`, "old", 10);
    fake.put(`${HOME}/auth.json`, "new", 20);
    const launcher = new CodexLauncher(fake.host);
    await expect(launcher.spawn("codex")).rejects.toThrow(
      `couldn't save the Codex sign-in to ${SHARED}/auth.json`,
    );
    expect(fake.text(`${HOME}/auth.json`)).toBe("new");
    expect(fake.locks.at(-1)).toBe("unlock codex-home.lock");
    await launcher.spawn("codex");
    expect(fake.text(`${SHARED}/auth.json`)).toBe("new");
  });

  it("starts the release in use again only when its own was not installed", async () => {
    const fake = fakeHost();
    fake.state.spawnError = "permission denied";
    fake.state.reads.push("0.1.0", "0.2.0");
    await expect(new CodexLauncher(fake.host).spawn("codex")).rejects.toThrow(
      "permission denied",
    );
    expect(fake.spawned.filter((s) => s.id === "codex")).toHaveLength(1);
  });

  it("keeps a newer shared sign-in", async () => {
    const fake = fakeHost();
    fake.put(`${SHARED}/auth.json`, "newer", 30);
    fake.put(`${HOME}/auth.json`, "mine", 20);
    await new CodexLauncher(fake.host).spawn("codex");
    expect(fake.text(`${SHARED}/auth.json`)).toBe("newer");
  });

  it("refuses a file in the way of a link", async () => {
    const fake = fakeHost();
    fake.put(`${HOME}/config.toml`, "planted");
    const { error } = await settled(new CodexLauncher(fake.host).home());
    expect(error).toContain(`conflicts with ${HOME}/config.toml`);
    expect(fake.text(`${HOME}/config.toml`)).toBe("planted");
  });

  it.each(["rules", "auth.json"])(
    "refuses a real folder at %s",
    async (name) => {
      const fake = fakeHost();
      fake.folders.add(`${HOME}/${name}`);
      const { error } = await settled(new CodexLauncher(fake.host).home());
      expect(error).toContain(`conflicts with ${HOME}/${name}`);
    },
  );

  it("finds the shared home again when Buzz inherited its own", async () => {
    const fake = fakeHost({ codexHome: HOME });
    fake.links.set(`${HOME}/config.toml`, "/elsewhere/config.toml");
    expect(await new CodexLauncher(fake.host).home()).toBe(HOME);
    expect(fake.folders).toContain("/elsewhere/skills");
    const lost = fakeHost({ codexHome: HOME });
    const { error } = await settled(new CodexLauncher(lost.host).home());
    expect(error).toContain("must differ from the shared one");
  });

  it("finds the shared home again through a link above Buzz's data folder", async () => {
    const fake = fakeHost({ codexHome: `/real${HOME}` });
    fake.links.set(DATA, `/real${DATA}`);
    fake.links.set(`/real${HOME}/config.toml`, "/elsewhere/config.toml");
    fake.links.set(`${HOME}/config.toml`, "/elsewhere/config.toml");
    const { error } = await settled(new CodexLauncher(fake.host).home());
    expect(error).not.toContain("must differ");
    expect(fake.folders).toContain("/elsewhere/skills");
  });

  it("adopts a thread from the shared home", async () => {
    const fake = fakeHost();
    fake.put(`${SHARED}/sessions/2026/11/30/rollout-1-abc.jsonl`, "x\n", 5);
    await new CodexLauncher(fake.host).adopt("abc");
    expect(fake.text(`${HOME}/sessions/2026/11/30/rollout-1-abc.jsonl`)).toBe(
      "x\n",
    );
  });

  it("leaves a review home as it is when it is made again", async () => {
    const fake = fakeHost();
    const launcher = new CodexLauncher(fake.host);
    const first = await launcher.reviewHome();
    fake.put(`${STATE}/installation_id`, "id");
    const links = new Map(fake.links);
    expect(await launcher.reviewHome()).toEqual(first);
    expect(fake.links).toEqual(links);
    expect(decode(await fake.host.readFile(`${REVIEW}/installation_id`))).toBe(
      "id",
    );
  });

  it("makes the review home again, removing what was planted there", async () => {
    const fake = fakeHost();
    fake.put(`${REVIEW}/planted`, "x");
    fake.put(`${REVIEW}/workspace`, "ws\n");
    fake.links.set(`${REVIEW}/tmp`, "/elsewhere");
    fake.put(
      `${SHARED}/auth.json`,
      JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "ws" } }),
    );
    expect(await new CodexLauncher(fake.host).reviewHome()).toEqual({
      home: REVIEW,
      state: STATE,
      workspace: "ws",
    });
    expect(fake.files.has(`${REVIEW}/planted`)).toBe(false);
    expect(fake.links.get(`${REVIEW}/tmp`)).toBe(`${STATE}/tmp`);
    expect(fake.links.get(`${REVIEW}/auth.json`)).toBe(`${SHARED}/auth.json`);
  });

  it("signs in under the review home and leaves the sign-in for the shared one", async () => {
    const auth = JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { account_id: "ws_1" },
    });
    const fake = fakeHost({
      login: (home, files) => {
        expect(home).toBe(REVIEW);
        files.set(`${home}/auth.json`, { bytes: encode(auth), mtimeMs: 50 });
        return 0;
      },
    });
    fake.put(`${SHARED}/auth.json`, "old", 10);
    const launcher = new CodexLauncher(fake.host);
    expect((await signIn(launcher)).code).toBe(0);
    expect(fake.text(`${REVIEW}/workspace`)).toBe("ws_1\n");
    expect(fake.links.get(`${REVIEW}/auth.json`)).toBe(`${SHARED}/auth.json`);
    expect(fake.text(`${HOME}/auth.json`)).toBe(auth);
    expect(fake.text(`${SHARED}/auth.json`)).toBe("old");
    await launcher.spawn("codex");
    expect(fake.text(`${SHARED}/auth.json`)).toBe(auth);
  });

  it("signs in with the release it is given", async () => {
    const fake = fakeHost();
    await new CodexLauncher(fake.host).login(() => {}, undefined, "0.2.0");
    expect(fake.spawned.at(-1)?.options.version).toBe("0.2.0");
  });

  it("makes a review wait for a sign-in in progress", async () => {
    let finish = () => {};
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const auth = JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { account_id: "ws_1" },
    });
    const fake = fakeHost({
      login: async (home, files) => {
        await done;
        files.set(`${home}/auth.json`, { bytes: encode(auth), mtimeMs: 50 });
        return 0;
      },
    });
    // Signing in again, so the sign-in the review sees names the workspace.
    fake.put(`${SHARED}/auth.json`, auth, 10);
    const launcher = new CodexLauncher(fake.host);
    const login = signIn(launcher);
    await new Promise((resolve) => setTimeout(resolve, 0));
    let reviewed: unknown;
    const review = launcher.reviewHome().then((homes) => {
      reviewed = homes;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reviewed).toBeUndefined();
    finish();
    expect((await login).code).toBe(0);
    await review;
    expect(reviewed).toEqual({ home: REVIEW, state: STATE, workspace: "ws_1" });
  });

  it("names no review workspace for a sign-in from another workspace", async () => {
    const fake = fakeHost();
    fake.put(`${REVIEW}/workspace`, "ws_a\n");
    fake.put(
      `${SHARED}/auth.json`,
      JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "ws_b" } }),
    );
    expect(
      (await new CodexLauncher(fake.host).reviewHome()).workspace,
    ).toBeUndefined();
  });

  it("refuses an API-key sign-in for reviews, and still signs Codex in", async () => {
    const fake = fakeHost({
      login: (home, files) => {
        files.set(`${home}/auth.json`, {
          bytes: encode(JSON.stringify({ auth_mode: "apikey" })),
          mtimeMs: 50,
        });
        return 0;
      },
    });
    const { code, output: stderr } = await signIn(new CodexLauncher(fake.host));
    expect(code).toBe(0);
    expect(stderr).toContain("names no ChatGPT workspace");
    expect(fake.files.has(`${REVIEW}/workspace`)).toBe(false);
    expect(fake.files.has(`${HOME}/auth.json`)).toBe(true);
  });

  it("reports a sign-in Codex didn't save", async () => {
    const fake = fakeHost();
    fake.put(`${SHARED}/auth.json`, "old", 10);
    const { code, output: stderr } = await signIn(new CodexLauncher(fake.host));
    expect(code).toBe(1);
    expect(stderr).toContain("did not save a sign-in");
    expect(fake.text(`${SHARED}/auth.json`)).toBe("old");
  });

  it("keeps the shared sign-in when sign-in is cancelled", async () => {
    const fake = fakeHost({ login: () => 1 });
    fake.put(`${SHARED}/auth.json`, "old", 10);
    expect((await signIn(new CodexLauncher(fake.host))).code).toBe(1);
    expect(fake.text(`${SHARED}/auth.json`)).toBe("old");
    expect(fake.locks.at(-1)).toBe("unlock codex-home.lock");
  });

  it("starts no sign-in once it was stopped, and lets the lock go", async () => {
    const fake = fakeHost({ login: () => 0 });
    const stop = new AbortController();
    stop.abort();
    expect(
      await new CodexLauncher(fake.host).login(() => {}, stop.signal),
    ).toBe(null);
    expect(fake.spawned.some((s) => s.options.args?.includes("login"))).toBe(
      false,
    );
    expect(fake.locks.at(-1)).toBe("unlock codex-home.lock");
  });

  it("signs in under Buzz's home with the keyring", async () => {
    const homes: string[] = [];
    const fake = fakeHost({
      login: (home, _files, held) => {
        expect(held()).toBe(0);
        homes.push(home);
        return 0;
      },
    });
    fake.put(
      `${SHARED}/config.toml`,
      'cli_auth_credentials_store = "keyring"\n',
    );
    fake.put(`${REVIEW}/workspace`, "ws\n");
    const { code, output: stderr } = await signIn(new CodexLauncher(fake.host));
    expect(code).toBe(0);
    expect(homes).toEqual([HOME]);
    expect(stderr).toContain("keyring");
    expect(fake.files.has(`${REVIEW}/workspace`)).toBe(false);
    expect(fake.locks.filter((l) => l.startsWith("unlock"))).toHaveLength(
      fake.locks.filter((l) => l.startsWith("lock")).length,
    );
  });
});

describe("signing out", () => {
  it("signs out of the shared home before Buzz's, so no file Buzz's link names stays", async () => {
    const fake = fakeHost();
    fake.put(`${SHARED}/auth.json`, si("shared"));
    const launcher = new CodexLauncher(fake.host);
    await launcher.spawn("codex");
    expect(fake.links.get(`${HOME}/auth.json`)).toBe(`${SHARED}/auth.json`);
    expect(await launcher.logout(() => {})).toBe(0);
    expect(fake.logouts).toEqual([SHARED, HOME]);
    expect(fake.files.has(`${SHARED}/auth.json`)).toBe(false);
    expect(fake.links.has(`${HOME}/auth.json`)).toBe(false);
    expect(fake.locks.at(-1)).toBe("unlock codex-home.lock");
  });

  it("signs out of both homes when Codex keeps sign-ins in the keyring", async () => {
    const fake = fakeHost();
    fake.put(
      `${SHARED}/config.toml`,
      'cli_auth_credentials_store = "keyring"\n',
    );
    expect(await new CodexLauncher(fake.host).logout(() => {})).toBe(0);
    expect(fake.logouts).toEqual([SHARED, HOME]);
  });

  it("removes a sign-in Buzz's home holds that was not yet handed over", async () => {
    const fake = fakeHost();
    fake.put(`${HOME}/auth.json`, si("buzz"));
    expect(await new CodexLauncher(fake.host).logout(() => {})).toBe(0);
    expect(fake.files.has(`${SHARED}/auth.json`)).toBe(false);
    expect(fake.files.has(`${HOME}/auth.json`)).toBe(false);
  });

  it("still signs out of Buzz's home when the shared one fails, and fails", async () => {
    const fake = fakeHost({ logout: (home) => (home === SHARED ? 1 : 0) });
    expect(await new CodexLauncher(fake.host).logout(() => {})).toBe(1);
    expect(fake.logouts).toEqual([SHARED, HOME]);
  });

  it("removes both copies of the sign-in on Windows", async () => {
    const fake = fakeHost({ windows: true });
    fake.put(`${SHARED}/auth.json`, si("shared"), 20);
    const launcher = new CodexLauncher(fake.host);
    expect(await launcher.logout(() => {})).toBe(0);
    expect(fake.logouts).toEqual([SHARED, HOME]);
    expect(fake.files.has(`${SHARED}/auth.json`)).toBe(false);
    expect(fake.files.has(`${HOME}/auth.json`)).toBe(false);
    await launcher.dispose();
  });
});

describe("on Windows", () => {
  it("links the folders, copies the files in and records the shared home", async () => {
    const fake = fakeHost({ windows: true });
    fake.put(`${SHARED}/config.toml`, "model = 'x'\n", 10);
    fake.put(`${SHARED}/auth.json`, si("shared"), 20);
    await new CodexLauncher(fake.host).spawn("codex");
    expect(fake.links.get(`${HOME}/skills`)).toBe(`${SHARED}/skills`);
    expect(fake.links.has(`${HOME}/auth.json`)).toBe(false);
    expect(fake.text(`${HOME}/config.toml`)).toBe("model = 'x'\n");
    expect(fake.text(`${HOME}/auth.json`)).toBe(si("shared"));
    expect(fake.text(`${HOME}/.shared-home`)).toBe(`${SHARED}\n`);
    expect(fake.text(`${HOME}/.synced`)).toBe(
      '{"ours":[17,20],"theirs":[17,20]}',
    );
  });

  it("keeps the sign-ins in step while Codex runs, locking only for a change", async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeHost({ windows: true });
      let exit = (_code: number) => {};
      fake.state.exited = new Promise((resolve) => {
        exit = resolve;
      });
      fake.put(`${SHARED}/auth.json`, si("old"), 10);
      const launcher = new CodexLauncher(fake.host);
      await launcher.spawn("app-server");
      const locks = fake.locks.length;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(fake.locks.length).toBe(locks);

      fake.put(`${SHARED}/auth.json`, si("user refresh"), 5);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(fake.text(`${HOME}/auth.json`)).toBe(si("user refresh"));
      fake.put(`${HOME}/auth.json`, si("buzz refresh"), 4);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(fake.text(`${SHARED}/auth.json`)).toBe(si("buzz refresh"));

      // Once more when Codex exits, then no more.
      fake.put(`${HOME}/auth.json`, si("last refresh"));
      exit(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.text(`${SHARED}/auth.json`)).toBe(si("last refresh"));
      fake.put(`${SHARED}/auth.json`, si("later"));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fake.text(`${HOME}/auth.json`)).toBe(si("last refresh"));
    } finally {
      vi.useRealTimers();
    }
  });

  /** A running Windows Codex whose first background check is held at its
   * look at `.synced`, so the test acts while it is in flight. */
  async function heldCheck() {
    const fake = fakeHost({ windows: true });
    let exit = (_code: number) => {};
    fake.state.exited = new Promise((resolve) => {
      exit = resolve;
    });
    fake.put(`${SHARED}/auth.json`, si("old"), 10);
    const launcher = new CodexLauncher(fake.host);
    await launcher.spawn("app-server");
    fake.state.exited = new Promise(() => {});
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stat = fake.host.stat;
    let gated = true;
    (fake.host as { stat: typeof stat }).stat = async (path: string) => {
      if (gated && path.endsWith(".synced")) {
        // Only the check in flight waits; what the test starts doesn't.
        gated = false;
        await gate;
      }
      return stat(path);
    };
    await vi.advanceTimersByTimeAsync(3_000);
    expect(gated).toBe(false);
    return { launcher, exit, release };
  }

  it("starts no second loop when Codex restarts during a check", async () => {
    vi.useFakeTimers();
    try {
      const { launcher, exit, release } = await heldCheck();
      exit(0);
      await launcher.spawn("app-server");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(vi.getTimerCount()).toBe(0);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      await launcher.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops checking when Codex exits during a check", async () => {
    vi.useFakeTimers();
    try {
      const { exit, release } = await heldCheck();
      exit(0);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays stopped when disposed during a check held past the interval", async () => {
    vi.useFakeTimers();
    try {
      const { launcher, release } = await heldCheck();
      const disposed = launcher.dispose();
      await vi.advanceTimersByTimeAsync(5_000);
      release();
      await disposed;
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops the sync on dispose after one last one", async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeHost({ windows: true });
      fake.state.exited = new Promise(() => {});
      fake.put(`${SHARED}/auth.json`, si("old"), 10);
      const launcher = new CodexLauncher(fake.host);
      await launcher.spawn("app-server");
      fake.put(`${HOME}/auth.json`, si("refreshed"));
      await launcher.dispose();
      expect(fake.text(`${SHARED}/auth.json`)).toBe(si("refreshed"));
      fake.put(`${SHARED}/auth.json`, si("later"));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fake.text(`${HOME}/auth.json`)).toBe(si("refreshed"));
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["skills", "auth.json"])(
    "refuses a real folder at %s",
    async (name) => {
      const fake = fakeHost({ windows: true });
      fake.folders.add(`${HOME}/${name}`);
      const { error } = await settled(new CodexLauncher(fake.host).home());
      expect(error).toContain(`conflicts with ${HOME}/${name}`);
    },
  );

  it("reads a linked shared config.toml instead of copying the link", async () => {
    const fake = fakeHost({ windows: true });
    fake.links.set(`${SHARED}/config.toml`, "/dotfiles/config.toml");
    fake.put("/dotfiles/config.toml", "model = 'x'\n", 10);
    await new CodexLauncher(fake.host).spawn("codex");
    expect(fake.text(`${HOME}/config.toml`)).toBe("model = 'x'\n");
    expect(fake.text("/dotfiles/config.toml")).toBe("model = 'x'\n");
  });

  it("refuses a security review, which needs file links", async () => {
    const fake = fakeHost({ windows: true });
    const { error } = await settled(new CodexLauncher(fake.host).reviewHome());
    expect(error).toContain("aren't available on Windows");
  });

  it("refuses a folder link to anywhere else", async () => {
    const fake = fakeHost({ windows: true });
    fake.links.set(`${HOME}/rules`, "/elsewhere");
    const { error } = await settled(new CodexLauncher(fake.host).home());
    expect(error).toContain(`conflicts with ${HOME}/rules`);
  });

  it("signs in a temporary home and hands the sign-in back", async () => {
    const fake = fakeHost({
      windows: true,
      login: (home, files) => {
        expect(home).toMatch(new RegExp(`^${DATA}/codex-login/\\d+-\\w+$`));
        files.set(`${home}/auth.json`, {
          bytes: encode(si("new")),
          mtimeMs: 99,
        });
        return 0;
      },
    });
    fake.put(`${SHARED}/auth.json`, si("old"), 10);
    expect((await signIn(new CodexLauncher(fake.host))).code).toBe(0);
    expect(fake.text(`${SHARED}/auth.json`)).toBe(si("new"));
    expect(
      [...fake.folders].some((p) => p.startsWith(`${DATA}/codex-login/`)),
    ).toBe(false);
  });
});

it("reads files and resolves the workspace", async () => {
  const fake = fakeHost();
  fake.state.readFile = async (path, options) => {
    expect(options).toEqual({ cwd: "/w" });
    return encode(path === "a.txt" ? "hi" : "");
  };
  const launcher = new CodexLauncher(fake.host);
  expect(decode(await launcher.readFile("a.txt", "/w"))).toBe("hi");
  expect(await launcher.resolveWorkspace("~")).toBe("/user");
});
