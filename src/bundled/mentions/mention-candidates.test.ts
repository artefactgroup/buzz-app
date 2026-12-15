import { expect, it, vi } from "vitest";
import {
  directoryChanges,
  mentionCandidates,
  outsideMentionDetail,
} from "./mention-candidates";
import {
  mentionAdmission,
  reserveDirectMessageMentions,
} from "../../features/messages/mention-admission";
import type { ComposerSession } from "../../features/messages/composer-session";
import {
  type NamePreference,
  setNamePreference,
} from "../../features/profiles/name-preference";

const key = (n: number) => n.toString(16).padStart(64, "0");
const members = [1, 2, 3, 4, 5].map(key);
// 1: person; 2: unnamed; 3: agent member; 4: person; 5: archived.
const profiles = new Map<string, { name?: string; isAgent?: boolean }>([
  [key(1), { name: "Ada" }],
  [key(3), { name: "Bot", isAgent: true }],
  [key(4), { name: "Cy" }],
  [key(5), { name: "Gone" }],
]);
const agents = [
  { pubkey: key(3), name: "Bot" },
  { pubkey: key(6), name: "Helper", managed: true },
];
const elsewhere = [
  { pubkey: key(7), name: "Far", relay: "wss://other.example" },
];

// A new session each time, so no cached rows answer.
function rows(
  directory?: Parameters<typeof mentionCandidates>[4],
  session = fresh(),
) {
  return [
    ...mentionCandidates(session, "c", false, undefined, directory, elsewhere),
  ].sort((a, b) => a.recipient.pubkey.localeCompare(b.recipient.pubkey));
}
const archives = { status: "ready", archived: [key(5)] };
function fresh() {
  return {
    viewer: key(1),
    channels: {
      list: () => ({
        status: "ready",
        channels: [{ id: "c", name: "C", channelType: "stream", members }],
      }),
    },
    agentChoices: { snapshot: () => ({ identities: agents }) },
    profiles: { snapshot: () => profiles },
    archives: { snapshot: () => archives },
    outbox: { supports: () => true },
    directMessages: {},
  } as unknown as ComposerSession;
}

it("reads only the session stores its cache compares", () => {
  // mentionCandidates caches rows on these stores' snapshots (and the viewer,
  // fixed per session). A new read here, including in the host's admission
  // rules, must join that cache key, or rows go stale.
  const read = new Set<string | symbol>();
  const session = new Proxy(fresh(), {
    get(target, key, receiver) {
      read.add(key);
      return Reflect.get(target, key, receiver);
    },
  });
  rows([{ pubkey: key(8), name: "Dee" }], session);
  expect([...read].sort()).toEqual([
    "agentChoices",
    "archives",
    "channels",
    "outbox",
    "profiles",
    "viewer",
  ]);
});

it("marks a roster's choices outside the saved chat's member list as offered", () => {
  const roster = [
    { pubkey: key(3), name: "Bot" },
    { pubkey: key(6), name: "Helper" },
  ];
  const marks = (chat?: { members?: string[] }) => {
    const session = fresh();
    const channels = chat ? [{ id: "c", channelType: "solo", ...chat }] : [];
    Object.assign(session, {
      channels: { list: () => ({ status: "ready", channels }) },
    });
    return mentionCandidates(session, "c", true, roster).map((row) => [
      row.recipient.pubkey,
      row.member,
      !!row.offered,
    ]);
  };
  // Both stay members for listing; only the chat's own list keeps one a
  // member for Space.
  expect(marks({ members: [key(1), key(3)] })).toEqual([
    [key(3), true, false],
    [key(6), true, true],
  ]);
  // An unsaved draft, or a chat whose member list has not loaded, has only
  // the roster.
  for (const unknown of [undefined, {}, { members: [] }])
    expect(marks(unknown)).toEqual([
      [key(3), true, false],
      [key(6), true, false],
    ]);
});

it("offers directory people beside a New message's recipients, as in a DM", () => {
  const session = fresh();
  const release = reserveDirectMessageMentions("draft");
  try {
    const roster = [{ pubkey: key(4), name: "Cy" }];
    const offered = mentionCandidates(session, "draft", false, roster, [
      { pubkey: key(8), name: "Dee" },
    ]).map((row) => [row.recipient.pubkey, row.member]);
    expect(offered).toEqual([
      [key(4), true],
      [key(8), false],
    ]);
    expect(mentionAdmission(session, "draft", false, roster)(key(8))).toBe(
      true,
    );
  } finally {
    release();
  }
});

it("carries known execution into recipient choices without classifying directory-only agents", () => {
  const session = fresh();
  const identities = [
    { pubkey: key(3), name: "Remote", execution: "remote" },
    { pubkey: key(6), name: "Local", execution: "local", managed: true },
  ];
  Object.assign(session, {
    agentChoices: { snapshot: () => ({ identities }) },
  });
  const candidates = rows(
    [{ pubkey: key(8), name: "Unknown", isAgent: true }],
    session,
  );
  expect(
    candidates.find((row) => row.recipient.pubkey === key(3))?.execution,
  ).toBe("remote");
  expect(
    candidates.find((row) => row.recipient.pubkey === key(6))?.execution,
  ).toBe("local");
  expect(
    candidates.find((row) => row.recipient.pubkey === key(8))?.execution,
  ).toBeUndefined();
});

it("directory people that change nothing can be left out", () => {
  const directory = [
    { pubkey: key(1), name: "Ada Lovelace" }, // named member: no change
    { pubkey: key(3), name: "Bot", isAgent: true as const }, // agent member: no change
    { pubkey: key(2), name: "Bea" }, // unnamed member: names its row
    { pubkey: key(4), name: "Cy", isAgent: true as const }, // marks a member an agent
    { pubkey: key(5), name: "Gone" }, // archived member
    { pubkey: key(6), name: "Helper Two" }, // renames an outside agent
    { pubkey: key(7), name: "Near" }, // takes another community's agent row
    { pubkey: key(8), name: "Dee" }, // outsider
  ];
  const local = new Map(rows().map((row) => [row.recipient.pubkey, row]));
  const changes = directoryChanges(
    local,
    directory,
    profiles,
    (pubkey) => !!profiles.get(pubkey)?.name,
  );
  expect(changes.map((person) => person.pubkey)).toEqual(
    [2, 4, 5, 6, 7, 8].map(key),
  );
  expect(rows(changes)).toEqual(rows(directory));
  // Each other kept person does change the rows. The archived member has no
  // row to compare, so it is kept, which is safe.
  for (const person of changes.filter((p) => p.pubkey !== key(5)))
    expect(rows(changes.filter((other) => other !== person))).not.toEqual(
      rows(changes),
    );
});

it("shows the verified name each row is not, and matches every verified name", () => {
  const found = (preference: NamePreference) => {
    setNamePreference(preference);
    const session = fresh();
    const verifiedProfiles = new Map<string, unknown>([
      ...profiles,
      [
        key(4),
        {
          name: preference === "full-name" ? "Cy Test" : "cy",
          verified: { displayName: "cy", username: "cy", fullName: "Cy Test" },
        },
      ],
    ]);
    Object.assign(session, { profiles: { snapshot: () => verifiedProfiles } });
    const rowsFound = rows(
      [
        {
          pubkey: key(8),
          name: preference === "full-name" ? "Fake Name" : "fname",
          username: "fname",
          fullName: "Fake Name",
          profileNames: ["Fake"],
        },
      ],
      session,
    );
    return new Map(rowsFound.map((row) => [row.recipient.pubkey, row]));
  };
  try {
    const byUsername = found("username");
    expect(byUsername.get(key(8))).toMatchObject({
      recipient: { name: "fname" },
      otherName: "Fake Name",
      aliases: ["fname", "Fake Name", "Fake"],
    });
    // A member's names come from the shared verified profile.
    expect(byUsername.get(key(4))?.otherName).toBe("Cy Test");
    expect(byUsername.get(key(1))).not.toHaveProperty("otherName");
    const byFullName = found("full-name");
    expect(byFullName.get(key(8))).toMatchObject({
      recipient: { name: "Fake Name" },
      otherName: "@fname",
      aliases: ["Fake Name", "fname", "Fake"],
    });
    expect(byFullName.get(key(4))).toMatchObject({
      otherName: "@cy",
      aliases: expect.arrayContaining(["Cy Test", "cy"]),
    });
  } finally {
    setNamePreference("username");
  }
});

it("marks only the viewer's saved and hosted agents as theirs", () => {
  const owned = new Map(
    rows([
      { pubkey: key(8), name: "Mine", isAgent: true, ownerPubkey: key(1) },
      { pubkey: key(9), name: "Theirs", isAgent: true, ownerPubkey: key(4) },
    ]).map((row) => [row.recipient.pubkey, row.owned]),
  );
  // 3 and 6 are saved or hosted, and 7 is in another community. 8's directory
  // row names the viewer, but that claim is unverified. 9 belongs to someone
  // else; 4 is a person.
  expect(owned).toEqual(
    new Map([
      [key(1), false],
      [key(2), false],
      [key(3), true],
      [key(4), false],
      [key(6), true],
      [key(7), true],
      [key(8), false],
      [key(9), false],
    ]),
  );
});

it("offers the viewer's agents in a DM, where they are named but never added", () => {
  const session = fresh();
  Object.assign(session, {
    channels: {
      list: () => ({
        status: "ready",
        channels: [{ id: "c", name: "C", channelType: "dm", members }],
      }),
    },
    // A DM adds no one, so the add-member capability does not matter.
    outbox: { supports: () => false },
  });
  const offered = rows(undefined, session).map((row) => [
    row.recipient.pubkey,
    row.member,
    row.owned,
  ]);
  // Another community's agent (7) could only join, which this DM cannot do.
  expect(offered).toContainEqual([key(6), false, true]);
  expect(offered.map(([pubkey]) => pubkey)).not.toContain(key(7));
});

it("offers the owner's agents from other communities in a DM that adds agents", () => {
  const session = fresh();
  Object.assign(session, {
    channels: {
      list: () => ({
        status: "ready",
        channels: [{ id: "c", name: "C", channelType: "dm", members }],
      }),
    },
    directMessages: { available: true, agentsInPlace: true, add: vi.fn() },
  });
  const far = rows(undefined, session).find(
    (row) => row.recipient.pubkey === key(7),
  );
  expect(far).toMatchObject({ elsewhere: "other.example", agent: true });
});

it("offers no other community's agent in Bestie's DM, where a tag adds no one", () => {
  const session = fresh();
  // Stable snapshots, so the rows cache can answer a second read.
  const list = {
    status: "ready",
    channels: [{ id: "c", name: "C", channelType: "dm", members }],
  };
  const choices = { identities: agents };
  Object.assign(session, {
    channels: { list: () => list },
    agentChoices: { snapshot: () => choices },
    directMessages: { available: true, agentsInPlace: true, add: vi.fn() },
  });
  const offered = (fixed?: string) =>
    mentionCandidates(
      session,
      "c",
      false,
      undefined,
      undefined,
      elsewhere,
      fixed,
    ).map((row) => row.recipient.pubkey);
  // The same session answers both, so the page's fixed DM keys its rows.
  expect(offered()).toContain(key(7));
  expect(offered("c")).not.toContain(key(7));
  expect(offered()).toContain(key(7));
});

it("says an agent outside a DM that adds agents is not in it, and a person is not notified", () => {
  const dm = { channelType: "dm" } as const;
  expect(outsideMentionDetail(dm, undefined, true)).toBe("Not in DM");
  expect(outsideMentionDetail(dm)).toBe("Not in DM · Will not be notified");
});

it("matches kind:0's own handle only when no verified profile overrides it", () => {
  const session = fresh();
  const handles = new Map<string, unknown>([
    ...profiles,
    [key(2), { name: "John Doe", username: "jdoe" }],
    [
      key(4),
      {
        name: "Cy",
        username: "squat",
        verified: { displayName: "Cy", username: "cy" },
      },
    ],
  ]);
  Object.assign(session, { profiles: { snapshot: () => handles } });
  const found = new Map(
    rows(undefined, session).map((row) => [row.recipient.pubkey, row]),
  );
  expect(found.get(key(2))?.aliases).toContain("jdoe");
  expect(found.get(key(4))?.aliases).not.toContain("squat");
  // Only a verified username can lead (README section 4 rule 3).
  expect(found.get(key(2))).not.toHaveProperty("username");
  expect(found.get(key(4))?.username).toBe("cy");
});
