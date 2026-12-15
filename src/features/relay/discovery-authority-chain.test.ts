import { describe, expect, it } from "vitest";
import { DiscoveryState } from "./discovery";
import type { RelayEvent } from "./events";
import { keypair, signed } from "./testing";

// NIP-MA "Changing authorities": a channel's authority moves only through
// signed lists. The cases follow the spec's examples 15–26.
const viewer = keypair(),
  relay = keypair(),
  creator = keypair(),
  first = keypair(),
  next = keypair(),
  owner = keypair(),
  stranger = keypair();
type Key = ReturnType<typeof keypair>;
const channel = "44444444-4444-4444-8444-444444444444";
const community = "55555555-5555-4555-8555-555555555555";
const T = 1_700_000_000;

/** The relay-signed kind:39000, naming `named` as authority, or none. */
const metadata = (named?: Key, created_at = T): RelayEvent =>
  signed(relay, {
    kind: 39000,
    content: "",
    created_at,
    tags: [
      ["d", channel],
      ["name", "managed"],
      ["private"],
      ["t", "stream"],
      ["P", creator.pubkey],
      ...(named ? [["membership_authority", named.pubkey]] : []),
      ["community", community],
    ],
  });
/** A kind:39002 with the viewer as a member, `owners` as owners, and an
 * optional `membership_authority` (a key, or "none"). */
const list = (
  signer: Key,
  created_at: number,
  authority?: Key | "none",
  owners: readonly Key[] = [creator],
): RelayEvent =>
  signed(signer, {
    kind: 39002,
    content: "",
    created_at,
    tags: [
      ["d", channel],
      ["t", "stream"],
      ["P", creator.pubkey],
      ["community", community],
      ["valid_until", String(created_at + 3600)],
      ...(authority
        ? [
            [
              "membership_authority",
              authority === "none" ? "none" : authority.pubkey,
            ],
          ]
        : []),
      ...owners.map(({ pubkey }) => ["p", pubkey, "", "owner"]),
      ["p", viewer.pubkey, "", "member"],
    ],
  });
const discovery = () =>
  new DiscoveryState(viewer.pubkey, relay.pubkey, undefined, true);
const current = (state: DiscoveryState) => state.rosterVersion(channel)?.id;

describe("a channel's authority chain", () => {
  it("follows the authority's handoff to the next key", () => {
    const state = discovery();
    state.accept(metadata(first));
    state.accept(list(first, T + 10));
    const handoff = list(first, T + 20, next);
    state.accept(handoff);
    expect(current(state)).toBe(handoff.id);
    expect(state.get(channel)?.membershipAuthority).toBe(next.pubkey);
    expect(state.authorized(channel)).toBe(true);
    // Until the next authority publishes, reads still find the handoff.
    expect(state.rosterSigners([channel]).sort()).toEqual(
      [first.pubkey, next.pubkey].sort(),
    );
    state.accept(list(first, T + 30));
    state.accept(list(next, T + 15));
    expect(current(state)).toBe(handoff.id);
    const latest = list(next, T + 40);
    state.accept(latest);
    expect(current(state)).toBe(latest.id);
    expect(state.rosterSigners([channel])).toEqual([next.pubkey]);
  });

  it("hands a channel back to the relay on a handoff to none", () => {
    const state = discovery();
    state.accept(metadata(first));
    state.accept(list(first, T + 10));
    const handoff = list(first, T + 20, "none");
    state.accept(handoff);
    expect(state.get(channel)?.membershipAuthority).toBeUndefined();
    expect(state.authorized(channel)).toBe(true);
    state.accept(list(relay, T + 15));
    state.accept(list(first, T + 30));
    expect(current(state)).toBe(handoff.id);
    const relayList = list(relay, T + 40);
    state.accept(relayList);
    expect(current(state)).toBe(relayList.id);
  });

  it("takes an owner's upgrade while the relay holds the channel", () => {
    const state = discovery();
    state.accept(metadata());
    state.accept(list(relay, T + 10, undefined, [creator, owner]));
    // An ordinary channel's reads ask only the relay.
    expect(state.rosterSigners([channel])).toEqual([relay.pubkey]);
    state.accept(list(stranger, T + 20, next));
    expect(state.get(channel)?.membershipAuthority).toBeUndefined();
    const upgrade = list(owner, T + 30, next);
    state.accept(upgrade);
    expect(current(state)).toBe(upgrade.id);
    expect(state.get(channel)?.membershipAuthority).toBe(next.pubkey);
    state.accept(list(relay, T + 40));
    state.accept(list(owner, T + 50));
    expect(current(state)).toBe(upgrade.id);
    const latest = list(next, T + 60);
    state.accept(latest);
    expect(current(state)).toBe(latest.id);
  });

  it("sets the creator's upgrade aside while another authority holds the channel", () => {
    const state = discovery();
    state.accept(metadata(first));
    state.accept(list(first, T + 10));
    state.accept(list(creator, T + 20, next));
    expect(state.get(channel)?.membershipAuthority).toBe(first.pubkey);
    state.accept(list(first, T + 30, "none", [owner]));
    // Once the chain ends at none, the creator can upgrade again, owner or not.
    const upgrade = list(creator, T + 40, next);
    state.accept(upgrade);
    expect(current(state)).toBe(upgrade.id);
    expect(state.get(channel)?.membershipAuthority).toBe(next.pubkey);
  });

  it("keeps the creator as authority on its own lists, until it hands off", () => {
    const state = discovery();
    state.accept(metadata());
    state.accept(list(relay, T + 10));
    state.accept(list(creator, T + 20, creator));
    const own = list(creator, T + 30);
    state.accept(own);
    expect(current(state)).toBe(own.id);
    expect(state.get(channel)?.membershipAuthority).toBe(creator.pubkey);
    state.accept(list(creator, T + 40, next));
    expect(state.get(channel)?.membershipAuthority).toBe(next.pubkey);
  });

  it("names the authority from metadata until a list settles it", () => {
    const state = discovery();
    state.accept(metadata());
    state.accept(metadata(next, T + 5));
    const latest = list(next, T + 10);
    state.accept(latest);
    expect(current(state)).toBe(latest.id);
    // Settled: older metadata, or newer metadata naming the same key, leaves
    // it; other keys' lists still don't count.
    state.accept(metadata(undefined, T + 1));
    state.accept(metadata(next, T + 20));
    state.accept(list(relay, T + 40));
    state.accept(list(stranger, T + 50));
    expect(current(state)).toBe(latest.id);
    expect(state.get(channel)?.membershipAuthority).toBe(next.pubkey);
  });

  it("recovers a handoff it missed, after a restart or a disconnect", () => {
    for (const restart of [true, false]) {
      const state = discovery();
      state.accept(metadata(first), restart);
      state.accept(list(first, T + 10), restart);
      expect(state.get(channel)?.membershipAuthority).toBe(first.pubkey);
      // The handoff to `next` happened unseen; the relay no longer serves it.
      state.accept(metadata(next, T + 30));
      expect(state.authorized(channel)).toBe(false);
      const latest = list(next, T + 40);
      state.accept(latest);
      expect(current(state)).toBe(latest.id);
      expect(state.get(channel)?.membershipAuthority).toBe(next.pubkey);
      state.accept(list(first, T + 50));
      expect(current(state)).toBe(latest.id);
    }
  });

  it("finds an upgrade the metadata reports before its list arrives", () => {
    const state = discovery();
    state.accept(metadata());
    state.accept(list(relay, T + 10, undefined, [creator, owner]));
    state.accept(metadata(next, T + 30));
    // The relay's list no longer counts; reads ask who could have upgraded.
    expect(state.rosterSigners([channel]).sort()).toEqual(
      [next.pubkey, owner.pubkey, creator.pubkey].sort(),
    );
    const upgrade = list(owner, T + 20, next);
    state.accept(upgrade);
    expect(current(state)).toBe(upgrade.id);
    expect(state.rosterSigners([channel]).sort()).toEqual(
      [next.pubkey, owner.pubkey].sort(),
    );
  });

  it("takes the handoff or upgrade that made the metadata's authority as a first list", () => {
    for (const order of ["metadata first", "list first"]) {
      const state = discovery();
      const handoff = list(first, T + 10, next);
      const events = [metadata(next), handoff];
      if (order === "list first") events.reverse();
      for (const event of events) state.accept(event);
      expect(current(state), order).toBe(handoff.id);
      expect(state.get(channel)?.membershipAuthority, order).toBe(next.pubkey);
    }
    // Restored from disk, the handoff stands until the relay serves it again.
    const restored = discovery();
    const saved = list(first, T + 10, next);
    restored.accept(metadata(next), true);
    restored.accept(saved, true);
    expect(restored.get(channel)?.cached).toBe(true);
    restored.accept(saved, false, T + 20);
    expect(restored.get(channel)?.cached).toBeUndefined();
    // The relay can't sign one.
    const state = discovery();
    state.accept(metadata(next));
    state.accept(list(relay, T + 10, next));
    expect(state.authorized(channel)).toBe(false);
    // A handoff to none stands for a channel back with the relay.
    const back = discovery();
    const none = list(first, T + 10, "none");
    back.accept(metadata());
    back.accept(none);
    expect(current(back)).toBe(none.id);
  });

  it("ignores a list with a malformed membership_authority", () => {
    const state = discovery();
    state.accept(metadata(first));
    state.accept(list(first, T + 10));
    const malformed = signed(first, {
      ...list(first, T + 20),
      tags: [
        ...list(first, T + 20).tags,
        ["membership_authority", next.pubkey],
        ["membership_authority", stranger.pubkey],
      ],
    });
    state.accept(malformed);
    expect(current(state)).not.toBe(malformed.id);
    expect(state.get(channel)?.membershipAuthority).toBe(first.pubkey);
  });
});
