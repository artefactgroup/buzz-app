import { test } from "vitest";
import assert from "node:assert/strict";
import {
  createUpstream,
  validFilters,
  validMessageTemplate,
  validPinCommand,
} from "./relay-broker.mjs";

test("read broker accepts non-channel finite reads without relaxing filter budgets", () => {
  for (const filter of [
    { kinds: [13534], limit: 1 },
    { kinds: [30078], authors: ["viewer"], "#d": ["channel-stars"], limit: 1 },
    { kinds: [1621], "#a": ["30617:owner:repo"], limit: 200 },
    { ids: ["event"], limit: 1 },
    { kinds: [9], search: "design", limit: 20 },
    { kinds: [9], "#e": ["root"], depth_limit: 10, limit: 80 },
  ])
    assert.equal(validFilters([filter]), true);
  for (const filters of [
    [],
    Array(5).fill({ kinds: [0], limit: 1 }),
    [{ kinds: [0], limit: 501 }],
    [{ kinds: [30360], authors: ["a".repeat(64)], limit: 1000 }],
    [{ kinds: [30361], "#p": ["a".repeat(64)], limit: 1000 }],
    [{ kinds: [0], limit: 0 }],
    [{ kinds: [-1], limit: 1 }],
    [{ kinds: [65536], limit: 1 }],
    [{ kinds: [], limit: 1 }],
    [{ limit: 1 }],
  ])
    assert.equal(validFilters(filters), false);
});

test("broker signing is limited to bounded channel messages and canonical direct and nested replies", () => {
  const message = {
    kind: 9,
    content: "hello",
    created_at: 1788810000,
    tags: [
      ["h", "channel"],
      ["client-id", "unique"],
    ],
  };
  assert.equal(validMessageTemplate(message), true);
  // 10,922 3-byte CJK chars = 32,766 UTF-8 bytes (within 32 KiB outbox budget); +1 char exceeds it.
  assert.equal(
    validMessageTemplate({ ...message, content: "あ".repeat(10_922) }),
    true,
  );
  assert.equal(
    validMessageTemplate({ ...message, content: "あ".repeat(10_923) }),
    false,
  );
  assert.equal(
    validMessageTemplate({
      kind: 40003,
      content: "あ".repeat(10_922),
      created_at: message.created_at,
      tags: [
        ["h", "channel"],
        ["e", "a".repeat(64)],
      ],
    }),
    true,
  );
  assert.equal(
    validMessageTemplate({
      kind: 40003,
      content: "あ".repeat(10_923),
      created_at: message.created_at,
      tags: [
        ["h", "channel"],
        ["e", "a".repeat(64)],
      ],
    }),
    false,
  );
  const edit = (...extra) => ({
    kind: 40003,
    content: "hello",
    created_at: message.created_at,
    tags: [["h", "channel"], ["e", "a".repeat(64)], ...extra],
  });
  // An author edit may claim or withdraw a thread title, and nothing else.
  assert.equal(validMessageTemplate(edit(["thread-title", "1"])), true);
  assert.equal(validMessageTemplate(edit(["thread-title", "0"])), true);
  for (const extra of [
    [["thread-title", "yes"]],
    [["thread-title", "1", "extra"]],
    [["thread-title"]],
    [
      ["thread-title", "1"],
      ["thread-title", "0"],
    ],
  ])
    assert.equal(validMessageTemplate(edit(...extra)), false);
  const reply = ["e", "a".repeat(64), "", "reply"];
  assert.equal(
    validMessageTemplate({ ...message, tags: [...message.tags, reply] }),
    true,
  );
  const root = ["e", "b".repeat(64), "", "root"];
  assert.equal(
    validMessageTemplate({ ...message, tags: [...message.tags, root, reply] }),
    true,
  );
  for (const references of [
    [reply, root],
    [root, root],
    [root, ["e", root[1], "", "reply"]],
    [root, reply, reply],
    [[...root, "extra"], reply],
    [["e", "B".repeat(64), "", "root"], reply],
    [["e", root[1], "relay", "root"], reply],
    [["e", "a".repeat(64)]],
    [["e", "a".repeat(64), "", "root"]],
    [["e", "invalid", "", "reply"]],
    [["e", "a".repeat(64), "untrusted relay", "reply"]],
    [[...reply, "extra"]],
    [reply, reply],
  ])
    assert.equal(
      validMessageTemplate({
        ...message,
        tags: [...message.tags, ...references],
      }),
      false,
    );
  for (const invalid of [
    { ...message, kind: 9005 },
    { ...message, content: " " },
    { ...message, content: "x".repeat(33000) },
    { ...message, tags: [] },
    {
      ...message,
      tags: [
        ["h", "channel"],
        ["e", "thread"],
      ],
    },
    {
      ...message,
      tags: [
        ["h", "channel"],
        ["h", "other"],
      ],
    },
  ])
    assert.equal(validMessageTemplate(invalid), false);
});

test("the upstream pool reuses warm connections and reports only new connects", async () => {
  const { createServer } = await import("node:http");
  const server = createServer((_req, res) => res.end("{}"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const upstream = createUpstream(base);
  const request = () =>
    upstream
      .fetch(`${base}/query`, { method: "POST", body: "[]" })
      .then((response) => response.text());
  try {
    const before = upstream.connects();
    await upstream.warm();
    assert.equal(upstream.connects(), before + 1);
    assert.match(upstream.connectTiming(before)[0], /^connect;dur=[\d.]+$/);
    // The pool may open a second socket while the first is being released.
    await request();
    await request();
    const warmed = upstream.connects();
    assert.ok(warmed <= before + 2);
    await request();
    assert.equal(upstream.connects(), warmed);
    assert.deepEqual(upstream.connectTiming(warmed), []);
  } finally {
    await upstream.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("broker permits bounded replacement edits with exactly one canonical target", () => {
  const edit = {
    kind: 40003,
    content: "edited Markdown **body**",
    created_at: 1788810000,
    tags: [
      ["h", "channel"],
      ["e", "a".repeat(64)],
      ["client-id", "unique"],
    ],
  };
  assert.equal(validMessageTemplate(edit), true);
  for (const invalid of [
    { ...edit, content: " " },
    { ...edit, content: "x".repeat(32 * 1024 + 1) },
    { ...edit, content: " padded " },
    { ...edit, created_at: NaN },
    { ...edit, kind: 5 },
    { ...edit, tags: [["h", "channel"]] },
    { ...edit, tags: [["e", "a".repeat(64)]] },
    {
      ...edit,
      tags: [
        ["h", "channel"],
        ["e", "invalid"],
      ],
    },
    {
      ...edit,
      tags: [
        ["h", "channel"],
        ["e", "a".repeat(64), "", "reply"],
      ],
    },
    { ...edit, tags: [...edit.tags, ["e", "b".repeat(64)]] },
    { ...edit, tags: [...edit.tags, ["h", "other"]] },
    { ...edit, tags: [...edit.tags, ["e", 42]] },
  ])
    assert.equal(validMessageTemplate(invalid), false);
});

test("edits admit one exact target without new notification recipients or arbitrary references", () => {
  const edit = {
    kind: 40003,
    content: "corrected",
    created_at: 1788810000,
    tags: [
      ["h", "channel"],
      ["e", "a".repeat(64)],
      ["client-id", "unique"],
    ],
  };
  assert.equal(validMessageTemplate(edit), true);
  assert.equal(
    validMessageTemplate({
      ...edit,
      tags: [
        ...edit.tags,
        [
          "imeta",
          "url https://example.com/image.png",
          "m image/png",
          "dim 320x200",
        ],
      ],
    }),
    true,
  );
  for (const tags of [
    [["h", "channel"]],
    [...edit.tags, ["e", "b".repeat(64)]],
    [
      ["h", "channel"],
      ["e", "a".repeat(64), "", "reply"],
    ],
    [...edit.tags, ["p", "b".repeat(64)]],
    [...edit.tags, ["imeta", 42]],
    [...edit.tags, ["unknown", "value"]],
  ])
    assert.equal(validMessageTemplate({ ...edit, tags }), false);
  assert.equal(validMessageTemplate({ ...edit, content: " " }), false);
});

test("workflow list batches alone may exceed four filters, with 128 unique channels at most", () => {
  const batch = Array.from({ length: 128 }, (_, i) => ({
    kinds: [30620],
    "#h": [`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`],
    limit: 100,
  }));
  assert.equal(validFilters(batch), true);
  for (const invalid of [
    [...batch, batch[0]],
    batch.map((f) => ({ ...f, kinds: [9] })),
    batch.map((f) => ({ ...f, limit: 500 })),
    batch.map((f) => ({ ...f, search: "anything" })),
    batch.map((f) => ({ ...f, "#h": ["invalid"] })),
    Array(5).fill(batch[0]),
    batch.map((f) => ({
      ...f,
      "#h": [...f["#h"], "00000000-0000-4000-8000-000000000999"],
    })),
    [...batch.slice(0, 5), null],
  ])
    assert.equal(validFilters(invalid), false);
});

test("pin commands name one channel and one message, with only a client id besides", () => {
  const pin = {
    kind: 40010,
    created_at: 1,
    content: "",
    tags: [
      ["h", "channel"],
      ["e", "a".repeat(64)],
      ["client-id", "local"],
    ],
  };
  assert.equal(validPinCommand(pin), true);
  assert.equal(validPinCommand({ ...pin, kind: 40011 }), true);
  for (const invalid of [
    { ...pin, kind: 9 },
    { ...pin, content: "x" },
    { ...pin, tags: pin.tags.slice(1) },
    { ...pin, tags: [pin.tags[0], pin.tags[2]] },
    { ...pin, tags: [...pin.tags, ["h", "other"]] },
    { ...pin, tags: [...pin.tags, ["e", "b".repeat(64)]] },
    { ...pin, tags: [...pin.tags, ["client-id", "again"]] },
    { ...pin, tags: [...pin.tags, ["p", "c".repeat(64)]] },
    { ...pin, tags: [["h", ""], pin.tags[1]] },
    { ...pin, tags: [["h", "x".repeat(257)], pin.tags[1]] },
    { ...pin, tags: [pin.tags[0], ["e", "A".repeat(64)]] },
    { ...pin, tags: [pin.tags[0], ["e", "a".repeat(64), "relay"]] },
  ])
    assert.equal(validPinCommand(invalid), false);
});
