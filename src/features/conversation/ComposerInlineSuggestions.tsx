import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import type { Contribution } from "../../plugins/contributions";
import type { ComposerInputElement } from "../messages/composer-dom";
import {
  suggestionText,
  type SuggestionMark,
} from "../messages/composer-suggestion";
import { ContributionBoundary, contributionKey } from "./ContributionBoundary";
import type {
  CompletionContext,
  ComposerObservation,
  ContributionReader,
  InlineSuggester,
  InlineSuggestion,
} from "./contracts";

type Lane = Readonly<{
  observation: ComposerObservation;
  mark: SuggestionMark;
}>;

const ordered = (suggesters: readonly Contribution<InlineSuggester>[]) =>
  [...suggesters].sort(
    (a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.key < b.key ? -1 : 1),
  );

/** A publication stays drawable while the draft and caret match the
 * observation it answered, even after the caret has moved away and back. */
const sameCaret = (a: ComposerObservation, b: ComposerObservation) =>
  a.revision === b.revision &&
  a.text === b.text &&
  a.start === b.start &&
  a.end === b.end;

function quietly(callback: (() => void) | undefined) {
  return () => {
    try {
      callback?.();
    } catch {
      /* A suggester callback cannot undo the host's edit. */
    }
  };
}

/** Publications for one destination of one editor. Retiring it revokes every
 * outstanding `publish` and clears the suggestion. */
function createSession(registry: ContributionReader<InlineSuggester>) {
  const lanes = new Map<Contribution<InlineSuggester>, Lane>();
  // A failed suggester's timers may still hold `publish`.
  const failed = new Set<Contribution<InlineSuggester>>();
  let element: ComposerInputElement | undefined;
  let current: ComposerObservation | undefined;
  const show = () => {
    if (!element) return;
    const observation = current;
    const chosen = observation
      ? ordered(registry.snapshot())
          .map((suggester) => lanes.get(suggester))
          .find((lane) => lane && sameCaret(lane.observation, observation))
      : undefined;
    // The completion list sets this while it shows, and owns Tab then.
    const listOpen = element.getAttribute("aria-haspopup") === "listbox";
    if (chosen && current && !listOpen)
      element.showSuggestion(current.revision, chosen.mark);
    else element.showSuggestion(0, undefined);
  };
  const drop = (suggester: Contribution<InlineSuggester>) => {
    if (lanes.delete(suggester)) show();
  };
  return {
    attach(next: ComposerInputElement) {
      element = next;
    },
    redraw: () => show(),
    observe(observation: ComposerObservation | undefined) {
      if (observation === current) return;
      current = observation;
      show();
    },
    publish(
      suggester: Contribution<InlineSuggester>,
      observation: ComposerObservation,
      suggestion: InlineSuggestion,
    ) {
      if (
        !element ||
        observation !== current ||
        failed.has(suggester) ||
        !registry.snapshot().includes(suggester) ||
        !suggestion ||
        !suggestionText(suggestion.text) ||
        (suggestion.onAccept !== undefined &&
          typeof suggestion.onAccept !== "function") ||
        (suggestion.onDismiss !== undefined &&
          typeof suggestion.onDismiss !== "function")
      )
        return false;
      const lane: Lane = {
        observation,
        mark: Object.freeze({
          text: suggestion.text,
          accept: quietly(suggestion.onAccept),
          dismiss: quietly(suggestion.onDismiss),
        }),
      };
      lanes.set(suggester, lane);
      show();
      return () => {
        if (lanes.get(suggester) !== lane) return;
        lanes.delete(suggester);
        show();
      };
    },
    drop,
    fail(suggester: Contribution<InlineSuggester>) {
      failed.add(suggester);
      drop(suggester);
    },
    retire() {
      lanes.clear();
      element?.showSuggestion(0, undefined);
      element = current = undefined;
    },
  };
}
type Host = ReturnType<typeof createSession>;

/** Mounts each registered inline suggester against the focused composer's
 * draft and caret, and draws the first valid suggestion. `epoch` names the
 * destination: changing it, or `enabled`, revokes every publication. */
export function ComposerInlineSuggestions({
  registry,
  input,
  enabled,
  epoch,
  ...context
}: CompletionContext & {
  registry: ContributionReader<InlineSuggester>;
  input: RefObject<ComposerInputElement | null>;
  enabled: boolean;
  epoch: string;
}) {
  const suggesters = useSyncExternalStore(
    registry.subscribe,
    registry.snapshot,
    registry.snapshot,
  );
  const live = enabled && suggesters.length > 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new destination starts a new session.
  const host = useMemo(
    () => createSession(registry),
    [registry, input, live, epoch],
  );
  const [observed, setObserved] =
    useState<Readonly<{ host: Host; observation: ComposerObservation }>>();
  useEffect(() => {
    const element = input.current;
    if (!element || !live) return;
    host.attach(element);
    const observe = () => {
      const next = element.suggestionObservation() ?? undefined;
      host.observe(next);
      if (!next) return;
      setObserved((last) =>
        last?.host === host && last.observation === next
          ? last
          : { host, observation: next },
      );
    };
    // Composed text must not land beside a suggestion.
    const compose = () => host.observe(undefined);
    // The editor marks composition over only after this listener runs.
    const settle = () => queueMicrotask(observe);
    // Every editor transaction emits `select`; composition can end without one.
    element.addEventListener("select", observe);
    element.addEventListener("focus", observe);
    element.addEventListener("blur", observe);
    element.addEventListener("compositionstart", compose);
    element.addEventListener("compositionend", settle);
    const list = new MutationObserver(host.redraw);
    list.observe(element, { attributeFilter: ["aria-haspopup"] });
    observe();
    return () => {
      list.disconnect();
      element.removeEventListener("select", observe);
      element.removeEventListener("focus", observe);
      element.removeEventListener("blur", observe);
      element.removeEventListener("compositionstart", compose);
      element.removeEventListener("compositionend", settle);
      host.retire();
    };
  }, [input, live, host]);
  if (!live || observed?.host !== host) return null;
  const { observation } = observed;
  return suggesters.map((suggester) => (
    <ContributionBoundary
      key={contributionKey(suggester)}
      fallback={null}
      resetIdentity={host}
      onFailedChange={(failure) => {
        if (failure) host.fail(suggester);
      }}
    >
      <Suggester
        {...context}
        suggester={suggester}
        host={host}
        observation={observation}
      />
    </ContributionBoundary>
  ));
}

function Suggester({
  suggester,
  host,
  observation,
  ...context
}: CompletionContext & {
  suggester: Contribution<InlineSuggester>;
  host: Host;
  observation: ComposerObservation;
}) {
  useEffect(() => () => host.drop(suggester), [host, suggester]);
  const publish = useCallback(
    (suggestion: InlineSuggestion) =>
      host.publish(suggester, observation, suggestion),
    [host, suggester, observation],
  );
  const Component = suggester.component;
  return <Component {...context} observation={observation} publish={publish} />;
}
