import { matchTier, normalizeName, peopleSearch } from "../search/person-match";

type Person = { name: string; pubkey: string };

/** Match quality by the shared name rule, then name, then key. A sort compares
 * each person many times, so the query is folded once and each name's tier is
 * read once per order. */
export function peopleOrder(query: string) {
  const needle = [...normalizeName(query)];
  const tiers = new Map<string, number>();
  const tier = ({ name }: Person) => {
    let found = tiers.get(name);
    if (found === undefined) {
      found = matchTier(name, needle, peopleSearch) ?? 5;
      tiers.set(name, found);
    }
    return found;
  };
  // One collator for the whole sort, comparing as `localeCompare` does.
  const { compare } = new Intl.Collator();
  return (a: Person, b: Person) =>
    tier(a) - tier(b) || compare(a.name, b.name) || compare(a.pubkey, b.pubkey);
}
