import { expect, it } from "vitest";
import { type CardLayout, validateCardLayout } from "./card-layout";

const title = { type: "title", text: "Elevated error rate" };

it("accepts every block type and drops null optional values", () => {
  expect(
    validateCardLayout({
      label: "Incident",
      accent: "danger",
      settled: false,
      blocks: [
        {
          type: "header",
          text: "PagerDuty",
          icon: "pagerduty",
          reference: "#1",
          status: "Triggered",
        },
        { type: "title", text: "Elevated error rate", url: null },
        { type: "text", text: "Line 1\nLine 2" },
        {
          type: "fields",
          items: [
            {
              label: "Service",
              value: "Checkout",
              url: "https://example.com/s",
            },
          ],
        },
        { type: "context", items: ["one", "two"] },
        { type: "divider" },
        {
          type: "actions",
          items: [{ label: "Open", url: "https://example.com/" }],
        },
      ],
    }),
  ).toEqual({
    label: "Incident",
    accent: "danger",
    settled: false,
    blocks: [
      {
        type: "header",
        text: "PagerDuty",
        icon: "pagerduty",
        reference: "#1",
        status: "Triggered",
      },
      { type: "title", text: "Elevated error rate", url: undefined },
      { type: "text", text: "Line 1\nLine 2" },
      {
        type: "fields",
        items: [
          { label: "Service", value: "Checkout", url: "https://example.com/s" },
        ],
      },
      { type: "context", items: ["one", "two"] },
      { type: "divider" },
      {
        type: "actions",
        items: [{ label: "Open", url: "https://example.com/" }],
      },
    ],
  } satisfies CardLayout);
});

it("truncates overlong text with an ellipsis instead of rejecting the layout", () => {
  const blocks = validateCardLayout({
    blocks: [
      { type: "title", text: "x".repeat(1024) },
      { type: "context", items: ["😀".repeat(200)] },
    ],
  })?.blocks;
  expect(blocks?.[0]).toEqual({
    type: "title",
    text: `${"x".repeat(299)}…`,
    url: undefined,
  });
  expect(blocks?.[1]).toEqual({
    type: "context",
    items: [`${"😀".repeat(119)}…`],
  });
});

it("keeps the first items of an overlong list", () => {
  const layout = validateCardLayout({
    blocks: Array.from({ length: 25 }, (_, index) => ({
      type: "title",
      text: `Title ${index}`,
    })),
  });
  expect(layout?.blocks).toHaveLength(20);
  const actions = validateCardLayout({
    blocks: [
      {
        type: "actions",
        items: Array.from({ length: 7 }, (_, index) => ({
          label: `Open ${index}`,
          url: "https://example.com/",
        })),
      },
    ],
  });
  expect(actions?.blocks[0]).toMatchObject({ items: { length: 5 } });
});

it("skips a fields, context or actions block whose list is empty", () => {
  expect(
    validateCardLayout({
      blocks: [
        title,
        { type: "fields", items: [] },
        { type: "context", items: [] },
        { type: "actions", items: [] },
      ],
    })?.blocks,
  ).toEqual([{ ...title, url: undefined }]);
});

it("strips bidi and control characters but keeps line breaks", () => {
  expect(
    validateCardLayout({
      blocks: [{ type: "text", text: "evil\u202egnp.exe\u0007\nnext\tline" }],
    })?.blocks[0],
  ).toEqual({ type: "text", text: "evilgnp.exe\nnext\tline" });
});

it.each([
  ["not an object", []],
  ["no blocks", {}],
  ["empty blocks", { blocks: [] }],
  [
    "only empty list blocks",
    {
      blocks: [
        { type: "fields", items: [] },
        { type: "context", items: [] },
      ],
    },
  ],
  [
    "text that is only control characters",
    { blocks: [{ type: "title", text: "\u202e\u0007" }] },
  ],
  ["an unknown top-level key", { blocks: [title], html: "<b>x</b>" }],
  ["an unknown block type", { blocks: [{ type: "html", text: "<b>x</b>" }] }],
  ["an unknown block key", { blocks: [{ ...title, style: "color: red" }] }],
  ["an unknown accent", { accent: "purple", blocks: [title] }],
  ["a non-boolean settled", { settled: "yes", blocks: [title] }],
  [
    "an unknown icon",
    {
      blocks: [
        { type: "header", text: "x", icon: "https://example.com/i.png" },
      ],
    },
  ],
  ["blank text", { blocks: [{ type: "title", text: "  " }] }],
  ["non-string text", { blocks: [{ type: "title", text: 42 }] }],
  ["an http link", { blocks: [{ ...title, url: "http://example.com" }] }],
  [
    "a javascript link",
    {
      blocks: [
        {
          type: "actions",
          items: [{ label: "x", url: "javascript:alert(1)" }],
        },
      ],
    },
  ],
  [
    "a link with credentials",
    {
      blocks: [
        {
          type: "fields",
          items: [
            { label: "a", value: "b", url: "https://user:pw@example.com" },
          ],
        },
      ],
    },
  ],
  [
    "an image block",
    {
      blocks: [
        title,
        { type: "image", url: "https://example.com/a.png", alt: "Graph" },
      ],
    },
  ],
  [
    "a nested block",
    {
      blocks: [
        {
          type: "fields",
          items: [{ label: "a", value: { type: "title", text: "b" } }],
        },
      ],
    },
  ],
])("rejects a layout with %s", (_, layout) => {
  expect(validateCardLayout(layout)).toBeUndefined();
});

const link = { label: "Open", url: "https://example.com/" };
const button = {
  label: "Acknowledge",
  action: {
    id: "pagerduty.incident.acknowledge",
    payload: { incidentId: "PABC123" },
  },
};
const actionBlocks = (
  items: unknown[],
  version: string,
  reference = "#PABC123",
) =>
  validateCardLayout(
    {
      blocks: [
        { type: "header", text: "PagerDuty", reference },
        { type: "actions", items },
      ],
    },
    version,
  )?.blocks.slice(1);

it("accepts v2 action buttons alongside links and requires a single destination", () => {
  const described = { ...button, target: "#PABC123" };
  expect(actionBlocks([link, button], "2")).toEqual([
    { type: "actions", items: [link, described] },
  ]);
  expect(actionBlocks([{ ...button, type: "button" }], "2")).toEqual([
    { type: "actions", items: [described] },
  ]);
  for (const [item, version] of [
    [{ ...button, type: "link" }, "2"],
    [{ ...link, type: "button" }, "2"],
    [button, "1"],
    [{ label: "Neither" }, "2"],
    [{ ...button, url: link.url }, "2"],
    [{ ...button, action: { ...button.action, id: "Not An Id" } }, "2"],
    [{ ...button, action: { ...button.action, payload: [] } }, "2"],
    [{ ...button, action: { ...button.action, url: link.url } }, "2"],
  ] as const)
    expect(actionBlocks([item], version), JSON.stringify(item)).toBeUndefined();
});

it("names a button by its action, and drops one it can't describe or whose target the card doesn't show", () => {
  const resolve = {
    label: "Acknowledge",
    action: {
      id: "pagerduty.incident.resolve",
      payload: { incidentId: "POTHER9" },
    },
  };
  expect(actionBlocks([link, resolve], "2", "#POTHER9")).toEqual([
    {
      type: "actions",
      items: [link, { ...resolve, label: "Resolve", target: "#POTHER9" }],
    },
  ]);
  expect(actionBlocks([link, resolve], "2")).toEqual([
    { type: "actions", items: [link] },
  ]);
  expect(actionBlocks([resolve], "2")).toEqual([]);
  const header = (reference: string) => ({
    type: "header",
    text: "PagerDuty",
    reference,
  });
  expect(
    validateCardLayout(
      {
        blocks: [
          header("#POTHER9"),
          header("#PABC123"),
          { type: "actions", items: [resolve] },
        ],
      },
      "2",
    )?.blocks.map((b) => b.type),
  ).toEqual(["header", "header"]);
  expect(
    validateCardLayout({ blocks: [{ type: "actions", items: [button] }] }, "2"),
  ).toBeUndefined();
  for (const action of [
    { id: "pagerduty.incident.delete", payload: { incidentId: "PABC123" } },
    { id: "constructor", payload: { incidentId: "PABC123" } },
    { id: button.action.id, payload: {} },
    { id: button.action.id, payload: { incidentId: "PABC123", extra: 1 } },
    { id: button.action.id, payload: { incidentId: "P 1" } },
    { id: button.action.id, payload: { incidentId: 7 } },
  ])
    expect(
      actionBlocks([link, { label: "Go", action }], "2"),
      JSON.stringify(action),
    ).toEqual([{ type: "actions", items: [link] }]);
});
