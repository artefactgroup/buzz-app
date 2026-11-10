// Buzz's Pi host: Pi durable for this computer's Pi agents, driven by the Pi
// plugin over stdio, one JSON message a line. Each agent has its own Harness
// in its own SQLite file, and each Buzz conversation is one Pi conversation
// in it, found again through the `buzz.places` document. The Buzz tools run
// in the app, which holds the agent's key: a call to one here is a request
// back to the plugin. `pi.sh` runs this with Node in the folder its packages
// are installed in.
import { AsyncLocalStorage } from "node:async_hooks";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  awaitWithContext,
  BACKGROUND_CONTEXT,
  withTelemetry,
} from "@earendil-works/chord/context";
import {
  clampThinkingLevel,
  createModels,
  createProvider,
  getSupportedThinkingLevels,
  getSystemMessageText,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import {
  builtinModels,
  getBuiltinModels,
} from "@earendil-works/pi-ai/providers/all";
import {
  AssistantEntry,
  createRegistry,
  DEFAULT_COMPACTION_POLICY,
  defineDoc,
  defineExtension,
  defineTool,
  Harness,
  hook,
  ToolTask,
  ProviderDoc,
  ResetEntry,
  SessionFailed,
  section,
  UsageDoc,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import lockfile from "proper-lockfile";

/** Protected Pi uses the same snapshots for review and execution. The model
 * barrier is inside Models.applyAuth, before every provider dispatch, including
 * compaction and retry/recovery paths. Payload hooks that replace a request fail closed. */
export function protectModels(models, inspect, conversationFor) {
  const requests = new Set([
    "stream",
    "complete",
    "streamSimple",
    "completeSimple",
    "generateImages",
    "classify",
  ]);
  const deferred = new Set([
    "streamDeferred",
    "fetchDeferred",
    "cancelDeferred",
  ]);
  return new Proxy(models, {
    get(target, name) {
      if (deferred.has(name))
        return () => {
          throw new Error(
            "Protected Pi does not support deferred provider requests",
          );
        };
      const method = Reflect.get(target, name);
      if (!requests.has(name))
        return typeof method === "function" ? method.bind(target) : method;
      return (model, input, options = {}) => {
        if (
          options.transformHeaders ||
          options.samplingParams ||
          options.deferred ||
          model.samplingParams ||
          model.samplingParamsByThinkingLevel
        )
          throw new Error(
            "Protected Pi cannot review this provider payload override",
          );
        const selected = structuredClone(model),
          content = structuredClone(input);
        // Telemetry spans hold functions and only observe the request.
        const { signal, apiKey, headers, env, telemetry, onPayload, ...data } =
          options;
        const settings = structuredClone(data);
        return method.call(target, selected, content, {
          ...settings,
          signal,
          telemetry,
          // Pi passes its payload hooks to every request: one that replaces
          // the reviewed request fails it.
          ...(onPayload && {
            onPayload: async (payload, model) => {
              const replaced = await onPayload(payload, model);
              if (replaced !== undefined && replaced !== payload)
                throw new Error(
                  "Protected Pi cannot review this provider payload override",
                );
            },
          }),
          apiKey,
          headers: structuredClone(headers),
          env: structuredClone(env),
          transformHeaders: async (assembled) => {
            signal?.throwIfAborted();
            const session = await conversationFor(settings.sessionId);
            if (!Array.isArray(content.messages))
              throw new Error(
                "Protected Pi requires explicit conversation messages",
              );
            // Provider settings and tool schemas are not conversation text.
            // Keep dynamic instructions and every native message as distinct sources.
            for (const [source, value] of [
              ["instructions", content.systemPrompt ?? ""],
              ...content.messages.map((message) => [
                "message",
                message.role === "system"
                  ? { role: "system", content: getSystemMessageText(message) }
                  : message,
              ]),
            ]) {
              await inspect(
                {
                  kind: "context",
                  session: String(session),
                  content: { source, value },
                },
                signal,
              );
            }
            signal?.throwIfAborted();
            return assembled;
          },
        });
      };
    },
  });
}

/** How Pi's own providers reach the model gateway: each by its native
 * protocol, under the gateway's root for Pi. A request keeps its model's
 * own ID, which the gateway resolves; any other provider is refused there
 * (README: "gateway mode"). An Anthropic model sends its effort once, at
 * the top level: the gateway may serve it from a backend that takes one
 * effort per request and refuses Pi's per-message effort markers and inline
 * tool_addition blocks. */
const PROTOCOLS = {
  anthropic: {
    api: "anthropic-messages",
    path: "anthropic",
    compat: {
      sendSessionAffinityHeaders: true,
      supportsMidConvoEffort: false,
      supportsMidConvoToolChanges: false,
    },
  },
  openai: { api: "openai-responses", path: "openai/v1" },
};
/** Pi providers whose requests the gateway passes through as they are, each
 * under its own root (the build's descriptor names it): the provider's own
 * client, paths and model IDs, with the gateway's origin and credential in
 * place of the provider's. Kept in sync with `PASS_THROUGH` in `gateway.ts`. */
const PASS_THROUGH = new Set(["databricks"]);
/** A header name as the gateway compares it: ASCII lowercase, `_` as `-`. */
const fold = (name) => name.toLowerCase().replaceAll("_", "-");
/** Whether only Buzz may set `name` under the build's header profile: one
 * of its context headers, or a name under one of its reserved prefixes. */
const reserved = (profile, name) => {
  const folded = fold(name);
  return (
    Object.values(profile.headers).includes(folded) ||
    profile.reserved_prefixes.some((prefix) => folded.startsWith(prefix))
  );
};
/** Headers the gateway takes a session from ahead of, or as, the affinity
 * one, folded: any other value would attribute the request to another
 * session. */
const CORRELATION =
  /^(?:x-session-affinity|x-litellm-(?:session|trace)-id|agent-session-id|(?:x-)?session-id|x-.+-session-id)$/;
/** Caller options that carry a provider's own credential or headers: never
 * sent to the gateway's origin. */
const PROVIDER_ONLY = ["apiKey", "env", "headers"];
/** The gateway's own credential stands in for this placeholder. */
const GATEWAY_KEY = "buzz-gateway";
/** The provider a gateway request is sent with: never listed or chosen. */
const GATEWAY = "buzz-gateway";

const GATEWAY_AUTH = {
  apiKey: {
    name: "Model gateway",
    resolve: async () => ({
      auth: { apiKey: GATEWAY_KEY },
      source: "gateway",
    }),
  },
};

/** Sends a model of Pi's own providers to the gateway, with the gateway's
 * credential in place of the provider's. */
function gatewayCatalog() {
  const catalog = createModels();
  catalog.setProvider(
    createProvider({
      id: GATEWAY,
      name: "Model gateway",
      auth: GATEWAY_AUTH,
      models: [],
      api: {
        "anthropic-messages": anthropicMessagesApi(),
        "openai-responses": openAIResponsesApi(),
      },
    }),
  );
  return catalog;
}

/** A gateway-owned catalog for a pass-through provider: reuses the provider's
 * protocol adapters and stream wrappers, but replaces its auth resolver with
 * `GATEWAY_AUTH` so the provider cannot override `baseUrl` or inject workspace
 * credentials or headers. */
const passThroughCatalogs = new WeakMap();
function passThroughCatalog(target, providerId) {
  const provider = target.getProvider(providerId);
  if (!provider) return undefined;
  let catalog = passThroughCatalogs.get(provider);
  if (!catalog) {
    catalog = createModels();
    catalog.setProvider({ ...provider, auth: GATEWAY_AUTH });
    passThroughCatalogs.set(provider, catalog);
  }
  return catalog;
}

/** Per-request refusal hook for adapters that reject a custom `options.fetch`
 * (notably `google-generative-ai`, whose SDK calls `globalThis.fetch`). */
const refusalHook = new AsyncLocalStorage();
let refusalFetchInstalled = false;
function installRefusalFetch() {
  if (refusalFetchInstalled) return;
  refusalFetchInstalled = true;
  const upstream = globalThis.fetch;
  globalThis.fetch = async function gatewayRefusalFetch(input, init) {
    const active = refusalHook.getStore();
    const response = await upstream.call(this, input, init);
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : (input?.url ?? "");
    if (active && url.startsWith(active.root) && refused(response))
      await active.onRefused();
    return response;
  };
}

const unavailable = (model) =>
  new Error(
    `${model?.provider ?? "This provider"}/${model?.id ?? "this model"} isn't available through the model gateway. Choose an Anthropic, OpenAI or Databricks model in the agent's Identity tab.`,
  );

/** Whether the gateway takes `model`: one of Pi's built-in Anthropic or
 * OpenAI ones, or a pass-through provider's. */
export function gatewayTakes(model) {
  const protocol = PROTOCOLS[model?.provider];
  if (
    protocol ? model.api !== protocol.api : !PASS_THROUGH.has(model?.provider)
  )
    throw unavailable(model);
}

/** `model`, a pass-through provider's, as the gateway serves it under
 * `root`: the same model, its base's pathname under the gateway's root (any
 * query or fragment is dropped intentionally), with `headers` cleared so a
 * protocol adapter cannot re-inject provider headers after `composeGateway`. */
export function passThroughModel(model, root) {
  if (!PASS_THROUGH.has(model?.provider)) throw unavailable(model);
  if (!root)
    throw new Error(
      `This gateway does not serve ${model.provider} models (missing the pi-${model.provider} upstream). Choose an Anthropic or OpenAI model in the agent's Identity tab.`,
    );
  let pathname;
  try {
    pathname = new URL(model.baseUrl).pathname;
  } catch {
    throw new Error(
      `${model.provider}/${model.id} has no valid base URL for the model gateway.`,
    );
  }
  const { headers: _headers, ...rest } = model;
  return { ...rest, baseUrl: `${root}${pathname.replace(/\/+$/, "")}` };
}

/** `model`, one of Pi's built-in ones, as the gateway serves it under
 * `root`: its own ID, limits and protocol, at the gateway. */
export function gatewayModel(model, root) {
  const protocol = PROTOCOLS[model?.provider];
  if (!protocol || model.api !== protocol.api) throw unavailable(model);
  return {
    ...model,
    provider: GATEWAY,
    baseUrl: `${root}/${protocol.path}`,
    ...(protocol.compat
      ? { compat: { ...model.compat, ...protocol.compat } }
      : {}),
  };
}

/** A gateway response that drops the access a request was admitted with. */
const refused = (response) =>
  response.status === 401 || response.status === 403;

/** The final request headers: native ones, less any name the build's
 * header `profile` reserves to Buzz, with the run's own context and the
 * native session for affinity. A conflicting session would win over
 * affinity at the gateway: refused. */
export function composeGateway(profile, assembled, bundle, session) {
  if (typeof session !== "string" || !session)
    throw new Error("Gateway model request has no session");
  if (!profile) throw new Error("Gateway model request has no header profile");
  const names = Object.values(profile.headers);
  for (const name of Object.keys(bundle ?? {}))
    if (!names.includes(name))
      throw new Error(
        "A gateway bundle may only set the profile's context headers",
      );
  const headers = {};
  for (const [name, value] of Object.entries(assembled ?? {})) {
    if (reserved(profile, name)) continue;
    const folded = fold(name);
    if (CORRELATION.test(folded)) {
      if (value != null && value !== session)
        throw new Error(
          `Gateway model request has a conflicting ${folded} header`,
        );
      continue;
    }
    headers[name] = value;
  }
  return { ...headers, ...bundle, "x-session-affinity": session };
}

const REQUEST = Symbol("buzz.request");
/** The Buzz request a context's durable work serves, if it carries one. */
export const requestOf = (telemetry) => telemetry?.[REQUEST];
/** Telemetry that records nothing and carries only a Buzz request. Pi keeps
 * the carrier in each submission's and task's trace and gives every model
 * call its task's context, so a request's work, its compactions and retries,
 * queued or continued after a restart, carries that request. An input's
 * admission, whose parent is the root, takes its caller's request from its
 * first link only: a later one, as a steer's to its run, never replaces it. */
export function requestTelemetry(request) {
  const propagation = {
    inject: (telemetry) => {
      const carried = requestOf(telemetry);
      return carried === undefined ? undefined : { buzz: carried };
    },
    extract: (carrier) =>
      context(typeof carrier?.buzz === "string" ? carrier.buzz : undefined),
  };
  const context = (request, admission = false) => {
    let linked = false;
    return {
      get [REQUEST]() {
        return request;
      },
      propagation,
      startSpan: async (options, callback) =>
        callback(
          context(
            request,
            request === undefined && options.name === "pi.durable.submit",
          ),
        ),
      addLink(link) {
        if (admission && !linked) request = requestOf(link?.context);
        linked = true;
      },
      addEvent() {},
      setAttributes() {},
      setStatus() {},
    };
  };
  return context(request);
}

/** Pi's models, with each request whose Buzz request has a gateway
 * record sent through the gateway instead: the same model, by its own ID,
 * with its run's Buzz context, after any caller's header transform
 * (protection's review). Every other request runs on Pi's own provider, as
 * a turn the runner sent without the gateway does. `gatewayOf` reads a
 * request's record and admits it, at an eligibility revision, or answers
 * that it has none; it returns nothing at once for a request that surely
 * has none, which is then dispatched as it is, with nothing read before
 * it. A 401 or 403 for an admitted request is told to
 * `denied` with that revision before its client sees the response. A
 * gateway request's deferred and one-shot operations fail closed. */
export function routeModels(models, gatewayOf, denied) {
  const gateway = gatewayCatalog();
  /** Each request method, by the stream it is the result of. */
  const requests = {
    stream: "stream",
    complete: "stream",
    streamSimple: "streamSimple",
    completeSimple: "streamSimple",
  };
  const unsupported = new Set([
    "streamDeferred",
    "fetchDeferred",
    "cancelDeferred",
    "generateImages",
    "classify",
  ]);
  return new Proxy(models, {
    get(target, name) {
      const method = Reflect.get(target, name);
      if (unsupported.has(name))
        return (model, input, options = {}) => {
          const checking = gatewayOf(options ?? {});
          if (!checking) return method.call(target, model, input, options);
          const checked = checking.then((admitted) => {
            if (admitted)
              throw new Error(`Gateway mode does not support ${String(name)}`);
            return method.call(target, model, input, options);
          });
          return name === "streamDeferred"
            ? lazyStream(model, () => checked)
            : checked;
        };
      const stream = requests[name];
      if (!stream)
        return typeof method === "function" ? method.bind(target) : method;
      return (model, input, options = {}) => {
        const checking = gatewayOf(options);
        if (!checking) return method.call(target, model, input, options);
        /** The revision this call was admitted at. */
        let revision;
        const streamed = lazyStream(model, async () => {
          const admitted = await checking;
          if (!admitted)
            return Reflect.get(target, stream).call(
              target,
              model,
              input,
              options,
            );
          revision = admitted.revision;
          const caller = options.transformHeaders;
          const own = { ...options };
          for (const name of PROVIDER_ONLY) delete own[name];
          const routing = {
            ...own,
            transformHeaders: async (assembled) =>
              composeGateway(
                admitted.profile,
                caller ? await caller(assembled) : assembled,
                admitted.bundle,
                options.sessionId,
              ),
            // This call's own: the caller's fetch, else the global one as
            // the client would use it, with the response untouched.
            fetch: async (input, init) => {
              const response = await (options.fetch ?? globalThis.fetch)(
                input,
                init,
              );
              if (refused(response)) await denied(revision);
              return response;
            },
          };
          // A pass-through provider's own protocol adapters send it, using a
          // gateway-owned auth resolver so the provider's own credentials and
          // baseUrl never apply. pi-ai's Google adapter rejects a custom
          // `options.fetch` and calls `globalThis.fetch`, so refusal detection
          // rides on `refusalHook` for that protocol.
          if (PASS_THROUGH.has(model?.provider)) {
            const root = admitted.passThrough?.[model.provider];
            const routedModel = passThroughModel(model, root);
            const catalog = passThroughCatalog(target, model.provider);
            if (!catalog) throw unavailable(model);
            if (routedModel.api === "google-generative-ai") {
              installRefusalFetch();
              const { fetch: _fetch, ...unfetched } = routing;
              return refusalHook.run(
                { root, onRefused: () => denied(revision) },
                () => catalog[stream](routedModel, input, unfetched),
              );
            }
            return catalog[stream](routedModel, input, routing);
          }
          return gateway[stream](
            gatewayModel(model, admitted.root),
            input,
            routing,
          );
        });
        return stream === name ? streamed : streamed.result();
      };
    },
  });
}

/** Hold all native tool output until reviewed, including streaming progress,
 * diagnostics and thrown errors. Wrapping execute also covers safe replay. */
export function protectTool(tool, inspect, preceding = async () => []) {
  return {
    ...tool,
    async execute(original, api, signalled) {
      const args = structuredClone(original);
      const session = String(api.conversationId);
      const signal = signalled.abortSignal;
      const conversation = structuredClone(await preceding(api, signalled));
      await inspect(
        {
          kind: "tool",
          session,
          content: { title: tool.name, arguments: args, conversation },
          ...(typeof args.command === "string"
            ? { command: args.command }
            : {}),
        },
        signal,
      );
      const decoder = new TextDecoder();
      let text = "",
        bytes = 0,
        details;
      const diagnostics = [];
      const bound = (value) => {
        bytes += Buffer.byteLength(
          typeof value === "string" ? value : JSON.stringify(value),
        );
        if (bytes > 256 * 1024)
          throw new Error("Protected Pi tool output exceeds the review limit");
      };
      let result;
      try {
        result = await tool.execute(
          args,
          {
            ...api,
            outputWindow: undefined,
            output(chunk, skipped) {
              if (skipped)
                throw new Error("Protected Pi cannot review omitted output");
              const value =
                typeof chunk === "string"
                  ? decoder.decode() + chunk
                  : decoder.decode(chunk, { stream: true });
              bound(value);
              text += value;
            },
            retainedOutput: () => ({ text, truncated: false }),
            diagnostic(value) {
              const copy = structuredClone(value);
              bound(copy);
              diagnostics.push(copy);
            },
            async details(value) {
              const copy = structuredClone(value);
              bound(copy);
              details = copy;
            },
          },
          signalled,
        );
        text += decoder.decode();
        result = {
          ...result,
          output: result.output ?? (text ? [{ type: "text", text }] : []),
          diagnostics: [...diagnostics, ...(result.diagnostics ?? [])],
          ...(result.details !== undefined
            ? { details: result.details }
            : details !== undefined
              ? { details }
              : {}),
        };
      } catch (error) {
        if (signal?.aborted)
          throw new Error("Protected Pi action was cancelled");
        result = {
          isError: true,
          output: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        };
      }
      result = structuredClone(result);
      await inspect({ kind: "tool-result", session, content: result }, signal);
      signal?.throwIfAborted();
      return result;
    },
  };
}

const context = BACKGROUND_CONTEXT;
/** Stores a document whole after this many changes, so reading it replays
 * a bounded number of them, as Pi's own Code Mode documents do. */
const checkpointWhen = (_value, _ops, { deltasSinceBase }) =>
  deltasSinceBase >= 64;
/** Each Buzz conversation key's Pi conversation, the tools' default
 * destination for it, and the newest message it has been shown. */
const Places = defineDoc({
  kind: "buzz.places",
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen,
});
/** A request's reply destination is stored independently
 * of the conversation's tool defaults. Recorded before submission for recovery. */
const Replies = defineDoc({
  kind: "buzz.replies",
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen,
});
/** How a request ran, by its request id, for its conversation's transcript:
 * a wake the runner sent without the gateway, which no request row notes.
 * Display only, never model context; recorded before submission, with its
 * prompt's entry once a transcript first finds it placed. */
const Notices = defineDoc({
  kind: "buzz.notices",
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen,
});
/** The entry a noted turn that failed before Pi placed its prompt leaves in
 * its conversation: the notice and that failure. Pi shows a model nothing of
 * an entry of only a kind and data. */
const NOTICE_ENTRY = "buzz.notice";
/** gateway mode: each conversation key's session binding; each key's reset
 * intent, until its next binding replaces it; and each request's Buzz
 * context, recorded before it is submitted, so its work dispatches with it,
 * also continued after a restart. */
const GatewayRuns = defineDoc({
  kind: "buzz.gateway",
  version: 1,
  scope: "session",
  initial: () => ({ places: {}, resets: {}, requests: {} }),
  checkpointWhen,
});
/** Why a run Pi cut off is unanswered, in words: Pi's detail is technical. */
const CUT_OFF = {
  restart_limit:
    "Pi stopped this turn because it crashed partway through it several times in a row.",
  interrupted:
    "Pi stopped this turn because it was cut off while the model was answering, and it had no retries left.",
};
/** A turn an Interrupt withdrew while it waited for a run in the other mode. */
const WITHDRAWN = Symbol("withdrawn");
/** The diagnostic codes of the results Pi writes itself, for a tool call
 * that did not run, or did not finish because Pi stopped it. */
const UNRUN = new Set([
  "tool_unavailable",
  "invalid_arguments",
  "blocked",
  "interrupted",
  "restart_limit",
  "aborted",
  "abandoned",
]);
/** Messages that arrive while Pi works join its run at the next boundary. */
const SETTINGS = { steeringMode: "all" };
/** An agent's compaction at `tokens`, for every model `models` lists, so a
 * run resumed on any of them has it: a compaction starts in the background
 * there, or as early as Pi's own would. */
export class Compaction {
  tokens;
  overrides;
  constructor(models) {
    this.models = models;
  }
  /** Compacts at `tokens`, or Pi's default when unset. */
  use(tokens) {
    if (tokens === this.tokens) return;
    this.tokens = tokens;
    this.overrides = undefined;
  }
  /** Pi's settings, read at each use. */
  settings() {
    const { tokens } = this;
    if (!tokens) return SETTINGS;
    const { reserveTokens, backgroundTokens } = DEFAULT_COMPACTION_POLICY;
    this.overrides ??= Object.fromEntries(
      this.models()
        .filter(({ contextWindow }) => contextWindow > 0)
        .map(({ provider, id, contextWindow }) => [
          `${provider}/${id}`,
          {
            backgroundTokens: Math.max(
              backgroundTokens,
              contextWindow - reserveTokens - tokens,
            ),
          },
        ]),
    );
    return { ...SETTINGS, compaction: { modelOverrides: this.overrides } };
  }
}
/** Pi's own default thinking level, for a model that thinks. */
const THINKING = "medium";
/** A lock left by a host that was killed is taken over after this long. */
const STALE_MS = 30_000;
const TEST_TIMEOUT_MS = 30_000;
/** How long a sign-in has, for one that waits on a browser or a code. */
const SIGN_IN_MS = 10 * 60_000;
/** How long a turn waits by default for a run in the other mode to show
 * progress before it fails. */
const PARK_MS = 15 * 60_000;
/** How often a turn waiting only for the other mode's tasks reads them
 * again: Pi offers no wait for a task's end. */
const TASK_POLL_MS = 1_000;
/** How long a gateway refusal waits for the plugin to take it. */
const DENY_MS = 5_000;
/** Entries a transcript reads at a time. */
const PAGE = 200;
/** How far back, in pages of entries, a Buzz tool call looks for the
 * answer that asked for it, whose usage is the conversation's context size. */
const SIZE_PAGE = 32;
const SIZE_PAGES = 4;
/** MCP tools are `mcp__<server>__<tool>`, as in Claude Code. */
const MCP_PREFIX = "mcp__";
/** The longest tool name model providers take. */
const TOOL_NAME_MAX = 64;
/** How long one server has to start and list its tools. */
const MCP_CONNECT_MS = 10_000;
/** How long closing every server has when the host stops, which is killed
 * soon after. */
const MCP_CLOSE_MS = 1_000;
/** No call limit of the client's own: a call ends when its turn does, as in
 * the other harnesses. The client takes a timer's largest delay. */
const MCP_CALL_MS = 2_147_483_647;

/** A Pi tool name for `tool` of `server`: as it is when providers take it,
 * otherwise shortened and made unique with a hash of the real name. */
export function mcpToolName(server, tool, taken) {
  const real = `${MCP_PREFIX}${server}__${tool}`;
  let name = real;
  if (
    !/^[A-Za-z0-9_-]+$/.test(real) ||
    real.length > TOOL_NAME_MAX ||
    taken.has(real)
  ) {
    const hash = createHash("sha256").update(real).digest("hex").slice(0, 8);
    name = `${real.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, TOOL_NAME_MAX - 9)}_${hash}`;
  }
  if (taken.has(name)) return undefined;
  taken.add(name);
  return name;
}

/** The environment a local server starts with: the one the agent launched
 * with, which this host has, without any MCP server's values, then its own.
 * The client's default would pass only a few names. */
export function mcpEnv(env, own) {
  const base = Object.fromEntries(
    Object.entries(env).filter(
      ([name, value]) => value !== undefined && !name.startsWith("BUZZMCP_"),
    ),
  );
  return { ...base, ...own };
}

/** Connects to `server` and lists its tools, within one limit for both,
 * since a list can take several pages. Its error output is dropped, so it
 * never shows in the reason Pi stopped. */
async function connectMcp(server, cwd) {
  const { Client, StreamableHTTPClientTransport } = await import(
    "@modelcontextprotocol/client"
  );
  const transport =
    server.transport === "stdio"
      ? new (
          await import("@modelcontextprotocol/client/stdio")
        ).StdioClientTransport({
          command: server.command,
          args: [...server.args],
          env: mcpEnv(process.env, server.env),
          ...(cwd && { cwd: cwd.replace(/^~(?=$|[\\/])/, homedir()) }),
          stderr: "ignore",
        })
      : new StreamableHTTPClientTransport(new URL(server.url), {
          requestInit: { headers: { ...server.headers } },
        });
  // Legacy pinned: a future default could start a local server twice.
  const client = new Client(
    { name: "buzz-pi", version: "1" },
    { versionNegotiation: { mode: "legacy" } },
  );
  const limit = {
    signal: AbortSignal.timeout(MCP_CONNECT_MS),
    timeout: MCP_CONNECT_MS,
  };
  try {
    await client.connect(transport, limit);
    const tools = [];
    let cursor;
    do {
      const page = await client.listTools(
        cursor ? { cursor } : undefined,
        limit,
      );
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return { client, tools };
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

/** Closes every client at once, for at most `ms`. */
export async function closeMcp(clients, ms) {
  let timer;
  await Promise.race([
    Promise.allSettled(clients.map((client) => client.close())),
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Why `server` failed to start, without any of its env var or header
 * values, which a message can carry, on one line and short. */
export function mcpReason(server, error) {
  let text = String(
    error?.cause?.message ||
      error?.cause?.code ||
      error?.message ||
      error?.name ||
      "Error",
  );
  const values = Object.values(
    (server.transport === "stdio" ? server.env : server.headers) ?? {},
  ).sort((a, b) => b.length - a.length);
  for (const value of values)
    if (value.length >= 4) text = text.split(value).join("[redacted]");
  text = text.replace(/\s+/g, " ").trim() || "Error";
  return text.length > 160 ? `${text.slice(0, 159)}…` : text;
}

/** The `mcp` extension for the agent's servers: each tool of each one that
 * started, found with `tool_search`. A server that fails to start is left
 * out, and `failed` says why, as a section says to the agent. One that
 * stops later fails its calls; nothing starts it again until its list
 * changes. */
export async function mcpExtension(servers, cwd, connect = connectMcp) {
  const results = await Promise.allSettled(servers.map((s) => connect(s, cwd)));
  const taken = new Set();
  const clients = [];
  const tools = [];
  const failed = {};
  results.forEach((result, at) => {
    const server = servers[at];
    if (result.status === "rejected") {
      failed[server.name] = mcpReason(server, result.reason);
      return;
    }
    const { client, tools: listed } = result.value;
    clients.push(client);
    let stopped = false;
    client.onclose = () => {
      stopped = true;
    };
    for (const tool of listed) {
      const name = mcpToolName(server.name, tool.name, taken);
      if (!name) continue;
      tools.push(
        defineTool({
          name,
          description: tool.description ?? "",
          parameters: tool.inputSchema?.type
            ? tool.inputSchema
            : { type: "object", ...tool.inputSchema },
          deferred: true,
          async execute(args, _api, signalled) {
            if (stopped)
              throw new Error(`The MCP server ${server.name} stopped`);
            const result = await client.callTool(
              { name: tool.name, arguments: args ?? {} },
              { signal: signalled.abortSignal, timeout: MCP_CALL_MS },
            );
            const output = (result.content ?? []).map((part) =>
              part.type === "image" || part.type === "text"
                ? part
                : { type: "text", text: JSON.stringify(part) },
            );
            if (!output.length && result.structuredContent !== undefined)
              output.push({
                type: "text",
                text: JSON.stringify(result.structuredContent),
              });
            return { output, ...(result.isError ? { isError: true } : {}) };
          },
        }),
      );
    }
  });
  const skipped = Object.entries(failed).map(([n, why]) => `${n} (${why})`);
  const text = `MCP server tools are named \`${MCP_PREFIX}<server>__<tool>\`; find them with \`tool_search\`.${
    skipped.length
      ? ` These MCP servers failed to start, so their tools are unavailable: ${skipped.join(", ")}. Tell the person if they need them.`
      : ""
  }`;
  return {
    clients,
    failed,
    extension: defineExtension({
      name: "mcp",
      sections: [section("mcp-servers", () => text)],
      tools,
    }),
  };
}

/** Buzz tools are `buzz_<name>`, apart from Pi's own `read` and `edit`. */
const PREFIX = "buzz_";
/** The prompt section of the agent's `core` memory. */
const CORE = "core-memory";
const TOOL_NAMES = `The Buzz tools are named \`${PREFIX}<name>\`: where your instructions name a Buzz tool such as \`send\` or \`read\`, call \`${PREFIX}send\` or \`${PREFIX}read\`. The unprefixed \`read\`, \`write\`, \`edit\` and \`bash\` work on files in the workspace.`;

/** A membership key: an agent's pubkey, alone or with its community's
 * percent-encoded host. Mirrors `AGENT_KEY` in features/agents/membership.ts,
 * which this file cannot import. The characters are safe in a file name. */
const AGENT_KEY = /^[0-9a-f]{64}(?:@[A-Za-z0-9._~%-]{1,512})?$/;

/** Pi's folder, shared with the `pi` command: its keys and settings. */
const piDir = () => {
  const dir = process.env.PI_CODING_AGENT_DIR;
  return dir
    ? dir.replace(/^~(?=$|[\\/])/, homedir())
    : join(homedir(), ".pi", "agent");
};

/** Pi's `auth.json`, read and written as the `pi` command does, under the
 * same lock, so keys saved in either work in both. */
export class AuthFile {
  constructor(path) {
    this.path = path;
  }
  async load() {
    let text;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return {};
      throw error;
    }
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error(`${this.path} is not a JSON object`);
    return parsed;
  }
  /** Every entry, read under the lock: `pi` rewrites the file in place. */
  all() {
    return this.locked((all) => all, false);
  }
  async read(id) {
    const credential = (await this.all())[id];
    return credential?.type === "api_key" && credential.key
      ? { ...credential, key: this.resolve(credential.key) }
      : credential;
  }
  async list() {
    return Object.entries(await this.all()).map(([providerId, value]) => ({
      providerId,
      type: value.type,
    }));
  }
  /** As pi-ai's stores do: a change that returns nothing, such as a refresh
   * another process already made, leaves the entry. A sign-in cancelled while
   * it waited for the lock changes nothing. */
  modify(id, change, options) {
    return this.locked(async (all) => {
      options?.signal?.throwIfAborted();
      const next = await change(all[id]);
      if (next !== undefined) all[id] = next;
      return all[id];
    });
  }
  async delete(id) {
    await this.locked((all) => {
      delete all[id];
    });
  }
  /** A key `pi` gets some other way is not used here: a `!command` key would
   * hold every agent the one host serves while it runs, and a `$NAME` or
   * `${NAME}` key reads an environment the desktop app often doesn't have. */
  resolve(key) {
    if (/^(?:!|\$(?:\{\w+\}|\w+)$)/.test(key))
      throw new Error(
        "Buzz doesn't use `!command` or `$NAME` keys from Pi's auth.json. Enter the key in Buzz's Provider and model dialog instead.",
      );
    return key;
  }
  async locked(change, save = true) {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    await writeFile(this.path, "{}", { flag: "wx", mode: 0o600 }).catch(
      (error) => {
        if (error.code !== "EEXIST") throw error;
      },
    );
    const release = await lockfile.lock(this.path, {
      realpath: false,
      stale: STALE_MS,
      retries: { retries: 30, minTimeout: 20, maxTimeout: 2_000 },
    });
    try {
      const all = await this.load();
      const result = await change(all);
      if (save)
        await writeFile(this.path, `${JSON.stringify(all, null, 2)}\n`, {
          mode: 0o600,
        });
      return result;
    } finally {
      await release();
    }
  }
}

/** Discover a signed-in workspace's queryable endpoints. Keep the complete
 * protocol catalog for saved agents and for gateway runs without a workspace
 * login. A successful empty list is authoritative. */
async function workspaceModels(models, catalog) {
  const signal = AbortSignal.timeout(10_000);
  const resolved = await models.getAuth("databricks", { signal });
  if (!resolved) return catalog;
  const { baseUrl, headers } = resolved.auth;
  const url = new URL("/api/2.0/serving-endpoints", baseUrl);
  const available = new Map();
  const pages = new Set();
  while (true) {
    const response = await fetch(url, { headers, signal, redirect: "error" });
    if (!response.ok)
      throw new Error(`Databricks model list failed (HTTP ${response.status})`);
    const { endpoints = [], next_page_token: next } = await response.json();
    for (const endpoint of endpoints) {
      if (
        endpoint.endpoint_type === "FOUNDATION_MODEL_API" &&
        endpoint.state?.ready === "READY" &&
        ["CAN_QUERY", "CAN_MANAGE"].includes(endpoint.permission_level) &&
        endpoint.task === "llm/v1/chat" &&
        endpoint.capabilities?.function_calling !== false
      )
        available.set(endpoint.name, endpoint);
    }
    if (!next) break;
    if (pages.has(next)) throw new Error("Databricks repeated a model page");
    pages.add(next);
    url.searchParams.set("page_token", next);
  }
  return catalog.filter((model) => {
    const endpoint = available.get(model.id);
    if (!endpoint) return false;
    const foundation = endpoint.config?.served_entities?.find(
      (entity) => entity.foundation_model,
    )?.foundation_model;
    const apis = foundation?.api_types;
    if (!apis?.length) return true;
    return apis.includes(
      model.api === "anthropic-messages"
        ? "anthropic/v1/messages"
        : "openai/v1/responses",
    );
  });
}

/** The Databricks CLI's OAuth app, which returns to any loopback port. */
const DATABRICKS_CLI = "databricks-cli";
/** How long a Databricks sign-in waits for the browser. */
const BROWSER_MS = 5 * 60_000;

/** A sign-in from a Databricks workspace's token endpoint. It keeps the
 * OAuth app's client ID, which a refresh must send again. */
async function databricksToken(host, client, body, signal, refresh) {
  const response = await fetch(`${host}/oidc/v1/token`, {
    method: "POST",
    body: new URLSearchParams({ client_id: client, ...body }),
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(TEST_TIMEOUT_MS)]),
  });
  if (!response.ok)
    throw new Error(
      `Databricks sign-in failed (HTTP ${response.status}). Sign in to Databricks again.`,
    );
  const token = await response.json().catch(() => undefined);
  const access = token?.access_token,
    kept = token?.refresh_token ?? refresh,
    life = token?.expires_in;
  if (
    typeof access !== "string" ||
    !access ||
    typeof kept !== "string" ||
    !kept ||
    !(Number.isFinite(life) && life > 0)
  )
    throw new Error(
      "Databricks sent an unusable sign-in. Sign in to Databricks again.",
    );
  return {
    type: "oauth",
    host,
    client,
    access,
    refresh: kept,
    expires: Date.now() + life * 1000,
  };
}

/** Signs in in the browser, with PKCE, as the Databricks CLI does: with its
 * app, or with one the account registered and the redirect URL it gave. */
async function databricksLogin({ prompt, notify, signal }) {
  const workspace = URL.parse(
    (
      await prompt({
        type: "text",
        message: "Databricks workspace URL",
        placeholder: "https://example.cloud.databricks.com",
      })
    ).trim(),
  );
  if (
    workspace?.protocol !== "https:" ||
    workspace.username ||
    workspace.password
  )
    throw new Error(
      "A Databricks workspace URL starts with https://, such as https://example.cloud.databricks.com",
    );
  const host = workspace.origin;
  const client =
    (
      await prompt({
        type: "text",
        message:
          "Client ID of your account's OAuth app for Pi. Leave it blank to use the Databricks CLI's.",
        placeholder: DATABRICKS_CLI,
      })
    ).trim() || DATABRICKS_CLI;
  // A registered app returns only to the redirect URL it lists, exactly.
  const given =
    client === DATABRICKS_CLI
      ? undefined
      : (
          await prompt({
            type: "text",
            message: "That app's redirect URL",
            placeholder: "http://localhost:8020",
          })
        ).trim();
  const port = given && URL.parse(given);
  if (
    port !== undefined &&
    (port?.protocol !== "http:" ||
      !["localhost", "127.0.0.1"].includes(port.hostname) ||
      !port.port)
  )
    throw new Error(
      "The redirect URL must be http://localhost with a port, as the app lists it",
    );
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const waiting = AbortSignal.any([signal, AbortSignal.timeout(BROWSER_MS)]);
  const server = createServer();
  let redirect;
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      if (waiting.aborted) return reject(waiting.reason);
      waiting.addEventListener("abort", () => reject(waiting.reason), {
        once: true,
      });
      server.once("error", reject);
      server.on("request", (request, response) => {
        const query = URL.parse(
          request.url ?? "",
          "http://localhost",
        )?.searchParams;
        if (query?.get("state") !== state)
          return void response.writeHead(404, { Connection: "close" }).end();
        const code = query.get("code");
        response.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          Connection: "close",
        });
        response.end(
          code
            ? "Databricks sent a sign-in code. Go back to Buzz to finish."
            : "Databricks sign-in failed.",
        );
        if (code) resolve(code);
        else
          reject(
            new Error(
              `Databricks sign-in failed: ${query.get("error_description") ?? query.get("error")}`,
            ),
          );
      });
      server.listen(Number(port?.port ?? 0), "127.0.0.1", () => {
        redirect = given ?? `http://localhost:${server.address().port}`;
        const query = new URLSearchParams({
          response_type: "code",
          client_id: client,
          redirect_uri: redirect,
          scope: "all-apis offline_access",
          state,
          code_challenge: createHash("sha256")
            .update(verifier)
            .digest("base64url"),
          code_challenge_method: "S256",
        });
        notify({ type: "auth_url", url: `${host}/oidc/v1/authorize?${query}` });
      });
    });
  } finally {
    // The browser's open connections too, so a retry can listen at once.
    server.close();
    server.closeAllConnections();
  }
  return databricksToken(
    host,
    client,
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirect,
      code_verifier: verifier,
    },
    signal,
  );
}

/** Each Databricks protocol's path under the workspace. */
const DATABRICKS_PATHS = {
  "anthropic-messages": "/ai-gateway/anthropic",
  "openai-responses": "/ai-gateway/codex/v1",
};
/** `api` with `options` as it sends them, at its path under the workspace
 * its sign-in names. A model the gateway passes through already has its path
 * under the gateway's root. */
const under = (api, path, options = (given) => given) => {
  const at = (model) => {
    const base = model.baseUrl.replace(/\/+$/, "");
    return { ...model, baseUrl: base.endsWith(path) ? base : base + path };
  };
  return {
    stream: (model, context, given) =>
      api.stream(at(model), context, options(given)),
    streamSimple: (model, context, given) =>
      api.streamSimple(at(model), context, options(given)),
  };
};
/** Databricks refuses the `store` that Pi's Responses requests send. */
const withoutStore = (options) => ({
  ...options,
  onPayload: async (payload, model) => {
    const next = (await options?.onPayload?.(payload, model)) ?? payload;
    delete next.store;
    return next;
  },
});

/** Pi's Claude and GPT models through a Databricks workspace's AI Gateway,
 * signed in with the browser. */
export function databricksProvider() {
  const models = (provider, compat) =>
    getBuiltinModels(provider)
      .filter(
        (model) =>
          Object.hasOwn(DATABRICKS_PATHS, model.api) &&
          (provider === "anthropic"
            ? model.id.startsWith("claude-")
            : model.id.startsWith("gpt-")),
      )
      .map((model) => ({
        ...model,
        id: `databricks-${model.id.replaceAll(".", "-")}`,
        provider: "databricks",
        // The sign-in's workspace replaces this origin.
        baseUrl: `https://workspace.invalid${DATABRICKS_PATHS[model.api]}`,
        ...(compat && { compat: { ...model.compat, ...compat } }),
      }));
  return createProvider({
    id: "databricks",
    name: "Databricks",
    baseUrl: "",
    auth: {
      oauth: {
        name: "Databricks",
        login: databricksLogin,
        refresh: (old, signal) =>
          databricksToken(
            old.host,
            old.client ?? DATABRICKS_CLI,
            { grant_type: "refresh_token", refresh_token: old.refresh },
            signal,
            old.refresh,
          ),
        toAuth: async ({ host, access }) => ({
          baseUrl: host,
          headers: { Authorization: `Bearer ${access}` },
        }),
      },
    },
    models: [
      // Its Claude endpoint takes no eager tool input streaming, one effort a
      // request, no inline tool additions (#4415) and no model fallbacks.
      ...models("anthropic", {
        supportsEagerToolInputStreaming: false,
        supportsMidConvoEffort: false,
        supportsMidConvoToolChanges: false,
        allowedFallbackModels: [],
      }),
      ...models("openai"),
    ],
    api: {
      "anthropic-messages": under(
        anthropicMessagesApi(),
        DATABRICKS_PATHS["anthropic-messages"],
      ),
      "openai-responses": under(
        openAIResponsesApi(),
        DATABRICKS_PATHS["openai-responses"],
        withoutStore,
      ),
    },
  });
}

/** This computer's ID for a sign-in that needs one, such as ChatGPT's: the
 * one Pi's settings keep for the `pi` command, made on first use as it does,
 * under the same lock. */
function deviceId(dir) {
  const path = join(dir, "settings.json");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(path, "{}", { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const release = lockfile.lockSync(path, { realpath: false });
  try {
    const settings = JSON.parse(
      readFileSync(path, "utf8").replace(/^\uFEFF/, "") || "{}",
    );
    if (typeof settings.deviceId !== "string" || !settings.deviceId) {
      settings.deviceId = randomUUID();
      writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
    }
    return settings.deviceId;
  } finally {
    release();
  }
}

/** Why a provider that neither Pi nor a Pi package Buzz loaded has can't
 * run, with each package that didn't load. */
const unknownProvider = (id, errors) =>
  [
    `${id} isn't one of Pi's built-in providers, and no Pi package Buzz loaded adds it.`,
    ...errors.map(
      ({ source, error }) =>
        `Pi could not load the package ${source}: ${error.replace(/\.?$/, ".")}`,
    ),
    "Buzz loads the packages in Pi's settings when it starts. Choose another provider in the agent's Identity tab.",
  ].join(" ");

/** The default provider, model and thinking level in Pi's settings. */
async function piDefaults(dir) {
  try {
    const settings = JSON.parse(
      await readFile(join(dir, "settings.json"), "utf8"),
    );
    const text = (value) =>
      typeof value === "string" && value ? value : undefined;
    return {
      provider: text(settings.defaultProvider),
      model: text(settings.defaultModel),
      thinking: text(settings.defaultThinkingLevel),
    };
  } catch {
    return {};
  }
}

/** How long a package has to load before it's left out, so one that hangs
 * doesn't keep every Pi agent from starting. */
const PACKAGE_MS = 30_000;

/** The Pi packages in Pi's settings that have parts for Pi durable: a
 * package lists them as `"pi": { "durable": ["./durable.ts"] }` in its
 * package.json, which the `pi` command ignores. Each one's default export
 * returns the `extensions` every agent runs with and the `providers` added
 * to Pi's. A package that fails is left out, and said why. A package loads
 * from a local folder, or, for an `npm:` source, from where `pi install` put
 * it; Buzz installs nothing. Each folder loads once, however many sources
 * name it. */
export async function loadPackages(dir, limit = PACKAGE_MS) {
  const loaded = { extensions: [], providers: [], errors: [] };
  let settings;
  try {
    // As Pi does, with the BOM an editor may save.
    settings = JSON.parse(
      (await readFile(join(dir, "settings.json"), "utf8")).replace(
        /^\uFEFF/,
        "",
      ),
    );
  } catch {
    return loaded;
  }
  const sources = Array.isArray(settings?.packages) ? settings.packages : [];
  if (sources.length) hookPackages();
  // The extensions are checked against what every agent installs, so one
  // that can't install is left out instead of stopping every agent opening.
  // Buzz's own goes in last, under `buzz`.
  const registry = createRegistry();
  registry.install(CodingTools);
  registry.install(createToolSearchExtension());
  const seen = new Set();
  for (const item of sources) {
    const source = typeof item === "string" ? item : item?.source;
    const installed = [];
    try {
      if (typeof source !== "string" || /^(?:git|https?|ssh):/.test(source))
        throw new Error(
          "Buzz loads only Pi packages in a local folder or installed with `pi install npm:…`",
        );
      const root = source.startsWith("npm:")
        ? npmPackageRoot(dir, source)
        : resolvePath(dir, source.replace(/^~(?=$|[\\/])/, homedir()));
      // `pi` loads a folder once, so a package listed both by its `npm:`
      // source and by its folder's path is one package here too.
      const real = existsSync(root) ? realpathSync(root) : root;
      if (seen.has(real)) continue;
      seen.add(real);
      // A timer the host waits for: a setup that never settles may hold
      // nothing else that keeps Node running.
      let timer;
      const { extensions, providers } = await Promise.race([
        loadPackage(root),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`It took over ${limit / 1000} seconds`)),
            limit,
          );
        }),
      ]).finally(() => clearTimeout(timer));
      const adapted = [];
      for (const extension of extensions) {
        if (typeof extension?.name !== "string")
          throw new Error("An extension it returns has no name");
        if (
          extension.name === "buzz" ||
          extension.name === "mcp" ||
          registry.snapshot().extension(extension.name)
        )
          throw new Error(`Another extension is named ${extension.name}`);
        for (const wrap of extension.wraps ?? [])
          if (wrap?.kind !== "tool" && wrap?.kind !== "section")
            throw new Error(
              `Extension ${extension.name} has a wrap without kind ("tool" or "section"); update it for Pi 1.6 (use wrapTool() or wrapSection())`,
            );
        const checked = compatExtension(extension);
        registry.install(checked);
        installed.push(checked);
        adapted.push(checked);
      }
      if (!providers.every(isProvider))
        throw new Error(
          "A provider it returns needs an id, name, auth and getModels",
        );
      // The host never refreshes models, so a provider whose models come
      // only from `fetchModels` would be missing from the list unexplained.
      const empty = providers.find((provider) => !provider.getModels().length);
      if (empty)
        throw new Error(
          `Provider ${empty.id} lists no models, and Buzz doesn't fetch a provider's models`,
        );
      loaded.extensions.push(...adapted);
      loaded.providers.push(...providers);
    } catch (error) {
      for (const extension of installed) registry.uninstall(extension);
      loaded.errors.push({
        source: String(source),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return loaded;
}

/** Adapts legacy Pi 1.5 untagged `beforeCompact` and `onYield` hook results to
 * Pi 1.6's tagged shapes with a warning, so an outdated extension's veto or
 * continuation is not silently ignored. */
function compatExtension(extension) {
  if (!extension.hooks?.length) return extension;
  let changed = false;
  const hooks = extension.hooks.map((registration) => {
    const handlers = registration?.handlers;
    if (!handlers || typeof handlers !== "object") return registration;
    const { beforeCompact, onYield } = handlers;
    if (typeof beforeCompact !== "function" && typeof onYield !== "function")
      return registration;
    changed = true;
    const wrapped = Object.create(
      Object.getPrototypeOf(handlers),
      Object.getOwnPropertyDescriptors(handlers),
    );
    if (typeof beforeCompact === "function") {
      let warned = false;
      wrapped.beforeCompact = async function (...args) {
        const result = await beforeCompact.apply(this, args);
        if (!result || typeof result !== "object" || "kind" in result)
          return result;
        if (!warned) {
          warned = true;
          console.error(
            `Pi extension ${extension.name} returned an untagged beforeCompact result; update it for Pi 1.6 ({ kind: "decline" } or { kind: "summary", summary })`,
          );
        }
        if (result.decline === true) return { kind: "decline" };
        if (typeof result.summary === "string")
          return { kind: "summary", summary: result.summary };
        return result;
      };
    }
    if (typeof onYield === "function") {
      let warned = false;
      wrapped.onYield = async function (...args) {
        const result = await onYield.apply(this, args);
        if (!result || typeof result !== "object" || "kind" in result)
          return result;
        if (!warned) {
          warned = true;
          console.error(
            `Pi extension ${extension.name} returned an untagged onYield result; update it for Pi 1.6 ({ kind: "continue", continue } or { kind: "tasks", tasks })`,
          );
        }
        if ("continue" in result)
          return { kind: "continue", continue: result.continue };
        if (Array.isArray(result.tasks))
          return { kind: "tasks", tasks: result.tasks };
        return result;
      };
    }
    return { ...registration, handlers: wrapped };
  });
  return changed ? { ...extension, hooks } : extension;
}

/** An npm package name, optionally scoped, without empty or dot-prefixed parts. */
const NPM_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;

/** The folder `pi install npm:<name>[@version]` installs a package in for
 * Pi's settings folder `dir`, as `pi` resolves it. It throws when there's
 * nothing there: Buzz runs no npm. */
function npmPackageRoot(dir, source) {
  const spec = source.slice("npm:".length).trim();
  const name = spec.match(/^(@?[^@]+(?:\/[^@]+)?)(?:@.+)?$/)?.[1] ?? spec;
  if (!NPM_NAME.test(name))
    throw new Error(`${source} doesn't name an npm package`);
  const root = join(dir, "npm", "node_modules", ...name.split("/"));
  if (!existsSync(join(root, "package.json")))
    throw new Error(
      `It isn't installed. Run \`pi install ${source}\`, then restart Buzz`,
    );
  return root;
}

/** Whether a provider has what listing Pi's providers reads, which one made
 * without pi-ai's `createProvider` may lack: without it, the list fails for
 * every agent. */
const isProvider = (provider) =>
  typeof provider?.id === "string" &&
  typeof provider.name === "string" &&
  Boolean(provider.auth?.apiKey || provider.auth?.oauth) &&
  typeof provider.getModels === "function";

/** What the package in a folder adds, from each of its durable entries. */
async function loadPackage(root) {
  const manifest = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  );
  const entries = manifest.pi?.durable ?? [];
  if (!Array.isArray(entries))
    throw new Error('"pi.durable" in its package.json must list files');
  const made = { extensions: [], providers: [] };
  for (const entry of entries) {
    const { default: setup } = await import(
      pathToFileURL(resolvePath(root, entry)).href
    );
    const { extensions = [], providers = [] } = (await setup()) ?? {};
    made.extensions.push(...extensions);
    made.providers.push(...providers);
  }
  return made;
}

/** Packages get Pi's own packages from the host, so what they define is
 * what the host runs, and may be TypeScript, also under `node_modules`,
 * where Node doesn't strip types itself. */
let hooked = false;
function hookPackages() {
  if (hooked) return;
  hooked = true;
  const here = import.meta.url;
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith("@earendil-works/"))
        try {
          return next(specifier, { ...context, parentURL: here });
        } catch {}
      return next(specifier, context);
    },
    load(url, context, next) {
      if (!/^file:.*\/node_modules\/.*\.m?ts$/.test(url))
        return next(url, context);
      return {
        format: "module",
        source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8")),
        shortCircuit: true,
      };
    },
  });
}

/** A message as a transcript and usage show it: no image data or
 * signatures. */
const slim = (message) =>
  Array.isArray(message.content)
    ? {
        ...message,
        content: message.content.map((part) =>
          part.type === "image"
            ? { type: "image" }
            : part.type === "thinking"
              ? { type: "thinking", thinking: part.thinking }
              : part,
        ),
      }
    : message;

const textOf = (message) =>
  (message?.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("")
    .trim();

/** What a step shows of a tool call, as Claude's steps do. */
const TARGETS = ["path", "file_path", "pattern", "url", "query", "command"];
const targetOf = (args) => {
  const value = TARGETS.map((key) => args?.[key]).find(
    (item) => typeof item === "string" && item,
  );
  return value && /^(?:\/|[A-Za-z]:[\\/])/.test(value)
    ? value.split(/[\\/]/).at(-1)
    : value;
};

/** Serialize native Pi values without making a second whole JSON string. */
async function* evidenceJSON(value) {
  if (typeof value === "string") {
    yield '"';
    for (let at = 0; at < value.length; ) {
      let end = Math.min(value.length, at + 16384);
      if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1])) end--;
      yield JSON.stringify(value.slice(at, end)).slice(1, -1);
      at = end;
    }
    yield '"';
  } else if (Array.isArray(value)) {
    yield "[";
    for (let i = 0; i < value.length; i++) {
      if (i) yield ",";
      yield* evidenceJSON(value[i] ?? null);
    }
    yield "]";
  } else if (value && typeof value === "object") {
    yield "{";
    let first = true;
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      if (!first) yield ",";
      first = false;
      yield* evidenceJSON(key);
      yield ":";
      yield* evidenceJSON(item);
    }
    yield "}";
  } else {
    const text = JSON.stringify(value);
    if (text === undefined) throw new Error("Invalid evidence");
    yield text;
  }
}

/** The arguments the model gave a tool call, from its answer in `entries`. */
const argumentsOf = (entries, callId) => {
  for (const entry of entries.toReversed())
    for (const message of entry.model ?? [])
      for (const part of Array.isArray(message.content) ? message.content : [])
        if (part.type === "toolCall" && part.id === callId)
          return part.arguments;
};

/** Serves the plugin on `input` and `output` until `input` closes. */
export function serve({
  data,
  models,
  packages = { extensions: [], errors: [] },
  protectedAgent,
  dir = piDir(),
  input = process.stdin,
  output = process.stdout,
  exit = () => process.exit(0),
  /** How long a turn waits, with no activity in its conversation, for its
   * run in the other mode to finish. */
  parkMs = PARK_MS,
}) {
  /** Each agent's open Harness, by membership key. */
  const agents = new Map();
  /** Agents whose storage failed and that nothing has opened again. */
  const failed = new Set();
  /** Each agent's deliveries Pi doesn't have yet, by conversation key,
   * listed as each arrives: an Interrupt or a Stop withdraws a gateway one. */
  const pending = new Map();
  /** Lists `waiting`; the result unlists it. */
  function listed(agent, key, waiting) {
    const keys = pending.get(agent) ?? new Map();
    const waits = keys.get(key) ?? new Set();
    pending.set(agent, keys.set(key, waits.add(waiting)));
    return () => {
      waits.delete(waiting);
      if (!waits.size && keys.get(key) === waits) keys.delete(key);
      if (!keys.size && pending.get(agent) === keys) pending.delete(agent);
    };
  }
  /** Marks a key's pending deliveries, or only `request`'s, withdrawn. */
  function withdrawPending(agent, key, request) {
    for (const waiting of pending.get(agent)?.get(key) ?? [])
      if (request === undefined || waiting.request === request) {
        waiting.interrupted = true;
        waiting.wake?.();
      }
  }
  const calls = new Map();
  const reviews = new Map();
  /** Sign-ins in progress, by the plugin's ID for each. */
  const signIns = new Map();
  let called = 0;
  const write = (message) => output.write(`${JSON.stringify(message)}\n`);
  const notify = (method, params) => write({ method, params });
  /** Tells the plugin the gateway refused one of the agent's requests at
   * `revision`, waiting for it only so long: the request fails either way. */
  const deny = (agent, revision) =>
    call(
      "gateway",
      { op: "deny", agent, revision },
      AbortSignal.timeout(DENY_MS),
    ).catch((error) =>
      console.error("Pi could not report a gateway refusal", error),
    );
  const call = (method, params, signal) =>
    new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const id = `h${++called}`;
      const cancel = () => {
        calls.delete(id);
        write({ method: "security_cancel", params: { id } });
        reject(new Error("Protected Pi action was cancelled"));
      };
      const clear = () => signal?.removeEventListener("abort", cancel);
      calls.set(id, {
        resolve: (value) => {
          clear();
          resolve(value);
        },
        reject: (error) => {
          clear();
          reject(error);
        },
      });
      signal?.addEventListener("abort", cancel, { once: true });
      write({ id, method, params });
    });

  /** The model a turn runs on: the owner's pick, the agent's, or else Pi's
   * default. */
  async function choose({ provider, model, thinking, pick = {} }) {
    const defaults = await piDefaults(dir);
    const id = provider || defaults.provider;
    const modelId =
      pick.model ||
      model ||
      (id === defaults.provider ? defaults.model : undefined);
    if (id && !models.getProvider(id))
      throw new Error(unknownProvider(id, packages.errors));
    if (!id || !modelId)
      throw new Error(
        "This agent has no model. Choose a provider and model in its Identity tab.",
      );
    const found = models.getModel(id, modelId);
    if (!found) throw new Error(`Pi has no model ${modelId} from ${id}`);
    return {
      found,
      model: { provider: id, modelId },
      thinkingLevel: clampThinkingLevel(
        found,
        pick.thinking || thinking || defaults.thinking || THINKING,
      ),
    };
  }

  async function open(agent, lost) {
    if (!AGENT_KEY.test(agent)) throw new Error("Not an agent key");
    if (protectedAgent && agent !== protectedAgent)
      throw new Error("This protected host belongs to another agent");
    const path = join(data, "agents", `${agent}.sqlite`);
    // An agent's storage holds its conversations: only its owner may read
    // it, however an earlier build made it.
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await chmod(dirname(path), 0o700);
    // One host at a time per agent, across every Buzz build here. A lock that
    // a killed host left is taken over once it is stale.
    const release = await lockfile
      .lock(path, {
        realpath: false,
        stale: STALE_MS,
        retries: { retries: 12, minTimeout: 1_000, maxTimeout: 5_000 },
        onCompromised: (error) => {
          console.error("Pi lost its lock on an agent's storage", error);
          lost();
        },
      })
      .catch((error) => {
        throw error.code === "ELOCKED"
          ? new Error("This agent is open in another Buzz app on this computer")
          : error;
      });
    try {
      // SQLite gives the -wal and -shm files it makes the database's mode.
      await writeFile(path, "", { flag: "a", mode: 0o600 });
      for (const file of [path, `${path}-wal`, `${path}-shm`])
        await chmod(file, 0o600).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      if (
        protectedAgent &&
        (packages.extensions.length || packages.providers?.length)
      )
        throw new Error("Protected Pi does not load user packages");
      const registry = createRegistry();
      const inspect = async (action, signal) => {
        if (
          process.env[
            {
              context: "BUZZ_SECURITY_CONTEXT",
              tool: "BUZZ_SECURITY_TOOL",
              "tool-result": "BUZZ_SECURITY_TOOL_RESULT",
            }[action.kind]
          ] === "0"
        )
          action = {
            kind: action.kind,
            session: action.session,
            content: null,
          };
        const rpc = (op, params) =>
          call(`buzz/security/evidence/${op}`, params, signal);
        const id = crypto.randomUUID();
        try {
          const opened = await rpc("begin", {
            id,
            kind: action.kind,
            session: action.session,
          });
          if (opened?.skipped === true) return;
          if (
            opened?.id !== id ||
            !Number.isSafeInteger(opened.chunkBytes) ||
            opened.chunkBytes <= 0
          )
            throw new Error("Invalid security transfer");
          const chunk = Math.min(opened.chunkBytes, 65536);
          let sequence = 0,
            bytes = 0,
            buffer = Buffer.alloc(0);
          const send = async (data) => {
            if (
              (
                await rpc("chunk", {
                  id,
                  sequence,
                  data: data.toString("base64"),
                })
              )?.accepted !== true
            )
              throw new Error("Security evidence was not accepted");
            sequence++;
            bytes += data.length;
          };
          for await (const text of evidenceJSON(action.content)) {
            const data = Buffer.from(text);
            for (let at = 0; at < data.length; ) {
              const take = Math.min(chunk - buffer.length, data.length - at);
              buffer = Buffer.concat([buffer, data.subarray(at, at + take)]);
              at += take;
              if (buffer.length === chunk) {
                await send(buffer);
                buffer = Buffer.alloc(0);
              }
            }
          }
          if (buffer.length) await send(buffer);
          if ((await rpc("finish", { id, sequence, bytes }))?.allowed !== true)
            throw new Error("Pi action denied by its protection policy");
        } catch (error) {
          // The cancellation message is independent of the cancelled run signal.
          void call("buzz/security/evidence/cancel", { id }).catch(() => {});
          throw error;
        }
      };
      const install = (extension) => {
        if (
          protectedAgent &&
          (extension.tasks?.length ||
            extension.hooks?.length ||
            extension.wraps?.length)
        )
          throw new Error("Unsupported protected Pi extension");
        registry.install(
          protectedAgent
            ? {
                ...extension,
                tools: extension.tools?.map((tool) =>
                  protectTool(tool, inspect, async (api, context) => {
                    const conversation = await harness.conversation(
                      api.conversationId,
                      context,
                    );
                    if (!conversation)
                      throw new Error(
                        "The tool's preceding conversation is unavailable",
                      );
                    return (await conversation.context(context)).messages;
                  }),
                ),
              }
            : extension,
        );
      };
      const conversations = new Set();
      const sessions = new Map();
      let harness;
      const conversationFor = async (sessionId) => {
        if (typeof sessionId !== "string" || !sessionId)
          throw new Error("Pi model request has no session");
        if (!sessions.has(sessionId)) {
          for (const conversation of conversations) {
            const document = await harness.snapshot(
              ProviderDoc,
              conversation,
              context,
            );
            if (document?.sessionId)
              sessions.set(document.sessionId, conversation);
          }
        }
        if (!sessions.has(sessionId))
          throw new Error("Pi model request has an unknown session");
        return sessions.get(sessionId);
      };
      /** What may have gateway state, read when the agent opened and added
       * to before each write, never removed while it is open: requests with
       * a record (until read, any request may), the conversations they are
       * in, keys with a session binding, a reset intent or a gateway
       * delivery, and keys whose reset intent's write may not be submitted.
       * Everything else is an ordinary agent's, which runs as on `main`. */
      const recorded = {
        requests: new Set(),
        read: false,
        conversations: new Set(),
        keys: new Set(),
        resets: new Set(),
      };
      /** A request's gateway record, admitted: the Buzz context of the Buzz
       * request its durable task serves, as the task's trace carries it,
       * recorded before that request was submitted, and where it goes. Only
       * while the plugin still admits the binding it was made with. None
       * for a request with no record, which runs on Pi's own provider: at
       * once for one that surely has none, as ordinary Pi dispatches. */
      const gatewayOf = ({ telemetry, ...options }) => {
        const request = requestOf(telemetry);
        if (
          request === undefined ||
          (recorded.read && !recorded.requests.has(request))
        )
          return undefined;
        return admit(request, options);
      };
      const admit = async (request, { sessionId, signal }) => {
        const record = (await harness.snapshot(GatewayRuns, context))
          ?.requests?.[request];
        if (!record) return undefined;
        if (record.conversation !== (await conversationFor(sessionId)))
          throw new Error(
            "Gateway model request has another conversation's Buzz context",
          );
        const admitted = await call(
          "gateway",
          { op: "admit", agent, binding: record.binding },
          signal,
        );
        if (admitted?.ok !== true)
          throw new Error(
            admitted?.message || "This agent can't use the model gateway now",
          );
        return {
          bundle: record.bundle,
          revision: admitted.revision,
          root: admitted.root,
          passThrough: admitted.passThrough,
          profile: admitted.profile,
        };
      };
      const routed = routeModels(models, gatewayOf, (revision) =>
        deny(agent, revision),
      );
      install(CodingTools);
      // Loads the Buzz tools that are deferred when the model asks for them.
      install(createToolSearchExtension());
      for (const extension of packages.extensions) install(extension);
      const storage = await openNodeSqliteStorage(path);
      const compaction = new Compaction(() =>
        models.getProviders().flatMap((provider) =>
          models.getModels(provider.id).map((model) => ({
            provider: provider.id,
            id: model.id,
            contextWindow: model.contextWindow,
          })),
        ),
      );
      harness = await Harness.open(
        storage,
        {
          models: protectedAgent
            ? protectModels(routed, inspect, conversationFor)
            : routed,
          registry,
          settings: () => compaction.settings(),
          telemetry: requestTelemetry(),
          // Its tools' commands, and only theirs, act as this agent.
          env: ({ cwd }) => {
            const credential = credentials.get(agent);
            return new NodeExecutionEnv({
              cwd: cwd ?? homedir(),
              ...(credential && {
                shellEnv: { BUZZ_CREDENTIAL_PROVIDER: credential },
              }),
            });
          },
          onReport: ({ kind, error }) =>
            console.error(`Pi reported ${kind}`, error),
        },
        context,
      );
      const opened = {
        agent,
        harness,
        storage,
        registry,
        compaction,
        install,
        conversations,
        release,
        tools: "",
        /** Each conversation's `core` memory section as its latest turn read
         * it. None when that read failed. */
        cores: new Map(),
        /** Each conversation's tool context, for runs resumed after a restart. */
        contexts: new Map(),
        /** Each watched conversation, once its watch has started, and
         * whether a run is in it. */
        watched: new Map(),
        /** The arguments each conversation's tool calls run with, after the
         * hooks, by call. */
        arguments: new Map(),
        /** Deliveries to each conversation key, one after another. */
        queues: new Map(),
        /** Why each request withdrawn with a failed run is unanswered. */
        failed: new Map(),
        recorded,
        closing: false,
      };
      const places = (await harness.snapshot(Places, context)) ?? {};
      for (const place of Object.values(places)) {
        conversations.add(place.conversation);
        opened.contexts.set(place.conversation, place.context);
      }
      const live = await harness.inspect(context);
      for (const submission of live.submissions)
        conversations.add(submission.conversationId);
      await prune(harness, live);
      const gateway = (await harness.snapshot(GatewayRuns, context)) ?? {};
      for (const [request, record] of Object.entries(gateway.requests ?? {})) {
        recorded.requests.add(request);
        if (record.conversation)
          recorded.conversations.add(record.conversation);
      }
      for (const key of Object.keys(gateway.places ?? {}))
        recorded.keys.add(key);
      for (const [key, reset] of Object.entries(gateway.resets ?? {})) {
        recorded.keys.add(key);
        if (!reset.written) recorded.resets.add(key);
      }
      recorded.read = true;
      return opened;
    } catch (error) {
      await release().catch(() => undefined);
      throw error;
    }
  }

  /** Each agent's credential for its tools' commands, never this host's own
   * environment. */
  const credentials = new Map();

  /** The agent's storage, opened once. */
  function opening(agent) {
    let started = agents.get(agent);
    if (!started) {
      // A host that took the storage over runs it now: this one stops, and
      // leaves its runs to it. Opening again says the agent is open there.
      const opened = open(agent, () => {
        forget();
        void opened
          .then(shut, () => undefined)
          .catch((error) =>
            console.error(
              "Pi could not close after losing storage custody",
              error,
            ),
          );
      });
      started = opened;
      failed.delete(agent);
      agents.set(agent, opened);
      const forget = () => {
        if (agents.get(agent) === opened) agents.delete(agent);
      };
      // Storage that fails closes its Harness for good: the next request
      // opens it again.
      void opened.then(
        (ready) =>
          ready.harness.closed.then((end) => {
            if (end.kind !== "failed") return;
            console.error("Pi's storage failed for an agent", end.error);
            if (agents.get(agent) === opened) failed.add(agent);
            forget();
            void shut(ready).catch((error) =>
              console.error("Pi could not close an agent", error),
            );
          }),
        forget,
      );
    }
    return started;
  }

  async function agentOf(agent) {
    const opened = await agents.get(agent);
    if (!opened || opened.closing) throw new Error("The agent is not open");
    return opened;
  }

  /** A conversation's context size: the tokens of its latest model call, as
   * its newest answer in the transcript records them. Read by the host, not
   * by a hook, so a protected agent, which takes no extension hooks, has it
   * too. Undefined when none of its recent entries has one. */
  async function sizeOf(opened, conversation, context) {
    const found = await opened.harness.conversation(conversation, context);
    let cursor;
    // The answer that asked for the call is the newest one, behind only the
    // results of its other calls.
    for (let page = 0; found && page < SIZE_PAGES; page++) {
      const entries = await found.entries({}, SIZE_PAGE, cursor, context);
      for (const entry of entries.items)
        for (const message of (entry.model ?? []).toReversed())
          if (message.role === "assistant") {
            const tokens = message.usage?.totalTokens;
            return Number.isSafeInteger(tokens) && tokens > 0
              ? tokens
              : undefined;
          }
      cursor = entries.next;
      if (!cursor) break;
    }
    return undefined;
  }

  /** Starts the agent's MCP servers when their list or values changed
   * since the last open, one change at a time. The old ones close first,
   * which ends their calls still running in the agent's other
   * conversations. Servers that finish connecting after the agent began
   * closing are closed at once, never installed. */
  function startMcp(opened, { key, cwd, servers }) {
    opened.mcpUse = (opened.mcpUse ?? Promise.resolve()).then(async () => {
      if (opened.closing || (opened.mcp?.key ?? "") === key) return;
      if (servers.length && protectedAgent)
        throw new Error("Protected Pi does not run MCP servers");
      const old = opened.mcp;
      opened.mcp = undefined;
      if (old) {
        opened.registry.uninstall(old.extension);
        await closeMcp(old.clients, MCP_CLOSE_MS);
      }
      if (opened.closing || !servers.length) return;
      const { clients, extension, failed } = await mcpExtension(servers, cwd);
      if (opened.closing) {
        await closeMcp(clients, MCP_CLOSE_MS);
        return;
      }
      opened.install(extension);
      opened.mcp = { key, clients, extension, failed };
    });
    // A change that failed as a whole is tried again at the next open. A
    // server that fails to start stays down until the list changes or Pi
    // restarts.
    const done = opened.mcpUse;
    opened.mcpUse = done.catch(() => undefined);
    return done;
  }

  /** The agent's Buzz tools, served by the plugin. Those it lists to load on
   * search are deferred: the model finds them with `tool_search`, which
   * `hint` says what it can find with. */
  function buzz(opened, tools, hint) {
    const text = hint ? `${TOOL_NAMES} ${hint}` : TOOL_NAMES;
    return defineExtension({
      name: "buzz",
      sections: [
        section("buzz-tools", () => text),
        // The agent's `core` memory as its latest turn read it, so an edit
        // made in any conversation reaches this one at its next turn. Its own
        // section, so an edit re-sends only the memory, never the
        // instructions. A failed read keeps what the conversation was shown.
        // Always present, even empty, so it keeps its place before the
        // instructions.
        section(
          CORE,
          ({ conversationId, shown }) =>
            opened.cores.get(conversationId) ?? shown[CORE] ?? "",
          { tag: false },
        ),
      ],
      hooks: protectedAgent
        ? []
        : [
            hook(ToolTask, {
              beforeTool: (input, api, context) =>
                awaitWithContext(
                  call("hook", {
                    agent: opened.agent,
                    conversation: api.conversationId,
                    event: "beforeTool",
                    input,
                  }),
                  context,
                ).then((value) => {
                  // Its step shows the call as it runs, not as the model
                  // asked for it. Only a watched conversation sends steps,
                  // and its watch lets go of them.
                  if (opened.watched.has(api.conversationId)) {
                    const calls =
                      opened.arguments.get(api.conversationId) ?? new Map();
                    opened.arguments.set(api.conversationId, calls);
                    calls.set(input.id, value?.arguments ?? input.arguments);
                  }
                  return value ?? undefined;
                }),
              // Pi also runs afterTool on results it writes for calls that
              // never ran or were cut off; Buzz's hooks see executed calls.
              afterTool: (input, result, api, context) =>
                result.diagnostics?.some(({ code }) => UNRUN.has(code))
                  ? undefined
                  : awaitWithContext(
                      call("hook", {
                        agent: opened.agent,
                        conversation: api.conversationId,
                        event: "afterTool",
                        input: { call: input, result },
                      }),
                      context,
                    ).then((value) => value ?? undefined),
            }),
          ],
      tools: tools.map((tool) =>
        defineTool({
          name: `${PREFIX}${tool.name}`,
          description: tool.description ?? "",
          parameters: tool.inputSchema ?? { type: "object" },
          ...(tool.load === "search" ? { deferred: true } : {}),
          async execute(args, api, signalled) {
            // Given up when the run is stopped, so closing the agent does
            // not wait on Buzz.
            const result = await awaitWithContext(
              call(
                "tool",
                {
                  agent: opened.agent,
                  conversation: api.conversationId,
                  context: opened.contexts.get(api.conversationId) ?? {},
                  contextTokens: await sizeOf(
                    opened,
                    api.conversationId,
                    signalled,
                  ).catch(() => undefined),
                  name: tool.name,
                  arguments: args,
                },
                signalled.abortSignal,
              ),
              signalled,
            );
            return {
              output: (result.content ?? []).map((part) =>
                part.type === "image" || part.type === "text"
                  ? part
                  : { type: "text", text: JSON.stringify(part) },
              ),
              ...(result.isError ? { isError: true } : {}),
              // A final message answered the run; Pi ends it without another
              // model call, and starts a new one for what arrived meanwhile.
              ...(result.final ? { control: { terminate: true } } : {}),
            };
          },
        }),
      ),
    });
  }

  /** Watches a conversation for its steps, whether it is working, and when
   * each request joins its run. Pi's observer sees every commit, so a step
   * that starts and ends between two reads is still sent. */
  function watch(opened, conversation) {
    let watched = opened.watched.get(conversation);
    if (!watched) {
      watched = observe(opened, conversation);
      opened.watched.set(conversation, watched);
      watched.catch(() => opened.watched.delete(conversation));
    }
    return watched;
  }

  async function observe(opened, conversation) {
    let queue = Promise.resolve();
    /** `sent`: once every event so far has gone out. `events`: how many
     * commits it has seen, which a turn waiting for its run reads as
     * progress. */
    const state = {
      busy: false,
      observation: undefined,
      sent: () => queue,
      events: 0,
    };
    // Events go out in order, each after the reads it needs. The observer
    // must not wait or call the Session, so a read is queued as a function
    // and starts only when its turn comes.
    const send = (event) => {
      queue = queue
        .then(async () => {
          const ready = await (typeof event === "function" ? event() : event);
          if (ready)
            notify("event", { agent: opened.agent, conversation, ...ready });
        })
        .catch((error) => console.error("Pi could not send a step", error));
    };
    /** Sent already: the run's inputs and tool calls, and reply parts. */
    const inputs = new Set();
    const calls = new Set();
    let attempt;
    let parts = 0;
    const look = (view, initial) => {
      const live = view.docs["pi.live"] ?? {};
      // A run that answered keeps `run` while its `afterRun` tasks finish; a
      // new request then starts the next run, not steers this one.
      state.busy = Boolean(live.run && !live.run.afterRun);
      if (!initial) state.events++;
      if (!live.run) {
        inputs.clear();
        calls.clear();
        opened.arguments.delete(conversation);
      }
      for (const id of live.run?.inputs ?? []) {
        if (inputs.has(id)) continue;
        inputs.add(id);
        if (!initial) send(() => placed(opened, id));
      }
      for (const slot of [...(live.tools ?? []), ...(live.nestedTools ?? [])]) {
        // A step is a start: Pi shows each run of a call running, in a commit
        // of its own, and a call it blocked goes from pending to done. The
        // same call ID may come again in a later answer, as another task.
        if (slot.status !== "running" || calls.has(slot.taskId)) continue;
        calls.add(slot.taskId);
        const ran = opened.arguments.get(conversation)?.get(slot.callId);
        opened.arguments.get(conversation)?.delete(slot.callId);
        if (initial) continue;
        const { name } = slot;
        send({
          type: "step",
          tool: name.startsWith(PREFIX) ? name.slice(PREFIX.length) : name,
          // Only the prefix says a tool is Buzz's: Pi's own tools and its
          // extensions' are reported bare.
          ...(name.startsWith(PREFIX) ? { origin: "buzz" } : {}),
          target: targetOf(
            // A nested call shows the arguments it runs with. A call the
            // model made runs with what the hooks left of its arguments.
            "parentCallId" in slot
              ? slot.arguments
              : (ran ?? argumentsOf(view.entries, slot.callId)),
          ),
        });
      }
      const generation = live.generation;
      const content = generation?.message?.content ?? [];
      if (generation?.attempt !== attempt || content.length < parts) {
        attempt = generation?.attempt;
        parts = 0;
      }
      for (; parts < content.length; parts++)
        if (initial) continue;
        else if (content[parts].type === "thinking")
          send({ type: "step", tool: "Thinking" });
        else if (content[parts].type === "text")
          send({ type: "step", tool: "Writing reply" });
    };
    // Pi may deliver commits before it hands over the value they follow:
    // they wait for it.
    let early = [];
    state.observation = await opened.harness.observeConversation(
      conversation,
      {
        advance: (call) => {
          if (call.kind !== "value") return;
          if (early) early.push(call.value);
          else look(call.value, false);
        },
        end: () => undefined,
      },
      context,
    );
    // What was there before the watch is not sent again.
    look(state.observation.value, true);
    for (const view of early) look(view, false);
    early = undefined;
    return state;
  }

  /** A request that joined its run, as Buzz is told of it. */
  async function placed(opened, id) {
    const submission = await opened.harness.submission(id, context);
    const record = await submission?.status(context);
    return record?.requestId && record.entry
      ? { type: "placed", request: record.requestId, entry: record.entry }
      : undefined;
  }

  async function settle(opened, id) {
    let record;
    try {
      const submission = await opened.harness.submission(id, context);
      if (!submission) throw new Error("Pi has no record of this request");
      record = await submission.wait(context);
      // What Buzz was told of the request's run comes before its answer.
      const watched = opened.watched.get(record.conversationId);
      await (await watched?.catch(() => undefined))?.sent();
    } catch (error) {
      // Storage that failed closed the Harness, with the run in it: the
      // plugin opens the agent again, and waits for the run there.
      if (error instanceof SessionFailed) {
        await opened.harness.closed;
        return { status: "reopen" };
      }
      if (opened.closing) return { status: "closed" };
      throw error;
    }
    // A one-off turn's conversation, with no place, is not used again.
    if (!opened.contexts.has(record.conversationId))
      opened.cores.delete(record.conversationId);
    if (record.status !== "done") {
      const detail = CUT_OFF[record.reason] ?? record.detail;
      const failed = opened.failed.get(id) ?? {
        status: "unanswered",
        reason: record.reason,
        ...(detail ? { detail: String(detail) } : {}),
      };
      opened.failed.delete(id);
      if (record.reason !== "aborted")
        await withdraw(opened, record.conversationId, failed);
      return failed;
    }
    const entry = await opened.harness.commit(
      (tx) => tx.entry(AssistantEntry, record.answer),
      context,
    );
    return {
      status: "done",
      answer: record.answer,
      text: textOf(entry?.model?.at(-1)),
    };
  }

  /** A failed run leaves what was queued for it waiting for a later request:
   * it is withdrawn instead, unanswered for the same reason. */
  async function withdraw(opened, conversation, failed) {
    const { submissions } = await opened.harness.inspect(context);
    for (const { id, status, conversationId } of submissions) {
      if (status !== "queued" || conversationId !== conversation) continue;
      opened.failed.set(id, failed);
      const result = await opened.harness.abortSubmission(
        id,
        context,
        conversation,
      );
      if (result !== "aborted") opened.failed.delete(id);
    }
  }

  /** The session `conversation` is in at entry `at`, or now: the id of the
   * reset that began it, or 0 before any reset. Read from Pi's own head
   * markers, so it always agrees with the history: a compaction's marker
   * leads back to the one before it. Only markers are read, never the
   * history between them. */
  async function sessionOf(storage, conversation, at) {
    let head = await storage.findLatestHeadMarker(conversation, at, context);
    while (head && head.kind !== "pi.reset")
      head = await storage.findLatestHeadMarker(
        conversation,
        head.head,
        context,
      );
    return head?.id ?? 0;
  }
  /** Whether the next turn is its session's first: no compaction since the
   * session began, no prompt in it, and none queued. A prompt follows its
   * reset closely, so only the entries before the first one are read. */
  async function firstTurn({ harness, storage }, conversation) {
    const head = await storage.findLatestHeadMarker(
      conversation,
      undefined,
      context,
    );
    if (head && head.kind !== "pi.reset") return false;
    const query = { conversationId: conversation, order: "ascending" };
    if (head) query.minEntryId = head.head;
    let cursor;
    do {
      const page = await storage.scanEntries(query, 20, cursor, context);
      if (page.items.some((entry) => entry.kind === "pi.user")) return false;
      cursor = page.next;
    } while (cursor);
    const { submissions } = await harness.inspect(context);
    return !submissions.some((s) => s.conversationId === conversation);
  }

  /** Records a gateway mode request's binding and Buzz context before it is
   * submitted, with its reply destination, in one commit. One already
   * recorded, by a host that stopped before submitting it, is kept. A
   * `manual` request, an owner's compaction, binds its key's session as it
   * is and changes nothing of the key's. */
  async function bind(
    opened,
    turn,
    { key, fresh, gatewayTurn, reply, notice, conversation, manual },
  ) {
    const { request } = turn;
    const { harness } = opened;
    const doc = (await harness.snapshot(GatewayRuns, context)) ?? {};
    let reset = key && !manual && doc.resets?.[key];
    let persist;
    // A request asked again keeps the mode it was bound in: one bound to the
    // gateway never runs without it.
    let record = doc.requests?.[request];
    if (record && reset) {
      // A reset since it was recorded makes it the reset's first request,
      // unless Pi has it already: its run keeps its binding, and the reset
      // waits for the next.
      if (
        await opened.storage.submissionByRequest(conversation, request, context)
      )
        reset = undefined;
      else record = undefined;
    }
    // Only a turn the runner sent through the gateway binds.
    if (gatewayTurn && !record) {
      // A model the gateway doesn't take binds nothing; an owner's
      // compaction keeps the model its conversation has.
      if (!manual) gatewayTakes((await choose(turn)).found);
      const bound = await call("gateway", {
        op: "bind",
        agent: opened.agent,
        event:
          !key && !manual
            ? "standalone"
            : fresh
              ? "new_generation"
              : reset
                ? "reset"
                : "resume",
        saved: key ? doc.places?.[key] : undefined,
        turn: gatewayTurn,
      });
      if (bound?.ok !== true)
        throw new Error(
          bound?.message || "This agent can't use the model gateway now",
        );
      record = {
        conversation,
        binding: bound.binding,
        bundle: bound.bundle,
        ...(manual ? { manual } : {}),
      };
      // The key's session from now on; a record kept from before has its
      // own, which its first commit published with it.
      if (key && !manual && bound.persist) persist = bound.binding;
    }
    // A reset is done once its key has the binding that replaces it: a turn
    // without the gateway binds nothing, and leaves it for the next.
    if (!record) reset = undefined;
    if (!record && !reply && !notice) return false;
    // Known before it is written, so its requests are never dispatched as
    // Pi's own, and its conversation's turns keep to their modes.
    if (record) {
      opened.recorded.requests.add(request);
      opened.recorded.conversations.add(conversation);
      if (key) opened.recorded.keys.add(key);
    }
    await harness.commit(async (tx) => {
      const doc = await tx.doc(GatewayRuns);
      if (record) {
        if (persist) doc.places[key] = persist;
        doc.requests[request] = record;
      }
      if (reset) delete doc.resets[key];
      if (reply) (await tx.doc(Replies))[request] = reply;
      if (notice) (await tx.doc(Notices))[request] = { conversation, notice };
    }, context);
    return Boolean(record);
  }

  /** Forgets the gateway record of a request Pi was never given, so a
   * record outlives no turn that failed before its submission; read in the
   * commit, so one Pi has is kept. A `withdrawn` one's notice and reply
   * destination go with it, as nothing answers it. */
  async function unbind(opened, conversation, request, withdrawn = false) {
    await opened.harness.commit(async (tx) => {
      if (await tx.submissionByRequest(conversation, request)) return;
      delete (await tx.doc(GatewayRuns)).requests[request];
      if (!withdrawn) return;
      delete (await tx.doc(Notices))[request];
      delete (await tx.doc(Replies))[request];
    }, context);
  }

  /** Forgets the Buzz context of requests no durable work carries any
   * longer, read from a complete picture of that work taken before Pi has
   * scheduled any: a submitted request's once its submission settled and no
   * task's trace has it, a manual one's once none has it. One not yet
   * submitted, by a host that stopped before submitting it, is kept. */
  async function prune(harness, { scheduling, tasks, submissions }) {
    if (scheduling !== "paused") return;
    const carried = new Set();
    for (const { record } of tasks)
      for (const trace of [record.trace, ...(record.links ?? [])])
        if (typeof trace?.buzz === "string") carried.add(trace.buzz);
    for (const submission of submissions) {
      if (submission.requestId) carried.add(submission.requestId);
      if (typeof submission.trace?.buzz === "string")
        carried.add(submission.trace.buzz);
    }
    const { requests } = (await harness.snapshot(GatewayRuns, context)) ?? {};
    if (!requests) return;
    const stale = Object.keys(requests).filter((r) => !carried.has(r));
    if (!stale.length) return;
    await harness.commit(async (tx) => {
      const doc = await tx.doc(GatewayRuns);
      for (const request of stale) {
        const record = doc.requests[request];
        if (
          record &&
          (!record.conversation ||
            record.manual ||
            (await tx.submissionByRequest(record.conversation, request)))
        )
          delete doc.requests[request];
      }
    }, context);
  }

  /** Completes a key's `new` session: its reset intent's write, submitted
   * by its request id, so asking again submits nothing more, then noted as
   * written. The intent stays until the key's next binding replaces it. */
  async function resetPending(opened, conversation, key) {
    const { harness, recorded } = opened;
    const reset = (await harness.snapshot(GatewayRuns, context))?.resets?.[key];
    if (reset && !reset.written) {
      await conversation.submit(
        {
          type: "write",
          entry: { kind: ResetEntry.kind, head: "self" },
          requestId: reset.request,
        },
        context,
      );
      await harness.commit(async (tx) => {
        const resets = (await tx.doc(GatewayRuns)).resets;
        if (resets[key]?.request === reset.request)
          resets[key] = { ...resets[key], written: true };
      }, context);
    }
    recorded.resets.delete(key);
  }

  /** Waits until the conversation holds no unfinished input in the other
   * mode than `bound`, and no live task of that mode, read from Pi's storage, as Pi may hold one that no
   * run it has been seen to start has yet. WITHDRAWN once an Interrupt or
   * Stop came for it. Woken when such an input settles; its
   * own wait for each asks Pi for progress, which continues work a restart
   * left; a run Pi cuts off after repeated crashes ends its requests
   * itself. With no run working in the conversation and no activity in it
   * for `parkMs`, it fails: a run that works silently, as a long tool
   * call does, never fails it. A closing agent ends the wait. */
  async function settledMode(opened, conversation, state, bound, waiting) {
    const closed = () => new Error("This agent was closed.");
    let seen = state.events;
    let since = Date.now();
    /** Inputs whose wait here ended: only the bound wakes it for them
     * again, so a wait that settles at once never spins. */
    const waited = new Set();
    for (;;) {
      const ended = new Promise((resolve) => {
        waiting.wake = resolve;
      });
      if (opened.closing) throw closed();
      if (waiting.interrupted) return WITHDRAWN;
      let other, tasks;
      try {
        const inspection = await opened.harness.inspect(context);
        const inputs = inspection.submissions.filter(
          (s) => s.type === "input" && s.conversationId === conversation.id,
        );
        // A task can outlive its input, as a background compaction whose
        // retry sleeps does, and still make model requests. One Pi can't
        // run makes none.
        const live = inspection.tasks.filter(
          ({ record, state }) =>
            record.conversationId === conversation.id &&
            state.kind !== "blocked",
        );
        if (!inputs.length && !live.length) return;
        // Its mode is its requests': each one the gateway bound has a record.
        // A task's request is the one its trace carries.
        const { requests = {} } =
          (await opened.harness.snapshot(GatewayRuns, context)) ?? {};
        other = inputs.filter((s) => Boolean(requests[s.requestId]) !== bound);
        tasks = live.filter(
          ({ record }) => Boolean(requests[record.trace?.buzz]) !== bound,
        );
      } catch (error) {
        // Closed while it read: the close is the reason, not the storage.
        throw opened.closing ? closed() : error;
      }
      if (!other.length && !tasks.length) return;
      if (waiting.interrupted) return WITHDRAWN;
      // The bound runs only while no run works in the conversation.
      if (state.busy || state.events !== seen) {
        seen = state.events;
        since = Date.now();
      }
      const left = since + parkMs - Date.now();
      if (left <= 0)
        throw new Error(
          "The previous run didn't finish, so this turn didn't start. Try again, or start a new session.",
        );
      let timer;
      await Promise.race([
        ended,
        new Promise((resolve) => {
          timer = setTimeout(
            resolve,
            tasks.length ? Math.min(left, TASK_POLL_MS) : left,
          );
        }),
        ...other
          .filter((input) => !waited.has(input.id))
          .map((input) =>
            opened.harness
              .submission(input.id, context)
              .then((submission) => submission?.wait(context))
              .catch(() => undefined)
              .then(() => waited.add(input.id)),
          ),
      ]);
      clearTimeout(timer);
    }
  }

  /** Starts a request in a conversation configured for this turn. One that
   * steers a run working in it, `busy`, changes only what its owner picked,
   * as in Claude. The agent's `core` memory read for it is the
   * conversation's latest; a failed read shows it none if not yet shown. */
  async function submit(
    opened,
    conversation,
    turn,
    busy,
    refresh,
    accept,
    withdrawn,
  ) {
    opened.cores.set(conversation.id, turn.core?.text);
    const steers = busy && turn.steer;
    const chosen = await choose(turn);
    const change = steers
      ? {
          ...(turn.pick?.model ? { model: chosen.model } : {}),
          ...(turn.pick?.thinking
            ? { thinkingLevel: chosen.thinkingLevel }
            : {}),
        }
      : {
          model: chosen.model,
          thinkingLevel: chosen.thinkingLevel,
          instructions: turn.instructions,
          cwd: turn.cwd.replace(/^~(?=$|[\\/])/, homedir()),
        };
    if (Object.keys(change).length)
      await conversation.configure(change, context);
    if (refresh) {
      const prompt = await refresh(!!steers);
      if (!prompt) return;
      // Built past any wait: a new run takes the instructions current now,
      // which its prompt's Canvas reads too. A steer keeps its run's.
      if (!steers && prompt.instructions !== undefined)
        await conversation.configure(
          { instructions: prompt.instructions },
          context,
        );
      turn = { ...turn, ...prompt };
    }
    if (withdrawn?.()) return;
    const apply = await accept?.();
    if (withdrawn?.()) return;
    apply?.();
    // Its work carries its request: see `requestTelemetry`.
    const submission = await conversation.submit(
      {
        type: "input",
        content: steers ? turn.steer : turn.text,
        whenBusy: "steer",
        requestId: turn.request,
      },
      withTelemetry(requestTelemetry(turn.request), context),
    );
    return { submission: submission.id, conversation: conversation.id };
  }

  const methods = {
    async review(turn) {
      if (protectedAgent)
        throw new Error("Security inference runs outside requesting workers");
      if (
        typeof turn.id !== "string" ||
        reviews.has(turn.id) ||
        reviews.size >= 16 ||
        !turn.prompt ||
        typeof turn.prompt.system !== "string" ||
        typeof turn.prompt.input !== "string"
      )
        throw new Error("Invalid security review request");
      const controller = new AbortController();
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(TEST_TIMEOUT_MS),
      ]);
      reviews.set(turn.id, controller);
      try {
        const { found, model } = await choose(turn);
        signal.throwIfAborted();
        const reply = await models.completeSimple(
          found,
          {
            // Pi's models have no response-format option and cannot be made to
            // call a tool, so the schema can only be stated in the prompt.
            systemPrompt: turn.prompt.outputSchema
              ? `${turn.prompt.system}\n\nReply with only JSON that matches this JSON Schema, and no other text:\n${JSON.stringify(turn.prompt.outputSchema)}`
              : turn.prompt.system,
            messages: [
              {
                role: "user",
                content: turn.prompt.input,
                timestamp: Date.now(),
              },
            ],
          },
          { maxTokens: 1024, maxRetries: 0, signal },
        );
        signal.throwIfAborted();
        if (reply.stopReason === "error" || reply.stopReason === "aborted")
          throw new Error(
            reply.errorMessage || "Security model did not answer",
          );
        return {
          text: reply.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join(""),
          model: { provider: model.provider, id: model.modelId },
        };
      } finally {
        reviews.delete(turn.id);
      }
    },
    "cancel-review"({ id }) {
      reviews.get(id)?.abort();
    },
    runtime() {
      if (protectedAgent)
        throw new Error("Protected hosts cannot bootstrap another host");
      const file = fileURLToPath(import.meta.url),
        node = realpathSync(process.execPath);
      return {
        file,
        node,
        codeRoot: dirname(dirname(file)),
        nodeRoot: dirname(dirname(node)),
        data,
        auth: dir,
      };
    },
    /** Pi's providers, as they are now. */
    async providers() {
      const providers = [];
      const stored = await new AuthFile(join(dir, "auth.json"))
        .all()
        .catch(() => ({}));
      for (const provider of models.getProviders()) {
        if (!models.getModels(provider.id).length) continue;
        const auth = await models.checkAuth(provider.id).catch(() => undefined);
        providers.push({
          id: provider.id,
          name: provider.name,
          key: Boolean(provider.auth.apiKey),
          signsIn: Boolean(provider.auth.oauth),
          ...(auth ? { configured: auth.source ?? auth.type } : {}),
          ...(stored[provider.id]?.type === "api_key" ? { saved: true } : {}),
        });
      }
      providers.sort((a, b) => a.name.localeCompare(b.name));
      return { providers, defaults: await piDefaults(dir) };
    },
    /** What Pi's settings pick now, which the `pi` command changes. */
    defaults() {
      return piDefaults(dir);
    },
    async models({ provider }) {
      let catalog = models.getModels(provider);
      if (
        !protectedAgent &&
        models.getProvider(provider)?.auth.oauth?.login === databricksLogin
      ) {
        // A package can replace the bundled provider. Only the bundled
        // provider knows how to list a Databricks workspace's endpoints.
        catalog = await workspaceModels(models, catalog).catch(() => catalog);
      }
      return catalog.map((model) => ({
        id: model.id,
        name: model.name,
        thinking: getSupportedThinkingLevels(model),
      }));
    },
    /** Saves a key with Pi's own login for the provider, which takes only a
     * key here: one that asks for more is set up with `pi`. */
    async login({ provider, key }) {
      if (protectedAgent)
        throw new Error("Save keys in Pi setup, outside the protected worker");
      const name = models.getProvider(provider)?.name ?? provider;
      let given = false;
      await models.login(provider, "api_key", {
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
        notify() {},
        async prompt(prompt) {
          if (prompt.type === "secret" && !given) {
            given = true;
            return key;
          }
          throw new Error(
            `${name} needs more than an API key. Set it up with the pi command's /login, then choose it here.`,
          );
        },
      });
    },
    /** Signs in to a provider with Pi's own sign-in for it, asking the
     * plugin each of its questions and telling it each step, such as the
     * page to open. */
    async "sign-in"({ provider, id }) {
      if (protectedAgent)
        throw new Error("Sign in in Pi setup, outside the protected worker");
      const controller = new AbortController();
      signIns.set(id, controller);
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(SIGN_IN_MS),
      ]);
      try {
        await models.login(
          provider,
          "oauth",
          {
            signal,
            async prompt({ signal: asked, ...prompt }) {
              const answer = await call(
                "sign-in",
                { id, prompt },
                asked ? AbortSignal.any([signal, asked]) : signal,
              );
              if (typeof answer !== "string")
                throw new Error("The sign-in was cancelled");
              return answer;
            },
            notify(event) {
              call("sign-in", { id, event }, signal).catch(() => undefined);
            },
          },
          { getDeviceId: () => deviceId(dir) },
        );
      } finally {
        signIns.delete(id);
      }
    },
    "cancel-sign-in"({ id }) {
      signIns.get(id)?.abort();
    },
    /** Removes the provider's saved API key with Pi's own logout, which
     * deletes only that provider's entry from `auth.json`, under the file's
     * lock. A sign-in made with `pi` is left for its `/logout`. */
    async logout({ provider }) {
      if (protectedAgent)
        throw new Error(
          "Remove keys in Pi setup, outside the protected worker",
        );
      const name = models.getProvider(provider)?.name ?? provider;
      const stored = (await new AuthFile(join(dir, "auth.json")).all())[
        provider
      ];
      if (stored && stored.type !== "api_key")
        throw new Error(
          `${name} is signed in through Pi, not with a key. Sign out with the pi command's /logout.`,
        );
      try {
        await models.logout(provider);
      } catch (error) {
        throw new Error(
          `Could not remove the ${name} key: ${error.cause?.message ?? error.message}`,
        );
      }
    },
    /** Asks the model for one short reply. */
    async test(turn) {
      if (protectedAgent)
        throw new Error(
          "Test providers in Pi setup, outside the protected worker",
        );
      const { found, model } = await choose(turn);
      const reply = await models.completeSimple(
        found,
        {
          messages: [
            { role: "user", content: "Reply with OK.", timestamp: Date.now() },
          ],
        },
        {
          maxTokens: 32,
          maxRetries: 0,
          signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
        },
      );
      return reply.stopReason === "error" || reply.stopReason === "aborted"
        ? {
            ok: false,
            message: reply.errorMessage || "The provider did not answer",
          }
        : { ok: true, message: `Connected to ${model.modelId}` };
    },
    /** Opens the agent's storage, once, with its Buzz tools as they are now. */
    async open({ agent, tools, hint, credential, compactAt, mcp }) {
      if (credential) credentials.set(agent, credential);
      const opened = await opening(agent);
      // Before anything resumes a run left unfinished.
      opened.compaction.use(compactAt);
      const listed = JSON.stringify([tools, hint]);
      if (opened.tools !== listed) {
        opened.install(buzz(opened, tools, hint));
        opened.tools = listed;
      }
      if (mcp) await startMcp(opened, mcp);
      return { mcpFailed: opened.mcp?.failed ?? {} };
    },
    /** The agent's Buzz conversations: each key's Pi conversation, and the
     * newest message it has been shown. Storage opened only to be read runs
     * nothing: Pi durable resumes work only when asked for progress. */
    async places({ agent }) {
      const { harness } = await opening(agent);
      const places = (await harness.snapshot(Places, context)) ?? {};
      const bindings =
        (await harness.snapshot(GatewayRuns, context))?.places ?? {};
      return {
        places: Object.entries(places).map(([key, place]) => ({
          key,
          conversation: place.conversation,
          seen: place.seen,
          ...(bindings[key] !== undefined ? { gateway: bindings[key] } : {}),
        })),
      };
    },
    /** A page of a conversation's entries, newest first, as a transcript
     * shows them. */
    async entries({ agent, conversation, cursor }) {
      const { harness, storage } = await opening(agent);
      const found = await harness.conversation(conversation, context);
      if (!found) return { entries: [] };
      const page = await found.entries({}, PAGE, cursor, context);
      const oldest = page.items.at(-1);
      // Each noted request's own prompt entry, once Pi placed it: looked up
      // once, then kept on its notice, so a page reads no submission again.
      const noted = new Map();
      const placed = {};
      const notices = (await harness.snapshot(Notices, context)) ?? {};
      for (const [request, record] of Object.entries(notices)) {
        if (record.conversation !== found.id) continue;
        let { entry } = record;
        if (entry === undefined) {
          entry = (
            await storage.submissionByRequest(found.id, request, context)
          )?.entry;
          if (entry !== undefined) placed[request] = entry;
        }
        if (entry !== undefined) noted.set(entry, record.notice);
      }
      if (Object.keys(placed).length)
        await harness
          .commit(async (tx) => {
            const doc = await tx.doc(Notices);
            for (const [request, entry] of Object.entries(placed))
              if (doc[request]) doc[request] = { ...doc[request], entry };
          }, context)
          .catch((error) =>
            console.warn("Pi could not keep a notice's prompt entry", error),
          );
      return {
        // The session the page's oldest entry is in, however old its reset.
        ...(oldest
          ? { session: await sessionOf(storage, found.id, oldest.id) }
          : {}),
        entries: page.items.map(({ id, kind, model, data }) => ({
          id,
          kind,
          ...(noted.has(id) && { notice: noted.get(id) }),
          ...(kind === NOTICE_ENTRY && {
            notice: data.notice,
            error: data.error,
            at: data.at,
          }),
          // Pi writes this result itself for a call an abort cut off.
          ...(data?.diagnostics?.some?.((d) => d.code === "aborted") && {
            aborted: true,
          }),
          // System entries hold every tool's schema; a transcript shows none.
          ...(model && kind !== "pi.system" ? { model: model.map(slim) } : {}),
        })),
        ...(page.next ? { next: page.next } : {}),
      };
    },
    /** The native conversation snapshot used for a final publication review. */
    async protectionContext({ agent, conversation }) {
      const { harness } = await agentOf(agent);
      const found = await harness.conversation(conversation, context);
      if (!found) throw new Error("The protected conversation is unavailable");
      return structuredClone((await found.context(context)).messages);
    },
    /** The usage Pi recorded for a conversation, by `<provider>/<model>`:
     * its answers', and the requests that left no answer, such as
     * compaction's. */
    async recorded({ agent, conversation }) {
      const { harness } = await opening(agent);
      const state = await harness.snapshot(UsageDoc, conversation, context);
      return { models: state?.models ?? {} };
    },
    /** The newest message a conversation key's Pi conversation has been
     * shown; 0 when it has none yet. */
    async place({ agent, key }) {
      const { harness } = await agentOf(agent);
      const place = (await harness.snapshot(Places, context))?.[key];
      return {
        seen:
          place && (await harness.conversation(place.conversation, context))
            ? place.seen
            : 0,
      };
    },
    /** A turn for a conversation key: its Pi conversation, made the first
     * time, takes the request, or steers its run if one is working. */
    async deliver({
      agent,
      key,
      at,
      context: tools,
      reply,
      notice,
      refresh,
      gatewayTurn,
      ...turn
    }) {
      // Listed as it arrives, so an Interrupt or a Stop that comes while it
      // waits, or while it is prepared, withdraws a gateway one.
      const waiting = { request: turn.request };
      const unlist = listed(agent, key, waiting);
      let opened;
      try {
        opened = await agentOf(agent);
      } catch (error) {
        unlist();
        throw error;
      }
      if (gatewayTurn) opened.recorded.keys.add(key);
      // Before this turn waits on a run it resumes.
      opened.compaction.use(turn.compactAt);
      const prior = opened.queues.get(key);
      const delivered = (async () => {
        await prior?.catch(() => undefined);
        const { harness } = opened;
        const place = (await harness.snapshot(Places, context))?.[key];
        let conversation =
          place && (await harness.conversation(place.conversation, context));
        const fresh = !conversation;
        if (!conversation) {
          conversation = await harness.createConversation(
            { ownership: { kind: "ownerless" } },
            context,
          );
          // Recorded before it has the turn, so a host that stops before it
          // answers leaves the next one the conversation to find the turn in,
          // by its request, when it is asked again.
          await harness.commit(async (tx) => {
            const places = await tx.doc(Places);
            places[key] = {
              conversation: conversation.id,
              context: tools,
              seen: 0,
            };
          }, context);
        }
        opened.conversations.add(conversation.id);
        // The conversation's tools follow a turn only once Pi takes it, so
        // one dropped before then leaves the running turn's.
        const accept = async () => {
          // Tools must recover at this source even if the host stops after
          // acceptance, before the history watermark can advance.
          await harness.commit(async (tx) => {
            const places = await tx.doc(Places);
            places[key] = {
              conversation: conversation.id,
              context: tools,
              seen:
                places[key]?.conversation === conversation.id
                  ? places[key].seen
                  : 0,
            };
          }, context);
          return () => opened.contexts.set(conversation.id, tools);
        };
        const state = await watch(opened, conversation.id);
        // Recorded once Pi has the turn: one that could not start leaves the
        // messages it would have been shown for the next.
        const placed = async (submitted) => {
          await harness.commit(async (tx) => {
            const places = await tx.doc(Places);
            places[key] = {
              conversation: conversation.id,
              context: tools,
              seen: Math.max(at, places[key]?.seen ?? 0),
            };
          }, context);
          return submitted;
        };
        const prompt = refresh
          ? (steers) => call("prompt", { agent, request: turn.request, steers })
          : undefined;
        let bound;
        try {
          // A `new` session a host stopped partway through is done first.
          if (opened.recorded.resets.has(key))
            await resetPending(opened, conversation, key);
          // A request Pi has already is answered by its own submission, in
          // the mode it ran in: asked again, it binds and configures nothing,
          // and its prompt is not built again, so notes it would take stay
          // for the next turn. Its run, continuing, reads the memory and
          // messages it was given.
          const held = await opened.storage.submissionByRequest(
            conversation.id,
            turn.request,
            context,
          );
          if (held) {
            opened.cores.set(conversation.id, turn.core?.text);
            opened.contexts.set(conversation.id, tools);
            return placed({
              submission: held.id,
              conversation: conversation.id,
            });
          }
          // An ordinary turn, in a conversation with no gateway work, runs
          // as on main.
          if (
            !gatewayTurn &&
            !opened.recorded.conversations.has(conversation.id)
          ) {
            const { busy } = state;
            // Read before the turn is submitted: what Pi then holds decides it.
            const session =
              !busy && (await firstTurn(opened, conversation.id))
                ? await sessionOf(opened.storage, conversation.id)
                : undefined;
            if (reply || notice)
              await harness.commit(async (tx) => {
                if (reply) (await tx.doc(Replies))[turn.request] = reply;
                if (notice)
                  (await tx.doc(Notices))[turn.request] = {
                    conversation: conversation.id,
                    notice,
                  };
              }, context);
            const submitted = await submit(
              opened,
              conversation,
              turn,
              busy,
              prompt,
              accept,
            );
            if (!submitted) return false;
            if (session !== undefined) Object.assign(submitted, { session });
            return placed(submitted);
          }
          bound = await bind(opened, turn, {
            key,
            fresh,
            gatewayTurn,
            reply,
            notice,
            conversation: conversation.id,
          });
          // A run steers only with a turn of its own mode: one through the
          // gateway, or not, starts once Pi holds no work in the other mode.
          const withdrawn =
            (await settledMode(opened, conversation, state, bound, waiting)) ===
            WITHDRAWN;
          // Whether it steers is as on main: whether a run is working.
          const { busy } = state;
          const session =
            !withdrawn && !busy && (await firstTurn(opened, conversation.id))
              ? await sessionOf(opened.storage, conversation.id)
              : undefined;
          const submitted =
            !withdrawn &&
            (await submit(
              opened,
              conversation,
              turn,
              busy,
              prompt,
              accept,
              () => waiting.interrupted,
            ));
          if (!submitted) {
            // Withdrawn before Pi had it: nothing will dispatch for it, and
            // nothing answers it.
            await unbind(opened, conversation.id, turn.request, true);
            return false;
          }
          if (session !== undefined) Object.assign(submitted, { session });
          return placed(submitted);
        } catch (error) {
          // Its record goes with a turn that failed before Pi had it.
          if (bound)
            await unbind(opened, conversation.id, turn.request).catch(
              () => undefined,
            );
          // A noted turn that failed before Pi placed its prompt shows its
          // notice beside that failure, in an entry no model sees.
          if (notice)
            await conversation
              .submit(
                {
                  type: "write",
                  entry: {
                    kind: NOTICE_ENTRY,
                    data: {
                      notice,
                      error: error?.message ?? String(error),
                      at: Date.now(),
                    },
                  },
                },
                context,
              )
              .catch(() => undefined);
          throw error;
        }
      })();
      opened.queues.set(key, delivered);
      const done = () => {
        unlist();
        if (opened.queues.get(key) === delivered) opened.queues.delete(key);
      };
      void delivered.then(done, done);
      return delivered;
    },
    /** A one-off turn in a conversation of its own, with no default
     * destination for its tools. Nothing watches it: it has no other
     * requests, and no Activity. */
    async once({ agent, gatewayTurn, ...turn }) {
      const opened = await agentOf(agent);
      opened.compaction.use(turn.compactAt);
      const conversation = await opened.harness.createConversation(
        { ownership: { kind: "ownerless" } },
        context,
      );
      // Without the gateway, as on main.
      const bound =
        gatewayTurn &&
        (await bind(opened, turn, {
          gatewayTurn,
          conversation: conversation.id,
        }));
      opened.conversations.add(conversation.id);
      try {
        return await submit(opened, conversation, turn, false);
      } catch (error) {
        if (bound)
          await unbind(opened, conversation.id, turn.request).catch(
            () => undefined,
          );
        throw error;
      }
    },
    /** The requests of runs Pi has not finished, with where each one's tools
     * default to when the agent has a place for its conversation; a one-off
     * turn's has none. A host that stopped leaves them; a later delivery or
     * wait, for any conversation, continues all of them. */
    async unfinished({ agent }) {
      const opened = await agentOf(agent);
      const { submissions } = await opened.harness.inspect(context);
      const places = (await opened.harness.snapshot(Places, context)) ?? {};
      const keys = new Map(
        Object.entries(places).map(([key, place]) => [place.conversation, key]),
      );
      const replies = (await opened.harness.snapshot(Replies, context)) ?? {};
      return {
        submissions: submissions.flatMap(
          ({ id, type, conversationId, requestId }) => {
            const place = opened.contexts.get(conversationId);
            // A reset intent's write has a request id too.
            return requestId && type === "input"
              ? [
                  {
                    submission: id,
                    conversation: conversationId,
                    ...(keys.has(conversationId)
                      ? { key: keys.get(conversationId) }
                      : {}),
                    request: requestId,
                    ...(replies[requestId]
                      ? { reply: replies[requestId] }
                      : {}),
                    ...(place ? { context: place } : {}),
                  },
                ]
              : [];
          },
        ),
      };
    },
    /** Ends runs without continuing them, and without running any of Pi's
     * work first, as aborting a conversation would: a queued request is
     * withdrawn, and a placed one's run is marked aborted, which it ends with
     * once Pi runs again. */
    async drop({ agent, submissions }) {
      const { harness } = await agentOf(agent);
      const { tasks } = await harness.inspect(context);
      for (const { submission, conversation } of submissions) {
        const result = await harness.abortSubmission(
          submission,
          context,
          conversation,
        );
        if (result !== "already_placed") continue;
        for (const { record } of tasks)
          if (
            record.conversationId === conversation &&
            !record.owner &&
            !record.background
          )
            await harness.abortTask(record.id, context);
      }
    },
    /** How a request settled: its answer's text, or why it has none. */
    async wait({ agent, submission, request }) {
      // Its run is in Pi's storage: the plugin opens the agent again.
      if (failed.has(agent)) return { status: "reopen" };
      const opened = await agentOf(agent);
      const result = await settle(opened, submission);
      if (
        request &&
        (result.status === "done" || result.status === "unanswered")
      ) {
        try {
          // Its Buzz context stays while its work may still dispatch, as a
          // compaction it left: `prune` forgets it.
          await opened.harness.commit(async (tx) => {
            delete (await tx.doc(Replies))[request];
          }, context);
        } catch (error) {
          console.warn(
            "Pi could not clear a request's reply destination",
            error,
          );
        }
      }
      return result;
    },
    async abort({ agent, conversation }) {
      const { harness } = await agentOf(agent);
      await (await harness.conversation(conversation, context))?.abort(context);
    },
    /** A session control on a conversation key's Pi conversation, if it has
     * one: `interrupt` aborts its run and any compaction, `compact` summarizes
     * it and settles once the summary is placed, and `new` starts a new
     * context, shown the whole Buzz conversation at its next turn. */
    async session({ agent, key, action, gatewayTurn }) {
      // A gateway turn not yet submitted, waiting for the run this ends or
      // being prepared, is withdrawn with it, as one steered into that run
      // would end with it.
      if (action === "interrupt") withdrawPending(agent, key);
      const opened = await agentOf(agent);
      const { harness } = opened;
      const find = async () => {
        const place = (await harness.snapshot(Places, context))?.[key];
        return (
          place && (await harness.conversation(place.conversation, context))
        );
      };
      if (action === "interrupt") return (await find())?.abort(context);
      // A key with no gateway state is an ordinary agent's: as on main.
      if (!gatewayTurn && !opened.recorded.keys.has(key)) {
        const conversation = await find();
        if (!conversation) return;
        if (action === "new") {
          await conversation.reset(undefined, context);
          await harness.commit(async (tx) => {
            const places = await tx.doc(Places);
            if (places[key]) places[key] = { ...places[key], seen: 0 };
          }, context);
          return;
        }
        return compacted(
          harness,
          await conversation.compact(undefined, context),
        );
      }
      // After the key's deliveries, so none binds across the reset, and
      // one making its conversation has.
      const prior = opened.queues.get(key);
      const acted = (async () => {
        await prior?.catch(() => undefined);
        const conversation = await find();
        if (!conversation) return;
        if (action === "new") {
          // Intended in one commit with what the next turn is shown, then
          // done: a host that stops between them does it at the next. The
          // intent stays for the key's next binding, which it makes new.
          opened.recorded.resets.add(key);
          await harness.commit(async (tx) => {
            const places = await tx.doc(Places);
            if (places[key]) places[key] = { ...places[key], seen: 0 };
            (await tx.doc(GatewayRuns)).resets[key] = {
              request: `reset/${randomUUID()}`,
            };
          }, context);
          return resetPending(opened, conversation, key);
        }
        if (opened.recorded.resets.has(key))
          await resetPending(opened, conversation, key);
        // The compaction's own request, which its task's trace carries.
        const request = `manual/${randomUUID()}`;
        await bind(
          opened,
          { request },
          { key, gatewayTurn, conversation: conversation.id, manual: true },
        );
        return conversation.compact(
          undefined,
          withTelemetry(requestTelemetry(request), context),
        );
      })();
      opened.queues.set(key, acted);
      const done = () => {
        if (opened.queues.get(key) === acted) opened.queues.delete(key);
      };
      void acted.then(done, done);
      const task = await acted;
      if (action === "new" || task === undefined) return;
      return compacted(harness, task);
    },
    /** Withdraws a delivery of `request` Pi doesn't have yet, as Stop on its
     * Activity: a gateway turn waiting for a run in the other mode, or
     * being prepared, is never submitted. Any other is unchanged, and its
     * run is stopped once it has one. */
    async cancel({ agent, key, request }) {
      if (typeof request === "string") withdrawPending(agent, key, request);
    },
    /** Closes the agent's storage. Unfinished runs stay, and continue when it
     * opens again. */
    async close({ agent }) {
      const opening = agents.get(agent);
      await shut(await opening?.catch(() => undefined));
      agents.delete(agent);
      failed.delete(agent);
    },
  };

  /** Settles once compaction `task` has placed its summary. */
  async function compacted(harness, task) {
    const { outcome } = (await harness.waitForTask(task, context)).state;
    if (outcome.status === "failed") throw new Error(outcome.error.message);
    if (outcome.status !== "completed") return;
    const { submissionId } = outcome.result;
    if (submissionId !== undefined)
      await (await harness.submission(submissionId, context))?.wait(context);
  }

  async function shut(opened) {
    if (!opened) return;
    if (!opened.closing)
      opened.closing = (async () => {
        // At once, with the storage's close, inside the host's last moments;
        // a change still connecting closes its own servers when it ends.
        const servers = Promise.resolve(opened.mcpUse)
          .catch(() => undefined)
          .then(() => closeMcp(opened.mcp?.clients ?? [], MCP_CLOSE_MS));
        for (const watched of opened.watched.values())
          (await watched.catch(() => undefined))?.observation.detach();
        await opened.harness.close(context);
        await servers;
        // A compromised lock may already be released. Native execution has
        // ended above; releasing ownership is cleanup, not its acknowledgement.
        await opened.release().catch(() => undefined);
      })();
    await opened.closing;
  }

  async function handle({ id, method, params }) {
    try {
      const run = methods[method];
      if (!run) throw new Error(`Unknown method ${method}`);
      write({ id, result: (await run(params ?? {})) ?? {} });
    } catch (error) {
      write({
        id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  let stopping;
  const stop = () => {
    for (const review of reviews.values()) review.abort();
    for (const signIn of signIns.values()) signIn.abort();
    stopping ??= Promise.allSettled(
      [...agents.values()].map((opening) =>
        opening.then(shut, () => undefined),
      ),
    ).finally(exit);
    return stopping;
  };
  const lines = createInterface({ input });
  lines.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.method) void handle(message);
    else {
      const pending = calls.get(message.id);
      calls.delete(message.id);
      if (message.error) pending?.reject(new Error(message.error));
      else pending?.resolve(message.result);
    }
  });
  // The plugin closes stdin to stop the host; each agent's storage closes
  // first, so the next host can open it at once.
  lines.on("close", stop);
  notify("ready", {});
  return { stop };
}

if (process.env.BUZZ_PI_HOST === "1") {
  const dir = piDir();
  const models = builtinModels({
    credentials: new AuthFile(join(dir, "auth.json")),
  });
  models.setProvider(databricksProvider());
  const packages = await loadPackages(dir);
  for (const provider of packages.providers) models.setProvider(provider);
  for (const { source, error } of packages.errors)
    console.error(`Pi could not load the package ${source}: ${error}`);
  const { stop } = serve({ data: process.argv[1], models, packages, dir });
  process.on("SIGTERM", stop);
}
