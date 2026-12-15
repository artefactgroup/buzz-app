import { expect, it } from "vitest";
import { readIntegrationSources } from "./integrations";

type Filter = { limit: number; until?: number };

it("pages integration sources past one read's limit", async () => {
  const profiles = Array.from({ length: 450 }, (_, index) => ({
    id: String(index).padStart(64, "0"),
    pubkey: String(index).padStart(64, "a"),
    created_at: 1_000 - Math.floor(index / 3),
    kind: 0,
    content: "{}",
    tags: [["t", "buzz:integration-source"]],
    sig: "",
  }));
  const reads: Filter[] = [];
  const session = {
    readRemote: async ([filter]: readonly Filter[]) => {
      if (filter) reads.push(filter);
      return profiles
        .filter(
          (event) =>
            filter?.until === undefined || event.created_at <= filter?.until,
        )
        .slice(0, filter?.limit);
    },
  };
  const found = await readIntegrationSources(session as never);
  expect(new Set(found.map((event) => event.id)).size).toBe(450);
  expect(found).toHaveLength(450);
  expect(reads.length).toBeGreaterThan(2);
});
