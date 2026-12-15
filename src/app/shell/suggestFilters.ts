import type { GuideFilter } from "./SearchFilterGuide";

export type FilterSuggestions = {
  /** The filters whose names start with the typed word, in guide order. */
  filters: GuideFilter[];
  /** The word at the end of the text that a filter replaces. */
  typed: string;
  /** Whether the suggestions may take Enter from the results. */
  lead: boolean;
};

/**
 * The guide's filters whose names start with the word typed at the end of
 * `text`, such as `from:` for "fr". Only filters that take a value count.
 * Words in quotes, a question for `ask:` and finished operators suggest
 * nothing. A single letter suggests nothing either, so the first key of
 * every search doesn't bring them up.
 *
 * Suggestions lead the results only for a partial name of three or more
 * letters ("bef", "dur"). Shorter words and whole names ("in", "on",
 * "after") are ordinary search words too, so Enter keeps choosing a result.
 */
export function suggestFilters(
  text: string,
  filters: readonly GuideFilter[],
): FilterSuggestions | undefined {
  if (/^\s*ask:/i.test(text)) return undefined;
  const word = /(?:^|\s)([a-z]{2,})$/i.exec(text);
  const typed = word?.[1];
  if (!word || !typed) return undefined;
  const quotes = text.slice(0, word.index).split('"').length - 1;
  if (quotes % 2) return undefined;
  const name = typed.toLowerCase();
  const matching = filters.filter(
    ({ syntax }) => /^[a-z]+:$/.test(syntax) && syntax.startsWith(name),
  );
  if (!matching.length) return undefined;
  return {
    filters: matching,
    typed,
    lead:
      name.length >= 3 && !matching.some(({ syntax }) => syntax === `${name}:`),
  };
}
