import { runtimePerformance } from "../developer/runtime-performance";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { Service, type Context } from "@deepseek-ai/cordis";
import type {} from "../../plugins/api";
import type { Inherited } from "../agents/gateway/forwarding";
import { writeClipboardText } from "../../shared/clipboard";
import { nativeIdentityEnabled } from "../identity/service";
import type { SoloRegionBinding } from "../channel-navigation/solo-navigation-contract";
import { repositoryFolders } from "../communities/repositories";
import { createElement, type ReactElement } from "react";
import {
  declaredCredential,
  savedCredentials,
  type SecretStatus,
} from "./secrets";
import { PluginSecretEntryButton } from "./CredentialEntryButton";
import { communityDestination } from "../communities/destination";
import type { CommunityReader } from "../communities/service";
import { isBundledOwner } from "../../plugins/provenance";

export type HostListedFile = Readonly<{ path: string; mtimeMs: number }>;
export type HostFileStat = Readonly<{
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  fileId: string;
}>;
export type HostCopyOptions = Readonly<{
  keepMtime?: boolean;
  noClobber?: boolean;
  ensureTrailingNewline?: boolean;
  replaceLink?: boolean;
  followFrom?: boolean;
  unchanged?: Readonly<{ size: number; mtimeMs: number }>;
}>;
export type HostPlatform = Readonly<{ os: string; arch: string }>;

/** Versions of a managed process. `install` streams `url` (an https origin
 * the manifest declares) into its version folder, checking `sha256`; `use`
 * makes a version current under `lock` and prunes all but it, the previous,
 * newer ones, `keep` and pinned artifacts; a held `lock` ends with the page
 * or the plugin. */
export type HostManaged = Readonly<{
  install(
    processId: string,
    release: Readonly<{
      version: string;
      url: string;
      sha256: string;
      archive?: "tar.gz";
    }>,
  ): Promise<"installed" | "already-installed">;
  current(processId: string): Promise<string | null>;
  use(
    processId: string,
    version: string,
    options: Readonly<{ keep: readonly string[]; lock: string }>,
  ): Promise<
    Readonly<{ previous: string | null; pruned: string[]; skipped: string[] }>
  >;
  lock(processId: string, lock: string): Promise<() => Promise<void>>;
}>;

export type HostRequest = Readonly<{
  url: string;
  method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Readonly<Record<string, string>>;
  body?: string;
  /** Native deadline in milliseconds, 1–180000. Defaults to 30000. */
  timeoutMs?: number;
  /** A credential slot this plugin declares. Buzz adds the saved value to the
   * request natively and removes its echoes from the response. */
  secretSlot?: string;
}>;
/** A multipart POST of one local `.tar.gz` file in the home directory, with
 * text fields beside it, to an origin the plugin declares. */
export type HostUpload = Readonly<{
  url: string;
  headers?: Readonly<Record<string, string>>;
  fields?: Readonly<Record<string, string>>;
  file: Readonly<{
    /** The form field it is sent as. */
    field: string;
    /** An absolute path. */
    path: string;
    /** The file name the form gives it. */
    name: string;
    contentType: string;
  }>;
}>;
/** One in-memory multipart part plus bounded text fields. Desktop only. */
export type HostByteUpload = Readonly<{
  url: string;
  /** 1–256 ASCII letters/digits/dots/underscores/hyphens; no leading dot. */
  field: string;
  /** One filename with the same safe characters; no leading dot or path. */
  name: string;
  /** Exactly image/png, image/jpeg or image/webp, matching the bytes' signature. */
  contentType: string;
  /** At most 16 text fields, safe names, each value at most 8192 UTF-8 bytes. */
  fields?: Readonly<Record<string, string>>;
}>;
/** A credential the manifest declares: whether one is saved, and ways for
 * the user to enter or remove it. A plugin never reads or sets the value. */
export type HostSecrets = Readonly<{
  /** A failure to find out rejects; it never reports "missing". */
  status(slot: string): Promise<SecretStatus>;
  /** Shows the slot in this plugin's Settings, where the user can set it. */
  openSettings(slot: string): Promise<void>;
  /** A host button that opens Buzz's own form for this slot when the user
   * activates it, then reports how that form ended. */
  entryButton(
    slot: string,
    options: HostSecretEntryButtonOptions,
  ): ReactElement;
  /** Removes the saved credential for this slot only. */
  clear(slot: string): Promise<void>;
}>;
/** "saved" means stored, not that the provider accepts it. An error is
 * never a cancellation, and may follow a save. */
export type HostSecretEntryResult =
  | Readonly<{ outcome: "saved" | "cancelled" }>
  | Readonly<{ outcome: "error"; error: Error }>;
export type HostSecretEntryButtonOptions = Readonly<{
  label: string;
  disabled?: boolean;
  /** Called once per form the button opens, while the plugin and this
   * button still stand for its slot. */
  onResult(result: HostSecretEntryResult): void;
}>;
export type { SecretStatus };
export type HostResponse = Readonly<{
  status: number;
  headers: Readonly<Record<string, string>>;
  body: string;
}>;
export type HostRequestOnceOptions = Readonly<{
  callId: string;
  /** Synchronous final caller check. Only literal true permits dispatch. */
  isEligible?: () => boolean;
}>;
/** GET-only raw bytes from an exact declared HTTPS origin. Desktop only. */
export type HostByteRequest = Readonly<{
  url: string;
  /** Required integer byte cap, 1–16777216. */
  maxBytes: number;
  /** 1–30000 milliseconds; defaults to 30000. */
  timeoutMs?: number;
}>;
export type HostByteResponse = Readonly<{
  status: number;
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
}>;
/** Raw byte POST to an exact declared HTTPS origin. Desktop only. */
export type HostBytePostRequest = Readonly<{
  url: string;
  headers?: Readonly<Record<string, string>>;
  /** 1–180000 milliseconds; defaults to 30000. */
  timeoutMs?: number;
}>;
export type HostBytePostResponse = Readonly<{
  status: number;
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
}>;
/** What a public page names in its head for a link preview. URLs are
 * absolute HTTPS; read the image with `requestBytes` and `host.publicImages`. */
export type HostPagePreview = Readonly<{
  title?: string;
  description?: string;
  siteName?: string;
  image?: string;
  imageAlt?: string;
  icon?: string;
}>;
/** A redirect's `location` to check before asking again, a page's `preview`,
 * or for anything else its status alone. */
export type HostPage = Readonly<{
  status: number;
  location?: string;
  preview?: HostPagePreview;
}>;
export type HostSavedBytes = Readonly<{
  path: string;
  size: number;
  sha256: string;
  /** Host wall-clock Unix milliseconds, not a deletion timer. */
  expiresAt: number;
  /** Native recorded process-local, same-human-owner consent; not a deletion receipt. */
  releaseAfterSend?: true;
}>;
/** Reusable NIP-OA proof for one agent key; preparing it does not submit it. */
export type NipOaAuthorization = readonly [
  "auth",
  ownerPubkey: string,
  conditions: string,
  signature: string,
];
export type ProcessProtection = Readonly<{
  readOnlyPaths: readonly string[];
  hiddenPaths: readonly string[];
}>;
/** The variable a Buzz credential is handed over in. */
export const CREDENTIAL_ENV = "BUZZ_CREDENTIAL_PROVIDER";
export type HostProcessOptions = Readonly<{
  /** Follow the arguments the manifest declares. */
  args?: readonly string[];
  /** An absolute directory or one under home written `~/…`; created if missing. */
  cwd?: string;
  /** Added to the app's environment; `null` removes a variable. */
  env?: Readonly<Record<string, string | null>>;
  /** Run with one app-held MCP session and an agent-scoped `buzz` on PATH. */
  mcp?: Pick<HostMcpServer, "url" | "headers">;
  /** Native macOS containment for a protected worker and its descendants. */
  protection?: ProcessProtection;
  /** Hand it a Buzz credential (`BUZZ_CREDENTIAL_PROVIDER`) that acts for no
   * one until `actAs` names one of the plugin's agents. Not on Windows. */
  agentCredential?: boolean;
  /** Set by agent protection: the agent a protected engine is launched for.
   * Native checks that the agent's saved protection names this plugin. */
  protectedAgent?: Readonly<{ pubkey: string; relay: string }>;
  /** Secrets native code holds; one that is not saved is left unset. Each is
   * only for the processes it belongs to: `anthropic-api-key`
   * (`ANTHROPIC_API_KEY`) for Buzz's Claude, set after `env`, and `agent-env`,
   * the environment variables saved for every local agent, then those of the
   * local agent `envAgent`, set before `env` so the harness's own win. */
  secrets?: readonly ("anthropic-api-key" | "agent-env")[];
  /** The local agent (pubkey) whose own environment variables `agent-env`
   * adds. Native checks it is a local, unprotected agent here. */
  envAgent?: string;
  /** The version of a managed process to run; required for one, refused for
   * any other. A version that is not installed fails with `not-installed`. */
  version?: string;
  /** The MCP slots of `envAgent` whose values `agent-env` adds: those of the
   * servers the process starts itself, as 16 upper-case hex digits. */
  mcpSlots?: readonly string[];
  onStdout?(data: string): void;
  onStderr?(data: string): void;
}>;
export type HostProcess = Readonly<{
  write(data: string): Promise<void>;
  /** Queue one complete streamed message without interleaving other writes. */
  writeStream?(data: AsyncIterable<string>): Promise<void>;
  /** Writes any final `data`, then closes stdin. */
  end(data?: string): Promise<void>;
  /** Asks it to stop, then kills it and its descendants. */
  kill(): Promise<void>;
  /** Only with `agentCredential`: lets its credential act as this agent of
   * the plugin's type from now on. A process acts as one agent only. */
  actAs?(agent: Readonly<{ pubkey: string; relay: string }>): Promise<void>;
  /** For a host several agents share: the `BUZZ_CREDENTIAL_PROVIDER` value
   * for only this agent's tool processes, never the host's own environment.
   * The same each call; revoked once the host exits. Undefined on Windows. */
  toolCredential?(
    agent: Readonly<{ pubkey: string; relay: string }>,
  ): Promise<string | undefined>;
  /** The exit code once it exits; null when a signal ended it. */
  exited: Promise<number | null>;
}>;
/** UTF-16 units per process write: at most 3 UTF-8 bytes each, so a piece
 * stays under the host's 1 MiB write limit. */
const WRITE_UNITS = 256 * 1024;
type ProcessEvent =
  | { type: "stdout" | "stderr"; data: string }
  | { type: "exit"; code: number | null };
/** Answers one JSON-RPC message an agent sent: with the JSON-RPC response,
 * or `undefined` for a notification, which needs none. */
export type McpHandler = (message: unknown) => Promise<unknown>;
/** A loopback MCP server (Streamable HTTP) whose messages the plugin answers.
 * It belongs to the plugin and stops when the plugin unloads. */
export type HostMcpServer = Readonly<{
  /** `http://127.0.0.1:<port>/mcp` */
  url: string;
  /** What the agent must send with each request, as ACP's `mcpServers` and
   * MCP clients take them. */
  headers: readonly Readonly<{ name: string; value: string }>[];
  close(): Promise<void>;
  /** Resolves once it has stopped. */
  closed: Promise<void>;
  authorize?(request: McpAuthorization): Promise<void>;
}>;
export type McpAuthorization = Readonly<{
  callback: string;
  state: string;
  code_challenge: string;
  approval?: McpApproval;
  resume?: Readonly<{ id: string; counter: number; proof: string }>;
  durable_client?: string;
}>;
export type McpApproval = Readonly<{
  client: string;
  viewer: string;
  agent: string;
  community: string;
  scopes: readonly ("read" | "post" | "create" | "agent")[];
}>;
export type McpPairing = Readonly<{
  id: string;
  approval: McpApproval;
  expires_at: number;
}>;
type McpEvent =
  | { type: "message"; request: number; body: string }
  | { type: "closed" };
/** Share one MCP session among cooperating clients holding the token.
 * This permits token reuse after initialization. The handler must bind identity
 * itself and grant every client the same authority. Defaults to false. */
export type HostMcpOptions = Readonly<{ sharedSession?: boolean }>;
/** What a rejected gateway call carries. A call rejects on a non-2xx answer,
 * a 2xx that isn't a JSON object, a redirect, a sign-in or proxy page, or a
 * local failure. `status` and the gateway's `error` code are `null` when the
 * gateway never answered with one. `current` is the gateway's revision when it
 * reports one, as a `stale_revision` conflict does. A write was refused only
 * when `status` is a 4xx and `code` is set. Any other rejection may have been
 * applied, so retry it with the same `operation_id` and revision. A delete has
 * no `operation_id` and a repeat delete returns 404, so after an uncertain
 * delete, a 404 or the webhook's absence from `listIntegrations` means it's
 * gone. */
export type WebhookGatewayError = Error &
  Readonly<{
    status: number | null;
    code: string | null;
    current: number | null;
  }>;
export interface WebhookGatewayHost {
  /** Gateway management origin from `relay`'s NIP-11 `webhook_gateway_api`, or null. */
  discover(relay: string): Promise<string | null>;
  /** Create a webhook and return its gateway-assigned ID and delivery URL. */
  createIntegration(
    relay: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  /** Update the integration at the given ID. */
  putIntegration(
    relay: string,
    integrationId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  /** Set or rotate the provider signing secret of the integration at the given ID. */
  putIntegrationSecret(
    relay: string,
    integrationId: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  listIntegrations(
    relay: string,
    after?: string,
  ): Promise<Record<string, unknown>>;
  deleteIntegration(
    relay: string,
    integrationId: string,
  ): Promise<Record<string, unknown>>;
}
export type HostRepositoryFolder = Readonly<{
  name: string;
  path: string;
  displayPath: string;
}>;
export interface Host {
  externalMcpPairing?(
    operation: "get" | "resume" | "revoke",
    request?: McpAuthorization,
  ): Promise<McpPairing | null>;
  denyMcpAuthorization?(request: McpAuthorization): Promise<void>;
  runCommand(id: string, input?: string): Promise<string | null>;
  /** Starts a process the manifest declares in `host.processes`. It lives until
   * it exits, is killed, or the plugin unloads. Desktop only. */
  spawn?: (id: string, options?: HostProcessOptions) => Promise<HostProcess>;
  /** Starts a loopback MCP server whose messages `handler` answers, for a
   * plugin whose manifest declares `host.mcp`. Desktop only. */
  serveMcp?: (
    handler: McpHandler,
    options?: HostMcpOptions,
  ) => Promise<HostMcpServer>;
  /** Reads a file of at most 50 MB, for a plugin whose manifest declares
   * `host.files`. `path` is absolute, `~/…`, or relative to `cwd`, which is
   * absolute or `~/…`. A missing file rejects with "No such file". Desktop
   * only. */
  readFile?: (
    path: string,
    options?: Readonly<{ cwd?: string }>,
  ) => Promise<Uint8Array>;
  /** Files under `dir`, at any depth, whose names end in `suffix`, with
   * their modification times; links are not followed. `host.files`. */
  listFiles?: (
    dir: string,
    options: Readonly<{ suffix: string }>,
  ) => Promise<readonly HostListedFile[]>;
  /** A file's size, times and identity (which changes when the file is
   * replaced). `host.files`. */
  stat?: (path: string) => Promise<HostFileStat>;
  /** Bytes `start` to `end` of a file, at most 32 MiB, with its size measured
   * after the read. `host.files`. */
  readFilePage?: (
    path: string,
    start: number,
    end: number,
  ) => Promise<Readonly<{ bytes: Uint8Array; size: number }>>;
  /** The names directly in the folder `dir`, which must not be a link.
   * `host.files`. */
  listEntries?: (dir: string) => Promise<readonly string[]>;
  /** What the link at `path` names, or `null` when it is not a link.
   * `host.files`. */
  readLink?: (path: string) => Promise<string | null>;
  /** The folder the variable `name` names in the environment the declared
   * process would start with, when that is an absolute path, for a name in its `managed.envFolders`; bundled plugins only. */
  envFolder?: (processId: string, name: string) => Promise<string | null>;
  /** Buzz's private folder `name` beside its data, created only the user can
   * open; refuses one that is a link. `host.files`. */
  privateFolder?: (name: string) => Promise<string>;
  /** Whether `name`, one the manifest lists in the process's
   * `managed.envPresence`, is set in the environment it would start with,
   * `envAgent`'s list included. Never the value. */
  envPresent?: (
    processId: string,
    name: string,
    options?: Readonly<{ envAgent?: string }>,
  ) => Promise<boolean>;
  /** NO_PROXY and no_proxy, empty where unset, as the process would start
   * with them, and whether it would start with a proxy, whose value (it may
   * hold a password) is never read. */
  proxyEnvironment?: (
    processId: string,
    options?: Readonly<{ envAgent?: string }>,
  ) => Promise<Inherited>;
  /** The host's OS and processor, as Rust names them (`macos`, `aarch64`). */
  platform?: () => Promise<HostPlatform>;
  /** Buzz's own copies of a manifest `managed` process: one folder per
   * version under the OS data folder. Desktop only. */
  managed?: HostManaged;
  /** `path`, absolute or `~/…`, as an absolute directory without symbolic
   * links, created if missing, for a plugin whose manifest declares
   * `host.files`. With `create: false`, a missing path or one that is not a
   * directory rejects instead. Desktop only. */
  resolveDirectory?: (
    path: string,
    options?: Readonly<{ create?: boolean }>,
  ) => Promise<string>;
  /** Bundled desktop harnesses can distinguish absence from a failed check. */
  probeDirectory?: (path: string) => Promise<string | null>;
  /** The immediate folders, sorted by name, of the repositories folder that
   * `binding`'s community and account configured, for a plugin whose manifest
   * declares `host.files`. Never creates it or follows a linked child. Rejects
   * past 4096 entries or a 1 MiB listing. Desktop only. */
  repositoryFolders?: (
    binding: SoloRegionBinding,
    signal: AbortSignal,
  ) => Promise<readonly HostRepositoryFolder[]>;
  request(input: HostRequest): Promise<HostResponse>;
  /** Saved credentials for the slots in `host.secrets`. Desktop only. */
  secrets?: HostSecrets;
  /** POST-only, desktop and compatible native host required. A repeated call
   * authority rejects with unknown outcome, never resubmits or caches success.
   * Blocks IPC-fallback resends only, not fresh calls or upstream retries.
   * Also send callId as a server idempotency key when the server supports it. */
  requestOnce?: (
    input: HostRequest,
    options: HostRequestOnceOptions,
  ) => Promise<HostResponse>;
  /** Protected multipart POST; no file grant, IPC fallback or automatic retry.
   * Copies 1–16777216 bytes before awaiting native authority. */
  uploadBytesOnce?: (
    bytes: Uint8Array,
    input: HostByteUpload,
    options: HostRequestOnceOptions,
  ) => Promise<HostResponse>;
  /** No automatic replay protection or text/array fallback. */
  requestBytes?: (input: HostByteRequest) => Promise<HostByteResponse>;
  /** POST raw bytes to an exact declared HTTPS origin; returns raw response bytes. Desktop only. */
  postBytes?: (
    bytes: Uint8Array,
    input: HostBytePostRequest,
  ) => Promise<HostBytePostResponse>;
  /** One GET for a public HTTPS page, for a plugin whose manifest declares
   * `host.publicPages`. No cookies and no redirects followed. Desktop only. */
  readPage?: (
    url: string,
    options?: Readonly<{ timeoutMs?: number }>,
  ) => Promise<HostPage>;
  /** Requires host.managedFiles, not host.files. Keep bytes immutable through
   * hashing/save. An ambiguous failure must not be automatically retried.
   * releaseAfterSend defaults off. True requires compatible native acknowledgement
   * and may refuse if native identity is unavailable/busy at commit. After the
   * same human Nostr owner's confirmed attachment post, native makes one bounded
   * best-effort release attempt. Consent is not durable or cross-process.
   * Cleanup may never happen automatically; expiry only makes a file eligible for removal during a later save.
   * Owner deletion, expiry sweeping, erasure and disk loss remain independent. */
  saveBytes?: (
    bytes: Uint8Array,
    input: Readonly<{ sha256: string; releaseAfterSend?: boolean }>,
  ) => Promise<HostSavedBytes>;
  /** Removes this plugin's own managed file. Await attachment sends first;
   * Conservatively refuses app-wide while any plugin's host.readFile call or
   * process named read/read-protected is active, regardless of program/path. */
  deleteManagedFile?: (path: string) => Promise<void>;
  /** Uploads a file as `request` sends a body. Desktop only. */
  upload?: (input: HostUpload) => Promise<HostResponse>;
  prepareRemoteAgentAuthorization?: (
    agentPubkey: string,
    signal?: AbortSignal,
  ) => Promise<NipOaAuthorization>;
  /** Copies plain text as Buzz itself does: natively on macOS, where WebKit
   * often rejects `navigator.clipboard` writes. Needs no manifest grant. */
  writeClipboardText?: (text: string) => Promise<void>;
  /** Present only on desktop, for a plugin whose manifest declares
   * `host.webhookGateway`. `relay` names one of the user's communities by its
   * `wss://` or `https://` origin; any other is refused here before a
   * request, though the native command itself accepts any relay.
   * Every call re-reads the gateway from its relay info and signs as the
   * signed-in user. */
  readonly webhookGateway?: WebhookGatewayHost | undefined;
}

/** File writes only bundled plugins get, through {@link bundledFileWrites};
 * no write follows a link. Kept off `Host`, so installed plugins never see
 * them. */
export type HostFileWrites = Readonly<{
  /** Writes `bytes` to `path`, replacing it whole through a temp file beside
   * it, at most 4 MiB. Refuses a link at `path` or any folder above it, as
   * every write does. `host.fileWrites`, bundled plugins only. */
  writeFile: (path: string, bytes: Uint8Array) => Promise<void>;
  /** Copies `from` to `to`: `keepMtime` gives it `from`'s time,
   * `ensureTrailingNewline` finishes an unfinished last line, and `noClobber`
   * adds it only when nothing is at `to`, resolving `false` if something was,
   * `replaceLink` replaces a link at `to` without following it, and
   * `followFrom` reads a link at `from` as the file it names.
   * `host.fileWrites`, bundled plugins only. */
  copyFile: (
    from: string,
    to: string,
    options?: HostCopyOptions,
  ) => Promise<boolean>;
  /** Removes a file; a missing one is fine. `host.fileWrites`, bundled plugins only. */
  removeFile: (path: string) => Promise<void>;
  /** Deletes a whole private folder, or anything in one; a link goes, never
   * what it names. `host.fileWrites`, bundled plugins only. */
  deletePrivate: (path: string) => Promise<void>;
  /** Links `path` to `target` unless something is there: a symlink, or on
   * Windows a junction, for folders only. `host.fileWrites`, bundled plugins only. */
  link: (target: string, path: string) => Promise<void>;
}>;

declare module "@deepseek-ai/cordis" {
  interface Context {
    host: Host;
  }
}

/** The signed-in owner's NIP-OA proof for `agentPubkey`, from native
 * identity or the web relay proxy. */
export async function prepareRemoteAgentAuthorization(
  agentPubkey: string,
  signal?: AbortSignal,
): Promise<NipOaAuthorization> {
  signal?.throwIfAborted();
  if (!/^[0-9a-f]{64}$/.test(agentPubkey))
    throw new Error("Agent pubkey must be 64 lowercase hex characters");
  const native = nativeIdentityEnabled();
  const owner = native
    ? await invoke<string | null>("identity_restore")
    : (
        await (
          await fetch("/api/relay/identity", { signal: signal ?? null })
        ).json()
      ).viewer;
  signal?.throwIfAborted();
  if (typeof owner !== "string" || !/^[0-9a-f]{64}$/.test(owner))
    throw new Error("Set up your identity first");
  if (owner === agentPubkey)
    throw new Error("Owner and agent pubkeys must differ");
  let tag: NipOaAuthorization;
  if (native) {
    try {
      tag = await invoke<NipOaAuthorization>(
        "identity_prepare_remote_agent_authorization",
        { owner, agentPubkey },
      );
    } catch (error) {
      throw typeof error === "string" ? new Error(error) : error;
    }
  } else {
    const response = await fetch(
      "/api/relay/prepare-remote-agent-authorization",
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner, agentPubkey }),
        signal: signal ?? null,
      },
    );
    const result = await response.json();
    if (!response.ok)
      throw new Error(result.error ?? "Owner authorization failed");
    tag = result;
  }
  signal?.throwIfAborted();
  if (
    !Array.isArray(tag) ||
    tag.length !== 4 ||
    tag[0] !== "auth" ||
    tag[1] !== owner ||
    tag[2] !== "" ||
    typeof tag[3] !== "string" ||
    !/^[0-9a-f]{128}$/.test(tag[3])
  )
    throw new Error("Invalid remote agent authorization");
  return tag;
}

type CallContext = Readonly<{ boot: string; page: number }>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const callContexts = new WeakMap<
  Context["fiber"],
  {
    context: Promise<CallContext>;
    activation: string;
    disposed: boolean;
  }
>();

export class HostService extends Service implements Host, HostFileWrites {
  constructor(context: Context) {
    super(context, "host");
  }

  prepareRemoteAgentAuthorization(agentPubkey: string, signal?: AbortSignal) {
    return prepareRemoteAgentAuthorization(agentPubkey, signal);
  }

  writeClipboardText(text: string) {
    return writeClipboardText(text);
  }

  get webhookGateway(): WebhookGatewayHost | undefined {
    const owner = this.ctx.pluginOwner;
    if (!owner?.webhookGateway || !isTauri()) return undefined;
    const reader = this.ctx.communityReader;
    const call = <T>(
      command: string,
      { relay, ...args }: { relay: string } & Record<string, unknown>,
    ) => {
      const community = joinedCommunity(reader, relay);
      if (!community)
        return Promise.reject(
          Object.assign(new Error("Not one of your communities"), {
            status: null,
            code: null,
            current: null,
          }),
        );
      return invoke<T>(command, {
        id: owner.id,
        revision: owner.revision,
        relay: community,
        ...args,
      }).catch(gatewayFailure);
    };
    return {
      discover: (relay) =>
        call<string | null>("webhook_gateway_discover", { relay }),
      createIntegration: (relay, body) =>
        call<Record<string, unknown>>("webhook_gateway_create_integration", {
          relay,
          body,
        }),
      putIntegration: (relay, integrationId, body) =>
        call<Record<string, unknown>>("webhook_gateway_put_integration", {
          relay,
          integrationId,
          body,
        }),
      putIntegrationSecret: (relay, integrationId, body) =>
        call<Record<string, unknown>>(
          "webhook_gateway_put_integration_secret",
          { relay, integrationId, body },
        ),
      listIntegrations: (relay, after) =>
        call<Record<string, unknown>>("webhook_gateway_list_integrations", {
          relay,
          after,
        }),
      deleteIntegration: (relay, integrationId) =>
        call<Record<string, unknown>>("webhook_gateway_delete_integration", {
          relay,
          integrationId,
        }),
    };
  }

  async runCommand(id: string, input?: string): Promise<string | null> {
    const owner = this.ctx.pluginOwner;
    if (!owner || !isTauri()) return null;
    try {
      return await invoke<string | null>("plugin_host_run_command", {
        id: owner.id,
        revision: owner.revision,
        commandId: id,
        ...(input === undefined ? {} : { input }),
      });
    } catch {
      return null;
    }
  }

  // A method, not a field: `this.ctx` is then the calling plugin's scope.
  async spawn(
    id: string,
    { onStdout, onStderr, ...options }: HostProcessOptions = {},
  ): Promise<HostProcess> {
    const owner = this.ctx.pluginOwner;
    if (!owner || !isTauri())
      throw new Error("Processes require an installed desktop plugin");
    let exit!: (code: number | null) => void;
    const exited = new Promise<number | null>((resolve) => {
      exit = resolve;
    });
    const onEvent = new Channel<ProcessEvent>((event) => {
      if (event.type === "exit") return exit(event.code);
      // A throw here would stall the channel, so no later output or exit
      // would arrive.
      try {
        if (event.type === "stdout") onStdout?.(event.data);
        else onStderr?.(event.data);
      } catch (error) {
        console.error(`Process ${id} output handler failed`, error);
      }
    });
    const handle = await invoke<number>("plugin_host_process_spawn", {
      id: owner.id,
      revision: owner.revision,
      processId: id,
      args: options.args ?? [],
      cwd: options.cwd ?? null,
      env: options.env ?? null,
      mcp: options.mcp ?? null,
      protection: options.protection ?? null,
      agentCredential: options.agentCredential ?? false,
      protectedAgent: options.protectedAgent ?? null,
      ...(options.secrets?.length && { secrets: options.secrets }),
      ...(options.envAgent && { envAgent: options.envAgent }),
      ...(options.version && { version: options.version }),
      ...(options.mcpSlots?.length && { mcpSlots: options.mcpSlots }),
      onEvent,
    });
    // The host takes at most 1 MiB a write, so a longer one goes in pieces,
    // queued so no other write lands between them.
    let queue: Promise<unknown> = Promise.resolve();
    let writeFailure: unknown;
    const writePiece = async (data: string, close: boolean) => {
      let at = 0;
      do {
        let end = Math.min(data.length, at + WRITE_UNITS);
        if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1] ?? ""))
          end--;
        await invoke<void>("plugin_host_process_write", {
          id: owner.id,
          handle,
          data: data.slice(at, end),
          close: close && end === data.length,
        });
        at = end;
      } while (at < data.length);
    };
    const enqueue = (operation: () => Promise<void>) => {
      const written = queue.then(() => {
        if (writeFailure) throw writeFailure;
        return operation();
      });
      queue = written.catch(() => undefined);
      return written;
    };
    const write = (data: string, close: boolean) =>
      enqueue(() => writePiece(data, close));
    const writeStream = (data: AsyncIterable<string>) =>
      enqueue(async () => {
        try {
          for await (const part of data) await writePiece(part, false);
        } catch (error) {
          // Partial protocol frames cannot be followed by another message.
          writeFailure =
            error instanceof Error ? error : new Error(String(error));
          await kill();
          throw writeFailure;
        }
      });
    const kill = () =>
      invoke<void>("plugin_host_process_kill", { id: owner.id, handle }).catch(
        // Already gone.
        () => undefined,
      );
    // The plugin's processes end with it, including one that started as it
    // was unloading.
    let release: () => void;
    try {
      release = this.ctx.effect(() => () => void kill(), `process ${id}`);
    } catch (error) {
      void kill();
      throw error;
    }
    void exited.then(() => release());
    return Object.freeze({
      write: (data: string) => write(data, false),
      writeStream,
      end: (data = "") => write(data, true),
      kill,
      ...(options.agentCredential && {
        actAs: ({
          pubkey,
          relay,
        }: Readonly<{ pubkey: string; relay: string }>) =>
          invoke<void>("plugin_host_process_bind_agent", {
            id: owner.id,
            handle,
            pubkey,
            relay,
          }),
      }),
      toolCredential: async ({
        pubkey,
        relay,
      }: Readonly<{ pubkey: string; relay: string }>) =>
        (await invoke<string | null>("plugin_host_process_tool_credential", {
          id: owner.id,
          handle,
          pubkey,
          relay,
        })) ?? undefined,
      exited,
    });
  }

  // A method, not a field: `this.ctx` is then the calling plugin's scope.
  async serveMcp(
    handler: McpHandler,
    options?: HostMcpOptions,
  ): Promise<HostMcpServer> {
    const owner = this.ctx.pluginOwner;
    if (!owner || !isTauri())
      throw new Error("MCP servers require an installed desktop plugin");
    let stopped!: () => void;
    const closed = new Promise<void>((resolve) => {
      stopped = resolve;
    });
    let handle: number | undefined;
    const answer = async (request: number, body: string) => {
      const send = (reply: string | null) =>
        invoke<void>("plugin_host_mcp_reply", {
          id: owner.id,
          handle,
          request,
          body: reply,
        });
      const reply = await answerMcp(handler, body);
      try {
        await send(
          reply === undefined
            ? null
            : runtimePerformance.serializeMcpReply(reply),
        );
      } catch (error) {
        // A reply that will not encode or is too large still answers the
        // request, so the agent is not left waiting. When the agent has
        // stopped waiting, this fails too.
        await send(
          runtimePerformance.serializeMcpReply(
            mcpError(requestId(body), error),
          ),
        ).catch(() => undefined);
      }
    };
    const onEvent = new Channel<McpEvent>((event) => {
      if (event.type === "closed") stopped();
      // Only an agent given the token, which `serve` returns, can send one.
      else void answer(event.request, event.body);
    });
    const server = await invoke<{ handle: number; url: string; token: string }>(
      "plugin_host_mcp_serve",
      {
        id: owner.id,
        revision: owner.revision,
        onEvent,
        ...(options?.sharedSession ? { sharedSession: true } : {}),
      },
    );
    handle = server.handle;
    const close = () =>
      invoke<void>("plugin_host_mcp_close", {
        id: owner.id,
        handle: server.handle,
      }).catch(
        // Already stopped.
        () => undefined,
      );
    let release: () => void;
    try {
      release = this.ctx.effect(() => () => void close(), "MCP server");
    } catch (error) {
      void close();
      throw error;
    }
    void closed.then(() => release());
    return Object.freeze({
      url: server.url,
      headers: Object.freeze([
        Object.freeze({
          name: "Authorization",
          value: `Bearer ${server.token}`,
        }),
      ]),
      close,
      closed,
      authorize: (request: McpAuthorization) =>
        invoke<void>("plugin_host_mcp_authorize", {
          id: owner.id,
          revision: owner.revision,
          handle: server.handle,
          request,
        }).catch(rethrow),
    });
  }

  async denyMcpAuthorization(request: McpAuthorization) {
    const {
      durable_client: _client,
      approval: _approval,
      resume: _resume,
      ...callback
    } = request;
    const owner = this.ctx.pluginOwner;
    if (!owner || !isTauri())
      throw new Error("External authorization requires Buzz desktop");
    await invoke<void>("plugin_host_mcp_authorize", {
      id: owner.id,
      revision: owner.revision,
      handle: null,
      request: callback,
    }).catch(rethrow);
  }

  async externalMcpPairing(
    operation: "get" | "resume" | "revoke",
    request?: McpAuthorization,
  ): Promise<McpPairing | null> {
    const owner = this.ctx.pluginOwner;
    if (!owner || !isTauri())
      throw new Error("External approval requires Buzz desktop");
    return invoke<McpPairing | null>("plugin_host_mcp_pairing", {
      id: owner.id,
      revision: owner.revision,
      operation,
      request: request ?? null,
    }).catch(rethrow);
  }

  // Methods, not fields: `this.ctx` is then the calling plugin's scope.
  async readFile(
    path: string,
    { cwd }: Readonly<{ cwd?: string }> = {},
  ): Promise<Uint8Array> {
    const owner = this.ctx.pluginOwner;
    if (!owner || !isTauri())
      throw new Error("Files require an installed desktop plugin");
    const data = await invoke<ArrayBuffer>("plugin_host_read_file", {
      id: owner.id,
      revision: owner.revision,
      path,
      cwd: cwd ?? null,
    }).catch(rethrow);
    return new Uint8Array(data);
  }

  /** A file command only bundled plugins may call, refused before any IPC. */
  private bundled<T>(command: string, args: Record<string, unknown>) {
    const owner = this.ctx.pluginOwner;
    if (!owner || !isBundledOwner(owner))
      return Promise.reject(new Error("Only a bundled plugin can do this"));
    return this.files<T>(command, args);
  }

  private files<T>(command: string, args: Record<string, unknown>) {
    const owner = this.ctx.pluginOwner;
    if (!owner || !isTauri())
      return Promise.reject(
        new Error("Files require an installed desktop plugin"),
      );
    return invoke<T>(command, {
      id: owner.id,
      revision: owner.revision,
      ...args,
    }).catch(rethrow);
  }

  listFiles(dir: string, { suffix }: Readonly<{ suffix: string }>) {
    return this.files<HostListedFile[]>("plugin_host_list_files", {
      dir,
      suffix,
    });
  }

  stat(path: string) {
    return this.files<HostFileStat>("plugin_host_stat", { path });
  }

  async readFilePage(path: string, start: number, end: number) {
    const data = new Uint8Array(
      await this.files<ArrayBuffer>("plugin_host_read_file_page", {
        path,
        start,
        end,
      }),
    );
    // The host puts the size after the bytes, as 8 little-endian bytes.
    const at = data.length - 8;
    const size = Number(
      new DataView(data.buffer, data.byteOffset + at, 8).getBigUint64(0, true),
    );
    return { bytes: data.subarray(0, at), size };
  }

  privateFolder(name: string) {
    return this.files<string>("plugin_host_private_folder", { name });
  }

  writeFile(path: string, bytes: Uint8Array) {
    return this.bundled<void>("plugin_host_write_file", {
      path,
      bytes: Array.from(bytes),
    });
  }

  copyFile(from: string, to: string, options: HostCopyOptions = {}) {
    return this.bundled<boolean>("plugin_host_copy_file", {
      from,
      to,
      options,
    });
  }

  removeFile(path: string) {
    return this.bundled<void>("plugin_host_remove_file", { path });
  }

  deletePrivate(path: string) {
    return this.bundled<void>("plugin_host_delete_private", { path });
  }

  link(target: string, path: string) {
    return this.bundled<void>("plugin_host_link", { target, path });
  }

  listEntries(dir: string) {
    return this.files<string[]>("plugin_host_list_entries", { dir });
  }

  readLink(path: string) {
    return this.files<string | null>("plugin_host_read_link", { path });
  }

  envFolder(processId: string, name: string) {
    return this.bundled<string | null>("plugin_host_env_folder", {
      processId,
      name,
    });
  }

  envPresent(
    processId: string,
    name: string,
    { envAgent }: Readonly<{ envAgent?: string }> = {},
  ) {
    return this.files<boolean>("plugin_host_env_present", {
      processId,
      name,
      ...(envAgent && { envAgent }),
    });
  }

  proxyEnvironment(
    processId: string,
    { envAgent }: Readonly<{ envAgent?: string }> = {},
  ) {
    return this.files<Inherited>("plugin_host_proxy_environment", {
      processId,
      ...(envAgent && { envAgent }),
    });
  }

  platform() {
    if (!isTauri())
      return Promise.reject(new Error("The platform is desktop only"));
    return invoke<HostPlatform>("plugin_host_platform").catch(rethrow);
  }

  get managed(): HostManaged {
    const call = <T>(command: string, args: Record<string, unknown>) => {
      const owner = this.ctx.pluginOwner;
      if (!owner || !isTauri())
        return Promise.reject(
          new Error("Managed copies require an installed desktop plugin"),
        );
      return invoke<T>(command, {
        id: owner.id,
        revision: owner.revision,
        ...args,
      }).catch(rethrow);
    };
    return Object.freeze({
      install: (processId, install) =>
        call("plugin_host_managed_install", { processId, install }),
      current: (processId) =>
        call("plugin_host_managed_current", { processId }),
      use: (processId, version, options) =>
        call("plugin_host_managed_use", { processId, version, options }),
      lock: async (processId, lock) => {
        const id = this.ctx.pluginOwner?.id;
        const handle = await call<number>("plugin_host_managed_lock", {
          processId,
          lock,
        });
        const unlock = () =>
          invoke<void>("plugin_host_managed_unlock", { id, handle }).catch(
            () => undefined,
          );
        // The lock ends with the plugin, including one taken as it was
        // unloading.
        let release: () => void;
        try {
          release = this.ctx.effect(() => () => void unlock(), "lock");
        } catch (error) {
          void unlock();
          throw error;
        }
        return async () => {
          release();
          await unlock();
        };
      },
    });
  }

  async resolveDirectory(
    path: string,
    { create = true }: Readonly<{ create?: boolean }> = {},
  ): Promise<string> {
    const owner = this.ctx.pluginOwner;
    if (!owner || !isTauri())
      throw new Error("Files require an installed desktop plugin");
    return invoke<string>("plugin_host_resolve_directory", {
      id: owner.id,
      revision: owner.revision,
      path,
      ...(create ? {} : { create }),
    }).catch(rethrow);
  }

  /** A canonical directory or null for confirmed absence. All other failures reject. */
  async probeDirectory(path: string): Promise<string | null> {
    const owner = this.ctx.pluginOwner;
    if (!owner || !isBundledOwner(owner) || !isTauri())
      throw new Error("Files require an installed desktop plugin");
    return invoke<string | null>("plugin_host_resolve_directory", {
      id: owner.id,
      revision: owner.revision,
      path,
      probe: true,
    }).catch(rethrow);
  }

  async repositoryFolders(
    binding: SoloRegionBinding,
    signal: AbortSignal,
  ): Promise<readonly HostRepositoryFolder[]> {
    const owner = this.ctx.pluginOwner;
    if (!owner || !isTauri())
      throw new Error("Files require an installed desktop plugin");
    return repositoryFolders(binding.scope, signal, (path) =>
      invoke<readonly HostRepositoryFolder[]>(
        "plugin_host_repository_folders",
        {
          id: owner.id,
          revision: owner.revision,
          path,
        },
      ).catch(rethrow),
    );
  }

  // A getter, not a field: `this.ctx` is then the calling plugin's scope.
  get secrets(): HostSecrets {
    const ctx = this.ctx;
    const uid = ctx.fiber.uid;
    const current = () => {
      if (uid === null || ctx.fiber.uid !== uid)
        throw new Error("This plugin isn’t running");
    };
    const declared = (slot: string) => {
      current();
      return declaredCredential(ctx, slot);
    };
    return Object.freeze({
      async status(slot: string) {
        const { id, revision } = declared(slot);
        const status = await savedCredentials
          .status({ id, revision, slot })
          .catch(rethrow);
        current();
        return status;
      },
      async openSettings(slot: string) {
        const { id } = declared(slot);
        const navigation = ctx.reflect.get("navigation");
        if (!navigation) throw new Error("Settings are unavailable");
        const opened = await navigation.open({
          version: 1,
          kind: "settings",
          section: "plugins",
          pluginId: id,
          secretSlot: slot,
        });
        current();
        if (opened.status === "failed")
          throw new Error("Settings couldn’t be opened");
        if (opened.status !== "opened")
          throw new Error("Settings weren’t opened");
      },
      entryButton(slot: string, options: HostSecretEntryButtonOptions) {
        const { id, revision } = declared(slot);
        const { label, disabled, onResult } = options ?? {};
        if (typeof label !== "string" || !label)
          throw new TypeError("entryButton needs a label");
        if (typeof onResult !== "function")
          throw new TypeError("entryButton needs onResult");
        // An element of one stable type, so a fresh `secrets` each render
        // keeps the same button. It opens only for this caller and slot.
        return createElement(PluginSecretEntryButton, {
          caller: ctx,
          uid: ctx.fiber.uid,
          target: Object.freeze({ id, revision, slot }),
          label,
          disabled: disabled === true,
          onResult,
        });
      },
      async clear(slot: string) {
        const { id, revision } = declared(slot);
        await savedCredentials.clear({ id, revision, slot }).catch(rethrow);
        current();
      },
    });
  }

  async request(input: HostRequest): Promise<HostResponse> {
    const ctx = this.ctx;
    const owner = ctx.pluginOwner;
    if (!owner || !isTauri())
      throw new Error("Host requests require an installed desktop plugin");
    const uid = ctx.fiber.uid;
    const request = snapshotRequest(ctx, input);
    const response = await invoke<HostResponse>("plugin_host_request", {
      id: owner.id,
      revision: owner.revision,
      request,
    }).catch(rethrow);
    if (request.secretSlot !== undefined && ctx.fiber.uid !== uid)
      throw new Error("This plugin isn’t running; outcome unknown");
    return response;
  }

  async requestOnce(
    input: HostRequest,
    { callId, isEligible }: HostRequestOnceOptions,
  ): Promise<HostResponse> {
    const owner = this.ctx.pluginOwner;
    if (!owner || !isTauri())
      throw new Error("Protected requests require an installed desktop plugin");
    const request = snapshotRequest(this.ctx, input);
    if (request.method !== "POST" || !UUID.test(callId))
      throw new Error(
        "Protected requests require POST and a canonical UUID callId",
      );
    return protectedCall(this.ctx, callId, isEligible, (once) =>
      invoke<HostResponse>("plugin_host_request", {
        id: owner.id,
        revision: owner.revision,
        request,
        once,
      }),
    );
  }

  async uploadBytesOnce(
    bytes: Uint8Array,
    input: HostByteUpload,
    { callId, isEligible }: HostRequestOnceOptions,
  ): Promise<HostResponse> {
    const owner = this.ctx.pluginOwner;
    if (!owner || !isTauri())
      throw new Error("Protected requests require an installed desktop plugin");
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.byteLength < 1 ||
      bytes.byteLength > BYTE_LIMIT
    )
      throw new Error("Invalid upload bytes");
    // Pin both the bytes and metadata before waiting for authority or eligibility.
    const snapshot = new Uint8Array(bytes);
    const metadata = asciiJson({
      id: owner.id,
      revision: owner.revision,
      upload: input,
    });
    if (metadata.length > UPLOAD_METADATA_LIMIT - 512)
      throw new Error("Upload metadata is too large");
    return protectedCall(this.ctx, callId, isEligible, (once) =>
      invoke<HostResponse>("plugin_host_upload_bytes_once", snapshot, {
        headers: {
          // Append authority to the already pinned JSON object without reserializing input.
          "x-buzz-upload": `${metadata.slice(0, -1)},"once":${asciiJson(once)}}`,
        },
      }),
    );
  }

  async requestBytes(input: HostByteRequest): Promise<HostByteResponse> {
    const ctx = this.ctx;
    const owner = ctx.pluginOwner;
    if (!owner || !isTauri())
      throw new Error("Byte requests require an installed desktop plugin");
    if (
      !Number.isInteger(input.maxBytes) ||
      input.maxBytes < 1 ||
      input.maxBytes > BYTE_LIMIT ||
      (input.timeoutMs !== undefined &&
        (!Number.isInteger(input.timeoutMs) ||
          input.timeoutMs < 1 ||
          input.timeoutMs > 30000))
    )
      throw new Error("Invalid byte request limits");
    const lifetime = byteLifetime(ctx);
    try {
      const frame = await invoke<unknown>("plugin_host_request_bytes", {
        id: owner.id,
        revision: owner.revision,
        request: input,
      }).catch(rethrow);
      lifetime.active();
      return decodeByteFrame(frame, input.maxBytes);
    } finally {
      lifetime.release();
    }
  }

  async postBytes(
    bytes: Uint8Array,
    input: HostBytePostRequest,
  ): Promise<HostBytePostResponse> {
    const ctx = this.ctx;
    const owner = ctx.pluginOwner;
    if (!owner || !isTauri())
      throw new Error("Byte requests require an installed desktop plugin");
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.byteLength > POST_BYTE_LIMIT ||
      typeof input?.url !== "string" ||
      (input.timeoutMs !== undefined &&
        (!Number.isInteger(input.timeoutMs) ||
          input.timeoutMs < 1 ||
          input.timeoutMs > 180_000))
    )
      throw new Error("Invalid byte post request");
    const snapshot = new Uint8Array(bytes);
    const metadata = asciiJson({
      id: owner.id,
      revision: owner.revision,
      request: input,
    });
    if (metadata.length > UPLOAD_METADATA_LIMIT)
      throw new Error("Byte post metadata is too large");
    const lifetime = byteLifetime(ctx);
    try {
      const frame = await invoke<unknown>("plugin_host_post_bytes", snapshot, {
        headers: { "x-buzz-post-bytes": metadata },
      }).catch(rethrow);
      lifetime.active();
      return decodeByteFrame(frame, BYTE_LIMIT);
    } finally {
      lifetime.release();
    }
  }

  async readPage(
    url: string,
    options?: Readonly<{ timeoutMs?: number }>,
  ): Promise<HostPage> {
    const ctx = this.ctx;
    const owner = ctx.pluginOwner;
    if (!owner || !isTauri())
      throw new Error("Page reads require an installed desktop plugin");
    const timeoutMs = options?.timeoutMs;
    if (
      typeof url !== "string" ||
      (timeoutMs !== undefined &&
        (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000))
    )
      throw new Error("Invalid page request");
    const lifetime = byteLifetime(ctx);
    try {
      const page = await invoke<HostPage>("plugin_host_read_page", {
        id: owner.id,
        revision: owner.revision,
        url,
        timeoutMs,
      }).catch(rethrow);
      lifetime.active();
      return page;
    } finally {
      lifetime.release();
    }
  }

  async saveBytes(
    bytes: Uint8Array,
    {
      sha256,
      releaseAfterSend,
    }: Readonly<{ sha256: string; releaseAfterSend?: boolean }>,
  ): Promise<HostSavedBytes> {
    const ctx = this.ctx;
    const owner = ctx.pluginOwner;
    if (!owner || !isTauri())
      throw new Error("Managed saves require an installed desktop plugin");
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.byteLength < 1 ||
      bytes.byteLength > BYTE_LIMIT ||
      !/^[0-9a-f]{64}$/.test(sha256) ||
      (releaseAfterSend !== undefined && typeof releaseAfterSend !== "boolean")
    )
      throw new Error("Invalid managed save bytes or SHA256");
    const size = bytes.byteLength;
    const lifetime = byteLifetime(ctx);
    try {
      const saved = await invoke<HostSavedBytes>(
        "plugin_host_save_bytes",
        bytes,
        {
          headers: {
            "x-buzz-plugin-id": owner.id,
            "x-buzz-plugin-revision": owner.revision,
            "x-buzz-sha256": sha256,
            ...(releaseAfterSend === true && {
              "x-buzz-release-after-send": "1",
            }),
          },
        },
      ).catch(rethrow);
      lifetime.active();
      if (
        !saved ||
        typeof saved.path !== "string" ||
        !saved.path ||
        saved.path.includes("\0") ||
        saved.size !== size ||
        saved.sha256 !== sha256 ||
        !Number.isSafeInteger(saved.expiresAt) ||
        saved.expiresAt <= 0
      )
        throw new Error("Invalid managed save result; outcome unknown");
      if (releaseAfterSend === true && saved.releaseAfterSend !== true)
        throw new Error(
          "Release after send is unsupported; possibly saved, do not retry",
        );
      return saved;
    } finally {
      lifetime.release();
    }
  }

  async deleteManagedFile(path: string): Promise<void> {
    const ctx = this.ctx;
    const owner = ctx.pluginOwner;
    if (!owner || !isTauri())
      throw new Error("Managed deletion requires an installed desktop plugin");
    if (typeof path !== "string" || !path || path.includes("\0"))
      throw new Error("Invalid managed file path");
    const lifetime = byteLifetime(ctx);
    try {
      await invoke<void>("plugin_host_delete_managed_file", {
        id: owner.id,
        revision: owner.revision,
        path,
      }).catch(rethrow);
      lifetime.active();
    } finally {
      lifetime.release();
    }
  }

  async upload(input: HostUpload): Promise<HostResponse> {
    const owner = this.ctx.pluginOwner;
    if (!owner || !isTauri())
      throw new Error("Host uploads require an installed desktop plugin");
    return invoke<HostResponse>("plugin_host_upload", {
      id: owner.id,
      revision: owner.revision,
      upload: input,
    }).catch(rethrow);
  }
}

const UPLOAD_METADATA_LIMIT = 16 * 1024;
// HTTP IPC headers are ASCII; JSON escapes preserve Unicode field values.
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[^\x20-\x7e]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

async function protectedCall<T>(
  ctx: Context,
  callId: string,
  isEligible: HostRequestOnceOptions["isEligible"],
  dispatch: (
    once: CallContext & { activation: string; callId: string },
  ) => Promise<T>,
): Promise<T> {
  if (!ctx.pluginOwner || !isTauri())
    throw new Error("Protected requests require an installed desktop plugin");
  if (!UUID.test(callId))
    throw new Error("Protected requests require a canonical UUID callId");
  let state = callContexts.get(ctx.fiber);
  const active = () => {
    if (ctx.fiber.uid === null || state?.disposed)
      throw new Error("Protected request owner is inactive; outcome unknown");
  };
  active();
  if (!state) {
    state = {
      context: invoke<CallContext>("plugin_host_call_context").catch(rethrow),
      activation: crypto.randomUUID(),
      disposed: false,
    };
    const lifetime = state;
    ctx.effect(
      () => () => {
        lifetime.disposed = true;
        if (callContexts.get(ctx.fiber) === lifetime)
          callContexts.delete(ctx.fiber);
      },
      "protected host calls",
    );
    callContexts.set(ctx.fiber, state);
  }
  // Cache failures too: refreshing native authority must never be an implicit retry.
  const context = await state.context;
  active();
  if (
    !context ||
    !UUID.test(context.boot) ||
    !Number.isSafeInteger(context.page) ||
    context.page < 0
  )
    throw new Error(
      "Compatible native protected-request context is unavailable",
    );
  if (isEligible !== undefined) {
    try {
      const eligible = isEligible();
      if (eligible !== true) {
        // Invalid async callbacks still fail closed; observe any rejection.
        void Promise.resolve(eligible).catch(() => {});
        throw new Error();
      }
    } catch {
      throw new Error("Protected request caller eligibility refused");
    }
    active();
  }
  const result = await dispatch({
    ...context,
    activation: state.activation,
    callId,
  }).catch(rethrow);
  active();
  return result;
}

const POST_BYTE_LIMIT = 1024 * 1024;
const BYTE_LIMIT = 16 * 1024 * 1024;

/** Per-operation cooperative lifetime, deliberately independent of POST context. */
function byteLifetime(ctx: Context) {
  let disposed = false;
  const active = () => {
    if (disposed || ctx.fiber.uid === null)
      throw new Error("Byte operation owner is inactive; outcome unknown");
  };
  active();
  const release = ctx.effect(
    () => () => {
      disposed = true;
    },
    "host byte operation",
  );
  return { active, release };
}

function decodeByteFrame(frame: unknown, maxBytes: number): HostByteResponse {
  // Check transport before creating a view: fallback arrays must not be copied.
  if (
    !(frame instanceof ArrayBuffer) ||
    frame.byteLength < 4 ||
    frame.byteLength > 4 + 20 * 1024 + maxBytes
  )
    throw new Error("A compatible raw byte response is required");
  const length = new DataView(frame).getUint32(0, false);
  if (
    length < 1 ||
    length > 20 * 1024 ||
    length > frame.byteLength - 4 ||
    frame.byteLength - 4 - length > maxBytes
  )
    throw new Error("Invalid byte response framing");
  const metadata: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(
      new Uint8Array(frame, 4, length),
    ),
  );
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata))
    throw new Error("Invalid byte response metadata");
  const { status, headers } = metadata as {
    status: number;
    headers: Record<string, unknown>;
  };
  if (
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599 ||
    !headers ||
    typeof headers !== "object" ||
    Array.isArray(headers)
  )
    throw new Error("Invalid byte response status or headers");
  const entries = Object.entries(headers);
  const encoder = new TextEncoder();
  let headerBytes = 0;
  if (entries.length > 64) throw new Error("Too many byte response headers");
  for (const [name, value] of entries) {
    if (
      !/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name) ||
      name === "set-cookie" ||
      typeof value !== "string" ||
      /[\0\r\n]/.test(value)
    )
      throw new Error("Invalid byte response header");
    headerBytes +=
      encoder.encode(name).byteLength + encoder.encode(value).byteLength;
  }
  if (headerBytes > 16 * 1024)
    throw new Error("Byte response headers are too large");
  return {
    status,
    headers: headers as Record<string, string>,
    body: new Uint8Array(frame, 4 + length),
  };
}

/** Copy the request's fields as primitives, the slot's absence included,
 * before waiting for POST authority, so no getter or `toJSON` can change
 * what is sent after it was checked. */
function snapshotRequest(ctx: Context, input: HostRequest): HostRequest {
  const { url, method, headers, body, timeoutMs, secretSlot } = input;
  if (secretSlot !== undefined) declaredCredential(ctx, secretSlot);
  const optional = (value: unknown, type: string) =>
    value === undefined || typeof value === type;
  if (
    typeof url !== "string" ||
    !optional(method, "string") ||
    !optional(body, "string") ||
    !optional(timeoutMs, "number") ||
    !optional(headers, "object") ||
    headers === null ||
    Array.isArray(headers)
  )
    throw new Error("Invalid host request");
  const fields = headers && Object.entries(headers);
  if (fields?.some(([, value]) => typeof value !== "string"))
    throw new Error("Request header values must be strings");
  return {
    url,
    ...(method !== undefined && { method }),
    ...(fields && { headers: Object.fromEntries(fields) }),
    ...(body !== undefined && { body }),
    ...(timeoutMs !== undefined && { timeoutMs }),
    ...(secretSlot !== undefined && { secretSlot }),
  };
}

/** A native command's failure, which arrives as its message, as an Error. */
function rethrow(error: unknown): never {
  throw typeof error === "string" ? new Error(error) : error;
}

function joinedCommunity(
  reader: CommunityReader | undefined,
  relay: string,
): string | undefined {
  const url = destinationUrl(relay);
  if (!url || !reader) return undefined;
  return reader
    .snapshot()
    .memberships.some((membership) => destinationUrl(membership.id) === url)
    ? url
    : undefined;
}

function destinationUrl(value: string): string | undefined {
  try {
    return communityDestination(value).url;
  } catch {
    return undefined;
  }
}

function gatewayFailure(error: unknown): never {
  if (typeof error !== "object" || error === null || error instanceof Error) {
    const failure =
      error instanceof Error
        ? error
        : new Error(
            typeof error === "string" ? error : "Webhook gateway failed",
          );
    throw Object.assign(failure, { status: null, code: null, current: null });
  }
  const { status, code, current, message } = error as Record<string, unknown>;
  throw Object.assign(
    new Error(typeof message === "string" ? message : "Webhook gateway failed"),
    {
      status: typeof status === "number" ? status : null,
      code: typeof code === "string" ? code : null,
      current:
        typeof current === "number" &&
        Number.isSafeInteger(current) &&
        current >= 0
          ? current
          : null,
    },
  );
}

/** The reply to one HTTP body, which carries one message: MCP has no batches
 * since its 2025-06-18 revision. A handler that throws answers a request with
 * an internal error. */
export async function answerMcp(
  handler: McpHandler,
  body: string,
): Promise<unknown> {
  let message: unknown;
  try {
    message = JSON.parse(body);
  } catch {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    };
  }
  try {
    return await handler(message);
  } catch (error) {
    const id = (message as { id?: unknown } | null)?.id;
    return id === undefined || id === null ? undefined : mcpError(id, error);
  }
}

/** The id of the request in `body`, or `null` when it has none. */
function requestId(body: string): unknown {
  try {
    return (JSON.parse(body) as { id?: unknown } | null)?.id ?? null;
  } catch {
    return null;
  }
}

function mcpError(id: unknown, error: unknown) {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32603,
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

/** `host`'s file writes, for a bundled plugin: the host refuses them to any
 * other. */
export function bundledFileWrites(host: Host): HostFileWrites | undefined {
  if (!(host instanceof HostService)) return undefined;
  return {
    writeFile: host.writeFile.bind(host),
    copyFile: host.copyFile.bind(host),
    removeFile: host.removeFile.bind(host),
    deletePrivate: host.deletePrivate.bind(host),
    link: host.link.bind(host),
  };
}
