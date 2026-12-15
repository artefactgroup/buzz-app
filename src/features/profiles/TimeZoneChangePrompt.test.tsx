// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { profileFromEvent } from "../communities/api";
import type { Communities, PersonalProfile } from "../communities/service";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { TimeZoneChangePrompt } from "./TimeZoneChangePrompt";
import { answerTimeZone, forgetTimeZoneAnswers } from "./share-time-zone";
import { setTimeZonePromptPreference } from "./time-zone-prompt-preference";

const device = vi.hoisted(() => ({ zone: "America/New_York" }));
vi.mock("./share-time-zone", async (original) => ({
  ...(await original<typeof import("./share-time-zone")>()),
  deviceTimeZone: () => device.zone,
}));

const communities = {} as Communities;
const question = (zone: string) => ({
  name: `This computer’s time zone is ${zone}`,
});
const prompts = () => screen.queryAllByRole("dialog");

/** The lock manager two windows of one app share: one holder at a time. */
function sharedLocks() {
  let last: Promise<unknown> = Promise.resolve();
  return {
    request(
      _name: string,
      { signal }: { signal: AbortSignal },
      callback: () => unknown,
    ) {
      const held = last.then(() => {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        return callback();
      });
      last = held.catch(() => {});
      return held;
    },
  };
}

function profileStore(tz: string | undefined) {
  let content: Record<string, unknown> = {
    name: "Mic",
    website: "https://example.org",
    ...(tz === undefined ? {} : { tz }),
  };
  // The hosts' profile writer: the display name is written to both names.
  const publish = vi.fn(
    async (profile: PersonalProfile, existing: Record<string, unknown>) => {
      const name = profile.name.trim();
      content = { ...existing, ...profile, name, display_name: name };
    },
  );
  return {
    publish,
    /** Another save of the profile's zone, as from Settings. */
    share(zone: string) {
      content = { ...content, tz: zone };
    },
    inspect: async () => profileFromEvent({ content: JSON.stringify(content) }),
    saved: () =>
      typeof content.tz === "string" && content.tz ? content.tz : undefined,
  };
}

function Prompt({
  store,
  saved = store.saved(),
  hidden = false,
  app = communities,
}: {
  store: ReturnType<typeof profileStore>;
  saved?: string | undefined;
  hidden?: boolean;
  /** Each window has its own communities, so its own record of writes. */
  app?: Communities;
}) {
  return (
    <TimeZoneChangePrompt
      communities={app}
      community="https://community.example.org"
      viewer="viewer"
      scope="https://community.example.org:viewer"
      saved={saved}
      hidden={hidden}
      inspect={store.inspect}
      publish={store.publish}
    />
  );
}

/** Moves the device and brings the window back to the front. */
async function moveDevice(zone: string) {
  device.zone = zone;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
}

beforeEach(() => {
  device.zone = "America/New_York";
  setTimeZonePromptPreference("ask");
  vi.stubGlobal("navigator", { ...navigator, locks: sharedLocks() });
});
afterEach(() => {
  cleanup();
  // Forgets failed updates too.
  setTimeZonePromptPreference("ask");
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("asks once the device zone differs from the saved zone", async () => {
  const store = profileStore("America/New_York");
  render(
    <ToastProvider>
      <Prompt store={store} />
    </ToastProvider>,
  );
  await act(async () => {});
  expect(prompts()).toHaveLength(0);

  await moveDevice("Europe/Paris");
  expect(
    await screen.findByRole("dialog", question("Europe/Paris")),
  ).toHaveTextContent("Your profile shows America/New York. Update it?");
});

it("rechecks the device zone when the window becomes visible", async () => {
  render(
    <ToastProvider>
      <Prompt store={profileStore("America/New_York")} />
    </ToastProvider>,
  );
  device.zone = "Europe/Paris";
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(
    await screen.findByRole("dialog", question("Europe/Paris")),
  ).toBeVisible();
});

it("Update saves and publishes the device zone, keeping other fields", async () => {
  const store = profileStore("Pacific/Honolulu");
  const view = render(
    <ToastProvider>
      <Prompt store={store} />
    </ToastProvider>,
  );
  await screen.findByRole("dialog", question("America/New York"));
  await userEvent.click(screen.getByRole("button", { name: "Update" }));

  expect(await screen.findByText("Time zone updated")).toBeVisible();
  expect(store.publish).toHaveBeenCalledExactlyOnceWith(
    { name: "Mic", picture: "", about: "" },
    { name: "Mic", website: "https://example.org", tz: "America/New_York" },
    "Mic",
    undefined,
    false,
  );
  expect(await store.inspect()).toMatchObject({
    existing: { website: "https://example.org", tz: "America/New_York" },
  });
  expect(screen.queryByRole("dialog", question("America/New York"))).toBeNull();
  // The saved zone now matches, and stays quiet for a window that lags.
  view.rerender(
    <ToastProvider>
      <Prompt store={store} saved="Pacific/Honolulu" />
    </ToastProvider>,
  );
  await act(async () => {});
  expect(screen.queryByRole("dialog", question("America/New York"))).toBeNull();
});

it("keeps asking, with the reason, when the update is not saved", async () => {
  const store = profileStore("Pacific/Honolulu");
  store.publish.mockRejectedValueOnce(new Error("Relay refused"));
  render(
    <ToastProvider>
      <Prompt store={store} />
    </ToastProvider>,
  );
  await screen.findByRole("dialog", question("America/New York"));
  await userEvent.click(screen.getByRole("button", { name: "Update" }));
  expect(
    await screen.findByText(/Your profile couldn’t be updated/),
  ).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Update" }));
  expect(await screen.findByText("Time zone updated")).toBeVisible();
  expect(store.saved()).toBe("America/New_York");
});

it("Not now quiets that zone until the device moves to another", async () => {
  const store = profileStore("Pacific/Honolulu");
  render(
    <ToastProvider>
      <Prompt store={store} />
    </ToastProvider>,
  );
  await screen.findByRole("dialog", question("America/New York"));
  await userEvent.click(screen.getByRole("button", { name: "Not now" }));
  expect(prompts()).toHaveLength(0);

  // Still in New York: focus, a restart and another window all stay quiet.
  await moveDevice("America/New_York");
  cleanup();
  render(
    <ToastProvider>
      <Prompt store={store} />
    </ToastProvider>,
  );
  await act(async () => {});
  expect(prompts()).toHaveLength(0);
  expect(store.publish).not.toHaveBeenCalled();

  await moveDevice("Europe/Paris");
  expect(
    await screen.findByRole("dialog", question("Europe/Paris")),
  ).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Not now" }));

  // Back in New York after Paris is a new move, so it asks again.
  await moveDevice("America/New_York");
  expect(
    await screen.findByRole("dialog", question("America/New York")),
  ).toBeVisible();
});

it.each([
  ["the same zone", "America/New_York", "America/New_York"],
  ["an old name for the device zone", "Asia/Calcutta", "Asia/Kolkata"],
  ["a new name for the device zone", "Europe/Kyiv", "Europe/Kiev"],
  ["a link to the device zone", "US/Pacific", "America/Los_Angeles"],
  ["another name for UTC", "Etc/GMT", "UTC"],
  ["a link engines disagree on", "EST5EDT", "America/New_York"],
  ["no zone", undefined, "America/New_York"],
  ["the opt-out", "", "America/New_York"],
])("asks nothing when the profile saved %s", async (_case, saved, zone) => {
  device.zone = zone;
  render(
    <ToastProvider>
      <Prompt store={profileStore(saved)} saved={saved} />
    </ToastProvider>,
  );
  await act(async () => {});
  await moveDevice(zone);
  expect(prompts()).toHaveLength(0);
});

it("asks in one window when several are open, and an answer settles all", async () => {
  const store = profileStore("Pacific/Honolulu");
  const first = render(
    <ToastProvider>
      <Prompt store={store} />
    </ToastProvider>,
  );
  render(
    <ToastProvider>
      <Prompt store={store} />
    </ToastProvider>,
  );
  await screen.findByRole("dialog", question("America/New York"));
  await moveDevice("America/New_York");
  expect(prompts()).toHaveLength(1);

  // Closing the asking window hands the question to the other.
  first.unmount();
  expect(
    await screen.findByRole("dialog", question("America/New York")),
  ).toBeVisible();
  expect(prompts()).toHaveLength(1);

  await userEvent.click(screen.getByRole("button", { name: "Not now" }));
  await act(async () => {});
  expect(prompts()).toHaveLength(0);
});

it("stays out of sight behind Settings and leaves the question to another window", async () => {
  const store = profileStore("Pacific/Honolulu");
  const view = render(
    <ToastProvider>
      <Prompt store={store} hidden />
    </ToastProvider>,
  );
  await act(async () => {});
  expect(prompts()).toHaveLength(0);

  render(
    <ToastProvider>
      <Prompt store={store} />
    </ToastProvider>,
  );
  expect(
    await screen.findByRole("dialog", question("America/New York")),
  ).toBeVisible();

  // Closing Settings does not ask a second time.
  view.rerender(
    <ToastProvider>
      <Prompt store={store} />
    </ToastProvider>,
  );
  await act(async () => {});
  expect(prompts()).toHaveLength(1);
});

it("a window out of sight leaves the question to one in use", async () => {
  const store = profileStore("Pacific/Honolulu");
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("hidden");
  render(
    <ToastProvider>
      <Prompt store={store} />
    </ToastProvider>,
  );
  await act(async () => {});
  expect(prompts()).toHaveLength(0);

  visibility.mockReturnValue("visible");
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(
    await screen.findByRole("dialog", question("America/New York")),
  ).toBeVisible();
  visibility.mockRestore();
});

it("asks nothing once the question is turned off, in every window", async () => {
  render(
    <ToastProvider>
      <Prompt store={profileStore("Pacific/Honolulu")} />
    </ToastProvider>,
  );
  await screen.findByRole("dialog", question("America/New York"));
  act(() => setTimeZonePromptPreference("never"));
  expect(prompts()).toHaveLength(0);

  act(() => setTimeZonePromptPreference("ask"));
  expect(
    await screen.findByRole("dialog", question("America/New York")),
  ).toBeVisible();
});

it("asks about a move between zones that keep the same clock", async () => {
  device.zone = "Europe/Paris";
  render(
    <ToastProvider>
      <Prompt store={profileStore("Europe/Berlin")} />
    </ToastProvider>,
  );
  expect(
    await screen.findByRole("dialog", question("Europe/Paris")),
  ).toBeVisible();
});

it("updates the profile without asking unless chosen otherwise, once in one window", async () => {
  localStorage.clear();
  const store = profileStore("Pacific/Honolulu");
  render(
    <ToastProvider>
      <Prompt store={store} />
      <Prompt store={store} />
    </ToastProvider>,
  );
  expect(
    await screen.findByText("Time zone updated to America/New York"),
  ).toBeVisible();
  expect(store.publish).toHaveBeenCalledOnce();
  expect(store.saved()).toBe("America/New_York");
  expect(screen.queryByRole("dialog", question("America/New York"))).toBeNull();
});

it("set to always update, asks once when the update is not saved", async () => {
  setTimeZonePromptPreference("always");
  const store = profileStore("Pacific/Honolulu");
  store.publish.mockRejectedValueOnce(new Error("Relay refused"));
  render(
    <ToastProvider>
      <Prompt store={store} />
    </ToastProvider>,
  );
  expect(
    await screen.findByText(/Your profile couldn’t be updated/),
  ).toBeVisible();
  // Focus does not try again on its own.
  await moveDevice("America/New_York");
  expect(store.publish).toHaveBeenCalledOnce();

  await userEvent.click(screen.getByRole("button", { name: "Update" }));
  expect(await screen.findByText("Time zone updated")).toBeVisible();
  expect(store.saved()).toBe("America/New_York");
});

it("keeps an update under way to one window when its window goes out of sight", async () => {
  setTimeZonePromptPreference("always");
  const store = profileStore("Pacific/Honolulu");
  let finish = () => {};
  const write = store.publish.getMockImplementation();
  store.publish.mockImplementationOnce(async (...args) => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    await write?.(...args);
  });
  const first = render(
    <ToastProvider>
      <Prompt store={store} />
    </ToastProvider>,
  );
  render(
    <ToastProvider>
      <Prompt store={store} app={{} as Communities} />
    </ToastProvider>,
  );
  await vi.waitFor(() => expect(store.publish).toHaveBeenCalledOnce());

  // Settings opens over the window that is updating.
  first.rerender(
    <ToastProvider>
      <Prompt store={store} hidden />
    </ToastProvider>,
  );
  await act(async () => {});
  expect(store.publish).toHaveBeenCalledOnce();

  await act(async () => finish());
  await vi.waitFor(() => expect(store.saved()).toBe("America/New_York"));
  await act(async () => {});
  expect(store.publish).toHaveBeenCalledOnce();
});

it("choosing always update again updates a zone settled earlier", async () => {
  setTimeZonePromptPreference("always");
  const store = profileStore("Pacific/Honolulu");
  const view = render(
    <ToastProvider>
      <Prompt store={store} />
    </ToastProvider>,
  );
  await vi.waitFor(() => expect(store.saved()).toBe("America/New_York"));

  // Settings saves another zone, which settles New York, then Ask.
  store.share("Pacific/Honolulu");
  act(() => {
    answerTimeZone("https://community.example.org:viewer", "America/New_York");
    setTimeZonePromptPreference("ask");
  });
  view.rerender(
    <ToastProvider>
      <Prompt store={store} />
    </ToastProvider>,
  );
  await act(async () => {});
  expect(store.saved()).toBe("Pacific/Honolulu");

  act(() => {
    forgetTimeZoneAnswers();
    setTimeZonePromptPreference("always");
  });
  await vi.waitFor(() => expect(store.saved()).toBe("America/New_York"));
  expect(store.publish).toHaveBeenCalledTimes(2);
});

it("set to always update, a failed zone is not tried again when the prompt returns", async () => {
  setTimeZonePromptPreference("always");
  const store = profileStore("Pacific/Honolulu");
  store.publish.mockRejectedValue(new Error("Relay refused"));
  const view = render(
    <ToastProvider>
      <Prompt store={store} />
    </ToastProvider>,
  );
  expect(
    await screen.findByText(/Your profile couldn’t be updated/),
  ).toBeVisible();

  // A reconnect or a community switch mounts the prompt again.
  view.unmount();
  render(
    <ToastProvider>
      <Prompt store={store} />
    </ToastProvider>,
  );
  expect(
    await screen.findByText(/Your profile couldn’t be updated/),
  ).toBeVisible();
  expect(store.publish).toHaveBeenCalledOnce();

  // Choosing it again tries again.
  act(() => setTimeZonePromptPreference("always"));
  await vi.waitFor(() => expect(store.publish).toHaveBeenCalledTimes(2));
});
