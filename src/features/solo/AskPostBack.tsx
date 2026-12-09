import type { ChannelMessage, ChannelSummary } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import type { OpenTarget } from "../navigation/targets";
import { splitPartition } from "../relay/partition";
import { viewerMember } from "../relay/membership";
import { flushPendingDraft } from "../messages/MessageComposer";
import { mentionDraft } from "../messages/mention-draft";
import { readView, replaceView, viewRevision } from "../../shared/view-state";
import { Button } from "../../shared/design-system/ui/Button";
import { ArrowUpIcon } from "../../shared/design-system/icons";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { askSourceLabel, type AskSource } from "./ask-sources";

function writableSource(
  channel: ChannelSummary | undefined,
  viewer: string | undefined,
) {
  return (
    !!channel &&
    !channel.cached &&
    !channel.metadataCached &&
    !channel.metadataPending &&
    !channel.pending &&
    !channel.archived &&
    !channel.readOnly &&
    channel.viewerRole !== "guest" &&
    viewerMember(channel, viewer)
  );
}

/** An explicit person action only: preserve the destination draft and stage
 * an attributed forward. Publishing still belongs to its normal composer. */
export function stageAskPostBack(
  session: RelaySession,
  message: ChannelMessage,
  source: AskSource,
): OpenTarget {
  const scope = splitPartition(session.scope);
  const channel = session.channels.get?.(source.channelId);
  if (!scope || !writableSource(channel, session.viewer))
    throw new Error("The source conversation is unavailable or read-only.");
  if (message.delivery && !["accepted", "seen"].includes(message.delivery))
    throw new Error(
      "Wait for this answer to finish sending before posting it back.",
    );
  const authorName =
    session.profiles.snapshot().get(message.authorId)?.name ?? "Agent";
  const problem = session.messages.forwardProblem?.(
    source.channelId,
    message,
    authorName,
    "",
  );
  if (problem) throw new Error(problem);
  const flat = channel?.channelType === "solo" || channel?.channelType === "dm";
  const rootId = !flat ? (source.threadRootId ?? source.messageId) : undefined;
  const key = `draft:${source.channelId}${rootId ? `:thread:${rootId}` : ""}`;
  if (!flushPendingDraft(session.scope, key))
    throw new Error("The source draft couldn’t be saved. Try again.");
  const revision = viewRevision(session.scope, key);
  const draft = mentionDraft(readView<unknown>(session.scope, key, ""));
  if (draft.forward)
    throw new Error(
      "The source draft already has a forwarded message. Send or remove it first.",
    );
  if (
    replaceView(session.scope, key, revision, {
      ...draft,
      forward: {
        version: 1,
        origin: scope.communityOrigin,
        channelId: message.channelId,
        id: message.id,
      },
    }) !== "saved"
  )
    throw new Error("The source draft couldn’t be saved. Try again.");
  return {
    version: 1,
    kind: "conversation",
    scope,
    channelId: source.channelId,
    ...(source.messageId ? { messageId: source.messageId } : {}),
    ...(rootId ? { threadRootId: rootId } : {}),
  };
}

export function AskPostBack({
  session,
  message,
  sources,
  onStaged,
}: {
  session: RelaySession;
  message: ChannelMessage;
  sources: readonly AskSource[];
  onStaged(target: OpenTarget): void;
}) {
  const notify = useToastNotification();
  const post = (source: AskSource) => {
    try {
      onStaged(stageAskPostBack(session, message, source));
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    }
  };
  const available = (source: AskSource) =>
    writableSource(session.channels.get?.(source.channelId), session.viewer);
  if (
    !sources.length ||
    message.authorId === session.viewer ||
    (message.delivery && !["accepted", "seen"].includes(message.delivery))
  )
    return null;
  const first = sources[0];
  if (!first) return null;
  return (
    <div className="flex justify-end">
      {sources.length === 1 ? (
        <Button
          variant="ghost"
          size="sm"
          disabled={!available(first)}
          title={
            available(first)
              ? `Prepare a draft in ${askSourceLabel(first, session.channels.get?.(first.channelId))}`
              : "The source conversation is unavailable or read-only"
          }
          onClick={() => post(first)}
        >
          <ArrowUpIcon size={14} aria-hidden="true" />
          Post back
        </Button>
      ) : (
        <MenuRoot>
          <MenuTrigger
            render={
              <Button variant="ghost" size="sm">
                <ArrowUpIcon size={14} aria-hidden="true" />
                Post back…
              </Button>
            }
          />
          <MenuPopup aria-label="Post back to source">
            {sources.map((source) => (
              <MenuItem
                key={source.link}
                disabled={!available(source)}
                onClick={() => post(source)}
              >
                {askSourceLabel(
                  source,
                  session.channels.get?.(source.channelId),
                )}
              </MenuItem>
            ))}
          </MenuPopup>
        </MenuRoot>
      )}
    </div>
  );
}
