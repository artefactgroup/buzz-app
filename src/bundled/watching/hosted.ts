import * as React from "react";
import type {
  HostedAttention,
  HostedAttentionRead,
} from "../../features/agents/types";
import type { Context } from "../../plugins/author";

export type HostedRead = Readonly<{
  /** The host's read key, which names its session, agent type and community. */
  key: string;
  /** The last answer, kept through a failed read after it. */
  result?: HostedAttention | undefined;
  /** The last failure, kept while the next read is in flight. */
  error?: unknown;
  loading: boolean;
  at: number;
  controller?: AbortController;
}>;
type Member = Readonly<{ key: string }>;

const FRESH_MS = 60_000;

/** Hosted agents' attention, read again on access after a minute. */
export function createHostedAttention(agents: Context["agents"]) {
  const reads = new Map<string, HostedRead>();
  const listeners = new Set<() => void>();
  let disposed = false;

  // An answer is dropped once its agent's read key changes.
  function sourceOf(agent: Member): HostedAttentionRead | undefined {
    const source = disposed ? undefined : agents.hostedAttention(agent.key);
    const read = reads.get(agent.key);
    if (read && read.key !== source?.key) {
      read.controller?.abort();
      reads.delete(agent.key);
    }
    return source;
  }

  function put(agent: Member, read: HostedRead) {
    reads.set(agent.key, read);
    for (const listener of listeners) listener();
  }

  function load(
    agent: Member,
    source: HostedAttentionRead,
    { restart = false, reasked = false } = {},
  ) {
    const prior = reads.get(agent.key);
    if (disposed || (prior?.loading && !restart)) return;
    prior?.controller?.abort();
    const controller = new AbortController();
    // The last result and failure stay through the read, so Retry stays mounted.
    const { result: kept, error: failed } = prior ?? {};
    const { key } = source;
    put(agent, {
      key,
      result: kept,
      error: failed,
      loading: true,
      at: Date.now(),
      controller,
    });
    // A provider may throw before it returns a promise.
    new Promise<HostedAttention>((resolve) =>
      resolve(source.read(controller.signal)),
    )
      .then(
        (result): Partial<HostedRead> => ({ result }),
        (error: unknown) => ({ result: kept, error }),
      )
      .then((next) => {
        if (controller.signal.aborted) return;
        // A stale handle rejects with an AbortError: ask once for a fresh one.
        if ((next.error as { name?: unknown } | null)?.name === "AbortError") {
          const fresh = !reasked && sourceOf(agent);
          if (fresh)
            return load(agent, fresh, { restart: true, reasked: true });
          next = {
            result: kept,
            error: new Error("Reading this agent's attention was interrupted."),
          };
        }
        put(agent, { key, loading: false, at: Date.now(), ...next });
      });
  }

  function current(agent: Member): HostedRead | undefined {
    const source = sourceOf(agent);
    const read = reads.get(agent.key);
    if (
      source &&
      (!read || (!read.loading && Date.now() - read.at >= FRESH_MS))
    )
      queueMicrotask(() => {
        const now = sourceOf(agent);
        if (now?.key === source.key) load(agent, now);
      });
    return read;
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    shown: (agent: Member) => current(agent)?.result?.shown === true,
    /** Reads again now, as Retry does; what it showed stays until then. */
    reload(agent: Member) {
      const source = sourceOf(agent);
      if (source) load(agent, source, { restart: true });
    },
    current,
    dispose() {
      disposed = true;
      for (const read of reads.values()) read.controller?.abort();
      reads.clear();
    },
  };
}

export type HostedAttentionStore = ReturnType<typeof createHostedAttention>;

export function useHostedRead(
  hosted: HostedAttentionStore,
  agent: Member,
): HostedRead | undefined {
  const read = () => hosted.current(agent);
  return React.useSyncExternalStore(hosted.subscribe, read, read);
}
