import { isStableArray } from "../../shared/freeze-array.ts";
import type { ChannelSummary, Profile } from "../relay/contracts";
import type { AgentLibrary } from "../agents/library";

export type MessageReference = {
  start: number;
  end: number;
  label: string;
  kind: "channel" | "person" | "agent";
  id: string;
  private?: true;
};

const HASH_CODE = 35;

type ChannelNode = {
  next?: Map<number, ChannelNode>;
  fail: ChannelNode;
  out?: ChannelNode;
  /** Positions in the channels array of open channels ending at this node. */
  positions?: number[];
};

type ChannelIndex = {
  root: ChannelNode;
  hash: ChannelNode;
};

// The directory array stays the same object until a channel's name or state
// changes, so the automaton is built once per stable directory, not per render.
const channelIndexes = new WeakMap<readonly ChannelSummary[], ChannelIndex>();
function channelIndex(channels: readonly ChannelSummary[]): ChannelIndex {
  const known = channelIndexes.get(channels);
  if (known) return known;
  const rootNext = new Map<number, ChannelNode>();
  const root = { next: rootNext } as ChannelNode;
  root.fail = root;
  const hash: ChannelNode = { fail: root };
  rootNext.set(HASH_CODE, hash);
  channels.forEach((channel, position) => {
    if (channel.archived) return;
    // As `"#" + name` read it, so a channel without a name stays harmless.
    const name = String(channel.name);
    let node = hash;
    for (let i = 0; i < name.length; i++) {
      const code = name.charCodeAt(i);
      let next = node.next;
      if (!next) {
        next = new Map();
        node.next = next;
      }
      let child = next.get(code);
      if (!child) {
        child = { fail: root };
        next.set(code, child);
      }
      node = child;
    }
    if (node.positions) node.positions.push(position);
    else node.positions = [position];
  });
  // Aho-Corasick failure and output links keep worst-case matching O(text.length)
  // even on `#`-dense messages or channel names that contain `#`.
  const queue: ChannelNode[] = [hash];
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    if (!current?.next) continue;
    for (const [code, child] of current.next) {
      let fallback = current.fail;
      while (fallback !== root && !fallback.next?.has(code))
        fallback = fallback.fail;
      const target = fallback.next?.get(code) ?? root;
      child.fail = target === child ? root : target;
      const out = child.fail.positions ? child.fail : child.fail.out;
      if (out) child.out = out;
      queue.push(child);
    }
  }
  const index = { root, hash };
  channelIndexes.set(channels, index);
  return index;
}

/**
 * The open channels whose `#name` the text contains, in directory order. A name
 * can hold spaces and punctuation, so an Aho-Corasick automaton rooted at `#`
 * jumps directly between `#` characters when idle and matches in O(text.length)
 * without allocating substrings.
 */
function mentionedChannels(text: string, channels: readonly ChannelSummary[]) {
  if (!channels.length) return [];
  let i = text.indexOf("#");
  if (i < 0) return [];
  if (!isStableArray(channels))
    return channels.filter(
      (channel) => !channel.archived && text.includes(`#${channel.name}`),
    );
  const { root, hash } = channelIndex(channels);
  const found = new Set<number>();
  const seen = new Set<ChannelNode>();
  if (hash.positions) {
    for (const position of hash.positions) found.add(position);
    seen.add(hash);
  }
  if (hash.next) {
    let state = hash;
    i++;
    while (i < text.length) {
      const code = text.charCodeAt(i);
      while (state !== root && !state.next?.has(code)) state = state.fail;
      const next = state.next?.get(code);
      if (next) {
        state = next;
        i++;
        for (
          let out = state.positions ? state : state.out;
          out && !seen.has(out);
          out = out.out
        ) {
          seen.add(out);
          if (out.positions)
            for (const position of out.positions) found.add(position);
        }
      } else {
        i = text.indexOf("#", i + 1);
        if (i < 0) break;
        state = hash;
        i++;
      }
    }
  }
  return [...found].sort((a, b) => a - b).flatMap((at) => channels[at] ?? []);
}

/** Names are display evidence only. People must also have an explicit signed mention. */
export function messageReferences(
  text: string,
  mentions: readonly string[],
  profiles: ReadonlyMap<string, Profile>,
  channels: readonly ChannelSummary[],
  agents: AgentLibrary["identities"],
): MessageReference[] {
  // A warm public directory can name thousands of channels; keep only those
  // this text can reference before allocating candidates.
  const candidates = [
    ...mentionedChannels(text, channels).map((channel) => ({
      label: `#${channel.name}`,
      kind: "channel" as const,
      id: channel.id,
      ...(channel.private ? { private: true as const } : {}),
    })),
    ...mentions.flatMap((id) => {
      const agent = agents.find((entry) => entry.pubkey === id);
      const name = profiles.get(id)?.name ?? agent?.name;
      return name
        ? [
            {
              label: `@${name}`,
              id,
              kind: agent ? ("agent" as const) : ("person" as const),
            },
          ]
        : [];
    }),
  ];
  const unique = candidates
    .filter((candidate) => text.includes(candidate.label))
    .filter(
      (candidate) =>
        !candidates.some(
          (other) =>
            other.label === candidate.label && other.id !== candidate.id,
        ),
    )
    .sort((a, b) => b.label.length - a.label.length);
  const result: MessageReference[] = [];
  for (const candidate of unique) {
    let from = 0;
    while (from < text.length) {
      const start = text.indexOf(candidate.label, from);
      if (start < 0) break;
      const end = start + candidate.label.length;
      from = end;
      if (
        (start > 0 && !/[\s([{]/u.test(text[start - 1] ?? "")) ||
        (end < text.length && !/[\s.,!?;:)\]}]/u.test(text[end] ?? "")) ||
        result.some((entry) => start < entry.end && end > entry.start)
      )
        continue;
      result.push({ ...candidate, start, end });
    }
  }
  return result.sort((a, b) => a.start - b.start);
}
