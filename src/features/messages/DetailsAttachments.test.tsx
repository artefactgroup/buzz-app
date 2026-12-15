// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConversationChannel } from "../conversation/Conversation";
import type { RelaySession } from "../relay/session";
import { DetailsReader } from "./DetailsReader";
import type { ChannelMessage } from "../relay/contracts";
import { MediaAttachment } from "./MediaAttachment";
import { MessageRow } from "./MessageRow";

const setPaused = (video: HTMLMediaElement, paused: boolean) =>
  Object.defineProperty(video, "paused", { configurable: true, value: paused });

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    setPaused(this, false);
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    if (this.paused) return;
    setPaused(this, true);
    this.dispatchEvent(new Event("pause"));
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const video = {
  kind: "video" as const,
  url: "https://files.test/demo.mp4",
  name: "demo.mp4",
};
const image = (name: string) => ({
  kind: "image" as const,
  url: `https://files.test/${name}.png`,
  name: `${name}.png`,
});
const file = {
  kind: "file" as const,
  url: "https://files.test/report.pdf",
  name: "report.pdf",
};
const audio = {
  kind: "audio" as const,
  url: "https://files.test/voice.mp3",
  name: "voice.mp3",
};
const media = (url: string) =>
  `/api/relay/media?url=${encodeURIComponent(url)}`;

function row(
  attachments: ChannelMessage["attachments"],
  props: Partial<Parameters<typeof MessageRow>[0]> = {},
) {
  return (
    <MessageRow
      row={{
        id: "root",
        channelId: "channel",
        authorId: "author",
        audience: "details",
        content: "Findings brief\n\nMore of the findings follow.",
        createdAt: 1,
        mentions: [],
        participants: [],
        attachments,
        reactions: [],
        replyCount: 0,
      }}
      profile={{ name: "author" }}
      media={media}
      onOpenLink={() => false}
      day={false}
      retry={undefined}
      {...props}
    />
  );
}

it("keeps a details message's attachments under it as it expands in place", () => {
  render(row([video, image("one"), file, audio]));
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByText("More of the findings follow.")).toBeInTheDocument();
  // The row's own list, once: nothing draws a second copy.
  expect(screen.getAllByRole("button", { name: "Play video" })).toHaveLength(1);
  expect(screen.getAllByText("report.pdf")).toHaveLength(1);
  expect(document.querySelectorAll("audio")).toHaveLength(1);
  expect(document.querySelectorAll('img[src*="one.png"]')).toHaveLength(1);
});

it("opens and plays a hidden row's video in the details reader without reopening the row", () => {
  const brief = row([video], { scope: "hidden-details-video" });
  const message = brief.props.row as ChannelMessage;
  const none = () => () => {};
  const profiles = new Map();
  const history = { rows: [message] };
  const channels = { channels: [] };
  const session = {
    channels: {
      ensure: none,
      list: () => channels,
      subscribeList: none,
      subscribeWindow: none,
      window: () => history,
    },
    profiles: {
      ensure: async () => {},
      snapshot: () => profiles,
      subscribe: none,
    },
    unread: {
      attention: () => ({ unread: false }),
      revision: () => 0,
      subscribe: none,
    },
    media,
  } as unknown as RelaySession;
  const tree = (open: boolean) => (
    <ConversationChannel
      session={session}
      scope="hidden-details-video"
      extensions={undefined}
      channel={{ id: message.channelId, name: "Channel" }}
      interactions={{
        onOpenLink: () => false,
        canOpenLink: () => false,
        onOpenMediaReview() {},
      }}
    >
      <section aria-label="Timeline">{brief}</section>
      {open && (
        <DetailsReader channelId={message.channelId} messageId={message.id}>
          {({ body }) => <section aria-label="Reader">{body}</section>}
        </DetailsReader>
      )}
    </ConversationChannel>
  );
  const view = render(tree(false));
  const timeline = screen.getByRole("region", { name: "Timeline" });
  const toggle = within(timeline).getByRole("button", {
    name: "Hide video",
  });
  fireEvent.click(toggle);
  expect(timeline.querySelector("video")).toBeNull();

  view.rerender(tree(true));
  const reader = screen.getByRole("region", { name: "Reader" });
  expect(
    within(reader).queryByRole("button", { name: /^(Hide video|Video)$/ }),
  ).toBeNull();
  const player = reader.querySelector("video");
  if (!player) throw new Error("Missing reader video");
  fireEvent.click(within(reader).getByRole("button", { name: "Play video" }));
  expect(player.paused).toBe(false);
  expect(timeline.querySelector("video")).toBeNull();

  view.rerender(tree(false));
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(timeline.querySelector("video")).toBeNull();
  fireEvent.click(toggle);
  const reopened = timeline.querySelector("video");
  if (!reopened) throw new Error("Missing reopened row video");
  expect(reopened.paused).toBe(true);
});

it("keeps a row mounted while a reader plays its video, to take it back", async () => {
  const release = vi.fn();
  const keepMounted = vi.fn(() => release);
  const chat = render(row([video], { keepMounted }));
  const brief = document.querySelector("video");
  if (!brief) throw new Error("Missing brief video");
  fireEvent.click(screen.getByRole("button", { name: "Play video" }));
  expect(keepMounted).toHaveBeenCalledExactlyOnceWith("root");
  // A pin is released a task after it is dropped.
  const later = () => act(() => new Promise((resolve) => setTimeout(resolve)));

  // The sheet over the composer draws the reader outside the row.
  const reader = render(
    <MediaAttachment
      attachment={video}
      media={media}
      handoff={{ messageId: "root", reader: true }}
    />,
  );
  // The reader shows the row's own player, which plays on.
  expect(reader.container.querySelector("video")).toBe(brief);
  expect(chat.container.contains(brief)).toBe(false);
  expect(brief.paused).toBe(false);
  await later();
  expect(release).not.toHaveBeenCalled();
  reader.unmount();
  expect(chat.container.contains(brief)).toBe(true);
  expect(brief.paused).toBe(false);
  await later();
  expect(release).not.toHaveBeenCalled();
  expect(keepMounted).toHaveBeenCalledOnce();
});

it("lends a reader the video the chat plays, with the message also shown as its thread's root", () => {
  const chat = render(row([video]));
  const played = chat.container.querySelector("video");
  if (!played) throw new Error("Missing brief video");
  // The thread's root draws the message as a second brief, newer than the
  // chat's.
  const thread = render(row([video]));
  fireEvent.click(
    within(chat.container).getByRole("button", { name: "Play video" }),
  );
  const open = () =>
    render(
      <MediaAttachment
        attachment={video}
        media={media}
        handoff={{ messageId: "root", reader: true }}
      />,
    );
  let reader = open();
  expect(reader.container.querySelector("video")).toBe(played);
  expect(played.paused).toBe(false);
  reader.unmount();
  expect(chat.container.contains(played)).toBe(true);

  // Closing the thread leaves the chat's brief to lend.
  thread.unmount();
  reader = open();
  expect(reader.container.querySelector("video")).toBe(played);
  expect(played.paused).toBe(false);
  reader.unmount();
  expect(chat.container.contains(played)).toBe(true);
});

it("opens the reader's media menu on a right-click of the video it borrows", () => {
  // In one tree, as the app draws the sheet over the composer, so React
  // routes the video's events by where it rendered it.
  const reader = (
    <MediaAttachment
      attachment={video}
      media={media}
      handoff={{ messageId: "root", reader: true }}
    />
  );
  const chat = render(<div>{row([video])}</div>);
  chat.rerender(
    <div>
      {row([video])}
      <section aria-label="Reader">{reader}</section>
    </div>,
  );
  const borrowed = screen
    .getByRole("region", { name: "Reader" })
    .querySelector("video");
  if (!borrowed) throw new Error("Missing borrowed video");
  fireEvent.contextMenu(borrowed, { clientX: 10, clientY: 10 });
  expect(
    screen.getByRole("menuitem", { name: "Copy video URL" }),
  ).toBeInTheDocument();
});

it("keeps a borrowed postered video covered while buffering in the reader, and uncovers an already-decoded one", () => {
  const postered = {
    ...video,
    previewUrl: "https://files.test/poster.jpg",
  };
  render(row([postered]));
  const brief = document.querySelector("video");
  if (!brief) throw new Error("Missing brief video");
  Object.defineProperty(brief, "readyState", {
    configurable: true,
    value: HTMLMediaElement.HAVE_METADATA,
  });

  const reader = render(
    <MediaAttachment
      attachment={postered}
      media={media}
      handoff={{ messageId: "root", reader: true }}
    />,
  );
  expect(
    reader.container.querySelector('img[src*="poster.jpg"]'),
  ).toBeInTheDocument();

  fireEvent.click(
    within(reader.container).getByRole("button", { name: "Play video" }),
  );
  expect(
    reader.container.querySelector('img[src*="poster.jpg"]'),
  ).toBeInTheDocument();

  Object.defineProperty(brief, "readyState", {
    configurable: true,
    value: HTMLMediaElement.HAVE_CURRENT_DATA,
  });
  fireEvent.loadedData(brief);
  expect(
    reader.container.querySelector('img[src*="poster.jpg"]'),
  ).not.toBeInTheDocument();
  reader.unmount();

  const secondReader = render(
    <MediaAttachment
      attachment={postered}
      media={media}
      handoff={{ messageId: "root", reader: true }}
    />,
  );
  expect(
    secondReader.container.querySelector('img[src*="poster.jpg"]'),
  ).not.toBeInTheDocument();
});
