import type { FederatedIdentity } from "../../features/federated-identity/service";
import type { NipOaAuthorization } from "../../features/host/service";
import { httpsOrigin } from "./gateway";

export type AgentKeys = Readonly<{
  register(
    name: string,
    community: string,
    idempotencyKey: string,
  ): Promise<string>;
  attest(
    pubkey: string,
    auth: NipOaAuthorization,
    community: string,
  ): Promise<void>;
}>;

export type SignInServer = Pick<FederatedIdentity, "request" | "forCommunity">;

export const REGISTER_AGENT = "v3/beekeeper/register-agent";
export const ATTEST_AGENT = "v3/beekeeper/attest-agent";

function relayOrigin(community: string): string {
  const relay = new URL(community);
  if (relay.protocol === "https:") relay.protocol = "wss:";
  if (relay.protocol === "http:") relay.protocol = "ws:";
  return relay.origin;
}

function serverMessage(body: string): string {
  const text = body.trim();
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object") {
      const { message, error } = parsed as Record<string, unknown>;
      const reason =
        typeof message === "string"
          ? message
          : typeof error === "string"
            ? error
            : "";
      return reason.trim().slice(0, 300);
    }
  } catch {}
  return text.startsWith("<") ? "" : text.slice(0, 300);
}

export function agentKeys(identity: SignInServer): AgentKeys {
  // The source agent has to live on the sign-in server of the community it
  // posts in, so every call names that community and uses its server's paths.
  async function post(
    route: string,
    body: object,
    community: string,
  ): Promise<Record<string, unknown>> {
    // Sessions are keyed by the https origin the rest of the app uses, and
    // only a recheck loads one nothing has subscribed to yet.
    const relay = httpsOrigin(community);
    const session = identity.forCommunity?.(relay);
    const base = (await session?.recheck?.())?.authority?.apiBasePath;
    if (!base)
      throw new Error(
        "Webhooks can't be created in this community: it has no sign-in server.",
      );
    const response = await identity
      .request({
        path: `${base}${route}`,
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        relay,
      })
      .catch((error: unknown) => {
        throw error instanceof Error &&
          error.message === "Authenticated operation is not granted"
          ? new Error(
              "Webhooks can't be created in this community: its sign-in server doesn't allow it.",
            )
          : error;
      });
    if (response.status === 401)
      throw new Error("Sign in to your community to create webhooks.");
    if (response.status < 200 || response.status >= 300) {
      const reason = serverMessage(response.body);
      throw new Error(
        `The sign-in server replied HTTP ${response.status}${reason ? `: ${reason}` : ""}`,
      );
    }
    return JSON.parse(response.body);
  }

  return {
    async register(name, community, idempotencyKey) {
      const { status, agent_pubkey } = await post(
        REGISTER_AGENT,
        {
          agent_name: name,
          agent_type: "AGENT_TYPE_FIRST_PARTY_WEBHOOK",
          idempotency_key: idempotencyKey,
        },
        community,
      );
      if (
        typeof agent_pubkey !== "string" ||
        !/^[0-9a-f]{64}$/.test(agent_pubkey)
      )
        throw new Error(
          `The sign-in server could not register the source agent (${status ?? "no status"}).`,
        );
      return agent_pubkey;
    },
    async attest(pubkey, auth, community) {
      const { status } = await post(
        ATTEST_AGENT,
        {
          agent_pubkey: pubkey,
          owner_auth_tag_json: JSON.stringify(auth),
          community_url: relayOrigin(community),
        },
        community,
      );
      if (
        status !== 1 &&
        status !== "ACTIVE" &&
        status !== "ATTEST_AGENT_STATUS_ACTIVE"
      )
        throw new Error(
          `The sign-in server could not activate the source agent (${status ?? "no status"}).`,
        );
    },
  };
}
