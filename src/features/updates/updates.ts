import { invoke, isTauri } from "@tauri-apps/api/core";
import { check, Update } from "@tauri-apps/plugin-updater";

export type UpdateChannel = { id: string; label: string };
export type UpdateChannelConfig = {
  channels: UpdateChannel[];
  default: string;
  /** The channels whose ready updates install without a click, as the
   * person launching Buzz listed them. */
  automatic?: string[];
};
const CHANNEL_KEY = "buzz-update-channel.v1";

export type UpdateStatus =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "up-to-date" }
  | { state: "blocked"; version: string }
  | { state: "unavailable" }
  | { state: "available"; version: string }
  | { state: "downloading" }
  | { state: "ready"; version: string; isOlder: boolean }
  // `version` is the release the current step works on: the shown one while
  // checking and installing, a newer one while it downloads.
  | {
      state: "installing";
      version: string;
      isOlder: boolean;
      step: InstallStep;
    }
  | { state: "error"; message: string };

// "restarting": an unattended install finished and waits for idle agents.
export type InstallStep =
  | "checking"
  | "downloading"
  | "installing"
  | "restarting";

/** How an unattended install holds local agents. Each refuses with null when
 * a guard asks to wait; otherwise its release gives the hold back. */
export type AgentAdmission = {
  /** Holds queued work from starting during the install. */
  install: () => (() => void) | null;
  /** Refuses new work until Buzz quits. Call the release if the restart
   * does not happen. */
  restart: () => Promise<(() => unknown) | null>;
};

/** A check run while an update waits; the waiting update stays installable. */
export type RefreshStatus =
  | { state: "checking" }
  | { state: "downloading"; version: string }
  | { state: "newest" }
  | { state: "error"; message: string }
  | null;

/** The subset of the Tauri updater handle this owner uses. */
export type UpdateHandle = {
  version: string;
  isOlder?: boolean;
  download(onEvent: undefined, options: { timeout: number }): Promise<void>;
  install(): Promise<void>;
  close(): Promise<void>;
};

type BlockedUpdate = { blocked: true; version: string };

export function blockedUpdateMessage(version: string) {
  return `Buzz can’t confirm that version ${version} will keep your Attention history. Check again for a compatible release.`;
}

export type UpdatePlatform = {
  desktop: boolean;
  channels?(): Promise<UpdateChannelConfig | null>;
  check(
    channel?: string,
    allowOlder?: boolean,
  ): Promise<UpdateHandle | BlockedUpdate | null>;
  relaunch(): Promise<void>;
  /** Holds the restart of an unattended install: false while a terminal
   * session is open; otherwise no new one starts until the restart or
   * `releaseRestart`. */
  reserveRestart?(): Promise<boolean>;
  releaseRestart?(): Promise<void>;
};

export const BACKGROUND_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
// Native request deadlines, so a stalled server cannot pin a check or download.
// The updater does not carry the check timeout over to the download.
export const UPDATE_CHECK_TIMEOUT_MS = 30 * 1000;
export const UPDATE_DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
// Neither a background nor a manual check replaces an update in progress. A
// ready update keeps waiting while checks look for a newer one.
const CHECK_BLOCKED_STATES = new Set<UpdateStatus["state"]>([
  "available",
  "downloading",
  "installing",
]);

const tauriPlatform: UpdatePlatform = {
  desktop: isTauri(),
  channels: () => invoke("update_channels"),
  check: async (channel, allowOlder) => {
    if (channel) {
      const metadata = await invoke<
        | (ConstructorParameters<typeof Update>[0] & { isOlder?: boolean })
        | BlockedUpdate
        | null
      >("update_channel_check", { channel, allowOlder });
      if (!metadata) return null;
      if ("blocked" in metadata) return metadata;
      const update = new Update(metadata);
      return metadata.isOlder
        ? Object.assign(update, { isOlder: true })
        : update;
    }
    return check({
      headers: { "Cache-Control": "no-cache" },
      timeout: UPDATE_CHECK_TIMEOUT_MS,
    });
  },
  // Exits as Quit does, which stops local agents without asking, then opens
  // Buzz again.
  relaunch: () => invoke("update_restart"),
  reserveRestart: () => invoke("update_reserve_restart"),
  releaseRestart: () => invoke("update_release_restart"),
};

/** SemVer precedence, ignoring build metadata; positive when `a` is newer. */
function compareVersions(a: string, b: string) {
  const parse = (version: string) => {
    const [core = "", pre] = (version.split("+")[0] ?? "").split(/-(.*)/);
    return [core.split("."), pre ? pre.split(".") : []] as const;
  };
  const [coreA, preA] = parse(a);
  const [coreB, preB] = parse(b);
  for (let i = 0; i < 3; i++) {
    const difference = Number(coreA[i] ?? 0) - Number(coreB[i] ?? 0);
    if (difference) return difference;
  }
  // A release outranks its prereleases.
  if (!preA.length || !preB.length) return preB.length - preA.length;
  for (let i = 0; i < Math.max(preA.length, preB.length); i++) {
    const x = preA[i];
    const y = preB[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const numericX = /^\d+$/.test(x);
    const numericY = /^\d+$/.test(y);
    if (numericX && numericY) return Number(x) - Number(y);
    if (numericX !== numericY) return numericX ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

const toErrorMessage = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

// Builds without updater configuration do not register the native plugin.
const isUpdaterUnavailable = (message: string) =>
  message.includes("plugin updater not found") ||
  message.includes("not initialized");

export const MOVE_TO_APPLICATIONS =
  "Buzz can't update itself where it's running. Quit Buzz, move it to your Applications folder, and open it from there.";

/** App-wide update lifecycle: background checks, download, install and relaunch. */
export function createUpdates(
  platform: UpdatePlatform = tauriPlatform,
  host: Window | undefined = typeof window === "undefined" ? undefined : window,
) {
  let status: UpdateStatus = { state: "idle" };
  let channelsLoaded = false;
  let channelState = {
    channels: [] as UpdateChannel[],
    selected: "",
    error: null as string | null,
  };
  let automaticChannels: readonly string[] = [];
  let revision = 0;
  let disposed = false;
  let update: UpdateHandle | null = null;
  let checkInFlight = false;
  /** Settles when the check in flight does, with whether it completed. */
  let checkSettled: Promise<boolean> | null = null;
  let downloadInFlight = false;
  let installInFlight = false;
  let manualResultRequested = false;
  let refresh: RefreshStatus = null;
  // A newer release downloading behind a ready one. An install that claims it
  // takes over its handle and decides whether to keep or close it.
  type Replacement = {
    revision: number;
    handle: UpdateHandle;
    download: Promise<void>;
    claimed: boolean;
  };
  let replacement: Replacement | null = null;
  let inlineViews = 0;
  let noticeRecovery = false;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const setStatus = (next: UpdateStatus) => {
    status = next;
    refresh = null;
    if (next.state === "ready") noticeRecovery = false;
    notify();
  };
  const setReady = (current: UpdateHandle) => {
    setStatus({
      state: "ready",
      version: current.version,
      isOlder: current.isOlder === true,
    });
  };

  const setRefresh = (next: RefreshStatus) => {
    refresh = next;
    notify();
  };
  // Only a manual check reports its result while an update waits.
  const reportRefresh = (next: RefreshStatus) => {
    if (refresh?.state === "checking" || refresh?.state === "downloading")
      setRefresh(next);
  };

  /** Downloads a newer release behind the waiting one, then swaps it in. */
  const replace = async (waiting: UpdateHandle, found: UpdateHandle) => {
    const started = revision;
    const download = found.download(undefined, {
      timeout: UPDATE_DOWNLOAD_TIMEOUT_MS,
    });
    const entry: Replacement = {
      revision: started,
      handle: found,
      download,
      claimed: false,
    };
    replacement = entry;
    if (refresh) setRefresh({ state: "downloading", version: found.version });
    try {
      await download;
      if (
        !disposed &&
        started === revision &&
        !installInFlight &&
        update === waiting
      ) {
        // Swap without an await so the button never names another handle.
        replacement = null;
        update = found;
        setReady(found);
        void waiting.close().catch(() => {});
        return;
      }
    } catch (err) {
      if (started === revision)
        reportRefresh({ state: "error", message: toErrorMessage(err) });
    } finally {
      if (replacement === entry) replacement = null;
    }
    if (!entry.claimed) await found.close().catch(() => {});
  };

  const closeUpdate = async () => {
    if (downloadInFlight || installInFlight || !update) return;
    const current = update;
    update = null;
    await current.close();
  };

  const download = async () => {
    const current = update;
    if (downloadInFlight || !current) return;
    downloadInFlight = true;
    try {
      setStatus({ state: "downloading" });
      await current.download(undefined, {
        timeout: UPDATE_DOWNLOAD_TIMEOUT_MS,
      });
      setReady(current);
    } catch (err) {
      setStatus({ state: "error", message: toErrorMessage(err) });
    } finally {
      downloadInFlight = false;
      if (disposed) await closeUpdate();
    }
  };

  /** The update an install action may take: the one `shown` names, while it
   * is still on screen and no install runs. */
  const installTarget = (shown: UpdateStatus) =>
    !disposed && !installInFlight && shown === status && shown.state === "ready"
      ? update
      : null;

  const failInstall = (err: unknown) => {
    noticeRecovery = true;
    const message = toErrorMessage(err);
    // The updater replaces the app where it runs, which a macOS disk image or
    // translocated copy refuses as a read-only file system (EROFS).
    setStatus({
      state: "error",
      message:
        /Mac/.test(navigator.platform) && message.includes("os error 30")
          ? MOVE_TO_APPLICATIONS
          : message,
    });
  };

  /** The version an unattended install put in place, until Buzz restarts. */
  let installed: string | null = null;
  const awaitingRestart = () => installed !== null && !disposed;

  /** Restarts into the installed update. Terminals stay open to the person
   * while it waits, so each try reserves them again and then has `admit`
   * recheck every guard after that await and hold agents for the restart. A
   * refusal releases both and keeps the install waiting; a failed restart
   * leaves the installed update for the next launch. */
  const restartInstalled = async (admit: AgentAdmission) => {
    if (!awaitingRestart()) return;
    let reserved = false;
    let release: (() => unknown) | null = null;
    try {
      reserved = (await platform.reserveRestart?.()) === true;
      release = reserved ? await admit.restart() : null;
      if (!release || !awaitingRestart()) return;
      installed = null;
      await platform.relaunch();
      // Buzz quits holding both.
      reserved = false;
      release = null;
    } catch (err) {
      installInFlight = false;
      failInstall(err);
    } finally {
      await Promise.resolve(release?.()).catch(() => {});
      if (reserved) await platform.releaseRestart?.().catch(() => {});
    }
  };

  /** Installs the ready update with no one watching. Unlike a click, it
   * installs the downloaded release without looking for a newer one, so a
   * refusal costs no feed request: the hourly check replaces a stale one. It
   * holds the restart against terminals first; then `admit.install` holds
   * agents' starts or refuses. A refusal leaves the update ready and releases both.
   * After the install both holds go back until `restartInstalled` takes
   * them again, so work queued during the install, or a terminal opened
   * after it, defers the restart without a second install. */
  const installUnattended = async (
    shown: UpdateStatus,
    admit: AgentAdmission,
  ) => {
    const current = installTarget(shown);
    if (!current || current.isOlder) return;
    installInFlight = true;
    let reserved = false;
    let release: (() => void) | null = null;
    try {
      reserved = (await platform.reserveRestart?.()) === true;
      if (!reserved || disposed || update !== current) return;
      release = admit.install();
      if (!release) return;
      revision++;
      manualResultRequested = false;
      setStatus({
        state: "installing",
        version: current.version,
        isOlder: false,
        step: "installing",
      });
      await current.install();
      update = null;
      installed = current.version;
      setStatus({
        state: "installing",
        version: current.version,
        isOlder: false,
        step: "restarting",
      });
    } catch (err) {
      failInstall(err);
    } finally {
      release?.();
      if (!installed) installInFlight = false;
      if (reserved) await platform.releaseRestart?.().catch(() => {});
      if (disposed) await closeUpdate();
    }
    await restartInstalled(admit);
  };

  /** `proceed` has the last word, right before the install: false puts the
   * update back to ready. */
  const installAndRelaunch = async (
    shown: UpdateStatus,
    proceed?: () => boolean,
  ) => {
    const current = installTarget(shown);
    if (!current || shown.state !== "ready") return;
    installInFlight = true;
    // Retire checks that started before the click, and claim a replacement
    // download so its release is not fetched twice.
    const pending =
      !shown.isOlder && replacement?.revision === revision ? replacement : null;
    revision++;
    manualResultRequested = false;
    if (pending) {
      pending.claimed = true;
      replacement = null;
    }
    let adopted: Replacement | null = null;
    try {
      setStatus({
        ...shown,
        state: "installing",
        step: shown.isOlder ? "installing" : "checking",
      });
      // A newer release may have shipped since the last check. A replacement
      // needs its own install action so the version on the button stays accurate.
      if (!shown.isOlder) {
        const channel = channelState.selected;
        const latest = await (channel
          ? platform.check(channel, false)
          : platform.check(undefined)
        ).catch(() => null);
        if (latest && !("blocked" in latest)) {
          const newer =
            !disposed &&
            !latest.isOlder &&
            compareVersions(latest.version, current.version) > 0;
          if (newer)
            setStatus({
              state: "installing",
              version: latest.version,
              isOlder: false,
              step: "downloading",
            });
          if (newer && pending?.handle.version === latest.version)
            adopted = pending;
          if (adopted) await latest.close().catch(() => {});
          const candidate = adopted?.handle ?? latest;
          const downloaded =
            newer &&
            (await (
              adopted?.download ??
              latest.download(undefined, {
                timeout: UPDATE_DOWNLOAD_TIMEOUT_MS,
              })
            ).then(
              () => true,
              () => false,
            ));
          if (downloaded && !disposed) {
            update = candidate;
            await current.close();
            if (!disposed) setReady(candidate);
            return;
          }
          await candidate.close();
        }
      }
      if (disposed) return;
      if (proceed && !proceed()) {
        setReady(current);
        return;
      }
      if (status.state !== "installing" || status.step !== "installing")
        setStatus({
          state: "installing",
          version: current.version,
          isOlder: current.isOlder === true,
          step: "installing",
        });
      await current.install();
      update = null;
      await platform.relaunch();
    } catch (err) {
      failInstall(err);
    } finally {
      installInFlight = false;
      // Release a claimed replacement this install did not use.
      if (pending && !adopted)
        void pending.download
          .catch(() => {})
          .then(() => pending.handle.close())
          .catch(() => {});
      if (disposed) await closeUpdate();
    }
  };

  /** Resolves true when the check got an answer from the feed. */
  const runCheck = async (background: boolean): Promise<boolean> => {
    if (disposed) return false;
    if (!platform.desktop) {
      if (!background) setStatus({ state: "unavailable" });
      return false;
    }
    if (CHECK_BLOCKED_STATES.has(status.state)) return false;
    const waiting = status.state === "ready" ? update : null;
    if (waiting && replacement?.revision === revision) {
      if (!background)
        setRefresh({
          state: "downloading",
          version: replacement.handle.version,
        });
      return false;
    }
    if (checkInFlight) {
      if (!background) {
        manualResultRequested = true;
        if (waiting) setRefresh({ state: "checking" });
        else setStatus({ state: "checking" });
      }
      return false;
    }

    checkInFlight = true;
    let completed = false;
    let settle = (_completed: boolean) => {};
    checkSettled = new Promise((resolve) => (settle = resolve));
    manualResultRequested = false;
    const started = revision;
    let backgroundChannelCheck = false;
    // A selected-feed background check cannot answer a request for an older release.
    const needsManualCheck = () =>
      manualResultRequested && (started !== revision || backgroundChannelCheck);
    try {
      if (!waiting) await closeUpdate();
      if (disposed || started !== revision) return false;
      if (!background) {
        if (waiting) setRefresh({ state: "checking" });
        else setStatus({ state: "checking" });
      } else if (refresh?.state === "newest" || refresh?.state === "error")
        // A settled result would go stale while this check runs.
        setRefresh(null);
      if (!channelsLoaded) {
        const config = await platform.channels?.();
        if (disposed) return false;
        channelsLoaded = true;
        if (config) {
          automaticChannels = config.automatic ?? [];
          channelState = {
            channels: config.channels,
            selected: "",
            error: null,
          };
          try {
            const saved =
              host?.localStorage.getItem(CHANNEL_KEY) ?? config.default;
            if (config.channels.some((channel) => channel.id === saved))
              channelState.selected = saved;
            else
              channelState.error =
                "Your saved update channel is no longer supported. Choose a channel to resume updates.";
          } catch {
            channelState.error =
              "Your update channel could not be read. Choose a channel to resume updates.";
          }
          notify();
        }
      }
      if (channelState.channels.length && !channelState.selected) {
        setStatus({ state: "idle" });
        return false;
      }
      const channel = channelState.selected;
      // Past a newer waiting update, an older release is never a replacement.
      const olderEligible = !waiting || waiting.isOlder === true;
      const allowOlder =
        olderEligible && (!background || manualResultRequested);
      backgroundChannelCheck = Boolean(channel) && olderEligible && !allowOlder;
      const found = await (channel
        ? platform.check(channel, allowOlder)
        : platform.check(undefined));
      if (disposed || started !== revision || needsManualCheck()) {
        if (found && !("blocked" in found)) await found.close();
        return false;
      }
      completed = true;
      if (waiting) {
        if (found && !("blocked" in found)) {
          if (
            update === waiting &&
            compareVersions(found.version, waiting.version) > 0
          )
            void replace(waiting, found);
          else {
            await found.close().catch(() => {});
            reportRefresh({ state: "newest" });
          }
        } else
          reportRefresh(
            found
              ? { state: "error", message: blockedUpdateMessage(found.version) }
              : { state: "newest" },
          );
      } else if (found && "blocked" in found) {
        setStatus({ state: "blocked", version: found.version });
      } else if (found) {
        update = found;
        setStatus({ state: "available", version: found.version });
        void download();
      } else if (!background || manualResultRequested) {
        setStatus({ state: "up-to-date" });
      }
    } catch (err) {
      if (disposed || started !== revision || needsManualCheck()) return false;
      const message = toErrorMessage(err);
      if (waiting) reportRefresh({ state: "error", message });
      else if (!background || manualResultRequested || !channelsLoaded)
        setStatus(
          isUpdaterUnavailable(message)
            ? { state: "unavailable" }
            : { state: "error", message },
        );
    } finally {
      const recheck = !disposed && needsManualCheck();
      manualResultRequested = false;
      checkInFlight = false;
      checkSettled = null;
      settle(completed);
      if (recheck) void runCheck(false);
    }
    return completed;
  };

  void runCheck(true);
  const interval = setInterval(
    () => void runCheck(true),
    BACKGROUND_UPDATE_CHECK_INTERVAL_MS,
  );

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => status,
    refreshSnapshot: () => refresh,
    channelSnapshot: () => channelState,
    /** Whether the selected channel's ready updates install without a click. */
    installsAutomatically: () =>
      !channelState.error && automaticChannels.includes(channelState.selected),
    selectChannel(id: string) {
      if (disposed || downloadInFlight || installInFlight) return;
      if (!channelState.channels.some((channel) => channel.id === id))
        throw new Error("Unsupported update channel");
      if (channelState.selected === id && !channelState.error) return;
      try {
        if (!host) throw new Error("Storage unavailable");
        host.localStorage.setItem(CHANNEL_KEY, id);
      } catch {
        channelState = {
          ...channelState,
          error:
            "The update channel could not be saved. Try again. Your channel has not changed.",
        };
        notify();
        return;
      }
      revision++;
      manualResultRequested = false;
      channelState = { ...channelState, selected: id, error: null };
      noticeRecovery = false;
      setStatus({ state: "idle" });
      const selectedRevision = revision;
      void closeUpdate().catch((error) => {
        if (
          !disposed &&
          selectedRevision === revision &&
          status.state === "idle"
        )
          setStatus({ state: "error", message: toErrorMessage(error) });
      });
    },
    /** Settings shows the same action inline; the toast yields while it is on screen. */
    showInline() {
      inlineViews++;
      notify();
      return () => {
        inlineViews--;
        notify();
      };
    },
    inlineVisible: () => inlineViews > 0,
    dismissNotice() {
      noticeRecovery = false;
      notify();
    },
    /** Keep failed installs and their retry results reachable outside Settings. */
    noticeRecovery: () => noticeRecovery,
    checkForUpdate: () => runCheck(false),
    /** A background check, or the one already in flight; resolves with
     * whether it completed. */
    checkInBackground: () => checkSettled ?? runCheck(true),
    /** Whether a newer release is downloading to replace the ready one. */
    replacing: () =>
      status.state === "ready" && replacement?.revision === revision,
    installAndRelaunch,
    installUnattended,
    restartInstalled,
    dispose() {
      disposed = true;
      revision++;
      clearInterval(interval);
      void closeUpdate();
    },
  };
}

export type Updates = ReturnType<typeof createUpdates>;
