// One collator: localeCompare with options builds a collator per comparison.
const collator = new Intl.Collator(undefined, { sensitivity: "base" });

/** DM labels list people alphabetically, ignoring case, so one conversation
 * reads the same on every surface and is findable by any member's name. */
export function sortParticipantNames(names: readonly string[]): string[] {
  return [...names].sort(collator.compare);
}

/** Who a DM's name lists: its people, never agents, unless no other person is
 * in it. Member counts and lists still include agents. A profile not loaded
 * yet counts as a person until it says otherwise. */
export function dmNamedParticipants(
  participants: readonly string[],
  profiles: ReadonlyMap<string, { isAgent?: true | undefined }>,
): readonly string[] {
  const people = participants.filter((key) => !profiles.get(key)?.isAgent);
  return people.length ? people : participants;
}

/** The agents a DM's name leaves out: its agents, when a person is in it too.
 * A sidebar row lists them after the name, so DMs with the same people and
 * different agents read differently. */
export function dmUnnamedAgents(
  participants: readonly string[],
  profiles: ReadonlyMap<string, { isAgent?: true | undefined }>,
): readonly string[] {
  const agents = participants.filter((key) => profiles.get(key)?.isAgent);
  return agents.length < participants.length ? agents : [];
}

/** What a DM shows as its avatar: its one other member's face, or how many
 * members it has, agents included, so a 1:1 never looks like a DM with that
 * person and their agent. Undefined for notes to self. */
export function dmIdentity(
  participants: readonly string[],
): { face: string } | { count: number } | undefined {
  const [face] = participants;
  if (face === undefined) return undefined;
  return participants.length === 1 ? { face } : { count: participants.length };
}
