import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  bySendTime,
  needsAttention,
  notSent,
  requestScheduledEdit,
} from "../../features/messages/ScheduleSend";
import { ScheduledMessages } from "../../features/messages/ScheduledMessages";
import type { Navigation } from "../../features/navigation/controller";
import { useRelayConnection } from "../../features/relay/react";
import type {
  ScheduledSend,
  ScheduledSends,
  ScheduledSendsState,
} from "../../features/relay/scheduled-sends";
import type { RelayData } from "../../features/relay/service";
import { ClockIcon } from "../../shared/design-system/icons";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { CountBadge } from "../../shared/design-system/ui/CountBadge";
import { FullPageSurface } from "../../shared/design-system/ui/FullPageSurface";
import {
  PanelHeader,
  PanelHeaderLabel,
} from "../../shared/design-system/ui/PanelHeader";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { scopeOf } from "../reminders/react";
import styles from "./Scheduled.module.css";

const idle: ScheduledSendsState = Object.freeze({
  status: "loading",
  schedules: [],
});
const noSubscribe = () => () => {};
const noState = () => idle;

/** The ready session's scheduled messages, or an empty list while disconnected. */
function useAllScheduled(relay: RelayData) {
  const connection = useRelayConnection(relay);
  const scheduled: ScheduledSends | undefined =
    connection.status === "ready"
      ? connection.session.scheduledSends
      : undefined;
  const state = useSyncExternalStore(
    scheduled?.subscribe ?? noSubscribe,
    scheduled?.snapshot ?? noState,
    scheduled?.snapshot ?? noState,
  );
  return { connection, scheduled, state };
}

/** Sidebar count of scheduled messages that didn't send: waiting ones need
 * nothing from you, so they don't count. */
export function ScheduledBadge({ relay }: { relay: RelayData }) {
  const { state } = useAllScheduled(relay);
  const count = state.schedules.filter(notSent).length;
  return count ? (
    <span className={styles.badge}>
      <CountBadge count={count} label={`${count} not sent`} />
    </span>
  ) : null;
}

export function ScheduledPage({
  relay,
  navigator,
}: {
  relay: RelayData;
  navigator: Navigation;
}) {
  const { connection, scheduled, state } = useAllScheduled(relay);
  const notify = useToastNotification();
  const scope = scopeOf(connection);
  useEffect(() => {
    void scheduled?.refresh();
  }, [scheduled]);
  const session = connection.session;
  const items = useMemo(
    () => state.schedules.filter(needsAttention).sort(bySendTime),
    [state.schedules],
  );
  const open = (item: ScheduledSend) => {
    if (!scope || !item.channelId) return;
    void navigator.open({
      version: 1,
      kind: "conversation",
      scope,
      channelId: item.channelId,
      // A thread opens beside its root, as Activity opens one.
      ...(item.rootId
        ? { messageId: item.rootId, threadRootId: item.rootId }
        : {}),
    });
  };
  return (
    <div className="h-full min-h-0">
      <FullPageSurface aria-label="Scheduled">
        <div data-buzz-ui="" className={styles.page}>
          <PanelHeader
            title={
              <PanelHeaderLabel
                title="Scheduled"
                icon={<ClockIcon size="1rem" />}
              />
            }
          />
          <div className={styles.list}>
            {state.error && (
              <p
                role="alert"
                className={`text-body-sm text-danger ${styles.notice}`}
              >
                {state.error}
              </p>
            )}
            {scheduled ? (
              <ScheduledMessages
                session={session}
                showPlace
                items={items}
                scheduled={scheduled}
                unavailable={state.unavailable === true}
                loading={state.status === "loading"}
                empty="Use the clock beside Send in any conversation to send a message later."
                notify={notify}
                {...(scope ? { open } : {})}
                edit={(item) => {
                  requestScheduledEdit(item);
                  open(item);
                }}
              />
            ) : (
              <EmptyState
                icon={<ClockIcon size={24} />}
                title="Choose a community"
                description="Your scheduled messages appear once a community is connected."
              />
            )}
          </div>
        </div>
      </FullPageSurface>
    </div>
  );
}
