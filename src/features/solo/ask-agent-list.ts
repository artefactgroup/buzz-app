import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  readView,
  subscribeView,
  viewRevision,
  writeView,
} from "../../shared/view-state";

const key = "ask:agent-list";

function parse(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) &&
    value.every((id) => typeof id === "string" && /^[0-9a-f]{64}$/.test(id))
    ? [...new Set<string>(value)]
    : undefined;
}

/** Undefined keeps the existing roster until the first edit; [] intentionally hides all.
 * The existing view scope partitions this device preference by account/community. */
export function useAskAgentList(scope: string) {
  const revision = useSyncExternalStore(
    useCallback((notify) => subscribeView(scope, notify, key), [scope]),
    () => viewRevision(scope, key),
    () => null,
  );
  return useMemo(() => {
    try {
      return parse(JSON.parse(revision ?? "null"));
    } catch {
      return undefined;
    }
  }, [revision]);
}

/** Re-read each edit to retain other windows' and unavailable agents' choices. */
export function setAskAgentIncluded(
  scope: string,
  pubkey: string,
  included: boolean,
  initial: readonly string[],
) {
  const selected = new Set(parse(readView(scope, key, null)) ?? initial);
  if (included) selected.add(pubkey);
  else selected.delete(pubkey);
  return writeView(scope, key, [...selected]);
}
