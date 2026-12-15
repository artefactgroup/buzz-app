import { act, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { PageNavigation } from "../navigation/service";
import type { RelaySession } from "../relay/session";
import type { ThreadSnapshot, ThreadView } from "../relay/threads";
import { ThreadLinkOffer } from "./thread-link-offer";

const ROOT = "a".repeat(64);
const REPLY = "b".repeat(64);

function threadView(initial: Partial<ThreadSnapshot>) {
  let snapshot = initial as ThreadSnapshot;
  const listeners = new Set<() => void>();
  const view = {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    snapshot: () => snapshot,
    refresh: async () => {},
    dispose: vi.fn(),
  } as unknown as ThreadView;
  const update = (next: Partial<ThreadSnapshot>) => {
    snapshot = next as ThreadSnapshot;
    for (const listener of listeners) listener();
  };
  return { view, update };
}

it("reads a reply found under a root it wasn't given exactly, and holds until that read answers", () => {
  const reads: { messageId: string; exact: boolean; openedRoot: string }[] = [];
  const first = threadView({ status: "loading" });
  const exact = threadView({ status: "loading" });
  const session = {
    thread(
      _channelId: string,
      messageId: string,
      options: { exact: boolean; openedRoot: string },
    ) {
      reads.push({ messageId, ...options });
      return reads.length === 1 ? first.view : exact.view;
    },
  } as unknown as RelaySession;
  const onSettled = vi.fn();
  render(
    <ThreadLinkOffer
      session={session}
      confirmed
      channelId="alpha"
      messageId={REPLY}
      threadRootId={REPLY}
      navigation={{} as PageNavigation}
      onSettled={onSettled}
    />,
  );
  // The message read as its own thread finishes, showing the root it is a
  // reply of.
  act(() =>
    first.update({
      status: "ready",
      rootVerified: true,
      root: { id: ROOT } as ThreadSnapshot["root"],
    }),
  );
  expect(reads.at(-1)).toMatchObject({
    messageId: REPLY,
    exact: true,
    openedRoot: ROOT,
  });
  expect(onSettled).not.toHaveBeenCalled();
});
