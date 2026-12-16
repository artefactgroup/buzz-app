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
let terminalOpen: boolean;
/** Holds on agents' starts that the install has not released. */
let agentHolds: number;
let updates: Updates | undefined;
let automatic: ReturnType<typeof createAutomaticInstalls> | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  busy = terminalOpen = false;
  agentHolds = 0;
  install = vi.fn(async () => {});
  platform = {
    desktop: true,
    // The launch check finds 2.0.0; any later check finds nothing newer.
    check: vi
      .fn()
      .mockResolvedValueOnce(handle("2.0.0"))
      .mockResolvedValue(null),
    relaunch: vi.fn(async () => {}),
    // The native hold refuses while a terminal session is open.
    reserveRestart: vi.fn(async () => !terminalOpen),
    releaseRestart: vi.fn(async () => {}),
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
    { agentsWorking: () => busy },
    () => {
      agentHolds++;
      let held = true;
      return () => {
        if (held) agentHolds--;
        held = false;
      };
    },
  );
  await vi.waitFor(() =>
    expect(["ready", "installing", "error"]).toContain(
      updates?.snapshot().state,
    ),
  );
}

const tick = () => vi.advanceTimersByTimeAsync(SCHEDULE_TICK_MS);

it("installs a ready update on a listed channel and keeps both holds through the relaunch", async () => {
  install.mockImplementationOnce(async () => {
    expect(agentHolds).toBe(1);
  });
  await launch("beta", ["beta"]);
  await vi.waitFor(() => expect(platform.relaunch).toHaveBeenCalledOnce());
  expect(install).toHaveBeenCalledOnce();
  expect(agentHolds).toBe(1);
  expect(platform.releaseRestart).not.toHaveBeenCalled();
});

it("defers the restart while work queued during the install runs, without installing again", async () => {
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
  expect(platform.relaunch).not.toHaveBeenCalled();
  // The queued turn may start; terminals stay held for the restart.
  expect(agentHolds).toBe(0);
  expect(platform.releaseRestart).not.toHaveBeenCalled();

  await tick();
  const shown = updates?.snapshot();
  if (shown) await updates?.installAndRelaunch(shown);
  expect(platform.relaunch).not.toHaveBeenCalled();
  expect(install).toHaveBeenCalledOnce();
  expect(platform.check).toHaveBeenCalledOnce();

  busy = false;
  await tick();
  await vi.waitFor(() => expect(platform.relaunch).toHaveBeenCalledOnce());
  expect(install).toHaveBeenCalledOnce();
  expect(agentHolds).toBe(1);
  expect(platform.releaseRestart).not.toHaveBeenCalled();
});

it("releases both holds when the restart fails", async () => {
  platform.relaunch.mockRejectedValueOnce(new Error("no bundle"));
  await launch("beta", ["beta"]);
  await vi.waitFor(() =>
    expect(platform.releaseRestart).toHaveBeenCalledOnce(),
  );
  expect(agentHolds).toBe(0);
  expect(updates?.snapshot()).toEqual({ state: "error", message: "no bundle" });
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
  reserve(true);
  await vi.waitFor(() =>
    expect(platform.releaseRestart).toHaveBeenCalledOnce(),
  );
  expect(install).not.toHaveBeenCalled();
  expect(agentHolds).toBe(0);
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
  expect(agentHolds).toBe(0);
  expect(platform.relaunch).not.toHaveBeenCalled();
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
  await vi.waitFor(() =>
    expect(platform.releaseRestart).toHaveBeenCalledOnce(),
  );
  expect(agentHolds).toBe(0);
  await tick();
  expect(platform.relaunch).not.toHaveBeenCalled();
});

it("releases the terminal hold when the page's updates close while the restart waits", async () => {
  install.mockImplementationOnce(async () => {
    busy = true;
  });
  await launch("beta", ["beta"]);
  await vi.waitFor(() =>
    expect(updates?.snapshot()).toMatchObject({ step: "restarting" }),
  );
  expect(platform.releaseRestart).not.toHaveBeenCalled();

  automatic?.dispose();
  updates?.dispose();
  await vi.waitFor(() =>
    expect(platform.releaseRestart).toHaveBeenCalledOnce(),
  );
  busy = false;
  await tick();
  expect(platform.relaunch).not.toHaveBeenCalled();
  expect(install).toHaveBeenCalledOnce();
});
