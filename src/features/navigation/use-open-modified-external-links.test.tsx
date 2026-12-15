// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useOpenModifiedExternalLinks } from "./use-open-modified-external-links";

function Host({ children }: { children: React.ReactNode }) {
  useOpenModifiedExternalLinks();
  return <>{children}</>;
}

function desktopOpener(platform: string) {
  const invoke = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("isTauri", true);
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  return invoke;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ["MacIntel", { metaKey: true }, "https://example.org/docs/guide?tab=1#top"],
  ["Win32", { ctrlKey: true }, "https://example.org/issues/42"],
  ["Linux x86_64", { ctrlKey: true }, "http://example.org/status"],
] as const)(
  "opens unhandled external target=_blank links on %s desktop primary-modified clicks",
  (platform, modifier, url) => {
    const invoke = desktopOpener(platform);
    render(
      <Host>
        <a href={url} target="_blank" rel="noopener noreferrer">
          <span>Open resource</span>
        </a>
      </Host>,
    );
    // Click on a nested element inside the anchor to exercise ancestor lookup.
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      ...modifier,
    });
    fireEvent(screen.getByText("Open resource"), event);
    expect(event.defaultPrevented).toBe(true);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      "plugin:opener|open_url",
      { url },
      undefined,
    );
  },
);

it("ignores web builds, wrong modifiers, handled clicks, non-_blank targets, and non-http(s) links", () => {
  // Web (not Tauri): never intercepts.
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const web = render(
    <Host>
      <a href="https://example.org/web" target="_blank" rel="noreferrer">
        Web link
      </a>
    </Host>,
  );
  const webClick = new MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    metaKey: true,
  });
  // Prevent jsdom navigation after observing our handler's decision.
  let webPrevented: boolean | undefined;
  window.addEventListener(
    "click",
    (e) => {
      webPrevented = e.defaultPrevented;
      e.preventDefault();
    },
    { once: true },
  );
  fireEvent(screen.getByRole("link", { name: "Web link" }), webClick);
  expect(webPrevented).toBe(false);
  web.unmount();

  const invoke = desktopOpener("MacIntel");
  render(
    <Host>
      <a href="https://example.org/blank" target="_blank" rel="noreferrer">
        External blank
      </a>
      <a
        href="https://example.org/handled"
        target="_blank"
        rel="noreferrer"
        onClick={(e) => e.preventDefault()}
      >
        Already handled
      </a>
      <a href="https://example.org/same">Same frame</a>
      <a href="buzz://channel/general" target="_blank" rel="noreferrer">
        Buzz link
      </a>
      <a href="mailto:reader@example.org" target="_blank" rel="noreferrer">
        Email link
      </a>
      <a href="/settings" target="_blank" rel="noreferrer">
        Relative link
      </a>
      <a href="#section" target="_blank" rel="noreferrer">
        Fragment link
      </a>
    </Host>,
  );

  const clickWithoutNavigating = (
    target: HTMLElement,
    init: MouseEventInit,
  ) => {
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    let prevented: boolean | undefined;
    window.addEventListener(
      "click",
      (e) => {
        prevented = e.defaultPrevented;
        e.preventDefault();
      },
      { once: true },
    );
    fireEvent(target, event);
    return prevented;
  };

  const blank = screen.getByRole("link", { name: "External blank" });
  // Plain click, Ctrl+click on macOS, extra modifiers, and non-left clicks are ignored.
  expect(clickWithoutNavigating(blank, {})).toBe(false);
  expect(clickWithoutNavigating(blank, { ctrlKey: true })).toBe(false);
  expect(clickWithoutNavigating(blank, { metaKey: true, shiftKey: true })).toBe(
    false,
  );
  expect(clickWithoutNavigating(blank, { metaKey: true, altKey: true })).toBe(
    false,
  );
  expect(clickWithoutNavigating(blank, { metaKey: true, button: 1 })).toBe(
    false,
  );

  // Already-prevented click (e.g., MessageLink handled it) does not double-open.
  fireEvent(
    screen.getByRole("link", { name: "Already handled" }),
    new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      metaKey: true,
    }),
  );

  // Non-_blank and non-http(s) links are ignored.
  for (const name of [
    "Same frame",
    "Buzz link",
    "Email link",
    "Relative link",
    "Fragment link",
  ]) {
    expect(
      clickWithoutNavigating(screen.getByRole("link", { name }), {
        metaKey: true,
      }),
    ).toBe(false);
  }

  expect(invoke).not.toHaveBeenCalled();

  // On non-macOS, Meta+click is also ignored.
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  expect(clickWithoutNavigating(blank, { metaKey: true })).toBe(false);
  expect(invoke).not.toHaveBeenCalled();
});
