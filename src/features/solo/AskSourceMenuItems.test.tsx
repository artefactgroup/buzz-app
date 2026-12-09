// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import type { ChannelMessage, ChannelSummary } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import { AskSourceMenuItems } from "./AskSourceMenuItems";
import { askSourceDescription } from "./ask-sources";

afterEach(cleanup);

it("lets the viewer choose among their private source chats without exposing others", async () => {
  const user = userEvent.setup();
  const message = {
    id: "a".repeat(64),
    channelId: "source",
  } as ChannelMessage;
  const chat: ChannelSummary = {
    id: "first",
    name: "First discussion",
    channelType: "solo",
    private: true,
    creator: "viewer",
    description: askSourceDescription(
      `buzz://message?channel=source&id=${message.id}`,
    ),
  };
  const session = {
    viewer: "viewer",
    channels: {
      list: () => ({
        channels: [
          chat,
          { ...chat, id: "second", name: "Second discussion" },
          {
            ...chat,
            id: "foreign",
            name: "Someone else’s chat",
            creator: "peer",
          },
          { ...chat, id: "public", name: "Public chat", private: undefined },
          { ...chat, id: "cached", name: "Unconfirmed chat", cached: true },
          {
            ...chat,
            id: "left",
            name: "Left chat",
            viewerMembership: { pubkey: "viewer", joined: false },
          },
        ],
      }),
    },
  } as unknown as RelaySession;
  const navigate = vi.fn();
  render(
    <MenuRoot>
      <MenuTrigger>Message actions</MenuTrigger>
      <MenuPopup>
        <AskSourceMenuItems
          session={session}
          message={message}
          onOpenLink={navigate}
        />
      </MenuPopup>
    </MenuRoot>,
  );
  screen.getByRole("button", { name: "Message actions" }).focus();
  await user.keyboard("{ArrowDown}");
  const submenu = await screen.findByRole("menuitem", {
    name: "Open your agent chat",
  });
  submenu.focus();
  await user.keyboard("{ArrowRight}");
  await screen.findByRole("menuitem", { name: "First discussion" });
  expect(
    screen.queryByRole("menuitem", {
      name: /Someone else|Public chat|Unconfirmed chat|Left chat/,
    }),
  ).toBeNull();
  await user.click(screen.getByRole("menuitem", { name: "Second discussion" }));
  expect(navigate).toHaveBeenCalledWith("buzz://channel/second");
});
