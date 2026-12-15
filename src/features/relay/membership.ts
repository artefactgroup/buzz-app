import type {
  ChannelMessage,
  ChannelSummary,
  MembershipChange,
} from "./contracts.ts";
import { hasEventProof, type EventData } from "./events.ts";
import { objectBody } from "./body.ts";

/** Content rows retained by channel history/live windows, not the unread kind set. */
export const CHANNEL_ROW_KINDS = [9, 40002, 40008, 40099, 48100, 48103];
const CHANNEL_ROW_KIND_SET: ReadonlySet<number> = new Set(CHANNEL_ROW_KINDS);
export const channelRowKind = (kind: number) => CHANNEL_ROW_KIND_SET.has(kind);
const rowHomes = new WeakMap<EventData, string>();

/** A content row has one channel home; ambiguous tags are not membership evidence.
 * An admitted event is immutable, so its home is read from its tags once. */
export function channelRowChannel(event: EventData): string | undefined {
  if (!channelRowKind(event.kind)) return undefined;
  const known = rowHomes.get(event);
  if (known !== undefined) return known || undefined;
  let home: string[] | undefined;
  for (let index = 0; index < event.tags.length; index++) {
    const entry = event.tags[index];
    if (entry?.[0] !== "h") continue;
    if (home) return undefined;
    home = entry;
  }
  const channel = home?.[1] || undefined;
  if (hasEventProof(event)) rowHomes.set(event, channel ?? "");
  return channel;
}
const pubkey = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** Only the session's verified relay identity may describe membership activity. */
export function membershipChange(
  event: EventData,
  relayAuthor: string,
): MembershipChange | undefined {
  if (event.kind !== 40099 || event.pubkey !== relayAuthor) return;
  const body = objectBody(event.content);
  if (!body || !pubkey(body.actor)) return;
  if (body.type === "member_left") {
    if (body.target !== undefined && body.target !== body.actor) return;
    return Object.freeze({
      type: body.type,
      actor: body.actor,
      target: body.actor,
    });
  }
  if (
    (body.type === "member_joined" || body.type === "member_removed") &&
    pubkey(body.target)
  )
    return Object.freeze({
      type: body.type,
      actor: body.actor,
      target: body.target,
    });
}

/** Shared profile demand includes system actors/subjects without inventing mentions. */
export function rowProfileIds(row: ChannelMessage): readonly string[] {
  return row.membership
    ? [row.membership.actor, row.membership.target]
    : [
        row.authorId,
        ...(row.workflowOwnerId ? [row.workflowOwnerId] : []),
        // Loading the claimed agent's profile is what lets its owner verify.
        ...(row.relayedFrom ? [row.relayedFrom.agent] : []),
        ...row.mentions,
        ...(row.mentionReferences ?? []),
        ...row.participants,
      ];
}

const profileIdsByRow = new WeakMap<ChannelMessage, readonly string[]>();

/** The sorted, joined profile demand of every row. Rows are immutable values, so
 * each row's ids are read once and survive the list changing around it. */
export function rowsProfileKey(rows: readonly ChannelMessage[]) {
  const unique = new Set<string>();
  for (const row of rows) {
    let ids = profileIdsByRow.get(row);
    if (!ids) {
      ids = rowProfileIds(row);
      profileIdsByRow.set(row, ids);
    }
    for (const id of ids) unique.add(id);
  }
  return [...unique].sort().join(":");
}

/** One line naming a diff row, whose content is a raw patch rather than prose. */
export const diffPreview = (diff: NonNullable<ChannelMessage["diff"]>) =>
  `Diff: ${diff.filePath || "patch"}${diff.description ? ` — ${diff.description}` : ""}`;

/** Activity never replaces the latest conversational sidebar preview. */
export function messagePreview(
  rows: readonly ChannelMessage[] = [],
): string | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row && !row.membership && !row.huddle)
      return row.diff ? diffPreview(row.diff) : row.content;
  }
}

const memberSets = new WeakMap<readonly string[], ReadonlySet<string>>();

/** `members.includes(key)` for a roster read on every event. A signed roster
 * is frozen and never changes, so its key set is built once per array.
 * JavaScriptCore reads a frozen array through its slow sparse path, which
 * makes a linear `includes` over thousands of members expensive. Arrays that
 * are not frozen may still change, so they are scanned directly. */
export function hasMember(
  members: readonly string[] | undefined,
  key: string,
): boolean {
  if (!members) return false;
  if (members.length < 16) return members.includes(key);
  let set = memberSets.get(members);
  if (!set) {
    if (!Object.isFrozen(members)) return members.includes(key);
    set = new Set(members);
    memberSets.set(members, set);
  }
  return set.has(key);
}

/** Viewer-only membership. Legacy summaries may still carry only a signed roster.
 * Explicit viewer evidence wins even when a retained peer roster disagrees. */
export function viewerMember(
  channel: Pick<ChannelSummary, "viewerMembership" | "members"> | undefined,
  viewer: string | undefined,
): boolean {
  if (!channel || !viewer) return false;
  const membership = channel.viewerMembership;
  return membership
    ? membership.pubkey === viewer && membership.joined
    : hasMember(channel.members, viewer);
}
