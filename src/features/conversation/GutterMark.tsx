import { useSyncExternalStore } from "react";
import { type Contribution, resolveMatch } from "../../plugins/contributions";
import type { ChannelMessage } from "../relay/contracts";
import type { ContributionReader, GutterMark } from "./contracts";
import { ContributionBoundary, contributionKey } from "./ContributionBoundary";
import { ThreadIcon } from "../../shared/design-system/icons";

const empty: readonly Contribution<GutterMark>[] = [];
const noSubscribe = () => () => {};
const noMarks = () => empty;

export function useGutterMarks(
  registry: ContributionReader<GutterMark> | undefined,
) {
  return useSyncExternalStore(
    registry?.subscribe ?? noSubscribe,
    registry?.snapshot ?? noMarks,
    noMarks,
  );
}

/** Optional matchers cannot hide a message or prevent another match. */
export function matchingGutterMark(
  entries: readonly Contribution<GutterMark>[],
  message: ChannelMessage,
) {
  return resolveMatch(entries, message);
}

type Mark = Contribution<GutterMark> | undefined;
export function GutterMarkBadge({ mark }: { mark: Mark }) {
  if (!mark) return <ThreadIcon />;
  return (
    <ContributionBoundary key={contributionKey(mark)} fallback={<ThreadIcon />}>
      <mark.badge />
    </ContributionBoundary>
  );
}
