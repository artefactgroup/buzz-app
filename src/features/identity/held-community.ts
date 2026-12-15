import { communityDestination } from "../communities/destination";

/**
 * The community an invite or community link opened before this device had an
 * identity, kept so a quit while first run holds it doesn't lose it. Only the
 * community's public address is kept, as the join journal keeps no invite
 * codes, policy receipts or keys: after a relaunch the link's code is gone,
 * and a community that needs one asks for it on Join.
 */
const KEY = "buzz.first-run-held-community.v1";
/**
 * How long a kept community is kept, from when its link was first held: the
 * launches that bring it back don't extend it.
 */
export const HELD_COMMUNITY_TTL = 24 * 60 * 60 * 1000;

export function holdCommunity(community: string, now = Date.now()) {
  const at = heldSince(community, now);
  try {
    localStorage.setItem(KEY, JSON.stringify({ community, at }));
  } catch {
    // Storage full or unavailable: the link is held for this launch only.
  }
}

/**
 * When `community` was first held: the kept time while it is the community
 * still kept, so a relaunch that brings it back doesn't start the day again;
 * otherwise now.
 */
function heldSince(community: string, now: number) {
  try {
    const kept = keptEntry(localStorage.getItem(KEY) ?? "null");
    if (kept?.community === community && usable(kept, now)) return kept.at;
  } catch {
    // Unreadable: held from now, replacing it.
  }
  return now;
}

export function releaseCommunity() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Nothing kept can be read back either.
  }
}

type Kept = { community: string; at: number };

/** What was kept, when it has the shape `holdCommunity` writes. */
function keptEntry(raw: string): Kept | undefined {
  const kept: unknown = JSON.parse(raw);
  if (!kept || typeof kept !== "object") return undefined;
  const { community, at } = kept as Partial<Record<keyof Kept, unknown>>;
  if (typeof community !== "string" || typeof at !== "number") return undefined;
  return { community, at };
}

/** Held less than `HELD_COMMUNITY_TTL` ago, and still a valid destination. */
function usable({ community, at }: Kept, now: number) {
  const fresh = now >= at && now - at < HELD_COMMUNITY_TTL;
  return fresh && communityDestination(community).url === community;
}

/**
 * The kept community, if one was held less than `HELD_COMMUNITY_TTL` ago and
 * is still a valid destination; anything else kept is removed.
 */
export function heldCommunity(now = Date.now()): string | undefined {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === null) return undefined;
    const kept = keptEntry(raw);
    if (kept && usable(kept, now)) return kept.community;
  } catch {
    // Unreadable: removed below.
  }
  releaseCommunity();
  return undefined;
}
