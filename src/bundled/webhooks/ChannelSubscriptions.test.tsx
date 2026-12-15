// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { channelSubscriptions } from "./ChannelSubscriptions";
import { subscriptionId } from "./subscriptions";
import { INTEGRATION_SOURCE_TAG } from "./message-data";

const VIEWER = "1".repeat(64);
const PAGERDUTY = "2".repeat(64);
const GITHUB = "3".repeat(64);
const OTHER_OWNER = "4".repeat(64);
const ARCHIVED = "6".repeat(64);
const CHANNEL = "5b0c3a52-9d6e-4f0a-8a51-1f6f0c2d7e11";

type Revision = { id: string; content: string; tags: string[][] };

async function setup({
  strict = false,
  advertised = true,
  checking = false,
  syncing = false,
  manager = true,
  owners = {
    [PAGERDUTY]: VIEWER,
    [GITHUB]: OTHER_OWNER,
    [ARCHIVED]: VIEWER,
  } as Record<string, string>,
} = {}) {
  const revisions: Revision[] = [];
  const listeners = new Set<() => void>();
  const tag = (event: Revision, name: string) =>
    event.tags.find((entry) => entry[0] === name)?.[1];
  const heads = () => {
    const superseded = new Set(
      revisions.flatMap((event) =>
        event.tags
          .filter((entry) => entry[0] === "prev")
          .map((entry) => entry[1]),
      ),
    );
    return revisions.filter((event) => !superseded.has(event.id));
  };
  let snapshot = {
    status: syncing ? "loading" : "live",
    events: [] as Revision[],
  };
  const publish = () => {
    snapshot = {
      status: "live",
      events: heads().filter((event) => tag(event, "op") !== "delete"),
    };
    for (const listener of listeners) listener();
  };
  const send = vi.fn(
    (event: { kind: number; content: string; tags: string[][] }) => {
      const candidate = {
        id: String(revisions.length + 1).padStart(64, "0"),
        content: event.content,
        tags: event.tags,
      };
      const head = heads().find(
        (entry) => tag(entry, "d") === tag(candidate, "d"),
      );
      const op = tag(candidate, "op");
      const expected = !head
        ? "create"
        : tag(head, "op") === "delete"
          ? "restore"
          : ["update", "delete"];
      if (
        ![expected].flat().includes(op as string) ||
        tag(candidate, "prev") !== head?.id
      )
        throw new Error(`conflict: ${op}`);
      revisions.push(candidate);
      publish();
      return candidate.id;
    },
  );
  const profile = (pubkey: string, name: string, owner: string) => ({
    pubkey,
    created_at: 1,
    content: JSON.stringify({ name, bot: true }),
    tags: [
      ["auth", owner, "", "f".repeat(128)],
      ["t", INTEGRATION_SOURCE_TAG],
    ],
  });
  const readRemote = vi.fn(async ([filter]: Record<string, unknown>[]) => {
    if (filter?.artifact === "history")
      return revisions.filter(
        (event) => tag(event, "d") === (filter["#d"] as string[])[0],
      );
    return [
      profile(PAGERDUTY, "PagerDuty prod", VIEWER),
      profile(GITHUB, "GitHub repo", OTHER_OWNER),
      profile(ARCHIVED, "Archived webhook", VIEWER),
    ];
  });
  const deliveries = new Map<string, string>();
  const outbox = {
    supports: (kind: number) => kind === 45010,
    ready: async () => {},
    send,
    snapshot: () =>
      [...deliveries].map(([id, delivery]) => ({ event: { id }, delivery })),
    subscribe: () => () => {},
    retry: vi.fn((id: string) => void deliveries.delete(id)),
    dismiss: vi.fn(async (id: string) => void deliveries.delete(id)),
  };
  let operation: object | undefined;
  const roles: Record<string, string> = {};
  let key = "";
  let cached: object | undefined;
  const state = () => {
    const next = JSON.stringify([roles, operation]);
    if (next !== key || !cached) {
      key = next;
      cached = {
        status: "ready",
        authority: { roles: { ...roles }, canManage: manager },
        operation,
      };
    }
    return cached;
  };
  const memberAdministration = {
    available: true,
    subscribe: () => () => {},
    refresh: vi.fn(async () => {}),
    snapshot: () => state(),
    run: vi.fn(
      async (_channel: string, change: { pubkey: string; role: string }) => {
        if (change.role === "remove") delete roles[change.pubkey];
        else roles[change.pubkey] = change.role;
        operation = { change, status: "confirmed" };
      },
    ),
  };
  const channels = { channels: [{ id: CHANNEL, channelType: "stream" }] };
  const archiveListeners = new Set<() => void>();
  let archived = [ARCHIVED];
  let archiveSnapshot = { status: "ready", archived };
  const archives = {
    snapshot: () => archiveSnapshot,
    subscribe(listener: () => void) {
      archiveListeners.add(listener);
      return () => archiveListeners.delete(listener);
    },
    async refresh() {
      archiveSnapshot = { status: "ready", archived };
      for (const listener of archiveListeners) listener();
    },
  };
  const session = {
    viewer: VIEWER,
    archives,
    readRemote,
    profiles: {
      snapshot: () => new Map(),
      subscribe: () => () => {},
      ensure: async () => {},
      owner: (pubkey: string) => owners[pubkey],
    },
    channels: { list: () => channels, subscribeList: () => () => {} },
    memberAdministration,
    artifacts: {
      sync: () => {
        let disposed = false;
        const dead = { status: "loading", events: [] };
        return {
          snapshot: () => (disposed ? dead : snapshot),
          subscribe: (listener: () => void) => {
            if (disposed) return () => {};
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          dispose: () => {
            disposed = true;
          },
        };
      },
    },
    outbox,
  };
  const connection = {
    status: "ready",
    scope: "s",
    generation: 1,
    origin: "wss://relay.example.org",
    session,
  };
  const discover = vi.fn(() =>
    checking
      ? new Promise<string | null>(() => {})
      : Promise.resolve(advertised ? "https://relay.example.org" : null),
  );
  const { Panel, Launcher } = channelSubscriptions({
    relay: { snapshot: () => connection, subscribe: () => () => {} },
    host: { webhookGateway: { discover } },
  } as never);
  const panel = (
    <>
      <Launcher
        context={{ scope: "s", channelId: CHANNEL } as never}
        pressed={false}
        toggle={() => {}}
        available={() => true}
        canOpen={() => true}
        open={() => true}
      />
      <Panel
        target=""
        close={() => {}}
        channelContext={
          { scope: "s", channelId: CHANNEL, channelName: "ops" } as never
        }
      />
    </>
  );
  render(strict ? <StrictMode>{panel}</StrictMode> : panel);
  await act(async () => {});
  const subscribed = async (agent: string, filter: string) => {
    revisions.push({
      id: "e".repeat(64),
      content: JSON.stringify({ version: 1, filter }),
      tags: [
        ["d", await subscriptionId(CHANNEL, agent)],
        ["h", CHANNEL],
        ["type", "webhook.subscription"],
        ["op", "create"],
        ["p", agent],
      ],
    });
  };
  return {
    send,
    readRemote,
    memberAdministration,
    outbox,
    deliveries,
    revisions,
    publish: () => act(() => publish()),
    subscribed,
    discover,
    archiveOnRelay: (agent: string) => {
      archived = [...archived, agent];
    },
  };
}

const sent = (
  send: Awaited<ReturnType<typeof setup>>["send"],
  index: number,
) => {
  const event = must(send.mock.calls[index]?.[0]);
  return { ...Object.fromEntries(event.tags), content: event.content };
};
const list = () => screen.getByRole("navigation", { name: "Subscriptions" });
const rows = () =>
  within(list())
    .getAllByRole("button")
    .filter((button) => !button.hasAttribute("data-add"));

function must<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("missing");
  return value;
}
const combobox = (name: string) => screen.getByRole("combobox", { name });
async function optionsOf(name: string) {
  const user = userEvent.setup();
  await user.click(combobox(name));
  const found = (await screen.findAllByRole("option")).map(
    (option) => option.textContent,
  );
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("option")).toBeNull());
  return found;
}
async function choose(name: string, option: string) {
  const user = userEvent.setup();
  await user.click(combobox(name));
  await user.click(await screen.findByRole("option", { name: option }));
}

afterEach(cleanup);

it("labels owners from verified attestations, not a profile's auth tag", async () => {
  await setup({ owners: { [GITHUB]: OTHER_OWNER } });
  await screen.findByRole("combobox", { name: "Integration" });
  expect(await optionsOf("Integration")).toEqual([
    "PagerDuty prod (Unknown owner)",
    `GitHub repo (Owner ${OTHER_OWNER.slice(0, 8)})`,
  ]);
});

it("subscribes an integration, edits its filter, unsubscribes and subscribes again", async () => {
  const { send, readRemote, memberAdministration } = await setup();
  await screen.findByRole("combobox", { name: "Integration" });
  expect(screen.getByRole("region", { name: "Add subscription" })).toBeTruthy();
  expect(rows()).toHaveLength(0);
  expect(await optionsOf("Integration")).toEqual([
    "PagerDuty prod (Yours)",
    `GitHub repo (Owner ${OTHER_OWNER.slice(0, 8)})`,
  ]);

  const chosen = "true";
  expect(
    (screen.getByRole("textbox", { name: "Filter" }) as HTMLTextAreaElement)
      .value,
  ).toBe("true");
  expect(combobox("Filter by").textContent).toBe("Custom expression");
  fireEvent.click(screen.getByRole("button", { name: "Subscribe" }));
  await screen.findByRole("region", { name: "Subscription detail" });
  expect(memberAdministration.run).toHaveBeenCalledWith(CHANNEL, {
    pubkey: PAGERDUTY,
    expectedRole: "absent",
    role: "member",
  });
  expect(sent(send, 0)).toMatchObject({
    op: "create",
    h: CHANNEL,
    p: PAGERDUTY,
    type: "webhook.subscription",
    content: JSON.stringify({ version: 1, filter: chosen }),
  });
  expect(sent(send, 0)).not.toHaveProperty("prev");
  expect(readRemote).toHaveBeenCalledWith([
    expect.objectContaining({ artifact: "history" }),
  ]);
  expect(rows().map((row) => row.textContent)).toEqual([
    "PagerDuty prodYours · custom expression",
  ]);
  expect(rows()[0]?.getAttribute("aria-current")).toBe("true");
  expect(
    screen.getByRole("heading", { level: 3, name: "PagerDuty prod" }),
  ).toBeTruthy();
  expect(
    (screen.getByRole("textbox", { name: "Filter" }) as HTMLTextAreaElement)
      .value,
  ).toBe(chosen);
  expect(
    (screen.getByRole("button", { name: "Save filter" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(
    (screen.getByRole("button", { name: "Revert" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);

  expect(
    (screen.getByRole("textbox", { name: "Filter" }) as HTMLTextAreaElement)
      .value,
  ).toBe(chosen);
  fireEvent.change(screen.getByRole("textbox", { name: "Filter" }), {
    target: { value: 'payload.event.data.urgency == "high"' },
  });
  expect(
    (screen.getByRole("button", { name: "Revert" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Save filter" }));
  await within(list()).findByText(/custom expression/);
  expect(sent(send, 1)).toMatchObject({
    op: "update",
    prev: send.mock.results[0]?.value,
  });
  expect(memberAdministration.run).toHaveBeenCalledTimes(1);
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "Save filter" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true),
  );

  fireEvent.click(screen.getByRole("button", { name: "Unsubscribe" }));
  await screen.findByRole("region", { name: "Add subscription" });
  expect(rows()).toHaveLength(0);
  expect(sent(send, 2)).toEqual({
    ar: "1",
    d: sent(send, 0).d,
    h: CHANNEL,
    type: "webhook.subscription",
    op: "delete",
    prev: send.mock.results[1]?.value,
    content: "",
  });
  expect(memberAdministration.run).toHaveBeenCalledTimes(2);
  expect(memberAdministration.run).toHaveBeenLastCalledWith(CHANNEL, {
    pubkey: PAGERDUTY,
    expectedRole: "member",
    role: "remove",
  });

  fireEvent.click(screen.getByRole("button", { name: "Subscribe" }));
  await waitFor(() => expect(rows()).toHaveLength(1));
  expect(sent(send, 3)).toMatchObject({
    op: "restore",
    prev: send.mock.results[2]?.value,
    content: JSON.stringify({ version: 1, filter: "true" }),
  });
  expect(memberAdministration.run).toHaveBeenCalledTimes(3);
  expect(memberAdministration.run).toHaveBeenLastCalledWith(CHANNEL, {
    pubkey: PAGERDUTY,
    expectedRole: "absent",
    role: "member",
  });
  expect(screen.queryByRole("alert")).toBeNull();
});

it("removes a newly added integration from the channel when its subscription can't be published", async () => {
  const { send, readRemote, memberAdministration } = await setup();
  await screen.findByRole("combobox", { name: "Integration" });
  const read = must(readRemote.getMockImplementation());
  readRemote.mockImplementation(async (filters) => {
    if (filters[0]?.artifact === "history")
      throw new Error("History is unavailable.");
    return read(filters);
  });
  fireEvent.click(screen.getByRole("button", { name: "Subscribe" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "History is unavailable.",
  );
  expect(send).not.toHaveBeenCalled();
  expect(
    memberAdministration.run.mock.calls.map(([, change]) => change),
  ).toEqual([
    { pubkey: PAGERDUTY, expectedRole: "absent", role: "member" },
    { pubkey: PAGERDUTY, expectedRole: "member", role: "remove" },
  ]);
});

it("keeps a subscription whose acknowledgement was lost when the writer has it", async () => {
  const { send, outbox, deliveries, memberAdministration } = await setup();
  await screen.findByRole("combobox", { name: "Integration" });
  const publish = must(send.getMockImplementation());
  send.mockImplementationOnce((event) => {
    const id = publish(event);
    deliveries.set(id, "unknown");
    return id;
  });
  fireEvent.click(screen.getByRole("button", { name: "Subscribe" }));
  await screen.findByRole("region", { name: "Subscription detail" });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(outbox.retry).not.toHaveBeenCalled();
  expect(outbox.dismiss).toHaveBeenCalledWith(send.mock.results[0]?.value);
  expect(
    memberAdministration.run.mock.calls.map(([, change]) => change.role),
  ).toEqual(["member"]);
});

it("keeps the integration in the channel while a new subscription's outcome stays unknown", async () => {
  const { send, outbox, deliveries, memberAdministration } = await setup();
  await screen.findByRole("combobox", { name: "Integration" });
  const id = "f".repeat(64);
  send.mockImplementationOnce(() => {
    deliveries.set(id, "unknown");
    return id;
  });
  outbox.retry.mockImplementationOnce(() => {});
  fireEvent.click(screen.getByRole("button", { name: "Subscribe" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(
    /^The relay didn't confirm the channel subscription\. The integration stays in the channel's members/,
  );
  expect(outbox.retry).toHaveBeenCalledWith(id);
  expect(
    memberAdministration.run.mock.calls.map(([, change]) => change.role),
  ).toEqual(["member"]);
});

it("removes a newly added integration once a retry of its unconfirmed subscription is refused", async () => {
  const { send, outbox, deliveries, memberAdministration } = await setup();
  await screen.findByRole("combobox", { name: "Integration" });
  const id = "f".repeat(64);
  send.mockImplementationOnce(() => {
    deliveries.set(id, "unknown");
    return id;
  });
  outbox.retry.mockImplementationOnce(() => void deliveries.set(id, "failed"));
  fireEvent.click(screen.getByRole("button", { name: "Subscribe" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "The relay didn't accept the channel subscription.",
  );
  expect(
    memberAdministration.run.mock.calls.map(([, change]) => change.role),
  ).toEqual(["member", "remove"]);
});

it("removes the integration from the channel before deleting its subscription, so a failed delete can be retried", async () => {
  const { send, memberAdministration } = await setup();
  await screen.findByRole("combobox", { name: "Integration" });
  fireEvent.click(screen.getByRole("button", { name: "Subscribe" }));
  await screen.findByRole("region", { name: "Subscription detail" });
  const publish = must(send.getMockImplementation());
  send.mockImplementationOnce(() => {
    throw new Error("The relay is unavailable.");
  });
  fireEvent.click(screen.getByRole("button", { name: "Unsubscribe" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "The relay is unavailable.",
  );
  expect(memberAdministration.run).toHaveBeenLastCalledWith(CHANNEL, {
    pubkey: PAGERDUTY,
    expectedRole: "member",
    role: "remove",
  });
  expect(rows()).toHaveLength(1);
  send.mockImplementation(publish);
  fireEvent.click(screen.getByRole("button", { name: "Unsubscribe" }));
  await screen.findByRole("region", { name: "Add subscription" });
  expect(rows()).toHaveLength(0);
  expect(sent(send, send.mock.calls.length - 1)).toMatchObject({
    op: "delete",
  });
  expect(memberAdministration.run).toHaveBeenCalledTimes(2);
});

it("offers no integration to subscribe until the channel's subscriptions have loaded", async () => {
  const { publish, subscribed } = await setup({ syncing: true });
  await screen.findByText("Loading integrations…");
  expect(screen.queryByRole("combobox", { name: "Integration" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Subscribe" })).toBeNull();
  await subscribed(PAGERDUTY, "false");
  await publish();
  fireEvent.click(
    within(list()).getByRole("button", { name: "+ Add subscription" }),
  );
  await screen.findByRole("combobox", { name: "Integration" });
  expect(await optionsOf("Integration")).toEqual([
    `GitHub repo (Owner ${OTHER_OWNER.slice(0, 8)})`,
  ]);
});

it("refuses to add an integration whose subscription already exists", async () => {
  const { send, subscribed, memberAdministration } = await setup();
  await screen.findByRole("combobox", { name: "Integration" });
  await subscribed(PAGERDUTY, "false");
  fireEvent.click(screen.getByRole("button", { name: "Subscribe" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "This integration is already subscribed here.",
  );
  expect(send).not.toHaveBeenCalled();
  expect(
    memberAdministration.run.mock.calls.map(([, change]) => change.role),
  ).toEqual(["member"]);
});

it("keeps a detail pane with its own buttons when every integration is already subscribed", async () => {
  await setup();
  await screen.findByRole("combobox", { name: "Integration" });
  fireEvent.click(screen.getByRole("button", { name: "Subscribe" }));
  await screen.findByRole("region", { name: "Subscription detail" });
  fireEvent.click(
    within(list()).getByRole("button", { name: "+ Add subscription" }),
  );
  await choose("Integration", `GitHub repo (Owner ${OTHER_OWNER.slice(0, 8)})`);
  expect(
    (screen.getByRole("textbox", { name: "Filter" }) as HTMLTextAreaElement)
      .value,
  ).toBe("true");
  expect(combobox("Filter by").textContent).toBe("Custom expression");
  fireEvent.click(screen.getByRole("button", { name: "Subscribe" }));
  await waitFor(() => expect(rows()).toHaveLength(2));
  expect(
    screen.getByRole("heading", { level: 3, name: "GitHub repo" }),
  ).toBeTruthy();

  fireEvent.click(
    within(list()).getByRole("button", { name: "+ Add subscription" }),
  );
  expect(
    screen.getByText("No other integrations are available to subscribe to."),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Subscribe" })).toBeNull();

  fireEvent.click(must(rows()[0]));
  expect(
    screen.getByRole("heading", { level: 3, name: "PagerDuty prod" }),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save filter" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Unsubscribe" })).toBeTruthy();
  fireEvent.click(must(rows()[1]));
  expect(
    screen.getByRole("heading", { level: 3, name: "GitHub repo" }),
  ).toBeTruthy();
});

it("offers the PagerDuty builder and reopens its saved expression", async () => {
  await setup();
  await screen.findByRole("combobox", { name: "Integration" });
  expect(
    (screen.getByRole("textbox", { name: "Filter" }) as HTMLTextAreaElement)
      .value,
  ).toBe("true");
  await choose("Filter by", "PagerDuty fields");
  await choose("Urgency", "High");
  fireEvent.click(screen.getByRole("button", { name: "Subscribe" }));
  await screen.findByRole("region", { name: "Subscription detail" });
  expect(combobox("Filter by").textContent).toBe("PagerDuty fields");
  expect(combobox("Urgency").textContent).toBe("High");
});

it("keeps a live subscription view under StrictMode's simulated remount", async () => {
  await setup({ strict: true });
  await waitFor(() =>
    expect(within(list()).getByRole("heading").textContent).toBe(
      "0 subscriptions",
    ),
  );
  await screen.findByRole("button", { name: "Subscribe" });
});

it("refreshes the picker and focuses it when the add row is pressed", async () => {
  const { archiveOnRelay } = await setup();
  await screen.findByRole("button", { name: "Subscribe" });
  expect(await optionsOf("Integration")).toContain("PagerDuty prod (Yours)");
  archiveOnRelay(PAGERDUTY);
  fireEvent.click(
    within(list()).getByRole("button", { name: "+ Add subscription" }),
  );
  expect(document.activeElement).toBe(
    screen.getByRole("combobox", { name: "Integration" }),
  );
  expect(await optionsOf("Integration")).not.toContain(
    "PagerDuty prod (Yours)",
  );
});

it("hides the launcher and the subscriptions when the community advertises no webhook gateway", async () => {
  const { discover } = await setup();
  expect(screen.getByRole("button", { name: "Webhooks" })).toBeTruthy();
  cleanup();
  await setup({ advertised: false });
  expect(discover).toHaveBeenCalledWith("https://relay.example.org");
  expect(screen.queryByRole("button", { name: "Webhooks" })).toBeNull();
  expect(screen.getByRole("status").textContent).toBe(
    "This community doesn't have a webhook gateway.",
  );
  expect(
    screen.queryByRole("navigation", { name: "Subscriptions" }),
  ).toBeNull();
});

it("says it is checking while the gateway lookup is pending", async () => {
  await setup({ checking: true });
  expect(screen.queryByRole("button", { name: "Webhooks" })).toBeNull();
  expect(screen.getByRole("status").textContent).toBe(
    "Checking for a webhook gateway…",
  );
});

it("shows subscriptions read-only to someone who can't manage the channel", async () => {
  const { memberAdministration, send } = await setup({ manager: false });
  await screen.findByText(
    "Only a channel manager can change this channel's subscriptions.",
  );
  expect(
    screen.queryByRole("button", { name: "+ Add subscription" }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: "Subscribe" })).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Integration" })).toBeNull();
  expect(memberAdministration.run).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
