// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelMessage } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import { keypair, signed } from "../relay/testing";
import { createTyping } from "../relay/typing";
import { useActivityIndicator } from "./use-activity-indicator";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const agent = keypair();
const viewer = keypair();
const epoch = 1_800_000_000;
const thread = "c".repeat(64);
const otherThread = "d".repeat(64);
const row = (id: string, threadRootId?: string): ChannelMessage => ({
  id,
  channelId: "here",
  ...(threadRootId ? { threadRootId, replyParentId: threadRootId } : {}),
  authorId: agent.pubkey,
  createdAt: 100,
  content: "",
  mentions: [],
  attachments: [],
  reactions: [],
  participants: [],
  replyCount: 0,
});
const pulse = (channelId: string, root?: string) =>
  signed(agent, {
    kind: 20002,
    content: "",
    tags: [["h", channelId], ...(root ? [["e", root, "", "reply"]] : [])],
    created_at: epoch,
  });

it("shows typing only in its own conversation and thread until it expires", () => {
  vi.useFakeTimers();
  vi.setSystemTime(epoch * 1000);
  const typing = createTyping(
    viewer.pubkey,
    () => true,
    (listener) => listener(),
  );
  const session = { typing: typing.capability } as unknown as RelaySession;
  function Indicator(props: { label: string; message: ChannelMessage }) {
    const live = useActivityIndicator(session, props.message, true);
    return live ? <span>{props.label}</span> : null;
  }
  try {
    render(
      <>
        <Indicator label="Channel typing" message={row("top")} />
        <Indicator label="Thread typing" message={row("reply", thread)} />
      </>,
    );

    act(() =>
      typing.accept([pulse("elsewhere"), pulse("elsewhere", thread)], true),
    );
    expect(screen.queryByText("Channel typing")).toBeNull();
    expect(screen.queryByText("Thread typing")).toBeNull();
    act(() => typing.accept([pulse("here", otherThread)], true));
    expect(screen.queryByText("Thread typing")).toBeNull();

    act(() => typing.accept([pulse("here")], true));
    expect(screen.getByText("Channel typing")).toBeVisible();
    expect(screen.queryByText("Thread typing")).toBeNull();
    act(() => typing.accept([pulse("here", thread)], true));
    expect(screen.getByText("Thread typing")).toBeVisible();

    act(() => vi.advanceTimersByTime(8_000));
    expect(screen.queryByText("Channel typing")).toBeNull();
    expect(screen.queryByText("Thread typing")).toBeNull();
  } finally {
    typing.dispose();
  }
});
