import type { Attachment, ChannelMessage } from "../relay/contracts";
import { plainText, shortText } from "../markdown/plain-text";

const TITLE_LIMIT = 280;

function attachmentKindNoun(kind: Attachment["kind"]) {
  if (kind === "image") return "image";
  if (kind === "video") return "video";
  return "attachment";
}

function attachmentTitleName(attachment: Attachment): string {
  return attachment.name ? shortText(attachment.name, TITLE_LIMIT) : "";
}

/** Whether a file-only message's title comes from a single attachment's
 * filename rather than a generated kind, voice-note, or count label. */
export function isAttachmentFilenameTitle(
  attachments: readonly Attachment[],
): boolean {
  if (attachments.length !== 1) return false;
  const [first] = attachments;
  return !!first && !first.voiceNote && !!attachmentTitleName(first);
}

/** Plain fallback label when a message carries only attachments, or when its
 * text leaves nothing visible after flattening. */
function attachmentTitleText(attachments: readonly Attachment[]): string {
  const count = attachments.length;
  if (!count) return "";
  const [first] = attachments;
  if (count === 1 && first) {
    if (first.voiceNote) return "Voice note";
    const name = attachmentTitleName(first);
    if (name) return name;
    const noun = attachmentKindNoun(first.kind);
    return `${noun[0]?.toUpperCase()}${noun.slice(1)}`;
  }
  if (attachments.every((item) => item.voiceNote))
    return `${count} voice notes`;
  const kind = attachments.every((item) => item.kind === first?.kind)
    ? first?.kind
    : undefined;
  const noun = kind ? attachmentKindNoun(kind) : "attachment";
  return `${count} ${noun}s`;
}

/** Content eligibility is shared by the ordinary title row and the gutter.
 * Renderer claims and whether threads can open are decided by the caller. */
export function isThreadTitleLine(
  row: ChannelMessage,
  startsThreads = true,
): boolean {
  return (
    !!row.threadTitle &&
    // A claim on the original covers the one line the author sent; a claim
    // made in an edit covers the content the author keeps.
    (!!row.threadTitleFromEdit || !/[\r\n]/.test(row.content.trim())) &&
    !!threadTitleText(row.content, row.attachments) &&
    !row.threadRootId &&
    (startsThreads || row.replyCount > 0) &&
    row.delivery !== "failed" &&
    row.delivery !== "unknown" &&
    !row.forward &&
    // A Send to channel copy belongs to its source thread and keeps its banner.
    !row.sentFromThread &&
    !row.diff &&
    !row.agentEnvelope &&
    !row.pluginRequest &&
    // An agents-only title stays quiet; a details post keeps its brief.
    row.audience !== "details" &&
    !row.workflowOwnerId &&
    !row.membership &&
    !row.huddle
  );
}

/** Whether the author can make this message a thread title in an edit: the
 * title line could show it, and an edit would keep everything it shows. An
 * edit cannot carry `message-data` or an empty wire body. */
export function canClaimThreadTitle(row: ChannelMessage): boolean {
  return (
    !row.messageData &&
    !!(row.sourceContent ?? row.content).trim() &&
    isThreadTitleLine({ ...row, threadTitle: true, threadTitleFromEdit: true })
  );
}

/** One notification-style title: Markdown flattened and spoilers hidden, or a
 * plain description of attachments when a message carries no visible text. */
export function threadTitleText(
  content: string,
  attachments?: readonly Attachment[],
) {
  return (
    plainText(content, { limit: TITLE_LIMIT }) ||
    (attachments ? attachmentTitleText(attachments) : "")
  );
}
