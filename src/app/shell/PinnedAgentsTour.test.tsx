// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { readyAgentChoices } from "../../features/agents/test-fakes";
import type { PagesReader } from "../../features/pages/service";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import { SeenService } from "../../features/seen/service";
import { setDefaultAgent } from "../../features/solo/default-agent";
import { ToursService } from "../../features/tours/service";
import { PinnedAgentsIntroduction } from "./PinnedAgentsTour";
import {
  pinnedAgentsTourKey,
  replayPinnedAgentsTour,
} from "./pinned-agents-tour";

const roots: Context[] = [];
afterEach(async () => {
  cleanup();
  for (const root of roots.splice(0)) await root.fiber.dispose();
  localStorage.clear();
  document.body.replaceChildren();
  vi.useRealTimers();
});

it.each([false, true])(
  "introduces the feature, includes Bestie only for an existing pinned DM (%s), and remembers dismissal",
  async (withDm) => {
    vi.useFakeTimers();
    const root = new Context();
    roots.push(root);
    const viewer = "a".repeat(64);
    const agent = "b".repeat(64);
    const scope = `https://tour.example:${viewer}`;
    const subscribe = () => () => {};
    const seen = new SeenService(root, {
      snapshot: () => ({ viewer }),
      subscribe,
    });
    const tours = new ToursService(root, seen);
    tours.declare({ key: pinnedAgentsTourKey, kind: "whats-new" });
    const second = "c".repeat(64);
    const choices = readyAgentChoices([
      { pubkey: agent, name: "Agent" },
      { pubkey: second, name: "Second agent" },
    ]);
    for (const choice of choices.selectable) choice.managed = false;
    const list = {
      status: "ready",
      channels: withDm
        ? [{ id: "existing-dm", channelType: "dm", members: [viewer, agent] }]
        : [],
    };
    const session = {
      scope,
      profiles: {
        snapshot: () => new Map(),
        subscribe,
        ensure: async () => {},
      },
      channels: { list: () => list, subscribeList: subscribe, ensureList() {} },
      agentChoices: {
        snapshot: () => choices,
        subscribe,
        retain: subscribe,
        ensure() {},
      },
    } as unknown as RelaySession;
    const connection = { session, scope, viewer, status: "ready" };
    const relay = {
      snapshot: () => connection,
      subscribe,
    } as unknown as RelayData;
    const pages = {
      snapshot: () => [{ key: "buzz.bestie/bestie" }],
      subscribe,
    } as unknown as PagesReader;
    setDefaultAgent(scope, agent);
    const anchor = document.createElement("button");
    anchor.dataset.agentAsk = scope;
    document.body.append(anchor);
    render(
      <PinnedAgentsIntroduction relay={relay} tours={tours} pages={pages} />,
    );
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    vi.useRealTimers();
    const user = userEvent.setup();
    expect(
      screen.getByRole("dialog", { name: "Pinned agents tour" }),
    ).toBeVisible();
    expect(
      screen.queryByText("Your existing Bestie chat is in Direct messages.") !==
        null,
    ).toBe(withDm);
    await user.click(
      screen.getByRole("button", { name: "Choose your agents" }),
    );
    expect(screen.getByRole("checkbox", { name: "Agent" })).toBeChecked();
    await user.click(screen.getByRole("checkbox", { name: "Second agent" }));
    const search = screen.getByRole("searchbox", { name: "Search agents" });
    await user.type(search, "Second");
    await user.keyboard("{ArrowLeft}");
    expect(search).toHaveFocus();
    expect(screen.queryByRole("checkbox", { name: "Agent" })).toBeNull();
    expect(
      screen.getByRole("checkbox", { name: "Second agent" }),
    ).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(
      screen.getByRole("button", { name: "Choose your agents" }),
    );
    expect(
      screen.getByRole("checkbox", { name: "Second agent" }),
    ).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(seen.has(pinnedAgentsTourKey)).toBe(true);
    expect(
      screen.queryByRole("dialog", { name: "Pinned agents tour" }),
    ).toBeNull();
    // Deliberate replay uses the same overlay even though automatic display ended.
    act(() => replayPinnedAgentsTour(scope));
    expect(
      screen.getAllByRole("dialog", { name: "Pinned agents tour" }),
    ).toHaveLength(1);
    await user.click(
      screen.getByRole("button", { name: "Choose your agents" }),
    );
    expect(
      screen.getByRole("checkbox", { name: "Second agent" }),
    ).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(
      screen.queryByRole("dialog", { name: "Pinned agents tour" }),
    ).toBeNull();
    expect(list.channels).toHaveLength(withDm ? 1 : 0);
  },
);
