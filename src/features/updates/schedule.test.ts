import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import {
  createInstallSchedule,
  INSTALL_SCHEDULE_KEY,
  nextScheduledAt,
  scheduledAt,
  SCHEDULE_TICK_MS,
  type InstallSchedule,
} from "./schedule";
import {
  createUpdates,
  type UpdateHandle,
  type UpdatePlatform,
  type Updates,
} from "./updates";

const zone = process.env.TZ;
beforeAll(() => {
  // A zone with daylight saving: 2026-03-08 skips 02:00–03:00 and
  // 2026-11-01 repeats 01:00–02:00.
  process.env.TZ = "America/Los_Angeles";
});
afterAll(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

const local = (text: string) => new Date(text).getTime();

let releases: string[];
let platform: UpdatePlatform & {
  check: ReturnType<typeof vi.fn>;
  relaunch: ReturnType<typeof vi.fn>;
};
let handles: (UpdateHandle & { install: ReturnType<typeof vi.fn> })[];
let updates: Updates | undefined;
let schedule: InstallSchedule | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  releases = [];
  handles = [];
  platform = {
    desktop: true,
    // Each check finds the next queued release, or none.
    check: vi.fn(async () => {
      const version = releases.shift();
      return version ? handle(version) : null;
    }),
    relaunch: vi.fn(async () => {}),
  };
});

afterEach(() => {
  schedule?.dispose();
  updates?.dispose();
  schedule = undefined;
  updates = undefined;
  vi.useRealTimers();
});

function handle(
  version: string,
  { isOlder = false, download = async () => {} } = {},
) {
  const update = {
    version,
    isOlder,
    download: vi.fn(download),
    install: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
  handles.push(update);
  return update;
}

/** Holds the next check until the returned answer, a release or none. */
function holdCheck() {
  let answer = (_found: ReturnType<typeof handle> | null) => {};
  platform.check.mockImplementationOnce(
    () => new Promise((resolve) => (answer = resolve)),
  );
  return (found: ReturnType<typeof handle> | null) => answer(found);
}

function storage(saved: Record<string, string> = {}) {
  const values = new Map(Object.entries(saved));
  return {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    },
  } as unknown as Window;
}

/** Launches the app at `at` with the schedule saved at `time`. */
async function launch(
  at: string,
  time: string | null = "03:00",
  busy: Pick<
    NonNullable<Parameters<typeof createInstallSchedule>[1]>,
    "agentsWorking" | "inCall" | "draftsAtRisk"
  > = {},
) {
  vi.setSystemTime(local(at));
  const host = storage(time ? { [INSTALL_SCHEDULE_KEY]: time } : {});
  const checks = platform.check.mock.calls.length;
  updates = createUpdates(platform, host);
  schedule = createInstallSchedule(updates, { host, ...busy });
  // The launch check finds nothing.
  await vi.waitFor(() =>
    expect(platform.check).toHaveBeenCalledTimes(checks + 1),
  );
  await settle();
  return { updates, schedule };
}

async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** Lets the minute timer run up to `at`, as an app left open would. */
async function runUntil(at: string) {
  await vi.advanceTimersByTimeAsync(local(at) - Date.now());
  await settle();
}

/** Jumps to `at` without timers firing, as a Mac asleep would, then wakes. */
async function wake(at: string) {
  vi.setSystemTime(local(at));
  schedule?.tick();
  await settle();
}

const installed = () => platform.relaunch.mock.calls.length;

it("finds the next install time across a day boundary", () => {
  expect(nextScheduledAt(local("2026-06-10T02:00"), "03:00")).toBe(
    local("2026-06-10T03:00"),
  );
  expect(nextScheduledAt(local("2026-06-10T03:01"), "03:00")).toBe(
    local("2026-06-11T03:00"),
  );
  // Spring-forward skips 02:30; that day's install runs just after the gap.
  expect(nextScheduledAt(local("2026-03-08T00:00"), "02:30")).toBe(
    Date.UTC(2026, 2, 8, 10, 30),
  );
  // Fall-back repeats 01:30; that day's install is the first one.
  expect(scheduledAt(local("2026-11-01T12:00"), "01:30")).toBe(
    Date.UTC(2026, 10, 1, 8, 30),
  );
});

it("checks, downloads and installs at the chosen time", async () => {
  // Hourly background checks run at half past.
  await launch("2026-06-10T22:30");
  await runUntil("2026-06-11T02:59");
  releases.push("1.2.4");
  await runUntil("2026-06-11T03:01");
  expect(handles[0]?.version).toBe("1.2.4");
  expect(handles[0]?.install).toHaveBeenCalledOnce();
  expect(installed()).toBe(1);
});

it("installs when the Mac wakes within two hours of the time, otherwise the next day", async () => {
  await launch("2026-06-10T22:00");
  releases.push("1.2.4");
  await wake("2026-06-11T04:30");
  expect(installed()).toBe(1);

  updates?.dispose();
  schedule?.dispose();
  await launch("2026-06-11T22:00");
  const checks = platform.check.mock.calls.length;
  releases.push("1.2.5");
  await wake("2026-06-12T05:30");
  expect(platform.check).toHaveBeenCalledTimes(checks);
  expect(installed()).toBe(1);
  await runUntil("2026-06-13T03:01");
  expect(installed()).toBe(2);
});

it("doesn't install at launch after a missed time, or right after the time is set", async () => {
  await launch("2026-06-11T03:30");
  releases.push("1.2.4");
  await runUntil("2026-06-11T04:00");
  schedule?.setTime("03:45");
  await runUntil("2026-06-11T05:00");
  expect(updates?.snapshot().state).toBe("ready");
  expect(installed()).toBe(0);
  await runUntil("2026-06-12T03:46");
  expect(installed()).toBe(1);
});

it("waits for a download in progress, and doesn't retry a failed install that day", async () => {
  const { updates } = await launch("2026-06-10T22:00");
  let finish = () => {};
  platform.check.mockImplementationOnce(async () => {
    const update = {
      version: "1.2.4",
      download: vi.fn(() => new Promise<void>((done) => (finish = done))),
      install: vi.fn(async () => {
        throw new Error("signature mismatch");
      }),
      close: vi.fn(async () => {}),
    };
    handles.push(update);
    return update;
  });
  void updates.checkInBackground();
  await settle();
  expect(updates.snapshot().state).toBe("downloading");
  await runUntil("2026-06-11T03:30");
  expect(handles[0]?.install).not.toHaveBeenCalled();
  finish();
  await settle();
  expect(handles[0]?.install).toHaveBeenCalledOnce();
  expect(updates.snapshot()).toMatchObject({ state: "error" });

  // The next hourly check readies it again within the window.
  releases.push("1.2.4");
  await runUntil("2026-06-11T23:00");
  expect(updates.snapshot().state).toBe("ready");
  expect(installed()).toBe(0);
  await runUntil("2026-06-12T03:01");
  expect(handles[1]?.install).toHaveBeenCalledOnce();
  expect(installed()).toBe(1);
});

it("installs the release that replaced the ready one, waiting for a swap in progress", async () => {
  // Hourly background checks run at half past.
  const { updates } = await launch("2026-06-10T22:30");
  releases.push("1.2.4");
  await runUntil("2026-06-10T23:31");
  releases.push("1.2.5");
  await runUntil("2026-06-11T00:31");
  expect(updates.snapshot()).toMatchObject({
    state: "ready",
    version: "1.2.5",
  });
  let finish = () => {};
  platform.check.mockImplementationOnce(async () =>
    handle("1.2.6", {
      download: () => new Promise<void>((done) => (finish = done)),
    }),
  );
  await runUntil("2026-06-11T03:30");
  expect(updates.snapshot()).toMatchObject({
    state: "ready",
    version: "1.2.5",
  });
  expect(installed()).toBe(0);
  finish();
  await settle();
  expect(handles.map((update) => update.install.mock.calls.length)).toEqual([
    0, 0, 1,
  ]);
  expect(installed()).toBe(1);
});

it("waits for working agents, and stops them when the window is closing", async () => {
  vi.setSystemTime(local("2026-06-10T22:00"));
  const host = storage({ [INSTALL_SCHEDULE_KEY]: "03:00" });
  const working = true;
  updates = createUpdates(platform, host);
  schedule = createInstallSchedule(updates, {
    host,
    agentsWorking: () => working,
  });
  releases.push("", "1.2.4");
  await runUntil("2026-06-11T04:54");
  expect(updates.snapshot().state).toBe("ready");
  expect(installed()).toBe(0);
  await runUntil("2026-06-11T04:56");
  expect(installed()).toBe(1);
});

it("installs once agents finish within the window", async () => {
  vi.setSystemTime(local("2026-06-10T22:00"));
  const host = storage({ [INSTALL_SCHEDULE_KEY]: "03:00" });
  let working = true;
  updates = createUpdates(platform, host);
  schedule = createInstallSchedule(updates, {
    host,
    agentsWorking: () => working,
  });
  releases.push("", "1.2.4");
  await runUntil("2026-06-11T03:30");
  expect(installed()).toBe(0);
  working = false;
  await vi.advanceTimersByTimeAsync(SCHEDULE_TICK_MS);
  await settle();
  expect(installed()).toBe(1);
});

it("skips to the next day when a call lasts the window", async () => {
  vi.setSystemTime(local("2026-06-10T22:00"));
  const host = storage({ [INSTALL_SCHEDULE_KEY]: "03:00" });
  let calling = true;
  updates = createUpdates(platform, host);
  schedule = createInstallSchedule(updates, {
    host,
    agentsWorking: () => true,
    inCall: () => calling,
  });
  releases.push("", "1.2.4");
  await runUntil("2026-06-11T05:01");
  calling = false;
  await runUntil("2026-06-11T23:00");
  expect(updates.snapshot().state).toBe("ready");
  expect(installed()).toBe(0);
  await runUntil("2026-06-12T04:56");
  expect(installed()).toBe(1);
});

it("looks again right before installing, after the feed check", async () => {
  let calling = false;
  let working = false;
  let drafted = false;
  // Hourly background checks run at half past.
  const { updates } = await launch("2026-06-10T22:30", "03:00", {
    inCall: () => calling,
    agentsWorking: () => working,
    draftsAtRisk: () => drafted,
  });
  // The hourly check readies it before the time.
  releases.push("1.2.4");
  await runUntil("2026-06-10T23:31");
  expect(updates.snapshot().state).toBe("ready");
  await runUntil("2026-06-11T02:59");
  // A call, an agent's turn, then an unlisted draft starts while the install
  // checks the feed.
  for (const start of [
    () => (calling = true),
    () => (working = true),
    () => (drafted = true),
  ]) {
    const answer = holdCheck();
    await vi.advanceTimersByTimeAsync(SCHEDULE_TICK_MS);
    await settle();
    expect(updates.snapshot()).toMatchObject({ state: "installing" });
    start();
    answer(null);
    await settle();
    expect(updates.snapshot().state).toBe("ready");
    expect(handles[0]?.install).not.toHaveBeenCalled();
    calling = working = drafted = false;
  }
  await vi.advanceTimersByTimeAsync(SCHEDULE_TICK_MS);
  await settle();
  expect(installed()).toBe(1);
});

it("holds for unsent drafts only while Drafts & sent is off", async () => {
  let drafts = true;
  let listed = false;
  const { updates } = await launch("2026-06-10T22:30", "03:00", {
    // As the app wires it: drafts at risk when nothing lists them after.
    draftsAtRisk: () => drafts && !listed,
  });
  await runUntil("2026-06-11T02:59");
  // A draft with Drafts & sent off lasts the window: skipped to tomorrow.
  releases.push("1.2.4");
  await runUntil("2026-06-11T05:01");
  expect(updates.snapshot().state).toBe("ready");
  expect(installed()).toBe(0);
  // With Drafts & sent on, the draft doesn't hold it.
  listed = true;
  await runUntil("2026-06-12T03:01");
  expect(installed()).toBe(1);
  // Nor with no draft and Drafts & sent off, after the restart.
  listed = false;
  drafts = false;
  updates.dispose();
  schedule?.dispose();
  await launch("2026-06-12T22:30", "03:00", {
    draftsAtRisk: () => drafts && !listed,
  });
  await runUntil("2026-06-13T02:59");
  releases.push("1.2.5");
  await runUntil("2026-06-13T03:01");
  expect(installed()).toBe(2);
});

it("doesn't install a release downloaded while a draft appeared", async () => {
  let drafted = false;
  // Hourly background checks run at half past.
  const { updates } = await launch("2026-06-10T22:30", "03:00", {
    draftsAtRisk: () => drafted,
  });
  releases.push("1.2.4");
  await runUntil("2026-06-10T23:31");
  await runUntil("2026-06-11T02:59");
  // The install's feed check finds a newer release, and a draft is typed
  // while it downloads.
  let finish = () => {};
  const answer = holdCheck();
  await vi.advanceTimersByTimeAsync(SCHEDULE_TICK_MS);
  await settle();
  answer(
    handle("1.2.5", { download: () => new Promise((done) => (finish = done)) }),
  );
  await settle();
  expect(updates.snapshot()).toMatchObject({ step: "downloading" });
  drafted = true;
  finish();
  await settle();
  expect(updates.snapshot()).toMatchObject({
    state: "ready",
    version: "1.2.5",
  });
  await vi.advanceTimersByTimeAsync(SCHEDULE_TICK_MS);
  await settle();
  expect(installed()).toBe(0);
  drafted = false;
  await vi.advanceTimersByTimeAsync(SCHEDULE_TICK_MS);
  await settle();
  expect(handles[1]?.install).toHaveBeenCalledOnce();
  expect(installed()).toBe(1);
});

it("drops a check or install in flight when the schedule changes", async () => {
  // Hourly background checks run at half past.
  const { updates, schedule } = await launch("2026-06-10T22:30");
  // Saving 22:00 while the 03:00 check is out.
  await runUntil("2026-06-11T02:59");
  let answer = holdCheck();
  await runUntil("2026-06-11T03:00");
  schedule.setTime("22:00");
  answer(handle("1.2.4"));
  await runUntil("2026-06-11T04:00");
  expect(updates.snapshot().state).toBe("ready");
  expect(installed()).toBe(0);

  // Turning it off while the install downloads a newer release.
  let finish = () => {};
  await runUntil("2026-06-11T21:59");
  answer = holdCheck();
  await runUntil("2026-06-11T22:00");
  answer(
    handle("1.2.5", { download: () => new Promise((done) => (finish = done)) }),
  );
  await settle();
  expect(updates.snapshot()).toMatchObject({ step: "downloading" });
  schedule.setTime(null);
  finish();
  await runUntil("2026-06-11T23:00");
  expect(updates.snapshot()).toMatchObject({
    state: "ready",
    version: "1.2.5",
  });
  expect(installed()).toBe(0);
});

it("retries a failed check once a minute within the window", async () => {
  // Hourly background checks run at half past.
  await launch("2026-06-10T22:30");
  await runUntil("2026-06-11T02:59");
  const checks = platform.check.mock.calls.length;
  for (let i = 0; i < 3; i++)
    platform.check.mockRejectedValueOnce(new Error("offline"));
  await runUntil("2026-06-11T03:02");
  expect(platform.check).toHaveBeenCalledTimes(checks + 3);
  releases.push("1.2.4");
  await runUntil("2026-06-11T03:04");
  expect(installed()).toBe(1);
});

it("looks past an older release a manual check offered", async () => {
  const { updates } = await launch("2026-06-10T22:00");
  platform.check.mockImplementationOnce(async () =>
    handle("1.2.0", { isOlder: true }),
  );
  await updates.checkForUpdate();
  await settle();
  expect(updates.snapshot()).toMatchObject({ state: "ready", isOlder: true });
  // Nothing newer: the offer stays.
  await runUntil("2026-06-11T03:01");
  expect(updates.snapshot()).toMatchObject({ state: "ready", isOlder: true });
  expect(handles[0]?.close).not.toHaveBeenCalled();
  releases.push("1.2.5");
  await runUntil("2026-06-12T03:01");
  expect(handles[0]?.close).toHaveBeenCalled();
  expect(handles[0]?.install).not.toHaveBeenCalled();
  expect(handles[1]?.install).toHaveBeenCalledOnce();
});
