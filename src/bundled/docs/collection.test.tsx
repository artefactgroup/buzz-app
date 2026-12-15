// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { advance, workspaceFixture, gate } from "./ui-testing";
import {
  useDocBodyMatches,
  useDocsCollection,
  useTrashTitles,
} from "./collection";
import {
  DOC_BODY_PAGE,
  DOC_KIND,
  DOC_PAGE,
  docKey,
  docTemplate,
  docUrl,
} from "./model";
import { signed } from "../../features/relay/testing";
import { eventDto } from "../../features/relay/events";

async function fixture(loseAtFollow = false) {
  let lost: string | undefined;
  let hidden: string | undefined;
  const f = await workspaceFixture({ live: true }, (session) =>
    !loseAtFollow
      ? session
      : {
          ...session,
          channels: {
            ...session.channels,
            get: (id) =>
              id === hidden ? undefined : session.channels.get?.(id),
          },
          artifacts: {
            ...session.artifacts,
            follow(ids, listener, revoked) {
              // Model a host access loss after the list's last check, before following.
              if (ids.includes(lost ?? "")) hidden = lost;
              return session.artifacts.follow(ids, listener, revoked);
            },
          },
        },
  );
  const mine = f.seed("My plan", "Keep");
  const shared = f.seed("Shared source", `[Plan](<${docUrl(mine, f.origin)}>)`);
  const storage = f.channels.get(shared.channel);
  if (!storage) throw new Error("Missing storage");
  storage.creator = f.sam.pubkey;
  storage.roles = { [f.sam.pubkey]: "owner", [f.viewer.pubkey]: "guest" };
  if (loseAtFollow) lost = shared.channel;
  const view = renderHook(() => useDocsCollection(f.workspace));
  await waitFor(() =>
    expect(view.result.current.collection.docs).toHaveLength(
      loseAtFollow ? 1 : 2,
    ),
  );
  const roster = (include: boolean, at = 2_000_000_000 + (include ? 0 : 1)) =>
    f.deliver(
      eventDto(
        signed(f.relay, {
          kind: 39002,
          created_at: at,
          content: "",
          tags: [
            ["d", shared.channel],
            ["t", "system"],
            ["p", f.sam.pubkey, "", "owner"],
            ...(include ? [["p", f.viewer.pubkey, "", "guest"]] : []),
          ],
        }),
      ),
    );
  await act(async () => roster(true));
  return { ...f, ...view, mine, shared, storage, roster };
}

it("reconciles multiple changed catalogue heads in a single background read", async () => {
  const reads = vi.fn();
  const f = await workspaceFixture({ live: true }, (session) => ({
    ...session,
    snapshotRead: async (filters, options) => {
      reads(filters, options);
      if (!session.snapshotRead) throw new Error("Missing relay read");
      return session.snapshotRead(filters, options);
    },
  }));
  const first = f.seed("First", "Original");
  const second = f.seed("Second", "Original");
  const view = renderHook(() => useDocsCollection(f.workspace));
  await waitFor(() =>
    expect(f.liveChannels()).toEqual(
      expect.arrayContaining([first.channel, second.channel]),
    ),
  );
  const events = await Promise.all(
    [first, second].map((doc) =>
      f.edit(f.viewer, doc, { title: doc.title, markdown: "Updated" }),
    ),
  );
  reads.mockClear();
  await act(async () => f.deliverBatch(events.map(eventDto)));
  await waitFor(() =>
    expect(view.result.current.collection.docs).toEqual([
      expect.objectContaining({ markdown: "Updated" }),
      expect.objectContaining({ markdown: "Updated" }),
    ]),
  );
  // Each head in turn moves to the front, so the batch's last one leads.
  expect(view.result.current.collection.docs.map((doc) => doc.id)).toEqual([
    second.id,
    first.id,
  ]);
  expect(reads).toHaveBeenCalledExactlyOnceWith(
    [
      expect.objectContaining({
        kinds: [DOC_KIND],
        "#h": expect.arrayContaining([first.channel, second.channel]),
        "#d": expect.arrayContaining([first.id, second.id]),
        consistency: "strong",
      }),
    ],
    expect.objectContaining({ priority: "background" }),
  );
});

it("drops access lost between the finite read and follower attachment", async () => {
  const f = await fixture(true);
  expect(f.result.current.collection.docs.map((doc) => doc.id)).toEqual([
    f.mine.id,
  ]);
  expect(f.liveChannels()).not.toContain(f.shared.channel);
});

it("follows unopened catalogue heads, retains tombstones for the Trash filter, and releases routes", async () => {
  const f = await fixture();
  expect(f.liveChannels()).toEqual(
    expect.arrayContaining([f.mine.channel, f.shared.channel]),
  );
  const change = await f.edit(f.sam, f.shared, {
    title: "Updated source",
    markdown: "New body",
  });
  await act(async () => f.deliver(eventDto(change)));
  await waitFor(() =>
    expect(f.result.current.collection.docs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "Updated source",
          markdown: "New body",
        }),
      ]),
    ),
  );
  const current = await f.workspace.open(f.shared);
  const deleted = await f
    .client(f.sam)
    .publish(
      docTemplate(current, { title: "", markdown: "" }, current, "delete"),
    );
  await act(async () => f.deliver(eventDto(deleted)));
  await waitFor(() =>
    expect(
      f.result.current.collection.docs.find((doc) => doc.id === f.shared.id)
        ?.deleted,
    ).toBe(true),
  );
  const read = vi
    .spyOn(f.workspace, "reconcile")
    .mockRejectedValueOnce(new Error("Read unavailable"));
  // A failed fresh access read cannot retain the old cached title/body.
  await act(async () => f.roster(true, 2_000_000_002));
  await waitFor(() => expect(f.result.current.collection.docs).toHaveLength(1));
  read.mockRestore();
  await act(async () => f.result.current.load());
  expect(f.result.current.collection.docs).toHaveLength(2);
  f.unmount();
  expect(f.liveChannels()).not.toContain(f.mine.channel);
  expect(f.liveChannels()).not.toContain(f.shared.channel);
});

it.each([false, true])(
  "evicts revoked content and rejects an older in-flight list (more=%s)",
  async (more) => {
    const f = await fixture();
    const stale = f.result.current.collection;
    const pending = gate();
    let signal: AbortSignal | undefined;
    vi.spyOn(f.workspace, "list").mockImplementationOnce(
      async (_cursor, caller) => {
        signal = caller;
        await pending.promise;
        return stale;
      },
    );
    let loading!: Promise<void>;
    act(() => {
      loading = f.result.current.load(more);
    });
    act(() => f.result.current.remove([crypto.randomUUID()]));
    expect(signal?.aborted).toBe(false);
    try {
      delete f.storage.roles[f.viewer.pubkey];
      await act(async () => f.roster(false));
      await waitFor(() =>
        expect(f.result.current.collection.docs.map((doc) => doc.id)).toEqual([
          f.mine.id,
        ]),
      );
      expect(signal?.aborted).toBe(true);
      act(() => f.result.current.changed(f.shared));
    } finally {
      await act(async () => {
        pending.release();
        await loading;
      });
    }
    expect(f.result.current.collection.docs.map((doc) => doc.id)).toEqual([
      f.mine.id,
    ]);
    expect(f.result.current.loading).toBe(false);
    expect(f.liveChannels()).not.toContain(f.shared.channel);
  },
);

it("discards a changed head whose fresh read finishes after revocation", async () => {
  const f = await fixture();
  const pending = gate();
  const read = vi
    .spyOn(f.workspace, "reconcile")
    .mockImplementationOnce(async () => {
      await pending.promise;
      return [f.shared];
    });
  const event = await f.edit(f.sam, f.shared, {
    title: "New head",
    markdown: "Private",
  });
  await act(async () => f.deliver(eventDto(event)));
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  const extra = f.seed("Next page", "Keep too");
  vi.spyOn(f.workspace, "list").mockResolvedValueOnce({
    docs: [extra],
    more: false,
  });
  await act(async () => f.result.current.load(true));
  expect(read.mock.calls[0]?.[1]?.aborted).toBe(false);
  try {
    delete f.storage.roles[f.viewer.pubkey];
    await act(async () => f.roster(false));
    await waitFor(() =>
      expect(f.result.current.collection.docs).toHaveLength(2),
    );
    // The shared batch may still serve other readable docs when this one is revoked.
  } finally {
    await act(async () => {
      pending.release();
      await read.mock.results[0]?.value;
    });
  }
  expect(f.result.current.collection.docs.map((doc) => doc.id)).toEqual([
    f.mine.id,
    extra.id,
  ]);
});

it("keeps checked body matches visible and searches only new cards when Browse reopens", async () => {
  const requested: string[][] = [];
  const f = await workspaceFixture(
    { artifactReadMode: "compact" },
    (session) => ({
      ...session,
      artifactSummaries: (filter, signal, priority) => {
        if (filter.bodyContains)
          requested.push([...(filter.query["#d"] ?? [])]);
        if (!session.artifactSummaries)
          throw new Error("Missing fixture summaries");
        return session.artifactSummaries(filter, signal, priority);
      },
    }),
  );
  const first = f.seed("Plan", "Bring a radio");
  const second = f.seed("Checklist", "Pack the radio");
  const { docs } = await f.workspace.list();
  vi.useFakeTimers();
  try {
    const a = docs.filter((doc) => doc.id === first.id);
    const view = renderHook(
      ({ entries, browsing }) =>
        useDocBodyMatches(f.workspace, entries, "radio", browsing),
      { initialProps: { entries: a, browsing: true } },
    );
    await advance(201);
    expect(view.result.current.keys).toEqual(new Set([docKey(first)]));
    view.rerender({ entries: docs, browsing: false });
    await advance(201);
    expect(requested).toEqual([[first.id]]);
    view.rerender({ entries: docs, browsing: true });
    expect(view.result.current.keys).toEqual(new Set([docKey(first)]));
    await advance(201);
    expect(requested).toEqual([[first.id], [second.id]]);
    expect(view.result.current.keys).toEqual(
      new Set([docKey(first), docKey(second)]),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("resumes body search after the collection changes without publishing partial results", async () => {
  const f = await workspaceFixture({ artifactReadMode: "compact" });
  f.seed("Checklist", "Bring a radio");
  const {
    docs: [card],
  } = await f.workspace.list();
  if (!card) throw new Error("Missing fixture card");
  const entries = Array.from({ length: DOC_PAGE + 1 }, (_, index) => ({
    ...card,
    id: String(index),
    revision: String(index),
  }));
  const interruptedBatch = gate();
  const matchBodies = vi
    .fn<NonNullable<typeof f.workspace.matchBodies>>()
    .mockImplementation(async (batch) =>
      entries.filter((doc) => batch.some((address) => address.id === doc.id)),
    )
    .mockImplementationOnce(async () => entries.slice(0, DOC_PAGE))
    .mockImplementationOnce(async () => {
      await interruptedBatch.promise;
      return entries.slice(DOC_PAGE);
    });
  const workspace = { ...f.workspace, matchBodies };
  vi.useFakeTimers();
  try {
    const view = renderHook(
      ({ docs }) => useDocBodyMatches(workspace, docs, "radio", true),
      { initialProps: { docs: entries } },
    );
    await advance(201);
    expect(matchBodies).toHaveBeenCalledTimes(2);
    expect(view.result.current.keys.size).toBe(0);
    expect(view.result.current.loading).toBe(true);

    view.rerender({ docs: entries.slice(0, DOC_PAGE) });
    expect(view.result.current.keys.size).toBe(DOC_PAGE);
    expect(view.result.current.loading).toBe(false);
    await advance(201);
    expect(matchBodies).toHaveBeenCalledTimes(2);
  } finally {
    interruptedBatch.release();
    vi.useRealTimers();
  }
});

it("keeps completed Trash title batches when a live update restarts the read", async () => {
  const f = await workspaceFixture();
  for (let index = 0; index <= DOC_BODY_PAGE; index++) {
    const doc = f.seed(`Retained title ${index}`, "Original body");
    await f
      .client(f.viewer)
      .publish(
        docTemplate(doc, { title: doc.title, markdown: "" }, doc, "delete"),
      );
  }
  const { docs } = await f.workspace.list();
  expect(docs).toHaveLength(DOC_BODY_PAGE + 1);

  const paused = gate();
  const read = vi
    .fn<typeof f.workspace.read>()
    .mockImplementation(f.workspace.read)
    .mockImplementationOnce(f.workspace.read)
    .mockImplementationOnce(async (filters, signal) => {
      await paused.promise;
      return f.workspace.read(filters, signal);
    });
  const workspace = { ...f.workspace, read };
  const view = renderHook(
    ({ entries }) => useTrashTitles(workspace, entries, true),
    { initialProps: { entries: docs } },
  );
  try {
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(view.result.current.loading).toBe(true);
    expect(view.result.current.titles.size).toBe(0);

    view.rerender({ entries: docs.slice(0, DOC_BODY_PAGE) });
    await waitFor(() => expect(view.result.current.loading).toBe(false));
    expect(view.result.current.titles.size).toBe(DOC_BODY_PAGE);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    paused.release();
  }
});
