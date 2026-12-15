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
import { afterEach, expect, it, vi } from "vitest";
import type { AuthenticatedRequest } from "../../features/federated-identity/service";
import {
  ATTEST_AGENT,
  agentKeys,
  REGISTER_AGENT,
  type SignInServer,
} from "./agent-keys";
import { createTrigger } from "./create-trigger";
import { type GatewayIntegration, PAGERDUTY_CARD_LAYOUT } from "./gateway";
import { INTEGRATION_SOURCE_TAG } from "./message-data";
import {
  evaluatePreview,
  type PreviewInput,
  type PreviewResult,
} from "./preview";
import { webhookSettings } from "./WebhookSettings";

const VIEWER = "1".repeat(64);
const AGENT = "2".repeat(64);
const REGISTER = `/api/${REGISTER_AGENT}`;
const ATTEST = `/api/${ATTEST_AGENT}`;
const RELAY = "https://relay.example.org";
const URL_ = "https://relay.example.org/webhooks/integration";
const OTHER = "3".repeat(64);
const OTHER_OWNER = "4".repeat(64);
const UNLISTED = `${"6".repeat(8)}-0000-4000-8000-000000000000`;
const CREATED = `${"7".repeat(8)}-0000-4000-8000-000000000000`;
const REMOVED = "8".repeat(64);
const RETIRED = "9".repeat(64);
const SHARED = "a".repeat(64);

const READS = ["gateway", "sources", "archive", "owners"] as const;
type Read = (typeof READS)[number];
type Step = "ok" | "fail" | "hold";

type Profile = {
  pubkey: string;
  created_at: number;
  content: string;
  tags: string[][];
};
type Artifact = { id: string; content: string; tags: string[][] };

const profile = (pubkey: string, name: string, owner: string): Profile => ({
  pubkey,
  created_at: 1,
  content: JSON.stringify({ name, bot: true }),
  tags: [
    ["auth", owner, "", "f".repeat(128)],
    ["t", INTEGRATION_SOURCE_TAG],
  ],
});

const subscription = (
  channel: string,
  agent: string,
  filter: string,
): Artifact => ({
  id: channel.padEnd(64, "0"),
  content: JSON.stringify({ version: 1, filter }),
  tags: [
    ["d", channel],
    ["h", channel],
    ["type", "webhook.subscription"],
    ["p", agent],
  ],
});

const registration = (
  id: string,
  source_agent: string,
  provider = "pagerduty",
): GatewayIntegration => ({
  id,
  source_agent,
  provider,
  delivery_url: `https://relay.example.org/webhooks/${id}`,
});

const savedConfig = {
  delivery_mode: "caller_selects_channel",
  group_key_action: "update_message",
  channel_expr: "payload.channel",
  message_expr: "payload.title",
  message_data_expr: "payload.layout",
  group_key_expr: "payload.incident_id",
};
let hotkey = createTrigger();
async function setup({
  status = "confirmed",
  gateway = true,
  advertised = true,
  clipboard = false,
  profiles = [] as Profile[],
  registrations = [] as GatewayIntegration[],
  subscriptions = [] as Artifact[],
  archivedAgents = [] as string[],
  reads = {},
  origin = "wss://relay.example.org",
  creating = true,
}: {
  status?: string;
  gateway?: boolean;
  advertised?: boolean;
  clipboard?: boolean;
  profiles?: Profile[];
  registrations?: GatewayIntegration[];
  subscriptions?: Artifact[];
  archivedAgents?: string[];
  reads?: Partial<Record<Read, Step[]>>;
  origin?: string;
  creating?: boolean;
} = {}) {
  const requests: AuthenticatedRequest[] = [];
  const replies: Record<string, object> = {
    [REGISTER]: { agent_pubkey: AGENT },
    [ATTEST]: { status: "ACTIVE" },
  };
  const identity = {
    request: vi.fn(async (request: AuthenticatedRequest) => {
      requests.push(request);
      return {
        status: 200,
        headers: {},
        body: JSON.stringify(replies[request.path]),
      };
    }),
    forCommunity: () => ({
      recheck: async () => ({ authority: { apiBasePath: "/api/" } }),
      snapshot: () => ({ authority: { apiBasePath: "/api/" } }),
    }),
  };
  const auth = ["auth", VIEWER, "kind=0", "f".repeat(128)] as const;
  let operation: object | undefined;
  const memberAdministration = {
    available: true,
    refresh: vi.fn(async () => {}),
    snapshot: () => ({ status: "ready", authority: { roles: {} }, operation }),
    run: vi.fn(async (_channel: string, change: object) => {
      operation = { change, status };
    }),
  };
  const channels = [
    { id: "ops", name: "ops", channelType: "stream", members: [VIEWER] },
    { id: "alerts", name: "alerts", channelType: "stream", members: [VIEWER] },
    { id: "elsewhere", name: "elsewhere", channelType: "stream", members: [] },
    { id: "dm", name: "dm", channelType: "dm", members: [VIEWER] },
  ];
  const list = { status: "ready", channels };
  const outbox = {
    supports: (kind: number) => kind === 9000 || kind === 45010,
    ready: async () => {},
    send: vi.fn(() => "subscription"),
    snapshot: () => [],
    subscribe: () => () => {},
    dismiss: vi.fn(async () => {}),
  };
  const archived = new Set<string>(archivedAgents);
  const plan = Object.fromEntries(
    READS.map((read) => [read, [...(reads[read] ?? [])]]),
  ) as Record<Read, Step[]>;
  const held = Object.fromEntries(
    READS.map((read) => [read, [] as (() => void)[]]),
  ) as Record<Read, (() => void)[]>;
  const step = async (read: Read) => {
    const next = plan[read].shift() ?? "ok";
    if (next === "hold")
      await new Promise<void>((resolve) => held[read].push(resolve));
    return next !== "fail";
  };
  const profileListeners = new Set<() => void>();
  let ownersLoaded = false;
  const archiveListeners = new Set<() => void>();
  let archiveSnapshot: Record<string, unknown> = {
    status: "idle",
    archived: [],
  };
  const publishArchives = (next: Record<string, unknown>) => {
    archiveSnapshot = next;
    for (const listener of archiveListeners) listener();
  };
  const readArchives = async () => {
    const { error: _, ...known } = archiveSnapshot;
    publishArchives({ ...known, status: "loading" });
    publishArchives(
      (await step("archive"))
        ? { status: "ready", archived: [...archived], readAt: 1 }
        : { ...archiveSnapshot, status: "error", error: "Archive read failed" },
    );
  };
  const archives = {
    writable: true,
    snapshot: () => archiveSnapshot,
    subscribe: (listener: () => void) => {
      archiveListeners.add(listener);
      return () => archiveListeners.delete(listener);
    },
    ensure: vi.fn(readArchives),
    refresh: vi.fn(readArchives),
    state: (pubkey: string) =>
      archived.has(pubkey) ? "archived" : "not-archived",
    request: vi.fn(async (_action: string, pubkey: string) => {
      archived.add(pubkey);
    }),
  };
  const session = {
    viewer: VIEWER,
    outbox,
    archives,
    profiles: {
      snapshot: () => new Map(),
      subscribe: (listener: () => void) => {
        profileListeners.add(listener);
        return () => profileListeners.delete(listener);
      },
      ensure: vi.fn(async (_agents: readonly string[]) => {
        if (!(await step("owners"))) throw new Error("Profile read failed");
        ownersLoaded = true;
        for (const listener of profileListeners) listener();
      }),
      owner: (pubkey: string) =>
        ownersLoaded
          ? profiles
              .find((entry) => entry.pubkey === pubkey)
              ?.tags.find((tag) => tag[0] === "auth")?.[1]
          : undefined,
    },
    channels: {
      list: () => list,
      subscribeList: () => () => {},
      ensureList: () => {},
    },
    memberAdministration,
    readRemote: vi.fn(async ([filter]: Record<string, unknown>[]) => {
      const { kinds, artifact } = must(filter);
      if ((kinds as number[])[0] !== 0)
        return artifact === "current" ? subscriptions : [];
      if (!(await step("sources"))) throw new Error("Source read failed");
      return [...profiles];
    }),
  };
  let snapshot = {
    status: "ready",
    generation: 1,
    scope: "s",
    origin,
    viewer: VIEWER,
    session,
  };
  const webhookGateway = {
    discover: vi.fn(async () => (advertised ? RELAY : null)),
    createIntegration: vi.fn(
      async (_relay: string, body: Record<string, unknown>) => {
        const created = registration(
          CREATED,
          String(body.source_agent),
          String(body.provider),
        );
        if (!registrations.some((entry) => entry.id === CREATED))
          registrations.push(created);
        return { id: CREATED, delivery_url: URL_ };
      },
    ),
    putIntegration: vi.fn(
      async (_relay: string, id: string, body: Record<string, unknown>) => ({
        id,
        ...savedConfig,
        ...body,
      }),
    ),
    putIntegrationSecret: vi.fn(
      async (_relay: string, id: string, _body: Record<string, unknown>) => {
        if (!registrations.some((entry) => entry.id === id))
          throw Object.assign(
            new Error("The webhook gateway rejected the request"),
            { status: 404, code: "not_found", current: null },
          );
        return { id, delivery_url: URL_ };
      },
    ),
    listIntegrations: vi.fn(async () => {
      if (!(await step("gateway"))) throw new Error("Gateway list failed");
      return { integrations: [...registrations], next: null };
    }),
    deleteIntegration: vi.fn(async (_relay: string, id: string) => {
      const index = registrations.findIndex((entry) => entry.id === id);
      if (index !== -1) registrations.splice(index, 1);
      return { deleted: true };
    }),
  };
  const host = {
    prepareRemoteAgentAuthorization: vi.fn(async () => auth),
    // Like the app's host, a new object on each read.
    get webhookGateway() {
      return gateway ? { ...webhookGateway } : undefined;
    },
    ...(clipboard && {
      writeClipboardText: vi.fn(async (_text: string) => {}),
    }),
  };
  hotkey = createTrigger();
  const relayListeners = new Set<() => void>();
  const rerender = () =>
    act(async () => {
      snapshot = { ...snapshot };
      for (const listener of relayListeners) listener();
    });
  const Settings = webhookSettings({
    relay: {
      snapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        relayListeners.add(listener);
        return () => relayListeners.delete(listener);
      },
    },
    host,
    keys: agentKeys(identity as unknown as SignInServer),
    create: hotkey,
  } as unknown as Parameters<typeof webhookSettings>[0]);
  render(<Settings />);
  await act(async () => {});
  if (creating) pressHotkey();
  const release = (read: Read) => act(async () => held[read].shift()?.());
  return {
    requests,
    identity,
    host,
    memberAdministration,
    auth,
    outbox,
    webhookGateway,
    session,
    profiles,
    release,
    rerender,
  };
}

const pressHotkey = () => act(() => hotkey.fire());
const listedRows = () =>
  within(integrations())
    .getAllByRole("button")
    .map((row) => row.textContent)
    .filter((name) => name !== "+ New webhook");
const delivery = () =>
  screen.queryByText(/^Webhook (created|registered)$/)?.textContent ?? "";
const ready = () => screen.findByRole("combobox", { name: "Provider" });
function must<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("missing");
  return value;
}
const combobox = (name: string) => screen.getByRole("combobox", { name });
const disabled = (control: HTMLElement) =>
  control.hasAttribute("disabled") ||
  control.getAttribute("aria-disabled") === "true" ||
  control.hasAttribute("data-disabled");
async function options(name: string) {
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
  await waitFor(() => expect(screen.queryByRole("option")).toBeNull());
}
const nameField = () =>
  screen.getByRole<HTMLInputElement>("textbox", { name: "Name" });
const secretField = () =>
  screen.getByLabelText<HTMLInputElement>("Signing secret");
const create = () =>
  fireEvent.click(screen.getByRole("button", { name: "Create webhook" }));
const channelExpr = () =>
  screen.queryByRole("textbox", {
    name: "Channel expression",
  }) as HTMLTextAreaElement | null;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("lists the supported providers and delivery modes and asks for a channel expression only when the provider selects the channel", async () => {
  await setup();
  await ready();
  expect(await options("Provider")).toEqual(["PagerDuty", "GitHub", "Custom"]);
  expect(await options("Updates")).toEqual([
    "Post a new message",
    "Reply in thread",
    "Update the original message",
  ]);
  expect(combobox("Updates").textContent).toBe("Update the original message");
  expect(screen.queryByText("Signing secret")).toBeNull();
  expect(await options("Delivery")).toEqual([
    "Channel subscriptions",
    "Provider selects the destination channel",
  ]);
  expect(channelExpr()).toBeNull();

  await choose("Delivery", "Provider selects the destination channel");
  expect(channelExpr()).toBeTruthy();
  await choose("Delivery", "Channel subscriptions");
  expect(channelExpr()).toBeNull();
});

it("puts the name first, keeps a typed name across provider changes and shows the group id read-only", async () => {
  await setup();
  await ready();
  const controls = [nameField(), combobox("Provider"), combobox("Delivery")];
  for (const [index, control] of controls.slice(1).entries())
    expect(
      must(controls[index]).compareDocumentPosition(control) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

  const name = nameField();
  expect(name.value).toBe("PagerDuty");
  await choose("Provider", "GitHub");
  expect(name.value).toBe("GitHub");
  fireEvent.change(name, { target: { value: "Deploys" } });
  await choose("Provider", "PagerDuty");
  expect(name.value).toBe("Deploys");

  const groupId = screen.getByRole("textbox", {
    name: "Group id expression",
  }) as HTMLTextAreaElement;
  expect(groupId.readOnly).toBe(false);
  expect(groupId.value).toBe("payload.event.data.id");
  await choose("Provider", "GitHub");
  expect(
    screen.queryByRole("textbox", { name: "Group id expression" }),
  ).toBeNull();
  await choose("Updates", "Reply in thread");
  expect(
    (
      screen.getByRole("textbox", {
        name: "Group id expression",
      }) as HTMLTextAreaElement
    ).value,
  ).toBe("");
});

it("needs a group id for grouped updates and sends the edited expression", async () => {
  const { webhookGateway } = await setup();
  await ready();
  const button = screen.getByRole("button", {
    name: "Create webhook",
  }) as HTMLButtonElement;
  const groupId = screen.getByRole("textbox", { name: "Group id expression" });
  fireEvent.change(groupId, { target: { value: " " } });
  expect(button.disabled).toBe(true);
  fireEvent.change(groupId, {
    target: { value: "payload.event.data.incident_key" },
  });
  expect(button.disabled).toBe(false);
  create();

  await waitFor(() => expect(delivery()).toContain("Webhook created"));
  expect(webhookGateway.createIntegration.mock.calls[0]?.[1]).toMatchObject({
    group_key_expr: "payload.event.data.incident_key",
    group_key_action: "update_message",
  });
});

it("pre-fills PagerDuty's card layout, clears it for a provider without a preset and sends it", async () => {
  const { webhookGateway } = await setup();
  await ready();
  const messageData = () =>
    screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message data expression",
    }).value;
  expect(messageData()).toBe(PAGERDUTY_CARD_LAYOUT);
  await choose("Provider", "GitHub");
  expect(messageData()).toBe("");
  await choose("Provider", "PagerDuty");
  expect(messageData()).toBe(PAGERDUTY_CARD_LAYOUT);
  create();

  await waitFor(() => expect(delivery()).toContain("Webhook created"));
  expect(webhookGateway.createIntegration.mock.calls[0]?.[1]).toMatchObject({
    message_data_expr: PAGERDUTY_CARD_LAYOUT.trim(),
  });
});

it("previews the draft card with local sample data and only sends the expression", async () => {
  // jsdom has no Web Workers. Run the same CEL evaluator on this thread.
  vi.stubGlobal(
    "Worker",
    class {
      onmessage?: (event: { data: PreviewResult }) => void;
      postMessage(input: PreviewInput) {
        this.onmessage?.({ data: evaluatePreview(input) });
      }
      terminate() {}
    },
  );
  const { webhookGateway } = await setup();
  await ready();
  fireEvent.click(within(advanced()).getByText("Advanced formatting"));
  const preview = within(
    await screen.findByRole("region", { name: "Card preview" }),
  );
  expect(
    disabled(await preview.findByRole("button", { name: /Acknowledge/ })),
  ).toBe(true);
  expect(preview.queryByRole("link")).toBeNull();

  fireEvent.click(preview.getByRole("button", { name: "Edit sample payload" }));
  const sample = preview.getByRole<HTMLTextAreaElement>("textbox");
  const payload = JSON.parse(sample.value);
  payload.event.event_type = "incident.acknowledged";
  payload.event.data.title = "Sample only";
  fireEvent.change(sample, { target: { value: JSON.stringify(payload) } });
  await preview.findByText("Sample only");

  const expression = `{
    "schema": "card-layout",
    "version": "1",
    "payload": {"blocks": [{"type": "title", "text": event.type + " - " + payload.event.data.title}]}
  }`;
  fireEvent.change(screen.getByLabelText("Message data expression"), {
    target: { value: expression },
  });
  await preview.findByText("incident.acknowledged - Sample only");
  expect(webhookGateway.createIntegration).not.toHaveBeenCalled();
  create();
  await screen.findByText("Webhook created");
  const body = webhookGateway.createIntegration.mock.calls[0]?.[1];
  expect(body?.message_data_expr).toBe(expression);
  expect(JSON.stringify(body)).not.toContain("Sample only");
});

it("registers a custom provider with the message preset and offers to save its secret afterward", async () => {
  const { webhookGateway } = await setup();
  await ready();
  await choose("Provider", "Custom");
  expect(screen.queryByText("Signing secret")).toBeNull();
  create();

  await screen.findByText("Webhook created");
  const body = webhookGateway.createIntegration.mock.calls[0]?.[1];
  expect(body).toMatchObject({
    provider: "internal",
    message_expr: "payload.message",
    delivery_mode: "channel_subscriptions",
  });
  expect(body).not.toHaveProperty("secret");
  expect(screen.getByRole("button", { name: "Save secret" })).toBeTruthy();
});

it("sends a required secret with the first registration", async () => {
  const { webhookGateway } = await setup();
  await ready();
  await choose("Provider", "GitHub");
  fireEvent.change(
    screen.getByRole("textbox", { name: "Message expression" }),
    { target: { value: "payload.action" } },
  );
  const button = screen.getByRole("button", {
    name: "Create webhook",
  }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  fireEvent.change(secretField(), { target: { value: "chosen-secret" } });
  expect(button.disabled).toBe(false);
  create();

  await waitFor(() => expect(delivery()).toContain("Webhook created"));
  expect(webhookGateway.createIntegration.mock.calls[0]?.[1]).toMatchObject({
    revision: 1,
    provider: "github",
    secret: "chosen-secret",
  });
  expect(screen.queryByText("Signing secret")).toBeNull();
  expect(screen.queryByDisplayValue("chosen-secret")).toBeNull();
});

it("retries a sent registration with the same agent and operation, its formatting locked", async () => {
  const { requests, webhookGateway } = await setup();
  await ready();
  webhookGateway.createIntegration.mockRejectedValueOnce(
    Object.assign(
      new Error("The webhook gateway request could not be confirmed"),
      { status: null, code: null, current: null },
    ),
  );
  create();
  await screen.findByRole("alert");
  expect(disabled(combobox("Delivery"))).toBe(true);
  expect(
    (
      screen.getByRole("textbox", {
        name: "Message expression",
      }) as HTMLTextAreaElement
    ).disabled,
  ).toBe(true);

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(delivery()).toContain("Webhook created"));
  expect(requests).toHaveLength(2);
  const [first, second] = webhookGateway.createIntegration.mock.calls.map(
    (call) => call[1],
  );
  expect(second).toBe(first);
  expect(webhookGateway.putIntegrationSecret).not.toHaveBeenCalled();
});

it("unlocks the formatting for a new operation after the gateway definitively rejects it", async () => {
  const { webhookGateway } = await setup();
  await ready();
  webhookGateway.createIntegration.mockRejectedValueOnce(
    Object.assign(new Error("The webhook gateway rejected the request"), {
      status: 400,
      code: "invalid_expression",
      current: null,
    }),
  );
  create();
  await screen.findByRole("alert");
  const message = screen.getByRole("textbox", {
    name: "Message expression",
  }) as HTMLTextAreaElement;
  expect(message.disabled).toBe(false);
  fireEvent.change(message, { target: { value: "payload.event.data.title" } });
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(delivery()).toContain("Webhook created"));
  const [first, second] = webhookGateway.createIntegration.mock.calls.map(
    (call) => must(call[1]),
  );
  expect(second?.message_expr).toBe("payload.event.data.title");
  expect(second?.operation_id).not.toBe(first?.operation_id);
  expect(second?.source_agent).toBe(first?.source_agent);
});

it("explains a gateway refusal by its error code", async () => {
  const { webhookGateway } = await setup();
  await ready();
  webhookGateway.createIntegration.mockRejectedValueOnce(
    Object.assign(new Error("The webhook gateway rejected the request"), {
      status: 403,
      code: "not_integration_owner",
      current: null,
    }),
  );
  create();
  expect((await screen.findByRole("alert")).textContent).toBe(
    "You don't own this webhook's source agent.",
  );
});

it("stops creating once the page that started it is gone", async () => {
  const { identity, host, webhookGateway } = await setup();
  await ready();
  let registered!: () => void;
  const request = must(identity.request.getMockImplementation());
  identity.request.mockImplementationOnce(
    (input) =>
      new Promise((resolve) => {
        registered = () => resolve(request(input));
      }),
  );
  create();
  await waitFor(() => expect(identity.request).toHaveBeenCalledTimes(1));
  cleanup();
  await act(async () => registered());
  expect(host.prepareRemoteAgentAuthorization).not.toHaveBeenCalled();
  expect(webhookGateway.createIntegration).not.toHaveBeenCalled();
});

it("starts a fresh form for another webhook after one is created", async () => {
  const { webhookGateway } = await setup();
  await ready();
  const name = nameField;
  fireEvent.change(name(), { target: { value: "PagerDuty prod" } });
  create();
  await waitFor(() => expect(delivery()).toContain("Webhook created"));
  expect(name().disabled).toBe(true);
  pressHotkey();
  expect(screen.queryByText("Webhook created")).toBeNull();
  expect(name().value).toBe("PagerDuty");
  expect(name().disabled).toBe(false);
  expect(
    (
      screen.getByRole("button", {
        name: "Create webhook",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(false);
  create();
  await waitFor(() =>
    expect(webhookGateway.createIntegration).toHaveBeenCalledTimes(2),
  );
});

it("retries a failed source-agent registration with the same idempotency key", async () => {
  const { requests, identity } = await setup();
  await ready();
  identity.request.mockImplementationOnce(async (input) => {
    requests.push(input);
    return { status: 503, headers: {}, body: "{}" };
  });
  create();
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(delivery()).toContain("Webhook created"));
  const [failed, retried] = requests.filter((entry) => entry.path === REGISTER);
  expect(JSON.parse(failed?.body ?? "").idempotency_key).toMatch(
    /^[0-9a-f-]{36}$/,
  );
  expect(retried).toEqual(failed);
});

it("registers, attests, creates the webhook, then saves the secret", async () => {
  const { requests, host, memberAdministration, auth, outbox, webhookGateway } =
    await setup();
  await ready();
  create();

  await waitFor(() => expect(delivery()).toContain("Webhook created"));
  expect(requests.map((request) => [request.path, request.relay])).toEqual([
    [REGISTER, "https://relay.example.org"],
    [ATTEST, "https://relay.example.org"],
  ]);
  expect(JSON.parse(requests[0]?.body ?? "")).toEqual({
    agent_name: "PagerDuty",
    agent_type: "AGENT_TYPE_FIRST_PARTY_WEBHOOK",
    idempotency_key: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
  expect(host.prepareRemoteAgentAuthorization).toHaveBeenCalledWith(
    AGENT,
    expect.any(AbortSignal),
  );
  expect(JSON.parse(requests[1]?.body ?? "")).toEqual({
    agent_pubkey: AGENT,
    owner_auth_tag_json: JSON.stringify(auth),
    community_url: "wss://relay.example.org",
  });

  const [relay, first] = must(webhookGateway.createIntegration.mock.calls[0]);
  expect(relay).toBe(RELAY);
  expect(first).toMatchObject({
    revision: 1,
    source_agent: AGENT,
    provider: "pagerduty",
    delivery_mode: "channel_subscriptions",
    group_key_expr: "payload.event.data.id",
    group_key_action: "update_message",
  });
  expect(first).not.toHaveProperty("secret");
  expect(first).not.toHaveProperty("channel_expr");
  expect(memberAdministration.run).not.toHaveBeenCalled();
  expect(outbox.send).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue(URL_)).toBeTruthy();

  const secret = secretField();
  expect(secret.type).toBe("password");
  webhookGateway.putIntegrationSecret.mockRejectedValueOnce(
    new Error("offline"),
  );
  fireEvent.change(secret, { target: { value: " from-pagerduty\n" } });
  fireEvent.click(screen.getByRole("button", { name: "Save secret" }));
  await screen.findByText("offline");
  fireEvent.click(screen.getByRole("button", { name: "Save secret" }));
  await screen.findByText("Secret saved. It can't be read back.");
  const [, sameId, second] = must(
    webhookGateway.putIntegrationSecret.mock.calls[0],
  );
  const [, , retried] = must(webhookGateway.putIntegrationSecret.mock.calls[1]);
  expect(sameId).toBe(CREATED);
  expect(second).toEqual({
    revision: 2,
    secret: "from-pagerduty",
    operation_id: expect.any(String),
  });
  expect(second.operation_id).not.toBe(first.operation_id);
  expect(retried).toBe(second);
  expect(screen.queryByDisplayValue("from-pagerduty")).toBeNull();

  webhookGateway.putIntegrationSecret.mockRejectedValueOnce(
    Object.assign(new Error("The webhook gateway rejected the request"), {
      status: 409,
      code: "stale_revision",
      current: 5,
    }),
  );
  fireEvent.change(secret, { target: { value: "rotated" } });
  fireEvent.click(screen.getByRole("button", { name: "Save secret" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "This webhook changed somewhere else after it was created. The secret wasn't saved, so that change isn't overwritten.",
  );
  expect(webhookGateway.putIntegrationSecret).toHaveBeenCalledTimes(3);
  expect(webhookGateway.putIntegrationSecret.mock.calls[2]?.[2]).toMatchObject({
    revision: 3,
    secret: "rotated",
  });
});

it.each(["payload.data.channel", "payload.channel"])(
  "registers provider-selected routing with %s",
  async (expression) => {
    const { memberAdministration, outbox, webhookGateway } = await setup();
    await ready();
    await choose("Delivery", "Provider selects the destination channel");
    const button = screen.getByRole("button", {
      name: "Create webhook",
    }) as HTMLButtonElement;
    expect(advanced().open).toBe(false);
    expect(button.disabled).toBe(false);
    fireEvent.click(within(advanced()).getByText("Advanced formatting"));
    const field = must(channelExpr());
    expect(advanced().contains(field)).toBe(true);
    expect(field.value).toBe("payload.data.channel");
    if (expression !== field.value) {
      fireEvent.change(field, { target: { value: "" } });
      expect(button.disabled).toBe(true);
      fireEvent.change(field, { target: { value: `  ${expression}  ` } });
      expect(button.disabled).toBe(false);
    }
    create();

    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(
        "Webhook created",
      ),
    );
    expect(webhookGateway.createIntegration.mock.calls[0]?.[1]).toMatchObject({
      delivery_mode: "caller_selects_channel",
      channel_expr: expression,
    });
    expect(must(channelExpr()).disabled).toBe(true);
    expect(memberAdministration.run).not.toHaveBeenCalled();
    expect(outbox.send).not.toHaveBeenCalled();
  },
);

it("shows only a notice when the community advertises no webhook gateway or the host can't reach one", async () => {
  const { webhookGateway } = await setup({ advertised: false });
  expect(webhookGateway.discover).toHaveBeenCalledWith(
    "https://relay.example.org",
  );
  expect(screen.getByRole("status").textContent).toBe(
    "This community doesn't have a webhook gateway.",
  );
  expect(screen.queryByRole("navigation", { name: "Integrations" })).toBeNull();
  cleanup();
  await setup({ gateway: false });
  expect(screen.getByRole("status").textContent).toBe(
    "This community doesn't have a webhook gateway.",
  );
});

const integrations = () =>
  screen.getByRole("navigation", { name: "Integrations" });
const advanced = () =>
  must(screen.getByText("Advanced formatting").closest("details"));

it("lists gateway integrations and shows their webhook URLs and channels", async () => {
  const { host, session } = await setup({
    creating: false,
    clipboard: true,
    profiles: [
      profile(OTHER, "Deploys", VIEWER),
      profile(AGENT, "PagerDuty prod", VIEWER),
    ],
    registrations: [
      registration("pagerduty", AGENT),
      registration("deploys", OTHER, "github"),
    ],
    subscriptions: [
      subscription(UNLISTED, OTHER, 'payload.action == "opened"'),
      subscription("ops", OTHER, 'event.provider == "pagerduty"'),
      subscription("alerts", AGENT, "true"),
    ],
  });
  await within(integrations()).findByRole("heading", {
    name: "2 integrations",
  });
  const rows = within(integrations()).getAllByRole("button");
  expect(rows.map((row) => row.textContent)).toEqual([
    "DeploysYours",
    "PagerDuty prodYours",
  ]);
  expect(must(rows[0]).getAttribute("aria-current")).toBe("true");
  expect(
    within(
      screen.getByRole("region", { name: "Integration detail" }),
    ).getByRole("heading", { level: 3 }).textContent,
  ).toBe("Deploys");
  expect(screen.queryByRole("region", { name: "Create webhook" })).toBeNull();

  pressHotkey();
  expect(must(rows[0]).getAttribute("aria-current")).toBeNull();
  expect(screen.getByRole("region", { name: "Create webhook" })).toBeTruthy();
  fireEvent.change(nameField(), { target: { value: "Typed" } });
  fireEvent.click(must(rows[0]));
  expect(must(rows[0]).getAttribute("aria-current")).toBe("true");
  expect(screen.queryByRole("region", { name: "Create webhook" })).toBeNull();
  const detail = screen.getByRole("region", { name: "Integration detail" });
  expect(within(detail).getByRole("heading", { level: 3 }).textContent).toBe(
    "Deploys",
  );
  expect(
    within(detail).getByText(`Yours · source agent ${OTHER.slice(0, 8)}`),
  ).toBeTruthy();
  const url = within(detail).getByRole<HTMLInputElement>("textbox", {
    name: "Webhook URL",
  });
  expect(url.readOnly).toBe(true);
  expect(url.value).toBe("https://relay.example.org/webhooks/deploys");
  fireEvent.click(
    within(detail).getByRole("button", { name: "Copy webhook URL" }),
  );
  await within(detail).findAllByText("Copied");
  expect(host.writeClipboardText).toHaveBeenCalledWith(url.value);
  const channels = await within(detail).findByRole("list");
  expect(
    within(channels)
      .getAllByRole("listitem")
      .map((item) => item.textContent),
  ).toEqual(["#66666666custom expression", "#opsall events"]);
  expect(session.readRemote).toHaveBeenCalledWith([
    {
      kinds: [45010],
      artifact: "current",
      "#type": ["webhook.subscription"],
      "#p": [OTHER],
      limit: 500,
    },
  ]);

  fireEvent.click(must(rows[1]));
  expect(
    screen.getByRole<HTMLInputElement>("textbox", { name: "Webhook URL" })
      .value,
  ).toBe("https://relay.example.org/webhooks/pagerduty");

  pressHotkey();
  expect(
    screen.queryByRole("region", { name: "Integration detail" }),
  ).toBeNull();
  expect(nameField().value).toBe("Typed");
});

it("says when an integration isn't subscribed in a channel the viewer can see", async () => {
  await setup({
    profiles: [profile(OTHER, "Deploys", VIEWER)],
    registrations: [registration("deploys", OTHER)],
  });
  fireEvent.click(
    await within(integrations()).findByRole("button", { name: /^Deploys/ }),
  );
  expect(
    await screen.findByText("It isn't subscribed in any channel you can see."),
  ).toBeTruthy();
});

it("adds a newly created webhook to the list", async () => {
  const { profiles } = await setup();
  await within(integrations()).findByRole("heading", {
    name: "0 integrations",
  });
  expect(
    screen.getByText("There are no webhooks in this community yet."),
  ).toBeTruthy();
  profiles.push(profile(AGENT, "PagerDuty", VIEWER));
  create();
  await within(integrations()).findByRole("heading", { name: "1 integration" });
  expect(
    within(integrations()).getByRole("button", { name: /^PagerDuty/ }),
  ).toBeTruthy();
  expect(screen.getByRole("region", { name: "Create webhook" })).toBeTruthy();
  expect(delivery()).toContain("Webhook created");
});

it("archives the source agent, removes the gateway row and retains the relay profile", async () => {
  const { webhookGateway, profiles, session } = await setup({
    creating: false,
    profiles: [profile(AGENT, "PagerDuty prod", VIEWER)],
    registrations: [registration("pagerduty", AGENT)],
  });
  fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(webhookGateway.deleteIntegration).not.toHaveBeenCalled();
  expect(session.archives.state(AGENT)).toBe("not-archived");
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  session.archives.request.mockRejectedValueOnce(
    new Error("Archive unavailable"),
  );
  fireEvent.click(screen.getByRole("button", { name: "Delete webhook" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Archive unavailable",
  );
  expect(webhookGateway.deleteIntegration).not.toHaveBeenCalled();
  const deleteOnGateway = must(
    webhookGateway.deleteIntegration.getMockImplementation(),
  );
  webhookGateway.deleteIntegration.mockImplementationOnce(async (relay, id) => {
    await deleteOnGateway(relay, id);
    throw new Error("Gateway unavailable");
  });
  fireEvent.click(screen.getByRole("button", { name: "Delete webhook" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Gateway unavailable",
  );
  expect(session.archives.state(AGENT)).toBe("archived");
  expect(
    within(integrations()).getByRole("button", { name: /^PagerDuty prod/ }),
  ).toBeTruthy();
  webhookGateway.deleteIntegration.mockRejectedValueOnce(
    Object.assign(new Error("Not found"), { status: 404, code: "not_found" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Delete webhook" }));
  await within(integrations()).findByRole("heading", {
    name: "0 integrations",
  });
  expect(
    within(integrations()).queryByRole("button", { name: /^PagerDuty prod/ }),
  ).toBeNull();
  expect(profiles).toHaveLength(1);
});

it("lists other people's integrations read-only after yours and hides deleted and archived ones", async () => {
  await setup({
    creating: false,
    profiles: [
      profile(AGENT, "PagerDuty prod", VIEWER),
      profile(OTHER, "Deploys", OTHER_OWNER),
      profile(SHARED, "Alerts", OTHER_OWNER),
      profile(REMOVED, "Removed", VIEWER),
      profile(RETIRED, "Retired", OTHER_OWNER),
    ],
    registrations: [registration("pagerduty", AGENT)],
    subscriptions: [
      subscription("ops", OTHER, 'event.provider == "pagerduty"'),
    ],
    archivedAgents: [RETIRED],
  });
  await within(integrations()).findByRole("heading", {
    name: "3 integrations",
  });
  const rows = within(integrations()).getAllByRole("button");
  expect(rows.map((row) => row.textContent)).toEqual([
    "PagerDuty prodYours",
    `AlertsOwner ${OTHER_OWNER.slice(0, 8)}`,
    `DeploysOwner ${OTHER_OWNER.slice(0, 8)}`,
  ]);
  expect(must(rows[0]).getAttribute("aria-current")).toBe("true");

  fireEvent.click(must(rows[2]));
  const detail = screen.getByRole("region", { name: "Integration detail" });
  expect(
    within(detail).getByText(
      `Owner ${OTHER_OWNER.slice(0, 8)} · source agent ${OTHER.slice(0, 8)}`,
    ),
  ).toBeTruthy();
  expect(
    within(detail).getByText(
      "Its owner can view the webhook URL, edit settings and delete the webhook.",
    ),
  ).toBeTruthy();
  expect(
    within(detail).queryByRole("textbox", { name: "Webhook URL" }),
  ).toBeNull();
  expect(within(detail).queryByRole("button", { name: "Delete" })).toBeNull();
  expect(
    within(detail).queryByRole("button", { name: "Reset secret" }),
  ).toBeNull();
  expect(
    within(detail).queryByRole("button", { name: "Edit expressions" }),
  ).toBeNull();
  const channels = await within(detail).findByRole("list");
  expect(
    within(channels)
      .getAllByRole("listitem")
      .map((item) => item.textContent),
  ).toEqual(["#opsall events"]);
});

const READ_ERRORS: Record<Read, string> = {
  gateway: "Gateway list failed",
  sources: "Source read failed",
  archive: "Couldn't check which integrations are archived.",
  owners: "Couldn't check who owns these integrations.",
};
const COMPLETE = [
  "PagerDuty prodYours",
  `DeploysOwner ${OTHER_OWNER.slice(0, 8)}`,
];

async function setupReads(reads: Partial<Record<Read, Step[]>>) {
  return setup({
    reads,
    profiles: [
      profile(AGENT, "PagerDuty prod", VIEWER),
      profile(OTHER, "Deploys", OTHER_OWNER),
      profile(REMOVED, "Removed", VIEWER),
      profile(RETIRED, "Retired", OTHER_OWNER),
    ],
    registrations: [registration("pagerduty", AGENT)],
    archivedAgents: [RETIRED],
  });
}

function expectIncomplete() {
  expect(within(integrations()).getByRole("heading").textContent).toBe(
    "Integrations",
  );
  expect(
    within(integrations()).queryByText(
      "There are no webhooks in this community yet.",
    ),
  ).toBeNull();
  const rows = listedRows();
  expect(
    rows.filter((row) => /Deploys|Removed|Retired/.test(row ?? "")),
  ).toEqual([]);
}

async function retryAndComplete() {
  fireEvent.click(
    within(integrations()).getByRole("button", {
      name: "Retry loading integrations",
    }),
  );
  await within(integrations()).findByRole("heading", {
    name: "2 integrations",
  });
  expect(within(integrations()).queryByRole("alert")).toBeNull();
  expect(listedRows()).toEqual(COMPLETE);
}

const otherRead = (read: Read): Read =>
  read === "gateway" ? "sources" : "gateway";

it("lists the community once every read succeeds", async () => {
  await setupReads({});
  await within(integrations()).findByRole("heading", {
    name: "2 integrations",
  });
  expect(listedRows()).toEqual(COMPLETE);
});

it.each(READS)(
  "withholds the list when the %s read fails cold, and retries it",
  async (read) => {
    await setupReads({ [read]: ["fail"] });
    expect((await within(integrations()).findByRole("alert")).textContent).toBe(
      READ_ERRORS[read],
    );
    expectIncomplete();
    await retryAndComplete();
  },
);

it.each(READS)(
  "withholds the list when the %s reread fails after an earlier success",
  async (read) => {
    await setupReads({ [otherRead(read)]: ["fail"], [read]: ["ok", "fail"] });
    expect((await within(integrations()).findByRole("alert")).textContent).toBe(
      READ_ERRORS[otherRead(read)],
    );
    fireEvent.click(
      within(integrations()).getByRole("button", {
        name: "Retry loading integrations",
      }),
    );
    await waitFor(() =>
      expect(within(integrations()).getByRole("alert").textContent).toBe(
        READ_ERRORS[read],
      ),
    );
    expectIncomplete();
    await retryAndComplete();
  },
);

it.each(READS)(
  "withholds the list while the %s reread is in flight",
  async (read) => {
    const { release } = await setupReads({
      [otherRead(read)]: ["fail"],
      [read]: ["ok", "hold"],
    });
    expect((await within(integrations()).findByRole("alert")).textContent).toBe(
      READ_ERRORS[otherRead(read)],
    );
    fireEvent.click(
      within(integrations()).getByRole("button", {
        name: "Retry loading integrations",
      }),
    );
    await waitFor(() =>
      expect(within(integrations()).queryByRole("alert")).toBeNull(),
    );
    expect(
      within(integrations()).getByText("Loading integrations…"),
    ).toBeTruthy();
    expectIncomplete();
    await release(read);
    await within(integrations()).findByRole("heading", {
      name: "2 integrations",
    });
    expect(listedRows()).toEqual(COMPLETE);
  },
);

it("offers no way to create a webhook until its shortcut is pressed", async () => {
  await setup({
    creating: false,
    profiles: [profile(OTHER, "Deploys", OTHER_OWNER)],
  });
  await within(integrations()).findByRole("heading", { name: "1 integration" });
  expect(screen.queryByRole("region", { name: "Create webhook" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Create webhook/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "+ New webhook" })).toBeNull();
  expect(hotkey.available()).toBe(true);
  pressHotkey();
  expect(screen.getByRole("region", { name: "Create webhook" })).toBeTruthy();
});

it("keeps a way back to the form after its shortcut opened it and a webhook is selected", async () => {
  await setup({
    creating: false,
    profiles: [profile(OTHER, "Deploys", OTHER_OWNER)],
  });
  await within(integrations()).findByRole("heading", { name: "1 integration" });
  pressHotkey();
  fireEvent.click(
    within(integrations()).getByRole("button", { name: /^Deploys/ }),
  );
  expect(screen.queryByRole("region", { name: "Create webhook" })).toBeNull();
  const back = within(integrations()).getByRole("button", {
    name: "+ New webhook",
  });
  expect(back.getAttribute("aria-current")).toBeNull();
  fireEvent.click(back);
  expect(screen.getByRole("region", { name: "Create webhook" })).toBeTruthy();
  expect(back.getAttribute("aria-current")).toBe("true");
  fireEvent.click(
    within(integrations()).getByRole("button", { name: /^Deploys/ }),
  );
  pressHotkey();
  expect(screen.getByRole("region", { name: "Create webhook" })).toBeTruthy();
});

it("copies the webhook URL where the host can write the clipboard", async () => {
  const { host } = await setup({ clipboard: true });
  await ready();
  create();
  fireEvent.click(
    await screen.findByRole("button", { name: "Copy webhook URL" }),
  );
  await screen.findAllByText("Copied");
  expect(
    (host as unknown as { writeClipboardText: ReturnType<typeof vi.fn> })
      .writeClipboardText,
  ).toHaveBeenCalledWith(URL_);
});

it("offers no copy button without a host clipboard and selects the URL on focus", async () => {
  await setup();
  await ready();
  create();
  const url = (await screen.findByRole("textbox", {
    name: "Webhook URL",
  })) as HTMLInputElement;
  expect(url.readOnly).toBe(true);
  expect(screen.queryByRole("button", { name: "Copy webhook URL" })).toBeNull();
  fireEvent.focus(url);
  expect([url.selectionStart, url.selectionEnd]).toEqual([0, URL_.length]);
});

it("keeps the formatting preset collapsed and opens it for a provider without one", async () => {
  await setup();
  await ready();
  expect(advanced().open).toBe(false);
  expect(screen.getByText("Filled in from the PagerDuty preset.")).toBeTruthy();
  await choose("Provider", "GitHub");
  expect(advanced().open).toBe(true);
  expect(
    screen.getByText("GitHub has no preset. Write the message expression."),
  ).toBeTruthy();
});

const stale = (current: number) =>
  Object.assign(new Error("Stale revision"), {
    status: 409,
    code: "stale_revision",
    current,
  });
const detailPane = async () =>
  within(await screen.findByRole("region", { name: "Integration detail" }));

it("resets an existing signing secret and retries an unconfirmed save with the same operation", async () => {
  const { webhookGateway } = await setup({
    creating: false,
    registrations: [registration(CREATED, AGENT, "github")],
  });
  webhookGateway.putIntegrationSecret
    .mockRejectedValueOnce(stale(4))
    .mockRejectedValueOnce(new Error("The gateway response was lost"));
  const detail = await detailPane();
  fireEvent.click(detail.getByRole("button", { name: "Reset secret" }));
  const secret = detail.getByLabelText<HTMLInputElement>(/New signing secret/);
  expect(secret.type).toBe("password");
  fireEvent.change(secret, { target: { value: " replacement-secret " } });
  fireEvent.click(detail.getByRole("button", { name: "Save secret" }));
  await detail.findByText("The gateway response was lost");
  fireEvent.click(detail.getByRole("button", { name: "Save secret" }));
  await detail.findByText("Secret saved. It can't be read back.");

  const [first, next, retry] = webhookGateway.putIntegrationSecret.mock.calls;
  expect(must(first)[2]).toMatchObject({
    revision: 2,
    secret: "replacement-secret",
  });
  expect(must(next)[2]).toMatchObject({
    revision: 5,
    secret: "replacement-secret",
  });
  expect(must(next)[2].operation_id).not.toBe(must(first)[2].operation_id);
  expect(must(retry)[2]).toBe(must(next)[2]);
  expect(detail.queryByDisplayValue("replacement-secret")).toBeNull();
  expect(webhookGateway.createIntegration).not.toHaveBeenCalled();
  expect(webhookGateway.deleteIntegration).not.toHaveBeenCalled();
});

it("replaces saved expressions and retries an unconfirmed save with the same body", async () => {
  const { webhookGateway } = await setup({
    creating: false,
    registrations: [
      {
        ...registration(CREATED, AGENT),
        settings: { revision: 4, config: savedConfig },
      },
    ],
  });
  webhookGateway.putIntegration.mockRejectedValueOnce(
    new Error("The gateway response was lost"),
  );
  const detail = await detailPane();
  fireEvent.click(detail.getByRole("button", { name: "Edit expressions" }));
  const field = (name: string) =>
    detail.getByLabelText<HTMLTextAreaElement>(name);
  expect(
    [
      "Channel expression",
      "Message expression",
      "Message data expression",
      "Group id expression",
    ].map((name) => field(name).value),
  ).toEqual([
    "payload.channel",
    "payload.title",
    "payload.layout",
    "payload.incident_id",
  ]);
  const save = () =>
    detail.getByRole<HTMLButtonElement>("button", { name: "Save expressions" });
  fireEvent.change(field("Channel expression"), { target: { value: "" } });
  expect(disabled(save())).toBe(true);
  fireEvent.change(field("Channel expression"), {
    target: { value: "payload.destination" },
  });
  fireEvent.change(field("Message expression"), {
    target: { value: "payload.summary" },
  });
  fireEvent.change(field("Message data expression"), { target: { value: "" } });
  fireEvent.click(save());
  await detail.findByText("The gateway response was lost");
  expect(field("Message expression").disabled).toBe(true);
  fireEvent.click(detail.getByRole("button", { name: "Retry save" }));
  await detail.findByText("Expressions saved.");

  const [first, retry] = webhookGateway.putIntegration.mock.calls;
  expect(first).toEqual([
    "https://relay.example.org",
    CREATED,
    {
      operation_id: expect.any(String),
      revision: 5,
      channel_expr: "payload.destination",
      message_expr: "payload.summary",
      message_data_expr: null,
      group_key_expr: "payload.incident_id",
    },
  ]);
  expect(must(retry)[2]).toBe(must(first)[2]);
  fireEvent.click(detail.getByRole("button", { name: "Edit expressions" }));
  expect(field("Message expression").value).toBe("payload.summary");
});

it("reloads expressions after a concurrent edit before allowing another save", async () => {
  const registrations: GatewayIntegration[] = [
    {
      ...registration(CREATED, AGENT),
      settings: { revision: 4, config: savedConfig },
    },
  ];
  const { webhookGateway } = await setup({ creating: false, registrations });
  webhookGateway.putIntegration.mockRejectedValueOnce(stale(5));
  const detail = await detailPane();
  fireEvent.click(detail.getByRole("button", { name: "Edit expressions" }));
  fireEvent.change(detail.getByLabelText("Message expression"), {
    target: { value: "payload.local" },
  });
  fireEvent.click(detail.getByRole("button", { name: "Save expressions" }));
  expect((await detail.findByRole("alert")).textContent).toContain(
    "Reload its settings",
  );
  registrations[0] = {
    ...must(registrations[0]),
    settings: {
      revision: 5,
      config: { ...savedConfig, message_expr: "payload.remote" },
    },
  };
  fireEvent.click(detail.getByRole("button", { name: "Reload settings" }));
  await waitFor(() =>
    expect(
      detail.getByLabelText<HTMLTextAreaElement>("Message expression").value,
    ).toBe("payload.remote"),
  );
  fireEvent.click(detail.getByRole("button", { name: "Save expressions" }));
  await detail.findByText("Expressions saved.");
  expect(webhookGateway.putIntegration.mock.calls[1]?.[2]).toMatchObject({
    revision: 6,
    message_expr: "payload.remote",
  });
});

it("asks for a fresh save after a concurrent secret update", async () => {
  const { webhookGateway } = await setup({
    creating: false,
    registrations: [registration(CREATED, AGENT)],
  });
  webhookGateway.putIntegrationSecret
    .mockRejectedValueOnce(stale(4))
    .mockRejectedValueOnce(stale(5));
  const detail = await detailPane();
  fireEvent.click(detail.getByRole("button", { name: "Reset secret" }));
  fireEvent.change(detail.getByLabelText(/New signing secret/), {
    target: { value: "new-secret" },
  });
  fireEvent.click(detail.getByRole("button", { name: "Save secret" }));
  expect((await detail.findByRole("alert")).textContent).toContain(
    "This webhook changed elsewhere.",
  );
  expect(webhookGateway.putIntegrationSecret).toHaveBeenCalledTimes(2);

  fireEvent.click(detail.getByRole("button", { name: "Save secret" }));
  await detail.findByText("Secret saved. It can't be read back.");
  expect(webhookGateway.putIntegrationSecret.mock.calls[2]?.[2]).toMatchObject({
    revision: 6,
    secret: "new-secret",
  });
});

it("keeps typed expressions when the secret is reset while they are being edited", async () => {
  const { webhookGateway } = await setup({
    creating: false,
    registrations: [
      {
        ...registration(CREATED, AGENT, "github"),
        settings: { revision: 4, config: savedConfig },
      },
    ],
  });
  webhookGateway.putIntegrationSecret.mockImplementationOnce(
    async (_relay: string, id: string, body: Record<string, unknown>) => ({
      id,
      delivery_url: `https://relay.example.org/webhooks/${id}`,
      ...savedConfig,
      revision: body.revision,
    }),
  );
  const detail = await detailPane();
  fireEvent.click(detail.getByRole("button", { name: "Edit expressions" }));
  fireEvent.change(detail.getByLabelText("Message expression"), {
    target: { value: "payload.typed" },
  });
  fireEvent.click(detail.getByRole("button", { name: "Reset secret" }));
  fireEvent.change(detail.getByLabelText(/New signing secret/), {
    target: { value: "new-secret" },
  });
  fireEvent.click(detail.getByRole("button", { name: "Save secret" }));
  await detail.findByText("Secret saved. It can't be read back.");
  fireEvent.click(detail.getByRole("button", { name: "Save expressions" }));
  await detail.findByText("Expressions saved.");
  expect(webhookGateway.putIntegration.mock.calls[0]?.[2]).toMatchObject({
    revision: 6,
    message_expr: "payload.typed",
  });
});

it("doesn't reload the list when the page renders again", async () => {
  const { webhookGateway, rerender } = await setup({
    creating: false,
    registrations: [registration(CREATED, AGENT)],
  });
  await detailPane();
  await rerender();
  await rerender();
  expect(webhookGateway.listIntegrations).toHaveBeenCalledTimes(1);
});

it("edits a new webhook's expressions after its secret was saved on the create form", async () => {
  const registrations: GatewayIntegration[] = [];
  const { webhookGateway } = await setup({ registrations });
  await ready();
  webhookGateway.createIntegration.mockImplementationOnce(async () => {
    registrations.push({
      ...registration(CREATED, AGENT),
      settings: { revision: 1, config: savedConfig },
    });
    return { id: CREATED, delivery_url: URL_ };
  });
  webhookGateway.putIntegrationSecret.mockImplementationOnce(
    async (_relay: string, id: string, body: Record<string, unknown>) => ({
      id,
      delivery_url: URL_,
      ...savedConfig,
      revision: body.revision,
    }),
  );
  create();
  fireEvent.change(await screen.findByLabelText("Signing secret"), {
    target: { value: "from-pagerduty" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save secret" }));
  await screen.findByText("Secret saved. It can't be read back.");
  fireEvent.click(
    await within(integrations()).findByRole("button", { name: /^PagerDuty/ }),
  );
  const detail = await detailPane();
  fireEvent.click(detail.getByRole("button", { name: "Edit expressions" }));
  fireEvent.click(detail.getByRole("button", { name: "Save expressions" }));
  await detail.findByText("Expressions saved.");
  expect(webhookGateway.putIntegration.mock.calls[0]?.[2]).toMatchObject({
    revision: 3,
  });
});

it("describes a custom sender's setup without naming a product", async () => {
  await setup();
  await ready();
  await choose("Provider", "Custom");
  expect(screen.queryByText(/Custom shows/)).toBeNull();
  screen.getByText(/save the secret your sender signs its requests with/);
  create();
  await screen.findByText("Send your webhook requests to this URL:");
  screen.getByText("Paste the secret your sender signs its requests with.");
  expect(screen.queryByText(/In Custom/)).toBeNull();
});

it("starts a new webhook from the New webhook row after one was created", async () => {
  await setup();
  await ready();
  create();
  await screen.findByText("Webhook created");
  fireEvent.click(
    await within(integrations()).findByRole("button", { name: /^PagerDuty/ }),
  );
  fireEvent.click(
    within(integrations()).getByRole("button", { name: "+ New webhook" }),
  );
  expect(screen.queryByText("Webhook created")).toBeNull();
  expect(disabled(nameField())).toBe(false);
});
