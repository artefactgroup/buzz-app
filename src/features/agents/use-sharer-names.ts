// Who shared each Marketplace listing, for its card and for searching by
// creator. A search that matches creators waits for this lookup before it
// says nothing matched.
import { useEffect, useState, useSyncExternalStore } from "react";
import { useProfileGeneration } from "../relay/react";
import type { RelaySession } from "../relay/session";

export type SharerNames = Readonly<{
  /** The sharer's profile, once one with a real name is read. */
  profile: (
    pubkey: string,
  ) => Readonly<{ name: string; username?: string }> | undefined;
  /** The lookup for every sharer asked for has answered. */
  settled: boolean;
  /** It answered with a failure; `retry` asks again. */
  failed: boolean;
  retry: () => void;
}>;

export function useSharerNames(
  session: Pick<RelaySession, "profiles">,
  owners: readonly string[],
  active = true,
): SharerNames {
  const { profiles } = session;
  const known = useSyncExternalStore(profiles.subscribe, profiles.snapshot);
  const generation = useProfileGeneration(profiles);
  const owned = active ? [...new Set(owners)].sort().join(",") : "";
  // A cache clear drops the names read, so the lookup starts over.
  const wanted = owned && `${generation}:${owned}`;
  const [lookup, setLookup] = useState<{ key: string; failed: boolean }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    void attempt;
    if (!owned) return;
    const ids = owned.split(",");
    const release = profiles.reserve?.(ids.length);
    let current = true;
    profiles.ensure(ids.slice(0, profiles.limit?.() ?? ids.length)).then(
      () => current && setLookup({ key: wanted, failed: false }),
      () => current && setLookup({ key: wanted, failed: true }),
    );
    return () => {
      current = false;
      release?.();
    };
  }, [profiles, owned, wanted, attempt]);
  const settled = !wanted || lookup?.key === wanted;
  return {
    profile: (pubkey) => {
      const profile = known.get(pubkey);
      return profile && !profile.nameIsFallback ? profile : undefined;
    },
    settled,
    failed: !!wanted && settled && !!lookup?.failed,
    retry: () => {
      setLookup(undefined);
      setAttempt((value) => value + 1);
    },
  };
}
