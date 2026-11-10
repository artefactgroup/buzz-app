// Buzz's own Codex home and how its copy of Codex starts, over the host's
// file commands, on every OS.
//
// Buzz keeps its own Codex home, beside the releases, so its conversations
// stay out of the user's Codex history, and the Codex app, which holds a
// writer lock on each recent thread it reopens, can't block them. On macOS and
// Linux it links in only the settings, sign-in and instructions, and never
// replaces a file in the way. Windows can link only folders, so there Buzz
// copies the files in and keeps the sign-in in step while Codex runs
// (`syncSignIn`).
import {
  bundledFileWrites,
  type HostCopyOptions,
  type HostFileWrites,
  type HostManaged,
  type HostProcess,
  type HostProcessOptions,
} from "../../features/host/service";
import {
  adoptThread,
  type HomeFiles,
  join,
  signIn,
  syncSettings,
  signInChanged,
  syncSignIn,
  usesKeyring,
} from "./home";
import type { PluginModule } from "../../plugins/api";
import type { Spawn } from "./rpc";
import { chatgptWorkspace } from "./steps";

/** The host commands Codex's home and launch use. */
export type LauncherHost = Readonly<{
  spawn: Spawn;
  managed: HostManaged;
  windows: boolean;
  privateFolder(name: string): Promise<string>;
  envFolder(processId: string, name: string): Promise<string | null>;
  resolveDirectory(
    path: string,
    options?: Readonly<{ create?: boolean }>,
  ): Promise<string>;
  stat(path: string): Promise<Readonly<{ size: number; mtimeMs: number }>>;
  readFile(
    path: string,
    options?: Readonly<{ cwd?: string }>,
  ): Promise<Uint8Array>;
  writeFile(path: string, bytes: Uint8Array): Promise<void>;
  copyFile(
    from: string,
    to: string,
    options?: HostCopyOptions,
  ): Promise<boolean>;
  removeFile(path: string): Promise<void>;
  deletePrivate(path: string): Promise<void>;
  link(target: string, path: string): Promise<void>;
  readLink(path: string): Promise<string | null>;
  listFiles(
    dir: string,
    options: Readonly<{ suffix: string }>,
  ): Promise<readonly Readonly<{ path: string }>[]>;
  listEntries(dir: string): Promise<readonly string[]>;
}>;

/** What Buzz's home links to, or on Windows copies, from the shared one. */
const LINKED = ["config.toml", "auth.json", "AGENTS.md", "rules", "skills"];
const FOLDERS = ["rules", "skills"];
/** Windows only: the shared home Buzz's home was made from, for a Buzz
 * started from a Buzz Codex agent, which inherits Buzz's `CODEX_HOME`. */
const SHARED_MARK = ".shared-home";
/** What a review home may hold, linked to its state folder or, for the
 * sign-in, the shared one; and the workspace a Buzz sign-in recorded. */
const REVIEW_LINKS = ["auth.json", "installation_id", ".sandbox_migration"];
const REVIEW_FOLDERS = ["tmp", ".tmp"];
const HOME_LOCK = "codex-home.lock";
/** Windows: how often a running Codex's sign-in is checked against the
 * shared one. */
const SIGN_IN_SYNC_MS = 3_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const missing = (error: unknown) =>
  /No such file|not found|cannot find/i.test(String(error));
const notAFile = (error: unknown) => /is not a file/i.test(String(error));

/** The host's file commands as `HomeFiles`. */
export function homeFiles(host: LauncherHost): HomeFiles {
  return {
    stat: (path) =>
      host.stat(path).then(
        ({ size, mtimeMs }) => ({ size, mtimeMs }),
        (error) => {
          if (missing(error)) return null;
          // A real folder where Buzz keeps a file or a link.
          if (notAFile(error))
            throw new Error(`Buzz's Codex setup conflicts with ${path}`);
          throw error;
        },
      ),
    readFile: (path) => host.readFile(path),
    writeFile: (path, bytes) => host.writeFile(path, bytes),
    copyFile: (from, to, options) => host.copyFile(from, to, options),
    remove: (path) => host.removeFile(path),
    deletePrivate: (path) => host.deletePrivate(path),
    listFiles: (dir, options) => host.listFiles(dir, options),
  };
}

const sameFolder = (windows: boolean, a: string, b: string) => {
  const plain = (path: string) => {
    const trimmed = path.replace(/^\\\\\?\\/, "").replace(/[\\/]+$/, "");
    return windows ? trimmed.replaceAll("/", "\\").toLowerCase() : trimmed;
  };
  return plain(a) === plain(b);
};

export class CodexLauncher {
  private readonly files: HomeFiles;
  /** Windows: the homes the last `prepare` found, the Codex processes running
   * in them, and the pending sign-in sync. */
  private homes: { home: string; shared: string } | undefined;
  private running = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private tick: Promise<void> | undefined;
  private disposed = false;
  /** Releases a Codex process started here is still running, with counts. */
  private readonly live = new Map<string, number>();

  constructor(private readonly host: LauncherHost) {
    this.files = homeFiles(host);
  }

  /** Windows: keeps a running Codex's sign-in and the shared one in step, so
   * a refresh on either side reaches the other before its single-use token
   * is spent again. Syncs once more when it exits. */
  private watch(process: HostProcess) {
    if (!this.host.windows) return process;
    this.running++;
    this.schedule();
    void process.exited.finally(() => {
      if (!--this.running) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
      void this.finalSync();
    });
    return process;
  }

  /** One loop at a time: the next check waits for the one in flight. */
  private schedule() {
    if (this.timer || this.tick || this.disposed || !this.running) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.tick = this.syncNow().finally(() => {
        this.tick = undefined;
        this.schedule();
      });
    }, SIGN_IN_SYNC_MS);
  }

  private async finalSync() {
    await this.tick;
    await this.syncNow();
  }

  /** A best-effort sign-in sync, taking the lock only when one changed. */
  private async syncNow() {
    const homes = this.homes;
    if (!homes) return;
    try {
      const { home, shared } = homes;
      if (!(await signInChanged(this.files, home, shared))) return;
      const unlock = await this.lock();
      try {
        await syncSignIn(this.files, home, shared);
      } finally {
        await unlock();
      }
    } catch {
      // The next check, or the next start, tries again.
    }
  }

  /** Stops the sign-in sync after one last one. */
  async dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.finalSync();
  }

  private async lock() {
    return this.host.managed.lock("codex", HOME_LOCK);
  }

  /** The user's Codex home, as Codex itself would find it. */
  private async shared(home: string) {
    const set = await this.host.envFolder("codex", "CODEX_HOME");
    // Both canonical, so a link above Buzz's data folder can't hide a match.
    home = await this.host
      .resolveDirectory(home, { create: false })
      .catch(() => home);
    let shared = await this.host.resolveDirectory(set ?? "~/.codex");
    // A Buzz started from a Buzz Codex agent inherits this home. Its shared
    // home is the one its settings came from.
    if (sameFolder(this.host.windows, shared, home)) {
      const from = this.host.windows
        ? await this.files
            .readFile(join(home, SHARED_MARK))
            .then((bytes) => decoder.decode(bytes).trim())
            .catch(() => "")
        : /^(\/.+)\/config\.toml$/.exec(
            (await this.host.readLink(join(home, "config.toml"))) ?? "",
          )?.[1];
      if (from)
        shared = await this.host
          .resolveDirectory(from, { create: false })
          .catch(() => shared);
    }
    if (sameFolder(this.host.windows, shared, home))
      throw new Error("Buzz's Codex home must differ from the shared one");
    return shared;
  }

  /** Makes Buzz's home ready to start Codex in, and returns it with the
   * shared home. */
  async prepare() {
    const home = await this.host.privateFolder("codex-home");
    const shared = await this.shared(home);
    // Codex can't make its skills folder through a link to nothing.
    for (const name of FOLDERS)
      await this.host
        .resolveDirectory(join(shared, name))
        .catch(() => undefined);
    if (this.host.windows) {
      await this.prepareCopies(home, shared);
      this.homes = { home, shared };
    } else await this.prepareLinks(home, shared);
    return { home, shared };
  }

  /** macOS and Linux: links, and a sign-in Codex wrote here handed back. */
  private async prepareLinks(home: string, shared: string) {
    const auth = join(home, "auth.json");
    // `codex login` signs out first, removing the link, so signing in from
    // Buzz leaves a file here. It replaces the shared sign-in, which that
    // revoked, unless the shared one is newer. Under the lock, so runs
    // starting at once hand it over once. An empty file is one Codex is
    // still writing. The size comes first: another run may link this file
    // meanwhile, and the link makes the size the shared one's.
    const written = async () =>
      ((await this.files.stat(auth))?.size ?? 0) > 0 &&
      (await this.host.readLink(auth)) === null;
    if (await written()) {
      const unlock = await this.lock();
      try {
        if (await written()) {
          const ours = await this.files.stat(auth);
          const theirs = await this.files.stat(join(shared, "auth.json"));
          if (!(theirs && ours && theirs.mtimeMs > ours.mtimeMs)) {
            await this.files
              .copyFile(auth, join(shared, "auth.json"), {
                keepMtime: true,
                replaceLink: true,
              })
              .catch(() => {
                throw new Error(
                  `Buzz couldn't save the Codex sign-in to ${join(shared, "auth.json")}`,
                );
              });
          }
          await this.files.remove(auth);
        }
      } finally {
        await unlock();
      }
    }
    for (const name of LINKED) {
      const path = join(home, name);
      const target = join(shared, name);
      // `link` refuses anything there, a link another run just made too.
      let linked = await this.host.readLink(path);
      if (linked === null) {
        await this.host.link(target, path).catch(() => undefined);
        linked = await this.host.readLink(path);
      }
      if (linked !== target)
        throw new Error(`Buzz's Codex setup conflicts with ${path}`);
    }
  }

  /** Windows: folder links (junctions), and copies kept in step. */
  private async prepareCopies(home: string, shared: string) {
    const unlock = await this.lock();
    try {
      for (const name of FOLDERS) {
        const path = join(home, name);
        const target = join(shared, name);
        let linked = await this.host.readLink(path);
        if (linked === null && !(await this.files.stat(path))) {
          await this.host.link(target, path);
          linked = await this.host.readLink(path);
        }
        if (linked === null || !sameFolder(true, linked, target))
          throw new Error(`Buzz's Codex setup conflicts with ${path}`);
      }
      await this.files.writeFile(
        join(home, SHARED_MARK),
        encoder.encode(`${shared}\n`),
      );
      await syncSettings(this.files, home, shared);
      await syncSignIn(this.files, home, shared);
    } finally {
      await unlock();
    }
  }

  /** Starts Buzz's Codex in its home, as the given release or the one in
   * use. Builds that switched after `current` was read may have pruned it;
   * then the one in use now starts. */
  private async codex(
    home: string,
    args: readonly string[],
    options: HostProcessOptions | undefined,
    env: Readonly<Record<string, string | null>> = { CODEX_HOME: home },
  ) {
    const start = async (version: string | null) => {
      if (!version) throw new Error("not-installed: Codex is not installed");
      // Counted before the spawn, so a switch meanwhile keeps this release.
      this.live.set(version, (this.live.get(version) ?? 0) + 1);
      const release = () => {
        const left = (this.live.get(version) ?? 1) - 1;
        if (left) this.live.set(version, left);
        else this.live.delete(version);
      };
      try {
        const process = await this.host.spawn("codex", {
          ...options,
          version,
          env: { ...options?.env, ...env },
          args: [...args, ...(options?.args ?? [])],
        });
        void process.exited.finally(release);
        return process;
      } catch (error) {
        release();
        throw error;
      }
    };
    if (options?.version) return start(options.version);
    const version = await this.host.managed.current("codex");
    try {
      return await start(version);
    } catch (error) {
      const now = await this.host.managed.current("codex");
      if (!/not.installed/i.test(String(error)) || now === version) throw error;
      return start(now);
    }
  }

  /** Releases still running here, which switching to a newer one must not
   * remove: a server keeps loading helpers such as its code-mode host from
   * its own release folder. */
  runningReleases(): string[] {
    return [...this.live.keys()];
  }

  /** `codex` and `app-server` in Buzz's home; other processes start as
   * declared. */
  readonly spawn: Spawn = async (id, options) => {
    if (id !== "codex" && id !== "app-server")
      return this.host.spawn(id, options);
    const { home } = await this.prepare();
    const sqlite = ["-c", `sqlite_home=${home}`];
    return this.watch(
      await this.codex(
        home,
        id === "codex" ? sqlite : [...sqlite, "app-server"],
        options,
      ),
    );
  };

  /** Buzz's Codex home, made ready. */
  async home() {
    return (await this.prepare()).home;
  }

  /** Copies `threadId` from the user's Codex home, if it is there. */
  async adopt(threadId: string) {
    const { home, shared } = await this.prepare();
    await adoptThread(this.files, home, shared, threadId);
  }

  /** Buzz's review home made again, its state folder, and the ChatGPT
   * workspace a Buzz sign-in recorded, while the sign-in still names it. */
  async reviewHome() {
    const { shared } = await this.prepare();
    const unlock = await this.lock();
    try {
      const { review, state } = await this.review(shared);
      return { home: review, state, workspace: await this.workspace(review) };
    } finally {
      await unlock();
    }
  }

  /** The absolute folder `cwd` names, which must exist. */
  resolveWorkspace(cwd: string) {
    return this.host.resolveDirectory(cwd, { create: false });
  }

  /** A file's bytes; a relative `path` is under `cwd`. */
  readFile(path: string, cwd?: string) {
    return this.host.readFile(path, cwd ? { cwd } : {});
  }

  /** Signs Codex in, with its output to `onOutput`, until it exits or
   * `signal` stops it; resolves its exit code. */
  async login(
    onOutput: (text: string) => void,
    signal?: AbortSignal,
    version?: string,
  ): Promise<number | null> {
    try {
      return await this.signIn(onOutput, signal, version);
    } catch (error) {
      onOutput(`${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }

  /** Signs Codex out of the shared home, then Buzz's, so it also signs out
   * the Codex CLI, with its output to `onOutput`; resolves the first failing
   * exit code, or 0. On macOS and Linux Codex removes Buzz's link to the
   * shared sign-in, never the file it names, so the shared one goes first.
   * With the keyring, each home has its own entry for its `codex logout` to
   * remove. Buzz's home signs out even when the shared one fails. Under the
   * home lock, so no launch or sign-in sync hands a sign-in back meanwhile. */
  async logout(onOutput: (text: string) => void): Promise<number | null> {
    try {
      const { home, shared } = await this.prepare();
      const version = await this.host.managed.current("codex");
      if (!version) {
        onOutput("Codex is not installed\n");
        return 127;
      }
      const unlock = await this.lock();
      try {
        let failed: number | null = 0;
        for (const at of [shared, home]) {
          const process = await this.codex(
            home,
            ["logout"],
            { version, onStdout: onOutput, onStderr: onOutput },
            { CODEX_HOME: at },
          );
          const code = await process.exited;
          if (code !== 0 && failed === 0) failed = code;
        }
        return failed;
      } finally {
        await unlock();
      }
    } catch (error) {
      onOutput(`${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }

  /** Makes Buzz's review home again: the security plugin keeps it read-only
   * to every contained worker, so nothing one writes can reach a review. It
   * holds only the sign-in, the workspace a Buzz sign-in recorded, and the
   * names Codex must write at startup, linked to a state folder. Anything
   * else, such as a file planted before the plugin protected it, goes. Under
   * the home lock, so a review never relinks a sign-in still being made. */
  private async review(shared: string) {
    // Reviews link files, which Windows allows only in Developer Mode.
    if (this.host.windows)
      throw new Error("Codex security reviews aren't available on Windows");
    const state = await this.host.privateFolder("codex-review-state");
    const review = await this.host.privateFolder("codex-review-home");
    for (const name of REVIEW_FOLDERS)
      await this.host.resolveDirectory(join(state, name));
    const kept = new Set([...REVIEW_LINKS, ...REVIEW_FOLDERS]);
    for (const name of await this.host.listEntries(review)) {
      const path = join(review, name);
      if (kept.has(name)) continue;
      if (
        name === "workspace" &&
        (await this.host.readLink(path)) === null &&
        (await this.files.stat(path).catch(() => null))
      )
        continue;
      await this.host.deletePrivate(path);
    }
    for (const name of [...REVIEW_LINKS, ...REVIEW_FOLDERS]) {
      const path = join(review, name);
      const target =
        name === "auth.json" ? join(shared, name) : join(state, name);
      if ((await this.host.readLink(path)) === target) continue;
      await this.host.deletePrivate(path);
      await this.host.link(target, path);
    }
    return { review, state };
  }

  /** The workspace the review sign-in recorded, while the sign-in still
   * names it. Codex enforces it; this only says where to sign in again. */
  private async workspace(review: string) {
    const read = (name: string) =>
      this.files
        .readFile(join(review, name))
        .then((bytes) => decoder.decode(bytes))
        .catch(() => "");
    const workspace = (await read("workspace")).trim();
    return workspace && chatgptWorkspace(await read("auth.json")) === workspace
      ? workspace
      : undefined;
  }

  private async signIn(
    err: (text: string) => void,
    signal: AbortSignal | undefined,
    pinned: string | undefined,
  ): Promise<number | null> {
    const { home, shared } = await this.prepare();
    const version = pinned ?? (await this.host.managed.current("codex"));
    if (!version) {
      err("Codex is not installed\n");
      return 127;
    }
    const run = async (
      args: readonly string[],
      env: Readonly<Record<string, string | null>>,
    ) => {
      if (signal?.aborted) return null;
      const process = await this.codex(
        home,
        args,
        { version, onStdout: err, onStderr: err },
        env,
      );
      const stop = () => void process.kill();
      signal?.addEventListener("abort", stop, { once: true });
      if (signal?.aborted) stop();
      try {
        return await process.exited;
      } finally {
        signal?.removeEventListener("abort", stop);
      }
    };
    if (this.host.windows) {
      let code: number | null = 0;
      const signedIn = await signIn(
        {
          files: this.files,
          privateFolder: (name) => this.host.privateFolder(name),
          makeFolder: (path) => this.host.resolveDirectory(path),
          listEntries: (dir) => this.host.listEntries(dir),
          lock: () => this.lock(),
          login: async (at) => {
            code = await run(
              at === home ? ["-c", `sqlite_home=${home}`, "login"] : ["login"],
              { CODEX_HOME: at },
            );
            return code === 0;
          },
        },
        home,
        shared,
      );
      if (!signedIn && code === 0) {
        err("Codex did not save a sign-in\n");
        return 1;
      }
      return code;
    }
    const held = await this.lock();
    let locked = true;
    const unlock = async () => {
      if (locked) await held();
      locked = false;
    };
    try {
      const { review } = await this.review(shared);
      // Codex set to keep sign-ins in the keyring reads only the one saved
      // for its home, so that sign-in is made in Buzz's home. Reviews read
      // only a file, so they refuse it.
      if (await usesKeyring(this.files, shared)) {
        await this.host.deletePrivate(join(review, "workspace"));
        err(
          "Codex security reviews can't use a sign-in kept in the keyring.\n",
        );
        await unlock();
        return run(["-c", `sqlite_home=${home}`, "login"], {
          CODEX_HOME: home,
        });
      }
      // Codex signs out first, revoking the sign-in it finds, so it must not
      // find the shared one: a cancelled sign-in would sign Codex out
      // everywhere. The new sign-in is written here, where no contained
      // worker can change it before its workspace is read.
      const made = join(review, "auth.json");
      await this.host.deletePrivate(made);
      const code = await run(["login"], { CODEX_HOME: review });
      if (code !== 0) return code;
      if (
        (await this.host.readLink(made)) !== null ||
        !((await this.files.stat(made))?.size ?? 0)
      ) {
        err("Codex did not save a sign-in\n");
        return 1;
      }
      const workspace = chatgptWorkspace(
        decoder.decode(await this.files.readFile(made)),
      );
      if (workspace)
        await this.files.writeFile(
          join(review, "workspace"),
          encoder.encode(`${workspace}\n`),
        );
      else {
        await this.host.deletePrivate(join(review, "workspace"));
        err(
          "Codex security reviews can't use this sign-in: it names no ChatGPT workspace.\n",
        );
      }
      // As a sign-in made in Buzz's home, which the next launch hands to the
      // shared one.
      // One step, replacing a link another launch may have made meanwhile.
      await this.files.copyFile(made, join(home, "auth.json"), {
        keepMtime: true,
        replaceLink: true,
      });
      await this.host.deletePrivate(made);
      await this.host.link(join(shared, "auth.json"), made);
      return 0;
    } finally {
      await unlock();
    }
  }
}

/** What the runtime asks of Buzz's Codex home. */
export type CodexHome = Pick<
  CodexLauncher,
  "home" | "adopt" | "resolveWorkspace" | "readFile"
>;

type Host = Parameters<PluginModule["apply"]>[0]["host"];

/** Buzz's Codex launcher, when the host has every command it needs. */
export function codexLauncher(
  host: Host,
  writes: HostFileWrites | undefined = bundledFileWrites(host),
) {
  const {
    spawn,
    managed,
    privateFolder,
    envFolder,
    resolveDirectory,
    stat,
    readFile,
    readLink,
    listFiles,
    listEntries,
  } = host;
  if (
    !writes ||
    !spawn ||
    !managed ||
    !privateFolder ||
    !envFolder ||
    !resolveDirectory ||
    !stat ||
    !readFile ||
    !readLink ||
    !listFiles ||
    !listEntries
  )
    return undefined;
  const bind = <F extends (...args: never[]) => unknown>(f: F) =>
    f.bind(host) as F;
  return new CodexLauncher({
    ...writes,
    spawn: bind(spawn),
    managed,
    windows: /Win/i.test(navigator.platform),
    privateFolder: bind(privateFolder),
    envFolder: bind(envFolder),
    resolveDirectory: bind(resolveDirectory),
    stat: bind(stat),
    readFile: bind(readFile),
    readLink: bind(readLink),
    listFiles: bind(listFiles),
    listEntries: bind(listEntries),
  });
}
