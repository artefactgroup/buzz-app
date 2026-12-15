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
import { type Contribution, resolveMatch } from "../../plugins/contributions";
import type { Attachment } from "../relay/contracts";
import { RailSlot, type RailItem } from "../messages/PreviewRail";
import { cardChoice, cardSize } from "../messages/card-sizes";

const noRenderers: readonly Contribution<AttachmentRenderer>[] = [];
const noRegistry = {
  subscribe: () => () => {},
  snapshot: () => noRenderers,
};

export function useAttachmentRenderers(
  registry: ContributionReader<AttachmentRenderer> | undefined,
) {
  const { subscribe, snapshot } = registry ?? noRegistry;
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** The rail slot `attachment`'s card gets: small for the host's own card,
 * none for a renderer that draws its own size, and for a renderer that sets
 * `rail`, the size its `sizes` chose. Where large can't fit, a card that can
 * be small draws small, and one that can only be large gets null: the host
 * draws its own card instead. */
export function attachmentSlot(
  renderers: readonly Contribution<AttachmentRenderer>[],
  attachment: Attachment,
  fitsLarge = true,
): RailItem["slot"] | null {
  const entry = resolveMatch(renderers, attachment);
  if (!entry) return "small";
  // `sizes` sees only these, so two messages that share a file under
  // different names or types get their own choice, and nothing else can.
  const { url, name, mime, size } = attachment;
  const choice = cardChoice(
    entry,
    { url, name, mime, size },
    JSON.stringify([url, name, mime, size]),
  );
  if (!choice) return undefined;
  if (cardSize(choice) === "small" || choice.large === undefined)
    return "small";
  if (fitsLarge) return { large: choice.large };
  return choice.small ? "small" : null;
}

/** The size a slotted renderer is told. */
export const slotSize = (slot: RailItem["slot"]) =>
  slot && (slot === "small" ? "small" : "large");

type ViewProps = Omit<AttachmentRendererProps, keyof TargetOpener | "size"> & {
  registry: ContributionReader<AttachmentRenderer>;
  fallback: ReactNode;
};

/** The card the renderer that claims the attachment draws, or `fallback`. In
 * a rail (`slotted`), a renderer that sets `rail` is told `size`, its slot, and
 * `fallback` takes the small slot when a renderer that draws its own size
 * fails. */
export function AttachmentCard({
  registry,
  fallback,
  slotted = false,
  size,
  ...props
}: ViewProps & {
  slotted?: boolean;
  size?: AttachmentRendererProps["size"];
}) {
  const entries = useAttachmentRenderers(registry);
  const entry = resolveMatch(entries, props.attachment);
  if (!entry) return fallback;
  const failed =
    slotted && !entry.rail ? <RailSlot>{fallback}</RailSlot> : fallback;
  return (
    <ContributionBoundary key={contributionKey(entry)} fallback={failed}>
      <WithTargetOpener
        component={entry.component}
        props={entry.rail ? { ...props, size } : props}
        registry={registry}
        entry={entry}
      />
    </ContributionBoundary>
  );
}

/** `AttachmentCard` for a host that draws it outside a preview rail. In a row
 * of its own (`rail`), the renderers that opt in get the small slot. */
export function AttachmentView({
  rail = false,
  ...props
}: ViewProps & {
  rail?: boolean;
}) {
  const entries = useAttachmentRenderers(props.registry);
  if (!rail || !resolveMatch(entries, props.attachment))
    return <AttachmentCard {...props} />;
  // The composer's row has no large slot.
  const slot = attachmentSlot(entries, props.attachment, false);
  if (slot === null) return props.fallback;
  const card = <AttachmentCard {...props} slotted size={slotSize(slot)} />;
  // A block each in a row, so a copied selection puts each card on its own line.
  return slot ? <RailSlot>{card}</RailSlot> : <div>{card}</div>;
}
