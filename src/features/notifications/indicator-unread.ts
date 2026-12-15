import type { Communities } from "../communities/service";
import type { RelaySession } from "../relay/session";
import { communityDestination } from "../communities/destination";
import { hasUnread } from "../relay/inbox";
import { observeCommunityUnread, type UnreadGates } from "./community-unread";

/** Notification gates: only conversations they allow light the indicator. */
export type IndicatorGates = UnreadGates;

/** Activity conversations that may notify: muted conversations contribute only
 * their explicit mentions, including DMs. The Activity list stays unchanged. */
function observeCommunityActivity(
  session: RelaySession,
  scope: Readonly<{ viewer: string; communityOrigin: string }>,
  publish: (count: number) => void,
  gates?: IndicatorGates,
) {
  const changed = () => {
    // While the live connection is down the count could be stale, so the Dock hides it.
    if (session.live.snapshot().status !== "connected") return publish(0);
    const preferences = session.sidebarPreferences.snapshot();
    // Unknown mutes must not briefly show muted activity as a notification.
    if (
      preferences.cached ||
      (preferences.status !== "ready" && preferences.status !== "unsupported")
    )
      return publish(0);
    const muted = new Set(preferences.data?.muted);
    publish(
      session.unread.inbox().items.filter((item) => {
        // DMs use the direct category even for signed mentions, so their
        // mention projection is absent. Check the existing message evidence.
        const unread = !muted.has(item.channelId)
          ? hasUnread(item)
          : item.target.kind === "channel"
            ? item.messages.some(
                (message) =>
                  message.mentioned &&
                  session.unread.attention(item.channelId, message.id).unread,
              )
            : !!item.mention && hasUnread(item.mention);
        return (
          unread &&
          (!gates ||
            gates.allows({
              version: 1,
              kind: "conversation",
              scope,
              channelId: item.channelId,
            }))
        );
      }).length,
    );
  };
  // The live view also changes with catch-up and roster progress; only its
  // status matters here.
  let status = session.live.snapshot().status;
  const stops = [
    session.unread.subscribeInbox(changed),
    session.sidebarPreferences.subscribe(changed),
    session.live.subscribe(() => {
      const next = session.live.snapshot().status;
      if (next === status) return;
      status = next;
      changed();
    }),
    gates?.subscribe(changed) ?? (() => {}),
  ];
  changed();
  return () => {
    for (const stop of stops) stop();
  };
}

/** A host projection of the selected community's existing evidence, never a
 * new read owner. The dot excludes muted rows; the count includes only explicit
 * mentions in muted conversations. */
export function bindUnreadIndicator(
  communities: Communities,
  project: (unread: boolean) => void,
  gates?: IndicatorGates,
  projectActivity?: (count: number) => void,
) {
  let closed = false;
  let session: RelaySession | undefined;
  let identity = "";
  let previous: boolean | undefined;
  let previousActivity: number | undefined;
  let stopObserving = () => {};
  const publish = (unread: boolean) => {
    if (unread === previous) return;
    previous = unread;
    project(unread);
  };
  const publishActivity = (count: number) => {
    if (!projectActivity || count === previousActivity) return;
    previousActivity = count;
    projectActivity(count);
  };
  const update = () => {
    if (closed) return;
    const client = communities.snapshot();
    const relay = communities.relay.snapshot();
    const next = `${client.viewer ?? ""}:${client.selected ?? ""}`;
    const owned =
      relay.status === "ready" &&
      client.viewer &&
      relay.viewer === client.viewer &&
      client.memberships.some((item) => item.id === client.selected)
        ? relay.session
        : undefined;
    if (session === owned && identity === next) return;
    stopObserving();
    stopObserving = () => {};
    session = owned;
    identity = next;
    publish(false);
    publishActivity(0);
    if (!owned) return;
    const viewer = client.viewer as string;
    const communityOrigin = communityDestination(client.selected as string).url;
    const stops = [
      observeCommunityUnread(
        owned,
        viewer,
        communityOrigin,
        (state) => publish(!!state?.unread),
        gates,
        { excludeMuted: true },
      ),
      projectActivity
        ? observeCommunityActivity(
            owned,
            { viewer, communityOrigin },
            publishActivity,
            gates,
          )
        : () => {},
    ];
    stopObserving = () => {
      for (const stop of stops) stop();
    };
  };
  const stop = communities.subscribe(update);
  const stopRelay = communities.relay.subscribe(update);
  update();
  return () => {
    if (closed) return;
    closed = true;
    stop();
    stopRelay();
    stopObserving();
    session = undefined;
    publish(false);
    publishActivity(0);
  };
}
