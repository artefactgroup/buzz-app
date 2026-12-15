import type { ChannelMessage } from "../relay/contracts";

/**
 * A forest of the available history, never a claim that all parents were loaded.
 * Branches are one level deep: a reply to a nested reply joins its branch, in
 * order, so continuing a conversation never drifts further in.
 */
export function replyTree(rows: readonly ChannelMessage[], rootId?: string) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const parentOf = (row: ChannelMessage | undefined) => {
    const parent = row?.replyParentId;
    // Automatic failures are captions on their request's displayed level.
    // Keep signed ancestry intact for links, replies, and request attribution.
    if (
      row?.notice === "execution-failure" &&
      !row.edited &&
      !row.attachments.length
    ) {
      const request = byId.get(parent ?? "");
      return request ? request.replyParentId : parent;
    }
    return parent;
  };
  // Resolve each row's top-level branch head once (undefined if it reaches a
  // cycle). Iterative so deep untrusted reply chains stay O(N) without stack growth.
  const heads = new Map<string, string | undefined>();
  const resolveHead = (start: string): string | undefined => {
    if (heads.has(start)) return heads.get(start);
    const path: string[] = [];
    const visiting = new Set<string>();
    let cursor: string | undefined = start;
    let head: string | undefined;
    while (cursor) {
      if (heads.has(cursor)) {
        head = heads.get(cursor);
        break;
      }
      if (visiting.has(cursor)) {
        head = undefined;
        break;
      }
      visiting.add(cursor);
      path.push(cursor);
      const next = parentOf(byId.get(cursor));
      if (!next || next === rootId || !byId.has(next)) {
        head = cursor;
        break;
      }
      cursor = next;
    }
    for (const id of path) heads.set(id, head);
    return head;
  };
  const parents = new Map<string, string>();
  const children = new Map<string | undefined, ChannelMessage[]>();
  for (const row of rows) {
    const head = resolveHead(row.id);
    const parent = head && head !== row.id ? head : undefined;
    if (parent) parents.set(row.id, parent);
    const siblings = children.get(parent) ?? [];
    siblings.push(row);
    children.set(parent, siblings);
  }
  return {
    children,
    parents,
    ancestors(id: string) {
      const result: string[] = [];
      let parent = parents.get(id);
      while (parent) {
        result.push(parent);
        parent = parents.get(parent);
      }
      return result;
    },
  };
}
