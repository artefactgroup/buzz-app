import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Host } from "../../features/host/service";
import { useRelayConnection } from "../../features/relay/react";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import { CheckIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import { Field } from "../../shared/design-system/ui/Field";
import { Header } from "../../shared/design-system/ui/Header";
import { Input } from "../../shared/design-system/ui/Input";
import { Select } from "../../shared/design-system/ui/Select";
import { Textarea } from "../../shared/design-system/ui/Textarea";
import { CopyLabel, useCopyFeedback } from "../../shared/CopyFeedback";
import type { AgentKeys } from "./agent-keys";
import type { CreateTrigger } from "./create-trigger";
import { choices } from "./FilterEditor";
import {
  configureBody,
  DEFAULT_EXPRESSIONS,
  DELIVERY_MODES,
  type DeliveryMode,
  type Expressions,
  type GatewayIntegration,
  expressionsBody,
  gatewayMessage,
  httpsOrigin,
  isVendor,
  type IntegrationSettings,
  integrationSettings,
  listGatewayIntegrations,
  notApplied,
  PROVIDER_DEFAULTS,
  PROVIDERS,
  secretBody,
  staleRevision,
  UPDATE_BEHAVIOURS,
  type UpdateBehaviour,
  useGateway,
  type WebhookGatewayProvider,
} from "./gateway";
import {
  type Integration,
  latestIntegrationSources,
  ownerLabel,
} from "./integrations";
import { MessageDataPreview } from "./MessageDataPreview";
import { summarizePagerDutyFilter } from "./pagerduty-filter";
import { parseSubscription, SUBSCRIPTION_TYPE } from "./subscriptions";
import styles from "./Webhooks.module.css";

type Session = RelaySession;
type Gateway = NonNullable<Host["webhookGateway"]>;
type Services = Readonly<{
  relay: RelayData;
  host: Pick<
    Host,
    "prepareRemoteAgentAuthorization" | "writeClipboardText" | "webhookGateway"
  >;
  keys: AgentKeys;
  create: CreateTrigger;
}>;
type Shared = Readonly<{
  gateway: Gateway;
  host: Services["host"];
  keys: AgentKeys;
}>;

const STEPS = [
  "Create the source agent",
  "Authorize it as yours",
  "Register with the gateway",
];

type Progress = {
  registration?: { name: string; key: string };
  agent?: string;
  attested?: boolean;
  sent?: Record<string, unknown> | undefined;
};

type Registered = Readonly<{
  integrationId: string;
  url: string;
  revision: number;
}>;

const CREATE = "+";
const LIST_READS = ["gateway", "sources", "archive", "owners"] as const;
type ListRead = (typeof LIST_READS)[number];
type ReadResult = Readonly<{ revision: number; error?: string }>;
const ARCHIVE_ERROR = "Couldn't check which integrations are archived.";
const OWNERS_ERROR = "Couldn't check who owns these integrations.";
const unsubscribed = () => () => {};
const noArchives = () => undefined;
const message = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

function Expression({
  label,
  description,
  value,
  disabled,
  rows = 2,
  onChange,
}: {
  label: string;
  description?: string;
  value: string;
  disabled: boolean;
  rows?: number;
  onChange: (value: string) => void;
}) {
  return (
    <Field label={label} description={description}>
      <Textarea
        variant="code"
        rows={rows}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}

function Secret({
  gateway,
  relay,
  provider,
  integrationId,
  initialRevision,
  onSaved,
  reset = false,
}: {
  gateway: Gateway;
  relay: string;
  provider: WebhookGatewayProvider;
  integrationId: string;
  initialRevision?: number | undefined;
  onSaved?: ((settings: unknown) => void) | undefined;
  reset?: boolean;
}) {
  const vendor = isVendor(provider);
  const [editing, setEditing] = useState(!reset);
  const [revision, setRevision] = useState(initialRevision);
  const [secret, setSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const pending = useRef<ReturnType<typeof secretBody>>(undefined);

  function close() {
    pending.current = undefined;
    setSecret("");
    setError("");
    setEditing(false);
  }

  async function save() {
    const value = secret.trim();
    if (saving || !value) return;
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      if (pending.current?.secret !== value)
        pending.current = secretBody((revision ?? 1) + 1, value);
      let result: Record<string, unknown>;
      try {
        result = await gateway.putIntegrationSecret(
          relay,
          integrationId,
          pending.current,
        );
      } catch (reason) {
        const current = staleRevision(reason);
        // The owner list can omit the revision; a confirmed refusal names it for the first save.
        if (revision !== undefined || current === undefined) throw reason;
        setRevision(current);
        pending.current = secretBody(current + 1, value);
        result = await gateway.putIntegrationSecret(
          relay,
          integrationId,
          pending.current,
        );
      }
      setRevision(pending.current.revision);
      pending.current = undefined;
      setSecret("");
      setSaved(true);
      onSaved?.({ revision: result.revision, config: result });
      if (reset) setEditing(false);
    } catch (reason) {
      const current = staleRevision(reason);
      if (current !== undefined) {
        pending.current = undefined;
        if (reset) setRevision(current);
        setError(
          reset
            ? "This webhook changed elsewhere. Review the new secret and select Save secret again."
            : "This webhook changed somewhere else after it was created. The secret wasn't saved, so that change isn't overwritten.",
        );
      } else setError(gatewayMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  const savedMessage = saved && (
    <p role={reset ? "status" : undefined} className={styles.help}>
      Secret saved. It can't be read back.
    </p>
  );
  if (!editing)
    return (
      <>
        <div className={styles.buttons}>
          <Button
            variant="subtle"
            onClick={() => {
              setRevision(
                (current) =>
                  Math.max(current ?? 0, initialRevision ?? 0) || undefined,
              );
              setSaved(false);
              setEditing(true);
            }}
          >
            Reset secret
          </Button>
        </div>
        {savedMessage}
      </>
    );
  return (
    <>
      <Field
        label={reset ? "New signing secret" : "Signing secret"}
        description={
          reset
            ? `${vendor ? `Paste the new secret from ${provider.name}.` : "Paste the new secret your sender signs its requests with."} Saving replaces the current secret immediately.`
            : vendor
              ? `Paste the secret ${provider.name} shows after you create the subscription.`
              : "Paste the secret your sender signs its requests with."
        }
      >
        <Input
          type="password"
          autoComplete="off"
          value={secret}
          disabled={saving}
          onValueChange={setSecret}
        />
      </Field>
      <div className={styles.buttons}>
        {reset && (
          <Button variant="subtle" disabled={saving} onClick={close}>
            Cancel
          </Button>
        )}
        <Button
          variant="prominent"
          loading={saving}
          disabled={saving || !secret.trim()}
          onClick={() => void save()}
        >
          Save secret
        </Button>
      </div>
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      {savedMessage}
    </>
  );
}

function sameExpressions(left: Expressions, right: Expressions) {
  return (
    left.channel === right.channel &&
    left.message === right.message &&
    left.messageData === right.messageData &&
    left.groupId === right.groupId
  );
}

function EditExpressions({
  gateway,
  relay,
  id,
  provider,
  settings,
  onSaved,
  reload,
}: {
  gateway: Gateway;
  relay: string;
  id: string;
  provider: string;
  settings: IntegrationSettings;
  onSaved: (settings: unknown) => void;
  reload: () => Promise<IntegrationSettings>;
}) {
  const [draft, setDraft] = useState<IntegrationSettings>();
  const [base, setBase] = useState<IntegrationSettings>();
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const pending = useRef<ReturnType<typeof expressionsBody>>(undefined);

  async function save(current: IntegrationSettings) {
    if (busy || conflict) return;
    // Saving the secret moves the revision without touching the expressions,
    // so an edit begun before it still applies to the newer revision.
    const revision =
      base && sameExpressions(base.expressions, settings.expressions)
        ? Math.max(current.revision, settings.revision)
        : current.revision;
    pending.current ??= expressionsBody(revision + 1, current.expressions);
    const body = pending.current;
    setBusy(true);
    setError("");
    try {
      const result = await gateway.putIntegration(relay, id, body);
      const next = { revision: result.revision, config: result };
      if (
        result.id !== id ||
        result.revision !== body.revision ||
        !integrationSettings(next)
      )
        throw new Error("The gateway couldn't confirm the saved settings.");
      onSaved(next);
      pending.current = undefined;
      setDraft(undefined);
      setSaved(true);
    } catch (reason) {
      if (staleRevision(reason) !== undefined) {
        pending.current = undefined;
        setConflict(true);
        setError(
          "This webhook changed elsewhere. Reload its settings before editing again.",
        );
      } else {
        if (notApplied(reason)) pending.current = undefined;
        setError(gatewayMessage(reason));
      }
    } finally {
      setBusy(false);
    }
  }

  async function refresh() {
    setBusy(true);
    setError("");
    try {
      const reloaded = await reload();
      setDraft(reloaded);
      setBase(reloaded);
      setConflict(false);
    } catch (reason) {
      setError(gatewayMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  if (!draft)
    return (
      <>
        <div className={styles.buttons}>
          <Button
            variant="subtle"
            onClick={() => {
              setSaved(false);
              setDraft(settings);
              setBase(settings);
            }}
          >
            Edit expressions
          </Button>
        </div>
        {saved && (
          <p role="status" className={styles.help}>
            Expressions saved.
          </p>
        )}
      </>
    );

  const callerSelects = draft.mode === "caller_selects_channel";
  const locked = busy || conflict || !!pending.current;
  const edit = (key: keyof Expressions) => (value: string) =>
    setDraft({
      ...draft,
      expressions: { ...draft.expressions, [key]: value },
    });
  const grouping = UPDATE_BEHAVIOURS.find(
    ([action]) => action === draft.action,
  )?.[1];
  return (
    <>
      <Expression
        label="Channel expression"
        description={
          callerSelects
            ? "Required. Resolves each delivery to a channel ID."
            : "Used when the provider selects the destination channel."
        }
        value={draft.expressions.channel}
        disabled={locked}
        onChange={edit("channel")}
      />
      <Expression
        label="Message expression"
        description="Leave blank to use the gateway's default message."
        value={draft.expressions.message}
        disabled={locked}
        onChange={edit("message")}
      />
      <Expression
        label="Message data expression"
        description="Optional. A CEL expression that returns a card layout."
        rows={draft.expressions.messageData ? 10 : 2}
        value={draft.expressions.messageData}
        disabled={locked}
        onChange={edit("messageData")}
      />
      <MessageDataPreview
        provider={provider}
        expression={draft.expressions.messageData}
      />
      <Expression
        label="Group id expression"
        description={`Leave blank to post each delivery as a new message. For a repeated group ID, this webhook uses “${grouping}”.`}
        value={draft.expressions.groupId}
        disabled={locked}
        onChange={edit("groupId")}
      />
      <div className={styles.buttons}>
        <Button
          variant="subtle"
          disabled={busy || !!pending.current}
          onClick={() => {
            setDraft(undefined);
            setConflict(false);
            setError("");
          }}
        >
          Cancel
        </Button>
        {conflict ? (
          <Button
            variant="prominent"
            loading={busy}
            disabled={busy}
            onClick={() => void refresh()}
          >
            Reload settings
          </Button>
        ) : (
          <Button
            variant="prominent"
            loading={busy}
            disabled={
              busy || (callerSelects && !draft.expressions.channel.trim())
            }
            onClick={() => void save(draft)}
          >
            {pending.current && !busy ? "Retry save" : "Save expressions"}
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
    </>
  );
}

function WebhookUrl({
  url,
  copyText,
}: {
  url: string;
  copyText: Services["host"]["writeClipboardText"];
}) {
  const { copied, failed, copy, status } = useCopyFeedback({
    reportsRefusal: true,
  });

  return (
    <>
      <div className={styles.url}>
        <Input
          aria-label="Webhook URL"
          value={url}
          readOnly
          onFocus={(event) => event.currentTarget.select()}
        />
        {copyText && (
          <Button
            variant="subtle"
            aria-label="Copy webhook URL"
            onClick={() => void copy(() => copyText(url))}
          >
            <CopyLabel label="Copy" copied={copied} failed={failed} />
          </Button>
        )}
        {copyText && status}
      </div>
      {failed && (
        <p role="alert" className={styles.error}>
          Couldn't copy. Select the URL and copy it.
        </p>
      )}
    </>
  );
}

function Form({
  gateway,
  host,
  keys,
  community,
  onRegistered,
  onSecretSaved,
}: Shared & {
  community: string;
  onRegistered: () => void;
  onSecretSaved: (id: string, settings: unknown) => void;
}) {
  const relay = httpsOrigin(community);
  const first = PROVIDERS[0];
  const preset = first && PROVIDER_DEFAULTS[first.provider];
  const [name, setName] = useState(first?.name ?? "");
  const [providerId, setProviderId] = useState(first?.provider ?? "");
  const [mode, setMode] = useState<DeliveryMode>("channel_subscriptions");
  const [behaviour, setBehaviour] = useState<UpdateBehaviour>(
    preset?.behaviour ?? "new_message",
  );
  const [expressions, setExpressions] = useState<Expressions>(
    preset ?? DEFAULT_EXPRESSIONS,
  );
  const [advanced, setAdvanced] = useState(!preset);
  const [step, setStep] = useState(-1);
  const [error, setError] = useState("");
  const [secret, setSecret] = useState("");
  const [registered, setRegistered] = useState<Registered>();
  const progress = useRef<Progress>({});
  const [finished, setFinished] = useState(false);
  const [sent, setSent] = useState(false);
  const busy = step >= 0 && !finished && !error;
  const authorize = host.prepareRemoteAgentAuthorization;
  const provider = PROVIDERS.find((entry) => entry.provider === providerId);
  const lifetime = useRef(new AbortController());
  useEffect(() => {
    const mounted = new AbortController();
    lifetime.current = mounted;
    return () => mounted.abort();
  }, []);

  function chooseProvider(next: WebhookGatewayProvider | undefined) {
    const defaults = next && PROVIDER_DEFAULTS[next.provider];
    setName((current) =>
      !current.trim() || current === provider?.name
        ? (next?.name ?? "")
        : current,
    );
    setProviderId(next?.provider ?? "");
    setExpressions(defaults ?? DEFAULT_EXPRESSIONS);
    setBehaviour(defaults?.behaviour ?? "new_message");
    setAdvanced((open) => open || !defaults);
  }

  const edit = (key: keyof Expressions) => (value: string) =>
    setExpressions((current) => ({ ...current, [key]: value }));
  const grouped = behaviour !== "new_message";
  const complete =
    !!provider &&
    !!name.trim() &&
    !!expressions.message.trim() &&
    (mode !== "caller_selects_channel" || !!expressions.channel.trim()) &&
    (!grouped || !!expressions.groupId.trim()) &&
    (provider.secret !== "required" || !!secret.trim());

  async function add() {
    if (!authorize || !provider) return;
    setError("");
    setFinished(false);
    const pending = progress.current;
    const { signal } = lifetime.current;
    const live = () => signal.throwIfAborted();
    try {
      if (!registered) {
        if (!pending.agent) {
          setStep(0);
          const agentName = name.trim();
          if (pending.registration?.name !== agentName)
            pending.registration = {
              name: agentName,
              key: crypto.randomUUID(),
            };
          const agent = await keys.register(
            agentName,
            community,
            pending.registration.key,
          );
          live();
          pending.agent = agent;
        }
        const agent = pending.agent;
        if (!pending.attested) {
          setStep(1);
          const authorization = await authorize(agent, signal);
          live();
          await keys.attest(agent, authorization, community);
          live();
          pending.attested = true;
        }
        setStep(2);
        pending.sent ??= configureBody({
          agent,
          provider: provider.provider,
          mode,
          behaviour,
          expressions,
          revision: 1,
          ...(provider.secret === "required" && { secret: secret.trim() }),
        });
        setSent(true);
        const reply = await gateway.createIntegration(relay, pending.sent);
        const integrationId = reply.id;
        if (
          typeof integrationId !== "string" ||
          typeof reply.delivery_url !== "string"
        )
          throw new Error("The gateway returned no webhook URL.");
        progress.current = {};
        setSecret("");
        setRegistered({ integrationId, url: reply.delivery_url, revision: 1 });
        onRegistered();
      }
      setFinished(true);
    } catch (reason) {
      if (signal.aborted) return;
      if (pending.sent && notApplied(reason)) {
        pending.sent = undefined;
        setSent(false);
      }
      setError(gatewayMessage(reason));
    }
  }

  const locked = busy || sent || !!registered;
  const bound = locked || step >= 1;
  const disabled =
    busy || finished || (!!registered && !error) || !authorize || !complete;
  return (
    <>
      <fieldset className={styles.section}>
        <legend className={styles.sectionTitle}>Source</legend>
        <Field label="Name" description="The source agent's name in channels.">
          <Input value={name} disabled={bound} onValueChange={setName} />
        </Field>
        <Select
          label="Provider"
          variant="field"
          value={providerId}
          disabled={bound}
          groups={choices(
            PROVIDERS.map((entry) => [entry.provider, entry.name] as const),
          )}
          onValueChange={(id) =>
            chooseProvider(PROVIDERS.find((entry) => entry.provider === id))
          }
        />
      </fieldset>
      <fieldset className={styles.section}>
        <legend className={styles.sectionTitle}>Destination</legend>
        <Select
          label="Delivery"
          variant="field"
          description="Can't be changed after the webhook is created."
          value={mode}
          disabled={bound}
          groups={choices(DELIVERY_MODES)}
          onValueChange={(next) => setMode(next as DeliveryMode)}
        />
      </fieldset>
      <details
        className={styles.section}
        open={advanced}
        onToggle={(event) => setAdvanced(event.currentTarget.open)}
      >
        <summary className={styles.sectionTitle}>Advanced formatting</summary>
        <div className={styles.sectionBody}>
          <p className={styles.help}>
            {provider && PROVIDER_DEFAULTS[providerId]
              ? `Filled in from the ${provider.name} preset.`
              : `${provider?.name ?? "This provider"} has no preset. Write the message expression.`}
          </p>
          {mode === "caller_selects_channel" && (
            <Expression
              label="Channel expression"
              description="Resolves each delivery to the destination channel ID."
              value={expressions.channel}
              disabled={locked}
              onChange={edit("channel")}
            />
          )}
          <Select
            label="Updates"
            variant="field"
            value={behaviour}
            disabled={locked}
            groups={choices(UPDATE_BEHAVIOURS)}
            onValueChange={(next) => setBehaviour(next as UpdateBehaviour)}
          />
          <Expression
            label="Message expression"
            value={expressions.message}
            disabled={locked}
            onChange={edit("message")}
          />
          <Expression
            label="Message data expression"
            description="Optional. A CEL expression that returns a card layout."
            rows={expressions.messageData ? 10 : 2}
            value={expressions.messageData}
            disabled={locked}
            onChange={edit("messageData")}
          />
          <MessageDataPreview
            key={providerId}
            active={advanced}
            provider={providerId}
            expression={expressions.messageData}
          />
          {grouped && (
            <Expression
              label="Group id expression"
              description="Required for grouped updates. Deliveries with the same id update one message."
              value={expressions.groupId}
              disabled={locked}
              onChange={edit("groupId")}
            />
          )}
        </div>
      </details>
      {provider && provider.secret !== "none" && !registered && (
        <fieldset className={styles.section}>
          <legend className={styles.sectionTitle}>Security</legend>
          {provider.secret === "required" ? (
            <Field
              label="Signing secret"
              description={`The secret you set in ${provider.name}'s webhook settings. It can't be read back.`}
            >
              <Input
                type="password"
                autoComplete="off"
                value={secret}
                disabled={locked}
                onValueChange={setSecret}
              />
            </Field>
          ) : (
            <p className={styles.help}>
              {isVendor(provider)
                ? `${provider.name} shows a signing secret after you add the webhook there. Save it here right after you create the webhook.`
                : "To have deliveries verified, save the secret your sender signs its requests with right after you create the webhook."}
            </p>
          )}
        </fieldset>
      )}
      <div className={styles.buttons}>
        <Button
          variant="prominent"
          loading={busy}
          disabled={disabled}
          onClick={() => void add()}
        >
          {error ? "Retry" : "Create webhook"}
        </Button>
      </div>
      {step >= 0 && (
        <ol className={styles.steps} aria-label="Progress">
          {STEPS.map((label, index) => {
            const state =
              index < step || finished
                ? "done"
                : index === step
                  ? error
                    ? "failed"
                    : "active"
                  : "pending";
            return (
              <li
                key={label}
                data-state={state}
                aria-current={state === "active" ? "step" : undefined}
              >
                {label}
              </li>
            );
          })}
        </ol>
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      {registered && provider && (
        <div
          className={styles.delivery}
          data-tone={finished ? "success" : undefined}
        >
          <h4 className={styles.deliveryTitle}>
            {finished && <CheckIcon size={16} aria-hidden="true" />}
            <span role="status">
              {finished ? "Webhook created" : "Webhook registered"}
            </span>
          </h4>
          <p className={styles.help}>
            {isVendor(provider)
              ? `In ${provider.name}, add a webhook subscription with this URL:`
              : "Send your webhook requests to this URL:"}
          </p>
          <WebhookUrl url={registered.url} copyText={host.writeClipboardText} />
          {provider.secret === "optional" && (
            <Secret
              gateway={gateway}
              relay={relay}
              provider={provider}
              integrationId={registered.integrationId}
              initialRevision={registered.revision}
              onSaved={(saved) =>
                onSecretSaved(registered.integrationId, saved)
              }
            />
          )}
        </div>
      )}
    </>
  );
}

function useSubscribedChannels(session: Session, agent: string) {
  const [found, setFound] =
    useState<readonly Readonly<{ channel: string; filter: string }>[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    session
      .readRemote([
        {
          kinds: [45010],
          artifact: "current",
          "#type": [SUBSCRIPTION_TYPE],
          "#p": [agent],
          limit: 500,
        },
      ])
      .then((events) => {
        if (!live) return;
        setFound(
          events.flatMap((event) => {
            const subscription = parseSubscription(event);
            const channel = event.tags.find((tag) => tag[0] === "h")?.[1];
            return subscription?.agent === agent && channel
              ? [{ channel, filter: subscription.filter }]
              : [];
          }),
        );
      })
      .catch((reason) => live && setError(message(reason)));
    return () => {
      live = false;
    };
  }, [session, agent]);
  return { subscriptions: found, error };
}

function IntegrationDetail({
  session,
  gateway,
  relay,
  integration,
  channelName,
  copyText,
  remove,
  onSaved,
  reload,
}: {
  session: Session;
  gateway: Gateway;
  relay: string;
  integration: Readonly<{
    id: string;
    agent: string;
    name: string;
    owner?: string | undefined;
    url?: string | undefined;
    provider?: string | undefined;
    settings?: unknown;
  }>;
  channelName: (id: string) => string;
  copyText: Services["host"]["writeClipboardText"];
  remove: (() => Promise<void>) | undefined;
  onSaved: (settings: unknown) => void;
  reload: () => Promise<IntegrationSettings>;
}) {
  const provider = PROVIDERS.find(
    (entry) => entry.provider === integration.provider,
  );
  const owned = remove !== undefined;
  const settings = integrationSettings(integration.settings);
  const { subscriptions, error } = useSubscribedChannels(
    session,
    integration.agent,
  );
  const sorted = [...(subscriptions ?? [])].sort((a, b) =>
    channelName(a.channel).localeCompare(channelName(b.channel)),
  );
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  async function deleteIntegration() {
    if (!remove || deleting) return;
    setDeleting(true);
    setDeleteError("");
    try {
      await remove();
    } catch (reason) {
      setDeleteError(gatewayMessage(reason));
      setDeleting(false);
    }
  }

  return (
    <section aria-label="Integration detail" className={styles.form}>
      <header className={styles.paneHeader}>
        <h3 className={styles.paneTitle}>{integration.name}</h3>
        <p className={styles.hint}>
          {ownerLabel(session.viewer, integration.owner)} · source agent{" "}
          {integration.agent.slice(0, 8)}
        </p>
        {!owned && (
          <p className={styles.help}>
            Its owner can view the webhook URL, edit settings and delete the
            webhook.
          </p>
        )}
      </header>
      {integration.url && (
        <section aria-label="Delivery" className={styles.section}>
          <h4 className={styles.sectionTitle}>Webhook URL</h4>
          <WebhookUrl url={integration.url} copyText={copyText} />
        </section>
      )}
      {owned && (
        <section aria-label="Expressions" className={styles.section}>
          {settings ? (
            <EditExpressions
              gateway={gateway}
              relay={relay}
              id={integration.id}
              provider={integration.provider ?? ""}
              settings={settings}
              onSaved={onSaved}
              reload={reload}
            />
          ) : (
            <p className={styles.help}>
              This gateway didn’t return the saved expressions.
            </p>
          )}
        </section>
      )}
      {owned && provider && provider.secret !== "none" && (
        <section aria-label="Signing secret" className={styles.section}>
          <Secret
            gateway={gateway}
            relay={relay}
            provider={provider}
            integrationId={integration.id}
            initialRevision={settings?.revision}
            onSaved={onSaved}
            reset
          />
        </section>
      )}
      <section aria-label="Channels" className={styles.section}>
        <h4 className={styles.sectionTitle}>Channels</h4>
        {error ? (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        ) : !subscriptions ? (
          <p role="status" className={styles.help}>
            Loading channels…
          </p>
        ) : sorted.length ? (
          <ul className={styles.channels}>
            {sorted.map(({ channel, filter }) => (
              <li key={channel}>
                <span className={styles.rowName}>#{channelName(channel)}</span>
                <span className={styles.hint}>
                  {summarizePagerDutyFilter(filter) ?? "custom expression"}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.help}>
            It isn't subscribed in any channel you can see.
          </p>
        )}
        <p className={styles.help}>
          Add or change a channel's subscriptions from the Webhooks button in
          that channel.
        </p>
      </section>
      {remove && (
        <section aria-label="Delete webhook" className={styles.section}>
          {confirming && (
            <p className={styles.help}>
              Delete {integration.name}? Its URL will stop accepting deliveries.
              {session.archives?.writable &&
                " Its source agent will be archived."}{" "}
              Existing messages will stay in Buzz.
            </p>
          )}
          <div className={styles.buttons}>
            {confirming ? (
              <>
                <Button
                  variant="subtle"
                  disabled={deleting}
                  onClick={() => {
                    setConfirming(false);
                    setDeleteError("");
                  }}
                >
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  loading={deleting}
                  disabled={deleting}
                  onClick={() => void deleteIntegration()}
                >
                  Delete webhook
                </Button>
              </>
            ) : (
              <Button variant="destructive" onClick={() => setConfirming(true)}>
                Delete
              </Button>
            )}
          </div>
          {deleteError && (
            <p role="alert" className={styles.error}>
              {deleteError}
            </p>
          )}
        </section>
      )}
    </section>
  );
}

function Webhooks({
  gateway,
  host,
  keys,
  create,
  session,
  community,
}: Shared & { session: Session; community: string; create: CreateTrigger }) {
  const list = useSyncExternalStore(
    session.channels.subscribeList,
    session.channels.list,
  );
  useEffect(() => session.channels.ensureList(), [session]);
  const [revision, setRevision] = useState(0);
  const relay = httpsOrigin(community);
  const [entries, setEntries] = useState<GatewayIntegration[]>();
  const [sources, setSources] = useState<readonly Integration[]>();
  const [reads, setReads] = useState<
    Readonly<Partial<Record<ListRead, ReadResult>>>
  >({});
  const archives = session.archives;
  const archiveState = useSyncExternalStore(
    archives?.subscribe ?? unsubscribed,
    archives?.snapshot ?? noArchives,
  );
  useEffect(() => {
    const request = new AbortController();
    const live = () => !request.signal.aborted;
    const settle = (read: ListRead, error?: string) => {
      if (live())
        setReads((previous) => ({
          ...previous,
          [read]: { revision, ...(error !== undefined && { error }) },
        }));
    };
    listGatewayIntegrations(
      gateway.listIntegrations,
      relay,
      request.signal,
    ).then(
      (integrations) => {
        if (live()) setEntries(integrations);
        settle("gateway");
      },
      (reason) => settle("gateway", gatewayMessage(reason)),
    );
    const readArchives =
      archives && (revision ? archives.refresh() : archives.ensure());
    Promise.resolve(readArchives).then(
      () =>
        settle(
          "archive",
          archives?.snapshot().status === "error" ? ARCHIVE_ERROR : undefined,
        ),
      () => settle("archive", ARCHIVE_ERROR),
    );
    latestIntegrationSources(session).then(
      (found) => {
        if (!live()) return;
        setSources(found);
        settle("sources");
        const agents = found.map((entry) => entry.agent);
        return (
          agents.length ? session.profiles.ensure(agents) : Promise.resolve()
        ).then(
          () => settle("owners"),
          () => settle("owners", OWNERS_ERROR),
        );
      },
      (reason) => settle("sources", message(reason)),
    );
    return () => request.abort();
  }, [gateway, session, archives, relay, revision]);
  const settled = (read: ListRead) =>
    reads[read]?.revision === revision ? reads[read] : undefined;
  const loadError =
    LIST_READS.map((read) => settled(read)?.error).find(Boolean) ?? "";
  const loaded = LIST_READS.every((read) => {
    const result = settled(read);
    return result && !result.error;
  });
  const agentKey = (sources ?? [])
    .map((entry) => entry.agent)
    .sort()
    .join(",");
  const owners = useSyncExternalStore(session.profiles.subscribe, () =>
    agentKey
      .split(",")
      .map((agent) => session.profiles.owner?.(agent) ?? "")
      .join(","),
  );
  const ownerOf = new Map(
    agentKey
      .split(",")
      .map((agent, index) => [agent, owners.split(",")[index] || undefined]),
  );
  const namesByAgent = new Map(
    sources?.map((source) => [source.agent, source.name]),
  );
  const [selected, setSelected] = useState<string>();
  const [opened, setOpened] = useState(false);
  const [draft, setDraft] = useState(0);
  const created = useRef(false);
  const mine = (entries ?? []).map(
    ({ id, source_agent: agent, provider, delivery_url: url, settings }) => ({
      id,
      agent,
      provider,
      url,
      settings,
      name:
        namesByAgent.get(agent) ??
        PROVIDERS.find((entry) => entry.provider === provider)?.name ??
        provider,
      owner: session.viewer as string | undefined,
    }),
  );
  const listed = new Set(mine.map((entry) => entry.agent));
  const archived = new Set(archiveState?.archived);
  const others = (loaded ? (sources ?? []) : [])
    .map((source) => ({
      ...source,
      owner: ownerOf.get(source.agent),
      id: source.agent,
      url: undefined,
      provider: undefined,
      settings: undefined,
    }))
    .filter(
      (source) =>
        !listed.has(source.agent) &&
        !archived.has(source.agent) &&
        source.owner !== session.viewer,
    );
  const yoursFirst = (entry: { owner?: string | undefined }) =>
    entry.owner === session.viewer ? 0 : 1;
  const sorted = [...mine, ...others].sort(
    (a, b) => yoursFirst(a) - yoursFirst(b) || a.name.localeCompare(b.name),
  );
  const creating = selected === CREATE;
  const chosen =
    selected ?? sorted.find((entry) => listed.has(entry.agent))?.id;
  const current = sorted.find((entry) => entry.id === chosen);
  const names = new Map(
    list.channels.map((channel) => [channel.id, channel.name]),
  );
  const channelName = (id: string) => names.get(id) ?? id.slice(0, 8);

  function updateSettings(id: string, saved: unknown) {
    const next = integrationSettings(saved);
    if (next)
      setEntries((previous) =>
        previous?.map((entry) =>
          entry.id === id &&
          (integrationSettings(entry.settings)?.revision ?? 0) <= next.revision
            ? { ...entry, settings: saved }
            : entry,
        ),
      );
  }

  async function reloadSettings(id: string) {
    const refreshed = await listGatewayIntegrations(
      gateway.listIntegrations,
      relay,
      new AbortController().signal,
    );
    const entry = refreshed.find((item) => item.id === id);
    const settings = integrationSettings(entry?.settings);
    if (!settings)
      throw new Error("The gateway couldn't load the current settings.");
    updateSettings(id, entry?.settings);
    return settings;
  }

  async function remove(id: string, agent: string) {
    if (archives?.writable) {
      await archives.refresh();
      if (archives.state(agent) !== "archived")
        await archives.request("archive", agent);
    }
    try {
      const result = await gateway.deleteIntegration(relay, id);
      if (result.deleted !== true)
        throw new Error("The gateway couldn't confirm deletion.");
    } catch (reason) {
      if (
        !(
          reason instanceof Error &&
          "status" in reason &&
          reason.status === 404 &&
          "code" in reason &&
          reason.code === "not_found"
        )
      )
        throw reason;
    }
    setEntries((previous) => previous?.filter((entry) => entry.id !== id));
    setSelected((previous) => (previous === id ? undefined : previous));
    setRevision((count) => count + 1);
  }

  // Creating a webhook is opened only by its keyboard shortcut.
  const openCreate = useCallback(() => {
    if (created.current) {
      created.current = false;
      setDraft((count) => count + 1);
    }
    setOpened(true);
    setSelected(CREATE);
  }, []);
  useEffect(() => create.listen(openCreate), [create, openCreate]);

  return (
    <div className={styles.split}>
      <nav aria-label="Integrations" className={styles.list}>
        {opened && (
          <div className={styles.newRow}>
            <button
              type="button"
              className={styles.row}
              data-add=""
              aria-current={creating || undefined}
              onClick={openCreate}
            >
              + New webhook
            </button>
          </div>
        )}
        <h3 className={styles.listTitle}>
          {loaded
            ? `${sorted.length} ${sorted.length === 1 ? "integration" : "integrations"}`
            : "Integrations"}
        </h3>
        <ul>
          {sorted.map((integration) => (
            <li key={integration.id}>
              <button
                type="button"
                className={styles.row}
                aria-current={current === integration || undefined}
                onClick={() => setSelected(integration.id)}
              >
                <span className={styles.rowName}>{integration.name}</span>
                <span className={styles.hint}>
                  {ownerLabel(session.viewer, integration.owner)}
                </span>
              </button>
            </li>
          ))}
        </ul>
        {!loaded && !loadError && (
          <p role="status" className={styles.empty}>
            Loading integrations…
          </p>
        )}
        {loaded && !sorted.length && (
          <p className={styles.empty}>
            There are no webhooks in this community yet.
          </p>
        )}
        {loadError && (
          <p role="alert" className={styles.error}>
            {loadError}
          </p>
        )}
        {loadError && (
          <Button
            variant="subtle"
            onClick={() => setRevision((count) => count + 1)}
          >
            Retry loading integrations
          </Button>
        )}
      </nav>

      <section
        aria-label="Create webhook"
        className={styles.form}
        hidden={!creating}
      >
        <header className={styles.paneHeader}>
          <h3 className={styles.paneTitle}>Create webhook</h3>
          <p className={styles.help}>
            Post a provider's webhooks into Buzz as its own source agent.
          </p>
        </header>
        <Form
          key={draft}
          gateway={gateway}
          host={host}
          keys={keys}
          community={community}
          onRegistered={() => {
            created.current = true;
            setSelected(CREATE);
            setRevision((count) => count + 1);
          }}
          onSecretSaved={updateSettings}
        />
      </section>
      {current && (
        <IntegrationDetail
          key={current.id}
          session={session}
          gateway={gateway}
          relay={relay}
          integration={current}
          onSaved={(saved) => updateSettings(current.id, saved)}
          reload={() => reloadSettings(current.id)}
          channelName={channelName}
          copyText={host.writeClipboardText}
          remove={
            listed.has(current.agent)
              ? () => remove(current.id, current.agent)
              : undefined
          }
        />
      )}
    </div>
  );
}

function WebhookSettings({ relay, host, keys, create }: Services) {
  const connection = useRelayConnection(relay);
  const connected =
    connection.status === "ready" &&
    !connection.cached &&
    connection.origin &&
    connection.viewer
      ? { ...connection, origin: connection.origin }
      : undefined;
  const advertised = useGateway(host, connected?.origin);
  // The host builds this object on each read; one per host keeps the list
  // from reloading on every render.
  const gateway = useMemo(() => host.webhookGateway, [host]);
  return (
    <section aria-label="Webhooks" className={styles.settings}>
      <Header title="Webhooks" />
      {!connected ? (
        <p role="status" className={styles.help}>
          Connect to a community to manage its webhooks.
        </p>
      ) : advertised === undefined ? (
        <p role="status" className={styles.help}>
          Checking for a webhook gateway…
        </p>
      ) : advertised && gateway ? (
        <Webhooks
          key={`${connected.scope}:${connected.generation}`}
          gateway={gateway}
          host={host}
          keys={keys}
          create={create}
          session={connected.session}
          community={connected.origin}
        />
      ) : (
        <p role="status" className={styles.help}>
          This community doesn't have a webhook gateway.
        </p>
      )}
    </section>
  );
}

export function webhookSettings(services: Services) {
  return function Page() {
    return <WebhookSettings {...services} />;
  };
}
