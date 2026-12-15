import { useCallback, useSyncExternalStore } from "react";
import type {
  ComposerDefault,
  ContributionReader,
} from "../conversation/contracts";
import type { RelaySession } from "../relay/session";
import type { ComposerSession } from "./composer-session";
import { mentionAdmission, mentionChannel } from "./mention-admission";
import type { MentionRecipient } from "./mention-draft";

type Roster = readonly MentionRecipient[];

const unsubscribed = () => () => {};
const warned = new Set<string>();

/** A page's own default recipient (a workspace's `composerDefault`), read
 * like a plugin's: the same admission and name checks apply. */
export function pageComposerDefault(
  pubkey: string,
): ContributionReader<ComposerDefault> {
  const entries = [
    {
      id: "page",
      key: "page",
      pluginId: "host",
      revision: pubkey,
      recipient: () => pubkey,
      subscribe: unsubscribed,
    },
  ];
  return { snapshot: () => entries, subscribe: unsubscribed };
}

/** The first plugin default, in contribution-key order, that this
 * conversation can tag under a known name, as `pubkey\nname`. */
function pluginDefaultKey(
  defaults: ContributionReader<ComposerDefault>,
  session: ComposerSession | RelaySession,
  channelId: string,
  inviteAgents: boolean,
  roster: Roster | undefined,
) {
  const entries = [...defaults.snapshot()].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
  if (!entries.length) return undefined;
  const admits = mentionAdmission(session, channelId, inviteAgents, roster);
  // Only a member: a tag must notify, not name an outside reference.
  const members = mentionChannel(session, channelId)?.members ?? [];
  for (const entry of entries) {
    let pubkey: unknown;
    try {
      pubkey = entry.recipient(channelId, session as RelaySession);
    } catch (error) {
      if (!warned.has(entry.key)) {
        warned.add(entry.key);
        console.warn(`Composer default ${entry.key} failed`, error);
      }
      continue;
    }
    if (
      typeof pubkey !== "string" ||
      !members.includes(pubkey) ||
      !admits(pubkey)
    )
      continue;
    // A tag reads `@Name`: wait for a known name rather than tag a key.
    const name =
      session.profiles.snapshot().get(pubkey)?.name ||
      session.agentChoices
        .snapshot()
        .identities.find((agent) => agent.pubkey === pubkey)?.name;
    if (name) return `${pubkey}\n${name}`;
  }
  return undefined;
}

/** Who plugins say this top-level composer starts addressed to (see
 * `ComposerDefault`), once it can be tagged here. Off while `enabled` is
 * false, as for thread replies or a page that supplies its own default. */
export function usePluginComposerDefault(
  defaults: ContributionReader<ComposerDefault> | undefined,
  session: ComposerSession | RelaySession,
  channelId: string,
  enabled: boolean,
  inviteAgents: boolean,
  roster: Roster | undefined,
): MentionRecipient | undefined {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!enabled || !defaults) return unsubscribed();
      let sources: (() => void)[] = [];
      const watch = () => {
        for (const off of sources) off();
        sources = defaults.snapshot().flatMap((entry) => {
          try {
            return [entry.subscribe(listener)];
          } catch {
            return [];
          }
        });
      };
      watch();
      const offDefaults = defaults.subscribe(() => {
        watch();
        listener();
      });
      // Admission and names can settle after the plugin answers.
      const offChannels = session.channels.subscribeList(listener);
      const offProfiles = session.profiles.subscribe(listener);
      const offChoices = session.agentChoices.subscribe(listener);
      return () => {
        offDefaults();
        offChannels();
        offProfiles();
        offChoices();
        for (const off of sources) off();
      };
    },
    [enabled, defaults, session],
  );
  const key = useSyncExternalStore(subscribe, () =>
    enabled && defaults
      ? pluginDefaultKey(defaults, session, channelId, inviteAgents, roster)
      : undefined,
  );
  if (!key) return undefined;
  const at = key.indexOf("\n");
  return { pubkey: key.slice(0, at), name: key.slice(at + 1) };
}
