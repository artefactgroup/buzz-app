import { readSubthread } from "../../features/relay/subthread";
import { readAuthorNames } from "../../features/agent-harness/author-names";
import {
  CONTENT_LIMIT,
  contentFields,
  editedTags,
  quoted,
  relayedField,
  relayedSource,
  withNames,
} from "../../features/agent-harness/turn-records";
import { attestedOwner } from "../../features/agents/owner-attestation";
import type { AgentReads } from "../../features/agents/reads";
import { hasEventProof } from "../../features/relay/events";
import type {
  EventData,
  ReadFilter,
  RelayEvent,
} from "../../features/relay/events";
import { foldMessages, messageAuthor } from "../../features/relay/fold";
import { compareMessages, eventMs } from "../../features/relay/message-order";
import { relayedFromClaim } from "../../features/relay/relayed-from";
import type { Conversation } from "./prompt";

/** Reuse the message owner's edits/deletions projection on verified relay reads. */
export async function conversationHistory(
  event: EventData,
  conversation: Conversation,
  read: (filters: readonly ReadFilter[]) => Promise<readonly EventData[]>,
  profiles?: Pick<AgentReads, "profiles" | "profile" | "authorNames">,
  signingAuthority?: string,
  /** Messages this Codex thread was already given: they are left out, and the
   * ones given now are added to `pending` for the caller to keep once the
   * turn is delivered. Like Claude's, an edit to a message already given is
   * not given again. */
  cursor?: { shown: ReadonlySet<string>; pending: string[] },
  /** The agent's owner, whose messages may relay another agent's text. */
  owner?: string,
) {
  const { channelId, root } = conversation;
  const filter = {
    kinds: [9, 40002],
    "#h": [channelId],
    until: event.created_at,
  };
  const found = await read(
    root
      ? [
          {
            ...filter,
            ids: [
              ...new Set([
                root,
                ...(conversation.sourceRoot ? [conversation.sourceRoot] : []),
              ]),
            ],
            limit: conversation.sourceRoot ? 2 : 1,
          },
          { ...filter, "#e": [conversation.sourceRoot ?? root], limit: 50 },
        ]
      : [{ ...filter, limit: 50 }],
  );
  const cutoff = {
    id: event.id,
    createdAt: event.created_at,
    createdAtMs: eventMs(event),
  };
  // The cutoff selects messages, not revisions. Apply current edits/deletions
  // so history agrees with the conversation rather than reviving replaced text.
  const history =
    conversation.sourceRoot && root && event.id !== root
      ? (
          await readSubthread(
            found,
            { channel: channelId, root: conversation.sourceRoot, anchor: root },
            filter.kinds,
            read,
          )
        ).events
      : found;
  const earlier = history.filter(
    (item) =>
      compareMessages(
        { id: item.id, createdAt: item.created_at, createdAtMs: eventMs(item) },
        cutoff,
      ) < 0,
  );
  const ids = earlier.map((message) => message.id);
  const changes = ids.length
    ? await read([
        {
          kinds: [40003, 5, 9005],
          "#h": [channelId],
          "#e": ids,
          limit: 500,
        },
      ])
    : [];
  const owners = new Map<string, { owner: string; profile: RelayEvent }>();
  const authors = [
    ...new Set(found.map((item) => messageAuthor(item, signingAuthority))),
  ];
  // The agents messages and their edits name as relayed from, to name them.
  const sources = [event, ...found, ...changes].flatMap(
    (item) => relayedFromClaim({ kind: 9, tags: item.tags })?.agent ?? [],
  );
  if (profiles && found.length)
    // The event's author too, so the turn can name them beside its pubkey.
    await profiles
      .profiles([...new Set([event.pubkey, ...authors, ...sources])])
      .catch(() => {});
  // With no history, only the name is wanted, which a slow read can skip.
  else await readAuthorNames(profiles, [event]);
  if (profiles && found.length) {
    await Promise.all(
      authors.map(async (author) => {
        const profile = profiles.profile(author);
        if (!profile || !hasEventProof(profile)) return;
        const owner = await attestedOwner(profile);
        if (owner && profiles.profile(author) === profile)
          owners.set(author, { owner, profile });
      }),
    );
  }
  const raw = new Map([...earlier, ...changes].map((item) => [item.id, item]));
  const messages = foldMessages(channelId, "", [...earlier, ...changes], {
    includeReplies: true,
    signingAuthority,
    agentOwner: (author) => {
      const verified = owners.get(author);
      return verified && profiles?.profile(author) === verified.profile
        ? verified.owner
        : undefined;
    },
  })
    .filter(
      (message) =>
        !root ||
        !!conversation.sourceRoot ||
        message.id === root ||
        message.threadRootId === root,
    )
    .slice(-50)
    .filter((message) => !cursor?.shown.has(message.id))
    .map((message) =>
      withNames(
        {
          id: message.id,
          pubkey: message.authorId,
          // Who wrote the text shown: its winning edit's claim, else the original's.
          ...relayedField(
            relayedSource(
              owner,
              message.editId ? raw.get(message.editId) : undefined,
              raw.get(message.id),
            ),
            profiles?.authorNames?.bind(profiles),
          ),
          created_at: message.createdAt,
          ...contentFields(
            message.sourceContent ?? message.content,
            editedTags(
              raw.get(message.id)?.tags ?? [],
              raw.get(message.editId ?? message.id)?.tags ?? [],
              (message.emoji ?? []).map(({ shortcode, url }) => [
                "emoji",
                shortcode,
                url,
              ]),
            ),
            root,
          ),
        },
        profiles?.authorNames?.(message.authorId),
      ),
    );
  cursor?.pending.push(...messages.map(({ id }) => id));
  if (cursor?.shown.size && !messages.length) return "";
  const section = root ? "thread-context" : "conversation-context";
  const text = quoted({
    note: `Recent context, not new requests. Previously supplied context may repeat. Up to 50 messages, ${CONTENT_LIMIT} characters each.`,
    messages,
  });
  return `<${section}>\n${text}\n</${section}>\n`;
}
