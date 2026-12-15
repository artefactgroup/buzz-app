import { COMMUNITY_SESSION } from "../agent-harness/session-scope";
import type { ChannelSummary } from "../relay/contracts";
import type { RelayEvent } from "../relay/events";
import { compareMessages, eventMs } from "../relay/message-order";
import type { RelayData } from "../relay/service";
import { conversationKey } from "./conversation-folders";
import { localSkills } from "./local-skills";
import type { AgentKey } from "./membership";
import {
  type ModelRouteContext,
  noteConversationTurn,
  noteRoutedTurn,
  previousRoutedTurn,
  type RouteAttachment,
  type RoutedPick,
  type RouteMessage,
  routeOf,
  routesFor,
  routeTurn,
  type TurnPick,
  turnRoute,
} from "./model-routes";
import { fromOwner as ownerSent, workflowOf } from "./owner-attestation";
import { ownerReads, readyAgentReads, workflowMarked } from "./reads";
import { onAutomatic } from "./recommended";
import type {
  Agent,
  Models,
  RegisteredAgentType,
  SessionPlace,
  Trigger,
} from "./types";

export const MODEL_FIELDS = ["model", "provider", "effort"] as const;

/** Whether an agent's turns can run on a model route: hosted, or on another
 * execution target, it runs on that one's models. */
export const routable = (agent: Pick<Agent, "place" | "executionBinding">) =>
  agent.place !== "hosted" && !agent.executionBinding;

/** Earlier thread messages a model router may read. */
const ROUTE_HISTORY = 20;
/** The most prompt text a model router is given. */
const ROUTE_PROMPT_CHARS = 48_000;
/** Where a routed turn runs, as its router reads it. */
type RoutePlace = Readonly<{
  /** The conversation as its harness keys the session. */
  key?: string;
  conversation?: ModelRouteContext["conversation"];
  thread: boolean;
  /** Its history is the channel's: a top-level message in a DM, a Solo chat
   * or a channel session. */
  channelHistory: boolean;
}>;
/** The files a message attaches, from its `imeta` tags. */
function attachmentsOf(event: RelayEvent): RouteAttachment[] {
  return event.tags.flatMap((tag) => {
    if (tag[0] !== "imeta") return [];
    const fields = new Map(
      tag.slice(1).flatMap((entry) => {
        const space = entry.indexOf(" ");
        return space > 0
          ? [[entry.slice(0, space), entry.slice(space + 1).trim()] as const]
          : [];
      }),
    );
    const name = fields.get("filename") || fields.get("alt");
    const type = fields.get("m");
    const size = Number(fields.get("size"));
    return [
      {
        ...(name && { name }),
        ...(type && { type }),
        ...(Number.isSafeInteger(size) && size >= 0 && { size }),
      },
    ];
  });
}
/** What started a turn, as a model router reads it. */
function routeTrigger(trigger: Trigger): ModelRouteContext["trigger"] {
  if (trigger.type === "plugin")
    return "from" in trigger ? "handoff" : "plugin";
  return trigger.type;
}
/** What a turn asks, as a model router reads it. */
function promptOf(trigger: Trigger) {
  const text =
    trigger.type === "mention" || trigger.type === "watch"
      ? trigger.event.content
      : trigger.type === "catch-up"
        ? trigger.events.map(({ event }) => event.content).join("\n\n")
        : trigger.type === "timer"
          ? trigger.timer.prompt
          : trigger.text;
  return text.slice(-ROUTE_PROMPT_CHARS);
}

export type ModelRoutingDeps = Readonly<{
  ownModels: ReadonlyMap<string, (agent: Agent) => Models | Promise<Models>>;
  relay(key: AgentKey): RelayData | undefined;
  channelOf(
    agent: Agent,
    event: Pick<RelayEvent, "tags">,
  ): ChannelSummary | undefined;
  sessionPlace(
    agent: Agent,
    type: RegisteredAgentType,
    place: SessionPlace,
  ): { community?: true; channelId: string; root?: string };
  conversationFolder(key: AgentKey, place: SessionPlace): string | undefined;
}>;

/** How a turn's model is chosen when the agent runs on a model route:
 * undefined when `pick` holds (no route, an explicit model pick, an agent
 * that runs elsewhere, or a mention its owner didn't send). */
export async function resolveModelRoute(
  deps: ModelRoutingDeps,
  agent: Agent,
  type: RegisteredAgentType,
  trigger: Trigger,
  place: SessionPlace | undefined,
  pick: TurnPick,
  signal: AbortSignal,
): Promise<((signal: AbortSignal) => Promise<RoutedPick>) | undefined> {
  const models = deps.ownModels.get(type.key) ?? type.models;
  if (!routable(agent)) return undefined;
  if (!routesFor(type.id).routes.length || !models) return undefined;
  if (pick.model && !routeOf(pick.model)) return undefined;
  // The router reads the prompt and the thread: only for a mention the
  // harness will act on.
  if (
    trigger.type === "mention" &&
    !(await ownerMention(deps, agent, trigger.event, place?.channelId, signal))
  )
    return undefined;
  let offered: Models;
  try {
    offered = await models(agent);
  } catch (error) {
    console.warn(`Agent type ${type.key} could not list its models`, error);
    return undefined;
  }
  const automatic = onAutomatic(agent.config, type.id);
  if (
    !turnRoute({
      harness: type.id,
      pick,
      current: offered.current,
      automatic,
    })
  )
    return undefined;
  // Where it runs, for its history, its context and its turn.
  const where = routePlace(deps, agent, type, trigger, place);
  return async (selection) => {
    const chosen = await routeTurn({
      harness: type.id,
      pick,
      current: offered.current,
      automatic,
      models: offered.models,
      request: {
        agent: { pubkey: agent.pubkey, name: agent.name },
        prompt: promptOf(trigger),
        history: (read) =>
          routeHistory(deps, agent, trigger, place, where, read),
        context: () => routeContext(deps, agent, type, trigger, place, where),
      },
      signal: selection,
    });
    if (!chosen.routed) return chosen;
    const channelId = place?.channelId;
    noteRoutedTurn(agent.pubkey, chosen.routed, {
      ...(channelId && { channelId }),
      // As every owner-facing view of an agent's conversations checks.
      ownerReadable: () =>
        !!channelId &&
        ownerReads(
          deps.relay(agent.key),
          agent.pubkey,
          agent.owner,
        )?.ownerReadable(channelId) === true,
    });
    const { key } = where;
    return key
      ? {
          ...chosen,
          ended: noteConversationTurn(
            agent.pubkey,
            key,
            chosen.routed.route.id,
            chosen,
          ),
        }
      : chosen;
  };
}

/** Whether `event` directs the agent as its owner's, as every harness
 * checks before it acts on a mention. */
async function ownerMention(
  deps: ModelRoutingDeps,
  agent: Agent,
  event: RelayEvent,
  channelId: string | undefined,
  signal: AbortSignal,
) {
  const relay = deps.relay(agent.key);
  try {
    // A workflow's mention waits out a reconnect, as the harness's does.
    const reads = workflowMarked(event, agent.owner)
      ? await readyAgentReads(relay, agent, signal, channelId)
      : ownerReads(relay, agent.pubkey);
    return await ownerSent(event, agent.owner, workflowOf(reads, agent.pubkey));
  } catch (error) {
    signal.throwIfAborted();
    console.warn("A mention's owner could not be checked for its route", error);
    return false;
  }
}

/** Where a routed turn runs: its conversation's kind, and the key its
 * harness keys the session by (`sessionPlace`). */
function routePlace(
  deps: ModelRoutingDeps,
  agent: Agent,
  type: RegisteredAgentType,
  trigger: Trigger,
  place: SessionPlace | undefined,
): RoutePlace {
  if (!place) return { thread: false, channelHistory: false };
  const summary = deps.channelOf(agent, {
    tags: [["h", place.channelId]],
  });
  const session = deps.sessionPlace(agent, type, place);
  const current = trigger.type === "mention" ? trigger.event.id : undefined;
  const thread = !!place.root && place.root !== current;
  return {
    key: session.community
      ? COMMUNITY_SESSION
      : conversationKey(session.channelId, session.root),
    ...(summary && {
      conversation:
        summary.channelType === "dm"
          ? "dm"
          : summary.channelType === "solo"
            ? "solo"
            : "channel",
    }),
    thread,
    // The session is the whole channel's, or the community's.
    channelHistory: !thread && !session.root,
  };
}

/** What the host holds about a routed turn beyond its prompt and thread,
 * read only if its router asks. Nothing here asks another service. */
async function routeContext(
  deps: ModelRoutingDeps,
  agent: Agent,
  type: RegisteredAgentType,
  trigger: Trigger,
  place: SessionPlace | undefined,
  where: RoutePlace,
): Promise<ModelRouteContext> {
  const config = agent.config as {
    instructions?: unknown;
    workspace?: unknown;
  };
  const text = (value: unknown) =>
    typeof value === "string" && value.trim() ? value : undefined;
  const instructions = text(config.instructions);
  const workspace = text(config.workspace)?.trim();
  const folder = place && deps.conversationFolder(agent.key, place);
  const skills = await localSkills(type.skillFolders ?? []).catch(
    (error: unknown) => {
      console.warn("A model route could not list the agent's skills", error);
      return [];
    },
  );
  const events =
    trigger.type === "mention" || trigger.type === "watch"
      ? [trigger.event]
      : trigger.type === "catch-up"
        ? trigger.events.map(({ event }) => event)
        : [];
  const previous = where.key && previousRoutedTurn(agent.pubkey, where.key);
  return {
    trigger: routeTrigger(trigger),
    ...(where.conversation && { conversation: where.conversation }),
    ...(where.thread && { thread: true as const }),
    ...(where.channelHistory && { channelHistory: true as const }),
    ...(instructions && { instructions }),
    skills: skills.map(({ name, description }) => ({ name, description })),
    ...(workspace && { workspace }),
    ...(folder && { folder }),
    attachments: events.flatMap(attachmentsOf),
    ...(previous && { previous }),
  };
}

/** The conversation before a routed turn's message, oldest first: at
 * most ROUTE_HISTORY messages of its thread, or of its channel when that
 * is the conversation (`RoutePlace.channelHistory`). Read once and only
 * if its router asks. */
async function routeHistory(
  deps: ModelRoutingDeps,
  agent: Agent,
  trigger: Trigger,
  place: SessionPlace | undefined,
  where: RoutePlace,
  signal: AbortSignal,
): Promise<readonly RouteMessage[]> {
  const reads = ownerReads(deps.relay(agent.key), agent.pubkey);
  const root = place?.root;
  if (!reads || !place || (!root && !where.channelHistory)) return [];
  // Only what came before the turn's message: a reply since, say while
  // the turn queued, is not the conversation it was asked in.
  const anchor =
    trigger.type === "mention" || trigger.type === "watch"
      ? trigger.event
      : undefined;
  const until = anchor && { until: anchor.created_at };
  const events = await reads.read(
    where.channelHistory || !root
      ? [
          {
            kinds: [9, 40002],
            "#h": [place.channelId],
            // The current message and the ones before it.
            ...until,
            limit: ROUTE_HISTORY + 1,
          },
        ]
      : [
          { ids: [root], "#h": [place.channelId], limit: 1 },
          {
            kinds: [9, 40002],
            "#h": [place.channelId],
            "#e": [root],
            ...until,
            limit: ROUTE_HISTORY + 1,
          },
        ],
    signal,
  );
  const order = (event: Pick<RelayEvent, "id" | "created_at" | "tags">) => ({
    id: event.id,
    createdAt: event.created_at,
    createdAtMs: eventMs(event),
  });
  const cutoff = anchor && order(anchor);
  return [...new Map(events.map((event) => [event.id, event])).values()]
    .filter(
      (event) =>
        event.id !== anchor?.id &&
        (!cutoff || compareMessages(order(event), cutoff) < 0),
    )
    .sort((a, b) => compareMessages(order(a), order(b)))
    .slice(-ROUTE_HISTORY)
    .map((event) => ({
      pubkey: event.pubkey,
      content: event.content,
      createdAt: event.created_at,
    }));
}
