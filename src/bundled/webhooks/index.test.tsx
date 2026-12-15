// @vitest-environment jsdom
import type { Context } from "@deepseek-ai/cordis";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { apply } from "./index";
import type { Message } from "./message-data";

type Renderer = Parameters<Context["conversation"]["registerMessage"]>[0];

const SOURCE = "a".repeat(64);
const OWNER = "b".repeat(64);
const payload = {
  incidentId: "PABC123",
  title: "Elevated error rate",
  service: "Checkout",
  status: "triggered",
};
const incident = (
  data: unknown = { schema: "pagerduty-incident", version: "1", payload },
) => JSON.stringify(data);

function message(messageData?: string, authorId = SOURCE): Message {
  return {
    id: "incident",
    authorId,
    channelId: "test",
    createdAt: 0,
    attachments: [],
    mentions: [],
    reactions: [],
    replyCount: 0,
    participants: [],
    content: "PagerDuty triggered: Elevated error rate",
    ...(messageData === undefined ? {} : { messageData }),
  } as Message;
}

function renderer(
  id = "pagerduty-incident",
  sources = [SOURCE],
  owned = sources,
): Renderer {
  const registerMessage = vi.fn<(value: Renderer) => void>();
  const event = (pubkey: string) =>
    sources.includes(pubkey)
      ? { tags: [["t", "buzz:integration-source"]] }
      : { tags: [] };
  const owner = (pubkey: string) =>
    owned.includes(pubkey) ? OWNER : undefined;
  apply({
    conversation: { registerMessage },
    panels: { register: vi.fn() },
    host: {},
    pages: { register: vi.fn() },
    federatedIdentity: { apiAvailable: false },
    relay: {
      snapshot: () => ({
        status: "ready",
        session: { profiles: { event, owner } },
      }),
    },
  } as unknown as Context);
  expect(registerMessage).toHaveBeenCalledTimes(3);
  const match = registerMessage.mock.calls.find(([entry]) => entry.id === id);
  if (!match) throw new Error(`Renderer did not register: ${id}`);
  return match[0];
}

afterEach(cleanup);

it("renders an incident from an integration source's message-data", () => {
  const { matches, component: Card } = renderer();
  const input = message(incident());
  expect(matches(input)).toBe(true);
  render(<Card message={input} canOpen={() => false} open={() => false} />);
  const card = screen.getByRole("region", { name: "PagerDuty incident" });
  expect(card.getAttribute("data-tone")).toBe("danger");
  expect(screen.getByText("Triggered")).toBeTruthy();
  expect(screen.getByText("Elevated error rate")).toBeTruthy();
  expect(screen.getByText("#PABC123")).toBeTruthy();
  expect(screen.getByText("Checkout")).toBeTruthy();
});

it("leaves message-data from a tagged profile without a verified owner to the host renderer", () => {
  expect(
    renderer("pagerduty-incident", [SOURCE], []).matches(message(incident())),
  ).toBe(false);
});

it("leaves identical message-data from anyone else to the host renderer", () => {
  const { matches } = renderer();
  expect(matches(message(incident(), "b".repeat(64)))).toBe(false);
  expect(
    matches({ ...message(incident()), signerId: "b".repeat(64) } as Message),
  ).toBe(false);
});

it("renders optional spec fields and uses only HTTPS URLs without embedded credentials", () => {
  const { component: Card } = renderer();
  const input = message(
    incident({
      schema: "pagerduty-incident",
      version: "1",
      payload: {
        ...payload,
        status: "resolved",
        url: "https://example.com/incidents/PABC123",
        incidentType: "Base Incident",
        urgency: "high",
        serviceUrl: "https://attacker@example.com/service",
        triggeredVia: "Datadog",
        triggeredViaUrl: "javascript:alert(1)",
      },
    }),
  );
  render(<Card message={input} canOpen={() => false} open={() => false} />);
  expect(screen.getByRole("region").hasAttribute("data-settled")).toBe(true);
  expect(screen.getByText("Resolved")).toBeTruthy();
  expect(
    screen
      .getByRole("link", { name: "Elevated error rate" })
      .getAttribute("href"),
  ).toBe("https://example.com/incidents/PABC123");
  expect(screen.getByText("Base Incident")).toBeTruthy();
  expect(screen.getByText("high")).toBeTruthy();
  expect(screen.getByText("Datadog")).toBeTruthy();
  expect(screen.getAllByRole("link")).toHaveLength(1);
});

it.each([
  undefined,
  "not json",
  incident().replace('"version":"1"', '"version":"2"'),
  incident().replace('"pagerduty-incident"', '"datadog-monitor"'),
  incident({
    schema: "pagerduty-incident",
    version: "1",
    payload: { ...payload, status: "unknown" },
  }),
  incident({
    schema: "pagerduty-incident",
    version: "1",
    payload: { ...payload, incidentId: null },
  }),
  incident({ schema: "pagerduty-incident", version: "1", payload: [] }),
])(
  "leaves unsupported or malformed message-data to the host renderer",
  (data) => {
    expect(renderer().matches(message(data))).toBe(false);
  },
);

it("leaves forwarded messages to the host renderer", () => {
  expect(
    renderer().matches({ ...message(incident()), forward: {} } as Message),
  ).toBe(false);
});

it("dispatches a Datadog alert to its own renderer and expands the description", () => {
  const { matches, component: Card } = renderer("datadog-monitor");
  const description = Array.from(
    { length: 8 },
    (_, index) => `Line ${index + 1}`,
  ).join("\n");
  const input = message(
    JSON.stringify({
      schema: "datadog-monitor",
      version: "1",
      payload: {
        title: "Checkout request errors",
        status: "warning",
        url: "https://app.datadoghq.com/monitors/12345",
        description,
        tags: ["service:checkout", "env:test"],
        notified: ["@checkout-alerts"],
      },
    }),
  );

  expect(matches(input)).toBe(true);
  expect(renderer().matches(input)).toBe(false);
  render(<Card message={input} canOpen={() => false} open={() => false} />);
  expect(
    screen
      .getByRole("region", { name: "Datadog monitor" })
      .getAttribute("data-tone"),
  ).toBe("warning");
  expect(
    screen
      .getByRole("link", { name: "Checkout request errors" })
      .getAttribute("href"),
  ).toBe("https://app.datadoghq.com/monitors/12345");
  expect(screen.getByText("service:checkout, env:test")).toBeTruthy();
  expect(screen.getByText("@checkout-alerts")).toBeTruthy();
  expect(screen.queryByText(/Line 8/)).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  expect(screen.getByText(/Line 8/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show less" }));
  expect(screen.queryByText(/Line 8/)).toBeNull();
});

const layout = (payload: unknown, version = "1") =>
  JSON.stringify({ schema: "card-layout", version, payload });

it("renders a card from a layout in an integration source's message-data", () => {
  const { matches, component: Card } = renderer("card-layout");
  const input = message(
    layout({
      label: "Deploy",
      accent: "success",
      blocks: [
        {
          type: "header",
          text: "Deploys",
          icon: "datadog",
          reference: "#812",
          status: "Finished",
        },
        {
          type: "title",
          text: "checkout v2.4.1",
          url: "https://example.com/deploys/812",
        },
        { type: "text", text: "<b>Rolled out</b> to all regions." },
        {
          type: "fields",
          items: [
            {
              label: "Service",
              value: "Checkout",
              url: "https://example.com/services/checkout",
            },
          ],
        },
        { type: "context", items: ["Started by Riley", "4 minutes"] },
        { type: "divider" },
        {
          type: "actions",
          items: [
            {
              label: "Open deploy",
              url: "https://example.com/deploys/812/log",
            },
          ],
        },
      ],
    }),
  );
  expect(matches(input)).toBe(true);
  expect(renderer().matches(input)).toBe(false);
  const { container } = render(
    <Card message={input} canOpen={() => false} open={() => false} />,
  );
  const card = screen.getByRole("region", { name: "Deploy" });
  expect(card.getAttribute("data-tone")).toBe("success");
  expect(screen.getByText("Finished")).toBeTruthy();
  expect(screen.getByText("#812")).toBeTruthy();
  expect(screen.getByText("<b>Rolled out</b> to all regions.")).toBeTruthy();
  expect(container.querySelector("b")).toBeNull();
  expect(screen.getByText("Started by Riley · 4 minutes")).toBeTruthy();
  expect(container.querySelector("hr")).toBeTruthy();
  expect(
    screen
      .getAllByRole("link")
      .map((link) => [link.textContent, link.getAttribute("href")]),
  ).toEqual([
    ["checkout v2.4.1", "https://example.com/deploys/812"],
    ["Checkout", "https://example.com/services/checkout"],
    ["Open deploy", "https://example.com/deploys/812/log"],
  ]);
});

it("names a layout card after its header when it has no label, and is neutral without an accent", () => {
  const { component: Card } = renderer("card-layout");
  render(
    <Card
      canOpen={() => false}
      open={() => false}
      message={message(
        layout({
          blocks: [
            { type: "header", text: "Builds" },
            { type: "title", text: "Build 9 passed" },
          ],
        }),
      )}
    />,
  );
  expect(
    screen.getByRole("region", { name: "Builds" }).hasAttribute("data-tone"),
  ).toBe(false);
});

it("leaves a layout from an unverified source or with an invalid layout to the host renderer", () => {
  const valid = layout({ blocks: [{ type: "title", text: "Hello" }] });
  expect(renderer("card-layout").matches(message(valid))).toBe(true);
  expect(renderer("card-layout", [SOURCE], []).matches(message(valid))).toBe(
    false,
  );
  expect(renderer("card-layout").matches(message(valid, OWNER))).toBe(false);
  expect(
    renderer("card-layout").matches({
      ...message(valid),
      forward: {},
    } as Message),
  ).toBe(false);
  expect(
    renderer("card-layout").matches(
      message(
        layout({
          blocks: [{ type: "title", text: "Hello", url: "http://example.com" }],
        }),
      ),
    ),
  ).toBe(false);
  expect(
    renderer("card-layout").matches(
      message(layout({ blocks: [{ type: "markup", html: "<b>x</b>" }] })),
    ),
  ).toBe(false);
  expect(
    renderer("card-layout").matches(
      message(
        layout({
          blocks: [
            { type: "title", text: "Hello" },
            { type: "image", url: "https://example.com/a.png", alt: "Graph" },
          ],
        }),
      ),
    ),
  ).toBe(false);
});

it("still renders a PagerDuty layout card with a 1024-character title, truncated", () => {
  const { matches, component: Card } = renderer("card-layout");
  const input = message(
    layout({
      label: "PagerDuty incident",
      blocks: [
        { type: "header", text: "PagerDuty", icon: "pagerduty" },
        {
          type: "title",
          text: "E".repeat(1024),
          url: "https://example.com/incidents/1",
        },
      ],
    }),
  );
  expect(matches(input)).toBe(true);
  render(<Card message={input} canOpen={() => false} open={() => false} />);
  const link = screen.getByRole("link");
  expect(link.textContent).toBe(`${"E".repeat(299)}…`);
  expect(link.getAttribute("title")).toBe("example.com");
});

it("shows each action's destination host", () => {
  const { component: Card } = renderer("card-layout");
  render(
    <Card
      canOpen={() => false}
      open={() => false}
      message={message(
        layout({
          blocks: [
            {
              type: "actions",
              items: [
                { label: "Acknowledge", url: "https://pager.example.org/ack" },
              ],
            },
          ],
        }),
      )}
    />,
  );
  expect(
    screen.getByRole("link", { name: "Acknowledge" }).getAttribute("title"),
  ).toBe("pager.example.org");
});

const resolveButton = layout(
  {
    blocks: [
      { type: "header", text: "PagerDuty", reference: "#PABC123" },
      {
        type: "actions",
        items: [
          {
            type: "button",
            label: "Resolve",
            action: {
              id: "pagerduty.incident.resolve",
              payload: { incidentId: "PABC123" },
            },
          },
        ],
      },
    ],
  },
  "2",
);

it("shows a v2 action button as unavailable without a sign-in server", () => {
  const { matches, component: Card } = renderer("card-layout");
  const input = message(resolveButton);
  expect(matches(input)).toBe(true);
  expect(matches({ ...input, forward: {} } as Message)).toBe(false);
  render(<Card message={input} canOpen={() => false} open={() => false} />);
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Resolve #PABC123" })
      .disabled,
  ).toBe(true);
});

it("runs a v2 action on the community's sign-in server, only for a trusted source", async () => {
  const registerMessage = vi.fn<(value: Renderer) => void>();
  const request = vi.fn(async () => ({
    status: 200,
    headers: {},
    body: JSON.stringify({ action: "pagerduty.incident.resolve" }),
  }));
  let owned = false;
  apply({
    conversation: { registerMessage },
    panels: { register: vi.fn() },
    host: {},
    pages: { register: vi.fn(() => () => {}) },
    shortcuts: { register: vi.fn() },
    navigation: { open: vi.fn() },
    effect: () => {},
    federatedIdentity: {
      apiAvailable: true,
      request,
      forCommunity: () => ({
        snapshot: () => ({ revision: "a" }),
        recheck: async () => ({
          revision: "a",
          status: "signed-in",
          authority: {
            apiBasePath: "/api/",
            communityHosts: ["relay.example.org"],
          },
        }),
      }),
    },
    relay: {
      snapshot: () => ({
        status: "ready",
        origin: "wss://relay.example.org",
        session: {
          profiles: {
            event: () => ({ tags: [["t", "buzz:integration-source"]] }),
            owner: () => (owned ? OWNER : undefined),
          },
        },
      }),
      subscribe: () => () => {},
    },
  } as unknown as Context);
  const Card = registerMessage.mock.calls.find(
    ([entry]) => entry.id === "card-layout",
  )?.[0].component;
  if (!Card) throw new Error("Renderer did not register");
  render(
    <Card
      message={message(resolveButton)}
      canOpen={() => false}
      open={() => false}
    />,
  );
  const button = screen.getByRole("button", { name: "Resolve #PABC123" });
  fireEvent.click(button);
  expect(request).not.toHaveBeenCalled();
  owned = true;
  fireEvent.click(button);
  await vi.waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe("Action applied."),
  );
  expect(request).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      path: "/api/v3/actions",
      relay: "https://relay.example.org",
    }),
  );
});

it("ignores message data over 16 KiB", () => {
  const { matches } = renderer("card-layout");
  const blocks = [{ type: "text", text: "x" }];
  const padded = (size: number) => {
    const base = layout({ blocks });
    return `${base.slice(0, -1) + " ".repeat(size - base.length)}}`;
  };
  expect(matches(message(padded(16 * 1024)))).toBe(true);
  expect(matches(message(padded(16 * 1024 + 1)))).toBe(false);
});

it("registers a create shortcut that opens the Webhooks page where a gateway is advertised", async () => {
  const register = vi.fn();
  const open = vi.fn(async () => ({ status: "opened" }));
  apply({
    conversation: { registerMessage: vi.fn() },
    panels: { register: vi.fn() },
    host: {
      webhookGateway: { discover: async () => "https://gateway.example.org" },
    },
    pages: { register: vi.fn(() => () => {}) },
    shortcuts: { register },
    navigation: { open },
    effect: (start: () => void) => start(),
    federatedIdentity: { apiAvailable: true },
    relay: {
      snapshot: () => ({ status: "ready", origin: "wss://relay.example.org" }),
      subscribe: () => () => {},
    },
  } as unknown as Context);
  const shortcut = register.mock.calls[0]?.[0];
  expect(shortcut).toMatchObject({
    id: "create-webhook",
    title: "Create a webhook",
  });
  expect(shortcut.when()).toBe(false);
  await vi.waitFor(() => expect(shortcut.when()).toBe(true));
  shortcut.run();
  await vi.waitFor(() => expect(open).toHaveBeenCalled());
  expect(open).toHaveBeenCalledWith({
    version: 1,
    kind: "page",
    pluginId: "buzz.webhooks",
    pageId: "webhooks",
  });
});
