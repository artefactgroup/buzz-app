import { expect, it, vi } from "vitest";
import {
  ATTEST_AGENT,
  agentKeys,
  REGISTER_AGENT,
  type SignInServer,
} from "./agent-keys";

const AGENT = "a".repeat(64);
const AUTH = ["auth", "b".repeat(64), "kind=0", "f".repeat(128)] as const;
const RELAY = "https://relay.example.org";

function server(
  reply: Readonly<{ status: number; body: string }> | Error,
  apiBasePath: string | null = "/api/",
) {
  const request = vi.fn<SignInServer["request"]>(async () => {
    if (reply instanceof Error) throw reply;
    return { ...reply, headers: {} };
  });
  const snapshot = { authority: apiBasePath ? { apiBasePath } : null };
  const forCommunity = vi.fn(() => ({
    snapshot: () => ({ authority: null }),
    recheck: async () => snapshot,
  }));
  return {
    request,
    forCommunity,
    keys: agentKeys({ request, forCommunity } as unknown as SignInServer),
  };
}

it("registers and attests on the community's sign-in server", async () => {
  const registering = server({
    status: 200,
    body: JSON.stringify({ agent_pubkey: AGENT }),
  });
  await expect(
    registering.keys.register("PagerDuty", RELAY, "key"),
  ).resolves.toBe(AGENT);
  expect(registering.forCommunity).toHaveBeenCalledWith(RELAY);
  expect(registering.request).toHaveBeenCalledWith(
    expect.objectContaining({
      path: `/api/${REGISTER_AGENT}`,
      method: "POST",
      relay: RELAY,
    }),
  );
  expect(JSON.parse(registering.request.mock.calls[0]?.[0].body ?? "")).toEqual(
    {
      agent_name: "PagerDuty",
      agent_type: "AGENT_TYPE_FIRST_PARTY_WEBHOOK",
      idempotency_key: "key",
    },
  );

  const attesting = server({
    status: 200,
    body: JSON.stringify({ status: "ACTIVE" }),
  });
  await attesting.keys.attest(AGENT, AUTH, "wss://relay.example.org");
  const sent = attesting.request.mock.calls[0]?.[0];
  expect(sent?.path).toBe(`/api/${ATTEST_AGENT}`);
  expect(JSON.parse(sent?.body ?? "")).toEqual({
    agent_pubkey: AGENT,
    owner_auth_tag_json: JSON.stringify(AUTH),
    community_url: "wss://relay.example.org",
  });
});

it("refuses a reply without a source agent or an active status", async () => {
  await expect(
    server({
      status: 200,
      body: JSON.stringify({ status: "PENDING" }),
    }).keys.register("x", RELAY, "key"),
  ).rejects.toThrow("could not register the source agent (PENDING)");
  await expect(
    server({ status: 200, body: "{}" }).keys.attest(AGENT, AUTH, RELAY),
  ).rejects.toThrow("could not activate the source agent (no status)");
});

it("includes the server's reason in the error", async () => {
  await expect(
    server({
      status: 400,
      body: "community_url is not on this relay",
    }).keys.attest(AGENT, AUTH, RELAY),
  ).rejects.toThrow(
    "The sign-in server replied HTTP 400: community_url is not on this relay",
  );
  await expect(
    server({
      status: 400,
      body: JSON.stringify({ message: "agent_name must be set" }),
    }).keys.register("", RELAY, "key"),
  ).rejects.toThrow(
    "The sign-in server replied HTTP 400: agent_name must be set",
  );
  await expect(
    server({
      status: 503,
      body: JSON.stringify({ error: "unavailable" }),
    }).keys.register("x", RELAY, "key"),
  ).rejects.toThrow("The sign-in server replied HTTP 503: unavailable");
});

it("falls back to the status when the body has no readable reason", async () => {
  for (const body of [
    "",
    "<html><body>Bad Gateway</body></html>",
    JSON.stringify({ code: 3 }),
  ])
    await expect(
      server({ status: 502, body }).keys.register("x", RELAY, "key"),
    ).rejects.toThrow(/^The sign-in server replied HTTP 502$/);
});

it("asks for sign-in on 401", async () => {
  await expect(
    server({ status: 401, body: "unauthenticated" }).keys.register(
      "x",
      RELAY,
      "key",
    ),
  ).rejects.toThrow("Sign in to your community to create webhooks.");
});

it("explains a community whose sign-in server can't be used", async () => {
  await expect(
    server(new Error("Authenticated operation is not granted")).keys.register(
      "x",
      RELAY,
      "key",
    ),
  ).rejects.toThrow("its sign-in server doesn't allow it");
  const none = server({ status: 200, body: "{}" }, null);
  await expect(none.keys.register("x", RELAY, "key")).rejects.toThrow(
    "it has no sign-in server",
  );
  expect(none.request).not.toHaveBeenCalled();
});
