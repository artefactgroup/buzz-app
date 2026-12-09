import { expect, it } from "vitest";
import type { ChannelSummary } from "../relay/contracts";
import { askContextDenied } from "./ask-context-access";

const privateChannel: ChannelSummary = {
  id: "example",
  name: "Private discussion",
  visibility: "private",
  members: ["owner"],
};

it("refuses a private source only when a current complete roster excludes the agent", () => {
  expect(askContextDenied(privateChannel, "agent")).toBe(true);
  expect(
    askContextDenied(
      { ...privateChannel, members: ["owner", "agent"] },
      "agent",
    ),
  ).toBe(false);
  expect(
    askContextDenied({ ...privateChannel, visibility: "public" }, "agent"),
  ).toBe(false);
  // Unlisted open channels can still be read by a named link.
  expect(
    askContextDenied(
      { ...privateChannel, visibility: "public", hidden: true },
      "agent",
    ),
  ).toBe(false);
});

it("keeps ordinary link behavior when membership or visibility evidence is unknown", () => {
  const { members: _members, ...withoutRoster } = privateChannel;
  for (const channel of [
    undefined,
    withoutRoster,
    { ...privateChannel, visibility: undefined },
    { ...privateChannel, cached: true as const },
    { ...privateChannel, metadataCached: true as const },
    { ...privateChannel, metadataPending: true },
    { ...privateChannel, pending: true as const },
  ]) {
    expect(askContextDenied(channel, "agent")).toBe(false);
  }
});
