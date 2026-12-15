import type { LinkPreviewRenderer } from "../conversation/contracts";

/** What a link's card can draw, as the host reads its renderer's `sizes`:
 * `large` is the large slot's width over its height, held. */
export type CardChoice = Readonly<{
  small: boolean;
  large: number | undefined;
  prefer: "small" | "large";
}>;

const smallOnly: CardChoice = {
  small: true,
  large: undefined,
  prefer: "small",
};

/** The large slot's width over its height, held to 0.6–2, or undefined when
 * the renderer gave no usable aspect. */
function heldAspect(aspect: number | undefined) {
  const ratio = aspect ?? 0;
  return ratio > 0 && Number.isFinite(ratio)
    ? Math.min(2, Math.max(0.6, ratio))
    : undefined;
}

function read(renderer: LinkPreviewRenderer, url: string): CardChoice {
  try {
    const sizes = renderer.sizes?.(url) ?? {};
    const large = heldAspect(sizes.large?.aspect);
    if (large === undefined) return smallOnly;
    return {
      small: sizes.small === true,
      large,
      prefer: sizes.prefer === "large" ? "large" : "small",
    };
  } catch {
    return smallOnly;
  }
}

// One call per claimed link: a card's size never changes once it has drawn.
const seen = new WeakMap<LinkPreviewRenderer, Map<string, CardChoice>>();

/** What the card a rail renderer draws for `url` can be. A renderer without
 * `rail` has no slot and gets undefined; one without a usable `large` is
 * small only. */
export function cardChoice(
  renderer: LinkPreviewRenderer,
  url: string,
): CardChoice | undefined {
  if (!renderer.rail) return undefined;
  const byUrl = seen.get(renderer) ?? new Map<string, CardChoice>();
  seen.set(renderer, byUrl);
  const choice = byUrl.get(url) ?? read(renderer, url);
  byUrl.set(url, choice);
  return choice;
}

/** The size a card draws: large when it can only be large or prefers it,
 * otherwise small. Only ever a size the card declared. */
export const cardSize = (choice: CardChoice) =>
  choice.large !== undefined && (!choice.small || choice.prefer === "large")
    ? "large"
    : "small";
