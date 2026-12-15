import { describe, expect, it, vi } from "vitest";
import { createMessages } from "./messages";
import { createOutbox, type OutboxStorage } from "./outbox";
import { eventDto, type EventData } from "./events";
import { foldMessages } from "./fold";
import { MessageProjection } from "./message-projection";
import { createRelayProfiler } from "./profiling";
import { shareMessageRows } from "./row-identity";
import type { ProfileQueries } from "./profile-directory";
import { createHash } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "nostr-tools/utils";
import { keypair, message, signed } from "./testing";

const relay = keypair(),
  alice = keypair();
const channel = "compat";
const imageUrl = "https://relay.test/media/photo.png";
const fileUrl = "https://relay.test/media/report.pdf";
const imageIMeta = () => [
  "imeta",
  `url ${imageUrl}`,
  "m image/png",
  "dim 640x480",
];
const fileIMeta = () => [
  "imeta",
  `url ${fileUrl}`,
  "m application/pdf",
  "size 1234",
];

function memoryStorage(): OutboxStorage {
  return { load: () => [], save: () => {} };
}

function localOutbox(viewer: string) {
  const writer = {
    sign: vi.fn(async (event) => signed(alice, event)),
    publish: vi.fn(async () => {}),
    kinds: [9, 40003, 5],
  };
  return createOutbox(viewer, writer, memoryStorage()).outbox;
}

function fold(events: EventData | readonly EventData[]) {
  return foldMessages(
    channel,
    relay.pubkey,
    Array.isArray(events) ? events : [events],
  )[0];
}

describe("cross-client rich content compatibility", () => {
  it("uses the latest authorized edit imeta as the attachment metadata source", () => {
    const original = message(
      alice,
      channel,
      `Original [Report](${fileUrl})`,
      10,
      [fileIMeta()],
    );
    const edit = signed(alice, {
      kind: 40003,
      content: `Edited ![photo](${imageUrl})`,
      created_at: 11,
      tags: [["h", channel], ["e", original.id], imageIMeta()],
    });
    const spoofedLaterEdit = signed(keypair(), {
      kind: 40003,
      content: "Spoofed",
      created_at: 12,
      tags: [["h", channel], ["e", original.id], fileIMeta()],
    });

    expect(fold([original, edit, spoofedLaterEdit])).toMatchObject({
      content: "Edited",
      edited: true,
      attachments: [
        {
          url: imageUrl,
          kind: "image",
          mime: "image/png",
          name: "photo.png",
          dimensions: { width: 640, height: 480 },
        },
      ],
    });
  });

  it("preserves original imeta attachments on text-only edits without imeta", () => {
    const original = message(alice, channel, "Original attachment", 10, [
      imageIMeta(),
    ]);
    const edit = signed(alice, {
      kind: 40003,
      content: "Edited text",
      created_at: 11,
      tags: [
        ["h", channel],
        ["e", original.id],
      ],
    });

    expect(fold([original, edit])).toMatchObject({
      content: "Edited text",
      edited: true,
      attachments: [
        {
          url: imageUrl,
          kind: "image",
          mime: "image/png",
          name: "photo.png",
          dimensions: { width: 640, height: 480 },
        },
      ],
    });
  });

  it("fold preserves spoiler delimiters", () => {
    const row = fold(message(alice, channel, "Before ||secret|| after", 10));

    expect(row?.content).toBe("Before ||secret|| after");
    expect(row?.attachments).toEqual([]);
  });

  it("emits original imeta tags on text edits so old clients retain attachments", async () => {
    const original = message(alice, channel, `Original ${imageUrl}`, 10, [
      imageIMeta(),
    ]);
    const outbox = localOutbox(alice.pubkey);
    await outbox.ready();
    const messages = createMessages(
      outbox,
      alice.pubkey,
      (id) => (id === original.id ? original : undefined),
      () => [],
      () => {},
    );

    const editId = messages.edit(original.id, "Edited text", original.id);
    const edit = outbox
      .snapshot()
      .find((item) => item.event.id === editId)?.event;

    expect(edit?.tags).toEqual(
      expect.arrayContaining([
        ["h", channel],
        ["e", original.id],
        imageIMeta(),
      ]),
    );
  });

  it("publishes a thread-title claim that copies the body the relay holds", async () => {
    const now = Math.floor(Date.now() / 1000);
    const party = ["emoji", "party", "https://example.org/party.png"];
    const original = message(
      alice,
      channel,
      "Find the flaky test :party:",
      10,
      [party],
    );
    // Another device corrected it, untrimmed and with a clock ahead of this
    // one; the window here never saw it.
    const corrected = signed(alice, {
      kind: 40003,
      content: "  Find the flaky login test :party:\n",
      created_at: now + 20,
      tags: [["h", channel], ["e", original.id], party],
    });
    const media = message(
      alice,
      channel,
      `Screenshot :party:\n\n![shot.png](<${imageUrl}>)`,
      11,
      [party, imageIMeta()],
    );
    const mediaEdited = signed(alice, {
      kind: 40003,
      content: `Updated screenshot :party:\n\n![shot.png](<${imageUrl}>)`,
      created_at: now + 21,
      tags: [["h", channel], ["e", media.id], party, imageIMeta()],
    });
    const multiFiles = message(
      alice,
      channel,
      `Release files\n\n![shot.png](<${imageUrl}>)\n\n[report.pdf](<${fileUrl}>)`,
      11,
      [imageIMeta(), fileIMeta()],
    );
    const fileOnly = message(alice, channel, `![shot.png](<${imageUrl}>)`, 11, [
      imageIMeta(),
    ]);
    const emptyWire = message(alice, channel, "", 11, [imageIMeta()]);
    const detailsMedia = message(
      alice,
      channel,
      `Brief\n\n![shot.png](<${imageUrl}>)`,
      11,
      [["audience", "details"], imageIMeta()],
    );
    const structuredMedia = message(
      alice,
      channel,
      `Card\n\n![shot.png](<${imageUrl}>)`,
      11,
      [["message-data", "{}"], imageIMeta()],
    );
    const reply = message(alice, channel, "On it", 12, [
      ["e", original.id, "", "reply"],
    ]);
    const theirs = message(keypair(), channel, "Not mine", 13);
    // The viewer is an agent whose profile attests its owner. The owner
    // cache is cold, so only a profile read finds the owner.
    const owner = keypair();
    const attested = eventDto(
      signed(alice, {
        kind: 0,
        created_at: 1,
        content: "{}",
        tags: [
          [
            "auth",
            owner.pubkey,
            "",
            bytesToHex(
              schnorr.sign(
                createHash("sha256")
                  .update(`nostr:agent-auth:${alice.pubkey}:`)
                  .digest(),
                owner.secret,
              ),
            ),
          ],
        ],
      }),
    );
    const profiles = {
      ensure: async () => {},
      event: (pubkey: string) =>
        pubkey === alice.pubkey ? attested : undefined,
      owner: () => undefined,
    } as unknown as ProfileQueries;
    // An agent's message its owner edited: copying the agent's own body
    // would roll the owner's edit back.
    const owned = message(alice, channel, "Draft from the agent", 16);
    const ownerEdit = signed(owner, {
      kind: 40003,
      content: "Fixed by the owner",
      created_at: 17,
      tags: [
        ["h", channel],
        ["e", owned.id],
      ],
    });
    // The owner's edit changed the attachment, and a later edit from a
    // client that drops imeta changed only the text: the row shows the
    // owner's attachment, which a withdrawal must keep.
    const before = [
      "imeta",
      "url https://example.org/before.png",
      "m image/png",
    ];
    const after = ["imeta", "url https://example.org/after.png", "m image/png"];
    const pictured = message(alice, channel, "Diagram", 20);
    const pictureEdit = (key: typeof alice, at: number, tags: string[][]) =>
      signed(key, {
        kind: 40003,
        content: "Diagram, revised",
        created_at: at,
        tags: [["h", channel], ["e", pictured.id], ...tags],
      });
    const pictureEdits = [
      pictureEdit(alice, 21, [before]),
      pictureEdit(owner, 22, [after]),
      pictureEdit(alice, 23, []),
    ];
    const gone = message(alice, channel, "Deleted", 14);
    const removal = signed(alice, {
      kind: 5,
      content: "",
      created_at: 15,
      tags: [
        ["h", channel],
        ["e", gone.id],
      ],
    });
    const outbox = localOutbox(alice.pubkey);
    await outbox.ready();
    const relayHeld = [
      original,
      corrected,
      media,
      mediaEdited,
      multiFiles,
      fileOnly,
      emptyWire,
      detailsMedia,
      structuredMedia,
      reply,
      theirs,
      gone,
      removal,
      owned,
      ownerEdit,
      pictured,
      ...pictureEdits,
    ];
    const messages = createMessages(
      outbox,
      alice.pubkey,
      (id) =>
        [
          original,
          media,
          multiFiles,
          fileOnly,
          emptyWire,
          detailsMedia,
          structuredMedia,
          reply,
          theirs,
          gone,
          owned,
          pictured,
        ].find((e) => e.id === id),
      // The emoji catalog no longer has :party:.
      () => [],
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      profiles,
      undefined,
      undefined,
      undefined,
      undefined,
      async (target, verified) => {
        const row = foldMessages(channel, relay.pubkey, relayHeld, {
          includeReplies: true,
          agentOwner: (pubkey) =>
            pubkey === alice.pubkey ? verified : undefined,
        }).find((item) => item.id === target.id);
        return row && { row, events: relayHeld };
      },
    );
    expect(messages.threadTitleAttachments).toBe(true);
    expect(typeof messages.setThreadTitle).toBe("function");
    // The caller's row is the original: the host publishes the corrected
    // body, trimmed as both signers require of an edit.
    const id = await messages.setThreadTitle(original, true);
    const claim = outbox.snapshot().find((item) => item.event.id === id)?.event;
    expect(claim).toMatchObject({
      kind: 40003,
      content: corrected.content.trim(),
    });
    expect(claim?.tags.filter(([name]) => name !== "client-id")).toEqual([
      ["h", channel],
      ["e", original.id],
      party,
      ["thread-title", "1"],
    ]);
    if (!claim) throw new Error("missing claim");
    expect(claim.created_at).toBeGreaterThan(corrected.created_at);
    // The claimed row shows what the message showed, trimmed, as a title.
    expect(fold([original, corrected, claim as EventData])).toEqual({
      ...fold([original, corrected]),
      content: corrected.content.trim(),
      editId: claim.id,
      threadTitle: true,
      threadTitleFromEdit: true,
    });
    // Eligible attachment-bearing roots (screenshot + text + custom emoji,
    // multiple files, and file-only) keep all imeta/emoji/text through claim
    // and withdrawal without marking the message edited.
    const mediaClaimId = await messages.setThreadTitle(media, true);
    const mediaClaim = outbox
      .snapshot()
      .find((item) => item.event.id === mediaClaimId)?.event;
    expect(mediaClaim?.tags.filter(([name]) => name !== "client-id")).toEqual([
      ["h", channel],
      ["e", media.id],
      imageIMeta(),
      party,
      ["thread-title", "1"],
    ]);
    if (!mediaClaim) throw new Error("missing media claim");
    const claimedMedia = fold([media, mediaEdited, mediaClaim as EventData]);
    expect(claimedMedia).toMatchObject({
      content: "Updated screenshot :party:",
      threadTitle: true,
      threadTitleFromEdit: true,
      edited: true,
    });
    expect(claimedMedia?.attachments).toEqual(fold([media])?.attachments);
    expect(claimedMedia?.emoji).toEqual(fold([media])?.emoji);
    // Another signer cannot withdraw or claim an attachment message's title.
    const spoofWithdraw = signed(keypair(), {
      kind: 40003,
      content: media.content,
      created_at: mediaClaim.created_at + 1,
      tags: [
        ["h", channel],
        ["e", media.id],
        imageIMeta(),
        ["thread-title", "0"],
      ],
    });
    expect(
      fold([media, mediaEdited, mediaClaim as EventData, spoofWithdraw])
        ?.threadTitle,
    ).toBe(true);
    const multiClaimId = await messages.setThreadTitle(multiFiles, true);
    const multiClaim = outbox
      .snapshot()
      .find((item) => item.event.id === multiClaimId)?.event;
    expect(multiClaim?.tags.filter(([name]) => name === "imeta")).toEqual([
      imageIMeta(),
      fileIMeta(),
    ]);
    const claimedMulti = fold([multiFiles, multiClaim as EventData]);
    expect(claimedMulti).toMatchObject({
      content: "Release files",
      threadTitle: true,
      threadTitleFromEdit: true,
    });
    expect(claimedMulti?.edited).toBeUndefined();
    expect(claimedMulti?.attachments).toHaveLength(2);
    const fileOnlyClaimId = await messages.setThreadTitle(fileOnly, true);
    const fileOnlyClaim = outbox
      .snapshot()
      .find((item) => item.event.id === fileOnlyClaimId)?.event;
    expect(fileOnlyClaim?.content).toBe(fileOnly.content);
    const claimedFileOnly = fold([fileOnly, fileOnlyClaim as EventData]);
    expect(claimedFileOnly).toMatchObject({
      content: "",
      sourceContent: fileOnly.content,
      threadTitle: true,
      threadTitleFromEdit: true,
    });
    expect(claimedFileOnly?.edited).toBeUndefined();
    // Rows the title line or edit can't keep: empty wire content, details,
    // structured message-data, a reply, someone else's message, one deleted
    // since it loaded, and one showing its agent owner's edit.
    for (const event of [
      emptyWire,
      detailsMedia,
      structuredMedia,
      reply,
      theirs,
      gone,
      owned,
    ])
      await expect(messages.setThreadTitle(event, true)).rejects.toThrow();
    await expect(
      messages.setThreadTitle(structuredMedia, false),
    ).rejects.toThrow();
    const withdrawn = await messages.setThreadTitle(pictured, false);
    expect(
      outbox
        .snapshot()
        .find((item) => item.event.id === withdrawn)
        ?.event.tags.filter(([name]) => name === "imeta"),
    ).toEqual([after]);
  });
});

it.each([9, 40002])(
  "kind %s preserves edited media through incremental text edits and deletion",
  (kind) => {
    const original = signed(alice, {
      kind,
      content: "Original",
      created_at: 10,
      tags: [["h", channel], fileIMeta()],
    });
    const media = signed(alice, {
      kind: 40003,
      content: "Current",
      created_at: 11,
      tags: [["h", channel], ["e", original.id], imageIMeta()],
    });
    const text = signed(alice, {
      kind: 40003,
      content: "Latest caption",
      created_at: 12,
      tags: [
        ["h", channel],
        ["e", original.id],
      ],
    });
    const spoof = signed(keypair(), {
      kind: 40003,
      content: "Spoof",
      created_at: 13,
      tags: [["h", channel], ["e", original.id], fileIMeta()],
    });
    const projection = new MessageProjection(
      channel,
      relay.pubkey,
      createRelayProfiler(),
    );
    const before = projection.reconcile([original, media], []);
    const after = projection.reconcile([original, media, text, spoof], []);
    expect(after[0]).toMatchObject({
      content: "Latest caption",
      attachmentSourceId: media.id,
    });
    expect(after[0]?.attachments).toEqual(before[0]?.attachments);
    expect(after).toEqual(
      foldMessages(channel, relay.pubkey, [original, media, text, spoof]),
    );
    const deleted = signed(alice, {
      kind: 5,
      content: "",
      created_at: 14,
      tags: [
        ["h", channel],
        ["e", media.id],
      ],
    });
    const restored = projection.reconcile(
      [original, media, text, spoof, deleted],
      [],
    );
    expect(restored[0]?.attachmentSourceId).toBeUndefined();
    expect(restored[0]?.attachments.map(({ url }) => url)).toEqual([fileUrl]);
  },
);

it("retains changed attachment provenance even when presentation is identical", () => {
  const original = message(alice, channel, "Caption", 10, [imageIMeta()]);
  const edit = signed(alice, {
    kind: 40003,
    content: "Caption",
    created_at: 11,
    tags: [["e", original.id], imageIMeta()],
  });
  const second = signed(alice, { ...edit, created_at: 12 });
  const before = foldMessages(channel, relay.pubkey, [original, edit]);
  const next = foldMessages(channel, relay.pubkey, [original, edit, second]);
  expect(shareMessageRows(before, next)[0]?.attachmentSourceId).toBe(second.id);
});

it("rejects unavailable or unrelated attachment sources without queuing an edit", () => {
  const original = message(alice, channel, "Caption", 10, [fileIMeta()]);
  const source = (tags: string[][], author = alice, kind = 40003) =>
    signed(author, {
      kind,
      content: "Edited",
      created_at: 11,
      tags,
    });
  const invalid = [
    source([["e", original.id], imageIMeta()], keypair()),
    source([["e", "f".repeat(64)], imageIMeta()]),
    source([["e", original.id], ["h", "elsewhere"], imageIMeta()]),
    source([["e", original.id]]),
    source([["e", original.id], imageIMeta()], alice, 7),
  ];
  const outbox = localOutbox(alice.pubkey);
  const messages = createMessages(
    outbox,
    alice.pubkey,
    (id) => [original, ...invalid].find((event) => event.id === id),
    () => [],
    () => {},
  );
  for (const id of ["missing", ...invalid.map((event) => event.id)])
    expect(() => messages.edit(original.id, "New caption", id)).toThrow(
      /Reload the message/,
    );
  expect(outbox.snapshot()).toEqual([]);
});

it("edits and removes attributed messages using trusted relay signing authority only", async () => {
  const attributed = signed(relay, {
    kind: 9,
    content: "Original",
    created_at: 20,
    tags: [["h", channel], ["actor", alice.pubkey], fileIMeta()],
  });
  const media = signed(alice, {
    kind: 40003,
    content: "Media",
    created_at: 21,
    tags: [["h", channel], ["e", attributed.id], imageIMeta()],
  });
  const events = [attributed, media];
  const outbox = localOutbox(alice.pubkey);
  await outbox.ready();
  const command = (authority?: string) =>
    createMessages(
      outbox,
      alice.pubkey,
      (id) => events.find((event) => event.id === id),
      () => [],
      () => {},
      () => true,
      undefined,
      undefined,
      authority,
    );
  expect(
    foldMessages(channel, relay.pubkey, events, {
      signingAuthority: relay.pubkey,
    })[0],
  ).toMatchObject({
    authorId: alice.pubkey,
    attachmentSourceId: media.id,
  });
  for (const authority of [undefined, keypair().pubkey]) {
    expect(() =>
      command(authority).edit(attributed.id, "Next", media.id),
    ).toThrow(/Only your own/);
    expect(() => command(authority).remove([attributed.id])).toThrow(
      /Only your own/,
    );
  }
  const trusted = command(relay.pubkey);
  const editId = trusted.edit(attributed.id, "Next", media.id);
  const edit = outbox
    .snapshot()
    .find((entry) => entry.event.id === editId)?.event;
  expect(edit?.tags).toContainEqual(imageIMeta());
  const removeId = trusted.remove([attributed.id]);
  const deletion = outbox
    .snapshot()
    .find((entry) => entry.event.id === removeId)?.event;
  expect(deletion?.tags).toContainEqual(["e", attributed.id]);
  expect(
    foldMessages(
      channel,
      relay.pubkey,
      [
        attributed,
        media,
        ...(edit ? [edit] : []),
        ...(deletion ? [deletion] : []),
      ],
      {
        signingAuthority: relay.pubkey,
      },
    ),
  ).toEqual([]);
  const untrusted = signed(keypair(), {
    kind: 9,
    content: "Spoof",
    tags: [
      ["h", channel],
      ["actor", alice.pubkey],
    ],
  });
  events.push(untrusted);
  expect(() => trusted.edit(untrusted.id, "No", untrusted.id)).toThrow(
    /Only your own/,
  );
  expect(() => trusted.remove([untrusted.id])).toThrow(/Only your own/);
});
