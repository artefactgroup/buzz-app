// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ReadError } from "../../features/relay/errors";
import { eventDto } from "../../features/relay/events";
import { DOC_KIND, DOC_TYPE, type Doc } from "./model";
import { advance, gate, render, workspaceFixture } from "./ui-testing";
import { WorkingDocsCommunity } from "./WorkingDocsPage";

it("shows direct shares before newer community shares in Shared", async () => {
  const f = await workspaceFixture();
  f.seed("My doc", "Mine");
  const ownCommunity = f.seed("My community doc", "Mine and public");
  const direct = f.seed("Direct doc", "Body");
  const community = f.seed("Community doc", "Body");
  const directChannel = f.channels.get(direct.channel);
  const communityChannel = f.channels.get(community.channel);
  const ownCommunityChannel = f.channels.get(ownCommunity.channel);
  if (!directChannel || !communityChannel || !ownCommunityChannel)
    throw new Error("Missing fixture channels");
  Object.assign(ownCommunityChannel, {
    visibility: "public",
    joinRole: "guest",
  });
  Object.assign(directChannel, {
    creator: f.sam.pubkey,
    roles: { [f.sam.pubkey]: "owner", [f.viewer.pubkey]: "guest" },
    visibility: "public",
    joinRole: "guest",
  });
  Object.assign(communityChannel, {
    creator: f.sam.pubkey,
    roles: { [f.sam.pubkey]: "owner" },
    visibility: "public",
    joinRole: "guest",
  });
  render(<WorkingDocsCommunity workspace={f.workspace} />);

  expect(await screen.findByRole("link", { name: "My doc" })).toBeVisible();
  expect(screen.getByRole("link", { name: ownCommunity.title })).toBeVisible();
  expect(
    screen.queryByRole("link", { name: "Direct doc" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("link", { name: "Community doc" }),
  ).not.toBeInTheDocument();
  const filter = screen.getByRole("button", { name: "Shared" });
  fireEvent.click(filter);

  expect(
    screen.queryByRole("link", { name: "My doc" }),
  ).not.toBeInTheDocument();
  const lists = screen
    .getAllByRole("list")
    .filter((list) => !list.closest("nav"));
  const first = screen.getByRole("list", { name: "Shared directly with you" });
  const second = screen.getByRole("list", {
    name: "Shared with the community",
  });
  expect(lists).toEqual([first, second]);
  expect(within(first).getByRole("link", { name: "Direct doc" })).toBeVisible();
  expect(
    within(second).getByRole("link", { name: "Community doc" }),
  ).toBeVisible();
  expect(
    within(second).getByRole("link", { name: ownCommunity.title }),
  ).toBeVisible();
  expect(screen.getAllByRole("link", { name: "Direct doc" })).toHaveLength(1);

  fireEvent.click(screen.getByRole("button", { name: "Docs" }));
  expect(screen.getByRole("link", { name: "My doc" })).toBeVisible();
});

it("shows text from GFM tables, tasks, and strikethrough with spoilers redacted", async () => {
  const f = await workspaceFixture();
  f.seed(
    "Research plan",
    [
      "| Owner | Status |",
      "| --- | --- |",
      "| Ana | **Done**! |",
      "",
      "- [ ] Ship ~~v1~~ v2",
      "- [x] Test ~~old **version**~~",
      "",
      "The answer is ||[Rosebud](https://example.test)||.",
    ].join("\n"),
  );
  render(<WorkingDocsCommunity workspace={f.workspace} />);

  const card = await screen.findByRole("link", { name: "Research plan" });
  expect(
    within(card).getByText(
      "Owner Status Ana Done! Ship v1 v2 Test old version The answer is [Spoiler].",
    ),
  ).toBeVisible();
  expect(card).not.toHaveTextContent("Rosebud");
});

it.each([
  [
    "strikethrough crosses a spoiler",
    "Start ||keep ~~Rosebud|| visible~~",
    "Start [Spoiler] visible~~",
  ],
  [
    "the visible excerpt ends",
    `${"😀".repeat(309)} ||Rosebud|| trailing`,
    `${"😀".repeat(309)} [Spoiler]…`,
  ],
  [
    "the source limit cuts a spoiler",
    `Start ~~||Rosebud~~ ${"do not reveal ".repeat(400)}||`,
    "Start ~~[Spoiler]",
  ],
])(
  "keeps the thumbnail spoiler hidden when %s",
  async (_, markdown, excerpt) => {
    const f = await workspaceFixture();
    f.seed("Research plan", markdown);
    render(<WorkingDocsCommunity workspace={f.workspace} />);

    const card = await screen.findByRole("link", { name: "Research plan" });
    expect(within(card).getByText(excerpt)).toBeVisible();
    expect(card).not.toHaveTextContent("Rosebud");
  },
);

it.each([false, true])(
  "keeps New doc available while loading the collection (slow: %s)",
  async (slow) => {
    const f = await workspaceFixture();
    if (!slow) f.seed("Research plan", "Body");
    const read = gate();
    const list = f.workspace.list;
    const request = vi.spyOn(f.workspace, "list");
    request.mockImplementationOnce(async (...args) => {
      await read.promise;
      return list(...args);
    });
    vi.useFakeTimers();
    render(<WorkingDocsCommunity workspace={f.workspace} />);
    const create = screen.getByRole("button", { name: "New doc" });
    const region = screen
      .getByRole("list", { name: "Docs" })
      .closest('[aria-busy="true"]');
    const docs = within(screen.getByRole("list", { name: "Docs" }));
    const gridItems = () => docs.queryAllByRole("listitem", { hidden: true });
    try {
      expect(request).toHaveBeenCalledOnce();
      expect(region).not.toBeNull();
      expect(create).toBeEnabled();
      await act(() => create.focus());
      await advance(999);
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(gridItems()).toHaveLength(0);
      if (slow) {
        await advance(1);
        expect(screen.getByRole("status")).toHaveTextContent("Loading docs…");
        expect(gridItems()).toHaveLength(3);
      }
    } finally {
      await act(async () => {
        read.release();
        await request.mock.results[0]?.value;
      });
    }
    expect(region).toHaveAttribute("aria-busy", "false");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(create).toHaveFocus();
    if (slow) {
      expect(gridItems()).toHaveLength(0);
      fireEvent.click(create);
      await advance(32);
      expect(screen.getByRole("textbox", { name: "Title" })).toHaveFocus();
    } else {
      expect(screen.getByRole("link", { name: "Research plan" })).toBeVisible();
      expect(gridItems()).toHaveLength(1);
    }
  },
);

it("keeps the empty Trash visible while another page loads", async () => {
  const f = await workspaceFixture();
  const read = gate();
  const list = f.workspace.list;
  const request = vi
    .spyOn(f.workspace, "list")
    .mockImplementationOnce(async (...args) => ({
      ...(await list(...args)),
      more: true,
    }))
    .mockImplementationOnce(async (...args) => {
      await read.promise;
      return list(...args);
    });
  render(<WorkingDocsCommunity workspace={f.workspace} />);
  const more = await screen.findByRole("button", { name: "Load more docs" });
  fireEvent.click(screen.getByRole("button", { name: "Trash" }));
  const empty = await screen.findByText("Trash is empty");
  vi.useFakeTimers();
  try {
    fireEvent.click(more);
    expect(empty).toBeVisible();
    await advance(1000);
    expect(empty).toBeVisible();
  } finally {
    await act(async () => {
      read.release();
      await request.mock.results.at(-1)?.value;
    });
  }
  expect(empty).toBeVisible();
});

it("recovers from a cancelled read and offers an inline retry after a failure", async () => {
  const f = await workspaceFixture();
  f.seed("Research plan", "Body");
  const request = vi
    .spyOn(f.workspace, "list")
    .mockRejectedValueOnce(
      new DOMException("Relay read cancelled", "AbortError"),
    )
    .mockRejectedValueOnce(new Error("Relay unavailable"));
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.useFakeTimers();
  render(<WorkingDocsCommunity workspace={f.workspace} />);

  await advance(499);
  expect(request).toHaveBeenCalledOnce();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await advance(1);
  expect(request).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("alert")).toHaveTextContent("Relay unavailable");
  expect(screen.getByRole("button", { name: "New doc" })).toBeEnabled();

  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await act(async () => {
    await request.mock.results.at(-1)?.value;
  });
  expect(request).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Research plan" })).toBeVisible();
});

it("quietly offers refresh when a live doc update cannot be read", async () => {
  const f = await workspaceFixture({ live: true });
  const doc = f.seed("Research plan", "Original body");
  render(<WorkingDocsCommunity workspace={f.workspace} />);
  await screen.findByRole("link", { name: "Research plan" });
  const refresh = () => screen.queryByRole("button", { name: "Refresh docs" });
  expect(refresh()).toBeNull();
  const update = await f.edit(f.carl, doc, {
    title: "Revised plan",
    markdown: "Updated body",
  });
  vi.spyOn(f.workspace, "reconcile").mockRejectedValueOnce(
    new ReadError("unavailable", "Relay read failed (503)", 503),
  );
  await act(async () => f.deliver(eventDto(update)));
  expect(screen.getByRole("link", { name: "Research plan" })).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  const load = vi
    .spyOn(f.workspace, "list")
    .mockRejectedValueOnce(
      new ReadError("unavailable", "Relay read failed (503)", 503),
    );
  fireEvent.click(await screen.findByRole("button", { name: "Refresh docs" }));
  await act(async () => {
    await Promise.allSettled([load.mock.results.at(-1)?.value]);
  });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("link", { name: "Research plan" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Refresh docs" }));
  await screen.findByRole("link", { name: "Revised plan" });
  expect(refresh()).toBeNull();
});

it("shows editor attribution and searches direct shares from the index", async () => {
  const f = await workspaceFixture();
  const mine = f.seed("My plan", "Updated by my agent");
  await f.edit(f.carl, mine, { title: mine.title, markdown: mine.markdown });
  const agent = f.seed("Agent outline", "Updated by a human");
  const other = f.seed("Research plan", "A shared document");
  const privateDoc = f.seed("Private plan", "Private content");
  const agentStorage = f.channels.get(agent.channel);
  const sharedStorage = f.channels.get(other.channel);
  const privateStorage = f.channels.get(privateDoc.channel);
  if (!agentStorage || !sharedStorage || !privateStorage)
    throw new Error("Missing fixture storage");
  agentStorage.creator = f.carl.pubkey;
  sharedStorage.creator = f.sam.pubkey;
  sharedStorage.roles = { [f.sam.pubkey]: "owner", [f.viewer.pubkey]: "guest" };
  privateStorage.creator = f.carl.pubkey;
  privateStorage.roles = { [f.carl.pubkey]: "owner" };

  render(<WorkingDocsCommunity workspace={f.workspace} />);
  const list = within(await screen.findByRole("list", { name: "Docs" }));
  await within(await list.findByRole("link", { name: mine.title })).findByTitle(
    "Last edited by Carl",
  );
  expect(list.getByRole("link", { name: agent.title })).toBeVisible();
  expect(list.queryByRole("link", { name: other.title })).toBeNull();
  expect(list.queryByRole("link", { name: privateDoc.title })).toBeNull();

  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "plan" },
  });
  const ownResults = within(
    await screen.findByRole("list", { name: "Your docs" }),
  );
  const sharedResults = within(
    screen.getByRole("list", { name: "Shared directly with you" }),
  );
  expect(screen.getByRole("button", { name: "New doc" })).toBeEnabled();
  expect(ownResults.getByRole("link", { name: mine.title })).toBeVisible();
  expect(sharedResults.getByRole("link", { name: other.title })).toBeVisible();
  expect(screen.queryByRole("link", { name: agent.title })).toBeNull();

  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Shared" }));
  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "plan" },
  });
  fireEvent.click(screen.getByRole("link", { name: other.title }));
  const article = await screen.findByRole("article", { name: other.title });
  const mode = await within(article).findByRole("combobox", {
    name: "Doc mode",
  });
  expect(mode).toBeDisabled();
  expect(mode).toHaveTextContent("Viewing");
  fireEvent.click(screen.getByRole("button", { name: "Shared" }));
  expect(screen.getByRole("searchbox")).toHaveValue("plan");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Docs" }));
  expect(screen.getByRole("button", { name: "New doc" })).toBeEnabled();
});

it("uses compact reads to browse and find body text, then reads the selected Doc", async () => {
  const docs: Doc[] = [];
  const fullReads: string[][] = [];
  const sharedSearchReads: string[] = [];
  const bodySearchStarted = gate();
  const releaseBodySearch = gate();
  const f = await workspaceFixture(undefined, (session) => ({
    ...session,
    snapshotRead: async (filters, options) => {
      if (!session.snapshotRead) throw new Error("Missing fixture reader");
      for (const filter of filters)
        if (filter.kinds?.includes(DOC_KIND))
          fullReads.push([...(filter["#d"] ?? [])]);
      return session.snapshotRead(filters, options);
    },
    artifactSummaries: async ({ query, bodyContains }) => {
      if (bodyContains === "meeting")
        sharedSearchReads.push(...(query["#d"] ?? []));
      if (bodyContains !== undefined) {
        bodySearchStarted.release();
        await releaseBodySearch.promise;
      }
      return docs
        .filter(
          (doc) =>
            query["#d"]?.includes(doc.id) &&
            (bodyContains === undefined || doc.markdown.includes(bodyContains)),
        )
        .map((doc) => ({
          artifactId: doc.id,
          channelId: doc.channel,
          artifactType: DOC_TYPE,
          revision: bodyContains === undefined ? doc.revision : "f".repeat(64),
          editor: doc.event.pubkey,
          createdAt: doc.event.created_at,
          title: doc.title,
          deleted: false,
          preview: null,
          previousRevision: null,
        }));
    },
  }));
  const selected = f.seed("Research plan", "The meeting starts at midnight.");
  const storage = f.channels.get(selected.channel);
  if (!storage) throw new Error("Missing fixture storage");
  storage.roles = { [f.sam.pubkey]: "owner", [f.viewer.pubkey]: "guest" };
  const titleMatch = f.seed("Midnight agenda", "Notes from the meeting.");
  const ownCommunityChannel = f.channels.get(titleMatch.channel);
  if (!ownCommunityChannel) throw new Error("Missing fixture storage");
  Object.assign(ownCommunityChannel, {
    visibility: "public",
    joinRole: "guest",
  });
  docs.push(
    selected,
    titleMatch,
    f.seed("Project outline", "An unrelated document."),
  );
  render(<WorkingDocsCommunity workspace={f.workspace} />);

  expect(
    await screen.findByRole("link", { name: "Project outline" }),
  ).toBeVisible();
  expect(screen.queryByRole("link", { name: selected.title })).toBeNull();
  expect(fullReads).toEqual([]);
  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "midnight" },
  });
  await bodySearchStarted.promise;
  expect(screen.getByText("Searching docs…")).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Clear search docs" }),
  ).toBeEnabled();
  expect(screen.getByRole("link", { name: "Project outline" })).toBeVisible();
  expect(screen.queryByRole("list", { name: "Your docs" })).toBeNull();
  releaseBodySearch.release();
  const match = await screen.findByRole("link", { name: selected.title });
  expect(screen.queryByText("Searching docs…")).toBeNull();
  expect(screen.queryByRole("link", { name: "Project outline" })).toBeNull();
  const ownResults = screen.getByRole("list", { name: "Your docs" });
  expect(
    within(ownResults).getByRole("link", { name: titleMatch.title }),
  ).toBeVisible();
  expect(screen.getAllByRole("link", { name: titleMatch.title })).toHaveLength(
    1,
  );
  expect(fullReads).toEqual([]);

  fireEvent.click(match);
  expect(
    await screen.findByRole("region", { name: "Doc contents" }),
  ).toHaveTextContent(selected.markdown);
  expect(fullReads).toEqual([[selected.id]]);

  fireEvent.click(screen.getByRole("button", { name: "Docs" }));
  fireEvent.click(screen.getByRole("button", { name: "Clear search docs" }));
  fireEvent.click(await screen.findByRole("button", { name: "Shared" }));
  fireEvent.change(
    screen.getByRole("searchbox", { name: "Search shared docs" }),
    {
      target: { value: "meeting" },
    },
  );
  await waitFor(() =>
    expect([...sharedSearchReads].sort()).toEqual(
      [selected.id, titleMatch.id].sort(),
    ),
  );
  expect(
    await screen.findByRole("link", { name: selected.title }),
  ).toBeVisible();
  const communityResults = screen.getByRole("list", {
    name: "Shared with the community",
  });
  expect(
    within(communityResults).getByRole("link", { name: titleMatch.title }),
  ).toBeVisible();
});

it("remembers list view and restores previews when switched back to grid", async () => {
  const f = await workspaceFixture();
  f.seed("Research plan", "Summary of findings");
  const page = <WorkingDocsCommunity workspace={f.workspace} />;
  const first = render(page);
  const doc = () => screen.findByRole("link", { name: "Research plan" });
  const href = (await doc()).getAttribute("href");
  fireEvent.click(screen.getByRole("tab", { name: "List view" }));
  expect(await doc()).toHaveAttribute("href", href);
  expect(screen.queryByText("Summary of findings")).toBeNull();
  first.unmount();
  render(page);
  await doc();
  expect(
    screen.getByRole("tab", { name: "List view", selected: true }),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("tab", { name: "Grid view" }));
  expect(within(await doc()).getByText("Summary of findings")).toBeVisible();
});
