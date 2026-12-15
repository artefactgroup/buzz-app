// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { localAgentsFixture } from "../../features/agents/local-testing";
import { AgentsContext } from "../../features/agents/react";
import type { Agents } from "../../features/agents/service";
import type { RelaySession } from "../../features/relay/session";
import { MentionPicker } from "./MentionPicker";
import { MentionCompletion } from "./MentionCompletion";
import { useChannelLabels } from "../channels/useChannelLabels";
import { ComposerCompletions } from "../../features/conversation/ComposerCompletions";
import type {
  ComposerCompletion,
  ComposerObservation,
} from "../../features/conversation/contracts";
import type { CompletionEditor } from "../../features/conversation/useCompletionEditor";
import type { ComposerInputElement } from "../../features/messages/composer-dom";
import type { Contribution } from "../../plugins/contributions";
import { bundledContribution } from "../../plugins/provenance";
import { mentionQuery } from "./mention-query";
import { createAgentChoices } from "../../features/agents/choices";
import { createAgentLibrary } from "../../features/agents/library";
import type { CompletionResult } from "../../features/conversation/contracts";
import { bindNames } from "../../features/identity-names/service";
import { createAgentDirectory } from "../../features/identity-names/testing";
import type { LocalAgentsSnapshot } from "../../features/agents/local";
import {
  followupDraft,
  type MentionRecipient,
} from "../../features/messages/mention-draft";
import { createMessages } from "../../features/relay/messages";
import type { Outbox } from "../../features/relay/outbox";
import { MessageMarkdown } from "../../features/messages/MessageMarkdown";
import { profileTarget } from "../../features/profiles/target";
import { npubEncode } from "nostr-tools/nip19";
import { fetchMentionDirectoryPage } from "./useMentionDirectory";
import { SEARCH_DEBOUNCE_MS } from "../../shared/search-debounce";
import {
  resolveSpaceMention,
  type SpaceMentionResolution,
} from "./resolve-space-mention";
import { MENTION_RESOLVE_TIMEOUT_MS } from "../../features/conversation/completion";
import { DraftMentionRoster } from "../../features/messages/draft-mention-roster";
import {
  mentionAdmission,
  reserveSoloMentions,
} from "../../features/messages/mention-admission";
import { createProfileDirectory } from "../../features/relay/profile-directory";
import type { RelayEvent } from "../../features/relay/events";
import {
  PROFILE_CACHE_BASE,
  PROFILE_CACHE_MAX,
} from "../../features/relay/budget";
import {
  keypair,
  profile,
  unsignedProfiles,
} from "../../features/relay/testing";
import { MENTION_END_KEYS } from "../../features/messages/mention-draft";
import { useMentionChoices } from "./use-mention-choices";
import { withTeams } from "./mention-ranking";
// jsdom lacks scrollIntoView; the search highlight keeps its row in view.
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});
// A person row's accessible name is its label then its detail line (no key).
// The lines are separate elements, so the gap between them may be empty.
const rowName = (label: string, detail = "") => {
  const escapeText = (text: string) =>
    text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Agent rows also announce "Agent" after the name.
  return new RegExp(
    `^${escapeText(label)}(?:\\s*Agent)?\\s*${escapeText(detail)}$`,
  );
};
// Which of these labelled rows are shown, in the order they appear.
const rowsInOrder = (labels: readonly string[]) =>
  labels
    .flatMap((label) =>
      screen
        .queryAllByRole("button", { name: rowName(label) })
        .map((button) => ({ button, label })),
    )
    .sort((a, b) =>
      a.button.compareDocumentPosition(b.button) &
      Node.DOCUMENT_POSITION_FOLLOWING
        ? -1
        : 1,
    )
    .map(({ label }) => label);
function setup(parent: boolean | null = true, archived = false) {
  const key = "b".repeat(64),
    member = "a".repeat(64);
  const library = createAgentLibrary(async () => ({
    definitions: [],
    identities: [{ pubkey: key, name: "Outside agent" }],
  }));
  const list = {
    status: "ready",
    channels:
      parent === null
        ? []
        : [
            {
              id: "parent",
              channelType: parent ? "stream" : "solo",
              members: [member],
              archived,
            },
          ],
  };
  const profiles = new Map([[member, { name: "Member" }]]);
  const listeners = new Set<() => void>();
  let archiveSnapshot: ReturnType<RelaySession["archives"]["snapshot"]> = {
    status: "ready",
    archived: [],
  };
  const setArchived = (archived: string[]) => {
    archiveSnapshot = { status: "ready", archived };
    for (const listener of listeners) listener();
  };
  const session = {
    unread: undefined,
    directMessages: {
      people: vi.fn(async () => ({ people: [], hasMore: false })),
    },
    archives: {
      snapshot: () => archiveSnapshot,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      ensure: async () => {},
      refresh: async () => {},
      state: (pubkey: string) =>
        archiveSnapshot.status !== "ready"
          ? ("unknown" as const)
          : archiveSnapshot.archived.includes(pubkey)
            ? ("archived" as const)
            : ("not-archived" as const),
    },
    channels: {
      list: () => list,
      subscribeList: () => () => {},
      ensureList: () => {},
    },
    profiles: {
      snapshot: () => profiles,
      subscribe: () => () => {},
      ensure: async () => {},
    },
    names: {
      subscribe: () => () => {},
      snapshot: () => 0,
      resolve: (_key: string, fallback: string) => fallback,
      scope: () => () => undefined,
    },
    agentLibrary: library.queries,
    agentChoices: createAgentChoices({
      scope: "test",
      library: library.queries,
      signal: new AbortController().signal,
    }),
    media: () => undefined,
  } as unknown as RelaySession;
  return { session, library, key, member, profiles, setArchived };
}
it("uses the same alphabetical and prefix ordering for typed and button mentions", async () => {
  const test = setup();
  const keys = ["c", "d", "e"].map((key) => key.repeat(64));
  const names = ["Zoe", "Adam Avery", "Avery"];
  const profiles = new Map(
    keys.map((key, index) => [key, { name: names[index] ?? key }]),
  );
  const list: ReturnType<RelaySession["channels"]["list"]> = {
    status: "ready",
    channels: [
      { id: "parent", name: "Parent", channelType: "stream", members: keys },
    ],
  };
  const session = {
    ...test.session,
    channels: { ...test.session.channels, list: () => list },
    profiles: { ...test.session.profiles, snapshot: () => profiles },
  } satisfies RelaySession;
  const publish = vi.fn();
  const props = {
    session,
    scope: "test",
    channelId: "parent",
    observation: { revision: 1, text: "@", start: 1, end: 1 },
    query: { start: 0, end: 1, query: "" },
    publish,
  };
  const view = render(<MentionCompletion {...props} />);
  const completionNames = () =>
    (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items.map(
      (item) => item.label,
    );
  await waitFor(() =>
    expect(completionNames()).toEqual(["Adam Avery", "Avery", "Zoe"]),
  );
  view.rerender(
    <MentionCompletion
      {...props}
      query={{ start: 0, end: 6, query: "avery" }}
    />,
  );
  await waitFor(() =>
    expect(completionNames()).toEqual(["Avery", "Adam Avery"]),
  );
  view.unmount();
  render(
    <MentionPicker
      session={session}
      scope="test"
      channelId="parent"
      disabled={false}
      select={() => true}
    />,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Mention a member" }));
  const pickerNames = () => rowsInOrder(names);
  expect(pickerNames()).toEqual(["Adam Avery", "Avery", "Zoe"]);
  await user.type(screen.getByRole("searchbox"), "avery");
  expect(pickerNames()).toEqual(["Avery", "Adam Avery"]);
  test.library.dispose();
});
it("offers outside agents in the Solo chat mention picker while ordinary channel pickers keep their roster", async () => {
  const test = setup(),
    user = userEvent.setup(),
    select = vi.fn(() => true);
  const view = render(
    <MentionPicker
      scope="scope"
      session={test.session}
      channelId="parent"
      disabled={false}
      select={select}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Mention a member" }));
  expect(
    screen.queryByRole("button", { name: /^Outside agent/ }),
  ).not.toBeInTheDocument();
  view.rerender(
    <MentionPicker
      scope="scope"
      session={test.session}
      channelId="parent"
      disabled={false}
      inviteAgents
      select={select}
    />,
  );
  await user.click(await outsideRow());
  expect(select).toHaveBeenCalledWith({
    pubkey: test.key,
    name: "Outside agent",
    agent: true,
  });
  view.unmount();
  test.library.dispose();
});
it("draws people outside the channel as people in the mention picker", async () => {
  const test = setup();
  const session = {
    ...test.session,
    directMessages: {
      people: vi.fn(async () => ({
        people: [{ pubkey: "c".repeat(64), name: "Outside person" }],
        hasMore: false,
      })),
    },
  } as unknown as RelaySession;
  render(
    <MentionPicker
      scope="test"
      session={session}
      channelId="parent"
      disabled={false}
      select={() => true}
    />,
  );
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Mention a member" }));
  const row = await screen.findByRole("button", {
    name: /^Outside person\s*Not in channel/,
  });
  expect(row.querySelector("[data-shape]")).toHaveAttribute(
    "data-shape",
    "circle",
  );
  test.library.dispose();
});
it("marks agents, not people, in both mention menus", async () => {
  const test = setup();
  const publish = vi.fn();
  const view = render(
    <MentionCompletion
      session={test.session}
      scope="test"
      channelId="parent"
      inviteAgents
      observation={{ revision: 1, text: "@", start: 1, end: 1 }}
      query={{ start: 0, end: 1, query: "" }}
      publish={publish}
    />,
  );
  await waitFor(() =>
    expect(
      (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items.map(
        ({ label, agent }) => [label, agent],
      ),
    ).toEqual([
      ["Member", false],
      ["Outside agent", true],
    ]),
  );
  view.unmount();
  render(
    <MentionPicker
      scope="test"
      session={test.session}
      channelId="parent"
      disabled={false}
      inviteAgents
      select={() => true}
    />,
  );
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Mention a member" }));
  expect(
    await screen.findByRole("button", {
      name: /^Outside agent\s*Agent\s*Adds to channel when you send$/,
    }),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: /^Member$/ })).toBeVisible();
  test.library.dispose();
});
it.each(["completion", "picker"] as const)(
  "updates remote %s cues from the shared inventory without changing recipients",
  async (surface) => {
    const test = setup();
    const lifetime = new AbortController();
    const owner = "f".repeat(64);
    const relayUrl = "https://relay.example";
    const remote = {
      pubkey: "c".repeat(64),
      name: "Cloud agent",
      owner,
      relayUrl,
      runtime: "block.builderlab/builderlab",
    };
    const local = { ...remote, pubkey: "d".repeat(64), name: "Device agent" };
    const channel = test.session.channels.list().channels[0];
    if (!channel) throw new Error("Missing fixture channel");
    Object.assign(channel, {
      members: [test.member, remote.pubkey],
    });
    const native = localAgentsFixture([local]);
    native.set({ hosted: [remote] });
    const agentChoices = createAgentChoices({
      scope: `${relayUrl}:${owner}`,
      library: test.library.queries,
      native,
      signal: lifetime.signal,
    });
    const publish = vi.fn();
    const select = vi.fn(() => true);
    const session = { ...test.session, agentChoices };
    const view = render(
      surface === "completion" ? (
        <MentionCompletion
          session={session}
          scope="test"
          channelId="parent"
          inviteAgents
          observation={{ revision: 1, text: "@", start: 1, end: 1 }}
          query={{ start: 0, end: 1, query: "" }}
          publish={publish}
        />
      ) : (
        <MentionPicker
          session={session}
          scope="test"
          channelId="parent"
          inviteAgents
          disabled={false}
          select={select}
        />
      ),
    );
    const item = (key: string) =>
      (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items.find(
        (row) => row.id === key,
      );
    try {
      if (surface === "picker")
        await userEvent
          .setup()
          .click(screen.getByRole("button", { name: "Mention a member" }));
      if (surface === "completion") {
        await waitFor(() => expect(item(remote.pubkey)?.detail).toBe("Remote"));
        expect(item(remote.pubkey)?.edit).toEqual({
          mention: { pubkey: remote.pubkey, name: remote.name, agent: true },
        });
        expect(item(local.pubkey)?.detail).toBe("Adds to channel");
        await waitFor(() =>
          expect(item(test.key)?.detail).toBe("Adds to channel"),
        );
      } else {
        expect(
          await screen.findByRole("button", {
            name: rowName(remote.name, "Remote"),
          }),
        ).toBeVisible();
        expect(
          screen.getByRole("button", {
            name: rowName(local.name, "Adds to channel when you send"),
          }),
        ).toBeVisible();
        expect(
          await screen.findByRole("button", {
            name: rowName("Outside agent", "Adds to channel when you send"),
          }),
        ).toBeVisible();
      }
      act(() =>
        native.set({ hosted: [{ ...remote, runtime: "other/provider" }] }),
      );
      if (surface === "completion")
        await waitFor(() => expect(item(remote.pubkey)?.detail).toBe("Remote"));
      else {
        await userEvent.setup().click(
          await screen.findByRole("button", {
            name: rowName(remote.name, "Remote"),
          }),
        );
        expect(select).toHaveBeenCalledWith({
          pubkey: remote.pubkey,
          name: remote.name,
          agent: true,
        });
      }
    } finally {
      view.unmount();
      lifetime.abort();
      test.library.dispose();
    }
  },
);

function renderAudiencePicker(
  test: ReturnType<typeof setup>,
  recipients: readonly { pubkey: string; name: string }[],
) {
  const only = vi.fn(),
    toggle = vi.fn(),
    focusDraft = vi.fn(),
    select = vi.fn(() => true);
  const view = render(
    <MentionPicker
      scope="scope"
      session={test.session}
      channelId="parent"
      disabled={false}
      inviteAgents
      audience={{ recipients, named: false, only, toggle }}
      select={select}
      focusDraft={focusDraft}
    />,
  );
  return { view, only, toggle, focusDraft, select };
}
const outsideRow = () =>
  screen.findByRole("button", {
    name: rowName("Outside agent", "Adds to channel when you send"),
  });

it("an agents-only audience pill replaces the mention button and never inserts a mention", async () => {
  const test = setup(),
    agent = { pubkey: test.key, name: "Outside agent" };
  const { view, select } = renderAudiencePicker(test, [agent]);
  const pill = screen.getByRole("button", {
    name: "Sending to Outside agent. Change agents",
  });
  expect(screen.queryByRole("button", { name: "Mention a member" })).toBeNull();
  await userEvent.setup().click(pill);
  await outsideRow();
  expect(select).not.toHaveBeenCalled();
  view.unmount();
  test.library.dispose();
});

it("clicking an agent row in the pill menu toggles that agent and keeps the menu open", async () => {
  const test = setup(),
    user = userEvent.setup(),
    agent = { pubkey: test.key, name: "Outside agent" };
  const { view, only, toggle } = renderAudiencePicker(test, []);
  await user.click(screen.getByRole("button", { name: "Choose agent" }));
  await user.click(await outsideRow());
  expect(toggle).toHaveBeenCalledExactlyOnceWith(agent);
  expect(only).not.toHaveBeenCalled();
  expect(screen.getByRole("searchbox")).toBeInTheDocument();
  view.unmount();
  test.library.dispose();
});

it("with one agent addressed, its row shows a check and is pressed, not filled", async () => {
  const test = setup(),
    user = userEvent.setup(),
    agent = { pubkey: test.key, name: "Outside agent" };
  const { view } = renderAudiencePicker(test, [agent]);
  await user.click(
    screen.getByRole("button", {
      name: "Sending to Outside agent. Change agents",
    }),
  );
  const row = await outsideRow();
  expect(row).not.toHaveAttribute("data-selected");
  expect(row).toHaveAttribute("aria-pressed", "true");
  expect(row.querySelector("svg")).not.toBeNull();
  view.unmount();
  test.library.dispose();
});

it.each([1, 2])(
  "typed exact-name Enter chooses Al with %i agents addressed",
  async (count) => {
    const test = setup(false),
      user = userEvent.setup();
    const alexandra = { pubkey: "c".repeat(64), name: "Alexandra" },
      bob = { pubkey: "d".repeat(64), name: "Bob" },
      al = { pubkey: "e".repeat(64), name: "Al" };
    const identities = [alexandra, bob, al];
    const library = createAgentLibrary(async () => ({
      definitions: [],
      identities,
    }));
    // Load all three choices before opening: this tests ranking, not arrival order.
    await library.queries.refresh();
    const session = {
      ...test.session,
      agentLibrary: library.queries,
      agentChoices: createAgentChoices({
        scope: "exact-name",
        library: library.queries,
        signal: new AbortController().signal,
      }),
    };
    const { view, toggle } = renderAudiencePicker(
      { ...test, session },
      [alexandra, bob].slice(0, count),
    );
    try {
      await user.click(screen.getByRole("button", { name: /Change agents/ }));
      await screen.findByRole("button", {
        name: rowName("Al", "Adds to chat when you send"),
      });
      const search = screen.getByRole("searchbox");
      await user.type(search, "Al");
      // Assert the action first: wrong ordering used to remove Alexandra,
      // or hit the composer's last-agent guard when she was addressed alone.
      await user.keyboard("{Enter}");
      expect(toggle).toHaveBeenCalledExactlyOnceWith(al);
      expect(
        [...document.querySelectorAll("[data-mention-choice]")].map((row) =>
          row.getAttribute("data-mention-choice"),
        ),
      ).toEqual([al.pubkey, alexandra.pubkey]);
      expect(search).toHaveFocus();
      expect(search).toBeVisible();
    } finally {
      view.unmount();
      library.dispose();
      test.library.dispose();
    }
  },
);

it("installs addressed exact keys before the cap and keeps toggle order until reopening or searching", async () => {
  const test = setup(false),
    user = userEvent.setup();
  // More than 50 choices is intentional: sorting a capped list loses Zulu.
  const identities = Array.from({ length: 52 }, (_, i) => ({
    pubkey: (i + 16).toString(16).padStart(64, "0"),
    name: i === 51 ? "Zulu" : `Agent ${String(i).padStart(2, "0")}`,
  }));
  const library = createAgentLibrary(async () => ({
    definitions: [],
    identities,
  }));
  const list = {
    status: "ready" as const,
    channels: [
      {
        id: "parent",
        name: "Chat",
        channelType: "solo" as const,
        members: [] as string[],
      },
    ],
  };
  const session = {
    ...test.session,
    channels: {
      ...test.session.channels,
      list: () => list,
    },
    agentLibrary: library.queries,
    agentChoices: createAgentChoices({
      scope: "cap",
      library: library.queries,
      signal: new AbortController().signal,
    }),
  };
  const zulu = identities[51],
    alpha = identities[0];
  if (!zulu || !alpha) throw new Error("Missing cap fixture");
  let recipients = [zulu];
  const toggle = vi.fn((person: MentionRecipient) => {
    recipients = recipients.some((p) => p.pubkey === person.pubkey)
      ? recipients.filter((p) => p.pubkey !== person.pubkey)
      : [...recipients, person];
    view.rerender(picker());
  });
  // StrictMode runs the snapshot's render-time update twice.
  const picker = () => (
    <StrictMode>
      <MentionPicker
        session={session}
        scope="test"
        channelId="parent"
        disabled={false}
        inviteAgents
        audience={{ recipients, named: false, only: vi.fn(), toggle }}
        select={() => true}
      />
    </StrictMode>
  );
  const view = render(picker());
  const open = () =>
    user.click(
      screen.getByRole("button", { name: /Change agents|Choose agent/ }),
    );
  const labels = identities.map((p) => p.name);
  const shown = () =>
    [...document.querySelectorAll("[data-mention-choice]")].map(
      (row) =>
        identities.find(
          (p) => p.pubkey === row.getAttribute("data-mention-choice"),
        )?.name,
    );
  try {
    await open();
    const zuluRow = await screen.findByRole("button", {
      name: rowName("Zulu", "Adds to chat when you send"),
    });
    expect(shown()).toEqual(["Zulu", ...labels.slice(0, 49)]);
    expect(zuluRow).toHaveAttribute("aria-pressed", "true");
    expect(new Set(shown()).size).toBe(50);
    await user.click(
      screen.getByRole("button", {
        name: rowName(alpha.name, "Adds to chat when you send"),
      }),
    );
    zuluRow.focus();
    await user.keyboard("{Enter}");
    expect(toggle.mock.calls.map(([p]) => p.pubkey)).toEqual([
      alpha.pubkey,
      zulu.pubkey,
    ]);
    expect(zuluRow).toHaveAttribute("aria-pressed", "false");
    expect(shown()[0]).toBe("Zulu");
    expect(screen.getByRole("searchbox")).toBeVisible();
    // A search changed and cleared lists who is addressed now first.
    await user.type(screen.getByRole("searchbox"), "A");
    await user.clear(screen.getByRole("searchbox"));
    expect(shown()).toEqual(labels.slice(0, 50));
    await user.keyboard("{Escape}");
    await open();
    await screen.findByRole("button", {
      name: rowName(alpha.name, "Adds to chat when you send"),
    });
    expect(shown()).toEqual(labels.slice(0, 50));
    await user.type(screen.getByRole("searchbox"), "Zulu");
    await screen.findByRole("button", {
      name: rowName("Zulu", "Adds to chat when you send"),
    });
    expect(shown()).toEqual(["Zulu"]);
    act(() => test.setArchived([zulu.pubkey]));
    expect(
      screen.getByRole("button", { name: /^Zulu.*Archived/ }),
    ).toBeDisabled();
  } finally {
    view.unmount();
    library.dispose();
    test.library.dispose();
  }
});

it("checks only the addressed namesake and appends late choices without moving it", async () => {
  const test = setup(false),
    user = userEvent.setup();
  let identities = [
    { pubkey: "c".repeat(64), name: "Twin" },
    { pubkey: "d".repeat(64), name: "Twin" },
  ];
  const library = createAgentLibrary(async () => ({
    definitions: [],
    identities,
  }));
  const list = {
    status: "ready" as const,
    channels: [
      {
        id: "parent",
        name: "Chat",
        channelType: "solo" as const,
        members: [] as string[],
      },
    ],
  };
  const session = {
    ...test.session,
    channels: {
      ...test.session.channels,
      list: () => list,
    },
    agentLibrary: library.queries,
    agentChoices: createAgentChoices({
      scope: "twins",
      library: library.queries,
      signal: new AbortController().signal,
    }),
  };
  const addressed = identities[1];
  if (!addressed) throw new Error("Missing namesake fixture");
  const view = renderAudiencePicker({ ...test, session }, [addressed]);
  try {
    await user.click(screen.getByRole("button", { name: /Change agents/ }));
    const twins = await screen.findAllByRole("button", {
      name: /Twin.*Adds to chat when you send/,
    });
    expect(twins).toHaveLength(2);
    expect(twins.map((row) => row.getAttribute("aria-pressed"))).toEqual([
      "true",
      "false",
    ]);
    identities = [...identities, { pubkey: "e".repeat(64), name: "Aaron" }];
    await act(() => library.queries.refresh());
    await screen.findByRole("button", {
      name: rowName("Aaron", "Adds to chat when you send"),
    });
    expect(
      [...document.querySelectorAll("[data-mention-choice]")].map((row) =>
        row.getAttribute("data-mention-choice"),
      ),
    ).toEqual([addressed.pubkey, "c".repeat(64), "e".repeat(64)]);
    expect(
      screen.getAllByRole("button", {
        name: /Twin.*Adds to chat when you send/,
      })[0],
    ).toBe(twins[0]);
  } finally {
    view.view.unmount();
    library.dispose();
    test.library.dispose();
  }
});

it("closing the pill menu resumes typing in the draft, unless the click went elsewhere", async () => {
  const test = setup(),
    user = userEvent.setup();
  const { view, focusDraft } = renderAudiencePicker(test, []);
  const pill = screen.getByRole("button", { name: "Choose agent" });
  await user.click(pill);
  await outsideRow();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("searchbox")).toBeNull());
  await waitFor(() => expect(focusDraft).toHaveBeenCalledOnce());
  await user.click(pill);
  await outsideRow();
  await user.click(document.body);
  await waitFor(() => expect(screen.queryByRole("searchbox")).toBeNull());
  expect(focusDraft).toHaveBeenCalledOnce();
  view.unmount();
  test.library.dispose();
});

it("the pill changing shape while its menu is open leaves focus in the menu", async () => {
  const test = setup(),
    user = userEvent.setup(),
    focusDraft = vi.fn();
  const picker = (recipients: readonly { pubkey: string; name: string }[]) => (
    <MentionPicker
      scope="scope"
      session={test.session}
      channelId="parent"
      disabled={false}
      inviteAgents
      audience={{ recipients, named: false, only: vi.fn(), toggle: vi.fn() }}
      select={() => true}
      focusDraft={focusDraft}
    />
  );
  const agent = { pubkey: test.key, name: "Outside agent" };
  const view = render(picker([agent]));
  await user.click(
    screen.getByRole("button", {
      name: "Sending to Outside agent. Change agents",
    }),
  );
  await outsideRow();
  view.rerender(picker([agent, { pubkey: "c".repeat(64), name: "Another" }]));
  await outsideRow();
  expect(focusDraft).not.toHaveBeenCalled();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(focusDraft).toHaveBeenCalledOnce());
  view.unmount();
  test.library.dispose();
});

it("the pill menu highlights a row only while the pointer is on it", async () => {
  const test = setup(),
    user = userEvent.setup();
  const { view } = renderAudiencePicker(test, []);
  await user.click(screen.getByRole("button", { name: "Choose agent" }));
  const row = await outsideRow();
  expect(row).not.toHaveAttribute("data-highlighted");
  const move = (clientX: number) =>
    fireEvent.pointerMove(row, { pointerType: "mouse", clientX, clientY: 4 });
  move(4);
  move(6);
  expect(row).toHaveAttribute("data-highlighted");
  // Rows are the list's id plus their key; leave the list itself.
  const list = document.getElementById(row.id.replace(/-person:.*$/, ""));
  if (!list) throw new Error("Missing choice list");
  fireEvent.pointerLeave(list, { pointerType: "mouse" });
  expect(row).not.toHaveAttribute("data-highlighted");
  view.unmount();
  test.library.dispose();
});

it("an audience pill says so when the message's own mentions decide", async () => {
  const test = setup(false),
    user = userEvent.setup();
  const agent = { pubkey: test.key, name: "Outside agent" };
  const view = render(
    <MentionPicker
      scope="scope"
      session={test.session}
      channelId="parent"
      disabled={false}
      inviteAgents
      audience={{
        recipients: [agent],
        named: true,
        only: vi.fn(),
        toggle: vi.fn(),
      }}
      select={() => true}
    />,
  );
  await user.click(
    screen.getByRole("button", {
      name: "Sending to Outside agent. Change agents",
    }),
  );
  expect(
    await screen.findByText(
      "Your message tags Outside agent, so picks here add or remove tags.",
    ),
  ).toBeInTheDocument();
  view.unmount();
  test.library.dispose();
});

it("a disabled composer disables the audience pill", () => {
  const test = setup(false);
  const view = render(
    <MentionPicker
      scope="scope"
      session={test.session}
      channelId="parent"
      disabled
      inviteAgents
      audience={{
        recipients: [],
        named: false,
        only: vi.fn(),
        toggle: vi.fn(),
      }}
      select={() => true}
    />,
  );
  expect(screen.getByRole("button", { name: "Choose agent" })).toBeDisabled();
  view.unmount();
  test.library.dispose();
});
function completionLabels(publish: ReturnType<typeof vi.fn>) {
  return (
    publish.mock.lastCall?.[0] as CompletionResult | undefined
  )?.items.map((item) => item.label);
}
const emptyCompletion = {
  scope: "test",
  channelId: "parent",
  observation: { revision: 1, text: "@", start: 1, end: 1 },
  query: { start: 0, end: 1, query: "" },
};
it.each([false, true])(
  "waits for members before installing directory or agent choices (invite=%s)",
  async (invite) => {
    const test = setup();
    await test.library.queries.refresh();
    let list: ReturnType<RelaySession["channels"]["list"]> = {
      status: "loading",
      channels: [{ id: "parent", name: "Parent", channelType: "stream" }],
    };
    const listeners = new Set<() => void>();
    const people = vi.fn(async () => ({
      people: [{ pubkey: test.key, name: "Outside person" }],
      hasMore: false,
    }));
    const session = {
      ...test.session,
      channels: {
        ...test.session.channels,
        list: () => list,
        subscribeList(listener: () => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      directMessages: { ...test.session.directMessages, people },
    };
    const publish = vi.fn();
    const view = render(
      <MentionCompletion
        {...emptyCompletion}
        session={session}
        inviteAgents={invite}
        publish={publish}
      />,
    );
    try {
      if (!invite) {
        await waitFor(() => expect(people).toHaveBeenCalledOnce());
        // Finish the directory read while membership remains held.
        await act(async () => {
          await people.mock.results[0]?.value;
        });
      }
      expect(completionLabels(publish)).toEqual([]);
      act(() => {
        list = {
          status: "ready",
          channels: [
            {
              id: "parent",
              name: "Parent",
              channelType: "stream",
              members: [test.member],
            },
          ],
        };
        for (const listener of listeners) listener();
      });
      expect(completionLabels(publish)).toEqual([
        "Member",
        invite ? "Outside agent" : "Outside person",
      ]);
    } finally {
      view.unmount();
      test.library.dispose();
    }
  },
);
it("offers a known member for Tab while agents load, then appends late agents", async () => {
  const test = setup();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = vi.fn(async () => {
    await gate;
    return {
      definitions: [],
      identities: [{ pubkey: test.key, name: "Aaron agent" }],
    };
  });
  const library = createAgentLibrary(read);
  const session = {
    ...test.session,
    agentChoices: createAgentChoices({
      scope: "test",
      library: library.queries,
      signal: new AbortController().signal,
    }),
  };
  const publish = vi.fn();
  const result = () => publish.mock.lastCall?.[0] as CompletionResult;
  const props = { ...emptyCompletion, session, inviteAgents: true, publish };
  const view = render(<MentionCompletion {...props} />);
  try {
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(session.agentChoices.snapshot().status).toBe("loading");
    expect(completionLabels(publish)).toEqual(["Member"]);
    expect(result().items[0]?.canSelect?.("Tab")).toBe(true);
    view.rerender(
      <MentionCompletion
        {...props}
        query={{ start: 0, end: 7, query: "Member" }}
      />,
    );
    expect(completionLabels(publish)).toEqual(["Member"]);
    expect(result().items[0]?.canSelect?.("Tab")).toBe(true);
    expect(result().spaceId).toBeUndefined();
    for (const key of [" ", ",", "’"])
      expect(result().items[0]?.canSelect?.(key), key).toBe(false);
    view.rerender(<MentionCompletion {...props} />);
    await act(async () => release());
    await waitFor(() =>
      expect(completionLabels(publish)).toEqual(["Member", "Aaron agent"]),
    );
    expect(result().items[1]?.canSelect?.("Tab")).toBe(true);
  } finally {
    await act(async () => release());
    view.unmount();
    library.dispose();
    test.library.dispose();
  }
});
it("offers the viewer's own unmanaged agent outside a stream before members and directory people", async () => {
  const test = setup();
  // Remote agent setup refreshes agent choices after creating the agent.
  await test.library.queries.refresh();
  const session = {
    ...test.session,
    viewer: "d".repeat(64),
    outbox: { supports: () => true },
    directMessages: {
      people: vi.fn(async () => ({
        people: [{ pubkey: "c".repeat(64), name: "Aaron", isAgent: true }],
        hasMore: false,
      })),
    },
  } as unknown as RelaySession;
  const publish = vi.fn();
  const view = render(
    <MentionCompletion
      session={session}
      {...emptyCompletion}
      publish={publish}
    />,
  );
  await waitFor(() =>
    expect(completionLabels(publish)).toEqual([
      "Outside agent",
      "Member",
      "Aaron",
    ]),
  );
  view.unmount();
  test.library.dispose();
});
it("focuses search on open and supports clear, Escape, and outside dismissal", async () => {
  const test = setup(),
    user = userEvent.setup();
  const view = render(
    <>
      <button type="button">Outside picker</button>
      <MentionPicker
        scope="scope"
        session={test.session}
        channelId="parent"
        disabled={false}
        select={() => true}
      />
    </>,
  );
  const trigger = screen.getByRole("button", { name: "Mention a member" });
  await user.click(trigger);
  const search = screen.getByRole("searchbox", {
    name: "Search community people and agents",
  });
  await waitFor(() => expect(search).toHaveFocus());
  await user.type(search, "no matching name");
  expect(screen.getByText("No matching channel members.")).toBeVisible();
  await user.click(
    screen.getByRole("button", {
      name: "Clear search community people and agents",
    }),
  );
  expect(search).toHaveFocus();
  expect(search).toHaveValue("");
  await user.keyboard("{Escape}");
  expect(trigger).toHaveFocus();
  expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(screen.getByRole("searchbox")).toHaveFocus());
  const outside = screen.getByRole("button", { name: "Outside picker" });
  await user.click(outside);
  expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  expect(outside).toHaveFocus();
  view.unmount();
  test.library.dispose();
});
it("navigates namesakes with arrows and selects the highlighted exact identity with Enter", async () => {
  const test = setup(),
    user = userEvent.setup(),
    select = vi.fn(() => true);
  test.profiles.set(test.member, { name: "Outside agent" });
  render(
    <MentionPicker
      scope="scope"
      session={test.session}
      channelId="parent"
      disabled={false}
      inviteAgents
      select={select}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Mention a member" }));
  // Same name; the member row has no detail line, the outside agent does.
  const first = await screen.findByRole("button", {
    name: rowName("Outside agent"),
  });
  const last = await outsideRow();
  // Focus stays in search; the first row is highlighted before typing, and
  // the arrows wrap.
  const search = screen.getByRole("searchbox");
  await waitFor(() => expect(search).toHaveFocus());
  expect(search).toHaveAttribute("aria-activedescendant", first.id);
  expect(first).toHaveAttribute("data-selected");
  await user.keyboard("{ArrowUp}");
  expect(search).toHaveAttribute("aria-activedescendant", last.id);
  expect(first).not.toHaveAttribute("data-selected");
  await user.keyboard("{ArrowDown}");
  expect(search).toHaveAttribute("aria-activedescendant", first.id);
  await user.keyboard("{ArrowDown}");
  expect(search).toHaveAttribute("aria-activedescendant", last.id);
  expect(search).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(select).toHaveBeenCalledExactlyOnceWith({
    pubkey: test.key,
    name: "Outside agent",
    agent: true,
  });
  expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  test.library.dispose();
});

it("keeps focus on the highlighted row after Tab, for arrows and pointer", async () => {
  const test = setup(),
    user = userEvent.setup(),
    select = vi.fn(() => true);
  test.profiles.set(test.member, { name: "Outside agent" });
  render(
    <MentionPicker
      scope="scope"
      session={test.session}
      channelId="parent"
      disabled={false}
      inviteAgents
      select={select}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Mention a member" }));
  // Same name; the member row has no detail line, the outside agent does.
  const first = await screen.findByRole("button", {
    name: rowName("Outside agent"),
  });
  const last = await outsideRow();
  for (let i = 0; i < 10 && document.activeElement !== first; i += 1)
    await user.tab();
  expect(first).toHaveFocus();
  // Down on a focused row moves the highlight and focus together.
  await user.keyboard("{ArrowDown}");
  expect(last).toHaveFocus();
  expect(last).toHaveAttribute("data-selected");
  expect(first).not.toHaveAttribute("data-selected");
  // A pointer highlight moves focus too, so Enter chooses the highlighted row.
  fireEvent.pointerMove(first, { clientX: 1, clientY: 1 });
  fireEvent.pointerMove(first, { clientX: 2, clientY: 2 });
  expect(first).toHaveAttribute("data-selected");
  expect(first).toHaveFocus();
  // Leaving returns the highlight and focus to the keyboard's row together.
  const list = document.getElementById(
    first.id.slice(0, first.id.lastIndexOf("-")),
  );
  if (!list) throw new Error("Missing mention list");
  fireEvent.pointerLeave(list, { pointerType: "mouse" });
  expect(last).toHaveAttribute("data-selected");
  expect(last).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(select).toHaveBeenCalledExactlyOnceWith({
    pubkey: test.key,
    name: "Outside agent",
    agent: true,
  });
  test.library.dispose();
});

it("selects filtered results from search, ignores IME Enter, and keeps rejected selections open", async () => {
  const test = setup(),
    user = userEvent.setup(),
    select = vi.fn(() => false);
  render(
    <MentionPicker
      scope="scope"
      session={test.session}
      channelId="parent"
      disabled={false}
      select={select}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Mention a member" }));
  const search = screen.getByRole("searchbox");
  await user.type(search, "missing");
  await user.keyboard("{ArrowDown}{ArrowUp}{Enter}");
  expect(search).toHaveFocus();
  expect(select).not.toHaveBeenCalled();
  await user.clear(search);
  // Public keys are not completion matches; search by the member's name.
  await user.type(search, "Member");
  // Synthetic coverage checks the guard, not native IME behavior.
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    fireEvent.keyDown(search, { key: "ArrowDown", ...composition });
    expect(search).toHaveFocus();
    fireEvent.keyDown(search, { key: "Enter", ...composition });
    expect(select).not.toHaveBeenCalled();
  }
  expect(fireEvent.keyDown(search, { key: "Enter", shiftKey: true })).toBe(
    false,
  );
  expect(select).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  expect(select).toHaveBeenCalledExactlyOnceWith({
    pubkey: test.member,
    name: "Member",
  });
  expect(search).toHaveFocus();
  select.mockReturnValue(true);
  await user.keyboard("{Enter}");
  expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  test.library.dispose();
});

it("does not keyboard-select disabled members", async () => {
  const test = setup(true, true),
    user = userEvent.setup(),
    select = vi.fn(() => true);
  render(
    <MentionPicker
      scope="scope"
      session={test.session}
      channelId="parent"
      disabled={false}
      select={select}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Mention a member" }));
  const search = screen.getByRole("searchbox");
  await waitFor(() => expect(search).toHaveFocus());
  await user.keyboard("{ArrowDown}{ArrowUp}{Enter}");
  expect(search).toHaveFocus();
  expect(select).not.toHaveBeenCalled();
  test.library.dispose();
});
it("Solo picker discloses history access before selection", async () => {
  const test = setup(false);
  const list: ReturnType<RelaySession["channels"]["list"]> = {
    status: "ready",
    channels: [
      {
        id: "parent",
        name: "Solo chat",
        channelType: "solo",
        members: ["a".repeat(64)],
      },
    ],
  };
  const session = {
    ...test.session,
    channels: { ...test.session.channels, list: () => list },
  };
  const user = userEvent.setup();
  const select = vi.fn(() => true);
  const view = render(
    <MentionPicker
      scope="test"
      session={session}
      channelId="parent"
      disabled={false}
      inviteAgents
      select={select}
    />,
  );
  try {
    await user.click(screen.getByRole("button", { name: "Mention a member" }));
    const agent = await screen.findByRole("button", {
      name: rowName("Outside agent", "Adds to chat when you send"),
    });
    expect(
      screen.getByText(
        "Agents you mention join this chat when you send, with access to its history.",
      ),
    ).toBeVisible();
    expect(select).not.toHaveBeenCalled();
    await user.click(agent);
    expect(select).toHaveBeenCalledWith({
      pubkey: test.key,
      name: "Outside agent",
      agent: true,
    });
  } finally {
    view.unmount();
    test.library.dispose();
  }
});

it.each([true, false, null])(
  "typed @ completion offers outside agents with correct admission: parent=%s",
  async (parent) => {
    const test = setup(parent);
    let result: CompletionResult | undefined;
    const publish = vi.fn((next: CompletionResult) => {
      result = next;
      return () => {};
    });
    const props = {
      session: test.session,
      scope: "test",
      channelId: "parent",
      observation: { revision: 1, text: "@Outside", start: 8, end: 8 },
      query: { start: 0, end: 8, query: "Outside" },
      publish,
    };
    const view = render(<MentionCompletion {...props} inviteAgents />);
    await waitFor(() =>
      expect(result?.items).toEqual([
        expect.objectContaining({
          id: test.key,
          detail: parent ? "Adds to channel" : "Adds to chat",
          edit: {
            mention: { pubkey: test.key, name: "Outside agent", agent: true },
          },
        }),
      ]),
    );
    if (parent === null) {
      expect(result?.status).toBeUndefined();
      expect(result?.retry).toBeUndefined();
    }
    view.rerender(<MentionCompletion {...props} />);
    await waitFor(() => expect(result?.items).toHaveLength(0));
    view.unmount();
    test.library.dispose();
  },
);

it.each([
  "Member prose",
  "Member](nostr:npub1d6t84ajeg9skp2609l2k6axgcme8x7g7u7luj352r03hcwreg7lqnxcsex) whats your name",
])(
  "hides recovery UI for completed mention query %s while keeping valid-query recovery",
  async (staleQuery) => {
    const test = setup();
    const choices = {
      ...test.session.agentChoices.snapshot(),
      status: "error" as const,
      error: "Agent directory unavailable",
      pending: false,
    };
    const session = {
      ...test.session,
      agentChoices: {
        ...test.session.agentChoices,
        snapshot: () => choices,
      },
    };
    let result: CompletionResult | undefined;
    const props = {
      session,
      scope: "test",
      channelId: "parent",
      observation: {
        revision: 1,
        text: `@${staleQuery}`,
        start: staleQuery.length + 1,
        end: staleQuery.length + 1,
      },
      query: { start: 0, end: staleQuery.length + 1, query: staleQuery },
      publish: (next: CompletionResult) => {
        result = next;
        return () => {};
      },
    };
    const view = render(<MentionCompletion {...props} />);
    try {
      // Community lookup now owns an asynchronous loading state. Only its
      // completed empty result can refute prose and retire unrelated recovery.
      await waitFor(() => expect(result?.status).toBeUndefined());
      expect(result?.items).toHaveLength(0);
      expect(result?.retry).toBeUndefined();

      view.rerender(
        <MentionCompletion
          {...props}
          observation={{ revision: 2, text: "@Mem", start: 4, end: 4 }}
          query={{ start: 0, end: 4, query: "Mem" }}
        />,
      );
      await waitFor(() =>
        expect(result?.status).toBe("Could not load agents. Retry to refresh."),
      );
      expect(result?.items).toHaveLength(1);
      expect(result?.retry).toEqual(expect.any(Function));
    } finally {
      view.unmount();
      test.library.dispose();
    }
  },
);

it.each([
  ["a member who never set a name", false, undefined],
  [
    "a names read that failed",
    true,
    "Could not load some names. Retry to refresh.",
  ],
])("reports %s only when it failed", async (_case, fails, status) => {
  const test = setup();
  const nameless = "c".repeat(64);
  const channel = test.session.channels.list().channels[0];
  if (channel) Object.assign(channel, { members: [test.member, nameless] });
  const ensure = vi.fn(async () => {
    if (fails) throw new Error("relay unavailable");
  });
  const session = {
    ...test.session,
    profiles: { ...test.session.profiles, ensure },
  } as RelaySession;
  let result: CompletionResult | undefined;
  const view = render(
    <MentionCompletion
      session={session}
      scope="test"
      channelId="parent"
      observation={{ revision: 1, text: "@Mem", start: 4, end: 4 }}
      query={{ start: 0, end: 4, query: "Mem" }}
      publish={(next: CompletionResult) => {
        result = next;
        return () => {};
      }}
    />,
  );
  try {
    await waitFor(() => expect(ensure).toHaveBeenCalled());
    await waitFor(() => {
      expect(result?.items).toHaveLength(1);
      expect(result?.status).toBe(status);
    });
    if (fails) expect(result?.retry).toEqual(expect.any(Function));
    else expect(result?.retry).toBeUndefined();
  } finally {
    view.unmount();
    test.library.dispose();
  }
});

it.each(["after", "before"] as const)(
  "keeps a failed names read and its Retry across keystrokes that remount the provider (%s it fails)",
  async (order) => {
    const test = setup();
    const nameless = "c".repeat(64);
    const channel = test.session.channels.list().channels[0];
    if (channel) Object.assign(channel, { members: [test.member, nameless] });
    let fail: (() => void) | undefined;
    let fails = true;
    const ensure = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          if (!fails) return resolve();
          fail = () => reject(new Error("relay unavailable"));
        }),
    );
    const session = {
      ...test.session,
      profiles: { ...test.session.profiles, ensure },
    } as RelaySession;
    let result: CompletionResult | undefined;
    // The host keys each keystroke's provider by revision: a new mount.
    const typed = (revision: number, query: string) => (
      <MentionCompletion
        key={revision}
        session={session}
        scope="test"
        channelId="parent"
        observation={{
          revision,
          text: `@${query}`,
          start: query.length + 1,
          end: query.length + 1,
        }}
        query={{ start: 0, end: query.length + 1, query }}
        publish={(next: CompletionResult) => {
          result = next;
          return () => {};
        }}
      />
    );
    const failed = "Could not load some names. Retry to refresh.";
    const view = render(typed(1, "M"));
    try {
      await waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));
      if (order === "after") {
        await act(async () => fail?.());
        await waitFor(() => expect(result?.status).toBe(failed));
        view.rerender(typed(2, "Me"));
      } else {
        view.rerender(typed(2, "Me"));
        await act(async () => fail?.());
      }
      await waitFor(() => expect(result?.status).toBe(failed));
      expect(result?.retry).toEqual(expect.any(Function));
      // Typing does not reread the failed names; only Retry does.
      view.rerender(typed(3, "Mem"));
      await waitFor(() => expect(result?.status).toBe(failed));
      expect(ensure).toHaveBeenCalledTimes(1);
      fails = false;
      await act(async () => result?.retry?.());
      await waitFor(() => expect(result?.status).toBeUndefined());
      expect(result?.retry).toBeUndefined();
      expect(ensure).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
      test.library.dispose();
    }
  },
);

it.each(["loaded by another reader", "removed from the channel"] as const)(
  "reports a failed names read only for members still unresolved (%s)",
  async (recovery) => {
    const test = setup();
    const unread = "c".repeat(64);
    const channel = test.session.channels.list().channels[0];
    if (channel) Object.assign(channel, { members: [test.member, unread] });
    // The cached member is never read; the batch fails for the unread one.
    let profiles = new Map(test.profiles);
    const listeners = new Set<() => void>();
    const ensure = vi.fn(async () => {
      throw new Error("relay unavailable");
    });
    const session = {
      ...test.session,
      profiles: {
        ...test.session.profiles,
        snapshot: () => profiles,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        ensure,
      },
    } as RelaySession;
    let result: CompletionResult | undefined;
    const typed = (revision: number, query: string) => (
      <MentionCompletion
        key={revision}
        session={session}
        scope="test"
        channelId="parent"
        observation={{
          revision,
          text: `@${query}`,
          start: query.length + 1,
          end: query.length + 1,
        }}
        query={{ start: 0, end: query.length + 1, query }}
        publish={(next: CompletionResult) => {
          result = next;
          return () => {};
        }}
      />
    );
    const view = render(typed(1, "M"));
    try {
      await waitFor(() =>
        expect(result?.status).toBe(
          "Could not load some names. Retry to refresh.",
        ),
      );
      act(() => {
        if (recovery === "loaded by another reader") {
          profiles = new Map([...profiles, [unread, { name: "Una" }]]);
          for (const listener of listeners) listener();
        } else if (channel) Object.assign(channel, { members: [test.member] });
      });
      // Every later keystroke remounts; none brings the warning back.
      view.rerender(typed(2, "Me"));
      view.rerender(typed(3, "Mem"));
      await waitFor(() => expect(result?.status).toBeUndefined());
      expect(result?.retry).toBeUndefined();
      expect(ensure).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      test.library.dispose();
    }
  },
);

// Exercise selection, wire text/p tags, and sent rendering, not an already-bound @name.
it.each(["picker", "completion"] as const)(
  "%s keeps local display labels out of serialized mentions",
  async (surface) => {
    const test = setup();
    const profiles = new Map([[test.key, { name: "Mic" }]]);
    const library = createAgentLibrary(async () => ({
      definitions: [],
      identities: [{ pubkey: test.key, name: "Legacy Mic" }],
    }));
    let state: LocalAgentsSnapshot = {
      status: "ready",
      agents: [
        {
          pubkey: test.key,
          relayUrl: "wss://here.example",
          name: "Native Mic",
          owner: "aa".repeat(32),
        },
      ],
    };
    const listeners = new Set<() => void>();
    const provider = createAgentDirectory({
      snapshot: () => state,
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      refresh: async () => {},
    });
    const session = {
      ...test.session,
      agentLibrary: library.queries,
      agentChoices: createAgentChoices({
        scope: "test",
        library: library.queries,
        signal: new AbortController().signal,
      }),
      profiles: { ...test.session.profiles, snapshot: () => profiles },
    };
    const names = bindNames(
      { ...session, relayUrl: "wss://here.example" },
      {
        snapshot: () => [provider],
        subscribe: () => () => {},
      },
    );
    session.names = names;
    const user = userEvent.setup();
    let selected: MentionRecipient | undefined;
    let result: CompletionResult | undefined;
    const select = (recipient: MentionRecipient) => {
      selected = recipient;
      return true;
    };
    const publish = (next: CompletionResult) => {
      result = next;
      return () => {};
    };
    try {
      const menu = render(
        surface === "picker" ? (
          <MentionPicker
            scope="test"
            session={session}
            channelId="parent"
            disabled={false}
            inviteAgents
            select={select}
          />
        ) : (
          <MentionCompletion
            session={session}
            scope="test"
            channelId="parent"
            inviteAgents
            observation={{ revision: 1, text: "@Native", start: 7, end: 7 }}
            query={{ start: 0, end: 7, query: "Native" }}
            publish={publish}
          />
        ),
      );
      if (surface === "picker") {
        await user.click(
          screen.getByRole("button", { name: "Mention a member" }),
        );
        await user.click(
          await screen.findByRole("button", {
            name: rowName("Native Mic", "Adds to channel when you send"),
          }),
        );
      } else {
        await waitFor(() => expect(result?.items[0]?.label).toBe("Native Mic"));
        const edit = result?.items[0]?.edit;
        if (!edit || !("mention" in edit))
          throw new Error("Missing mention choice");
        select(edit.mention);
      }
      menu.unmount();
      if (!selected) throw new Error("No selected recipient");
      expect(selected).toEqual({
        pubkey: test.key,
        name: "Legacy Mic",
        agent: true,
      });
      const draft = followupDraft([selected]);
      const send = vi.fn<Outbox["send"]>(() => "sent");
      const messages = createMessages(
        { supports: () => true, send } as unknown as Outbox,
        "viewer",
        () => undefined,
        () => [],
        () => {},
      );
      messages.send(
        "parent",
        draft.text,
        draft.recipients.map((item) => item.pubkey),
      );
      const wire = send.mock.calls[0]?.[0];
      if (!wire) throw new Error("No outgoing message");
      expect(wire).toEqual({
        kind: 9,
        content: "@Legacy Mic",
        tags: [
          ["h", "parent"],
          ["p", test.key],
        ],
      });
      const open = vi.fn(() => true);
      const view = render(
        <MessageMarkdown
          session={session}
          row={{
            id: "sent",
            channelId: "parent",
            authorId: "viewer",
            content: wire.content,
            createdAt: 1,
            mentions: wire.tags
              .filter(([tag]) => tag === "p")
              .map(([, key]) => key ?? ""),
            participants: [],
            attachments: [],
            reactions: [],
            replyCount: 0,
          }}
          participantProfiles={profiles}
          directory={{
            profiles,
            channels: [],
            named: [],
            agents: library.queries.snapshot().identities,
          }}
          media={() => undefined}
          onOpenLink={open}
          canOpenLink={() => true}
        />,
      );
      const button = screen.getByRole("button", {
        name: "View Native Mic profile",
      });
      act(() => {
        const agent = state.agents[0];
        if (!agent) throw new Error("Missing local agent");
        state = { ...state, agents: [{ ...agent, name: "Renamed Mic" }] };
        for (const listener of listeners) listener();
      });
      expect(
        screen.getByRole("button", { name: "View Renamed Mic profile" }),
      ).toBe(button);
      await user.click(button);
      expect(open).toHaveBeenCalledWith(profileTarget(test.key));
      view.unmount();
    } finally {
      names.dispose();
      library.dispose();
      test.library.dispose();
    }
  },
);

// Component lifecycle demand, not browser geometry: real source capabilities and
// remounts reproduce completion producers being replaced as the query changes.
it.each([false, true])(
  "completion remounts preserve warm evidence (invite=%s)",
  async (inviteAgents) => {
    const test = setup();
    const native = localAgentsFixture([
      {
        pubkey: "ab".repeat(32),
        name: "Fixture agent",
        relayUrl: "wss://relay.example.test",
        owner: "aa".repeat(32),
      },
    ]);
    const read = vi.fn(async () => ({
      definitions: [],
      identities: [{ pubkey: test.key, name: "Outside agent" }],
    }));
    const library = createAgentLibrary(read);
    const lifetime = new AbortController();
    const session = {
      ...test.session,
      agentChoices: createAgentChoices({
        scope: `https://relay.example.test:${"aa".repeat(32)}`,
        library: library.queries,
        native,
        signal: lifetime.signal,
      }),
    };
    let result: CompletionResult | undefined;
    const props = {
      session,
      scope: "test",
      channelId: "parent",
      inviteAgents,
      observation: { revision: 1, text: "@Outside", start: 8, end: 8 },
      query: { start: 0, end: 8, query: "Outside" },
      publish: (next: CompletionResult) => {
        result = next;
        return () => {};
      },
    };
    const tree = (key: number) => (
      <StrictMode>
        <MentionCompletion key={key} {...props} />
      </StrictMode>
    );
    const view = render(tree(0));
    try {
      if (inviteAgents)
        await waitFor(() => expect(result?.items).toHaveLength(1));
      expect(read).toHaveBeenCalledTimes(inviteAgents ? 1 : 0);
      const warm = session.agentChoices.snapshot();
      for (let key = 1; key <= 3; key++) {
        view.rerender(tree(key));
        await act(async () => {});
        expect(session.agentChoices.snapshot()).toBe(warm);
        expect(read).toHaveBeenCalledTimes(inviteAgents ? 1 : 0);
      }
      // An explicit library change still reaches an ordinary open completion.
      await act(async () => {
        await library.queries.refresh();
      });
      expect(session.agentChoices.snapshot().identities).toContainEqual(
        expect.objectContaining({ pubkey: test.key }),
      );
      expect(read).toHaveBeenCalledTimes(inviteAgents ? 2 : 1);
    } finally {
      view.unmount();
      lifetime.abort();
      library.dispose();
      test.library.dispose();
    }
  },
);

it("opening and reopening an ordinary picker does not load the legacy library", async () => {
  const test = setup();
  const user = userEvent.setup();
  const view = render(
    <MentionPicker
      scope="test"
      session={test.session}
      channelId="parent"
      disabled={false}
      select={() => true}
    />,
  );
  try {
    for (let i = 0; i < 3; i++) {
      await user.click(
        screen.getByRole("button", { name: "Mention a member" }),
      );
      expect(test.library.queries.snapshot().status).toBe("idle");
    }
  } finally {
    view.unmount();
    test.library.dispose();
  }
});

it("prioritizes the viewer-owned namesake in both menus and selects the exact owner-labeled recipient", async () => {
  const test = setup();
  const viewer = "1".repeat(64),
    owner = "2".repeat(64),
    mine = "c".repeat(64);
  const profiles = new Map([
    [viewer, { name: "Logan" }],
    [owner, { name: "Wes" }],
    [mine, { name: "Honey", isAgent: true as const, ownerPubkey: viewer }],
    [test.key, { name: "Honey", isAgent: true as const, ownerPubkey: owner }],
  ]);
  const list = {
    status: "ready" as const,
    channels: [{ id: "parent", name: "Parent", members: [mine, test.key] }],
  };
  const session = {
    ...test.session,
    viewer,
    profiles: {
      snapshot: () => profiles,
      subscribe: () => () => {},
      ensure: async () => {},
      // Only attested owners are named as managers.
      owner: (key: string) => ({ [mine]: viewer, [test.key]: owner })[key],
    },
    channels: { ...test.session.channels, list: () => list },
  };
  const provider = createAgentDirectory();
  const library = createAgentLibrary(undefined);
  const names = bindNames(
    { viewer, profiles: session.profiles, agentLibrary: library.queries },
    { snapshot: () => [provider], subscribe: () => () => {} },
  );
  const publish = vi.fn();
  const completion = render(
    <MentionCompletion
      scope="scope"
      session={{ ...session, names }}
      channelId="parent"
      observation={{ revision: 1, text: "@hon", start: 4, end: 4 }}
      query={{ start: 0, end: 4, query: "hon" }}
      publish={publish}
    />,
  );
  expect(
    (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items.map(
      ({ id, agent, detail }) => [id, agent, detail],
    ),
  ).toEqual([
    [mine, true, undefined],
    [test.key, true, "Managed by Wes"],
  ]);
  completion.unmount();
  const select = vi.fn(() => true);
  const view = render(
    <MentionPicker
      scope="scope"
      session={{ ...session, names }}
      channelId="parent"
      disabled={false}
      select={select}
    />,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Mention a member" }));
  await user.type(screen.getByRole("searchbox"), "hon");
  // Someone else's agent also says who manages it; your own does not.
  const wes = await screen.findByRole("button", {
    name: rowName("Wes’s Honey", "Managed by Wes"),
  });
  const own = screen.getByRole("button", { name: rowName("Honey") });
  expect(
    own.compareDocumentPosition(wes) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  await user.click(wes);
  expect(select).toHaveBeenCalledWith({
    pubkey: test.key,
    name: "Honey",
    agent: true,
  });
  view.unmount();
  names.dispose();
  library.dispose();
  test.library.dispose();
});

it("keeps an attested agent's rank when saved teams join the shown choices", () => {
  const test = setup();
  const viewer = "1".repeat(64),
    agent = "c".repeat(64),
    person = "d".repeat(64);
  // Your Sol only by its verified owner claim, a member named Sol, and a
  // team the query continues.
  const profiles = new Map([
    [viewer, { name: "Logan" }],
    [agent, { name: "Sol", isAgent: true as const, ownerPubkey: viewer }],
    [person, { name: "Sol" }],
  ]);
  const list = {
    status: "ready" as const,
    channels: [{ id: "parent", name: "Parent", members: [agent, person] }],
  };
  const session = {
    ...test.session,
    viewer,
    profiles: {
      snapshot: () => profiles,
      subscribe: () => () => {},
      ensure: async () => {},
      owner: (key: string) => (key === agent ? viewer : undefined),
    },
    channels: { ...test.session.channels, list: () => list },
  } as unknown as RelaySession;
  const library = createAgentLibrary(undefined);
  const names = bindNames(
    { viewer, profiles: session.profiles, agentLibrary: library.queries },
    { snapshot: () => [createAgentDirectory()], subscribe: () => () => {} },
  );
  const named = { ...session, names };
  const { result, unmount } = renderHook(() =>
    useMentionChoices(named, "parent", false, "sol", "open"),
  );
  try {
    const { choices } = result.current;
    // The person's label is the exact name; the agent's is `Sol (agent)`.
    expect(choices.map((c) => c.recipient.pubkey)).toEqual([person, agent]);
    expect(choices[1]).toMatchObject({ owned: true, attested: true });
    // The team continues the name, so it ranks after the agent whose own
    // name is the query, as the ranking that installed these rows did.
    expect(
      withTeams(choices, ["sol-crew"], (team) => team, "sol").map((row) =>
        "team" in row ? row.team : row.choice.recipient.pubkey,
      ),
    ).toEqual([person, agent, "sol-crew"]);
  } finally {
    unmount();
    names.dispose();
    library.dispose();
    test.library.dispose();
  }
});

it("names a manager only once ownership is attested and the owner has a real name", async () => {
  const test = setup();
  const viewer = "1".repeat(64),
    owner = "2".repeat(64),
    unnamed = "3".repeat(64),
    other = "e".repeat(64);
  const profiles = new Map([
    [viewer, { name: "Logan" }],
    [owner, { name: "Wes" }],
    [unnamed, { name: unnamed.slice(0, 10), nameIsFallback: true as const }],
    [test.key, { name: "Honey", isAgent: true as const, ownerPubkey: owner }],
    [other, { name: "Bee", isAgent: true as const, ownerPubkey: unnamed }],
  ]);
  const listeners = new Set<() => void>();
  const attested = new Map<string, string>();
  const list = {
    status: "ready" as const,
    channels: [{ id: "parent", name: "Parent", members: [test.key, other] }],
  };
  const session = {
    ...test.session,
    viewer,
    profiles: {
      snapshot: () => profiles,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      ensure: async () => {},
      owner: (key: string) => attested.get(key),
    },
    channels: { ...test.session.channels, list: () => list },
  };
  const view = render(
    <MentionPicker
      scope="scope"
      session={session}
      channelId="parent"
      disabled={false}
      select={() => true}
    />,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Mention a member" }));
  // A self-declared owner is not a manager.
  expect(
    await screen.findByRole("button", { name: rowName("Honey") }),
  ).toBeVisible();
  expect(screen.queryByText(/Managed by/)).toBeNull();
  // Attestation settles later and notifies without a new profile snapshot.
  act(() => {
    attested.set(test.key, owner);
    attested.set(other, unnamed);
    for (const listener of listeners) listener();
  });
  expect(
    screen.getByRole("button", { name: rowName("Honey", "Managed by Wes") }),
  ).toBeVisible();
  // An owner without a name never shows a key fragment instead.
  expect(screen.getByRole("button", { name: rowName("Bee") })).toBeVisible();
  expect(screen.queryByText(/Managed by 3/)).toBeNull();
  view.unmount();
  test.library.dispose();
});

it("keeps an outside namesake discoverable and qualifies the actual choice set", async () => {
  const test = setup();
  const member = "a".repeat(64),
    outside = test.key,
    unrelated = "d".repeat(64);
  const profiles = new Map(
    [member, outside, unrelated].map((key) => [
      key,
      { name: "Larry", isAgent: true as const },
    ]),
  );
  const library = createAgentLibrary(async () => ({
    definitions: [],
    identities: [{ pubkey: outside, name: "Larry" }],
  }));
  const session = {
    ...test.session,
    agentLibrary: library.queries,
    agentChoices: createAgentChoices({
      scope: "scope",
      library: library.queries,
      signal: new AbortController().signal,
    }),
    profiles: { ...test.session.profiles, snapshot: () => profiles },
  };
  const provider = createAgentDirectory();
  const names = bindNames(
    { profiles: session.profiles, agentLibrary: library.queries },
    { snapshot: () => [provider], subscribe: () => () => {} },
  );
  const select = vi.fn(() => true);
  const view = render(
    <MentionPicker
      scope="scope"
      session={{ ...session, names }}
      channelId="parent"
      disabled={false}
      select={select}
    />,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Mention a member" }));
  expect(
    await screen.findByRole("button", { name: rowName("Larry") }),
  ).toBeInTheDocument();
  view.rerender(
    <MentionPicker
      scope="scope"
      session={{ ...session, names }}
      channelId="parent"
      disabled={false}
      inviteAgents
      select={select}
    />,
  );
  // Namesakes are qualified; only the outside agent has a detail line.
  const outsideButton = await screen.findByRole("button", {
    name: /^Larry · \S+?\s*Adds to channel when you send$/,
  });
  expect(
    screen.getByRole("button", { name: /^Larry · \S+$/ }),
  ).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: /^Larry/ })).toHaveLength(2);
  await user.click(outsideButton);
  expect(select).toHaveBeenCalledWith({
    pubkey: outside,
    name: "Larry",
    agent: true,
  });
  view.unmount();
  names.dispose();
  library.dispose();
  test.library.dispose();
});

it("discovers outside humans from the selected directory in both menus, not cached profiles", async () => {
  const t = setup();
  const outsider = { pubkey: "e".repeat(64), name: "Outside human" };
  const cached = "f".repeat(64);
  const people = vi.fn(async () => ({ people: [outsider], hasMore: false }));
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
    profiles: { ...t.session.profiles, snapshot: () => profiles },
  };
  const profiles = new Map([[cached, { name: "Cache only" }]]);
  const publish = vi.fn();
  const view = render(
    <MentionCompletion
      session={session}
      scope="test"
      channelId="parent"
      observation={{ revision: 1, text: "@Outside", start: 8, end: 8 }}
      query={{ start: 0, end: 8, query: "Outside" }}
      publish={publish}
    />,
  );
  await waitFor(() =>
    expect(
      (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items.map(
        (item) => item.id,
      ),
    ).toEqual([outsider.pubkey]),
  );
  expect(people).toHaveBeenCalledWith("Outside", 1, expect.any(AbortSignal));
  view.unmount();
  render(
    <MentionPicker
      session={session}
      scope="test"
      channelId="parent"
      disabled={false}
      select={() => true}
    />,
  );
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Mention a member" }));
  const row = await screen.findByRole("button", {
    name: rowName(outsider.name, "Not in channel"),
  });
  expect(row).not.toHaveTextContent(outsider.pubkey);
  expect(
    screen.queryByRole("button", { name: new RegExp(cached) }),
  ).not.toBeInTheDocument();
});

it("qualifies outside directory namesakes that have no cached profile", async () => {
  const t = setup();
  const member = "a".repeat(64);
  const people = vi.fn(async () => ({
    people: [
      { pubkey: "e".repeat(64), name: "Larry" },
      { pubkey: "f".repeat(64), name: "Larry", isAgent: true as const },
    ],
    hasMore: false,
  }));
  const profiles = new Map([[member, { name: "Larry" }]]);
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
    profiles: { ...t.session.profiles, snapshot: () => profiles },
  };
  const provider = createAgentDirectory();
  const names = bindNames(
    { profiles: session.profiles, agentLibrary: t.library.queries },
    { snapshot: () => [provider], subscribe: () => () => {} },
  );
  const publish = vi.fn();
  render(
    <MentionCompletion
      session={{ ...session, names }}
      scope="test"
      channelId="parent"
      observation={{ revision: 1, text: "@Larr", start: 5, end: 5 }}
      query={{ start: 0, end: 5, query: "Larr" }}
      publish={publish}
    />,
  );
  const labels = () =>
    (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items.map(
      (item) => item.label,
    ) ?? [];
  await waitFor(() => expect(labels()).toHaveLength(3));
  expect(new Set(labels()).size).toBe(3);
  expect(labels()).not.toContain("Larry");
  names.dispose();
});

it("in a DM, names directory namesakes by owner and puts the viewer's verified agent first", async () => {
  const t = setup();
  const viewer = "1".repeat(64),
    wes = "2".repeat(64),
    sam = "3".repeat(64),
    other = "a".repeat(64),
    wesSol = "e".repeat(64),
    samSol = "f".repeat(64),
    mine = "c".repeat(64),
    impostor = "d".repeat(64);
  // Kyle's DM: every Sol comes from the directory and only Wes is cached. His
  // own agent has the plain name this rule supports, not his `kylez` prefix.
  // Both "Sol 6" and "Sol 7" claim him as owner; only his own verifies once
  // its profile loads, so "Sol 7" ranks by its match alone: below the exact
  // "Sol", above the qualified "Wes’s Sol" whose label matches only at a
  // later word.
  const people = vi.fn(async () => ({
    people: [
      { pubkey: wesSol, name: "Sol", isAgent: true as const, ownerPubkey: wes },
      { pubkey: samSol, name: "Sol", isAgent: true as const, ownerPubkey: sam },
      {
        pubkey: impostor,
        name: "Sol 7",
        isAgent: true as const,
        ownerPubkey: viewer,
      },
      {
        pubkey: mine,
        name: "Sol 6",
        isAgent: true as const,
        ownerPubkey: viewer,
      },
    ],
    hasMore: false,
  }));
  let profiles = new Map<string, { name: string }>([
    [viewer, { name: "Kyle" }],
    [other, { name: "Logan" }],
    [wes, { name: "Wes" }],
  ]);
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  // The first owner read is cancelled, as a shrinking profile reservation
  // does; an eviction count then asks again without a new query.
  let evictions = 0;
  const ensure = vi.fn(async (keys: readonly string[]) => {
    if (keys.includes(sam) && !profiles.has(sam) && evictions > 0) {
      profiles = new Map([...profiles, [sam, { name: "Sam" }]]);
      notify();
    }
    // The menu reads each agent profile that claims the viewer; only his own
    // then verifies.
    if (keys.includes(mine) && !profiles.has(mine)) {
      profiles = new Map([...profiles, [mine, { name: "Sol 6" }]]);
      notify();
    }
  });
  const list = {
    status: "ready" as const,
    channels: [
      {
        id: "parent",
        name: "DM",
        channelType: "dm" as const,
        members: [viewer, other],
      },
    ],
  };
  const session = {
    ...t.session,
    viewer,
    directMessages: { ...t.session.directMessages, people },
    channels: { ...t.session.channels, list: () => list },
    profiles: {
      snapshot: () => profiles,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      ensure,
      evictions: () => evictions,
      owner: (key: string) =>
        key === mine && profiles.has(mine) ? viewer : undefined,
    },
  };
  const provider = createAgentDirectory();
  const names = bindNames(
    { viewer, profiles: session.profiles, agentLibrary: t.library.queries },
    { snapshot: () => [provider], subscribe: () => () => {} },
  );
  const publish = vi.fn();
  // The Agents page's inventory: its local source is unavailable at first.
  let inventory = {
    status: "unavailable",
    agents: [] as { pubkey: string }[],
    running: [],
    teams: [],
  };
  const inventoryListeners = new Set<() => void>();
  const page = {
    snapshot: () => inventory,
    subscribe: (listener: () => void) => {
      inventoryListeners.add(listener);
      return () => inventoryListeners.delete(listener);
    },
    joinable: () => [],
  } as unknown as Agents;
  const showInventory = (next: typeof inventory) => {
    inventory = next;
    for (const listener of inventoryListeners) listener();
  };
  const menu = (text: string, revision: number) => (
    <AgentsContext.Provider value={page}>
      <MentionCompletion
        session={{ ...session, names }}
        scope="test"
        channelId="parent"
        observation={{ revision, text, start: text.length, end: text.length }}
        query={{ start: 0, end: text.length, query: text.slice(1) }}
        publish={publish}
      />
    </AgentsContext.Provider>
  );
  // The profile cache starts cold: the first query finds the agent and reads
  // its profile, and the next query ranks it as verified.
  const { rerender } = render(menu("@so", 1));
  await waitFor(() =>
    expect(ensure).toHaveBeenCalledWith(
      expect.arrayContaining([mine]),
      "background",
    ),
  );
  rerender(menu("@sol", 2));
  const items = () =>
    (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items.map(
      (item) => [item.id, item.label],
    ) ?? [];
  await waitFor(() =>
    expect(items()).toEqual([
      [mine, "Sol 6"],
      [samSol, "Sol"],
      [impostor, "Sol 7"],
      [wesSol, "Wes’s Sol"],
    ]),
  );
  expect(ensure).toHaveBeenCalledWith(
    expect.arrayContaining([sam, wes]),
    "background",
  );
  act(() => {
    evictions += 1;
    notify();
  });
  await waitFor(() =>
    expect(items()).toEqual([
      [mine, "Sol 6"],
      [samSol, "Sam’s Sol"],
      [impostor, "Sol 7"],
      [wesSol, "Wes’s Sol"],
    ]),
  );
  // Only a loaded Agents page that lacks it calls it unlisted; one listing it,
  // as an unfinished agent, does not.
  const hint = () =>
    (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items
      .find((item) => item.id === mine)
      ?.detail?.includes("Not in your Agents list");
  expect(hint()).toBeFalsy();
  act(() => showInventory({ ...inventory, status: "ready" }));
  await waitFor(() => expect(hint()).toBe(true));
  act(() => showInventory({ ...inventory, agents: [{ pubkey: mine }] }));
  await waitFor(() => expect(hint()).toBeFalsy());
  names.dispose();
});

it("appends the viewer's agents that load after the menu opens in a DM", async () => {
  const t = setup();
  const viewer = "1".repeat(64),
    other = "a".repeat(64),
    theirs = "e".repeat(64),
    mine = "c".repeat(64);
  let release: (() => void) | undefined;
  const library = createAgentLibrary(
    () =>
      new Promise((resolve) => {
        release = () =>
          resolve({
            definitions: [],
            identities: [{ pubkey: mine, name: "Sol 6" }],
          });
      }),
  );
  const people = vi.fn(async () => ({
    people: [{ pubkey: theirs, name: "Sol", isAgent: true as const }],
    hasMore: false,
  }));
  const list = {
    status: "ready" as const,
    channels: [
      {
        id: "parent",
        name: "DM",
        channelType: "dm" as const,
        members: [viewer, other],
      },
    ],
  };
  const profiles = new Map([
    [viewer, { name: "Kyle" }],
    [other, { name: "Logan" }],
  ]);
  const session = {
    ...t.session,
    viewer,
    directMessages: { ...t.session.directMessages, people },
    channels: { ...t.session.channels, list: () => list },
    profiles: { ...t.session.profiles, snapshot: () => profiles },
    agentLibrary: library.queries,
    agentChoices: createAgentChoices({
      scope: "test",
      library: library.queries,
      signal: new AbortController().signal,
    }),
  };
  const publish = vi.fn();
  render(
    <MentionCompletion
      session={session}
      scope="test"
      channelId="parent"
      observation={{ revision: 1, text: "@sol", start: 4, end: 4 }}
      query={{ start: 0, end: 4, query: "sol" }}
      publish={publish}
    />,
  );
  const ids = () =>
    (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items.map(
      (item) => item.id,
    ) ?? [];
  await waitFor(() => expect(ids()).toEqual([theirs]));
  const loading = library.queries.refresh();
  await waitFor(() => expect(release).toBeDefined());
  await act(async () => {
    release?.();
    await loading;
  });
  // Shown rows never move; the late agent joins after them.
  await waitFor(() => expect(ids()).toEqual([theirs, mine]));
  library.dispose();
});

it("keeps Solo chat composers without Solo mode, like media comments, to members", async () => {
  vi.useFakeTimers();
  const t = setup();
  const people = vi.fn(async () => ({
    people: [{ pubkey: "e".repeat(64), name: "Outside" }],
    hasMore: false,
  }));
  const list = {
    status: "ready" as const,
    channels: [
      {
        id: "parent",
        name: "Conversation",
        channelType: "solo" as const,
        members: ["a".repeat(64)],
      },
    ],
  };
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
    channels: { ...t.session.channels, list: () => list },
  };
  // Neither surface passes inviteAgents, like a Solo chat media comment.
  const publish = vi.fn();
  render(
    <>
      <MentionPicker
        session={session}
        scope="test"
        channelId="parent"
        disabled={false}
        select={() => true}
      />
      <MentionCompletion
        session={session}
        scope="test"
        channelId="parent"
        observation={{ revision: 1, text: "@Out", start: 4, end: 4 }}
        publish={publish}
        query={{ start: 0, end: 4, query: "Out" }}
      />
    </>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Mention a member" }));
  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "Out" },
  });
  // Past the directory delay, so a search would have started.
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS * 2));
  expect(people).not.toHaveBeenCalled();
  expect(
    screen.queryByRole("button", { name: /Outside/ }),
  ).not.toBeInTheDocument();
  const result = publish.mock.lastCall?.[0] as CompletionResult | undefined;
  expect(result?.items.map((item) => item.label) ?? []).not.toContain(
    "Outside",
  );
  expect(result?.status).toBeUndefined();
});

it.each(["shared", "owner"] as const)(
  "offers directory people as references in a Solo chat's %s composer",
  async (mode) => {
    const t = setup(false);
    const outside = { pubkey: "e".repeat(64), name: "Outside" };
    const people = vi.fn(async () => ({ people: [outside], hasMore: false }));
    const session = {
      ...t.session,
      directMessages: { ...t.session.directMessages, people },
    };
    // A shared chat's composer invites agents; the owner's composer also
    // passes its roster of chat people and own agents.
    const publish = vi.fn();
    const surfaces = (
      <>
        <MentionPicker
          session={session}
          scope="test"
          channelId="parent"
          disabled={false}
          select={() => true}
          inviteAgents
        />
        <MentionCompletion
          session={session}
          scope="test"
          channelId="parent"
          observation={{ revision: 1, text: "@Out", start: 4, end: 4 }}
          publish={publish}
          query={{ start: 0, end: 4, query: "Out" }}
          inviteAgents
        />
      </>
    );
    render(
      mode === "owner" ? (
        <DraftMentionRoster.Provider
          value={{
            recipients: [
              { pubkey: t.member, name: "Member" },
              { pubkey: t.key, name: "Outside agent" },
            ],
          }}
        >
          {surfaces}
        </DraftMentionRoster.Provider>
      ) : (
        surfaces
      ),
    );
    await waitFor(() => expect(people).toHaveBeenCalled());
    const items = () =>
      (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items ?? [];
    await waitFor(() =>
      expect(items().find((item) => item.label === "Outside")?.detail).toBe(
        "Not in chat · Will not be notified",
      ),
    );
    // The viewer's own agent still joins when tagged.
    expect(items().find((item) => item.label === "Outside agent")?.detail).toBe(
      mode === "owner" ? undefined : "Adds to chat",
    );
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Mention a member" }));
    expect(
      screen.getByRole("searchbox", {
        name: "Search community people and agents",
      }),
    ).toBeInTheDocument();
    const row = await screen.findByRole("button", {
      name: rowName("Outside", "Not in chat · Will not be notified"),
    });
    expect(row).toHaveTextContent("Not in chat · Will not be notified");
  },
);

it("keeps a Solo owner's left-out members out of directory results", async () => {
  const t = setup(false);
  const stranger = "c".repeat(64);
  const list = {
    status: "ready" as const,
    channels: [
      {
        id: "parent",
        name: "Chat",
        channelType: "solo" as const,
        members: [t.member, stranger],
      },
    ],
  };
  // Someone else's agent is in the chat, so the owner's roster leaves it out.
  const people = vi.fn(async () => ({
    people: [
      { pubkey: stranger, name: "Outsider bot", isAgent: true as const },
      { pubkey: "e".repeat(64), name: "Outside" },
    ],
    hasMore: false,
  }));
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
    channels: { ...t.session.channels, list: () => list },
  };
  const publish = vi.fn();
  render(
    <DraftMentionRoster.Provider
      value={{ recipients: [{ pubkey: t.member, name: "Member" }] }}
    >
      <MentionCompletion
        session={session}
        scope="test"
        channelId="parent"
        observation={{ revision: 1, text: "@Out", start: 4, end: 4 }}
        publish={publish}
        query={{ start: 0, end: 4, query: "Out" }}
        inviteAgents
      />
    </DraftMentionRoster.Provider>,
  );
  const labels = () =>
    (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items.map(
      (item) => item.label,
    ) ?? [];
  await waitFor(() => expect(labels()).toContain("Outside"));
  expect(labels()).not.toContain("Outsider bot");
});

it("keeps the Solo agent menu to agents: it searches no directory", async () => {
  const t = setup(false);
  const people = vi.fn(async () => ({
    people: [{ pubkey: "e".repeat(64), name: "Outside" }],
    hasMore: false,
  }));
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
  } as unknown as RelaySession;
  const toggle = vi.fn();
  const menu = (
    <MentionPicker
      scope="scope"
      session={session}
      channelId="parent"
      disabled={false}
      inviteAgents
      audience={{
        recipients: [{ pubkey: t.key, name: "Outside agent" }],
        named: false,
        only: vi.fn(),
        toggle,
      }}
      select={() => true}
    />
  );
  const view = render(menu);
  const user = userEvent.setup();
  await user.click(
    screen.getByRole("button", {
      name: "Sending to Outside agent. Change agents",
    }),
  );
  await user.type(
    screen.getByRole("searchbox", { name: "Search members and agents" }),
    "Out",
  );
  // The same chat's inline completion does search the directory. Once its
  // result arrives, a search the menu had started would have returned too.
  const publish = vi.fn();
  view.rerender(
    <>
      {menu}
      <MentionCompletion
        session={session}
        scope="test"
        channelId="parent"
        observation={{ revision: 1, text: "@Out", start: 4, end: 4 }}
        publish={publish}
        query={{ start: 0, end: 4, query: "Out" }}
        inviteAgents
      />
    </>,
  );
  await waitFor(() =>
    expect(
      (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items.map(
        (item) => item.label,
      ),
    ).toContain("Outside"),
  );
  // A reference picked in the menu would go out with a message whose text
  // never names that person.
  expect(people).toHaveBeenCalledOnce();
  await screen.findByRole("button", {
    name: rowName("Outside agent", "Adds to chat when you send"),
  });
  expect(
    screen.queryByRole("button", { name: /^Outside(?!\s*agent)/ }),
  ).toBeNull();
  expect(toggle).not.toHaveBeenCalled();
  view.unmount();
  t.library.dispose();
});

it("offers an outside Solo choice only after a complete agent read, so a row never calls your agent a reference", async () => {
  const t = setup(false);
  // Carol is the viewer's agent, but only the agent read can say so.
  const carol = { pubkey: "e".repeat(64), name: "Carol" };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const library = createAgentLibrary(async () => {
    await gate;
    return { definitions: [], identities: [carol] };
  });
  const people = vi.fn(async () => ({ people: [carol], hasMore: false }));
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
    agentLibrary: library.queries,
    agentChoices: createAgentChoices({
      scope: "test",
      library: library.queries,
      signal: new AbortController().signal,
    }),
  } as unknown as RelaySession;
  const publish = vi.fn();
  render(
    <MentionCompletion
      session={session}
      scope="test"
      channelId="parent"
      observation={{ revision: 1, text: "@Car", start: 4, end: 4 }}
      publish={publish}
      query={{ start: 0, end: 4, query: "Car" }}
      inviteAgents
    />,
  );
  const carolRows = () =>
    publish.mock.calls.flatMap(
      ([result]) =>
        (result as CompletionResult | undefined)?.items.filter(
          (item) => item.label === "Carol",
        ) ?? [],
    );
  // The directory answers while the agent read is still loading.
  await waitFor(() => expect(people).toHaveBeenCalled());
  await act(() => people.mock.results[0]?.value);
  expect(session.agentChoices.snapshot().complete).toBe(false);
  expect(mentionAdmission(session, "parent", true)(carol.pubkey)).toBe(false);
  await act(async () => release());
  await waitFor(() => expect(carolRows().at(-1)?.detail).toBe("Adds to chat"));
  expect(carolRows().map((row) => row.detail)).not.toContain(
    "Not in chat · Will not be notified",
  );
  library.dispose();
  t.library.dispose();
});

it("offers directory people as references in a New chat's first message", async () => {
  // A New chat's id is not listed until it starts.
  const t = setup(null);
  const outside = { pubkey: "e".repeat(64), name: "Outside" };
  const people = vi.fn(async () => ({ people: [outside], hasMore: false }));
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
  } as unknown as RelaySession;
  const release = reserveSoloMentions(session, "parent");
  const publish = vi.fn();
  render(
    <DraftMentionRoster.Provider
      value={{ recipients: [{ pubkey: t.key, name: "Outside agent" }] }}
    >
      <MentionCompletion
        session={session}
        scope="test"
        channelId="parent"
        observation={{ revision: 1, text: "@Out", start: 4, end: 4 }}
        publish={publish}
        query={{ start: 0, end: 4, query: "Out" }}
        inviteAgents
      />
    </DraftMentionRoster.Provider>,
  );
  const items = () =>
    (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items ?? [];
  await waitFor(() =>
    expect(items().find((item) => item.label === "Outside")?.detail).toBe(
      "Not in chat · Will not be notified",
    ),
  );
  expect(items().map((item) => item.label)).toContain("Outside agent");
  // The pasted or chosen key is admitted only while the reservation holds.
  expect(mentionAdmission(session, "parent", true, [])(outside.pubkey)).toBe(
    true,
  );
  release();
  expect(mentionAdmission(session, "parent", true, [])(outside.pubkey)).toBe(
    false,
  );
  t.library.dispose();
});

it("keeps an agent a region's New chat leaves out of directory results, while people stay references", async () => {
  const t = setup(null);
  const outside = { pubkey: "e".repeat(64), name: "Outside" };
  // The directory finds the viewer's own agent too; the region refuses it.
  const people = vi.fn(async () => ({
    people: [
      { pubkey: t.key, name: "Outside agent", isAgent: true as const },
      outside,
    ],
    hasMore: false,
  }));
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
  } as unknown as RelaySession;
  const release = reserveSoloMentions(session, "parent");
  const publish = vi.fn();
  render(
    <DraftMentionRoster.Provider value={{ recipients: [] }}>
      <MentionCompletion
        session={session}
        scope="test"
        channelId="parent"
        observation={{ revision: 1, text: "@Out", start: 4, end: 4 }}
        publish={publish}
        query={{ start: 0, end: 4, query: "Out" }}
        inviteAgents
      />
    </DraftMentionRoster.Provider>,
  );
  const items = () =>
    (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items ?? [];
  await waitFor(() =>
    expect(items().find((item) => item.label === "Outside")?.detail).toBe(
      "Not in chat · Will not be notified",
    ),
  );
  expect(people).toHaveBeenCalled();
  expect(items().map((item) => item.label)).not.toContain("Outside agent");
  expect(mentionAdmission(session, "parent", true, [])(t.key)).toBe(false);
  release();
  t.library.dispose();
});

it("offers outside directory people in a DM, like a channel", async () => {
  const t = setup();
  const outside = { pubkey: "e".repeat(64), name: "Outside" };
  const people = vi.fn(async () => ({ people: [outside], hasMore: false }));
  const list = {
    status: "ready" as const,
    channels: [
      {
        id: "dm",
        name: "Conversation",
        channelType: "dm" as const,
        members: [t.member],
        participants: [t.member],
      },
    ],
  };
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
    channels: { ...t.session.channels, list: () => list },
  };
  const publish = vi.fn();
  render(
    <MentionCompletion
      session={session}
      scope="test"
      channelId="dm"
      observation={{ revision: 1, text: "@Out", start: 4, end: 4 }}
      publish={publish}
      query={{ start: 0, end: 4, query: "Out" }}
    />,
  );
  await waitFor(() => expect(people).toHaveBeenCalledTimes(1));
  await waitFor(() =>
    expect(
      (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items.map(
        (item) => item.label,
      ),
    ).toEqual(["Outside"]),
  );
  expect(
    (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items[0]
      ?.detail,
  ).toBe("Not in DM · Will not be notified");
});

it("labels outside directory people in the DM toolbar picker", async () => {
  const t = setup();
  const people = vi.fn(async () => ({
    people: [{ pubkey: "e".repeat(64), name: "Outside" }],
    hasMore: false,
  }));
  const list = {
    status: "ready" as const,
    channels: [
      {
        id: "dm",
        name: "Conversation",
        channelType: "dm" as const,
        members: [t.member],
        participants: [t.member],
      },
    ],
  };
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
    channels: { ...t.session.channels, list: () => list },
  };
  render(
    <MentionPicker
      session={session}
      scope="test"
      channelId="dm"
      disabled={false}
      select={() => true}
    />,
  );
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Mention a member" }));
  const row = await screen.findByRole("button", { name: /Outside/ });
  expect(row).toHaveTextContent("Not in DM · Will not be notified");
});

it("shows local rows before the directory, appends outside rows, and reuses settled pages", async () => {
  vi.useFakeTimers();
  const t = setup();
  const lara = { pubkey: "e".repeat(64), name: "Lara" };
  const larry = { pubkey: "f".repeat(64), name: "Larry Outside" };
  const pages = new Map<
    string,
    (value: {
      people: { pubkey: string; name: string }[];
      hasMore: boolean;
    }) => void
  >();
  const people = vi.fn(
    (query: string) =>
      new Promise<{
        people: { pubkey: string; name: string }[];
        hasMore: boolean;
      }>((resolve) => pages.set(query, resolve)),
  );
  const profiles = new Map([[t.member, { name: "Larkin" }]]);
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
    profiles: { ...t.session.profiles, snapshot: () => profiles },
  };
  const publish = vi.fn();
  const props = {
    session,
    scope: "test",
    channelId: "parent",
    observation: { revision: 1, text: "@La", start: 3, end: 3 },
    publish,
  };
  const last = () => publish.mock.lastCall?.[0] as CompletionResult | undefined;
  const labels = () => last()?.items.map((item) => item.label);
  const view = render(
    <MentionCompletion {...props} query={{ start: 0, end: 3, query: "La" }} />,
  );
  // The member is usable before the network search starts or settles.
  expect(labels()).toEqual(["Larkin"]);
  expect(last()?.status).toBe("Searching community…");
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(people).toHaveBeenCalledTimes(1);
  // A truncated page: a longer query cannot be read out of it, so it searches.
  await act(async () =>
    pages.get("La")?.({ people: [lara, larry], hasMore: true }),
  );
  expect(labels()).toEqual(["Larkin", "Lara", "Larry Outside"]);
  expect(last()?.status).toBeUndefined();
  // A new query keeps still-matching people from the last page while it loads.
  view.rerender(
    <MentionCompletion
      {...props}
      query={{ start: 0, end: 4, query: "Larr" }}
    />,
  );
  expect(labels()).toEqual(["Larry Outside"]);
  expect(last()?.status).toBe("Searching community…");
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(people).toHaveBeenCalledTimes(2);
  const newer = { pubkey: "d".repeat(64), name: "Larry Newer" };
  await act(async () =>
    pages.get("Larr")?.({ people: [newer, larry], hasMore: false }),
  );
  // Appended below, never inserted above a visible row.
  expect(labels()).toEqual(["Larry Outside", "Larry Newer"]);
  // Returning to a settled query is instant and does not read again.
  view.rerender(
    <MentionCompletion {...props} query={{ start: 0, end: 3, query: "La" }} />,
  );
  expect(labels()).toEqual(["Larkin", "Lara", "Larry Outside"]);
  expect(last()?.status).toBeUndefined();
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(people).toHaveBeenCalledTimes(2);
});

it("waits for a typing pause before reading the directory", async () => {
  const t = setup();
  const people = vi.fn(async () => ({ people: [], hasMore: false }));
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
  };
  const props = {
    session,
    scope: "test",
    channelId: "parent",
    observation: { revision: 1, text: "@Out", start: 4, end: 4 },
    publish: vi.fn(),
  };
  const view = render(
    <MentionCompletion {...props} query={{ start: 0, end: 2, query: "O" }} />,
  );
  for (const query of ["Ou", "Out"])
    view.rerender(
      <MentionCompletion {...props} query={{ start: 0, end: 4, query }} />,
    );
  await waitFor(() => expect(people).toHaveBeenCalledTimes(1));
  expect(people).toHaveBeenCalledWith("Out", 1, expect.any(AbortSignal));
});

it("ignores a late directory result after the query changes and retries the current failure", async () => {
  const t = setup();
  let release = (_result: {
    people: { pubkey: string; name: string }[];
    hasMore: boolean;
  }) => {};
  const old = new Promise<{
    people: { pubkey: string; name: string }[];
    hasMore: boolean;
  }>((resolve) => {
    release = resolve;
  });
  const people = vi
    .fn()
    .mockReturnValueOnce(old)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({
      people: [{ pubkey: "e".repeat(64), name: "New person" }],
      hasMore: false,
    });
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
  };
  const publish = vi.fn();
  const props = {
    session,
    scope: "test",
    channelId: "parent",
    observation: { revision: 1, text: "@Old", start: 4, end: 4 },
    publish,
  };
  const view = render(
    <MentionCompletion {...props} query={{ start: 0, end: 4, query: "Old" }} />,
  );
  // Directory reads wait for a typing pause, so let the old query start first.
  await waitFor(() => expect(people).toHaveBeenCalledTimes(1));
  view.rerender(
    <MentionCompletion {...props} query={{ start: 0, end: 4, query: "New" }} />,
  );
  await waitFor(() =>
    expect(
      (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.status,
    ).toMatch(/Could not search community/),
  );
  await act(async () =>
    release({
      people: [{ pubkey: "f".repeat(64), name: "Old person" }],
      hasMore: false,
    }),
  );
  expect(
    (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items,
  ).toEqual([]);
  act(() => {
    (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.retry?.();
  });
  await waitFor(() =>
    expect(
      (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items.map(
        (item) => item.label,
      ),
    ).toEqual(["New person"]),
  );
});

it("keeps installed rows and fresh authorization through rename, removal, arrivals and archive Retry", async () => {
  const test = setup();
  const a = "a".repeat(64),
    b = "b".repeat(64),
    c = "c".repeat(64);
  let profiles = new Map([
    [a, { name: "Alpha" }],
    [b, { name: "Beta" }],
    [c, { name: "Aaron Bee" }],
  ]);
  let list = {
    status: "ready" as const,
    channels: [{ id: "parent", name: "Parent", members: [a, b] }],
  };
  let archive = { status: "ready" as const, archived: [] as string[] };
  const listeners = new Set<() => void>();
  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  };
  const refresh = vi.fn(async () => {
    for (const fn of listeners) fn();
  });
  const session = {
    ...test.session,
    channels: {
      ...test.session.channels,
      list: () => list,
      subscribeList: subscribe,
    },
    profiles: { ...test.session.profiles, snapshot: () => profiles, subscribe },
    archives: {
      snapshot: () => archive,
      subscribe,
      state: (key: string) =>
        archive.archived.includes(key) ? "archived" : "not-archived",
      ensure: async () => {},
      refresh,
      writable: false,
      supported: true,
      consent: vi.fn(),
      request: vi.fn(),
    },
  } as RelaySession;
  let result: CompletionResult | undefined;
  const publish = (value: CompletionResult) => {
    result = value;
    return () => {};
  };
  const props = {
    session,
    scope: "test",
    channelId: "parent",
    observation: { revision: 1, text: "@", start: 1, end: 1 },
    query: { start: 0, end: 1, query: "" },
    publish,
  };
  const view = render(<MentionCompletion {...props} />);
  expect(result?.items.map((i) => i.id)).toEqual([a, b]);
  const original = result?.items[0];
  act(() => {
    profiles = new Map([
      [a, { name: "Zeta" }],
      [b, { name: "Beta" }],
      [c, { name: "Aaron Bee" }],
    ]);
    for (const fn of listeners) fn();
  });
  expect(result?.items.map((i) => i.id)).toEqual([a, b]);
  expect(result?.items[0]?.label).toBe("Zeta");
  expect(result?.items[0]?.edit).toEqual({
    mention: { pubkey: a, name: "Zeta" },
  });
  act(() => {
    list = {
      ...list,
      channels: [{ id: "parent", name: "Parent", members: [b, c] }],
    };
    // Selection sees the new source even before subscriber callbacks/render.
    expect(original?.canSelect?.("Enter")).toBe(false);
    for (const fn of listeners) fn();
  });
  expect(result?.items.map((i) => i.id)).toEqual([a, b]);
  expect(result?.items[0]?.disabled).toBeTruthy();
  act(() => {
    archive = { ...archive, archived: [b] };
    for (const fn of listeners) fn();
  });
  expect(result?.items[1]?.disabled).toBe("Archived");
  await act(() => refresh());
  expect(result?.items.map((i) => i.id)).toEqual([a, b]);
  view.rerender(
    <MentionCompletion {...props} query={{ start: 0, end: 2, query: "a" }} />,
  );
  expect(result?.items.map((i) => i.id)).toEqual([c]);
  view.rerender(
    <MentionCompletion
      {...props}
      query={{ start: 0, end: 8, query: "Aaron B" }}
    />,
  );
  expect(result?.items.map((i) => i.id)).toEqual([c]);
  act(() => {
    list = {
      ...list,
      channels: [{ id: "parent", name: "Parent", members: [] }],
    };
    for (const fn of listeners) fn();
  });
  expect(result?.items.map((i) => i.id)).toEqual([c]);
  expect(result?.items[0]?.disabled).toBeTruthy();
  view.unmount();
  test.library.dispose();
});

it("retains button rows while disabling an archived member, then hides it on reopen", async () => {
  const test = setup(),
    user = userEvent.setup(),
    select = vi.fn(() => true);
  let archive = { status: "ready" as const, archived: [] as string[] };
  const listeners = new Set<() => void>();
  const session = {
    ...test.session,
    archives: {
      snapshot: () => archive,
      state: (key: string) =>
        archive.archived.includes(key) ? "archived" : "not-archived",
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
      ensure: async () => {},
      refresh: async () => {},
      writable: false,
      supported: true,
      consent: vi.fn(),
      request: vi.fn(),
    },
  } as RelaySession;
  render(
    <MentionPicker
      session={session}
      scope="test"
      channelId="parent"
      disabled={false}
      select={select}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Mention a member" }));
  const row = screen.getByRole("button", { name: rowName("Member") });
  act(() => {
    archive = { ...archive, archived: ["a".repeat(64)] };
    for (const fn of listeners) fn();
  });
  expect(row).toBeDisabled();
  await user.click(row);
  expect(select).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Mention a member" }));
  await user.click(screen.getByRole("button", { name: "Mention a member" }));
  expect(
    screen.queryByRole("button", { name: /^Member/ }),
  ).not.toBeInTheDocument();
  test.library.dispose();
});

it("offers usable partial agent choices without waiting for another source", async () => {
  const test = setup();
  const snapshot = {
    ...test.session.agentChoices.snapshot(),
    status: "ready" as const,
    pending: true,
    complete: false,
    identities: [
      { pubkey: "f".repeat(64), name: "Ready Agent", managed: true },
    ],
  };
  const session = {
    ...test.session,
    agentChoices: { ...test.session.agentChoices, snapshot: () => snapshot },
  };
  const view = render(
    <MentionPicker
      session={session}
      scope="test"
      channelId="parent"
      disabled={false}
      inviteAgents
      select={() => true}
    />,
  );
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Mention a member" }));
  expect(
    await screen.findByRole("button", {
      name: rowName("Ready Agent", "Adds to channel when you send"),
    }),
  ).toBeEnabled();
  view.unmount();
  test.library.dispose();
});

it("archived identities leave completion and return on unarchive; the viewer is never hidden from themself", async () => {
  const test = setup();
  const publish = vi.fn();
  const rows = () =>
    (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items.map(
      (item) => [item.label, item.disabled],
    );
  const props = (query: string) => ({
    scope: "test",
    channelId: "parent",
    observation: {
      revision: 1,
      text: `@${query}`,
      start: query.length + 1,
      end: query.length + 1,
    },
    query: { start: 0, end: query.length + 1, query },
    publish,
  });
  const view = render(
    <MentionCompletion session={test.session} {...props("")} />,
  );
  expect(rows()).toEqual([["Member", undefined]]);
  // A shown row stays in place but cannot be chosen; the next query drops it.
  act(() => test.setArchived([test.member]));
  expect(rows()).toEqual([["Member", "Archived"]]);
  view.rerender(<MentionCompletion session={test.session} {...props("M")} />);
  expect(rows()).toEqual([]);
  // Unarchive returns the row on the next query; installed rows never grow.
  act(() => test.setArchived([]));
  view.rerender(<MentionCompletion session={test.session} {...props("Me")} />);
  expect(rows()).toEqual([["Member", undefined]]);
  act(() => test.setArchived([test.member]));
  view.rerender(
    <MentionCompletion
      session={{ ...test.session, viewer: test.member }}
      {...props("Mem")}
    />,
  );
  expect(rows()).toEqual([["Member", undefined]]);
  test.library.dispose();
});

it("closes prose after an unknown name without status or recovery, and skips searches a complete empty prefix refutes", async () => {
  const t = setup();
  const people = vi.fn(async (query: string) => ({
    people: query.startsWith("Ou")
      ? [{ pubkey: "e".repeat(64), name: "Outside" }]
      : [],
    hasMore: false,
  }));
  const uncached = new Map();
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
    // A failed names read offers recovery for prose to retire.
    profiles: {
      ...t.session.profiles,
      snapshot: () => uncached,
      ensure: async () => {
        throw new Error("relay unavailable");
      },
    },
  };
  const publish = vi.fn();
  const last = () => publish.mock.lastCall?.[0] as CompletionResult | undefined;
  const complete = (query: string) => (
    <MentionCompletion
      session={session}
      scope="test"
      channelId="parent"
      observation={{
        revision: 1,
        text: `@${query}`,
        start: query.length + 1,
        end: query.length + 1,
      }}
      query={{ start: 0, end: query.length + 1, query }}
      publish={publish}
    />
  );
  const view = render(complete("Zed"));
  await waitFor(() => expect(people).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(last()?.retry).toBeDefined());
  for (const prose of ["Zed ", "Zed is", "Zed is typing"]) {
    view.rerender(complete(prose));
    await waitFor(() => expect(last()).toEqual({ items: [] }));
  }
  expect(people).toHaveBeenCalledTimes(1);
  view.rerender(complete("Out"));
  await waitFor(() =>
    expect(people).toHaveBeenLastCalledWith("Out", 1, expect.any(AbortSignal)),
  );
  await waitFor(() =>
    expect(last()?.items.map((item) => item.label)).toEqual(["Outside"]),
  );
  // The complete page for `Out` already answers every query extending it:
  // `Outside ` is its one name plus a trailing space, prose, with no read.
  view.rerender(complete("Outside "));
  await waitFor(() => expect(last()).toEqual({ items: [] }));
  expect(people).toHaveBeenCalledTimes(2);
});

function directoryCompletion(people: RelaySessionPeople) {
  const t = setup();
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
  };
  const publish = vi.fn();
  const last = () => publish.mock.lastCall?.[0] as CompletionResult | undefined;
  const complete = (query: string) => (
    <MentionCompletion
      session={session}
      scope="test"
      channelId="parent"
      observation={{
        revision: 1,
        text: `@${query}`,
        start: query.length + 1,
        end: query.length + 1,
      }}
      query={{ start: 0, end: query.length + 1, query }}
      publish={publish}
    />
  );
  return { last, complete, session };
}
type RelaySessionPeople = (
  query: string,
) => Promise<{ people: { pubkey: string; name: string }[]; hasMore: boolean }>;

it("keeps already-read directory people at one character without searching", async () => {
  vi.useFakeTimers();
  const people = vi.fn<RelaySessionPeople>(async () => ({
    people: [
      { pubkey: "e".repeat(64), name: "Mark Outsider" },
      { pubkey: "f".repeat(64), name: "Zed Outsider" },
    ],
    hasMore: false,
  }));
  const { last, complete } = directoryCompletion(people);
  const view = render(complete(""));
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(people).toHaveBeenCalledExactlyOnceWith("", 1, expect.anything());
  // One character is too short to search: the listing stays, filtered.
  view.rerender(complete("m"));
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(people).toHaveBeenCalledTimes(1);
  const labels = last()?.items.map((item) => item.label);
  expect(labels).toContain("Mark Outsider");
  expect(labels).not.toContain("Zed Outsider");
  expect(last()?.status).not.toBe("Searching community…");
  view.rerender(complete("ma"));
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(people).toHaveBeenLastCalledWith("ma", 1, expect.anything());
});

it("Space does not select a one-character name a truncated listing could continue", async () => {
  vi.useFakeTimers();
  const people = vi.fn<RelaySessionPeople>(async () => ({
    people: [{ pubkey: "e".repeat(64), name: "Q" }],
    hasMore: true,
  }));
  const { last, complete } = directoryCompletion(people);
  const view = render(complete(""));
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  view.rerender(complete("q"));
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(last()?.items.map((item) => item.label)).toContain("Q");
  // An unread page may hold "Q Smith", and no search for `q` ran.
  expect(last()?.spaceId).toBeUndefined();
  expect(people).toHaveBeenCalledTimes(1);
});

it("answers a longer query from the complete page already read for its prefix, with no read and no typing pause", async () => {
  vi.useFakeTimers();
  const people = vi.fn<RelaySessionPeople>(async () => ({
    people: [
      { pubkey: "e".repeat(64), name: "Mary Jane" },
      { pubkey: "f".repeat(64), name: "Mark" },
    ],
    hasMore: false,
  }));
  const { last, complete } = directoryCompletion(people);
  const view = render(complete("Mar"));
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(people).toHaveBeenCalledTimes(1);
  expect(last()?.items.map((item) => item.label)).toEqual([
    "Mark",
    "Mary Jane",
  ]);
  // Every match for `Mary J` is on the complete page for `Mar`: the page is
  // settled on the keystroke, so the multi-word query is admitted at once.
  view.rerender(complete("Mary J"));
  expect(last()?.items.map((item) => item.label)).toEqual(["Mary Jane"]);
  expect(last()?.status).toBeUndefined();
  expect(last()?.spacePending).toBeUndefined();
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(people).toHaveBeenCalledTimes(1);
  // Space decides over the derived page, as over the page itself.
  view.rerender(complete("Mary Jane"));
  expect(last()?.spaceId).toBe("e".repeat(64));
  expect(last()?.spacePending).toBeUndefined();
  expect(people).toHaveBeenCalledTimes(1);
});

it("still searches a longer query when the page read for its prefix was truncated", async () => {
  vi.useFakeTimers();
  const people = vi.fn<RelaySessionPeople>(async (query) => ({
    people: [{ pubkey: "e".repeat(64), name: "Mary Jane" }],
    hasMore: query === "Mar",
  }));
  const { last, complete } = directoryCompletion(people);
  const view = render(complete("Mar"));
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(last()?.status).toBeUndefined();
  // A truncated page may have left a match out: it answers only its own query.
  view.rerender(complete("Mary J"));
  expect(last()?.status).toBe("Searching community…");
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(people).toHaveBeenCalledTimes(2);
  expect(people).toHaveBeenLastCalledWith("Mary J", 1, expect.any(AbortSignal));
  expect(last()?.status).toBeUndefined();
  expect(last()?.items.map((item) => item.label)).toEqual(["Mary Jane"]);
});

it("does not answer a name search from the listing read for an empty query", async () => {
  vi.useFakeTimers();
  const people = vi.fn<RelaySessionPeople>(async () => ({
    people: [{ pubkey: "e".repeat(64), name: "Mira Everly" }],
    hasMore: false,
  }));
  const { last, complete } = directoryCompletion(people);
  // A pause on `@` lists the community; fewer than 15 profiles completes it.
  const view = render(complete(""));
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(people).toHaveBeenCalledExactlyOnceWith(
    "",
    1,
    expect.any(AbortSignal),
  );
  // The listing is a prefix of every query but is not a name search: a
  // member who joins or renames after it must still be found by name.
  view.rerender(complete("mir"));
  expect(last()?.status).toBe("Searching community…");
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(people).toHaveBeenCalledTimes(2);
  expect(people).toHaveBeenLastCalledWith("mir", 1, expect.any(AbortSignal));
  expect(last()?.items.map((item) => item.label)).toEqual(["Mira Everly"]);
  // The finished name search still answers the queries extending it.
  view.rerender(complete("mira"));
  expect(last()?.status).toBeUndefined();
  expect(last()?.items.map((item) => item.label)).toEqual(["Mira Everly"]);
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(people).toHaveBeenCalledTimes(2);
});

it("a retry searches afresh when a complete page for a prefix of the query was cached meanwhile", async () => {
  const people = vi
    .fn<RelaySessionPeople>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({
      people: [{ pubkey: "e".repeat(64), name: "Mira Everly" }],
      hasMore: false,
    });
  const { last, complete, session } = directoryCompletion(people);
  render(complete("mira e"));
  await waitFor(() =>
    expect(last()?.status).toBe(
      "Could not search community people. Retry to refresh.",
    ),
  );
  // Another consumer of the session (a thread composer, or the pending-
  // mention resolver) reads the complete page for `mira` meanwhile.
  await fetchMentionDirectoryPage(session, "mira", AbortSignal.timeout(1000));
  expect(people).toHaveBeenCalledTimes(2);
  // Retry asked for a read: it must not derive from that page, which the
  // chooser could not show, but read `mira e` again and render its page.
  act(() => last()?.retry?.());
  await waitFor(() => expect(people).toHaveBeenCalledTimes(3));
  expect(people).toHaveBeenLastCalledWith("mira e", 1, expect.any(AbortSignal));
  await waitFor(() =>
    expect(last()?.items.map((item) => item.label)).toEqual(["Mira Everly"]),
  );
  expect(last()?.status).toBeUndefined();
  expect(last()?.retry).toBeUndefined();
});

it("scopes a retry to its query: later queries derive from a cached prefix page and a refuted prefix again, while that query still reads afresh", async () => {
  vi.useFakeTimers();
  const offline = new Error("offline");
  const people = vi
    .fn<RelaySessionPeople>()
    .mockRejectedValueOnce(offline)
    .mockRejectedValueOnce(offline)
    .mockImplementation(async (query) => ({
      people: query.startsWith("mira")
        ? [{ pubkey: "e".repeat(64), name: "Mira Everly" }]
        : query.startsWith("luc")
          ? [{ pubkey: "f".repeat(64), name: "Lucy Lu" }]
          : [],
      hasMore: false,
    }));
  const { last, complete, session } = directoryCompletion(people);
  const failed = "Could not search community people. Retry to refresh.";
  // The picker keeps one hook mounted across openings: one instance sees
  // every query of the session.
  const view = render(complete("mira e"));
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(last()?.status).toBe(failed);
  // Still offline: the retry fails too and Retry stays offered.
  act(() => last()?.retry?.());
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(people).toHaveBeenCalledTimes(2);
  expect(last()?.status).toBe(failed);
  // Other consumers of the session settle complete `luc` and `mira` pages and
  // then an empty `zed` search meanwhile (a read clears the refuted prefix,
  // so the empty search comes last).
  const signal = new AbortController().signal;
  await fetchMentionDirectoryPage(session, "luc", signal);
  await fetchMentionDirectoryPage(session, "mira", signal);
  await fetchMentionDirectoryPage(session, "zed", signal);
  expect(people).toHaveBeenCalledTimes(5);
  // The retry was `mira e`'s. `lucy` is answered from the `luc` page on the
  // keystroke, and `zedd` is refuted by the empty `zed` search; neither reads.
  view.rerender(complete("lucy"));
  expect(last()?.status).toBeUndefined();
  expect(last()?.items.map((item) => item.label)).toEqual(["Lucy Lu"]);
  view.rerender(complete("zedd"));
  expect(last()?.status).not.toBe("Searching community…");
  expect(last()?.items).toEqual([]);
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(people).toHaveBeenCalledTimes(5);
  // Back on `mira e`, the asked-for read is still owed: its failure and
  // Retry stand, and a second Retry reads `mira e` afresh rather than
  // deriving it from the complete `mira` page.
  view.rerender(complete("mira e"));
  expect(last()?.status).toBe(failed);
  act(() => last()?.retry?.());
  await act(() => vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS));
  expect(people).toHaveBeenCalledTimes(6);
  expect(people).toHaveBeenLastCalledWith("mira e", 1, expect.any(AbortSignal));
  expect(last()?.status).toBeUndefined();
  expect(last()?.items.map((item) => item.label)).toEqual(["Mira Everly"]);
});

it("an empty partial-key search does not refute an exact-key lookup, which lists only the key's owner", async () => {
  const key = "9".repeat(64);
  const people = vi.fn(async (query: string) => ({
    people: query === key ? [{ pubkey: key, name: "Keyholder" }] : [],
    hasMore: false,
  }));
  const { last, complete } = directoryCompletion(people);
  const view = render(complete("9".repeat(10)));
  await waitFor(() => expect(people).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(last()?.items).toEqual([]));
  view.rerender(complete(key));
  // The empty partial-key page does not refute the exact-key author lookup.
  await waitFor(() =>
    expect(people).toHaveBeenLastCalledWith(key, 1, expect.any(AbortSignal)),
  );
  // A complete key matches its owner; the partial key above matched no one.
  await waitFor(() =>
    expect(last()?.items.map((item) => item.label)).toEqual(["Keyholder"]),
  );
});

it("a failed multi-word directory search keeps its error and retry", async () => {
  const people = vi
    .fn<RelaySessionPeople>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({
      people: [{ pubkey: "f".repeat(64), name: "Mary Jane" }],
      hasMore: false,
    });
  const { last, complete } = directoryCompletion(people);
  render(complete("Mary J"));
  await waitFor(() =>
    expect(last()?.status).toBe(
      "Could not search community people. Retry to refresh.",
    ),
  );
  act(() => last()?.retry?.());
  await waitFor(() =>
    expect(last()?.items.map((item) => item.label)).toEqual(["Mary Jane"]),
  );
});

it("a fresh search for a refuted name searches again, and non-word text refutes nothing", async () => {
  let published = false;
  const people = vi.fn(async (query: string) => ({
    people: [
      ...(published && query.startsWith("Zed")
        ? [{ pubkey: "9".repeat(64), name: "Zed" }]
        : []),
      ...(query.startsWith("🐝 B")
        ? [{ pubkey: "8".repeat(64), name: "🐝 Buzz Bot" }]
        : []),
    ],
    hasMore: false,
  }));
  const { last, complete } = directoryCompletion(people);
  const view = render(complete("Zed"));
  await waitFor(() => expect(people).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(last()?.items).toEqual([]));
  view.unmount();
  published = true;
  const fresh = render(complete("Zed"));
  await waitFor(() =>
    expect(last()?.items.map((item) => item.label)).toEqual(["Zed"]),
  );
  fresh.rerender(complete("🐝"));
  await waitFor(() =>
    expect(people).toHaveBeenLastCalledWith("🐝", 1, expect.any(AbortSignal)),
  );
  await waitFor(() => expect(last()?.items).toEqual([]));
  fresh.rerender(complete("🐝 B"));
  await waitFor(() =>
    expect(last()?.items.map((item) => item.label)).toEqual(["🐝 Buzz Bot"]),
  );
});

it("uses base matches and visible lexical ties for Fizz in both chooser surfaces", async () => {
  const test = setup();
  const rows = [
    { key: "3".repeat(64), name: "Fast Fizz", label: "Fast Fizz" },
    { key: "0".repeat(64), name: "Fizz", label: "baxen’s Fizz · oncp" },
    { key: "4".repeat(64), name: "Fizz", label: "baxen’s Fizz · s03j" },
    { key: "5".repeat(64), name: "Fizz", label: "Kenny Lopez’s Fizz" },
    { key: "b".repeat(64), name: "Fizz", label: "baxen’s Fizz · 4prr" },
    { key: "c".repeat(64), name: "Fizz", label: "baxen’s Fizz · 06pl" },
  ];
  const profiles = new Map(
    rows.map((row) => [row.key, { name: row.name, isAgent: true as const }]),
  );
  const list = {
    status: "ready" as const,
    channels: [
      { id: "parent", name: "Parent", members: rows.map((row) => row.key) },
    ],
  };
  const names = test.session.names;
  if (!names) throw new Error("Missing fixture name service");
  const session = {
    ...test.session,
    profiles: { ...test.session.profiles, snapshot: () => profiles },
    channels: { ...test.session.channels, list: () => list },
    names: {
      ...names,
      resolve: (key: string) => rows.find((row) => row.key === key)?.label,
      scope: () => (key: string) => {
        const name = rows.find((row) => row.key === key)?.label;
        return name ? { name, source: "agent-directory" as const } : undefined;
      },
    },
  } satisfies RelaySession;
  const expected = [rows[5], rows[4], rows[1], rows[2], rows[3], rows[0]].map(
    (row) => row?.label,
  );
  const publish = vi.fn();
  const view = render(
    <MentionCompletion
      session={session}
      scope="test"
      channelId="parent"
      observation={{ revision: 1, text: "@fizz", start: 5, end: 5 }}
      query={{ start: 0, end: 5, query: "fizz" }}
      publish={publish}
    />,
  );
  expect(
    (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items.map(
      (item) => item.label,
    ),
  ).toEqual(expected);
  view.unmount();
  render(
    <MentionPicker
      session={session}
      scope="test"
      channelId="parent"
      disabled={false}
      select={() => true}
    />,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Mention a member" }));
  await user.type(screen.getByRole("searchbox"), "fizz");
  expect(rowsInOrder(rows.map((row) => row.label))).toEqual(expected);
  test.library.dispose();
});

it("completes a full public key only to its owner in either menu, never a partial key", async () => {
  const test = setup();
  const key =
    "150b20bdf6130418df9239dd1bd082c71612c8d653b47c277200365b9be215dc";
  const honey = "f".repeat(64);
  const unnamed = "e".repeat(64);
  const profiles = new Map([
    [key, { name: "Bad Janet" }],
    [honey, { name: "Honey" }],
  ]);
  const list = {
    status: "ready" as const,
    channels: [
      { id: "parent", name: "Parent", members: [key, honey, unnamed] },
    ],
  };
  const session = {
    ...test.session,
    profiles: { ...test.session.profiles, snapshot: () => profiles },
    channels: { ...test.session.channels, list: () => list },
  } satisfies RelaySession;
  const publish = vi.fn();
  const props = {
    session,
    scope: "test",
    channelId: "parent",
    observation: { revision: 1, text: "@h", start: 2, end: 2 },
    query: { start: 0, end: 2, query: "h" },
    publish,
  };
  const view = render(<MentionCompletion {...props} />);
  const ids = () =>
    (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items.map(
      (item) => item.id,
    );
  expect(ids()).toEqual([honey]);
  view.rerender(
    <MentionCompletion {...props} query={{ start: 0, end: 65, query: key }} />,
  );
  expect(ids()).toEqual([key]);
  view.rerender(
    <MentionCompletion {...props} query={{ start: 0, end: 4, query: "eee" }} />,
  );
  expect(ids()).toEqual([]);
  view.unmount();
  render(
    <MentionPicker
      session={session}
      scope="test"
      channelId="parent"
      disabled={false}
      select={() => true}
    />,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Mention a member" }));
  await user.type(screen.getByRole("searchbox"), "h");
  expect(screen.queryByRole("button", { name: /^Bad Janet/ })).toBeNull();
  expect(screen.getByRole("button", { name: rowName("Honey") })).toBeVisible();
  await user.clear(screen.getByRole("searchbox"));
  await user.type(screen.getByRole("searchbox"), key);
  expect(
    screen.getByRole("button", { name: rowName("Bad Janet") }),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: rowName("Honey") })).toBeNull();
  test.library.dispose();
});

it("keeps still-matching directory people across the inline host's per-keystroke remount", async () => {
  // jsdom has no layout; the host positions its popup with these.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const t = setup();
  const larry = { pubkey: "f".repeat(64), name: "Larry Outside" };
  const lara = { pubkey: "e".repeat(64), name: "Lara" };
  const resolvers = new Map<
    string,
    (value: { people: (typeof larry)[]; hasMore: boolean }) => void
  >();
  const people = vi.fn(
    (query: string) =>
      new Promise<{ people: (typeof larry)[]; hasMore: boolean }>((resolve) =>
        resolvers.set(query, resolve),
      ),
  );
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
  } as unknown as RelaySession;
  // The real mention provider behind the real host, which keys each provider
  // mount by observation revision and query.
  const provider: Contribution<ComposerCompletion> = {
    id: "typeahead",
    key: "buzz.mentions/typeahead",
    pluginId: "buzz.mentions",
    endKeys: MENTION_END_KEYS,
    style: "mention",
    revision: "1",
    title: "Mention",
    match: ({ text, start }) => mentionQuery(text, start),
    component: MentionCompletion,
  };
  // The real bundled provider, so the agent mark still draws.
  bundledContribution(provider);
  const providers = [provider];
  const registry = { snapshot: () => providers, subscribe: () => () => {} };
  // The host reads only its attributes and position; valid() is stubbed.
  const input = document.createElement(
    "div",
  ) as unknown as ComposerInputElement;
  document.body.append(input);
  const editor = (observation: ComposerObservation) =>
    ({
      observation,
      valid: () => true,
      observe: () => {},
      invalidate: () => {},
      keys: { current: undefined },
      composing: { current: false },
    }) as unknown as CompletionEditor;
  const host = (revision: number, text: string) => (
    <ComposerCompletions
      registry={registry}
      editor={editor({ revision, text, start: text.length, end: text.length })}
      input={{ current: input }}
      replace={() => true}
      resolved={{ text, recipients: [] }}
      session={session}
      scope="test"
      channelId="parent"
    />
  );
  const options = () =>
    screen.queryAllByRole("option").map((option) => option.textContent);
  const view = render(host(1, "@La"));
  await waitFor(() =>
    expect(people).toHaveBeenCalledWith("La", 1, expect.anything()),
  );
  // A truncated page, so the longer query below searches rather than reads it.
  await act(async () =>
    resolvers.get("La")?.({ people: [lara, larry], hasMore: true }),
  );
  await waitFor(() =>
    expect(options()).toEqual([
      expect.stringContaining("Lara"),
      expect.stringContaining("Larry Outside"),
    ]),
  );
  // Each keystroke remounts the provider. The still-matching person stays
  // while the new search waits and loads; the non-matching one leaves.
  view.rerender(host(2, "@Lar"));
  view.rerender(host(3, "@Larr"));
  expect(options()).toEqual([expect.stringContaining("Larry Outside")]);
  expect(screen.getByRole("status")).toHaveTextContent("Searching community…");
  await waitFor(() =>
    expect(people).toHaveBeenCalledWith("Larr", 1, expect.anything()),
  );
  expect(options()).toEqual([expect.stringContaining("Larry Outside")]);
  // A different `@` token is a new chooser lifetime and starts clean.
  view.rerender(host(4, "@Larr @Bo"));
  expect(options()).toEqual([]);
  input.remove();
  vi.unstubAllGlobals();
});

it("the persistent toolbar picker reads an empty search again after close and reopen", async () => {
  let published = false;
  const people = vi.fn(async () => ({
    people: published ? [{ pubkey: "9".repeat(64), name: "Zed" }] : [],
    hasMore: false,
  }));
  const t = setup();
  const session = {
    ...t.session,
    directMessages: { ...t.session.directMessages, people },
  };
  render(
    <MentionPicker
      session={session}
      scope="test"
      channelId="parent"
      disabled={false}
      select={() => true}
    />,
  );
  const user = userEvent.setup();
  const trigger = screen.getByRole("button", { name: "Mention a member" });
  await user.click(trigger);
  await user.type(screen.getByRole("searchbox"), "Zed");
  await waitFor(() =>
    expect(people).toHaveBeenCalledWith("Zed", 1, expect.any(AbortSignal)),
  );
  const calls = people.mock.calls.length;
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("searchbox")).toBeNull());
  published = true;
  // The picker stays mounted while closed, so this is the same hook instance.
  await user.click(trigger);
  const search = screen.getByRole("searchbox");
  if ((search as HTMLInputElement).value !== "Zed") {
    await user.clear(search);
    await user.type(search, "Zed");
  }
  await waitFor(() => expect(people.mock.calls.length).toBeGreaterThan(calls));
  expect(people).toHaveBeenLastCalledWith("Zed", 1, expect.any(AbortSignal));
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: rowName("Zed", "Not in channel") }),
    ).toBeTruthy(),
  );
  t.library.dispose();
});

it("qualifies namesakes in both menus", async () => {
  const t = setup();
  const member = "a".repeat(64),
    namesake = "c".repeat(64);
  const profiles = new Map([
    [member, { name: "Larry" }],
    [namesake, { name: "Larry" }],
  ]);
  const list = {
    status: "ready" as const,
    channels: [
      {
        id: "parent",
        name: "Parent",
        channelType: "stream" as const,
        members: [member, namesake],
      },
    ],
  };
  const session = {
    ...t.session,
    profiles: { ...t.session.profiles, snapshot: () => profiles },
    channels: { ...t.session.channels, list: () => list },
  };
  const names = bindNames(
    { profiles: session.profiles, agentLibrary: t.library.queries },
    { snapshot: () => [createAgentDirectory()], subscribe: () => () => {} },
  );
  const labels = [member, namesake].map(
    (key) => `Larry · ${npubEncode(key).slice(-4)}`,
  );
  const picker = (disabled: boolean) => (
    <MentionPicker
      scope="test"
      session={{ ...session, names }}
      channelId="parent"
      disabled={disabled}
      select={() => true}
    />
  );
  const view = render(picker(false));
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Mention a member" }));
  for (const label of labels)
    expect(
      await screen.findByRole("button", { name: rowName(label) }),
    ).toBeInTheDocument();
  view.unmount();
  const publish = vi.fn();
  render(
    <MentionCompletion
      session={{ ...session, names }}
      scope="test"
      channelId="parent"
      observation={{ revision: 1, text: "@Larry", start: 6, end: 6 }}
      query={{ start: 0, end: 6, query: "Larry" }}
      publish={publish}
    />,
  );
  await waitFor(() =>
    expect(
      (publish.mock.lastCall?.[0] as CompletionResult | undefined)?.items
        .map((item) => item.label)
        .sort(),
    ).toEqual([...labels].sort()),
  );
  names.dispose();
  t.library.dispose();
});

it("shows agent loading only without retained mention choices", async () => {
  const test = setup();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = vi.fn(async () => {
    await gate;
    return {
      definitions: [],
      identities: [{ pubkey: test.key, name: "Outside agent" }],
    };
  });
  const library = createAgentLibrary(read);
  const session = {
    ...test.session,
    agentChoices: createAgentChoices({
      scope: "test",
      library: library.queries,
      signal: new AbortController().signal,
    }),
  };
  const view = render(
    <MentionPicker
      session={session}
      scope="test"
      channelId="parent"
      disabled={false}
      inviteAgents
      select={() => true}
    />,
  );
  try {
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Mention a member" }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    expect(session.agentChoices.snapshot().status).toBe("loading");
    // A cold agent read does not hide the already-known channel member.
    expect(
      screen.getByRole("button", { name: rowName("Member") }),
    ).toBeVisible();
    expect(screen.queryByText("Loading agents…")).not.toBeInTheDocument();
    await act(async () => release());
    await waitFor(() =>
      expect(session.agentChoices.snapshot().status).toBe("ready"),
    );
    expect(await outsideRow()).toBeEnabled();
  } finally {
    await act(async () => release());
    view.unmount();
    library.dispose();
    test.library.dispose();
  }
});

function teamFixture(
  agents?: string[],
  options: {
    status?: "ready" | "loading" | "error";
    query?: string;
    invite?: boolean;
    dm?: boolean;
    missingRoster?: boolean;
  } = {},
) {
  const h = setup();
  let state = {
    status: options.status ?? "ready",
    entries: [
      {
        eventId: "head",
        createdAt: 1,
        record: {
          version: 1 as const,
          community: "fixture",
          deleted: false,
          value: {
            type: "team" as const,
            id: "court",
            name: "Member Team",
            agents: agents ?? [h.member, h.key],
          },
        },
      },
    ],
  };
  const listeners = new Set<() => void>();
  const channelKit: NonNullable<RelaySession["channelKit"]> = {
    available: true,
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ensure() {},
    async refresh() {},
    async save() {
      return "head";
    },
  };
  const list = {
    ...h.session.channels.list(),
    channels: h.session.channels.list().channels.map((channel) => {
      const { members, ...rest } = channel;
      return {
        ...rest,
        ...(members && !options.missingRoster ? { members } : {}),
        ...(options.dm ? { channelType: "dm" as const } : {}),
      };
    }),
  };
  const publish = vi.fn();
  const props = {
    session: {
      ...h.session,
      channelKit,
      channels: {
        ...h.session.channels,
        list: () => list,
      },
    },
    scope: "team-test",
    inviteAgents: options.invite,
    channelId: "parent",
    observation: { revision: 1, text: "@Member", start: 7, end: 7 },
    query: { start: 0, end: 7, query: options.query ?? "Member" },
    publish,
  };
  const view = render(<MentionCompletion {...props} />);
  const result = () =>
    publish.mock.lastCall?.[0] as CompletionResult | undefined;
  const choice = () => result()?.items.find((item) => item.id === "team:court");
  return {
    ...h,
    view,
    choice,
    result,
    change() {
      act(() => {
        state = {
          ...state,
          entries: state.entries.map((entry) => ({
            ...entry,
            eventId: "changed-head",
          })),
        };
        for (const listener of listeners) listener();
      });
    },
  };
}
it("saved teams resolve exact keys, block automatic Space and revoke a changed catalog choice", async () => {
  const h = teamFixture();
  try {
    await waitFor(() => expect(h.choice()?.disabled).toBeUndefined());
    await waitFor(() =>
      expect(h.choice()?.edit.mentions).toEqual([
        { pubkey: h.member, name: "Member" },
        { pubkey: h.key, name: "Outside agent", agent: true },
      ]),
    );
    expect(h.result()?.spaceId).toBeUndefined();
    // The team's longer name blocks every key that ends the typed name.
    const member = h.result()?.items.find((item) => item.id === h.member);
    expect(member?.canSelect?.("Enter")).toBe(true);
    for (const key of [" ", ",", "'", "’", ")"])
      expect(member?.canSelect?.(key), key).toBe(false);
    const selected = h.choice();
    if (!selected) throw new Error("Team missing");
    expect(selected.canSelect?.("Enter")).toBe(true);
    h.change();
    expect(selected.canSelect?.("Enter")).toBe(false);
    expect(h.choice()?.disabled).toContain("changed");
  } finally {
    h.view.unmount();
    h.library.dispose();
  }
});
it.each([
  { members: [] },
  { members: ["c".repeat(64)] },
  {
    members: Array.from({ length: 33 }, (_, i) =>
      i.toString(16).padStart(64, "0"),
    ),
  },
])(
  "keeps empty, unavailable and oversized teams visible but disabled (%j)",
  async ({ members }) => {
    const h = teamFixture(members);
    try {
      await waitFor(() => expect(h.choice()?.disabled).toBeTruthy());
      expect(h.choice()?.canSelect?.("Enter")).toBe(false);
      expect(h.choice()?.edit.mentions).toBeUndefined();
    } finally {
      h.view.unmount();
      h.library.dispose();
    }
  },
);
it("archive changes revoke previously published team acceptance", async () => {
  const h = teamFixture();
  try {
    await waitFor(() => expect(h.choice()?.edit.mentions).toHaveLength(2));
    const selected = h.choice();
    if (!selected) throw new Error("Team missing");
    act(() => h.setArchived([h.key]));
    expect(selected.canSelect?.("Enter")).toBe(false);
    expect(h.choice()?.disabled).toContain("unavailable");
  } finally {
    h.view.unmount();
    h.library.dispose();
  }
});

it.each(["loading", "error"] as const)(
  "team catalog %s does not publish choices or Retry for ordinary prose",
  (status) => {
    const h = teamFixture(undefined, { status, query: " 5pm" });
    try {
      expect(h.result()).toEqual({ items: [] });
    } finally {
      h.view.unmount();
      h.library.dispose();
    }
  },
);
it("team loading has no Retry action and never replaces a people status", async () => {
  const loading = teamFixture(undefined, { status: "loading" });
  await waitFor(() =>
    expect(loading.result()?.status).toBe("Loading legacy teams…"),
  );
  expect(loading.result()?.retry).toBeUndefined();
  loading.view.unmount();
  loading.library.dispose();
  const missing = teamFixture(undefined, {
    status: "error",
    missingRoster: true,
  });
  expect(missing.result()?.status).toBe("Channel membership unavailable.");
  missing.view.unmount();
  missing.library.dispose();
});
it("a longer team name remains an admitted query after a person's exact name plus Space", async () => {
  const h = teamFixture(undefined, { query: "Member " });
  try {
    await waitFor(() => expect(h.choice()?.edit.mentions).toHaveLength(2));
    expect(h.result()?.items[0]).toMatchObject({
      id: h.member,
      label: "Member",
      edit: { mention: { pubkey: h.member, name: "Member" } },
    });
    expect(h.result()?.items[0]?.canSelect?.("Enter")).toBe(true);
  } finally {
    h.view.unmount();
    h.library.dispose();
  }
});
it("team rows never bypass query admission", () => {
  const h = teamFixture(undefined, { query: "Member Team " });
  try {
    expect(h.result()).toEqual({ items: [] });
  } finally {
    h.view.unmount();
    h.library.dispose();
  }
});
it.each([
  {
    options: { invite: true },
    detail: "Adds 1 to channel when you send",
  },
  { options: { dm: true }, detail: "1 not in DM · Will not be notified" },
  {
    options: {},
    detail: "1 not in channel",
  },
])(
  "team choice explains destination consequences: $detail",
  async ({ options, detail }) => {
    const h = teamFixture(undefined, options);
    try {
      await waitFor(() => expect(h.choice()?.detail).toContain(detail));
    } finally {
      h.view.unmount();
      h.library.dispose();
    }
  },
);
type DirectoryPage = {
  people: { pubkey: string; name: string; isAgent?: true }[];
  hasMore: boolean;
};
/** Other members map to a profile name, or null for a profile still loading. */
function spaceFixture(
  memberName: string,
  others: Record<string, string | null> = {},
  options: {
    query?: string;
    dm?: boolean;
    solo?: boolean;
    teams?: readonly string[];
  } = {},
) {
  const h = setup();
  h.profiles.set(h.member, { name: memberName });
  for (const [key, name] of Object.entries(others))
    if (name !== null) h.profiles.set(key, { name });
  const list = {
    status: "ready" as const,
    channels: [
      {
        id: "parent",
        channelType: options.dm
          ? ("dm" as const)
          : options.solo
            ? ("solo" as const)
            : ("stream" as const),
        members: [h.member, ...Object.keys(others)],
      },
    ],
  };
  const query = options.query ?? "jose";
  let finish: (value: DirectoryPage) => void = () => {};
  let fail: (error: Error) => void = () => {};
  const people = vi.fn(
    () =>
      new Promise<DirectoryPage>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      }),
  );
  // The real naming policy, so namesakes get the labels users see.
  const names = bindNames(
    { profiles: h.session.profiles, agentLibrary: h.library.queries },
    { snapshot: () => [createAgentDirectory()], subscribe: () => () => {} },
  );
  const publish = vi.fn();
  const result = () =>
    publish.mock.lastCall?.[0] as CompletionResult | undefined;
  // Legacy catalog teams with these names, each of the member alone.
  const catalog = {
    status: "ready" as const,
    entries: (options.teams ?? []).map((name, index) => ({
      eventId: `team-${index}`,
      createdAt: 1,
      record: {
        version: 1 as const,
        community: "fixture",
        deleted: false,
        value: {
          type: "team" as const,
          id: `team-${index}`,
          name,
          agents: [h.member],
        },
      },
    })),
  };
  const channelKit: NonNullable<RelaySession["channelKit"]> = {
    available: true,
    snapshot: () => catalog,
    subscribe: () => () => {},
    ensure() {},
    async refresh() {},
    async save() {
      return "head";
    },
  };
  const session = {
    ...h.session,
    names,
    ...(options.teams ? { channelKit } : {}),
    channels: { ...h.session.channels, list: () => list },
    directMessages: { ...h.session.directMessages, people },
  } as unknown as RelaySession;
  const end = query.length + 1;
  const view = render(
    <MentionCompletion
      session={session}
      scope="space-test"
      channelId="parent"
      observation={{ revision: 1, text: `@${query}`, start: end, end }}
      query={{ start: 0, end, query }}
      publish={publish}
      inviteAgents={options.solo}
    />,
  );
  return {
    ...h,
    session,
    people,
    result,
    finish: (page: DirectoryPage) => act(async () => finish(page)),
    fail: () => act(async () => fail(new Error("offline"))),
    canSpace: (id: string) =>
      result()
        ?.items.find((item) => item.id === id)
        ?.canSelect?.(" "),
    dispose() {
      view.unmount();
      names.dispose();
      h.library.dispose();
    },
  };
}
const outsideJose = "f".repeat(64);
const otherMember = "d".repeat(64);
it.each([
  { people: [{ pubkey: outsideJose, name: "Jose" }], hasMore: false },
  "error" as const,
])(
  "Space selects a unique exact member name without waiting for the directory (%j)",
  async (page) => {
    const h = spaceFixture("José");
    try {
      await waitFor(() =>
        expect(h.people).toHaveBeenCalledWith("jose", 1, expect.anything()),
      );
      // Typing straight on from the name must not race the directory search.
      expect(h.result()?.spaceId).toBe(h.member);
      expect(h.canSpace(h.member)).toBe(true);
      await (page === "error" ? h.fail() : h.finish(page));
      // Directory namesakes and failures cannot unsettle a member's name.
      await waitFor(() => expect(h.result()?.spaceId).toBe(h.member));
      expect(h.canSpace(h.member)).toBe(true);
    } finally {
      h.dispose();
    }
  },
);
it.each([
  { case: "a member namesake", others: { [otherMember]: "Jose" } },
  { case: "a member's longer name", others: { [otherMember]: "Jose Luis" } },
  // Its name may be "Jose"; only the directory can say before profiles load.
  { case: "an unnamed member", others: { [otherMember]: null } },
])("Space leaves a member's name as prose beside $case", async ({ others }) => {
  const h = spaceFixture("José", others);
  try {
    await waitFor(() =>
      expect(h.people).toHaveBeenCalledWith("jose", 1, expect.anything()),
    );
    await waitFor(() =>
      expect(h.result()?.items.some((item) => item.id === h.member)).toBe(true),
    );
    expect(h.result()?.spaceId).toBeUndefined();
    expect(h.canSpace(h.member)).toBe(false);
    await h.finish({
      people: [{ pubkey: otherMember, name: others[otherMember] ?? "Jose" }],
      hasMore: false,
    });
    expect(h.result()?.spaceId).toBeUndefined();
    expect(h.canSpace(h.member)).toBe(false);
  } finally {
    h.dispose();
  }
});
it("Space keeps a member's name when an identically named outside namesake is qualified", async () => {
  const h = spaceFixture("Jose");
  try {
    await waitFor(() =>
      expect(h.people).toHaveBeenCalledWith("jose", 1, expect.anything()),
    );
    await waitFor(() => expect(h.result()?.spaceId).toBe(h.member));
    await h.finish({
      people: [{ pubkey: outsideJose, name: "Jose" }],
      hasMore: false,
    });
    // Both now show `Jose · <key suffix>`; a suffix is not a longer name.
    await waitFor(() =>
      expect(
        h.result()?.items.find((item) => item.id === outsideJose)?.label,
      ).toMatch(/^Jose · /),
    );
    expect(
      h.result()?.items.find((item) => item.id === h.member)?.label,
    ).toMatch(/^Jose · /);
    expect(h.result()?.spaceId).toBe(h.member);
    expect(h.canSpace(h.member)).toBe(true);
    expect(h.canSpace(outsideJose)).toBe(false);
  } finally {
    h.dispose();
  }
});
it("Space selects a member by a pasted npub beside a namesake, without waiting for the directory", async () => {
  const query = npubEncode("a".repeat(64));
  const h = spaceFixture("Jose", { [otherMember]: "Jose" }, { query });
  try {
    await waitFor(() =>
      expect(h.people).toHaveBeenCalledWith(query, 1, expect.anything()),
    );
    // A key has no namesakes: only its owner is listed, and Space selects it.
    await waitFor(() =>
      expect(h.result()?.items.map((item) => item.id)).toEqual([h.member]),
    );
    expect(h.result()?.spaceId).toBe(h.member);
    expect(h.canSpace(h.member)).toBe(true);
  } finally {
    h.dispose();
  }
});
it.each([
  { case: "that name", suffix: "" },
  { case: "a longer name", suffix: " Crew" },
])(
  "Space selects a member by a pasted npub beside a saved team with $case",
  async ({ suffix }) => {
    const query = npubEncode("a".repeat(64));
    const h = spaceFixture("Jose", {}, { query, teams: [query + suffix] });
    try {
      await waitFor(() =>
        expect(h.people).toHaveBeenCalledWith(query, 1, expect.anything()),
      );
      // A key is not a name: the team neither matches it nor declines Space.
      await waitFor(() => expect(h.result()?.spaceId).toBe(h.member));
      expect(h.result()?.items.map((item) => item.id)).toEqual([h.member]);
      expect(h.canSpace(h.member)).toBe(true);
    } finally {
      h.dispose();
    }
  },
);
it("Space selects someone outside the channel by a pasted npub once the directory finds them", async () => {
  const query = npubEncode(outsideJose);
  const h = spaceFixture("Jose", {}, { query });
  try {
    await waitFor(() =>
      expect(h.people).toHaveBeenCalledWith(query, 1, expect.anything()),
    );
    expect(h.result()?.items.some((item) => item.id === outsideJose)).toBe(
      false,
    );
    expect(h.result()?.spaceId).toBeUndefined();
    await h.finish({
      people: [{ pubkey: outsideJose, name: "Jose" }],
      hasMore: false,
    });
    await waitFor(() => expect(h.result()?.spaceId).toBe(outsideJose));
    expect(h.result()?.items.map((item) => item.id)).toEqual([outsideJose]);
    expect(h.canSpace(outsideJose)).toBe(true);
  } finally {
    h.dispose();
  }
});
it.each([
  { name: "Jose", namesake: false, member: false },
  { name: "Jose", namesake: true, member: false },
  // A literal `Jose (agent)` is a longer name. Only a member's longer name
  // blocks a member's exact name, so this agent is in the channel.
  { name: "Jose (agent)", namesake: false, member: true },
])(
  "Space distinguishes an agent qualifier from the real name (%j)",
  async ({ name, namesake, member }) => {
    const agent = member ? otherMember : outsideJose;
    const h = spaceFixture("Jose", member ? { [agent]: name } : {});
    try {
      await waitFor(() =>
        expect(h.people).toHaveBeenCalledWith("jose", 1, expect.anything()),
      );
      await h.finish({
        people: [
          { pubkey: agent, name, isAgent: true },
          ...(namesake
            ? [{ pubkey: "e".repeat(64), name, isAgent: true as const }]
            : []),
        ],
        hasMore: false,
      });
      // Both show `Jose (agent)`; only the literal name continues `jose`.
      await waitFor(() =>
        expect(
          h.result()?.items.find((item) => item.id === agent)?.label,
        ).toMatch(namesake ? /^Jose \(agent\) · / : /^Jose \(agent\)$/),
      );
      expect(h.result()?.spaceId).toBe(member ? undefined : h.member);
      expect(h.canSpace(h.member)).toBe(!member);
      expect(h.canSpace(agent)).toBe(false);
    } finally {
      h.dispose();
    }
  },
);
it("Space keeps a member's name when the directory finds a longer outside name", async () => {
  const h = spaceFixture("Jose");
  try {
    await waitFor(() =>
      expect(h.people).toHaveBeenCalledWith("jose", 1, expect.anything()),
    );
    await waitFor(() => expect(h.result()?.spaceId).toBe(h.member));
    await h.finish({
      people: [{ pubkey: outsideJose, name: "Jose-Luis" }],
      hasMore: false,
    });
    const outside = () =>
      h.result()?.items.find((item) => item.id === outsideJose);
    await waitFor(() => expect(outside()?.detail).toBe("Not in channel"));
    // Only another member's longer name could make the member's name ambiguous.
    expect(h.result()?.spaceId).toBe(h.member);
    expect(h.canSpace(h.member)).toBe(true);
    // The outside row is still listed and can still be chosen explicitly.
    expect(outside()?.canSelect?.("Enter")).toBe(true);
    expect(h.canSpace(outsideJose)).toBe(false);
  } finally {
    h.dispose();
  }
});
it("Space keeps a member agent's name beside the viewer's longer agent name offered outside a stream", async () => {
  const test = setup();
  // The viewer's agents: Claude is in the stream, Claude Code is not.
  const library = createAgentLibrary(async () => ({
    definitions: [],
    identities: [
      { pubkey: test.member, name: "Claude" },
      { pubkey: test.key, name: "Claude Code" },
    ],
  }));
  await library.queries.refresh();
  test.profiles.set(test.member, { name: "Claude" });
  let finish!: (page: DirectoryPage) => void;
  const people = vi.fn(
    () =>
      new Promise<DirectoryPage>((resolve) => {
        finish = resolve;
      }),
  );
  const session = {
    ...test.session,
    // Can add members, so the stream offers Claude Code (section 1).
    outbox: { supports: () => true },
    agentChoices: createAgentChoices({
      scope: "test",
      library: library.queries,
      signal: new AbortController().signal,
    }),
    directMessages: { ...test.session.directMessages, people },
  } as unknown as RelaySession;
  const publish = vi.fn();
  const result = () =>
    publish.mock.lastCall?.[0] as CompletionResult | undefined;
  const offered = () => result()?.items.find((item) => item.id === test.key);
  const view = render(
    <MentionCompletion
      session={session}
      scope="space-test"
      channelId="parent"
      observation={{ revision: 1, text: "@claude", start: 7, end: 7 }}
      query={{ start: 0, end: 7, query: "claude" }}
      publish={publish}
    />,
  );
  try {
    await waitFor(() => expect(offered()?.detail).toBe("Not in channel"));
    await waitFor(() =>
      expect(people).toHaveBeenCalledWith("claude", 1, expect.anything()),
    );
    // Local, yet outside the channel: Claude Code no more blocks the member
    // than a directory name does, so `@Claude Code` mentions Claude.
    expect(result()?.spaceId).toBe(test.member);
    expect(
      result()
        ?.items.find((item) => item.id === test.member)
        ?.canSelect?.(" "),
    ).toBe(true);
    // Picking the row is how to add and mention Claude Code.
    expect(offered()?.canSelect?.("Enter")).toBe(true);
    expect(offered()?.canSelect?.(" ")).toBe(false);
  } finally {
    await act(async () => finish?.({ people: [], hasMore: false }));
    view.unmount();
    library.dispose();
    test.library.dispose();
  }
});
it("Space keeps a member agent's name beside the viewer's longer agent name outside a Solo chat that invites agents", async () => {
  const test = setup(false);
  // The Solo chat's own agent list: Claude is in the chat, Claude Code is not.
  const library = createAgentLibrary(async () => ({
    definitions: [],
    identities: [
      { pubkey: test.member, name: "Claude" },
      { pubkey: test.key, name: "Claude Code" },
    ],
  }));
  await library.queries.refresh();
  test.profiles.set(test.member, { name: "Claude" });
  const session = {
    ...test.session,
    agentChoices: createAgentChoices({
      scope: "test",
      library: library.queries,
      signal: new AbortController().signal,
    }),
  };
  const publish = vi.fn();
  const result = () =>
    publish.mock.lastCall?.[0] as CompletionResult | undefined;
  const invited = () => result()?.items.find((item) => item.id === test.key);
  const view = render(
    <MentionCompletion
      {...emptyCompletion}
      session={session}
      inviteAgents
      observation={{ revision: 1, text: "@claude", start: 7, end: 7 }}
      query={{ start: 0, end: 7, query: "claude" }}
      publish={publish}
    />,
  );
  try {
    await waitFor(() => expect(invited()?.detail).toBe("Adds to chat"));
    // The same rule as in a stream: an agent outside the chat does not block
    // a member's exact name, so `@Claude Code` mentions Claude.
    expect(result()?.spaceId).toBe(test.member);
    expect(
      result()
        ?.items.find((item) => item.id === test.member)
        ?.canSelect?.(" "),
    ).toBe(true);
    // Picking the row is how to mention Claude Code, which sending adds.
    expect(invited()?.canSelect?.("Enter")).toBe(true);
    expect(invited()?.canSelect?.(" ")).toBe(false);
  } finally {
    view.unmount();
    library.dispose();
    test.library.dispose();
  }
});
it.each([
  {
    page: { people: [{ pubkey: outsideJose, name: "Jose" }], hasMore: false },
    space: true,
  },
  {
    page: { people: [{ pubkey: outsideJose, name: "Jose" }], hasMore: true },
    space: false,
  },
  {
    page: {
      people: [
        { pubkey: outsideJose, name: "Jose" },
        { pubkey: "e".repeat(64), name: "José" },
      ],
      hasMore: false,
    },
    space: false,
  },
])(
  "Space waits for the full directory before it selects an outside name (%j)",
  async ({ page, space }) => {
    const h = spaceFixture("Member");
    try {
      await waitFor(() =>
        expect(h.people).toHaveBeenCalledWith("jose", 1, expect.anything()),
      );
      expect(h.result()?.spaceId).toBeUndefined();
      await h.finish(page);
      await waitFor(() =>
        expect(h.result()?.items.some((item) => item.id === outsideJose)).toBe(
          true,
        ),
      );
      expect(h.result()?.spaceId).toBe(space ? outsideJose : undefined);
      expect(h.canSpace(outsideJose)).toBe(space);
    } finally {
      h.dispose();
    }
  },
);
const outsideNamesake = { pubkey: "e".repeat(64), name: "José" };
it.each([
  { case: "no match", page: { people: [], hasMore: false } },
  {
    case: "a longer name",
    page: {
      people: [{ pubkey: outsideJose, name: "Jose Luis" }],
      hasMore: false,
    },
  },
  { case: "a failed search", page: "error" as const },
])(
  "Space may hold an outside name as pending only until the directory settles with $case",
  async ({ page }) => {
    const h = spaceFixture("Member");
    try {
      await waitFor(() =>
        expect(h.people).toHaveBeenCalledWith("jose", 1, expect.anything()),
      );
      // Undecided, not declined: the search is still running.
      expect(h.result()?.spaceId).toBeUndefined();
      expect(h.result()?.spacePending?.name).toBe("jose");
      await (page === "error" ? h.fail() : h.finish(page));
      await waitFor(() => expect(h.result()?.spacePending).toBeUndefined());
      expect(h.result()?.spaceId).toBeUndefined();
    } finally {
      h.dispose();
    }
  },
);
it("Space holds nothing once it can decide", async () => {
  const h = spaceFixture("José");
  try {
    await waitFor(() => expect(h.result()?.spaceId).toBe(h.member));
    expect(h.result()?.spacePending).toBeUndefined();
    await h.finish({
      people: [{ pubkey: outsideJose, name: "Jose" }],
      hasMore: false,
    });
    await waitFor(() => expect(h.result()?.spaceId).toBe(h.member));
    expect(h.result()?.spacePending).toBeUndefined();
  } finally {
    h.dispose();
  }
});
it("Space is declined, not pending, beside a loaded name that continues the query", async () => {
  const h = spaceFixture("Mira Example", {}, { query: "mira" });
  try {
    await waitFor(() =>
      expect(h.people).toHaveBeenCalledWith("mira", 1, expect.anything()),
    );
    await waitFor(() =>
      expect(h.result()?.items.some((item) => item.id === h.member)).toBe(true),
    );
    // The read is in flight, but `Mira Example` continues `mira` whatever it
    // finds: Space is prose now and `@mira Example ` can still select it.
    expect(h.result()?.spaceId).toBeUndefined();
    expect(h.result()?.spacePending).toBeUndefined();
    await h.finish({ people: [], hasMore: false });
    expect(h.result()?.spaceId).toBeUndefined();
    expect(h.result()?.spacePending).toBeUndefined();
  } finally {
    h.dispose();
  }
});
it.each(["jose ", "jose,", "", "jose luis"])(
  "Space never holds %j as a pending mention",
  async (query) => {
    const h = spaceFixture("Member", {}, { query });
    try {
      await waitFor(() =>
        expect(h.people).toHaveBeenCalledWith(query, 1, expect.anything()),
      );
      expect(h.result()).toBeDefined();
      expect(h.result()?.spacePending).toBeUndefined();
    } finally {
      h.dispose();
    }
  },
);
it("a saved team with the name never leaves Space pending", async () => {
  // No roster: nothing local decides, and the directory search is running.
  const h = teamFixture(undefined, { missingRoster: true });
  try {
    await waitFor(() => expect(h.result()).toBeDefined());
    expect(h.result()?.spaceId).toBeUndefined();
    expect(h.result()?.spacePending).toBeUndefined();
  } finally {
    h.view.unmount();
    h.library.dispose();
  }
});
it("Space holds an agent's name while an invite scope's inventory loads, and the resolver selects it once loaded", async () => {
  const test = setup(false);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = vi.fn(async () => {
    await gate;
    return {
      definitions: [],
      identities: [{ pubkey: test.key, name: "Aaron" }],
    };
  });
  const library = createAgentLibrary(read);
  const session = {
    ...test.session,
    agentChoices: createAgentChoices({
      scope: "test",
      library: library.queries,
      signal: new AbortController().signal,
    }),
  };
  const publish = vi.fn();
  const result = () => publish.mock.lastCall?.[0] as CompletionResult;
  const view = render(
    <MentionCompletion
      {...emptyCompletion}
      session={session}
      inviteAgents
      observation={{ revision: 1, text: "@Aaron", start: 6, end: 6 }}
      query={{ start: 0, end: 6, query: "Aaron" }}
      publish={publish}
    />,
  );
  try {
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(result().spaceId).toBeUndefined();
    expect(result().spacePending?.name).toBe("Aaron");
    const pending = result().spacePending?.resolve(
      new AbortController().signal,
    );
    await act(async () => release());
    await expect(pending).resolves.toEqual({
      pubkey: test.key,
      name: "Aaron",
      agent: true,
    });
    // The resolver joined the read in flight rather than starting another.
    expect(read).toHaveBeenCalledOnce();
    await waitFor(() => expect(result().spaceId).toBe(test.key));
    expect(result().spacePending).toBeUndefined();
  } finally {
    await act(async () => release());
    view.unmount();
    library.dispose();
    test.library.dispose();
  }
});
const resolver = (
  h: { session: RelaySession },
  signal = new AbortController().signal,
) =>
  resolveSpaceMention(
    h.session,
    { channelId: "parent", selected: [] },
    "jose",
    signal,
  );
it.each([
  {
    case: "a unique outside name",
    page: { people: [{ pubkey: outsideJose, name: "Jose" }], hasMore: false },
    recipient: { pubkey: outsideJose, name: "Jose" },
  },
  {
    case: "a namesake",
    page: {
      people: [{ pubkey: outsideJose, name: "Jose" }, outsideNamesake],
      hasMore: false,
    },
    recipient: null,
  },
  {
    // Only a longer name kept it from selecting: the host may extend the chip.
    case: "a longer name",
    page: {
      people: [{ pubkey: outsideJose, name: "Jose Luis" }],
      hasMore: false,
    },
    recipient: { continued: ["Jose Luis"] },
  },
  {
    case: "a longer name on a truncated page",
    page: {
      people: [{ pubkey: outsideJose, name: "Jose Luis" }],
      hasMore: true,
    },
    recipient: null,
  },
  { case: "a failed search", page: "error" as const, recipient: null },
])(
  "the resolver settles an outside name once the directory reports $case",
  async ({ page, recipient }) => {
    const h = spaceFixture("Member");
    try {
      await waitFor(() => expect(h.people).toHaveBeenCalledTimes(1));
      const pending = resolver(h);
      // The chooser's read is in flight and uncached; the resolver reads at
      // once, with no typing pause.
      await waitFor(() => expect(h.people).toHaveBeenCalledTimes(2));
      await (page === "error" ? h.fail() : h.finish(page));
      expect(outcomeOf(await pending)).toEqual(recipient);
    } finally {
      h.dispose();
    }
  },
);
it("the resolver leaves a one-character outside name unread and unselected", async () => {
  const h = spaceFixture("Member");
  try {
    await waitFor(() => expect(h.people).toHaveBeenCalledTimes(1));
    const calls = h.people.mock.calls.length;
    await expect(
      resolveSpaceMention(
        h.session,
        { channelId: "parent", selected: [] },
        "q",
        new AbortController().signal,
      ),
    ).resolves.toBeNull();
    expect(h.people).toHaveBeenCalledTimes(calls);
  } finally {
    h.dispose();
  }
});
/** A resolution for assertions: the recipient, null, or the continuing names. */
const outcomeOf = (outcome: SpaceMentionResolution | undefined) =>
  outcome && "continued" in outcome
    ? { continued: outcome.continued.map((c) => c.name) }
    : outcome;
const continuedOf = (outcome: SpaceMentionResolution) => {
  if (!outcome || !("continued" in outcome))
    throw new Error(`Not continued: ${JSON.stringify(outcome)}`);
  return outcome.continued;
};
it("the resolver's continuing names each resolve under the same rule over the page already read", async () => {
  const h = spaceFixture("Member");
  try {
    await waitFor(() => expect(h.people).toHaveBeenCalledTimes(1));
    const pending = resolver(h);
    await waitFor(() => expect(h.people).toHaveBeenCalledTimes(2));
    const garcia = { pubkey: "e".repeat(64), name: "Jose Luis Garcia" };
    await h.finish({
      people: [{ pubkey: outsideJose, name: "Jose Luis" }, garcia],
      hasMore: false,
    });
    const continued = continuedOf(await pending);
    expect(continued.map((c) => c.name)).toEqual([
      "Jose Luis",
      "Jose Luis Garcia",
    ]);
    const signal = new AbortController().signal;
    // `Jose Luis` is itself continued; the longest name selects.
    expect(outcomeOf(await continued[0]?.resolve(signal))).toEqual({
      continued: ["Jose Luis Garcia"],
    });
    await expect(continued[1]?.resolve(signal)).resolves.toEqual(garcia);
    await expect(
      continued[1]?.resolve(AbortSignal.abort()),
    ).resolves.toBeNull();
    // Every name that equals or continues a longer name is on the page for
    // its prefix, so no further read is needed.
    expect(h.people).toHaveBeenCalledTimes(2);
  } finally {
    h.dispose();
  }
});
it("the resolver's continuing name in a DM resolves to prose when it is an outsider", async () => {
  const h = spaceFixture("Member", {}, { dm: true });
  try {
    await waitFor(() => expect(h.people).toHaveBeenCalledTimes(1));
    const pending = resolver(h);
    await waitFor(() => expect(h.people).toHaveBeenCalledTimes(2));
    await h.finish({
      people: [{ pubkey: outsideJose, name: "Jose Luis" }],
      hasMore: false,
    });
    const continued = continuedOf(await pending);
    expect(continued.map((c) => c.name)).toEqual(["Jose Luis"]);
    await expect(
      continued[0]?.resolve(new AbortController().signal),
    ).resolves.toBeNull();
  } finally {
    h.dispose();
  }
});
it("the resolver continues a roster name into the roster's longer name without the directory", async () => {
  const h = spaceFixture("Jose");
  try {
    const luis = { pubkey: outsideJose, name: "Jose Luis" };
    // A draft with no saved member list: everyone in its roster is a member.
    const scope = {
      channelId: "draft",
      roster: { recipients: [{ pubkey: h.member, name: "Josefa" }, luis] },
      selected: [],
    };
    const signal = new AbortController().signal;
    const continued = continuedOf(
      await resolveSpaceMention(h.session, scope, "jose", signal),
    );
    expect(continued.map((c) => c.name)).toEqual(["Jose Luis"]);
    await expect(continued[0]?.resolve(signal)).resolves.toEqual(luis);
    expect(h.people).not.toHaveBeenCalled();
  } finally {
    h.dispose();
  }
});
it("the resolver reads a page the chooser already settled from the shared cache", async () => {
  const h = spaceFixture("Member");
  try {
    await waitFor(() => expect(h.people).toHaveBeenCalledTimes(1));
    await h.finish({
      people: [{ pubkey: outsideJose, name: "Jose" }],
      hasMore: false,
    });
    await expect(resolver(h)).resolves.toEqual({
      pubkey: outsideJose,
      name: "Jose",
    });
    expect(h.people).toHaveBeenCalledTimes(1);
  } finally {
    h.dispose();
  }
});
it("the resolver reads a longer name's page out of the complete page for its prefix without another read", async () => {
  const h = spaceFixture("Member");
  try {
    await waitFor(() => expect(h.people).toHaveBeenCalledTimes(1));
    await h.finish({
      people: [{ pubkey: outsideJose, name: "Jose Luis" }],
      hasMore: false,
    });
    // The chooser's complete page for `jose` holds every match for `jose luis`.
    await expect(
      resolveSpaceMention(
        h.session,
        { channelId: "parent", selected: [] },
        "jose luis",
        new AbortController().signal,
      ),
    ).resolves.toEqual({ pubkey: outsideJose, name: "Jose Luis" });
    expect(h.people).toHaveBeenCalledTimes(1);
  } finally {
    h.dispose();
  }
});
it("the resolver returns a DM outsider to prose rather than promise a notification", async () => {
  const h = spaceFixture("Member", {}, { dm: true });
  try {
    await waitFor(() => expect(h.people).toHaveBeenCalledTimes(1));
    const pending = resolver(h);
    await waitFor(() => expect(h.people).toHaveBeenCalledTimes(2));
    await h.finish({
      people: [{ pubkey: outsideJose, name: "Jose" }],
      hasMore: false,
    });
    await expect(pending).resolves.toBeNull();
  } finally {
    h.dispose();
  }
});
it("the resolver keeps an outside agent's chip in a DM that adds agents, but not in Bestie's", async () => {
  const h = spaceFixture("Member", {}, { dm: true, query: "outside agent" });
  // The viewer is in a DM on a relay that adds agents to it in place.
  Object.assign(h.session, {
    viewer: h.member,
    directMessages: {
      ...h.session.directMessages,
      available: true,
      agentsInPlace: true,
      add: vi.fn(),
    },
  });
  const typed = (fixed?: string) =>
    resolveSpaceMention(
      h.session,
      { channelId: "parent", selected: [], fixed },
      "outside agent",
      new AbortController().signal,
    );
  try {
    // Nobody outside answers the directory, so only local rows name it.
    h.people.mockImplementation(async () => ({ people: [], hasMore: false }));
    expect(outcomeOf(await typed())).toMatchObject({ name: "Outside agent" });
    // Bestie's chat adds no one when tagged, so the name stays prose.
    expect(await typed("parent")).toBeNull();
  } finally {
    h.dispose();
  }
});
it("the resolver returns a Solo chat outsider to prose but still selects the viewer's agent", async () => {
  const h = spaceFixture("Member", {}, { solo: true });
  const solo = (name: string) =>
    resolveSpaceMention(
      h.session,
      { channelId: "parent", selected: [], inviteAgents: true },
      name,
      new AbortController().signal,
    );
  try {
    await waitFor(() => expect(h.people).toHaveBeenCalledTimes(1));
    const pending = solo("jose");
    await waitFor(() => expect(h.people).toHaveBeenCalledTimes(2));
    await h.finish({
      people: [{ pubkey: outsideJose, name: "Jose" }],
      hasMore: false,
    });
    // The chooser's "Will not be notified" row was never shown.
    await expect(pending).resolves.toBeNull();
    // The viewer's agent joins the chat when tagged, so its chip stands.
    expect(outcomeOf(await solo("Outside agent"))).toEqual({
      pubkey: h.key,
      name: "Outside agent",
      agent: true,
    });
  } finally {
    h.dispose();
  }
});
it("the resolver settles to prose when its chip is gone before the directory answers", async () => {
  const h = spaceFixture("Member");
  try {
    const controller = new AbortController();
    const pending = resolver(h, controller.signal);
    await waitFor(() => expect(h.people).toHaveBeenCalledTimes(2));
    controller.abort();
    await expect(pending).resolves.toBeNull();
  } finally {
    h.dispose();
  }
});
it("the resolver settles to prose for a chip already gone, even where Space could decide at once", async () => {
  const h = spaceFixture("Jose");
  try {
    // A roster scope with an exact local match awaits nothing before it picks.
    const scope = {
      channelId: "parent",
      roster: { recipients: [{ pubkey: h.member, name: "Jose" }] },
      selected: [],
    };
    await expect(
      resolveSpaceMention(h.session, scope, "jose", AbortSignal.abort()),
    ).resolves.toBeNull();
    await expect(
      resolveSpaceMention(
        h.session,
        scope,
        "jose",
        new AbortController().signal,
      ),
    ).resolves.toEqual({ pubkey: h.member, name: "Jose" });
  } finally {
    h.dispose();
  }
});
it("the resolver gives up at the wait bound", async () => {
  vi.useFakeTimers();
  const h = spaceFixture("Member");
  try {
    const pending = resolver(h);
    await vi.advanceTimersByTimeAsync(MENTION_RESOLVE_TIMEOUT_MS);
    await expect(pending).resolves.toBeNull();
  } finally {
    h.dispose();
  }
});
/**
 * A real profile directory, so a member read that settles or fails is evidence
 * the chooser sees. The directory search never settles: only step 1 of the
 * Space rule can select here.
 */
function unnamedMemberFixture() {
  const h = setup();
  const named = keypair();
  const reads: {
    authors: readonly string[];
    resolve: (events: RelayEvent[]) => void;
    reject: (error: Error) => void;
  }[] = [];
  const directory = createProfileDirectory({
    read: (filters) =>
      new Promise<RelayEvent[]>((resolve, reject) => {
        reads.push({ authors: filters[0]?.authors ?? [], resolve, reject });
      }),
  });
  directory.accept([profile(named, { name: "José" })]);
  const list = {
    status: "ready" as const,
    channels: [
      {
        id: "parent",
        channelType: "stream" as const,
        members: [named.pubkey, otherMember],
      },
    ],
  };
  const names = bindNames(
    { profiles: directory.queries, agentLibrary: h.library.queries },
    { snapshot: () => [createAgentDirectory()], subscribe: () => () => {} },
  );
  const publish = vi.fn();
  const result = () =>
    publish.mock.lastCall?.[0] as CompletionResult | undefined;
  const view = render(
    <MentionCompletion
      session={
        {
          ...h.session,
          profiles: directory.queries,
          names,
          channels: { ...h.session.channels, list: () => list },
          directMessages: {
            ...h.session.directMessages,
            people: () => new Promise<DirectoryPage>(() => {}),
          },
        } as unknown as RelaySession
      }
      scope="space-test"
      channelId="parent"
      observation={{ revision: 1, text: "@jose", start: 5, end: 5 }}
      query={{ start: 0, end: 5, query: "jose" }}
      publish={publish}
    />,
  );
  return {
    member: named.pubkey,
    reads,
    directory,
    result,
    canSpace: (id: string) =>
      result()
        ?.items.find((item) => item.id === id)
        ?.canSelect?.(" "),
    dispose() {
      view.unmount();
      names.dispose();
      directory.dispose();
      h.library.dispose();
    },
  };
}
it("Space selects a member's name once a read finds no profile for another member", async () => {
  const h = unnamedMemberFixture();
  try {
    await waitFor(() =>
      expect(h.reads.map((read) => read.authors)).toEqual([[otherMember]]),
    );
    await waitFor(() =>
      expect(h.result()?.items.some((item) => item.id === h.member)).toBe(true),
    );
    // While its read is in flight the other member may still be a namesake.
    expect(h.result()?.spaceId).toBeUndefined();
    expect(h.canSpace(h.member)).toBe(false);
    await act(async () => h.reads[0]?.resolve([]));
    // Known unnamed: no name to be a namesake, and no directory wait.
    await waitFor(() => expect(h.result()?.spaceId).toBe(h.member));
    expect(h.canSpace(h.member)).toBe(true);
  } finally {
    h.dispose();
  }
});
it("Space holds a member's name while another member's read is in flight, and the resolver selects it once the read settles", async () => {
  const h = unnamedMemberFixture();
  try {
    await waitFor(() =>
      expect(h.reads.map((read) => read.authors)).toEqual([[otherMember]]),
    );
    expect(h.result()?.spaceId).toBeUndefined();
    expect(h.result()?.spacePending?.name).toBe("jose");
    const pending = h
      .result()
      ?.spacePending?.resolve(new AbortController().signal);
    await act(async () => h.reads[0]?.resolve([]));
    // Known unnamed: the member's exact name selects without the directory.
    await expect(pending).resolves.toEqual({ pubkey: h.member, name: "José" });
    // The resolver joined the read in flight rather than issuing another.
    expect(h.reads).toHaveLength(1);
  } finally {
    h.dispose();
  }
});
it("Space keeps waiting after a member's profile read fails until a retry settles it", async () => {
  const h = unnamedMemberFixture();
  try {
    await waitFor(() => expect(h.reads).toHaveLength(1));
    await act(async () => h.reads[0]?.reject(new Error("offline")));
    // A failed read is not evidence that the member has no name.
    expect(h.directory.queries.unnamed?.()).toEqual(new Set());
    expect(h.result()?.spaceId).toBeUndefined();
    expect(h.canSpace(h.member)).toBe(false);
    act(() => h.result()?.retry?.());
    await waitFor(() => expect(h.reads).toHaveLength(2));
    expect(h.reads[1]?.authors).toEqual([otherMember]);
    await act(async () => h.reads[1]?.resolve([]));
    await waitFor(() => expect(h.result()?.spaceId).toBe(h.member));
    expect(h.canSpace(h.member)).toBe(true);
  } finally {
    h.dispose();
  }
});

it.each([
  // The member's profile read is still in flight.
  { loading: "member's profile", search: "running" },
  // The `jose` search then lists the member by name before the profile read
  // settles: over that complete page the member's exact name selects.
  { loading: "member's profile", search: "settled" },
  // The member list itself is still loading, so nobody is a member yet.
  { loading: "channel's member list", search: "running" },
] as const)(
  "Space holds a member's name while the $loading loads, even beside a longer outside name already listed (search $search)",
  async ({ loading, search }) => {
    // `@jos` found `Jose-Luis` outside the channel on a truncated page, which
    // `@jose` keeps showing while its own search runs. Until the member and
    // their name are known, the member may yet be the exact `Jose`, which no
    // outside name blocks: Space may hold the name, not decline it.
    const h = setup();
    const jose = keypair();
    const reads: ((events: RelayEvent[]) => void)[] = [];
    const directory = createProfileDirectory({
      read: () => new Promise<RelayEvent[]>((resolve) => reads.push(resolve)),
    });
    const channel = { id: "parent", channelType: "stream" as const };
    const ready = {
      status: "ready",
      channels: [{ ...channel, members: [jose.pubkey] }],
    };
    const membersLoading = loading === "channel's member list";
    let list = membersLoading
      ? { status: "loading", channels: [channel] }
      : ready;
    const listeners = new Set<() => void>();
    const searches: ((page: DirectoryPage) => void)[] = [];
    const people = vi.fn(
      (_query: string) =>
        new Promise<DirectoryPage>((resolve) => searches.push(resolve)),
    );
    const names = bindNames(
      { profiles: directory.queries, agentLibrary: h.library.queries },
      { snapshot: () => [createAgentDirectory()], subscribe: () => () => {} },
    );
    const session = {
      ...h.session,
      profiles: directory.queries,
      names,
      channels: {
        ...h.session.channels,
        list: () => list,
        subscribeList(listener: () => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      directMessages: { ...h.session.directMessages, people },
    } as unknown as RelaySession;
    const publish = vi.fn();
    const result = () =>
      publish.mock.lastCall?.[0] as CompletionResult | undefined;
    // The host remounts the provider on each keystroke of one `@` token.
    const typed = (query: string) => (
      <MentionCompletion
        key={query}
        session={session}
        scope="space-test"
        channelId="parent"
        observation={{
          revision: query.length,
          text: `@${query}`,
          start: query.length + 1,
          end: query.length + 1,
        }}
        query={{ start: 0, end: query.length + 1, query }}
        publish={publish}
      />
    );
    const view = render(typed("jos"));
    try {
      if (!membersLoading) await waitFor(() => expect(reads).toHaveLength(1));
      await waitFor(() =>
        expect(people).toHaveBeenCalledWith("jos", 1, expect.anything()),
      );
      await act(async () =>
        searches[0]?.({
          people: [{ pubkey: outsideJose, name: "Jose-Luis" }],
          hasMore: true,
        }),
      );
      view.rerender(typed("jose"));
      await waitFor(() =>
        expect(people).toHaveBeenCalledWith("jose", 1, expect.anything()),
      );
      // Rows wait for the member list; the kept page is a candidate already.
      if (!membersLoading)
        await waitFor(() =>
          expect(result()?.items.some((item) => item.id === outsideJose)).toBe(
            true,
          ),
        );
      expect(result()?.spaceId).toBeUndefined();
      expect(result()?.spacePending?.name).toBe("jose");
      const pending = result()?.spacePending?.resolve(
        new AbortController().signal,
      );
      if (search === "settled") {
        await act(async () =>
          searches[1]?.({
            people: [
              { pubkey: jose.pubkey, name: "Jose" },
              { pubkey: outsideJose, name: "Jose-Luis" },
            ],
            hasMore: false,
          }),
        );
        // The page names the member while the profile read is still held.
        await waitFor(() => expect(result()?.spaceId).toBe(jose.pubkey));
      }
      if (membersLoading) {
        act(() => {
          list = ready;
          for (const listener of listeners) listener();
        });
        await waitFor(() => expect(reads).toHaveLength(1));
      }
      await act(async () => reads[0]?.([profile(jose, { name: "Jose" })]));
      // Named now: the member's exact name selects beside the outside one.
      await expect(pending).resolves.toEqual({
        pubkey: jose.pubkey,
        name: "Jose",
      });
      await waitFor(() => expect(result()?.spaceId).toBe(jose.pubkey));
      expect(reads).toHaveLength(1);
    } finally {
      view.unmount();
      names.dispose();
      directory.dispose();
      h.library.dispose();
    }
  },
);

function rosterFixture(
  members: readonly string[],
  second: readonly string[] = [],
  answer: (
    authors: readonly string[],
    signal: AbortSignal | undefined,
  ) => RelayEvent[] | Promise<RelayEvent[]> = () => [],
) {
  const h = setup();
  const reads: { authors: readonly string[] }[] = [];
  const directory = createProfileDirectory({
    read: async (filters, options) => {
      const authors = filters[0]?.authors ?? [];
      reads.push({ authors });
      return answer(authors, options?.signal);
    },
  });
  const list = {
    status: "ready" as const,
    channels: [
      { id: "parent", channelType: "stream" as const, members },
      { id: "second", channelType: "stream" as const, members: second },
    ],
  };
  const names = bindNames(
    { profiles: directory.queries, agentLibrary: h.library.queries },
    { snapshot: () => [createAgentDirectory()], subscribe: () => () => {} },
  );
  const session = {
    ...h.session,
    profiles: directory.queries,
    names,
    channels: { ...h.session.channels, list: () => list },
    directMessages: {
      ...h.session.directMessages,
      people: () => new Promise<DirectoryPage>(() => {}),
    },
  } as unknown as RelaySession;
  const mount = (channelId = "parent") =>
    render(
      <MentionCompletion
        session={session}
        scope="space-test"
        channelId={channelId}
        observation={{ revision: 1, text: "@jo", start: 3, end: 3 }}
        query={{ start: 0, end: 3, query: "jo" }}
        publish={vi.fn()}
      />,
    );
  return {
    reads,
    directory,
    mount,
    requested: () => new Set(reads.flatMap((read) => read.authors)),
    dispose() {
      names.dispose();
      directory.dispose();
      h.library.dispose();
    },
  };
}

it("loads an open channel's whole roster when it reserves room past the base", async () => {
  const roster = unsignedProfiles(1100).map((event) => event.pubkey);
  const h = rosterFixture(roster);
  const release = h.directory.queries.reserve?.(roster.length);
  try {
    const view = h.mount();
    await waitFor(() => expect(h.requested().size).toBe(1100));
    view.unmount();
  } finally {
    release?.();
    h.dispose();
  }
});

it("keeps the base cache for other names when a roster passes the cap", async () => {
  const roster = unsignedProfiles(11_000, "M");
  const byKey = new Map(roster.map((event) => [event.pubkey, event]));
  const h = rosterFixture(
    roster.map((event) => event.pubkey),
    [],
    (authors) => authors.flatMap((id) => byKey.get(id) ?? []),
  );
  const others = unsignedProfiles(PROFILE_CACHE_BASE, "O");
  h.directory.accept(others);
  const release = h.directory.queries.reserve?.(roster.length);
  try {
    expect(h.directory.queries.limit?.()).toBe(PROFILE_CACHE_MAX);
    const view = h.mount();
    await waitFor(() =>
      expect(h.requested().size).toBe(PROFILE_CACHE_MAX - PROFILE_CACHE_BASE),
    );
    await waitFor(() =>
      expect(h.directory.queries.snapshot().size).toBe(PROFILE_CACHE_MAX),
    );
    // The roster used only its reserved room: no other name was evicted.
    expect(
      others.every((event) => h.directory.queries.snapshot().has(event.pubkey)),
    ).toBe(true);
    view.unmount();
  } finally {
    release?.();
    h.dispose();
  }
});

it("loads a second large channel's whole roster after the first one's", async () => {
  const first = unsignedProfiles(1500, "A").map((event) => event.pubkey);
  const second = unsignedProfiles(1500, "B").map((event) => event.pubkey);
  const h = rosterFixture(first, second);
  let release = h.directory.queries.reserve?.(first.length);
  try {
    let view = h.mount();
    await waitFor(() => expect(h.requested().size).toBe(1500));
    view.unmount();
    // Navigating swaps one equal reservation for the other: nothing shrinks
    // or evicts, so only this roster's own requests may use its allowance.
    release?.();
    release = h.directory.queries.reserve?.(second.length);
    view = h.mount("second");
    await waitFor(() =>
      expect(second.every((id) => h.requested().has(id))).toBe(true),
    );
    view.unmount();
  } finally {
    release?.();
    h.dispose();
  }
});

it.each(["stays open", "remounts"] as const)(
  "retries a roster read cancelled by a shrink back to the original limit when the chooser %s",
  async (chooser) => {
    vi.useFakeTimers();
    const roster = unsignedProfiles(1, "Jo");
    const keys = roster.map((event) => event.pubkey);
    let first = true;
    let cancelled = false;
    const h = rosterFixture(keys, [], (_authors, signal) => {
      if (!first) return roster;
      first = false;
      return new Promise<RelayEvent[]>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          cancelled = true;
          reject(signal.reason);
        });
      });
    });
    let view = h.mount();
    try {
      expect(h.reads).toEqual([{ authors: keys }]);
      const limit = h.directory.queries.limit?.();
      if (chooser === "remounts") view.unmount();
      await act(async () => {
        const release = h.directory.queries.reserve?.(10);
        release?.();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(cancelled).toBe(true);
      expect(h.directory.queries.limit?.()).toBe(limit);
      if (chooser === "remounts")
        await act(async () => {
          view = h.mount();
        });
      expect(h.reads).toEqual([{ authors: keys }, { authors: keys }]);
      expect(h.directory.queries.snapshot().get(keys[0] ?? "")?.name).toBe(
        "Jo0",
      );
    } finally {
      view.unmount();
      h.dispose();
    }
  },
);

it.each(["channel labels", "scoped views"] as const)(
  "does not churn roster reads when the cache is full of %s",
  async (source) => {
    const roster = unsignedProfiles(10, "Jo");
    const others = unsignedProfiles(PROFILE_CACHE_BASE - 1, "Other ");
    const byKey = new Map([...roster, ...others].map((e) => [e.pubkey, e]));
    const keys = roster.map((e) => e.pubkey);
    let rosterReads = 0;
    const h = rosterFixture(keys, [], (authors) => {
      // Make a broken retry loop stop so the assertion can report it.
      if (authors.some((id) => keys.includes(id)) && ++rosterReads > 2)
        return [];
      return authors.flatMap((id) => byKey.get(id) ?? []);
    });
    h.directory.accept(
      source === "scoped views" ? [...others, ...roster.slice(-1)] : others,
    );
    const rows = others.map(({ pubkey }) => ({
      id: pubkey,
      name: "",
      channelType: "dm" as const,
      participants: [pubkey],
    }));
    function Labels() {
      useChannelLabels(rows, h.directory.queries);
      return null;
    }
    const labels = source === "channel labels" ? render(<Labels />) : undefined;
    const stop =
      source === "scoped views"
        ? h.directory.queries.subscribe(
            () => {},
            others.map((e) => e.pubkey),
          )
        : undefined;
    try {
      await act(async () => {
        h.mount();
      });
      const named = keys.filter((id) => h.directory.queries.snapshot().has(id));
      expect(named).toHaveLength(source === "channel labels" ? keys.length : 1);
      expect(rosterReads).toBe(1);
      expect(h.reads).toHaveLength(1);
    } finally {
      labels?.unmount();
      stop?.();
      h.dispose();
    }
  },
);

it("asks again for a member's name after the cache evicted it, but not for a known-unnamed one", async () => {
  const member = keypair();
  const ghost = keypair();
  const h = rosterFixture([member.pubkey, ghost.pubkey]);
  try {
    h.directory.accept([profile(member, { name: "Jo" })]);
    let view = h.mount();
    // The read finds no profile for the ghost, so it is known unnamed.
    await waitFor(() =>
      expect(h.directory.queries.unnamed?.().has(ghost.pubkey)).toBe(true),
    );
    view.unmount();
    expect(h.requested().has(member.pubkey)).toBe(false);
    expect(h.reads).toHaveLength(1);
    // Unrelated profiles push the member out of the 1,024-entry base.
    h.directory.accept(unsignedProfiles(1024, "Other "));
    expect(h.directory.queries.snapshot().has(member.pubkey)).toBe(false);
    view = h.mount();
    await waitFor(() => expect(h.requested().has(member.pubkey)).toBe(true));
    view.unmount();
    expect(
      h.reads.filter((read) => read.authors.includes(ghost.pubkey)),
    ).toHaveLength(1);
  } finally {
    h.dispose();
  }
});
