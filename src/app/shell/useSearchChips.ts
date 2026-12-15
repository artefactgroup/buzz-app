import { npubEncode } from "nostr-tools/nip19";
import { type RefObject, useState } from "react";
import type { ChannelSummary } from "../../features/relay/contracts";
import type { SearchChip } from "./SearchChoices";
import {
  isHexPubkey,
  isViewerHandle,
  parseAuthorKindFilter,
  parseSearchOperators,
} from "./parseSearchOperators";

/** The chip for a person: an author with `from`, your DM with them with `in`. */
export function personChip(
  kind: "from" | "in",
  pubkey: string,
  name: string,
): SearchChip {
  return {
    operand: kind === "in" ? `in:@${pubkey}` : `from:${pubkey}`,
    text: `${kind}:@${name}`,
    // Its first word reopens the picker on this person.
    edit: `${kind}:@${name.split(/\s/)[0]}`,
    label: `Remove ${kind === "in" ? "conversation with" : "author"} ${name}`,
    title: npubEncode(pubkey),
  };
}

/** The chip for a channel: its id keeps the choice exact past any namesake,
 * and the chip shows its name. */
export function channelChip(
  channel: Pick<ChannelSummary, "id" | "name">,
): SearchChip {
  return {
    operand: `in:${channel.id}`,
    text: `in:#${channel.name}`,
    edit: `in:#${channel.name}`,
    label: `Remove channel ${channel.name}`,
    title: channel.id,
  };
}

/** The chip for a complete date filter, such as `during:7d`. */
export function dateChip(operand: string): SearchChip {
  return {
    operand,
    text: operand,
    edit: operand,
    label: `Remove date ${operand}`,
  };
}

const operatorOf = (operand: string) =>
  operand.slice(0, operand.indexOf(":")).toLowerCase();

/**
 * Chosen filters, shown as chips ahead of the typed text. The query holds
 * their exact operands first, then whatever the input shows.
 */
export function useSearchChips({
  query,
  onQueryChange,
  input,
  channels,
  searchFrom,
  viewer,
  profileName,
  personName,
}: {
  query: string;
  onQueryChange: (query: string) => void;
  /** The field, focused again after a chip changes. */
  input: RefObject<HTMLElement | null>;
  /** Channels a restored `in:` can name by id. */
  channels: readonly ChannelSummary[];
  /** Whether the relay reads `from:people` and `from:agents`. */
  searchFrom: boolean;
  /** The viewer's key, which `from:me` names. */
  viewer: string | undefined;
  /** A person's name from their profile, once it has loaded. */
  profileName: (pubkey: string) => string | undefined;
  /** A person's name as their chip shows it. */
  personName: (pubkey: string) => string;
}) {
  /**
   * Reads chips back from a query's leading filter operands, as choosing them
   * made them. A query remembered between openings, or searched again, keeps
   * the exact operands but not the chips that show them by name.
   */
  const restoreChips = (text: string) => {
    const restored: SearchChip[] = [];
    const token = /(\S+)(?: |$)/y;
    let end = 0;
    for (let match = token.exec(text); match; match = token.exec(text)) {
      const operand = match[1] ?? "";
      const [, operator = "", value = ""] =
        /^([a-z]+):(.*)$/i.exec(operand) ?? [];
      const kind = operator.toLowerCase();
      const me = kind === "from" && isViewerHandle(value);
      const pubkey = me ? (viewer ?? "") : value.replace(/^@/, "");
      // `me` reads as the viewer's name once it's known.
      const person =
        (me && !!profileName(pubkey)) ||
        (kind === "from" && isHexPubkey(value)) ||
        (kind === "in" && value.startsWith("@") && isHexPubkey(pubkey));
      const channel =
        kind === "in" && !person
          ? channels.find(
              // A conversation chips as its person, not as a channel.
              ({ id, channelType, huddle }) =>
                id === value && channelType !== "dm" && !huddle,
            )
          : undefined;
      if (me && person)
        restored.push({
          ...personChip("from", pubkey, `${personName(pubkey)} (me)`),
          operand,
          edit: operand,
        });
      else if (me)
        restored.push({
          operand,
          text: operand,
          edit: operand,
          label: "Remove author me",
        });
      else if (kind === "from" && searchFrom && parseAuthorKindFilter(value)) {
        const authorKind = parseAuthorKindFilter(value);
        const canonical = `from:${authorKind}`;
        restored.push({
          operand,
          text: canonical,
          edit: canonical,
          label:
            authorKind === "agents"
              ? "Remove agents-only filter"
              : "Remove people-only filter",
        });
      } else if (person)
        restored.push({
          ...personChip(kind as "from" | "in", pubkey, personName(pubkey)),
          operand,
        });
      else if (channel) restored.push({ ...channelChip(channel), operand });
      // Only a date the parser reads; anything else is literal text.
      else if (
        /^(after|before|on|during)$/.test(kind) &&
        !parseSearchOperators(operand).text
      )
        restored.push(dateChip(operand));
      else break;
      end = token.lastIndex;
    }
    return { chips: restored, visible: text.slice(end) };
  };
  const [chipState, setChipState] = useState<{
    query: string;
    chips: readonly SearchChip[];
  }>();
  const [openingQuery] = useState(query);
  const chips =
    chipState?.query === query
      ? chipState.chips
      : query === openingQuery
        ? restoreChips(query).chips
        : [];
  const chipPrefix = chips.map(({ operand }) => `${operand} `).join("");
  const displayQuery = chips.length
    ? query.slice(chipPrefix.length)
    : undefined;
  const setChipQuery = (next: readonly SearchChip[], visible: string) => {
    const nextQuery = `${next.map(({ operand }) => `${operand} `).join("")}${visible}`;
    setChipState(next.length ? { query: nextQuery, chips: next } : undefined);
    onQueryChange(nextQuery);
  };
  const removeChip = (chip: SearchChip) => {
    setChipQuery(
      chips.filter((other) => other !== chip),
      displayQuery ?? "",
    );
    input.current?.focus();
  };
  /**
   * Backspace before the text turns the last chip back into its text. It ends
   * the query, where its picker opens again to choose an exact value.
   */
  const editLastChip = () => {
    const last = chips.at(-1);
    if (!last) return;
    const text = displayQuery?.trimEnd();
    setChipQuery(chips.slice(0, -1), text ? `${text} ${last.edit}` : last.edit);
  };
  /**
   * Replace the operator token at `tokenStart` with a chip. A chip for the
   * same operator is replaced; other operators are independent filters. The
   * parser keeps the last `from:` or `in:`, so a typed one ahead of the chip
   * would win: it goes too, outside quotes. Date bounds intersect instead.
   */
  const selectChip = (
    tokenStart: number,
    tokenEnd: number,
    chip: SearchChip,
    focus = true,
  ) => {
    const visible = `${query.slice(chipPrefix.length, tokenStart)}${query.slice(tokenEnd).trimStart()}`;
    const kind = operatorOf(chip.operand);
    setChipQuery(
      [...chips.filter((other) => operatorOf(other.operand) !== kind), chip],
      kind === "from" || kind === "in"
        ? visible
            .replace(
              new RegExp(`"[^"]*"?|(^|\\s)${kind}:\\S+`, "gi"),
              (token, lead?: string) =>
                token.startsWith('"') ? token : (lead ?? ""),
            )
            .trimStart()
        : visible,
    );
    if (focus) input.current?.focus();
  };
  return {
    chips,
    /** The chips' operands as the query starts with them. */
    chipPrefix,
    displayQuery,
    restoreChips,
    setChipQuery,
    removeChip,
    editLastChip,
    selectChip,
  };
}
