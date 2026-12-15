import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  ChannelLauncherProps,
  PanelProps,
} from "../../features/panels/service";
import { useRelayConnection } from "../../features/relay/react";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import { WebhooksLogoIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { Header } from "../../shared/design-system/ui/Header";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Select } from "../../shared/design-system/ui/Select";
import { choices, FilterEditor } from "./FilterEditor";
import { type GatewayHost, useGateway } from "./gateway";
import { ownerLabel, useIntegrations } from "./integrations";
import { summarizePagerDutyFilter } from "./pagerduty-filter";
import {
  addMember,
  ensureSubscription,
  parseSubscription,
  removeMember,
  removeSubscription,
  SUBSCRIPTION_TYPE,
  SubscriptionUnconfirmed,
  subscribed as stillSubscribed,
  writer,
} from "./subscriptions";
import styles from "./Webhooks.module.css";

type Session = RelaySession;
type SyncView = ReturnType<Session["artifacts"]["sync"]>;
type Services = { relay: RelayData; host: GatewayHost };

const subscribable = new Set(["stream", "forum"]);
const DEFAULT_FILTER = "true";
const ADD = "+";
const NO_MEMBER_CHANGES =
  "This connection can't change channel members, so subscriptions can't be changed here.";
const unsubscribed = () => () => {};
const noList = () => undefined;
const LOADING: ReturnType<SyncView["snapshot"]> = {
  status: "loading",
  events: [],
};
const loading = () => LOADING;

function useSubscriptions(session: Session, channelId: string) {
  const [view, setView] = useState<SyncView>();
  useEffect(() => {
    const opened = session.artifacts.sync({
      artifact: "current",
      kinds: [45010],
      "#h": [channelId],
      "#type": [SUBSCRIPTION_TYPE],
    });
    setView(opened);
    return () => opened.dispose();
  }, [session, channelId]);
  const snapshot = useSyncExternalStore(
    view?.subscribe ?? unsubscribed,
    view?.snapshot ?? loading,
  );
  const subscriptions = useMemo(
    () => snapshot.events.flatMap((event) => parseSubscription(event) ?? []),
    [snapshot.events],
  );
  return { status: snapshot.status, error: snapshot.error, subscriptions };
}

function ChannelSubscriptions({
  session,
  channelId,
}: {
  session: Session;
  channelId: string;
}) {
  const {
    status,
    error: syncError,
    subscriptions,
  } = useSubscriptions(session, channelId);
  const { integrations, error: lookupError } = useIntegrations(
    session,
    subscriptions.map((entry) => entry.agent),
  );
  const [selected, setSelected] = useState<string>();
  const [agent, setAgent] = useState("");
  const [filter, setFilter] = useState(DEFAULT_FILTER);
  const [form, setForm] = useState(0);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState("");
  const formRef = useRef<HTMLElement>(null);
  const subscribed = new Set(subscriptions.map((entry) => entry.agent));
  const archives = session.archives;
  const archiveState = useSyncExternalStore(
    archives?.subscribe ?? unsubscribed,
    archives?.snapshot ?? noList,
  );
  const archivedAgents = new Set(archiveState?.archived);
  const archivePending =
    archiveState?.readAt === undefined &&
    (archiveState?.status === "idle" || archiveState?.status === "loading");
  const archiveError =
    archiveState?.status === "error" && archiveState.readAt === undefined;
  const inventory = status === "live" || status === "stale";
  const available = (
    archivePending || archiveError || !inventory ? [] : (integrations ?? [])
  ).filter(
    (entry) => !subscribed.has(entry.agent) && !archivedAgents.has(entry.agent),
  );
  const describe = (pubkey: string) =>
    integrations?.find((entry) => entry.agent === pubkey);
  const current =
    subscriptions.find((entry) => entry.agent === selected) ??
    (selected === ADD ? undefined : subscriptions[0]);
  const adding = !current;
  const chosen =
    current?.agent ??
    (available.some((entry) => entry.agent === agent)
      ? agent
      : (available[0]?.agent ?? ""));
  const dirty = current ? filter.trim() !== current.filter : true;
  const members = session.memberAdministration;
  const roles = useSyncExternalStore(members.subscribe, () =>
    members.snapshot(channelId),
  );
  useEffect(() => {
    if (members.available) void members.refresh(channelId).catch(() => {});
  }, [members, channelId]);
  const canManage = roles.status === "ready" && roles.authority.canManage;
  const readOnly = !members.available
    ? NO_MEMBER_CHANGES
    : roles.status === "ready"
      ? "Only a channel manager can change this channel's subscriptions."
      : roles.status === "error"
        ? "Couldn't check your role in this channel."
        : "Checking your role in this channel…";

  useEffect(() => {
    if (adding) void archives?.refresh();
  }, [adding, archives]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a different subscription resets the form even when its filter is the same.
  useEffect(() => {
    setFilter(current?.filter ?? DEFAULT_FILTER);
    setForm((count) => count + 1);
    setError("");
  }, [current?.agent, current?.filter]);

  async function run(key: string, work: () => Promise<void>) {
    setBusy(key);
    setError("");
    try {
      await work();
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return false;
    } finally {
      setBusy(undefined);
    }
  }

  async function save() {
    const target = chosen;
    const saved = await run("save", async () => {
      let added = false;
      if (adding) {
        if (!session.memberAdministration.available)
          throw new Error(NO_MEMBER_CHANGES);
        writer(session);
        added = await addMember(
          session.memberAdministration,
          channelId,
          target,
        );
      }
      try {
        await ensureSubscription(session, channelId, target, filter.trim(), {
          adding,
        });
      } catch (reason) {
        const message =
          reason instanceof Error ? reason.message : String(reason);
        if (added && reason instanceof SubscriptionUnconfirmed)
          throw new Error(
            `${message} The integration stays in the channel's members in case the subscription went through; check this channel's subscriptions before removing it.`,
          );
        // Another manager may have subscribed the same agent meanwhile; its
        // membership then belongs to their subscription.
        if (
          added &&
          !(await stillSubscribed(session, channelId, target).catch(
            () => false,
          ))
        )
          await removeMember(
            session.memberAdministration,
            channelId,
            target,
          ).catch(() => {
            throw new Error(
              `${message} Removing the integration from the channel also failed; remove it from the channel's members.`,
            );
          });
        throw reason;
      }
    });
    if (saved && adding) {
      setAgent("");
      setSelected(target);
    }
  }

  async function remove(target: string) {
    const removed = await run(target, async () => {
      if (!session.memberAdministration.available)
        throw new Error(NO_MEMBER_CHANGES);
      // Revoke access first: a failed delete keeps the row, and its Unsubscribe, to retry.
      await removeMember(session.memberAdministration, channelId, target);
      await removeSubscription(session, channelId, target);
    });
    if (removed && current?.agent === target) setSelected(undefined);
  }

  function startAdding() {
    if (adding) void archives?.refresh();
    setSelected(ADD);
    const form = formRef.current;
    form?.scrollIntoView?.({ block: "nearest" });
    form
      ?.querySelector<HTMLElement>('[role="combobox"], input, textarea')
      ?.focus();
  }

  function revert() {
    setFilter(current?.filter ?? DEFAULT_FILTER);
    setForm((count) => count + 1);
  }

  if (status === "unsupported")
    return (
      <p role="status" className={styles.help}>
        This community can't list channel subscriptions.
      </p>
    );
  if (status === "restricted")
    return (
      <p role="status" className={styles.help}>
        You can't read this channel's subscriptions.
      </p>
    );
  return (
    <div className={styles.split}>
      <nav aria-label="Subscriptions" className={styles.list}>
        <h3 className={styles.listTitle}>
          {status === "loading"
            ? "Subscriptions"
            : `${subscriptions.length} ${subscriptions.length === 1 ? "subscription" : "subscriptions"}`}
        </h3>
        {status === "loading" ? (
          <p role="status" className={styles.empty}>
            Loading subscriptions…
          </p>
        ) : (
          <ul>
            {subscriptions.map((subscription) => {
              const integration = describe(subscription.agent);
              const active = current?.agent === subscription.agent;
              return (
                <li key={subscription.agent}>
                  <button
                    type="button"
                    className={styles.row}
                    aria-current={active || undefined}
                    disabled={!!busy}
                    onClick={() => setSelected(subscription.agent)}
                  >
                    <span className={styles.rowName}>
                      {integration?.name ?? subscription.agent.slice(0, 8)}
                    </span>
                    <span className={styles.hint}>
                      {ownerLabel(session.viewer, integration?.owner)} ·{" "}
                      {summarizePagerDutyFilter(subscription.filter) ??
                        "custom expression"}
                    </span>
                  </button>
                </li>
              );
            })}
            {canManage && (
              <li>
                <button
                  type="button"
                  className={styles.row}
                  data-add=""
                  aria-current={adding || undefined}
                  disabled={!!busy}
                  onClick={startAdding}
                >
                  + Add subscription
                </button>
              </li>
            )}
          </ul>
        )}
        {syncError && (
          <p role="alert" className={styles.error}>
            {syncError}
          </p>
        )}
      </nav>

      <section
        ref={formRef}
        aria-label={adding ? "Add subscription" : "Subscription detail"}
        className={styles.form}
      >
        {adding && !canManage ? (
          <p role="status" className={styles.help}>
            {readOnly}
          </p>
        ) : adding ? (
          <>
            <header className={styles.paneHeader}>
              <h3 className={styles.paneTitle}>Add subscription</h3>
            </header>
            {archiveError ? (
              <>
                <p role="alert" className={styles.error}>
                  Couldn't load archived integrations.
                </p>
                <Button
                  variant="subtle"
                  onClick={() => void archives.refresh()}
                >
                  Retry
                </Button>
              </>
            ) : !integrations || archivePending || !inventory ? (
              <p role="status" className={styles.help}>
                {lookupError || "Loading integrations…"}
              </p>
            ) : available.length ? (
              <Select
                label="Integration"
                variant="field"
                description="Adds its source agent to this channel. Its owner's add policy applies."
                value={chosen}
                disabled={!!busy}
                groups={choices(
                  available.map((entry) => [
                    entry.agent,
                    `${entry.name} (${ownerLabel(session.viewer, entry.owner)})`,
                  ]),
                )}
                onValueChange={setAgent}
              />
            ) : (
              <p className={styles.help}>
                No other integrations are available to subscribe to.
              </p>
            )}
          </>
        ) : (
          <header className={styles.paneHeader}>
            <h3 className={styles.paneTitle}>
              {describe(current.agent)?.name ?? current.agent.slice(0, 8)}
            </h3>
            <p className={styles.hint}>
              {ownerLabel(session.viewer, describe(current.agent)?.owner)} ·
              source agent {current.agent.slice(0, 8)}
            </p>
          </header>
        )}
        {(current || (canManage && available.length > 0)) && (
          <>
            <FilterEditor
              key={`${current?.agent ?? ADD}:${form}`}
              value={filter}
              disabled={!!busy || !canManage}
              onChange={setFilter}
            />
            {!canManage && (
              <p role="status" className={styles.help}>
                {readOnly}
              </p>
            )}
            {canManage && (
              <div className={styles.buttons}>
                <Button
                  variant="prominent"
                  loading={busy === "save"}
                  disabled={!!busy || !chosen || !dirty || !filter.trim()}
                  onClick={() => void save()}
                >
                  {adding ? "Subscribe" : "Save filter"}
                </Button>
                {current && (
                  <>
                    <Button
                      variant="subtle"
                      disabled={!!busy || !dirty}
                      onClick={revert}
                    >
                      Revert
                    </Button>
                    <Button
                      variant="destructive"
                      loading={busy === current.agent}
                      disabled={!!busy}
                      onClick={() => void remove(current.agent)}
                    >
                      Unsubscribe
                    </Button>
                  </>
                )}
              </div>
            )}
          </>
        )}
        {error && (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        )}
      </section>
    </div>
  );
}

function useSession(relay: RelayData, scope: string | undefined) {
  const connection = useRelayConnection(relay);
  return connection.status === "ready" &&
    !connection.cached &&
    connection.scope === scope
    ? connection
    : undefined;
}

function Panel({ channelContext, relay, host }: PanelProps & Services) {
  const connection = useSession(relay, channelContext?.scope);
  const gateway = useGateway(host, connection?.origin);
  return (
    <section className={styles.panel} aria-label="Webhook subscriptions">
      <Header
        title="Webhooks"
        subtitle={`Integrations that post into ${channelContext?.channelName ? `#${channelContext.channelName}` : "this channel"}.`}
      />
      {gateway === false ? (
        <p role="status" className={styles.help}>
          This community doesn't have a webhook gateway.
        </p>
      ) : connection && channelContext ? (
        gateway ? (
          <ChannelSubscriptions
            key={`${connection.scope}:${connection.generation}:${channelContext.channelId}`}
            session={connection.session}
            channelId={channelContext.channelId}
          />
        ) : (
          <p role="status" className={styles.help}>
            Checking for a webhook gateway…
          </p>
        )
      ) : (
        <p role="status" className={styles.help}>
          Connect to this channel to manage its webhooks.
        </p>
      )}
    </section>
  );
}

function Launcher({
  context,
  pressed,
  toggle,
  available,
  relay,
  host,
}: ChannelLauncherProps & Services) {
  const connection = useSession(relay, context.scope);
  const list = useSyncExternalStore(
    connection?.session.channels.subscribeList ?? unsubscribed,
    connection?.session.channels.list ?? noList,
  );
  const gateway = useGateway(host, connection?.origin);
  const channel = list?.channels.find(
    (entry) => entry.id === context.channelId,
  );
  if (!connection || !gateway || !subscribable.has(channel?.channelType ?? ""))
    return null;
  return (
    <IconButton
      size="toolbar"
      icon={<WebhooksLogoIcon size={16} aria-hidden="true" />}
      aria-label="Webhooks"
      title="Webhooks"
      aria-expanded={pressed}
      onClick={(event) => {
        event.currentTarget.focus();
        if (available()) toggle(context.channelId);
      }}
    />
  );
}

export function channelSubscriptions(services: Services) {
  return {
    Panel: (props: PanelProps) => <Panel {...props} {...services} />,
    Launcher: (props: ChannelLauncherProps) => (
      <Launcher {...props} {...services} />
    ),
  };
}
