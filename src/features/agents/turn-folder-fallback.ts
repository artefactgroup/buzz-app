import { hasEventProof, type EventData } from "../relay/events";
import { AGENT_KEY, pubkeyOf } from "./membership";
import type { AgentStore } from "./store";

type TurnConversation = Readonly<{ channelId: string; root?: string }>;

/** A single message's native agent conversation, saved only on this device. */
export type MissingFolderFallback = Readonly<{
  agent: string;
  conversation: TurnConversation;
}>;

/** The agent service binds local admission to its exact live relay session. */
export const folderFallbackAdmissions = new WeakMap<
  object,
  (event: EventData, target: MissingFolderFallback) => () => Promise<void>
>();

export function missingFolderFallback(
  input: MissingFolderFallback,
): MissingFolderFallback {
  const { agent, conversation } = input ?? {};
  if (
    typeof agent !== "string" ||
    !AGENT_KEY.test(agent) ||
    typeof conversation?.channelId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(conversation.channelId) ||
    (conversation.root !== undefined &&
      (typeof conversation.root !== "string" ||
        !/^[a-f0-9]{64}$/.test(conversation.root)))
  )
    throw new Error("A folder fallback needs an exact agent and conversation");
  const { channelId, root } = conversation;
  return Object.freeze({
    agent,
    conversation: Object.freeze({ channelId, ...(root ? { root } : {}) }),
  });
}

export function addressesFallbackAgent(
  event: EventData,
  { agent, conversation }: MissingFolderFallback,
) {
  const channels = event.tags.filter(([name]) => name === "h");
  return (
    event.kind === 9 &&
    channels.length === 1 &&
    channels[0]?.[1] === conversation.channelId &&
    event.tags.some(
      ([name, value]) => name === "p" && value === pubkeyOf(agent),
    ) &&
    !event.tags.some(([name]) => name === "relayed-from")
  );
}

const storageKey = (scope: string, id: string) =>
  `buzz.agents.turn-folder-fallback.v1:${JSON.stringify([scope, id])}`;
const targetValue = ({ agent, conversation }: MissingFolderFallback) =>
  JSON.stringify([agent, conversation.channelId, conversation.root ?? null]);

/** First writer wins. An outbox retry can only save the same authorization. */
export async function saveFolderFallback(
  store: AgentStore,
  scope: string,
  event: EventData,
  target: MissingFolderFallback,
) {
  const value = targetValue(target);
  if ((await store.add(storageKey(scope, event.id), value)) !== value)
    throw new Error("The message's saved folder fallback target changed");
}

export async function hasFolderFallback(
  store: AgentStore,
  {
    scope,
    event,
    owner,
  }: Readonly<{ scope: string; event: EventData; owner: string }>,
  target: MissingFolderFallback,
) {
  if (
    event.pubkey !== owner ||
    !hasEventProof(event) ||
    !addressesFallbackAgent(event, target)
  )
    return false;
  const key = storageKey(scope, event.id);
  const prefix = `[${JSON.stringify(target.agent)},`;
  const saved = await store.read(key).catch(() => {
    if (store.get(key)?.startsWith(prefix))
      throw new TurnFolderError("fallback-session-unavailable");
    return null;
  });
  if (saved === null) return false;
  // Another addressed agent runs under its ordinary policy.
  if (!saved.startsWith(prefix)) return false;
  if (saved !== targetValue(target))
    throw new TurnFolderError("folder-fallback-target-changed");
  return true;
}

const failureMessage = {
  "assigned-folder-unavailable":
    "The assigned conversation folder could not be verified. Check it and retry.",
  "fallback-workspace-unavailable":
    "The agent workspace could not be verified. Check it and retry.",
  "fallback-session-unavailable":
    "The agent could not start this turn. Check its configuration and retry.",
  "folder-fallback-target-changed":
    "The message's agent conversation changed. Review it and send a new message.",
} as const;
export type TurnFolderErrorCode = keyof typeof failureMessage;

export function isTurnFolderErrorCode(
  value: unknown,
): value is TurnFolderErrorCode {
  return typeof value === "string" && Object.hasOwn(failureMessage, value);
}

export class TurnFolderError extends Error {
  constructor(readonly code: TurnFolderErrorCode) {
    super(failureMessage[code]);
  }
}

export type TurnFolder = Readonly<{
  cwd: string;
  home?: string;
  fallback?: true;
}>;

/** Check again after verifying the workspace so a restored folder wins. */
export async function resolveTurnFolder(
  probe: (path: string) => Promise<string | null>,
  assigned: string,
  workspace: string,
): Promise<TurnFolder> {
  const check = async (path: string, code: TurnFolderErrorCode) => {
    try {
      const found = await probe(path);
      if (found === null || (typeof found === "string" && found)) return found;
    } catch {
      // Errors from this boundary can contain a filesystem path.
    }
    throw new TurnFolderError(code);
  };
  const folder = await check(assigned, "assigned-folder-unavailable");
  if (folder !== null) return { cwd: folder, home: workspace };
  const verified = await check(workspace, "fallback-workspace-unavailable");
  if (!verified) throw new TurnFolderError("fallback-workspace-unavailable");
  const restored = await check(assigned, "assigned-folder-unavailable");
  return restored === null
    ? { cwd: verified, fallback: true }
    : { cwd: restored, home: workspace };
}
