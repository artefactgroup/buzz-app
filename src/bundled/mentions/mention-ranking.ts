import {
  exactName,
  extendsName,
  matchTier,
  nameStarts,
  normalizeName,
  startKey,
} from "../../features/search/person-match";
import { typedPublicKey } from "../../shared/identity/public-key";
import type { mentionCandidates } from "./mention-candidates";
export type MentionChoice = ReturnType<typeof mentionCandidates>[number] & {
  label: string;
  /** The generated key suffix that ends `label` (`Honey · 4prr`), if any. */
  qualifier?: string | undefined;
  /** The viewer's only by a verified owner claim, not in their agent list. */
  attested?: true | undefined;
};
const normalized = normalizeName;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
// `needle` is already normalized, so its code points are the folded query.
const nameMatch = (text: string, needle: string) =>
  needle ? (matchTier(text, [...needle]) ?? Infinity) : 0;
const aliasMatch = (choice: MentionChoice, needle: string) =>
  Math.min(...choice.aliases.map((name) => nameMatch(name, needle)));
/**
 * README section 4 rule 3: a choice whose shown label matches the query leads
 * when one of its names (aliases, never generated label parts) is the query,
 * or, for the viewer's own agent, continues it with a new word (`Sol 6` for
 * `sol`, not `Solana`). A verified username that is the query leads whatever
 * the label. `needle` is normalized and non-empty.
 */
function leads(choice: MentionChoice, needle: string) {
  if (choice.agent && !choice.owned) return false;
  if (choice.username && normalized(choice.username) === needle) return true;
  if (!Number.isFinite(nameMatch(choice.label, needle))) return false;
  return choice.aliases.some(
    (name) =>
      normalized(name) === needle ||
      (choice.agent && extendsName(name, needle)),
  );
}
/**
 * `mentionMatch` for an already normalized, non-empty needle and the query's
 * `typedPublicKey`.
 */
function labelMatch(
  choice: MentionChoice,
  needle: string,
  key: string | undefined,
) {
  // An exact public key is not a name: it matches only its owner.
  if (key !== undefined) return choice.recipient.pubkey === key ? 0 : Infinity;
  // No known name means the displayed label is only an identity fallback.
  if (!choice.aliases.length) return Infinity;
  // Rank what the user sees before other real names for the same identity.
  const visible = nameMatch(choice.label, needle);
  if (Number.isFinite(visible)) return visible;
  return 4 + aliasMatch(choice, needle);
}
export function mentionMatch(choice: MentionChoice, query: string) {
  const needle = normalized(query);
  return needle ? labelMatch(choice, needle, typedPublicKey(query)) : 0;
}
// One sorted index of name starts per immutable choice list. Choices with a
// name too long to index are always kept for ranking to match directly.
const indexes = new WeakMap<
  readonly MentionChoice[],
  {
    starts: string[];
    owners: number[];
    unindexed: number[];
    /** The last query and its matches: one keystroke asks several times. */
    last?: { needle: string; matches: readonly MentionChoice[] };
  }
>();
/**
 * The choices, in their given order, with a label or alias that the query can
 * match, or, for an exact public key, the choice with that key: a superset of
 * every choice that `rankMentions` or `exactMention` keeps for this query, and
 * every choice with a name that starts with the query, which the Space check
 * for longer names relies on. A binary search of the list's name index finds
 * them, so a keystroke costs O(log n + matches) instead of a scan of every
 * choice.
 */
export function matchingMentions(
  choices: readonly MentionChoice[],
  query: string,
): readonly MentionChoice[] {
  const needle = startKey(normalized(query));
  if (!needle) return choices;
  const key = typedPublicKey(query);
  // The name index holds no keys.
  if (key !== undefined)
    return choices.filter((c) => c.recipient.pubkey === key);
  let index = indexes.get(choices);
  if (!index) {
    const entries: { start: string; owner: number }[] = [];
    const unindexed: number[] = [];
    choices.forEach((choice, owner) => {
      const names = [...new Set([choice.label, ...choice.aliases])].map(
        nameStarts,
      );
      if (names.some((name) => !name.complete)) unindexed.push(owner);
      else
        for (const name of names)
          for (const start of name.starts) entries.push({ start, owner });
    });
    entries.sort((a, b) => compare(a.start, b.start));
    index = {
      starts: entries.map((entry) => entry.start),
      owners: entries.map((entry) => entry.owner),
      unindexed,
    };
    indexes.set(choices, index);
  }
  if (index.last?.needle === needle) return index.last.matches;
  let low = 0;
  let high = index.starts.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((index.starts[middle] ?? "") < needle) low = middle + 1;
    else high = middle;
  }
  const found = new Set<number>(index.unindexed);
  for (let i = low; index.starts[i]?.startsWith(needle); i += 1)
    found.add(index.owners[i] ?? 0);
  const matches = [...found]
    .sort((a, b) => a - b)
    .flatMap((owner) => choices[owner] ?? []);
  index.last = { needle, matches };
  return matches;
}
/**
 * One of the viewer's own agents in this community: in their agent list, not
 * the viewer's only by a verified owner claim (an old copy), and not from
 * another community.
 */
const ownHere = (c: MentionChoice) =>
  c.agent && c.owned && !c.attested && !c.elsewhere;
/**
 * README section 4 rules 1 to 5, the keys a saved team shares with choices.
 * `needle` is normalized; `key` is the query's `typedPublicKey`.
 */
function headTier(
  c: MentionChoice,
  needle: string,
  key: string | undefined,
  match = needle ? labelMatch(c, needle, key) : 0,
) {
  return [
    c.elsewhere ? 1 : 0,
    c.member || ownHere(c) ? 0 : 1,
    needle && leads(c, needle) ? 0 : 1,
    match,
    aliasMatch(c, needle),
  ];
}
const byTier = (a: readonly number[], b: readonly number[]) => {
  for (let i = 0; i < a.length; i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
};
type Ranked = {
  c: MentionChoice;
  tier: readonly number[];
  label: string;
  block: string;
  blockLabel: string;
  recent: number;
  online: number;
};
const byRank = (a: Ranked, b: Ranked) =>
  byTier(a.tier, b.tier) ||
  compare(a.blockLabel, b.blockLabel) ||
  compare(a.block, b.block) ||
  b.recent - a.recent ||
  Number(b.c.managed) - Number(a.c.managed) ||
  a.online - b.online ||
  compare(a.label, b.label) ||
  compare(a.c.recipient.pubkey, b.c.recipient.pubkey);
/**
 * The first `limit` of `items` in `order`, as a stable sort would give them.
 * Most items lose to the current last kept item in one comparison, so taking
 * the top 50 of n costs about n comparisons instead of a full n log n sort.
 */
function first<T>(items: T[], order: (a: T, b: T) => number, limit: number) {
  if (limit >= items.length) return items.sort(order);
  const kept: T[] = [];
  for (const item of items) {
    const last = kept[kept.length - 1];
    if (kept.length === limit && last !== undefined && order(item, last) >= 0)
      continue;
    // After every equal kept item, as a stable sort keeps input order.
    let low = 0;
    let high = kept.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (order(item, kept[middle] as T) < 0) high = middle;
      else low = middle + 1;
    }
    kept.splice(low, 0, item);
    if (kept.length > limit) kept.pop();
  }
  return kept;
}
/**
 * Sorts by per-choice keys, so the order is transitive for any mix of people
 * and agents. Another community's agents follow everyone here. Your own
 * agents here rank with the channel's members, ahead of other outside
 * choices. An exact person and your own agents that start with the query's
 * words lead; after match quality, your own agents come first, then members.
 * Agents that share a name form one block at its first visible label;
 * recency, managed, and presence order only that block. With
 * `limit` (a whole number, 0 or more), only the first `limit` choices of that
 * order are returned.
 */
export function rankMentions(
  choices: readonly MentionChoice[],
  query: string,
  history?: ReadonlyMap<string, number>,
  presence: (key: string) => string = () => "unknown",
  limit = Infinity,
) {
  const needle = normalized(query);
  const key = typedPublicKey(query);
  const keyed: Ranked[] = [];
  for (const c of choices) {
    const match = needle ? labelMatch(c, needle, key) : 0;
    if (!Number.isFinite(match)) continue;
    const tier = [
      ...headTier(c, needle, key, match),
      // Your agents here, then the ones yours only by a verified owner claim.
      ownHere(c) ? 0 : c.agent && c.owned ? 1 : 2,
      c.member ? 0 : 1,
    ];
    keyed.push({
      c,
      tier,
      label: normalized(c.label),
      // People never join a block. On an equal label they sort first.
      block: c.agent
        ? `1${JSON.stringify([tier, normalized(c.recipient.name)])}`
        : `0${c.recipient.pubkey}`,
      blockLabel: "",
      recent: history?.get(c.recipient.pubkey) ?? 0,
      online: { online: 0, away: 1 }[presence(c.recipient.pubkey)] ?? 2,
    });
  }
  const blockLabels = new Map<string, string>();
  for (const k of keyed) {
    const label = blockLabels.get(k.block);
    if (label === undefined || k.label < label)
      blockLabels.set(k.block, k.label);
  }
  for (const k of keyed) k.blockLabel = blockLabels.get(k.block) ?? "";
  return first(keyed, byRank, limit).map((k) => k.c);
}
/** A saved team ranks as one of your own agents here, named by the team. */
const teamChoice = (name: string): MentionChoice => ({
  recipient: { pubkey: "", name },
  label: name,
  aliases: [name],
  member: false,
  agent: true,
  owned: true,
  managed: false,
});
/** Whether a saved team named `name` matches the query, as a choice would. */
export const teamMatches = (name: string, query: string) =>
  Number.isFinite(mentionMatch(teamChoice(name), query));
/** Teams with their rules 1 to 5 keys, stably sorted by them. */
function rankedTeams<T>(
  teams: readonly T[],
  name: (team: T) => string,
  needle: string,
  key: string | undefined,
) {
  return teams
    .map((team) => {
      const row = teamChoice(name(team));
      const match = needle ? labelMatch(row, needle, key) : 0;
      // One the query no longer matches, such as a stale row, goes last.
      return {
        team,
        tier: Number.isFinite(match)
          ? headTier(row, needle, key, match)
          : [Infinity],
      };
    })
    .sort((a, b) => byTier(a.tier, b.tier));
}
/** Saved teams by match quality, as `withTeams` places them; ties keep order. */
export const rankTeams = <T>(
  teams: readonly T[],
  name: (team: T) => string,
  query: string,
) =>
  rankedTeams(teams, name, normalized(query), typedPublicKey(query)).map(
    ({ team }) => team,
  );
/**
 * Saved teams placed among `choices` already in `rankMentions` order (README
 * section 4, Saved teams). A team goes before the first choice it does not
 * rank below on rules 1 to 5, so on an equal match it precedes even your own
 * agents. Teams keep their given order on equal keys.
 */
export function withTeams<C extends MentionChoice, T>(
  choices: readonly C[],
  teams: readonly T[],
  name: (team: T) => string,
  query: string,
): ({ choice: C } | { team: T })[] {
  const needle = normalized(query);
  const key = typedPublicKey(query);
  const placed = rankedTeams(teams, name, needle, key);
  const merged: ({ choice: C } | { team: T })[] = [];
  for (const choice of choices) {
    const tier = headTier(choice, needle, key);
    for (let first = placed[0]; first && byTier(first.tier, tier) <= 0; ) {
      merged.push({ team: first.team });
      placed.shift();
      first = placed[0];
    }
    merged.push({ choice });
  }
  for (const { team } of placed) merged.push({ team });
  return merged;
}
const choiceNames = (c: MentionChoice) => [...c.aliases, c.label];
/**
 * The known names that continue the query (README section 5), each once.
 * A key qualifier or generated `(agent)` suffix only tells namesakes apart,
 * so it never continues the name. Nor does a choice's own longer name when
 * that same choice also has the exact name: one identity is not its own
 * namesake.
 */
export function continuingNames(
  choices: readonly MentionChoice[],
  query: string,
) {
  // No name continues an exact public key.
  if (typedPublicKey(query) !== undefined) return [];
  const needle = normalized(query);
  const names = new Map<string, string>();
  // No name continues an empty query; skip folding every name at a bare `@`.
  if (!needle) return [];
  for (const c of choices) {
    // `Example Agent` never keeps `example` from selecting the agent that is
    // also named `Example`.
    if (choiceNames(c).some((name) => normalized(name) === needle)) continue;
    const label =
      c.qualifier && c.label.endsWith(` · ${c.qualifier}`)
        ? c.label.slice(0, -(c.qualifier.length + 3))
        : c.label;
    // Literal names still block through aliases; generated suffixes do not.
    const longer =
      c.agent && c.aliases.some((name) => `${name.trim()} (agent)` === label)
        ? c.aliases
        : [...c.aliases, label];
    for (const name of longer)
      if (extendsName(name, needle) && !names.has(normalized(name)))
        names.set(normalized(name), name.trim());
  }
  return [...names.values()];
}
/**
 * In the channel's own member list. A saved chat's roster marks every choice
 * it offers a `member`; the ones from outside the chat are `offered`.
 */
export const channelMember = (c: MentionChoice) => c.member && !c.offered;
/**
 * Whether a known longer name keeps the query's exact name from selecting
 * (README section 5). Once a member has the exact name, only another
 * member's longer name does; a choice outside the channel never makes a
 * member's name ambiguous. So a member's name that loads later can lift an
 * outside name's block.
 */
export function continuedMention(
  choices: readonly MentionChoice[],
  query: string,
) {
  const needle = normalized(query);
  const member = choices.some(
    (c) =>
      channelMember(c) &&
      c.aliases.length > 0 &&
      choiceNames(c).some((name) => normalized(name) === needle),
  );
  return (
    continuingNames(member ? choices.filter(channelMember) : choices, query)
      .length > 0
  );
}
/**
 * Space is intent only for one exact key across the full, uncapped choice set.
 * A longer name blocks it as `continuedMention` says; only choices `among`
 * can equal it. An exact public key names only its owner.
 */
export const exactMention = (
  choices: readonly MentionChoice[],
  query: string,
  among: (choice: MentionChoice) => boolean = () => true,
) => {
  const key = typedPublicKey(query);
  if (key !== undefined)
    return choices.find((c) => c.recipient.pubkey === key && among(c))
      ?.recipient.pubkey;
  return continuedMention(choices, query)
    ? undefined
    : exactName(
        choices,
        choiceNames,
        query,
        (c) => c.aliases.length > 0 && among(c),
        () => [],
      )?.recipient.pubkey;
};
