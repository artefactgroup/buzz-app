// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { RelaySession } from "../relay/session";
import type { ChannelMessage, ChannelSummary } from "../relay/contracts";
import { mentionDraft } from "../messages/mention-draft";
import { readView, writeView } from "../../shared/view-state";
import { stageAskPostBack } from "./AskPostBack";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

function fixture(type: ChannelSummary["channelType"] = "stream") {
  const viewer = "a".repeat(64);
  const scope = `wss://example.org:${viewer}`;
  const root = "b".repeat(64);
  const source = {
    channelId: "source",
    messageId: "c".repeat(64),
    threadRootId: root,
    link: "",
  };
  const destination = {
    id: "source",
    name: "Source",
    channelType: type,
    members: [viewer],
  };
  const session = {
    scope,
    viewer,
    channels: { get: () => destination },
    profiles: { snapshot: () => new Map() },
    messages: {
      forwardProblem: () => undefined,
      send: vi.fn(),
      forward: vi.fn(),
    },
  } as unknown as RelaySession;
  const message = {
    id: "d".repeat(64),
    channelId: "answer-chat",
    authorId: "e".repeat(64),
    content: "Answer",
    attachments: [],
  } as unknown as ChannelMessage;
  return {
    session,
    message,
    source,
    scope,
    destination,
    key: `draft:source${type === "stream" ? `:thread:${root}` : ""}`,
  };
}

it("stages an attributed forward beside the exact rich draft without publishing", () => {
  const test = fixture();
  const draft = mentionDraft({
    text: "A note",
    recipients: [],
    document: {
      version: 1,
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "A note", marks: [{ type: "strong" }] },
            ],
          },
        ],
      },
    },
  });
  writeView(test.scope, test.key, draft);
  const target = stageAskPostBack(test.session, test.message, test.source);
  expect(readView(test.scope, test.key, null)).toEqual({
    ...draft,
    forward: {
      version: 1,
      origin: "wss://example.org",
      channelId: "answer-chat",
      id: test.message.id,
    },
  });
  expect(target).toMatchObject({
    channelId: "source",
    threadRootId: test.source.threadRootId,
    messageId: test.source.messageId,
  });
  expect(test.session.messages.send).not.toHaveBeenCalled();
  expect(test.session.messages.forward).not.toHaveBeenCalled();
  const saved = readView(test.scope, test.key, null);
  expect(() =>
    stageAskPostBack(test.session, test.message, test.source),
  ).toThrow("already has a forwarded message");
  expect(readView(test.scope, test.key, null)).toEqual(saved);
});

it.each(["solo", "dm"] as const)(
  "returns an answer to the %s main draft",
  (type) => {
    const test = fixture(type);
    writeView(test.scope, test.key, "Existing note");
    const target = stageAskPostBack(test.session, test.message, test.source);
    expect(target).not.toHaveProperty("threadRootId");
    expect(readView(test.scope, test.key, null)).toMatchObject({
      text: "Existing note",
      forward: { id: test.message.id },
    });
  },
);

it("leaves the source draft intact when access is read-only or saving fails", () => {
  const test = fixture();
  writeView(test.scope, test.key, "Keep this");
  Object.assign(test.destination, { readOnly: true });
  expect(() =>
    stageAskPostBack(test.session, test.message, test.source),
  ).toThrow("read-only");
  Object.assign(test.destination, { readOnly: false });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("full");
  });
  expect(() =>
    stageAskPostBack(test.session, test.message, test.source),
  ).toThrow("couldn’t be saved");
  expect(readView(test.scope, test.key, null)).toBe("Keep this");
});
