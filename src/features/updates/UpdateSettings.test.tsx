// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { setAutoResumes } from "../agents/auto-resume";
import { localStore } from "../agents/store";
import { UpdateSettings } from "./UpdateSettings";
import {
  createInstallSchedule,
  INSTALL_SCHEDULE_KEY,
  type InstallSchedule,
} from "./schedule";
import { createUpdates, type UpdatePlatform, type Updates } from "./updates";

const native = vi.hoisted(() => ({
  getVersion: vi.fn(async () => "1.2.3"),
  isTauri: vi.fn(() => false),
  invoke: vi.fn(
    async (): Promise<{ revision: string | null; state: string }> => ({
      revision: null,
      state: "unknown",
    }),
  ),
}));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: native.getVersion }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: native.invoke,
  isTauri: native.isTauri,
}));

let updates: Updates | undefined;
let schedule: InstallSchedule | undefined;
afterEach(() => {
  cleanup();
  schedule?.dispose();
  schedule = undefined;
  updates?.dispose();
  vi.unstubAllEnvs();
  native.isTauri.mockReturnValue(false);
  native.invoke.mockReset().mockResolvedValue({
    revision: null,
    state: "unknown",
  });
  localStorage.clear();
  vi.restoreAllMocks();
});

/** Reactions run in registration order, so the owner finishes its check first. */
async function afterBackgroundCheck(check: ReturnType<typeof vi.fn>) {
  await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
  await Promise.resolve(check.mock.results[0]?.value).catch(() => {});
}

function renderSettings(platform: Partial<UpdatePlatform>) {
  updates = createUpdates({
    desktop: true,
    check: async () => null,
    relaunch: async () => {},
    ...platform,
  });
  render(<UpdateSettings updates={updates} active />);
  return updates;
}

it("keeps the active channel visible after a failed save and lets the user retry", async () => {
  const user = userEvent.setup();
  const check = vi.fn(async () => null);
  renderSettings({
    check,
    channels: async () => ({
      default: "stable",
      channels: [
        { id: "stable", label: "Stable" },
        { id: "beta", label: "Beta" },
      ],
    }),
  });
  await afterBackgroundCheck(check);
  const picker = screen.getByRole("combobox", { name: "Update channel" });
  expect(picker).toHaveTextContent("Stable");
  const chooseBeta = async () => {
    await user.click(picker);
    await waitFor(() =>
      expect(screen.getByRole("option", { name: "Stable" })).toHaveFocus(),
    );
    await user.keyboard("{ArrowDown}");
    await waitFor(() =>
      expect(screen.getByRole("option", { name: "Beta" })).toHaveFocus(),
    );
    await user.keyboard("{Enter}");
    await waitFor(() => expect(picker).toHaveFocus());
  };
  vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new Error("Disk full");
  });
  await chooseBeta();
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(picker).toHaveTextContent("Stable");
  await chooseBeta();
  expect(picker).toHaveTextContent("Beta");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(check).toHaveBeenCalledOnce();
});

it("checks on request and checks again from the latest version", async () => {
  const check = vi.fn(async () => null);
  renderSettings({ check });
  await afterBackgroundCheck(check);
  expect(
    screen.getByRole("heading", { name: "Software updates" }),
  ).toBeVisible();
  expect(
    screen.getByRole("heading", { name: "Update status", level: 3 }),
  ).toBeVisible();
  expect(screen.queryByText(/Native image source:/)).toBeNull();
  expect(screen.queryByText(/Loaded frontend source:/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Build details" })).toBeNull();
  expect(
    screen.getByText("Check if a new version is available."),
  ).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
  expect(
    await screen.findByText("You're on the latest version."),
  ).toBeVisible();
  expect(check).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(3));
});

it("shows progress, then applies a downloaded update", async () => {
  let finishDownload!: () => void;
  const relaunch = vi.fn(async () => {});
  const update = {
    version: "1.2.3",
    download: () =>
      new Promise<void>((resolve) => {
        finishDownload = resolve;
      }),
    install: async () => {},
    close: async () => {},
  };
  renderSettings({ check: async () => update, relaunch });
  expect(await screen.findByText("Downloading update…")).toBeVisible();
  finishDownload();
  expect(
    await screen.findByText(
      "Version 1.2.3 is ready to install. Buzz will restart.",
    ),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Update now" }));
  await vi.waitFor(() => expect(relaunch).toHaveBeenCalledOnce());
});

it("shows only the status while an installed update waits to restart", async () => {
  updates = createUpdates({
    desktop: true,
    check: async () => null,
    relaunch: async () => {},
  });
  vi.spyOn(updates, "snapshot").mockReturnValue({
    state: "installing",
    version: "1.2.4",
    isOlder: false,
    step: "restarting",
  });
  render(<UpdateSettings updates={updates} active />);
  expect(
    await screen.findByText(
      "Version 1.2.4 is installed. Buzz will restart when it's idle.",
    ),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Check for updates" }),
  ).toBeNull();
});

it("reports failures and retries", async () => {
  const check = vi
    .fn<UpdatePlatform["check"]>()
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error("network down"))
    .mockResolvedValue(null);
  renderSettings({ check });
  await afterBackgroundCheck(check);
  fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
  expect(await screen.findByText("Update failed: network down")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(
    await screen.findByText("You're on the latest version."),
  ).toBeVisible();
});

it("explains builds without automatic updates", async () => {
  renderSettings({ desktop: false });
  fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
  expect(
    await screen.findByText(
      "Automatic updates aren't available on this build. Download the latest release manually.",
    ),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
});

it("uses the installed version as the card title without a separate description", async () => {
  native.isTauri.mockReturnValue(true);
  try {
    renderSettings({});
    expect(
      await screen.findByRole("heading", { name: "Version 1.2.3", level: 3 }),
    ).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Update status" })).toBeNull();
    expect(
      screen.queryByText(
        "Keep Buzz up to date with the latest features and fixes.",
      ),
    ).toBeNull();
    expect(native.getVersion).toHaveBeenCalledOnce();
  } finally {
    native.isTauri.mockReturnValue(false);
  }
});

it("discloses separate build identities without separating update status and action", async () => {
  const user = userEvent.setup();
  native.isTauri.mockReturnValue(true);
  native.invoke.mockResolvedValue({
    revision: "b".repeat(40),
    state: "clean",
  });
  vi.stubEnv("VITE_BUZZ_FRONTEND_SOURCE_REVISION", "a".repeat(40));
  vi.stubEnv("VITE_BUZZ_FRONTEND_SOURCE_STATE", "dirty");
  try {
    renderSettings({});
    const disclosure = screen.getByRole("button", { name: "Build details" });
    const action = screen.getByRole("button", { name: "Check for updates" });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/Native image source:/)).toBeNull();
    expect(screen.queryByText(/Loaded frontend source:/)).toBeNull();
    await user.tab();
    expect(action).toHaveFocus();
    await user.tab();
    expect(disclosure).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    expect(
      await screen.findByText(`Native image source: ${"b".repeat(40)} · clean`),
    ).toBeVisible();
    expect(
      screen.getByText(`Loaded frontend source: ${"a".repeat(40)} · dirty`),
    ).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Check if a new version is available.",
    );
    expect(action).toBeVisible();
    await user.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(disclosure).toHaveFocus();
    expect(screen.queryByText(/Native image source:/)).toBeNull();
  } finally {
    native.isTauri.mockReturnValue(false);
  }
});

it.each([
  { revision: null, state: "clean", description: "unknown", rejected: false },
  {
    revision: "d".repeat(40),
    state: "invalid",
    description: `${"d".repeat(40)} · unknown`,
    rejected: false,
  },
  { revision: null, state: "unknown", description: "unknown", rejected: true },
])(
  "shows dirty and unknown honestly for an incomplete identity ($state)",
  async ({ revision, state, description, rejected }) => {
    native.isTauri.mockReturnValue(true);
    const response = deferred<{ revision: string | null; state: string }>();
    native.invoke.mockReturnValue(response.promise);
    vi.stubEnv("VITE_BUZZ_FRONTEND_SOURCE_REVISION", "c".repeat(40));
    vi.stubEnv("VITE_BUZZ_FRONTEND_SOURCE_STATE", "dirty");
    try {
      renderSettings({});
      expect(native.invoke).toHaveBeenCalledWith("get_build_identity");
      fireEvent.click(screen.getByRole("button", { name: "Build details" }));
      expect(screen.getByText("Native image source: unknown")).toBeVisible();
      await act(async () => {
        if (rejected) response.reject(new Error("unknown native command"));
        else response.resolve({ revision, state });
      });
      expect(
        screen.getByText(`Native image source: ${description}`),
      ).toBeVisible();
      expect(
        screen.getByText(`Loaded frontend source: ${"c".repeat(40)} · dirty`),
      ).toBeVisible();
      expect(screen.queryByText(/Native image source: .* · clean/)).toBeNull();
    } finally {
      native.isTauri.mockReturnValue(false);
    }
  },
);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

it("preserves the focused action and status through held check, failure, retry and result", async () => {
  const user = userEvent.setup();
  const first = deferred<null>();
  const retry = deferred<null>();
  const again = deferred<null>();
  const check = vi
    .fn<UpdatePlatform["check"]>()
    .mockResolvedValueOnce(null)
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(retry.promise)
    .mockReturnValueOnce(again.promise);
  renderSettings({ check });
  await afterBackgroundCheck(check);
  const action = screen.getByRole("button", { name: "Check for updates" });
  const status = screen.getByRole("status");
  await user.tab();
  expect(action).toHaveFocus();
  try {
    await user.keyboard("{Enter}");
    await waitFor(() => expect(check).toHaveBeenCalledTimes(2));
    expect(action).toHaveFocus();
    expect(action).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("status")).toBe(status);
    expect(status).toHaveTextContent("Checking for updates…");
    await user.keyboard("{Enter}");
    expect(check).toHaveBeenCalledTimes(2);
    await act(async () => first.reject(new Error("offline")));
    expect(screen.getByRole("button", { name: "Retry" })).toBe(action);
    expect(action).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(check).toHaveBeenCalledTimes(3));
    expect(action).toHaveFocus();
    await act(async () => retry.resolve(null));
    expect(screen.getByRole("button", { name: "Check again" })).toBe(action);
    expect(action).toHaveFocus();
    expect(screen.getByRole("status")).toBe(status);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(check).toHaveBeenCalledTimes(4));
    await user.tab();
    expect(action).not.toHaveFocus();
    await act(async () => again.resolve(null));
    expect(action).not.toHaveFocus();
  } finally {
    await act(async () => {
      first.resolve(null);
      retry.resolve(null);
      again.resolve(null);
    });
  }
});

it("keeps focus through download, install and refused restart", async () => {
  const user = userEvent.setup();
  const download = deferred<void>();
  const install = deferred<void>();
  const update = {
    version: "1.2.3",
    download: () => download.promise,
    install: () => install.promise,
    close: async () => {},
  };
  const check = vi
    .fn<UpdatePlatform["check"]>()
    .mockResolvedValueOnce(null)
    .mockResolvedValue(update);
  renderSettings({
    check,
    relaunch: async () => {
      throw new Error("shutdown refused");
    },
  });
  await afterBackgroundCheck(check);
  const action = screen.getByRole("button", { name: "Check for updates" });
  await user.tab();
  try {
    await user.keyboard("{Enter}");
    await screen.findByText("Downloading update…");
    expect(action).toHaveFocus();
    await act(async () => download.resolve());
    expect(screen.getByRole("button", { name: "Update now" })).toBe(action);
    await user.keyboard("{Enter}");
    expect(await screen.findByText("Installing update…")).toBeVisible();
    expect(action).toHaveFocus();
    expect(action).toHaveAttribute("aria-busy", "true");
    await act(async () => install.resolve());
    expect(screen.getByText("Update failed: shutdown refused")).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry" })).toBe(action);
    expect(action).toHaveFocus();
  } finally {
    await act(async () => {
      download.resolve();
      install.resolve();
    });
  }
});

it("keeps a manual check next to a waiting update", async () => {
  const user = userEvent.setup();
  const update = {
    version: "1.2.4",
    download: async () => {},
    install: async () => {},
    close: async () => {},
  };
  const check = vi
    .fn<UpdatePlatform["check"]>()
    .mockResolvedValueOnce(update)
    .mockResolvedValue(null);
  renderSettings({ check });
  const install = await screen.findByRole("button", { name: "Update now" });
  await user.click(screen.getByRole("button", { name: "Check for updates" }));
  expect(await screen.findByRole("status")).toHaveTextContent(
    "Version 1.2.4 is ready to install. Buzz will restart. It's the newest release.",
  );
  expect(screen.getByRole("button", { name: "Update now" })).toBe(install);
  expect(install).toBeEnabled();
});

it("installs daily at a chosen time and warns while interrupted agents would wait", async () => {
  native.isTauri.mockReturnValue(true);
  const user = userEvent.setup();
  updates = createUpdates({
    desktop: true,
    check: async () => null,
    relaunch: async () => {},
  });
  schedule = createInstallSchedule(updates);
  const agentStorage = localStore(localStorage);
  const onSection = vi.fn();
  const view = (active: boolean) => (
    <UpdateSettings
      updates={updates as Updates}
      schedule={schedule}
      agentStorage={agentStorage}
      onSection={onSection}
      active={active}
    />
  );
  const { rerender } = render(view(true));
  const toggle = screen.getByRole("switch", {
    name: "Install updates automatically",
  });
  const warning = /Interrupted agents will wait for you to resume them/;
  expect(toggle).not.toBeChecked();
  expect(screen.queryByLabelText("Install time")).toBeNull();
  expect(screen.queryByText(warning)).toBeNull();

  await user.click(toggle);
  const time = screen.getByLabelText("Install time");
  expect(time).toHaveValue("03:00");
  expect(screen.getByText(warning)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Agent setup" }));
  expect(onSection).toHaveBeenCalledWith("agents");

  // Saved as soon as it is a whole time, without leaving the field.
  fireEvent.change(time, { target: { value: "05:30" } });
  expect(localStorage.getItem(INSTALL_SCHEDULE_KEY)).toBe("05:30");

  // Choosing auto-resume in Agent setup clears the warning on return.
  await setAutoResumes(agentStorage, true);
  rerender(view(false));
  rerender(view(true));
  expect(screen.queryByText(warning)).toBeNull();

  await user.click(toggle);
  expect(localStorage.getItem(INSTALL_SCHEDULE_KEY)).toBeNull();
  expect(screen.queryByLabelText("Install time")).toBeNull();
});

it("hides the install schedule where Buzz can't update itself", async () => {
  native.isTauri.mockReturnValue(true);
  updates = createUpdates({
    desktop: false,
    check: async () => null,
    relaunch: async () => {},
  });
  schedule = createInstallSchedule(updates);
  render(
    <UpdateSettings updates={updates as Updates} schedule={schedule} active />,
  );
  await act(() => (updates as Updates).checkForUpdate());
  expect(
    screen.queryByRole("switch", { name: "Install updates automatically" }),
  ).toBeNull();
});

it("notes that unsent drafts skip installs while Drafts & sent is off", async () => {
  native.isTauri.mockReturnValue(true);
  const user = userEvent.setup();
  updates = createUpdates({
    desktop: true,
    check: async () => null,
    relaunch: async () => {},
  });
  schedule = createInstallSchedule(updates);
  schedule.setTime("03:00");
  const onSection = vi.fn();
  const view = (draftsListed: boolean) => (
    <UpdateSettings
      updates={updates as Updates}
      schedule={schedule}
      onSection={onSection}
      draftsListed={draftsListed}
      active
    />
  );
  const { rerender } = render(view(false));
  const note = /Updates are skipped while you have unsent drafts/;
  expect(screen.getByText(note)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Manage plugins" }));
  expect(onSection).toHaveBeenCalledWith("plugins");
  rerender(view(true));
  expect(screen.queryByText(note)).toBeNull();
});
