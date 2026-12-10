import {
  Plugin,
  PluginKey,
  Selection,
  type EditorState,
  type Transaction,
} from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import { closeHistory } from "prosemirror-history";
import { annotationRevision } from "./composer-annotations";

export const SUGGESTION_LENGTH = 500;

/** A host-validated inline suggestion with the callbacks of the contribution
 * that published it. */
export type SuggestionMark = Readonly<{
  text: string;
  accept(): void;
  dismiss(): void;
}>;

type SuggestionState = Readonly<{
  revision: number;
  mark: SuggestionMark | undefined;
  /** Escape hides suggestions until the draft changes. */
  dismissed: number;
}>;
type Shown =
  | Readonly<{ revision: number; mark: SuggestionMark | undefined }>
  | Readonly<{ dismiss: number }>;

const suggestionKey = new PluginKey<SuggestionState>("composer-suggestion");

/** Text a suggestion may carry: one line, within the length cap. */
export function suggestionText(text: unknown): text is string {
  return (
    typeof text === "string" &&
    text.length > 0 &&
    text.length <= SUGGESTION_LENGTH &&
    !/[\r\n\u2028\u2029]/.test(text)
  );
}

/** The suggestion to draw now: only for the current document, with a
 * collapsed caret at the end of the draft, until Escape. */
export function drawnSuggestion(
  state: EditorState,
): SuggestionMark | undefined {
  const value = suggestionKey.getState(state);
  if (
    !value?.mark ||
    value.revision !== annotationRevision(state.doc) ||
    value.dismissed === value.revision ||
    !state.selection.empty ||
    state.selection.head !== Selection.atEnd(state.doc).head
  )
    return;
  return value.mark;
}

export function suggestionPlugin(className: string) {
  return new Plugin<SuggestionState>({
    key: suggestionKey,
    state: {
      init: () => ({ revision: 0, mark: undefined, dismissed: 0 }),
      apply(tr, value) {
        const shown = tr.getMeta(suggestionKey) as Shown | undefined;
        if (shown && "dismiss" in shown)
          return { ...value, dismissed: shown.dismiss };
        if (shown) return { ...value, ...shown };
        if (!tr.docChanged) return value;
        return { revision: 0, mark: undefined, dismissed: 0 };
      },
    },
    props: {
      decorations(state) {
        const mark = drawnSuggestion(state);
        if (!mark) return null;
        return DecorationSet.create(state.doc, [
          Decoration.widget(
            state.selection.head,
            () => {
              const span = document.createElement("span");
              span.className = className;
              span.setAttribute("aria-hidden", "true");
              span.setAttribute("contenteditable", "false");
              span.dataset.inlineSuggestion = "";
              span.textContent = mark.text;
              return span;
            },
            // The caret stays before the suggestion.
            { side: 1, key: `suggestion:${mark.text}`, ignoreSelection: true },
          ),
        ]);
      },
    },
  });
}

/** Shows `mark` for `revision`, or clears the suggestion when undefined. */
export function showSuggestion(
  state: EditorState,
  revision: number,
  mark: SuggestionMark | undefined,
): Transaction | undefined {
  if (mark && revision !== annotationRevision(state.doc)) return;
  const value = suggestionKey.getState(state);
  if (mark && value?.dismissed === revision) return;
  if (!mark && !value?.mark) return;
  return state.tr
    .setMeta(suggestionKey, { revision, mark } satisfies Shown)
    .setMeta("addToHistory", false);
}

/** Inserts the drawn suggestion at the caret as its own undo step. */
export function acceptSuggestion(
  state: EditorState,
): { tr: Transaction; mark: SuggestionMark } | undefined {
  const mark = drawnSuggestion(state);
  if (!mark) return;
  return { tr: closeHistory(state.tr).insertText(mark.text), mark };
}

/** Hides the drawn suggestion until the draft changes. */
export function dismissSuggestion(
  state: EditorState,
): { tr: Transaction; mark: SuggestionMark } | undefined {
  const mark = drawnSuggestion(state);
  if (!mark) return;
  const tr = state.tr
    .setMeta(suggestionKey, {
      dismiss: annotationRevision(state.doc),
    } satisfies Shown)
    .setMeta("addToHistory", false);
  return { tr, mark };
}
