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
};
let install: ReturnType<typeof vi.fn>;
let busy: boolean;
let updates: Updates | undefined;
let automatic: ReturnType<typeof createAutomaticInstalls> | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  busy = false;
  install = vi.fn(async () => {});
  platform = {
    desktop: true,
    // The launch check finds 2.0.0; any later check finds nothing newer.
    check: vi
      .fn()
      .mockResolvedValueOnce(handle("2.0.0"))
      .mockResolvedValue(null),
    relaunch: vi.fn(async () => {}),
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
  automatic = createAutomaticInstalls(updates, { agentsWorking: () => busy });
  await vi.waitFor(() =>
    expect(["ready", "installing"]).toContain(updates?.snapshot().state),
  );
}

const tick = () => vi.advanceTimersByTimeAsync(SCHEDULE_TICK_MS);

it("installs a ready update on a listed channel, then relaunches", async () => {
  await launch("beta", ["beta"]);
  await vi.waitFor(() => expect(platform.relaunch).toHaveBeenCalledOnce());
  expect(install).toHaveBeenCalledOnce();
});

it("leaves the update for a click when the selected channel isn't listed", async () => {
  for (const [selected, listed] of [
    ["beta", undefined],
    ["stable", ["beta"]],
  ] as const) {
    await launch(selected, listed && [...listed]);
    await tick();
    expect(install).not.toHaveBeenCalled();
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
  expect(install).not.toHaveBeenCalled();

  busy = false;
  await tick();
  await vi.waitFor(() => expect(platform.relaunch).toHaveBeenCalledOnce());
});

it("keeps the update ready when an agent starts during the install's last check", async () => {
  let answer = (_found: null) => {};
  platform.check
    .mockReset()
    .mockResolvedValueOnce(handle("2.0.0"))
    // The install's own check for a newer release.
    .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    .mockResolvedValue(null);
  await launch("beta", ["beta"]);
  await vi.waitFor(() =>
    expect(updates?.snapshot()).toMatchObject({ state: "installing" }),
  );

  busy = true;
  answer(null);
  await vi.waitFor(() =>
    expect(updates?.snapshot()).toMatchObject({ state: "ready" }),
  );
  expect(install).not.toHaveBeenCalled();

  busy = false;
  await tick();
  await vi.waitFor(() => expect(platform.relaunch).toHaveBeenCalledOnce());
});
