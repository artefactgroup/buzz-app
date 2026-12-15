// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HostService, type Host } from "./service";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: vi.fn(),
  invoke: vi.fn(),
  Channel: class {},
}));
beforeEach(() => {
  vi.mocked(isTauri).mockReturnValue(true);
  vi.mocked(invoke).mockReset();
});
afterEach(cleanup);

async function plugin() {
  const root = new Context();
  new HostService(root);
  let host!: Host;
  await root
    .extend({
      pluginOwner: { id: "example.one", revision: "rev", secretSlots: ["api"] },
    })
    .plugin({
      inject: ["host"],
      apply: (ctx: Context) => {
        host = ctx.host;
      },
    });
  return (options: { disabled?: boolean } = {}) => {
    if (!host.secrets) throw new Error("No secrets API");
    return host.secrets.entryButton("api", {
      label: "Connect",
      onResult: () => {
        throw new Error("No form opened, so nothing ends");
      },
      ...options,
    });
  };
}

// A trusted activation needs a real browser: tests/browser/secret-entry.spec.mjs.
it("opens nothing from script or simulated input, and keeps one button across renders", async () => {
  const user = userEvent.setup();
  const button = await plugin();
  const { rerender } = render(button());
  const connect = screen.getByRole("button", { name: "Connect" });

  connect.click();
  fireEvent.click(connect);
  fireEvent.keyDown(connect, { key: "Enter" });
  fireEvent.keyUp(connect, { key: " " });
  await user.click(connect);
  await user.keyboard("{Enter} ");
  expect(invoke).not.toHaveBeenCalled();

  rerender(button());
  expect(screen.getByRole("button", { name: "Connect" })).toBe(connect);
  rerender(button({ disabled: true }));
  expect(connect).toBeDisabled();
  expect(invoke).not.toHaveBeenCalled();
});
