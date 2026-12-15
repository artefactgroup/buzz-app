import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { messageLinkOffer, type PageNavigation } from "../navigation/service";

type Offer = NonNullable<ReturnType<typeof messageLinkOffer>>;
// A visit is offered once: a reader that takes over from another (the inline
// sheet after its held offer) reveals at once.
const settledOffers = new WeakSet<Offer>();
// Readers holding an offer hear when it is spent elsewhere, and stop.
const spentListeners = new Set<() => void>();
let spentVersion = 0;
const subscribeSpent = (listener: () => void) => {
  spentListeners.add(listener);
  return () => void spentListeners.delete(listener);
};
const spentSnapshot = () => spentVersion;

/** Ends a visit's offer without one, as when its hold runs out or the person
 * asks for the thread itself: a pending offer stops, so no page takes the
 * visit late, and the reader drawn next reveals at once. */
export function spendMessageLinkOffer(navigation: PageNavigation | undefined) {
  const source = messageLinkOffer(navigation);
  if (!source || settledOffers.has(source)) return;
  settledOffers.add(source);
  spentVersion++;
  for (const listener of spentListeners) listener();
}

/** Whether this visit's offer has ended, re-rendering when it does. */
export function useSpentMessageLinkOffer(
  navigation: PageNavigation | undefined,
) {
  useSyncExternalStore(subscribeSpent, spentSnapshot, spentSnapshot);
  const source = messageLinkOffer(navigation);
  return !!source && settledOffers.has(source);
}

/** Whether a reader could hold this visit for a page's answer now. */
export function holdsMessageLinkOffer(navigation: PageNavigation | undefined) {
  const source = messageLinkOffer(navigation);
  return (
    !!source &&
    !settledOffers.has(source) &&
    source.available() &&
    source.remaining() > 0
  );
}

/** Hold the ordinary reveal only while the admitted link has an offer pending.
 * `onSettled` runs once the offer ends without a page taking the visit. */
export function useMessageLinkOffer(
  navigation: PageNavigation | undefined,
  verifiedRoot: () => string | undefined,
  checking = false,
  onSettled?: () => void,
) {
  useSyncExternalStore(subscribeSpent, spentSnapshot, spentSnapshot);
  const source = messageLinkOffer(navigation);
  const offer =
    source?.available() && !settledOffers.has(source) ? source : undefined;
  const [settled, setSettled] = useState<typeof offer>();
  const settledCallback = useRef(onSettled);
  settledCallback.current = onSettled;
  const hasTime = !!offer?.remaining();
  const root = hasTime ? verifiedRoot() : undefined;
  const awaitingRoot = hasTime && !root && checking;
  useLayoutEffect(() => {
    if (!offer || settled === offer) return;
    const settle = () => {
      settledOffers.add(offer);
      setSettled(() => offer);
      settledCallback.current?.();
    };
    if (!root) {
      if (!awaitingRoot) return;
      // A reply can be ready independently of its root on older relays.
      const timeout = setTimeout(settle, Math.min(250, offer.remaining()));
      return () => clearTimeout(timeout);
    }
    const request = new AbortController();
    // A tab can replace a reader in the same commit that verifies the target.
    // Let that reader's cleanup run before invoking a page's resolver.
    void Promise.resolve().then(async () => {
      if (request.signal.aborted) return;
      try {
        await offer.run(root, () => verifiedRoot() === root, request.signal);
      } finally {
        if (!request.signal.aborted) settle();
      }
    });
    return () => request.abort();
  }, [offer, root, settled, verifiedRoot, awaitingRoot]);
  return !!offer && settled !== offer && (!!root || awaitingRoot);
}
