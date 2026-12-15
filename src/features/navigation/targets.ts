import {
  docLinkAddress,
  LEGACY_PLUGIN_ID,
  PAGE_ID,
  PLUGIN_ID,
} from "../../bundled/docs/links";
import { workingRoute } from "../../bundled/docs/working-route";
import { relayOrigin } from "../communities/destination";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export type NavigationScope = Readonly<{
  viewer: string;
  communityOrigin: string;
}>;
export type GitPluginSource = Readonly<{
  repository: string;
  reference: string;
  path?: string;
  commit?: string;
}>;
/** A single plugin artifact over HTTPS, accepted only at `sha256` and as plugin `id`. */
export type UrlPluginSource = Readonly<{
  id: string;
  url: string;
  sha256: string;
}>;
export type PluginLinkSource = GitPluginSource | UrlPluginSource;
/**
 * The community join dialog over a visit: presentation only. It names the
 * viewer it was opened for and the community address, never an invite code,
 * a draft or an instruction to connect.
 */
export type JoinPresentation = Readonly<{
  viewer: string;
  /** Opaque identity of one opening: its in-memory state is keyed by it. */
  visit: string;
  community?: string;
}>;
/** A dialog on top of a view; see `layer` on a conversation target. */
export type ViewLayer = Readonly<
  (
    | { messageId: string; target?: undefined; threadId?: undefined }
    | {
        target: string;
        threadId?: string;
        messageId?: undefined;
      }
  ) & { rootId?: string; channelId?: string }
>;

export type OpenTarget = Readonly<{ join?: JoinPresentation }> &
  (
    | Readonly<{ version: 1; kind: "home" }>
    | Readonly<{
        version: 1;
        kind: "settings";
        section?: string;
        /** Plugin-owned presentation data for a contributed Settings card. */
        route?: Readonly<{ version: number; params: JsonValue }>;
        /** Nested provider controls within Agent setup; presentation only. */
        provider?: string;
        /** Where Identity opens, in view and focused; presentation only. */
        part?: "organization-sign-in";
        scope?: NavigationScope | null;
        pluginImport?: PluginLinkSource;
        pluginId?: string;
        /** A credential slot of `pluginId` to show; presentation only. */
        secretSlot?: string;
      }>
    | Readonly<{
        version: 1;
        kind: "page";
        pluginId: string;
        pageId: string;
        /** null explicitly restores Personal space; omission leaves community selection alone. */
        scope?: NavigationScope | null;
        route?: Readonly<{ version: number; params: JsonValue }>;
      }>
    | Readonly<{
        version: 1;
        kind: "plugin";
        pluginId: string;
        /** Omitted: the plugin's primary page, else its first. */
        pageId?: string;
        /** String route data from a link. The resolved page's own validator
         * decides whether it applies; the page opens without it otherwise. */
        params?: Readonly<Record<string, string>>;
        scope?: NavigationScope | null;
      }>
    | Readonly<{
        version: 1;
        kind: "conversation";
        scope: NavigationScope;
        channelId: string;
        messageId?: string;
        /** Hint only. Resolve the actual root from verified message evidence. */
        threadRootId?: string;
        /** Offer the visit to pages after conversation admission: `true` for
         * an activated message link, `"thread"` for a thread the viewer chose
         * to open from a row, Activity, a notification or search, offered
         * only to pages that opt in to thread opens. Routing state, not
         * address; thread addresses Buzz keeps for its own tabs leave it out. */
        messageLink?: true | "thread";
        /** The message is shown in the channel timeline, sought even beyond its
         * newest page. With threadRootId the thread opens beside its root
         * there. Without it, messageId is shown with its thread closed,
         * whatever replies it has, as a thread's channel link asks. */
        context?: "channel";
        /** Presentation within this conversation; never mutation or confirmation state. */
        panel?: "members";
        /** Message selected for the forwarding dialog; never submission state. */
        forward?: string;
        /** Read-only content selected beside this conversation; never an
         * action. `channelId` is the conversation it was opened in, when it
         * is not this one: a panel moved here from a thread of another, read
         * inline over this one, still acts where it was opened. */
        detail?: Readonly<{
          target: string;
          rootId?: string;
          channelId?: string;
        }>;
        /** The thread read inline over this conversation's composer: its
         * root. Presentation only; at most one per conversation. */
        inline?: string;
        /** With inline: the reply a link named, which the thread opens at. */
        inlineMessage?: string;
        /** With inline: the conversation the thread belongs to, when it is
         * not this one. A link to it opened it over the conversation it was
         * chosen in. */
        inlineChannel?: string;
        /** The one dialog on top of a view: a details message
         * (`messageId`) or a panel such as a profile or a pull request
         * (`target`, opened from a message in `threadId`'s thread). It reads
         * over the composer of the view it was opened in: the conversation
         * without `rootId`, the inline thread when `rootId` is `inline`,
         * otherwise the thread tab with that root, in `channelId` when that
         * tab belongs to another channel. Read only; one per address. */
        layer?: ViewLayer;
      }>
  );

const MAX_BYTES = 8192;
const token = /^[a-z0-9][a-z0-9._-]{0,127}$/;
// A manifest identifier, as the plugin manager validates one.
const identifier = /^(?=.{1,80}$)[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
// Built-in section, or a grouped plugin card's contribution key (`plugin/card`).
const section = /^[a-z0-9][a-z0-9._-]{0,127}(?:\/[a-z0-9][a-z0-9._-]{0,127})?$/;
const provider = /^[a-z0-9][a-z0-9._-]{0,127}\/[a-z0-9][a-z0-9._-]{0,127}$/;
const hex = /^[a-f0-9]{64}$/i;
const channelPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/;
const paramKey = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const gitCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const MAX_PARAMS = 16;
const MAX_PARAM_LENGTH = 1024;
const invalid = () => new Error("Invalid or unsupported navigation target");
function record(value: unknown): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    throw invalid();
  if (Object.getOwnPropertySymbols(value).length) throw invalid();
  for (const descriptor of Object.values(
    Object.getOwnPropertyDescriptors(value),
  )) {
    if (!("value" in descriptor) || !descriptor.enumerable) throw invalid();
  }
  return value as Record<string, unknown>;
}
function fields(value: Record<string, unknown>, allowed: readonly string[]) {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw invalid();
}
function text(value: unknown, pattern = token): string {
  if (typeof value !== "string" || !pattern.test(value)) throw invalid();
  return value;
}
function pluginFolder(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 512 ||
    /[\p{Cc}\\]/u.test(value)
  )
    throw invalid();
  if (value === "" || value === ".") return ".";
  if (value.split("/").some((part) => !part || part === "." || part === ".."))
    throw invalid();
  return value;
}
export function parseGitPluginSource(input: unknown): GitPluginSource {
  const value = record(input);
  fields(value, ["repository", "reference", "path", "commit"]);
  if (
    typeof value.repository !== "string" ||
    value.repository.length > 2048 ||
    typeof value.reference !== "string" ||
    value.reference.length > 256
  )
    throw invalid();
  if (
    /\s/.test(value.repository) ||
    [...(value.repository + value.reference)].some(
      (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
    )
  )
    throw invalid();
  const repositoryText = value.repository;
  const scp = /^([^/@:]+@[^/:]+):(.+)$/.exec(repositoryText);
  const expanded =
    !repositoryText.includes("://") && scp
      ? `ssh://${scp[1]}/${scp[2]}`
      : repositoryText.startsWith("github.com/")
        ? `https://${repositoryText}`
        : !repositoryText.includes(":") &&
            repositoryText.split("/").length === 2
          ? `https://github.com/${repositoryText}`
          : repositoryText;
  const repository = new URL(expanded);
  if (
    !["https:", "ssh:"].includes(repository.protocol) ||
    !repository.hostname ||
    repository.hostname.startsWith("-") ||
    repository.username.startsWith("-") ||
    !repository.pathname.replaceAll("/", "") ||
    repository.password ||
    (repository.protocol === "https:" && repository.username) ||
    repository.search ||
    repository.hash
  )
    throw invalid();
  if (
    value.commit !== undefined &&
    (typeof value.commit !== "string" || !gitCommit.test(value.commit))
  )
    throw invalid();
  return Object.freeze({
    repository: repository.href,
    reference: value.reference,
    ...(value.path !== undefined ? { path: pluginFolder(value.path) } : {}),
    ...(value.commit !== undefined
      ? { commit: value.commit.toLowerCase() }
      : {}),
  });
}
export function parseUrlPluginSource(input: unknown): UrlPluginSource {
  const value = record(input);
  fields(value, ["id", "url", "sha256"]);
  if (
    typeof value.url !== "string" ||
    value.url.length > 2048 ||
    /[\s\p{Cc}\p{Cf}\P{ASCII}]/u.test(value.url) ||
    typeof value.sha256 !== "string" ||
    !hex.test(value.sha256)
  )
    throw invalid();
  const url = new URL(value.url);
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.hostname.startsWith("-") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.replaceAll("/", "")
  )
    throw invalid();
  return Object.freeze({
    id: text(value.id),
    url: url.href,
    sha256: value.sha256.toLowerCase(),
  });
}
export function parsePluginLinkSource(input: unknown): PluginLinkSource {
  return input && typeof input === "object" && "url" in input
    ? parseUrlPluginSource(input)
    : parseGitPluginSource(input);
}
function boundScope(input: unknown): NavigationScope {
  const value = record(input);
  fields(value, ["viewer", "communityOrigin"]);
  if (typeof value.communityOrigin !== "string") throw invalid();
  return Object.freeze({
    viewer: text(value.viewer, hex).toLowerCase(),
    communityOrigin: relayOrigin(value.communityOrigin),
  });
}

function joinPresentation(input: unknown): JoinPresentation {
  const value = record(input);
  fields(value, ["viewer", "visit", "community"]);
  if (value.community !== undefined && typeof value.community !== "string")
    throw invalid();
  return Object.freeze({
    viewer: text(value.viewer, hex).toLowerCase(),
    visit: text(value.visit),
    ...(value.community !== undefined
      ? { community: relayOrigin(value.community) }
      : {}),
  });
}

/** Settings and the join dialog cover the workspace: the page beneath keeps
 * its visit and presentation, and cannot acknowledge the covering visit. */
export function coversWorkspace(target: OpenTarget) {
  return target.kind === "settings" || target.join !== undefined;
}

/** The visit under a join dialog. */
export function withoutJoin(target: OpenTarget): OpenTarget {
  if (!target.join) return target;
  const { join: _join, ...rest } = target;
  return Object.freeze(rest) as OpenTarget;
}

/**
 * The view a join dialog opened over `target` keeps beneath it. Settings keeps
 * its section, scope, provider and plugin details but not a card's route or a
 * plugin import: restoring the dialog must not replay the action they start.
 */
export function joinBeneath(target: OpenTarget): OpenTarget {
  const view = withoutJoin(target);
  if (view.kind !== "settings") return view;
  const { route: _route, pluginImport: _pluginImport, ...rest } = view;
  return Object.freeze(rest);
}

function stringParams(input: unknown): Readonly<Record<string, string>> {
  const value = record(input);
  const keys = Object.keys(value).sort();
  if (keys.length > MAX_PARAMS) throw invalid();
  const result: Record<string, string> = Object.create(null);
  for (const key of keys) {
    const item = value[key];
    if (typeof item !== "string" || item.length > MAX_PARAM_LENGTH)
      throw invalid();
    result[text(key, paramKey)] = item;
  }
  return Object.freeze(result);
}

/** Copy, bound and sort JSON before retaining plugin-supplied state. No references survive. */
function json(input: unknown, depth = 0, budget = { nodes: 1024 }): JsonValue {
  if (depth > 8 || --budget.nodes < 0) throw invalid();
  if (input === null || typeof input === "boolean") return input;
  if (typeof input === "string") {
    if (input.length > MAX_BYTES) throw invalid();
    return input;
  }
  if (typeof input === "number" && Number.isFinite(input)) return input;
  if (Array.isArray(input)) {
    if (input.length > 256) throw invalid();
    const result: JsonValue[] = [];
    for (let index = 0; index < input.length; index++) {
      // JSON arrays are dense. Reject holes instead of changing them to null in links.
      const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
      if (!descriptor || !("value" in descriptor)) throw invalid();
      result.push(json(descriptor.value, depth + 1, budget));
    }
    return Object.freeze(result);
  }
  const value = record(input);
  const keys = Object.keys(value);
  if (keys.length > 128) throw invalid();
  keys.sort();
  const result: Record<string, JsonValue> = Object.create(null);
  for (const key of keys) {
    if (key.length > 128) throw invalid();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) throw invalid();
    result[key] = json(descriptor.value, depth + 1, budget);
  }
  return Object.freeze(result);
}

function parseRoute(input: unknown) {
  const raw = record(input);
  fields(raw, ["version", "params"]);
  if (!Number.isSafeInteger(raw.version) || (raw.version as number) < 1)
    throw invalid();
  return Object.freeze({
    version: raw.version as number,
    params: json(raw.params),
  });
}

/** All bound ingresses use this parser. A valid address is not authorization. */
export function parseOpenTarget(input: unknown): OpenTarget {
  try {
    const { join, ...value } = record(input);
    if (value.version !== 1) throw invalid();
    let target: OpenTarget;
    switch (value.kind) {
      case "home":
        fields(value, ["version", "kind"]);
        target = { version: 1, kind: "home" };
        break;
      case "settings":
        fields(value, [
          "version",
          "kind",
          "section",
          "route",
          "provider",
          "part",
          "scope",
          "pluginImport",
          "pluginId",
          "secretSlot",
        ]);
        if (value.secretSlot !== undefined && value.pluginId === undefined)
          throw invalid();
        if (value.provider !== undefined && value.section !== "agents")
          throw invalid();
        if (
          value.part !== undefined &&
          (value.section !== "identity" ||
            value.part !== "organization-sign-in")
        )
          throw invalid();
        if (value.pluginImport !== undefined && value.section !== "plugins")
          throw invalid();
        if (value.pluginId !== undefined && value.section !== "plugins")
          throw invalid();
        if (value.pluginId !== undefined && value.pluginImport !== undefined)
          throw invalid();
        target = {
          version: 1,
          kind: "settings",
          ...(value.section !== undefined
            ? { section: text(value.section, section) }
            : {}),
          ...(value.route !== undefined
            ? { route: parseRoute(value.route) }
            : {}),
          ...(value.provider !== undefined
            ? { provider: text(value.provider, provider) }
            : {}),
          ...(value.part === "organization-sign-in"
            ? { part: value.part }
            : {}),
          ...(value.scope !== undefined
            ? { scope: value.scope === null ? null : boundScope(value.scope) }
            : {}),
          ...(value.pluginImport !== undefined
            ? { pluginImport: parsePluginLinkSource(value.pluginImport) }
            : {}),
          ...(value.pluginId !== undefined
            ? { pluginId: text(value.pluginId) }
            : {}),
          ...(value.secretSlot !== undefined
            ? { secretSlot: text(value.secretSlot, identifier) }
            : {}),
        };
        break;
      case "page": {
        fields(value, [
          "version",
          "kind",
          "pluginId",
          "pageId",
          "scope",
          "route",
        ]);
        target = {
          version: 1,
          kind: "page",
          pluginId: text(value.pluginId),
          pageId: text(value.pageId),
          ...(value.scope !== undefined
            ? { scope: value.scope === null ? null : boundScope(value.scope) }
            : {}),
          ...(value.route !== undefined
            ? { route: parseRoute(value.route) }
            : {}),
        };
        break;
      }
      case "plugin":
        fields(value, [
          "version",
          "kind",
          "pluginId",
          "pageId",
          "params",
          "scope",
        ]);
        target = {
          version: 1,
          kind: "plugin",
          pluginId: text(value.pluginId),
          ...(value.pageId !== undefined ? { pageId: text(value.pageId) } : {}),
          ...(value.params !== undefined
            ? { params: stringParams(value.params) }
            : {}),
          ...(value.scope !== undefined
            ? { scope: value.scope === null ? null : boundScope(value.scope) }
            : {}),
        };
        break;
      case "conversation": {
        fields(value, [
          "version",
          "kind",
          "scope",
          "channelId",
          "messageId",
          "threadRootId",
          "messageLink",
          "context",
          "panel",
          "forward",
          "detail",
          "inline",
          "inlineMessage",
          "inlineChannel",
          "layer",
        ]);
        if (
          (value.threadRootId !== undefined ||
            value.messageLink !== undefined) &&
          value.messageId === undefined
        )
          throw invalid();
        if (
          value.messageLink !== undefined &&
          value.messageLink !== true &&
          value.messageLink !== "thread"
        )
          throw invalid();
        if (
          value.context !== undefined &&
          (value.context !== "channel" || value.messageId === undefined)
        )
          throw invalid();
        if (value.inlineMessage !== undefined && value.inline === undefined)
          throw invalid();
        if (
          value.inlineChannel !== undefined &&
          (value.inline === undefined ||
            value.inlineChannel === value.channelId)
        )
          throw invalid();
        if (
          value.panel !== undefined &&
          value.panel !== "members" &&
          // Retired Shared sessions tab: saved targets still open the conversation.
          value.panel !== "shared-sessions"
        )
          throw invalid();
        let detail:
          | { target: string; rootId?: string; channelId?: string }
          | undefined;
        if (value.detail !== undefined) {
          const input = record(value.detail);
          fields(input, ["target", "rootId", "channelId"]);
          if (input.channelId === value.channelId) throw invalid();
          detail = Object.freeze({
            target: text(input.target, /^[!-~]{1,4096}$/),
            ...(input.rootId !== undefined
              ? { rootId: text(input.rootId, hex).toLowerCase() }
              : {}),
            ...(input.channelId !== undefined
              ? { channelId: text(input.channelId, channelPattern) }
              : {}),
          });
        }
        let layer: ViewLayer | undefined;
        if (value.layer !== undefined) {
          const input = record(value.layer);
          fields(input, [
            "messageId",
            "target",
            "threadId",
            "rootId",
            "channelId",
          ]);
          // Exactly one: a details message or a panel.
          if ((input.messageId === undefined) === (input.target === undefined))
            throw invalid();
          if (input.messageId !== undefined && input.threadId !== undefined)
            throw invalid();
          const view = {
            ...(input.rootId !== undefined
              ? { rootId: text(input.rootId, hex).toLowerCase() }
              : {}),
            ...(input.channelId !== undefined
              ? { channelId: text(input.channelId, channelPattern) }
              : {}),
          };
          layer = Object.freeze(
            input.messageId !== undefined
              ? { messageId: text(input.messageId, hex).toLowerCase(), ...view }
              : {
                  target: text(input.target, /^[!-~]{1,4096}$/),
                  ...(input.threadId !== undefined
                    ? { threadId: text(input.threadId, hex).toLowerCase() }
                    : {}),
                  ...view,
                },
          );
        }
        target = {
          version: 1,
          kind: "conversation",
          scope: boundScope(value.scope),
          channelId: text(value.channelId, channelPattern),
          ...(value.messageId !== undefined
            ? { messageId: text(value.messageId, hex).toLowerCase() }
            : {}),
          ...(value.threadRootId !== undefined
            ? { threadRootId: text(value.threadRootId, hex).toLowerCase() }
            : {}),
          ...(value.messageLink === true || value.messageLink === "thread"
            ? { messageLink: value.messageLink }
            : {}),
          ...(value.context === "channel" ? { context: value.context } : {}),
          ...(value.panel === "members" ? { panel: value.panel } : {}),
          ...(value.forward !== undefined
            ? { forward: text(value.forward, hex).toLowerCase() }
            : {}),
          ...(detail ? { detail } : {}),
          ...(value.inline !== undefined
            ? { inline: text(value.inline, hex).toLowerCase() }
            : {}),
          ...(value.inlineMessage !== undefined
            ? { inlineMessage: text(value.inlineMessage, hex).toLowerCase() }
            : {}),
          ...(value.inlineChannel !== undefined
            ? { inlineChannel: text(value.inlineChannel, channelPattern) }
            : {}),
          ...(layer ? { layer } : {}),
        };
        break;
      }
      default:
        throw invalid();
    }
    // The published plugin ID also belongs to an external plugin. Remap only
    // routes specific to bundled Docs. The unqualified page stays external.
    if (
      (target.kind === "page" || target.kind === "plugin") &&
      target.pluginId === LEGACY_PLUGIN_ID &&
      target.pageId === PAGE_ID &&
      (target.kind === "plugin"
        ? target.params && docLinkAddress(target.params)
        : target.route?.version === 1 &&
          target.route.params !== undefined &&
          workingRoute(target.route.params))
    ) {
      target = { ...target, pluginId: PLUGIN_ID };
    }
    if (join !== undefined)
      target = { ...target, join: joinPresentation(join) };
    if (new TextEncoder().encode(JSON.stringify(target)).length > MAX_BYTES)
      throw invalid();
    return Object.freeze(target);
  } catch {
    // Never echo arbitrary input, URL credentials, plugin route data or accessor errors.
    throw invalid();
  }
}

export function targetKey(target: OpenTarget): string {
  const normalized = parseOpenTarget(target);
  if (normalized.kind === "conversation" && normalized.messageLink) {
    // Link provenance belongs to the visit's routing state, not its address.
    const { messageLink: _messageLink, ...address } = normalized;
    return JSON.stringify(address);
  }
  return JSON.stringify(normalized);
}
