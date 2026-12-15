import type { Node as EditorNode } from "prosemirror-model";
import { AllSelection, EditorState, TextSelection } from "prosemirror-state";
import { expect, it } from "vitest";
import {
  activeBlockFormats,
  composerBlockPrefix,
  composerCodeBlockExit,
  composerJoinBackward,
  composerJoinForward,
  toggleComposerBlock,
} from "./composer-blocks";
import {
  projectComposerDocument,
  composerSchema as schema,
} from "./composer-document";
import { composerMarkdown } from "./composer-markdown";

const {
  blockquote,
  bullet_list,
  code_block,
  doc,
  heading,
  list_item,
  ordered_list,
  paragraph,
} = schema.nodes;
const text = (value: string) => schema.text(value);
const code = (value = "") => code_block.create(null, value ? text(value) : []);
const prose = (value: string) => paragraph.create(null, text(value));

/** State with the caret at `head`, or a range from `anchor` to `head`. */
function at(node: EditorNode, head: number, anchor = head) {
  return EditorState.create({
    doc: node,
    selection: TextSelection.create(node, anchor, head),
  });
}

it("opens an editable heading only for a document's plain line prefix", () => {
  for (const line of ["# ", "###### ", "####### ", "x # ", "\\# "]) {
    const state = at(doc.create(null, prose(line)), line.length + 1);
    const result = composerBlockPrefix(state, " ", "document");
    expect(result?.doc.firstChild?.attrs.level).toBe(
      line === "# " ? 1 : line === "###### " ? 6 : undefined,
    );
    expect(composerBlockPrefix(state, " ", "chat")).toBeUndefined();
  }
});

it.each([
  ["empty", ""],
  ["single-line", "one"],
  ["multiline", "one\ntwo"],
])("opens a paragraph past either edge of a lone %s code block", (_, value) => {
  const block = code(value);
  const node = doc.create(null, block);
  const end = 1 + block.content.size;

  const below = composerCodeBlockExit(at(node, end), true);
  expect(below?.doc.toJSON()).toEqual(
    doc.create(null, [block, paragraph.create()]).toJSON(),
  );
  expect(below?.selection.$head.parent.type).toBe(paragraph);
  expect(below?.selection.head).toBe(block.nodeSize + 1);

  const above = composerCodeBlockExit(at(node, 1), false);
  expect(above?.doc.toJSON()).toEqual(
    doc.create(null, [paragraph.create(), block]).toJSON(),
  );
  expect(above?.selection.head).toBe(1);
  expect(above?.selection.$head.parent.type).toBe(paragraph);
});

it("leaves a code block to native motion where a textblock lies beyond its edge", () => {
  const block = code("one\ntwo");
  const node = doc.create(null, [prose("before"), block, prose("after")]);
  const start = prose("before").nodeSize + 1;
  const end = start + block.content.size;
  expect(composerCodeBlockExit(at(node, end), true)).toBeUndefined();
  expect(composerCodeBlockExit(at(node, start), false)).toBeUndefined();
  // Only the side the key moves toward counts.
  const last = doc.create(null, [prose("before"), block]);
  expect(composerCodeBlockExit(at(last, start), false)).toBeUndefined();
  expect(composerCodeBlockExit(at(last, end), true)).toBeDefined();
  // A textblock beyond an enclosing block counts as well.
  const quoted = doc.create(null, [
    blockquote.create(null, block),
    prose("after"),
  ]);
  expect(
    composerCodeBlockExit(at(quoted, 2 + block.content.size), true),
  ).toBeUndefined();
});

it("opens the paragraph inside the enclosing block of a code block that ends the draft", () => {
  const block = code("one");
  const node = doc.create(null, [
    prose("before"),
    blockquote.create(null, block),
  ]);
  const end = prose("before").nodeSize + 2 + block.content.size;
  const exit = composerCodeBlockExit(at(node, end), true);
  expect(exit?.doc.toJSON()).toEqual(
    doc
      .create(null, [
        prose("before"),
        blockquote.create(null, [block, paragraph.create()]),
      ])
      .toJSON(),
  );
  expect(exit?.selection.$head.parent.type).toBe(paragraph);
  expect(exit?.selection.$head.node(1).type).toBe(blockquote);
});

it("ignores a range and a caret outside a code block", () => {
  const node = doc.create(null, [prose("before"), code("one")]);
  const end = node.content.size - 1;
  expect(composerCodeBlockExit(at(node, end, end - 2), true)).toBeUndefined();
  expect(composerCodeBlockExit(at(node, 7), true)).toBeUndefined();
});

it.each([
  ["the draft", (block: EditorNode) => [block], true],
  ["a quote", (block: EditorNode) => [blockquote.create(null, block)], true],
  [
    "a list item",
    (block: EditorNode) => [
      bullet_list.create(null, list_item.create(null, [prose("a"), block])),
    ],
    false,
  ],
] as const)(
  "sends an exit paragraph at an edge of %s as nothing, so the exit fits at the length limit",
  (_, shape, backward) => {
    const send = (node: EditorNode) =>
      composerMarkdown(projectComposerDocument(node).draft);
    const draft = (length: number) =>
      doc.create(null, shape(code("x".repeat(length))));
    const node = draft(16_001 - send(draft(1)).length);
    expect(send(node)).toHaveLength(16_000);
    let start = 0;
    node.descendants((child, position) => {
      if (child.type === code_block) start = position + 1;
    });
    const end = start + node.textBetween(start, node.content.size).length;
    const below = composerCodeBlockExit(at(node, end), true);
    expect(below && send(below.doc)).toBe(send(node));
    const above = composerCodeBlockExit(at(node, start), false);
    if (backward) expect(above && send(above.doc)).toBe(send(node));
    else expect(above).toBeUndefined();
  },
);

it("still sends every other blank line", () => {
  const send = (node: EditorNode) =>
    composerMarkdown(projectComposerDocument(node).draft);
  const blank = paragraph.create();
  const block = code("x");
  expect(send(doc.create(null, [prose("a"), blank]))).toBe("a\n");
  expect(send(doc.create(null, [block, blank, blank]))).toBe(
    "```\nx\n```\n\n\n",
  );
  expect(
    send(doc.create(null, blockquote.create(null, [prose("a"), blank]))),
  ).toBe("> a\n>");
});

it("keeps blank lines that no code block exit opened", () => {
  const send = (node: EditorNode) =>
    composerMarkdown(projectComposerDocument(node).draft);
  const blank = paragraph.create();
  // A nested `-` must not join the outer marker as `- - -`, a divider.
  const nested = doc.create(
    null,
    bullet_list.create(
      null,
      list_item.create(null, [
        blank,
        bullet_list.create(null, list_item.create(null, prose("-"))),
      ]),
    ),
  );
  expect(send(nested)).toBe("- \n  \n  - -");
  expect(
    send(doc.create(null, [blank, blockquote.create(null, prose("a"))])),
  ).toBe("\n\n> a");
});

it("copies a typed blank line beside a code block", () => {
  const node = doc.create(null, [paragraph.create(), code("one")]);
  const draft = projectComposerDocument(node).draft;
  expect(composerMarkdown(draft, { authored: true })).toBe("\n\n```\none\n```");
  expect(composerMarkdown(draft)).toBe("```\none\n```");
});

function run(
  state: EditorState,
  command: typeof composerJoinBackward,
): EditorState | undefined {
  let next: EditorState | undefined;
  command(state, (tr) => {
    next = state.apply(tr);
  });
  return next;
}

it.each([
  ["blank", ""],
  ["non-empty", "after"],
])(
  "joins a %s paragraph after a nested list into its deepest item without creating a bullet",
  (_, trailing) => {
    const nested = ordered_list.create(
      null,
      list_item.create(null, prose("two")),
    );
    const list = bullet_list.create(
      null,
      list_item.create(null, [prose("one"), nested]),
    );
    const tail = trailing ? prose(trailing) : paragraph.create();
    const node = doc.create(null, [list, tail]);
    const afterStart = list.nodeSize + 1;

    const backward = run(at(node, afterStart), composerJoinBackward);
    const expected = doc.create(
      null,
      bullet_list.create(
        null,
        list_item.create(null, [
          prose("one"),
          ordered_list.create(
            null,
            list_item.create(null, prose(`two${trailing}`)),
          ),
        ]),
      ),
    );
    expect(backward?.doc.toJSON()).toEqual(expected.toJSON());

    const nestedItemEnd = list.nodeSize - 5;
    const forward = run(at(node, nestedItemEnd), composerJoinForward);
    expect(forward?.doc.toJSON()).toEqual(expected.toJSON());
  },
);

it("joins a paragraph after a blockquote into the quote's last paragraph", () => {
  const quote = blockquote.create(null, prose("quoted"));
  const node = doc.create(null, [quote, paragraph.create()]);
  const next = run(at(node, quote.nodeSize + 1), composerJoinBackward);
  expect(next?.doc.toJSON()).toEqual(doc.create(null, quote).toJSON());
});

it("lifts out of a list item or blockquote when Backspace starts at offset 0", () => {
  const nestedItem = list_item.create(null, prose("two"));
  const nested = bullet_list.create(null, nestedItem);
  const withNested = doc.create(
    null,
    bullet_list.create(null, list_item.create(null, [prose("one"), nested])),
  );

  // First item that holds a nested list lifts cleanly out of the outer list.
  const liftedFirst = run(at(withNested, 3), composerJoinBackward);
  expect(liftedFirst?.doc.toJSON()).toEqual(
    doc.create(null, [prose("one"), nested]).toJSON(),
  );

  // Nested item outdents into the outer list.
  const nestedStart = 3 + prose("one").content.size + 4;
  const outdented = run(at(withNested, nestedStart), composerJoinBackward);
  expect(outdented?.doc.toJSON()).toEqual(
    doc
      .create(
        null,
        bullet_list.create(null, [
          list_item.create(null, prose("one")),
          list_item.create(null, prose("two")),
        ]),
      )
      .toJSON(),
  );

  // Blockquote at start of document lifts to a paragraph.
  const quoted = doc.create(null, blockquote.create(null, prose("hi")));
  const unquoted = run(at(quoted, 2), composerJoinBackward);
  expect(unquoted?.doc.toJSON()).toEqual(
    doc.create(null, prose("hi")).toJSON(),
  );

  // A new empty last line leaves the quote as a plain line.
  const withBlank = doc.create(
    null,
    blockquote.create(null, [prose("one"), paragraph.create()]),
  );
  const secondLine = 2 + prose("one").nodeSize;
  const exited = run(at(withBlank, secondLine), composerJoinBackward);
  expect(exited?.doc.toJSON()).toEqual(
    doc
      .create(null, [blockquote.create(null, prose("one")), paragraph.create()])
      .toJSON(),
  );

  // A later line with text joins the line above instead of leaving the quote,
  // so repeated Backspace never toggles it in and out.
  const twoLines = doc.create(
    null,
    blockquote.create(null, [prose("one"), prose("two")]),
  );
  const joined = run(at(twoLines, secondLine), composerJoinBackward);
  expect(joined?.doc.toJSON()).toEqual(
    doc.create(null, blockquote.create(null, prose("onetwo"))).toJSON(),
  );
});

it("deletes a blank line above a heading or code block without stripping its format", () => {
  const withHeading = doc.create(null, [
    paragraph.create(),
    heading.create({ level: 1 }, text("Title")),
  ]);
  const expectedHeading = doc.create(
    null,
    heading.create({ level: 1 }, text("Title")),
  );
  expect(run(at(withHeading, 3), composerJoinBackward)?.doc.toJSON()).toEqual(
    expectedHeading.toJSON(),
  );
  expect(run(at(withHeading, 1), composerJoinForward)?.doc.toJSON()).toEqual(
    expectedHeading.toJSON(),
  );

  const withCode = doc.create(null, [paragraph.create(), code("const x = 1;")]);
  const expectedCode = doc.create(null, code("const x = 1;"));
  expect(run(at(withCode, 1), composerJoinForward)?.doc.toJSON()).toEqual(
    expectedCode.toJSON(),
  );
});

it("joins a formatted paragraph into a preceding code block as plain text", () => {
  const boldText = schema.text("bold", [schema.marks.bold.create()]);
  const node = doc.create(null, [
    code("code"),
    paragraph.create(null, boldText),
  ]);
  const expected = doc.create(null, code("codebold"));

  expect(run(at(node, 7), composerJoinBackward)?.doc.toJSON()).toEqual(
    expected.toJSON(),
  );
  expect(run(at(node, 5), composerJoinForward)?.doc.toJSON()).toEqual(
    expected.toJSON(),
  );
});

it.each([
  ["bullet", bullet_list, "- onetwo\n- three"],
  ["ordered", ordered_list, "1. onetwo\n2. three"],
])(
  "rejoins a split %s list when a second Backspace merges a lifted item back into the previous one",
  (_, listType, markdown) => {
    const firstItem = list_item.create(null, prose("one"));
    const node = doc.create(
      null,
      listType.create(null, [
        firstItem,
        list_item.create(null, prose("two")),
        list_item.create(null, prose("three")),
      ]),
    );
    const secondItemStart = 1 + firstItem.nodeSize + 2;

    const lifted = run(at(node, secondItemStart), composerJoinBackward);
    if (!lifted) throw new Error("expected first Backspace to lift item");
    const merged = run(lifted, composerJoinBackward);
    if (!merged) throw new Error("expected second Backspace to merge item");
    expect(merged.doc.toJSON()).toEqual(
      doc
        .create(
          null,
          listType.create(null, [
            list_item.create(null, prose("onetwo")),
            list_item.create(null, prose("three")),
          ]),
        )
        .toJSON(),
    );
    expect(merged.selection.from).toBe(3 + "one".length);
    expect(composerMarkdown(projectComposerDocument(merged.doc).draft)).toBe(
      markdown,
    );
  },
);

it("joins adjacent same-type lists when removing a blank line between them, but keeps mixed list types separate", () => {
  const first = bullet_list.create(null, list_item.create(null, prose("one")));
  const second = bullet_list.create(null, list_item.create(null, prose("two")));
  const sameType = doc.create(null, [first, paragraph.create(), second]);
  const expectedMerged = doc.create(
    null,
    bullet_list.create(null, [
      list_item.create(null, prose("one")),
      list_item.create(null, prose("two")),
    ]),
  );

  const backward = run(at(sameType, first.nodeSize + 1), composerJoinBackward);
  if (!backward) throw new Error("expected Backspace to remove blank line");
  expect(backward.doc.toJSON()).toEqual(expectedMerged.toJSON());
  expect(composerMarkdown(projectComposerDocument(backward.doc).draft)).toBe(
    "- one\n- two",
  );

  const forward = run(at(sameType, first.nodeSize - 3), composerJoinForward);
  expect(forward?.doc.toJSON()).toEqual(expectedMerged.toJSON());

  const mixed = doc.create(null, [
    first,
    paragraph.create(),
    ordered_list.create(null, list_item.create(null, prose("two"))),
  ]);
  const mixedAfter = run(at(mixed, first.nodeSize + 1), composerJoinBackward);
  if (!mixedAfter) throw new Error("expected Backspace to remove blank line");
  expect(mixedAfter.doc.toJSON()).toEqual(
    doc
      .create(null, [
        first,
        ordered_list.create(null, list_item.create(null, prose("two"))),
      ])
      .toJSON(),
  );
  expect(composerMarkdown(projectComposerDocument(mixedAfter.doc).draft)).toBe(
    "- one\n\n1. two",
  );
});

it("deletes a blank line above a list or quote without unwrapping its first block", () => {
  const list = bullet_list.create(null, [
    list_item.create(null, prose("one")),
    list_item.create(null, prose("two")),
  ]);
  const quote = blockquote.create(null, prose("quoted"));
  for (const container of [list, quote]) {
    const node = doc.create(null, [prose("a"), paragraph.create(), container]);
    const blank = prose("a").nodeSize + 1;
    const next = run(at(node, blank), composerJoinForward);
    expect(next?.doc.toJSON()).toEqual(
      doc.create(null, [prose("a"), container]).toJSON(),
    );
    // The caret moves to the start of the block that followed the blank line,
    // matching Backspace on that same line.
    expect(next?.selection.$from.parent.textContent).toBe(
      container === list ? "one" : "quoted",
    );
    expect(next?.selection.$from.parentOffset).toBe(0);
    expect(run(at(node, blank), composerJoinBackward)?.doc.toJSON()).toEqual(
      next?.doc.toJSON(),
    );
  }

  const first = bullet_list.create(null, list_item.create(null, prose("one")));
  const second = bullet_list.create(null, list_item.create(null, prose("two")));
  const between = doc.create(null, [first, paragraph.create(), second]);
  const joined = run(at(between, first.nodeSize + 1), composerJoinForward);
  if (!joined) throw new Error("expected Delete to remove blank line");
  expect(composerMarkdown(projectComposerDocument(joined.doc).draft)).toBe(
    "- one\n- two",
  );
  expect(joined.selection.$from.parent.textContent).toBe("two");
});

// A table holds no caret, so a selection through one that ends at the start of
// the next line ends with the table: the table is formatted, that next line is
// not, the selection stays put, and the toggle turns back off.
it.each([
  ["blockquote", 'blockquote(paragraph("one"), markdown_table)'],
  ["bullet_list", 'bullet_list(list_item(paragraph("one"), markdown_table))'],
  ["ordered_list", 'ordered_list(list_item(paragraph("one"), markdown_table))'],
  ["code_block", 'code_block("one"), markdown_table'],
] as const)(
  "formats a table a selection ends just past with %s",
  (format, formatted) => {
    const node = doc.create(null, [
      prose("one"),
      schema.nodes.markdown_table.create({ source: "| a |\n| - |\n| 1 |" }),
      prose("after"),
    ]);
    const source = projectComposerDocument(node);
    const end = source.position(source.draft.text.indexOf("after"));
    const state = at(node, end, 2);
    const on = toggleComposerBlock(state, format);
    const next = state.apply(on as NonNullable<typeof on>);
    expect(next.doc.toString()).toBe(`doc(${formatted}, paragraph("after"))`);
    const projected = projectComposerDocument(next.doc);
    expect(
      projected.draft.text.slice(
        projected.source(next.selection.from),
        projected.source(next.selection.to),
      ),
    ).toBe("ne\n| a |\n| - |\n| 1 |\n");
    const off = toggleComposerBlock(next, format);
    expect(next.apply(off as NonNullable<typeof off>).doc.eq(node)).toBe(true);
  },
);

// Select all over a block that ends with an empty line, as Enter leaves one,
// shows the block's format, and the toggle turns all of it off, empty line
// included.
it.each([
  ["blockquote", blockquote.create(null, [prose("one"), paragraph.create()])],
  [
    "bullet_list",
    bullet_list.create(null, [
      list_item.create(null, prose("one")),
      list_item.create(null, paragraph.create()),
    ]),
  ],
  ["code_block", code("one\n")],
] as const)(
  "shows %s for select all ending in an empty line",
  (format, block) => {
    const node = doc.create(null, block);
    const state = EditorState.create({
      doc: node,
      selection: new AllSelection(node),
    });
    expect(activeBlockFormats(state)).toContain(format);
    const off = toggleComposerBlock(state, format);
    const next = state.apply(off as NonNullable<typeof off>);
    expect(activeBlockFormats(next)).not.toContain(format);
    next.doc.descendants((child) => {
      expect(child.type.name).not.toBe(format);
    });
  },
);

// Joining plain lines onto a loose list keeps it loose, whichever side the
// plain lines are on, so the document keeps its blank lines between items.
it.each(["before", "after"] as const)(
  "keeps a loose list loose when joining a paragraph %s it",
  (side) => {
    const loose = bullet_list.create({ spread: true }, [
      list_item.create(null, prose("one")),
      list_item.create(null, prose("two")),
    ]);
    const node = doc.create(
      null,
      side === "before" ? [prose("zero"), loose] : [loose, prose("three")],
    );
    const state = at(node, node.content.size - 1, 1);
    const on = toggleComposerBlock(state, "bullet_list");
    const next = state.apply(on as NonNullable<typeof on>);
    expect(next.doc.childCount).toBe(1);
    expect(next.doc.firstChild?.type).toBe(bullet_list);
    expect(next.doc.firstChild?.childCount).toBe(3);
    expect(next.doc.firstChild?.attrs.spread).toBe(true);
    expect(
      composerMarkdown(projectComposerDocument(next.doc).draft, {
        mode: "document",
      }),
    ).toBe(
      side === "before"
        ? "- zero\n\n- one\n\n- two"
        : "- one\n\n- two\n\n- three",
    );
  },
);

// Retyping a loose list to the other kind keeps it loose too.
it("keeps a loose list loose when a paragraph joins it as the other kind", () => {
  const loose = bullet_list.create({ spread: true }, [
    list_item.create(null, prose("one")),
  ]);
  const node = doc.create(null, [prose("zero"), loose]);
  const state = at(node, node.content.size - 1, 1);
  const on = toggleComposerBlock(state, "ordered_list");
  const next = state.apply(on as NonNullable<typeof on>);
  expect(next.doc.childCount).toBe(1);
  expect(next.doc.firstChild?.type).toBe(schema.nodes.ordered_list);
  expect(next.doc.firstChild?.attrs.spread).toBe(true);
});
