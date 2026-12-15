// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Attachment, ChannelMessage } from "../relay/contracts";
import { MessageRow } from "./MessageRow";

// No media listener: `media_stream_base` reports none.
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<object>()),
  invoke: vi.fn(async () => null),
}));

// The masonry's box gets a real size: in one jsdom measures as 0×0, no photo
// mounts.
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return this.matches("[data-photo-masonry]")
        ? new DOMRect(0, 0, 600, 240)
        : new DOMRect();
    },
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const row: ChannelMessage = {
  id: "root",
  channelId: "channel",
  authorId: "author",
  content: "Root",
  createdAt: 1,
  mentions: [],
  participants: [],
  attachments: [],
  reactions: [],
  replyCount: 0,
};

// Mounted, not rendered to markup: the masonry measures its box before it
// mounts any photo.
const renderRow = (attachments: Attachment[]) =>
  render(
    <MessageRow
      row={{ ...row, attachments }}
      profile={undefined}
      media={(url) => url}
      onOpenLink={() => false}
      onOpenMediaReview={() => {}}
      day={false}
      retry={undefined}
    />,
  ).container;

it("lays photos beside a file out in a masonry ahead of the file's rail", () => {
  const view = renderRow([
    ...Array.from({ length: 5 }, (_, i) => ({
      kind: "image" as const,
      url: `https://image.test/${i}.png`,
    })),
    { kind: "file", url: "https://files.test/notes.md" },
  ]);
  const group = view.querySelector('[aria-label="5 images"]');
  expect(group?.querySelector("[data-photo-masonry]")).not.toBeNull();
  expect(group?.querySelectorAll("a[href]")).toHaveLength(5);
  expect(
    group?.compareDocumentPosition(
      view.querySelector('[aria-label="Attachments"]') as Node,
    ),
  ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
});

it.each([
  ["video", "video", "image", "image", "image"],
  ["image", "video", "image", "video"],
])(
  "puts photos and videos in one masonry in sender order, videos as players: %j",
  (...kinds) => {
    const attachments = kinds.map((kind, index) => ({
      kind: kind as "image" | "video",
      url: `https://media.test/${index}.${kind === "video" ? "mp4" : "png"}`,
    }));
    const group = renderRow(attachments).querySelector(
      `[role="group"][aria-label="${attachments.length} photos and videos"]`,
    );
    const tiles = [
      ...(group?.querySelectorAll("[data-masonry-tile] > *") ?? []),
    ];
    expect(
      tiles.map((tile) =>
        tile.matches("[data-video-preview]")
          ? !tile.closest("a") && "player"
          : tile.getAttribute("href"),
      ),
    ).toEqual(
      attachments.map((item) => (item.kind === "video" ? "player" : item.url)),
    );
  },
);
