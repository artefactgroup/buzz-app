import { invoke } from "@tauri-apps/api/core";
import { afterEach, expect, it, vi } from "vitest";
import { federatedFixture } from "../federated-identity/testing";
import { identityActions } from "./identity-actions";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
afterEach(() => vi.mocked(invoke).mockReset());
const owner = "ab".repeat(32);
const agent = "cd".repeat(32);
const id = "00000000-0000-4000-8000-000000000001";
const generation = "00000000-0000-4000-8000-000000000002";
const challenge = {
  challenge_id: "00000000-0000-4000-8000-000000000003",
  nonce: "a".repeat(43),
  origin: "https://builderlab.example",
  verification_code: "123456",
  expires_at: "2030-01-01T00:00:00Z",
};
const response = (body: object, status = 200, headers = {}) => ({
  status,
  headers,
  body: JSON.stringify(body),
});
function fixture() {
  const h = federatedFixture();
  h.publish({ status: "signed-in" });
  const wire: {
    route: string;
    body: Record<string, unknown>;
    revision: string;
  }[] = [];
  const routes: Record<
    string,
    () => ReturnType<typeof response> | Promise<ReturnType<typeof response>>
  > = {};
  h.request.mockImplementation(async (request) => {
    expect(request.headers).toEqual({
      Origin: "https://builderlab.example",
      "Content-Type": "application/json",
    });
    const route = request.path.replace(
      "/api/goose/v1/buzz/nostr-identities/",
      "",
    );
    const body = JSON.parse(request.body ?? "{}");
    wire.push({ route, body, revision: h.service.snapshot().revision });
    if (!routes[route]) throw new Error(`Unexpected route: ${route}`);
    return routes[route]();
  });
  const action = (purpose = "REPAIR", state = "verified", extra = {}) =>
    response({ action_id: id, purpose, state, pubkey_hex: owner, ...extra });
  routes["actions/start"] = () =>
    action(
      String(wire.at(-1)?.body.purpose),
      "login_required",
      wire.at(-1)?.body.target_repair_id
        ? { target_repair_id: generation }
        : {},
    );
  routes["actions/status"] = () => action();
  routes["repair-eligibility"] = () =>
    response({ state: "eligible", pubkey_hex: owner });
  routes.challenge = () =>
    response({ ...challenge, correlation_id: "example-request", kind: 24243 });
  routes.verify = () => response({ identity: { pubkey_hex: owner } });
  routes.current = () =>
    response({ identity: { pubkey_hex: owner }, latest_repair_id: id });
  vi.mocked(invoke).mockResolvedValue({ pubkey: owner });
  return {
    ...h,
    wire,
    routes,
    action,
    actions: identityActions(h.service, owner),
  };
}
it("re-pairs with the exact purpose login, then signs and verifies only that action's challenge", async () => {
  const h = fixture();
  await h.actions.repair();
  expect(h.service.signIn).toHaveBeenCalledWith({
    forceLogin: true,
    nostrIdentityActionId: id,
  });
  expect(h.wire.map((request) => request.route)).toEqual([
    "repair-eligibility",
    "actions/start",
    "actions/status",
    "challenge",
    "verify",
    "current",
  ]);
  expect(h.wire[0]?.body).toEqual({ pubkey_hex: owner });
  expect(h.wire[1]?.body).toEqual({ purpose: "REPAIR", pubkey_hex: owner });
  expect(h.wire[3]?.body).toEqual({
    origin: "https://builderlab.example",
    nostr_identity_action_id: id,
  });
  expect(invoke).toHaveBeenCalledWith("identity_sign_builderlab_binding", {
    challenge,
  });
  expect(h.wire[4]?.body).toEqual({
    challenge_id: challenge.challenge_id,
    nonce: challenge.nonce,
    signed_payload: JSON.stringify({ pubkey: owner }),
  });
  expect(
    h.wire.slice(2).every((request) => request.revision === "user:1"),
  ).toBe(true);
});
it.each([
  ["login-refused", /sign-in didn’t complete.*account that started/i],
  ["sign-in-timed-out", /sign-in timed out/i],
] as const)(
  "explains native action-login rejection %s without continuing",
  async (code, message) => {
    const h = fixture();
    vi.mocked(h.service.signIn).mockRejectedValue(new Error(code));
    await expect(h.actions.repair()).rejects.toThrow(message);
    expect(h.wire.map((request) => request.route)).toEqual([
      "repair-eligibility",
      "actions/start",
    ]);
    expect(invoke).not.toHaveBeenCalled();
  },
);

it.each(["challenge_id", "nonce", "verification_code", "origin", "expires_at"])(
  "does not invoke the signer when the challenge lacks %s",
  async (field) => {
    const h = fixture();
    h.routes.challenge = () => response({ ...challenge, [field]: undefined });
    await expect(h.actions.repair()).rejects.toThrow("incomplete");
    expect(invoke).not.toHaveBeenCalled();
    expect(h.wire.at(-1)?.route).toBe("challenge");
  },
);

it.each(["pushed", "superseded", "cancel"])(
  "waits for the fresh IPC revision before repair requests (%s)",
  async (ending) => {
    const h = fixture();
    const installed = {
      ...h.service.snapshot(),
      revision: "installed",
      renewing: false,
    };
    vi.mocked(h.service.signIn).mockImplementation(async () => {
      h.publish({ renewing: true });
      return installed;
    });
    const abort = new AbortController();
    let finished = false;
    const result = identityActions(h.service, owner, { signal: abort.signal })
      .repair()
      .then(
        () => undefined,
        (error: unknown) => error,
      )
      .finally(() => {
        finished = true;
      });
    // The IPC reply arrives in this turn; the pushed event is deliberately later.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(finished).toBe(false);
    expect(h.wire.at(-1)?.route).toBe("actions/start");
    if (ending === "pushed") h.publish(installed);
    else if (ending === "superseded")
      h.publish({ revision: "newer", renewing: false });
    else abort.abort();
    const error = await result;
    if (ending === "pushed") {
      expect(error).toBeUndefined();
      expect(
        h.wire.slice(2).every((request) => request.revision === "installed"),
      ).toBe(true);
    } else {
      expect(error).toBeInstanceOf(Error);
      expect(h.wire.at(-1)?.route).toBe("actions/start");
      expect(invoke).not.toHaveBeenCalled();
    }
  },
);

it.each([
  ["1", "1 second"],
  ["90", "1 minute 30 seconds"],
  ["7200", "2 hours"],
  ["604800", "7 days"],
  [undefined, undefined],
  ["0", undefined],
])(
  "formats cooldown Retry-After %s without duplicate retry advice",
  async (header, wait) => {
    const h = fixture();
    h.routes["repair-eligibility"] = () =>
      response(
        { error: { code: "identity_repair_cooldown" } },
        429,
        header === undefined ? {} : { "Retry-After": header },
      );
    const failure = await h.actions.repair().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message.match(/Try again/g)).toHaveLength(1);
    expect((failure as Error).message).toContain(
      wait ? `Try again in ${wait}.` : "Try again later.",
    );
    expect(h.service.signIn).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  },
);

it.each(["identity_repair_cooldown", "identity_repair_pending"])(
  "keeps %s and Retry-After without opening a login or signing",
  async (code) => {
    const h = fixture();
    h.routes["repair-eligibility"] = () =>
      response({ error: { code } }, 429, { "Retry-After": "30" });
    await expect(h.actions.repair()).rejects.toMatchObject({
      code,
      retryAfterSeconds: 30,
      status: 429,
    });
    expect(h.wire).toHaveLength(1);
    expect(h.service.signIn).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  },
);
it.each([
  "login_required",
  "verified_other_session",
  "expired",
  "invalidated",
  "completed",
])("does not sign or retire after action status %s", async (state) => {
  const h = fixture();
  h.routes["actions/status"] = () => h.action("REPAIR", state);
  await expect(h.actions.repair()).rejects.toThrow("Start again");
  expect(h.wire.at(-1)?.route).toBe("actions/status");
  expect(invoke).not.toHaveBeenCalled();
});
it.each([
  { purpose: "PERMANENT_RETIRE" },
  { pubkey_hex: agent },
  { action_id: generation },
  { target_repair_id: generation },
])("refuses a verified action with a mismatched tuple %j", async (mismatch) => {
  const h = fixture();
  h.routes["actions/status"] = () => h.action("REPAIR", "verified", mismatch);
  await expect(h.actions.repair()).rejects.toThrow("Start again");
  expect(invoke).not.toHaveBeenCalled();
});
it("never sends a signature made with a replacement device key", async () => {
  const h = fixture();
  vi.mocked(invoke).mockResolvedValue({ pubkey: agent });
  await expect(h.actions.repair()).rejects.toThrow("identity changed");
  expect(h.wire.at(-1)?.route).toBe("challenge");
});
it("a session replacement during signing cannot verify under another account", async () => {
  const h = fixture();
  vi.mocked(invoke).mockImplementation(async () => {
    h.publish({ revision: "other" });
    return { pubkey: owner };
  });
  await expect(h.actions.repair()).rejects.toThrow(
    "sign-in or identity changed",
  );
  expect(h.wire.at(-1)?.route).toBe("challenge");
});
it("an expired repair login's 428 asks to restart and never falls back to a plain challenge", async () => {
  const h = fixture();
  h.routes.verify = () =>
    response({ error: { code: "identity_action_required" } }, 428);
  await expect(h.actions.repair()).rejects.toMatchObject({
    code: "identity_action_required",
    status: 428,
  });
  expect(
    h.wire.filter((request) => request.route === "challenge"),
  ).toHaveLength(1);
});
it("unpair uses the expected hex key and never automatically retries an account-unbound freshness login", async () => {
  const h = fixture();
  h.routes.unpair = () =>
    response({ error: "fresh_authentication_required" }, 401);
  await expect(h.actions.unpair()).rejects.toMatchObject({
    status: 401,
    code: "fresh_authentication_required",
  });
  expect(h.service.signIn).not.toHaveBeenCalled();
  expect(h.wire).toEqual([
    {
      route: "unpair",
      body: { expected_pubkey_hex: owner },
      revision: "user:0",
    },
  ]);
});
it("retire sends no mutation until its own verified permanent-retire purpose login", async () => {
  const h = fixture();
  h.routes["actions/status"] = () => h.action("PERMANENT_RETIRE");
  h.routes.retire = () => h.action("PERMANENT_RETIRE", "completed");
  await h.actions.retire();
  expect(h.wire.map((request) => request.route)).toEqual([
    "actions/start",
    "actions/status",
    "retire",
  ]);
  expect(h.wire.at(-1)?.body).toEqual({
    action_id: id,
    expected_pubkey_hex: owner,
  });
  expect(invoke).not.toHaveBeenCalled();
});
it("relinks only the explicit selection, using a generation-bound consent login after 428", async () => {
  const h = fixture();
  let consents = 0;
  h.routes["agent-consents"] = () =>
    ++consents === 1
      ? response({ error: { code: "identity_action_required" } }, 428)
      : response({
          state: "consented",
          pubkey_hex: owner,
          target_repair_id: generation,
        });
  h.routes["actions/status"] = () =>
    h.action("LOCAL_AGENT_CONSENT", "verified", {
      target_repair_id: generation,
    });
  vi.mocked(invoke).mockResolvedValue([{ pubkey: agent, outcome: "enrolled" }]);
  await h.actions.relink(generation, [agent]);
  expect(h.wire.at(-1)?.body).toEqual({
    expected_owner_pubkey_hex: owner,
    target_repair_id: generation,
    agent_pubkeys: [agent],
    action_id: id,
  });
  expect(invoke).toHaveBeenCalledWith("federated_identity_relink_agents", {
    request: {
      expectedOwnerPubkeyHex: owner,
      agentPubkeys: [agent],
      session: "user:1",
    },
  });
});
it("reports partial native relink failure without calling every approved agent a success", async () => {
  const h = fixture();
  const other = "ef".repeat(32);
  h.routes["agent-consents"] = () =>
    response({
      state: "consented",
      pubkey_hex: owner,
      target_repair_id: generation,
    });
  vi.mocked(invoke).mockResolvedValue([
    { pubkey: agent, outcome: "enrolled" },
    { pubkey: other, outcome: "refused", message: "Approval was refused." },
  ]);
  const failure = await h.actions
    .relink(generation, [agent, other])
    .catch((error: unknown) => error);
  expect(failure).toMatchObject({
    failures: [{ pubkey: other, message: "Approval was refused." }],
  });
  expect((failure as Error).message).toContain(
    "1 local agent(s) could not reconnect",
  );
  expect(h.service.signIn).not.toHaveBeenCalled();
});

it("fresh repair sessions consent directly and a refused consent cannot restart an agent", async () => {
  const h = fixture();
  h.routes["agent-consents"] = () =>
    response({ error: { code: "identity_action_unavailable" } }, 404);
  await expect(h.actions.relink(generation, [agent])).rejects.toMatchObject({
    status: 404,
  });
  expect(h.service.signIn).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
});
it("DPoP sessions cannot call any self-service route or purpose login", async () => {
  const h = fixture();
  h.publish({ deviceBound: true });
  await expect(h.actions.repair()).rejects.toThrow();
  await expect(h.actions.unpair()).rejects.toThrow();
  expect(h.request).not.toHaveBeenCalled();
  expect(h.service.signIn).not.toHaveBeenCalled();
});
