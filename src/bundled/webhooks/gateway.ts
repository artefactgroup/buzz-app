import { useEffect, useState } from "react";
import type { WebhookGatewayHost } from "../../features/host/service";

export type GatewayHost = Readonly<{
  webhookGateway?: Pick<WebhookGatewayHost, "discover"> | undefined;
}>;

export type DeliveryMode = "channel_subscriptions" | "caller_selects_channel";
export type UpdateBehaviour =
  | "new_message"
  | "reply_in_thread"
  | "update_message";

export type WebhookGatewayProvider = Readonly<{
  provider: string;
  name: string;
  secret: "required" | "optional" | "none";
}>;

const GATEWAY_MESSAGES: Readonly<Record<string, string>> = {
  not_integration_owner: "You don't own this webhook's source agent.",
  invalid_source_profile:
    "The source agent isn't marked as an integration source yet. Try again in a moment.",
  ownership_unavailable:
    "The gateway couldn't confirm who owns the source agent. Try again.",
  registration_conflict: "This source agent already has a webhook.",
  stale_revision:
    "This webhook changed somewhere else. Reopen it and try again.",
  secret_required: "This provider needs a signing secret.",
  invalid_expression:
    "The gateway rejected an expression. Check the CEL syntax and result types.",
  not_found: "This webhook no longer exists.",
};

export function gatewayMessage(reason: unknown) {
  const code =
    reason && typeof reason === "object"
      ? (reason as { code?: unknown }).code
      : undefined;
  if (typeof code === "string" && Object.hasOwn(GATEWAY_MESSAGES, code))
    return GATEWAY_MESSAGES[code] as string;
  return reason instanceof Error ? reason.message : String(reason);
}

export function notApplied(reason: unknown) {
  const status =
    reason && typeof reason === "object"
      ? (reason as { status?: unknown }).status
      : undefined;
  return typeof status === "number" && status >= 400 && status < 500;
}

export function staleRevision(reason: unknown): number | undefined {
  if (!reason || typeof reason !== "object") return;
  const { code, current } = reason as { code?: unknown; current?: unknown };
  return code === "stale_revision" &&
    typeof current === "number" &&
    Number.isSafeInteger(current) &&
    current >= 1 &&
    current < Number.MAX_SAFE_INTEGER
    ? current
    : undefined;
}

export function httpsOrigin(origin: string) {
  const url = new URL(origin);
  if (url.protocol === "wss:") url.protocol = "https:";
  return url.origin;
}

const advertised = new WeakMap<object, Map<string, Promise<boolean>>>();

export function gatewayAdvertised(host: GatewayHost, relay: string) {
  const gateway = host.webhookGateway;
  if (!gateway) return Promise.resolve(false);
  let known = advertised.get(host);
  if (!known) {
    known = new Map();
    advertised.set(host, known);
  }
  let found = known.get(relay);
  if (!found) {
    found = gateway.discover(relay).then((origin) => !!origin);
    found.catch(() => known.delete(relay));
    known.set(relay, found);
  }
  return found;
}

const DISCOVERY_RETRIES = 3;
const DISCOVERY_RETRY_MS = 5000;

export function useGateway(host: GatewayHost, community: string | undefined) {
  const relay = community && httpsOrigin(community);
  const [known, setKnown] =
    useState<Readonly<{ relay: string; available: boolean }>>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!relay) return;
    let live = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const settle = (available: boolean) =>
      live && setKnown({ relay, available });
    gatewayAdvertised(host, relay).then(settle, () => {
      settle(false);
      if (live && attempt < DISCOVERY_RETRIES)
        retry = setTimeout(() => setAttempt(attempt + 1), DISCOVERY_RETRY_MS);
    });
    return () => {
      live = false;
      clearTimeout(retry);
    };
  }, [host, relay, attempt]);
  return relay && known?.relay === relay ? known.available : undefined;
}

export type GatewayIntegration = Readonly<{
  id: string;
  source_agent: string;
  provider: string;
  delivery_url?: string;
  settings?: unknown;
}>;

function isGatewayIntegration(value: unknown): value is GatewayIntegration {
  if (!value || typeof value !== "object") return false;
  const { id, source_agent, provider, delivery_url } =
    value as Partial<GatewayIntegration>;
  return (
    typeof id === "string" &&
    typeof source_agent === "string" &&
    typeof provider === "string" &&
    (delivery_url === undefined || typeof delivery_url === "string")
  );
}

export async function listGatewayIntegrations(
  list: WebhookGatewayHost["listIntegrations"],
  relay: string,
  signal: AbortSignal,
) {
  const integrations: GatewayIntegration[] = [];
  let after: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await list(relay, after);
    if (
      !Array.isArray(page.integrations) ||
      !page.integrations.every(isGatewayIntegration) ||
      (page.next !== null &&
        (typeof page.next !== "string" ||
          (after !== undefined && page.next <= after)))
    ) {
      throw new Error("The gateway returned an invalid integrations list.");
    }
    integrations.push(...page.integrations);
    after = page.next ?? undefined;
  } while (after !== undefined);
  return integrations;
}

/** A custom sender has no product of its own to name in setup steps. */
export function isVendor(provider: WebhookGatewayProvider) {
  return provider.provider !== "internal";
}

export const PROVIDERS: readonly WebhookGatewayProvider[] = [
  { provider: "pagerduty", name: "PagerDuty", secret: "optional" },
  { provider: "github", name: "GitHub", secret: "required" },
  { provider: "internal", name: "Custom", secret: "optional" },
];

export const DELIVERY_MODES: readonly (readonly [DeliveryMode, string])[] = [
  ["channel_subscriptions", "Channel subscriptions"],
  ["caller_selects_channel", "Provider selects the destination channel"],
];

export const UPDATE_BEHAVIOURS: readonly (readonly [
  UpdateBehaviour,
  string,
])[] = [
  ["new_message", "Post a new message"],
  ["reply_in_thread", "Reply in thread"],
  ["update_message", "Update the original message"],
];

export type Expressions = Readonly<{
  channel: string;
  message: string;
  messageData: string;
  groupId: string;
}>;

const DEFAULT_CHANNEL_EXPRESSION = "payload.data.channel";

export const PAGERDUTY_CARD_LAYOUT = `{
  "schema": "card-layout",
  "version": "2",
  "payload": {
    "label": "PagerDuty incident",
    "accent": payload.event.data.status == "triggered" ? "danger"
      : payload.event.data.status == "acknowledged" ? "warning"
      : payload.event.data.status == "resolved" ? "success" : "neutral",
    "settled": payload.event.data.status == "resolved",
    "blocks": [
      {
        "type": "header",
        "text": "PagerDuty",
        "icon": "pagerduty",
        "reference": "#" + payload.event.data.id,
        "status": payload.event.data.status == "triggered" ? "Triggered"
          : payload.event.data.status == "acknowledged" ? "Acknowledged"
          : payload.event.data.status == "resolved" ? "Resolved" : payload.event.data.status
      },
      {
        "type": "title",
        "text": payload.event.data.title,
        "url": has(payload.event.data.html_url) ? payload.event.data.html_url : null
      },
      {
        "type": "fields",
        "items": [{
          "label": "Service",
          "value": payload.event.data.service.summary,
          "url": has(payload.event.data.service.html_url) ? payload.event.data.service.html_url : null
        }] + (has(payload.event.data.urgency) && type(payload.event.data.urgency) == string
          ? [{"label": "Urgency", "value": payload.event.data.urgency}] : [])
      },
      {
        "type": "actions",
        "items": payload.event.data.status == "triggered" ? [{
          "type": "button",
          "label": "Acknowledge",
          "action": {
            "id": "pagerduty.incident.acknowledge",
            "payload": {"incidentId": payload.event.data.id}
          }
        }] : payload.event.data.status == "acknowledged" ? [{
          "type": "button",
          "label": "Resolve",
          "action": {
            "id": "pagerduty.incident.resolve",
            "payload": {"incidentId": payload.event.data.id}
          }
        }] : []
      }
    ]
  }
}`;

export const PROVIDER_DEFAULTS: Readonly<
  Record<string, Expressions & { behaviour: UpdateBehaviour }>
> = {
  internal: {
    channel: DEFAULT_CHANNEL_EXPRESSION,
    message: "payload.message",
    messageData: "",
    groupId: "",
    behaviour: "new_message",
  },
  pagerduty: {
    channel: DEFAULT_CHANNEL_EXPRESSION,
    message:
      '"PagerDuty " + payload.event.data.status + ": " + payload.event.data.title',
    messageData: PAGERDUTY_CARD_LAYOUT,
    groupId: "payload.event.data.id",
    behaviour: "update_message",
  },
};

export const DEFAULT_EXPRESSIONS: Expressions = {
  channel: DEFAULT_CHANNEL_EXPRESSION,
  message: "",
  messageData: "",
  groupId: "",
};

export function configureBody(
  input: Readonly<{
    revision: number;
    agent: string;
    provider: string;
    mode: DeliveryMode;
    behaviour: UpdateBehaviour;
    expressions: Expressions;
    secret?: string;
  }>,
) {
  const { expressions: e, behaviour, mode } = input;
  const grouped = behaviour !== "new_message";
  return {
    operation_id: crypto.randomUUID(),
    revision: input.revision,
    source_agent: input.agent,
    provider: input.provider,
    delivery_mode: mode,
    ...(mode === "caller_selects_channel" && {
      channel_expr: e.channel.trim(),
    }),
    message_expr: e.message.trim(),
    ...(e.messageData.trim() && { message_data_expr: e.messageData.trim() }),
    ...(grouped && {
      group_key_expr: e.groupId.trim(),
      group_key_action: behaviour,
    }),
    ...(input.secret && { secret: input.secret }),
  };
}

export type IntegrationSettings = Readonly<{
  revision: number;
  mode: DeliveryMode;
  action: Exclude<UpdateBehaviour, "new_message">;
  expressions: Expressions;
}>;

function isOptionalExpression(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

export function integrationSettings(
  value: unknown,
): IntegrationSettings | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    !("revision" in value) ||
    !("config" in value)
  )
    return;
  const { revision, config } = value;
  if (
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    revision >= Number.MAX_SAFE_INTEGER ||
    !config ||
    typeof config !== "object"
  )
    return;
  const {
    delivery_mode,
    group_key_action,
    channel_expr,
    message_expr,
    message_data_expr,
    group_key_expr,
  } = config as Record<string, unknown>;
  if (
    (delivery_mode !== "channel_subscriptions" &&
      delivery_mode !== "caller_selects_channel") ||
    (group_key_action !== "reply_in_thread" &&
      group_key_action !== "update_message") ||
    !isOptionalExpression(channel_expr) ||
    !isOptionalExpression(message_expr) ||
    !isOptionalExpression(message_data_expr) ||
    !isOptionalExpression(group_key_expr)
  )
    return;
  return {
    revision,
    mode: delivery_mode,
    action: group_key_action,
    expressions: {
      channel: channel_expr ?? "",
      message: message_expr ?? "",
      messageData: message_data_expr ?? "",
      groupId: group_key_expr ?? "",
    },
  };
}

export function expressionsBody(revision: number, expressions: Expressions) {
  const optional = (expression: string) =>
    expression.trim() ? expression : null;
  return {
    operation_id: crypto.randomUUID(),
    revision,
    channel_expr: optional(expressions.channel),
    message_expr: optional(expressions.message),
    message_data_expr: optional(expressions.messageData),
    group_key_expr: optional(expressions.groupId),
  };
}

export function secretBody(revision: number, secret: string) {
  return { operation_id: crypto.randomUUID(), revision, secret };
}
