import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAutomaticInstalls } from "./automatic";
import { SCHEDULE_TICK_MS } from "./schedule";
import {
  createUpdates,
  type UpdateChannelConfig,
  type UpdatePlatform,
  type Updates,
} from "./updates";

const CHANNELS = [
  { id: "stable", label: "Stable" },
  { id: "beta", label: "Beta" },
];

let platform: UpdatePlatform & {
  check: ReturnType<typeof vi.fn>;
  relaunch: ReturnType<typeof vi.fn>;
  reserveRestart: ReturnType<typeof vi.fn>;
  releaseRestart: ReturnType<typeof vi.fn>;
};
let install: ReturnType<typeof vi.fn>;
let busy: boolean;
let inCall: boolean;
let terminalOpen: boolean;
/** Whether the native terminal hold is taken, as `Terminals` tracks it. */
let terminalHeld: boolean;
/** The holds as the relaunch found them. */
let atRelaunch:
  | { terminalHeld: boolean; agentHolds: number; restartHeld: boolean }
  | undefined;
/** Holds on agents' starts that the install has not released. */
let agentHolds: number;
/** Whether agents refuse new work for the restart, as `holdForRestart`
 * leaves them. */
let restartHeld: boolean;
/** Settles the next `holdForRestart` save when set; it resolves at once
 * otherwise. */
let saveRestart: Promise<void> | undefined;
let updates: Updates | undefined;
let automatic: ReturnType<typeof createAutomaticInstalls> | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  busy = inCall = terminalOpen = restartHeld = false;
  agentHolds = 0;
  saveRestart = undefined;
  terminalHeld = false;
  atRelaunch = undefined;
  install = vi.fn(async () => {});
  platform = {
    desktop: true,
    // The launch check finds 2.0.0; any later check finds nothing newer.
    check: vi
      .fn()
      .mockResolvedValueOnce(handle("2.0.0"))
      .mockResolvedValue(null),
    relaunch: vi.fn(async () => {
      atRelaunch = { terminalHeld, agentHolds, restartHeld };
    }),
    // The native hold refuses while a terminal session is open or it is held.
    reserveRestart: vi.fn(async () => {
      if (terminalOpen || terminalHeld) return false;
      terminalHeld = true;
      return true;
    }),
    releaseRestart: vi.fn(async () => {
      terminalHeld = false;
    }),
  };
});

afterEach(() => {
  automatic?.dispose();
  updates?.dispose();
  automatic = updates = undefined;
  vi.useRealTimers();
});

function handle(version: string) {
  return {
    version,
    download: vi.fn(async () => {}),
    install,
    close: vi.fn(async () => {}),
  };
}

/** Launches with `selected` saved and `automatic` listed, and waits for the
 * launch check's update to download. */
async function launch(selected: string, automaticChannels?: string[]) {
  const config: UpdateChannelConfig = {
    channels: CHANNELS,
    default: "stable",
    ...(automaticChannels && { automatic: automaticChannels }),
  };
  platform.channels = async () => config;
  const host = {
    localStorage: {
      getItem: () => selected,
      setItem: () => {},
      removeItem: () => {},
    },
  } as unknown as Window;
  updates = createUpdates(platform, host);
  automatic = createAutomaticInstalls(
    updates,
    { agentsWorking: () => busy, inCall: () => inCall },
    {
      holdStarts: () => {
        agentHolds++;
        let held = true;
        return () => {
          if (held) agentHolds--;
          held = false;
        };
      },
      // Like the agents service: refuses while work is pending, and holds
      // before it saves the replay point.
      holdForRestart: async () => {
        if (restartHeld || busy) return null;
        restartHeld = true;
        try {
          await saveRestart;
        } catch (error) {
          restartHeld = false;
          throw error;
        }
        return async () => {
          restartHeld = false;
        };
      },
    },
  );
  await vi.waitFor(() =>
    expect(["ready", "installing", "error"]).toContain(
      updates?.snapshot().state,
    ),
  );
}

const tick = () => vi.advanceTimersByTimeAsync(SCHEDULE_TICK_MS);

it("installs a ready update on a listed channel and restarts holding terminals and agents", async () => {
  install.mockImplementationOnce(async () => {
    expect({ terminalHeld, agentHolds }).toEqual({
      terminalHeld: true,
      agentHolds: 1,
    });
  });
  await launch("beta", ["beta"]);
  await vi.waitFor(() => expect(platform.relaunch).toHaveBeenCalledOnce());
  expect(install).toHaveBeenCalledOnce();
  expect(atRelaunch).toEqual({
    terminalHeld: true,
    agentHolds: 0,
    restartHeld: true,
  });
});

it("leaves the update for a click when the selected channel isn't listed", async () => {
  for (const [selected, listed] of [
    ["beta", undefined],
    ["stable", ["beta"]],
  ] as const) {
    await launch(selected, listed && [...listed]);
    await tick();
    expect(platform.reserveRestart).not.toHaveBeenCalled();
    expect(updates?.snapshot()).toMatchObject({ state: "ready" });
    automatic?.dispose();
    updates?.dispose();
    platform.check.mockResolvedValueOnce(handle("2.0.0"));
  }
});

it("waits for working agents instead of stopping them", async () => {
  busy = true;
  await launch("beta", ["beta"]);
  await tick();
  await tick();
  expect(platform.reserveRestart).not.toHaveBeenCalled();

  busy = false;
  await tick();
  await vi.waitFor(() => expect(platform.relaunch).toHaveBeenCalledOnce());
});

it("waits while a terminal session is open, without asking the feed again", async () => {
  terminalOpen = true;
  await launch("beta", ["beta"]);
  await tick();
  await tick();
  expect(install).not.toHaveBeenCalled();
  expect(updates?.snapshot()).toMatchObject({ state: "ready" });
  expect(platform.check).toHaveBeenCalledOnce();
  expect(platform.releaseRestart).not.toHaveBeenCalled();

  terminalOpen = false;
  await tick();
  await vi.waitFor(() => expect(platform.relaunch).toHaveBeenCalledOnce());
});

it("releases the hold when an agent starts while it is taken", async () => {
  let reserve = (_held: boolean) => {};
  platform.reserveRestart.mockImplementationOnce(
    () => new Promise((resolve) => (reserve = resolve)),
  );
  await launch("beta", ["beta"]);
  await vi.waitFor(() => expect(platform.reserveRestart).toHaveBeenCalled());

  busy = true;
  terminalHeld = true;
  reserve(true);
  await vi.waitFor(() =>
    expect(platform.releaseRestart).toHaveBeenCalledOnce(),
  );
  expect(install).not.toHaveBeenCalled();
  expect({ terminalHeld, agentHolds }).toEqual({
    terminalHeld: false,
    agentHolds: 0,
  });
  expect(updates?.snapshot()).toMatchObject({ state: "ready" });

  busy = false;
  await tick();
  await vi.waitFor(() => expect(platform.relaunch).toHaveBeenCalledOnce());
});

it("releases the hold when the install fails", async () => {
  install.mockRejectedValueOnce(new Error("disk full"));
  await launch("beta", ["beta"]);
  await vi.waitFor(() =>
    expect(platform.releaseRestart).toHaveBeenCalledOnce(),
  );
  expect(updates?.snapshot()).toEqual({ state: "error", message: "disk full" });
  expect({ terminalHeld, agentHolds }).toEqual({
    terminalHeld: false,
    agentHolds: 0,
  });
  expect(platform.relaunch).not.toHaveBeenCalled();
});

it("defers the restart for queued work and a terminal opened while it waits, without installing again", async () => {
  // A turn queues while the install holds agents' starts.
  install.mockImplementationOnce(async () => {
    busy = true;
  });
  await launch("beta", ["beta"]);
  await vi.waitFor(() =>
    expect(updates?.snapshot()).toMatchObject({
      state: "installing",
      step: "restarting",
    }),
  );
  await vi.waitFor(() => expect(terminalHeld).toBe(false));
  // The queued turn may start, and terminals may open, while it waits.
  expect(agentHolds).toBe(0);
  expect(platform.relaunch).not.toHaveBeenCalled();

  await tick();
  const shown = updates?.snapshot();
  if (shown) await updates?.installAndRelaunch(shown);
  expect(platform.relaunch).not.toHaveBeenCalled();
  expect(platform.check).toHaveBeenCalledOnce();

  // The work ends, but a terminal session opened meanwhile.
  terminalOpen = true;
  busy = false;
  await tick();
  expect(platform.relaunch).not.toHaveBeenCalled();
  expect(updates?.snapshot()).toMatchObject({ step: "restarting" });

  terminalOpen = false;
  await tick();
  await vi.waitFor(() => expect(platform.relaunch).toHaveBeenCalledOnce());
  expect(install).toHaveBeenCalledOnce();
  expect(atRelaunch).toEqual({
    terminalHeld: true,
    agentHolds: 0,
    restartHeld: true,
  });
});

it("rechecks agents after the restart reserves terminals again", async () => {
  install.mockImplementationOnce(async () => {
    busy = true;
  });
  await launch("beta", ["beta"]);
  await vi.waitFor(() =>
    expect(updates?.snapshot()).toMatchObject({ step: "restarting" }),
  );
  busy = false;
  let reserve = (_held: boolean) => {};
  platform.reserveRestart.mockImplementationOnce(
    () => new Promise((resolve) => (reserve = resolve)),
  );
  const tries = platform.reserveRestart.mock.calls.length;
  await tick();
  await vi.waitFor(() =>
    expect(platform.reserveRestart.mock.calls.length).toBe(tries + 1),
  );

  // A turn queues while the native hold is taken.
  busy = true;
  terminalHeld = true;
  reserve(true);
  await vi.waitFor(() => expect(terminalHeld).toBe(false));
  expect(agentHolds).toBe(0);
  expect(platform.relaunch).not.toHaveBeenCalled();
  expect(updates?.snapshot()).toMatchObject({ step: "restarting" });
});

it("releases both holds when the restart fails", async () => {
  platform.relaunch.mockRejectedValueOnce(new Error("no bundle"));
  await launch("beta", ["beta"]);
  await vi.waitFor(() =>
    expect(updates?.snapshot()).toEqual({
      state: "error",
      message: "no bundle",
    }),
  );
  await vi.waitFor(() => expect(terminalHeld).toBe(false));
  expect({ agentHolds, restartHeld }).toEqual({
    agentHolds: 0,
    restartHeld: false,
  });
});

it.each([
  ["another guard asks to wait", () => (inCall = true)],
  ["the update owner closes", () => updates?.dispose()],
  [
    "the page's updates close",
    () => {
      automatic?.dispose();
      updates?.dispose();
    },
  ],
])(
  "releases the restart hold when %s during its save",
  async (_, interrupt) => {
    let save = () => {};
    saveRestart = new Promise<void>((resolve) => (save = resolve));
    await launch("beta", ["beta"]);
    await vi.waitFor(() => expect(restartHeld).toBe(true));

    interrupt();
    save();
    await vi.waitFor(() => expect(restartHeld).toBe(false));
    await vi.waitFor(() => expect(terminalHeld).toBe(false));
    expect(platform.relaunch).not.toHaveBeenCalled();
    expect(install).toHaveBeenCalledOnce();
  },
);

it("waits for a later try when the restart hold's save fails", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  saveRestart = Promise.reject(new Error("storage full"));
  await launch("beta", ["beta"]);
  await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(terminalHeld).toBe(false));
  expect(platform.relaunch).not.toHaveBeenCalled();
  expect(updates?.snapshot()).toMatchObject({ step: "restarting" });

  saveRestart = undefined;
  await tick();
  await vi.waitFor(() => expect(platform.relaunch).toHaveBeenCalledOnce());
  expect(install).toHaveBeenCalledOnce();
});

it("restarts on a later try after a guard refused the restart hold", async () => {
  let save = () => {};
  saveRestart = new Promise<void>((resolve) => (save = resolve));
  await launch("beta", ["beta"]);
  await vi.waitFor(() => expect(restartHeld).toBe(true));
  inCall = true;
  save();
  await vi.waitFor(() => expect(terminalHeld).toBe(false));
  expect(updates?.snapshot()).toMatchObject({ step: "restarting" });

  saveRestart = undefined;
  inCall = false;
  await tick();
  await vi.waitFor(() => expect(platform.relaunch).toHaveBeenCalledOnce());
  expect(install).toHaveBeenCalledOnce();
});

it("releases both holds when the page's updates close during the install", async () => {
  let finish = () => {};
  install.mockImplementationOnce(
    () => new Promise<void>((resolve) => (finish = resolve)),
  );
  await launch("beta", ["beta"]);
  await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
  automatic?.dispose();
  updates?.dispose();

  finish();
  await vi.waitFor(() => expect(terminalHeld).toBe(false));
  expect(agentHolds).toBe(0);
  await tick();
  expect(platform.relaunch).not.toHaveBeenCalled();
});

it("never restarts once the page's updates close while the restart waits", async () => {
  install.mockImplementationOnce(async () => {
    busy = true;
  });
  await launch("beta", ["beta"]);
  await vi.waitFor(() =>
    expect(updates?.snapshot()).toMatchObject({ step: "restarting" }),
  );
  automatic?.dispose();
  updates?.dispose();
  busy = false;
  await tick();
  expect(platform.relaunch).not.toHaveBeenCalled();
  expect({ terminalHeld, agentHolds }).toEqual({
    terminalHeld: false,
    agentHolds: 0,
  });
  expect(install).toHaveBeenCalledOnce();
});
