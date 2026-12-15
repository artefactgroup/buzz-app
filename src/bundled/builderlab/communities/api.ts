// Block-hosted community accounts through a Builderlab account backend.
export const HOST_SUFFIX = "communities.buzz.xyz";
export const VALID_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const MAX_RESPONSE_BYTES = 64 * 1024;

export type Account = {
  email?: string;
  name?: string;
  expiresAt: string;
};
export type ApiError = {
  code?: string;
  message?: string;
  setup_needed?: boolean;
};
export type Identity = { npub?: string; pubkey_hex?: string };
export type Community = {
  id?: string;
  name?: string;
  slug?: string;
  normalized_host?: string;
  archived_at?: string | null;
  owner_pubkey?: string;
  created_at?: string;
};
export type Quota = { used: number; limit: number; canCreate: boolean };
export type Reply = {
  error?: ApiError;
  correlation_id?: string;
  identity?: Identity;
  capabilities?: { can_repair_identity?: boolean };
  communities?: Community[];
  community?: Community;
  available?: boolean;
  quota_used?: number;
  quota_limit?: number;
  can_create?: boolean;
};
type Body = Record<string, string | number>;

/**
 * An identity conflict: what happened and what to try, never which account
 * or identity it is, nor a promise to unlink it.
 */
export const IDENTITY_ALREADY_BOUND =
  "This Builderlab account already has a different Buzz identity. You may have used Buzz with this email on another device. Sign in with that identity’s private key, or try another email. If that doesn’t work, contact support.";
export const PUBKEY_ALREADY_BOUND =
  "This Buzz identity is already connected to a different Builderlab account. You may have signed in with a different email before. Try that one. If that doesn’t work, contact support.";

const messages: Record<string, string> = {
  missing_mapping: "Connect your Buzz identity before creating a community.",
  invalid_name: "Use lowercase letters, numbers, and hyphens.",
  taken: "That Buzz address is already taken.",
  limit_reached: "You've reached your community limit.",
  unauthorized:
    "This Builderlab account can't manage Buzz identities right now. Try signing in again.",
  relay_unavailable: "Community provisioning is temporarily unavailable.",
  identity_already_bound: IDENTITY_ALREADY_BOUND,
  pubkey_already_bound: PUBKEY_ALREADY_BOUND,
  not_owner: "Only the community owner can do that.",
  transferee_not_registered:
    "That person needs a connected Buzz identity before you can transfer ownership to them.",
};

/** What leads a failure's reference code, on its own line after the copy. */
const REFERENCE = "Reference code for support:";

export class ApiFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly correlationId?: string,
  ) {
    super(
      correlationId ? `${message}\n${REFERENCE} ${correlationId}` : message,
    );
    this.name = "ApiFailure";
  }
}

/**
 * A failure's copy and, apart from it, the reference code `ApiFailure` put
 * after it, so the code can show as a secondary line rather than end the
 * sentence.
 */
export function withReference(message: string): {
  text: string;
  reference?: string;
} {
  const at = message.lastIndexOf(`\n${REFERENCE} `);
  if (at < 0) return { text: message };
  return {
    text: message.slice(0, at),
    reference: message.slice(at + REFERENCE.length + 2),
  };
}

export function quotaLimitMessage(limit?: number | null) {
  if (limit === 0) return "You can't create more communities right now.";
  return limit && Number.isSafeInteger(limit) && limit > 0
    ? `You've reached your limit of ${limit} communities.`
    : "You've reached your community limit.";
}

/** A Builderlab account backend: the development broker or the packaged-app adapter. */
export type Backend = Readonly<{
  /** The hosted web console of this backend's account. */
  origin: string;
  auth(): Promise<Account | null>;
  send(
    action: string,
    body?: Body,
    signal?: AbortSignal,
  ): Promise<{ status: number; value: object }>;
  /** This device's Buzz key, or null when it cannot be read. */
  localKey(): Promise<string | null>;
}>;

/** The host has no development broker, so Builderlab sign-in cannot work here. */
export class Unsupported extends Error {}

/** The development broker's /api/builderlab routes keep the credential in Node. */
export const broker: Backend = {
  // browser-host/builderlab.mjs always signs in to this deployment.
  origin: "https://app.builderlab.xyz",
  async auth() {
    const response = await fetch("/api/builderlab/auth");
    const value = await response.json().catch(() => undefined);
    const auth = value?.auth;
    if (
      response.ok &&
      value &&
      "auth" in value &&
      (auth === null || typeof auth?.expiresAt === "string")
    )
      return auth;
    if (response.ok || response.status === 404)
      throw new Unsupported(
        "Hosted communities need the Buzz development broker and are unavailable in this build.",
      );
    throw new Error(
      value?.error ?? `Builderlab request failed (${response.status})`,
    );
  },
  async send(action, body, signal) {
    const response = await fetch(`/api/builderlab/${action}`, {
      method: action === "auth" ? "GET" : "POST",
      ...(action === "auth"
        ? {}
        : {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body ?? {}),
          }),
      ...(signal ? { signal } : {}),
    });
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BYTES)
      throw new Error("Builderlab response was too large");
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error("Builderlab returned an invalid response");
    }
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Builderlab returned an invalid response");
    const error = (value as { error?: unknown }).error;
    if (!response.ok && (!error || typeof error !== "object"))
      throw new Error(
        typeof error === "string"
          ? error
          : `Builderlab request failed (${response.status})`,
      );
    return { status: response.status, value };
  },
  async localKey() {
    try {
      const response = await fetch("/api/relay/identity");
      if (!response.ok) throw new Error(String(response.status));
      const { viewer } = (await response.json()) as { viewer?: string };
      return boundKey(viewer ? { pubkey_hex: viewer } : null);
    } catch {
      return null;
    }
  },
};

/** Account operations over one backend. */
export function createApi(backend: Backend) {
  return {
    origin: () => backend.origin,
    getAuth: () => backend.auth(),
    localKey: () => backend.localKey(),
    login: (signal: AbortSignal) =>
      backend
        .send("login", {}, signal)
        .then(({ value }) => (value as { auth: Account }).auth),
    signOut: () => backend.send("sign-out"),
    call: (action: string, body?: Body) =>
      backend.send(action, body).then(({ value }) => value as Reply),
  };
}
export type Api = ReturnType<typeof createApi>;
export const brokerApi = createApi(broker);

/** Throws a friendly message for a structured Builderlab error. */
export function check(reply: Reply, fallback: string, quotaLimit?: number) {
  if (!reply.error) return reply;
  const code = reply.error.code ?? "";
  throw new ApiFailure(
    code,
    code === "limit_reached"
      ? quotaLimitMessage(quotaLimit)
      : (messages[code] ?? reply.error.message ?? fallback),
    reply.correlation_id,
  );
}

/** The hex key the account is bound to, or null when the server sent no usable key. */
export function boundKey(identity: Identity | null | undefined) {
  const hex = identity?.pubkey_hex?.trim().toLowerCase();
  return hex && /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}
export function relayUrl(community: Community) {
  const host = community.normalized_host?.trim();
  return host ? `wss://${host.replace(/^wss?:\/\//, "")}` : null;
}

/** Missing or malformed authoritative quota is intentionally not reconstructed. */
export function quota(reply: Reply): Quota | null {
  const { quota_used: used, quota_limit: limit, can_create: canCreate } = reply;
  return Number.isInteger(used) &&
    Number.isInteger(limit) &&
    (used as number) >= 0 &&
    (limit as number) >= 0 &&
    (used as number) <= 2_147_483_647 &&
    (limit as number) <= 2_147_483_647 &&
    typeof canCreate === "boolean"
    ? { used: used as number, limit: limit as number, canCreate }
    : null;
}
