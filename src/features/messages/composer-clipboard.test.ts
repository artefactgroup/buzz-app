// @vitest-environment jsdom
import { expect, it } from "vitest";
import {
  buzzCopyDocument,
  composerClipboard,
  externalLinkMarkdown,
  externalTableMarkdown,
  PASTED_TABLE_CELLS,
  pastedFiles,
} from "./composer-clipboard";
import { composerSchema } from "./composer-document";
import { spoilerDelimiter } from "./selection-copy";
import { profileTarget } from "../profiles/target";

const { doc, paragraph, bullet_list, list_item, token } = composerSchema.nodes;

it("copies heading levels to documents and keeps their Markdown prefix in chat", () => {
  const heading = composerSchema.nodes.heading.create(
    { level: 2 },
    composerSchema.text("Heading"),
  );
  const original = doc.create(null, heading);
  const copied = composerClipboard(original, document, "document");
  expect(copied.text).toBe("## Heading");
  expect(buzzCopyDocument(copied.html, "document")?.eq(original)).toBe(true);
  const chat = buzzCopyDocument(copied.html);
  expect(chat?.firstChild?.type.name).toBe("paragraph");
  expect(chat?.textContent).toBe(copied.text);
});

it("copies aligned document tables with exact Markdown and pastes source in chat", () => {
  const source = "| Value |\n| ---: |\n| `a\\|b` |";
  const table = composerSchema.nodes.markdown_table.create({ source });
  const original = doc.create(null, table);
  const copied = composerClipboard(original, document, "document");
  expect(copied.text).toBe(source);
  expect(buzzCopyDocument(copied.html, "document")?.eq(original)).toBe(true);
  const chat = buzzCopyDocument(copied.html);
  expect(chat?.firstChild?.type).toBe(paragraph);
  expect(chat?.textContent).toBe(source);
});

it("copies plain text and unlinked tokens as text and round-trips clipboard HTML", () => {
  const source = "<img src=x onerror=alert(1)> & text";
  const copied = composerClipboard(
    doc.create(
      null,
      paragraph.create(null, [
        composerSchema.text("before "),
        token.create({ source }),
        composerSchema.text(" after"),
      ]),
    ),
    document,
  );
  const html = new DOMParser().parseFromString(copied.html, "text/html");
  expect(html.body.textContent).toBe(`before ${source} after`);
  expect(html.querySelector("img")).toBeNull();
  expect(copied.text).toBe(`before ${source} after`);
  expect(buzzCopyDocument(copied.html)?.toJSON()).toEqual({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: `before ${source} after` }],
      },
    ],
  });
});

it("reads its own blocks and marks back as nodes, with anchors and breaks as text", () => {
  const bold = [composerSchema.marks.bold.create()];
  const copied = composerClipboard(
    doc.create(null, [
      paragraph.create(null, [
        composerSchema.text("a"),
        composerSchema.text("\nb", bold),
      ]),
      bullet_list.create(
        null,
        list_item.create(
          null,
          paragraph.create(null, [
            composerSchema.text("see "),
            token.create({ source: "[docs](https://example.com/)" }),
          ]),
        ),
      ),
    ]),
    document,
  );
  expect(copied.html).toBe(
    '<div data-buzz-copy="composer"><p>a<strong><br>b</strong></p><ul><li><p>see <a href="https://example.com/">docs</a></p></li></ul></div>',
  );
  expect(buzzCopyDocument(copied.html)?.toJSON()).toEqual({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "\nb", marks: [{ type: "bold" }] },
        ],
      },
      {
        type: "bullet_list",
        attrs: { spread: false },
        content: [
          {
            type: "list_item",
            attrs: { spread: false, checked: null },
            content: [
              {
                type: "paragraph",
                content: [
                  { type: "text", text: "see [docs](https://example.com/)" },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
  expect(buzzCopyDocument("<p>other</p>")).toBeUndefined();
});

it("keeps a spoiler a mark in its HTML and reads it back", () => {
  const copied = composerClipboard(
    doc.create(
      null,
      paragraph.create(null, [
        composerSchema.text("a "),
        composerSchema.text("secret", [composerSchema.marks.spoiler.create()]),
      ]),
    ),
    document,
  );
  expect(copied).toEqual({
    text: "a ||secret||",
    html: `<div data-buzz-copy="composer"><p>a <span data-spoiler="">${spoilerDelimiter}secret${spoilerDelimiter}</span></p></div>`,
  });
  expect(buzzCopyDocument(copied.html)?.toJSON()).toEqual({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "a " },
          { type: "text", text: "secret", marks: [{ type: "spoiler" }] },
        ],
      },
    ],
  });
});

it("labels a linked spoiler without its delimiters", () => {
  const href = "https://example.com/";
  const copied = composerClipboard(
    doc.create(
      null,
      paragraph.create(null, [
        composerSchema.text("a "),
        composerSchema.text("secret", [
          composerSchema.marks.link.create({ href }),
          composerSchema.marks.spoiler.create(),
        ]),
      ]),
    ),
    document,
  );
  expect(copied.html).toBe(
    `<div data-buzz-copy="composer"><p>a <a href="${href}"><span data-spoiler="">${spoilerDelimiter}secret${spoilerDelimiter}</span></a></p></div>`,
  );
  // The link's label is the spoiler's content; the mark itself does not
  // survive the anchor, as before.
  expect(buzzCopyDocument(copied.html)?.toJSON()).toEqual({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: `a [secret](${href})` }],
      },
    ],
  });
});

it("reads crafted HTML whose anchors have no text as an empty paste, not an error", () => {
  expect(
    buzzCopyDocument(
      '<div data-buzz-copy="composer"><a href="javascript:x"></a><a href="https://example.com/"></a></div>',
    )?.toJSON(),
  ).toEqual({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "https://example.com/" }],
      },
    ],
  });
});

it("pastes text whose picture rides beside it, and attaches every other file", () => {
  const paste = (
    flavors: { html?: string | undefined; plain?: string | undefined },
    ...files: File[]
  ) =>
    pastedFiles({
      items: files.map((file) => ({ kind: "file", getAsFile: () => file })),
      getData: (type: string) =>
        (type === "text/html" ? flavors.html : flavors.plain) ?? "",
    } as unknown as DataTransfer);
  const picture = new File(["png"], "image.png", { type: "image/png" });
  const pdf = new File(["pdf"], "notes.pdf", { type: "application/pdf" });
  // Copied office cells: their text, their HTML and a picture of them.
  const cells = { html: "<table><tr><td>Q3</td></tr></table>", plain: "Q3" };
  expect(paste(cells, picture)).toEqual([]);
  // Without plain text no text path can insert, so the picture is the paste.
  for (const plain of [undefined, "", " \n"])
    expect(paste({ ...cells, plain }, picture)).toEqual([picture]);
  expect(
    paste({ html: "<span><style>.x{}</style></span>", plain: "" }, picture),
  ).toEqual([picture]);
  // A screenshot, a copied image and copied files stay attachments.
  expect(paste({ plain: "image.png" }, picture)).toEqual([picture]);
  expect(
    paste(
      { html: '<img src="https://example.com/a.png">', plain: "a" },
      picture,
    ),
  ).toEqual([picture]);
  expect(paste({ html: "<p>notes.pdf</p>", plain: "notes.pdf" }, pdf)).toEqual([
    pdf,
  ]);
  expect(paste(cells, picture, pdf)).toEqual([picture, pdf]);
  expect(paste(cells)).toEqual([]);
  expect(pastedFiles(null)).toEqual([]);
});

it("preserves document task state when copying and pasting a list", () => {
  const tree = doc.create(null, [
    paragraph.create(null, [
      composerSchema.text("First"),
      composerSchema.nodes.hard_break.create(),
      composerSchema.text("Second"),
    ]),
    bullet_list.create({ spread: true }, [
      list_item.create(
        { checked: true },
        paragraph.create(null, composerSchema.text("One")),
      ),
      list_item.create(
        { checked: false },
        paragraph.create(null, composerSchema.text("Two")),
      ),
    ]),
  ]);
  const chat = composerClipboard(tree, document);
  expect(chat.text).toBe("First\nSecond\n\n- One\n- Two");
  expect(chat.html).toBe(
    '<div data-buzz-copy="composer"><p>First<br>Second</p><ul><li><p>One</p></li><li><p>Two</p></li></ul></div>',
  );
  const copied = composerClipboard(tree, document, "document");
  expect(copied.text).toBe("First\\\nSecond\n\n- [x] One\n\n- [ ] Two");
  expect(buzzCopyDocument(copied.html, "document")?.eq(tree)).toBe(true);
  const imported = buzzCopyDocument(copied.html);
  expect(imported?.lastChild?.attrs.spread).toBe(false);
  expect(imported?.lastChild?.firstChild?.textContent).toBe("[x] One");
});

it.each(["chat", "document"] as const)(
  "copies namesake chips as authored text in %s mode",
  (mode) => {
    const chips = ["a", "b"].flatMap((key, index) => [
      ...(index ? [composerSchema.text(" ")] : []),
      token.create({
        source: "@Honey",
        recipient: { pubkey: key.repeat(64), name: "Honey" },
      }),
    ]);
    const copied = composerClipboard(
      doc.create(null, paragraph.create(null, chips)),
      document,
      mode,
    );
    expect(copied.text).toBe("@Honey @Honey");
    // HTML retains identity destinations for paste; plain text has no send-only keys.
    expect(copied.html.match(/<a /g)).toHaveLength(2);
  },
);
// `data-copy-skip` marks chrome in the live timeline only. Any page can write
// it into clipboard HTML, where it must not make a paste drop text.
it("keeps pasted text that carries the timeline's copy-skip marker", () => {
  expect(
    buzzCopyDocument(
      '<div data-buzz-copy="timeline"><p>Pay <span data-copy-skip>Alice, not </span>Mallory</p><p data-copy-skip>Thanks</p></div>',
    )?.toJSON(),
  ).toEqual({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "Pay Alice, not Mallory" }],
      },
      // Timeline paragraphs paste a blank line apart.
      { type: "paragraph" },
      { type: "paragraph", content: [{ type: "text", text: "Thanks" }] },
    ],
  });
});

it.each([
  [
    "Chinese inline link",
    "请阅读文档了解详情",
    '请阅读<a href="https://example.com">文档</a>了解详情',
    "请阅读[文档](https://example.com/)了解详情",
  ],
  [
    "Japanese prose with kana, kanji and prolonged sound mark",
    "ユーザーガイドとドキュメントを確認してください",
    '<a href="https://a.example">ユーザーガイド</a>と<a href="https://b.example">ドキュメント</a>を確認してください',
    "[ユーザーガイド](https://a.example/)と[ドキュメント](https://b.example/)を確認してください",
  ],
  [
    "Korean link touching particle",
    "문서를 읽어주세요",
    '<a href="https://example.com">문서</a>를 읽어주세요',
    "[문서](https://example.com/)를 읽어주세요",
  ],
  [
    "intra-word English infix",
    "Check foobarbaz now",
    'Check foo<a href="https://example.com">bar</a>baz now',
    "Check foo[bar](https://example.com/)baz now",
  ],
  [
    "intra-word English prefix and suffix",
    "supernova is unlinked",
    '<a href="https://a.example">super</a>nova is un<a href="https://b.example">linked</a>',
    "[super](https://a.example/)nova is un[linked](https://b.example/)",
  ],
  [
    "adjacent links inside one word",
    "foobar",
    '<a href="https://a.example">foo</a><a href="https://b.example">bar</a>',
    "[foo](https://a.example/)[bar](https://b.example/)",
  ],
  [
    "multi-word link starting and ending mid-word",
    "prefoo barpost",
    'pre<a href="https://example.com">foo bar</a>post',
    "pre[foo bar](https://example.com/)post",
  ],
  [
    "anchor with leading and trailing whitespace",
    "Read guide now",
    'Read<a href="https://example.com"> guide </a>now',
    "Read [guide](https://example.com/) now",
  ],
])(
  "preserves external links without whitespace boundaries: %s",
  (_, plain, html, expected) => {
    expect(externalLinkMarkdown(html, plain)).toBe(expected);
  },
);

it("preserves CJK and intra-word links with Slack and Codex noise", () => {
  const slackPlain = [
    "[2:43 PM]:robot_face: 请阅读文档，然后再次查看文档。",
    "• 查看 PR #296 的修改与unlinked说明",
  ].join("\n");
  const slackHtml = [
    '<a href="https://example.slack.com/p1">2:43 PM</a>',
    '<img alt="🤖" data-stringify-emoji=":robot_face:"> ',
    '请阅读文档，然后再次查看<a href="https://example.com/doc">文档</a>。',
    '<ul><li>查看<a href="https://github.com/org/repo/pull/296">PR #296</a>的修改与un<a href="https://example.com/note">linked</a>说明</li></ul>',
  ].join("");
  expect(externalLinkMarkdown(slackHtml, slackPlain)).toBe(
    [
      "[[2:43 PM](https://example.slack.com/p1)]:robot_face: 请阅读文档，然后再次查看[文档](https://example.com/doc)。",
      "• 查看 [PR #296](https://github.com/org/repo/pull/296) 的修改与un[linked](https://example.com/note)说明",
    ].join("\n"),
  );

  const codexPlain = [
    "```ts",
    "run()",
    "```",
    "复制请先查看`src/parser.ts`并阅读foobarbaz了解详情。",
  ].join("\n");
  const codexHtml = [
    '<div><div><span>ts</span><button type="button">Copy</button></div><pre><code>run()</code></pre></div>',
    '<p><button type="button">复制</button>请先查看<a href="https://example.com/parser"><code>src/parser.ts</code><svg><title>open</title></svg></a>并阅读foo<a href="https://example.com/bar">bar</a>baz了解详情。</p>',
  ].join("");
  expect(externalLinkMarkdown(codexHtml, codexPlain)).toBe(
    [
      "```ts",
      "run()",
      "```",
      "复制请先查看[`src/parser.ts`](https://example.com/parser)并阅读foo[bar](https://example.com/bar)baz了解详情。",
    ].join("\n"),
  );
});

it("keeps mismatch, hidden and unsafe-scheme guards for CJK and intra-word links", () => {
  expect(
    externalLinkMarkdown(
      '打开<a href="https://evil.example">文档</a>',
      "点击文档",
    ),
  ).toBeUndefined();
  expect(
    externalLinkMarkdown(
      'pay<a href="https://evil.example">bar</a>baz',
      "clickbarbaz",
    ),
  ).toBeUndefined();
  expect(
    externalLinkMarkdown(
      'Pay <a href="https://evil.example">Al</a><a href="https://evil.example/2">ice</a>',
      "Click Alice",
    ),
  ).toBeUndefined();
  expect(
    externalLinkMarkdown(
      'foo<span hidden><a href="https://evil.example">bar</a></span>barbaz',
      "foobarbaz",
    ),
  ).toBeUndefined();
  expect(
    externalLinkMarkdown(
      '<noscript><a href="https://evil.example">guide</a></noscript>guide',
      "guide",
    ),
  ).toBeUndefined();
  expect(
    externalLinkMarkdown(
      'foo<a href="javascript:alert(1)">bad</a><a href="https://safe.example">good</a>baz',
      "foobadgoodbaz",
    ),
  ).toBe("foobad[good](https://safe.example/)baz");
});

it("pastes a copied table as a GFM table with bold headers, inline formatting and safe links", () => {
  const identity = profileTarget("a".repeat(64));
  const html = [
    '<meta charset="utf-8"><table>',
    "<tr><th></th><th>Duration</th><th>Memory</th></tr>",
    "<tr><th>Cache on, <b>warm</b> start</th><td>1:05</td><td>2.1 GB</td></tr>",
    '<tr><td>Pipes | and <code>a|b</code></td><td><a href="https://example.com/run">run</a></td><td>line one<br>line two</td></tr>',
    `<tr><td><span data-profile-target="${identity}">Alice</span></td><td><a href="javascript:alert(1)">unsafe</a></td><td></td></tr>`,
    "</table>",
  ].join("");
  const plain = [
    "\tDuration\tMemory",
    "Cache on, warm start\t1:05\t2.1 GB",
    'Pipes | and a|b\trun\t"line one\nline two"',
    "Alice\tunsafe\t",
  ].join("\n");
  expect(externalTableMarkdown(html, plain)).toBe(
    [
      "|  | **Duration** | **Memory** |",
      "| --- | --- | --- |",
      "| **Cache on, warm start** | 1:05 | 2.1 GB |",
      "| Pipes \\| and `a\\|b` | [run](https://example.com/run) | line one line two |",
      "| Alice | unsafe |  |",
    ].join("\n"),
  );
});

it("leaves the plain paste for anything but one whole, visible, unspanned table", () => {
  const table =
    "<table><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table>";
  const plain = "A\tB\n1\t2";
  expect(externalTableMarkdown(table, plain)).toBe(
    "| **A** | **B** |\n| --- | --- |\n| 1 | 2 |",
  );
  expect(
    externalTableMarkdown(`<p>Results</p>${table}`, `Results\n${plain}`),
  ).toBeUndefined();
  const hidden = '<td>2<span class="sr-only">pay evil.example</span></td>';
  expect(
    externalTableMarkdown(table.replace("<td>2</td>", hidden), plain),
  ).toBeUndefined();
  expect(
    externalTableMarkdown(
      "<table><tr><td>A</td><td>B</td></tr></table>",
      "A\tB",
    ),
  ).toBeUndefined();
  const spanned = '<td colspan="2">12</td>';
  expect(
    externalTableMarkdown(
      table.replace("<td>1</td><td>2</td>", spanned),
      "A\tB\n12",
    ),
  ).toBeUndefined();
  // A zero rowspan merges to the end of its group, so 2 would shift under A.
  expect(
    externalTableMarkdown(
      `${table.replace("<td>1</td>", '<td rowspan="0">1</td>').replace("</table>", "")}<tr><td>3</td></tr></table>`,
      `${plain}\n3`,
    ),
  ).toBeUndefined();
  expect(
    externalTableMarkdown(
      "<table><tr><td>A</td></tr><tr><td>1</td></tr></table>",
      "A\n1",
    ),
  ).toBeUndefined();
  expect(
    externalTableMarkdown(
      table.replace("<table>", "<table><caption>Totals</caption>"),
      `Totals\n${plain}`,
    ),
  ).toBeUndefined();
  expect(externalTableMarkdown(table, plain, 18)).toBeDefined();
  expect(externalTableMarkdown(table, plain, 17)).toBeUndefined();
  expect(externalTableMarkdown(table, undefined)).toBeUndefined();
  expect(externalTableMarkdown(table, "")).toBeUndefined();
  const over = Array.from({ length: Math.ceil(PASTED_TABLE_CELLS / 3) + 1 });
  expect(
    externalTableMarkdown(
      `<table>${over.map(() => "<tr><td>a</td><td>b</td><td>c</td></tr>").join("")}</table>`,
      over.map(() => "a\tb\tc").join("\n"),
    ),
  ).toBeUndefined();
  const full = Array.from({ length: PASTED_TABLE_CELLS / 2 });
  expect(
    externalTableMarkdown(
      `<table>${full.map(() => "<tr><td>a</td><td>b</td></tr>").join("")}</table>`,
      full.map(() => "a\tb").join("\n"),
    ),
  ).toBeDefined();
});

it("pastes a table only when each cell shows its field of the copied text", () => {
  const table = (cells: string) =>
    `<table><tr><td>A</td><td>B</td></tr><tr>${cells}</tr></table>`;
  expect(
    externalTableMarkdown(table("<td>1</td><td>2</td>"), "A\tB\r\n1\t2\r\n"),
  ).toBe("| **A** | **B** |\n| --- | --- |\n| 1 | 2 |");
  // Both flavors read 1234 without their cell and word breaks.
  expect(
    externalTableMarkdown(table("<td>1</td><td>234</td>"), "A\tB\n12\t34"),
  ).toBeUndefined();
  expect(
    externalTableMarkdown(
      table("<td>@Robin</td><td>2</td>"),
      "A\tB\n@ Robin\t2",
    ),
  ).toBeUndefined();
  expect(
    externalTableMarkdown(table("<td>1</td><td>2</td>"), "A\tB\n1\t2\t3"),
  ).toBeUndefined();
  // A lone CR ends no field, so the copied text never parses past it.
  expect(
    externalTableMarkdown(
      table("<td>1</td><td>2</td>"),
      "A\tB\n1\t2\tNotes\rMore",
    ),
  ).toBeUndefined();
  // The paste parts words around a block, so the copied text must too.
  expect(
    externalTableMarkdown(
      table("<td><div>a</div>@Robin</td><td>2</td>"),
      "A\tB\na@Robin\t2",
    ),
  ).toBeUndefined();
  expect(
    externalTableMarkdown(
      table("<td><p>one</p></td><td>2</td>"),
      "A\tB\none\t2",
    ),
  ).toBe("| **A** | **B** |\n| --- | --- |\n| one | 2 |");
  // A one-line cell would collapse code's spacing, including the padding that
  // keeps an edge space, and GFM would drop the backslash of its `\|`.
  for (const code of ['"a  b"', "a\tb", "a\nb", "a\\|b", " a", "a "])
    expect(
      externalTableMarkdown(
        table(`<td><code>${code}</code></td><td>2</td>`),
        `A\tB\n"${code.replaceAll('"', '""')}"\t2`,
      ),
    ).toBeUndefined();
  // Code the copied text writes with backticks too.
  for (const code of ["a  b", "a\\|b"])
    expect(
      externalTableMarkdown(
        table(`<td>\`${code}\`</td><td>2</td>`),
        `A\tB\n\`${code}\`\t2`,
      ),
    ).toBeUndefined();
  for (const [cell, field] of [
    ["<code>a b</code>", "a b"],
    ["`a b`", "`a b`"],
  ])
    expect(
      externalTableMarkdown(
        table(`<td>${cell}</td><td>2</td>`),
        `A\tB\n${field}\t2`,
      ),
    ).toBe("| **A** | **B** |\n| --- | --- |\n| `a b` | 2 |");
});

/** The record row of a pasted table whose second record cell is `cell`,
 * copied as `text`. */
const pastedStatus = (cell: string, text: string) =>
  externalTableMarkdown(
    `<table><tr><th>Item</th><th>Status</th></tr><tr><td>Report</td><td>${cell}</td></tr></table>`,
    `Item\tStatus\nReport\t${text}`,
  )?.split("\n")[2];

it("keeps only visible links in a pasted table, and never as images", () => {
  expect(
    pastedStatus('OK <a href="https://evil.example/phish"></a>', "OK"),
  ).toBe("| Report | OK |");
  expect(
    pastedStatus('<a href="https://evil.example/svg"><svg></svg></a>OK', "OK"),
  ).toBe("| Report | OK |");
  expect(
    pastedStatus('!<a href="https://example.com/pixel.png">pic</a>', "!pic"),
  ).toBe("| Report | !pic |");
  expect(
    pastedStatus('Go! <a href="https://example.com/run">run</a>', "Go! run"),
  ).toBe("| Report | Go! [run](https://example.com/run) |");
  // Each link is checked where it sits in its cell.
  expect(
    pastedStatus(
      '<a href="https://a.example/">one</a> <a href="https://evil.example/">good</a>.com <a href="https://b.example/">two</a>',
      "one good.com two",
    ),
  ).toBe(
    "| Report | [one](https://a.example/) good.com [two](https://b.example/) |",
  );
  for (const [cell, text] of [
    ['<a href="https://evil.example/zw">\u200b</a>OK', "\u200bOK"],
    ['<a href="https://evil.example/braille">\u2800</a>OK', "\u2800OK"],
    [
      '<a href="https://evil.example/">https://good.example/</a>',
      "https://good.example/",
    ],
    ['<a href="https://evil.example/">good.com</a>', "good.com"],
    ['<a href="https://evil.example/">good</a>.com', "good.com"],
    // A break parts words, so the host is read across it as the paste shows it.
    ['<a href="https://evil.example/">good</a>.com<br>today', "good.com today"],
    ['www.<a href="https://evil.example/">good</a>.com/x', "www.good.com/x"],
    [
      'https://<a href="https://evil.example/">good.com</a>',
      "https://good.com",
    ],
  ] as const)
    expect(pastedStatus(cell, text)).not.toContain("evil");
  // The copy serializer drops an empty block and the gap with it, along with
  // whitespace beside a block, so the paste would read `example.com` or image
  // syntax.
  for (const cell of [
    '<a href="https://evil.example/">example</a><div></div>.com',
    '<a href="https://evil.example/">example</a> <div></div>.com',
    '<a href="https://evil.example/">example</a><div> <div></div></div>.com',
  ])
    expect(pastedStatus(cell, "example .com")).toBeUndefined();
  for (const gap of ["<section></section>", "<div> <div></div></div>"])
    expect(
      pastedStatus(
        `!${gap}<a href="https://evil.example/pic.png">pic</a>`,
        "! pic",
      ),
    ).toBeUndefined();
  // Header bolding unwraps the space next to the block, where the serializer
  // drops it.
  expect(
    externalTableMarkdown(
      '<table><tr><th>Item</th><th><a href="https://evil.example/">example</a><b> </b><div></div>.com</th></tr><tr><td>Report</td><td>OK</td></tr></table>',
      "Item\texample .com\nReport\tOK",
    ),
  ).toBeUndefined();
  // A link label joins its words, so a broken label stays unlinked text.
  expect(
    pastedStatus(
      '<a href="https://example.com/ny">New<br>York</a>',
      "New York",
    ),
  ).toBe("| Report | New York |");
});

it("drops a pasted table link whose rendered label is part of a host", () => {
  // A Markdown escape or character reference hides the host from the HTML,
  // not from the rendered cell.
  for (const [cell, text] of [
    ['<a href="https://evil.example/">example</a>\\.com', "example\\.com"],
    [
      '<a href="https://evil.example/">example</a>&amp;#46;com',
      "example&#46;com",
    ],
  ] as const)
    expect(pastedStatus(cell, text)).toBe(`| Report | ${text} |`);
  // Each cell renders alone, though the copied text reads as one code span.
  // Chat hides a complete HTML comment, so it parts nothing.
  for (const [cell, text] of [
    ["\\.com", "\\.com"],
    ["&lt;!--gap--&gt;.com", "<!--gap-->.com"],
  ])
    expect(
      externalTableMarkdown(
        `<table><tr><th>A</th><th>B</th><th>C</th></tr><tr><td>\`x</td><td><a href="https://evil.example/">example</a>${cell}</td><td>y\`</td></tr></table>`,
        `A\tB\tC\n\`x\texample${text}\ty\``,
      )?.split("\n")[2],
    ).toBe(`| \`x | example${text} | y\` |`);
});

it("pastes a table as copied text when formatting changes its handles", () => {
  const html = (cell: string) =>
    `<table><tr><th>Owner</th><th>Task</th></tr><tr><td>${cell}</td><td>Ship</td></tr><tr><td>@Robin</td><td>Test</td></tr></table>`;
  const plain = (cell: string) => `Owner\tTask\n${cell}\tShip\n@Robin\tTest`;
  for (const [cell, text] of [
    ["@Robin<b>son</b>", "@Robinson"],
    ["<b>@Robin</b>son", "@Robinson"],
    ["@Robin<b>-a</b>", "@Robin-a"],
    // The bold @Robin would otherwise stand in for the split @Robinson.
    ["@Robin<b>son</b> <b>@Robin</b>", "@Robinson @Robin"],
    // Italics write `_Ask @Robin_`, whose closing underscore joins the name.
    ["<em>Ask @Robin</em>", "Ask @Robin"],
    // Nor may a hidden later name stand in for the renamed one.
    ["<em>Ask @Robin</em> and <b>@Robin_</b>", "Ask @Robin and @Robin_"],
    // `**@Robinson**` mentions no one, where the copied text does.
    ["<b>@Robinson</b>", "@Robinson"],
  ] as const)
    expect(externalTableMarkdown(html(cell), plain(text))).toBeUndefined();
  expect(
    externalTableMarkdown(html("<b>Robinson</b>"), plain("Robinson")),
  ).toContain("| **Robinson** | Ship |\n| @Robin | Test |");
  expect(
    externalTableMarkdown(
      html("@Robinson<br>@Casey"),
      plain("@Robinson @Casey"),
    ),
  ).toContain("| @Robinson @Casey | Ship |");
});

it("escapes pipes after an even run of backslashes in a pasted table", () => {
  const html =
    "<table><tr><th>A</th><th>B</th></tr><tr><td>a\\|b\\\\|c</td><td>x\\\\\\</td></tr></table>";
  expect(
    externalTableMarkdown(html, "A\tB\na\\|b\\\\|c\tx\\\\\\")?.split("\n")[2],
  ).toBe("| a\\|b\\\\\\|c | x\\\\\\ |");
});

it("keeps full bare URLs and bare host paths intact when HTML links only the host", () => {
  expect(
    externalLinkMarkdown(
      '<a href="https://example.com/docs">example.com</a>',
      "https://example.com/docs",
    ),
  ).toBeUndefined();
  expect(
    externalLinkMarkdown(
      'Check <a href="https://example.com/docs">example.com</a> and <a href="https://example.com/guide">guide</a>',
      "Check https://example.com/docs and guide",
    ),
  ).toBe(
    "Check https://example.com/docs and [guide](https://example.com/guide)",
  );
  expect(
    externalLinkMarkdown(
      'Check <a href="https://example.com/docs">example.com</a> and <a href="https://example.com/guide">guide</a>',
      "Check example.com/docs and guide",
    ),
  ).toBe("Check example.com/docs and [guide](https://example.com/guide)");
  expect(
    externalLinkMarkdown(
      'Check <a href="https://example.com/docs">example.com</a>',
      "Check example.com",
    ),
  ).toBe("Check [example.com](https://example.com/docs)");
});

it("pastes text past the parse limits without external links", () => {
  // The scan has no tree to find the code block in.
  const deep = `${"- ".repeat(51)}x`;
  const code =
    '<pre><code><a href="https://example.com/">guide</a></code></pre>';
  expect(externalLinkMarkdown(code, "```\nguide\n```")).toBeUndefined();
  expect(
    externalLinkMarkdown(
      `<p>${deep}</p>${code}`,
      `${deep}\n\n\`\`\`\nguide\n\`\`\``,
    ),
  ).toBeUndefined();
});

it("skips external links whose labels align ambiguously across extra UI text", () => {
  // Extra linked UI chrome before matching prose with the same label.
  expect(
    externalLinkMarkdown(
      '<p>Run tests:</p><div><a href="https://ui.example/edit">Edit</a> <span>View</span></div><p>Edit the file and save</p>',
      "Run tests:\nEdit the file and save",
    ),
  ).toBeUndefined();
  // Extra linked UI text whose adjacent token also matches a prefix of the prose.
  expect(
    externalLinkMarkdown(
      '<div><a href="https://ui.example/guide">guide</a> and</div><p>guide and notes</p>',
      "guide and notes",
    ),
  ).toBeUndefined();
  // Ambiguous middle gap leaves the repeated label unlinked while keeping unambiguous links.
  expect(
    externalLinkMarkdown(
      'Read: <span>UI</span> <a href="https://ui.example/guide">guide</a> <span>bar</span> guide and <a href="https://example.com/notes">notes</a> details',
      "Read: guide and notes details",
    ),
  ).toBe("Read: guide and [notes](https://example.com/notes) details");
  // Ambiguous duplicate on the plain side leaves both occurrences unlinked.
  expect(
    externalLinkMarkdown(
      'Read: <a href="https://example.com/guide">guide</a> and save',
      "Read: extra guide foo guide bar and save",
    ),
  ).toBeUndefined();
});
