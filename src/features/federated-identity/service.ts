import { Service, type Context } from "@deepseek-ai/cordis";
import { invoke, type InvokeArgs } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { relayOrigin } from "../communities/destination";
import { nativeIdentityEnabled } from "../identity/service";
import type { HostResponse } from "../host/service";

export type SessionSnapshot = Readonly<{
  status:
    | "unconfigured"
    | "signed-out"
    | "signing-in"
    | "restoring"
    | "signed-in"
    | "reauthentication-required"
    | "unavailable";
  authority: Readonly<{
    id: string;
    identityOrigin: string;
    apiBasePath: string;
    /** `at-launch` builds sign in before the app opens; see LaunchSignIn. */
    signIn: "on-demand" | "at-launch";
    /** Display name for sign-in copy, such as "Block". */
    organization: string | null;
    /** The community hosts it covers; match them with `coversCommunity`. */
    communityHosts: readonly string[];
  }> | null;
  revision: string;
  email: string | null;
  failure: string | null;
  /** When the signed-in session ends (RFC 3339). */
  expiresAt: string | null;
  /** The session ends soon; signing in again now keeps the app open. */
  expiring: boolean;
  /** A retired session's record is still stored because removing it
   * failed (`unavailable`); signing out again retries the removal. */
  cleanup: boolean;
  /** Signing in again waits on the browser while this session stays
   * signed in; `cancelSignIn` ends only that wait. */
  renewing?: boolean;
  /** The latest issuer or relay refusal's response `Date` minus this
   * computer's clock, in seconds, when far enough off to suggest the clock
   * is wrong. The refusal keeps its own meaning; this only adds a hint. */
  clockOffset?: number | null;
  /** Why the latest sign-ins ended, oldest first (`endings.rs`): codes and
   * times only, never the account or the session. */
  endings?: readonly SignInEnding[];
  /** The signed-in session is bound to this device's key. Features that need
   * a bearer token are not available with it. */
  deviceBound?: boolean;
}>;
export type SignInEnding = Readonly<{
  /** RFC 3339, UTC. */
  at: string;
  reason:
    | "expired"
    | "ended-by-server"
    | "signed-out"
    | "already-ended"
    | "not-confirmed"
    | "unusable";
  /** The failure code that came with it, such as `network-timeout`. */
  failure: string | null;
}>;
/** First run's sign-in choices (`FirstRunIdentity`); plugins see `signIn()`. */
export type SignInOptions = Readonly<{
  /** Open the identity provider's sign-up screen: Create account's alone. */
  signup?: boolean;
  /** Ask for credentials over the browser's session: after Use a different account. */
  forceLogin?: boolean;
  /** Fresh CLI login bound to one identity action. Not supported in DPoP mode. */
  nostrIdentityActionId?: string;
}>;
export type AuthenticatedRequest = Readonly<{
  path: string;
  method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Readonly<Record<string, string>>;
  body?: string;
  /** Native deadline in milliseconds, 1–180000. Defaults to 30000. */
  timeoutMs?: number;
  /** To the server's Apps Platform control plane, as `bl apps` calls it;
   * native allows only the bundled Builderlab plugin. */
  apps?: boolean;
  /** An Apps deploy: a `.tar.gz` file in the home directory, POSTed as a
   * multipart form. */
  upload?: Readonly<{
    field: string;
    path: string;
    name: string;
    contentType: string;
  }>;
  /** With the session of this community's sign-in server (`forCommunity`)
   * instead of the build's Builderlab; native allows only the bundled
   * Builderlab and Webhooks plugins, and never with `apps`. */
  relay?: string;
}>;
export interface FederatedIdentity {
  /** Granted routes are forwarded natively with the session as a Bearer token. */
  readonly apiAvailable: boolean;
  snapshot(): SessionSnapshot;
  subscribe(listener: () => void): () => void;
  signIn(options?: SignInOptions): Promise<SessionSnapshot>;
  cancelSignIn(): Promise<void>;
  /** Checks a session whose restore failed again, keeping its stored record:
   * native retries the restore; a signed-in session answers as it is. */
  recheck?(): Promise<SessionSnapshot>;
  /** The page the pending sign-in opened, to paste into a browser by hand. */
  signInLink(): Promise<string | null>;
  /** With `revision`, only while that session is current: native leaves a
   * newer one signed in. Answers with native's own snapshot. */
  signOut(options?: { revision?: string }): Promise<SessionSnapshot>;
  request(input: AuthenticatedRequest): Promise<HostResponse>;
  /** The session of the sign-in server for a community (`wss://` or
   * `https://` origin). Native chooses the server from the community's host,
   * never from the relay; it is this session for the build's Builderlab. */
  forCommunity?(relay: string): FederatedIdentity;
  /** The session of the sign-in server with this id, for Settings. */
  forServer?(id: string): FederatedIdentity;
  /** Whether a community (`wss://` or `https://` origin) requires NIP-FI,
   * from the `/info` discovery native shares with admission. One that does
   * not is reached with the key alone, whatever any session does. Rejects
   * when discovery fails. */
  communityRequiresSignIn?(relay: string): Promise<boolean>;
  /** The user asked to try a community (`wss://` or `https://` origin) again:
   * its next admission asks the issuer again instead of repeating a refusal
   * native cached for the session (NIP-FA). Automatic retries never call it. */
  askAgain?(relay: string): Promise<void>;
}
declare module "@deepseek-ai/cordis" {
  interface Context {
    federatedIdentity: FederatedIdentity;
  }
}

export class FederatedIdentityService
  extends Service
  implements FederatedIdentity
{
  readonly apiAvailable = nativeIdentityEnabled();
  private readonly shared = {
    snapshot: Object.freeze({
      status: nativeIdentityEnabled() ? "restoring" : "unavailable",
      authority: null,
      revision: "",
      email: null,
      failure: nativeIdentityEnabled() ? null : "desktop-required",
      expiresAt: null,
      expiring: false,
      cleanup: false,
    }) as SessionSnapshot,
    listeners: new Set<() => void>(),
    epoch: 0,
    closed: false,
    communities: new Map<string, CommunitySession>(),
    // Keyed by the calling plugin's fiber: each `this.ctx` access is a new
    // object, while the fiber lasts exactly as long as the plugin.
    registrations: new WeakMap<Context["fiber"], Promise<string>>(),
  };
  constructor(ctx: Context) {
    super(ctx, "federatedIdentity");
    ctx.effect(() => () => {
      this.shared.closed = true;
      this.shared.listeners.clear();
      for (const session of this.shared.communities.values()) session.dispose();
      this.shared.communities.clear();
    });
    ctx.effect(async () => {
      if (!nativeIdentityEnabled())
        return () => {
          this.shared.closed = true;
          this.shared.listeners.clear();
        };
      let unlisten: () => void = () => {};
      try {
        unlisten = await listen<SessionSnapshot>(
          "federated-identity",
          ({ payload }) => this.accept(payload),
        );
      } catch {
        this.accept({
          ...this.shared.snapshot,
          status: "unavailable",
          failure: "native-unavailable",
        });
        return () => {
          this.shared.closed = true;
          this.shared.listeners.clear();
        };
      }
      // A failed read reports the build's server unavailable and reads it
      // again, waiting longer each time, until a read or event answers.
      let retry: ReturnType<typeof setTimeout> | undefined;
      const read = async (wait: number) => {
        const epoch = this.shared.epoch;
        try {
          const snapshot = await invoke<SessionSnapshot>(
            "federated_identity_snapshot",
          );
          if (this.shared.epoch === epoch) this.accept(snapshot);
        } catch {
          if (this.shared.closed || this.shared.epoch !== epoch) return;
          if (this.shared.snapshot.failure !== "native-unavailable")
            this.accept({
              ...this.shared.snapshot,
              status: "unavailable",
              failure: "native-unavailable",
            });
          const failed = this.shared.epoch;
          retry = setTimeout(() => {
            retry = undefined;
            if (!this.shared.closed && this.shared.epoch === failed)
              void read(Math.min(wait * 2, MAX_RETRY_MS));
          }, wait);
        }
      };
      await read(RETRY_MS);
      return () => {
        this.shared.closed = true;
        clearTimeout(retry);
        unlisten();
        this.shared.listeners.clear();
      };
    });
  }
  private accept(snapshot: SessionSnapshot) {
    if (this.shared.closed) return;
    this.shared.epoch++;
    this.shared.snapshot = Object.freeze(snapshot);
    for (const listener of this.shared.listeners) listener();
  }
  snapshot = () => this.shared.snapshot;
  subscribe = (listener: () => void) => {
    this.shared.listeners.add(listener);
    return () => {
      this.shared.listeners.delete(listener);
    };
  };
  private async operation(command: string, args?: InvokeArgs) {
    if (!nativeIdentityEnabled() || this.shared.closed)
      throw new Error("Federated identity requires Buzz desktop");
    const epoch = this.shared.epoch;
    try {
      const snapshot = await (args
        ? invoke<SessionSnapshot>(command, args)
        : invoke<SessionSnapshot>(command));
      if (this.shared.epoch === epoch) this.accept(snapshot);
      // The call's own answer: a later event, such as `signing-in` arriving
      // first, must not stand in for it.
      return Object.freeze(snapshot);
    } catch (error) {
      throw typeof error === "string" ? new Error(error) : error;
    }
  }
  signIn(options?: SignInOptions) {
    return this.operation("federated_identity_sign_in", {
      signup: options?.signup === true,
      forceLogin: options?.forceLogin === true,
      ...(options?.nostrIdentityActionId
        ? { nostrIdentityActionId: options.nostrIdentityActionId }
        : {}),
    });
  }
  signOut(options?: { revision?: string }) {
    return this.operation("federated_identity_sign_out", options);
  }
  async cancelSignIn() {
    if (!nativeIdentityEnabled() || this.shared.closed)
      throw new Error("Federated identity requires Buzz desktop");
    await invoke("federated_identity_cancel_sign_in");
    await this.operation("federated_identity_snapshot");
  }
  recheck() {
    return this.operation("federated_identity_snapshot");
  }
  communityRequiresSignIn = communityRequiresSignIn;
  askAgain = askAgain;
  signInLink() {
    return invoke<string | null>("federated_identity_sign_in_link");
  }
  forCommunity = (relay: string): FederatedIdentity => {
    // One session per community, however it is spelled: Settings names it
    // by its https origin and agents by its wss relay URL.
    const origin = sameCommunity(relay);
    let session = this.shared.communities.get(origin);
    if (!session) {
      session = new CommunitySession({ relay: origin });
      this.shared.communities.set(origin, session);
    }
    return session;
  };
  forServer = (id: string): FederatedIdentity => {
    const key = `server:${id}`;
    let session = this.shared.communities.get(key);
    if (!session) {
      session = new CommunitySession({ server: id });
      this.shared.communities.set(key, session);
    }
    return session;
  };
  async request(request: AuthenticatedRequest): Promise<HostResponse> {
    const owner = this.ctx.pluginOwner;
    if (!owner || !nativeIdentityEnabled() || this.shared.closed)
      throw new Error(
        "Authenticated requests require an active desktop plugin",
      );
    // The account this call started under; native refuses another's token.
    const session = (
      request.relay ? this.forCommunity(request.relay) : this
    ).snapshot().revision;
    for (let attempt = 0; ; attempt++) {
      const registration = this.registration(owner);
      try {
        return await invoke<HostResponse>("federated_identity_request", {
          id: owner.id,
          revision: owner.revision,
          registration: await registration,
          session,
          request,
        });
      } catch (error) {
        // Native retires registrations around every plugin lifecycle change,
        // even a refused one or one still being admitted. Register again
        // once; admission rechecks the artifact and grant. A disposed fiber
        // rejects with an Error, not this string, so it is not retried.
        if (error === "Plugin registration retired") {
          if (this.shared.registrations.get(this.ctx.fiber) === registration)
            this.shared.registrations.delete(this.ctx.fiber);
          if (attempt === 0) continue;
        }
        throw typeof error === "string" ? new Error(error) : error;
      }
    }
  }
  private registration(owner: Readonly<{ id: string; revision: string }>) {
    const fiber = this.ctx.fiber;
    const cached = this.shared.registrations.get(fiber);
    if (cached) return cached;
    const token = crypto.randomUUID();
    let active = true;
    // Installed before native admission, so a disposed fiber, even one
    // retrying a retirement, throws here instead of registering again.
    this.ctx.effect(() => () => {
      active = false;
      if (this.shared.registrations.get(fiber) === registration)
        this.shared.registrations.delete(fiber);
      void invoke("federated_identity_unregister", {
        registration: token,
      }).catch(() => {});
    });
    const registration: Promise<string> = invoke<void>(
      "federated_identity_register",
      {
        id: owner.id,
        revision: owner.revision,
        registration: token,
      },
    )
      .then(() => {
        if (!active) {
          void invoke("federated_identity_unregister", {
            registration: token,
          }).catch(() => {});
          throw new Error("Plugin registration retired");
        }
        return token;
      })
      .catch((error) => {
        if (this.shared.registrations.get(fiber) === registration)
          this.shared.registrations.delete(fiber);
        throw error;
      });
    this.shared.registrations.set(fiber, registration);
    return registration;
  }
}

const EVENTS = ["federated-identity", "federated-identity-community"];

/** Every sign-in server this build trusts, the build's Builderlab first, as
 * native compiled them: none outside the desktop app. */
export async function signInServers(): Promise<readonly SessionSnapshot[]> {
  if (!nativeIdentityEnabled()) return [];
  return invoke<SessionSnapshot[]>("federated_identity_servers");
}

/** Forgets the issuer refusals native cached for a community this session,
 * so its next request asks the issuer again. Only for a person's retry. */
export async function askAgain(relay: string) {
  if (!nativeIdentityEnabled()) return;
  try {
    await invoke("federated_identity_ask_again", { relay });
  } catch (error) {
    throw typeof error === "string" ? new Error(error) : error;
  }
}

async function communityRequiresSignIn(relay: string) {
  if (!nativeIdentityEnabled())
    throw new Error("Federated identity requires Buzz desktop");
  try {
    return await invoke<boolean>("federated_identity_requires", { relay });
  } catch (error) {
    throw typeof error === "string" ? new Error(error) : error;
  }
}

/** Which server a session command is for: a community's, or one by id. */
type Target = Readonly<{ relay: string } | { server: string }>;

/** `relay`'s origin, which native canonicalizes the same way; a value that is
 * not a relay URL keys its own session and native refuses it. */
const sameCommunity = (relay: string) => {
  try {
    return relayOrigin(relay);
  } catch {
    return relay;
  }
};

/** How long a community's session waits to read its server again after a
 * failed read, doubling up to the cap. */
const RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;

/** One sign-in server's session, for a community's sign-in prompt or its
 * Settings row. Snapshots follow its server, whichever event stream native
 * publishes them on. */
class CommunitySession implements FederatedIdentity {
  readonly apiAvailable = false;
  private state: SessionSnapshot = Object.freeze({
    status: "restoring",
    authority: null,
    revision: "",
    email: null,
    failure: null,
    expiresAt: null,
    expiring: false,
    cleanup: false,
  }) as SessionSnapshot;
  private readonly listeners = new Set<() => void>();
  private started = false;
  private disposed = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  /** The wait of a read again put off while nobody listens, as for a
   * community that was left; the next listener resumes it. */
  private paused: number | undefined;
  private epoch = 0;
  private readonly unlistens: Promise<() => void>[] = [];
  constructor(private readonly target: Target) {}
  /** Releases its native event listeners, including ones still registering. */
  dispose() {
    this.started = true;
    this.disposed = true;
    clearTimeout(this.retry);
    for (const unlisten of this.unlistens.splice(0))
      void unlisten.then((release) => release());
  }
  private accept(snapshot: SessionSnapshot) {
    this.epoch++;
    this.paused = undefined;
    this.state = Object.freeze(snapshot);
    for (const listener of this.listeners) listener();
  }
  private start() {
    if (this.started || !nativeIdentityEnabled()) return;
    this.started = true;
    for (const event of EVENTS)
      this.unlistens.push(
        listen<SessionSnapshot>(event, ({ payload }) => {
          const id =
            this.state.authority?.id ??
            ("server" in this.target ? this.target.server : undefined);
          if (id && payload.authority?.id === id) this.accept(payload);
        }).catch(() => () => {}),
      );
    this.read(RETRY_MS);
  }
  /** The first read. One that fails leaves the server unknown, still
   * restoring, so nothing is sent to another server or provider: a
   * community's events can't reach it before it knows its server, so it
   * reads again, waiting longer each time, while anyone listens. Signing in
   * or a recheck reads it sooner. */
  private read(wait: number) {
    const epoch = this.epoch;
    void this.operation("federated_identity_snapshot").catch(() => {
      if (this.disposed || this.epoch !== epoch) return;
      this.retry = setTimeout(() => {
        this.retry = undefined;
        if (this.disposed || this.epoch !== epoch) return;
        const next = Math.min(wait * 2, MAX_RETRY_MS);
        if (this.listeners.size) this.read(next);
        else this.paused = next;
      }, wait);
    });
  }
  communityRequiresSignIn = communityRequiresSignIn;
  askAgain = askAgain;
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.start();
    this.listeners.add(listener);
    const paused = this.paused;
    if (paused !== undefined) {
      this.paused = undefined;
      this.read(paused);
    }
    return () => {
      this.listeners.delete(listener);
    };
  };
  private async operation(command: string, args?: { revision?: string }) {
    if (!nativeIdentityEnabled())
      throw new Error("Federated identity requires Buzz desktop");
    const epoch = this.epoch;
    try {
      const snapshot = await invoke<SessionSnapshot>(command, {
        ...this.target,
        ...args,
      });
      if (this.epoch === epoch) this.accept(snapshot);
      return Object.freeze(snapshot);
    } catch (error) {
      throw typeof error === "string" ? new Error(error) : error;
    }
  }
  signIn() {
    return this.operation("federated_identity_sign_in");
  }
  signOut(options?: { revision?: string }) {
    return this.operation("federated_identity_sign_out", options);
  }
  async cancelSignIn() {
    await invoke("federated_identity_cancel_sign_in", this.target);
    await this.operation("federated_identity_snapshot");
  }
  recheck() {
    return this.operation("federated_identity_snapshot");
  }
  signInLink() {
    return invoke<string | null>(
      "federated_identity_sign_in_link",
      this.target,
    );
  }
  request(): Promise<HostResponse> {
    return Promise.reject(
      new Error("Authenticated requests use the Builderlab session"),
    );
  }
}

/** Wait for the event stream to admit an IPC sign-in result before using its revision. */
export function waitForSignInSnapshot(
  identity: Pick<FederatedIdentity, "snapshot"> &
    Partial<Pick<FederatedIdentity, "subscribe">>,
  session: SessionSnapshot,
  earlier: readonly string[],
  signal?: AbortSignal,
): Promise<SessionSnapshot> {
  return new Promise((resolve, reject) => {
    let done = false;
    let stop = () => {};
    const finish = (value?: SessionSnapshot) => {
      if (done) return;
      done = true;
      stop();
      signal?.removeEventListener("abort", check);
      if (value) resolve(value);
      else reject(new Error("Sign-in was canceled or replaced. Try again."));
    };
    function check() {
      if (done) return;
      if (signal?.aborted) {
        finish();
        return;
      }
      const now = identity.snapshot();
      if (now.revision === session.revision) {
        finish(now.status === "signed-in" ? now : undefined);
      } else if (
        now.status !== "signing-in" &&
        !earlier.includes(now.revision)
      ) {
        finish();
      }
    }
    if (identity.subscribe) stop = identity.subscribe(check);
    if (done) {
      stop();
      return;
    }
    signal?.addEventListener("abort", check, { once: true });
    check();
    if (!done && !identity.subscribe) finish();
  });
}

/** `onSignedIn` for every sign-in server but the build's Builderlab. */
export function onCommunitySignedIn(reauthorize: () => void) {
  if (!nativeIdentityEnabled()) return () => {};
  const previous = new Map<string, SessionSnapshot>();
  const unlisten = listen<SessionSnapshot>(
    "federated-identity-community",
    ({ payload }) => {
      const id = payload.authority?.id;
      if (!id || payload.status === "restoring") return;
      const before = previous.get(id);
      previous.set(id, payload);
      if (
        payload.status === "signed-in" &&
        before !== undefined &&
        (before.status !== "signed-in" || before.revision !== payload.revision)
      )
        reauthorize();
    },
  ).catch(() => () => {});
  return () => void unlisten.then((stop) => stop());
}

/** Calls `reauthorize` when the session, or any other sign-in server's,
 * becomes signed in or changes account, so every relay read it refused
 * retries at once instead of waiting for a manual Retry. Startup restore is
 * not a change: nothing was refused for it. */
export function onSignedIn(
  identity: FederatedIdentity,
  reauthorize: () => void,
) {
  const others = onCommunitySignedIn(reauthorize);
  let previous = identity.snapshot();
  const unsubscribe = identity.subscribe(() => {
    const next = identity.snapshot();
    // Keep the state before recovery; only startup itself begins as restoring.
    if (next.status === "restoring") return;
    const changed =
      next.status === "signed-in" &&
      previous.status !== "restoring" &&
      (previous.status !== "signed-in" || previous.revision !== next.revision);
    previous = next;
    if (changed) reauthorize();
  });
  return () => {
    unsubscribe();
    others();
  };
}
