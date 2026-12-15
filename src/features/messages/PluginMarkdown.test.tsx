// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { PluginRuntime } from "../../plugins/runtime";
import {
  ConversationHost,
  type ConversationHostServices,
} from "../conversation/ConversationHost";
import { TargetOpenerProvider } from "../conversation/opener";
import { ConversationService } from "../conversation/service";
import { PanelsService } from "../panels/service";
import { flush } from "../relay/testing";
import {
  MAX_MARKDOWN_DEPTH,
  MAX_MARKDOWN_LENGTH,
} from "../relay/message-content";
import type { RelaySession } from "../relay/session";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function fixture() {
  const root = new Context();
  const runtime = new PluginRuntime(root, async () => ({ apply() {} }));
  const { Markdown } = new ConversationService(root).ui;
  return { root, runtime, Markdown };
}

it.each([
  `buzz://repo?owner=${"b".repeat(64)}&d=example`,
  "buzz://agent/new?card=example",
  "buzz://project",
])(
  "reports unavailable for viewerless internal navigation: %s",
  async (url) => {
    const { root, runtime, Markdown } = fixture();
    const open = vi.fn(async () => ({ status: "opened" as const }));
    root.provide("navigation", {
      open,
    } as unknown as import("../navigation/controller").Navigation);
    const session = {
      viewer: undefined,
      scope: "undefined:undefined",
    } as unknown as RelaySession;
    try {
      render(<Markdown session={session} content={`[Open](${url})`} />);
      await userEvent.click(screen.getByRole("link", { name: "Open" }));
      expect(
        await screen.findByText("This Buzz link couldn’t be opened here."),
      ).toBeVisible();
      expect(open).not.toHaveBeenCalled();
    } finally {
      cleanup();
      await runtime.dispose();
      await root.fiber.dispose();
    }
  },
);

it("injected Markdown preserves safe URLs, formatted Buzz links and image-as-text policy", async () => {
  const { root, runtime, Markdown } = fixture();
  const openLink = vi.fn(() => true);
  const session = {
    unread: undefined,
    channels: {
      list: () => ({ status: "ready", channels: [] }),
      describe: () => ({ state: "found", name: "Release", joined: true }),
      refer: () => () => {},
      subscribeList: () => () => {},
    },
  } as unknown as RelaySession;
  try {
    const { container } = render(
      <Markdown
        session={session}
        openLink={openLink}
        content={
          "**Safe**\n\n<script>alert(1)</script>\n\n[Unsafe](javascript:alert%281%29)\n\n[Credentials](https://user:pass@example.com)\n\n[Relative](/settings)\n\n[Email](mailto:a@example.com)\n\n![Tracking image](https://tracker.example/p.gif)\n\n[Good](https://example.com)\n\n<buzz://channel/release>\n\n[the **release** room](buzz://channel/release)"
        }
      />,
    );
    expect(container.querySelector("strong")).toHaveTextContent("Safe");
    expect(container.querySelector("script, img")).toBeNull();
    expect(document.querySelector('link[as="image"]')).toBeNull();
    expect(screen.getByText("Tracking image")).toBeVisible();
    for (const name of ["Unsafe", "Credentials", "Relative", "Email"])
      expect(screen.getByText(name).closest("a")).toBeNull();
    expect(screen.getByRole("link", { name: "Good" })).toHaveAttribute(
      "rel",
      "noopener noreferrer",
    );
    const raw = screen.getByRole("link", { name: "#Release" });
    const formatted = screen.getByRole("link", { name: "the release room" });
    expect(formatted.querySelector("strong")).toHaveTextContent("release");
    await userEvent.click(raw);
    await userEvent.click(formatted);
    expect(openLink.mock.calls).toEqual([
      ["buzz://channel/release"],
      ["buzz://channel/release"],
    ]);
  } finally {
    cleanup();
    await runtime.dispose();
    await root.fiber.dispose();
  }
});

it.each([
  "x".repeat(MAX_MARKDOWN_LENGTH + 1),
  `${"> ".repeat(MAX_MARKDOWN_DEPTH + 1)}**deep**`,
  `|${" a |".repeat(200)}\n|${" - |".repeat(200)}\n${"| x |\n".repeat(60)}`,
])("falls back to literal text beyond host parsing bounds", async (content) => {
  const { root, runtime, Markdown } = fixture();
  try {
    const { container } = render(
      <Markdown content={content} openLink={() => false} />,
    );
    expect(container.querySelector("pre")?.textContent).toBe(content);
    expect(container.querySelector("strong, blockquote, a, table")).toBeNull();
  } finally {
    cleanup();
    await runtime.dispose();
    await root.fiber.dispose();
  }
});

it("defaults to host Buzz navigation, lets a local override handle links, and recovers without a session", async () => {
  const { root, runtime, Markdown } = fixture();
  const open = vi.fn(async () => ({ status: "opened" as const }));
  root.provide("navigation", {
    open,
  } as unknown as import("../navigation/controller").Navigation);
  const session = {
    unread: undefined,
    viewer: "a".repeat(64),
    scope: `https://community.example:${"a".repeat(64)}`,
    channels: {
      list: () => ({ status: "ready", channels: [] }),
      describe: () => ({ state: "found", name: "Release", joined: true }),
      refer: () => () => {},
      subscribeList: () => () => {},
    },
  } as unknown as RelaySession;
  const content = "[Release](buzz://channel/release)";
  try {
    const view = render(<Markdown session={session} content={content} />);
    await userEvent.click(screen.getByRole("link", { name: "Release" }));
    expect(open).toHaveBeenCalledWith({
      version: 1,
      kind: "conversation",
      channelId: "release",
      scope: {
        viewer: session.viewer,
        communityOrigin: "https://community.example",
      },
    });
    const override = vi.fn(() => true);
    view.rerender(
      <Markdown session={session} content={content} openLink={override} />,
    );
    await userEvent.click(screen.getByRole("link", { name: "Release" }));
    expect(override).toHaveBeenCalledWith("buzz://channel/release");
    expect(open).toHaveBeenCalledTimes(1);
    override.mockReturnValue(false);
    await userEvent.click(screen.getByRole("link", { name: "Release" }));
    expect(open).toHaveBeenCalledTimes(2);
    view.rerender(<Markdown content={content} />);
    await userEvent.click(screen.getByRole("link", { name: "Release" }));
    expect(
      await screen.findByText("This Buzz link couldn’t be opened here."),
    ).toBeVisible();
    expect(open).toHaveBeenCalledTimes(2);
  } finally {
    cleanup();
    await runtime.dispose();
    await root.fiber.dispose();
  }
});

it("uses shared code and table components without optional code actions", async () => {
  const { root, runtime, Markdown } = fixture();
  try {
    const { container } = render(
      <Markdown
        scale="document"
        content={
          "# Guide\n\n```ts\nconst ready = true;\n```\n\n| Area | State |\n| --- | --- |\n| Docs | Ready |"
        }
      />,
    );
    expect(
      screen.getByRole("heading", { name: "Guide", level: 1 }),
    ).toBeVisible();
    expect(container.querySelector("pre code")).toHaveTextContent(
      "const ready = true;",
    );
    expect(screen.getByRole("table")).toBeVisible();
    expect(screen.getByRole("cell", { name: "Ready" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Copy code block" }),
    ).toBeNull();
  } finally {
    cleanup();
    await runtime.dispose();
    await root.fiber.dispose();
  }
});

it("opens matching links in the conversation host panel on plain clicks and opens modified clicks in the desktop browser", async () => {
  const root = new Context();
  const runtime = new PluginRuntime(root, async () => ({
    apply(ctx: Context) {
      ctx.panels.register({
        id: "pulls",
        title: "Pull request",
        matches: (url) => url.startsWith("https://example.org/pulls/"),
        component: ({ target }) => <p>Pull panel: {target}</p>,
      });
    },
  }));
  const panels = new PanelsService(root);
  const { Markdown } = new ConversationService(root).ui;
  runtime.reconcile([
    {
      manifest: { id: "example.pulls", name: "Pulls", apiVersion: 1 },
      enabled: true,
      source: "bundled",
      revision: "1",
      previous: null,
      reloadable: false,
      error: null,
    },
  ]);
  await flush();
  const invoke = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("isTauri", true);
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const viewer = "a".repeat(64);
  const scope = `https://community.example:${viewer}`;
  const session = {
    unread: undefined,
    viewer,
    scope,
    channels: {
      list: () => ({ status: "ready", channels: [] }),
      describe: () => ({ state: "found", name: "Release", joined: true }),
      refer: () => () => {},
      subscribeList: () => () => {},
    },
  } as unknown as RelaySession;
  const host: ConversationHostServices = {
    panels,
    relay: {
      snapshot: () => ({ status: "ready", session, scope }),
    } as unknown as ConversationHostServices["relay"],
    navigation: {
      open: async () => ({ status: "opened" as const }),
    } as unknown as ConversationHostServices["navigation"],
  };
  function LocalOverrideHarness() {
    const [localTarget, setLocalTarget] = useState<string>();
    return (
      <ConversationHost
        host={host}
        session={session}
        scope={scope}
        channelId="release"
        channelName="Release"
      >
        {({ onOpenLink, canOpenLink }) => (
          <TargetOpenerProvider canOpen={canOpenLink} open={onOpenLink}>
            {localTarget && <output>Local: {localTarget}</output>}
            <Markdown
              session={session}
              openLink={(url) => {
                if (!url.endsWith("/local")) return false;
                setLocalTarget(url);
                return true;
              }}
              content="[PR #1](https://example.org/pulls/1) [PR #2](https://example.org/pulls/2) [Local PR](https://example.org/pulls/local)"
            />
          </TargetOpenerProvider>
        )}
      </ConversationHost>
    );
  }
  try {
    render(<LocalOverrideHarness />);

    // Plain click opens the matching conversation panel.
    fireEvent.click(screen.getByRole("link", { name: "PR #1" }));
    expect(
      await screen.findByText("Pull panel: https://example.org/pulls/1"),
    ).toBeVisible();
    expect(invoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    // Primary-modified click on desktop bypasses the host panel and opens in browser.
    const modified = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      metaKey: true,
    });
    fireEvent(screen.getByRole("link", { name: "PR #2" }), modified);
    expect(modified.defaultPrevented).toBe(true);
    expect(
      screen.queryByText("Pull panel: https://example.org/pulls/2"),
    ).not.toBeInTheDocument();
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      "plugin:opener|open_url",
      { url: "https://example.org/pulls/2" },
      undefined,
    );

    // Explicit openLink override handles its link before the conversation host panel.
    fireEvent.click(screen.getByRole("link", { name: "Local PR" }));
    expect(
      await screen.findByText("Local: https://example.org/pulls/local"),
    ).toBeVisible();
    expect(
      screen.queryByText("Pull panel: https://example.org/pulls/local"),
    ).not.toBeInTheDocument();
  } finally {
    cleanup();
    await runtime.dispose();
    await root.fiber.dispose();
  }
});
