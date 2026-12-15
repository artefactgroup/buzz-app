// @vitest-environment jsdom
import { Context } from "@deepseek-ai/cordis";
import { afterEach, expect, it, vi } from "vitest";
import { createCommunities, type Communities } from "./service";
import {
  communityActionLabel,
  communityName,
  communitySwitcherLabels,
  publishedCommunityName,
} from "./names";
import { flush } from "../relay/testing";

const viewer = "a".repeat(64);
const other = "c".repeat(64);
const origin = "https://community.example";
const roots: Context[] = [];
const keep = [] as (() => void)[];
function setup() {
  localStorage.setItem(
    `buzz-client.v1:${viewer}`,
    JSON.stringify({
      profile: { name: "You", picture: "" },
      selected: null,
      memberships: [
        { id: origin, name: "Saved label" },
        { id: "https://other.example", name: "Other" },
      ],
    }),
  );
  const reads: string[] = [];
  let resolve = (_: Response) => {};
  const held = new Promise<Response>((done) => {
    resolve = done;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      reads.push(url);
      if (url === "/api/relay/identity") return Response.json({ viewer });
      if (url === "/api/relay/register") return Response.json({});
      if (
        url.includes(encodeURIComponent(origin)) &&
        url.endsWith("/icon-info")
      )
        return held;
      if (url.endsWith("/icon-info"))
        return Response.json({ name: "Buzz Relay" });
      throw new Error("Unexpected request");
    }),
  );
  const ctx = new Context();
  roots.push(ctx);
  const client = createCommunities(ctx, true);
  return { client, reads, resolve };
}
const membership = (client: Communities) => {
  const community = client.snapshot().memberships[0];
  if (!community) throw new Error("Missing fixture membership");
  return community;
};
afterEach(async () => {
  for (const release of keep.splice(0)) release();
  for (const root of roots.splice(0)) await root.fiber.dispose();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps the saved label until the community publishes a name, without saving that name into the membership", async () => {
  const { client, reads, resolve } = setup();
  await flush();
  expect(communityName(membership(client))).toBe("Saved label");
  expect(reads).toEqual(["/api/relay/identity"]);
  keep.push(client.retainPresentation());
  await vi.waitFor(() =>
    expect(reads.some((url) => url.endsWith("/icon-info"))).toBe(true),
  );
  resolve(
    Response.json({
      name: "Published",
      icon: "https://images.example/logo.png",
    }),
  );
  await vi.waitFor(() =>
    expect(communityName(membership(client))).toBe("Published"),
  );
  expect(communityActionLabel(membership(client))).toBe(
    "Published — https://community.example",
  );
  // Ordinary preference persistence must not promote optional metadata into
  // legacy membership fields.
  client.saveProfile({ name: "Updated local profile", picture: "" });
  expect(
    JSON.parse(localStorage.getItem(`buzz-client.v1:${viewer}`) ?? "null")
      .memberships[0],
  ).toEqual({ id: origin, name: "Saved label" });
  expect(reads.filter((url) => url.endsWith("/session"))).toEqual([]);
});

it("clears device-only names saved by earlier builds, for every account, and shows the community's own name", async () => {
  const legacy = (account: string) =>
    `buzz-community-name.v1:${JSON.stringify([origin, account])}`;
  localStorage.setItem(legacy(viewer), "Old nickname");
  localStorage.setItem(legacy(other), "Other account's nickname");
  localStorage.setItem("buzz-unrelated", "kept");
  const { client, resolve } = setup();
  resolve(Response.json({}));
  await flush();
  expect(communityName(membership(client))).toBe("Saved label");
  expect(localStorage.getItem(legacy(viewer))).toBeNull();
  expect(localStorage.getItem(legacy(other))).toBeNull();
  expect(localStorage.getItem("buzz-unrelated")).toBe("kept");
});

it("does not apply a discovery response after its consumers are released", async () => {
  const { client, reads, resolve } = setup();
  await flush();
  const release = client.retainPresentation();
  await vi.waitFor(() =>
    expect(reads.some((url) => url.includes(encodeURIComponent(origin)))).toBe(
      true,
    ),
  );
  release();
  resolve(Response.json({ name: "Late" }));
  await flush();
  expect(communityName(membership(client))).toBe("Saved label");
});

it("filters untrusted names and keeps generic relay metadata from replacing a useful saved default", () => {
  for (const value of [
    null,
    {},
    "",
    " ",
    "Buzz Relay",
    "a".repeat(101),
    "line\nbreak",
    "control\u0000name",
  ])
    expect(publishedCommunityName(value)).toBeUndefined();
  expect(publishedCommunityName("  Community  ")).toBe("Community");
});

it("ignores an old membership's metadata response after removal and rejoin at the same origin", async () => {
  const { client, reads, resolve } = setup();
  await flush();
  keep.push(client.retainPresentation());
  await vi.waitFor(() =>
    expect(reads.some((url) => url.includes(encodeURIComponent(origin)))).toBe(
      true,
    ),
  );
  await client.leave(origin, { purge: false });
  const fetch = vi.mocked(globalThis.fetch);
  fetch.mockImplementation(async () => {
    throw new Error("offline");
  });
  client.joined(
    { id: origin, name: "Rejoined default" },
    { name: "You", picture: "" },
  );
  resolve(Response.json({ name: "Obsolete response" }));
  await flush();
  const rejoined = client
    .snapshot()
    .memberships.find((entry) => entry.id === origin);
  expect(rejoined?.publishedName).toBeUndefined();
  expect(rejoined?.name).toBe("Rejoined default");
});

it("labels switcher rows by name, else the address's first part, and spells out clashes", () => {
  const labels = communitySwitcherLabels([
    {
      id: "https://honeycomb.communities.buzz.xyz",
      name: "honeycomb.communities.buzz.xyz",
    },
    { id: "https://secondary.example", name: "Secondary" },
    {
      id: "https://garden.example",
      name: "garden.example",
      publishedName: "Garden Club",
    },
    {
      id: "https://mobile.communities.buzz.xyz",
      name: "mobile.communities.buzz.xyz",
    },
    { id: "https://mobile.public.example", name: "mobile.public.example" },
    {
      id: "https://east.example",
      name: "east.example",
      publishedName: "Studio",
    },
    {
      id: "https://west.example",
      name: "west.example",
      publishedName: "Studio",
    },
    { id: "https://studio.example", name: "studio.example" },
    {
      id: "https://tea.example",
      name: "tea.example",
      publishedName: "TEA.example",
    },
  ]);
  expect([...labels.values()]).toEqual([
    "honeycomb",
    "Secondary",
    "Garden Club",
    "mobile.communities.buzz.xyz",
    "mobile.public.example",
    "east.example",
    "west.example",
    "studio.example",
    "tea",
  ]);
});

it("keeps resolving switcher clashes until every label is distinct", () => {
  const labels = communitySwitcherLabels([
    { id: "https://one.example", name: "one.example", publishedName: "Team" },
    { id: "https://team.two.example", name: "team.two.example" },
    {
      id: "https://other.example",
      name: "other.example",
      publishedName: "one.example",
    },
  ]);
  expect([...labels.values()]).toEqual([
    "one.example",
    "team.two.example",
    "other.example",
  ]);
});

it("treats switcher names that differ only in spacing as a clash", () => {
  const labels = communitySwitcherLabels([
    {
      id: "https://blue.example",
      name: "blue.example",
      publishedName: "Team Blue",
    },
    {
      id: "https://navy.example",
      name: "navy.example",
      publishedName: "Team  Blue",
    },
  ]);
  expect([...labels.values()]).toEqual(["blue.example", "navy.example"]);
});
