import { routesGeneration, subscribeRoutes } from "./model-routes";
import { onAutomatic } from "./recommended";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ChannelQueries } from "../relay/contracts";
import type { ChannelChoice } from "./attention";
import type { Agents, Models, SessionPlace, SessionState } from "./service";
import {
  type InstructionBlocks,
  type InstructionSources,
  instructionBlocks,
  readInstructionCanvas,
  readInstructionMemory,
} from "../agent-harness/instruction-blocks";
import type { OwnerCanvas } from "../agent-harness/project";

const noSubscribe = () => () => {};
const none = () => undefined;

/** The selected community's agents and the registered types. */
export function useAgents(agents: Agents) {
  const snapshot = useSyncExternalStore(
    agents.subscribe,
    agents.snapshot,
    agents.snapshot,
  );
  const types = useSyncExternalStore(
    agents.subscribe,
    agents.types,
    agents.types,
  );
  return { snapshot, types };
}

/** Agents' snapshot, or undefined without it. */
export function useAgentsSnapshot(agents: Agents | undefined) {
  const subscribe = agents?.subscribe ?? noSubscribe;
  const snapshot = agents?.snapshot ?? none;
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
const noTeams: readonly never[] = Object.freeze([]);
/** The owner's teams on this device, or none without Agents. */
export const useTeams = (agents: Agents | undefined) =>
  useAgentsSnapshot(agents)?.teams ?? noTeams;

/** The agent at `pubkey`, with its type when that is registered. A saved
 * agent whose type plugin is disabled or reloading is still an agent. */
export function useAgent(agents: Agents | undefined, pubkey: string) {
  const subscribe = agents?.subscribe ?? noSubscribe;
  const agent = useSyncExternalStore(
    subscribe,
    agents ? () => agents.find(pubkey) : none,
    agents ? () => agents.find(pubkey) : none,
  );
  const type = useSyncExternalStore(
    subscribe,
    agents && agent
      ? () => agents.types().find((type) => type.key === agent.type)
      : none,
    none,
  );
  return agent ? { agent, type } : undefined;
}

const EMPTY_TYPES = [] as const;
const noTypes = () => EMPTY_TYPES;

/** The state of the targeted harness sessions. Any compaction blocks a send
 * to those targets; ordinary active turns keep accepting steering. */
export function useSessionState(
  agents: Agents | undefined,
  pubkeys: readonly string[],
  place: SessionPlace,
): SessionState {
  const types = useSyncExternalStore(
    agents?.subscribe ?? noSubscribe,
    agents?.types ?? noTypes,
    noTypes,
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      const stops = [
        agents?.subscribe(listener),
        ...types.map((type) => type.sessionControls?.subscribe(listener)),
      ];
      return () => {
        for (const stop of stops) stop?.();
      };
    },
    [agents, types],
  );
  return useSyncExternalStore(
    subscribe,
    () => {
      // The selected community's agents, by their membership there.
      const states = pubkeys.map((pubkey) => {
        const key = agents?.find(pubkey)?.key;
        return (key && agents?.sessionState(key, place)) || "unavailable";
      });
      if (states.includes("compacting")) return "compacting";
      if (states.includes("active")) return "active";
      return states.length && states.every((state) => state === "idle")
        ? "idle"
        : "unavailable";
    },
    () => "unavailable",
  );
}

/** The app's Agents, for surfaces such as the composer that plugins do not own. */
export const AgentsContext = createContext<Agents | undefined>(undefined);

export const MentionModelsContext = createContext<
  | ((pubkeys: readonly string[]) => Promise<readonly MentionModelChoice[]>)
  | undefined
>(undefined);

export type MentionModelChoice = Models &
  Readonly<{
    pubkey: string;
    name: string;
    loading?: boolean;
    failed?: boolean;
    /** Its type offers immediate controls for sessions of this scope. */
    session?: "thread" | "channel" | "community";
    /** On Automatic (Recommended): only its session controls are offered. */
    automatic?: true;
  }>;
/** Model catalogs and session actions for the viewer's mentioned agents.
 * A single model still validates saved picks even when no control is needed. */
export function useMentionModels(
  pubkeys: readonly string[],
  retry = 0,
): readonly MentionModelChoice[] {
  const remote = useContext(MentionModelsContext);
  const agents = useContext(AgentsContext);
  const subscribe = agents?.subscribe ?? noSubscribe;
  const snapshot = useSyncExternalStore(
    subscribe,
    agents ? agents.snapshot : none,
    none,
  );
  const types = useSyncExternalStore(
    subscribe,
    agents ? agents.types : none,
    none,
  );
  // A plugin that adds, changes or removes a model route lists again, so
  // only routes that run are offered. The previous list stays meanwhile.
  const routes = useSyncExternalStore(
    subscribeRoutes,
    routesGeneration,
    routesGeneration,
  );
  const key = [...new Set(pubkeys)].join(":");
  const [resolved, setResolved] = useState<{
    remote: typeof remote;
    snapshot: typeof snapshot;
    types: typeof types;
    key: string;
    retry: number;
    choices: readonly MentionModelChoice[];
  }>();
  useEffect(() => {
    void routes;
    let current = true;
    void (
      remote
        ? remote(key ? key.split(":") : []).catch(() => [])
        : Promise.all(
            key
              .split(":")
              .map(async (pubkey): Promise<MentionModelChoice[]> => {
                const agent = snapshot?.agents.find(
                  (item) => item.pubkey === pubkey,
                );
                const type =
                  agent && types?.find((item) => item.key === agent.type);
                if (!agent || !type) return [];
                const session = type.sessionControls?.scope(agent);
                // It runs on the recommendation: no model or effort to pick,
                // only its session controls, if any.
                if (onAutomatic(agent.config, type.id))
                  return session
                    ? [
                        {
                          pubkey,
                          name: agent.name,
                          current: "",
                          models: [],
                          automatic: true,
                          session,
                        },
                      ]
                    : [];
                let found: Models = { current: "", models: [] };
                let failed = false;
                try {
                  if (type.models) found = await type.models(agent);
                } catch (error) {
                  failed = true;
                  console.warn(
                    `Agent type ${type.key} could not list its models`,
                    error,
                  );
                }
                return failed || type.models || found.models.length || session
                  ? [
                      {
                        pubkey,
                        name: agent.name,
                        ...found,
                        ...(failed ? { failed } : {}),
                        ...(session ? { session } : {}),
                      },
                    ]
                  : [];
              }),
          ).then((choices) => choices.flat())
    ).then((choices) => {
      if (current)
        setResolved({ remote, snapshot, types, key, retry, choices });
    });
    return () => {
      current = false;
    };
  }, [snapshot, types, key, remote, retry, routes]);
  // Never offer a previous agent/config's choices while the new lookup settles.
  return resolved?.remote === remote &&
    resolved?.snapshot === snapshot &&
    resolved?.types === types &&
    resolved?.key === key &&
    resolved?.retry === retry
    ? resolved.choices
    : key.split(":").flatMap((pubkey) => {
        const agent = snapshot?.agents.find((item) => item.pubkey === pubkey);
        const type = agent && types?.find((item) => item.key === agent.type);
        const session = agent && type?.sessionControls?.scope(agent);
        return agent && (type?.models || session)
          ? [
              {
                pubkey,
                name: agent.name,
                current: "",
                models: [],
                loading: true,
                ...(session ? { session } : {}),
              },
            ]
          : [];
      });
}

const noList = () => undefined;
/** Channels a watch can be scoped to, by name, from the viewer's joined roster. */
export function useChannelChoices(
  queries: ChannelQueries | undefined,
): readonly ChannelChoice[] {
  useEffect(() => queries?.ensureList(), [queries]);
  const list = useSyncExternalStore(
    queries?.subscribeList ?? noSubscribe,
    queries?.list ?? noList,
    queries?.list ?? noList,
  );
  return useMemo(
    () =>
      (list?.channels ?? [])
        .filter((channel) => !channel.readOnly)
        .map(({ id, name }) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [list],
  );
}

/** The host's reads of what each local agent's next turn carries, for the
 * composer's instructions control; absent where the app does not run agents
 * (the composer then shows no control). Not part of the plugin API. */
export type InstructionReader = Readonly<{
  sources(
    pubkey: string,
    place: SessionPlace,
  ): InstructionSources | "remote" | undefined;
  subscribe(listener: () => void): () => void;
  /** A plugin's name, as Settings shows it. */
  pluginName(id: string): string;
}>;
export const InstructionReaderContext = createContext<
  InstructionReader | undefined
>(undefined);

/** Each chat's Canvas as an agent's turn last read it, by agent and place,
 * and each agent's `core` memory, by membership (it differs by community):
 * null for none. Kept across mounts, so the badge shows at once. */
const canvases = new Map<string, OwnerCanvas | null>();
const memories = new Map<string, string | null>();
/** The reads still going, by cache and key. */
const reading = new Set<string>();
/** Those asked for again while still going. */
const stale = new Set<string>();
/** Every mounted reader, told when a read changes a cache. */
const listeners = new Set<() => void>();

/** Reads `key` into `cache` the first time, and again when `again`. A read
 * asked for again while it runs reads once more after it settles, so the
 * newer value wins; one that gives undefined (not read in time) keeps what
 * the last read gave. */
function readInto<T>(
  cache: Map<string, T>,
  key: string,
  again: boolean,
  read: () => Promise<T | undefined>,
) {
  if (cache.has(key) && !again) return;
  const id = `${cache === canvases ? "canvas" : "memory"}\0${key}`;
  if (reading.has(id)) {
    if (again) stale.add(id);
    return;
  }
  const start = () => {
    reading.add(id);
    void read()
      .then((value) => {
        if (value === undefined || cache.get(key) === value) return;
        cache.set(key, value);
        for (const listener of listeners) listener();
      })
      .finally(() => {
        reading.delete(id);
        if (stale.delete(id)) start();
      });
  };
  start();
}
const placeKey = (pubkey: string, { channelId, root }: SessionPlace) =>
  JSON.stringify([pubkey, channelId, root ?? ""]);

export type AgentInstructionBlocks = Readonly<{
  pubkey: string;
  /** Undefined when the agent runs elsewhere, so its blocks are unknown. */
  blocks?: InstructionBlocks;
}>;
type Read = Readonly<{
  pubkey: string;
  sources: InstructionSources | "remote";
}>;

/** The instruction blocks each of `pubkeys`' next turn in `place` carries,
 * read at once from what this device knows, its Canvas and memory as last
 * read. `refresh` reads everything again, those included. */
export function useInstructionBlocks(
  pubkeys: readonly string[],
  place: SessionPlace,
) {
  const reader = useContext(InstructionReaderContext);
  const [version, setVersion] = useState(0);
  const bump = useCallback(() => setVersion((value) => value + 1), []);
  useEffect(() => reader?.subscribe(bump), [reader, bump]);
  useEffect(() => {
    listeners.add(bump);
    return () => void listeners.delete(bump);
  }, [bump]);
  const key = [...new Set(pubkeys)].join(":");
  const { channelId, root } = place;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` reads the sources again.
  const sources = useMemo(
    () =>
      // Only the owner's agents: anyone else tagged carries nothing to show.
      (key ? key.split(":") : []).flatMap((pubkey): Read[] => {
        const read = reader?.sources(pubkey, {
          channelId,
          ...(root && { root }),
        });
        return read ? [{ pubkey, sources: read }] : [];
      }),
    [reader, key, channelId, root, version],
  );
  const [asked, setAsked] = useState(0);
  const handled = useRef(0);
  // Reads each Solo chat's Canvas the first time and again on `refresh`.
  // Memory is read again each time the sources are: the host answers from
  // its own copy, which turns keep current, and a read that finds it changed
  // re-renders every reader.
  useEffect(() => {
    const again = handled.current !== asked;
    handled.current = asked;
    for (const entry of sources) {
      if (entry.sources === "remote") continue;
      const read = entry.sources;
      readInto(memories, read.member, true, () => readInstructionMemory(read));
      if (read.solo)
        readInto(
          canvases,
          placeKey(entry.pubkey, { channelId, ...(root && { root }) }),
          again,
          () => readInstructionCanvas(read),
        );
    }
  }, [sources, asked, channelId, root]);
  const agents = useMemo<readonly AgentInstructionBlocks[]>(
    () =>
      sources.map(({ pubkey, sources: read }) => {
        if (read === "remote") return { pubkey };
        const cached = placeKey(pubkey, { channelId, ...(root && { root }) });
        return {
          pubkey,
          blocks: instructionBlocks(
            read,
            canvases.get(cached),
            memories.get(read.member),
          ),
        };
      }),
    // `sources` is read again after each Canvas or memory read.
    [sources, channelId, root],
  );
  const refresh = useCallback(() => {
    bump();
    setAsked((value) => value + 1);
  }, [bump]);
  return { agents, refresh, pluginName: reader?.pluginName ?? String };
}
