// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { LinkSettings } from "./LinkSettings";
import {
  openGitHubLinksInBuzz,
  setOpenGitHubLinksInBuzz,
} from "./link-preference";
import { setOpenLinksInBrowser } from "../../features/browser/link-preference";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

it("defaults to Buzz and persists browser opening across settings remounts", async () => {
  const user = userEvent.setup();
  const view = render(<LinkSettings active={() => true} />);
  const toggle = screen.getByRole("switch", {
    name: "Open GitHub links in Buzz",
  });
  expect(toggle).toBeChecked();
  await user.click(toggle);
  expect(toggle).not.toBeChecked();
  expect(openGitHubLinksInBuzz()).toBe(false);
  view.unmount();
  render(<LinkSettings active={() => true} />);
  const restored = screen.getByRole("switch", {
    name: "Open GitHub links in Buzz",
  });
  expect(restored).not.toBeChecked();
  restored.focus();
  await user.keyboard(" ");
  expect(restored).toBeChecked();
  expect(openGitHubLinksInBuzz()).toBe(true);
});

it("updates mounted controls for another window's saved choice and storage clear", () => {
  render(<LinkSettings active={() => true} />);
  act(() => setOpenGitHubLinksInBuzz(false));
  expect(
    screen.getByRole("switch", { name: "Open GitHub links in Buzz" }),
  ).not.toBeChecked();
  const key = localStorage.key(0);
  if (!key) throw new Error("Preference was not saved");
  act(() => {
    localStorage.setItem(key, "on");
    window.dispatchEvent(
      new StorageEvent("storage", { key, storageArea: localStorage }),
    );
  });
  expect(
    screen.getByRole("switch", { name: "Open GitHub links in Buzz" }),
  ).toBeChecked();
  act(() => setOpenGitHubLinksInBuzz(false));
  act(() => {
    localStorage.clear();
    window.dispatchEvent(
      new StorageEvent("storage", { key: null, storageArea: localStorage }),
    );
  });
  expect(
    screen.getByRole("switch", { name: "Open GitHub links in Buzz" }),
  ).toBeChecked();
});

it("retains the saved choice on write failure and allows retry", async () => {
  render(<LinkSettings active={() => true} />);
  const write = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(() => {
      throw new Error("Storage unavailable");
    });
  await userEvent.click(
    screen.getByRole("switch", { name: "Open GitHub links in Buzz" }),
  );
  expect(
    screen.getByRole("switch", { name: "Open GitHub links in Buzz" }),
  ).toBeChecked();
  expect(openGitHubLinksInBuzz()).toBe(true);
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Your choice could not be saved",
  );
  write.mockRestore();
  await userEvent.click(
    screen.getByRole("switch", { name: "Open GitHub links in Buzz" }),
  );
  expect(
    screen.getByRole("switch", { name: "Open GitHub links in Buzz" }),
  ).not.toBeChecked();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("shows GitHub links off and locked while all links open in the browser", () => {
  setOpenLinksInBrowser(true);
  try {
    render(<LinkSettings active={() => true} />);
    const toggle = screen.getByRole("switch", {
      name: "Open GitHub links in Buzz",
    });
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    act(() => setOpenLinksInBrowser(false));
    expect(toggle).toBeChecked();
    expect(toggle).not.toHaveAttribute("aria-disabled");
  } finally {
    setOpenLinksInBrowser(false);
  }
});

it("does not save through an inactive settings contribution", async () => {
  render(<LinkSettings active={() => false} />);
  await userEvent.click(
    screen.getByRole("switch", { name: "Open GitHub links in Buzz" }),
  );
  expect(
    screen.getByRole("switch", { name: "Open GitHub links in Buzz" }),
  ).toBeChecked();
  expect(localStorage.length).toBe(0);
});

it("preserves the default when storage cannot be read or has an unknown value", () => {
  setOpenGitHubLinksInBuzz(false);
  const key = localStorage.key(0);
  if (!key) throw new Error("Preference was not saved");
  localStorage.setItem(key, "invalid");
  expect(openGitHubLinksInBuzz()).toBe(true);
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("Storage unavailable");
  });
  expect(openGitHubLinksInBuzz()).toBe(true);
});
