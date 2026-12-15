import { expect, it } from "vitest";
import { publishStable } from "../../shared/freeze-array.ts";
import { messageReferences } from "./message-references";
import { channelLinkLabel } from "./ReferenceText";

const person = "a".repeat(64);
const agent = "b".repeat(64);
const profiles = new Map([
  [person, { name: "Alex Chen" }],
  [agent, { name: "Build Bot" }],
]);
const channels = [{ id: "design", name: "design" }];
const agents = [{ pubkey: agent, name: "Build Bot" }];
it("styles channels and only explicitly mentioned people and agents, including names with spaces", () => {
  const refs = messageReferences(
    "Ask @Alex Chen and @Build Bot in #design.",
    [person, agent],
    profiles,
    channels,
    agents,
  );
  expect(refs.map(({ label, kind, id }) => ({ label, kind, id }))).toEqual([
    { label: "@Alex Chen", kind: "person", id: person },
    { label: "@Build Bot", kind: "agent", id: agent },
    { label: "#design", kind: "channel", id: "design" },
  ]);
  expect(
    messageReferences("@Alex Chen", [], profiles, channels, agents),
  ).toEqual([]);
});
it("leaves ambiguous names, partial matches and ordinary email text unchanged", () => {
  const duplicate = new Map(profiles).set(agent, { name: "Alex Chen" });
  expect(
    messageReferences(
      "@Alex Chen",
      [person, agent],
      duplicate,
      channels,
      agents,
    ),
  ).toEqual([]);
  expect(
    messageReferences(
      "x@Alex Chen #designer @Alex Chens",
      [person],
      profiles,
      channels,
      agents,
    ),
  ).toEqual([]);
});
it("keeps private channel visibility on inline references", () => {
  const refs = messageReferences(
    "Ask in #secret.",
    [],
    profiles,
    [{ id: "secret", name: "secret", private: true }],
    agents,
  );
  expect(refs).toMatchObject([
    { label: "#secret", kind: "channel", id: "secret", private: true },
  ]);
});
it("resolves channel labels from the receiving community's channel list", () => {
  expect(
    channelLinkLabel(`buzz://message?channel=design&id=${agent}`, channels),
  ).toBe("design");
  expect(channelLinkLabel("buzz://channel/design", channels)).toBe("#design");
  expect(channelLinkLabel("buzz://channel/unknown", channels)).toBeUndefined();
});
it("finds channels named with spaces, punctuation and shared prefixes in a large directory", () => {
  const crowd = Array.from({ length: 5000 }, (_, i) => ({
    id: `crowd-${i}`,
    name: `team-${i}-room`,
  }));
  const named = [
    { id: "plain", name: "design" },
    { id: "longer", name: "design team" },
    { id: "dots", name: "v1.2 (beta)" },
    { id: "accent", name: "café ☕" },
    { id: "hash", name: "c#sharp" },
    { id: "dupe-a", name: "ops" },
    { id: "dupe-b", name: "ops" },
    { id: "gone", name: "old", archived: true },
  ];
  const directory = publishStable([...crowd, ...named]);
  const text =
    "Ping #design team, then #v1.2 (beta), #café ☕ and #c#sharp, not #old or #team-4999-roomy. See #team-4998-room. #ops";
  const refs = messageReferences(text, [], new Map(), directory, []);
  // `#ops` names two channels, so it is ambiguous and left plain.
  expect(refs.map(({ label, id }) => ({ label, id }))).toEqual([
    { label: "#design team", id: "longer" },
    { label: "#v1.2 (beta)", id: "dots" },
    { label: "#café ☕", id: "accent" },
    { label: "#c#sharp", id: "hash" },
    { label: "#team-4998-room", id: "crowd-4998" },
  ]);
  // Unstable arrays are never cached across in-place mutations.
  const mutable = [{ id: "first", name: "alpha" }];
  expect(
    messageReferences("See #alpha #beta", [], new Map(), mutable, []).map(
      (r) => r.id,
    ),
  ).toEqual(["first"]);
  mutable.push({ id: "second", name: "beta" });
  expect(
    messageReferences("See #alpha #beta", [], new Map(), mutable, []).map(
      (r) => r.id,
    ),
  ).toEqual(["first", "second"]);
});
