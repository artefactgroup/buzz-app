// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createServices, type AppServices } from "../../app/services";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { createLocalAgentActivity } from "../agents/local-activity";
import { AgentCompletionNotifications } from "./AgentCompletionNotifications";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  isTauri: vi.fn(() => false),
}));
vi.mock("@tauri-apps/api/window", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/window")>()),
  getCurrentWindow: vi.fn(),
}));

let services: AppServices | undefined;
afterEach(async () => {
  cleanup();
  vi.mocked(isTauri).mockReturnValue(false);
  await services?.dispose();
  services = undefined;
  vi.restoreAllMocks();
  localStorage.clear();
});

it("keeps a completion through a rerender while native focus is pending", async () => {
  const current = createServices();
  services = current;
  current.notifications.updatePreferences({ sound: false });
  const activity = createLocalAgentActivity();
  const appServices = { ...current, agentActivity: activity.reader };
  let resolveFocus!: (focused: boolean) => void;
  const focus = new Promise<boolean>((resolve) => {
    resolveFocus = resolve;
  });
  vi.mocked(getCurrentWindow).mockReturnValue({
    isFocused: () => focus,
  } as ReturnType<typeof getCurrentWindow>);
  vi.mocked(isTauri).mockReturnValue(true);
  const tree = () => (
    <ToastProvider>
      <AgentCompletionNotifications services={appServices} />
    </ToastProvider>
  );
  const view = render(tree());
  act(() => {
    const work = activity.begin({
      scope: `https://community.example:${"a".repeat(64)}`,
      agent: "agent",
      channelId: "quick-chat",
      messageId: "question",
      threadRootId: "question",
      soloChat: true,
      conversationName: "Quick chat",
    });
    work.started();
    work.finish({ ok: true });
  });
  view.rerender(tree());
  await act(async () => {
    resolveFocus(true);
    await focus;
  });
  expect(await screen.findByText("Agent is done in Quick chat")).toBeVisible();
});
