import { describe, expect, it } from "vitest";
import { peopleOrder } from "./people-order";

const names = (people: { name: string }[]) => people.map(({ name }) => name);

describe("peopleOrder", () => {
  it("puts the best name match first, then orders by name and key", () => {
    const people = [
      { name: "Sam Mayer", pubkey: "1" },
      { name: "Maya Chen", pubkey: "2" },
      { name: "maya", pubkey: "3" },
      { name: "Zoë Mays", pubkey: "4" },
      { name: "Kim Ramaya", pubkey: "5" },
      { name: "Maya Chen", pubkey: "0" },
      { name: "Ben", pubkey: "6" },
    ];
    const sorted = [...people].sort(peopleOrder("May"));
    // Names that start with it, then a later word that does, then the rest;
    // each group by name.
    expect(names(sorted)).toEqual([
      "maya",
      "Maya Chen",
      "Maya Chen",
      "Sam Mayer",
      "Zoë Mays",
      "Ben",
      "Kim Ramaya",
    ]);
    // Equal names keep key order.
    expect(sorted[1]?.pubkey).toBe("0");
  });

  it("matches accents and words in any order, across a large roster", () => {
    const roster = Array.from({ length: 3000 }, (_, index) => ({
      name: `Person ${index + 1}`,
      pubkey: String(index),
    }));
    const people = [...roster, { name: "Chén Máya", pubkey: "x" }];
    const sorted = [...people].sort(peopleOrder("maya che"));
    expect(sorted[0]?.pubkey).toBe("x");
    const numbered = [...roster].sort(peopleOrder("person 42"));
    expect(names(numbered.slice(0, 3))).toEqual([
      "Person 42",
      "Person 420",
      "Person 421",
    ]);
  });
});
