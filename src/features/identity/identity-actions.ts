import { invoke } from "@tauri-apps/api/core";
import {
  waitForSignInSnapshot,
  type FederatedIdentity,
  type SessionSnapshot,
} from "../federated-identity/service";
import type { HostResponse } from "../host/service";
import { recoveryMessage } from "../federated-identity/CommunitySignIn";

export type IdentityCapabilities = Readonly<{
  can_repair_identity?: boolean;
  can_permanently_retire_identity?: boolean;
  can_reconsent_local_agents?: boolean;
}>;
export type IdentityAccountState = Readonly<{
  identity?: { pubkey_hex?: string } | null;
  capabilities?: IdentityCapabilities;
  latest_repair_id?: string;
}>;
export type RepairEligibility =
  | Readonly<{ state: "eligible" | "unavailable" }>
  | Readonly<{ state: "waiting"; message: string }>;
type Action = Readonly<{
  action_id?: string;
  purpose?: string;
  state?: string;
  pubkey_hex?: string;
  target_repair_id?: string;
}>;
export type RelinkCandidate = Readonly<{
  pubkey: string;
  name: string;
  stopped: boolean;
}>;
export type ActionSession = Pick<FederatedIdentity, "snapshot" | "request"> &
  Partial<Pick<FederatedIdentity, "signIn" | "cancelSignIn" | "subscribe">>;

const ROOT = "v1/buzz/nostr-identities/";
const KEY = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHANGED = "Your sign-in or identity changed. Start again.";
const RESTART = "The identity action needs a new sign-in. Start again.";
const MESSAGES: Readonly<Record<string, string>> = {
  identity_action_unavailable:
    "This identity action is not available for this account or key.",
  identity_action_required: RESTART,
  fresh_authentication_required:
    "Sign in again before unpairing this identity.",
  identity_repair_cooldown: "This identity is cooling down after unpairing.",
  identity_repair_pending:
    "Waiting for communities to finish disconnecting this identity.",
  unauthorized:
    "This key could not be linked. If you previously unpaired it, choose Re-pair identity.",
};
function retryWait(seconds: number | undefined): string | undefined {
  if (seconds === undefined || !Number.isSafeInteger(seconds) || seconds <= 0)
    return undefined;
  const parts: string[] = [];
  for (const [size, unit] of [
    [86400, "day"],
    [3600, "hour"],
    [60, "minute"],
    [1, "second"],
  ] as const) {
    const count = Math.floor(seconds / size);
    if (count) parts.push(`${count} ${unit}${count === 1 ? "" : "s"}`);
    seconds %= size;
  }
  return parts.join(" ");
}

export class IdentityActionError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly retryAfterSeconds?: number,
  ) {
    const wait = retryWait(retryAfterSeconds);
    const cooling =
      code === "identity_repair_cooldown" || code === "identity_repair_pending";
    const message = MESSAGES[code] ?? "Could not complete the identity action.";
    super(
      `${message}${wait ? ` Try again in ${wait}.` : cooling ? " Try again later." : !MESSAGES[code] ? " Try again." : ""}`,
    );
  }
}
export class LocalAgentRelinkError extends Error {
  constructor(
    readonly failures: readonly { pubkey: string; message: string }[],
  ) {
    super(
      `${failures.length} local agent(s) could not reconnect. Other approved agents may have reconnected. Check local agents and approve only those you want to retry.`,
    );
  }
}

/** Explain native sign-in failures in the context of an identity action. */
export function identitySignInError(error: unknown): Error {
  const code =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return new Error(
    code === "login-refused"
      ? "Sign-in didn’t complete for this identity action. Sign in again with the account that started it."
      : recoveryMessage(code),
  );
}

function decode(response: HostResponse): Record<string, unknown> {
  let value: unknown;
  try {
    if (response.body.length > 65536) throw new Error();
    value = JSON.parse(response.body);
  } catch {
    throw new IdentityActionError("invalid_response", response.status);
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new IdentityActionError("invalid_response", response.status);
  const body = value as Record<string, unknown>;
  if (response.status < 200 || response.status >= 300 || body.error) {
    const code =
      typeof body.error === "string"
        ? body.error
        : ((body.error as { code?: string } | undefined)?.code ??
          "request_failed");
    const header = Object.entries(response.headers).find(
      ([name]) => name.toLowerCase() === "retry-after",
    )?.[1];
    const seconds = header && /^\d+$/.test(header) ? Number(header) : undefined;
    throw new IdentityActionError(
      code,
      response.status,
      seconds && Number.isSafeInteger(seconds) ? seconds : undefined,
    );
  }
  return body;
}

/** An in-memory, session-fenced task. No action or approval survives closing the UI. */
export function identityActions(
  federated: ActionSession,
  pubkey: string,
  {
    adopted,
    current = () => true,
    signal,
  }: {
    adopted?: (session: SessionSnapshot) => void;
    current?: () => boolean;
    signal?: AbortSignal;
  } = {},
) {
  let revision = federated.snapshot().revision;
  const authority = federated.snapshot().authority;
  const origin = authority && new URL(authority.identityOrigin).origin;
  function ensure() {
    if (signal?.aborted)
      throw new Error("Identity action canceled. Start again.");
    const session = federated.snapshot();
    if (
      !KEY.test(pubkey) ||
      !current() ||
      !authority ||
      !origin ||
      session.deviceBound ||
      session.status !== "signed-in" ||
      session.revision !== revision ||
      session.authority?.id !== authority.id
    )
      throw new Error(CHANGED);
    return session;
  }
  async function post<T>(route: string, body: object = {}): Promise<T> {
    ensure();
    const response = await federated.request({
      path: `${authority?.apiBasePath}${ROOT}${route}`,
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin as string },
      body: JSON.stringify(body),
    });
    ensure();
    return decode(response) as T;
  }
  async function fresh(actionId: string) {
    const before = ensure();
    if (!federated.signIn)
      throw new Error("This action requires Buzz desktop sign-in.");
    const session = await federated
      .signIn({
        forceLogin: true,
        nostrIdentityActionId: actionId,
      })
      .catch((error: unknown) => {
        throw identitySignInError(error);
      });
    if (
      session.status !== "signed-in" ||
      session.deviceBound ||
      session.revision === before.revision ||
      session.authority?.id !== authority?.id
    )
      throw new Error(CHANGED);
    // Native has installed the purpose-bound renewal already. Keep its owner
    // current even if waiting for the event or the later status request fails.
    revision = session.revision;
    adopted?.(session);
    await waitForSignInSnapshot(federated, session, [before.revision], signal);
    ensure();
  }
  async function verified(purpose: string, targetRepairId?: string) {
    const start = await post<Action>("actions/start", {
      purpose,
      pubkey_hex: pubkey,
      ...(targetRepairId ? { target_repair_id: targetRepairId } : {}),
    });
    if (
      !start.action_id ||
      !UUID.test(start.action_id) ||
      start.state !== "login_required" ||
      start.purpose !== purpose ||
      start.pubkey_hex !== pubkey ||
      (start.target_repair_id ?? undefined) !== targetRepairId
    )
      throw new Error(RESTART);
    await fresh(start.action_id);
    const status = await post<Action>("actions/status", {
      action_id: start.action_id,
    });
    if (
      status.action_id !== start.action_id ||
      status.state !== "verified" ||
      status.pubkey_hex !== pubkey ||
      status.purpose !== purpose ||
      (status.target_repair_id ?? undefined) !== targetRepairId
    )
      throw new Error(RESTART);
    return start.action_id;
  }
  async function state() {
    const account = await post<IdentityAccountState>("current");
    if (
      account.identity != null &&
      (!account.identity.pubkey_hex || !KEY.test(account.identity.pubkey_hex))
    )
      throw new Error("Could not read the account’s linked identity.");
    if (
      account.latest_repair_id != null &&
      !UUID.test(account.latest_repair_id)
    )
      throw new Error("Could not read the account’s repair status.");
    return account;
  }
  async function requireRepairEligibility() {
    const eligibility = await post<Action>("repair-eligibility", {
      pubkey_hex: pubkey,
    });
    if (eligibility.state !== "eligible" || eligibility.pubkey_hex !== pubkey)
      throw new Error("Could not confirm re-pair availability.");
  }
  async function repairEligibility(): Promise<RepairEligibility> {
    try {
      await requireRepairEligibility();
      return { state: "eligible" };
    } catch (error) {
      if (error instanceof IdentityActionError) {
        if (
          error.status === 404 &&
          error.code === "identity_action_unavailable"
        )
          return { state: "unavailable" };
        if (
          error.status === 429 &&
          (error.code === "identity_repair_cooldown" ||
            error.code === "identity_repair_pending")
        )
          return { state: "waiting", message: error.message };
      }
      throw error;
    }
  }
  return {
    state,
    repairEligibility,
    async unpair() {
      // A plain fresh login is not account-bound. On 401 the UI asks for
      // sign-in, re-reads current, and requires a new Unpair confirmation.
      await post("unpair", { expected_pubkey_hex: pubkey });
      if ((await state()).identity?.pubkey_hex === pubkey)
        throw new Error(
          "The identity is still paired. Check the account and try again.",
        );
    },
    async repair() {
      await requireRepairEligibility();
      const actionId = await verified("REPAIR");
      const reply = await post<Record<string, unknown>>("challenge", {
        origin,
        nostr_identity_action_id: actionId,
      });
      const {
        challenge_id,
        nonce,
        verification_code,
        origin: challengeOrigin,
        expires_at,
      } = reply;
      if (
        typeof challenge_id !== "string" ||
        !challenge_id ||
        typeof nonce !== "string" ||
        !nonce ||
        typeof verification_code !== "string" ||
        !verification_code ||
        typeof challengeOrigin !== "string" ||
        !challengeOrigin ||
        typeof expires_at !== "string" ||
        !expires_at
      )
        throw new Error("The identity challenge is incomplete. Start again.");
      if (challengeOrigin !== origin)
        throw new Error("The identity challenge belongs to another site.");
      // Native accepts exactly these five fields and validates their contents.
      // Response metadata must never be forwarded to its strict IPC decoder.
      const challenge = {
        challenge_id,
        nonce,
        verification_code,
        origin: challengeOrigin,
        expires_at,
      };
      // The native signer only uses the key in secure storage.
      ensure();
      const event = await invoke<{ pubkey: string }>(
        "identity_sign_builderlab_binding",
        { challenge },
      );
      ensure();
      if (event?.pubkey !== pubkey) throw new Error(CHANGED);
      const result = await post<IdentityAccountState>("verify", {
        challenge_id: challenge.challenge_id,
        nonce: challenge.nonce,
        signed_payload: JSON.stringify(event),
      });
      if (result.identity?.pubkey_hex !== pubkey)
        throw new Error("Re-pairing was not confirmed.");
      const account = await state();
      if (
        account.identity?.pubkey_hex !== pubkey ||
        account.latest_repair_id !== actionId
      )
        throw new Error(
          "Re-pairing was not confirmed. Check the account before trying again.",
        );
    },
    async retire() {
      const actionId = await verified("PERMANENT_RETIRE");
      const result = await post<Action>("retire", {
        action_id: actionId,
        expected_pubkey_hex: pubkey,
      });
      if (
        result.state !== "completed" ||
        result.pubkey_hex !== pubkey ||
        result.action_id !== actionId
      )
        throw new Error(
          "Retirement was not confirmed. Check the account before trying again.",
        );
    },
    async candidates() {
      ensure();
      const candidates = await invoke<RelinkCandidate[]>(
        "federated_identity_relink_candidates",
        { expectedOwnerPubkeyHex: pubkey },
      );
      ensure();
      if (
        !Array.isArray(candidates) ||
        candidates.some(
          (agent) =>
            !KEY.test(agent.pubkey) ||
            typeof agent.name !== "string" ||
            typeof agent.stopped !== "boolean",
        )
      )
        throw new Error("Could not read local agents.");
      return candidates;
    },
    async relink(targetRepairId: string, agentPubkeys: readonly string[]) {
      if (
        !UUID.test(targetRepairId) ||
        !agentPubkeys.length ||
        agentPubkeys.length > 20 ||
        new Set(agentPubkeys).size !== agentPubkeys.length ||
        agentPubkeys.some((key) => !KEY.test(key))
      )
        throw new Error("Choose up to 20 local agents to relink.");
      const body = {
        expected_owner_pubkey_hex: pubkey,
        target_repair_id: targetRepairId,
        agent_pubkeys: agentPubkeys,
      };
      let result: Action;
      try {
        result = await post<Action>("agent-consents", body);
      } catch (error) {
        if (
          !(error instanceof IdentityActionError) ||
          error.status !== 428 ||
          error.code !== "identity_action_required"
        )
          throw error;
        const actionId = await verified("LOCAL_AGENT_CONSENT", targetRepairId);
        result = await post<Action>("agent-consents", {
          ...body,
          action_id: actionId,
        });
      }
      if (
        result.state !== "consented" ||
        result.pubkey_hex !== pubkey ||
        result.target_repair_id !== targetRepairId
      )
        throw new Error("Local agent approval was not confirmed.");
      ensure();
      const outcomes = await invoke<
        readonly { pubkey: string; outcome: string; message?: string }[]
      >("federated_identity_relink_agents", {
        request: {
          expectedOwnerPubkeyHex: pubkey,
          agentPubkeys,
          session: revision,
        },
      });
      ensure();
      if (
        !Array.isArray(outcomes) ||
        outcomes.length !== agentPubkeys.length ||
        new Set(outcomes.map((item) => item.pubkey)).size !==
          agentPubkeys.length ||
        outcomes.some((item) => !agentPubkeys.includes(item.pubkey))
      )
        throw new Error(
          "Could not confirm local agent re-enrollment. Check local agents before trying again.",
        );
      const failed = outcomes
        .filter((item) => item.outcome !== "enrolled")
        .map((item) => ({
          pubkey: item.pubkey,
          // Native returns curated reasons, never raw issuer/credential errors.
          message:
            typeof item.message === "string" &&
            item.message.length > 0 &&
            item.message.length <= 200 &&
            !/[\r\n]/.test(item.message)
              ? item.message
              : "Re-enrollment did not finish. Check the sign-in and approve this agent again.",
        }));
      if (failed.length) throw new LocalAgentRelinkError(failed);
    },
  };
}
export type IdentityActions = ReturnType<typeof identityActions>;
