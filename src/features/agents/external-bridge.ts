import type { Context } from "@deepseek-ai/cordis";
import { appClient } from "../../buzz-mcp/app-client";
import { connectMcp } from "../../buzz-mcp/connection";
import { respondExternal } from "../../buzz-mcp/external";
import type { AddedTool } from "../../buzz-mcp/session-tools";
import { isBundledOwner } from "../../plugins/provenance";
import { communityDestination, relayOrigin } from "../communities/destination";
import type { HostMcpServer } from "../host/service";
import type { RelayData } from "../relay/service";
import { type ExternalScope, externalMcpEnabled } from "./external-connection";
import type { AgentKey } from "./membership";
import { ownerReads } from "./reads";
import type {
  Agent,
  AgentCommunities,
  AgentHandoff,
  AgentHandle,
  RegisteredAgentType,
} from "./types";

export type ExternalBridgeDeps = Readonly<{
  ctx: Context;
  communities: AgentCommunities;
  runnerHandle(key: AgentKey): AgentHandle | undefined;
  relay(key: AgentKey): RelayData | undefined;
  agent(key: AgentKey): Agent | undefined;
  subscribe(listener: () => void): () => void;
  types(): readonly RegisteredAgentType[];
  tools(key: AgentKey): readonly AddedTool[];
}>;

/** Authorizes and bridges a local desktop MCP server for an external client acting as an agent. */
export async function connectExternalAgent(
  deps: ExternalBridgeDeps,
  key: AgentKey,
  signal: AbortSignal,
  connected: () => void,
  scopes: readonly ExternalScope[],
): Promise<HostMcpServer> {
  // Only the bundled agents plugin: a plugin can name any owner id through
  // `ctx.extend`, and the run handle below carries host-only capabilities.
  const owner = deps.ctx.pluginOwner;
  if (!owner || !isBundledOwner(owner) || owner.id !== "buzz.agents")
    throw new Error("Authorize external apps in Buzz.");
  const host = deps.ctx.host;
  if (!host?.serveMcp)
    throw new Error("External connections require Buzz desktop.");
  // A run's handle: the app acts as the agent itself, with its settings,
  // plugin requests and handoff, not as a plugin acting through it. Its
  // wakes say they came from the app, not from the agent's conversations.
  const run = deps.runnerHandle(key);
  if (!run) throw new Error("This agent is not running in this copy of Buzz.");
  // Workspace filing is for local turns, not an external app's run authority.
  const { workspaces: _, ...external } = run;
  const { handoff } = external;
  const handle: AgentHandle = {
    ...external,
    ...(handoff && {
      handoff: ({ from: _, ...wake }: AgentHandoff) =>
        handoff({ ...wake, from: { external: true } }),
    }),
  };
  if (handle.protection)
    throw new Error("Protected agents cannot use external connections.");
  const relay = deps.relay(key);
  const session = relay?.snapshot().session;
  const agent = deps.agent(key);
  const source = ownerReads(relay, handle.pubkey);
  const selected = deps.communities.snapshot();
  if (!externalMcpEnabled(selected.selected))
    throw new Error("External apps are not enabled for this community.");
  if (
    !source ||
    !relay ||
    !session ||
    !agent ||
    !selected.selected ||
    selected.viewer !== handle.owner ||
    relayOrigin(selected.selected) !== relayOrigin(agent.relay)
  )
    throw new Error("Select this agent's connected community first.");
  const approvedViewer = selected.viewer;
  const approvedCommunity = communityDestination(selected.selected).url;
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal]);
  const check = () => {
    lifetime.throwIfAborted();
    handle.attention.enabled();
    const current = deps.communities.snapshot();
    if (
      current.viewer !== selected.viewer ||
      current.selected !== selected.selected ||
      !externalMcpEnabled(current.selected) ||
      ownerReads(deps.relay(key), handle.pubkey)?.connection !==
        source.connection ||
      !session.agentChoices
        .snapshot()
        .selectable.some((agent) => agent.pubkey === handle.pubkey)
    )
      throw new Error(
        "The external connection has ended. Authorize the external app again in Buzz.",
      );
  };
  const changed = () => {
    try {
      check();
    } catch {
      controller.abort();
    }
  };
  const stops = [
    deps.subscribe(changed),
    deps.communities.subscribe(changed),
    relay.subscribe(changed),
    session.agentChoices.subscribe(changed),
  ];
  const release = () => {
    for (const stop of stops) stop();
  };
  try {
    check();
    const server = await connectMcp(
      host.serveMcp.bind(host),
      (signal) => {
        const client = appClient(handle, {
          signal,
          check,
          relayAuthor: source.relayAuthor?.(),
          signingAuthority: source.workflowAuthority() ?? null,
          searchFrom: source.searchFrom?.(),
          // Where the agent's type reads them outside its turns, if it can.
          read: async (path) => {
            const current = deps.agent(key);
            const read =
              current &&
              !current.protection &&
              deps.types().find((type) => type.key === current.type)?.readFile;
            if (!read) throw new Error(`This agent cannot read ${path}`);
            const bytes = await read(current, path, signal);
            if (deps.agent(key)?.protection)
              throw new Error(
                "Protected agents cannot use external connections.",
              );
            return bytes;
          },
          memories: (slug, strong) =>
            source.memoryListing(signal, slug, strong),
        });
        return (message) => {
          check();
          return respondExternal(client, message, connected, scopes, () =>
            deps.tools(key),
          );
        };
      },
      lifetime,
    );
    void server.closed.then(release);
    const authorize = server.authorize;
    return Object.freeze({
      ...server,
      ...(authorize
        ? {
            authorize: (
              request: import("../host/service").McpAuthorization,
            ) => {
              check();
              const { durable_client, ...nativeRequest } = request;
              if (durable_client)
                nativeRequest.approval = {
                  client: durable_client,
                  viewer: approvedViewer,
                  agent: key,
                  community: approvedCommunity,
                  scopes,
                };
              if (
                request.approval &&
                (request.approval.viewer !== selected.viewer ||
                  request.approval.agent !== key ||
                  request.approval.community !== approvedCommunity ||
                  JSON.stringify(request.approval.scopes) !==
                    JSON.stringify(scopes))
              )
                throw new Error(
                  "Buzz approval does not match the selected identity and access.",
                );
              return authorize(nativeRequest);
            },
          }
        : {}),
    });
  } catch (error) {
    release();
    throw error;
  }
}
