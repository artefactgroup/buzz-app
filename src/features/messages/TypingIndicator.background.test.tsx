// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { stubAvatarBrowserApis } from "../agents/avatar-testing";
import type { RelaySession } from "../relay/session";
import { keypair, unsigned } from "../relay/testing";
import { createTyping } from "../relay/typing";
import { TypingIndicator } from "./TypingIndicator";
import { fixture } from "./typing-indicator-testing";

stubAvatarBrowserApis();
afterEach(cleanup);
afterEach(() => vi.useRealTimers());

const epoch = 1_800_000_000;
const pulse = (
  key: ReturnType<typeof keypair>,
  channelId: string,
  at: number,
) =>
  unsigned(key, {
    kind: 20002,
    content: "",
    tags: [["h", channelId]],
    created_at: at,
  });

it("keeps the open quiet conversation still while other conversations type and change profiles", () => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch * 1000);
  const f = fixture();
  const typing = createTyping(
    "viewer",
    () => true,
    (listener) => listener(),
  );
  const session = { ...f.session, typing: typing.capability } as RelaySession;
  const onRender = vi.fn();
  render(
    <Profiler id="quiet" onRender={onRender}>
      <TypingIndicator session={session} channelId="quiet" />
    </Profiler>,
  );
  const renders = onRender.mock.calls.length;
  const typers = Array.from({ length: 300 }, () => keypair());
  for (let second = 0; second < 6; second++) {
    act(() => {
      typing.accept(
        typers.map((key, index) =>
          pulse(key, `c${index % 60}`, epoch + second),
        ),
        true,
      );
    });
    for (const key of typers.slice(0, 20))
      f.publishProfile(key.pubkey, { name: `Agent ${second}`, isAgent: true });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
  }
  expect(onRender).toHaveBeenCalledTimes(renders);
  // Someone typing here still shows at once.
  const [here = keypair()] = typers;
  act(() => {
    typing.accept([pulse(here, "quiet", epoch + 6)], true);
  });
  expect(onRender.mock.calls.length).toBeGreaterThan(renders);
  typing.dispose();
});
