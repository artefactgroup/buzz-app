import {
  capabilitiesFrom,
  createPermissions,
  settledOrAborted,
  type Capabilities,
  type Permissions,
} from "./capabilities";
import type { BuilderlabViewerSession } from "../../features/browser/api";
import type { FederatedIdentity } from "../../features/federated-identity/service";
import type { HostResponse } from "../../features/host/service";
import { serverName } from "../../features/federated-identity/community-servers";
import { oauthTarget } from "./oauth/browser";

export type Account = Capabilities &
  Readonly<{
    subject: string;
    email: string;
    name?: string;
    expiresAt?: string;
  }>;
/**
 * One sign-in: the NIP-FI session's public revision and its account. A new
 * sign-in is a new object, so identity tells a change. Its account getter
 * keeps permissions current without retiring operations or viewers. Never a token.
 */
export type Credential = Readonly<{ revision: string; account: Account }>;
export type LoginSnapshot = Readonly<{
  status: "signed-out" | "pending" | "signed-in";
  account?: Account;
  error?: string;
  /** Pending with no browser step, such as restoring a saved sign-in or
   * reading its account; it cannot be cancelled. */
  checking?: boolean;
  /** Pending only because the community's sign-in server is not yet known;
   * no session runs, so nothing waits to be cancelled. */
  serverUnknown?: boolean;
  /** Signing out a rejected account failed; Try again retries it. */
  retrySignOut?: boolean;
  /** Signed in, and re-reading the account's permissions; `account` holds
   * the previous values until the read settles. */
  checkingPermissions?: boolean;
  /** Signed in with a device-bound session: Builderlab features that need a
   * bearer token are not available. */
  deviceBound?: boolean;
}>;
/** A call under the Builderlab API root; `path` starts with `/`. */
export type BuilderlabRequest = Readonly<{
  path: string;
  method?: "GET" | "POST";
  headers?: Readonly<Record<string, string>>;
  body?: string;
}>;

/**
 * Builderlab's sign-in: the native NIP-FI session, whose token stays in OS
 * secure storage and survives restarts, or in live development the broker's.
 * Neither hands its token to consumers.
 */
export type BuilderlabSession = Readonly<{
  /** Display name of the native sign-in provider, from its build configuration. */
  providerName?: string | undefined;
  /** The API of the sign-in server it uses, when not the build's; see
   * `sessionTarget`. */
  target?: string | undefined;
  /** The suffix of the hosted communities its server creates, from its
   * wildcard community host, when it has one. */
  hostSuffix?: string | undefined;
  /** Also keeps permissions fresh: reading a signed-in snapshot whose
   * permissions are over a minute old starts re-reading them, and the
   * snapshot says `checkingPermissions` until that settles. */
  snapshot(): LoginSnapshot;
  subscribe(listener: () => void): () => void;
  credential(): Credential;
  /** The sign-in's credential once its permissions are at most a minute old,
   * for acting on them. A failed re-read keeps the previous values. Rejects
   * when `signal` aborts or the sign-in ends or changes meanwhile. */
  freshCredential(signal: AbortSignal): Promise<Credential>;
  /** Sends `input` as `credential`'s account. */
  request(
    credential: Credential,
    input: BuilderlabRequest,
  ): Promise<HostResponse>;
  viewerSession(): BuilderlabViewerSession;
  /** Creation joins a login that is already running; it never cancels it. */
  ensureSignedIn(signal: AbortSignal): Promise<void>;
  signIn(): Promise<void>;
  cancel(): void;
  /** A view closing while a login is pending; only a login it owns ends. */
  abandon(): void;
  signOut(): void;
  dispose(): void;
}>;

/** One website store per account, so an app's own browser login outlives
 * sign-ins without crossing accounts. */
export async function accountStorage(subject: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(subject),
  );
  const hex = [...new Uint8Array(digest, 0, 16)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `builderlab-${hex}`;
}

/** Whether this build signs in to Builderlab with the native NIP-FI session. */
export const nativeBuilderlab = () =>
  import.meta.env.VITE_BUZZ_FEDERATED_IDENTITY === "1";

/**
 * The current NIP-FI session's account from Builderlab's `GET v1/auth/me`,
 * through the native forwarder, or undefined for any answer that is not one.
 * Rejects when the call or its JSON fails.
 */
export async function federatedAccount(
  identity: Pick<FederatedIdentity, "snapshot" | "request">,
): Promise<Account | undefined> {
  const authority = identity.snapshot().authority;
  if (!authority) return undefined;
  const response = await identity.request({
    path: `${authority.apiBasePath}v1/auth/me`,
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (response.status < 200 || response.status >= 300) return undefined;
  const value = JSON.parse(response.body) as {
    subject?: unknown;
    email?: unknown;
    name?: unknown;
    expires_at?: unknown;
    capabilities?: unknown;
  };
  if (typeof value?.subject !== "string" || !value.subject.trim())
    return undefined;
  return Object.freeze({
    subject: value.subject,
    email: typeof value.email === "string" ? value.email.trim() : "",
    ...(typeof value.name === "string" ? { name: value.name } : {}),
    ...(typeof value.expires_at === "string"
      ? { expiresAt: value.expires_at }
      : {}),
    ...capabilitiesFrom(value.capabilities),
  });
}

const ACCOUNT_FAILED = "Could not load your Builderlab account. Try again.";

/** A Builderlab call refused with HTTP 401. Native rechecks the session on a
 * 401 and ends it, which shows sign-in, only when the issuer says it ended;
 * otherwise only that call was refused, so this claims no expiry. */
export const UNAUTHORIZED = "Builderlab didn’t accept this request. Try again.";

/**
 * The FI build's Builderlab session over the shared native NIP-FI session.
 * Each session revision initially reads its account from `GET v1/auth/me`; until
 * then it is pending, and a failed read signs in again on retry. A 401 from
 * Builderlab refuses only that call: the native session decides when it ends.
 */
export function createNativeSession(
  identity: FederatedIdentity,
): BuilderlabSession {
  type Native = Credential & Readonly<{ storage: string }>;
  let permissions: Permissions | undefined;
  let credential: Native | undefined;
  let viewer: BuilderlabViewerSession | undefined;
  let viewerLifetime: AbortController | undefined;
  let loading: string | undefined;
  let failed: string | undefined;
  let disposed = false;
  let state: LoginSnapshot = { status: "signed-out" };
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  const publish = (next: LoginSnapshot) => {
    if (
      next.status === state.status &&
      next.account === state.account &&
      next.error === state.error &&
      next.checking === state.checking &&
      next.checkingPermissions === state.checkingPermissions &&
      next.deviceBound === state.deviceBound
    )
      return;
    state = Object.freeze(next);
    notify();
  };
  const signedIn = (current: Native, checkingPermissions = false) =>
    publish({
      status: "signed-in",
      account: current.account,
      ...(checkingPermissions ? { checkingPermissions } : {}),
      ...(identity.snapshot().deviceBound ? { deviceBound: true } : {}),
    });
  const replace = (next: Native | undefined) => {
    if (next === credential) return;
    viewerLifetime?.abort();
    viewerLifetime = undefined;
    viewer = undefined;
    credential = next;
    permissions = undefined;
    if (!next) return;
    viewerLifetime = new AbortController();
    viewer = {
      federated: next.revision,
      storage: next.storage,
      signal: viewerLifetime.signal,
    };
  };
  async function load(revision: string) {
    loading = revision;
    let account: Account | undefined;
    let storage = "";
    try {
      account = await federatedAccount(identity);
      if (account) storage = await accountStorage(account.subject);
    } catch {
      // Fails closed below; signing in again retries.
    }
    if (disposed || loading !== revision) return;
    loading = undefined;
    const current = identity.snapshot();
    if (current.status !== "signed-in" || current.revision !== revision)
      return project();
    if (account) {
      let currentAccount = account;
      const next: Native = Object.freeze({
        revision,
        storage,
        get account() {
          return currentAccount;
        },
      });
      replace(next);
      permissions = createPermissions({
        initial: currentAccount,
        async read() {
          const response = await session.request(next, {
            path: "/v1/auth/me",
            method: "GET",
          });
          if (response.status < 200 || response.status >= 300)
            throw new Error("Account check failed");
          return JSON.parse(response.body) as unknown;
        },
        changed(capabilities) {
          if (disposed || credential !== next) return;
          currentAccount = Object.freeze({
            ...currentAccount,
            ...capabilities,
          });
        },
        settled() {
          if (!disposed && credential === next && state.status === "signed-in")
            signedIn(next);
        },
      });
    } else failed = revision;
    project();
  }
  function project() {
    if (disposed) return;
    const current = identity.snapshot();
    if (current.status !== "signed-in") {
      replace(undefined);
      loading = failed = undefined;
      return publish(
        current.status === "signing-in"
          ? { status: "pending" }
          : current.status === "restoring"
            ? { status: "pending", checking: true }
            : current.status === "reauthentication-required"
              ? {
                  status: "signed-out",
                  error: "Your Builderlab sign-in ended. Sign in again.",
                }
              : current.failure && current.status !== "unconfigured"
                ? {
                    status: "signed-out",
                    error: "Builderlab sign-in did not finish. Try again.",
                  }
                : { status: "signed-out" },
      );
    }
    if (credential?.revision === current.revision)
      return signedIn(credential, state.checkingPermissions === true);
    replace(undefined);
    if (failed === current.revision)
      return publish({ status: "signed-out", error: ACCOUNT_FAILED });
    failed = undefined;
    if (loading !== current.revision) void load(current.revision);
    publish({ status: "pending", checking: true });
  }
  const stop = identity.subscribe(project);
  project();
  const session: BuilderlabSession = {
    get providerName() {
      const authority = identity.snapshot().authority;
      return authority ? serverName(authority) : undefined;
    },
    get hostSuffix() {
      return identity
        .snapshot()
        .authority?.communityHosts.find((host) => host.startsWith("*."))
        ?.slice(2);
    },
    snapshot() {
      if (
        credential &&
        state.status === "signed-in" &&
        !state.checkingPermissions &&
        permissions?.revalidate()
      ) {
        // Readers may be rendering: they see the flag now, listeners later.
        const current = credential;
        state = Object.freeze({ ...state, checkingPermissions: true });
        queueMicrotask(() => {
          if (credential === current) notify();
        });
      }
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    credential() {
      if (disposed || !credential)
        throw new Error("Sign in to Builderlab first.");
      return credential;
    },
    async freshCredential(signal) {
      const owner = session.credential();
      session.snapshot();
      if (permissions) await settledOrAborted(permissions, signal);
      if (session.credential() !== owner)
        throw new DOMException("Builderlab session changed.", "AbortError");
      return owner;
    },
    async request(owner, input) {
      const authority = identity.snapshot().authority;
      if (disposed || owner !== credential || !authority)
        throw new DOMException("Builderlab session changed.", "AbortError");
      // The service fences the call to the revision it starts under.
      return identity.request({
        ...input,
        path: `${authority.apiBasePath}${input.path.slice(1)}`,
      });
    },
    viewerSession() {
      if (disposed || !viewer) throw new Error("Sign in to Builderlab first.");
      return viewer;
    },
    async ensureSignedIn(signal) {
      signal.throwIfAborted();
      if (disposed) throw new Error("Builderlab session is closed.");
      if (credential) return;
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          listeners.delete(changed);
          signal.removeEventListener("abort", abort);
        };
        const abort = () => {
          cleanup();
          reject(signal.reason);
        };
        const changed = () => {
          if (!disposed && state.status === "pending") return;
          cleanup();
          if (credential && !disposed) resolve();
          else
            reject(
              new Error(
                disposed
                  ? "Builderlab session is closed."
                  : (state.error ?? "Sign-in canceled."),
              ),
            );
        };
        listeners.add(changed);
        signal.addEventListener("abort", abort, { once: true });
        // Native may answer with an unchanged snapshot, which publishes
        // nothing; the finished attempt settles this wait instead.
        if (state.status !== "pending") void session.signIn().finally(changed);
      });
    },
    async signIn() {
      if (disposed) return;
      const current = identity.snapshot();
      if (current.status === "signed-in") {
        // Signed in natively: retry the account read that failed.
        if (failed !== current.revision) return;
        failed = undefined;
        return project();
      }
      if (current.status === "signing-in" || current.status === "restoring")
        return;
      try {
        await identity.signIn();
      } catch (error) {
        if (disposed || identity.snapshot().status === "signed-in") return;
        // Always announce it: a joined sign-in waits for this answer.
        state = Object.freeze({
          status: "signed-out",
          error:
            error instanceof Error
              ? error.message
              : "Sign-in failed. Try again.",
        });
        notify();
      }
    },
    cancel: () => void identity.cancelSignIn().catch(() => {}),
    // The native login is shared with community sign-in; no view owns it.
    abandon: () => {},
    signOut: () => void identity.signOut().catch(() => {}),
    dispose() {
      if (disposed) return;
      disposed = true;
      stop();
      replace(undefined);
      state = Object.freeze({ status: "signed-out" });
      notify();
      listeners.clear();
    },
  };
  return session;
}

/** How long `signInAgain` waits for its sign-out before giving up. */
export const SIGN_OUT_WAIT_MS = 10_000;

/**
 * "Sign in with a different email": signs out of the shared sign-in, then
 * starts a new one once the sign-out lands. After an explicit sign-out the
 * browser asks for credentials, so it can't finish as the account just left.
 * Only the Builderlab sign-in ends; this computer's Buzz key stays. A sign-out
 * that fails, or doesn't land in time, starts nothing, and a later sign-out
 * can't start one either.
 */
export function signInAgain(session: BuilderlabSession) {
  if (session.snapshot().status !== "signed-in") {
    void session.signIn();
    return;
  }
  // A session that follows the selected community can move to another
  // server meanwhile; that server's sign-in is not this one's to start.
  const target = session.target;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = session.subscribe(() => {
    const now = session.snapshot().status;
    if (now === "signed-in" && session.target === target) return;
    stop();
    clearTimeout(timer);
    if (now === "signed-out" && session.target === target)
      void session.signIn();
  });
  timer = setTimeout(stop, SIGN_OUT_WAIT_MS);
  session.signOut();
}

/** The Builderlab API a session's account belongs to: saved agents and
 * registrations are scoped to it. */
export const sessionTarget = (session: BuilderlabSession) =>
  session.target ?? oauthTarget();

/** The site of the session's Builderlab server, where its usage and billing
 * are: the build's configured site, else that server's origin. */
export const sessionSite = (session: BuilderlabSession) =>
  session.target
    ? `${new URL(session.target).origin}/`
    : (import.meta.env.VITE_BUZZ_BUILDERLAB_URL ?? "");

const unresolved = (): never => {
  throw new Error(
    "Builderlab is still finding this community's sign-in server. Try again.",
  );
};
// Finding the server needs no browser step.
const PENDING_STATE: LoginSnapshot = Object.freeze({
  status: "pending",
  checking: true,
  serverUnknown: true,
});
/** The selected community's session while its sign-in server is unknown. */
export const PENDING: BuilderlabSession = Object.freeze({
  snapshot: () => PENDING_STATE,
  subscribe: () => () => {},
  credential: unresolved,
  freshCredential: async () => unresolved(),
  request: async () => unresolved(),
  viewerSession: unresolved,
  ensureSignedIn: async () => unresolved(),
  signIn: async () => {},
  cancel: () => {},
  abandon: () => {},
  signOut: () => {},
  dispose: () => {},
});

/** Builderlab sessions by community sign-in server; see `communitySessions`. */
export type CommunitySessions = Readonly<{
  /** The session for the sign-in server of the community at `relay`:
   * the build's unless that community names another server, then that
   * server's, or a pending one until both servers are known. */
  forCommunity(relay: string | undefined): BuilderlabSession;
  /** The sign-in server's session for the community at `relay`. */
  server(relay: string | undefined): FederatedIdentity | undefined;
  dispose(): void;
}>;

/**
 * One native Builderlab session per sign-in server besides the build's
 * `session`, whose calls carry the community that first named the server, so
 * native sends them with that server's session.
 */
export function communitySessions(
  session: BuilderlabSession,
  identity: FederatedIdentity,
): CommunitySessions {
  const servers = new Map<string, BuilderlabSession>();
  let disposed = false;
  const server = (named: string | undefined) =>
    named ? identity.forCommunity?.(named) : undefined;
  return {
    server,
    forCommunity(named) {
      const community = server(named);
      if (disposed || !named || !community) return session;
      const selected = community.snapshot();
      const build = identity.snapshot();
      // Until both servers are known it could be either; nothing runs on one.
      // The build's server is unknown too while its read fails.
      if (!selected.authority || !build.authority)
        return selected.status === "restoring" ||
          build.status === "restoring" ||
          build.failure === "native-unavailable"
          ? PENDING
          : session;
      const authority = selected.authority;
      if (authority.id === build.authority.id) return session;
      let found = servers.get(authority.id);
      if (!found) {
        const native = createNativeSession({
          apiAvailable: identity.apiAvailable,
          snapshot: community.snapshot,
          subscribe: community.subscribe,
          signIn: () => community.signIn(),
          cancelSignIn: () => community.cancelSignIn(),
          signInLink: () => community.signInLink(),
          signOut: (options) => community.signOut(options),
          request: (input) => identity.request({ ...input, relay: named }),
        });
        const target =
          `${authority.identityOrigin}${authority.apiBasePath}`.replace(
            /\/$/,
            "",
          );
        // Named apart from the build's even when both name one organization.
        const providerName =
          native.providerName === session.providerName
            ? new URL(authority.identityOrigin).host
            : native.providerName;
        found = Object.freeze({ ...native, target, providerName });
        servers.set(authority.id, found);
      }
      return found;
    },
    dispose() {
      disposed = true;
      for (const each of servers.values()) each.dispose();
      servers.clear();
    },
  };
}

/**
 * The Builderlab session for the sign-in server of the selected community
 * (see `CommunitySessions.forCommunity`). It follows the selection, and
 * either server's authority. With `sessions`, it shares their server
 * sessions, which their owner disposes.
 */
export function followCommunity(
  session: BuilderlabSession,
  identity: FederatedIdentity,
  relay: Readonly<{
    snapshot(): Readonly<{ origin?: string }>;
    subscribe(listener: () => void): () => void;
    selected?(): string | undefined;
  }>,
  sessions?: CommunitySessions,
): BuilderlabSession {
  const owned = sessions ?? communitySessions(session, identity);
  let disposed = false;
  const origin = () =>
    relay.selected ? relay.selected() : relay.snapshot().origin;
  const community = () => owned.server(origin());
  const current = (): BuilderlabSession =>
    disposed ? session : owned.forCommunity(origin());
  return {
    get providerName() {
      return current().providerName;
    },
    get hostSuffix() {
      return current().hostSuffix;
    },
    get target() {
      return current().target;
    },
    snapshot: () => current().snapshot(),
    subscribe(listener) {
      let target = current();
      let stop = target.subscribe(listener);
      let watched = community();
      let stopServer: () => void = () => {};
      // Either server's authority, or the selection, can change the target.
      const changed = () => {
        const server = community();
        if (server !== watched) {
          stopServer();
          watched = server;
          stopServer = server?.subscribe(changed) ?? (() => {});
        }
        const next = current();
        if (next === target) return;
        stop();
        target = next;
        stop = target.subscribe(listener);
        listener();
      };
      stopServer = watched?.subscribe(changed) ?? (() => {});
      const stopBuild = identity.subscribe(changed);
      const stopRelay = relay.subscribe(changed);
      return () => {
        stopRelay();
        stopBuild();
        stopServer();
        stop();
      };
    },
    credential: () => current().credential(),
    freshCredential: (signal) => current().freshCredential(signal),
    request: (credential, input) => current().request(credential, input),
    viewerSession: () => current().viewerSession(),
    ensureSignedIn: (signal) => current().ensureSignedIn(signal),
    signIn: () => current().signIn(),
    cancel: () => current().cancel(),
    abandon: () => current().abandon(),
    signOut: () => current().signOut(),
    dispose() {
      disposed = true;
      if (!sessions) owned.dispose();
    },
  };
}
