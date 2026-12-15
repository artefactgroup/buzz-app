import type { ChannelMessage } from "../../relay/contracts";
import { relayedRuns } from "../activity-groups";
import { activityPresentation } from "../activity-presentation";
import {
  continuesMessageGroup,
  publicMessageNeighbor,
} from "../message-grouping";
import type { replyTree } from "../reply-tree";
import {
  STRUCTURAL_ESTIMATES,
  type ThreadProjection,
  type ThreadReplyItem,
} from "./types";

export type ThreadReplyItemsOptions = Readonly<{
  root: ChannelMessage | undefined;
  loadedRows: readonly ChannelMessage[];
  tree: ReturnType<typeof replyTree>;
  branchReplies: ReadonlyMap<string, readonly ChannelMessage[]>;
  seeking: boolean;
  activity: Parameters<typeof activityPresentation>[1];
  agents: Parameters<typeof activityPresentation>[2];
  expanded: ReadonlySet<string>;
  expandedActivity: ReadonlySet<string>;
  lineRow: string | null | undefined;
  joinsLive: boolean;
  lastMessageId: string | undefined;
  rowOwnsSurface?: ((row: ChannelMessage) => boolean) | undefined;
  unread: (id: string) => boolean;
}>;

/**
 * Project the thread's full reply display order once so grouping, continuations,
 * day dividers, and folded runs stay invariant to which rows are mounted.
 */
export function projectThreadReplyItems(
  options: ThreadReplyItemsOptions,
): ThreadProjection {
  const { root, tree, expanded, expandedActivity, lineRow } = options;
  const rootId = root?.id;
  const ownerOf = new Map<string, string>();
  let previousReply: ChannelMessage | undefined = root;
  let previousParent: string | undefined;
  let previousDay = root
    ? new Date(root.createdAt * 1000).toDateString()
    : undefined;

  function project(
    parent: string | undefined,
    owner: string | undefined,
    depth: number,
  ): ThreadReplyItem[] {
    const siblings = tree.children.get(parent) ?? [];
    // Outcome captions stay within one displayed level, so a collapsed branch
    // cannot hide the reply that owns a request's outcome.
    const requestRows = new Map(siblings.map((row) => [row.id, row]));
    if (parent === undefined && root) requestRows.set(root.id, root);
    const presentation = activityPresentation(
      siblings,
      options.activity,
      options.agents,
      parent ?? rootId,
      // A failure with replies needs its own visible branch controls.
      (failure) => !tree.children.get(failure.id)?.length,
      options.loadedRows,
    );
    const groups = [
      ...presentation.groups,
      ...relayedRuns(siblings, lineRow ?? undefined),
    ].filter((group) =>
      group.ids.every((id) => !tree.children.get(id)?.length),
    );
    const grouped = new Map(
      groups.flatMap((group) => group.ids.map((id) => [id, group] as const)),
    );
    const items: ThreadReplyItem[] = [];
    for (const [index, row] of siblings.entries()) {
      const group = grouped.get(row.id);
      const openHistory = !!group?.ids.some((id) => expandedActivity.has(id));
      ownerOf.set(row.id, owner ?? group?.ids[0] ?? row.id);
      if (group && group.ids[0] !== row.id) {
        if (openHistory) {
          if (depth === 0)
            previousDay = new Date(row.createdAt * 1000).toDateString();
          previousReply = row;
          previousParent = parent;
        }
        continue;
      }
      const nextRow =
        row.audience === "agents"
          ? siblings[index + 1]
          : publicMessageNeighbor(siblings, index, 1);
      const children = tree.children.get(row.id);
      const previousRow =
        row.audience === "agents"
          ? previousReply
          : publicMessageNeighbor(siblings, index, -1);
      const continuation =
        !!previousReply &&
        previousReply !== root &&
        previousParent === parent &&
        continuesMessageGroup(previousRow, row);
      // Only the directly rendered row above: an activity group drawn in
      // between keeps its own gap.
      const previousOwnsSurface =
        continuation &&
        !!previousRow &&
        previousRow === previousReply &&
        (options.rowOwnsSurface?.(previousRow) ?? false);
      // Day dividers mark only the top level. A branch's replies can be later
      // than the next top-level reply, so dividers inside one would read out of
      // order; the top level compares with its own previous row.
      const currentDay = new Date(row.createdAt * 1000).toDateString();
      const day = depth === 0 && previousDay !== currentDay;
      if (depth === 0) previousDay = currentDay;
      previousReply =
        children?.length && !expanded.has(row.id) ? undefined : row;
      previousParent = parent;
      const descendants = options.branchReplies.get(row.id) ?? [];
      const unreadCount = descendants.filter((reply) =>
        options.unread(reply.id),
      ).length;
      const stackNext =
        presentation.bubbleAnchors.has(row.id) ||
        (options.joinsLive && row.id === options.lastMessageId) ||
        (!!nextRow && continuesMessageGroup(row, nextRow) && !children?.length);
      const unreadLine = !parent && row.id === lineRow;
      const orphanNote =
        !parent &&
        !!rootId &&
        !options.seeking &&
        !!row.replyParentId &&
        row.replyParentId !== rootId &&
        !requestRows.has(row.replyParentId);
      const projectedChildren =
        children?.length && expanded.has(row.id)
          ? project(row.id, owner ?? row.id, depth + 1)
          : [];
      const estimateKind =
        group && !openHistory && !projectedChildren.length
          ? "collapsedRun"
          : (group && openHistory) || projectedChildren.length > 0
            ? "expandedUnit"
            : "singleMessage";
      const rowActivity = presentation.byRow.get(row.id);
      const effectiveContainer = group ? "history" : rowActivity?.container;
      const isExecutionFailure =
        row.notice === "execution-failure" &&
        !row.edited &&
        !row.attachments.length;
      // Stacked continuations share the previous reply's avatar so nested
      // branch hooks and spines skip them while non-bubble rows keep theirs.
      const replyContinuation =
        !group &&
        (isExecutionFailure
          ? effectiveContainer === "history" &&
            !rowActivity?.showAuthor &&
            continuation
          : row.relayedFrom?.verified
            ? false
            : row.audience === "agents"
              ? effectiveContainer === "bubble"
              : continuation);
      const estimate = STRUCTURAL_ESTIMATES[estimateKind];
      items.push({
        id: row.id,
        row,
        depth,
        continuation,
        replyContinuation,
        previousOwnsSurface,
        stackNext,
        day,
        unreadLine,
        orphanNote,
        descendants,
        unreadCount,
        openHistory,
        estimateKind,
        estimate,
        group,
        presentation,
        requestRows,
        children: projectedChildren,
      });
    }
    return items;
  }

  const items = project(undefined, undefined, 0);
  // Resolve collapsed-branch descendants transitively to their top-level unit.
  for (const child of tree.parents.keys()) {
    if (ownerOf.has(child)) continue;
    const trail: string[] = [child];
    const seen = new Set<string>([child]);
    let cursor = child;
    let resolved = child;
    while (true) {
      const parent = tree.parents.get(cursor);
      if (!parent || seen.has(parent)) {
        resolved = cursor;
        break;
      }
      const known = ownerOf.get(parent);
      if (known !== undefined) {
        resolved = known;
        break;
      }
      seen.add(parent);
      trail.push(parent);
      cursor = parent;
    }
    for (const id of trail) ownerOf.set(id, resolved);
  }

  return { items, ownerOf };
}
