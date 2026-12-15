// @vitest-environment jsdom
import { Context } from "@deepseek-ai/cordis";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ConversationService } from "../../features/conversation/service";
import { resolveMatch } from "../../plugins/contributions";
import { PluginRuntime } from "../../plugins/runtime";
import { LinkSettings } from "./LinkSettings";
import { setShowGitHubCards, showGitHubCards } from "./card-preference";
import * as github from "./index";

const toggle = () => screen.getByRole("switch", { name: "Show GitHub cards" });
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const dispose of cleanups.splice(0)) await dispose();
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

it("defaults to cards and saves both choices independently of link opening", async () => {
  const user = userEvent.setup();
  const view = render(<LinkSettings active={() => true} />);
  expect(toggle()).toBeChecked();
  await user.click(toggle());
  expect(toggle()).not.toBeChecked();
  expect(showGitHubCards()).toBe(false);
  expect(
    screen.getByRole("switch", { name: "Open GitHub links in Buzz" }),
  ).toBeChecked();
  view.unmount();
  render(<LinkSettings active={() => true} />);
  expect(toggle()).not.toBeChecked();
  toggle().focus();
  await user.keyboard(" ");
  expect(toggle()).toBeChecked();
  expect(showGitHubCards()).toBe(true);
});

it("tracks another window and storage clear", () => {
  render(<LinkSettings active={() => true} />);
  act(() => setShowGitHubCards(false));
  expect(toggle()).not.toBeChecked();
  const key = localStorage.key(0);
  if (!key) throw new Error("Preference was not saved");
  act(() => {
    localStorage.setItem(key, "on");
    window.dispatchEvent(
      new StorageEvent("storage", { key, storageArea: localStorage }),
    );
  });
  expect(toggle()).toBeChecked();
  act(() => setShowGitHubCards(false));
  act(() => {
    localStorage.clear();
    window.dispatchEvent(
      new StorageEvent("storage", { key: null, storageArea: localStorage }),
    );
  });
  expect(toggle()).toBeChecked();
});

it("reports failed saves without changing the choice and supports retry", async () => {
  render(<LinkSettings active={() => true} />);
  const write = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(() => {
      throw new Error("Storage unavailable");
    });
  await userEvent.click(toggle());
  expect(toggle()).toBeChecked();
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Your choice could not be saved",
  );
  write.mockRestore();
  await userEvent.click(toggle());
  expect(toggle()).not.toBeChecked();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("does not save an inactive contribution", async () => {
  render(<LinkSettings active={() => false} />);
  await userEvent.click(toggle());
  expect(toggle()).toBeChecked();
  expect(localStorage.length).toBe(0);
});

it("keeps the default for unreadable or unknown stored values", () => {
  setShowGitHubCards(false);
  const key = localStorage.key(0);
  if (!key) throw new Error("Preference was not saved");
  localStorage.setItem(key, "invalid");
  expect(showGitHubCards()).toBe(true);
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("Storage unavailable");
  });
  expect(showGitHubCards()).toBe(true);
});

it("registers and disposes GitHub code preview cards as the preference changes", async () => {
  const root = new Context();
  root.provide("host", {} as never);
  root.provide("panels", { register: () => {} } as never);
  root.provide("relay", { snapshot: () => ({ status: "idle" }) } as never);
  root.provide("agents", {
    addTool: () => {},
    relay: () => undefined,
  } as never);
  const runtime = new PluginRuntime(root, async () => github);
  const conversation = new ConversationService(root);
  cleanups.push(async () => {
    await runtime.dispose();
    await root.fiber.dispose();
  });
  const plugin = {
    manifest: {
      id: "buzz.github",
      name: "GitHub",
      apiVersion: 1 as const,
    },
    enabled: true,
    source: "bundled" as const,
    revision: "one",
    previous: null,
    reloadable: false,
    error: null,
  };
  const lineUrl =
    "https://github.com/example-org/project/blob/main/src/a.ts#L1-L5";
  const fileUrl = "https://github.com/example-org/project/blob/main/src/a.ts";
  const match = (url: string) =>
    resolveMatch(conversation.linkPreviews.snapshot(), url);

  runtime.reconcile([plugin]);
  await vi.waitFor(() =>
    expect(conversation.linkPreviews.snapshot()).toHaveLength(1),
  );
  expect(match(lineUrl)).toBeDefined();
  expect(match(fileUrl)).toBeUndefined();

  // Re-enabling mid-dispose (as the old entry disappears) must wait for
  // disposal to finish and leave one matching registration.
  let sawRemoval = false;
  const unsub = conversation.linkPreviews.subscribe(() => {
    if (!sawRemoval && conversation.linkPreviews.snapshot().length === 0) {
      sawRemoval = true;
      setShowGitHubCards(true);
    }
  });
  setShowGitHubCards(false);
  try {
    await vi.waitFor(() => {
      expect(sawRemoval).toBe(true);
      expect(conversation.linkPreviews.snapshot()).toHaveLength(1);
    });
  } finally {
    unsub();
  }
  expect(match(lineUrl)).toBeDefined();

  setShowGitHubCards(false);
  await vi.waitFor(() =>
    expect(conversation.linkPreviews.snapshot()).toHaveLength(0),
  );
  expect(match(lineUrl)).toBeUndefined();

  // Rapid toggling from off must leave one current registration.
  setShowGitHubCards(true);
  setShowGitHubCards(false);
  setShowGitHubCards(true);
  await vi.waitFor(() =>
    expect(conversation.linkPreviews.snapshot()).toHaveLength(1),
  );
  expect(match(lineUrl)).toBeDefined();

  // Disabling the plugin disposes the registration and its listener.
  runtime.reconcile([]);
  await vi.waitFor(() =>
    expect(conversation.linkPreviews.snapshot()).toHaveLength(0),
  );
  setShowGitHubCards(false);
  setShowGitHubCards(true);
  expect(conversation.linkPreviews.snapshot()).toHaveLength(0);

  // Re-enabling while off starts with no card registration.
  setShowGitHubCards(false);
  runtime.reconcile([plugin]);
  await vi.waitFor(() =>
    expect(conversation.links.snapshot().length).toBeGreaterThan(0),
  );
  expect(conversation.linkPreviews.snapshot()).toHaveLength(0);
});
