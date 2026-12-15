import { expect, it } from "vitest";
import { guideFilters } from "./SearchFilterGuide";
import { suggestFilters } from "./suggestFilters";

const filters = guideFilters({ ask: true, scoped: false, people: true });
const suggest = (text: string, from = filters) => {
  const found = suggestFilters(text, from);
  return found && { ...found, filters: found.filters.map((f) => f.syntax) };
};

it("suggests the filters a typed word starts, whatever its case", () => {
  expect(suggest("fr")).toEqual({
    filters: ["from:"],
    typed: "fr",
    lead: false,
  });
  expect(suggest("deploy BEF")).toEqual({
    filters: ["before:"],
    typed: "BEF",
    lead: true,
  });
  expect(suggest("a")).toBeUndefined();
  expect(suggest("as")?.filters).toEqual(["ask:"]);
  expect(suggest("af")?.filters).toEqual(["after:"]);
  expect(suggest("deploy")).toBeUndefined();
});

it("leads only for a partial name of three or more letters", () => {
  for (const text of ["fro", "dur", "durin", "afte"])
    expect(suggest(text)?.lead).toBe(true);
  for (const text of ["du", "in", "on", "from", "after", "before"])
    expect(suggest(text)?.lead).toBe(false);
});

it("suggests nothing inside quotes, in a question or after an operator", () => {
  expect(suggest('"fr')).toBeUndefined();
  expect(suggest('"release fr')).toBeUndefined();
  expect(suggest('"release" fr')?.filters).toEqual(["from:"]);
  expect(suggest("ask: what did we bef")).toBeUndefined();
  expect(suggest("from:")).toBeUndefined();
  expect(suggest("from:me")).toBeUndefined();
  expect(suggest("-fr")).toBeUndefined();
  expect(suggest("fr ")).toBeUndefined();
});

it("leaves out filters the guide leaves out", () => {
  expect(suggest("in")?.filters).toEqual(["in:"]);
  expect(
    suggest("in", guideFilters({ ask: false, scoped: true })),
  ).toBeUndefined();
  expect(suggest("as", guideFilters({ ask: false, scoped: false }))).toBe(
    undefined,
  );
});
