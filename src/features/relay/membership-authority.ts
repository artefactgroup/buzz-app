import type { RelayEvent } from "./events";

/** NIP-11 `supported_extensions` entry for NIP-MA (membership authority). */
export const MEMBERSHIP_AUTHORITY_EXTENSION = "buzz-membership-authority";

const hexKey = /^[0-9a-f]{64}$/;

/** The membership authority a channel's relay-signed kind:39000 names: the
 * one key that signs its kind:39002, in place of the relay. Exactly one
 * well-formed tag counts; anything else names no authority. */
export function metadataMembershipAuthority(
  metadata: Pick<RelayEvent, "kind" | "tags"> | undefined,
): string | undefined {
  if (metadata?.kind !== 39000) return;
  const tags = metadata.tags.filter(
    ([name]) => name === "membership_authority",
  );
  const value = tags.length === 1 ? tags[0]?.[1] : undefined;
  return value && hexKey.test(value) ? value : undefined;
}

/** Who signs a channel's kind:39002: its membership authority when the relay
 * supports NIP-MA and the channel's metadata names one, else the relay. */
export function rosterSigner(
  metadata: Pick<RelayEvent, "kind" | "tags"> | undefined,
  relayAuthor: string,
  supported: boolean,
): string {
  return (supported && metadataMembershipAuthority(metadata)) || relayAuthor;
}

/** NIP-MA: an `OK true` whose message starts `pending:` means the relay
 * stored a membership request for the channel's authority to decide, not
 * applied it. */
export function pendingReceipt(receipt: unknown): boolean {
  return typeof receipt === "string" && receipt.startsWith("pending:");
}
