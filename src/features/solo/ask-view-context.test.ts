import { expect, it } from "vitest";
import type { RelaySession } from "../relay/session";
import type { ChannelSummary } from "../relay/contracts";
import { askViewContext, registerAskViewContext } from "./ask-view-context";

it("keeps view snapshots in their session and excludes shared or unresolved audiences", () => {
  const viewer = "viewer",
    agent = "agent";
  let channel: ChannelSummary = {
    id: "chat",
    name: "Chat",
    channelType: "solo",
    creator: viewer,
    private: true,
    members: [viewer, agent],
  };
  const session = {
    viewer,
    channels: { get: () => channel },
    profiles: { owner: (key: string) => (key === agent ? viewer : undefined) },
  } as unknown as RelaySession;
  const view = {
    channelId: "source",
    thread: { channelId: "other", rootId: "a".repeat(64) },
  };
  const stop = registerAskViewContext(session, () => view);
  const snapshot = askViewContext(session, "chat");
  view.thread.rootId = "b".repeat(64);
  expect(snapshot?.thread?.rootId).toBe("a".repeat(64));
  expect(askViewContext({} as RelaySession)).toBeUndefined();
  const original = channel;
  const { members: _members, ...withoutRoster } = original;
  for (const changed of [
    { ...original, visibility: "public" as const },
    { ...original, members: [viewer, agent, "another-person"] },
    withoutRoster,
    { ...original, metadataCached: true as const },
    { ...original, creator: "another-person" },
  ]) {
    channel = changed;
    expect(askViewContext(session, "chat")).toBeUndefined();
    channel = original;
  }
  const stopReplacement = registerAskViewContext(session, () => ({
    channelId: "new-view",
  }));
  stop();
  expect(askViewContext(session)?.channelId).toBe("new-view");
  stopReplacement();
  expect(askViewContext(session)).toBeUndefined();
});
