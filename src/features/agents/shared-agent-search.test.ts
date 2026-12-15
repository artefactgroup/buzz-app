import { expect, it } from "vitest";
import { searchSharedAgents } from "./shared-agent-search";
import type { SharedAgent } from "./shared-agents";

const agent = (name: string, instructions = "Helps out.", owner = "ab") =>
  ({
    id: `${owner}:${name}`,
    name,
    owner,
    model: "gpt-5-mini",
    instructions,
  }) satisfies SharedAgent;

const found = (agents: SharedAgent[], query: string, sharer?: string) =>
  searchSharedAgents(agents, query, () => sharer).map(
    ({ agent }) => agent.name,
  );

it("finds a plural's singular in what an agent does", () => {
  const agents = [
    agent("Ledger", "Files expense reports."),
    agent("Digest", "Writes a weekly summary."),
    agent("Packer", "Labels each box."),
    agent("Scribe", "Turns notes into minutes."),
    agent("Tidy", "Fixes nothing at all."),
  ];
  expect(found(agents, "expenses")).toEqual(["Ledger"]);
  expect(found(agents, "summaries")).toEqual(["Digest"]);
  expect(found(agents, "boxes")).toEqual(["Packer"]);
  // "notes" is "note", never "not", so "nothing" doesn't match.
  expect(found(agents, "notes")).toEqual(["Scribe"]);
});

it("matches names and creators only as typed", () => {
  const agents = [agent("Expense Helper"), agent("Scribe", "Helps out.", "cd")];
  expect(found(agents, "expenses")).toEqual([]);
  expect(found(agents, "expense")).toEqual(["Expense Helper"]);
  expect(found([agent("Scribe")], "morgans", "Morgan")).toEqual([]);
});
