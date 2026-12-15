import { expect, it } from "vitest";
import type { ChannelMessage } from "../relay/contracts";
import { buzzLinkTarget } from "../navigation/buzz-links";
import { deepLinkStep } from "../navigation/deep-links";
import { profileTarget } from "../profiles/target";
import {
  messageBuzzLink,
  messageCopyText,
  messageCopyLink,
} from "./message-copy";
const person = "a".repeat(64);
const row: ChannelMessage = {
  id: "b".repeat(64),
  channelId: "general",
  authorId: person,
  content: "Hello @Morgan",
  mentions: [person],
  attachments: [],
  participants: [],
  reactions: [],
  replyCount: 0,
  createdAt: 1,
};
const profiles = new Map([[person, { name: "Morgan" }]]);
/** A GFM table of `columns × (rows + 1)` cells once rows are padded. */
const table = (columns: number, rows: number) =>
  `|${"h|".repeat(columns)}\n|${"-|".repeat(columns)}\n${"|x|\n".repeat(rows)}`;
it("copies prose mentions as exact profile links and retains Markdown and attachments", () => {
  expect(
    messageCopyText(
      {
        ...row,
        content: "**Hello @Morgan**",
        attachments: [{ kind: "image", url: "https://example.com/a.png" }],
      },
      profiles,
      [],
    ),
  ).toBe(
    `**Hello [@Morgan](${profileTarget(person)})**\n\nhttps://example.com/a.png`,
  );
});
it.each([
  // 73 × 137 = 10,001 cells, one over the budget.
  ["tables over the cell budget", table(73, 136), false],
  ["tables at the cell budget", table(100, 99), true],
])(
  "copies names as links only where chat shows chips: %s",
  (_, rest, links) => {
    const content = `Hello @Morgan\n\n${rest}`;
    expect(messageCopyText({ ...row, content }, profiles, [])).toBe(
      links
        ? content.replace("@Morgan", `[@Morgan](${profileTarget(person)})`)
        : content,
    );
  },
);
it.each([
  "`@Morgan`",
  "```\n@Morgan\n```",
  "[x][@Morgan]\n\n[@Morgan]: https://example.com",
  "<!-- @Morgan -->",
  "[hello @Morgan](https://example.com)",
  "    @Morgan",
  "\\@Morgan",
])("does not manufacture mentions in literal Markdown: %s", (content) => {
  expect(messageCopyText({ ...row, content }, profiles, [])).toBe(content);
});
it("does not guess edited, stripped, unsigned, or ambiguous mentions", () => {
  for (const change of [
    { edited: true as const },
    { attachmentSeams: [9] },
    { mentions: [] },
  ])
    expect(messageCopyText({ ...row, ...change }, profiles, [])).toBe(
      row.content,
    );
  const other = "c".repeat(64);
  expect(
    messageCopyText(
      { ...row, mentions: [person, other] },
      new Map([...profiles, [other, { name: "Morgan" }]]),
      [],
    ),
  ).toBe(row.content);
});
it("binds a name from a signed reference alone", () => {
  expect(
    messageCopyText(
      { ...row, mentions: [], mentionReferences: [person] },
      profiles,
      [],
    ),
  ).toBe(`Hello [@Morgan](${profileTarget(person)})`);
});
it("copies an HTTPS /open/ message link for the community and keeps buzz:// for internal references", () => {
  const threadRow = { ...row, threadRootId: "d".repeat(64) };
  const scope = `https://relay.test:${person}`;
  const link = messageCopyLink(threadRow, scope);
  if (!link) throw new Error("Expected a message link");
  expect(link).toBe(
    `https://relay.test/open/message?channel=general&id=${row.id}&thread=${"d".repeat(64)}`,
  );
  expect(
    buzzLinkTarget(link, {
      viewer: person,
      communityOrigin: "https://relay.test",
    }),
  ).toEqual({
    version: 1,
    kind: "conversation",
    scope: { communityOrigin: "https://relay.test", viewer: person },
    channelId: "general",
    messageId: row.id,
    threadRootId: "d".repeat(64),
    messageLink: true,
  });
  expect(link).not.toContain(person);

  const internal = messageBuzzLink(threadRow, scope);
  if (!internal) throw new Error("Expected an internal message link");
  expect(internal).toBe(
    `buzz://message?channel=general&id=${row.id}&thread=${"d".repeat(64)}`,
  );
  expect(
    deepLinkStep(internal, {
      viewer: person,
      selected: "https://recipient.test",
    }),
  ).toEqual({
    open: {
      version: 1,
      kind: "conversation",
      scope: { communityOrigin: "https://recipient.test", viewer: person },
      channelId: "general",
      messageId: row.id,
      threadRootId: "d".repeat(64),
      messageLink: true,
    },
  });
  expect(internal).not.toContain(person);
  expect(internal).not.toContain("relay.test");
});
it("does not create links for pending, failed, unavailable or malformed targets", () => {
  for (const delivery of ["unknown", "failed", "sending"] as const)
    expect(
      messageCopyLink({ ...row, delivery }, `https://relay.test:${person}`),
    ).toBeUndefined();
  expect(messageCopyLink(row, undefined)).toBeUndefined();
  expect(messageCopyLink(row, "invalid")).toBeUndefined();
});
