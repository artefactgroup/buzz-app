import { describe, expect, it, vi } from "vitest";
import type { LinkPreviewRenderer } from "../conversation/contracts";
import { type CardChoice, cardChoice, cardSize } from "./card-sizes";

const renderer = (
  sizes: LinkPreviewRenderer["sizes"],
  rail = true,
): LinkPreviewRenderer =>
  ({
    id: "frames",
    title: "Frames",
    matches: () => true,
    component: () => null,
    sizes,
    ...(rail ? { rail: true } : {}),
  }) as LinkPreviewRenderer;
const url = "https://frames.example/1";
const choose = (sizes: LinkPreviewRenderer["sizes"]) =>
  cardChoice(renderer(sizes), url, url);

describe("cardChoice", () => {
  it("reads what a rail renderer declares, holding the aspect", () => {
    expect(choose(() => ({ large: { aspect: 9 } }))).toEqual({
      small: false,
      large: 2,
      prefer: "small",
    });
    expect(
      choose(() => ({ small: true, large: { aspect: 1.5 }, prefer: "large" })),
    ).toEqual({ small: true, large: 1.5, prefer: "large" });
  });

  it("is small only without a usable large, and ignores keys it doesn't know", () => {
    const unknown = () => ({ small: true, huge: {}, prefer: "huge" });
    for (const sizes of [
      undefined,
      () => undefined,
      () => ({ large: { aspect: Number.NaN } }),
      () => {
        throw new Error("broken");
      },
      unknown as unknown as LinkPreviewRenderer["sizes"],
    ])
      expect(choose(sizes)).toEqual({
        small: true,
        large: undefined,
        prefer: "small",
      });
  });

  it("asks once per link, and only a rail renderer", () => {
    const sizes = vi.fn(() => ({ large: { aspect: 1 } }));
    const frames = renderer(sizes);
    cardChoice(frames, url, url);
    cardChoice(frames, url, url);
    expect(sizes).toHaveBeenCalledTimes(1);
    expect(cardChoice(renderer(sizes, false), url, url)).toBeUndefined();
    expect(sizes).toHaveBeenCalledTimes(1);
  });
});

it("sizes a card large only when it can only be large or prefers it", () => {
  const flexible: CardChoice = { small: true, large: 1.5, prefer: "small" };
  expect(
    [
      { ...flexible, small: false },
      { ...flexible, prefer: "large" as const },
      flexible,
      { ...flexible, large: undefined },
    ].map(cardSize),
  ).toEqual(["large", "large", "small", "small"]);
});
