import type { OpenLayer } from "../../features/messages/view-layer";
import type { OpenTarget, ViewLayer } from "../../features/navigation/targets";
import { sheetVisits } from "../../features/panels/opening-pane";
import { panelSide, type PanelOpening } from "../../features/panels/service";

/** The inline thread and the layer over a view live in the conversation's
 * address. These are the transforms its openings and closings make to it:
 * pure, from the visit on screen to the visit, or visits, they replace. */

export type ConversationTarget = Extract<OpenTarget, { kind: "conversation" }>;

/** Visits retired together, and the one that takes their place. */
export type Dismissal = Readonly<{
  visits(visit: OpenTarget): boolean;
  fallback: OpenTarget;
}>;

/** Whether `visit` is in `target`'s conversation, for the same viewer. */
export const sameScope = (visit: OpenTarget, target: ConversationTarget) =>
  visit.kind === "conversation" &&
  visit.channelId === target.channelId &&
  visit.scope.viewer === target.scope.viewer &&
  visit.scope.communityOrigin === target.scope.communityOrigin;

/** Whether `visit` is the address a thread tab's visit has: `rootId`'s
 * thread in `channelId`, for `target`'s viewer, with no detail beside it. */
export const threadTabVisit = (
  visit: OpenTarget,
  target: ConversationTarget,
  channelId: string,
  rootId: string,
) =>
  sameScope(visit, { ...target, channelId }) &&
  visit.kind === "conversation" &&
  visit.threadRootId === rootId &&
  !visit.detail;

const conversation = (target: OpenTarget | undefined) =>
  target?.kind === "conversation" ? target : undefined;

/** `target`'s conversation and nothing read in it. */
const alone = (target: ConversationTarget): ConversationTarget => ({
  version: 1,
  kind: "conversation",
  scope: target.scope,
  channelId: target.channelId,
});

/** Whether `visit`, left beneath a thread read inline, is a page other than
 * Channels that opened it, never a dialog over one. Home and a Channels visit
 * only open a conversation, as one not yet resolved does under a cold link. */
const openerView = (visit: OpenTarget | undefined) =>
  (visit?.kind === "page" || visit?.kind === "plugin") &&
  !visit.join &&
  !(
    visit.pluginId === "buzz.channels" &&
    (visit.pageId ?? "channels") === "channels"
  );

/** ✕, Escape and the scrim on the inline thread with `rootId`: its visits
 * retire, with a layer read over it and the reply it was opened at, which an
 * address names only with its thread. Back then leaves the conversation.
 * The visits of tabs opened beside the sheet stay. When `current` is one,
 * `besideTab`, the fallback is the conversation alone: the side pane keeps
 * the tab it shows, or the one chosen since, shown or hidden as it is.
 * A thread opened from a page was read over a conversation the reader never
 * chose: when that page is what the closing leaves, `beneath` the visits it
 * retires, it returns there instead, as Back would, unless a layer stays
 * over the conversation. */
export function inlineDismissal(
  current: OpenTarget | undefined,
  rootId: string,
  besideTab = false,
  beneath?: (visits: Dismissal["visits"]) => OpenTarget | undefined,
): Dismissal | undefined {
  const target = conversation(current);
  if (target?.inline !== rootId) return;
  const {
    inline: _inline,
    inlineMessage: _message,
    inlineChannel: _channel,
    layer,
    ...named
  } = target;
  const {
    messageId: _tab,
    messageLink: _link,
    threadRootId: _root,
    context: _context,
    ...alone
  } = named;
  const rest = besideTab ? alone : named;
  const kept = layer && layer.rootId !== rootId ? layer : undefined;
  const visits = sheetVisits(target, rootId);
  const opener = kept || besideTab ? undefined : beneath?.(visits);
  return {
    visits,
    fallback: kept
      ? { ...rest, layer: kept }
      : opener && openerView(opener)
        ? opener
        : rest,
  };
}

/** A link's thread hint, or for a bare link its message, names the inline
 * thread until the reader verifies its `root` from the linked message; the
 * visits then name that root, opened at the message the link named, so the
 * thread is the same one its row opens. When a tab already shows that root
 * (`tabbed`), they become that tab's visit instead: never inline and in a tab
 * at once. The tab of another conversation's thread is beside this one, not
 * its address, so the visit is then the conversation alone. */
export function canonicalInline(
  current: OpenTarget | undefined,
  from: string,
  root: string,
  tabbed = false,
): Dismissal | undefined {
  const target = conversation(current);
  if (from === root || target?.inline !== from) return;
  const { layer, ...rest } = target;
  const messageId = target.inlineMessage ?? from;
  return {
    visits: (visit) =>
      sameScope(visit, target) &&
      visit.kind === "conversation" &&
      visit.inline === from,
    fallback: tabbed
      ? target.inlineChannel
        ? alone(target)
        : {
            version: 1,
            kind: "conversation",
            scope: target.scope,
            channelId: target.channelId,
            messageId,
            threadRootId: root,
          }
      : {
          ...rest,
          inline: root,
          inlineMessage: messageId,
          ...(layer && layer.rootId !== from ? { layer } : {}),
        },
  };
}

/** Move to side panel: the inline thread's visits retire and the visit of
 * its tab takes their place. The tab of another conversation's thread has no
 * visit here, so the conversation alone does. */
export function inlineToTab(
  current: OpenTarget | undefined,
  rootId: string,
): Dismissal | undefined {
  const dismissal = inlineDismissal(current, rootId);
  const target = conversation(current);
  if (!dismissal || !target) return;
  return {
    visits: dismissal.visits,
    fallback: target.inlineChannel
      ? alone(target)
      : {
          version: 1,
          kind: "conversation",
          scope: target.scope,
          channelId: target.channelId,
          messageId: rootId,
          threadRootId: rootId,
        },
  };
}

/** The thread with `rootId` inline over `current`'s conversation, the visit a
 * routed thread (a link, the sidebar) resolves to. A reply it named stays
 * named, so the thread opens at it as its tab would, and so does the message
 * of a link with no thread hint: it may yet prove a reply, or be gone. */
export function routedInline(
  current: ConversationTarget,
  rootId: string,
): ConversationTarget {
  const {
    messageId,
    messageLink: _link,
    threadRootId: _root,
    context: _context,
    ...rest
  } = current;
  return {
    ...rest,
    inline: rootId,
    ...(messageId && (messageId !== rootId || !current.threadRootId)
      ? { inlineMessage: messageId }
      : {}),
  };
}

/** A link chosen in `current`'s conversation to a thread of another one, read
 * inline over the conversation it was chosen in: the reader stays where they
 * are. The link's thread hint, or for a bare link its message, names the
 * thread, and its message stays named as `routedInline` keeps it. */
export function linkedInline(
  current: ConversationTarget,
  link: ConversationTarget,
): ConversationTarget | undefined {
  const { messageId, threadRootId } = link;
  if (!messageId || link.channelId === current.channelId) return;
  return {
    ...alone(current),
    inline: threadRootId ?? messageId,
    ...(messageId !== threadRootId ? { inlineMessage: messageId } : {}),
    inlineChannel: link.channelId,
  };
}

/** A thread's channel link, on its tab or over the sheet it is read in: its
 * conversation, at the thread's root in the timeline, with the thread closed.
 * The reader sees where the thread lives and opens it there themselves. A
 * plain visit to the root would open its thread, so `context` says the
 * message is wanted in its channel. */
export function threadInChannel(
  scope: ConversationTarget["scope"],
  channelId: string,
  rootId: string,
): ConversationTarget {
  return {
    version: 1,
    kind: "conversation",
    scope,
    channelId,
    messageId: rootId,
    context: "channel",
  };
}

/** The visit of `opening`'s tab, for `current`'s viewer: the conversation
 * the tab is beside, with the panel as its detail. The detail names the
 * conversation the panel was opened in when that is another one, so the
 * address restores the panel acting where it was opened. */
export function panelVisit(
  current: ConversationTarget,
  opening: Pick<PanelOpening, "channelId" | "rootId" | "beside" | "target">,
) {
  return {
    version: 1 as const,
    kind: "conversation" as const,
    scope: current.scope,
    channelId: panelSide(opening),
    detail: {
      target: opening.target,
      ...(opening.rootId ? { rootId: opening.rootId } : {}),
      ...(opening.beside ? { channelId: opening.channelId } : {}),
    },
  };
}

/** The visit with `layer` open over the view it was opened in. Over a thread
 * the visit keeps that thread; over the conversation it is the
 * conversation's own dialog. */
export function layerVisit(
  current: ConversationTarget,
  layer: OpenLayer,
): ConversationTarget {
  const view = {
    ...(layer.rootId ? { rootId: layer.rootId } : {}),
    ...(layer.channelId !== current.channelId
      ? { channelId: layer.channelId }
      : {}),
  };
  const value: ViewLayer =
    layer.messageId !== undefined
      ? { messageId: layer.messageId, ...view }
      : {
          target: layer.target,
          ...(layer.threadId ? { threadId: layer.threadId } : {}),
          ...view,
        };
  return layer.rootId
    ? { ...current, layer: value }
    : {
        version: 1,
        kind: "conversation",
        scope: current.scope,
        channelId: current.channelId,
        layer: value,
      };
}

/** ✕, Escape or a send on the layer: its visits retire, and what was under
 * it stays, or `fallback` takes their place, as Move to side panel does. A closing
 * that names the layer it means (`only`) does nothing once another is open:
 * a send that was waiting never closes what the reader opened meanwhile. */
export function layerDismissal(
  current: OpenTarget | undefined,
  fallback?: OpenTarget,
  only?: OpenLayer,
): Dismissal | undefined {
  const target = conversation(current);
  if (!target?.layer) return;
  const { layer, ...under } = target;
  if (
    only &&
    !(
      layer.messageId === only.messageId &&
      layer.target === only.target &&
      layer.threadId === only.threadId &&
      layer.rootId === only.rootId &&
      (layer.channelId ?? target.channelId) === only.channelId
    )
  )
    return;
  return {
    visits: (visit) =>
      sameScope(visit, target) &&
      visit.kind === "conversation" &&
      !!visit.layer &&
      visit.layer.messageId === layer.messageId &&
      visit.layer.target === layer.target &&
      visit.layer.threadId === layer.threadId &&
      visit.layer.rootId === layer.rootId &&
      visit.layer.channelId === layer.channelId,
    fallback: fallback ?? under,
  };
}
