// Packaged-desktop Builderlab account backend, mirroring browser-host/builderlab.mjs route for
// route. It uses the plugin's shared Builderlab sign-in; native code owns host HTTP
// and the kind 24243 binding signature.
import { invoke } from "@tauri-apps/api/core";
import type { HostResponse } from "../../../features/host/service";
import {
  sessionTarget,
  UNAUTHORIZED,
  type BuilderlabRequest,
  type BuilderlabSession,
  type Credential,
} from "../session";
import type { LinkOutcomes } from "../link-outcomes";
import {
  ApiFailure,
  IDENTITY_ALREADY_BOUND,
  PUBKEY_ALREADY_BOUND,
  boundKey,
  type Account,
  type Backend,
  type Reply,
} from "./api";

const MAX_RESPONSE_BYTES = 64 * 1024;

/** Account routes forwarded with allowlisted string fields only. */
const ROUTES: Record<string, readonly [string, readonly string[]]> = {
  identity: ["/v1/buzz/nostr-identities/current", []],
  unbind: ["/v1/buzz/nostr-identities/unpair", ["expected_pubkey_hex"]],
  "legacy-unbind": ["/v1/buzz/nostr-identities/delete", []],
  list: ["/v1/buzz/communities/list", []],
  availability: ["/v1/buzz/communities/availability", ["name"]],
  create: ["/v1/buzz/communities", ["name"]],
  archive: ["/v1/buzz/communities/archive", ["community_id"]],
  unarchive: ["/v1/buzz/communities/unarchive", ["community_id"]],
  // Builderlab's transfer endpoint takes camelCase keys.
  transfer: [
    "/v1/buzz/communities/transfer",
    ["communityId", "transfereeNpub"],
  ],
};

type Native = Readonly<{
  invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
}>;
const native: Native = { invoke };

/** Native commands and host HTTP reject with strings; surface them as errors. */
const asError = (error: unknown) =>
  typeof error === "string" ? new Error(error) : error;
const command = <T>(
  bridge: Native,
  name: string,
  args?: Record<string, unknown>,
) =>
  bridge.invoke<T>(name, args).catch((error: unknown) => {
    throw asError(error);
  });

export function createNativeBackend(
  session: BuilderlabSession,
  /** Settles once sign-in's automatic identity link has finished. */
  linked: () => Promise<void>,
  bridge: Native = native,
  /** Told how each Connect ended, as the agent client's link attempts are. */
  outcomes?: Pick<LinkOutcomes, "settled">,
): Backend {
  // Follows the session's server, which can change with the selected community.
  const origin = () => new URL(sessionTarget(session)).origin;
  const http = (
    credential: Credential,
    input: BuilderlabRequest,
  ): Promise<HostResponse> =>
    session.request(credential, input).catch((error: unknown) => {
      throw asError(error);
    });
  const parse = (body: string) => {
    if (new TextEncoder().encode(body).byteLength > MAX_RESPONSE_BYTES)
      throw new Error("Builderlab response was too large");
    try {
      return JSON.parse(body) as unknown;
    } catch {
      throw new Error("Builderlab returned an invalid response");
    }
  };
  // Results from an earlier sign-in never describe or act for the current one.
  const ensureCurrent = (credential: object) => {
    if (
      session.snapshot().status !== "signed-in" ||
      session.credential() !== credential
    )
      throw new Error("Builderlab session changed");
  };
  const request = async (
    path: string,
    body: object,
    credential = session.credential(),
  ): Promise<{ status: number; value: object }> => {
    // The Origin header must name the server this credential belongs to.
    ensureCurrent(credential);
    const response = await http(credential, {
      path,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin(),
      },
      body: JSON.stringify(body),
    });
    ensureCurrent(credential);
    if (response.status === 401) throw new Error(UNAUTHORIZED);
    const value = parse(response.body);
    const ok = response.status >= 200 && response.status < 300;
    // Structured `{ error: { code, ... } }` bodies pass through for friendly UI messages.
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (ok || (value as { error?: unknown }).error)
    )
      return { status: response.status, value };
    throw new Error(`Builderlab request failed (HTTP ${response.status}).`);
  };
  const auth = async (): Promise<Account | null> => {
    if (session.snapshot().status !== "signed-in") return null;
    const credential = session.credential();
    // Read the account after sign-in links this device's key, so the
    // identity it then shows is settled.
    await linked();
    ensureCurrent(credential);
    const response = await http(credential, { path: "/v1/auth/me" });
    ensureCurrent(credential);
    if (response.status === 401) return null;
    if (response.status < 200 || response.status >= 300)
      throw new Error(
        `Builderlab session check failed with HTTP ${response.status}`,
      );
    const { email, name, expires_at } = (parse(response.body) ?? {}) as {
      email?: unknown;
      name?: unknown;
      expires_at?: unknown;
    };
    if (typeof expires_at !== "string")
      throw new Error("Builderlab returned an invalid response");
    return {
      ...(typeof email === "string" ? { email } : {}),
      ...(typeof name === "string" ? { name } : {}),
      expiresAt: expires_at,
    };
  };
  const bind = async () => {
    // A sign-out or new sign-in while the challenge or native signature is
    // pending must not let the old credential claim this device's key.
    const credential = session.credential();
    // The site this attempt links; a challenge for another is never signed.
    const expected = origin();
    const settle = (result: { status: number; value: object }) => {
      const error = (result.value as { error?: { code?: unknown } }).error;
      // As in the agent client: an identity conflict is an answer, which
      // sets or clears the standing refusal; any other failure says nothing.
      if (
        error?.code === "pubkey_already_bound" ||
        error?.code === "identity_already_bound"
      )
        outcomes?.settled(
          credential,
          new ApiFailure(
            error.code,
            error.code === "pubkey_already_bound"
              ? PUBKEY_ALREADY_BOUND
              : IDENTITY_ALREADY_BOUND,
          ),
        );
      else if (!error && result.status >= 200 && result.status < 300)
        outcomes?.settled(credential);
      return result;
    };
    const challenge = await request(
      "/v1/buzz/nostr-identities/challenge",
      { origin: expected },
      credential,
    );
    if ((challenge.value as { error?: unknown }).error)
      return settle(challenge);
    const {
      challenge_id,
      nonce,
      verification_code,
      origin: challengeOrigin,
      expires_at,
    } = challenge.value as Record<string, unknown>;
    if (challengeOrigin !== expected)
      throw new Error("Builderlab returned a challenge for another site.");
    const event = await command<object>(
      bridge,
      "identity_sign_builderlab_binding",
      {
        challenge: {
          challenge_id,
          nonce,
          verification_code,
          origin: challengeOrigin,
          expires_at,
        },
      },
    );
    ensureCurrent(credential);
    const verified = await request(
      "/v1/buzz/nostr-identities/verify",
      { challenge_id, nonce, signed_payload: JSON.stringify(event) },
      credential,
    );
    if (
      verified.status >= 200 &&
      verified.status < 300 &&
      !(verified.value as { error?: unknown }).error
    )
      void bridge.invoke("nsec_backup_retry").catch(() => {});
    return settle(verified);
  };
  const call = async (action: string, input?: Record<string, unknown>) => {
    const credential = session.credential();
    const route = Object.hasOwn(ROUTES, action) ? ROUTES[action] : undefined;
    if (!route) throw new Error("Unknown Builderlab route");
    const [path, fields] = route;
    const body: Record<string, unknown> = {};
    for (const field of fields) {
      const value = input?.[field];
      if (typeof value !== "string" || !value || value.length > 253)
        throw new Error(`Missing ${field}`);
      if (field.endsWith("pubkey_hex") && !/^[0-9a-f]{64}$/.test(value))
        throw new Error("Invalid public key");
      body[field] = value;
    }
    if (action === "unbind" || action === "legacy-unbind") {
      const expected = input?.expected_pubkey_hex;
      if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected))
        throw new Error("Invalid expected public key");
      const current = await request(
        "/v1/buzz/nostr-identities/current",
        {},
        credential,
      );
      const state = current.value as Reply;
      if (state.error) return current;
      if (
        boundKey(state.identity) !== expected ||
        (state.capabilities?.can_repair_identity === true) !==
          (action === "unbind")
      )
        throw new Error(
          "The account’s identity actions changed. Refresh and review the consequences again.",
        );
    }
    return request(path, body, credential);
  };
  return {
    get origin() {
      return origin();
    },
    auth,
    async send(action, body, signal) {
      if (action === "login") {
        await session.ensureSignedIn(signal ?? new AbortController().signal);
        return { status: 200, value: { auth: await auth() } };
      }
      if (action === "sign-out") {
        session.signOut();
        return { status: 200, value: {} };
      }
      if (action === "bind") return bind();
      return call(action, body);
    },
    async localKey() {
      try {
        const viewer = await command<string | null>(bridge, "identity_restore");
        return boundKey(viewer ? { pubkey_hex: viewer } : null);
      } catch {
        return null;
      }
    },
  };
}
