// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { useSyncExternalStore } from "react";
import { Context } from "@deepseek-ai/cordis";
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
import { CommunityLocalSettings } from "./CommunityLocalSettings";
import { createCommunities } from "../features/communities/service";
import { flush } from "../features/relay/testing";
import { ToastProvider } from "../shared/design-system/ui/Toast";
import { readDefaultLifetime } from "../features/solo/default-lifetime";

const mediaUsage = vi.hoisted(() =>
  vi.fn(async (): Promise<number | undefined> => undefined),
);
vi.mock("../features/relay/native", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../features/relay/native")>()),
  nativeMediaUsage: mediaUsage,
}));

const viewer = "a".repeat(64);
const origin = "https://community.example";
const roots: Context[] = [];
async function setup() {
  const community = { id: origin, name: "Published" };
  localStorage.setItem(
    `buzz-client.v1:${viewer}`,
    JSON.stringify({
      profile: { name: "You", picture: "" },
      memberships: [community],
      selected: origin,
    }),
  );
  const root = new Context();
  roots.push(root);
  const communities = createCommunities(
    root,
    false,
    undefined,
    "",
    undefined,
    Promise.resolve(viewer),
  );
  await flush();
  function Page() {
    const snapshot = useSyncExternalStore(
      communities.subscribe,
      communities.snapshot,
    );
    return (
      <CommunityLocalSettings
        communities={communities}
        community={snapshot.memberships[0] ?? community}
        viewer={snapshot.viewer}
      />
    );
  }
  const view = render(<Page />, { wrapper: ToastProvider });
  return { communities, view, user: userEvent.setup() };
}
afterEach(async () => {
  cleanup();
  for (const root of roots.splice(0)) await root.fiber.dispose();
  localStorage.clear();
  vi.restoreAllMocks();
  mediaUsage.mockReset();
  vi.useRealTimers();
});

it("copies the exact community URL, keeps it selectable on clipboard failure, and allows retry", async () => {
  const { user, communities } = await setup();
  const write = vi.fn().mockRejectedValueOnce(new Error("denied"));
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: write },
  });
  await user.click(screen.getByRole("button", { name: "Copy URL" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Select it and copy manually.",
  );
  expect(screen.getByLabelText("Community address")).toHaveValue(origin);
  expect(screen.getByLabelText("Community address")).toHaveAttribute(
    "readonly",
  );
  const copy = screen.getByRole("button", { name: "Copy URL" });
  expect(copy).toHaveTextContent(/^Copy URL$/);
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
  let finish!: () => void;
  write.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  await user.click(screen.getByRole("button", { name: "Copy URL" }));
  try {
    expect(screen.getByRole("button", { name: "Copy URL" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    await user.click(screen.getByRole("button", { name: "Copy URL" }));
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(origin);
  } finally {
    await act(async () => {
      finish();
    });
  }
  // The button shows the copy itself, under the name it always has.
  await waitFor(() => expect(copy).toHaveTextContent(/^Copied$/));
  expect(copy.querySelector(".tabler-icon-check")).not.toBeNull();
  expect(copy).toHaveAccessibleName("Copy URL");
  expect(screen.getByRole("status")).toHaveTextContent(/^Copied$/);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(communities.snapshot().selected).toBe(origin);
});

it("clears this community's cached data, reports a failure inline, and allows retry", async () => {
  const { user, communities } = await setup();
  const clear = vi
    .spyOn(communities.relay, "clearCache")
    .mockRejectedValueOnce(new Error("busy"));
  const button = () => screen.getByRole("button", { name: "Clear cache" });
  await user.click(button());
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn’t clear the cache.",
  );
  let finish!: () => void;
  clear.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  await user.click(button());
  try {
    expect(button()).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(button());
    expect(clear).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => {
      finish();
    });
  }
  expect(await screen.findByText("Cache cleared.")).toBeVisible();
});

it("shows the space this community's saved data uses and measures again after clearing", async () => {
  const MB = 1024 * 1024;
  mediaUsage.mockResolvedValueOnce(14 * MB);
  const { user, communities } = await setup();
  expect(await screen.findByText(/Uses 14 MB on this device\./)).toBeVisible();
  expect(mediaUsage).toHaveBeenCalledWith(origin);
  vi.spyOn(communities.relay, "clearCache").mockResolvedValueOnce();
  mediaUsage.mockResolvedValueOnce(0);
  await user.click(screen.getByRole("button", { name: "Clear cache" }));
  expect(await screen.findByText(/Uses 0 MB on this device\./)).toBeVisible();
});

it("shows a copied URL in the Copy URL button for 1.5 seconds, with no toast", async () => {
  await setup();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
  const copy = screen.getByRole("button", { name: "Copy URL" });
  vi.useFakeTimers();
  await act(async () => fireEvent.click(copy));
  expect(copy).toHaveTextContent(/^Copied$/);

  act(() => vi.advanceTimersByTime(1499));
  expect(copy).toHaveTextContent(/^Copied$/);
  // The clock a toast mounts on has run: the button and its status are all.
  expect(screen.getAllByText(/copied/i)).toHaveLength(2);
  expect(document.querySelector("[data-sonner-toast]")).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(copy).toHaveTextContent(/^Copy URL$/);
  expect(copy.querySelector("svg")).toBeNull();
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
});

it("saves the lifetime new Solo chats start with for this community and account only", async () => {
  const { user } = await setup();
  const scope = `${origin}:${viewer}`;
  const lifetime = () =>
    screen.getByRole("combobox", { name: "New Solo chats" });
  const choose = async (name: RegExp) => {
    await user.click(lifetime());
    await user.click(await screen.findByRole("option", { name }));
  };
  expect(lifetime()).toHaveTextContent("Ongoing");
  await choose(/^Temporary, 7 days/);
  expect(readDefaultLifetime(scope)).toBe(604800);
  expect(lifetime()).toHaveTextContent("Temporary, 7 days");
  expect(readDefaultLifetime(`${origin}:${"b".repeat(64)}`)).toBeUndefined();
  await choose(/^Temporary, 2 weeks/);
  expect(readDefaultLifetime(scope)).toBe(1209600);
  await choose(/^Ongoing/);
  expect(readDefaultLifetime(scope)).toBeUndefined();
});

it("says so when this device can't save the lifetime, and keeps the saved one", async () => {
  const { user } = await setup();
  const scope = `${origin}:${viewer}`;
  const setItem = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(() => {
      throw new Error("quota");
    });
  await user.click(screen.getByRole("combobox", { name: "New Solo chats" }));
  await user.click(
    await screen.findByRole("option", { name: /^Temporary, 1 day/ }),
  );
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Couldn’t save this on this device. Try again.",
  );
  expect(readDefaultLifetime(scope)).toBeUndefined();
  expect(
    screen.getByRole("combobox", { name: "New Solo chats" }),
  ).toHaveTextContent("Ongoing");
  setItem.mockRestore();
  await user.click(screen.getByRole("combobox", { name: "New Solo chats" }));
  await user.click(
    await screen.findByRole("option", { name: /^Temporary, 1 day/ }),
  );
  expect(readDefaultLifetime(scope)).toBe(86400);
  expect(screen.queryByRole("alert")).toBeNull();
});
