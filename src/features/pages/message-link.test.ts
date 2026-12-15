import { expect, it, vi } from "vitest";
import type { OpenTarget } from "../navigation/targets";
import {
  claimsMessageLinks,
  claimsThreadOpens,
  offerMessageLink,
  threadClaims,
} from "./message-link";
import type { RegisteredPage } from "./service";

it("ignores a result whose resolver or validator used the time reserved for Channels", async () => {
  vi.useFakeTimers();
  try {
    const messageId = "f".repeat(64);
    const target: Extract<OpenTarget, { kind: "conversation" }> = {
      version: 1,
      kind: "conversation",
      channelId: "alpha",
      messageId,
      scope: {
        viewer: "a".repeat(64),
        communityOrigin: "https://relay.example",
      },
    };
    const resolve = vi.fn(() => true);
    const page: RegisteredPage = {
      pluginId: "example",
      id: "board",
      key: "example/board",
      revision: "one",
      title: "Board",
      component: () => null,
      route: {
        version: 1,
        resolveMessageLink: () => "board",
        validate: () => {
          vi.advanceTimersByTime(100);
          return true;
        },
      },
    };
    await offerMessageLink(
      { snapshot: () => [page], subscribe: () => () => {} },
      target,
      messageId,
      () => true,
      new AbortController().signal,
      100,
      resolve,
    );
    expect(resolve).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("offers a thread the viewer opens only to pages that opt in, and a link to every resolver", async () => {
  const messageId = "f".repeat(64);
  const scope = {
    viewer: "a".repeat(64),
    communityOrigin: "https://relay.example",
  };
  const page = (id: string, offerThreadOpens?: boolean): RegisteredPage => ({
    pluginId: "example",
    id,
    key: `example/${id}`,
    revision: "one",
    title: id,
    component: () => null,
    route: {
      version: 1,
      validate: () => true,
      resolveMessageLink: vi.fn(() => undefined),
      ...(offerThreadOpens !== undefined && { offerThreadOpens }),
    },
  });
  const linksOnly = page("links");
  const declined = page("declined", false);
  const threads = page("threads", true);
  const reader = (list: RegisteredPage[]) => ({
    snapshot: () => list,
    subscribe: () => () => {},
  });
  expect(claimsMessageLinks(reader([linksOnly, declined]))).toBe(true);
  expect(claimsThreadOpens(reader([linksOnly, declined]))).toBe(false);
  expect(claimsThreadOpens(reader([linksOnly, threads]))).toBe(true);
  const offer = (messageLink: true | "thread") =>
    offerMessageLink(
      reader([linksOnly, declined, threads]),
      {
        version: 1,
        kind: "conversation",
        channelId: "alpha",
        messageId,
        scope,
        messageLink,
      },
      messageId,
      () => true,
      new AbortController().signal,
      1000,
      () => true,
    );
  const asked = () =>
    [linksOnly, declined, threads].filter(
      (candidate) =>
        vi.mocked(candidate.route?.resolveMessageLink)?.mock.calls.length,
    );
  await offer("thread");
  expect(asked()).toEqual([threads]);
  await offer(true);
  expect(asked()).toEqual([linksOnly, declined, threads]);
});

it.each([
  [200, true],
  [300, false],
])(
  "a page answering a thread open after %i ms claims it: %s",
  async (delay, claims) => {
    vi.useFakeTimers();
    try {
      const messageId = "f".repeat(64);
      const page: RegisteredPage = {
        pluginId: "example",
        id: "board",
        key: "example/board",
        revision: "one",
        title: "Board",
        component: () => null,
        route: {
          version: 1,
          validate: () => true,
          offerThreadOpens: true,
          resolveMessageLink: () =>
            new Promise((done) => setTimeout(() => done("board"), delay)),
        },
      };
      const open = vi.fn();
      const offer = threadClaims(
        { snapshot: () => [page], subscribe: () => () => {} },
        { open },
      ).offer(
        {
          scope: {
            viewer: "a".repeat(64),
            communityOrigin: "https://relay.example",
          },
          channelId: "alpha",
          messageId,
          threadRootId: messageId,
        },
        () => true,
        new AbortController().signal,
      );
      await vi.advanceTimersByTimeAsync(1000);
      expect(await offer).toBe(claims);
      expect(open).toHaveBeenCalledTimes(claims ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  },
);
