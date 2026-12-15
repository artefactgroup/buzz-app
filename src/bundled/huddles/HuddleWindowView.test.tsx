// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, assert, beforeAll, expect, it, vi } from "vitest";
import { stubAvatarBrowserApis } from "../../features/agents/avatar-testing";
import type { HuddleView } from "../../features/huddle/window";
import { HuddleWindowView } from "./HuddleWindowView";

stubAvatarBrowserApis();
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it("shows and clears the connected call's voice error alongside window errors", () => {
  const view: HuddleView = {
    id: "call",
    title: "Huddle",
    phase: "connected",
    muted: false,
    level: 0,
    dark: false,
    participants: [],
    error: "Codex: Voice disconnected. Leave and rejoin the Huddle to retry.",
  };
  const act = vi.fn();
  const mounted = render(<HuddleWindowView view={view} act={act} />);
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Codex: Voice disconnected.",
  );
  mounted.rerender(
    <HuddleWindowView
      view={view}
      act={act}
      error="Couldn’t update the call."
    />,
  );
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Couldn’t update the call.",
  );
  mounted.rerender(<HuddleWindowView view={view} act={act} />);
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Codex: Voice disconnected.",
  );
  mounted.rerender(
    <HuddleWindowView view={{ ...view, error: undefined }} act={act} />,
  );
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("starts normally, listens while you talk, thinks, and pulses like a human", () => {
  const agent = {
    key: "agent",
    name: "Agent",
    picture: null,
    own: false,
    listening: true,
    level: 0,
  };
  const human = {
    key: "human",
    name: "Human",
    picture: null,
    own: true,
    level: 0,
  };
  const view: HuddleView = {
    id: "call",
    title: "Huddle",
    phase: "connected",
    muted: false,
    level: 0,
    dark: false,
    participants: [human, agent],
  };
  const mounted = render(<HuddleWindowView view={view} act={vi.fn()} />);
  const art = (key = "agent") =>
    mounted.container.querySelector<HTMLElement>(
      `${key === "human" ? "[data-self]" : '[data-participant="agent"]'} [class*="bubbleArtwork"]`,
    );
  const scale = (key = "agent") =>
    art(key)?.style.getPropertyValue("--voice-scale");
  const update = (
    changes: Partial<typeof agent> & { thinking?: boolean } = {},
    humanLevel = 0,
    muted = false,
  ) =>
    mounted.rerender(
      <HuddleWindowView
        view={{
          ...view,
          muted,
          participants: [
            { ...human, level: humanLevel },
            { ...agent, ...changes },
          ],
        }}
        act={vi.fn()}
      />,
    );

  expect(scale()).toBe("1");
  expect(scale()).toBe(scale("human"));
  expect(screen.queryByRole("img", { name: /listening to you/ })).toBeNull();
  update({}, 0.3);
  expect(scale()).toBe("0.8");
  expect(Number(scale("human"))).toBeGreaterThan(1);
  expect(
    screen.getByRole("img", { name: "Agent, listening to you" }),
  ).toBeInTheDocument();
  update({}, 0.3, true);
  expect(scale()).toBe("1");
  update({ listening: false }, 0.3);
  expect(scale()).toBe("1");
  update({ thinking: true });
  expect(scale()).toBe("0.8");
  expect(art()?.hasAttribute("data-thinking")).toBe(true);
  update({ thinking: true, level: 0.3 });
  expect(Number(scale())).toBeGreaterThan(1);
  expect(art()?.hasAttribute("data-thinking")).toBe(false);
  // Speech and the gaps between words use the same range as a human.
  for (const level of [0.2, 0.6, 0, 1, 0.4, 0]) {
    update({ level }, level);
    if (level === 0) expect(scale()).toBe("1");
    expect(scale()).toBe(scale("human"));
  }
});

it("canonicalizes same-community HTTPS /open/ links to buzz:// before IPC openLink and ignores other origins", () => {
  const origin = "https://community.example";
  const event = "a".repeat(64);
  const sameCommunity = `${origin}/open/message?channel=alpha&id=${event}`;
  const otherCommunity = `https://other.example/open/message?channel=alpha&id=${event}`;
  const act = vi.fn();
  const view: HuddleView = {
    id: "call",
    title: "Huddle",
    phase: "connected",
    muted: false,
    level: 0,
    dark: false,
    participants: [],
    discussion: {
      communityOrigin: origin,
      version: 1,
      historyLimited: false,
      status: "ready",
      writable: true,
      sending: false,
      sent: 0,
      hasMore: false,
      rows: [
        {
          id: "msg",
          authorId: "b".repeat(64),
          channelId: "room",
          attachments: [],
          author: "Alex",
          picture: null,
          text: `${sameCommunity} and ${otherCommunity}`,
          time: 1,
          delivery: "seen",
        },
      ],
    },
  };
  render(<HuddleWindowView view={view} act={act} />);
  const links = screen.getAllByRole("link");
  const sameLink = links.find((a) => a.getAttribute("href") === sameCommunity);
  const otherLink = links.find(
    (a) => a.getAttribute("href") === otherCommunity,
  );
  assert.exists(sameLink);
  assert.exists(otherLink);
  fireEvent.click(sameLink);
  expect(act).toHaveBeenCalledWith(
    "openLink",
    `buzz://message?channel=alpha&id=${event}`,
  );
  act.mockClear();
  fireEvent.click(otherLink);
  expect(act).not.toHaveBeenCalledWith("openLink", expect.anything());
});
