import { expect, it, vi } from "vitest";
import type { SignInServer } from "./agent-keys";
import { executeUserAction } from "./user-actions";

const RELAY = "https://relay.example.org";
const action = {
  id: "pagerduty.incident.acknowledge",
  payload: { incidentId: "PABC123" },
};

function server(
  reply: Readonly<{ status: number; body: string }>,
  session: Readonly<{
    apiBasePath?: string | null;
    status?: string;
    communityHosts?: readonly string[];
    deviceBound?: boolean;
    live?: string;
    clicked?: string;
    recheck?: () => Promise<never>;
  }> = {},
) {
  const {
    apiBasePath = "/api/",
    status = "signed-in",
    communityHosts = ["relay.example.org"],
    deviceBound,
    live = "a",
    clicked,
    recheck,
  } = session;
  const request = vi.fn<SignInServer["request"]>(async () => ({
    ...reply,
    headers: {},
  }));
  let reads = 0;
  const forCommunity = vi.fn(() => ({
    snapshot: () =>
      reads++ || !clicked
        ? { status: "signed-in", revision: live }
        : { status: "signed-in", revision: clicked },
    recheck:
      recheck ??
      (async () => ({
        status,
        deviceBound,
        revision: "a",
        authority: apiBasePath ? { apiBasePath, communityHosts } : null,
      })),
  }));
  return {
    request,
    identity: { request, forCommunity } as unknown as SignInServer,
  };
}

it("posts the action to the community's sign-in server", async () => {
  const { request, identity } = server({
    status: 200,
    body: JSON.stringify({ action: action.id }),
  });
  await expect(
    executeUserAction(identity, "wss://relay.example.org", action),
  ).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledExactlyOnceWith({
    path: "/api/v3/actions",
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ action: action.id, payload: action.payload }),
    relay: RELAY,
  });
});

it.each([
  ["without a sign-in server", { apiBasePath: null }],
  [
    "the build's own signed-in server doesn't cover",
    { communityHosts: ["*.other.example.org"] },
  ],
])("sends nothing in a community %s", async (_, session) => {
  const { request, identity } = server({ status: 200, body: "" }, session);
  await expect(executeUserAction(identity, RELAY, action)).resolves.toEqual({
    message: "Actions aren't available in this community.",
  });
  expect(request).not.toHaveBeenCalled();
});

it.each(["signed-out", "reauthentication-required", "restoring"])(
  "asks a %s person to sign in without sending",
  async (status) => {
    const { request, identity } = server({ status: 200, body: "" }, { status });
    await expect(executeUserAction(identity, RELAY, action)).resolves.toEqual({
      message: "Sign in to your community and try again.",
    });
    expect(request).not.toHaveBeenCalled();
  },
);

it.each([
  [
    "Authenticated operation is not granted",
    "Actions aren't available in this community.",
  ],
  [
    "Sign in to your community first",
    "Sign in to your community and try again.",
  ],
  ["Federated session changed", "Your account changed. Try again."],
  [
    "This operation does not support a device-bound session",
    "Actions aren't supported with this sign-in.",
  ],
])("explains native's refusal to send (%s)", async (refusal, message) => {
  const { request, identity } = server({ status: 200, body: "" });
  request.mockRejectedValueOnce(new Error(refusal));
  await expect(executeUserAction(identity, RELAY, action)).resolves.toEqual({
    message,
  });
});

it("rethrows a failure that may have followed sending", async () => {
  const { request, identity } = server({ status: 200, body: "" });
  request.mockRejectedValueOnce(new Error("constructor"));
  await expect(executeUserAction(identity, RELAY, action)).rejects.toThrow(
    "constructor",
  );
});

it.each([
  ["after the check answers", { live: "b" }],
  ["before the check answers", { clicked: "z" }],
])("sends nothing when another account signs in %s", async (_, session) => {
  const { request, identity } = server({ status: 200, body: "" }, session);
  await expect(executeUserAction(identity, RELAY, action)).resolves.toEqual({
    message: "Your account changed. Try again.",
  });
  expect(request).not.toHaveBeenCalled();
});

it("offers a retry when the sign-in check itself fails", async () => {
  const { request, identity } = server(
    { status: 200, body: "" },
    { recheck: () => Promise.reject(new Error("offline")) },
  );
  await expect(executeUserAction(identity, RELAY, action)).resolves.toEqual({
    message: "Couldn't check your sign-in. Try again.",
  });
  expect(request).not.toHaveBeenCalled();
});

it("sends nothing from a device-bound session", async () => {
  const { request, identity } = server(
    { status: 200, body: "" },
    { deviceBound: true },
  );
  await expect(executeUserAction(identity, RELAY, action)).resolves.toEqual({
    message: "Actions aren't supported with this sign-in.",
  });
  expect(request).not.toHaveBeenCalled();
});

it.each([
  [
    200,
    "{}",
    "Couldn't confirm the action. Check the incident before trying again.",
  ],
  [
    200,
    "<html>",
    "Couldn't confirm the action. Check the incident before trying again.",
  ],
  [401, "", "Sign in to your community and try again."],
  [403, "", "You don't have permission to run this action."],
  [
    202,
    "",
    "Couldn't confirm the action. Check the incident before trying again.",
  ],
  [
    504,
    "",
    "Couldn't confirm the action. Check the incident before trying again.",
  ],
  [404, "", "Actions aren't available in this community."],
  [405, "", "Actions aren't available in this community."],
  [501, "", "Actions aren't available in this community."],
  [
    503,
    JSON.stringify({ error: "action_unavailable" }),
    "This action is currently unavailable. Try again later.",
  ],
  [
    503,
    "",
    "Couldn't confirm the action. Check the incident before trying again.",
  ],
  [400, "", "The action failed. Try again."],
  [429, "", "The action failed. Try again."],
  [
    500,
    "",
    "Couldn't confirm the action. Check the incident before trying again.",
  ],
  [
    502,
    "",
    "Couldn't confirm the action. Check the incident before trying again.",
  ],
  [
    204,
    "",
    "Couldn't confirm the action. Check the incident before trying again.",
  ],
])("explains an HTTP %i reply of %j", async (status, body, message) => {
  const { identity } = server({ status, body });
  await expect(executeUserAction(identity, RELAY, action)).resolves.toEqual({
    message,
  });
});

it.each([
  [
    "https://identity.example.org/connections",
    "https://identity.example.org/connections",
  ],
  ["javascript:alert(1)", undefined],
  ["https://user:password@example.org/connections", undefined],
  [undefined, undefined],
])(
  "links a missing provider connection only to a safe URL (%s)",
  async (connectionUrl, linked) => {
    const { identity } = server({
      status: 403,
      body: JSON.stringify({
        error: "provider_connection_required",
        connectionUrl,
      }),
    });
    await expect(executeUserAction(identity, RELAY, action)).resolves.toEqual({
      message: "Connect your provider account and try again.",
      connectionUrl: linked,
    });
  },
);
