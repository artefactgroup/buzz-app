import { describe, expect, it } from "vitest";
import { DiscoveryState } from "./discovery";
import type { RelayEvent } from "./events";
import { keypair, signed } from "./testing";

const viewer = keypair(),
  relay = keypair(),
  authority = keypair(),
  stranger = keypair();
const channel = "44444444-4444-4444-8444-444444444444";
const community = "55555555-5555-4555-8555-555555555555";

/** NIP-MA kind:39000: relay-signed, naming the channel's authority. */
const metadata = (named = authority.pubkey): RelayEvent =>
  signed(relay, {
    kind: 39000,
    content: JSON.stringify({ name: "decided" }),
    created_at: 1_700_000_000,
    tags: [
      ["d", channel],
      ["name", "decided"],
      ["private"],
      ["t", "stream"],
      ["membership_authority", named],
      ["community", community],
    ],
  });
/** NIP-MA kind:39002 in the spec's shape: `["p", key, "", role]`. */
const list = (
  signer: ReturnType<typeof keypair>,
  members: readonly (readonly [string, string])[],
  created_at = 1_700_000_100,
): RelayEvent =>
  signed(signer, {
    kind: 39002,
    content: "",
    created_at,
    tags: [
      ["d", channel],
      ["t", "stream"],
      ["P", authority.pubkey],
      ["community", community],
      ["valid_until", String(created_at + 3600)],
      ...members.map(([key, role]) => ["p", key, "", role]),
    ],
  });
const owner = [authority.pubkey, "owner"] as const;
const member = [viewer.pubkey, "member"] as const;

describe("a channel with a membership authority", () => {
  it("takes its roster from the authority, before or after its metadata", () => {
    for (const order of ["metadata first", "roster first"]) {
      const state = new DiscoveryState(
        viewer.pubkey,
        relay.pubkey,
        undefined,
        true,
      );
      const events = [metadata(), list(authority, [owner, member])];
      if (order === "roster first") events.reverse();
      for (const event of events) state.accept(event);
      expect(state.get(channel), order).toMatchObject({
        viewerMembership: { joined: true },
        viewerRole: "member",
        members: [authority.pubkey, viewer.pubkey].sort(),
        membershipAuthority: authority.pubkey,
      });
      expect(state.channels().map(({ id }) => id)).toEqual([channel]);
    }
  });

  it("ignores a roster any other key signs, the relay's included", () => {
    for (const signer of [relay, stranger]) {
      const state = new DiscoveryState(
        viewer.pubkey,
        relay.pubkey,
        undefined,
        true,
      );
      state.accept(list(signer, [owner, member]));
      state.accept(metadata());
      state.accept(list(signer, [owner, member], 1_700_000_200));
      expect(state.authorized(channel)).toBe(false);
      expect(state.channels()).toEqual([]);
    }
  });

  it("removes the viewer when a newer authority list drops them", () => {
    const state = new DiscoveryState(
      viewer.pubkey,
      relay.pubkey,
      undefined,
      true,
    );
    state.accept(metadata());
    state.accept(list(authority, [owner, member]));
    expect(state.authorized(channel)).toBe(true);
    state.accept(list(authority, [owner], 1_700_000_200));
    expect(state.authorized(channel)).toBe(false);
    expect(state.revoked(channel)).toBe(true);
  });

  it("keeps the authority's early roster when another key's newer one arrives", () => {
    const state = new DiscoveryState(
      viewer.pubkey,
      relay.pubkey,
      undefined,
      true,
    );
    state.accept(list(authority, [owner, member]));
    state.accept(list(stranger, [owner, member], 1_700_000_200));
    state.accept(metadata());
    expect(state.authorized(channel)).toBe(true);
  });

  it("stays invisible on a relay that does not support NIP-MA", () => {
    const state = new DiscoveryState(viewer.pubkey, relay.pubkey);
    state.accept(list(authority, [owner, member]));
    state.accept(metadata());
    expect(state.authorized(channel)).toBe(false);
    expect(state.get(channel)).toBeUndefined();
  });
});
