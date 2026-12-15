import { communityDestination } from "./destination";
import type { Membership } from "./service";

const COMMUNITY_NAME_MAX_LENGTH = 100;
const cleanName = (value: unknown) =>
  typeof value === "string" &&
  value.length <= COMMUNITY_NAME_MAX_LENGTH &&
  ![...value].some(
    (character) =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
  )
    ? value.trim()
    : undefined;

/** NIP-11 names are presentation, never a relay identity or permission. */
export function publishedCommunityName(value: unknown) {
  const name = cleanName(value);
  return name && name !== "Buzz Relay" ? name : undefined;
}

/** The community's own published name, else the name saved when joining. */
export const communityName = (
  community: Pick<Membership, "name" | "publishedName">,
) => community.publishedName || community.name;

/** Consequential notices retain the captured name and exact destination. */
export function communityActionLabel(community: Membership) {
  return `${communityName(community)} — ${communityDestination(community.id).url}`;
}

/** The community's address as a person reads it: host and any port. */
export function communityAddress(id: string) {
  try {
    return new URL(communityDestination(id).url).host;
  } catch {
    return id;
  }
}

/** The first DNS label of an address. An IP address has no such label, so it
 * stays whole; a dotless host such as `localhost` is already its own label. */
function shortAddress(address: string) {
  const host = address.replace(/:\d+$/, "");
  if (host.startsWith("[") || /^\d+(?:\.\d+){3}$/.test(host)) return address;
  return host.split(".")[0] || address;
}

/**
 * Switcher labels, one per membership id. A real name wins: a published or joined
 * name that isn't just the host.
 * Otherwise the row shows the address's first label, lowercase. Rows whose
 * label would match another row's label show their full address instead.
 */
export function communitySwitcherLabels(
  memberships: readonly Pick<Membership, "id" | "name" | "publishedName">[],
): ReadonlyMap<string, string> {
  const rows = memberships.map((membership) => {
    const address = communityAddress(membership.id);
    const short = shortAddress(address).toLowerCase();
    const hosts = [address, address.replace(/:\d+$/, "")];
    // A name that only repeats the host is no name.
    const real = (name: string | undefined) => {
      const trimmed = name?.trim();
      return trimmed && !hosts.includes(trimmed.toLowerCase())
        ? trimmed
        : undefined;
    };
    const named = real(membership.publishedName) || real(membership.name);
    return { id: membership.id, address, label: named ?? short };
  });
  // Labels that differ only in case or spacing read as the same name: a row
  // renders runs of whitespace as one space. A clashing row
  // falls back to its address, which can itself clash with another row's
  // name, so this repeats until no label changes; addresses never change, so
  // it ends within one pass per row.
  const key = (label: string) => label.replace(/\s+/g, " ").toLowerCase();
  for (let changed = true; changed; ) {
    changed = false;
    const counts = new Map<string, number>();
    for (const { label } of rows)
      counts.set(key(label), (counts.get(key(label)) ?? 0) + 1);
    for (const row of rows)
      if (row.label !== row.address && (counts.get(key(row.label)) ?? 0) > 1) {
        row.label = row.address;
        changed = true;
      }
  }
  return new Map(rows.map(({ id, label }) => [id, label]));
}

/** TEMPORARY: Stable still saves a device-only name under this key. Nothing
 * here reads it; leaving a community still deletes it until Stable retires
 * the setting. */
export function localCommunityNameKey(id: string, viewer: string) {
  return `buzz-community-name.v1:${JSON.stringify([communityDestination(id).url, viewer])}`;
}
