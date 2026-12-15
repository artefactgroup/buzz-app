import { useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import type {
  AttachmentRenderer,
  AttachmentRendererProps,
  ContributionReader,
  TargetOpener,
} from "./contracts";
import { ContributionBoundary, contributionKey } from "./ContributionBoundary";
import { WithTargetOpener } from "./opener";
import { resolveMatch } from "../../plugins/contributions";
import { RailSlot } from "../messages/LinkPreviews";

export function AttachmentView({
  registry,
  fallback,
  rail = false,
  ...props
}: Omit<AttachmentRendererProps, keyof TargetOpener | "size"> & {
  registry: ContributionReader<AttachmentRenderer>;
  fallback: ReactNode;
  /** Drawn in a preview rail, which slots the renderers that opt in. */
  rail?: boolean;
}) {
  const entries = useSyncExternalStore(
    registry.subscribe,
    registry.snapshot,
    registry.snapshot,
  );
  const entry = resolveMatch(entries, props.attachment);
  if (!entry) return fallback;
  const slotted = rail && !!entry.rail;
  const card = (
    <ContributionBoundary key={contributionKey(entry)} fallback={fallback}>
      <WithTargetOpener
        component={entry.component}
        props={slotted ? { ...props, size: "small" as const } : props}
        registry={registry}
        entry={entry}
      />
    </ContributionBoundary>
  );
  // A block each in a rail, so a copied selection puts each card on its own line.
  return slotted ? (
    <RailSlot>{card}</RailSlot>
  ) : rail ? (
    <div>{card}</div>
  ) : (
    card
  );
}
