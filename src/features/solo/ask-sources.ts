import { parseBuzzLink } from "../navigation/buzz-links";
import type { ChannelSummary } from "../relay/contracts";
import { scanMarkdown } from "../relay/message-content";

const prefix = "Ask about:\n";
const suffix = "\n\nPost back there only when asked.";

export type AskSource = Readonly<{
  link: string;
  channelId: string;
  messageId?: string;
  threadRootId?: string;
  /** Presentation from already loaded content; never persisted in metadata. */
  preview?: string | undefined;
  position?: number | undefined;
}>;

function sourceLink(link: string): AskSource | undefined {
  const source = parseBuzzLink(link);
  if (source?.format !== "legacy") return;
  const { channelId, messageId, threadRootId } = source;
  return {
    link: messageId
      ? `buzz://message?${new URLSearchParams({ channel: channelId, id: messageId, ...(threadRootId ? { thread: threadRootId } : {}) })}`
      : `buzz://channel/${encodeURIComponent(channelId)}`,
    channelId,
    ...(messageId ? { messageId } : {}),
    ...(threadRootId ? { threadRootId } : {}),
  };
}

/** Existing about metadata keeps the source with the chat across devices.
 * Only links in the submitted prompt count; removed pills and code do not. */
export function askSourceDescription(prompt: string): string | undefined {
  const scan = scanMarkdown(prompt);
  if (scan.tooDeep) return;
  const links = new Set<string>();
  const add = (url: string | undefined) => {
    const source = url ? sourceLink(url) : undefined;
    if (source) links.add(source.link);
  };
  const visit = (node: typeof scan.tree) => {
    if (
      ["code", "inlineCode", "html", "image", "imageReference"].includes(
        node.type,
      )
    )
      return;
    if (node.type === "link" || node.type === "linkReference") {
      add(
        node.url ?? scan.definitions.get(node.identifier?.toLowerCase() ?? ""),
      );
      return;
    }
    if (node.type === "text") {
      for (const match of node.value?.matchAll(/buzz:\/\/[^\s<>()[\]`"']+/gi) ??
        [])
        add(match[0].replace(/[.,;!?]+$/, ""));
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(scan.tree);
  if (!links.size) return;
  const description = `${prefix}${[...links].join("\n")}${suffix}`;
  if ([...description].length > 1000)
    throw new Error(
      "Too many source links. Remove some before starting the chat.",
    );
  return description;
}

export function askSources(
  description: string | undefined,
): readonly AskSource[] {
  if (!description?.startsWith(prefix) || !description.endsWith(suffix))
    return [];
  const links = description.slice(prefix.length, -suffix.length).split("\n");
  const sources = links.map(sourceLink);
  return sources.every((source) => !!source) ? sources : [];
}

export function askSourceLabel(
  source: AskSource,
  channel: ChannelSummary | undefined,
) {
  const name = channel?.name || "original conversation";
  const title =
    channel?.channelType === "stream" || channel?.channelType === "forum"
      ? `#${name}`
      : name;
  const kind = source.threadRootId ? "Thread" : "Message";
  const position = source.position ? ` ${source.position}` : "";
  const label = `${source.messageId ? `${kind}${position} in ` : ""}${title}`;
  return source.preview ? `${label} · ${source.preview}` : label;
}
