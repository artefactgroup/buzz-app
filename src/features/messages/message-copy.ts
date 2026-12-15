import type { ChannelMessage } from "../relay/contracts";
import { scanMarkdown, MAX_MARKDOWN_LENGTH } from "../relay/message-content";
import { buzzOpenUrl } from "../navigation/buzz-links";
import { parseOpenTarget } from "../navigation/targets";
import { splitPartition } from "../relay/partition";
import { bindsProfileMentions, profileMentionParts } from "./profile-mentions";
import { isLiteralMarkdownContext } from "./markdown-preparation";
import { rendersAsText } from "./MessageMarkdown";

export function messageCopyText(
  row: ChannelMessage,
  profiles: Parameters<typeof profileMentionParts>[1],
  agents: Parameters<typeof profileMentionParts>[2],
): string {
  let content = row.content;
  // Without a name to bind, Copy keeps the text, so it needs no parse.
  if (bindsProfileMentions(row) && content.length <= MAX_MARKDOWN_LENGTH) {
    const scan = scanMarkdown(content);
    // Chat shows a body past the limits as its text, with no chips.
    if (!scan.tooDeep && !rendersAsText(row, profiles, agents ?? [], scan)) {
      const ranges: { start: number; end: number }[] = [];
      const pending = [scan.tree];
      while (pending.length) {
        const node = pending.pop();
        if (!node) continue;
        if (isLiteralMarkdownContext(node.type)) {
          const start = node.position?.start.offset;
          const end = node.position?.end.offset;
          if (start !== undefined && end !== undefined)
            ranges.push({ start, end });
        } else if ("children" in node) pending.push(...node.children);
      }
      let offset = 0;
      content = profileMentionParts(row, profiles, agents)
        .map((part) => {
          const start = offset;
          offset += part.text.length;
          if (
            !part.target ||
            ranges.some((range) => start < range.end && offset > range.start)
          )
            return part.text;
          const label = part.text.replace(/[\\[\]]/g, "\\$&");
          return `[${label}](${part.target})`;
        })
        .join("");
    }
  }
  // Projection separates attachments from prose. Keep their original destinations.
  return [content, ...row.attachments.map((attachment) => attachment.url)]
    .filter(Boolean)
    .join("\n\n");
}

function messageTarget(row: ChannelMessage, scope: string | undefined) {
  if (!scope || (row.delivery && !["accepted", "seen"].includes(row.delivery)))
    return undefined;
  try {
    const target = parseOpenTarget({
      version: 1,
      kind: "conversation",
      scope: splitPartition(scope),
      channelId: row.channelId,
      messageId: row.id,
      ...(row.threadRootId ? { threadRootId: row.threadRootId } : {}),
    });
    return target.kind === "conversation" && target.messageId
      ? target
      : undefined;
  } catch {
    return undefined;
  }
}

/** Canonical `buzz://message` link for internal draft and quote references. */
export function messageBuzzLink(
  row: ChannelMessage,
  scope: string | undefined,
): string | undefined {
  const target = messageTarget(row, scope);
  if (!target?.messageId) return undefined;
  const params = new URLSearchParams({
    channel: target.channelId,
    id: target.messageId,
    ...(target.threadRootId ? { thread: target.threadRootId } : {}),
  });
  return `buzz://message?${params}`;
}

/** Shareable HTTPS `/open/message` link for the community, for Copy link actions. */
export function messageCopyLink(
  row: ChannelMessage,
  scope: string | undefined,
): string | undefined {
  const target = messageTarget(row, scope);
  if (!target?.messageId) return undefined;
  const params = new URLSearchParams({
    channel: target.channelId,
    id: target.messageId,
    ...(target.threadRootId ? { thread: target.threadRootId } : {}),
  });
  const buzz = `buzz://message?${params}`;
  return buzzOpenUrl(buzz, target.scope.communityOrigin) ?? buzz;
}
