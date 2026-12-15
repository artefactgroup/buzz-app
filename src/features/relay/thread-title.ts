import type { EventData } from "./events";
import { threadReference } from "./thread-reference";

/** The signer's claim, in a signed `["thread-title", "1"]` tag, that a
 * top-level message is only its thread's title: the content is in the
 * replies. One well-formed claim, or none: a reply, another kind, another
 * value or a repeated tag claims nothing. */
export function threadTitleClaim(
  event: Pick<EventData, "kind" | "tags">,
): boolean {
  if (event.kind !== 9 || threadReference(event)) return false;
  const claims = event.tags.filter(([name]) => name === "thread-title");
  return claims.length === 1 && claims[0]?.length === 2 && claims[0][1] === "1";
}

/** Where a message's thread-title claim comes from: its original event, or
 * the newest edit that decides it. Only edits signed by the original's key
 * decide; `["thread-title", "1"]` claims and `["thread-title", "0"]`
 * withdraws. An edit without one well-formed tag leaves the claim as it was.
 * `edits` are the message's live edits, newest first. */
export function threadTitleSource(
  event: Pick<EventData, "kind" | "tags" | "pubkey">,
  edits: readonly Pick<EventData, "kind" | "tags" | "pubkey">[],
): "original" | "edit" | undefined {
  if (event.kind !== 9 || threadReference(event)) return undefined;
  for (const edit of edits) {
    if (edit.kind !== 40003 || edit.pubkey !== event.pubkey) continue;
    const tags = edit.tags.filter(([name]) => name === "thread-title");
    const value = tags.length === 1 && tags[0]?.length === 2 && tags[0][1];
    if (value === "1") return "edit";
    if (value === "0") return undefined;
  }
  return threadTitleClaim(event) ? "original" : undefined;
}
