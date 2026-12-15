import type { Decisions } from "../../features/decisions/service";
import { plainText } from "../../features/markdown/plain-text";
import { DEFAULT_LABELS, PRESETS, type TimePreset } from "./model";

/** Long enough for a provider, short enough that the label lands while the
 * user may still be looking. */
export const SUGGEST_TIMEOUT_MS = 10_000;
/** Below this, the item stays unlabeled and the user files it. */
const LABEL_CONFIDENCE = 0.5;
/** A reminder the user never asked for notifies, so it needs more. */
const REMIND_CONFIDENCE = 0.7;
/** Enough of a message to judge it, well inside the request limit. */
const TEXT_LIMIT = 4_000;

const REMIND: Readonly<
  Record<string, Readonly<{ when: string; at?: TimePreset }>>
> = {
  none: { when: "Nothing in it is time-sensitive." },
  soon: {
    when: "Someone needs an answer within the hour.",
    at: PRESETS.in1Hour,
  },
  tomorrow: {
    when: "It should be handled within a day.",
    at: PRESETS.tomorrow,
  },
  "next-week": {
    when: "It matters, but can wait a few days.",
    at: PRESETS.nextMonday,
  },
};

export type SavedMessage = Readonly<{
  content: string;
  /** Whether the person saving it wrote it. */
  own: boolean;
  /** Whether it already has a due time, so only its label is asked. */
  dated: boolean;
  /** The community the message comes from, for providers that bill it. */
  community: string | undefined;
}>;

/** Asks the decisions provider which label fits a saved message and, for an
 * undated one, whether it needs a reminder. Undefined when the provider
 * fails or isn't confident: the item then stays unlabeled. */
export async function suggestFor(
  decisions: Pick<Decisions, "decide">,
  message: SavedMessage,
) {
  const text = plainText(message.content, { limit: TEXT_LIMIT }).trim();
  if (!text) return undefined;
  const result = await decisions.decide({
    state: `${message.own ? "A message I wrote" : "A message someone sent me"}, which I saved:\n\n${text}`,
    questions: {
      label: {
        type: "choice",
        instructions: "Which label fits why I saved this message?",
        options: Object.fromEntries(
          DEFAULT_LABELS.map((label) => [label.id, label.description]),
        ),
      },
      ...(message.dated
        ? {}
        : {
            remind: {
              type: "choice" as const,
              instructions: "When should I be reminded about it?",
              options: Object.fromEntries(
                Object.entries(REMIND).map(([key, { when }]) => [key, when]),
              ),
            },
          }),
    },
    timeoutMs: SUGGEST_TIMEOUT_MS,
    ...(message.community ? { community: message.community } : {}),
  });
  if (result.outcome !== "answered") return undefined;
  const { label, remind } = result.answers;
  if (
    label?.type !== "choice" ||
    label.confidence < LABEL_CONFIDENCE ||
    !DEFAULT_LABELS.some(({ id }) => id === label.choice)
  )
    return undefined;
  const preset =
    remind?.type === "choice" && remind.confidence >= REMIND_CONFIDENCE
      ? Object.hasOwn(REMIND, remind.choice)
        ? REMIND[remind.choice]?.at
        : undefined
      : undefined;
  return {
    label: label.choice,
    ...(preset ? { notBefore: preset.at() } : {}),
  };
}
