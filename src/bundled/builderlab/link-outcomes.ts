import { ApiFailure } from "./communities/api";
import type { BuilderlabSession } from "./session";

/** Settings' guidance for a standing refusal. Its own copy: the shared
 * PUBKEY_ALREADY_BOUND message is also first-run setup's, where there is
 * nothing to sign out of. */
export const LINK_REFUSAL_GUIDANCE =
  "The Buzz identity on this device is already linked to a different Builderlab account, or was previously unlinked. Sign out, then sign in with the account you used when you set up this identity. If that doesn’t work, contact support.";

const refused = (error: unknown): error is ApiFailure =>
  error instanceof ApiFailure && error.code === "pubkey_already_bound";

/**
 * How the latest attempt to link this device's key ended, per sign-in. Any
 * attempt reports here, so Settings explains a refusal wherever it surfaced,
 * and stops once a later attempt links.
 */
export function createLinkOutcomes() {
  // Keyed by credential: a refusal never outlives or crosses its sign-in.
  const refusals = new WeakMap<object, ApiFailure>();
  const owners = new WeakMap<object, object>();
  const listeners = new Set<() => void>();
  const current = (session: BuilderlabSession) =>
    session.snapshot().status === "signed-in"
      ? refusals.get(session.credential())
      : undefined;
  return {
    /** A link attempt as `credential` ended: linked, or failed with `error`. */
    settled(credential: object, error?: unknown) {
      if (refused(error)) {
        refusals.set(credential, error);
        owners.set(error, credential);
      } else if (error === undefined || error instanceof ApiFailure) {
        // Linked, or refused for another reason. A failure that never got an
        // answer, such as a lost connection, says nothing new.
        if (!refusals.delete(credential)) return;
      } else return;
      for (const listener of listeners) listener();
    },
    /** The refusal standing against `session`'s current sign-in. */
    current,
    /** Whether `error` is a refusal that `session`'s Settings explains now:
     * one of its own sign-in's, and not since resolved. */
    explains(session: BuilderlabSession, error: unknown) {
      return (
        refused(error) &&
        !!current(session) &&
        owners.get(error) === session.credential()
      );
    },
    /** Changes to any outcome, or to `session`'s sign-in. */
    subscribe(session: BuilderlabSession, listener: () => void) {
      listeners.add(listener);
      const stop = session.subscribe(listener);
      return () => {
        listeners.delete(listener);
        stop();
      };
    },
  };
}
export type LinkOutcomes = ReturnType<typeof createLinkOutcomes>;
