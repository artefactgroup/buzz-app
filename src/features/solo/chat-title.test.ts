import { expect, it } from "vitest";
import { isStartingChatTitle, startingChatTitle } from "./chat-title";
import { mentionDraft } from "../messages/mention-draft";
import { typedDraft } from "../messages/composer-testing";

const link = `buzz://message?channel=design&id=${"c".repeat(64)}`;

it("uses readable channel labels before truncating the title", () => {
  expect(
    startingChatTitle(
      "what is this about [\\#design-and-research-work](buzz://channel/b17e217e-1234-4567-8901-123456789abc)",
    ),
  ).toBe("what is this about #design-and-research-work");
  expect(
    startingChatTitle(
      `Read [guide](https://example.com/${"x".repeat(120)}) then discuss`,
    ),
  ).toBe("Read guide then discuss");
});

it("reads escaped and formatted labels across multiple links", () => {
  expect(
    startingChatTitle(
      "Compare [**A** \\[one\\]](https://example.com/a) with [`B` &amp; C](https://example.com/b)",
    ),
  ).toBe("Compare A [one] with B & C");
  expect(
    startingChatTitle("Read [the guide][ref]\n\n[ref]: https://example.com"),
  ).toBe("Read the guide [ref]: https://example.com");
});

it("preserves code, malformed links and unrelated Markdown source", () => {
  for (const text of [
    "Keep `[label](https://example.com)` literal",
    "Keep [label](unfinished",
    "Keep **bold** and literal \\# text",
  ])
    expect(startingChatTitle(text)).toBe(text);
});

it("truncates readable labels at 80 Unicode code points", () => {
  expect(startingChatTitle(`[${"🐝".repeat(81)}](https://example.com)`)).toBe(
    "🐝".repeat(80),
  );
});

it("titles a linked chat from the prompt after its leading source link", () => {
  expect(startingChatTitle(`${link} Investigate this failure`)).toBe(
    "Investigate this failure",
  );
  expect(startingChatTitle(`${link}\n${link} Compare both`)).toBe(
    "Compare both",
  );
});

it("never titles a link-only prompt with the link, but keeps later links", () => {
  expect(startingChatTitle("buzz://channel/design")).toBe("Chat");
  expect(
    startingChatTitle({
      text: `@Scout ${link}`,
      recipients: [{ pubkey: "a".repeat(64), name: "Scout", start: 0, end: 6 }],
    }),
  ).toBe("Chat");
  expect(startingChatTitle("Look at buzz://channel/design")).toBe(
    "Look at buzz://channel/design",
  );
});

it("drops leading namesake tags with their full-key qualifiers", () => {
  const a = { pubkey: "a".repeat(64), name: "Jitter", start: 0, end: 7 };
  const b = { pubkey: "b".repeat(64), name: "Jitter", start: 8, end: 15 };
  const draft = typedDraft(
    mentionDraft({ text: "@Jitter @Jitter fix the build", recipients: [a, b] }),
  );
  expect(startingChatTitle(draft)).toBe("fix the build");
});

it("strips leading same-community HTTPS /open/ links from titles while keeping other origins and matching legacy defaults", () => {
  const origin = "https://community.example";
  const sameMessage = `${origin}/open/message?channel=design&id=${"c".repeat(64)}`;
  const sameChannel = `${origin}/open/channel/design`;
  const otherMessage = `https://other.example/open/message?channel=design&id=${"c".repeat(64)}`;
  expect(startingChatTitle(`${sameMessage} Summarize this`, origin)).toBe(
    "Summarize this",
  );
  expect(
    startingChatTitle(`${sameMessage}\n${sameChannel} Compare both`, origin),
  ).toBe("Compare both");
  expect(startingChatTitle(sameChannel, origin)).toBe("Chat");
  // Other community origins stay literal title text.
  expect(startingChatTitle(`${otherMessage} Summarize this`, origin)).toBe(
    `${otherMessage} Summarize this`.slice(0, 80),
  );
  // Automatic naming accepts both stripped titles and older clients' unstripped defaults.
  const prompt = `${sameMessage} Summarize this`;
  expect(isStartingChatTitle("Summarize this", prompt, origin)).toBe(true);
  expect(isStartingChatTitle(startingChatTitle(prompt), prompt, origin)).toBe(
    true,
  );
  expect(isStartingChatTitle("Custom user title", prompt, origin)).toBe(false);
});
